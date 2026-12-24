# confX: CLI Specification

This document covers the **CLI component** of confX. For system context, see [architecture.md](architecture.md); for evaluation semantics, see [core_spec.md](core_spec.md); for session API details, see [session_spec.md](session_spec.md).

## Architecture

The CLI is a local exposure component. It handles arguments, local paths, JSON
output and exit codes and invokes the session layer directly; it does not call
the REST API or require a running server. The proposed REST API is a separate
exposure component that will reuse the session layer for both web UIs.

The CLI's local file paths are not a precedent for accepting paths from HTTP
clients. V1 does not support concurrent CLI and backend access to one session
store. Stop the backend before operating on its store with the CLI; the JSON
store does not prevent cross-process lost updates.

## Commands

The CLI exposes these session operations:
- `start`, `set`, `reset`, `state`, `lines`, `next`, `finish`, `derive`, `validate`

These map respectively to `startSession`, `setParameter`, `resetParameter`,
`getState`, `getOrderLines`, `getNextOpenParameter`, `finishSession`,
`deriveSession` and `validateModelFile`.

## Global Options

### Session and Store

- **`--session <id>`:** Select the session to operate on
- **`--store <dir>`:** Select the session store directory. Precedence (highest to lowest):
  1. `--store <dir>` flag
  2. `CONFX_STORE` environment variable
  3. `./.confx/` (default)

## Command-Specific Options

### Model Location Options

**On `start`:** Takes the model path as a positional argument and stores an absolute path-backed `modelSource`.

**On `derive`:**
- **`--model <path>`:** Evaluate against a different model (selects target only, never re-points source)
- **`--embedded`:** Copy the snapshot model and translations into a self-contained embedded source
- **`--carry-defaults`:** Carry parameter defaults from source to derived session (see session_spec.md 5.3)
- **Constraint:** `--model` and `--embedded` are mutually exclusive

**On any existing-session command (except on finished sessions):**
- **`--model <path>`:** Re-point a moved model file or explicitly switch an embedded source to a file-backed source; successful source changes are audited

### Force Acceptance

**`--force`:** Applies to commands that load unfinished sessions (see session_spec.md 5.1).

**Behavior:**
- Normally it accepts the model or engine change once and records it in the session (`acceptedChanges`), so later commands need no force
- For derive, target-model differences never need force, but unfinished-source baseline evaluation may need it
- For derive, force permits unfinished-source baseline evaluation only and never modifies the source session
- Any `incompatible_inputs` reason uses diff null plus `baselineUnavailable` instead, including constant-internal `invalid_choice`
- Unrelated source/model checks remain in force

**Finished sessions:** Reject `modelPath`/`force`/`refreshData` on finished reads as `invalid_argument`.

### Data Management

**`--data <table>=<file>` (repeatable):** 
- Override table data for `start`, `derive`, `validate` and commands using `--refresh-data`
- Read a table from a file instead of its declared `source`
- Overrides are not persisted in the session
- Without a declared source or override, loading fails with `data_source_error`

**`--refresh-data`:**
- Reloads pinned data on any command that loads an unfinished session
- Can only be used together with `--data` overrides if both are specified

**`--keep-data` (derive only):**
- Copy the source session's data instead of loading fresh data
- Cannot be used together with `--data`

### Initial Values

**`start` and `derive`:**
- **`--initial-values '<JSON object>'`:** Set initial parameter and constant internal values
- Format: JSON object, e.g., `'{"width":120,"pricePerCm":1.8}'`
- JSON preserves strings, booleans, numbers and multiple-choice arrays without comma-list escaping
- Rules:
  - Malformed JSON, non-object top-level value, or invalid input is a usage/wrong-value error (exit code 1)
  - JSON `null` values are invalid, not reset markers
  - For derivation, precedence: explicit values > copied source inputs > carried defaults > target defaults
  - Explicit replacements supersede copied values without a dropped-input diagnostic

### Value Parsing

**`set <id> <value>`:**
- Parsed by the variable's declared type from the model
- Supported types: `int`, `float`, `bool`, `string`, `choice`, multiple choices (comma-separated list)
- Parse failure is a usage error (exit code 1)

## Output Format

### Successful Responses

Command responses are JSON on stdout:
```json
{
  "data": { /* command-specific result */ },
  "notices": [ /* structured notices */ ]
}
```

**Special cases:**
- Finish refusal: `{data: {finished: false, state, blockers}, notices}` with exit code 4
- Model validation diagnostics: `{data: {valid: boolean, diagnostics: [...]}, notices}`; exit code 2 when validation has errors, otherwise 0

### Error Responses

Exceptions use the error envelope:
```json
{
  "error": {
    "code": "error_code",
    "message": "Human-readable message",
    "details": "Optional details"
  }
}
```

**Rules:**
- Omit `details` when absent
- Never include stack traces
- Exit code determined by error code (see Exit Codes section)

### Human-Readable Output

- Diagnostics and usage messages go to stderr (except help text)
- No pretty-print mode (users can pipe to `jq`)

### Help

- **`--help`:** Print human-readable usage on stdout and exit 0
- **`<command> --help`:** Print command-specific usage on stdout and exit 0

## Exit Codes

| Code | Meaning |
|---|---|
| 0 | Success. Conflicts are state, not errors — a state with conflicts exits with 0. |
| 1 | Usage error or unexpected error (including unknown variable ids and wrong values: wrong type, duplicate multiple-choice ids, integers outside the safe range) |
| 2 | Model invalid, unsupported `schemaVersion`, or invalid table data (`data_invalid`). For `validate`: at least one **error** (warnings alone exit 0, and are listed in the JSON output) |
| 3 | Session, model or data file not found or data source failure (`data_source_error`); `logicHash` / engine-major mismatch (needs `--force`); or `incompatible_inputs` after a model change (cannot be overridden with `--force`; derive a new session instead) |
| 4 | `finish` refused (open mandatory parameters, conflicts, errors or unresolved listed items) |
| 5 | Session is finished and locked (`set`, `reset`, `finish` rejected) |

## Command Examples

### Starting a Session

```bash
confx start ./models/desk/desk.yaml --initial-values '{"material":"oak","width":100}'
```

### Setting and Resetting Parameters

```bash
confx set --session my-session width 150
confx reset --session my-session depth
```

### Retrieving State and Results

```bash
confx state --session my-session
confx lines --session my-session --locale en
```

### Finding Next Open Parameter

```bash
confx next --session my-session --include-optional
```

### Finishing and Deriving

```bash
confx finish --session my-session
confx derive --session my-session --embedded --carry-defaults
```

### Validating a Model

```bash
confx validate ./models/desk/desk.yaml
```

## Special Behaviors

### Model Changes
- Text changes are observed once per baseline; no replay on later unchanged reads
- Minor/patch version warnings are non-blocking
- Major version changes require `--force` on first load

### Conflicts Are State
- Conflicts (constraint violations, unavailable selections, out-of-range values) are part of the session state, not errors
- A state with conflicts exits with code 0 (success)
- Finish refusal due to conflicts exits with code 4

### Finished Sessions
- Once a session is finished, it is locked
- `set`, `reset`, and `finish` commands reject with exit code 5
- Reads (`state`, `lines`, `next`) are allowed and served from the snapshot
- Localization is applied on-demand for finished sessions without changing the persistent snapshot

## Implementation Rules

- Argument parsing is explicit and strict
- JSON is used for all data interchange, except help text (human-readable)
- No environment variable expansion or shell interpretation
- All paths are treated as literal strings
