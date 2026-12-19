import { createServer } from "node:http";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ConfxError,
  FileModelSource,
  finishSession,
  getOrderLines,
  getState,
  resetParameter,
  setParameter,
  startSession,
} from "../dist/session/index.js";

const directory = dirname(fileURLToPath(import.meta.url));
const defaultModelPath = resolve(process.argv[2] ?? resolve(directory, "../tests/golden/core/desk/model.yaml"));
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
  const path = body.directory === undefined
    ? dirname(body.modelPath === undefined ? defaultModelPath : resolve(requiredString(body, "modelPath")))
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
    if (type.isFile() && /\.ya?ml$/i.test(entry.name)) return { name: entry.name, path: entryPath, type: "file" };
    return null;
  }));
  const visible = entries.filter((entry) => entry !== null);
  visible.sort((a, b) => (a.type === "directory" ? 0 : 1) - (b.type === "directory" ? 0 : 1) || a.name.localeCompare(b.name));
  const parent = dirname(path);
  return { directory: path, parent: parent === path ? null : parent, entries: visible };
}

async function execute(action, body) {
  if (action === "browse") return browse(body);
  let response;
  let model;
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
    const started = await startSession(modelPath, { modelSource });
    response = { data: started.data.state, notices: started.notices };
    model = { path: modelPath, text: modelText };
  } else {
    const sessionId = requiredString(body, "sessionId");
    if (action === "state") response = await getState(sessionId);
    else if (action === "set") response = await setParameter(sessionId, requiredString(body, "id"), body.value);
    else if (action === "reset") response = await resetParameter(sessionId, requiredString(body, "id"));
    else if (action === "finish") {
      const finished = await finishSession(sessionId);
      response = { data: finished.data.state, notices: finished.notices };
    } else throw new RequestError("Unknown action");
  }
  const lines = await getOrderLines(response.data.sessionId);
  return { state: response.data, result: lines.data, notices: [...response.notices, ...lines.notices], ...(model && { model }) };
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
    if (!["browse", "start", "state", "set", "reset", "finish"].includes(action)) throw new RequestError("Unknown action");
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
