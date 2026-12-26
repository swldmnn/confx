import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

let server: ChildProcess;
let store: string;
let origin: string;
let stderr = "";

beforeAll(async () => {
  store = await mkdtemp(join(tmpdir(), "confx-dev-ui-"));
  server = spawn(process.execPath, ["dev-ui/server.mjs"], {
    cwd: process.cwd(),
    env: { ...process.env, CONFX_DEV_PORT: "0", CONFX_STORE: store },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  origin = await new Promise<string>((resolve, reject) => {
    let output = "";
    server.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const match = /Development UI: (http:\/\/127\.0\.0\.1:\d+)\//.exec(output);
      if (match?.[1]) resolve(match[1]);
    });
    server.once("error", reject);
    server.once("exit", (code) => reject(new Error(`Server exited: ${code}\n${stderr}`)));
  });
});

afterAll(async () => {
  if (server && server.exitCode === null) {
    const exited = new Promise<void>((resolve) => server.once("exit", () => resolve()));
    server.kill();
    await exited;
  }
  if (store) await rm(store, { recursive: true, force: true });
});

type Reply = {
  state: {
    sessionId: string;
    status: string;
    variables: Record<string, { value: unknown; max: number | null; choices?: { id: string; label?: string; available: boolean }[] }>;
    conflicts: { variable: string; kind: string }[];
    completion: { canFinish: boolean; blockers: unknown[] };
  };
  result: { status: string; total: number | null };
  notices: unknown[];
  model?: { path: string; text: string };
  storeDir: string;
  sessionPath: string;
  derivation?: { droppedInputs: unknown[]; baselineUnavailable: unknown };
};

async function api(body: object): Promise<Reply> {
  const response = await fetch(`${origin}/api`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return await response.json() as Reply;
}

describe("development UI server", () => {
  test("serves the UI and rejects cross-origin requests", async () => {
    const page = await fetch(origin);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("confx ~/ development console");
    const response = await fetch(`${origin}/api`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://example.com" },
      body: JSON.stringify({ action: "start" }),
    });
    expect(response.status).toBe(403);
  });

  test("serves the logo referenced by the header", async () => {
    const page = await fetch(origin);
    const html = await page.text();
    expect(html).toContain('src="/assets/confx_logo.svg"');
    expect(html).toContain("<h1>confx ~/ development console</h1>");
    expect(html).not.toContain("Local testing only");

    const logo = await fetch(`${origin}/assets/confx_logo.svg`);
    expect(logo.status).toBe(200);
    expect(logo.headers.get("content-type")).toBe("image/svg+xml");
    expect(await logo.text()).toBe(await readFile("assets/confx_logo.svg", "utf8"));
  });

  test("selects a model and returns the exact loaded YAML", async () => {
    const desk = await api({ action: "start" });
    const deskPath = join(process.cwd(), "tests/golden/core/desk/model.yaml");
    expect(desk.model).toEqual({ path: deskPath, text: await readFile(deskPath, "utf8") });

    const selected = await api({ action: "start", modelPath: "tests/golden/core/constraints/model.yaml" });
    const selectedPath = join(process.cwd(), "tests/golden/core/constraints/model.yaml");
    expect(selected.model).toEqual({ path: selectedPath, text: await readFile(selectedPath, "utf8") });
    expect(selected.state.variables.gate).toBeDefined();
    expect(selected.state.sessionId).not.toBe(desk.state.sessionId);

    const missing = await fetch(`${origin}/api`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ action: "start", modelPath: join(store, "missing.yaml") }),
    });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: { code: "model_not_found" } });
    expect((await api({ action: "state", sessionId: selected.state.sessionId })).state.variables.gate).toBeDefined();
  });

  test("loads table-backed model choices", async () => {
    const modelPath = join(process.cwd(), "models/cutToSizePanels/cutToSizePanels.yaml");
    const started = await api({ action: "start", modelPath });
    expect(started.state.variables.product?.choices).toEqual([
      expect.objectContaining({ id: "PNL-OAK-19", label: "Oak veneer 19 mm", available: true }),
      expect.objectContaining({ id: "PNL-MDF-19", label: "MDF 19 mm", available: false }),
      expect.objectContaining({ id: "4711-00", label: "Birch plywood 18 mm", available: true }),
    ]);
  });

  test("browses directories and YAML files, and reports invalid directories", async () => {
    const root = join(store, "browse");
    const folder = join(root, "folder with spaces");
    await mkdir(folder, { recursive: true });
    await writeFile(join(root, "model.yaml"), "model");
    await writeFile(join(root, "other.YML"), "model");
    await writeFile(join(root, "notes.txt"), "not a model");
    const browse = (directory: string) => fetch(`${origin}/api`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ action: "browse", directory }),
    });
    const response = await browse(root);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      directory: root,
      parent: store,
      entries: [
        { name: "folder with spaces", path: folder, type: "directory" },
        { name: "model.yaml", type: "file" },
        { name: "other.YML", type: "file" },
      ],
    });
    const empty = await browse(folder);
    expect(await empty.json()).toMatchObject({ directory: folder, parent: root, entries: [] });
    const invalid = await browse(join(root, "missing"));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: expect.stringContaining("Cannot read directory") });
  });

  test("browses session JSON files and validates selected files", async () => {
    const started = await api({ action: "start" });
    const config = await api({ action: "config" });
    expect(config.storeDir).toBe(store);
    await writeFile(join(store, "not-a-session.json"), "{}");
    const broken = JSON.parse(await readFile(started.sessionPath, "utf8")) as Record<string, unknown>;
    broken.status = "finished";
    broken.snapshot = {};
    await writeFile(started.sessionPath, JSON.stringify(broken));
    const request = (body: object) => fetch(`${origin}/api`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify(body),
    });
    const browse = await request({ action: "browse", kind: "session" });
    expect(await browse.json()).toMatchObject({
      directory: store,
      entries: expect.arrayContaining([expect.objectContaining({ name: `${started.state.sessionId}.json`, type: "file" })]),
    });
    const validSession = await api({ action: "start" });
    const valid = await request({ action: "session-file", sessionPath: validSession.sessionPath });
    expect(valid.status).toBe(200);
    expect(await valid.json()).toMatchObject({ sessionId: validSession.state.sessionId, storeDir: store });
    for (const path of [started.sessionPath, join(store, "not-a-session.json"), join(store, "missing.json"), store]) {
      const invalid = await request({ action: "session-file", sessionPath: path });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toHaveProperty("error");
    }
  });

  test("loads and clones a stored session in its own directory", async () => {
    const started = await api({ action: "start" });
    const sessionId = started.state.sessionId;
    await api({ action: "set", sessionId, id: "material", value: "oak" });
    await api({ action: "set", sessionId, id: "width", value: 120 });
    await api({ action: "finish", sessionId });

    const otherStore = join(store, "other-store");
    await mkdir(otherStore);
    const path = join(otherStore, `${sessionId}.json`);
    const source = await readFile(started.sessionPath, "utf8");
    await writeFile(path, source);
    const loaded = await api({ action: "load", sessionPath: path });
    expect(loaded).toMatchObject({
      storeDir: otherStore, sessionPath: path,
      state: { sessionId, status: "finished", variables: { width: { value: 120 } } },
      result: { status: "final", total: 216 },
      model: { path: join(process.cwd(), "tests/golden/core/desk/model.yaml") },
    });
    const cloned = await api({ action: "clone", sessionId, storeDir: otherStore });
    expect(cloned.state.sessionId).not.toBe(sessionId);
    expect(cloned).toMatchObject({
      storeDir: otherStore,
      state: { status: "unfinished", variables: { width: { value: 120 }, material: { value: "oak" } } },
      result: { status: "provisional", total: 216 },
      derivation: { droppedInputs: [], baselineUnavailable: null },
    });
    expect(await readFile(path, "utf8")).toBe(source);
    const changed = await api({ action: "set", sessionId: cloned.state.sessionId, storeDir: otherStore, id: "width", value: 140 });
    expect(changed.result.total).toBe(252);
    expect(JSON.parse(await readFile(cloned.sessionPath, "utf8"))).toMatchObject({ inputs: { width: 140 } });
    const unfinished = await api({ action: "load", sessionPath: cloned.sessionPath });
    const clonedAgain = await api({ action: "clone", sessionId: unfinished.state.sessionId, storeDir: otherStore });
    expect(clonedAgain).toMatchObject({ state: { status: "unfinished", variables: { width: { value: 140 } } }, result: { total: 252 } });
  });

  test.skipIf(process.platform === "win32")("includes symlinked directories and reports broken links", async () => {
    const root = join(store, "browse-links");
    await mkdir(join(root, "target"), { recursive: true });
    await symlink(join(root, "target"), join(root, "link"));
    await symlink(join(root, "missing"), join(root, "broken"));
    const response = await fetch(`${origin}/api`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ action: "browse", directory: root }),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { entries: unknown[] };
    expect(body.entries).toContainEqual({ name: "link", path: join(root, "link"), type: "directory" });
    expect(body.entries).toContainEqual({ name: "broken", path: join(root, "broken"), type: "unavailable", error: "ENOENT" });
  });

  test("exercises conflicts, reset, concurrent updates, finishing and locking", async () => {
    const started = await api({ action: "start" });
    const sessionId = started.state.sessionId;
    expect(started.state.completion.canFinish).toBe(false);
    const refused = await api({ action: "finish", sessionId });
    expect(refused.state.status).toBe("unfinished");
    expect(refused.state.completion.blockers.length).toBeGreaterThan(0);

    await api({ action: "set", sessionId, id: "material", value: "steel" });
    const conflict = await api({ action: "set", sessionId, id: "width", value: 180 });
    expect(conflict.state.variables.width?.max).toBe(160);
    expect(conflict.state.conflicts).toContainEqual(expect.objectContaining({ variable: "width", kind: "out_of_range" }));
    const reset = await api({ action: "reset", sessionId, id: "width" });
    expect(reset.state.variables.width?.value).toBeNull();

    await Promise.all([
      api({ action: "set", sessionId, id: "material", value: "oak" }),
      api({ action: "set", sessionId, id: "width", value: 120 }),
    ]);
    const state = await api({ action: "state", sessionId });
    expect(state.state.variables.material?.value).toBe("oak");
    expect(state.state.variables.width?.value).toBe(120);
    expect(state.result.total).toBe(216);
    const finished = await api({ action: "finish", sessionId });
    expect(finished.state.status).toBe("finished");
    expect(finished.result).toMatchObject({ status: "final", total: 216 });

    const locked = await fetch(`${origin}/api`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ action: "set", sessionId, id: "width", value: 121 }),
    });
    expect(locked.status).toBe(400);
    expect(await locked.json()).toMatchObject({ error: { code: "session_finished" } });
  });
});
