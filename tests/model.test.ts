import { describe, expect, test } from "vitest";
import { hashModel, loadModel, validateModel } from "../src/core/index.js";

const minimal = `
schemaVersion: 1
modelVersion: "1.0"
variables:
  - {id: width, kind: parameter, type: int, min: 1, max: 10}
`;

describe("model loader", () => {
  test("loads the minimal schema", () => {
    const model = loadModel(minimal);
    expect(model.schemaVersion).toBe(1);
    expect(model.variables[0]?.id).toBe("width");
  });

  test("rejects unsupported schema versions", () => {
    expect(() => loadModel("schemaVersion: 2\nmodelVersion: x\nvariables:\n  - {id: x, kind: output, type: int}")).toThrow(
      expect.objectContaining({ code: "unsupported_schema_version" }),
    );
  });

  test("rejects anchors, aliases and duplicate keys", () => {
    expect(() => loadModel("schemaVersion: 1\nmodelVersion: x\nmodelVersion: y\nvariables: []")).toThrow(
      expect.objectContaining({ code: "model_invalid" }),
    );
    expect(() => loadModel("schemaVersion: 1\nmodelVersion: &m x\nvariables:\n  - {id: x, kind: parameter, type: int, default: *m}")).toThrow(
      expect.objectContaining({ code: "model_invalid" }),
    );
  });

  test("validates id and constant-internal rules", () => {
    const diagnostics = validateModel(`
schemaVersion: 1
modelVersion: "1.0"
variables:
  - {id: set, kind: internal, type: string}
`);
    expect(diagnostics.map((entry) => entry.code)).toContain("invalid_id");
  });

  test("hash ignores table source and text paths", () => {
    const a = `
schemaVersion: 1
modelVersion: "1.0"
defaultLocale: en
translations: {en: a/en.yaml}
tables:
  - {id: products, key: articleId, columns: [{id: label, type: string}], source: a/products.yaml}
variables:
  - {id: width, kind: parameter, type: int}
`;
    const b = `
schemaVersion: 1
modelVersion: "1.0"
defaultLocale: en
translations: {en: b/en.yaml}
tables:
  - {id: products, key: articleId, columns: [{id: label, type: string}], source: b/products.yaml}
variables:
  - {id: width, kind: parameter, type: int}
`;
    expect(hashModel(a, { en: "name: Width\n" })).toEqual(hashModel(b, { en: "name: Width\n" }));
  });
});
