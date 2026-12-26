import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  deriveSession,
  finishSession,
  getOrderLines,
  getState,
  startSession,
} from "../src/session/index.js";
import { CatalogUnavailableError, ModelRegistry } from "../src/server/model-registry.js";

let directory: string;
let root: string;
let storeDir: string;

const model = `
schemaVersion: 1
modelVersion: "1"
nameKey: custom.title
descriptionKey: custom.description
defaultLocale: en
translations: {en: i18n/en.yaml, de: i18n/de.yaml}
tables:
  - id: products
    key: sku
    columns: [{id: price, type: float}, {id: label, type: string}]
    source: data/products.yaml
variables:
  - {id: product, kind: parameter, type: choice, mandatory: true, choicesFrom: {table: products, textColumn: label}}
  - {id: price, kind: output, type: float}
rules:
  - {target: price, expr: 'products[product].price'}
pricing: {currency: EUR}
items:
  - {id: line, article: '"SKU"', price: price}
`;
const en = `custom.title: Panels
custom.description: Custom panels
product.name: Product
price.name: Price
line.name: Line
`;
const de = `custom.title: Platten
product.name: Produkt
price.name: Preis
line.name: Position
`;
const rows = '- {sku: A, price: 10.0, label: Oak}\n';

async function createModel(id = "panel"): Promise<string> {
  const path = join(root, id);
  await mkdir(join(path, "i18n"), { recursive: true });
  await mkdir(join(path, "data"));
  await writeFile(join(path, "model.yaml"), model);
  await writeFile(join(path, "i18n", "en.yaml"), en);
  await writeFile(join(path, "i18n", "de.yaml"), de);
  await writeFile(join(path, "data", "products.yaml"), rows);
  return join(path, "model.yaml");
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "confx-registry-"));
  root = join(directory, "models");
  storeDir = join(directory, "sessions");
  await mkdir(root);
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("managed model registry", () => {
  test("discovers and starts the bundled table-backed model", async () => {
    const registry = new ModelRegistry(join(process.cwd(), "models"));
    expect((await registry.list()).map((entry) => entry.id)).toEqual([
      "bentSheetMetal", "cutToSizePanels", "desk",
    ]);
    expect(await registry.get("cutToSizePanels", "de")).toMatchObject({ name: "Plattenzuschnitt" });
    const path = await registry.resolve("cutToSizePanels");
    expect(await registry.validate("cutToSizePanels")).toMatchObject({ valid: true });
    const started = await startSession(path, { storeDir, ...registry.sourcesFor(path) });
    expect(started.data.state.variables.product?.choices?.length).toBeGreaterThan(0);
    expect(started.data.state.data?.dataHash).toBeTruthy();
  });

  test("discovers valid localized models and reports safe diagnostics for invalid candidates", async () => {
    await createModel();
    await mkdir(join(root, "bad-id"));
    await mkdir(join(root, "empty"));
    await mkdir(join(root, "invalid"));
    await writeFile(join(root, "invalid", "model.yaml"), "schemaVersion: 42\n");
    const registry = new ModelRegistry(root);
    const result = await registry.discover("fr;q=0.1, de-AT;q=0.9, en;q=0.5");

    expect(result.models).toEqual([expect.objectContaining({
      id: "panel",
      modelVersion: "1",
      name: "Platten",
      description: "Custom panels",
      defaultLocale: "en",
      supportedLocales: ["de", "en"],
      fallbacks: [{ key: "custom.description", requested: "de", usedLocale: "en" }],
    })]);
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "bad-id", diagnostics: [expect.objectContaining({ code: "invalid_id" })] }),
      expect.objectContaining({ id: "empty", diagnostics: [expect.objectContaining({ code: "schema" })] }),
      expect.objectContaining({ id: "invalid", diagnostics: [expect.objectContaining({ code: "unsupported_schema_version" })] }),
    ]));
    expect(JSON.stringify(result)).not.toContain(directory);
    expect((await registry.get("panel", "en-US")).name).toBe("Panels");
    expect((await registry.get("panel", "es")).name).toBe("Panels");
    await expect(registry.resolve("../panel")).rejects.toMatchObject({ code: "model_not_found" });
    await expect(registry.resolve("missing")).rejects.toMatchObject({ code: "model_not_found" });
  });

  test("distinguishes an empty catalog from author diagnostics and reloads current files", async () => {
    const registry = new ModelRegistry(root);
    await expect(registry.list()).rejects.toBeInstanceOf(CatalogUnavailableError);
    const path = await createModel();
    expect((await registry.list())[0]?.name).toBe("Panels");
    await writeFile(join(root, "panel", "i18n", "en.yaml"), en.replace("Panels", "Updated"));
    expect((await new ModelRegistry(root).list())[0]?.name).toBe("Updated");
    await writeFile(path, "schemaVersion: 1\nmodelVersion: x\n");
    expect((await registry.discover()).diagnostics[0]?.diagnostics).not.toHaveLength(0);
    expect(await registry.validate("panel")).toMatchObject({
      valid: false,
      diagnostics: expect.arrayContaining([expect.objectContaining({ severity: "error", code: "schema" })]),
    });
    await expect(registry.list()).rejects.toBeInstanceOf(CatalogUnavailableError);
  });

  test("falls back to the model key without translations", async () => {
    const path = await createModel();
    await writeFile(path, `schemaVersion: 1
modelVersion: "1"
defaultLocale: en
variables: [{id: width, kind: parameter, type: int}]
`);
    const registry = new ModelRegistry(root);
    expect(await registry.get("panel", "de")).toEqual({
      id: "panel",
      modelVersion: "1",
      name: "model.name",
      defaultLocale: "en",
      supportedLocales: [],
      fallbacks: [{ key: "model.name", requested: "und", usedLocale: null }],
    });
  });

  test("rejects traversal and symlinks for models, translations and table data", async () => {
    const path = await createModel();
    const registry = new ModelRegistry(root);
    const sources = registry.sourcesFor(path);
    const external = join(directory, "secret.yaml");
    await writeFile(external, rows);
    await symlink(external, join(root, "panel", "extra.yaml"));
    expect((await registry.discover()).diagnostics[0]?.diagnostics[0]?.message).toContain("symlink");
    await unlink(join(root, "panel", "extra.yaml"));

    await writeFile(path, model.replace("i18n/en.yaml", "../../secret.yaml"));
    await expect(sources.modelSource.load({ kind: "path", path }))
      .rejects.toMatchObject({ code: "model_source_error" });
    await writeFile(path, model);
    await unlink(join(root, "panel", "i18n", "en.yaml"));
    await symlink(external, join(root, "panel", "i18n", "en.yaml"));
    await expect(sources.modelSource.load({ kind: "path", path }))
      .rejects.toMatchObject({ code: "model_source_error" });
    await unlink(join(root, "panel", "i18n", "en.yaml"));
    await writeFile(join(root, "panel", "i18n", "en.yaml"), en);
    await unlink(join(root, "panel", "data", "products.yaml"));
    await symlink(external, join(root, "panel", "data", "products.yaml"));
    await expect(startSession(path, { storeDir, ...sources, initialValues: { product: "A" } }))
      .rejects.toMatchObject({ code: "data_source_error" });
    await expect(sources.modelSource.load({ kind: "path", path: external }))
      .rejects.toMatchObject({ code: "model_source_error" });
    await expect(sources.modelSource.load({ kind: "path", path: `${join(root, "panel")}/../panel/model.yaml` }))
      .rejects.toMatchObject({ code: "model_source_error" });
    await symlink(join(root, "panel"), join(root, "linked"));
    await expect(registry.resolve("linked")).rejects.toMatchObject({ code: "model_invalid" });
  });

  test("reports missing, unsafe and malformed table files without creating a session", async () => {
    const path = await createModel();
    const registry = new ModelRegistry(root);
    const options = {
      storeDir,
      ...registry.sourcesFor(path),
      initialValues: { product: "A" },
      idGenerator: () => "failed-start",
    };
    const dataPath = join(root, "panel", "data", "products.yaml");
    await unlink(dataPath);
    await expect(startSession(path, options))
      .rejects.toMatchObject({ code: "data_source_error", details: { reason: "not_found" } });
    for (const source of ["../../secret.yaml", "/etc/passwd", "file:///etc/passwd"]) {
      await writeFile(path, model.replace("data/products.yaml", source));
      await expect(startSession(path, options))
        .rejects.toMatchObject({ code: "data_source_error", details: { reason: "read_failed" } });
    }
    await writeFile(path, model);
    await writeFile(dataPath, "- &row {sku: A, price: 10.0, label: Oak}\n- *row\n");
    await expect(startSession(path, options)).rejects.toMatchObject({ code: "data_invalid" });
    await expect(readFile(join(storeDir, "failed-start.json"), "utf8"))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  test("pins and refreshes validated data, detects model changes and preserves finished snapshots", async () => {
    const path = await createModel();
    const registry = new ModelRegistry(root);
    const resolved = await registry.resolve("panel");
    const options = { storeDir, ...registry.sourcesFor(resolved) };
    expect(await registry.validate("panel")).toMatchObject({ valid: true });
    const id = (await startSession(resolved, { ...options, initialValues: { product: "A" } })).data.sessionId;
    expect((await getOrderLines(id, options)).data.total).toBe(10);

    const dataPath = join(root, "panel", "data", "products.yaml");
    await writeFile(dataPath, rows.replace("10.0", "20.0"));
    expect((await getOrderLines(id, options)).data.total).toBe(10);
    const refreshed = await getState(id, { ...options, refreshData: true });
    expect(refreshed.notices).toEqual([expect.objectContaining({ kind: "data_changed" })]);
    expect(refreshed.data.dataChanges).toHaveLength(1);
    expect((await getOrderLines(id, options)).data.total).toBe(20);

    const sessionPath = join(storeDir, `${id}.json`);
    const before = await readFile(sessionPath, "utf8");
    await writeFile(dataPath, "- {sku: A, price: invalid, label: Oak}\n");
    await expect(getState(id, { ...options, refreshData: true })).rejects.toMatchObject({ code: "data_invalid" });
    expect(await readFile(sessionPath, "utf8")).toBe(before);
    await expect(registry.validate("panel")).rejects.toMatchObject({ code: "data_invalid" });
    await writeFile(dataPath, rows.replace("10.0", "20.0"));

    expect((await finishSession(id, options)).data.finished).toBe(true);
    await writeFile(path, model.replace('modelVersion: "1"', 'modelVersion: "2"'));
    const restarted = new ModelRegistry(root);
    expect((await restarted.get("panel")).modelVersion).toBe("2");
    expect((await getOrderLines(id, { storeDir, ...restarted.sourcesFor(resolved) })).data.total).toBe(20);

    await writeFile(path, model);
    const unfinished = (await startSession(path, { ...options, initialValues: { product: "A" } })).data.sessionId;
    await writeFile(path, model.replace('modelVersion: "1"', 'modelVersion: "2"'));
    await expect(getState(unfinished, { storeDir, ...restarted.sourcesFor(path) }))
      .rejects.toMatchObject({ code: "model_changed" });
    await writeFile(path, `schemaVersion: 1
modelVersion: "3"
variables: [{id: product, kind: parameter, type: int}]
`);
    await expect(getState(unfinished, { storeDir, ...restarted.sourcesFor(path), force: true }))
      .rejects.toMatchObject({
        code: "incompatible_inputs",
        details: { inputs: [{ variable: "product", reason: "type_changed" }] },
      });
  });

  test("uses the target model's directory on derive and keeps embedded data without a file base", async () => {
    const first = await createModel("first");
    const second = await createModel("second");
    await writeFile(join(root, "second", "data", "products.yaml"), rows.replace("10.0", "30.0"));
    const registry = new ModelRegistry(root);
    const firstOptions = { storeDir, ...registry.sourcesFor(first) };
    const id = (await startSession(first, { ...firstOptions, initialValues: { product: "A" } })).data.sessionId;
    expect((await finishSession(id, firstOptions)).data.finished).toBe(true);

    const targetOptions = { storeDir, ...registry.sourcesFor(second) };
    const derived = await deriveSession(id, { ...targetOptions, modelPath: second });
    expect((await getOrderLines(derived.data.sessionId, targetOptions)).data.total).toBe(30);
    const embeddedOptions = { storeDir, ...registry.sourcesFor(null) };
    const embedded = await deriveSession(id, { ...embeddedOptions, useEmbeddedModel: true, keepData: true });
    expect((await getOrderLines(embedded.data.sessionId, embeddedOptions)).data.total).toBe(10);
    await expect(deriveSession(id, { ...embeddedOptions, useEmbeddedModel: true }))
      .rejects.toMatchObject({ code: "data_source_error", details: { reason: "missing_source" } });
  });
});
