import { resolve } from "node:path";
import {
  ConfxError,
  ModelId,
  loadModel,
  localizeModelMetadata,
  validateModel,
  validateModelFile,
  type DataSource,
  type Fallback,
  type Model,
  type ModelSource,
  type ValidationData,
  type ValidationDiagnostic,
} from "../session/index.js";
import { ConfinedDataSource, ConfinedModelSource, ModelFiles } from "./model-files.js";

export type ModelSummary = {
  id: string;
  modelVersion: string;
  name: string;
  description?: string;
  defaultLocale: string | null;
  supportedLocales: string[];
  fallbacks: Fallback[];
};

export type CandidateDiagnostics = { id: string; diagnostics: ValidationDiagnostic[] };
export type ModelDiscovery = { models: ModelSummary[]; diagnostics: CandidateDiagnostics[] };

export class CatalogUnavailableError extends Error {
  readonly code = "catalog_unavailable";

  constructor() {
    super("Model catalog is unavailable");
    this.name = "CatalogUnavailableError";
  }
}

function diagnostic(
  code: ValidationDiagnostic["code"],
  message: string,
): ValidationDiagnostic {
  return { severity: "error", code, source: "model", locale: null, path: [], message, line: null, column: null };
}

function sanitizeDiagnostic(entry: ValidationDiagnostic): ValidationDiagnostic {
  const redact = (value: string): string => value.replace(
    /(^|[\s"'`(=])(?:\/[^\s"'`),;]+|[A-Za-z]:[\\/][^\s"'`),;]+)/g,
    "$1<path>",
  );
  return {
    ...entry,
    message: redact(entry.message),
    path: entry.path.map((part) => typeof part === "string" ? redact(part) : part),
    locale: entry.locale === null ? null : redact(entry.locale),
  };
}

function negotiateLocale(header: string | undefined, model: Model): string | null {
  const supported = Object.keys(model.translations ?? {}).sort();
  const preferences = (header ?? "").split(",").flatMap((part, order) => {
    const [range, ...parameters] = part.trim().split(";");
    if (!range) return [];
    const weight = parameters.find((parameter) => parameter.trim().startsWith("q="));
    const q = weight === undefined ? 1 : Number(weight.trim().slice(2));
    if (!Number.isFinite(q) || q <= 0 || q > 1) return [];
    return [{ range: range.toLowerCase(), q, order }];
  }).sort((a, b) => b.q - a.q || a.order - b.order);
  for (const preference of preferences) {
    if (preference.range === "*") break;
    const exact = supported.find((locale) => locale.toLowerCase() === preference.range);
    if (exact) return exact;
    const base = preference.range.split("-")[0];
    const matchingBase = supported.find((locale) => locale.toLowerCase().split("-")[0] === base);
    if (matchingBase) return matchingBase;
  }
  return model.defaultLocale !== undefined && supported.includes(model.defaultLocale) ? model.defaultLocale : null;
}

function summary(id: string, model: Model, acceptLanguage: string | undefined): ModelSummary {
  const localized = localizeModelMetadata(model, negotiateLocale(acceptLanguage, model));
  return {
    id,
    modelVersion: model.modelVersion,
    ...localized,
    defaultLocale: model.defaultLocale ?? null,
    supportedLocales: Object.keys(model.translations ?? {}).sort(),
  };
}

type Candidate =
  | { valid: true; path: string; model: Model; diagnostics: ValidationDiagnostic[] }
  | { valid: false; diagnostics: ValidationDiagnostic[] };

export class ModelRegistry {
  private readonly files: ModelFiles;
  private readonly modelSource: ConfinedModelSource;

  constructor(root: string) {
    this.files = new ModelFiles(root);
    this.modelSource = new ConfinedModelSource(this.files);
  }

  private async candidate(id: string): Promise<Candidate> {
    if (!ModelId.safeParse(id).success) {
      return { valid: false, diagnostics: [diagnostic("invalid_id", "Invalid managed model ID")] };
    }
    const directory = resolve(this.files.root, id);
    let names: string[];
    try {
      const entries = await this.files.entries(directory);
      await this.files.rejectSymlinks(directory);
      names = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".yaml")).map((entry) => entry.name);
    } catch {
      return { valid: false, diagnostics: [diagnostic("schema", "Model directory is inaccessible or contains a symlink")] };
    }
    if (names.length !== 1) {
      return { valid: false, diagnostics: [diagnostic("schema", "Expected exactly one top-level model YAML file")] };
    }
    const path = resolve(directory, names[0]!);
    try {
      const contents = await this.modelSource.load({ kind: "path", path });
      const model = loadModel(contents.modelText, contents.translations);
      const diagnostics = validateModel(model, contents.translations).map(sanitizeDiagnostic);
      return diagnostics.some((entry) => entry.severity === "error")
        ? { valid: false, diagnostics }
        : { valid: true, path, model, diagnostics };
    } catch (error) {
      if (!(error instanceof ConfxError)) throw error;
      if (error.code === "model_invalid" && error.details) {
        return { valid: false, diagnostics: error.details.diagnostics.map(sanitizeDiagnostic) };
      }
      if (error.code === "unsupported_schema_version") {
        return { valid: false, diagnostics: [diagnostic("unsupported_schema_version", "Unsupported model schema version")] };
      }
      if (error.code === "model_source_error" || error.code === "model_not_found") {
        return { valid: false, diagnostics: [diagnostic("translation_file", "Model or translation file is inaccessible")] };
      }
      throw error;
    }
  }

  async discover(acceptLanguage?: string): Promise<ModelDiscovery> {
    let ids: string[];
    try {
      ids = (await this.files.entries(this.files.root))
        .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
        .map((entry) => entry.name)
        .sort();
    } catch {
      throw new CatalogUnavailableError();
    }
    const models: ModelSummary[] = [];
    const diagnostics: CandidateDiagnostics[] = [];
    for (const id of ids) {
      const candidate = await this.candidate(id);
      if (candidate.valid) models.push(summary(id, candidate.model, acceptLanguage));
      if (candidate.diagnostics.length > 0) diagnostics.push({ id, diagnostics: candidate.diagnostics });
    }
    return { models, diagnostics };
  }

  async list(acceptLanguage?: string): Promise<ModelSummary[]> {
    const { models } = await this.discover(acceptLanguage);
    if (models.length === 0) throw new CatalogUnavailableError();
    return models;
  }

  private async find(id: string): Promise<Candidate> {
    if (!ModelId.safeParse(id).success) {
      throw new ConfxError("model_not_found", "Model not found", { path: "<model>" });
    }
    let entries;
    try {
      entries = await this.files.entries(this.files.root);
    } catch {
      throw new CatalogUnavailableError();
    }
    if (!entries.some((entry) => entry.name === id && (entry.isDirectory() || entry.isSymbolicLink()))) {
      throw new ConfxError("model_not_found", "Model not found", { path: "<model>" });
    }
    return this.candidate(id);
  }

  async resolve(id: string): Promise<string> {
    const candidate = await this.find(id);
    if (!candidate.valid) throw new ConfxError("model_invalid", "Invalid model", { diagnostics: candidate.diagnostics });
    return candidate.path;
  }

  async get(id: string, acceptLanguage?: string): Promise<ModelSummary> {
    const candidate = await this.find(id);
    if (!candidate.valid) throw new ConfxError("model_invalid", "Invalid model", { diagnostics: candidate.diagnostics });
    return summary(id, candidate.model, acceptLanguage);
  }

  sourcesFor(modelPath: string | null): { modelSource: ModelSource; dataSource: DataSource } {
    return { modelSource: this.modelSource, dataSource: new ConfinedDataSource(this.files, modelPath) };
  }

  async validate(id: string): Promise<ValidationData> {
    const candidate = await this.find(id);
    if (!candidate.valid) return { valid: false, diagnostics: candidate.diagnostics };
    const result = await validateModelFile(candidate.path, this.sourcesFor(candidate.path));
    return { ...result.data, diagnostics: result.data.diagnostics.map(sanitizeDiagnostic) };
  }
}
