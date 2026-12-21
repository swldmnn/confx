# confX: REST API Specification

**Status: draft; not implemented.** Routes and HTTP status mappings below are
proposals, not an existing API or a finalized compatibility contract. The
session semantics and payloads are defined by [session_spec.md](session_spec.md)
and [core_spec.md](core_spec.md), especially sections 3.9-3.12. See
[architecture.md](architecture.md) for the application boundary.

## Responsibilities

The Node.js backend exposes model discovery and session operations to both the
React frontend and the vanilla JavaScript development UI. The REST component
validates HTTP requests, authenticates and authorizes callers, resolves managed
model identifiers, invokes the session layer, and maps its results and errors
to HTTP. The CLI continues to call the session layer locally, without HTTP.

Model authors run a local backend against configured files. Additional
authoring capabilities are disabled in normal deployments, explicitly
enabled for local use, loopback-bound and restricted to authorized authors.
Their exact routes and credentials are undecided.

## Contract principles

- Requests and responses use JSON. Session results preserve the existing
  `{data, notices}` envelope, including an empty `notices` array; the shape of
  each `data` value is the one defined by the session command.
- `SessionState.variables` is keyed by variable id, not an array. Session
  status is `unfinished` or `finished`; result status is `provisional` or
  `final`. Conflicts, evaluation errors, warnings, notices and validation
  diagnostics have distinct existing structures.
- The backend, not the client, resolves model identifiers to trusted model
  sources. Ordinary endpoints never accept arbitrary server paths, file URLs,
  store directories or file-based table overrides.
- Errors preserve an actionable code and safe structured details where
  appropriate. Never expose stack traces, secrets, internal paths or other
  sensitive details. Authorization is enforced server-side.
- HTTP clients must not assume CLI exit codes are HTTP status codes. Exact
  status mapping, versioning and public error-detail policy remain open.

## Proposed session operations

The route names below illustrate a possible HTTP interface. They must be
finalized together with option placement, status codes and versioning.
`modelId` and `targetModelId` are managed identifiers, not filesystem paths.

| HTTP operation (proposal) | Session operation | Successful `data` |
|---|---|---|
| `POST /sessions` with `modelId`, optional `initialValues` | `startSession` | `{sessionId, state}` |
| `GET /sessions/{id}` | `getState` | `SessionState` |
| `POST /sessions/{id}/parameters/{parameterId}` with `value` | `setParameter` | `SessionState` |
| `DELETE /sessions/{id}/parameters/{parameterId}` | `resetParameter` | `SessionState` |
| `GET /sessions/{id}/lines` | `getOrderLines` | `Result` |
| `GET /sessions/{id}/next` | `getNextOpenParameter` | `VariableState` or `null` |
| `POST /sessions/{id}/finish` | `finishSession` | `FinishData` |
| `POST /sessions/{id}/derive` | `deriveSession` | `DeriveData` |
| `POST /validate` with a managed model identifier | `validateModelFile` | `{valid, diagnostics}` |

Model discovery also requires listing available models and retrieving a
selected model's metadata. The response schema, discovery rules and model ID
mapping are open; see [model_management_spec.md](model_management_spec.md).
Validation is an authoring capability unless a separate authorization policy
explicitly permits it.

### Options and lifecycle

- Initial values may set parameters and constant internals, not outputs or
  calculated internals. Set and reset apply only to parameters.
- Reads support locale selection; next-open supports `includeOptional`.
  Localization preserves the core's fallback behavior.
- Unfinished-session operations may need explicit `force` and `refreshData`.
  The transport must expose these without accepting client filesystem paths.
  Their exact HTTP placement and authorization remain open. `force` can
  accept model logic or engine-major changes but cannot override
  `incompatible_inputs`.
- Refresh reloads and validates table data before the operation. When rows
  change, preserve `data_changed` notices and data-change history. A refused
  finish can still persist a requested successful data refresh.
- Derive supports the current source, an authorized managed target or an
  embedded finished snapshot, subject to the existing mutual-exclusion and
  snapshot rules. It supports initial values, carried defaults and `keepData`.
  Preserve `droppedInputs`, `diff`, `baselineUnavailable` and change flags;
  never mutate the source session.
- Finished reads use snapshots. Set, reset and a second finish fail with
  `session_finished`; finished reads reject model source changes, `force` and
  refresh. See the session specification for all option constraints.

`getState`, `getOrderLines` and `getNextOpenParameter` can persist newly
observed metadata; options such as refresh or force can persist further
changes. Before finalizing GET routes, resolve HTTP safe-method, retry and
caching behavior. Mutating options must not be hidden in GET requests.

### Finish and conflicts

Validly shaped parameter input can produce conflicts, which are state, not an
HTTP error. Finish returns the session-layer `FinishData`:

```ts
type FinishData =
  | { finished: true; state: SessionState; result: Result }
  | { finished: false; state: SessionState; blockers: Blocker[] };
```

Refusal is a normal session result, not an invented `unfinished_session`
exception. Its blockers equal `state.completion.blockers`; do not discard
state, notices or blocker details. The precise HTTP status for this result is
an open transport decision. A provisional result must not be treated as an
order; a successful finish returns the final result and locks the session.

## Errors and authentication

The existing library uses `ConfxError` codes such as `invalid_argument`,
`unknown_variable`, `wrong_value`, `model_changed`, `engine_changed`,
`incompatible_inputs`, `data_invalid`, `data_source_error`, `session_finished`
and `storage_error`. Preserve their distinctions when mapping to an HTTP error
envelope; do not fabricate codes for ordinary conflicts or finish refusal.
Missing resources, invalid requests, authentication and authorization failures,
upstream failures and internal errors need distinct, documented mappings.

API keys are the selected initial authentication mechanism. Key issuance,
rotation, browser credential delivery, session ownership and the authorization
model are unresolved. A key distributed in static frontend assets is not a
secret. Production traffic uses HTTPS, possibly terminated by a trusted
reverse proxy. CORS allows only configured trusted frontend origins; local
authoring endpoints also require origin protections and credentials. Do not
log credentials.

## Local authoring

The development UI needs equivalents for selecting model and saved-session
files, inspecting model text, starting and deriving sessions, and displaying
state, results and diagnostics. The local backend may expose restricted
authoring operations; it must enforce configured filesystem roots, including
references in model, translation and table files, and prevent traversal and
symlink escapes. A loopback listener alone does not establish authorization.
The exact model/session selection and authoring endpoint design is open.

## Concurrency and tests

The existing store cannot prevent lost updates, even with one server process.
REST requests, retries, CLI operations and multiple instances must be
considered together. The required guarantee and conflict protocol remain open;
do not claim a database alone solves read-modify-write races.

Integration tests must cover all session operations, payloads and notices,
finish refusal, model changes, data pinning and refresh, derivation and
finished reads. Test invalid requests, protected authoring operations, rejected
filesystem escapes, authentication and authorization, and concurrent access
against the chosen deployment guarantee. Browser tests cover both UIs.
