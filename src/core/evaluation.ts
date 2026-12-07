import type { Blocker, Conflict, EvalError, SectionState, TargetState, VariableState, Warning } from "./contracts/index.js";
import { createExpressionEnvironment, roundHalfAwayFromZero } from "./expression.js";
import type { Model, Rule, Variable } from "./model.js";

export interface DependencyGraph {
  nodes: string[];
  edges: Map<string, string[]>;
  topologicalOrder: string[];
}

export interface Evaluation {
  state: {
    variables: Record<string, VariableState>;
    targets: Record<string, TargetState>;
    sections: SectionState[];
    conflicts: Conflict[];
    errors: EvalError[];
    warnings: Warning[];
    completion: { canFinish: boolean; blockers: Blocker[] };
  };
  effectiveValues: Map<string, unknown>;
}

function astRefs(value: unknown, model: Model, found: Set<string>): void {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const entry of value) astRefs(entry, model, found);
    return;
  }
  const node = value as { op?: string; args?: unknown };
  if (node.op === "id" && typeof node.args === "string") {
    if (model.variables.some((variable) => variable.id === node.args)) found.add(node.args);
  }
  if (node.op === "." && typeof node.args === "object") {
    const args = node.args as unknown[];
    const first = args[0];
    if (typeof first === "object" && first !== null) {
      const setNode = first as { op?: string; args?: unknown };
      if (setNode.op === "id" && setNode.args === "set") {
        const field = args[1];
        if (typeof field === "string" && model.variables.some((variable) => variable.id === field)) found.add(field);
        return;
      }
    }
  }
  astRefs(node.args, model, found);
}

export function expressionReferences(model: Model, expression: string): string[] {
  const found = new Set<string>();
  try {
    const ast = createExpressionEnvironment(model).environment.parse(expression).ast;
    astRefs(ast, model, found);
  } catch {
    return [];
  }
  return model.variables.filter((variable) => found.has(variable.id)).map((variable) => variable.id);
}

export function generatedRuleId(rule: Rule, targetCounts: Map<string, number>): string {
  if (rule.id) return rule.id;
  const count = (targetCounts.get(rule.target) ?? 0) + 1;
  targetCounts.set(rule.target, count);
  return `${rule.target}#${count}`;
}

export function compileDependencyGraph(model: Model): DependencyGraph {
  const nodes = new Set<string>();
  const edges = new Map<string, string[]>();

  for (const variable of model.variables) {
    nodes.add(variable.id);
    for (const suffix of ["min", "max", "available"] as const) nodes.add(`${variable.id}.${suffix}`);
    if (variable.choices) {
      for (const choice of variable.choices) nodes.add(`${variable.id}.choices.${choice.id}.available`);
    }
  }
  for (const rule of model.rules ?? []) {
    nodes.add(rule.target);
  }

  const addEdge = (target: string, dependency: string): void => {
    if (!edges.has(target)) edges.set(target, []);
    if (!edges.get(target)?.includes(dependency)) edges.get(target)?.push(dependency);
  };

  for (const variable of model.variables) {
    addEdge(variable.id, `${variable.id}.available`);
    if (variable.default !== undefined) {
      addEdge(variable.id, `${variable.id}.min`);
      addEdge(variable.id, `${variable.id}.max`);
      if (variable.choices) {
        for (const choice of variable.choices) addEdge(variable.id, `${variable.id}.choices.${choice.id}.available`);
      }
    }
  }

  for (const rule of model.rules ?? []) {
    for (const expression of [rule.when, rule.expr]) {
      if (!expression) continue;
      for (const variableId of expressionReferences(model, expression)) {
        addEdge(rule.target, `${variableId}`);
      }
    }
  }

  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of nodes) {
    indegree.set(node, edges.get(node)?.length ?? 0);
  }
  for (const [target, dependencies] of edges) {
    for (const dependency of dependencies) {
      if (!dependents.has(dependency)) dependents.set(dependency, []);
      dependents.get(dependency)?.push(target);
    }
  }

  const queue = [...nodes].filter((node) => indegree.get(node) === 0);
  const topologicalOrder: string[] = [];
  while (queue.length > 0) {
    const node = queue.shift();
    if (!node) break;
    topologicalOrder.push(node);
    for (const dependent of dependents.get(node) ?? []) {
      const next = (indegree.get(dependent) ?? 1) - 1;
      indegree.set(dependent, next);
      if (next === 0) queue.push(dependent);
    }
  }

  if (topologicalOrder.length !== nodes.size) {
    throw new Error("Dependency cycle detected");
  }

  return { nodes: [...nodes], edges, topologicalOrder };
}

export function buildSectionTree(model: Model): SectionState[] {
  const sections = model.sections ?? [];
  const variablesBySection = new Map<string, string[]>();
  for (const variable of model.variables) {
    if (!variable.section) continue;
    if (!variablesBySection.has(variable.section)) variablesBySection.set(variable.section, []);
    variablesBySection.get(variable.section)?.push(variable.id);
  }

  const build = (parent: string | null): SectionState[] =>
    sections
      .filter((section) => (section.parent ?? null) === parent)
      .sort(sectionSiblingSort(sections))
      .map((section) => ({
        id: section.id,
        nameKey: section.nameKey ?? `${section.id}.name`,
        descriptionKey: section.descriptionKey ?? `${section.id}.description`,
        parent: section.parent ?? null,
        variables: variablesBySection.get(section.id) ?? [],
        children: build(section.id),
      }));

  return build(null);
}

function sectionSiblingSort(sections: Model["sections"]): (a: NonNullable<NonNullable<Model["sections"]>[number]>, b: NonNullable<NonNullable<Model["sections"]>[number]>) => number {
  return (a, b) => {
    if (a.order !== undefined || b.order !== undefined) {
      if (a.order === undefined) return 1;
      if (b.order === undefined) return -1;
      if (a.order !== b.order) return a.order - b.order;
    }
    const ai = sections?.indexOf(a) ?? 0;
    const bi = sections?.indexOf(b) ?? 0;
    return ai - bi;
  };
}

export function nextOpenParameter(
  model: Model,
  evaluation: Evaluation,
  options: { includeOptional?: boolean } = {},
): VariableState | null {
  const includeOptional = options.includeOptional ?? false;
  const orderedIds: string[] = [];
  const appendVariables = (sectionId: string | null): void => {
    const siblings = model.variables.filter((variable) => (variable.section ?? null) === sectionId);
    siblings
      .map((variable, declarationIndex) => ({ variable, declarationIndex }))
      .sort((a, b) => siblingSort(a.variable, b.variable, a.declarationIndex, b.declarationIndex))
      .forEach(({ variable }) => orderedIds.push(variable.id));

    if (sectionId === null) {
      const topSections = (model.sections ?? []).filter((section) => section.parent === undefined);
      topSections
        .map((section, declarationIndex) => ({ section, declarationIndex }))
        .sort((a, b) => siblingSort(
          a.section.order === undefined ? {} : { order: a.section.order },
          b.section.order === undefined ? {} : { order: b.section.order },
          a.declarationIndex,
          b.declarationIndex,
        ))
        .forEach(({ section }) => appendVariables(section.id));
    } else {
      const children = (model.sections ?? []).filter((section) => section.parent === sectionId);
      children
        .map((section, declarationIndex) => ({ section, declarationIndex }))
        .sort((a, b) => siblingSort(
          a.section.order === undefined ? {} : { order: a.section.order },
          b.section.order === undefined ? {} : { order: b.section.order },
          a.declarationIndex,
          b.declarationIndex,
        ))
        .forEach(({ section }) => appendVariables(section.id));
    }
  };

  appendVariables(null);

  for (const id of orderedIds) {
    const state = evaluation.state.variables[id];
    const variable = model.variables.find((candidate) => candidate.id === id);
    if (!variable || variable.kind !== "parameter") continue;
    if (!state?.available) continue;
    if (!variable.mandatory && !includeOptional) continue;
    if (state.status === "unset" || state.status === "unknown") return state;
  }
  return null;
}

function siblingSort(a: { order?: number | undefined }, b: { order?: number | undefined }, ai: number, bi: number): number {
  if (a.order !== undefined || b.order !== undefined) {
    if (a.order === undefined) return 1;
    if (b.order === undefined) return -1;
    if (a.order !== b.order) return a.order - b.order;
  }
  return ai - bi;
}

function celInput(variable: Variable, value: unknown): unknown {
  if (variable.type === "int") {
    if (typeof value === "bigint") return value;
    if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  }
  if (variable.type === "choice" && variable.multiple) return value;
  return value;
}

function publicValue(variable: Variable, value: unknown): number | string | boolean | string[] | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    if (value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
    return null;
  }
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === "string");
  if (typeof value === "number" || typeof value === "string" || typeof value === "boolean") return value;
  return null;
}

export function evaluate(model: Model, inputs: Record<string, unknown>, data: Record<string, unknown[]> = {}): Evaluation {
  const graph = compileDependencyGraph(model);
  const expressionEnv = createExpressionEnvironment(model);
  const targetRules = new Map<string, Rule[]>();
  const targetCounts = new Map<string, number>();
  const ruleIds = new WeakMap<Rule, string>();
  for (const rule of model.rules ?? []) {
    if (!targetRules.has(rule.target)) targetRules.set(rule.target, []);
    targetRules.get(rule.target)?.push(rule);
    const count = (targetCounts.get(rule.target) ?? 0) + 1;
    targetCounts.set(rule.target, count);
    ruleIds.set(rule, rule.id ?? `${rule.target}#${count}`);
  }
  const ruleIdentity = (rule: Rule): string => ruleIds.get(rule) ?? rule.id ?? rule.target;

  const effectiveValues = new Map<string, unknown>();
  const targets: Record<string, TargetState> = {};
  const conflicts: Conflict[] = [];
  const errors: EvalError[] = [];
  const warnings: Warning[] = [];
  const variables: Record<string, VariableState> = {};

  for (const variable of model.variables) {
    variables[variable.id] = {
      id: variable.id,
      kind: variable.kind,
      type: variable.type,
      section: variable.section ?? null,
      nameKey: variable.nameKey ?? `${variable.id}.name`,
      descriptionKey: variable.descriptionKey ?? `${variable.id}.description`,
      value: null,
      status: "unset",
      source: "none",
      multiple: variable.multiple ?? false,
      mandatory: variable.mandatory ?? false,
      available: true,
      min: null,
      max: null,
      choices: variable.choices?.map((choice) => ({
        id: choice.id,
        nameKey: choice.nameKey ?? null,
        available: true,
      })),
      choicesFrom: variable.choicesFrom?.table,
      tainted: false,
      errorDerived: false,
    };
  }

  const context = (): Record<string, unknown> => {
    const result: Record<string, unknown> = { set: Object.fromEntries([...effectiveValues].map(([id]) => [id, true])) };
    for (const [id, value] of effectiveValues) result[id] = celInput(model.variables.find((variable) => variable.id === id)!, value);

    for (const table of model.tables ?? []) {
      const rows = data[table.id] ?? [];
      const map = new Map<string, Record<string, unknown>>();
      for (const row of rows) {
        if (!row || typeof row !== "object" || Array.isArray(row)) continue;
        const record = row as Record<string, unknown>;
        const key = record[table.key];
        if (typeof key !== "string") continue;
        const converted: Record<string, unknown> = { ...record };
        converted[table.key] = key;
        for (const column of table.columns) {
          if (column.type === "int" && typeof record[column.id] === "number") converted[column.id] = BigInt(record[column.id] as number);
        }
        map.set(key, converted);
      }
      result[table.id] = map;
    }
    return result;
  };

  const setTarget = (target: string, rules: Rule[], status: "ok" | "undecided" | "error", active: string | null): void => {
    targets[target] = {
      rules: rules.map((rule) => ruleIdentity(rule)),
      active,
      status,
    };
  };

  for (const node of graph.topologicalOrder) {
    const variable = model.variables.find((candidate) => candidate.id === node);
    const attributeMatch = /^(.+)\.(min|max|available)$/.exec(node);
    const choiceMatch = /^(.+)\.choices\.(.+)\.available$/.exec(node);

    if (choiceMatch) {
      const variableId = choiceMatch[1];
      const choiceId = choiceMatch[2];
      if (!variableId || !choiceId) continue;
      const rules = targetRules.get(node) ?? [];
      let available = true;
      let status: "ok" | "undecided" | "error" = "ok";
      let active: string | null = null;
      for (const rule of rules) {
        if (rule.when) {
          const guard = expressionEnv.evaluate(rule.when, context());
          if (guard.status === "unknown") { status = "undecided"; break; }
          if (guard.status === "error") {
            status = "error";
            errors.push({ target: node, ruleId: ruleIdentity(rule), message: guard.error.message });
            break;
          }
          if (guard.value !== true) continue;
        }
        const result = expressionEnv.evaluate(rule.expr, context());
        if (result.status === "success") {
          active = ruleIdentity(rule);
          available = result.value === true;
          if (typeof result.value !== "boolean") {
            status = "error";
            errors.push({ target: node, ruleId: active, message: "Availability expression must evaluate to bool" });
            available = true;
          }
        } else if (result.status === "unknown") {
          status = "undecided";
          available = true;
          active = ruleIdentity(rule);
        } else {
          status = "error";
          active = ruleIdentity(rule);
          errors.push({ target: node, ruleId: active, message: result.error.message });
          available = true;
        }
        break;
      }
      const choice = variables[variableId]?.choices?.find((entry) => entry.id === choiceId);
      if (choice) choice.available = available;
      setTarget(node, rules, status, active);
      continue;
    }

    if (attributeMatch) {
      const variableId = attributeMatch[1];
      const attribute = attributeMatch[2] as "min" | "max" | "available";
      if (!variableId) continue;
      const declaration = model.variables.find((candidate) => candidate.id === variableId);
      if (!declaration) continue;
      const rules = targetRules.get(node) ?? [];
      let value: unknown = attribute === "available" ? true : declaration[attribute];
      let status: "ok" | "undecided" | "error" = "ok";
      let active: string | null = null;

      for (const rule of rules) {
        if (rule.when) {
          const guard = expressionEnv.evaluate(rule.when, context());
          if (guard.status === "unknown") { status = "undecided"; break; }
          if (guard.status === "error") {
            status = "error";
            errors.push({ target: node, ruleId: ruleIdentity(rule), message: guard.error.message });
            break;
          }
          if (guard.value !== true) continue;
        }
        const result = expressionEnv.evaluate(rule.expr, context());
        if (result.status === "success") {
          active = ruleIdentity(rule);
          if (attribute === "available") {
            if (typeof result.value !== "boolean") {
              status = "error";
              errors.push({ target: node, ruleId: active, message: "Availability expression must evaluate to bool" });
              value = true;
            } else value = result.value;
          } else {
            if (declaration.type === "int" && typeof result.value === "bigint") value = Number(result.value);
            else if (declaration.type === "float" && typeof result.value === "number") {
              value = declaration.precision !== undefined ? roundHalfAwayFromZero(result.value, declaration.precision) : result.value;
            } else {
              status = "error";
              errors.push({ target: node, ruleId: active, message: `Rule result must match ${declaration.type}` });
            }
          }
        } else if (result.status === "unknown") {
          status = "undecided";
          active = ruleIdentity(rule);
        } else {
          status = "error";
          active = ruleIdentity(rule);
          errors.push({ target: node, ruleId: active, message: result.error.message });
        }
        break;
      }

      if (attribute === "min" || attribute === "max") {
        const publicNumber = typeof value === "number" ? value : null;
        if (attribute === "min") variables[variableId]!.min = publicNumber;
        else variables[variableId]!.max = publicNumber;
      } else {
        variables[variableId]!.available = value === true;
      }
      setTarget(node, rules, status, active);
      continue;
    }

    if (variable) {
      if (variable.kind === "parameter") {
        const declaredAvailable = variables[variable.id]!.available;
        if (!declaredAvailable) {
          effectiveValues.delete(variable.id);
          const rawInput = Object.prototype.hasOwnProperty.call(inputs, variable.id) ? inputs[variable.id] : undefined;
          if (rawInput !== undefined) {
            variables[variable.id]!.value = publicValue(variable, celInput(variable, rawInput));
            variables[variable.id]!.status = "known";
            variables[variable.id]!.source = "input";
            conflicts.push({ variable: variable.id, choice: null, kind: "unavailable", ruleId: null, causedBy: [], root: true });
          }
          continue;
        }

        if (Object.prototype.hasOwnProperty.call(inputs, variable.id)) {
          const raw = inputs[variable.id];
          const effective = celInput(variable, raw);
          effectiveValues.set(variable.id, effective);
          variables[variable.id]!.value = publicValue(variable, effective);
          variables[variable.id]!.status = "known";
          variables[variable.id]!.source = "input";
        } else if (variable.default !== undefined) {
          effectiveValues.set(variable.id, celInput(variable, variable.default));
          variables[variable.id]!.value = publicValue(variable, celInput(variable, variable.default));
          variables[variable.id]!.status = "known";
          variables[variable.id]!.source = "default";
        } else {
          effectiveValues.delete(variable.id);
          variables[variable.id]!.value = null;
          variables[variable.id]!.status = "unset";
          variables[variable.id]!.source = "none";
        }

        continue;
      }

      if (variable.kind === "internal" && (model.rules ?? []).every((rule) => rule.target !== variable.id)) {
        if (variable.default === undefined) {
          effectiveValues.delete(variable.id);
          variables[variable.id]!.value = null;
          variables[variable.id]!.status = "unknown";
          variables[variable.id]!.source = "none";
        } else {
          const constant = celInput(variable, variable.default);
          effectiveValues.set(variable.id, constant);
          variables[variable.id]!.value = publicValue(variable, constant);
          variables[variable.id]!.status = "known";
          variables[variable.id]!.source = "constant";
        }
        continue;
      }
    }

    const rules = targetRules.get(node) ?? [];
    if (rules.length === 0) {
      if (variable?.kind === "output") {
        effectiveValues.delete(variable.id);
        variables[variable.id]!.value = null;
        variables[variable.id]!.status = "unknown";
        variables[variable.id]!.source = "none";
      }
      continue;
    }

    let outcomeStatus: "ok" | "undecided" | "error" = "ok";
    let active: string | null = null;
    let outcomeValue: unknown = null;
    let outcomeSource: "none" | "rule" | "default" = "none";

    for (const rule of rules) {
      if (rule.when) {
        const guard = expressionEnv.evaluate(rule.when, context());
        if (guard.status === "unknown") {
          outcomeStatus = "undecided";
          if (variable?.kind === "internal" && variable.default !== undefined) {
            outcomeValue = celInput(variable, variable.default);
            outcomeSource = "default";
          }
          break;
        }
        if (guard.status === "error") {
          outcomeStatus = "error";
          errors.push({ target: node, ruleId: ruleIdentity(rule), message: guard.error.message });
          break;
        }
        if (guard.value !== true) continue;
      }

      active = ruleIdentity(rule);
      const result = expressionEnv.evaluate(rule.expr, context());
      if (result.status === "success") {
        outcomeStatus = "ok";
        outcomeValue = result.value;
        outcomeSource = "rule";
        if (variable?.type === "float" && typeof outcomeValue === "number" && variable.precision !== undefined) {
          outcomeValue = roundHalfAwayFromZero(outcomeValue, variable.precision);
        }
      } else if (result.status === "unknown") {
        outcomeStatus = "undecided";
        outcomeValue = null;
        outcomeSource = "rule";
      } else {
        outcomeStatus = "error";
        outcomeValue = null;
        outcomeSource = "none";
        errors.push({ target: node, ruleId: active, message: result.error.message });
      }
      break;
    }

    if (!active && outcomeStatus === "ok" && variable?.kind === "internal" && variable.default !== undefined) {
      outcomeValue = celInput(variable, variable.default);
      outcomeSource = "default";
    }
    if (variable) {
      if (outcomeStatus === "ok" && outcomeValue !== null) effectiveValues.set(variable.id, outcomeValue);
      else effectiveValues.delete(variable.id);
      variables[variable.id]!.value = publicValue(variable, outcomeValue);
      variables[variable.id]!.status = outcomeStatus === "error" ? "error"
        : outcomeStatus === "undecided" ? "unknown"
          : outcomeValue === null ? "unknown"
            : "known";
      variables[variable.id]!.source = outcomeSource;
    }
    setTarget(node, rules, outcomeStatus, active);
  }

  for (const variable of model.variables) {
    if (variable.precision !== undefined && variable.type === "float" && typeof variables[variable.id]!.value === "number") {
      variables[variable.id]!.value = roundHalfAwayFromZero(variables[variable.id]!.value as number, variable.precision);
    }
  }

  for (const variable of model.variables) {
    if (variable.kind !== "parameter" || !Object.prototype.hasOwnProperty.call(inputs, variable.id)) continue;
    const state = variables[variable.id];
    if (!state?.available || state.status !== "known") continue;
    const value = state.value;
    if (typeof value !== "number") continue;
    const min = state.min;
    const max = state.max;
    if ((min !== null && value < min) || (max !== null && value > max)) {
      const violatedTarget = min !== null && value < min
        ? targets[`${variable.id}.min`]
        : targets[`${variable.id}.max`];
      conflicts.push({
        variable: variable.id,
        choice: null,
        kind: "out_of_range",
        ruleId: violatedTarget?.active ?? null,
        causedBy: [],
        root: true,
      });
    }
  }

  const blockers: Blocker[] = [];
  for (const variable of model.variables) {
    if (variable.kind !== "parameter" || !variable.mandatory) continue;
    if (!variables[variable.id]!.available) continue;
    if (variables[variable.id]!.status === "unset" || variables[variable.id]!.status === "unknown") {
      blockers.push({ kind: "open_mandatory", ref: variable.id });
    }
  }
  for (const [conflictIndex, conflict] of conflicts.entries()) {
    blockers.push({ kind: "conflict", ref: conflict.variable, conflictIndex });
  }
  for (const [errorIndex, error] of errors.entries()) {
    blockers.push({ kind: "error", ref: error.target, errorIndex });
  }

  return {
    state: {
      variables,
      targets,
      sections: buildSectionTree(model),
      conflicts,
      errors,
      warnings,
      completion: { canFinish: blockers.length === 0, blockers },
    },
    effectiveValues,
  };
}
