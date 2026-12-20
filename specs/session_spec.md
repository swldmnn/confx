# confX: Session Layer Specification

This document covers the **session layer** of confX. For core concepts, model specification, and evaluation semantics, see [core_spec.md](core_spec.md). For CLI-specific details, see [cli_spec.md](cli_spec.md).

## Session Fundamentals

### Architecture (from Core)
The **session layer** is the second of three layers in confX:

1. **Core (pure, no I/O):** Pure functions like `loadModel`, `validateModel`, `evaluate`, `buildResult`, etc. See core_spec.md for details.
2. **Session layer:** Commands using a `SessionStore` (load/save/delete), a `ModelSource` (resolves a persisted `ModelReference`: a path-backed source reads model and translation files, an embedded source supplies its stored YAML contents without file I/O) and a `DataSource` (loads table rows; the default reads the tables' `source` files, applications inject their own). It generates session ids and timestamps, audits explicit source switches, and performs the `logicHash` / `engineVersion` checks.
3. **CLI:** Argument parsing, JSON on stdout (except help text), exit codes. A thin wrapper over the session layer.

**Key design rule:** all non-determinism (ids, `createdAt`, snapshot time) is injected or generated in the session layer, never in the core. The boundary is enforced by a lint rule that forbids Node imports (`fs`, `path`, `crypto`, ...) in the core folder.

### Session Concepts

A **session** is one configuration run against one model. Persisted state = model reference plus user-provided inputs only.

**Key design principle:** session state is derived. Only the inputs (a set of parameter and internal values) and the pinned table data are stored. The full state is recomputed by evaluating the model on every call. This keeps storage trivial and makes evaluation deterministic and testable: `evaluate` is a pure function of model, inputs and table data.

## Session State (3.9)

The normative session state schema is defined in core_spec.md section 3.9. This includes:
- `variables`: list of VariableState, each with value, attributes, conflicts, errors, warnings
- `targets`: rule evaluation results per target, with active rule id and status
- `sections`: section tree with variable containment
- `conflicts`: constraint violations, unavailable selections, out-of-range values
- `errors`: evaluation errors, missing data, invalid configuration
- `warnings`: non-fatal issues
- `completion`: canFinish flag and blockers list (why finishing is not yet allowed)
- `status`: provisional (unfinished) or final (finished)
- `modelChanged`, `engineChanged`, `textsChanged`: change flags

Finished sessions are locked: `set`, `reset`, and `finish` reject with `session_finished`.

## Session Management (Section 5 from core_spec.md)

### Session Persistence
Sessions are stored with a unique sessionId. Each session maintains:
- A model source reference (path-backed or embedded)
- Pinned table data with hash and version
- User inputs (parameter and constant internal values)
- Accepted changes (model, engine, text changes acknowledged with `--force`)
- Data refresh history (audit trail of data changes)
- Snapshots for finished sessions

### Model Source and Changes (5.1-5.3)

**ModelSource:**
- **Path-backed:** reads model YAML and translation files from disk
- **Embedded:** self-contained model source with no file dependencies; created via derivation with `--embedded`

**Accepted changes:**
When loading an unfinished session, the engine checks:
- `logicHash`: if model logic changed (non-text content), require `--force` to accept; persistent flag `acceptedChanges.modelHash`
- `engineVersion`: if major version changed, require `--force` to accept; persistent flag `acceptedChanges.engineMajor`
- Text changes (minors/patches/warnings): observed once per baseline and not replayed on later reads without changes

Explicit source switches (via `--model <path>` on an embedded source, or switching from path-backed to embedded) are always audited in `sourceChanges`, even if the content is identical.

**Incompatible inputs (5.3):**
If stored inputs cannot be evaluated against the target model:
- Missing variables, kind changes (parameter ↔ calculated-internal), type/multiplicity changes: reject with `incompatible_inputs` and per-input reasons
- Keep the session unchanged; calling code must handle recovery (e.g., derive a new session with explicit values)
- Derivation explicitly drops incompatible copied inputs without blocking; compatible parameter constraint violations remain conflicts

### Derivation (5.3)
`deriveSession` creates a new unfinished session from an existing one's inputs:
- Accepts `initialValues` map, validated as new target-model inputs
- Precedence: explicit values > copied source inputs > carried parameter defaults > target defaults
- Returns `droppedInputs` (incompatible copied inputs) and a diff against the baseline
- If baseline evaluation fails with incompatible_inputs, returns diff null and `baselineUnavailable` diagnostic
- Never modifies the source session
- Can carry data via `keepData` or load fresh with explicit `dataFiles` overrides

### Table Data Management (3.12, 5.1-5.3)
Tables are reference data: declared in the model, supplied from outside (file `source` or injected `DataSource`).
- Rows are validated strictly and pinned per session with `dataHash` and `dataVersion`
- Refresh audited in `dataChanges` when `--refresh-data` is used
- Embedded in snapshots; loaded fresh on derive unless `--keep-data`
- Expressions access tables as CEL maps; missing keys are `unknown`
- `choicesFrom` builds parameter choices from filtered rows; filtered rows stay listed as unavailable so stock changes surface as conflicts

## Session API (6.2)

All return values are the data member of `SessionResponse<T>`, accompanied by command-level notices (see core_spec.md 3.10). The core API (functions like `evaluate`, `buildResult`, etc.) is not wrapped by the session layer.

### Type Definitions

```ts
type DataFiles = Record<Id, string>;   // table id -> data file path, per-call override, not persisted
interface SessionOptions { 
  modelPath?: string; 
  force?: boolean; 
  refreshData?: boolean; 
  dataFiles?: DataFiles;   // only together with refreshData
}
interface StartOptions { 
  initialValues?: Record<Id, Value>; 
  dataFiles?: DataFiles;
}
interface ValidateOptions { 
  dataFiles?: DataFiles;
}
interface ReadOptions extends SessionOptions { 
  locale?: string;
}
interface NextOptions extends SessionOptions { 
  includeOptional?: boolean;
}
interface DeriveOptions {
  modelPath?: string; 
  useEmbeddedModel?: boolean; 
  carryDefaults?: boolean;
  initialValues?: Record<Id, Value>; 
  keepData?: boolean; 
  force?: boolean;
  dataFiles?: DataFiles;   // not together with keepData
}
```

**Rules:**
- Supplying `dataFiles` without `refreshData` on an existing-session command, or together with `keepData` on derive, is an `invalid_argument`
- Options default to empty object, false for boolean options, and locale-free output if locale is omitted
- For ordinary existing-session commands `modelPath` explicitly changes an unfinished source (see 5); for derive it selects only the target and never re-points the source
- Finished reads always use snapshots; reject `modelPath`/`force`/`refreshData` on finished reads as `invalid_argument`
- Set/reset/finish on a finished session always reject with `session_finished`
- Locale as a positional string is not part of this API

### Commands

| Command | Behaviour |
|---|---|
| `startSession(modelPath, options?: StartOptions)` | Creates a new session. Allowed initial values: parameters and constant internals. Outputs and calculated internals are rejected. Loads (using `dataFiles` overrides), validates and pins table data. Returns sessionId and state. |
| `setParameter(sessionId, id, value, options?: SessionOptions)` | Sets a parameter value, re-evaluates, returns the new state. |
| `resetParameter(sessionId, id, options?: SessionOptions)` | Removes a parameter's input value and input definition; returns the new state. |
| `getState(sessionId, options?: ReadOptions)` | Returns the full `SessionState`: variables, targets, sections, conflicts, errors, warnings, `completion` (canFinish plus blockers), session `status`, and change flags (`modelChanged`/`engineChanged`/`textsChanged`). Localized if `options.locale` is given. |
| `getOrderLines(sessionId, options?: ReadOptions)` | Returns the result format (see core_spec.md 3.8): items with article, quantity, unit price, data, and the total. Does not change inputs; allowed on unfinished sessions (`status: provisional`), with observed-metadata saves. Finished sessions are served from the snapshot and localized on request. |
| `getNextOpenParameter(sessionId, options?: NextOptions)` | An **open** parameter is available, has no value (`status: unset`, a usable default counts as a value) and is mandatory, or optional if `includeOptional` is true (default false). A parameter with a value is never open, even if in conflict. Returns the full VariableState (including id, multiple, effective range/choices), or null if none are open. |
| `finishSession(sessionId, options?: SessionOptions)` | Succeeds only when `completion.canFinish` is true: all mandatory available parameters are set, no conflicts or relevant errors, all listed items are `ok`, and result arithmetic succeeded. False-guard items are omitted and do not block finishing. Returns `finished: true` with state/result on success, otherwise `finished: false` with state and exact blockers. |
| `deriveSession(sessionId, options?: DeriveOptions)` | Creates a new unfinished session from an existing one's inputs, against the current or embedded model. Explicit `initialValues` replace copied inputs and are validated as new target-model inputs. Returns new sessionId, state, droppedInputs and a diff against the snapshot/fresh baseline; if any `incompatible_inputs` reason prevents unfinished baseline, returns diff null plus `baselineUnavailable` identifying those inputs. Never modifies the source session. |
| `validateModelFile(modelPath, options?: ValidateOptions)` | Session-layer wrapper for model validation: reads via ModelSource, collecting parse/schema diagnostics and semantic checks. Table data is checked only for tables listed in `dataFiles` (or all if `DataSource` was injected); invalid data throws `data_invalid` with its issues and is never reported as a model diagnostic. Returns `ValidationData` with valid flag and diagnostics, not a bare list. |

**Rules:**
- Constant internals can be overridden only at `start` or `derive`; calculated internals cannot be overridden
- `set` and `reset` apply to parameters only

## Session Outputs

### SessionResponse and Notices

All session commands return:
```ts
{
  data: T,              // command-specific result
  notices: Notice[]     // structured notices (3.10)
}
```

Notice kinds and structures are defined in core_spec.md section 3.10.

### Validation Diagnostics

Model validation returns `ValidationData`:
```ts
{
  valid: boolean,
  diagnostics: Diagnostic[]  // parse/schema/semantic issues
}
```

Diagnostic codes and scopes are normative as defined in core_spec.md 3.10-3.11.

## Packaging and Delivery

The session layer (plus CLI) is delivered as:
- **Package:** one ESM-only npm package
- **TypeScript:** NodeNext module/moduleResolution settings
- **Exports:** explicit `confx` (sessions + commands) entry point plus `confx/core` for the pure core
- **Bin:** CLI binary
- **Runtime:** Node.js >=24
- **Declarations:** explicit `.d.ts` files for `confx/core` and `confx`

The core remains Node-import-free for browser bundler compatibility.
