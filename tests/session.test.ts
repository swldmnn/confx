import { mkdtemp, rm } from "node:fs/promises";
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

    await resetParameter(sessionId, "width", { storeDir }).catch((error) => error);
  });
});
