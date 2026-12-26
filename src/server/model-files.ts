import { constants, type Dirent } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  ConfxError,
  loadModel,
  type DataSource,
  type Model,
  type ModelReference,
  type ModelSource,
} from "../session/index.js";
import { parseTableData } from "../session/table-data.js";

class UnsafeModelPath extends Error {}

export class ModelFiles {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  private components(path: string): string[] {
    if (path.includes("\0") || path.split(/[\\/]/).includes("..")) {
      throw new UnsafeModelPath("Invalid model path");
    }
    const target = resolve(path);
    const suffix = relative(this.root, target);
    if (suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) {
      throw new UnsafeModelPath("Path outside model root");
    }
    return suffix ? suffix.split(sep) : [];
  }

  resolveResource(modelPath: string, resource: string): string {
    this.components(modelPath);
    if (!resource || isAbsolute(resource) || resource.includes("\\") || resource.includes("\0")
      || resource.split("/").includes("..") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(resource)) {
      throw new UnsafeModelPath("Invalid model resource path");
    }
    const path = resolve(dirname(modelPath), resource);
    this.components(path);
    return path;
  }

  async checkPath(path: string): Promise<void> {
    const components = this.components(path);
    let current = this.root;
    const rootStat = await lstat(current);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new UnsafeModelPath("Invalid model root");
    for (const component of components) {
      current = resolve(current, component);
      if ((await lstat(current)).isSymbolicLink()) throw new UnsafeModelPath("Symlink in model root");
    }
  }

  async read(path: string): Promise<string> {
    await this.checkPath(path);
    if (!(await lstat(path)).isFile()) throw new UnsafeModelPath("Model resource is not a regular file");
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!(await handle.stat()).isFile()) throw new UnsafeModelPath("Model resource is not a regular file");
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  }

  async entries(path: string): Promise<Dirent[]> {
    await this.checkPath(path);
    return readdir(path, { withFileTypes: true });
  }

  async rejectSymlinks(path: string): Promise<void> {
    for (const entry of await this.entries(path)) {
      if (entry.isSymbolicLink()) throw new UnsafeModelPath("Symlink in model root");
      if (entry.isDirectory()) await this.rejectSymlinks(resolve(path, entry.name));
    }
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export class ConfinedModelSource implements ModelSource {
  constructor(private readonly files: ModelFiles) {}

  async load(source: ModelReference): Promise<{ modelText: string; translations: Record<string, string> }> {
    if (source.kind === "embedded") return { modelText: source.model, translations: source.translations };
    let modelText: string;
    try {
      modelText = await this.files.read(source.path);
    } catch (error) {
      if (isMissing(error)) {
        throw new ConfxError("model_not_found", "Model file not found", { path: "<model>" });
      }
      throw new ConfxError("model_source_error", "Could not read model file", { path: "<model>", operation: "read" });
    }
    const model = loadModel(modelText);
    const translations: Record<string, string> = Object.create(null);
    for (const [locale, resource] of Object.entries(model.translations ?? {})) {
      try {
        translations[locale] = await this.files.read(this.files.resolveResource(source.path, resource));
      } catch {
        throw new ConfxError("model_source_error", "Could not read model translation", {
          path: "<translation>", operation: "read",
        });
      }
    }
    return { modelText, translations };
  }
}

export class ConfinedDataSource implements DataSource {
  constructor(
    private readonly files: ModelFiles,
    private readonly modelPath: string | null,
  ) {}

  async load(model: Model): Promise<{ tables: Record<string, unknown[]>; dataVersion: null }> {
    const tables: Record<string, unknown[]> = {};
    for (const table of model.tables ?? []) {
      if (this.modelPath === null || table.source === undefined) {
        throw new ConfxError("data_source_error", "Table data source is missing", {
          table: table.id, reason: "missing_source",
        });
      }
      let text: string;
      try {
        const path = this.files.resolveResource(this.modelPath, table.source);
        text = await this.files.read(path);
      } catch (error) {
        throw new ConfxError("data_source_error", "Could not read table data", {
          table: table.id, reason: isMissing(error) ? "not_found" : "read_failed",
        });
      }
      tables[table.id] = parseTableData(text, table.id);
    }
    return { tables, dataVersion: null };
  }
}
