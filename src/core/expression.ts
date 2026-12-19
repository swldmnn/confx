import { Environment, EvaluationError } from "@marcbachmann/cel-js";
import type { Model, Table, Variable } from "./model.js";

export const INT_MIN = -(1n << 63n);
export const INT_MAX = (1n << 63n) - 1n;

export type ExpressionOutcome =
  | { status: "success"; value: unknown }
  | { status: "unknown"; missingVariable?: string }
  | { status: "error"; error: EvaluationError };

export function celTypeForVariable(variable: Variable): string {
  if (variable.type === "int") return "int";
  if (variable.type === "float") return "double";
  if (variable.type === "bool") return "bool";
  if (variable.type === "choice") return variable.multiple ? "list<string>" : "string";
  return "string";
}

export function roundHalfAwayFromZero(value: number, n: bigint | number): number {
  const precision = typeof n === "bigint" ? Number(n) : n;
  if (!Number.isInteger(precision) || precision < 0 || precision > 12) {
    throw new EvaluationError({ message: "round precision must be an integer from 0 to 12", code: "numeric_overflow" });
  }
  if (!Number.isFinite(value)) {
    throw new EvaluationError({ message: "round requires a finite double", code: "numeric_overflow" });
  }
  if (Object.is(value, -0)) return 0;

  const expanded = expandDecimal(value);
  const sign = expanded.startsWith("-") ? "-" : "";
  const unsigned = expanded.replace(/^[+-]/, "");
  const [integerPart = "0", fractionPart = ""] = unsigned.split(".");
  if (precision >= fractionPart.length) {
    if (precision === 0) return sign === "-" ? -Number(integerPart) : Number(integerPart);
    const fraction = fractionPart.padEnd(precision, "0");
    return Number(`${sign}${integerPart}.${fraction}`);
  }

  const kept = fractionPart.slice(0, precision);
  const discarded = fractionPart[precision];
  let integer = integerPart;
  let keptFraction = kept;
  if (discarded !== undefined && discarded >= "5") {
    if (precision === 0) {
      integer = incrementDecimalInteger(integer);
    } else {
      const incremented = incrementDecimalFraction(keptFraction);
      keptFraction = incremented.fraction;
      if (incremented.carry) integer = incrementDecimalInteger(integer);
    }
  }

  const resultText = precision === 0
    ? `${sign}${integer}`
    : `${sign}${integer}.${keptFraction}`;
  const result = Number(resultText);
  return Object.is(result, -0) ? 0 : result;
}

function expandDecimal(value: number): string {
  const text = value.toString();
  const sign = text.startsWith("-") ? "-" : "";
  const unsigned = text.replace(/^[+-]/, "");
  const exponentIndex = unsigned.search(/[eE]/);
  const exponent = exponentIndex >= 0 ? Number(unsigned.slice(exponentIndex + 1)) : 0;
  const mantissa = exponentIndex >= 0 ? unsigned.slice(0, exponentIndex) : unsigned;
  const dotIndex = mantissa.indexOf(".");
  const digits = mantissa.replace(".", "");
  const decimalPosition = (dotIndex >= 0 ? dotIndex : mantissa.length) + exponent;

  let plain: string;
  if (decimalPosition <= 0) {
    plain = `0.${"0".repeat(-decimalPosition)}${digits}`;
  } else if (decimalPosition >= digits.length) {
    plain = `${digits}${"0".repeat(decimalPosition - digits.length)}`;
  } else {
    plain = `${digits.slice(0, decimalPosition)}.${digits.slice(decimalPosition)}`;
  }
  return `${sign}${plain}`;
}

function incrementDecimalInteger(value: string): string {
  const digits = value.split("");
  let carry = 1;
  for (let index = digits.length - 1; index >= 0 && carry === 1; index--) {
    const next = (digits[index]?.charCodeAt(0) ?? 48) - 48 + carry;
    digits[index] = String(next % 10);
    carry = next >= 10 ? 1 : 0;
  }
  if (carry === 1) digits.unshift("1");
  return digits.join("");
}

function incrementDecimalFraction(value: string): { fraction: string; carry: boolean } {
  const digits = value.padEnd(value.length, "0").split("");
  let carry = 1;
  for (let index = digits.length - 1; index >= 0 && carry === 1; index--) {
    const next = (digits[index]?.charCodeAt(0) ?? 48) - 48 + carry;
    digits[index] = String(next % 10);
    carry = next >= 10 ? 1 : 0;
  }
  return { fraction: digits.join(""), carry: carry === 1 };
}

export function tableRowTypeName(tableId: string): string {
  return `${tableId}_Row`;
}

const tableRowClasses = new WeakMap<Table, new (row: Record<string, unknown>) => Record<string, unknown>>();

export function tableRowClass(table: Table): new (row: Record<string, unknown>) => Record<string, unknown> {
  const existing = tableRowClasses.get(table);
  if (existing) return existing;
  class TableRow {
    constructor(row: Record<string, unknown>) {
      Object.assign(this, row);
    }
  }
  const ctor = TableRow as unknown as new (row: Record<string, unknown>) => Record<string, unknown>;
  tableRowClasses.set(table, ctor);
  return ctor;
}

export class ExpressionEnvironment {
  readonly environment: Environment;

  constructor(model: Model) {
    let environment = new Environment()
      .registerVariable("set", "map")
      .registerFunction("min(int, int): int", (a: bigint, b: bigint) => (a < b ? a : b))
      .registerFunction("min(double, double): double", (a: number, b: number) => Math.min(a, b))
      .registerFunction("max(int, int): int", (a: bigint, b: bigint) => (a > b ? a : b))
      .registerFunction("max(double, double): double", (a: number, b: number) => Math.max(a, b))
      .registerFunction("abs(int): int", (value: bigint) => {
        if (value === INT_MIN) {
          throw new EvaluationError({ message: "numeric overflow", code: "numeric_overflow" });
        }
        return value < 0n ? -value : value;
      })
      .registerFunction("abs(double): double", (value: number) => {
        if (!Number.isFinite(value)) {
          throw new EvaluationError({ message: "abs requires a finite double", code: "numeric_overflow" });
        }
        return Math.abs(value);
      })
      .registerFunction("round(double, int): double", (value: number, precision: bigint) =>
        roundHalfAwayFromZero(value, precision),
      );

    for (const variable of model.variables) {
      environment = environment.registerVariable(variable.id, celTypeForVariable(variable));
    }

    for (const table of model.tables ?? []) {
      const fields: Record<string, "int" | "double" | "string" | "bool"> = {};
      for (const column of table.columns) {
        fields[column.id] = column.type === "float" ? "double"
          : column.type === "int" ? "int"
            : column.type === "bool" ? "bool"
              : "string";
      }

      const TableRow = tableRowClass(table);
      const typeName = tableRowTypeName(table.id);
      environment = environment.registerType(typeName, { ctor: TableRow, fields });
      environment = environment.registerVariable(table.id, `map<string, ${typeName}>`);

      for (const variable of model.variables) {
        if (variable.choicesFrom?.table === table.id) {
          environment = environment.registerVariable("row", typeName);
          break;
        }
      }
    }

    this.environment = environment;
  }

  check(expression: string) {
    return this.environment.check(expression);
  }

  evaluate(expression: string, context: Record<string, unknown> = {}): ExpressionOutcome {
    let result: unknown;
    try {
      result = this.environment.evaluate(expression, context);
    } catch (error) {
      if (error instanceof EvaluationError) {
        if (error.code === "unknown_variable") {
          const missingVariable = /^Unknown variable: ([A-Za-z][A-Za-z0-9_]*)(?:\n|$)/.exec(error.message)?.[1];
          return missingVariable ? { status: "unknown", missingVariable } : { status: "unknown" };
        }
        if (error.code === "no_such_key") return { status: "unknown" };
        return { status: "error", error };
      }
      return {
        status: "error",
        error: new EvaluationError({ message: error instanceof Error ? error.message : "Expression evaluation failed", code: "evaluation_error" }),
      };
    }

    if (typeof result === "number" && !Number.isFinite(result)) {
      return {
        status: "error",
        error: new EvaluationError({ message: "Expression produced a non-finite double", code: "numeric_overflow" }),
      };
    }
    return { status: "success", value: result };
  }
}

export function createExpressionEnvironment(model: Model): ExpressionEnvironment {
  return new ExpressionEnvironment(model);
}

export function toCelValue(variable: Variable, value: unknown): unknown {
  if (variable.type === "int" && typeof value === "number") return BigInt(value);
  if (variable.type === "choice" && variable.multiple && Array.isArray(value)) return value;
  return value;
}

export function celContext(model: Model, values: Record<string, unknown>): Record<string, unknown> {
  const context: Record<string, unknown> = {};
  for (const variable of model.variables) {
    if (Object.prototype.hasOwnProperty.call(values, variable.id)) {
      context[variable.id] = toCelValue(variable, values[variable.id]);
    }
  }
  return context;
}

export function tableContext(tables: readonly Table[], data: Record<string, unknown[]>): Record<string, unknown> {
  const context: Record<string, unknown> = {};
  for (const table of tables) {
    const rows = data[table.id] ?? [];
    const rowClass = tableRowClass(table);
    const map = new Map<string, InstanceType<typeof rowClass>>();
    for (const rowValue of rows) {
      if (rowValue === null || typeof rowValue !== "object" || Array.isArray(rowValue)) continue;
      const row = rowValue as Record<string, unknown>;
      const key = row[table.key];
      if (typeof key !== "string") continue;
      const converted: Record<string, unknown> = {};
      converted[table.key] = key;
      for (const column of table.columns) {
        converted[column.id] = column.type === "int" && typeof row[column.id] === "number"
          ? BigInt(row[column.id] as number)
          : row[column.id];
      }
      map.set(key, new rowClass(converted));
    }
    context[table.id] = map;
  }
  return context;
}
