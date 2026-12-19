import { fileURLToPath } from "node:url";
import {
  ConfxError,
  ErrorPayload,
  FinishData,
  NextData,
  Result,
  SessionState,
  StartData,
  finishSession,
  getNextOpenParameter,
  getOrderLines,
  getState,
  resetParameter,
  sessionResponse,
  setParameter,
  startSession,
  type ModelSource,
  type SessionStore,
  type StoredSession,
} from "../../../src/session/index.js";
import { defineGoldenSuite, readFixture, type Operation } from "../harness.js";

interface Context {
  options: { store: SessionStore; modelSource: ModelSource; clock: () => Date; idGenerator: () => string };
}

const sessionId = "golden-session";
const operations: Record<string, Operation<Context>> = {
  start: async (_args, { context }) => sessionResponse(StartData).parse(await startSession("/golden/desk/model.yaml", context.options)),
  state: async (_args, { context }) => sessionResponse(SessionState).parse(await getState(sessionId, context.options)),
  next: async (_args, { context }) => sessionResponse(NextData).parse(await getNextOpenParameter(sessionId, context.options)),
  set: async (args, { context }) => sessionResponse(SessionState).parse(await setParameter(sessionId, String(args.id), args.value, context.options)),
  reset: async (args, { context }) => sessionResponse(SessionState).parse(await resetParameter(sessionId, String(args.id), context.options)),
  lines: async (_args, { context }) => sessionResponse(Result).parse(await getOrderLines(sessionId, context.options)),
  finish: async (_args, { context }) => sessionResponse(FinishData).parse(await finishSession(sessionId, context.options)),
};

defineGoldenSuite<Context>("golden: sessions", {
  dir: fileURLToPath(new URL(".", import.meta.url)),
  createContext: () => {
    const fixture = readFixture(fileURLToPath(new URL("../core/desk", import.meta.url)));
    let session: StoredSession | undefined;
    const store: SessionStore = {
      async load(id) {
        if (!session || id !== sessionId) throw new ConfxError("session_not_found", "Session not found", { sessionId: id });
        return structuredClone(session);
      },
      async save(value) { session = structuredClone(value); },
      async delete() { session = undefined; },
    };
    const modelSource: ModelSource = {
      async load() {
        return {
          modelText: fixture["model.yaml"]!,
          translations: { en: fixture["i18n/en.yaml"]!, de: fixture["i18n/de.yaml"]! },
        };
      },
    };
    return { options: { store, modelSource, clock: () => new Date("2026-01-01T00:00:00.000Z"), idGenerator: () => sessionId } };
  },
  operations,
  expectationStrategy: "golden",
  serializeError: (error) => {
    if (error instanceof ConfxError) return ErrorPayload.parse(error.toJSON());
    throw error;
  },
});
