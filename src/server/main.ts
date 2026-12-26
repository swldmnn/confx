import { readFile } from "node:fs/promises";
import type { Server as HttpsServer } from "node:https";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import Fastify, { type FastifyHttpsOptions, type FastifyInstance } from "fastify";
import { loadRuntimeConfig, prepareRuntimeDirectories, type RuntimeConfig } from "./config.js";
import { ModelRegistry } from "./model-registry.js";

declare module "fastify" {
  interface FastifyInstance {
    modelRegistry: ModelRegistry;
  }
}

export async function checkReadiness(config: RuntimeConfig): Promise<{
  ready: boolean;
  reason?: string;
}> {
  try {
    await prepareRuntimeDirectories(config);
    return { ready: true };
  } catch (error) {
    return {
      ready: false,
      reason: error instanceof Error ? error.message : "Runtime dependencies unavailable",
    };
  }
}

export async function buildServer(config: RuntimeConfig) {
  const https = config.mode === "production"
    ? {
        cert: await readFile(config.tls!.certFile!),
        key: await readFile(config.tls!.keyFile!),
      }
    : undefined;

  const server: FastifyInstance = https
    ? Fastify({ https } as FastifyHttpsOptions<HttpsServer>)
    : Fastify();
  server.decorate("modelRegistry", new ModelRegistry(config.modelRoot));

  server.get("/api/healthz", async () => ({
    data: { status: "ok" },
    notices: [],
  }));

  server.get("/api/readyz", async (_request, reply) => {
    const readiness = await checkReadiness(config);
    if (!readiness.ready) {
      return reply.status(503).send({
        error: {
          code: "service_unavailable",
          message: "Backend is not ready",
        },
      });
    }
    return {
      data: { status: "ready" },
      notices: [],
    };
  });

  return server;
}

async function main(): Promise<void> {
  const config = await loadRuntimeConfig();
  await prepareRuntimeDirectories(config);
  const server = await buildServer(config);

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`Received ${signal}; shutting down`);
    await server.close();
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  await server.listen({ host: config.host, port: config.port });
  console.log(`confx backend listening on ${config.host}:${config.port}`);
}

if (process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
