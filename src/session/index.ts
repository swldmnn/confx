// Session layer entry point (`confx`). WP 8–9 session commands.
export * from "../core/index.js";

import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  ConfxError,
  buildResult,
  evaluate,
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
} from "../core/index.js";

export type StoredSession = {
  sessionId: string;
  modelPath: string;
  modelText: string;
  translations: Record<string, string>;
  model: Model;
  inputs: Record<string, unknown>;
  status: "unfinished" | "finished";
  snapshotState: SessionState | null;
  snapshotResult: Result | null;
};

export interface StoreOptions {
  storeDir?: string;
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

function sessionPath(storeDir: string, sessionId: string): string {
  return resolve(storeDir, "sessions", `${sessionId}.json`);
}

async function readSession(sessionId: string, options: StoreOptions): Promise<StoredSession> {
  try {
    const text = await readFile(sessionPath(defaultStoreDir(options), sessionId), "utf8");
    return JSON.parse(text) as StoredSession;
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
  const diagnostics = validateModel(model, translations).filter((entry) => entry.severity === "error");
  if (diagnostics.length > 0) throw new ConfxError("model_invalid", "Invalid model", { diagnostics });
  return { modelText, translations, model };
}

function sessionState(
  session: StoredSession,
  state: State,
  status: "unfinished" | "finished" = "unfinished",
): SessionState {
  if (session.status === "finished" && session.snapshotState) return session.snapshotState;
  return {
    ...state,
    sessionId: session.sessionId,
    model: session.model.model ?? null,
    status,
    modelVersion: session.model.modelVersion,
    flags: { modelChanged: false, engineChanged: false, textsChanged: false },
    acceptedChanges: [],
    data: null,
    dataChanges: [],
  };
}

function evaluateSession(session: StoredSession): State {
  return evaluate(session.model, session.inputs).state;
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
  const session: StoredSession = {
    sessionId,
    modelPath: isAbsolute(modelPath) ? modelPath : resolve(modelPath),
    modelText: loaded.modelText,
    translations: loaded.translations,
    model: loaded.model,
    inputs,
    status: "unfinished",
    snapshotState: null,
    snapshotResult: null,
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
  const session = await readSession(sessionId, options);
  if (session.status === "finished") throw new ConfxError("session_finished", "Session is finished", { sessionId, operation: "set" });
  const variable = session.model.variables.find((candidate) => candidate.id === id);
  if (!variable) throw new ConfxError("unknown_variable", `Unknown variable: ${id}`, { variable: id });
  if (variable.kind !== "parameter") throw new ConfxError("invalid_argument", "Only parameters can be set", { argument: id, reason: "not_parameter" });
  validateInputFor(variable, value);
  if (variable.type === "choice" && variable.multiple && Array.isArray(value) && value.length === 0) delete session.inputs[id];
  else session.inputs[id] = value;
  const state = sessionState(session, evaluateSession(session));
  await writeSession(defaultStoreDir(options), session);
  return { data: state, notices: [] };
}

export async function resetParameter(
  sessionId: string,
  id: string,
  options: StoreOptions = {},
): Promise<SessionResponse<SessionState>> {
  const session = await readSession(sessionId, options);
  if (session.status === "finished") throw new ConfxError("session_finished", "Session is finished", { sessionId, operation: "reset" });
  if (!session.model.variables.some((variable) => variable.id === id && variable.kind === "parameter")) {
    throw new ConfxError("unknown_variable", `Unknown variable: ${id}`, { variable: id });
  }
  delete session.inputs[id];
  const state = sessionState(session, evaluateSession(session));
  await writeSession(defaultStoreDir(options), session);
  return { data: state, notices: [] };
}

export async function getState(sessionId: string, options: ReadOptions = {}): Promise<SessionResponse<SessionState>> {
  const session = await readSession(sessionId, options);
  if (session.status === "finished" && session.snapshotState) {
    return { data: session.snapshotState, notices: [] };
  }
  return { data: sessionState(session, evaluateSession(session)), notices: [] };
}

export async function getNextOpenParameter(
  sessionId: string,
  options: StoreOptions & { includeOptional?: boolean } = {},
): Promise<SessionResponse<VariableState | null>> {
  const session = await readSession(sessionId, options);
  if (session.status === "finished" && session.snapshotState) return { data: null, notices: [] };
  const evaluation = evaluate(session.model, session.inputs);
  return {
    data: nextOpenParameter(
      session.model,
      evaluation,
      options.includeOptional === undefined ? {} : { includeOptional: options.includeOptional },
    ),
    notices: [],
  };
}

export async function getOrderLines(sessionId: string, options: ReadOptions = {}): Promise<SessionResponse<Result>> {
  const session = await readSession(sessionId, options);
  if (session.status === "finished" && session.snapshotResult) return { data: session.snapshotResult, notices: [] };
  const evaluation = evaluate(session.model, session.inputs);
  return { data: buildResult(session.model, evaluation, "provisional"), notices: [] };
}

export async function finishSession(
  sessionId: string,
  options: StoreOptions = {},
): Promise<SessionResponse<{ finished: true; state: SessionState; result: Result } | { finished: false; state: SessionState; blockers: Blocker[] }>> {
  const session = await readSession(sessionId, options);
  if (session.status === "finished") throw new ConfxError("session_finished", "Session is finished", { sessionId, operation: "finish" });
  const evaluation = evaluate(session.model, session.inputs);
  const state = evaluation.state;
  if (!state.completion.canFinish) {
    const responseState = sessionState(session, state);
    return { data: { finished: false, state: responseState, blockers: state.completion.blockers }, notices: [] };
  }

  const result = buildResult(session.model, evaluation, "final");
  const finishedState: SessionState = {
    ...sessionState(session, state, "finished"),
    status: "finished",
    completion: { canFinish: true, blockers: [] },
  };
  session.status = "finished";
  session.snapshotState = finishedState;
  session.snapshotResult = result;
  await writeSession(defaultStoreDir(options), session);
  return { data: { finished: true, state: finishedState, result }, notices: [] };
}
