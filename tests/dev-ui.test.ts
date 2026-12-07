import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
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
    variables: Record<string, { value: unknown; max: number | null }>;
    conflicts: { variable: string; kind: string }[];
    completion: { canFinish: boolean; blockers: unknown[] };
  };
  result: { status: string; total: number | null };
  notices: unknown[];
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
    expect(await page.text()).toContain("confX development UI");
    const response = await fetch(`${origin}/api`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://example.com" },
      body: JSON.stringify({ action: "start" }),
    });
    expect(response.status).toBe(403);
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
