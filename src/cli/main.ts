#!/usr/bin/env node
// Thin JSON CLI wrapper over the session API (specs/CORE_SPEC.md 6.3).
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  ConfxError,
  finishSession,
  getNextOpenParameter,
  getOrderLines,
  getState,
  resetParameter,
  setParameterFromText,
  startSession,
  loadModel,
  validateModel,
  type Value,
} from "../session/index.js";

const argv = process.argv.slice(2);

function takeOption(args: string[], name: string): { args: string[]; value: string | null } {
  const index = args.indexOf(name);
  if (index < 0) return { args, value: null };
  if (args.lastIndexOf(name) !== index) usage(`${name} may only be supplied once`);
  const value = args[index + 1] ?? null;
  if (value === null || value.startsWith("--")) usage(`${name} requires a value`);
  return { args: args.filter((_, current) => current !== index && current !== index + 1), value };
}

function usage(message: string): never {
  throw new ConfxError("invalid_usage", message, { argument: null, reason: "invalid_usage" });
}

function exitFor(error: ConfxError): number {
  if (error.code === "invalid_usage" || error.code === "invalid_argument" || error.code === "unknown_variable" || error.code === "wrong_value" || error.code === "no_snapshot" || error.code === "storage_error" || error.code === "internal_error") return 1;
  if (error.code === "model_invalid" || error.code === "unsupported_schema_version" || error.code === "data_invalid") return 2;
  if (error.code === "session_not_found" || error.code === "model_not_found" || error.code === "model_source_error" || error.code === "model_changed" || error.code === "data_source_error" || error.code === "engine_changed" || error.code === "incompatible_inputs") return 3;
  if (error.code === "session_finished") return 5;
  return 1;
}

function writeSuccess(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function run(): Promise<void> {
  if (argv.length === 0) usage("A command is required");
  let args = [...argv];
  const command = args.shift();
  if (!command) usage("A command is required");

  const storeOption = takeOption(args, "--store");
  args = storeOption.args;
  const storeDir = storeOption.value ?? process.env.CONFX_STORE ?? ".confx";
  const force = args.includes("--force");
  if (args.filter((arg) => arg === "--force").length > 1) usage("--force may only be supplied once");
  args = args.filter((arg) => arg !== "--force");
  const modelOption = takeOption(args, "--model");
  args = modelOption.args;
  const modelPath = modelOption.value;
  const sessionOptions = { storeDir, force, ...(modelPath === null ? {} : { modelPath }) };

  const sessionOption = takeOption(args, "--session");
  args = sessionOption.args;
  const sessionId = sessionOption.value;

  const localeOption = takeOption(args, "--locale");
  args = localeOption.args;
  const locale = localeOption.value;

  if (command === "start") {
    const initialOption = takeOption(args, "--initial-values");
    args = initialOption.args;
    if (args.length !== 1 || args[0]?.startsWith("--")) usage("start requires a model path");
    const modelPath = args[0]!;
    if (force || modelOption.value !== null || locale !== null || sessionId !== null) usage("Invalid option for start");
    let initialValues: Record<string, Value> | undefined;
    if (initialOption.value) {
      const parsed = JSON.parse(initialOption.value) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        usage("--initial-values must be a JSON object");
      }
      initialValues = parsed as Record<string, Value>;
    }
    writeSuccess(await startSession(modelPath, { storeDir, ...(initialValues === undefined ? {} : { initialValues }) }));
    return;
  }

  if (command === "validate") {
    if (args.length !== 1 || args[0]?.startsWith("--")) usage("validate requires a model path");
    const modelPath = args[0]!;
    if (force || modelOption.value !== null || locale !== null || sessionId !== null) usage("Invalid option for validate");
    const absolute = resolve(modelPath);
    const modelText = await readFile(absolute, "utf8").catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new ConfxError("model_not_found", `Model not found: ${modelPath}`, { path: modelPath });
      }
      throw new ConfxError("model_source_error", `Could not read model: ${modelPath}`, { path: modelPath, operation: "read" });
    });
    let model: ReturnType<typeof loadModel>;
    try {
      model = loadModel(modelText);
    } catch (error) {
      if (error instanceof ConfxError && error.code === "model_invalid") {
        writeSuccess({ data: { valid: false, diagnostics: error.details?.diagnostics ?? [] }, notices: [] });
        process.exitCode = 2;
        return;
      }
      if (error instanceof ConfxError && error.code === "unsupported_schema_version") {
        writeSuccess({ data: { valid: false, diagnostics: [{ severity: "error", code: "unsupported_schema_version", source: "model", locale: null, path: ["schemaVersion"], message: error.message, line: null, column: null }] }, notices: [] });
        process.exitCode = 2;
        return;
      }
      throw error;
    }
    const translations: Record<string, string> = {};
    if (model.translations) {
      for (const [localeId, relativePath] of Object.entries(model.translations)) {
        const path = resolve(dirname(absolute), relativePath);
        try {
          translations[localeId] = await readFile(path, "utf8");
        } catch {
          throw new ConfxError("model_source_error", `Could not read translation: ${relativePath}`, { path, operation: "read" });
        }
      }
      const withTranslations = loadModel(modelText, translations);
      const diagnostics = validateModel(withTranslations);
      const valid = !diagnostics.some((diagnostic) => diagnostic.severity === "error");
      writeSuccess({ data: { valid, diagnostics }, notices: [] });
      if (!valid) process.exitCode = 2;
      return;
    }
    const diagnostics = validateModel(model);
    const valid = !diagnostics.some((diagnostic) => diagnostic.severity === "error");
    writeSuccess({ data: { valid, diagnostics }, notices: [] });
    if (!valid) process.exitCode = 2;
    return;
  }

  if (!sessionId) usage(`${command} requires --session <id>`);

  if (command === "set") {
    const id = args[0];
    const text = args[1];
    if (args.length !== 2 || !id || text === undefined || id.startsWith("--")) usage("set requires <id> <value>");
    writeSuccess(await setParameterFromText(sessionId, id, text, sessionOptions));
    return;
  }
  if (command === "reset") {
    const id = args[0];
    if (args.length !== 1 || !id || id.startsWith("--")) usage("reset requires <id>");
    writeSuccess(await resetParameter(sessionId, id, sessionOptions));
    return;
  }
  if (command === "state") {
    if (args.length) usage("state takes no positional arguments");
    writeSuccess(await getState(sessionId, { ...sessionOptions, ...(locale === null ? {} : { locale }) }));
    return;
  }
  if (command === "next") {
    if (args.length) usage("next takes no positional arguments");
    writeSuccess(await getNextOpenParameter(sessionId, sessionOptions));
    return;
  }
  if (command === "lines") {
    if (args.length) usage("lines takes no positional arguments");
    writeSuccess(await getOrderLines(sessionId, { ...sessionOptions, ...(locale === null ? {} : { locale }) }));
    return;
  }
  if (command === "finish") {
    if (args.length) usage("finish takes no positional arguments");
    const response = await finishSession(sessionId, sessionOptions);
    writeSuccess(response);
    if ("finished" in response.data && !response.data.finished) process.exitCode = 4;
    return;
  }

  usage(`Unknown command: ${command}`);
}

run().catch((error: unknown) => {
  if (error instanceof ConfxError) {
    process.stderr.write(`${error.message}\n`);
    process.stdout.write(`${JSON.stringify({ error: error.toJSON() })}\n`);
    process.exitCode = exitFor(error);
  } else if (error instanceof SyntaxError) {
    const confxError = new ConfxError("invalid_usage", "Malformed JSON", { argument: "--initial-values", reason: "invalid_usage" });
    process.stdout.write(`${JSON.stringify({ error: confxError.toJSON() })}\n`);
    process.exitCode = 1;
  } else {
    const confxError = new ConfxError("internal_error", "Internal error");
    process.stdout.write(`${JSON.stringify({ error: confxError.toJSON() })}\n`);
    process.exitCode = 1;
  }
});
