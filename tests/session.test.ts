import { mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  deriveSession,
  finishSession,
  getNextOpenParameter,
  getOrderLines,
  getState,
  resetParameter,
  setParameter,
  startSession,
  ConfxError,
  JsonSessionStore,
  type StoredSession,
  type SessionStore,
  type ModelSource,
} from "../src/session/index.js";

const temporaryDirs: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("minimal session API", () => {
  test("configures and prices panel edge banding from table data", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-edge-band-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(process.cwd(), "models/cutToSizePanels/cutToSizePanels.yaml");
    const id = (await startSession(modelPath, { storeDir })).data.sessionId;

    await setParameter(id, "product", "PNL-OAK-19", { storeDir });
    await setParameter(id, "length", 1000, { storeDir });
    await setParameter(id, "width", 500, { storeDir });
    await setParameter(id, "quantity", 2, { storeDir });
    expect((await getOrderLines(id, { storeDir })).data.items.map((item) => item.id)).toEqual(["panel", "cutting"]);

    const enabled = await setParameter(id, "edgeBanding", true, { storeDir });
    expect(enabled.data.variables.bandedSides?.available).toBe(true);
    expect(enabled.data.completion.canFinish).toBe(false);
    await setParameter(id, "bandedSides", ["front", "left"], { storeDir });
    const result = (await getOrderLines(id, { storeDir })).data;
    expect(result.items.find((item) => item.id === "edgeBand")).toMatchObject({
      article: "EDGE-OAK", quantity: 2, unitPrice: 3.75, total: 7.5,
    });
    expect(result.total).toBe(64.5);

    await setParameter(id, "bandedSides", ["front", "back", "left", "right"], { storeDir });
    expect((await getOrderLines(id, { storeDir })).data.items.find((item) => item.id === "edgeBand"))
      .toMatchObject({ unitPrice: 7.5, total: 15 });

    const switched = await setParameter(id, "product", "4711-00", { storeDir });
    expect(switched.data.variables.edgeBanding?.available).toBe(false);
    expect(switched.data.conflicts).toContainEqual(expect.objectContaining({ variable: "edgeBanding", kind: "unavailable" }));
    expect((await getOrderLines(id, { storeDir })).data.items.map((item) => item.id)).not.toContain("edgeBand");

    const overridePath = join(storeDir, "edgeBands.yaml");
    await writeFile(overridePath, '- {articleId: "EDGE-OAK", pricePerMeter: 10.0, available: false}\n');
    const unavailable = await startSession(modelPath, {
      storeDir, dataFiles: { edgeBands: overridePath }, initialValues: { product: "PNL-OAK-19" },
    });
    expect(unavailable.data.state.variables.edgeBanding?.available).toBe(false);
    await writeFile(overridePath, '- {articleId: "EDGE-OAK", pricePerMeter: 10.0, available: true}\n');
    const repriced = await startSession(modelPath, {
      storeDir,
      dataFiles: { edgeBands: overridePath },
      initialValues: { product: "PNL-OAK-19", length: 1000, width: 500, quantity: 2, edgeBanding: true, bandedSides: ["front", "left"] },
    });
    expect((await getOrderLines(repriced.data.sessionId, { storeDir })).data).toMatchObject({
      total: 87,
      items: expect.arrayContaining([expect.objectContaining({ id: "edgeBand", unitPrice: 15, total: 30 })]),
    });
  });

  test("loads, pins and refreshes table data", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-table-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(storeDir, "model.yaml");
    const dataPath = join(storeDir, "products.yaml");
    await writeFile(modelPath, `
schemaVersion: 1
modelVersion: "1"
tables:
  - id: products
    key: articleId
    columns:
      - {id: basePrice, type: float}
      - {id: availableQuantity, type: int}
      - {id: label, type: string}
    source: products.yaml
variables:
  - {id: product, kind: parameter, type: choice, mandatory: true,
     choicesFrom: {table: products, when: 'row.availableQuantity > 0', textColumn: label}}
  - {id: price, kind: output, type: float}
rules:
  - {target: price, expr: 'products[product].basePrice'}
`);
    await writeFile(dataPath, `
- {articleId: PNL-OAK, basePrice: 48.0, availableQuantity: 12, label: Oak}
- {articleId: PNL-MDF, basePrice: 21.5, availableQuantity: 0, label: MDF}
`);
    const started = await startSession(modelPath, { storeDir });
    const id = started.data.sessionId;
    expect(started.data.state.data).toMatchObject({ dataVersion: null });
    expect(started.data.state.variables.product?.choices).toEqual([
      expect.objectContaining({ id: "PNL-OAK", label: "Oak", available: true }),
      expect.objectContaining({ id: "PNL-MDF", label: "MDF", available: false }),
    ]);
    await setParameter(id, "product", "PNL-OAK", { storeDir });
    await writeFile(dataPath, `
- {articleId: PNL-OAK, basePrice: 48.0, availableQuantity: 0, label: Oak}
- {articleId: PNL-MDF, basePrice: 21.5, availableQuantity: 0, label: MDF}
`);
    expect((await getState(id, { storeDir })).data.variables.product?.choices?.[0]?.available).toBe(true);
    const refreshed = await getState(id, { storeDir, refreshData: true });
    expect(refreshed.notices).toContainEqual(expect.objectContaining({ kind: "data_changed" }));
    expect(refreshed.data.dataChanges).toHaveLength(1);
    expect(refreshed.data.variables.product?.choices?.[0]?.available).toBe(false);
    expect(refreshed.data.conflicts).toContainEqual(expect.objectContaining({ variable: "product", choice: null, kind: "unavailable" }));
  });

  test("starts, sets, resets, lists and finishes the desk", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-session-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(process.cwd(), "tests/golden/core/desk/model.yaml");

    const started = await startSession(modelPath, { storeDir });
    const sessionId = started.data.sessionId;
    expect(started.data.state.status).toBe("unfinished");
    expect((await getState(sessionId, { storeDir, locale: "de" })).data.variables.width?.name).toBe("Breite");
    expect((await getOrderLines(sessionId, { storeDir, locale: "de" })).data.items
      .find((item) => item.id === "desk")?.name).toBe("Schreibtisch");
    await expect(getState(sessionId, { storeDir, locale: "fr" }))
      .rejects.toMatchObject({ code: "invalid_argument", details: { argument: "locale", reason: "unsupported" } });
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
    await expect(resetParameter(id, "rate", { storeDir }))
      .rejects.toMatchObject({ code: "invalid_argument", details: { argument: "rate", reason: "not_parameter" } });
    await expect(resetParameter(id, "missing", { storeDir }))
      .rejects.toMatchObject({ code: "unknown_variable", details: { variable: "missing" } });
    await expect(startSession(modelPath, { storeDir, initialValues: { selected: "missing" } }))
      .rejects.toMatchObject({ code: "wrong_value", details: { reason: "invalid_choice" } });
  });

  test("does not save a failed command after a forced model observation", async () => {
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
    const storedPath = join(storeDir, `${started.data.sessionId}.json`);
    const original = await readFile(storedPath, "utf8");
    await writeFile(modelPath, `
schemaVersion: 1
modelVersion: "2"
variables:
  - {id: text, kind: parameter, type: string}
`);
    await expect(resetParameter(started.data.sessionId, "missing", { storeDir, force: true }))
      .rejects.toMatchObject({ code: "unknown_variable" });
    expect(await readFile(storedPath, "utf8")).toBe(original);
  });

  test("requires one-time acceptance of a changed model and rejects incompatible inputs", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-session-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(storeDir, "model.yaml");
    const model = (version: string, type: string, max = "") => `
schemaVersion: 1
modelVersion: "${version}"
variables:
  - {id: width, kind: parameter, type: ${type}${max}}
`;
    await writeFile(modelPath, model("1", "int"));
    const started = await startSession(modelPath, { storeDir, initialValues: { width: 10 } });
    const id = started.data.sessionId;
    const path = join(storeDir, `${id}.json`);
    const original = await readFile(path, "utf8");
    expect((await getState(id, { storeDir })).data.variables.width?.value).toBe(10);
    expect(await readFile(path, "utf8")).toBe(original);
    await writeFile(modelPath, model("2", "int", ", max: 5"));
    await expect(getState(id, { storeDir })).rejects.toMatchObject({ code: "model_changed" });
    expect(await readFile(path, "utf8")).toBe(original);
    const accepted = await getState(id, { storeDir, force: true });
    expect(accepted.data.flags.modelChanged).toBe(true);
    expect(accepted.data.acceptedChanges).toHaveLength(1);
    expect(accepted.data.conflicts).toContainEqual(expect.objectContaining({ variable: "width", kind: "out_of_range" }));
    expect((await getState(id, { storeDir })).data.acceptedChanges).toHaveLength(1);
    const acceptedFile = await readFile(path, "utf8");
    await writeFile(modelPath, model("3", "string"));
    await expect(getState(id, { storeDir, force: true })).rejects.toMatchObject({
      code: "incompatible_inputs", details: { inputs: [{ variable: "width", reason: "type_changed" }] },
    });
    expect(await readFile(path, "utf8")).toBe(acceptedFile);
  });

  test("reports incompatible inputs in variable-id order without changing the session", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-session-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(storeDir, "model.yaml");
    await writeFile(modelPath, `
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: z, kind: parameter, type: int}
  - {id: a, kind: parameter, type: int}
`);
    const id = (await startSession(modelPath, { storeDir, initialValues: { z: 1, a: 2 } })).data.sessionId;
    const path = join(storeDir, `${id}.json`);
    const original = await readFile(path, "utf8");
    await writeFile(modelPath, `
schemaVersion: 1
modelVersion: "2"
variables:
  - {id: z, kind: parameter, type: string}
`);
    await expect(getState(id, { storeDir, force: true })).rejects.toMatchObject({
      code: "incompatible_inputs",
      details: { inputs: [{ variable: "a", reason: "unknown_variable" }, { variable: "z", reason: "type_changed" }] },
    });
    expect(await readFile(path, "utf8")).toBe(original);
  });

  test("retains removed parameter choices as conflicts but rejects removed internal choices", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-session-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(storeDir, "model.yaml");
    const model = (version: string, choices: string) => `
schemaVersion: 1
modelVersion: "${version}"
variables:
  - {id: color, kind: parameter, type: choice, choices: [${choices}]}
  - {id: finishCode, kind: internal, type: choice, default: red, choices: [${choices}]}
`;
    await writeFile(modelPath, model("1", "{id: red}, {id: blue}"));
    const id = (await startSession(modelPath, {
      storeDir, initialValues: { color: "blue", finishCode: "red" },
    })).data.sessionId;
    await writeFile(modelPath, model("2", "{id: red}"));
    const state = (await getState(id, { storeDir, force: true })).data;
    expect(state.variables.color?.value).toBe("blue");
    expect(state.conflicts).toContainEqual(expect.objectContaining({ variable: "color", kind: "invalid_choice" }));
    const path = join(storeDir, `${id}.json`);
    const before = await readFile(path, "utf8");
    await writeFile(modelPath, model("3", "{id: blue}").replace("default: red", "default: blue"));
    await expect(getState(id, { storeDir, force: true })).rejects.toMatchObject({
      code: "incompatible_inputs", details: { inputs: [{ variable: "finishCode", reason: "invalid_choice" }] },
    });
    expect(await readFile(path, "utf8")).toBe(before);
  });

  test("observes text changes once and serves finished sessions without the model file", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-session-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(storeDir, "model.yaml");
    const translationPath = join(storeDir, "en.yaml");
    await writeFile(modelPath, `
schemaVersion: 1
modelVersion: "1"
defaultLocale: en
translations: {en: en.yaml}
variables:
  - {id: width, kind: parameter, type: int}
`);
    await writeFile(translationPath, "width.name: Width\n");
    const id = (await startSession(modelPath, { storeDir })).data.sessionId;
    await writeFile(translationPath, "width.name: Length\n");
    const observed = await getState(id, { storeDir });
    expect(observed.data.flags.textsChanged).toBe(true);
    expect(observed.notices).toEqual([expect.objectContaining({ kind: "texts_changed" })]);
    expect((await getState(id, { storeDir })).notices).toEqual([]);
    await writeFile(translationPath, "width.name: Size\n");
    const finished = await finishSession(id, { storeDir });
    expect(finished.data.finished).toBe(true);
    expect(finished.data.state.flags.textsChanged).toBe(true);
    expect(finished.notices).toEqual([expect.objectContaining({ kind: "texts_changed" })]);
    await unlink(modelPath);
    await unlink(translationPath);
    const state = await getState(id, { storeDir });
    expect(state.data.flags.textsChanged).toBe(false);
    expect(state.notices).toEqual([]);
    await expect(getState(id, { storeDir, force: true })).rejects.toMatchObject({ code: "invalid_argument" });
  });

  test("finds open optional parameters from a finished snapshot without the model file", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-session-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(storeDir, "model.yaml");
    await writeFile(modelPath, `
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: optionalValue, kind: parameter, type: int}
`);
    const id = (await startSession(modelPath, { storeDir })).data.sessionId;
    await finishSession(id, { storeDir });
    await unlink(modelPath);
    expect((await getNextOpenParameter(id, { storeDir })).data).toBeNull();
    expect((await getNextOpenParameter(id, { storeDir, includeOptional: true })).data?.id).toBe("optionalValue");
  });

  test("observes engine version changes once and requires force for a major change", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-session-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(process.cwd(), "tests/golden/core/desk/model.yaml");
    const id = (await startSession(modelPath, { storeDir })).data.sessionId;
    const path = join(storeDir, `${id}.json`);
    const stored = JSON.parse(await readFile(path, "utf8")) as { engineVersion: string };
    stored.engineVersion = "2.0.1";
    await writeFile(path, JSON.stringify(stored));
    const observed = await getState(id, { storeDir });
    expect(observed.notices).toEqual([{ kind: "engine_version_changed", fromVersion: "2.0.1", toVersion: "2.0.0" }]);
    expect(observed.data.flags.engineChanged).toBe(false);
    expect((await getState(id, { storeDir })).notices).toEqual([]);
    stored.engineVersion = "1.0.0";
    await writeFile(path, JSON.stringify(stored));
    await expect(getState(id, { storeDir })).rejects.toMatchObject({ code: "engine_changed" });
    const accepted = await getState(id, { storeDir, force: true });
    expect(accepted.data.flags).toMatchObject({ modelChanged: false, engineChanged: true });
    expect(accepted.data.acceptedChanges).toHaveLength(1);
    expect((await getState(id, { storeDir })).data.flags.engineChanged).toBe(true);
  });

  test("a refused finish does not persist model acceptance", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-session-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(storeDir, "model.yaml");
    const model = (version: string) => `
schemaVersion: 1
modelVersion: "${version}"
variables:
  - {id: width, kind: parameter, type: int, mandatory: true}
`;
    await writeFile(modelPath, model("1"));
    const id = (await startSession(modelPath, { storeDir })).data.sessionId;
    const path = join(storeDir, `${id}.json`);
    const original = await readFile(path, "utf8");
    await writeFile(modelPath, model("2"));
    const refused = await finishSession(id, { storeDir, force: true });
    expect(refused.data.finished).toBe(false);
    expect(refused.data.state.flags.modelChanged).toBe(true);
    expect(await readFile(path, "utf8")).toBe(original);
    await expect(getState(id, { storeDir })).rejects.toMatchObject({ code: "model_changed" });
  });

  test("stores a self-contained audit snapshot with the finish timestamp", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-session-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(storeDir, "model.yaml");
    const modelText = `
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: width, kind: parameter, type: int}
`;
    await writeFile(modelPath, modelText);
    const clock = () => new Date("2026-01-02T03:04:05.000Z");
    const id = (await startSession(modelPath, { storeDir, clock, initialValues: { width: 10 } })).data.sessionId;
    await finishSession(id, { storeDir, clock });
    const session = JSON.parse(await readFile(join(storeDir, `${id}.json`), "utf8")) as {
      finishedAt: string; updatedAt: string; snapshot: Record<string, unknown>;
    };
    expect(session.finishedAt).toBe("2026-01-02T03:04:05.000Z");
    expect(session.updatedAt).toBe(session.finishedAt);
    expect(session.snapshot).toMatchObject({
      timestamp: session.finishedAt,
      inputs: { width: 10 },
      inputDefinitions: { width: { kind: "parameter", type: "int", multiple: false } },
      model: { kind: "embedded", model: modelText, translations: {} },
      modelVersion: "1", schemaVersion: 1, engineVersion: "2.0.0",
      acceptedChanges: [], sourceChanges: [], derivedFrom: null, dataChanges: [],
    });
    await unlink(modelPath);
    expect((await getState(id, { storeDir })).data.variables.width?.value).toBe(10);
    expect((await getOrderLines(id, { storeDir })).data.status).toBe("final");
  });

  test("audits explicit source switches only after successful commands", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-session-"));
    temporaryDirs.push(storeDir);
    const originalPath = join(storeDir, "original.yaml");
    const replacementPath = join(storeDir, "replacement.yaml");
    const changedPath = join(storeDir, "changed.yaml");
    const text = `
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: width, kind: parameter, type: int}
`;
    await writeFile(originalPath, text);
    await writeFile(replacementPath, text);
    await writeFile(changedPath, text.replace('modelVersion: "1"', 'modelVersion: "2"'));
    const id = (await startSession(originalPath, { storeDir })).data.sessionId;
    const sessionPath = join(storeDir, `${id}.json`);
    const original = await readFile(sessionPath, "utf8");
    await expect(getState(id, { storeDir, modelPath: changedPath })).rejects.toMatchObject({ code: "model_changed" });
    expect(await readFile(sessionPath, "utf8")).toBe(original);
    await unlink(originalPath);
    await expect(getState(id, { storeDir })).rejects.toMatchObject({ code: "model_not_found" });
    await getState(id, { storeDir, modelPath: replacementPath });
    const switched = JSON.parse(await readFile(sessionPath, "utf8")) as {
      modelSource: unknown; sourceChanges: unknown[]; acceptedChanges: unknown[];
    };
    expect(switched.modelSource).toEqual({ kind: "path", path: replacementPath });
    expect(switched.sourceChanges).toEqual([expect.objectContaining({
      from: { kind: "path", path: originalPath }, to: { kind: "path", path: replacementPath },
    })]);
    expect(switched.acceptedChanges).toEqual([]);
    await getState(id, { storeDir, modelPath: replacementPath });
    const unchanged = JSON.parse(await readFile(sessionPath, "utf8")) as { sourceChanges: unknown[] };
    expect(unchanged.sourceChanges).toHaveLength(1);
    await finishSession(id, { storeDir });
    await expect(getState(id, { storeDir, modelPath: changedPath })).rejects.toMatchObject({ code: "invalid_argument" });
  });

  test("derives a finished session and applies explicit replacement inputs", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-derive-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(storeDir, "model.yaml");
    await writeFile(modelPath, `
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: width, kind: parameter, type: int, default: 10}
  - {id: output, kind: output, type: int}
rules:
  - {target: output, expr: 'width'}
`);
    const sourceId = (await startSession(modelPath, { storeDir })).data.sessionId;
    await finishSession(sourceId, { storeDir });
    const derived = await deriveSession(sourceId, {
      storeDir,
      modelPath,
      initialValues: { width: 25 },
    });
    expect(derived.data.state.variables.width?.value).toBe(25);
    expect(derived.data.droppedInputs).toEqual([]);
    expect(derived.data.diff).not.toBeNull();
    expect(derived.data.diff?.state.variables).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "width", before: expect.objectContaining({ value: 10 }), after: expect.objectContaining({ value: 25 }) }),
    ]));
  });

  test("derives unfinished incompatible inputs with a baseline diagnostic", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-derive-incompatible-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(storeDir, "model.yaml");
    await writeFile(modelPath, `
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: width, kind: parameter, type: int}
`);
    const sourceId = (await startSession(modelPath, { storeDir })).data.sessionId;
    await setParameter(sourceId, "width", 12, { storeDir });
    await writeFile(modelPath, `
schemaVersion: 1
modelVersion: "2"
variables:
  - {id: height, kind: parameter, type: int}
`);
    const derived = await deriveSession(sourceId, { storeDir, modelPath });
    expect(derived.data.diff).toBeNull();
    expect(derived.data.baselineUnavailable).toEqual({
      kind: "incompatible_inputs",
      inputs: [{ variable: "width", reason: "unknown_variable" }],
    });
    expect(derived.data.droppedInputs).toEqual([
      { variable: "width", value: 12, source: "input", reason: "unknown_variable" },
    ]);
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
    const blockedStore = join(storeDir, "blocked");
    await writeFile(blockedStore, "not a directory");
    const modelPath = join(process.cwd(), "tests/golden/core/desk/model.yaml");
    await expect(startSession(modelPath, { storeDir: blockedStore }))
      .rejects.toMatchObject({ code: "storage_error", details: { operation: "save" } });
  });

  test("reads legacy sessions and deletes both legacy and current copies", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-session-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(process.cwd(), "tests/golden/core/desk/model.yaml");
    const id = (await startSession(modelPath, { storeDir })).data.sessionId;
    const currentPath = join(storeDir, `${id}.json`);
    const legacyDir = join(storeDir, "sessions");
    const legacyPath = join(legacyDir, `${id}.json`);
    await mkdir(legacyDir);
    await rename(currentPath, legacyPath);
    expect((await getState(id, { storeDir })).data.sessionId).toBe(id);
    await setParameter(id, "width", 120, { storeDir });
    expect((await getState(id, { storeDir })).data.variables.width?.value).toBe(120);
    await new JsonSessionStore(storeDir).delete(id);
    await expect(getState(id, { storeDir })).rejects.toMatchObject({ code: "session_not_found" });
    await expect(readFile(legacyPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(currentPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("rejects session ids that escape the JSON store directory", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-session-"));
    temporaryDirs.push(storeDir);
    const store = new JsonSessionStore(storeDir);
    for (const id of ["../other", "dir/file", "dir\\file", ""]) {
      await expect(store.load(id)).rejects.toMatchObject({
        code: "invalid_argument", details: { argument: "sessionId", reason: "invalid" },
      });
      await expect(store.delete(id)).rejects.toMatchObject({ code: "invalid_argument" });
    }
  });

  test("supports injected store, source, clock and session id", async () => {
    let stored: StoredSession | undefined;
    let saves = 0;
    const store: SessionStore = {
      async load(id) {
        if (!stored || stored.sessionId !== id) throw new ConfxError("session_not_found", "Not found", { sessionId: id });
        return stored;
      },
      async save(session) { stored = structuredClone(session); saves++; },
      async delete() { stored = undefined; },
    };
    let modelText = `
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: width, kind: parameter, type: int}
`;
    const modelSource: ModelSource = { async load() { return { modelText, translations: {} }; } };
    const options = { store, modelSource, idGenerator: () => "fixed-id", clock: () => new Date("2026-01-01T00:00:00.000Z") };
    const started = await startSession("virtual.yaml", options);
    expect(started.data.sessionId).toBe("fixed-id");
    expect(stored?.createdAt).toBe("2026-01-01T00:00:00.000Z");
    await getState("fixed-id", options);
    expect(saves).toBe(1);
    modelText = modelText.replace('modelVersion: "1"', 'modelVersion: "2"');
    await expect(setParameter("fixed-id", "missing", 1, { ...options, force: true }))
      .rejects.toMatchObject({ code: "unknown_variable" });
    expect(stored?.acceptedChanges).toEqual([]);
    await setParameter("fixed-id", "width", 7, { ...options, force: true });
    expect(stored?.inputs.width).toBe(7);
    expect(stored?.acceptedChanges).toHaveLength(1);
  });

  test("reports wrong input shapes with JSON-safe details and preserves the session", async () => {
    const storeDir = await mkdtemp(join(tmpdir(), "confx-session-"));
    temporaryDirs.push(storeDir);
    const modelPath = join(storeDir, "model.yaml");
    await writeFile(modelPath, `
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: width, kind: parameter, type: int}
  - {id: colors, kind: parameter, type: choice, multiple: true, choices: [{id: red}]}
`);
    const id = (await startSession(modelPath, { storeDir })).data.sessionId;
    const path = join(storeDir, `${id}.json`);
    const before = await readFile(path, "utf8");
    await expect(setParameter(id, "width", "3", { storeDir }))
      .rejects.toMatchObject({ code: "wrong_value", details: { reason: "wrong_type", value: "3" } });
    await expect(setParameter(id, "width", Infinity, { storeDir }))
      .rejects.toMatchObject({ code: "wrong_value", details: { reason: "non_finite", value: null } });
    await expect(setParameter(id, "width", 2n, { storeDir }))
      .rejects.toMatchObject({ code: "wrong_value", details: { reason: "wrong_type", value: null } });
    await expect(setParameter(id, "colors", ["red", 1], { storeDir }))
      .rejects.toMatchObject({ code: "wrong_value", details: { reason: "wrong_type" } });
    await expect(setParameter(id, "colors", ["red", "red"], { storeDir }))
      .rejects.toMatchObject({ code: "wrong_value", details: { reason: "duplicate_choice" } });
    expect(await readFile(path, "utf8")).toBe(before);
  });
});
