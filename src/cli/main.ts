#!/usr/bin/env node
// Thin JSON CLI wrapper over the session API (specs/CORE_SPEC.md 6.3).
import {
  ConfxError,
  deriveSession,
  finishSession,
  getNextOpenParameter,
  getOrderLines,
  getState,
  resetParameter,
  setParameterFromText,
  startSession,
  validateModelFile,
  type Value,
} from "../session/index.js";

const argv = process.argv.slice(2);

const commandHelp: Record<string, { usage: string; description: string; options?: string; details?: string }> = {
  validate: { usage: "validate <model.yaml>", description: "Validate a model and its translations." },
  start: {
    usage: "start <model.yaml> [--store <dir>] [--initial-values <json>]",
    description: "Start a configuration session.",
    options: "  --store <dir>            Session store directory\n  --initial-values <json>  Initial values as a JSON object",
  },
  set: {
    usage: "set --session <id> <parameter> <value> [options]",
    description: "Set a parameter and re-evaluate the session.",
    details: "Multiple choices are comma-separated; an empty value resets the selection.\nUse -- before positional arguments for option-like values.",
  },
  reset: { usage: "reset --session <id> <parameter> [options]", description: "Clear a parameter's explicit input." },
  state: { usage: "state --session <id> [options]", description: "Show the current configuration state." },
  next: {
    usage: "next --session <id> [--include-optional] [options]",
    description: "Show the next unanswered parameter.",
    options: "  --include-optional       Include optional parameters",
  },
  lines: { usage: "lines --session <id> [options]", description: "Show order lines and the total." },
  finish: { usage: "finish --session <id> [options]", description: "Finish and lock a complete session." },
  derive: {
    usage: "derive --session <id> [--model <path> | --embedded] [options]",
    description: "Create a new session from an existing session.",
    options: "  --embedded               Use the source snapshot model\n  --carry-defaults         Carry effective snapshot defaults as inputs\n  --keep-data              Copy pinned source table data\n  --initial-values <json>  Replacement input values as a JSON object",
  },
};

function showHelp(command?: string): void {
  if (command === undefined) {
    const commands = Object.entries(commandHelp)
      .map(([name, help]) => `  ${name.padEnd(10)} ${help.description}`).join("\n");
    process.stdout.write(`Usage: confx <command> [options]\n\nCommands:\n${commands}\n\nRun "confx <command> --help" for command details.\nIn this repository, use "pnpm run conf" instead of "confx".\nSession store: --store <dir>, CONFX_STORE, or ./.confx/ (in that order).\n`);
    return;
  }
  const help = Object.hasOwn(commandHelp, command) ? commandHelp[command] : undefined;
  if (!help) usage(`Unknown command: ${command}`);
  const sessionOptions = !["validate", "start"].includes(command)
    ? "  --session <id>           Session ID (required)\n  --store <dir>            Session store directory\n  --model <path>           Change the model source of an unfinished session\n  --force                  Accept compatible model or engine changes\n  --locale <locale>        Localize human-readable output"
    : "  --store <dir>            Session store directory";
  const tableOptions = "  --data <table>=<file>     Override table data (repeatable)\n  --refresh-data           Reload pinned table data";
  const options = [help.options, sessionOptions, tableOptions, "  --help                   Show this help"].filter(Boolean).join("\n");
  process.stdout.write(`Usage: confx ${help.usage}\n\n${help.description}\n\nOptions:\n${options}\n${help.details ? `\n${help.details}\n` : ""}`);
}

function takeOption(args: string[], name: string): { args: string[]; value: string | null } {
  const index = args.indexOf(name);
  if (index < 0) return { args, value: null };
  if (args.lastIndexOf(name) !== index) usage(`${name} may only be supplied once`);
  const value = args[index + 1] ?? null;
  if (value === null || value.startsWith("--")) usage(`${name} requires a value`);
  return { args: args.filter((_, current) => current !== index && current !== index + 1), value };
}

function takeRepeatOption(args: string[], name: string): { args: string[]; values: string[] } {
  const values: string[] = [];
  const remaining: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) usage(`${name} requires a value`);
      values.push(value);
      index += 1;
    } else {
      remaining.push(args[index]!);
    }
  }
  return { args: remaining, values };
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
  if (argv.length === 1 && argv[0] === "--help") {
    showHelp();
    return;
  }
  let args = [...argv];
  const command = args.shift();
  if (!command) usage("A command is required");
  const separator = args.indexOf("--");
  const literalArgs = separator < 0 ? [] : args.slice(separator + 1);
  if (separator >= 0) args = args.slice(0, separator);
  if (args.includes("--help")) {
    showHelp(command);
    return;
  }

  const storeOption = takeOption(args, "--store");
  args = storeOption.args;
  const storeDir = storeOption.value ?? process.env.CONFX_STORE ?? ".confx";
  const force = args.includes("--force");
  if (args.filter((arg) => arg === "--force").length > 1) usage("--force may only be supplied once");
  args = args.filter((arg) => arg !== "--force");
  const modelOption = takeOption(args, "--model");
  args = modelOption.args;
  const modelPath = modelOption.value;
  const dataOption = takeRepeatOption(args, "--data");
  args = dataOption.args;
  const dataFiles: Record<string, string> = {};
  for (const entry of dataOption.values) {
    const separator = entry.indexOf("=");
    if (separator <= 0 || separator === entry.length - 1) usage("--data requires <table>=<file>");
    const table = entry.slice(0, separator);
    if (Object.prototype.hasOwnProperty.call(dataFiles, table)) usage("--data may only be supplied once per table");
    dataFiles[table] = entry.slice(separator + 1);
  }
  const refreshData = args.includes("--refresh-data");
  if (args.filter((arg) => arg === "--refresh-data").length > 1) usage("--refresh-data may only be supplied once");
  args = args.filter((arg) => arg !== "--refresh-data");
  const tableOptions = {
    ...(Object.keys(dataFiles).length ? { dataFiles } : {}),
    ...(refreshData ? { refreshData: true } : {}),
  };
  const sessionOptions = { storeDir, force, ...tableOptions, ...(modelPath === null ? {} : { modelPath }) };

  const sessionOption = takeOption(args, "--session");
  args = sessionOption.args;
  const sessionId = sessionOption.value;
  const includeOptional = args.includes("--include-optional");
  if (args.filter((arg) => arg === "--include-optional").length > 1) usage("--include-optional may only be supplied once");
  args = args.filter((arg) => arg !== "--include-optional");
  if (includeOptional && command !== "next") usage("--include-optional is only valid for next");
  const embedded = args.includes("--embedded");
  if (args.filter((arg) => arg === "--embedded").length > 1) usage("--embedded may only be supplied once");
  args = args.filter((arg) => arg !== "--embedded");
  if (embedded && command !== "derive") usage("--embedded is only valid for derive");
  const carryDefaults = args.includes("--carry-defaults");
  if (args.filter((arg) => arg === "--carry-defaults").length > 1) usage("--carry-defaults may only be supplied once");
  args = args.filter((arg) => arg !== "--carry-defaults");
  if (carryDefaults && command !== "derive") usage("--carry-defaults is only valid for derive");
  const keepData = args.includes("--keep-data");
  if (args.filter((arg) => arg === "--keep-data").length > 1) usage("--keep-data may only be supplied once");
  args = args.filter((arg) => arg !== "--keep-data");
  if (keepData && command !== "derive") usage("--keep-data is only valid for derive");

  const localeOption = takeOption(args, "--locale");
  args = localeOption.args;
  const localizedSessionOptions = localeOption.value === null
    ? sessionOptions
    : { ...sessionOptions, locale: localeOption.value };

  if (command === "start") {
    const initialOption = takeOption(args, "--initial-values");
    args = [...initialOption.args, ...literalArgs];
    if (args.length !== 1 || args[0]?.startsWith("--")) usage("start requires a model path");
    const modelPath = args[0]!;
    if (force || modelOption.value !== null || sessionId !== null) usage("Invalid option for start");
    let initialValues: Record<string, Value> | undefined;
    if (initialOption.value) {
      const parsed = JSON.parse(initialOption.value) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        usage("--initial-values must be a JSON object");
      }
      initialValues = parsed as Record<string, Value>;
    }
    writeSuccess(await startSession(modelPath, {
      storeDir,
      ...tableOptions,
      ...(localeOption.value === null ? {} : { locale: localeOption.value }),
      ...(initialValues === undefined ? {} : { initialValues }),
    }));
    return;
  }

  args = [...args, ...literalArgs];
  if (command === "validate") {
    if (args.length !== 1 || args[0]?.startsWith("--")) usage("validate requires a model path");
    const modelPath = args[0]!;
    if (force || modelOption.value !== null || sessionId !== null) usage("Invalid option for validate");
    const response = await validateModelFile(modelPath, tableOptions);
    writeSuccess(response);
    if (!response.data.valid) process.exitCode = 2;
    return;
  }

  if (!sessionId) usage(`${command} requires --session <id>`);

  if (command === "derive") {
    const initialOption = takeOption(args, "--initial-values");
    args = initialOption.args;
    if (args.length) usage("derive takes no positional arguments");
    if (embedded && modelPath !== null) usage("--model and --embedded are mutually exclusive");
    if (keepData && dataOption.values.length > 0) usage("--keep-data and --data are mutually exclusive");
    let initialValues: Record<string, Value> | undefined;
    if (initialOption.value) {
      const parsed = JSON.parse(initialOption.value) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        usage("--initial-values must be a JSON object");
      }
      initialValues = parsed as Record<string, Value>;
    }
    writeSuccess(await deriveSession(sessionId, {
      storeDir,
      force,
      ...(localeOption.value === null ? {} : { locale: localeOption.value }),
      ...(modelPath === null ? {} : { modelPath }),
      ...(embedded ? { useEmbeddedModel: true } : {}),
      ...(carryDefaults ? { carryDefaults: true } : {}),
      ...(keepData ? { keepData: true } : {}),
      ...tableOptions,
      ...(initialValues === undefined ? {} : { initialValues }),
    }));
    return;
  }

  if (command === "set") {
    const id = args[0];
    const text = args[1];
    if (args.length !== 2 || !id || text === undefined || id.startsWith("--")) usage("set requires <id> <value>");
    writeSuccess(await setParameterFromText(sessionId, id, text, localizedSessionOptions));
    return;
  }
  if (command === "reset") {
    const id = args[0];
    if (args.length !== 1 || !id || id.startsWith("--")) usage("reset requires <id>");
    writeSuccess(await resetParameter(sessionId, id, localizedSessionOptions));
    return;
  }
  if (command === "state") {
    if (args.length) usage("state takes no positional arguments");
    writeSuccess(await getState(sessionId, localizedSessionOptions));
    return;
  }
  if (command === "next") {
    if (args.length) usage("next takes no positional arguments");
    writeSuccess(await getNextOpenParameter(sessionId, { ...localizedSessionOptions, includeOptional }));
    return;
  }
  if (command === "lines") {
    if (args.length) usage("lines takes no positional arguments");
    writeSuccess(await getOrderLines(sessionId, localizedSessionOptions));
    return;
  }
  if (command === "finish") {
    if (args.length) usage("finish takes no positional arguments");
    const response = await finishSession(sessionId, localizedSessionOptions);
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
