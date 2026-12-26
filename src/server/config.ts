import { access, constants, mkdir, readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

const configSchema = z.object({
  mode: z.enum(["production", "local-authoring"]).default("production"),
  host: z.string().min(1).default("127.0.0.1"),
  port: z.number().int().min(1).max(65535).default(3000),
  modelRoot: z.string().min(1).default("./models"),
  storeDir: z.string().min(1).default("./.confx"),
  tls: z.object({
    certFile: z.string().min(1).optional(),
    keyFile: z.string().min(1).optional(),
  }).optional(),
  authoring: z.object({
    enabled: z.boolean().default(false),
  }).default({ enabled: false }),
  corsOrigins: z.array(z.string().min(1)).default([]),
}).strict();

export type RuntimeConfig = z.infer<typeof configSchema>;

function absolutePath(value: string, baseDir: string): string {
  return isAbsolute(value) ? value : resolve(baseDir, value);
}

function environmentOverride<T>(
  env: NodeJS.ProcessEnv,
  name: string,
  parseValue: (value: string) => T,
): T | undefined {
  const value = env[name];
  return value === undefined ? undefined : parseValue(value);
}

export async function loadRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<RuntimeConfig> {
  const configPath = env.CONFX_CONFIG ?? "./confx.config.yaml";
  const resolvedConfigPath = resolve(configPath);
  const baseDir = dirname(resolvedConfigPath);
  let fileConfig: unknown = {};

  try {
    fileConfig = parse(await readFile(resolvedConfigPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const overrides: Record<string, unknown> = {
    ...(fileConfig && typeof fileConfig === "object" ? fileConfig as Record<string, unknown> : {}),
  };

  const mode = environmentOverride(env, "CONFX_MODE", (value) => value);
  const host = environmentOverride(env, "CONFX_HOST", (value) => value);
  const port = environmentOverride(env, "CONFX_PORT", (value) => Number(value));
  const modelRoot = environmentOverride(env, "CONFX_MODEL_ROOT", (value) => value);
  const storeDir = environmentOverride(env, "CONFX_STORE", (value) => value);
  const authoringEnabled = environmentOverride(env, "CONFX_AUTHORING_ENABLED",
    (value) => value === "true");
  const corsOrigins = environmentOverride(env, "CONFX_CORS_ORIGINS", (value) =>
    value.split(",").map((origin) => origin.trim()).filter(Boolean));

  if (mode !== undefined) overrides.mode = mode;
  if (host !== undefined) overrides.host = host;
  if (port !== undefined) overrides.port = port;
  if (modelRoot !== undefined) overrides.modelRoot = modelRoot;
  if (storeDir !== undefined) overrides.storeDir = storeDir;
  if (authoringEnabled !== undefined) {
    overrides.authoring = { enabled: authoringEnabled };
  }
  if (corsOrigins !== undefined) overrides.corsOrigins = corsOrigins;

  const tlsOverrides = overrides.tls && typeof overrides.tls === "object"
    ? { ...overrides.tls as Record<string, unknown> }
    : {};
  const certFile = environmentOverride(env, "CONFX_TLS_CERT_FILE", (value) => value);
  const keyFile = environmentOverride(env, "CONFX_TLS_KEY_FILE", (value) => value);
  if (certFile !== undefined) tlsOverrides.certFile = certFile;
  if (keyFile !== undefined) tlsOverrides.keyFile = keyFile;
  if (Object.keys(tlsOverrides).length > 0) overrides.tls = tlsOverrides;

  const parsed = configSchema.parse(overrides);
  parsed.modelRoot = absolutePath(parsed.modelRoot, baseDir);
  parsed.storeDir = absolutePath(parsed.storeDir, baseDir);
  if (parsed.tls?.certFile !== undefined) {
    parsed.tls.certFile = absolutePath(parsed.tls.certFile, baseDir);
  }
  if (parsed.tls?.keyFile !== undefined) {
    parsed.tls.keyFile = absolutePath(parsed.tls.keyFile, baseDir);
  }

  validateRuntimeConfig(parsed);
  return parsed;
}

export function validateRuntimeConfig(config: RuntimeConfig): void {
  if (config.mode === "production") {
    if (config.authoring.enabled) {
      throw new Error("Authoring must be disabled in production mode");
    }
    if (!config.tls?.certFile || !config.tls.keyFile) {
      throw new Error("Production mode requires CONFX_TLS_CERT_FILE and CONFX_TLS_KEY_FILE");
    }
  } else {
    if (!config.authoring.enabled) {
      throw new Error("Local-authoring mode requires authoring.enabled=true");
    }
    if (config.tls?.certFile || config.tls?.keyFile) {
      throw new Error("Local-authoring mode does not use TLS");
    }
    if (!["127.0.0.1", "::1", "localhost"].includes(config.host)) {
      throw new Error("Local-authoring mode must bind to loopback");
    }
  }
}

export async function prepareRuntimeDirectories(config: RuntimeConfig): Promise<void> {
  await mkdir(config.storeDir, { recursive: true });

  try {
    await stat(config.modelRoot);
  } catch (error) {
    throw new Error(`Model root is inaccessible: ${config.modelRoot}`, { cause: error });
  }

  await access(config.modelRoot, constants.R_OK);
  await access(config.storeDir, constants.R_OK | constants.W_OK);
}
