import type {
  Blocker, Conflict, EvalError, ResultDiff, SectionState, State, StateDiff, TargetState, VariableState, Warning,
} from "./contracts/index.js";
import type { Result, ResultPosition, ResultStatus } from "./contracts/state.js";
import { createExpressionEnvironment, roundHalfAwayFromZero, tableRowClass, type ExpressionOutcome } from "./expression.js";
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
  positions: ResultPosition[];
  totalMinorUnits: bigint | null;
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
  if (node.op === "[]" && Array.isArray(node.args)) {
    const [object, key] = node.args as [{ op?: string; args?: unknown }, { op?: string; args?: unknown }];
    if (object?.op === "id" && object.args === "set" && key?.op === "value" && typeof key.args === "string") {
      if (model.variables.some((variable) => variable.id === key.args)) found.add(key.args);
      return;
    }
  }
  astRefs(node.args, model, found);
}

export function expressionReferences(model: Model, expression: string): string[] {
  const found = new Set<string>();
  const ast = createExpressionEnvironment(model).environment.parse(expression).ast;
  astRefs(ast, model, found);
  return model.variables.filter((variable) => found.has(variable.id)).map((variable) => variable.id);
}

export function generatedRuleId(rule: Rule, targetCounts: Map<string, number>): string {
  const count = (targetCounts.get(rule.target) ?? 0) + 1;
  targetCounts.set(rule.target, count);
  return rule.id ?? `${rule.target}#${count}`;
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
    if (variable.kind !== "parameter") continue;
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
      if (expression === undefined) continue;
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

function questionOrder(model: Model): string[] {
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
  return orderedIds;
}

export function nextOpenParameter(
  model: Model,
  evaluation: Pick<Evaluation, "state">,
  options: { includeOptional?: boolean } = {},
): VariableState | null {
  const includeOptional = options.includeOptional ?? false;
  for (const id of questionOrder(model)) {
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

function validCalculatedValue(variable: Variable, value: unknown): boolean {
  if (variable.type === "int") {
    return typeof value === "bigint" && value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER);
  }
  if (variable.type === "float") return typeof value === "number" && Number.isFinite(value);
  if (variable.type === "bool") return typeof value === "boolean";
  if (variable.type === "string") return typeof value === "string";
  const selected: unknown[] = variable.multiple ? (Array.isArray(value) ? value : [null]) : [value];
  return selected.every((id) => typeof id === "string" && variable.choices?.some((choice) => choice.id === id))
    && new Set(selected).size === selected.length;
}

function decimalToMinorUnits(value: number, precision: number): bigint | null {
  if (!Number.isFinite(value)) return null;
  const [mantissa = "", exponentText = "0"] = value.toString().toLowerCase().split("e");
  const negative = mantissa.startsWith("-");
  const [whole = "0", fraction = ""] = mantissa.replace(/^-/, "").split(".");
  const digits = BigInt(`${whole}${fraction}`);
  const shift = Number(exponentText) - fraction.length + precision;
  let minor: bigint;
  if (shift >= 0) minor = digits * 10n ** BigInt(shift);
  else {
    const divisor = 10n ** BigInt(-shift);
    if (digits % divisor !== 0n) return null;
    minor = digits / divisor;
  }
  if (negative) minor = -minor;
  return minor <= BigInt(Number.MAX_SAFE_INTEGER) && minor >= BigInt(Number.MIN_SAFE_INTEGER) ? minor : null;
}

function exportMinorUnits(minor: bigint, precision: number): number | null {
  if (minor > BigInt(Number.MAX_SAFE_INTEGER) || minor < BigInt(Number.MIN_SAFE_INTEGER)) return null;
  const negative = minor < 0n;
  const absolute = negative ? -minor : minor;
  const scale = 10n ** BigInt(precision);
  const whole = absolute / scale;
  const fraction = (absolute % scale).toString().padStart(precision, "0");
  const text = `${negative ? "-" : ""}${whole}${precision === 0 ? "" : `.${fraction}`}`;
  const result = Number(text);
  if (decimalToMinorUnits(result, precision) !== minor) return null;
  return Object.is(result, -0) ? 0 : result;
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
    ruleIds.set(rule, generatedRuleId(rule, targetCounts));
  }
  const ruleIdentity = (rule: Rule): string => ruleIds.get(rule) ?? rule.id ?? rule.target;

  const effectiveValues = new Map<string, unknown>();
  const targets: Record<string, TargetState> = {};
  const conflicts: Conflict[] = [];
  const conflictTargets: Array<string | null> = [];
  const errors: EvalError[] = [];
  const warnings: Warning[] = [];
  const variables: Record<string, VariableState> = {};
  const missingErrorCauses = new Map<string, number[]>();
  const missingCauses = (outcome: ExpressionOutcome): number[] =>
    outcome.status === "unknown" && outcome.missingVariable
      ? missingErrorCauses.get(outcome.missingVariable) ?? []
      : [];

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
      ...(variable.choices === undefined ? {} : {
        choices: variable.choices.map((choice) => ({
          id: choice.id,
          nameKey: choice.nameKey ?? `${variable.id}.choices.${choice.id}`,
          available: true,
        })),
      }),
      ...(variable.choicesFrom === undefined ? {} : { choicesFrom: variable.choicesFrom.table }),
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
      const Row = tableRowClass(table);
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
        map.set(key, new Row(converted));
      }
      result[table.id] = map;
    }
    return result;
  };

  const setTarget = (target: string, rules: Rule[], status: "ok" | "undecided" | "error", active: string | null): void => {
    if (rules.length === 0) return;
    targets[target] = {
      rules: rules.map((rule) => ruleIdentity(rule)),
      active,
      status,
    };
  };

  const successfulRule = (target: string): string | null => {
    const state = targets[target];
    return state?.status === "ok" ? state.active : null;
  };

  const rejectDefault = (variable: Variable, reason: Conflict["kind"], ruleId: string | null): void => {
    variables[variable.id]!.defaultRejected = { reason, ruleId };
    warnings.push({ variable: variable.id, kind: "default_rejected", reason, ruleId });
  };

  const addConflict = (conflict: Conflict, constraint: string | null): void => {
    conflicts.push(conflict);
    conflictTargets.push(constraint);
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
          if (typeof guard.value !== "boolean") {
            status = "error";
            errors.push({ target: node, ruleId: ruleIdentity(rule), message: "Rule guard must evaluate to bool" });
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
          if (typeof guard.value !== "boolean") {
            status = "error";
            errors.push({ target: node, ruleId: ruleIdentity(rule), message: "Rule guard must evaluate to bool" });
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
            if (declaration.type === "int" && typeof result.value === "bigint"
              && result.value >= BigInt(Number.MIN_SAFE_INTEGER) && result.value <= BigInt(Number.MAX_SAFE_INTEGER)) value = Number(result.value);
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
            addConflict({ variable: variable.id, choice: null, kind: "unavailable", ruleId: successfulRule(`${variable.id}.available`), causedBy: [], root: true }, `${variable.id}.available`);
          } else if (variable.default !== undefined) {
            rejectDefault(variable, "unavailable", successfulRule(`${variable.id}.available`));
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
          const state = variables[variable.id]!;
          const value = variable.default;
          let rejection: { reason: Conflict["kind"]; ruleId: string | null } | undefined;
          if (typeof value === "number") {
            if (state.min !== null && state.max !== null && state.min > state.max) {
              rejection = { reason: "out_of_range", ruleId: null };
            } else if (state.min !== null && value < state.min) {
              rejection = { reason: "out_of_range", ruleId: successfulRule(`${variable.id}.min`) };
            } else if (state.max !== null && value > state.max) {
              rejection = { reason: "out_of_range", ruleId: successfulRule(`${variable.id}.max`) };
            }
          }
          if (!rejection && typeof value === "string" && variable.format !== undefined
            && !new RegExp(`^(?:${variable.format})(?![\\s\\S])`, "u").test(value)) {
            rejection = { reason: "pattern_mismatch", ruleId: null };
          }
          if (!rejection && variable.type === "choice" && variable.choices !== undefined) {
            const selected = Array.isArray(value) ? value : [value];
            for (const id of selected) {
              const choice = state.choices?.find((entry) => entry.id === id);
              if (!choice) {
                rejection = { reason: "invalid_choice", ruleId: null };
                break;
              }
              if (!choice.available) {
                rejection = { reason: "unavailable", ruleId: successfulRule(`${variable.id}.choices.${choice.id}.available`) };
                break;
              }
            }
          }
          if (rejection) {
            rejectDefault(variable, rejection.reason, rejection.ruleId);
          } else {
            effectiveValues.set(variable.id, celInput(variable, value));
            state.value = publicValue(variable, celInput(variable, value));
            state.status = "known";
            state.source = "default";
          }
        } else {
          effectiveValues.delete(variable.id);
          variables[variable.id]!.value = null;
          variables[variable.id]!.status = "unset";
          variables[variable.id]!.source = "none";
        }

        continue;
      }

      if (variable.kind === "internal" && (model.rules ?? []).every((rule) => rule.target !== variable.id)) {
        const overridden = Object.prototype.hasOwnProperty.call(inputs, variable.id);
        const value = overridden ? inputs[variable.id] : variable.default;
        if (value === undefined) {
          effectiveValues.delete(variable.id);
          variables[variable.id]!.value = null;
          variables[variable.id]!.status = "unknown";
          variables[variable.id]!.source = "none";
        } else {
          const constant = celInput(variable, value);
          effectiveValues.set(variable.id, constant);
          variables[variable.id]!.value = publicValue(variable, constant);
          variables[variable.id]!.status = "known";
          variables[variable.id]!.source = overridden ? "input" : "constant";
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
    let causes: number[] = [];
    const errorStart = errors.length;

    for (const rule of rules) {
      if (rule.when) {
        const guard = expressionEnv.evaluate(rule.when, context());
        if (guard.status === "unknown") {
          outcomeStatus = "undecided";
          if (variable?.kind === "internal" && variable.default !== undefined) {
            outcomeValue = celInput(variable, variable.default);
            outcomeSource = "default";
          } else causes = missingCauses(guard);
          break;
        }
        if (guard.status === "error") {
          outcomeStatus = "error";
          errors.push({ target: node, ruleId: ruleIdentity(rule), message: guard.error.message });
          break;
        }
        if (typeof guard.value !== "boolean") {
          outcomeStatus = "error";
          errors.push({ target: node, ruleId: ruleIdentity(rule), message: "Rule guard must evaluate to bool" });
          break;
        }
        if (guard.value !== true) continue;
      }

      active = ruleIdentity(rule);
      const result = expressionEnv.evaluate(rule.expr, context());
      if (result.status === "success") {
        outcomeSource = "rule";
        if (variable && !validCalculatedValue(variable, result.value)) {
          outcomeStatus = "error";
          errors.push({ target: node, ruleId: active, message: `Rule result is invalid for ${variable.type}` });
        } else {
          outcomeStatus = "ok";
          outcomeValue = variable?.type === "choice" && variable.multiple && Array.isArray(result.value) && result.value.length === 0
            ? null : result.value;
          if (variable?.type === "float" && typeof outcomeValue === "number" && variable.precision !== undefined) {
            outcomeValue = roundHalfAwayFromZero(outcomeValue, variable.precision);
          }
        }
      } else if (result.status === "unknown") {
        outcomeStatus = "undecided";
        outcomeValue = null;
        outcomeSource = "rule";
        causes = missingCauses(result);
      } else {
        outcomeStatus = "error";
        outcomeValue = null;
        outcomeSource = "rule";
        errors.push({ target: node, ruleId: active, message: result.error.message });
      }
      break;
    }

    if (!active && outcomeStatus === "ok" && variable?.kind === "internal" && variable.default !== undefined) {
      outcomeValue = celInput(variable, variable.default);
      outcomeSource = "default";
    }
    if (variable) {
      if (outcomeStatus === "error") causes = errors.slice(errorStart).map((_, index) => errorStart + index);
      if (causes.length > 0) missingErrorCauses.set(variable.id, causes);
      if (outcomeStatus !== "error" && outcomeValue !== null) effectiveValues.set(variable.id, outcomeValue);
      else effectiveValues.delete(variable.id);
      variables[variable.id]!.value = publicValue(variable, outcomeValue);
      variables[variable.id]!.status = outcomeStatus === "error" ? "error"
        : outcomeValue === null ? "unknown" : "known";
      variables[variable.id]!.source = outcomeSource;
    }
    setTarget(node, rules, outcomeStatus, active);
  }

  for (const variable of model.variables) {
    if (variable.kind !== "parameter" || variable.choicesFrom === undefined) continue;
    const table = model.tables?.find((candidate) => candidate.id === variable.choicesFrom!.table);
    if (!table) continue;
    const rows = data[table.id] ?? [];
    const Row = tableRowClass(table);
    const choices: Array<{ id: string; nameKey: string | null; label?: string; available: boolean }> = [];
    let filterStatus: "ok" | "undecided" | "error" = "ok";
    const target = `${variable.id}.choices`;
    for (const rowValue of rows) {
      if (!rowValue || typeof rowValue !== "object" || Array.isArray(rowValue)) continue;
      const record = rowValue as Record<string, unknown>;
      const key = record[table.key];
      if (typeof key !== "string") continue;
      const converted: Record<string, unknown> = { ...record };
      for (const column of table.columns) {
        if (column.type === "int" && typeof record[column.id] === "number") {
          converted[column.id] = BigInt(record[column.id] as number);
        }
      }
      let available = true;
      if (variable.choicesFrom.when !== undefined) {
        const outcome = expressionEnv.evaluate(variable.choicesFrom.when, { ...context(), row: new Row(converted) });
        if (outcome.status === "error") {
          filterStatus = "error";
          errors.push({
            target,
            ruleId: null,
            message: `Table choice filter failed for row ${key}: ${outcome.error.message}`,
          });
        } else if (outcome.status === "unknown") {
          if (filterStatus === "ok") filterStatus = "undecided";
        } else if (typeof outcome.value === "boolean") {
          available = outcome.value;
        } else {
          filterStatus = "error";
          errors.push({ target, ruleId: null, message: `Table choice filter must evaluate to bool for row ${key}` });
        }
      }
      const textColumn = variable.choicesFrom.textColumn;
      const label = textColumn && typeof record[textColumn] === "string" ? record[textColumn] : undefined;
      choices.push({ id: key, nameKey: null, ...(label === undefined ? {} : { label }), available });
    }
    variables[variable.id]!.choices = choices;
    targets[target] = { rules: [], active: null, status: filterStatus };
    if (choices.length === 0 || !choices.some((choice) => choice.available)) {
      if (variable.mandatory && variables[variable.id]!.available && variables[variable.id]!.status === "unset") {
        warnings.push({ variable: variable.id, kind: "no_available_choice" });
      }
    }
  }

  for (const variable of model.variables) {
    if (variable.kind !== "parameter" || !Object.prototype.hasOwnProperty.call(inputs, variable.id)) continue;
    const state = variables[variable.id];
    if (!state?.available || state.status !== "known") continue;
    const value = state.value;
    if (typeof value === "number") {
      const min = state.min;
      const max = state.max;
      if (!(min !== null && max !== null && min > max)
        && ((min !== null && value < min) || (max !== null && value > max))) {
        const violatedTarget = min !== null && value < min
          ? `${variable.id}.min`
          : `${variable.id}.max`;
        addConflict({
          variable: variable.id,
          choice: null,
          kind: "out_of_range",
          ruleId: successfulRule(violatedTarget),
          causedBy: [],
          root: true,
        }, violatedTarget);
      }
    }

    if (typeof value === "string" && variable.format) {
      let valid = false;
      try {
        valid = new RegExp(`^(?:${variable.format})(?![\\s\\S])`, "u").test(value);
      } catch {
        valid = false;
      }
      if (!valid) {
        addConflict({
          variable: variable.id,
          choice: null,
          kind: "pattern_mismatch",
          ruleId: null,
          causedBy: [],
          root: true,
        }, null);
      }
    }

    if (variable.type === "choice" && (variable.choices || variable.choicesFrom)) {
      const selected = variable.multiple
        ? (Array.isArray(value) ? value : [])
        : (typeof value === "string" ? [value] : []);
      for (const choiceId of selected) {
        const choice = state.choices?.find((candidate) => candidate.id === choiceId);
        if (!choice) {
          addConflict({
            variable: variable.id,
            choice: variable.multiple ? choiceId : null,
            kind: "invalid_choice",
            ruleId: null,
            causedBy: [],
            root: true,
          }, null);
        } else if (!choice.available) {
          const target = variable.choicesFrom
            ? `${variable.id}.choices`
            : `${variable.id}.choices.${choiceId}.available`;
          addConflict({
            variable: variable.id,
            choice: variable.multiple ? choiceId : null,
            kind: "unavailable",
            ruleId: successfulRule(target),
            causedBy: [],
            root: true,
          }, target);
        }
      }
    }
  }

  for (const variable of model.variables) {
    if (variable.kind !== "parameter") continue;
    const { min, max } = variables[variable.id]!;
    if (min !== null && max !== null && min > max) {
      errors.push({ target: variable.id, ruleId: null, field: "bounds", message: `Minimum ${min} exceeds maximum ${max}` });
    }
  }

  const conflictingAvailable = new Set(
    conflicts
      .filter((conflict) => {
        const variable = model.variables.find((candidate) => candidate.id === conflict.variable);
        return variable && variables[conflict.variable]?.available;
      })
      .map((conflict) => conflict.variable),
  );
  for (const conflict of conflicts) variables[conflict.variable]!.tainted = true;

  for (const [index, conflict] of conflicts.entries()) {
    const target = conflictTargets[index];
    if (!target) continue;
    const visited = new Set<string>();
    const pending = [...(graph.edges.get(target) ?? [])];
    while (pending.length > 0) {
      const node = pending.pop()!;
      if (visited.has(node)) continue;
      visited.add(node);
      pending.push(...(graph.edges.get(node) ?? []));
    }
    conflict.causedBy = model.variables
      .filter((variable) => variable.id !== conflict.variable && conflictingAvailable.has(variable.id) && visited.has(variable.id))
      .map((variable) => variable.id);
    conflict.root = conflict.causedBy.length === 0;
  }

  const taintedNodes = new Set<string>();
  for (const id of conflictingAvailable) taintedNodes.add(id);
  const queue = [...taintedNodes];
  while (queue.length > 0) {
    const dependency = queue.shift();
    if (!dependency) break;
    for (const target of graph.nodes) {
      if (graph.edges.get(target)?.includes(dependency) && !taintedNodes.has(target)) {
        taintedNodes.add(target);
        queue.push(target);
      }
    }
  }
  for (const node of taintedNodes) {
    const variableId = /^([A-Za-z][A-Za-z0-9_]*)(?:\.|$)/.exec(node)?.[1];
    if (variableId && variables[variableId]) variables[variableId]!.tainted = true;
  }

  const erroredNodes = new Set(errors.filter((error) => error.field !== "bounds" && graph.nodes.includes(error.target))
    .map((error) => error.target));
  const errorDerivedNodes = new Set<string>();
  const errorQueue = [...erroredNodes];
  while (errorQueue.length > 0) {
    const dependency = errorQueue.shift()!;
    for (const target of graph.nodes) {
      if (graph.edges.get(target)?.includes(dependency) && !errorDerivedNodes.has(target)) {
        errorDerivedNodes.add(target);
        errorQueue.push(target);
      }
    }
  }
  for (const node of errorDerivedNodes) {
    const variableId = /^([A-Za-z][A-Za-z0-9_]*)(?:\.|$)/.exec(node)?.[1];
    if (variableId && variables[variableId]) variables[variableId]!.errorDerived = true;
  }

  const positions: ResultPosition[] = [];
  const itemRelevantVariables = new Set<string>();
  let totalMinorUnits: bigint | null = 0n;

  for (const item of model.items ?? []) {
    const expressions = [item.when, item.article, item.quantity, item.price, ...(Object.values(item.data ?? {}).map((entry) =>
      typeof entry === "string" ? entry : entry.textKey,
    ))].filter((expression): expression is string => typeof expression === "string");
    const origin = new Set<string>();
    for (const expression of expressions) {
      for (const variableId of expressionReferences(model, expression)) origin.add(variableId);
    }
    const originQueue = [...origin];
    while (originQueue.length > 0) {
      const target = originQueue.shift();
      if (!target) break;
      for (const dependency of graph.edges.get(target) ?? []) {
        if (!origin.has(dependency)) {
          origin.add(dependency);
          originQueue.push(dependency);
        }
      }
    }

    const tainted = expressions.some((expression) =>
      expressionReferences(model, expression).some((variableId) => taintedNodes.has(variableId)),
    );
    const errorDerived = expressions.some((expression) =>
      expressionReferences(model, expression).some((variableId) => erroredNodes.has(variableId) || errorDerivedNodes.has(variableId)),
    );

    if (item.when) {
      for (const id of expressionReferences(model, item.when)) itemRelevantVariables.add(id);
      const guard = expressionEnv.evaluate(item.when, context());
      if (guard.status === "success" && guard.value === false) continue;
      if (guard.status === "unknown") {
        totalMinorUnits = null;
        positions.push({
          id: item.id,
          status: missingCauses(guard).length > 0 ? "error" : "undetermined",
          article: null,
          nameKey: item.nameKey ?? `${item.id}.name`,
          descriptionKey: item.descriptionKey ?? `${item.id}.description`,
          quantity: null,
          unitPrice: null,
          total: null,
          data: Object.fromEntries(Object.keys(item.data ?? {}).map((key) => [key, null])),
          origin: model.variables.filter((variable) => variable.kind === "parameter" && origin.has(variable.id)).map((variable) => variable.id),
          tainted,
          errorDerived,
        });
        continue;
      }
      if (guard.status === "error" || (guard.status === "success" && typeof guard.value !== "boolean")) {
        totalMinorUnits = null;
        const message = guard.status === "error"
          ? guard.error.message
          : "Item guard must evaluate to bool";
        errors.push({ target: `position:${item.id}`, ruleId: null, message, field: "when" });
        positions.push({
          id: item.id,
          status: "error",
          article: null,
          nameKey: item.nameKey ?? `${item.id}.name`,
          descriptionKey: item.descriptionKey ?? `${item.id}.description`,
          quantity: null,
          unitPrice: null,
          total: null,
          data: Object.fromEntries(Object.keys(item.data ?? {}).map((key) => [key, null])),
          origin: model.variables.filter((variable) => variable.kind === "parameter" && origin.has(variable.id)).map((variable) => variable.id),
          tainted,
          errorDerived,
        });
        continue;
      }
    }

    for (const expression of expressions) {
      for (const id of expressionReferences(model, expression)) itemRelevantVariables.add(id);
    }
    let status: "ok" | "incomplete" | "error" = "ok";
    let article: string | null = null;
    let quantity: number | null = null;
    let unitPrice: number | null = null;
    let positionTotal: number | null = null;
    const dataOutput: Record<string, string | number | boolean | { textKey: string } | null> = {};

    const articleResult = expressionEnv.evaluate(item.article, context());
    if (articleResult.status === "success") {
      if (typeof articleResult.value === "string") article = articleResult.value;
      else { status = "error"; errors.push({ target: `position:${item.id}`, ruleId: null, message: "Article expression must return string", field: "article" }); }
    } else if (articleResult.status === "unknown") {
      if (missingCauses(articleResult).length > 0) status = "error";
      else if ((status as "ok" | "incomplete" | "error") !== "error") status = "incomplete";
    } else {
      status = "error";
      errors.push({ target: `position:${item.id}`, ruleId: null, message: articleResult.error.message, field: "article" });
    }

    const quantityResult = item.quantity
      ? expressionEnv.evaluate(item.quantity, context())
      : { status: "success" as const, value: 1n };
    if (quantityResult.status === "success") {
      if (typeof quantityResult.value === "bigint" && quantityResult.value >= 1n) {
        const exported = Number(quantityResult.value);
        if (quantityResult.value <= BigInt(Number.MAX_SAFE_INTEGER)) quantity = exported;
        else { status = "error"; errors.push({ target: `position:${item.id}`, ruleId: null, message: "Quantity exceeds safe export range", field: "quantity" }); }
      } else { status = "error"; errors.push({ target: `position:${item.id}`, ruleId: null, message: "Quantity must be an int >= 1", field: "quantity" }); }
    } else if (quantityResult.status === "unknown") {
      if (missingCauses(quantityResult).length > 0) status = "error";
      else if ((status as "ok" | "incomplete" | "error") !== "error") status = "incomplete";
    } else {
      status = "error";
      errors.push({ target: `position:${item.id}`, ruleId: null, message: quantityResult.error.message, field: "quantity" });
    }

    const priceResult = expressionEnv.evaluate(item.price, context());
    let lineMinorUnits: bigint | null = null;
    if (priceResult.status === "success") {
      if (typeof priceResult.value === "number" && Number.isFinite(priceResult.value)) {
        const precision = model.pricing?.pricePrecision ?? 2;
        unitPrice = roundHalfAwayFromZero(priceResult.value, precision);
        const minor = decimalToMinorUnits(unitPrice, precision);
        if (minor === null || exportMinorUnits(minor, precision) === null) {
          status = "error";
          unitPrice = null;
          errors.push({ target: `position:${item.id}`, ruleId: null, message: "Unit price is not safely representable", field: "price" });
        } else if (quantity !== null) {
          lineMinorUnits = minor * BigInt(quantity);
          positionTotal = exportMinorUnits(lineMinorUnits, precision);
          if (positionTotal === null) {
            status = "error";
            lineMinorUnits = null;
            errors.push({ target: `position:${item.id}`, ruleId: null, message: "Line total is not safely representable", field: "total" });
          }
        }
      } else {
        status = "error";
        errors.push({ target: `position:${item.id}`, ruleId: null, message: "Price expression must return finite double", field: "price" });
      }
    } else if (priceResult.status === "unknown") {
      if (missingCauses(priceResult).length > 0) status = "error";
      else if ((status as "ok" | "incomplete" | "error") !== "error") status = "incomplete";
    } else {
      status = "error";
      errors.push({ target: `position:${item.id}`, ruleId: null, message: priceResult.error.message, field: "price" });
    }

    for (const [key, entry] of Object.entries(item.data ?? {})) {
      const expression = typeof entry === "string" ? entry : entry.textKey;
      const value = expressionEnv.evaluate(expression, context());
      if (value.status === "success") {
        if (typeof entry === "object" && typeof value.value === "string") dataOutput[key] = { textKey: value.value };
        else if (typeof entry === "string" && typeof value.value === "bigint"
          && value.value >= BigInt(Number.MIN_SAFE_INTEGER) && value.value <= BigInt(Number.MAX_SAFE_INTEGER)) dataOutput[key] = Number(value.value);
        else if (typeof entry === "string" && (typeof value.value === "string" || typeof value.value === "number" || typeof value.value === "boolean")) dataOutput[key] = value.value;
        else {
          status = "error";
          dataOutput[key] = null;
          errors.push({ target: `position:${item.id}`, ruleId: null, message: "Invalid item data value", field: "data", dataKey: key });
        }
      } else if (value.status === "unknown") {
        dataOutput[key] = null;
        if (missingCauses(value).length > 0) status = "error";
      }
      else {
        status = "error";
        dataOutput[key] = null;
        errors.push({ target: `position:${item.id}`, ruleId: null, message: value.error.message, field: "data", dataKey: key });
      }
    }

    if (status !== "error" && (article === null || quantity === null || unitPrice === null)) status = "incomplete";
    if (status === "ok" && lineMinorUnits !== null) {
      if (totalMinorUnits !== null) totalMinorUnits += lineMinorUnits;
    } else if (status !== "ok") {
      totalMinorUnits = null;
    }

    positions.push({
      id: item.id,
      status,
      article,
      nameKey: item.nameKey ?? `${item.id}.name`,
      descriptionKey: item.descriptionKey ?? `${item.id}.description`,
      quantity,
      unitPrice,
      total: positionTotal,
      data: dataOutput,
      origin: model.variables.filter((variable) => variable.kind === "parameter" && origin.has(variable.id)).map((variable) => variable.id),
      tainted,
      errorDerived,
    });
  }

  if (!model.items || model.items.length === 0) totalMinorUnits = 0n;
  if (totalMinorUnits !== null && exportMinorUnits(totalMinorUnits, model.pricing?.pricePrecision ?? 2) === null) {
    totalMinorUnits = null;
    errors.push({ target: "result:total", ruleId: null, message: "Aggregate total is not safely representable", field: "total" });
  }

  const variableOrder = new Map(model.variables.map((variable, index) => [variable.id, index]));
  const conflictKindOrder: Record<Conflict["kind"], number> = {
    out_of_range: 0, pattern_mismatch: 1, unavailable: 2, invalid_choice: 3,
  };
  const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
  conflicts.sort((a, b) => {
    const variableDifference = (variableOrder.get(a.variable) ?? 0) - (variableOrder.get(b.variable) ?? 0);
    if (variableDifference) return variableDifference;
    const kindDifference = conflictKindOrder[a.kind] - conflictKindOrder[b.kind];
    if (kindDifference) return kindDifference;
    if (a.choice === null || b.choice === null) return a.choice === b.choice ? 0 : a.choice === null ? -1 : 1;
    const selected = inputs[a.variable];
    if (Array.isArray(selected)) return selected.indexOf(a.choice) - selected.indexOf(b.choice);
    return compareText(a.choice, b.choice);
  });
  errors.sort((a, b) => compareText(a.target, b.target)
    || compareText(a.field ?? "", b.field ?? "")
    || compareText(a.dataKey ?? "", b.dataKey ?? "")
    || compareText(a.ruleId ?? "", b.ruleId ?? "")
    || compareText(a.message, b.message));
  warnings.sort((a, b) => (variableOrder.get(a.variable) ?? 0) - (variableOrder.get(b.variable) ?? 0)
    || (a.kind === "default_rejected" ? conflictKindOrder[a.reason] : 4)
      - (b.kind === "default_rejected" ? conflictKindOrder[b.reason] : 4));

  const blockers: Blocker[] = [];
  for (const id of questionOrder(model)) {
    const variable = model.variables.find((candidate) => candidate.id === id);
    if (!variable || variable.kind !== "parameter" || !variable.mandatory) continue;
    if (!variables[id]!.available) continue;
    if (variables[id]!.status === "unset" || variables[id]!.status === "unknown") {
      blockers.push({ kind: "open_mandatory", ref: id });
    }
  }
  for (const [conflictIndex, conflict] of conflicts.entries()) {
    blockers.push({ kind: "conflict", ref: conflict.variable, conflictIndex });
  }
  const relevantNodes = new Set(itemRelevantVariables);
  for (const variable of model.variables) {
    if (variable.kind !== "parameter") relevantNodes.add(variable.id);
    else {
      relevantNodes.add(`${variable.id}.available`);
      if (variables[variable.id]!.available) {
        relevantNodes.add(variable.id);
        for (const node of graph.nodes) {
          if (node.startsWith(`${variable.id}.`)) relevantNodes.add(node);
        }
      }
    }
  }
  const relevantQueue = [...relevantNodes];
  while (relevantQueue.length > 0) {
    const node = relevantQueue.pop()!;
    for (const dependency of graph.edges.get(node) ?? []) {
      if (!relevantNodes.has(dependency)) {
        relevantNodes.add(dependency);
        relevantQueue.push(dependency);
      }
    }
  }
  for (const [errorIndex, error] of errors.entries()) {
    if (error.field === "bounds" && !variables[error.target]?.available) {
      const declaration = model.variables.find((variable) => variable.id === error.target);
      if (declaration?.default === undefined || !relevantNodes.has(error.target)) continue;
    }
    if (error.field !== "bounds" && graph.nodes.includes(error.target) && !relevantNodes.has(error.target)) continue;
    blockers.push({ kind: "error", ref: error.target, errorIndex });
  }
  for (const position of positions) {
    if (position.status === "undetermined" || position.status === "incomplete") {
      blockers.push({ kind: "position", ref: `position:${position.id}`, status: position.status });
    }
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
    positions,
    totalMinorUnits,
  };
}

export function buildResult(model: Model, evaluation: Evaluation, status: ResultStatus): Result {
  if (status === "final" && !evaluation.state.completion.canFinish) {
    throw new Error("Cannot build a final result for an evaluation that cannot finish");
  }

  const precision = model.pricing?.pricePrecision ?? 2;

  let total: number | null = null;
  if (evaluation.totalMinorUnits !== null) total = exportMinorUnits(evaluation.totalMinorUnits, precision);
  if (evaluation.positions.some((position) => position.status !== "ok")) total = null;

  return {
    status,
    currency: model.pricing?.currency ?? null,
    items: evaluation.positions.map((position) => {
      if (position.status !== "ok") {
        return {
          ...position,
          quantity: position.quantity,
          unitPrice: position.unitPrice,
          total: position.total,
        };
      }
      return position;
    }),
    total,
    conflicts: evaluation.state.conflicts,
    errors: evaluation.state.errors,
  };
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean" || typeof value === "number") return JSON.stringify(value);
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort(compareText);
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return "null";
}

function structurallyEqual(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function listDelta<T>(before: T[], after: T[]): { added: T[]; removed: T[] } {
  const remainingBefore = [...before];
  const remainingAfter = [...after];
  const removed: T[] = [];
  const added: T[] = [];

  for (let beforeIndex = 0; beforeIndex < remainingBefore.length; beforeIndex += 1) {
    const beforeValue = remainingBefore[beforeIndex]!;
    const afterIndex = remainingAfter.findIndex((afterValue) => structurallyEqual(beforeValue, afterValue));
    if (afterIndex >= 0) {
      remainingAfter.splice(afterIndex, 1);
    } else {
      removed.push(beforeValue);
    }
  }
  for (let afterIndex = 0; afterIndex < remainingAfter.length; afterIndex += 1) {
    added.push(remainingAfter[afterIndex]!);
  }
  return { added, removed };
}

function entityChanges<T>(
  before: Record<string, T>,
  after: Record<string, T>,
): { id: string; before: T | null; after: T | null }[] {
  const ids = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort(compareText);
  const changes: { id: string; before: T | null; after: T | null }[] = [];
  for (const id of ids) {
    const beforeEntity = Object.hasOwn(before, id) ? before[id]! : null;
    const afterEntity = Object.hasOwn(after, id) ? after[id]! : null;
    if (beforeEntity === null && afterEntity === null) continue;
    if (beforeEntity !== null && afterEntity !== null && structurallyEqual(beforeEntity, afterEntity)) continue;
    changes.push({ id, before: beforeEntity, after: afterEntity });
  }
  return changes;
}

export function diffState(before: State, after: State): StateDiff {
  const sections = structurallyEqual(before.sections, after.sections)
    ? null
    : { before: before.sections, after: after.sections };
  const completion = structurallyEqual(before.completion, after.completion)
    ? null
    : { before: before.completion, after: after.completion };
  return {
    variables: entityChanges(before.variables, after.variables),
    targets: entityChanges(before.targets, after.targets),
    sections,
    conflicts: listDelta(before.conflicts, after.conflicts),
    errors: listDelta(before.errors, after.errors),
    warnings: listDelta(before.warnings, after.warnings),
    completion,
  };
}

export function diffResult(before: Result, after: Result): ResultDiff {
  const beforeItems = Object.fromEntries(before.items.map((item) => [item.id, item]));
  const afterItems = Object.fromEntries(after.items.map((item) => [item.id, item]));
  const beforeOrder = before.items.map((item) => item.id);
  const afterOrder = after.items.map((item) => item.id);
  return {
    items: entityChanges(beforeItems, afterItems),
    itemOrder: structurallyEqual(beforeOrder, afterOrder) ? null : { before: beforeOrder, after: afterOrder },
    currency: structurallyEqual(before.currency, after.currency)
      ? null
      : { before: before.currency, after: after.currency },
    total: structurallyEqual(before.total, after.total)
      ? null
      : { before: before.total, after: after.total },
    conflicts: listDelta(before.conflicts, after.conflicts),
    errors: listDelta(before.errors, after.errors),
  };
}
