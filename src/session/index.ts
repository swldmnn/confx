// Session layer entry point (`confx`). WP 8–9 session commands.
export * from "../core/index.js";

import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { randomUUID } from "node:crypto";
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
  dataChanges: [];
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
};

export interface StoreOptions {
  storeDir?: string;
  force?: boolean;
  modelPath?: string;
  clock?: () => Date;
}

export interface StartOptions extends StoreOptions {
  initialValues?: Record<string, Value>;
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

function inputDefinition(variable: Variable): InputDefinition {
  if (variable.kind !== "parameter" && variable.kind !== "internal") {
    throw new ConfxError("invalid_argument", "Calculated values cannot be inputs", { argument: variable.id, reason: "not_input" });
  }
  return { kind: variable.kind, type: variable.type, multiple: variable.multiple ?? false };
}

function sessionPath(storeDir: string, sessionId: string): string {
  return resolve(storeDir, "sessions", `${sessionId}.json`);
}

async function readSession(sessionId: string, options: StoreOptions): Promise<StoredSession> {
  try {
    const text = await readFile(sessionPath(defaultStoreDir(options), sessionId), "utf8");
    const session = JSON.parse(text) as StoredSession;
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
    session.schemaVersion ??= session.model.schemaVersion;
    return session;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ConfxError("session_not_found", `Session not found: ${sessionId}`, { sessionId });
    }
    throw new ConfxError("storage_error", "Could not load session", { sessionId, operation: "load" });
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

async function loadPathModel(modelPath: string): Promise<{ modelText: string; translations: Record<string, string>; model: Model }> {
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
  model = loadModel(modelText, translations);
  const diagnostics = validateModel(model, translations);
  if (diagnostics.some((entry) => entry.severity === "error")) throw new ConfxError("model_invalid", "Invalid model", { diagnostics });
  return { modelText, translations, model };
}

export async function validateModelFile(modelPath: string): Promise<SessionResponse<ValidationData>> {
  try {
    const { model, translations } = await loadPathModel(modelPath);
    const diagnostics = validateModel(model, translations);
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
    data: null,
    dataChanges: [],
  };
}

function evaluateSession(session: StoredSession): State {
  return evaluate(session.model, session.inputs).state;
}

async function loadCurrentModel(session: StoredSession, options: StoreOptions): Promise<{ notices: SessionNotice[]; changed: boolean; textsChanged: boolean }> {
  const source: ModelReference = options.modelPath === undefined
    ? session.modelSource
    : { kind: "path", path: resolve(options.modelPath) };
  let loaded: { modelText: string; translations: Record<string, string>; model: Model };
  if (source.kind === "path") loaded = await loadPathModel(source.path);
  else {
    const model = loadModel(source.model, source.translations);
    const diagnostics = validateModel(model, source.translations).filter((entry) => entry.severity === "error");
    if (diagnostics.length > 0) throw new ConfxError("model_invalid", "Invalid model", { diagnostics });
    loaded = { modelText: source.model, translations: source.translations, model };
  }
  const sourceChanged = JSON.stringify(source) !== JSON.stringify(session.modelSource);
  const hashes = hashModel(loaded.modelText, loaded.translations);
  const stored = { logicHash: session.logicHash, modelVersion: session.modelVersion, engineVersion: session.engineVersion };
  const current = { logicHash: hashes.logicHash, modelVersion: loaded.model.modelVersion, engineVersion };
  const logicChanged = stored.logicHash !== current.logicHash;
  const majorChanged = stored.engineVersion.split(".")[0] !== current.engineVersion.split(".")[0];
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
    if (incompatible.length) throw new ConfxError("incompatible_inputs", "Stored inputs are incompatible with the model", { inputs: incompatible });
  }
  if (logicChanged && !options.force) throw new ConfxError("model_changed", "Model changed; force is required", { stored, current });
  if (majorChanged && !options.force) throw new ConfxError("engine_changed", "Engine major version changed; force is required", { stored, current });
  const textsChanged = session.textHash !== hashes.textHash;
  const notices: SessionNotice[] = [];
  if (textsChanged) notices.push({ kind: "texts_changed", fromHash: session.textHash, toHash: hashes.textHash });
  if (!majorChanged && session.engineVersion !== engineVersion) {
    notices.push({ kind: "engine_version_changed", fromVersion: session.engineVersion, toVersion: engineVersion });
  }
  if (logicChanged || majorChanged) {
    session.acceptedChanges.push({ at: timestamp(options), from: stored, to: current });
    session.inputDefinitions = Object.fromEntries(Object.keys(session.inputs).map((id) => {
      const variable = loaded.model.variables.find((candidate) => candidate.id === id)!;
      return [id, inputDefinition(variable)];
    }));
  }
  if (sourceChanged) session.sourceChanges.push({ at: timestamp(options), from: session.modelSource, to: source });
  const changed = sourceChanged || logicChanged || textsChanged || session.engineVersion !== engineVersion;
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
  const loaded = await loadPathModel(modelPath);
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

  const sessionId = randomUUID();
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
    schemaVersion: loaded.model.schemaVersion,
    createdAt,
    updatedAt: createdAt,
    status: "unfinished",
  };
  const storeDir = defaultStoreDir(options);
  const state = sessionState(session, evaluateSession(session));
  await writeSession(storeDir, session);
  return {
    data: { sessionId, state },
    notices: [],
  };
}

function validateInput(variable: { id?: string; kind: string; type: string; multiple?: boolean | undefined }, value: unknown): void {
  const variableId = variable.id ?? "";
  if (value === null) {
    throw new ConfxError("wrong_value", "Null is not a valid input", {
      variable: variableId, value: null, receivedType: "null", reason: "null",
    });
  }
  if (variable.type === "int") {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
      throw new ConfxError("wrong_value", "Integer input must be a safe integer", {
        variable: variableId, value: value as Value, receivedType: typeof value, reason: "unsafe_integer",
      });
    }
  }
  if (variable.type === "float") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new ConfxError("wrong_value", "Float input must be finite", {
        variable: variableId, value: value as Value, receivedType: typeof value, reason: "non_finite",
      });
    }
  }
  if (variable.type === "string" && typeof value !== "string") {
    throw new ConfxError("wrong_value", "String input has wrong type", {
      variable: variableId, value: value as Value, receivedType: typeof value, reason: "wrong_type",
    });
  }
  if (variable.type === "bool" && typeof value !== "boolean") {
    throw new ConfxError("wrong_value", "Boolean input has wrong type", {
      variable: variableId, value: value as Value, receivedType: typeof value, reason: "wrong_type",
    });
  }
  if (variable.type === "choice" && variable.multiple) {
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string") || new Set(value as string[]).size !== (value as string[]).length) {
      throw new ConfxError("wrong_value", "Multiple choice input must contain unique strings", {
        variable: variableId, value: value as Value, receivedType: Array.isArray(value) ? "array" : typeof value, reason: "duplicate_choice",
      });
    }
  }
  if (variable.type === "choice" && !variable.multiple && typeof value !== "string") {
    throw new ConfxError("wrong_value", "Choice input must be a string", {
      variable: variableId, value: value as Value, receivedType: typeof value, reason: "wrong_type",
    });
  }
}

function validateInputFor(variable: { id: string; kind: string; type: string; multiple?: boolean | undefined }, value: unknown): void {
  try {
    validateInput(variable, value);
  } catch (error) {
    if (error instanceof ConfxError && error.code === "wrong_value") {
      const details = error.details as { receivedType: string; reason: "null" | "invalid_choice" | "wrong_type" | "non_finite" | "unsafe_integer" | "duplicate_choice" | "empty_choice_list" };
      throw new ConfxError("wrong_value", error.message, {
        variable: variable.id,
        value: value as Value,
        receivedType: details.receivedType,
        reason: details.reason,
      });
    }
    throw error;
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
  validateInputFor(variable, value);
  if (variable.type === "choice" && variable.multiple && Array.isArray(value) && value.length === 0) {
    delete session.inputs[id];
    delete session.inputDefinitions[id];
  } else {
    session.inputs[id] = value;
    session.inputDefinitions[id] = inputDefinition(variable);
  }
  const state = sessionState(session, evaluateSession(session), "unfinished", observation.textsChanged);
  session.updatedAt = timestamp(options);
  await writeSession(defaultStoreDir(options), session);
  return { data: state, notices: observation.notices };
}

export async function resetParameter(
  sessionId: string,
  id: string,
  options: StoreOptions = {},
): Promise<SessionResponse<SessionState>> {
  const session = await readSession(sessionId, options);
  if (session.status === "finished") throw new ConfxError("session_finished", "Session is finished", { sessionId, operation: "reset" });
  const observation = await loadCurrentModel(session, options);
  if (!session.model.variables.some((variable) => variable.id === id && variable.kind === "parameter")) {
    throw new ConfxError("unknown_variable", `Unknown variable: ${id}`, { variable: id });
  }
  delete session.inputs[id];
  delete session.inputDefinitions[id];
  const state = sessionState(session, evaluateSession(session), "unfinished", observation.textsChanged);
  session.updatedAt = timestamp(options);
  await writeSession(defaultStoreDir(options), session);
  return { data: state, notices: observation.notices };
}

function checkFinishedOptions(options: StoreOptions): void {
  if (options.force) throw new ConfxError("invalid_argument", "Cannot force a finished session", { argument: "force", reason: "session_finished" });
  if (options.modelPath !== undefined) throw new ConfxError("invalid_argument", "Cannot change the model of a finished session", { argument: "modelPath", reason: "session_finished" });
}

async function saveObservedChanges(session: StoredSession, options: StoreOptions, changed: boolean): Promise<void> {
  if (!changed) return;
  session.updatedAt = timestamp(options);
  await writeSession(defaultStoreDir(options), session);
}

export async function getState(sessionId: string, options: ReadOptions = {}): Promise<SessionResponse<SessionState>> {
  const session = await readSession(sessionId, options);
  if (session.status === "finished") {
    checkFinishedOptions(options);
    const snapshotState = session.snapshot?.state ?? session.snapshotState;
    if (!snapshotState) throw new ConfxError("storage_error", "Finished session has no state snapshot", { sessionId, operation: "load" });
    return { data: snapshotState, notices: [] };
  }
  const observation = await loadCurrentModel(session, options);
  const state = sessionState(session, evaluateSession(session), "unfinished", observation.textsChanged);
  await saveObservedChanges(session, options, observation.changed);
  return { data: state, notices: observation.notices };
}

export async function getNextOpenParameter(
  sessionId: string,
  options: StoreOptions & { includeOptional?: boolean } = {},
): Promise<SessionResponse<VariableState | null>> {
  const session = await readSession(sessionId, options);
  if (session.status === "finished") {
    checkFinishedOptions(options);
    if (!session.snapshot?.state && !session.snapshotState) throw new ConfxError("storage_error", "Finished session has no state snapshot", { sessionId, operation: "load" });
    return { data: null, notices: [] };
  }
  const observation = await loadCurrentModel(session, options);
  const evaluation = evaluate(session.model, session.inputs);
  await saveObservedChanges(session, options, observation.changed);
  return {
    data: nextOpenParameter(
      session.model,
      evaluation,
      options.includeOptional === undefined ? {} : { includeOptional: options.includeOptional },
    ),
    notices: observation.notices,
  };
}

export async function getOrderLines(sessionId: string, options: ReadOptions = {}): Promise<SessionResponse<Result>> {
  const session = await readSession(sessionId, options);
  if (session.status === "finished") {
    checkFinishedOptions(options);
    const snapshotResult = session.snapshot?.result ?? session.snapshotResult;
    if (!snapshotResult) throw new ConfxError("storage_error", "Finished session has no result snapshot", { sessionId, operation: "load" });
    return { data: snapshotResult, notices: [] };
  }
  const observation = await loadCurrentModel(session, options);
  const evaluation = evaluate(session.model, session.inputs);
  const result = buildResult(session.model, evaluation, "provisional");
  await saveObservedChanges(session, options, observation.changed);
  return { data: result, notices: observation.notices };
}

export async function finishSession(
  sessionId: string,
  options: StoreOptions = {},
): Promise<SessionResponse<{ finished: true; state: SessionState; result: Result } | { finished: false; state: SessionState; blockers: Blocker[] }>> {
  const session = await readSession(sessionId, options);
  if (session.status === "finished") throw new ConfxError("session_finished", "Session is finished", { sessionId, operation: "finish" });
  const observation = await loadCurrentModel(session, options);
  const evaluation = evaluate(session.model, session.inputs);
  const state = evaluation.state;
  if (!state.completion.canFinish) {
    const responseState = sessionState(session, state, "unfinished", observation.textsChanged);
    return { data: { finished: false, state: responseState, blockers: state.completion.blockers }, notices: observation.notices };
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
    dataChanges: [],
  };
  delete session.snapshotState;
  delete session.snapshotResult;
  await writeSession(defaultStoreDir(options), session);
  return { data: { finished: true, state: finishedState, result }, notices: observation.notices };
}
