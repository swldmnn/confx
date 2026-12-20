import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

const temporaryDirs: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function cli(...args: string[]): { status: number | null; body: Record<string, unknown> } {
  const result = spawnSync(process.execPath, [join(process.cwd(), "dist/cli/main.js"), ...args], { encoding: "utf8" });
  if (result.error) throw result.error;
  return { status: result.status, body: JSON.parse(result.stdout) as Record<string, unknown> };
}

describe("CLI", () => {
  test("runs panel operator tests with table data and reports invalid data", async () => {
    const runner = join(process.cwd(), "dist/cli/model-tests.js");
    const model = join(process.cwd(), "models/cutToSizePanels/cutToSizePanels.yaml");
    const passed = spawnSync(process.execPath, [runner, "models/cutToSizePanels"], { encoding: "utf8" });
    expect(passed.status).toBe(0);
    expect(passed.stdout).toContain("complete configuration with edge banding produces priced items");
    expect(passed.stdout).toContain("edge_banding_available: edge band out of stock");

    const dir = await mkdtemp(join(tmpdir(), "confx-model-test-"));
    temporaryDirs.push(dir);
    const suite = join(dir, "invalid.json");
    await writeFile(suite, JSON.stringify({
      tests: [{
        name: "invalid table data",
        model,
        when: { steps: [{ operation: "evaluate", args: { data: { products: [], edgeBands: [{ articleId: "x" }] } } }] },
        thenExpect: { result: {} },
      }],
    }));
    const failed = spawnSync(process.execPath, [runner, suite], { encoding: "utf8" });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("data_invalid");
    expect(failed.stderr).toContain("missing_column");
  });

  test("accepts table data overrides", async () => {
    const dir = await mkdtemp(join(tmpdir(), "confx-cli-table-"));
    temporaryDirs.push(dir);
    const model = join(dir, "model.yaml");
    const data = join(dir, "override.yaml");
    await writeFile(model, `
schemaVersion: 1
modelVersion: "1"
tables:
  - id: products
    key: articleId
    columns:
      - {id: label, type: string}
      - {id: availableQuantity, type: int}
variables:
  - {id: product, kind: parameter, type: choice, mandatory: true,
     choicesFrom: {table: products, when: 'row.availableQuantity > 0', textColumn: label}}
`);
    await writeFile(data, `
- {articleId: A-1, label: Alpha, availableQuantity: 2}
`);
    expect(cli("validate", model, "--data", `products=${data}`)).toMatchObject({
      status: 0,
      body: { data: { valid: true } },
    });
    const started = cli("start", model, "--store", dir, "--data", `products=${data}`);
    expect(started.status).toBe(0);
    const id = (started.body.data as { sessionId: string }).sessionId;
    expect(cli("state", "--session", id, "--store", dir)).toMatchObject({
      status: 0,
      body: { data: { data: expect.objectContaining({ dataHash: expect.any(String) }) } },
    });
  });

  test("provides general and command-specific help without running commands", () => {
    const run = (...args: string[]) => spawnSync(process.execPath, [join(process.cwd(), "dist/cli/main.js"), ...args], { encoding: "utf8" });
    const general = run("--help");
    expect(general.status).toBe(0);
    expect(general.stdout).toContain("Usage: confx <command>");
    for (const command of ["validate", "start", "set", "reset", "state", "next", "lines", "finish", "derive"]) {
      expect(general.stdout).toContain(command);
      const help = run(command, "--help");
      expect(help.status).toBe(0);
      expect(help.stdout).toContain(`Usage: confx ${command}`);
    }
    expect(run("set", "--help").stdout).toContain("--session");
    expect(run("next", "--help").stdout).toContain("--include-optional");
    expect(run("start", "--help").stdout).toContain("--initial-values");
    expect(cli("unknown", "--help")).toMatchObject({ status: 1, body: { error: { code: "invalid_usage" } } });
  });

  test("derives sessions from CLI JSON options", async () => {
    const dir = await mkdtemp(join(tmpdir(), "confx-cli-derive-"));
    temporaryDirs.push(dir);
    const model = join(dir, "model.yaml");
    await writeFile(model, `
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: width, kind: parameter, type: int, default: 10}
`);
    const started = cli("start", model, "--store", dir);
    expect(started.status).toBe(0);
    const sourceId = (started.body.data as { sessionId: string }).sessionId;
    expect(cli("finish", "--session", sourceId, "--store", dir).status).toBe(0);
    const derived = cli(
      "derive", "--session", sourceId, "--store", dir, "--model", model,
      "--initial-values", '{"width":25}',
    );
    expect(derived.status).toBe(0);
    expect(derived.body).toMatchObject({
      data: {
        state: { variables: { width: { value: 25 } } },
        droppedInputs: [],
        diff: expect.any(Object),
      },
    });
  });

  test("runs help and JSON commands through the pnpm script", () => {
    const run = (...args: string[]) => spawnSync("pnpm", ["--silent", "run", "confx", ...args], { encoding: "utf8" });
    const help = run("--help");
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: confx <command>");
    const result = run("validate", "tests/golden/core/desk/model.yaml");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ data: { valid: true } });
  });

  test("runs the desk configuration from validation through final order lines", async () => {
    const dir = await mkdtemp(join(tmpdir(), "confx-cli-"));
    temporaryDirs.push(dir);
    const model = join(process.cwd(), "tests/golden/core/desk/model.yaml");
    expect(cli("validate", model)).toMatchObject({ status: 0, body: { data: { valid: true } } });
    const id = (cli("start", model, "--store", dir).body.data as { sessionId: string }).sessionId;
    const args = ["--session", id, "--store", dir];
    expect(cli("finish", ...args)).toMatchObject({ status: 4, body: { data: { finished: false } } });
    expect(cli("set", "material", "steel", ...args).status).toBe(0);
    expect(cli("set", "width", "180", ...args)).toMatchObject({
      status: 0, body: { data: { conflicts: [{ variable: "width", kind: "out_of_range" }] } },
    });
    expect(cli("reset", "width", ...args).status).toBe(0);
    expect(cli("set", "material", "oak", ...args).status).toBe(0);
    expect(cli("next", ...args)).toMatchObject({ status: 0, body: { data: { id: "width" } } });
    expect(cli("set", "width", "120", ...args).status).toBe(0);
    expect(cli("state", ...args, "--locale", "de")).toMatchObject({
      status: 0, body: { data: { variables: { width: { name: "Breite" } }, fallbacks: expect.any(Array) } },
    });
    expect(cli("lines", ...args)).toMatchObject({
      status: 0, body: { data: { status: "provisional", total: 216, items: [{ total: 180 }, { total: 36 }] } },
    });
    expect(cli("lines", ...args, "--locale", "de")).toMatchObject({
      status: 0, body: { data: { status: "provisional", items: [
        expect.objectContaining({ id: "desk", name: "Schreibtisch" }),
        expect.objectContaining({ id: "oak_surcharge", name: "Eichenaufpreis" }),
      ], fallbacks: expect.any(Array) } },
    });
    expect(cli("finish", ...args)).toMatchObject({ status: 0, body: { data: { finished: true, result: { status: "final", total: 216 } } } });
    expect(cli("set", "width", "121", ...args)).toMatchObject({ status: 5, body: { error: { code: "session_finished" } } });
    expect(cli("lines", ...args)).toMatchObject({ status: 0, body: { data: { status: "final", total: 216 } } });
  });

  test("parses values by declared type and enforces finish and lock exit codes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "confx-cli-"));
    temporaryDirs.push(dir);
    const model = join(dir, "model.yaml");
    await writeFile(model, `
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: label, kind: parameter, type: string, mandatory: true}
  - {id: enabled, kind: parameter, type: bool}
  - {id: colors, kind: parameter, type: choice, multiple: true, choices: [{id: red}, {id: blue}]}
`);
    const started = cli("start", model, "--store", dir);
    expect(started.status).toBe(0);
    const id = (started.body.data as { sessionId: string }).sessionId;
    const options = ["--session", id, "--store", dir];
    expect(cli("next", "--include-optional", ...options)).toMatchObject({
      status: 0, body: { data: { id: "label" } },
    });
    expect(cli("finish", ...options).status).toBe(4);
    const label = cli("set", "label", "123", ...options);
    expect(label.status).toBe(0);
    expect((label.body.data as { variables: { label: { value: unknown } } }).variables.label.value).toBe("123");
    expect(cli("set", "enabled", "true", ...options).status).toBe(0);
    const choice = cli("set", "colors", "red,blue", ...options);
    expect((choice.body.data as { variables: { colors: { value: unknown } } }).variables.colors.value).toEqual(["red", "blue"]);
    expect(cli("set", "enabled", "maybe", ...options).status).toBe(1);
    expect(cli("finish", ...options).status).toBe(0);
    expect(cli("next", "--include-optional", ...options)).toMatchObject({
      status: 0, body: { data: null },
    });
    expect(cli("set", "label", "x", ...options).status).toBe(5);
  });

  test("returns validation envelopes and usage errors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "confx-cli-"));
    temporaryDirs.push(dir);
    const model = join(dir, "invalid.yaml");
    await writeFile(model, "schemaVersion: 1\nmodelVersion: x\nvariables: []\n");
    const result = cli("validate", model);
    expect(result.status).toBe(2);
    expect(result.body).toMatchObject({ data: { valid: false, diagnostics: expect.any(Array) }, notices: [] });
    expect(cli("start", model, "--store").status).toBe(1);
    expect(cli("state", "--session", "missing", "--store", dir).status).toBe(3);
    expect(cli("start", model, "--initial-values", "{").status).toBe(1);
    expect(cli("set", "x", "1", "--session", "missing", "--locale", "de")).toMatchObject({
      status: 3, body: { error: { code: "session_not_found" } },
    });
    expect(cli("state", "--session", "missing", "--locale", "de")).toMatchObject({
      status: 3, body: { error: { code: "session_not_found" } },
    });
  });

  test("accepts option-like string values after the option terminator", async () => {
    const dir = await mkdtemp(join(tmpdir(), "confx-cli-"));
    temporaryDirs.push(dir);
    const model = join(dir, "model.yaml");
    await writeFile(model, `
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: label, kind: parameter, type: string}
`);
    const id = (cli("start", model, "--store", dir).body.data as { sessionId: string }).sessionId;
    for (const value of ["--force", "--store", "--include-optional", "--help", "--"]) {
      expect(cli("set", "--session", id, "--store", dir, "--", "label", value)).toMatchObject({
        status: 0, body: { data: { variables: { label: { value } } } },
      });
    }
  });

  test("requires force once for compatible model changes and reports retained conflicts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "confx-cli-"));
    temporaryDirs.push(dir);
    const model = join(dir, "model.yaml");
    const yaml = (version: string, max: number) => `
schemaVersion: 1
modelVersion: "${version}"
variables:
  - {id: width, kind: parameter, type: int, max: ${max}}
`;
    await writeFile(model, yaml("1", 10));
    const id = (cli("start", model, "--store", dir, "--initial-values", '{"width":8}').body.data as { sessionId: string }).sessionId;
    const args = ["--session", id, "--store", dir];
    await writeFile(model, yaml("2", 5));
    expect(cli("state", ...args)).toMatchObject({ status: 3, body: { error: { code: "model_changed" } } });
    expect(cli("state", ...args, "--force")).toMatchObject({
      status: 0, body: { data: { flags: { modelChanged: true }, conflicts: [{ variable: "width", kind: "out_of_range" }] } },
    });
    expect(cli("state", ...args)).toMatchObject({ status: 0, body: { data: { flags: { modelChanged: true } } } });
    expect(cli("finish", ...args)).toMatchObject({ status: 4, body: { data: { finished: false } } });
  });

  test("returns diagnostics for invalid translations and source errors for missing translations", async () => {
    const dir = await mkdtemp(join(tmpdir(), "confx-cli-"));
    temporaryDirs.push(dir);
    const model = join(dir, "model.yaml");
    const translation = join(dir, "en.yaml");
    await writeFile(model, `
schemaVersion: 1
modelVersion: "1"
defaultLocale: en
translations: {en: en.yaml}
variables:
  - {id: width, kind: parameter, type: int}
`);
    await writeFile(translation, "width.name: [invalid]\n");
    expect(cli("validate", model)).toMatchObject({ status: 2, body: { data: { valid: false, diagnostics: expect.any(Array) } } });
    await rm(translation);
    expect(cli("validate", model)).toMatchObject({ status: 3, body: { error: { code: "model_source_error" } } });
  });
});
