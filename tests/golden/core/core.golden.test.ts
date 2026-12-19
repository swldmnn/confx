import { fileURLToPath } from "node:url";
import { ConfxError, ErrorPayload, Result, State, buildResult, engineVersion, evaluate, hashModel, loadModel, nextOpenParameter, validateModel } from "../../../src/core/index.js";
import { defineGoldenSuite, type Operation } from "../harness.js";

// Pure-core golden suite. Operations receive fixture contents as strings only: no filesystem,
// clock, random ids or session APIs (specs/CORE_SPEC.md 8). Each work package registers its operations here
// (WP 1: loadModel/hashModel, WP 3+: evaluate, ...).

interface CoreContext {
  /** Values carried between steps of one case, e.g. a loaded model. */
  vars: Map<string, unknown>;
}

const operations: Record<string, Operation<CoreContext>> = {
  engineVersion: () => engineVersion,
  fixtureFiles: (_args, { fixture }) => Object.keys(fixture),
  loadModel: (_args, { fixture }) => loadModel(
    fixture["model.yaml"] ?? "",
    Object.fromEntries(Object.entries(fixture).filter(([path]) => path.startsWith("i18n/")).map(([path, content]) =>
      [path.includes("/de.") ? "de" : "en", content],
    )),
  ),
  validateModel: (_args, { fixture }) => validateModel(
    loadModel(
      fixture["model.yaml"] ?? "",
      Object.fromEntries(Object.entries(fixture).filter(([path]) => path.startsWith("i18n/")).map(([path, content]) =>
        [path.includes("/de.") ? "de" : "en", content],
      )),
    ),
  ),
  hashModel: (_args, { fixture }) => hashModel(
    fixture["model.yaml"] ?? "",
    Object.fromEntries(Object.entries(fixture).filter(([path]) => path.startsWith("i18n/")).map(([path, content]) =>
      [path.includes("/de.") ? "de" : "en", content],
    )),
  ),
  evaluate: (args, { fixture }) => State.parse(evaluate(
    loadModel(
      fixture["model.yaml"] ?? "",
      Object.fromEntries(Object.entries(fixture).filter(([path]) => path.startsWith("i18n/")).map(([path, content]) =>
        [path.includes("/de.") ? "de" : "en", content],
      )),
    ),
    (args.inputs as Record<string, unknown>) ?? {},
  ).state),
  buildResult: (args, { fixture }) => {
    const model = loadModel(
      fixture["model.yaml"] ?? "",
      Object.fromEntries(Object.entries(fixture).filter(([path]) => path.startsWith("i18n/")).map(([path, content]) =>
        [path.includes("/de.") ? "de" : "en", content],
      )),
    );
    return Result.parse(buildResult(model, evaluate(model, (args.inputs as Record<string, unknown>) ?? {}), "provisional"));
  },
  nextOpenParameter: (args, { fixture }) => {
    const model = loadModel(
      fixture["model.yaml"] ?? "",
      Object.fromEntries(Object.entries(fixture).filter(([path]) => path.startsWith("i18n/")).map(([path, content]) =>
        [path.includes("/de.") ? "de" : "en", content],
      )),
    );
    const evaluation = evaluate(model, (args.inputs as Record<string, unknown>) ?? {});
    return nextOpenParameter(model, evaluation, { includeOptional: Boolean(args.includeOptional) });
  },
};

defineGoldenSuite<CoreContext>("golden: core", {
  dir: fileURLToPath(new URL(".", import.meta.url)),
  createContext: () => ({ vars: new Map() }),
  operations,
  expectationStrategy: "golden",
  serializeError: (error) => {
    if (error instanceof ConfxError) return ErrorPayload.parse(error.toJSON());
    throw error;
  },
});
