import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  finishSession,
  getNextOpenParameter,
  getOrderLines,
  getState,
  resetParameter,
  setParameter,
  startSession,
} from "../src/session/index.js";

const temporaryDirs: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("minimal session API", () => {
  test("starts, sets, resets, lists and finishes the desk", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-session-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(process.cwd(), "tests/golden/core/desk/model.yaml");

    const started = await startSession(modelPath, { storeDir });
    const sessionId = started.data.sessionId;
    expect(started.data.state.status).toBe("unfinished");
    expect((await getNextOpenParameter(sessionId, { storeDir })).data?.id).toBe("width");

    await setParameter(sessionId, "material", "oak", { storeDir });
    await setParameter(sessionId, "width", 120, { storeDir });
    expect((await getState(sessionId, { storeDir })).data.completion.canFinish).toBe(true);
    expect((await getOrderLines(sessionId, { storeDir })).data.total).toBe(216);

    const finished = await finishSession(sessionId, { storeDir });
    expect(finished.data.finished).toBe(true);
    await expect(setParameter(sessionId, "width", 121, { storeDir })).rejects.toMatchObject({ code: "session_finished" });

    await expect(resetParameter(sessionId, "width", { storeDir })).rejects.toMatchObject({ code: "session_finished" });
  });

  test("applies constant internal overrides and treats an empty parameter selection as reset", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-session-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(storeDir, "model.yaml");
    await writeFile(modelPath, `
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: rate, kind: internal, type: float, default: 1.0}
  - {id: features, kind: parameter, type: choice, multiple: true, default: [a], choices: [{id: a}, {id: b}]}
  - {id: selected, kind: internal, type: choice, default: a, choices: [{id: a}, {id: b}]}
  - {id: total, kind: output, type: float}
rules:
  - {target: total, expr: 'rate * 2.0'}
`);
    const started = await startSession(modelPath, { storeDir, initialValues: { rate: 1.25, features: [], selected: "b" } });
    const id = started.data.sessionId;
    expect(started.data.state.variables.rate).toMatchObject({ value: 1.25, source: "input" });
    expect(started.data.state.variables.selected).toMatchObject({ value: "b", source: "input" });
    expect(started.data.state.variables.total?.value).toBe(2.5);
    expect(started.data.state.variables.features).toMatchObject({ value: ["a"], source: "default" });
    await setParameter(id, "features", ["b"], { storeDir });
    expect((await setParameter(id, "features", [], { storeDir })).data.variables.features)
      .toMatchObject({ value: ["a"], source: "default" });
    expect((await getState(id, { storeDir })).data.variables.rate?.value).toBe(1.25);
    await expect(startSession(modelPath, { storeDir, initialValues: { selected: "missing" } }))
      .rejects.toMatchObject({ code: "wrong_value", details: { reason: "invalid_choice" } });
  });

  test("does not save a reset when evaluation fails", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-session-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(storeDir, "model.yaml");
    await writeFile(modelPath, `
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: text, kind: parameter, type: string}
`);
    const started = await startSession(modelPath, { storeDir, initialValues: { text: "kept" } });
    const storedPath = join(storeDir, "sessions", `${started.data.sessionId}.json`);
    const stored = JSON.parse(await readFile(storedPath, "utf8")) as { model: { rules?: unknown[] } };
    stored.model.rules = [{ target: "text.available", expr: "text == 'kept'" }];
    const original = JSON.stringify(stored);
    await writeFile(storedPath, original);
    await expect(resetParameter(started.data.sessionId, "text", { storeDir })).rejects.toThrow();
    expect(await readFile(storedPath, "utf8")).toBe(original);
  });

  test("rejects semantically invalid models before creating a session", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-session-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(storeDir, "model.yaml");
    await writeFile(modelPath, `
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: width, kind: parameter, type: int, default: 10}
rules:
  - {target: width.max, expr: 'width + 1'}
`);
    await expect(startSession(modelPath, { storeDir }))
      .rejects.toMatchObject({ code: "model_invalid", details: { diagnostics: expect.arrayContaining([expect.objectContaining({ code: "dependency_cycle" })]) } });
  });

  test("reports storage failures as typed save errors", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-session-"));
    temporaryDirs.push(storeDir);
    await writeFile(join(storeDir, "sessions"), "not a directory");
    const modelPath = join(process.cwd(), "tests/golden/core/desk/model.yaml");
    await expect(startSession(modelPath, { storeDir }))
      .rejects.toMatchObject({ code: "storage_error", details: { operation: "save" } });
  });
});
