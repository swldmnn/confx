# confX Implementation Progress

## M1: minimum end-to-end path

Reached for models without tables: the desk model can be validated, started, configured, priced and finished through the JSON CLI. Refusals, conflicts, snapshots, version acceptance and finished-session locking are covered by tests.

Verified command flow:

```sh
pnpm build
node dist/cli/main.js validate tests/golden/core/desk/model.yaml
node dist/cli/main.js start tests/golden/core/desk/model.yaml --store /tmp/confx-store
node dist/cli/main.js set --session <id> material oak --store /tmp/confx-store
node dist/cli/main.js set --session <id> width 120 --store /tmp/confx-store
node dist/cli/main.js lines --session <id> --store /tmp/confx-store
node dist/cli/main.js finish --session <id> --store /tmp/confx-store
```

Verified desk result:

- `desk`: 180 EUR
- `oak_surcharge`: 36 EUR
- `total`: 216 EUR
- Finish: `finished: true`, completion has no blockers

## Implemented

| Area | State |
|---|---|
| WP 0 project setup and golden harness | Complete |
| WP 1 model schema, loader and hashing | Complete for M1 |
| WP 2 CEL environment and library gates | Complete |
| WP 3 dependency graph and variable evaluation | Complete for M1 |
| WP 4 constraints, taint and conflicts | Complete for M1 |
| WP 6 items, result formatting and completion blockers | Complete for M1 |
| WP 7 model validation | Complete for M1 models without tables |
| WP 5 translations/localization | Translation parsing and validation implemented; output localization open |
| WP 7a tables | Partial core schema and typed CEL support; end-to-end data flow open |
| WP 8 JSON-backed session foundation | Complete for M1 |
| WP 9 session commands | Start, set, reset, state, next, lines and finish; derive/diffs open |
| WP 10 thin JSON CLI | M1 commands complete |
| WP 11 model reference documentation | Partial: README overview exists; full field reference open |

### Working code

- Pure core model loading, partial validation and canonical hashes
- Static default type, constraint and choice-membership validation
- Rule target, reachability, CEL guard and dependency-cycle validation
- Rule and item expression result types, presence-map references and section-cycle validation
- Calculated multiple-choice rules accept CEL's polymorphic empty-list type
- Rule IDs count both explicit and generated rules consistently
- Static choice literals, integer bounds and constant-internal precision checks
- Signed 64-bit CEL integer literals are validated, including the minimum-value exception
- Double arithmetic and conversions reject non-finite intermediate results and division by zero
- Evaluator major version is 2; older unfinished sessions require one-time `force` acceptance
- Guarded assignment, unreachable internal default and unused-internal warnings
- Translation YAML errors identify the locale; validation diagnostics are deterministically ordered
- Malformed translation contents are collected across locales rather than stopping at the first
- Empty YAML nodes and non-integer schema versions produce typed validation diagnostics
- YAML integer safety checks distinguish integer scalars from finite large floats
- YAML core tags preserve scalar types while custom tags remain invalid
- Declared translation content and required/unused translation ids are validated per locale
- CEL environment, strict helpers and typed table support
- Target graph, rule selection, effective values and sections
- Effective-availability and default-validation graph edges apply only to parameters
- Invalid CEL cannot silently produce an empty dependency list
- State exposes declared rule targets and question-ordered mandatory blockers
- Empty calculated multiple choices are absent from effective values and the CEL presence map
- Optional choice state fields are omitted when not applicable, including in core responses
- Conflicts, errors and warning arrays are ordered before blocker indexes are assigned
- Non-boolean rule guards produce evaluation errors; selected expression errors retain rule provenance
- Float precision rounds calculated values without altering inputs or defaults
- Parameter availability, bounds, pattern and choice conflicts; default rejection for static choices and bounds
- Inconsistent effective bounds are reported without hiding or blaming user input
- Conflict provenance and target-level static taint propagation
- Item origins follow effective-value graph dependencies
- Static error-derived flags and graph-based relevance for variable-target errors
- Failed value causes propagate through unknowns to item outcomes without duplicate diagnostics
- Calculated values and item data reject invalid types and unsafe integers
- Conditional item outcomes and checked minor-unit price, line and total exports
- Unresolved or failed item guards prevent partial-result aggregate arithmetic
- Flushed JSON session writes via unique temporary-file rename
- Session files use the specified store directory layout, with legacy session reads retained
- JSON-store session IDs cannot escape the configured directory
- Injectable session store, model source, clock and session ID
- Desk session golden covers refusal, conflict, reset, successful pricing and finished-session locking
- Executable CLI desk test covers validation, refusal, conflict, reset, final pricing and locking
- Core constraints golden exercises defaults, conflicts, failed dependencies, short-circuiting and item results
- Core and session golden outputs are checked against the public runtime schemas
- Start, set, reset, state, next, lines and finish session APIs
- Next-open queries support optional parameters, including from finished snapshots, via the API and CLI
- Constant internal start overrides and empty multiple-choice reset; evaluate mutations before saving
- Invalid input details distinguish type, non-finite, unsafe and duplicate values and remain JSON-safe
- Reset distinguishes unknown IDs from existing non-parameter variables
- Session start rejects model errors detected by the current validator
- Unfinished sessions reload models, check input compatibility and accept model/engine changes with `force`
- Incompatible input diagnostics are sorted by variable id without changing the session
- Model-change acceptance preserves parameter choice conflicts and rejects invalid internal overrides
- Text and engine-version observations are persisted once; finished reads use snapshots
- Finish stores a self-contained model, inputs, metadata, state and result snapshot
- Explicit model source switches are checked and audited
- Validate, start, set, reset, state, next, lines and finish CLI commands
- CLI parses typed values and tests validation, refusal, lock and usage exit codes
- CLI tests cover one-time forced model acceptance and retained conflicts
- CLI accepts option-like string values after the `--` terminator
- CLI exposes general and command-specific help and a `pnpm run conf` shortcut
- Unsupported locale options are rejected instead of silently returning untranslated data
- User-facing examples describe the available locale-free APIs and CLI commands
- Model-file validation returns diagnostics for parsing, schema and semantic failures
- Golden suites use the shared `<filename>.json`/`when.steps`/`thenExpect` format
- Suite and golden filenames use `<filename>.json` and `<filename>.golden.json`
- Harness outcome fields use `operation`; failed steps retain stack-bearing error payloads
- Core and session suites support golden-file expectations and generic model/fixture resolution
- Inline partial expectations and external model-suite CLI execution are implemented
- Project scripts provide `test:model` and `test:models` entry points

## Open and deferred work

- [ ] Complete table data loading and validation, session data pinning/refresh, and CLI data options. Core model declarations and typed CEL table bindings exist, but table-backed models are not yet end-to-end.
- [ ] Implement localized output and locale fallback behavior. Translation file parsing and validation exist.
- [ ] Implement session derivation and state/result diffs.
- [ ] Complete the model reference documentation.
- [ ] Broaden golden coverage as deferred behavior is implemented.

## Work breakdown

This work breakdown was moved from [CORE_SPEC.md](CORE_SPEC.md) to keep implementation planning separate from normative requirements. Statuses below describe the current code, not the original proposed sequence.

0. **Project setup, contracts and golden harness — complete.** Shared suite format, operation registry support, generic model resolution, golden-file and inline partial expectations, and external model-suite CLI execution are implemented.
1. **Model schema, loader and hashing — complete for M1.** Core model schemas, restricted YAML parsing, supplied translation contents and canonical hashes are implemented. Table-data file loading remains open.
2. **Expression engine — complete.** CEL integration, helpers, numeric checks, unknown/error handling and typed table row bindings are implemented and verified.
3. **Dependency graph and variable evaluation — complete for M1.** Dependency analysis, selection, effective values, sections and next-open-parameter behavior are implemented.
4. **Constraints, conflicts, taint and errors — complete for M1.** Constraint evaluation, conflict provenance, taint and relevant-error behavior are implemented.
5. **Translations and localization — partial.** Translation parsing and validation are implemented; localized output and fallback behavior remain open.
6. **Items, results and completion — complete for M1.** Conditional items, checked pricing and completion blockers are implemented.
7. **Model validation — complete for M1 models without tables.** Model parsing, schema and semantic diagnostics are implemented; table data validation is open.
7a. **Tables — partial.** Model declarations, typed CEL maps and `choicesFrom` support exist. Data loading/validation, session pinning and refresh, data-change tracking and CLI data options remain open.
8. **Session foundations — complete for M1.** JSON persistence, injected store/model source/clock/id generator, snapshots, version checks and source-change handling are implemented.
9. **Session API and diffs — partial.** Start, set, reset, state, next, lines and finish are implemented. Derivation and state/result diffs remain open.
10. **CLI — complete for M1.** The implemented session commands, validation, JSON output and exit-code behavior are covered by CLI tests.
11. **Documentation — partial.** The README introduces the model and links to examples; a complete model reference, including the model-field matrices, remains open.
12. **Later enhancements — deferred.** Decimal support, multi-rule combining, dynamic taint, content-addressed table data and session locking are outside the current milestone.

M1 is reached for models without tables: the desk model can be validated, started, configured, priced and finished through the JSON CLI. Tables end-to-end, localization, session derivation and diffs remain beyond M1.

## Validation

After each implementation milestone:

```sh
pnpm check
```

Run the suite for the current test count and validation status.
