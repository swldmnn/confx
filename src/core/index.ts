// Pure core entry point (`confx/core`). Must stay free of Node imports (specs/CORE_SPEC.md 6.1).
export * from "./contracts/index.js";
export { ConfxError, isConfxError } from "./errors.js";
export { engineVersion, SUPPORTED_SCHEMA_VERSIONS } from "./version.js";
export {
  Choice, ChoicesFrom, Id as ModelId, Item, Model, Pricing, Rule, Section, Table, TableColumn, Variable,
  getTranslationContents, loadModel, validateModel, localize, localizeModelMetadata, hashModel, hashTableData, validateTableData,
} from "./model.js";
export type {
  Choice as ChoiceModel, ChoicesFrom as ChoicesFromModel, Item as ItemModel, Model as ModelDocument,
  Pricing as PricingModel, Rule as RuleModel, Section as SectionModel, Table as TableModel,
  TableColumn as TableColumnModel, Variable as VariableModel, LocalizedState, LocalizedResult,
} from "./model.js";
export {
  ExpressionEnvironment, INT_MIN, INT_MAX, celContext, celTypeForVariable, createExpressionEnvironment,
  roundHalfAwayFromZero, tableContext, tableRowClass, tableRowTypeName, toCelValue,
} from "./expression.js";
export type { ExpressionOutcome } from "./expression.js";
export {
  buildResult, buildSectionTree, compileDependencyGraph, evaluate, expressionReferences, generatedRuleId,
  nextOpenParameter, diffState, diffResult,
} from "./evaluation.js";
export type { DependencyGraph, Evaluation } from "./evaluation.js";
