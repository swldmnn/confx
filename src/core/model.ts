import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { isAlias, isMap, isScalar, parseDocument, visit, type Document, type Node } from "yaml";
import { z } from "zod";
import { ConfxError } from "./errors.js";
import { compileDependencyGraph, expressionReferences } from "./evaluation.js";
import { INT_MAX, celTypeForVariable, createExpressionEnvironment, roundHalfAwayFromZero } from "./expression.js";
import type { DataIssue, ValidationDiagnostic } from "./contracts/audit.js";
import type {
  Fallback,
  LocalizedResultPosition,
  LocalizedSectionState,
  LocalizedVariableState,
  Result,
  State,
} from "./contracts/state.js";

export const Id = z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/);
export type Id = z.infer<typeof Id>;

export const Choice = z.strictObject({
  id: Id,
  nameKey: z.string().optional(),
});
export type Choice = z.infer<typeof Choice>;

export const ChoicesFrom = z.strictObject({
  table: Id,
  when: z.string().optional(),
  textColumn: Id.optional(),
});
export type ChoicesFrom = z.infer<typeof ChoicesFrom>;

export const Variable = z.strictObject({
  id: Id,
  kind: z.enum(["parameter", "internal", "output"]),
  type: z.enum(["int", "float", "string", "bool", "choice"]),
  section: Id.optional(),
  nameKey: z.string().optional(),
  descriptionKey: z.string().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  format: z.string().optional(),
  precision: z.int().min(0).max(12).optional(),
  choices: z.array(Choice).optional(),
  choicesFrom: ChoicesFrom.optional(),
  multiple: z.boolean().optional(),
  mandatory: z.boolean().optional(),
  default: z.union([z.number(), z.string(), z.boolean(), z.array(z.string())]).optional(),
  order: z.number().optional(),
}).superRefine((variable, ctx) => {
  if (variable.kind === "parameter") {
    if (variable.type === "choice") {
      if ((variable.choices === undefined) === (variable.choicesFrom === undefined)) {
        ctx.addIssue({ code: "custom", message: "A choice parameter must declare exactly one of choices or choicesFrom", path: ["choices"] });
      }
    } else if (variable.choices !== undefined || variable.choicesFrom !== undefined || variable.multiple !== undefined) {
      ctx.addIssue({ code: "custom", message: "choices fields are only allowed for choice variables", path: ["choices"] });
    }
  } else if (variable.choices !== undefined || variable.choicesFrom !== undefined || variable.multiple !== undefined) {
    if (variable.type !== "choice") {
      ctx.addIssue({ code: "custom", message: "choices fields are only allowed for choice variables", path: ["choices"] });
    }
  }
  if (variable.kind !== "parameter" && (variable.min !== undefined || variable.max !== undefined || variable.format !== undefined || variable.mandatory !== undefined || variable.order !== undefined)) {
    ctx.addIssue({ code: "custom", message: "Parameter-only field used by non-parameter variable", path: ["kind"] });
  }
  if (variable.type !== "int" && variable.type !== "float" && (variable.min !== undefined || variable.max !== undefined)) {
    ctx.addIssue({ code: "custom", message: "min/max are only allowed for int or float variables", path: ["min"] });
  }
  if (variable.type !== "float" && variable.precision !== undefined) {
    ctx.addIssue({ code: "custom", message: "precision is only allowed for float variables", path: ["precision"] });
  }
  if (variable.type !== "string" && variable.format !== undefined) {
    ctx.addIssue({ code: "custom", message: "format is only allowed for string variables", path: ["format"] });
  }
  if (variable.choicesFrom !== undefined && variable.kind !== "parameter") {
    ctx.addIssue({ code: "custom", message: "choicesFrom is only allowed for parameters", path: ["choicesFrom"] });
  }
  if (variable.min !== undefined && variable.max !== undefined && variable.min > variable.max) {
    ctx.addIssue({ code: "custom", message: "min must not exceed max", path: ["min"] });
  }
  if (variable.type === "int" && (variable.default !== undefined)) {
    if (typeof variable.default === "number" && (!Number.isSafeInteger(variable.default) || variable.default % 1 !== 0)) {
      ctx.addIssue({ code: "custom", message: "Integer default must be a safe integer", path: ["default"] });
    }
  }
  if (variable.type === "float" && typeof variable.default === "number" && !Number.isFinite(variable.default)) {
    ctx.addIssue({ code: "custom", message: "Float default must be finite", path: ["default"] });
  }
});
export type Variable = z.infer<typeof Variable>;

export const Section = z.strictObject({
  id: Id,
  parent: Id.optional(),
  order: z.number().optional(),
  nameKey: z.string().optional(),
  descriptionKey: z.string().optional(),
});
export type Section = z.infer<typeof Section>;

export const Rule = z.strictObject({
  id: Id.optional(),
  target: z.string(),
  when: z.string().optional(),
  expr: z.string(),
});
export type Rule = z.infer<typeof Rule>;

export const TableColumn = z.strictObject({
  id: Id,
  type: z.enum(["int", "float", "string", "bool"]),
});
export type TableColumn = z.infer<typeof TableColumn>;

export const Table = z.strictObject({
  id: Id,
  key: Id,
  columns: z.array(TableColumn).min(1),
  source: z.string().optional(),
});
export type Table = z.infer<typeof Table>;

export const Pricing = z.strictObject({
  currency: z.string(),
  pricePrecision: z.int().min(0).max(6).optional(),
});
export type Pricing = z.infer<typeof Pricing>;

export const TextDataEntry = z.strictObject({ textKey: z.string() });
export const Item = z.strictObject({
  id: Id,
  when: z.string().optional(),
  article: z.string(),
  quantity: z.string().optional(),
  price: z.string(),
  data: z.record(z.string(), z.union([z.string(), TextDataEntry])).optional(),
  nameKey: z.string().optional(),
  descriptionKey: z.string().optional(),
});
export type Item = z.infer<typeof Item>;

export const Model = z.strictObject({
  schemaVersion: z.number(),
  model: Id.optional(),
  modelVersion: z.string(),
  nameKey: z.string().optional(),
  descriptionKey: z.string().optional(),
  defaultLocale: z.string().optional(),
  translations: z.record(z.string(), z.string()).optional(),
  sections: z.array(Section).optional(),
  variables: z.array(Variable).min(1),
  rules: z.array(Rule).optional(),
  pricing: Pricing.optional(),
  items: z.array(Item).optional(),
  tables: z.array(Table).optional(),
}).superRefine((model, ctx) => {
  if (model.translations !== undefined) {
    if (model.defaultLocale === undefined) {
      ctx.addIssue({ code: "custom", message: "defaultLocale is required when translations are declared", path: ["defaultLocale"] });
    } else if (!Object.prototype.hasOwnProperty.call(model.translations, model.defaultLocale)) {
      ctx.addIssue({ code: "custom", message: "defaultLocale must be a key of translations", path: ["defaultLocale"] });
    }
  }
  if (model.items !== undefined && model.pricing === undefined) {
    ctx.addIssue({ code: "custom", message: "pricing is required when items are declared", path: ["pricing"] });
  }
});
export type Model = z.infer<typeof Model>;

export type LoadOptions = Record<string, string>;

const RESERVED_IDS = new Set([
  "set", "row", "min", "max", "round", "abs",
  "true", "false", "null", "in", "as", "break", "const", "continue", "else", "for",
  "function", "if", "import", "let", "loop", "package", "namespace", "return", "var",
  "void", "while",
  "int", "uint", "double", "string", "bool", "bytes", "list", "map", "type", "null_type", "dyn",
  "cel", "google", "optional",
  "size", "has", "all", "exists", "exists_one", "map", "filter", "matches", "contains",
  "startsWith", "endsWith", "timestamp", "duration",
]);

const TEXT_KEY_SYMBOL = Symbol("confx.translationContents");
const CORE_YAML_TAGS = new Set([
  "tag:yaml.org,2002:str", "tag:yaml.org,2002:int", "tag:yaml.org,2002:float",
  "tag:yaml.org,2002:bool", "tag:yaml.org,2002:null", "tag:yaml.org,2002:map", "tag:yaml.org,2002:seq",
]);

export function getTranslationContents(model: Model): Record<string, string> {
  return (model as Model & { [TEXT_KEY_SYMBOL]?: Record<string, string> })[TEXT_KEY_SYMBOL] ?? {};
}

function diagnostic(
  code: ValidationDiagnostic["code"],
  message: string,
  path: Array<string | number> = [],
  source: "model" | "translation" = "model",
  locale: string | null = null,
): ValidationDiagnostic {
  return { severity: "error", code, source, locale, path, message, line: null, column: null };
}

function sortDiagnostics(diagnostics: ValidationDiagnostic[]): ValidationDiagnostic[] {
  const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
  return diagnostics.sort((a, b) =>
    compare(a.source, b.source)
    || compare(a.locale ?? "", b.locale ?? "")
    || compare(JSON.stringify(a.path), JSON.stringify(b.path))
    || compare(a.code, b.code)
    || compare(a.severity, b.severity)
    || compare(a.message, b.message));
}

function presenceAccesses(ast: unknown): Array<string | null> {
  const found: Array<string | null> = [];
  const visitNode = (node: unknown): void => {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const value of node) visitNode(value);
      return;
    }
    const expression = node as { op?: string; args?: unknown };
    if ((expression.op === "." || expression.op === "[]") && Array.isArray(expression.args)) {
      const [base, key] = expression.args as [{ op?: string; args?: unknown }, unknown];
      if (base?.op === "id" && base.args === "set") {
        if (expression.op === "." && typeof key === "string") found.push(key);
        else if (typeof key === "object" && key !== null && "op" in key && key.op === "value"
          && "args" in key && typeof key.args === "string") found.push(key.args);
        else found.push(null);
        return;
      }
    }
    visitNode(expression.args);
  };
  visitNode(ast);
  return found;
}

function choiceLiterals(ast: unknown, variables: Variable[]): Array<{ variable: string; value: string }> {
  const found: Array<{ variable: string; value: string }> = [];
  type Node = { op?: string; args?: unknown };
  const add = (identifier: Node | undefined, literal: Node | undefined): void => {
    if (identifier?.op !== "id" || typeof identifier.args !== "string" || literal?.op !== "value" || typeof literal.args !== "string") return;
    const variable = variables.find((entry) => entry.id === identifier.args && entry.type === "choice" && entry.choices !== undefined);
    if (variable && !variable.choices?.some((choice) => choice.id === literal.args)) found.push({ variable: variable.id, value: literal.args });
  };
  const visitNode = (node: unknown): void => {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const entry of node) visitNode(entry);
      return;
    }
    const expression = node as Node;
    if (Array.isArray(expression.args)) {
      const [left, right] = expression.args as [Node | undefined, Node | undefined];
      if (expression.op === "==" || expression.op === "!=") {
        add(left, right);
        add(right, left);
      } else if (expression.op === "in") {
        add(right, left);
        if (right?.op === "list" && Array.isArray(right.args)) {
          for (const literal of right.args) add(left, literal as Node);
        }
      }
    }
    visitNode(expression.args);
  };
  visitNode(ast);
  return found;
}

function stringLiterals(ast: unknown, found: Set<string>): void {
  if (ast === null || typeof ast !== "object") return;
  if (Array.isArray(ast)) {
    for (const entry of ast) stringLiterals(entry, found);
    return;
  }
  const node = ast as { op?: string; args?: unknown };
  if (node.op === "value" && typeof node.args === "string") found.add(node.args);
  else stringLiterals(node.args, found);
}

function hasOutOfRangeIntegerLiteral(ast: unknown, negated = false): boolean {
  if (ast === null || typeof ast !== "object") return false;
  if (Array.isArray(ast)) return ast.some((entry) => hasOutOfRangeIntegerLiteral(entry));
  const node = ast as { op?: string; args?: unknown };
  if (node.op === "value" && typeof node.args === "bigint") {
    return node.args > INT_MAX + (negated ? 1n : 0n) || node.args < -INT_MAX - 1n;
  }
  return hasOutOfRangeIntegerLiteral(node.args, node.op === "-_");
}

function restrictedYaml(text: string, source: "model" | "translation" = "model", locale: string | null = null): { value: unknown; document: Document } {
  const document = parseDocument(text, {
    uniqueKeys: true,
    version: "1.2",
    schema: "core",
    merge: false,
    intAsBigInt: true,
  });

  const issues: string[] = [];
  for (const error of document.errors) issues.push(error.message);

  visit(document.contents as Node | null, (_key, node) => {
    if (node === null) return;
    const current = node as Node;
    if (isAlias(current)) {
      issues.push("YAML aliases are not allowed");
      return;
    }
    if (current.anchor) {
      issues.push("YAML anchors are not allowed");
    }
    if (current.tag && !CORE_YAML_TAGS.has(current.tag)) {
      issues.push("Custom YAML tags are not allowed");
    }
    if (isMap(current)) {
      for (const pair of current.items) {
        if (isScalar(pair.key)) {
          if (typeof pair.key.value !== "string" || pair.key.tag === "tag:yaml.org,2002:merge") {
            issues.push("YAML mapping keys must be strings");
          }
          if (pair.key.value === "<<") issues.push("YAML merge keys are not allowed");
        } else {
          issues.push("YAML mapping keys must be strings");
        }
      }
    }
    if (isScalar(current)) {
      if (typeof current.value === "number") {
        if (!Number.isFinite(current.value)) issues.push("Non-finite YAML numbers are not allowed");
      } else if (typeof current.value === "bigint") {
        if (current.value < BigInt(Number.MIN_SAFE_INTEGER) || current.value > BigInt(Number.MAX_SAFE_INTEGER)) {
          issues.push("YAML integers must be within the safe integer range");
        } else current.value = Number(current.value);
      }
    }
  });

  if (issues.length > 0) {
    throw new ConfxError("model_invalid", "Invalid YAML", {
      diagnostics: sortDiagnostics(issues.map((message) => diagnostic("yaml_parse", message, [], source, locale))),
    });
  }

  let value: unknown;
  try {
    value = document.toJS();
  } catch (error) {
    throw new ConfxError("model_invalid", "Invalid YAML", {
      diagnostics: [diagnostic("yaml_parse", error instanceof Error ? error.message : "YAML parsing failed", [], source, locale)],
    });
  }
  return { value, document };
}

function parseTranslations(text: string, locale: string): Record<string, string> {
  const parsed = restrictedYaml(text, "translation", locale).value;
  if (!isPlainObject(parsed)) {
    throw new ConfxError("model_invalid", "Invalid translation YAML", {
      diagnostics: [diagnostic("yaml_parse", "Translation file must be a flat string map", [], "translation", locale)],
    });
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof key !== "string" || typeof value !== "string") {
      throw new ConfxError("model_invalid", "Invalid translation YAML", {
        diagnostics: [diagnostic("schema", "Translation keys and values must be strings", [], "translation", locale)],
      });
    }
  }
  return parsed as Record<string, string>;
}

export type LocalizedState = Omit<State, "variables" | "sections"> & {
  variables: Record<string, LocalizedVariableState>;
  sections: LocalizedSectionState[];
  fallbacks: Fallback[];
};

export type LocalizedResult = Omit<Result, "items"> & {
  items: LocalizedResultPosition[];
  fallbacks: Fallback[];
};

function textResolver(model: Model, locale: string | null): {
  resolveText: (key: string) => string;
  hasText: (key: string) => boolean;
  fallbacks: Map<string, Fallback>;
} {
  const translations = model.translations;
  if (locale !== null && (!translations || !Object.hasOwn(translations, locale))) {
    throw new ConfxError("invalid_argument", "Unsupported locale", { argument: "locale", reason: "unsupported" });
  }

  const contents = getTranslationContents(model);
  const parsedLocale: Record<string, Record<string, string>> = Object.create(null);
  for (const [declaredLocale, content] of Object.entries(contents)) {
    parsedLocale[declaredLocale] = parseTranslations(content, declaredLocale);
  }
  const requested = locale === null ? {} : (parsedLocale[locale] ?? {});
  const defaultLocale = model.defaultLocale;
  const fallbackLocale = defaultLocale ? (parsedLocale[defaultLocale] ?? {}) : {};
  const fallbacks = new Map<string, Fallback>();

  const resolveText = (key: string): string => {
    if (Object.hasOwn(requested, key)) return requested[key]!;
    if (Object.hasOwn(fallbackLocale, key)) {
      if (!fallbacks.has(key)) {
        fallbacks.set(key, { key, requested: locale ?? "und", usedLocale: defaultLocale ?? null });
      }
      return fallbackLocale[key]!;
    }
    if (!fallbacks.has(key)) {
      fallbacks.set(key, { key, requested: locale ?? "und", usedLocale: null });
    }
    return key;
  };
  return {
    resolveText,
    hasText: (key) => Object.hasOwn(requested, key) || Object.hasOwn(fallbackLocale, key),
    fallbacks,
  };
}

export function localizeModelMetadata(model: Model, locale: string | null): {
  name: string;
  description?: string;
  fallbacks: Fallback[];
} {
  const { resolveText, hasText, fallbacks } = textResolver(model, locale);
  const name = resolveText(model.nameKey ?? "model.name");
  const descriptionKey = model.descriptionKey ?? "model.description";
  const description = model.descriptionKey !== undefined || hasText(descriptionKey)
    ? resolveText(descriptionKey)
    : undefined;
  return { name, ...(description === undefined ? {} : { description }), fallbacks: [...fallbacks.values()] };
}

export function localize(model: Model, stateOrResult: State | Result, locale: string): LocalizedState | LocalizedResult {
  const { resolveText, fallbacks } = textResolver(model, locale);

  if ("variables" in stateOrResult) {
    const state = structuredClone(stateOrResult);
    const variables: Record<string, LocalizedVariableState> = {};
    for (const [id, variable] of Object.entries(state.variables)) {
      variables[id] = {
        ...variable,
        name: resolveText(variable.nameKey),
        description: resolveText(variable.descriptionKey),
        choices: variable.choices?.map((choice) => ({
          ...choice,
          name: choice.label !== undefined
            ? choice.label
            : choice.nameKey === null
              ? choice.id
              : resolveText(choice.nameKey),
        })),
      };
    }

    const localizeSection = (section: State["sections"][number]): LocalizedSectionState => ({
      ...section,
      name: resolveText(section.nameKey),
      description: resolveText(section.descriptionKey),
      children: section.children.map(localizeSection),
    });

    return {
      ...state,
      variables,
      sections: state.sections.map(localizeSection),
      fallbacks: [...fallbacks.values()],
    };
  }

  const result = structuredClone(stateOrResult);
  const items: LocalizedResultPosition[] = result.items.map((item) => ({
    ...item,
    name: resolveText(item.nameKey),
    description: resolveText(item.descriptionKey),
    data: Object.fromEntries(Object.entries(item.data).map(([key, entry]) => [
      key,
      typeof entry === "object" && entry !== null && "textKey" in entry
        ? resolveText(entry.textKey)
        : entry,
    ])),
  }));

  return { ...result, items, fallbacks: [...fallbacks.values()] };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function loadModel(yamlText: string, translations: LoadOptions = {}): Model {
  const parsed = restrictedYaml(yamlText).value;
  if (!isPlainObject(parsed)) {
    throw new ConfxError("model_invalid", "Invalid model", {
      diagnostics: [diagnostic("schema", "Model must be a YAML mapping")],
    });
  }
  if (!Object.prototype.hasOwnProperty.call(parsed, "schemaVersion")) {
    throw new ConfxError("model_invalid", "Invalid model", {
      diagnostics: [diagnostic("schema", "schemaVersion is required", ["schemaVersion"])],
    });
  }
  if (typeof parsed.schemaVersion !== "number" || !Number.isInteger(parsed.schemaVersion)) {
    throw new ConfxError("model_invalid", "Invalid model", {
      diagnostics: [diagnostic("schema", "schemaVersion must be an integer", ["schemaVersion"])],
    });
  }
  if (parsed.schemaVersion !== 1) {
    throw new ConfxError("unsupported_schema_version", "Unsupported model schema version", {
      declared: parsed.schemaVersion,
      supported: [1],
    });
  }

  const result = Model.safeParse(parsed);
  if (!result.success) {
    const diagnostics = sortDiagnostics(result.error.issues.map((issue) =>
      diagnostic("schema", issue.message, issue.path.map((part) => typeof part === "number" ? part : String(part))),
    ));
    throw new ConfxError("model_invalid", "Invalid model", { diagnostics });
  }

  const model = result.data;
  if (model.schemaVersion !== 1) {
    throw new ConfxError("unsupported_schema_version", "Unsupported model schema version", {
      declared: model.schemaVersion,
      supported: [1],
    });
  }

  const parsedTranslations: Record<string, string> = {};
  const translationDiagnostics: ValidationDiagnostic[] = [];
  for (const [locale, content] of Object.entries(translations)) {
    try {
      parseTranslations(content, locale);
      parsedTranslations[locale] = content;
    } catch (error) {
      if (!(error instanceof ConfxError) || error.code !== "model_invalid" || !error.details) throw error;
      translationDiagnostics.push(...error.details.diagnostics);
    }
  }
  if (translationDiagnostics.length > 0) {
    throw new ConfxError("model_invalid", "Invalid translations", { diagnostics: sortDiagnostics(translationDiagnostics) });
  }
  Object.defineProperty(model, TEXT_KEY_SYMBOL, {
    value: parsedTranslations,
    enumerable: false,
    writable: false,
  });
  return model;
}

export function validateModel(model: Model | string, translations: LoadOptions = {}): ValidationDiagnostic[] {
  let loaded: Model;
  if (typeof model === "string") {
    loaded = loadModel(model, translations);
  } else {
    loaded = model;
  }

  const diagnostics: ValidationDiagnostic[] = [];
  const variables = loaded.variables;
  const sections = loaded.sections ?? [];
  const rules = loaded.rules ?? [];
  const tables = loaded.tables ?? [];
  const items = loaded.items ?? [];
  const textKeyLiterals = new Set<string>();

  const ids = new Set<string>();
  const addSharedId = (id: string, kind: string, path: Array<string | number>): void => {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(id) || RESERVED_IDS.has(id)) {
      diagnostics.push(diagnostic("invalid_id", `Reserved or invalid ${kind} id: ${id}`, path));
      return;
    }
    if (ids.has(id)) diagnostics.push(diagnostic("duplicate_id", `Duplicate id: ${id}`, path));
    ids.add(id);
  };

  for (const [index, variable] of variables.entries()) {
    addSharedId(variable.id, "variable", ["variables", index, "id"]);
  }
  for (const [index, section] of sections.entries()) {
    addSharedId(section.id, "section", ["sections", index, "id"]);
  }
  const sectionVisited = new Set<string>();
  for (const [index, section] of sections.entries()) {
    const ancestors = new Set<string>();
    let current: Section | undefined = section;
    while (current && !sectionVisited.has(current.id)) {
      if (ancestors.has(current.id)) {
        diagnostics.push(diagnostic("section_cycle", `Section cycle involving ${current.id}`, ["sections", index]));
        break;
      }
      ancestors.add(current.id);
      current = sections.find((candidate) => candidate.id === current?.parent);
    }
    for (const id of ancestors) sectionVisited.add(id);
  }
  for (const [index, item] of items.entries()) {
    addSharedId(item.id, "item", ["items", index, "id"]);
  }
  for (const [index, table] of tables.entries()) {
    addSharedId(table.id, "table", ["tables", index, "id"]);
  }

  for (const [index, variable] of variables.entries()) {
    let format: RegExp | undefined;
    if (variable.format !== undefined) {
      try {
        new RegExp(variable.format, "u");
        format = new RegExp(`^(?:${variable.format})(?![\\s\\S])`, "u");
      } catch {
        diagnostics.push(diagnostic("invalid_regex", `Invalid format regex: ${variable.format}`, ["variables", index, "format"]));
      }
    }
    if (variable.type === "choice" && variable.choices) {
      const choiceIds = new Set<string>();
      for (const [choiceIndex, choice] of variable.choices.entries()) {
        if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(choice.id) || RESERVED_IDS.has(choice.id)) {
          diagnostics.push(diagnostic("invalid_id", `Invalid choice id: ${choice.id}`, ["variables", index, "choices", choiceIndex, "id"]));
        }
        if (choiceIds.has(choice.id)) {
          diagnostics.push(diagnostic("duplicate_id", `Duplicate choice id: ${choice.id}`, ["variables", index, "choices", choiceIndex, "id"]));
        }
        choiceIds.add(choice.id);
      }
    }
    if (variable.type === "choice" && variable.choices === undefined && variable.choicesFrom === undefined) {
      diagnostics.push(diagnostic("invalid_field", `Choice variable ${variable.id} requires choices`, ["variables", index, "choices"]));
    }
    if (variable.default !== undefined) {
      const value = variable.default;
      const isValidType = variable.type === "int" ? typeof value === "number" && Number.isSafeInteger(value)
        : variable.type === "float" ? typeof value === "number" && Number.isFinite(value)
          : variable.type === "bool" ? typeof value === "boolean"
            : variable.type === "choice" && variable.multiple ? Array.isArray(value)
              : typeof value === "string";
      let valid = isValidType && variable.kind !== "output";
      if (typeof value === "number") {
        valid &&= (variable.min === undefined || value >= variable.min) && (variable.max === undefined || value <= variable.max);
        if (variable.kind === "internal" && variable.type === "float" && variable.precision !== undefined
          && !rules.some((rule) => rule.target === variable.id)) {
          valid &&= roundHalfAwayFromZero(value, variable.precision) === value;
        }
      }
      if (typeof value === "string" && format) valid &&= format.test(value);
      if (variable.type === "choice" && isValidType) {
        const selected = Array.isArray(value) ? value : [value];
        valid &&= selected.length > 0 && new Set(selected).size === selected.length;
        if (variable.choices) valid &&= selected.every((id) => variable.choices!.some((choice) => choice.id === id));
      }
      if (!valid) {
        diagnostics.push(diagnostic("invalid_default", `Invalid default for ${variable.id}`, ["variables", index, "default"]));
      }
    }
    if (variable.type === "int") {
      for (const field of ["min", "max"] as const) {
        const bound = variable[field];
        if (bound !== undefined && !Number.isSafeInteger(bound)) {
          diagnostics.push(diagnostic("invalid_field", `Integer ${field} must be a safe integer`, ["variables", index, field]));
        }
      }
    }
    if (variable.kind === "internal" && !rules.some((rule) => rule.target === variable.id) && variable.default === undefined) {
      diagnostics.push(diagnostic("invalid_default", `Constant or fallback default required for internal ${variable.id}`, ["variables", index, "default"]));
    }
    if (variable.kind === "output" && !rules.some((rule) => rule.target === variable.id)) {
      diagnostics.push(diagnostic("invalid_field", `Output ${variable.id} must have at least one assigning rule`, ["variables", index]));
    }
    const assignments = rules.filter((rule) => rule.target === variable.id);
    if (assignments.length > 0 && (variable.kind === "output" || (variable.kind === "internal" && variable.default === undefined))
      && assignments.every((rule) => rule.when !== undefined)) {
      diagnostics.push({ ...diagnostic("guarded_without_fallback", `No unconditional assignment for ${variable.id}`, ["variables", index]), severity: "warning" });
    }
    if (variable.kind === "internal" && variable.default !== undefined && assignments[0]?.when === undefined && assignments.length > 0) {
      diagnostics.push({ ...diagnostic("unused_default", `Default is unreachable for ${variable.id}`, ["variables", index, "default"]), severity: "warning" });
    }
    if (variable.section !== undefined && !sections.some((section) => section.id === variable.section)) {
      diagnostics.push(diagnostic("invalid_reference", `Unknown section: ${variable.section}`, ["variables", index, "section"]));
    }
  }

  const sectionIds = new Set(sections.map((section) => section.id));
  for (const [index, section] of sections.entries()) {
    if (section.parent !== undefined && !sectionIds.has(section.parent)) {
      diagnostics.push(diagnostic("invalid_reference", `Unknown section parent: ${section.parent}`, ["sections", index, "parent"]));
    }
  }

  const tableIds = new Map(tables.map((table) => [table.id, table]));
  const ruleIds = new Set<string>();
  const targetCounts = new Map<string, number>();
  const unguardedTargets = new Set<string>();
  for (const [index, rule] of rules.entries()) {
    let generatedId: string | undefined;
    const count = (targetCounts.get(rule.target) ?? 0) + 1;
    targetCounts.set(rule.target, count);
    if (rule.id !== undefined) {
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(rule.id) || ruleIds.has(rule.id)) {
        diagnostics.push(diagnostic(ruleIds.has(rule.id) ? "duplicate_id" : "invalid_id", `Invalid or duplicate rule id: ${rule.id}`, ["rules", index, "id"]));
      }
      ruleIds.add(rule.id);
    } else {
      generatedId = `${rule.target}#${count}`;
      if (ruleIds.has(generatedId)) {
        diagnostics.push(diagnostic("duplicate_id", `Generated rule id collision: ${generatedId}`, ["rules", index, "target"]));
      }
      ruleIds.add(generatedId);
    }

    const targetParts = rule.target.split(".");
    const variable = variables.find((candidate) => candidate.id === targetParts[0]);
    if (!variable) {
      diagnostics.push(diagnostic("invalid_reference", `Unknown rule target: ${rule.target}`, ["rules", index, "target"]));
    } else if (targetParts.length === 1) {
      if (variable.kind === "parameter") {
        diagnostics.push(diagnostic("invalid_field", `Parameters cannot be assigned by rules: ${rule.target}`, ["rules", index, "target"]));
      }
    } else {
      const validAttribute = variable.kind === "parameter" && (
        (targetParts.length === 2 && targetParts[1] === "available")
        || (targetParts.length === 2 && (targetParts[1] === "min" || targetParts[1] === "max")
          && (variable.type === "int" || variable.type === "float"))
        || (targetParts.length === 4 && targetParts[1] === "choices" && targetParts[3] === "available"
          && variable.choices?.some((choice) => choice.id === targetParts[2]))
      );
      if (!validAttribute) diagnostics.push(diagnostic("invalid_field", `Invalid rule target: ${rule.target}`, ["rules", index, "target"]));
    }
    if (unguardedTargets.has(rule.target)) {
      diagnostics.push(diagnostic("unreachable_rule", `Rule follows an unguarded rule for ${rule.target}`, ["rules", index]));
    }
    if (rule.when === undefined) unguardedTargets.add(rule.target);
  }

  if (!diagnostics.some((entry) => entry.code === "invalid_id" || entry.code === "duplicate_id")) {
    const environment = createExpressionEnvironment(loaded);
    let expressionsValid = true;
    const referencedVariables = new Set<string>();
    const checkExpression = (expression: string, path: Array<string | number>, expected?: string[], textKey = false): void => {
      const result = environment.check(expression);
      if (!result.valid) {
        expressionsValid = false;
        diagnostics.push(diagnostic("invalid_expression", result.error?.message ?? "Invalid CEL expression", path));
        return;
      }
      if (expected && !expected.includes(result.type ?? "")) {
        diagnostics.push(diagnostic("expression_type", `Expected ${expected.join(" or ")}, got ${result.type}`, path));
      }
      const ast = environment.environment.parse(expression).ast;
      if (hasOutOfRangeIntegerLiteral(ast)) {
        expressionsValid = false;
        diagnostics.push(diagnostic("invalid_expression", "Integer literal is outside the signed 64-bit range", path));
      }
      for (const id of expressionReferences(loaded, expression)) referencedVariables.add(id);
      if (textKey) stringLiterals(ast, textKeyLiterals);
      const accesses = presenceAccesses(ast);
      for (const access of accesses) {
        if (access === null) diagnostics.push(diagnostic("invalid_expression", "Presence map access requires a literal key", path));
        else if (!variables.some((variable) => variable.id === access)) {
          diagnostics.push(diagnostic("invalid_reference", `Unknown presence map variable: ${access}`, path));
        }
      }
      for (const literal of choiceLiterals(ast, variables)) {
        diagnostics.push(diagnostic("invalid_choice_literal", `Unknown choice ${literal.value} for ${literal.variable}`, path));
      }
    };
    for (const [index, rule] of rules.entries()) {
      const [id, attribute] = rule.target.split(".");
      const target = variables.find((variable) => variable.id === id);
      for (const field of ["when", "expr"] as const) {
        const expression = rule[field];
        if (expression === undefined) continue;
        const expected = field === "when" || attribute === "available" || attribute === "choices"
          ? ["bool"] : target
            ? target.type === "choice" && target.multiple ? ["list<string>", "list<T>"] : [celTypeForVariable(target)]
            : undefined;
        checkExpression(expression, ["rules", index, field], expected);
      }
    }
    for (const [index, item] of items.entries()) {
      checkExpression(item.article, ["items", index, "article"], ["string"]);
      checkExpression(item.price, ["items", index, "price"], ["double"]);
      if (item.quantity !== undefined) checkExpression(item.quantity, ["items", index, "quantity"], ["int"]);
      if (item.when !== undefined) checkExpression(item.when, ["items", index, "when"], ["bool"]);
      for (const [key, entry] of Object.entries(item.data ?? {})) {
        checkExpression(typeof entry === "string" ? entry : entry.textKey,
          ["items", index, "data", key, ...(typeof entry === "string" ? [] : ["textKey"])],
          typeof entry === "string" ? ["int", "double", "string", "bool"] : ["string"],
          typeof entry !== "string");
      }
    }
    if (expressionsValid) {
      for (const [index, variable] of variables.entries()) {
        if (variable.kind === "internal" && !referencedVariables.has(variable.id)) {
          diagnostics.push({ ...diagnostic("unused_internal", `Internal ${variable.id} is unused`, ["variables", index]), severity: "warning" });
        }
      }
      try {
        compileDependencyGraph(loaded);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "Dependency cycle detected") throw error;
        diagnostics.push(diagnostic("dependency_cycle", error.message, ["rules"]));
      }
    }
  }

  for (const [index, table] of tables.entries()) {
    if (table.columns.length === 0) {
      diagnostics.push(diagnostic("invalid_table", "Table must declare at least one column", ["tables", index, "columns"]));
    }
    const columnIds = new Set<string>();
    for (const [columnIndex, column] of table.columns.entries()) {
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(column.id)) {
        diagnostics.push(diagnostic("invalid_table", `Invalid table column id: ${column.id}`, ["tables", index, "columns", columnIndex, "id"]));
      }
      if (column.id === table.key || columnIds.has(column.id)) {
        diagnostics.push(diagnostic("invalid_table", `Duplicate or key-matching table column id: ${column.id}`, ["tables", index, "columns", columnIndex, "id"]));
      }
      columnIds.add(column.id);
    }
  }
  for (const [index, variable] of variables.entries()) {
    if (variable.choicesFrom) {
      if (variable.type !== "choice" || variable.kind !== "parameter") {
        diagnostics.push(diagnostic("invalid_table", "choicesFrom is only allowed on choice parameters", ["variables", index, "choicesFrom"]));
      }
      if (!tableIds.has(variable.choicesFrom.table)) {
        diagnostics.push(diagnostic("invalid_reference", `Unknown choicesFrom table: ${variable.choicesFrom.table}`, ["variables", index, "choicesFrom", "table"]));
      }
    }
  }

  for (const [index, item] of items.entries()) {
    if (!item.article) diagnostics.push(diagnostic("invalid_field", "Item article is required", ["items", index, "article"]));
    if (!item.price) diagnostics.push(diagnostic("invalid_field", "Item price is required", ["items", index, "price"]));
  }

  const requiredTexts = new Set<string>();
  const knownTexts = new Set<string>(textKeyLiterals);
  const textPrefixes = new Set<string>();
  requiredTexts.add(loaded.nameKey ?? "model.name");
  knownTexts.add(loaded.nameKey ?? "model.name");
  knownTexts.add(loaded.descriptionKey ?? "model.description");
  knownTexts.add("model.name");
  knownTexts.add("model.description");
  textPrefixes.add("model");
  for (const entity of [...variables, ...sections, ...items]) {
    textPrefixes.add(entity.id);
    const name = entity.nameKey ?? `${entity.id}.name`;
    const description = entity.descriptionKey ?? `${entity.id}.description`;
    knownTexts.add(name);
    knownTexts.add(description);
    knownTexts.add(`${entity.id}.name`);
    knownTexts.add(`${entity.id}.description`);
    if (!("kind" in entity) || entity.kind !== "internal") requiredTexts.add(name);
  }
  for (const variable of variables) {
    for (const choice of variable.choices ?? []) {
      const name = choice.nameKey ?? `${variable.id}.choices.${choice.id}`;
      knownTexts.add(name);
      knownTexts.add(`${variable.id}.choices.${choice.id}`);
      if (variable.kind !== "internal") requiredTexts.add(name);
    }
  }
  const contents = { ...getTranslationContents(loaded), ...translations };
  for (const locale of Object.keys(loaded.translations ?? {})) {
    const content = contents[locale];
    if (content === undefined) {
      diagnostics.push(diagnostic("translation_file", `Missing translation content for ${locale}`, [], "translation", locale));
      continue;
    }
    const texts = parseTranslations(content, locale);
    for (const key of requiredTexts) {
      if (!Object.hasOwn(texts, key)) {
        diagnostics.push({ ...diagnostic("missing_translation", `Missing translation: ${key}`, [key], "translation", locale), severity: "warning" });
      }
    }
    for (const key of Object.keys(texts)) {
      if (textPrefixes.has(key.split(".")[0] ?? "") && !knownTexts.has(key)) {
        diagnostics.push({ ...diagnostic("unused_translation", `Unused translation: ${key}`, [key], "translation", locale), severity: "warning" });
      }
    }
  }

  return sortDiagnostics(diagnostics);
}

function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return JSON.stringify(value);
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return "null";
}

export function validateTableData(model: Model, data: Record<string, unknown[]>): DataIssue[] {
  const issues: DataIssue[] = [];
  const tables = model.tables ?? [];
  const declared = new Map(tables.map((table) => [table.id, table]));
  for (const tableId of Object.keys(data)) {
    if (!declared.has(tableId)) {
      issues.push({ table: tableId as Id, row: null, key: null, column: null, reason: "unknown_table" });
    }
  }
  for (const table of tables) {
    if (!Object.prototype.hasOwnProperty.call(data, table.id)) {
      issues.push({ table: table.id, row: null, key: null, column: null, reason: "missing_table" });
      continue;
    }
    const rows = data[table.id];
    if (!Array.isArray(rows)) {
      issues.push({ table: table.id, row: null, key: null, column: null, reason: "not_a_list" });
      continue;
    }
    const keys = new Set<string>();
    for (const [rowIndex, rowValue] of rows.entries()) {
      if (rowValue === null || typeof rowValue !== "object" || Array.isArray(rowValue)) {
        issues.push({ table: table.id, row: rowIndex, key: null, column: null, reason: "not_an_object" });
        continue;
      }
      const row = rowValue as Record<string, unknown>;
      const key = row[table.key];
      const keyString = typeof key === "string" ? key : null;
      if (typeof key !== "string" || key.length === 0) {
        issues.push({ table: table.id, row: rowIndex, key: null, column: table.key, reason: "empty_key" });
      } else if (keys.has(key)) {
        issues.push({ table: table.id, row: rowIndex, key: key, column: table.key, reason: "duplicate_key" });
      } else {
        keys.add(key);
      }
      for (const column of table.columns) {
        if (!Object.prototype.hasOwnProperty.call(row, column.id)) {
          issues.push({ table: table.id, row: rowIndex, key: keyString, column: column.id, reason: "missing_column" });
          continue;
        }
        const value = row[column.id];
        if (column.type === "int") {
          if (typeof value !== "number" || !Number.isSafeInteger(value)) {
            issues.push({ table: table.id, row: rowIndex, key: keyString, column: column.id, reason: typeof value === "number" ? "unsafe_integer" : "wrong_type" });
          }
        } else if (column.type === "float") {
          if (typeof value !== "number") {
            issues.push({ table: table.id, row: rowIndex, key: keyString, column: column.id, reason: "wrong_type" });
          } else if (!Number.isFinite(value)) {
            issues.push({ table: table.id, row: rowIndex, key: keyString, column: column.id, reason: "non_finite" });
          }
        } else if (column.type === "bool") {
          if (typeof value !== "boolean") {
            issues.push({ table: table.id, row: rowIndex, key: keyString, column: column.id, reason: "wrong_type" });
          }
        } else if (typeof value !== "string") {
          issues.push({ table: table.id, row: rowIndex, key: keyString, column: column.id, reason: "wrong_type" });
        }
      }
      for (const columnId of Object.keys(row)) {
        if (columnId !== table.key && !table.columns.some((column) => column.id === columnId)) {
          issues.push({ table: table.id, row: rowIndex, key: keyString, column: columnId, reason: "unknown_column" });
        }
        if (columnId === table.key && !Object.prototype.hasOwnProperty.call(row, table.key)) continue;
      }
      if (!Object.prototype.hasOwnProperty.call(row, table.key)) {
        issues.push({ table: table.id, row: rowIndex, key: null, column: table.key, reason: "missing_column" });
      }
    }
  }
  return issues;
}

export function hashTableData(model: Model, data: Record<string, unknown[]>): string {
  const pinned: Record<string, unknown[]> = {};
  for (const table of model.tables ?? []) pinned[table.id] = data[table.id] ?? [];
  const bytes = new TextEncoder().encode(canonicalJson(pinned));
  return bytesToHex(sha256(bytes));
}

export function hashModel(yamlText: string, translations: LoadOptions = {}): { logicHash: string; textHash: string } {
  const parsed = restrictedYaml(yamlText).value;
  if (!isPlainObject(parsed)) {
    throw new ConfxError("model_invalid", "Invalid model", {
      diagnostics: [diagnostic("schema", "Model must be a YAML mapping")],
    });
  }
  for (const [locale, content] of Object.entries(translations)) {
    parseTranslations(content, locale);
  }

  const logic = structuredClone(parsed);
  delete (logic as Record<string, unknown>).translations;
  delete (logic as Record<string, unknown>).defaultLocale;
  if (Array.isArray(logic.tables)) {
    for (const table of logic.tables) {
      if (isPlainObject(table)) delete table.source;
    }
  }

  const textEntries = Object.keys(translations).sort().map((locale) => ({
    locale,
    content: translations[locale] ?? "",
  }));
  const textDocument = {
    defaultLocale: typeof parsed.defaultLocale === "string" ? parsed.defaultLocale : null,
    translations: textEntries,
  };

  const logicBytes = new TextEncoder().encode(canonicalJson(logic));
  const textBytes = new TextEncoder().encode(canonicalJson(textDocument));
  return {
    logicHash: bytesToHex(sha256(logicBytes)),
    textHash: bytesToHex(sha256(textBytes)),
  };
}
