import { parseDocument, visit } from "yaml";
import { ConfxError } from "../core/index.js";

export function parseTableData(text: string, tableId: string): unknown[] {
  const document = parseDocument(text, { uniqueKeys: true });
  if (document.errors.length > 0 || document.warnings.length > 0) {
    throw new ConfxError("data_invalid", "Invalid table data", {
      issues: [{ table: tableId, row: null, key: null, column: null, reason: "not_a_list" }],
    });
  }
  let aliased = false;
  visit(document.contents, {
    Alias() {
      aliased = true;
    },
  });
  if (aliased) {
    throw new ConfxError("data_invalid", "Invalid table data", {
      issues: [{ table: tableId, row: null, key: null, column: null, reason: "not_a_list" }],
    });
  }
  const value = document.toJS();
  if (!Array.isArray(value)) {
    throw new ConfxError("data_invalid", "Invalid table data", {
      issues: [{ table: tableId, row: null, key: null, column: null, reason: "not_a_list" }],
    });
  }
  return value;
}
