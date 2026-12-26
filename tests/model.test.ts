import { describe, expect, test } from "vitest";
import { evaluate, hashModel, localize, localizeModelMetadata, loadModel, validateModel } from "../src/core/index.js";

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

  test("validates and localizes model-level display metadata", () => {
    const source = `${minimal}
nameKey: custom.title
descriptionKey: custom.description
defaultLocale: en
translations: {en: en.yaml, de: de.yaml}
`;
    const contents = {
      en: "custom.title: Product\ncustom.description: Details\nwidth.name: Width\n",
      de: "width.name: Breite\nmodel.typo: Fehler\n",
    };
    const model = loadModel(source, contents);
    expect(localizeModelMetadata(model, "de")).toEqual({
      name: "Product",
      description: "Details",
      fallbacks: [
        { key: "custom.title", requested: "de", usedLocale: "en" },
        { key: "custom.description", requested: "de", usedLocale: "en" },
      ],
    });
    expect(validateModel(model)).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "missing_translation", locale: "de", path: ["custom.title"] }),
      expect.objectContaining({ code: "unused_translation", locale: "de", path: ["model.typo"] }),
    ]));
    expect(hashModel(source, contents).logicHash)
      .not.toBe(hashModel(source.replace("custom.title", "other.title"), contents).logicHash);
    expect(localizeModelMetadata(loadModel(minimal), null)).toEqual({
      name: "model.name",
      fallbacks: [{ key: "model.name", requested: "und", usedLocale: null }],
    });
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

  test("rejects defaults that violate type, static constraints, or choice membership", () => {
    const diagnostics = validateModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: wrongType, kind: parameter, type: bool, default: "yes"}
  - {id: width, kind: parameter, type: int, max: 10, default: 11}
  - {id: text, kind: parameter, type: string, format: '[A-Z]{3}', default: "ABC\\n"}
  - {id: colors, kind: parameter, type: choice, multiple: true, choices: [{id: red}], default: [red, red]}
  - {id: selection, kind: internal, type: choice, choices: [{id: red}], default: blue}
`);
    expect(diagnostics.filter((entry) => entry.code === "invalid_default").map((entry) => entry.path))
      .toEqual([0, 1, 2, 3, 4].map((index) => ["variables", index, "default"]));
  });

  test("validates a raw regex before wrapping it for full matching", () => {
    const diagnostics = validateModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: text, kind: parameter, type: string, format: "["}
`);
    expect(diagnostics).toContainEqual(expect.objectContaining({ code: "invalid_regex", path: ["variables", 0, "format"] }));
  });

  test("detects effective-value cycles, invalid targets, and unreachable rules", () => {
    const diagnostics = validateModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: width, kind: parameter, type: int, default: 10}
  - {id: outputValue, kind: output, type: int}
rules:
  - {target: width.max, expr: 'width + 1'}
  - {target: outputValue, expr: '1'}
  - {target: outputValue, expr: '2'}
  - {target: outputValue.available, expr: 'true'}
`);
    expect(diagnostics.map((entry) => entry.code)).toEqual(expect.arrayContaining([
      "dependency_cycle", "unreachable_rule", "invalid_field",
    ]));
  });

  test("reports invalid CEL and non-boolean rule guards", () => {
    const diagnostics = validateModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: x, kind: output, type: int}
rules:
  - {target: x, when: '1', expr: 'missing + 1'}
`);
    expect(diagnostics).toContainEqual(expect.objectContaining({ code: "expression_type", path: ["rules", 0, "when"] }));
    expect(diagnostics).toContainEqual(expect.objectContaining({ code: "invalid_expression", path: ["rules", 0, "expr"] }));
  });

  test("validates item and rule expression result types and presence-map references", () => {
    const diagnostics = validateModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: width, kind: parameter, type: int}
  - {id: outputValue, kind: output, type: bool}
rules:
  - {target: outputValue, expr: 'has(set.widht)'}
  - {target: width.max, expr: '2.0'}
pricing: {currency: EUR}
items:
  - {id: item, article: 'width', price: '2', quantity: '2.0', when: 'set[width]', data: {label: {textKey: '1'}}}
`);
    const paths = diagnostics.map((entry) => entry.path);
    expect(diagnostics).toContainEqual(expect.objectContaining({ code: "invalid_reference", path: ["rules", 0, "expr"] }));
    expect(paths).toEqual(expect.arrayContaining([
      ["rules", 1, "expr"], ["items", 0, "article"], ["items", 0, "price"],
      ["items", 0, "quantity"], ["items", 0, "when"], ["items", 0, "data", "label", "textKey"],
    ]));
  });

  test("detects section cycles and dependencies through literal presence-map indexing", () => {
    const diagnostics = validateModel(`
schemaVersion: 1
modelVersion: "1"
sections:
  - {id: first, parent: second}
  - {id: second, parent: first}
variables:
  - {id: width, kind: parameter, type: int, default: 10}
rules:
  - {target: width.max, expr: 'set["width"] == true ? 10 : 20'}
`);
    expect(diagnostics.map((entry) => entry.code)).toEqual(expect.arrayContaining(["section_cycle", "dependency_cycle"]));
  });

  test("accepts polymorphic empty lists for calculated multiple choices", () => {
    const diagnostics = validateModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: colors, kind: output, type: choice, multiple: true, choices: [{id: red}]}
rules:
  - {target: colors, expr: '[]'}
`);
    expect(diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
  });

  test("validates choice literals, integer bounds, and constant precision", () => {
    const diagnostics = validateModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: width, kind: parameter, type: int, min: 1.5}
  - {id: color, kind: parameter, type: choice, choices: [{id: red}]}
  - {id: rate, kind: internal, type: float, precision: 1, default: 1.25}
  - {id: flag, kind: output, type: bool}
rules:
  - {target: flag, expr: 'color == "blue"'}
`);
    expect(diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "invalid_field", path: ["variables", 0, "min"] }),
      expect.objectContaining({ code: "invalid_default", path: ["variables", 2, "default"] }),
      expect.objectContaining({ code: "invalid_choice_literal", path: ["rules", 0, "expr"] }),
    ]));
  });

  test("warns about guarded values, unreachable defaults and unused internals", () => {
    const diagnostics = validateModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: enabled, kind: parameter, type: bool}
  - {id: guardedOutput, kind: output, type: int}
  - {id: guardedInternal, kind: internal, type: int}
  - {id: fallback, kind: internal, type: int, default: 1}
  - {id: unreachable, kind: internal, type: int, default: 2}
  - {id: usedByItem, kind: internal, type: int, default: 3}
rules:
  - {target: guardedOutput, when: 'enabled', expr: '1'}
  - {target: guardedInternal, when: 'enabled', expr: '1'}
  - {target: fallback, when: 'enabled', expr: '1'}
  - {target: fallback, expr: '2'}
  - {target: unreachable, expr: '1'}
pricing: {currency: EUR}
items:
  - {id: item, article: 'string(usedByItem)', price: '1.0'}
`);
    const warnings = diagnostics.filter((entry) => entry.severity === "warning");
    expect(warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "guarded_without_fallback", path: ["variables", 1] }),
      expect.objectContaining({ code: "guarded_without_fallback", path: ["variables", 2] }),
      expect.objectContaining({ code: "unused_default", path: ["variables", 4, "default"] }),
      expect.objectContaining({ code: "unused_internal", path: ["variables", 4] }),
    ]));
    expect(warnings).not.toContainEqual(expect.objectContaining({ code: "unused_default", path: ["variables", 3, "default"] }));
    expect(warnings).not.toContainEqual(expect.objectContaining({ code: "unused_internal", path: ["variables", 5] }));
  });

  test("identifies malformed translation YAML as a translation diagnostic", () => {
    try {
      loadModel(minimal, { de: "name: [\n" });
      expect.fail("Expected malformed translation to be rejected");
    } catch (error) {
      expect(error).toMatchObject({
        code: "model_invalid",
        details: { diagnostics: [expect.objectContaining({ source: "translation", locale: "de", code: "yaml_parse" })] },
      });
    }
  });

  test("collects and sorts errors from multiple translation contents", () => {
    try {
      loadModel(minimal, { en: "name: [\n", de: "name: [\n" });
      expect.fail("Expected malformed translations to be rejected");
    } catch (error) {
      expect(error).toMatchObject({
        code: "model_invalid",
        details: { diagnostics: [
          expect.objectContaining({ source: "translation", locale: "de", code: "yaml_parse" }),
          expect.objectContaining({ source: "translation", locale: "en", code: "yaml_parse" }),
        ] },
      });
    }
  });

  test("validates required and unused translations without flagging internal or free-form texts", () => {
    const model = `
schemaVersion: 1
modelVersion: "1"
defaultLocale: en
translations: {en: en.yaml, de: de.yaml}
sections:
  - {id: group, nameKey: common.group}
variables:
  - {id: color, kind: parameter, type: choice, choices: [{id: red}, {id: blue, nameKey: common.blue}]}
  - {id: helper, kind: internal, type: int, default: 1}
pricing: {currency: EUR}
items:
  - {id: item, article: '"item"', price: '1.0', data: {label: {textKey: '"item.special"'}}}
`;
    const en = `
model.name: Product
common.group: Group
common.blue: Blue
color.name: Color
color.choices.red: Red
color.nmae: Typo
item.name: Item
item.special: Special
free.other: Free
`;
    const diagnostics = validateModel(loadModel(model, { en }), { en });
    expect(diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ severity: "warning", code: "unused_translation", locale: "en", path: ["color.nmae"] }),
      expect.objectContaining({ severity: "error", code: "translation_file", locale: "de" }),
    ]));
    expect(diagnostics.filter((entry) => entry.code === "missing_translation" && entry.locale === "en")).toEqual([]);
    expect(diagnostics.filter((entry) => entry.code === "unused_translation").map((entry) => entry.path)).toEqual([["color.nmae"]]);
    const complete = validateModel(loadModel(model, { en, de: "color.name: Farbe\n" }));
    expect(complete).toContainEqual(expect.objectContaining({ code: "missing_translation", locale: "de", path: ["common.group"] }));
    expect(complete).not.toContainEqual(expect.objectContaining({ code: "missing_translation", path: ["helper.name"] }));
  });

  test("reports empty YAML nodes and non-integer schema versions as typed diagnostics", () => {
    expect(() => loadModel(`${minimal}\n? : null\n`)).toThrow(expect.objectContaining({
      code: "model_invalid",
      details: { diagnostics: [expect.objectContaining({ code: "yaml_parse" })] },
    }));
    expect(() => loadModel(`${minimal}\nunknown:\n`)).toThrow(expect.objectContaining({
      code: "model_invalid",
      details: { diagnostics: [expect.objectContaining({ code: "schema" })] },
    }));
    expect(() => loadModel(minimal.replace("schemaVersion: 1", "schemaVersion: 1.5"))).toThrow(expect.objectContaining({
      code: "model_invalid",
      details: { diagnostics: [expect.objectContaining({ code: "schema", path: ["schemaVersion"] })] },
    }));
  });

  test("rejects integer literals outside the signed 64-bit range", () => {
    const model = (expression: string) => `
schemaVersion: 1
modelVersion: "1"
variables: [{id: outputValue, kind: output, type: int}]
rules: [{target: outputValue, expr: '${expression}'}]
`;
    for (const expression of ["9223372036854775808", "-9223372036854775809", "1 - 9223372036854775808"]) {
      expect(validateModel(model(expression))).toContainEqual(expect.objectContaining({
        code: "invalid_expression", path: ["rules", 0, "expr"],
      }));
    }
    for (const expression of ["9223372036854775807", "-9223372036854775808"]) {
      expect(validateModel(model(expression))).not.toContainEqual(expect.objectContaining({ code: "invalid_expression" }));
    }
  });

  test("allows core YAML tags while rejecting custom tags", () => {
    const model = loadModel(`
schemaVersion: !!int 1
modelVersion: !!str 123
variables: !!seq
  - !!map {id: label, kind: parameter, type: string, default: !!str 42}
`);
    expect(model.modelVersion).toBe("123");
    expect(model.variables[0]?.default).toBe("42");
    expect(() => loadModel(minimal.replace('"1.0"', '!custom "1.0"')))
      .toThrow(expect.objectContaining({ code: "model_invalid" }));
  });

  test("distinguishes unsafe YAML integer scalars from finite large floats", () => {
    const model = (value: string) => `
schemaVersion: 1
modelVersion: "1"
variables: [{id: amount, kind: parameter, type: float, default: ${value}}]
`;
    for (const value of ["9007199254740992", "0x20000000000000"]) {
      expect(() => loadModel(model(value))).toThrow(expect.objectContaining({
        code: "model_invalid", details: { diagnostics: [expect.objectContaining({ code: "yaml_parse" })] },
      }));
    }
    expect(loadModel(model("9007199254740992.0")).variables[0]?.default).toBe(9007199254740992);
    expect(loadModel(model("1e21")).variables[0]?.default).toBe(1e21);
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

  test("localizes state and result texts with locale and id fallbacks", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
defaultLocale: en
translations: {en: i18n/en.yaml, de: i18n/de.yaml}
sections:
  - {id: dimensions}
variables:
  - {id: width, kind: parameter, type: int, section: dimensions}
pricing: {currency: EUR}
items:
  - {id: panel, article: '"PANEL"', price: '1.0', data: {label: {textKey: '"common.panel"'}}}
`, {
      en: "dimensions.name: Dimensions\nwidth.name: Width\npanel.name: Panel\n",
      de: "width.name: Breite\n",
    });
    const evaluation = evaluate(model, {});
    const state = localize(model, evaluation.state, "de");
    expect(state).toMatchObject({
      variables: {
        width: { name: "Breite", description: "width.description" },
      },
      sections: [{ name: "Dimensions", description: "dimensions.description" }],
      fallbacks: expect.arrayContaining([
        { key: "width.description", requested: "de", usedLocale: null },
        { key: "dimensions.name", requested: "de", usedLocale: "en" },
        { key: "dimensions.description", requested: "de", usedLocale: null },
      ]),
    });

    const result = localize(model, {
      status: "provisional",
      currency: "EUR",
      items: [{
        id: "panel", status: "ok", article: "PANEL", nameKey: "panel.name", descriptionKey: "panel.description",
        quantity: 1, unitPrice: 1, total: 1,
        data: { label: { textKey: "common.panel" } }, origin: [], tainted: false, errorDerived: false,
      }],
      total: 1,
      conflicts: [],
      errors: [],
    }, "de");
    expect(result).toMatchObject({
      items: [{ name: "Panel", description: "panel.description", data: { label: "common.panel" } }],
      fallbacks: expect.arrayContaining([
        { key: "panel.description", requested: "de", usedLocale: null },
        { key: "common.panel", requested: "de", usedLocale: null },
      ]),
    });
  });
});
