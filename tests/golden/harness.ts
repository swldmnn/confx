import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { describe, test } from "vitest";

export const UPDATE_GOLDEN = process.env.UPDATE_GOLDEN === "1";

const RESERVED_FILES = new Set(["steps.json"]);

/** Fixture files of a case as UTF-8 strings, keyed by POSIX path relative to the case folder. */
export type Fixture = Readonly<Record<string, string>>;

export interface Step {
  operation: string;
  args?: Record<string, unknown>;
}

export type StepOutcome =
  | { operation: string; ok: true; value: unknown }
  | { operation: string; ok: false; error: unknown };

export interface CaseInfo<Ctx> {
  name: string;
  fixture: Fixture;
  context: Ctx;
  suitePath?: string;
  modelPath?: string;
}

export type Operation<Ctx> = (args: Record<string, unknown>, info: CaseInfo<Ctx>) => unknown;

export interface Suite<Ctx> {
  dir: string;
  createContext: (name: string, fixture: Fixture) => Ctx;
  operations: Readonly<Record<string, Operation<Ctx>>>;
  serializeError: (error: unknown) => unknown;
  suiteFile?: string;
  expectationStrategy?: "golden" | "inline";
  selectedOperations?: readonly string[];
}

const registries = new Map<string, Map<string, Operation<unknown>>>();

export function registerOperation<Ctx>(name: string, operation: Operation<Ctx>, registryName = "default"): void {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name)) throw new Error(`Invalid operation name "${name}"`);
  let registry = registries.get(registryName);
  if (!registry) {
    registry = new Map();
    registries.set(registryName, registry);
  }
  if (registry.has(name)) throw new Error(`Duplicate operation registration "${name}" in registry "${registryName}"`);
  registry.set(name, operation as Operation<unknown>);
}

export function getOperationRegistry<Ctx>(registryName = "default"): Map<string, Operation<Ctx>> {
  return registries.get(registryName) as Map<string, Operation<Ctx>> | undefined
    ?? new Map();
}

export function readFixture(caseDir: string): Fixture {
  const files: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) {
        walk(path);
        continue;
      }
      const rel = relative(caseDir, path).split(sep).join("/");
      if (RESERVED_FILES.has(rel) || rel.endsWith(".golden.json")) continue;
      const content = readFileSync(path, "utf8");
      if (rel.endsWith(".json")) {
        try {
          const parsed = JSON.parse(content) as unknown;
          if (parsed !== null && typeof parsed === "object"
            && Array.isArray((parsed as { tests?: unknown }).tests)) continue;
        } catch {
          // Non-suite JSON remains available as fixture data.
        }
      }
      files[rel] = content;
    }
  };
  walk(caseDir);
  return files;
}

export function listCases(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => statSync(join(dir, name)).isDirectory())
    .sort();
}

/**
 * Deterministic golden encoding: sorted object keys, two-space indentation, trailing newline.
 * Values JSON cannot represent exactly are tagged so they never compare equal by accident.
 */
export function toGolden(value: unknown): string {
  return `${JSON.stringify(encode(value), null, 2)}\n`;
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

export function parseSteps(text: string, caseName: string): Step[] {
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error(`${caseName}: steps.json must be an array`);
  return parsed.map((step, index) => {
    if (step === null || typeof step !== "object") throw new Error(`${caseName}: step ${index} needs an operation`);
    const operation = typeof (step as { operation?: unknown }).operation === "string"
      ? (step as { operation: string }).operation
      : undefined;
    if (!operation) {
      throw new Error(`${caseName}: step ${index} needs a string "operation"`);
    }
    if ((step as { args?: unknown }).args !== undefined
      && ((step as { args?: unknown }).args === null
        || typeof (step as { args?: unknown }).args !== "object"
        || Array.isArray((step as { args?: unknown }).args))) {
      throw new Error(`${caseName}: step ${index} "args" must be an object`);
    }
    return { operation, ...(((step as { args?: unknown }).args === undefined) ? {} : { args: (step as { args: Record<string, unknown> }).args }) };
  });
}

export async function runCase<Ctx>(suite: Suite<Ctx>, name: string, steps?: readonly Step[], fixtureOverride?: Fixture): Promise<StepOutcome[]> {
  const caseDir = join(suite.dir, name);
  let resolvedSteps = steps;
  if (!resolvedSteps) {
    const stepsPath = join(caseDir, "steps.json");
    if (!existsSync(stepsPath)) throw new Error(`${name}: missing steps.json`);
    resolvedSteps = parseSteps(readFileSync(stepsPath, "utf8"), name);
  }
  const fixture = fixtureOverride ?? readFixture(caseDir);
  const info: CaseInfo<Ctx> = {
    name,
    fixture,
    context: suite.createContext(name, fixture),
    ...(suite.suiteFile === undefined ? {} : { suitePath: suite.suiteFile }),
  };

  const outcomes: StepOutcome[] = [];
  for (let index = 0; index < resolvedSteps.length; index++) {
    const step = resolvedSteps[index]!;
    const operation = suite.operations[step.operation];
    if (!operation) throw new Error(`${name}: step ${index}: unknown operation "${step.operation}"`);
    try {
      outcomes.push({ operation: step.operation, ok: true, value: await operation(step.args ?? {}, info) });
    } catch (error) {
      outcomes.push({ operation: step.operation, ok: false, error: suite.serializeError(error) });
    }
  }
  return outcomes;
}

export function resolveModelPath(suiteFile: string, explicitModel?: unknown): string {
  const suiteDir = dirname(suiteFile);
  if (explicitModel !== undefined) {
    if (typeof explicitModel !== "string" || explicitModel.length === 0) {
      throw new Error(`${suiteFile}: "model" must be a non-empty string`);
    }
    const path = join(suiteDir, explicitModel);
    if (!existsSync(path) || !statSync(path).isFile() || !/\.(ya?ml)$/i.test(path)) {
      throw new Error(`${suiteFile}: model "${explicitModel}" does not identify an existing YAML model file`);
    }
    return path;
  }
  const select = (dir: string): string | undefined => {
    if (!existsSync(dir)) return undefined;
    const candidates = readdirSync(dir)
      .filter((name) => /\.(ya?ml)$/i.test(name))
      .filter((name) => statSync(join(dir, name)).isFile())
      .sort();
    if (candidates.length === 1) return join(dir, candidates[0]!);
    if (candidates.length > 1) {
      const named = candidates.filter((name) => name.toLowerCase().includes("model"));
      if (named.length === 1) return join(dir, named[0]!);
    }
    return undefined;
  };
  const suiteCandidate = select(suiteDir);
  if (suiteCandidate) return suiteCandidate;
  const parentCandidate = select(dirname(suiteDir));
  if (parentCandidate) return parentCandidate;
  throw new Error(`${suiteFile}: no model could be selected; specify "model" or provide exactly one YAML model file`);
}

export function readFixtureWithModel(caseDir: string, modelPath: string): Fixture {
  const fixture: Record<string, string> = readFixture(caseDir);
  const modelDir = dirname(modelPath);
  const modelName = relative(modelDir, modelPath).split(sep).join("/");
  fixture[modelName] = readFileSync(modelPath, "utf8");
  const i18nDir = join(modelDir, "i18n");
  if (existsSync(i18nDir) && statSync(i18nDir).isDirectory()) {
    for (const entry of readdirSync(i18nDir).sort()) {
      const path = join(i18nDir, entry);
      if (statSync(path).isFile()) fixture[`i18n/${entry}`] = readFileSync(path, "utf8");
    }
  }
  return fixture;
}

interface SuiteTest {
  name: string;
  description?: string;
  model?: string;
  when: { steps: Step[] };
  thenExpect: unknown;
}

function readSuiteSuiteFile(suiteFile: string): SuiteTest[] {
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
  const tests = (parsed as { tests: unknown[] }).tests;
  return tests.map((value, caseIndex) => {
    if (value === null || typeof value !== "object") throw new Error(`${suiteFile}: test ${caseIndex} must be an object`);
    const testCase = value as Partial<SuiteTest>;
    if (typeof testCase.name !== "string" || testCase.name.length === 0) throw new Error(`${suiteFile}: test ${caseIndex} needs a non-empty string "name"`);
    if (names.has(testCase.name)) throw new Error(`${suiteFile}: duplicate test name "${testCase.name}"`);
    names.add(testCase.name);
    if (testCase.description !== undefined && typeof testCase.description !== "string") throw new Error(`${suiteFile}: test "${testCase.name}" "description" must be a string`);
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
    return { name: testCase.name, ...(testCase.description === undefined ? {} : { description: testCase.description }), ...(testCase.model === undefined ? {} : { model: testCase.model }), when: { steps }, thenExpect: testCase.thenExpect };
  });
}

export function partialMatch(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length
    && expected.every((value, index) => partialMatch(actual[index], value));
  if (expected !== null && typeof expected === "object") {
    if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;
    return Object.entries(expected).every(([key, value]) =>
      Object.hasOwn(actual, key) && partialMatch((actual as Record<string, unknown>)[key], value));
  }
  return actual === expected;
}

export function readSuite(suiteFile: string): SuiteTest[] {
  return readSuiteSuiteFile(suiteFile);
}

export function validateExpectation(expectation: unknown, strategy: "golden" | "inline", suiteFile: string, caseName: string): void {
  if (strategy === "golden") {
    if (expectation === null || typeof expectation !== "object" || (expectation as { fromGoldenFile?: unknown }).fromGoldenFile !== true
      || Object.keys(expectation).length !== 1) {
      throw new Error(`${suiteFile}: test "${caseName}" has malformed golden expectation; use { "fromGoldenFile": true }`);
    }
    return;
  }
  if (expectation === null || typeof expectation !== "object"
    || !Object.hasOwn(expectation, "result")
    || Object.keys(expectation).length !== 1) {
    throw new Error(`${suiteFile}: test "${caseName}" has malformed inline expectation; use { "result": ... }`);
  }
}

export function assertInlineExpectation(suiteFile: string, caseName: string, expectation: unknown, outcomes: StepOutcome[]): void {
  if (outcomes.length === 0) throw new Error(`${suiteFile}: test "${caseName}" has no final step outcome`);
  const expected = (expectation as { result: unknown }).result;
  const actual = outcomes[outcomes.length - 1];
  if (!actual || actual.ok !== true) {
    throw new Error(`${suiteFile}: test "${caseName}" final step failed`);
  }
  if (!partialMatch(actual.value, expected)) {
    throw new Error(`${suiteFile}: test "${caseName}" inline expectation mismatch\n${toGolden({ expected, actual: actual.value })}`);
  }
}

export function goldenFilePath(suiteFile: string): string {
  if (!suiteFile.endsWith(".json")) throw new Error(`${suiteFile}: suite file must end in ".json"`);
  if (suiteFile.endsWith(".golden.json")) throw new Error(`${suiteFile}: golden files cannot be suite files`);
  return `${suiteFile.slice(0, -".json".length)}.golden.json`;
}

export function assertGoldenExpectation(suiteFile: string, caseName: string, outcomes: StepOutcome[], suiteCaseCount = 1): void {
  const path = goldenFilePath(suiteFile);
  const actual = toGolden(outcomes);
  if (UPDATE_GOLDEN) {
    if (suiteCaseCount > 1) {
      let current: Record<string, unknown> = {};
      if (existsSync(path)) {
        const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error(`${suiteFile}: malformed multi-case golden file "${path}"`);
        }
        current = parsed as Record<string, unknown>;
      }
      current[caseName] = encode(outcomes);
      writeFileSync(path, `${JSON.stringify(current, null, 2)}\n`);
      return;
    }
    writeFileSync(path, actual);
    return;
  }
  if (!existsSync(path)) throw new Error(`${suiteFile}: test "${caseName}" missing golden file "${path}", run with UPDATE_GOLDEN=1 and review the diff`);
  let compared: string;
  if (suiteCaseCount > 1) {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || !Object.hasOwn(parsed, caseName)) {
      throw new Error(`${suiteFile}: test "${caseName}" missing golden entry in "${path}"`);
    }
    compared = toGolden((parsed as Record<string, unknown>)[caseName]);
  } else {
    compared = readFileSync(path, "utf8");
  }
  if (actual !== compared) {
    throw new Error(`${suiteFile}: test "${caseName}" golden mismatch at "${path}"\nExpected:\n${compared}Actual:\n${actual}`);
  }
}
export function defineGoldenSuite<Ctx>(title: string, suite: Suite<Ctx>): void {
  const selectedSuite: Suite<Ctx> = suite.selectedOperations
    ? {
        ...suite,
        operations: Object.fromEntries(Object.entries(suite.operations)
          .filter(([name]) => suite.selectedOperations!.includes(name))),
      }
    : suite;
  for (const name of suite.selectedOperations ?? []) {
    if (!Object.hasOwn(suite.operations, name)) {
      throw new Error(`Suite "${title}" selected unknown operation "${name}"`);
    }
  }
  const suiteFiles: string[] = [];
  const findSuiteFiles = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir).sort()) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) findSuiteFiles(path);
      else if (entry.endsWith(".json") && !entry.endsWith(".golden.json")) suiteFiles.push(path);
    }
  };
  findSuiteFiles(suite.dir);
  if (suiteFiles.length > 0) {
    describe(title, () => {
      for (const suiteFile of suiteFiles) {
        const suiteCases = readSuite(suiteFile);
        for (const testCase of suiteCases) {
          test(testCase.name, async () => {
            validateExpectation(testCase.thenExpect, suite.expectationStrategy ?? "golden", suiteFile, testCase.name);
            const modelPath = resolveModelPath(suiteFile, testCase.model);
            const fixture = readFixtureWithModel(dirname(suiteFile), modelPath);
            const outcomes = await runCase({ ...selectedSuite, suiteFile }, testCase.name, testCase.when.steps, fixture);
            const strategy = suite.expectationStrategy ?? "golden";
            if (strategy === "golden") {
              assertGoldenExpectation(suiteFile, testCase.name, outcomes, suiteCases.length);
            } else {
              assertInlineExpectation(suiteFile, testCase.name, testCase.thenExpect, outcomes);
            }
          });
        }
      }
    });
    return;
  }
  describe(title, () => {
    test.skip("no suite files", () => {});
  });
}
