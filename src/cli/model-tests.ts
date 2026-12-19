#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  ConfxError,
  ErrorPayload,
  Result,
  State,
  buildResult,
  engineVersion,
  evaluate,
  hashModel,
  loadModel,
  nextOpenParameter,
  validateTableData,
  validateModel,
  type Model,
} from "../core/index.js";

interface Step {
  operation: string;
  args?: Record<string, unknown>;
}

interface TestCase {
  name: string;
  model?: string;
  when: { steps: Step[] };
  thenExpect: unknown;
}

type Operation = (args: Record<string, unknown>, fixture: Readonly<Record<string, string>>) => unknown;

const operations = new Map<string, Operation>([
  ["engineVersion", () => engineVersion],
  ["fixtureFiles", (_args, fixture) => Object.keys(fixture).sort()],
  ["loadModel", (_args, fixture) => loadModelText(fixture)],
  ["validateModel", (_args, fixture) => validateModel(loadModelText(fixture))],
  ["hashModel", (_args, fixture) => hashModel(fixture["model.yaml"] ?? "", translations(fixture))],
  ["evaluate", (args, fixture) => {
    const model = loadModelText(fixture);
    return State.parse(evaluate(model, (args.inputs as Record<string, unknown>) ?? {}, tableData(args, model)).state);
  }],
  ["buildResult", (args, fixture) => {
    const model = loadModelText(fixture);
    return Result.parse(buildResult(model, evaluate(model, (args.inputs as Record<string, unknown>) ?? {}, tableData(args, model)), "provisional"));
  }],
  ["nextOpenParameter", (args, fixture) => {
    const model = loadModelText(fixture);
    return nextOpenParameter(model,
      evaluate(model, (args.inputs as Record<string, unknown>) ?? {}, tableData(args, model)),
      { includeOptional: Boolean(args.includeOptional) });
  }],
]);

function tableData(args: Record<string, unknown>, model: Model): Record<string, unknown[]> {
  if (args.data === undefined) return {};
  if (args.data === null || typeof args.data !== "object" || Array.isArray(args.data)
    || Object.values(args.data).some((rows) => !Array.isArray(rows))) {
    throw new Error("data must be an object mapping table ids to row arrays");
  }
  const data = Object.fromEntries(Object.entries(args.data).map(([id, rows]) => [id, rows as unknown[]]));
  const issues = validateTableData(model, data);
  if (issues.length) throw new ConfxError("data_invalid", "Invalid table data", { issues });
  return data;
}

function translations(fixture: Readonly<Record<string, string>>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [path, content] of Object.entries(fixture)) {
    if (path.startsWith("i18n/")) {
      const locale = path.split("/").at(-1)?.replace(/\.ya?ml$/, "");
      if (locale) result[locale] = content;
    }
  }
  return result;
}

function loadModelText(fixture: Readonly<Record<string, string>>) {
  const modelPath = Object.keys(fixture).find((path) => /(^|\/)[^/]+\.ya?ml$/i.test(path) && !path.startsWith("i18n/"));
  return loadModel(modelPath ? fixture[modelPath]! : "", translations(fixture));
}

function encode(value: unknown): unknown {
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (typeof value === "undefined") return { $undefined: true };
  if (typeof value === "number") {
    if (Object.is(value, -0)) return { $number: "-0" };
    if (!Number.isFinite(value)) return { $number: String(value) };
    return value;
  }
  if (Array.isArray(value)) return value.map(encode);
  if (value instanceof Map) return { $map: [...value.entries()].map(([k, v]) => [encode(k), encode(v)]) };
  if (value instanceof Set) return { $set: [...value].map(encode) };
  if (value !== null && typeof value === "object") {
    const source = typeof (value as { toJSON?: unknown }).toJSON === "function"
      ? (value as { toJSON: () => unknown }).toJSON()
      : value;
    if (source !== value) return encode(source);
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = encode((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

function toGolden(value: unknown): string {
  return `${JSON.stringify(encode(value), null, 2)}\n`;
}

function partialMatch(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length
    && expected.every((value, index) => partialMatch(actual[index], value));
  if (expected !== null && typeof expected === "object") {
    if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;
    return Object.entries(expected).every(([key, value]) =>
      Object.hasOwn(actual, key) && partialMatch((actual as Record<string, unknown>)[key], value));
  }
  return actual === expected;
}

function suiteFiles(input: string): string[] {
  const absolute = resolve(input);
  if (!existsSync(absolute)) throw new Error(`Test path does not exist: ${absolute}`);
  if (statSync(absolute).isFile()) {
    if (!absolute.endsWith(".json") || absolute.endsWith(".golden.json")) throw new Error(`Expected a JSON suite file: ${absolute}`);
    return [absolute];
  }
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (entry.endsWith(".json") && !entry.endsWith(".golden.json")) found.push(path);
    }
  };
  const directTests = join(absolute, "tests");
  walk(existsSync(directTests) ? directTests : absolute);
  return found;
}

function resolveModel(suiteFile: string, explicitModel?: unknown): string {
  const suiteDir = dirname(suiteFile);
  if (explicitModel !== undefined) {
    if (typeof explicitModel !== "string" || explicitModel.length === 0) {
      throw new Error(`${suiteFile}: "model" must be a non-empty string`);
    }
    const path = resolve(suiteDir, explicitModel);
    if (!existsSync(path) || !statSync(path).isFile() || !/\.(ya?ml)$/i.test(path)) {
      throw new Error(`${suiteFile}: model "${explicitModel}" does not identify an existing YAML model file`);
    }
    return path;
  }
  const select = (dir: string): string | undefined => {
    if (!existsSync(dir)) return undefined;
    const candidates = readdirSync(dir).filter((name) => /\.(ya?ml)$/i.test(name)
      && statSync(join(dir, name)).isFile()).sort();
    if (candidates.length === 1) return join(dir, candidates[0]!);
    if (candidates.length > 1) {
      const named = candidates.filter((name) => name.toLowerCase().includes("model"));
      if (named.length === 1) return join(dir, named[0]!);
    }
    return undefined;
  };
  const selected = select(suiteDir) ?? select(dirname(suiteDir));
  if (!selected) throw new Error(`${suiteFile}: no model could be selected; specify "model" or provide an unambiguous YAML model file`);
  return selected;
}

function readFixture(suiteFile: string, modelPath: string): Record<string, string> {
  const modelDir = dirname(modelPath);
  const fixture: Record<string, string> = {};
  fixture["model.yaml"] = readFileSync(modelPath, "utf8");
  const i18n = join(modelDir, "i18n");
  if (existsSync(i18n)) {
    for (const entry of readdirSync(i18n).sort()) {
      const path = join(i18n, entry);
      if (statSync(path).isFile()) fixture[`i18n/${entry}`] = readFileSync(path, "utf8");
    }
  }
  return fixture;
}

function parseSuite(suiteFile: string): TestCase[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(suiteFile, "utf8"));
  } catch (error) {
    throw new Error(`${suiteFile}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed === null || typeof parsed !== "object" || !Array.isArray((parsed as { tests?: unknown }).tests)) {
    throw new Error(`${suiteFile}: top level must be an object with a "tests" array`);
  }
  const names = new Set<string>();
  return (parsed as { tests: unknown[] }).tests.map((value, index) => {
    if (value === null || typeof value !== "object") throw new Error(`${suiteFile}: test ${index} must be an object`);
    const testCase = value as Partial<TestCase>;
    if (typeof testCase.name !== "string" || testCase.name.length === 0) throw new Error(`${suiteFile}: test ${index} needs a non-empty string "name"`);
    if (names.has(testCase.name)) throw new Error(`${suiteFile}: duplicate test name "${testCase.name}"`);
    names.add(testCase.name);
    if (testCase.model !== undefined && typeof testCase.model !== "string") throw new Error(`${suiteFile}: test "${testCase.name}" "model" must be a string`);
    if (testCase.when === null || typeof testCase.when !== "object" || !Array.isArray(testCase.when.steps)) {
      throw new Error(`${suiteFile}: test "${testCase.name}" needs "when.steps" array`);
    }
    const steps = testCase.when.steps.map((step, stepIndex) => {
      if (step === null || typeof step !== "object" || typeof (step as Step).operation !== "string") {
        throw new Error(`${suiteFile}: test "${testCase.name}" step ${stepIndex} needs a string "operation"`);
      }
      if ((step as { args?: unknown }).args !== undefined
        && ((step as { args?: unknown }).args === null || typeof (step as { args?: unknown }).args !== "object" || Array.isArray((step as { args?: unknown }).args))) {
        throw new Error(`${suiteFile}: test "${testCase.name}" step ${stepIndex} "args" must be an object`);
      }
      return step as Step;
    });
    if (testCase.thenExpect === undefined || testCase.thenExpect === null || typeof testCase.thenExpect !== "object" || Array.isArray(testCase.thenExpect)) {
      throw new Error(`${suiteFile}: test "${testCase.name}" needs an object "thenExpect"`);
    }
    return { name: testCase.name, ...(testCase.model === undefined ? {} : { model: testCase.model }), when: { steps }, thenExpect: testCase.thenExpect };
  });
}

async function runCase(suiteFile: string, testCase: TestCase, suiteCaseCount: number, updateGolden: boolean): Promise<void> {
  const modelPath = resolveModel(suiteFile, testCase.model);
  const fixture = readFixture(suiteFile, modelPath);
  const outcomes: unknown[] = [];
  for (let index = 0; index < testCase.when.steps.length; index++) {
    const step = testCase.when.steps[index]!;
    const operation = operations.get(step.operation);
    if (!operation) throw new Error(`${suiteFile}: test "${testCase.name}" step ${index}: unknown operation "${step.operation}"`);
    try {
      outcomes.push({ operation: step.operation, ok: true, value: await operation(step.args ?? {}, fixture) });
    } catch (error) {
      const serialized = error instanceof ConfxError ? ErrorPayload.parse(error.toJSON()) : { name: error instanceof Error ? error.name : "Error", message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined };
      outcomes.push({ operation: step.operation, ok: false, error: serialized });
    }
  }
  const expectation = testCase.thenExpect as Record<string, unknown>;
  if (expectation.fromGoldenFile === true) {
    const expectedPath = `${suiteFile.slice(0, -".json".length)}.golden.json`;
    const actual = toGolden(outcomes);
    if (updateGolden) {
      if (suiteCaseCount > 1) {
        let current: Record<string, unknown> = {};
        if (existsSync(expectedPath)) {
          const parsed = JSON.parse(readFileSync(expectedPath, "utf8")) as unknown;
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error(`${suiteFile}: malformed multi-case golden file "${expectedPath}"`);
          }
          current = parsed as Record<string, unknown>;
        }
        current[testCase.name] = encode(outcomes);
        writeFileSync(expectedPath, `${JSON.stringify(current, null, 2)}\n`);
      } else {
        writeFileSync(expectedPath, actual);
      }
      return;
    }
    if (!existsSync(expectedPath)) throw new Error(`${suiteFile}: test "${testCase.name}" missing golden file "${expectedPath}"`);
    const compared = suiteCaseCount > 1
      ? (() => {
          const parsed = JSON.parse(readFileSync(expectedPath, "utf8")) as unknown;
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || !Object.hasOwn(parsed, testCase.name)) {
            throw new Error(`${suiteFile}: test "${testCase.name}" missing golden entry in "${expectedPath}"`);
          }
          return toGolden((parsed as Record<string, unknown>)[testCase.name]);
        })()
      : readFileSync(expectedPath, "utf8");
    if (compared !== actual) {
      throw new Error(`${suiteFile}: test "${testCase.name}" golden mismatch at "${expectedPath}"\nExpected:\n${compared}\nActual:\n${actual}`);
    }
  } else if (Object.hasOwn(expectation, "result")) {
    const actual = outcomes.at(-1) as { ok: boolean; value?: unknown; error?: unknown } | undefined;
    if (!actual || !actual.ok) {
      throw new Error(`${suiteFile}: test "${testCase.name}" final step failed${actual ? `: ${JSON.stringify(actual.error)}` : ": no steps"}`);
    }
    if (!partialMatch(actual.value, expectation.result)) throw new Error(`${suiteFile}: test "${testCase.name}" inline expectation mismatch`);
  } else {
    throw new Error(`${suiteFile}: test "${testCase.name}" has malformed expectation`);
  }
}

const argv = process.argv.slice(2);
const updateGolden = argv.includes("--update-golden") || process.env.UPDATE_GOLDEN === "1";
const filterIndex = argv.indexOf("--filter");
const filter = filterIndex >= 0 ? argv[filterIndex + 1] : undefined;
const positional = argv.filter((arg, index) => arg !== "--update-golden"
  && arg !== "--filter" && (filterIndex < 0 || index !== filterIndex + 1));
const input = positional[0] ?? ".";

let failed = false;
for (const file of suiteFiles(input)) {
  const testCases = parseSuite(file);
  for (const testCase of testCases) {
    if (filter && !testCase.name.includes(filter) && !file.includes(filter)) continue;
    try {
      await runCase(file, testCase, testCases.length, updateGolden);
      process.stdout.write(`PASS ${file} :: ${testCase.name}\n`);
    } catch (error) {
      failed = true;
      process.stderr.write(`FAIL ${file} :: ${testCase.name}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
}
if (failed) process.exitCode = 1;
