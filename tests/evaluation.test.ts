import { describe, expect, test } from "vitest";
import {
  buildResult, buildSectionTree, compileDependencyGraph, diffResult, diffState, evaluate,
  generatedRuleId, loadModel, nextOpenParameter, validateModel,
} from "../src/core/index.js";

const desk = `
schemaVersion: 1
modelVersion: "1.0"
sections:
  - {id: dimensions}
  - {id: material_group}
variables:
  - {id: material, kind: parameter, type: choice, mandatory: true, section: material_group,
     choices: [{id: oak}, {id: steel}]}
  - {id: width, kind: parameter, type: int, min: 60, max: 200, mandatory: true, section: dimensions}
  - {id: depth, kind: parameter, type: int, min: 40, max: 100, default: 60, section: dimensions}
  - {id: area, kind: output, type: float, precision: 2, section: dimensions}
  - {id: pricePerCm, kind: internal, type: float, default: 1.5}
  - {id: isPremium, kind: internal, type: bool}
rules:
  - {id: area_calc, target: area, expr: 'double(width) * double(depth) / 10000.0'}
  - {id: premium_flag, target: isPremium, expr: 'material == "oak"'}
  - {id: max_steel, target: width.max, when: 'material == "steel"', expr: '160'}
`;

describe("WP3 variable evaluation", () => {
  test("builds a DAG and evaluates the desk with defaults", () => {
    const model = loadModel(desk);
    const graph = compileDependencyGraph(model);
    expect(graph.topologicalOrder).toContain("width.max");
    expect(graph.topologicalOrder.indexOf("material")).toBeLessThan(graph.topologicalOrder.indexOf("width.max"));
    expect(graph.edges.get("depth")).toEqual(expect.arrayContaining(["depth.available", "depth.min", "depth.max"]));
    expect(graph.edges.get("pricePerCm")).toBeUndefined();
    expect(graph.edges.get("area")).not.toContain("area.available");

    const result = evaluate(model, {});
    expect(result.state.variables.depth?.value).toBe(60);
    expect(result.state.variables.depth?.source).toBe("default");
    expect(result.state.variables.depth?.status).toBe("known");
    expect(Object.hasOwn(result.state.variables.depth!, "choices")).toBe(false);
    expect(Object.hasOwn(result.state.variables.depth!, "choicesFrom")).toBe(false);
    expect(result.state.variables.area?.status).toBe("unknown");
    expect(result.state.targets["width.max"]?.status).toBe("undecided");
    expect(result.state.completion.canFinish).toBe(false);
  });

  test("does not construct a dependency graph from an invalid expression", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables: [{id: outputValue, kind: output, type: int}]
rules: [{target: outputValue, expr: '1 +'}]
`);
    expect(() => compileDependencyGraph(model)).toThrow();
    expect(() => compileDependencyGraph({ ...model, rules: [{ target: "outputValue", expr: "" }] })).toThrow();
  });

  describe("parameter default rejection", () => {
    const model = loadModel(`
  schemaVersion: 1
  modelVersion: "1"
  variables:
    - {id: restricted, kind: parameter, type: bool}
    - {id: width, kind: parameter, type: int, min: 1, max: 200, default: 100, mandatory: true}
    - {id: doubled, kind: output, type: int}
  rules:
    - {id: limit, target: width.max, when: 'restricted', expr: '50'}
    - {target: doubled, expr: 'width * 2'}
  `);

    test("rejects a dynamically invalid default before evaluating dependents and restores it", () => {
      const rejected = evaluate(model, { restricted: true });
      expect(rejected.state.variables.width).toMatchObject({
        value: null, status: "unset", source: "none",
        defaultRejected: { reason: "out_of_range", ruleId: "limit" },
      });
      expect(rejected.state.warnings).toContainEqual({
        variable: "width", kind: "default_rejected", reason: "out_of_range", ruleId: "limit",
      });
      expect(rejected.state.variables.doubled?.status).toBe("unknown");
      expect(rejected.state.conflicts).toEqual([]);
      expect(rejected.state.completion.blockers).toContainEqual({ kind: "open_mandatory", ref: "width" });

      const restored = evaluate(model, { restricted: false });
      expect(restored.state.variables.width).toMatchObject({ value: 100, status: "known", source: "default" });
      expect(restored.state.variables.width?.defaultRejected).toBeUndefined();
      expect(restored.state.variables.doubled?.value).toBe(200);
    });

    test("retains explicit input instead of rejecting the default", () => {
      const result = evaluate(model, { restricted: true, width: 75 });
      expect(result.state.variables.width).toMatchObject({ value: 75, source: "input" });
      expect(result.state.variables.width?.defaultRejected).toBeUndefined();
      expect(result.state.conflicts).toContainEqual(expect.objectContaining({ variable: "width", kind: "out_of_range" }));
      expect(result.state.variables.doubled?.value).toBe(150);
    });

    test("rejects unavailable defaults and unavailable static choices with rule provenance", () => {
      const choices = loadModel(`
  schemaVersion: 1
  modelVersion: "1"
  variables:
    - {id: disabled, kind: parameter, type: bool}
    - {id: color, kind: parameter, type: choice, default: red, choices: [{id: red}, {id: blue}]}
  rules:
    - {id: hide, target: color.available, expr: '!disabled'}
    - {id: no_red, target: color.choices.red.available, expr: '!disabled'}
  `);
      const hidden = evaluate(choices, { disabled: true });
      expect(hidden.state.variables.color?.defaultRejected).toEqual({ reason: "unavailable", ruleId: "hide" });
      const unavailableChoice = loadModel(`
  schemaVersion: 1
  modelVersion: "1"
  variables:
    - {id: disabled, kind: parameter, type: bool}
    - {id: color, kind: parameter, type: choice, default: red, choices: [{id: red}, {id: blue}]}
  rules:
    - {id: no_red, target: color.choices.red.available, expr: '!disabled'}
  `);
      expect(evaluate(unavailableChoice, { disabled: true }).state.variables.color?.defaultRejected)
        .toEqual({ reason: "unavailable", ruleId: "no_red" });
    });

    test("an unknown guard retains a calculated internal's fallback for downstream rules", () => {
      const internal = loadModel(`
  schemaVersion: 1
  modelVersion: "1"
  variables:
    - {id: switchValue, kind: parameter, type: bool}
    - {id: rate, kind: internal, type: int, default: 10}
    - {id: total, kind: output, type: int}
  rules:
    - {target: rate, when: 'switchValue', expr: '20'}
    - {target: total, expr: 'rate * 2'}
  `);
      const result = evaluate(internal, {});
      expect(result.state.targets.rate).toMatchObject({ status: "undecided", active: null });
      expect(result.state.variables.rate).toMatchObject({ value: 10, status: "known", source: "default" });
      expect(result.state.variables.total?.value).toBe(20);
    });
  });

  test("evaluates guarded constraints and reports out-of-range input", () => {
    const model = loadModel(desk);
    const result = evaluate(model, { material: "steel", width: 180 });
    expect(result.state.targets["width.max"]?.active).toBe("max_steel");
    expect(result.state.variables.width?.max).toBe(160);
    expect(result.state.conflicts).toContainEqual(expect.objectContaining({
      variable: "width",
      kind: "out_of_range",
    }));
  });

  test("reports reciprocal conflict causes without tainting value nodes through unrelated attributes", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: first, kind: parameter, type: int}
  - {id: second, kind: parameter, type: int}
  - {id: copy, kind: output, type: int}
rules:
  - {id: first_limit, target: first.max, expr: 'second - 1'}
  - {id: second_limit, target: second.max, expr: 'first - 10'}
  - {target: copy, expr: 'first'}
`);
    const result = evaluate(model, { first: 10, second: 5 });
    expect(result.state.conflicts).toEqual([
      expect.objectContaining({ variable: "first", ruleId: "first_limit", causedBy: ["second"], root: false }),
      expect.objectContaining({ variable: "second", ruleId: "second_limit", causedBy: ["first"], root: false }),
    ]);
    expect(result.state.variables.copy?.tainted).toBe(true);

    const oneConflict = evaluate(model, { first: 1, second: 5 });
    expect(oneConflict.state.variables.first?.tainted).toBe(true);
    expect(oneConflict.state.variables.copy?.tainted).toBe(false);
  });

  test("marks hidden conflicting inputs tainted without seeding downstream taint", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: hidden, kind: parameter, type: int}
  - {id: present, kind: output, type: bool}
rules:
  - {id: hide, target: hidden.available, expr: 'false'}
  - {target: present, expr: 'has(set.hidden)'}
`);
    const result = evaluate(model, { hidden: 2 });
    expect(result.state.conflicts).toContainEqual(expect.objectContaining({ variable: "hidden", ruleId: "hide" }));
    expect(result.state.variables.hidden?.tainted).toBe(true);
    expect(result.state.variables.present).toMatchObject({ value: false, tainted: false });
  });

  test("sorts diagnostics before assigning blocker indexes", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: first, kind: parameter, type: int, max: 1}
  - {id: second, kind: parameter, type: int}
  - {id: zebra, kind: output, type: int}
  - {id: alpha, kind: output, type: int}
rules:
  - {target: second.available, expr: 'false'}
  - {target: zebra, expr: '1 / 0'}
  - {target: alpha, expr: '1 / 0'}
`);
    const result = evaluate(model, { first: 2, second: 2 });
    expect(result.state.conflicts.map((conflict) => conflict.variable)).toEqual(["first", "second"]);
    expect(result.state.errors.map((error) => error.target)).toEqual(["alpha", "zebra"]);
    expect(result.state.completion.blockers).toEqual([
      { kind: "conflict", ref: "first", conflictIndex: 0 },
      { kind: "conflict", ref: "second", conflictIndex: 1 },
      { kind: "error", ref: "alpha", errorIndex: 0 },
      { kind: "error", ref: "zebra", errorIndex: 1 },
    ]);
  });

  test("reports inconsistent bounds without blaming or hiding a retained input", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: width, kind: parameter, type: int, min: 0, max: 100, default: 50}
  - {id: doubled, kind: output, type: int}
rules:
  - {id: minimum, target: width.min, expr: '80'}
  - {id: maximum, target: width.max, expr: '20'}
  - {target: doubled, expr: 'width * 2'}
`);
    const input = evaluate(model, { width: 150 });
    expect(input.state.variables.width).toMatchObject({ value: 150, status: "known", source: "input", min: 80, max: 20 });
    expect(input.state.variables.doubled?.value).toBe(300);
    expect(input.state.conflicts).toEqual([]);
    expect(input.state.errors).toContainEqual(expect.objectContaining({ target: "width", field: "bounds", ruleId: null }));
    expect(input.state.completion.canFinish).toBe(false);
    const suggested = evaluate(model, {});
    expect(suggested.state.variables.width?.defaultRejected).toEqual({ reason: "out_of_range", ruleId: null });
    expect(suggested.state.variables.doubled?.status).toBe("unknown");
  });

  test("an unavailable unused parameter's inconsistent bounds do not block completion", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: width, kind: parameter, type: int}
  - {id: present, kind: output, type: bool}
rules:
  - {target: width.available, expr: 'false'}
  - {target: width.min, expr: '10'}
  - {target: width.max, expr: '1'}
  - {target: present, expr: 'has(set.width)'}
`);
    const result = evaluate(model, {});
    expect(result.state.errors).toContainEqual(expect.objectContaining({ target: "width", field: "bounds" }));
    expect(result.state.completion.canFinish).toBe(true);

    const withDefault = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: width, kind: parameter, type: int, default: 5}
  - {id: present, kind: output, type: bool}
rules:
  - {target: width.available, expr: 'false'}
  - {target: width.min, expr: '10'}
  - {target: width.max, expr: '1'}
  - {target: present, expr: 'has(set.width)'}
`);
    expect(evaluate(withDefault, {}).state.completion.canFinish).toBe(false);
  });

  test("evaluates calculated and constant internals", () => {
    const model = loadModel(desk);
    const result = evaluate(model, { material: "oak", width: 120 });
    expect(result.state.variables.isPremium?.value).toBe(true);
    expect(result.state.variables.isPremium?.source).toBe("rule");
    expect(result.state.variables.pricePerCm?.value).toBe(1.5);
    expect(result.state.variables.pricePerCm?.source).toBe("constant");
    expect(result.state.variables.area?.value).toBe(0.72);
  });

  test("counts explicitly named rules when generating later rule ids", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: value, kind: output, type: int}
rules:
  - {id: named, target: value, when: 'false', expr: '1'}
  - {target: value, expr: '2'}
`);
    const result = evaluate(model, {});
    expect(result.state.targets.value).toEqual({ rules: ["named", "value#2"], active: "value#2", status: "ok" });
    const counts = new Map<string, number>();
    expect(model.rules?.map((rule) => generatedRuleId(rule, counts))).toEqual(["named", "value#2"]);
  });

  test("reports non-boolean guards and keeps selected expression error provenance", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: guarded, kind: internal, type: int, default: 10}
  - {id: failed, kind: output, type: int}
  - {id: amount, kind: parameter, type: int, max: 10}
rules:
  - {id: bad_guard, target: guarded, when: '1', expr: '20'}
  - {id: bad_value, target: failed, expr: '1 / 0'}
  - {id: bad_bound_guard, target: amount.max, when: '"yes"', expr: '1'}
`);
    const result = evaluate(model, {});
    expect(result.state.targets.guarded).toMatchObject({ status: "error", active: null });
    expect(result.state.variables.guarded).toMatchObject({ status: "error", value: null, source: "none" });
    expect(result.state.targets.failed).toMatchObject({ status: "error", active: "bad_value" });
    expect(result.state.variables.failed).toMatchObject({ status: "error", value: null, source: "rule" });
    expect(result.state.targets["amount.max"]).toMatchObject({ status: "error", active: null });
    expect(result.state.variables.amount?.max).toBe(10);
    expect(result.state.errors.map((error) => error.ruleId)).toEqual(expect.arrayContaining(["bad_guard", "bad_value", "bad_bound_guard"]));
  });

  test("reports non-finite intermediate expressions as originating rule and item errors", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: broken, kind: output, type: bool}
  - {id: safe, kind: output, type: bool}
rules:
  - {target: broken, expr: '1.0 / 0.0 > 5.0'}
  - {target: safe, expr: 'false && 1.0 / 0.0 > 5.0'}
pricing: {currency: EUR}
items:
  - {id: item, when: 'double("inf") > 0.0', article: '"item"', price: '1.0'}
`);
    const evaluation = evaluate(model, {});
    expect(evaluation.state.variables.broken).toMatchObject({ status: "error", value: null });
    expect(evaluation.state.variables.safe).toMatchObject({ status: "known", value: false });
    expect(evaluation.positions[0]?.status).toBe("error");
    expect(evaluation.state.errors).toEqual([
      expect.objectContaining({ target: "broken", ruleId: "broken#1" }),
      expect.objectContaining({ target: "position:item", field: "when" }),
    ]);
    expect(evaluation.state.completion.canFinish).toBe(false);
  });

  test("treats an empty calculated multiple choice as absent", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: colors, kind: output, type: choice, multiple: true, choices: [{id: red}]}
  - {id: present, kind: output, type: bool}
rules:
  - {target: colors, expr: '["red"].filter(x, false)'}
  - {target: present, expr: 'has(set.colors)'}
`);
    expect(validateModel(model).filter((entry) => entry.severity === "error")).toEqual([]);
    const result = evaluate(model, {});
    expect(result.state.targets.colors).toMatchObject({ status: "ok", active: "colors#1" });
    expect(result.state.variables.colors).toMatchObject({ status: "unknown", value: null, source: "rule" });
    expect(result.state.variables.present?.value).toBe(false);
  });

  test("rejects calculated values outside their type or safe export range", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: tooLarge, kind: output, type: int}
  - {id: mismatch, kind: output, type: bool}
  - {id: color, kind: output, type: choice, choices: [{id: red}]}
rules:
  - {target: tooLarge, expr: '9007199254740991 + 1'}
  - {target: mismatch, expr: '1'}
  - {target: color, expr: '"blue"'}
`);
    const result = evaluate(model, {});
    for (const id of ["tooLarge", "mismatch", "color"]) {
      expect(result.state.variables[id]).toMatchObject({ status: "error", value: null, source: "rule" });
      expect(result.state.errors).toContainEqual(expect.objectContaining({ target: id }));
    }
    expect(result.state.completion.canFinish).toBe(false);
  });

  test("propagates static error derivation without suppressing short-circuited values", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: broken, kind: internal, type: int}
  - {id: safe, kind: output, type: bool}
  - {id: dependent, kind: output, type: int}
rules:
  - {target: broken, expr: '1 / 0'}
  - {target: safe, expr: 'false && broken > 0'}
  - {target: dependent, expr: 'broken + 1'}
`);
    const result = evaluate(model, {});
    expect(result.state.variables.broken).toMatchObject({ status: "error", errorDerived: false });
    expect(result.state.variables.safe).toMatchObject({ status: "known", value: false, errorDerived: true });
    expect(result.state.variables.dependent).toMatchObject({ status: "unknown", errorDerived: true });
    expect(result.state.errors).toHaveLength(1);
    expect(result.state.completion.canFinish).toBe(false);
  });

  test("does not block on an irrelevant unavailable parameter attribute error", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: width, kind: parameter, type: int}
rules:
  - {target: width.available, expr: 'false'}
  - {target: width.max, expr: '1 / 0'}
`);
    const result = evaluate(model, {});
    expect(result.state.errors).toContainEqual(expect.objectContaining({ target: "width.max" }));
    expect(result.state.completion.canFinish).toBe(true);
  });

  test("items reuse failed dependency errors while ordinary unknown data remains optional", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: broken, kind: internal, type: int}
  - {id: derived, kind: internal, type: int}
  - {id: note, kind: parameter, type: string}
rules:
  - {target: broken, expr: '1 / 0'}
  - {target: derived, expr: 'broken + 1'}
pricing: {currency: EUR}
items:
  - {id: guard, when: 'derived > 0', article: '"x"', price: '1.0'}
  - {id: data, article: '"x"', price: '1.0', data: {failed: 'derived', unset: 'note'}}
  - {id: short, article: 'false && derived > 0 ? "a" : "b"', price: '1.0', data: {unset: 'note'}}
`);
    const result = evaluate(model, {});
    expect(result.positions.map((position) => position.status)).toEqual(["error", "error", "ok"]);
    expect(result.positions[1]?.data).toEqual({ failed: null, unset: null });
    expect(result.positions[2]).toMatchObject({ article: "b", errorDerived: true, data: { unset: null } });
    expect(result.state.errors).toHaveLength(1);
    expect(result.state.completion.blockers).toEqual([expect.objectContaining({ kind: "error", ref: "broken" })]);
  });

  test("item origins follow value-node dependencies rather than all variable attributes", () => {
    const model = (withDefault: boolean) => loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: limit, kind: parameter, type: int}
  - {id: width, kind: parameter, type: int${withDefault ? ", default: 10" : ""}}
rules:
  - {target: width.max, expr: 'limit'}
pricing: {currency: EUR}
items:
  - {id: item, article: 'string(width)', price: '1.0'}
`);
    expect(evaluate(model(false), { limit: 20, width: 10 }).positions[0]?.origin).toEqual(["width"]);
    expect(evaluate(model(true), { limit: 20, width: 10 }).positions[0]?.origin).toEqual(["limit", "width"]);
  });

  test("preserves float inputs and defaults while rounding calculated values", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: amount, kind: parameter, type: float, precision: 1, default: 1.25}
  - {id: adjusted, kind: output, type: float, precision: 1}
rules:
  - {target: adjusted, expr: 'amount * 2.0'}
`);
    const withDefault = evaluate(model, {});
    expect(withDefault.state.variables.amount?.value).toBe(1.25);
    expect(withDefault.state.variables.adjusted?.value).toBe(2.5);

    const withInput = evaluate(model, { amount: 1.26 });
    expect(withInput.state.variables.amount?.value).toBe(1.26);
    expect(withInput.state.variables.adjusted?.value).toBe(2.5);
  });

  test("builds sections and returns the next open parameter", () => {
    const model = loadModel(desk);
    const result = evaluate(model, {});
    expect(buildSectionTree(model)[0]).toEqual(expect.objectContaining({
      id: "dimensions",
      variables: ["width", "depth", "area"],
    }));
    expect(nextOpenParameter(model, result)?.id).toBe("width");
  });

  test("orders mandatory blockers like next and emits only declared rule targets", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
sections:
  - {id: group, order: 1}
variables:
  - {id: inside, kind: parameter, type: int, mandatory: true, section: group}
  - {id: last, kind: parameter, type: int, mandatory: true}
  - {id: first, kind: parameter, type: choice, mandatory: true, order: 1, choices: [{id: red}]}
rules:
  - {target: last.max, expr: '10'}
`);
    const result = evaluate(model, {});
    expect(nextOpenParameter(model, result)?.id).toBe("first");
    expect(result.state.completion.blockers).toEqual([
      { kind: "open_mandatory", ref: "first" },
      { kind: "open_mandatory", ref: "last" },
      { kind: "open_mandatory", ref: "inside" },
    ]);
    expect(Object.keys(result.state.targets)).toEqual(["last.max"]);
    expect(result.state.variables.first?.choices?.[0]?.nameKey).toBe("first.choices.red");
  });

  test("builds a provisional desk result and a final result", () => {
    const model = loadModel(desk + `
pricing: {currency: EUR, pricePrecision: 2}
items:
  - id: desk
    article: 'isPremium ? "DSK-OAK" : "DSK-STD"'
    price: 'double(width) * pricePerCm'
`);
    const provisional = evaluate(model, {});
    expect(buildResult(model, provisional, "provisional").total).toBeNull();

    const finalEvaluation = evaluate(model, { material: "oak", width: 120 });
    expect(finalEvaluation.state.completion.canFinish).toBe(true);
    expect(buildResult(model, finalEvaluation, "final")).toEqual(expect.objectContaining({
      status: "final",
      currency: "EUR",
      total: 180,
    }));
  });

  test("rounds unit prices before exact multiplication and checks line exports", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: quantity, kind: parameter, type: int, default: 2}
pricing: {currency: EUR, pricePrecision: 2}
items:
  - {id: item, article: '"item"', quantity: 'quantity', price: '1.005'}
`);
    const ordinary = evaluate(model, {});
    expect(ordinary.positions[0]).toMatchObject({ unitPrice: 1.01, total: 2.02, status: "ok" });
    expect(buildResult(model, ordinary, "final").total).toBe(2.02);

    const unrepresentable = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: unused, kind: parameter, type: bool}
pricing: {currency: EUR, pricePrecision: 2}
items:
  - {id: item, article: '"item"', quantity: '9007199254740991', price: '0.01'}
`);
    const failed = evaluate(unrepresentable, {});
    expect(failed.positions[0]).toMatchObject({ status: "error", total: null });
    expect(failed.state.errors).toContainEqual(expect.objectContaining({ target: "position:item", field: "total" }));
    expect(failed.state.completion.canFinish).toBe(false);
  });

  test("checks the aggregate decimal round-trip without invalidating its positions", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: unused, kind: parameter, type: bool}
pricing: {currency: EUR, pricePrecision: 2}
items:
  - {id: large, article: '"large"', price: '90071992547409.9'}
  - {id: cent, article: '"cent"', price: '0.01'}
`);
    const result = evaluate(model, {});
    expect(result.positions.map((position) => position.status)).toEqual(["ok", "ok"]);
    expect(result.state.errors).toContainEqual(expect.objectContaining({ target: "result:total", field: "total" }));
    expect(buildResult(model, result, "provisional").total).toBeNull();
    expect(result.state.completion.canFinish).toBe(false);
  });

  test("does not report aggregate errors for unresolved item guards", () => {
    const model = (guard: string) => loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: enabled, kind: parameter, type: bool}
pricing: {currency: EUR, pricePrecision: 2}
items:
  - {id: large, article: '"large"', price: '90071992547409.9'}
  - {id: cent, article: '"cent"', price: '0.01'}
  - {id: credit, when: '${guard}', article: '"credit"', price: '-0.01'}
`);
    const unresolved = evaluate(model("enabled"), {});
    expect(unresolved.positions[2]?.status).toBe("undetermined");
    expect(unresolved.state.errors).toEqual([]);
    expect(buildResult(model("enabled"), unresolved, "provisional").total).toBeNull();
    const failed = evaluate(model("1 / 0 > 0"), {});
    expect(failed.positions[2]?.status).toBe("error");
    expect(failed.state.errors).toEqual([expect.objectContaining({ target: "position:credit", field: "when" })]);
  });

  test("checks the final aggregate after exact cancellation", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: unused, kind: parameter, type: bool}
pricing: {currency: EUR, pricePrecision: 2}
items:
  - {id: large, article: '"large"', price: '90071992547409.9'}
  - {id: cent, article: '"cent"', price: '0.01'}
  - {id: credit, article: '"credit"', price: '-0.01'}
`);
    const result = evaluate(model, {});
    expect(result.state.completion.canFinish).toBe(true);
    expect(buildResult(model, result, "final").total).toBe(90071992547409.9);
  });

  test("diffs state and result entities structurally", () => {
    const model = loadModel(desk + `
pricing: {currency: EUR, pricePrecision: 2}
items:
  - {id: desk, article: '"desk"', price: 'double(width)'}
`);
    const beforeEvaluation = evaluate(model, {});
    const afterEvaluation = evaluate(model, { material: "oak", width: 120 });
    const beforeState = beforeEvaluation.state;
    const afterState = afterEvaluation.state;

    const stateDiff = diffState(beforeState, afterState);
    expect(stateDiff.variables.map((change) => change.id)).toContain("width");
    expect(stateDiff.sections).toBeNull();
    expect(stateDiff.completion).not.toBeNull();

    const beforeResult = buildResult(model, beforeEvaluation, "provisional");
    const afterResult = buildResult(model, afterEvaluation, "final");
    const resultDiff = diffResult(beforeResult, afterResult);
    expect(resultDiff.items.map((change) => change.id)).toContain("desk");
    expect(resultDiff.currency).toBeNull();
  });

  test("exports safe integer item data and reports invalid values at their exact keys", () => {
    const model = loadModel(`
schemaVersion: 1
modelVersion: "1"
variables:
  - {id: unused, kind: parameter, type: bool}
pricing: {currency: EUR}
items:
  - id: item
    article: '"item"'
    price: '1.0'
    data:
      count: '42'
      bad.number: '9007199254740991 + 1'
      bad.text: {textKey: '42'}
`);
    const result = evaluate(model, {});
    expect(result.positions[0]?.data).toEqual({ count: 42, "bad.number": null, "bad.text": null });
    expect(result.state.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ target: "position:item", field: "data", dataKey: "bad.number" }),
      expect.objectContaining({ target: "position:item", field: "data", dataKey: "bad.text" }),
    ]));
    expect(result.state.completion.canFinish).toBe(false);
  });
});
