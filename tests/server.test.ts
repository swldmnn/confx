import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRuntimeConfig, prepareRuntimeDirectories, type RuntimeConfig } from "../src/server/config.js";
import { buildServer } from "../src/server/main.js";
import { ModelRegistry } from "../src/server/model-registry.js";

describe("backend runtime foundation", () => {
  it("loads local-authoring configuration and environment overrides", async () => {
    const directory = await mkdtemp(join(tmpdir(), "confx-server-"));
    try {
      await mkdir(join(directory, "models"));
      await writeFile(join(directory, "confx.config.yaml"), [
        "mode: local-authoring",
        "host: 127.0.0.1",
        "port: 4100",
        "modelRoot: ./models",
        "storeDir: ./store",
        "authoring:",
        "  enabled: true",
      ].join("\n"));

      const config = await loadRuntimeConfig({
        CONFX_CONFIG: join(directory, "confx.config.yaml"),
        CONFX_PORT: "4200",
        CONFX_MODEL_ROOT: join(directory, "models"),
        CONFX_STORE: join(directory, "store"),
      });

      expect(config.mode).toBe("local-authoring");
      expect(config.port).toBe(4200);
      expect(config.authoring.enabled).toBe(true);
      await prepareRuntimeDirectories(config);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("serves liveness and readiness", async () => {
    const directory = await mkdtemp(join(tmpdir(), "confx-server-"));
    try {
      const modelRoot = join(directory, "models");
      const storeDir = join(directory, "store");
      await mkdir(modelRoot);
      const config: RuntimeConfig = {
        mode: "local-authoring",
        host: "127.0.0.1",
        port: 3000,
        modelRoot,
        storeDir,
        authoring: { enabled: true },
        corsOrigins: [],
      };

      const server = await buildServer(config);
      expect(server.modelRegistry).toBeInstanceOf(ModelRegistry);
      const health = await server.inject("/api/healthz");
      expect(health.statusCode).toBe(200);
      expect(health.json()).toEqual({
        data: { status: "ok" },
        notices: [],
      });

      const ready = await server.inject("/api/readyz");
      expect(ready.statusCode).toBe(200);
      expect(ready.json()).toEqual({
        data: { status: "ready" },
        notices: [],
      });
      await server.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects unsafe or incomplete local and production configurations", async () => {
    await expect(loadRuntimeConfig({
      CONFX_MODE: "production",
      CONFX_MODEL_ROOT: "/tmp/models",
      CONFX_STORE: "/tmp/store",
    })).rejects.toThrow(/TLS_CERT_FILE|TLS_KEY_FILE/);

    await expect(loadRuntimeConfig({
      CONFX_MODE: "local-authoring",
      CONFX_HOST: "0.0.0.0",
      CONFX_MODEL_ROOT: "/tmp/models",
      CONFX_STORE: "/tmp/store",
      CONFX_AUTHORING_ENABLED: "true",
    })).rejects.toThrow(/loopback/);
  });
});
