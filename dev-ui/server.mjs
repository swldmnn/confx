import { createServer } from "node:http";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ConfxError,
  deriveSession,
  FileModelSource,
  finishSession,
  getOrderLines,
  getState,
  InputDefinition,
  JsonSessionStore,
  Model,
  ModelReference,
  Result,
  SessionState,
  Value,
  resetParameter,
  setParameter,
  startSession,
} from "../dist/session/index.js";

const directory = dirname(fileURLToPath(import.meta.url));
const defaultModelPath = resolve(process.argv[2] ?? resolve(directory, "../tests/golden/core/desk/model.yaml"));
const defaultStoreDir = resolve(process.env.CONFX_STORE ?? ".confx");
const portText = process.env.CONFX_DEV_PORT ?? "3000";
if (!/^\d+$/.test(portText) || Number(portText) > 65535) throw new Error("CONFX_DEV_PORT must be a port number from 0 to 65535");
const port = Number(portText);
const files = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/assets/confx_logo.svg": ["../assets/confx_logo.svg", "image/svg+xml"],
};

let pending = Promise.resolve();
class RequestError extends Error {}

function serialize(operation) {
  const result = pending.then(operation);
  pending = result.then(() => undefined, () => undefined);
  return result;
}

function send(response, status, data) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(data));
}

async function bodyOf(request) {
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 65536) throw new RequestError("Request body exceeds 64 KiB");
  }
  const value = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RequestError("Expected a JSON object");
  return value;
}

function requiredString(body, key) {
  if (typeof body[key] !== "string" || !body[key]) throw new RequestError(`${key} must be a non-empty string`);
  return body[key];
}

async function browse(body) {
  const kind = body.kind ?? "model";
  if (kind !== "model" && kind !== "session") throw new RequestError("Invalid file type");
  const selected = kind === "session" ? body.sessionPath : body.modelPath;
  const initial = selected === undefined || selected === ""
    ? (kind === "session" ? defaultStoreDir : defaultModelPath)
    : resolve(requiredString(body, kind === "session" ? "sessionPath" : "modelPath"));
  const path = body.directory === undefined
    ? (kind === "session" && !initial.endsWith(".json") ? initial : dirname(initial))
    : resolve(requiredString(body, "directory"));
  let contents;
  try {
    contents = await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) {
      throw new RequestError(`Cannot read directory ${path}: ${error.message}`);
    }
    throw error;
  }
  const entries = await Promise.all(contents.map(async (entry) => {
    const entryPath = join(path, entry.name);
    let type = entry;
    if (entry.isSymbolicLink()) {
      try {
        type = await stat(entryPath);
      } catch (error) {
        if (typeof error.code !== "string") throw error;
        return { name: entry.name, path: entryPath, type: "unavailable", error: error.code };
      }
    }
    if (type.isDirectory()) return { name: entry.name, path: entryPath, type: "directory" };
    if (type.isFile() && (kind === "session" ? entry.name.endsWith(".json") : /\.ya?ml$/i.test(entry.name))) {
      return { name: entry.name, path: entryPath, type: "file" };
    }
    return null;
  }));
  const visible = entries.filter((entry) => entry !== null);
  visible.sort((a, b) => (a.type === "directory" ? 0 : 1) - (b.type === "directory" ? 0 : 1) || a.name.localeCompare(b.name));
  const parent = dirname(path);
  return { directory: path, parent: parent === path ? null : parent, entries: visible };
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function sessionFile(path) {
  const absolute = resolve(path);
  const filename = basename(absolute);
  if (!filename.endsWith(".json") || filename === ".json") throw new RequestError("Select a session JSON file");
  let contents;
  try {
    contents = await readFile(absolute, "utf8");
  } catch (error) {
    if (["ENOENT", "EISDIR", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) {
      throw new RequestError(`Cannot read session file: ${error.message}`);
    }
    throw error;
  }
  let session;
  try {
    session = JSON.parse(contents);
  } catch (error) {
    if (error instanceof SyntaxError) throw new RequestError("Invalid session JSON");
    throw error;
  }
  const sessionId = filename.slice(0, -5);
  if (!isRecord(session) || session.sessionId !== sessionId
    || !["unfinished", "finished"].includes(session.status)
    || !isRecord(session.inputs) || typeof session.modelText !== "string"
    || Object.values(session.inputs).some((value) => value === null || !Value.safeParse(value).success)
    || !isRecord(session.translations) || Object.values(session.translations).some((value) => typeof value !== "string")
    || !Model.safeParse(session.model).success
    || (session.modelSource !== undefined && !ModelReference.safeParse(session.modelSource).success)
    || (session.inputDefinitions !== undefined && (!isRecord(session.inputDefinitions)
      || Object.values(session.inputDefinitions).some((definition) => !InputDefinition.safeParse(definition).success)))
    || (session.status === "finished" && (isRecord(session.snapshot)
      ? !SessionState.safeParse(session.snapshot.state).success || !Result.safeParse(session.snapshot.result).success
        || !ModelReference.safeParse(session.snapshot.model).success || session.snapshot.model.kind !== "embedded"
      : !SessionState.safeParse(session.snapshotState).success || !Result.safeParse(session.snapshotResult).success))) {
    throw new RequestError("Invalid session file or session ID does not match filename");
  }
  return { path: absolute, storeDir: dirname(absolute), sessionId };
}

async function sessionModel(storeDir, sessionId) {
  const session = await new JsonSessionStore(storeDir).load(sessionId);
  if (session.status === "finished" && session.snapshot?.model) {
    return { path: session.modelSource.kind === "path" ? session.modelSource.path : "<embedded>", text: session.snapshot.model.model };
  }
  return { path: session.modelSource.kind === "path" ? session.modelSource.path : "<embedded>", text: session.modelText };
}

async function execute(action, body) {
  if (action === "config") return { storeDir: defaultStoreDir };
  if (action === "browse") return browse(body);
  if (action === "session-file") return sessionFile(requiredString(body, "sessionPath"));
  let response;
  let model;
  let derivation;
  let storeDir = body.storeDir === undefined ? defaultStoreDir : resolve(requiredString(body, "storeDir"));
  if (action === "start") {
    const modelPath = resolve(body.modelPath === undefined ? defaultModelPath : requiredString(body, "modelPath"));
    const source = new FileModelSource();
    let modelText;
    const modelSource = {
      async load(reference) {
        const contents = await source.load(reference);
        modelText = contents.modelText;
        return contents;
      },
    };
    storeDir = defaultStoreDir;
    const started = await startSession(modelPath, { modelSource, storeDir });
    response = { data: started.data.state, notices: started.notices };
    model = { path: modelPath, text: modelText };
  } else if (action === "load") {
    const file = await sessionFile(requiredString(body, "sessionPath"));
    storeDir = file.storeDir;
    response = await getState(file.sessionId, { storeDir });
    model = await sessionModel(storeDir, file.sessionId);
  } else {
    const sessionId = requiredString(body, "sessionId");
    if (action === "state") response = await getState(sessionId, { storeDir });
    else if (action === "set") response = await setParameter(sessionId, requiredString(body, "id"), body.value, { storeDir });
    else if (action === "reset") response = await resetParameter(sessionId, requiredString(body, "id"), { storeDir });
    else if (action === "finish") {
      const finished = await finishSession(sessionId, { storeDir });
      response = { data: finished.data.state, notices: finished.notices };
    } else if (action === "clone") {
      const derived = await deriveSession(sessionId, { storeDir });
      response = { data: derived.data.state, notices: derived.notices };
      derivation = {
        droppedInputs: derived.data.droppedInputs,
        baselineUnavailable: derived.data.baselineUnavailable,
        flags: derived.data.flags,
      };
      model = await sessionModel(storeDir, response.data.sessionId);
    } else throw new RequestError("Unknown action");
  }
  const lines = await getOrderLines(response.data.sessionId, { storeDir });
  return {
    state: response.data, result: lines.data, storeDir,
    sessionPath: join(storeDir, `${response.data.sessionId}.json`),
    notices: [...response.notices, ...lines.notices], ...(model && { model }), ...(derivation && { derivation }),
  };
}

const server = createServer(async (request, response) => {
  const address = server.address();
  const host = address && typeof address !== "string" ? `127.0.0.1:${address.port}` : "";
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("content-security-policy", "default-src 'self'; base-uri 'none'; frame-ancestors 'none'");
  if (request.headers.host !== host) return send(response, 403, { error: "Invalid host" });

  const path = request.url?.split("?")[0];
  if (request.method === "GET" && Object.hasOwn(files, path)) {
    const [file, type] = files[path];
    try {
      const contents = await readFile(resolve(directory, file));
      response.writeHead(200, { "content-type": type, "cache-control": "no-store" });
      response.end(contents);
    } catch (error) {
      console.error(error);
      send(response, 500, { error: "Could not read development UI" });
    }
    return;
  }
  if (request.method !== "POST" || path !== "/api") return send(response, 404, { error: "Not found" });
  if (request.headers.origin !== `http://${host}` || request.headers["content-type"] !== "application/json") {
    return send(response, 403, { error: "Same-origin JSON requests only" });
  }
  let body;
  try {
    body = await bodyOf(request);
  } catch (error) {
    if (!(error instanceof RequestError) && !(error instanceof SyntaxError)) {
      console.error(error);
      return send(response, 500, { error: "Could not read request" });
    }
    return send(response, 400, { error: error.message });
  }
  try {
    const action = requiredString(body, "action");
    if (!["config", "browse", "session-file", "load", "clone", "start", "state", "set", "reset", "finish"].includes(action)) throw new RequestError("Unknown action");
    const result = await serialize(() => execute(action, body));
    send(response, 200, result);
  } catch (error) {
    if (error instanceof ConfxError) return send(response, 400, { error: error.toJSON() });
    if (error instanceof RequestError) return send(response, 400, { error: error.message });
    console.error(error);
    send(response, 500, { error: "Unexpected server error" });
  }
});

server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  console.log(`Development UI: http://127.0.0.1:${address.port}/`);
  console.log(`Default model: ${defaultModelPath}`);
});
