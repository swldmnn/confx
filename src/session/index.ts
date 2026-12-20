// Session layer entry point (`confx`). WP 8–9 session commands.
export * from "../core/index.js";

import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { parseDocument, visit } from "yaml";
import {
  ConfxError,
  buildResult,
  evaluate,
  engineVersion,
  hashModel,
  loadModel,
  validateModel,
  nextOpenParameter,
  type Model,
  type State,
  type SessionState,
  type SessionResponse,
  type VariableState,
  type Result,
  type Blocker,
  type Value,
  type Variable,
  type InputDefinition,
  type InputIncompatibility,
  type AcceptedChange,
  type SessionNotice,
  type ModelReference,
  type SourceChange,
  type DerivedFrom,
  type ValidationData,
  type ValidationDiagnostic,
  type JsonValue,
  type WrongValueReason,
  type DataIdentity,
  type DataChange,
  type DroppedInput,
  type BaselineUnavailable,
  type DeriveData,
  diffState,
  diffResult,
  hashTableData,
  validateTableData,
  localize,
} from "../core/index.js";

type SessionSnapshot = {
  timestamp: string;
  state: SessionState;
  result: Result;
  inputs: Record<string, unknown>;
  inputDefinitions: Record<string, InputDefinition>;
  model: { kind: "embedded"; model: string; translations: Record<string, string> };
  logicHash: string;
  textHash: string;
  modelVersion: string;
  schemaVersion: number;
  engineVersion: string;
  acceptedChanges: AcceptedChange[];
  sourceChanges: SourceChange[];
  derivedFrom: DerivedFrom;
  data: Record<string, unknown[]>;
  dataIdentity: DataIdentity | null;
  dataChanges: DataChange[];
};

export type StoredSession = {
  sessionId: string;
  modelPath: string;
  modelSource: ModelReference;
  modelText: string;
  translations: Record<string, string>;
  model: Model;
  inputs: Record<string, unknown>;
  inputDefinitions: Record<string, InputDefinition>;
  logicHash: string;
  textHash: string;
  modelVersion: string;
  engineVersion: string;
  acceptedChanges: AcceptedChange[];
  sourceChanges: SourceChange[];
  derivedFrom: DerivedFrom;
  schemaVersion: number;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  status: "unfinished" | "finished";
  snapshot?: SessionSnapshot;
  snapshotState?: SessionState | null;
  snapshotResult?: Result | null;
  data?: Record<string, unknown[]>;
  dataIdentity?: DataIdentity | null;
  dataChanges?: DataChange[];
};

export interface SessionStore {
  load(sessionId: string): Promise<StoredSession>;
  save(session: StoredSession): Promise<void>;
  delete(sessionId: string): Promise<void>;
}

export interface ModelSource {
  load(source: ModelReference): Promise<{ modelText: string; translations: Record<string, string> }>;
}

export interface DataSource {
  load(model: Model, context: { sessionId: string; reason: "start" | "refresh" | "derive" }): Promise<{
    tables: Record<string, unknown[]>;
    dataVersion: string | null;
  }>;
}

export interface StoreOptions {
  storeDir?: string;
  store?: SessionStore;
  modelSource?: ModelSource;
  dataSource?: DataSource;
  dataFiles?: Record<string, string>;
  refreshData?: boolean;
  force?: boolean;
  modelPath?: string;
  locale?: string;
  clock?: () => Date;
  idGenerator?: () => string;
}

export interface StartOptions extends StoreOptions {
  initialValues?: Record<string, Value>;
}

export interface DeriveOptions extends StoreOptions {
  modelPath?: string;
  useEmbeddedModel?: boolean;
  carryDefaults?: boolean;
  initialValues?: Record<string, Value>;
  keepData?: boolean;
}

export interface ReadOptions extends StoreOptions {
  locale?: string;
}

function defaultStoreDir(options: StoreOptions): string {
  return resolve(options.storeDir ?? process.env.CONFX_STORE ?? ".confx");
}

function timestamp(options: StoreOptions): string {
  return (options.clock?.() ?? new Date()).toISOString();
}

function localizeSessionState(model: Model, state: SessionState, locale: string | undefined): SessionState {
  return locale === undefined ? state : localize(model, state, locale) as SessionState;
}

function inputDefinition(variable: Variable): InputDefinition {
  if (variable.kind !== "parameter" && variable.kind !== "internal") {
    throw new ConfxError("invalid_argument", "Calculated values cannot be inputs", { argument: variable.id, reason: "not_input" });
  }
  return { kind: variable.kind, type: variable.type, multiple: variable.multiple ?? false };
}

function sessionFilename(sessionId: string): string {
  if (!sessionId || /[/\\\0]/.test(sessionId)) {
    throw new ConfxError("invalid_argument", "Invalid session id", { argument: "sessionId", reason: "invalid" });
  }
  return `${sessionId}.json`;
}

function sessionPath(storeDir: string, sessionId: string): string {
  return resolve(storeDir, sessionFilename(sessionId));
}

function legacySessionPath(storeDir: string, sessionId: string): string {
  return resolve(storeDir, "sessions", sessionFilename(sessionId));
}

async function readSessionFile(storeDir: string, sessionId: string): Promise<string> {
  try {
    return await readFile(sessionPath(storeDir, sessionId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return readFile(legacySessionPath(storeDir, sessionId), "utf8");
  }
}

async function readSession(sessionId: string, options: StoreOptions): Promise<StoredSession> {
  try {
    const session = options.store
      ? structuredClone(await options.store.load(sessionId))
      : JSON.parse(await readSessionFile(defaultStoreDir(options), sessionId)) as StoredSession;
    if (!session.logicHash || !session.textHash || !session.inputDefinitions || !session.engineVersion) {
      const hashes = hashModel(session.modelText, session.translations);
      session.logicHash = hashes.logicHash;
      session.textHash = hashes.textHash;
      session.modelVersion = session.model.modelVersion;
      session.engineVersion = "0.0.0";
      session.inputDefinitions = Object.fromEntries(Object.keys(session.inputs).map((id) => {
        const variable = session.model.variables.find((candidate) => candidate.id === id);
        if (!variable) throw new Error(`Missing input definition: ${id}`);
        return [id, inputDefinition(variable)];
      }));
      session.acceptedChanges = [];
      session.createdAt = session.createdAt ?? timestamp(options);
      session.updatedAt = session.updatedAt ?? session.createdAt;
    }
    session.modelSource ??= { kind: "path", path: session.modelPath };
    session.sourceChanges ??= [];
    session.derivedFrom ??= null;
    session.data ??= {};
    session.dataIdentity ??= null;
    session.dataChanges ??= [];
    session.schemaVersion ??= session.model.schemaVersion;
    return session;
  } catch (error) {
    if (error instanceof ConfxError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ConfxError("session_not_found", `Session not found: ${sessionId}`, { sessionId });
    }
    throw new ConfxError("storage_error", "Could not load session", { sessionId, operation: "load" });
  }
}

export class JsonSessionStore implements SessionStore {
  constructor(private readonly storeDir: string) {}

  load(sessionId: string): Promise<StoredSession> {
    return readSession(sessionId, { storeDir: this.storeDir });
  }

  save(session: StoredSession): Promise<void> {
    return writeSession(this.storeDir, session);
  }

  async delete(sessionId: string): Promise<void> {
    const paths = [sessionPath(this.storeDir, sessionId), legacySessionPath(this.storeDir, sessionId)];
    let deleted = false;
    try {
      for (const path of paths) {
        try {
          await unlink(path);
          deleted = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    } catch {
      throw new ConfxError("storage_error", "Could not delete session", { sessionId, operation: "delete" });
    }
    if (!deleted) throw new ConfxError("session_not_found", `Session not found: ${sessionId}`, { sessionId });
  }
}

async function saveSession(session: StoredSession, options: StoreOptions): Promise<void> {
  if (!options.store) return writeSession(defaultStoreDir(options), session);
  try {
    await options.store.save(session);
  } catch (error) {
    if (error instanceof ConfxError) throw error;
    throw new ConfxError("storage_error", "Could not save session", { sessionId: session.sessionId, operation: "save" });
  }
}

async function writeSession(storeDir: string, session: StoredSession): Promise<void> {
  const path = sessionPath(storeDir, session.sessionId);
  const temporary = `${path}.${randomUUID()}.tmp`;
  let created = false;
  try {
    await mkdir(dirname(path), { recursive: true });
    const file = await open(temporary, "wx");
    created = true;
    try {
      await file.writeFile(JSON.stringify(session), "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } catch {
    if (created) {
      try {
        await unlink(temporary);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new ConfxError("storage_error", "Could not save session or remove temporary file", { sessionId: session.sessionId, operation: "save" });
        }
      }
    }
    throw new ConfxError("storage_error", "Could not save session", { sessionId: session.sessionId, operation: "save" });
  }
}

async function readPathModel(modelPath: string): Promise<{ modelText: string; translations: Record<string, string> }> {
  const absolute = isAbsolute(modelPath) ? modelPath : resolve(modelPath);
  let modelText: string;
  try {
    modelText = await readFile(absolute, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ConfxError("model_not_found", `Model not found: ${modelPath}`, { path: modelPath });
    }
    throw new ConfxError("model_source_error", `Could not read model: ${modelPath}`, { path: modelPath, operation: "read" });
  }

  let model: Model;
  try {
    model = loadModel(modelText);
  } catch (error) {
    throw error;
  }

  const translations: Record<string, string> = {};
  if (model.translations) {
    for (const [locale, relativePath] of Object.entries(model.translations)) {
      try {
        translations[locale] = await readFile(resolve(dirname(absolute), relativePath), "utf8");
      } catch {
        throw new ConfxError("model_source_error", `Could not read translation: ${relativePath}`, {
          path: resolve(dirname(absolute), relativePath),
          operation: "read",
        });
      }
    }
  }
  return { modelText, translations };
}

export class FileModelSource implements ModelSource {
  async load(source: ModelReference): Promise<{ modelText: string; translations: Record<string, string> }> {
    if (source.kind === "embedded") return { modelText: source.model, translations: source.translations };
    return readPathModel(source.path);
  }
}

async function loadSource(source: ModelReference, modelSource: ModelSource = new FileModelSource()): Promise<{ modelText: string; translations: Record<string, string>; model: Model }> {
  let contents: { modelText: string; translations: Record<string, string> };
  try {
    contents = await modelSource.load(source);
  } catch (error) {
    if (error instanceof ConfxError) throw error;
    throw new ConfxError("model_source_error", "Could not read model source", {
      path: source.kind === "path" ? source.path : "<embedded>", operation: "read",
    });
  }
  const { modelText, translations } = contents;
  const model = loadModel(modelText, translations);
  const diagnostics = validateModel(model, translations);
  if (diagnostics.some((entry) => entry.severity === "error")) throw new ConfxError("model_invalid", "Invalid model", { diagnostics });
  return { modelText, translations, model };
}

async function readTableFile(path: string, tableId: string): Promise<unknown[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ConfxError("data_source_error", `Table data file not found: ${tableId}`, { table: tableId, reason: "not_found" });
    }
    throw new ConfxError("data_source_error", `Could not read table data: ${tableId}`, { table: tableId, reason: "read_failed" });
  }
  const document = parseDocument(text, { uniqueKeys: true });
  if (document.errors.length > 0 || document.warnings.length > 0) {
    throw new ConfxError("data_invalid", "Invalid table data", {
      issues: [{ table: tableId, row: null, key: null, column: null, reason: "not_a_list" }],
    });
  }
  let aliased = false;
  visit(document.contents, {
    Alias() {
      aliased = true;
    },
  });
  if (aliased) {
    throw new ConfxError("data_invalid", "Invalid table data", {
      issues: [{ table: tableId, row: null, key: null, column: null, reason: "not_a_list" }],
    });
  }
  const value = document.toJS();
  if (!Array.isArray(value)) {
    throw new ConfxError("data_invalid", "Invalid table data", {
      issues: [{ table: tableId, row: null, key: null, column: null, reason: "not_a_list" }],
    });
  }
  return value;
}

async function loadTableData(
  model: Model,
  source: ModelReference,
  sessionId: string,
  reason: "start" | "refresh" | "derive",
  options: StoreOptions,
): Promise<{ data: Record<string, unknown[]>; dataVersion: string | null }> {
  const tables = model.tables ?? [];
  if (tables.length === 0) return { data: {}, dataVersion: null };
  let supplied: Record<string, unknown[]> | undefined;
  let dataVersion: string | null = null;
  if (options.dataSource) {
    try {
      const loaded = await options.dataSource.load(model, { sessionId, reason });
      supplied = loaded.tables;
      dataVersion = loaded.dataVersion;
    } catch (error) {
      if (error instanceof ConfxError) throw error;
      throw new ConfxError("data_source_error", "Could not load table data", { table: null, reason: "service_failed" });
    }
  }
  const data: Record<string, unknown[]> = {};
  for (const table of tables) {
    const override = options.dataFiles?.[table.id];
    if (override !== undefined) {
      data[table.id] = await readTableFile(resolve(override), table.id);
    } else if (options.dataSource) {
      if (!supplied || !Object.prototype.hasOwnProperty.call(supplied, table.id)) {
        throw new ConfxError("data_invalid", "Invalid table data", {
          issues: [{ table: table.id, row: null, key: null, column: null, reason: "missing_table" }],
        });
      }
      data[table.id] = supplied[table.id]!;
    } else if (supplied && Object.prototype.hasOwnProperty.call(supplied, table.id)) {
      data[table.id] = supplied[table.id]!;
    } else if (table.source && source.kind === "path") {
      data[table.id] = await readTableFile(resolve(dirname(source.path), table.source), table.id);
    } else if (table.source && source.kind === "path") {
      throw new ConfxError("data_source_error", `Table data source is missing: ${table.id}`, { table: table.id, reason: "missing_source" });
    } else {
      throw new ConfxError("data_source_error", `Table data source is missing: ${table.id}`, { table: table.id, reason: "missing_source" });
    }
  }
  for (const tableId of Object.keys(options.dataFiles ?? {})) {
    if (!tables.some((table) => table.id === tableId)) {
      throw new ConfxError("data_invalid", "Invalid table data", {
        issues: [{ table: tableId, row: null, key: null, column: null, reason: "unknown_table" }],
      });
    }
  }
  if (supplied) {
    for (const tableId of Object.keys(supplied)) {
      if (!tables.some((table) => table.id === tableId)) {
        throw new ConfxError("data_invalid", "Invalid table data", {
          issues: [{ table: tableId, row: null, key: null, column: null, reason: "unknown_table" }],
        });
      }
    }
  }
  const issues = validateTableData(model, data);
  if (issues.length) throw new ConfxError("data_invalid", "Invalid table data", { issues });
  return { data, dataVersion };
}

export async function validateModelFile(
  modelPath: string,
  options: Pick<StoreOptions, "modelSource" | "dataSource" | "dataFiles"> = {},
): Promise<SessionResponse<ValidationData>> {
  try {
    const { model, translations } = await loadSource({ kind: "path", path: resolve(modelPath) }, options.modelSource);
    const diagnostics = validateModel(model, translations);
    if (options.dataSource || Object.keys(options.dataFiles ?? {}).length > 0) {
      await loadTableData(model, { kind: "path", path: resolve(modelPath) }, "<validate>", "refresh", options);
    }
    return { data: { valid: !diagnostics.some((entry) => entry.severity === "error"), diagnostics }, notices: [] };
  } catch (error) {
    if (error instanceof ConfxError && error.code === "model_invalid" && error.details) {
      return { data: { valid: false, diagnostics: error.details.diagnostics }, notices: [] };
    }
    if (error instanceof ConfxError && error.code === "unsupported_schema_version") {
      const diagnostic: ValidationDiagnostic = {
        severity: "error", code: "unsupported_schema_version", source: "model", locale: null,
        path: ["schemaVersion"], message: error.message, line: null, column: null,
      };
      return { data: { valid: false, diagnostics: [diagnostic] }, notices: [] };
    }
    throw error;
  }
}

function sessionState(
  session: StoredSession,
  state: State,
  status: "unfinished" | "finished" = "unfinished",
  textsChanged = false,
): SessionState {
  if (session.status === "finished" && (session.snapshot?.state ?? session.snapshotState)) {
    return (session.snapshot?.state ?? session.snapshotState)!;
  }
  return {
    ...state,
    sessionId: session.sessionId,
    model: session.model.model ?? null,
    status,
    modelVersion: session.model.modelVersion,
    flags: {
      modelChanged: session.acceptedChanges.some((change) => change.from.logicHash !== change.to.logicHash),
      engineChanged: session.acceptedChanges.some((change) => change.from.engineVersion.split(".")[0] !== change.to.engineVersion.split(".")[0]),
      textsChanged,
    },
    acceptedChanges: session.acceptedChanges,
    data: session.dataIdentity ?? null,
    dataChanges: session.dataChanges ?? [],
  };
}

function evaluateSession(session: StoredSession): State {
  return evaluate(session.model, session.inputs, session.data ?? {}).state;
}

async function loadCurrentModel(session: StoredSession, options: StoreOptions): Promise<{ notices: SessionNotice[]; changed: boolean; textsChanged: boolean }> {
  const source: ModelReference = options.modelPath === undefined
    ? session.modelSource
    : { kind: "path", path: resolve(options.modelPath) };
  const loaded = await loadSource(source, options.modelSource);
  const sourceChanged = JSON.stringify(source) !== JSON.stringify(session.modelSource);
  const hashes = hashModel(loaded.modelText, loaded.translations);
  const stored = { logicHash: session.logicHash, modelVersion: session.modelVersion, engineVersion: session.engineVersion };
  const current = { logicHash: hashes.logicHash, modelVersion: loaded.model.modelVersion, engineVersion };
  const logicChanged = stored.logicHash !== current.logicHash;
  const majorChanged = stored.engineVersion.split(".")[0] !== current.engineVersion.split(".")[0];
  let dataChanged = false;
  let dataChangeNotice: SessionNotice | null = null;
  if (options.refreshData) {
    const loadedData = await loadTableData(loaded.model, source, session.sessionId, "refresh", options);
    const nextIdentity: DataIdentity | null = (loaded.model.tables?.length ?? 0) > 0
      ? {
          dataHash: hashTableData(loaded.model, loadedData.data),
          dataVersion: loadedData.dataVersion,
          loadedAt: timestamp(options),
        }
      : null;
    const previousIdentity = session.dataIdentity;
    if (previousIdentity && nextIdentity && previousIdentity.dataHash !== nextIdentity.dataHash) {
      session.dataChanges ??= [];
      session.dataChanges.push({ at: timestamp(options), from: previousIdentity, to: nextIdentity });
      dataChangeNotice = {
        kind: "data_changed",
        fromHash: previousIdentity.dataHash,
        toHash: nextIdentity.dataHash,
        dataVersion: nextIdentity.dataVersion,
      };
    }
    dataChanged = JSON.stringify(session.dataIdentity) !== JSON.stringify(nextIdentity)
      || JSON.stringify(session.data) !== JSON.stringify(loadedData.data);
    session.data = loadedData.data;
    session.dataIdentity = nextIdentity;
  } else if ((session.data ?? {}) && (loaded.model.tables?.length ?? 0) > 0) {
    const issues = validateTableData(loaded.model, session.data ?? {});
    if (issues.length) throw new ConfxError("data_invalid", "Invalid table data", { issues });
  }
  if (logicChanged) {
    const incompatible: InputIncompatibility[] = [];
    for (const [id, value] of Object.entries(session.inputs)) {
      const variable = loaded.model.variables.find((candidate) => candidate.id === id);
      const previous = session.inputDefinitions[id];
      let reason: InputIncompatibility["reason"] | undefined;
      if (!variable) reason = "unknown_variable";
      else if (!previous || variable.kind !== previous.kind || (variable.kind === "internal" && loaded.model.rules?.some((rule) => rule.target === id))) reason = "kind_changed";
      else if (variable.type !== previous.type || (variable.multiple ?? false) !== previous.multiple) reason = "type_changed";
      else if (variable.kind === "internal" && variable.type === "choice") {
        const choices = Array.isArray(value) ? value : [value];
        if (choices.some((id) => !variable.choices?.some((choice) => choice.id === id))) reason = "invalid_choice";
      }
      if (reason) incompatible.push({ variable: id, reason });
    }
    if (incompatible.length) {
      incompatible.sort((a, b) => a.variable < b.variable ? -1 : a.variable > b.variable ? 1 : 0);
      throw new ConfxError("incompatible_inputs", "Stored inputs are incompatible with the model", { inputs: incompatible });
    }
  }
  if (logicChanged && !options.force) throw new ConfxError("model_changed", "Model changed; force is required", { stored, current });
  if (majorChanged && !options.force) throw new ConfxError("engine_changed", "Engine major version changed; force is required", { stored, current });
  const textsChanged = session.textHash !== hashes.textHash;
  const notices: SessionNotice[] = [];
  if (textsChanged) notices.push({ kind: "texts_changed", fromHash: session.textHash, toHash: hashes.textHash });
  if (!majorChanged && session.engineVersion !== engineVersion) {
    notices.push({ kind: "engine_version_changed", fromVersion: session.engineVersion, toVersion: engineVersion });
  }
  if (dataChangeNotice) notices.push(dataChangeNotice);
  if (logicChanged || majorChanged) {
    session.acceptedChanges.push({ at: timestamp(options), from: stored, to: current });
    session.inputDefinitions = Object.fromEntries(Object.keys(session.inputs).map((id) => {
      const variable = loaded.model.variables.find((candidate) => candidate.id === id)!;
      return [id, inputDefinition(variable)];
    }));
  }
  if (sourceChanged) session.sourceChanges.push({ at: timestamp(options), from: session.modelSource, to: source });
  const changed = sourceChanged || logicChanged || textsChanged || session.engineVersion !== engineVersion || dataChanged;
  session.modelSource = source;
  if (source.kind === "path") session.modelPath = source.path;
  session.model = loaded.model;
  session.modelText = loaded.modelText;
  session.translations = loaded.translations;
  session.logicHash = hashes.logicHash;
  session.textHash = hashes.textHash;
  session.modelVersion = loaded.model.modelVersion;
  session.engineVersion = engineVersion;
  session.schemaVersion = loaded.model.schemaVersion;
  return { notices, changed, textsChanged };
}

export async function startSession(
  modelPath: string,
  options: StartOptions = {},
): Promise<SessionResponse<{ sessionId: string; state: SessionState }>> {
  const loaded = await loadSource({ kind: "path", path: resolve(modelPath) }, options.modelSource);
  const inputs: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(options.initialValues ?? {})) {
    const variable = loaded.model.variables.find((candidate) => candidate.id === id);
    if (!variable) throw new ConfxError("unknown_variable", `Unknown variable: ${id}`, { variable: id });
    validateInput(variable, value);
    if (variable.kind !== "parameter" && variable.kind !== "internal") {
      throw new ConfxError("invalid_argument", "Calculated values cannot be initial inputs", { argument: id, reason: "not_input" });
    }
    if (variable.kind === "internal") {
      if ((loaded.model.rules ?? []).some((rule) => rule.target === id)) {
        throw new ConfxError("invalid_argument", "Calculated internals cannot be initial inputs", { argument: id, reason: "calculated_internal" });
      }
      if (variable.type === "choice") {
        const selected = Array.isArray(value) ? value : [value];
        if (selected.length === 0 || selected.some((choice) => !variable.choices?.some((entry) => entry.id === choice))) {
          throw new ConfxError("wrong_value", "Invalid constant internal choice", {
            variable: id, value, receivedType: Array.isArray(value) ? "array" : typeof value,
            reason: selected.length === 0 ? "empty_choice_list" : "invalid_choice",
          });
        }
      }
    }
    if (!(variable.kind === "parameter" && variable.type === "choice" && variable.multiple && Array.isArray(value) && value.length === 0)) {
      inputs[id] = value;
    }
  }

  const sessionId = options.idGenerator?.() ?? randomUUID();
  const source = { kind: "path", path: isAbsolute(modelPath) ? modelPath : resolve(modelPath) } as const;
  const loadedData = await loadTableData(loaded.model, source, sessionId, "start", options);
  const dataIdentity: DataIdentity | null = (loaded.model.tables?.length ?? 0) > 0
    ? { dataHash: hashTableData(loaded.model, loadedData.data), dataVersion: loadedData.dataVersion, loadedAt: timestamp(options) }
    : null;
  const hashes = hashModel(loaded.modelText, loaded.translations);
  const createdAt = timestamp(options);
  const session: StoredSession = {
    sessionId,
    modelPath: isAbsolute(modelPath) ? modelPath : resolve(modelPath),
    modelSource: { kind: "path", path: isAbsolute(modelPath) ? modelPath : resolve(modelPath) },
    modelText: loaded.modelText,
    translations: loaded.translations,
    model: loaded.model,
    inputs,
    inputDefinitions: Object.fromEntries(Object.keys(inputs).map((id) => [id, inputDefinition(loaded.model.variables.find((variable) => variable.id === id)!)])),
    ...hashes,
    modelVersion: loaded.model.modelVersion,
    engineVersion,
    acceptedChanges: [],
    sourceChanges: [],
    derivedFrom: null,
    data: loadedData.data,
    dataIdentity,
    dataChanges: [],
    schemaVersion: loaded.model.schemaVersion,
    createdAt,
    updatedAt: createdAt,
    status: "unfinished",
  };
  const state = sessionState(session, evaluateSession(session));
  await saveSession(session, options);
  return {
    data: { sessionId, state: localizeSessionState(loaded.model, state, options.locale) },
    notices: [],
  };
}

function validateInput(variable: Variable, value: unknown): void {
  const reject = (reason: WrongValueReason, message: string): never => {
    let encoded: JsonValue = null;
    try {
      const json = JSON.stringify(value, (_key, entry: unknown) => {
        if (typeof entry === "undefined" || typeof entry === "function" || typeof entry === "symbol"
          || typeof entry === "bigint" || (typeof entry === "number" && !Number.isFinite(entry))) {
          throw new TypeError("Input is not JSON-representable");
        }
        return entry;
      });
      if (json !== undefined) encoded = JSON.parse(json) as JsonValue;
    } catch {
      // Values that cannot be represented in JSON are encoded as null in diagnostics.
    }
    throw new ConfxError("wrong_value", message, {
      variable: variable.id,
      value: encoded,
      receivedType: value === null ? "null" : Array.isArray(value) ? "array" : typeof value,
      reason,
    });
  };
  if (value === null) reject("null", "Null is not a valid input");
  if (variable.type === "int" || variable.type === "float") {
    if (typeof value !== "number") reject("wrong_type", "Numeric input has wrong type");
    else if (!Number.isFinite(value)) reject("non_finite", "Numeric input must be finite");
    else if (variable.type === "int" && !Number.isInteger(value)) reject("wrong_type", "Integer input must be an integer");
    else if (variable.type === "int" && !Number.isSafeInteger(value)) reject("unsafe_integer", "Integer input must be safe");
  } else if (variable.type === "bool") {
    if (typeof value !== "boolean") reject("wrong_type", "Boolean input has wrong type");
  } else if (variable.type === "choice" && variable.multiple) {
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
      reject("wrong_type", "Multiple choice input must be an array of strings");
    } else if (new Set(value).size !== value.length) reject("duplicate_choice", "Multiple choice input must contain unique strings");
  } else if (typeof value !== "string") {
    reject("wrong_type", "String input has wrong type");
  }
}

export async function setParameter(
  sessionId: string,
  id: string,
  value: unknown,
  options: StoreOptions = {},
): Promise<SessionResponse<SessionState>> {
  return updateParameter(sessionId, id, () => value, options);
}

export async function setParameterFromText(
  sessionId: string,
  id: string,
  text: string,
  options: StoreOptions = {},
): Promise<SessionResponse<SessionState>> {
  return updateParameter(sessionId, id, (variable) => {
    if (variable.type === "string" || (variable.type === "choice" && !variable.multiple)) return text;
    if (variable.type === "choice") return text === "" ? [] : text.split(",");
    if (variable.type === "bool") {
      if (text === "true") return true;
      if (text === "false") return false;
    } else if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
      return Number(text);
    }
    throw new ConfxError("invalid_usage", `Invalid ${variable.type} input`, { argument: id, reason: "invalid_value" });
  }, options);
}

async function updateParameter(
  sessionId: string,
  id: string,
  resolveValue: (variable: Variable) => unknown,
  options: StoreOptions,
): Promise<SessionResponse<SessionState>> {
  const session = await readSession(sessionId, options);
  if (session.status === "finished") throw new ConfxError("session_finished", "Session is finished", { sessionId, operation: "set" });
  const observation = await loadCurrentModel(session, options);
  const variable = session.model.variables.find((candidate) => candidate.id === id);
  if (!variable) throw new ConfxError("unknown_variable", `Unknown variable: ${id}`, { variable: id });
  if (variable.kind !== "parameter") throw new ConfxError("invalid_argument", "Only parameters can be set", { argument: id, reason: "not_parameter" });
  const value = resolveValue(variable);
  validateInput(variable, value);
  if (variable.type === "choice" && variable.multiple && Array.isArray(value) && value.length === 0) {
    delete session.inputs[id];
    delete session.inputDefinitions[id];
  } else {
    session.inputs[id] = value;
    session.inputDefinitions[id] = inputDefinition(variable);
  }
  const state = sessionState(session, evaluateSession(session), "unfinished", observation.textsChanged);
  session.updatedAt = timestamp(options);
  await saveSession(session, options);
  return { data: localizeSessionState(session.model, state, options.locale), notices: observation.notices };
}

export async function resetParameter(
  sessionId: string,
  id: string,
  options: StoreOptions = {},
): Promise<SessionResponse<SessionState>> {
  const session = await readSession(sessionId, options);
  if (session.status === "finished") throw new ConfxError("session_finished", "Session is finished", { sessionId, operation: "reset" });
  const observation = await loadCurrentModel(session, options);
  const variable = session.model.variables.find((candidate) => candidate.id === id);
  if (!variable) throw new ConfxError("unknown_variable", `Unknown variable: ${id}`, { variable: id });
  if (variable.kind !== "parameter") throw new ConfxError("invalid_argument", "Only parameters can be reset", { argument: id, reason: "not_parameter" });
  delete session.inputs[id];
  delete session.inputDefinitions[id];
  const state = sessionState(session, evaluateSession(session), "unfinished", observation.textsChanged);
  session.updatedAt = timestamp(options);
  await saveSession(session, options);
  return { data: localizeSessionState(session.model, state, options.locale), notices: observation.notices };
}

function checkFinishedOptions(options: StoreOptions): void {
  if (options.force) throw new ConfxError("invalid_argument", "Cannot force a finished session", { argument: "force", reason: "session_finished" });
  if (options.modelPath !== undefined) throw new ConfxError("invalid_argument", "Cannot change the model of a finished session", { argument: "modelPath", reason: "session_finished" });
}

async function saveObservedChanges(session: StoredSession, options: StoreOptions, changed: boolean): Promise<void> {
  if (!changed) return;
  session.updatedAt = timestamp(options);
  await saveSession(session, options);
}

export async function getState(sessionId: string, options: ReadOptions = {}): Promise<SessionResponse<SessionState>> {
  const session = await readSession(sessionId, options);
  if (session.status === "finished") {
    checkFinishedOptions(options);
    const snapshotState = session.snapshot?.state ?? session.snapshotState;
    if (!snapshotState) throw new ConfxError("storage_error", "Finished session has no state snapshot", { sessionId, operation: "load" });
    if (options.locale === undefined) return { data: snapshotState, notices: [] };
    const model = session.snapshot
      ? loadModel(session.snapshot.model.model, session.snapshot.model.translations)
      : session.model;
    return { data: localize(model, snapshotState, options.locale) as SessionState, notices: [] };
  }
  const observation = await loadCurrentModel(session, options);
  const state = sessionState(session, evaluateSession(session), "unfinished", observation.textsChanged);
  const output = options.locale === undefined ? state : localize(session.model, state, options.locale);
  await saveObservedChanges(session, options, observation.changed);
  return { data: output as SessionState, notices: observation.notices };
}

export async function getNextOpenParameter(
  sessionId: string,
  options: StoreOptions & { includeOptional?: boolean } = {},
): Promise<SessionResponse<VariableState | null>> {
  const session = await readSession(sessionId, options);
  if (session.status === "finished") {
    checkFinishedOptions(options);
    const state = session.snapshot?.state ?? session.snapshotState;
    if (!state) throw new ConfxError("storage_error", "Finished session has no state snapshot", { sessionId, operation: "load" });
    const model = session.snapshot
      ? loadModel(session.snapshot.model.model, session.snapshot.model.translations)
      : session.model;
    const variable = nextOpenParameter(model, { state }, options.includeOptional === undefined ? {} : { includeOptional: options.includeOptional });
    if (!variable || options.locale === undefined) return { data: variable, notices: [] };
    const localized = localize(model, state, options.locale) as SessionState & { variables: Record<string, VariableState & { name: string; description: string }> };
    return { data: localized.variables[variable.id] ?? variable, notices: [] };
  }
  const observation = await loadCurrentModel(session, options);
  const evaluation = evaluate(session.model, session.inputs, session.data ?? {});
  const variable = nextOpenParameter(
    session.model,
    evaluation,
    options.includeOptional === undefined ? {} : { includeOptional: options.includeOptional },
  );
  if (variable && options.locale !== undefined) {
    const localized = localize(session.model, evaluation.state, options.locale) as SessionState & { variables: Record<string, VariableState & { name: string; description: string }> };
    await saveObservedChanges(session, options, observation.changed);
    return { data: localized.variables[variable.id] ?? variable, notices: observation.notices };
  }
  await saveObservedChanges(session, options, observation.changed);
  return {
    data: variable,
    notices: observation.notices,
  };
}

export async function getOrderLines(sessionId: string, options: ReadOptions = {}): Promise<SessionResponse<Result>> {
  const session = await readSession(sessionId, options);
  if (session.status === "finished") {
    checkFinishedOptions(options);
    const snapshotResult = session.snapshot?.result ?? session.snapshotResult;
    if (!snapshotResult) throw new ConfxError("storage_error", "Finished session has no result snapshot", { sessionId, operation: "load" });
    if (options.locale === undefined) return { data: snapshotResult, notices: [] };
    const model = session.snapshot
      ? loadModel(session.snapshot.model.model, session.snapshot.model.translations)
      : session.model;
    return { data: localize(model, snapshotResult, options.locale) as Result, notices: [] };
  }
  const observation = await loadCurrentModel(session, options);
  const evaluation = evaluate(session.model, session.inputs, session.data ?? {});
  const result = buildResult(session.model, evaluation, "provisional");
  const output = options.locale === undefined ? result : localize(session.model, result, options.locale);
  await saveObservedChanges(session, options, observation.changed);
  return { data: output as Result, notices: observation.notices };
}

export async function finishSession(
  sessionId: string,
  options: StoreOptions = {},
): Promise<SessionResponse<{ finished: true; state: SessionState; result: Result } | { finished: false; state: SessionState; blockers: Blocker[] }>> {
  const session = await readSession(sessionId, options);
  if (session.status === "finished") throw new ConfxError("session_finished", "Session is finished", { sessionId, operation: "finish" });
  const observation = await loadCurrentModel(session, options);
  const evaluation = evaluate(session.model, session.inputs, session.data ?? {});
  const state = evaluation.state;
  if (!state.completion.canFinish) {
    const responseState = sessionState(session, state, "unfinished", observation.textsChanged);
    if (options.refreshData) await saveObservedChanges(session, options, observation.changed);
    return { data: {
      finished: false,
      state: localizeSessionState(session.model, responseState, options.locale),
      blockers: state.completion.blockers,
    }, notices: observation.notices };
  }

  const result = buildResult(session.model, evaluation, "final");
  const finishedState: SessionState = {
    ...sessionState(session, state, "finished", observation.textsChanged),
    status: "finished",
    completion: { canFinish: true, blockers: [] },
  };
  const finishedAt = timestamp(options);
  session.status = "finished";
  session.finishedAt = finishedAt;
  session.updatedAt = finishedAt;
  session.snapshot = {
    timestamp: finishedAt,
    state: { ...finishedState, flags: { ...finishedState.flags, textsChanged: false } },
    result,
    inputs: session.inputs,
    inputDefinitions: session.inputDefinitions,
    model: { kind: "embedded", model: session.modelText, translations: session.translations },
    logicHash: session.logicHash,
    textHash: session.textHash,
    modelVersion: session.modelVersion,
    schemaVersion: session.schemaVersion,
    engineVersion: session.engineVersion,
    acceptedChanges: session.acceptedChanges,
    sourceChanges: session.sourceChanges,
    derivedFrom: session.derivedFrom,
    data: session.data ?? {},
    dataIdentity: session.dataIdentity ?? null,
    dataChanges: session.dataChanges ?? [],
  };
  delete session.snapshotState;
  delete session.snapshotResult;
  await saveSession(session, options);
  return {
    data: {
      finished: true,
      state: localizeSessionState(session.model, finishedState, options.locale),
      result: options.locale === undefined ? result : localize(session.model, result, options.locale) as Result,
    },
    notices: observation.notices,
  };
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function incompatibilityReason(
  variable: Variable | undefined,
  definition: InputDefinition | undefined,
  value: unknown,
  model: Model,
): InputIncompatibility["reason"] | undefined {
  if (!variable) return "unknown_variable";
  if (!definition || variable.kind !== definition.kind) return "kind_changed";
  if (variable.kind === "internal") {
    if (model.rules?.some((rule) => rule.target === variable.id)) return "kind_changed";
  }
  if (variable.type !== definition.type || (variable.multiple ?? false) !== definition.multiple) return "type_changed";
  if (variable.kind === "internal" && variable.type === "choice") {
    const selected = Array.isArray(value) ? value : [value];
    if (selected.some((choice) => !variable.choices?.some((entry) => entry.id === choice))) return "invalid_choice";
  }
  return undefined;
}

function incompatibilityPrecedence(reason: InputIncompatibility["reason"]): number {
  return { unknown_variable: 0, kind_changed: 1, type_changed: 2, invalid_choice: 3 }[reason];
}

function sortIncompatibilities(entries: InputIncompatibility[]): InputIncompatibility[] {
  return entries.sort((a, b) =>
    compareText(a.variable, b.variable)
    || incompatibilityPrecedence(a.reason) - incompatibilityPrecedence(b.reason));
}

export async function deriveSession(
  sessionId: string,
  options: DeriveOptions = {},
): Promise<SessionResponse<DeriveData>> {
  if (options.modelPath !== undefined && options.useEmbeddedModel) {
    throw new ConfxError("invalid_argument", "Model path and embedded model are mutually exclusive", {
      argument: "modelPath/useEmbeddedModel", reason: "mutually_exclusive",
    });
  }
  if (options.keepData && options.dataFiles && Object.keys(options.dataFiles).length > 0) {
    throw new ConfxError("invalid_argument", "keepData and dataFiles are mutually exclusive", {
      argument: "keepData/dataFiles", reason: "mutually_exclusive",
    });
  }
  const source = await readSession(sessionId, options);
  if (options.useEmbeddedModel && source.status !== "finished") {
    throw new ConfxError("no_snapshot", "Cannot use an embedded model for an unfinished session", {
      sessionId, operation: "embedded",
    });
  }
  if (options.carryDefaults && source.status !== "finished") {
    throw new ConfxError("no_snapshot", "Cannot carry defaults without a finished snapshot", {
      sessionId, operation: "carry_defaults",
    });
  }

  let beforeState: State | null = null;
  let beforeResult: Result | null = null;
  let baselineUnavailable: BaselineUnavailable | null = null;
  let sourceLogicHash: string;
  let sourceEngineVersion: string;
  const notices: SessionNotice[] = [];

  if (source.status === "finished") {
    const snapshot = source.snapshot;
    const snapshotState = snapshot?.state ?? source.snapshotState;
    const snapshotResult = snapshot?.result ?? source.snapshotResult;
    if (!snapshotState || !snapshotResult) {
      throw new ConfxError("storage_error", "Finished session has no complete snapshot", { sessionId, operation: "load" });
    }
    beforeState = snapshotState;
    beforeResult = snapshotResult;
    sourceLogicHash = snapshot?.logicHash ?? source.logicHash;
    sourceEngineVersion = snapshot?.engineVersion ?? source.engineVersion;
  } else {
    const loadedSource = await loadSource(source.modelSource, options.modelSource);
    const sourceHashes = hashModel(loadedSource.modelText, loadedSource.translations);
    sourceLogicHash = source.logicHash;
    sourceEngineVersion = source.engineVersion;
    const incompatible: InputIncompatibility[] = [];
    for (const [id, value] of Object.entries(source.inputs)) {
      const reason = incompatibilityReason(
        loadedSource.model.variables.find((variable) => variable.id === id),
        source.inputDefinitions[id],
        value,
        loadedSource.model,
      );
      if (reason) incompatible.push({ variable: id, reason });
    }
    sortIncompatibilities(incompatible);
    const textsChanged = source.textHash !== sourceHashes.textHash;
    if (textsChanged) {
      notices.push({ kind: "texts_changed", fromHash: source.textHash, toHash: sourceHashes.textHash });
    }
    if (source.engineVersion !== engineVersion && source.engineVersion.split(".")[0] === engineVersion.split(".")[0]) {
      notices.push({ kind: "engine_version_changed", fromVersion: source.engineVersion, toVersion: engineVersion });
    }

    const majorChanged = source.engineVersion.split(".")[0] !== engineVersion.split(".")[0];
    if (majorChanged && !options.force) {
      throw new ConfxError("engine_changed", "Engine major version changed; force is required", {
        stored: { logicHash: source.logicHash, modelVersion: source.modelVersion, engineVersion: source.engineVersion },
        current: { logicHash: sourceHashes.logicHash, modelVersion: loadedSource.model.modelVersion, engineVersion },
      });
    }
    if (source.logicHash !== sourceHashes.logicHash && incompatible.length === 0 && !options.force) {
      throw new ConfxError("model_changed", "Source model changed; force is required", {
        stored: { logicHash: source.logicHash, modelVersion: source.modelVersion, engineVersion: source.engineVersion },
        current: { logicHash: sourceHashes.logicHash, modelVersion: loadedSource.model.modelVersion, engineVersion },
      });
    }
    if (incompatible.length > 0) {
      baselineUnavailable = { kind: "incompatible_inputs", inputs: incompatible };
    } else {
      beforeState = evaluate(loadedSource.model, source.inputs, source.data ?? {}).state;
      const baselineEvaluation = evaluate(loadedSource.model, source.inputs, source.data ?? {});
      beforeResult = buildResult(loadedSource.model, baselineEvaluation, "provisional");
    }
  }

  let targetSource: ModelReference;
  if (options.modelPath !== undefined) {
    targetSource = { kind: "path", path: resolve(options.modelPath) };
  } else if (options.useEmbeddedModel) {
    const snapshot = source.snapshot;
    if (!snapshot) {
      throw new ConfxError("no_snapshot", "Cannot use an embedded model without a snapshot", {
        sessionId, operation: "embedded",
      });
    }
    targetSource = snapshot.model;
  } else {
    targetSource = source.modelSource;
  }
  const targetLoaded = await loadSource(targetSource, options.modelSource);
  const targetHashes = hashModel(targetLoaded.modelText, targetLoaded.translations);
  const newSessionId = options.idGenerator?.() ?? randomUUID();

  let loadedData: { data: Record<string, unknown[]>; dataVersion: string | null };
  if (options.keepData) {
    const sourceData = source.snapshot?.data ?? source.data ?? {};
    const issues = validateTableData(targetLoaded.model, sourceData);
    if (issues.length) throw new ConfxError("data_invalid", "Invalid table data", { issues });
    loadedData = {
      data: structuredClone(sourceData),
      dataVersion: (source.snapshot?.dataIdentity ?? source.dataIdentity)?.dataVersion ?? null,
    };
  } else {
    loadedData = await loadTableData(targetLoaded.model, targetSource, newSessionId, "derive", options);
  }
  const targetDataIdentity: DataIdentity | null = (targetLoaded.model.tables?.length ?? 0) > 0
    ? {
        dataHash: hashTableData(targetLoaded.model, loadedData.data),
        dataVersion: loadedData.dataVersion,
        loadedAt: timestamp(options),
      }
    : null;

  const sourceDefinitions = source.status === "finished"
    ? (source.snapshot?.inputDefinitions ?? source.inputDefinitions)
    : source.inputDefinitions;
  const sourceSnapshotState = source.status === "finished"
    ? (source.snapshot?.state ?? source.snapshotState)
    : null;
  const inputs: Record<string, unknown> = {};
  const inputDefinitions: Record<string, InputDefinition> = {};
  const droppedInputs: DroppedInput[] = [];
  const explicit = options.initialValues ?? {};

  for (const [id, value] of Object.entries(explicit)) {
    const variable = targetLoaded.model.variables.find((candidate) => candidate.id === id);
    if (!variable) throw new ConfxError("unknown_variable", `Unknown variable: ${id}`, { variable: id });
    validateInput(variable, value);
    if (variable.kind !== "parameter" && variable.kind !== "internal") {
      throw new ConfxError("invalid_argument", "Calculated values cannot be initial inputs", { argument: id, reason: "not_input" });
    }
    if (variable.kind === "internal") {
      if (targetLoaded.model.rules?.some((rule) => rule.target === id)) {
        throw new ConfxError("invalid_argument", "Calculated internals cannot be initial inputs", { argument: id, reason: "calculated_internal" });
      }
      if (variable.type === "choice") {
        const selected = Array.isArray(value) ? value : [value];
        if (selected.length === 0 || selected.some((choice) => !variable.choices?.some((entry) => entry.id === choice))) {
          throw new ConfxError("wrong_value", "Invalid constant internal choice", {
            variable: id, value, receivedType: Array.isArray(value) ? "array" : typeof value,
            reason: selected.length === 0 ? "empty_choice_list" : "invalid_choice",
          });
        }
      }
    }
    if (!(variable.kind === "parameter" && variable.type === "choice" && variable.multiple && Array.isArray(value) && value.length === 0)) {
      inputs[id] = value;
      inputDefinitions[id] = inputDefinition(variable);
    }
  }

  for (const [id, value] of Object.entries(source.status === "finished"
    ? (source.snapshot?.inputs ?? source.inputs)
    : source.inputs)) {
    if (Object.hasOwn(explicit, id)) continue;
    const variable = targetLoaded.model.variables.find((candidate) => candidate.id === id);
    const reason = incompatibilityReason(variable, sourceDefinitions[id], value, targetLoaded.model);
    if (reason) {
      droppedInputs.push({ variable: id, value: value as Value, source: "input", reason });
      continue;
    }
    if (variable) {
      inputs[id] = value;
      inputDefinitions[id] = inputDefinition(variable);
    }
  }

  if (options.carryDefaults) {
    for (const [id, variableState] of Object.entries(sourceSnapshotState?.variables ?? {})) {
      if (!Object.hasOwn(explicit, id)
        && !Object.hasOwn(source.status === "finished" ? (source.snapshot?.inputs ?? source.inputs) : source.inputs, id)
        && variableState.kind === "parameter"
        && variableState.source === "default"
        && variableState.value !== null) {
        const variable = targetLoaded.model.variables.find((candidate) => candidate.id === id);
        const reason = incompatibilityReason(variable, sourceDefinitions[id], variableState.value, targetLoaded.model);
        if (reason) {
          droppedInputs.push({ variable: id, value: variableState.value, source: "carried_default", reason });
          continue;
        }
        if (variable) {
          inputs[id] = variableState.value;
          inputDefinitions[id] = inputDefinition(variable);
        }
      }
    }
  }

  droppedInputs.sort((a, b) =>
    compareText(a.variable, b.variable)
    || incompatibilityPrecedence(a.reason) - incompatibilityPrecedence(b.reason));

  const createdAt = timestamp(options);
  const newSession: StoredSession = {
    sessionId: newSessionId,
    modelPath: targetSource.kind === "path" ? targetSource.path : "",
    modelSource: targetSource,
    modelText: targetLoaded.modelText,
    translations: targetLoaded.translations,
    model: targetLoaded.model,
    inputs,
    inputDefinitions,
    ...targetHashes,
    modelVersion: targetLoaded.model.modelVersion,
    engineVersion,
    acceptedChanges: [],
    sourceChanges: [],
    derivedFrom: { sessionId, mode: options.modelPath ? "path" : options.useEmbeddedModel ? "embedded" : "current", sourceLogicHash },
    schemaVersion: targetLoaded.model.schemaVersion,
    createdAt,
    updatedAt: createdAt,
    status: "unfinished",
    data: loadedData.data,
    dataIdentity: targetDataIdentity,
    dataChanges: [],
  };
  const targetEvaluation = evaluate(targetLoaded.model, inputs, loadedData.data);
  const state = sessionState(newSession, targetEvaluation.state, "unfinished");
  const result = buildResult(targetLoaded.model, targetEvaluation, "provisional");
  await saveSession(newSession, options);

  let diff = null;
  if (!baselineUnavailable && beforeState && beforeResult) {
    diff = { state: diffState(beforeState, state), result: diffResult(beforeResult, result) };
  }
  const flags = {
    modelChanged: sourceLogicHash !== targetHashes.logicHash,
    engineChanged: sourceEngineVersion.split(".")[0] !== engineVersion.split(".")[0],
  };
  return {
    data: {
      sessionId: newSessionId,
      state: localizeSessionState(targetLoaded.model, state, options.locale),
      droppedInputs,
      diff,
      baselineUnavailable,
      flags,
    },
    notices,
  };
}
