import { describe, expect, test } from "vitest";
import { buildResult, buildSectionTree, compileDependencyGraph, evaluate, loadModel, nextOpenParameter } from "../src/core/index.js";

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

    const result = evaluate(model, {});
    expect(result.state.variables.depth?.value).toBe(60);
    expect(result.state.variables.depth?.source).toBe("default");
    expect(result.state.variables.depth?.status).toBe("known");
    expect(result.state.variables.area?.status).toBe("unknown");
    expect(result.state.targets["width.max"]?.status).toBe("undecided");
    expect(result.state.completion.canFinish).toBe(false);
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

  test("evaluates calculated and constant internals", () => {
    const model = loadModel(desk);
    const result = evaluate(model, { material: "oak", width: 120 });
    expect(result.state.variables.isPremium?.value).toBe(true);
    expect(result.state.variables.isPremium?.source).toBe("rule");
    expect(result.state.variables.pricePerCm?.value).toBe(1.5);
    expect(result.state.variables.pricePerCm?.source).toBe("constant");
    expect(result.state.variables.area?.value).toBe(0.72);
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
});
