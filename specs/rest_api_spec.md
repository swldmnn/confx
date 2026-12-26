# confX: REST API Specification

**Status: initial contract decisions recorded; API not implemented.** The
route families and policies below are the v1 baseline. The session semantics
and payloads are defined by [session_spec.md](session_spec.md) and
[core_spec.md](core_spec.md), especially sections 3.9-3.12. See
[architecture.md](architecture.md) for the application boundary.

## Responsibilities

The Node.js backend exposes model discovery and session operations to both the
React frontend and the vanilla JavaScript development UI. The REST component
validates HTTP requests, authenticates and authorizes callers, resolves managed
model identifiers, invokes the session layer, and maps its results and errors
to HTTP. The CLI continues to call the session layer locally, without HTTP.

Model authors run a local backend against configured files. Authoring mode is
disabled by default, explicitly enabled, bound to loopback and restricted to
an operator-provisioned author API key. The backend serves the development UI
from the same loopback origin; the UI accepts the key for the current browser
session only. In production the authoring routes and UI assets are disabled.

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
- All API routes use the unversioned `/api` prefix. The session operation set
  below is the v1 baseline.
- Every API success uses `{data, notices}`, including an empty `notices` array
  where no notices apply. Errors use the sanitized `{error}` envelope.
- API responses use `Cache-Control: no-store`. Model discovery reads current
  files and session responses may be personalized or change between requests.
- HTTP clients must not assume CLI exit codes are HTTP status codes.

## Routes

`modelId` and `targetModelId` are managed identifiers, not filesystem paths.
The API is unversioned under `/api`; route versioning is deferred until a
compatibility requirement exists.

### Public and guest-auth routes

| HTTP operation | Access | Successful `data` |
|---|---|---|
| `GET /api/models` | Public, rate-limited | Valid localized model summaries |
| `GET /api/models/{modelId}` | Public, rate-limited | Selected model summary; no source files |
| `POST /api/auth/guest` | Public, rate-limited | `{accessToken, tokenType: "Bearer", expiresIn: 1800}` |
| `POST /api/auth/refresh` | Refresh cookie | `{accessToken, tokenType: "Bearer", expiresIn: 1800}` |

### Session routes

| HTTP operation | Session operation | Successful `data` |
|---|---|---|
| `POST /api/sessions` with `modelId`, optional `initialValues` | `startSession` | `{sessionId, state}` |
| `GET /api/sessions/{id}` | `getState` | `SessionState` |
| `POST /api/sessions/{id}/parameters/{parameterId}` with `value` | `setParameter` | `SessionState` |
| `DELETE /api/sessions/{id}/parameters/{parameterId}` | `resetParameter` | `SessionState` |
| `GET /api/sessions/{id}/lines` | `getOrderLines` | `Result` |
| `GET /api/sessions/{id}/next` | `getNextOpenParameter` | `VariableState` or `null` |
| `POST /api/sessions/{id}/finish` | `finishSession` | `FinishData` |
| `POST /api/sessions/{id}/derive` | `deriveSession` | `DeriveData` |
| `POST /api/sessions/{id}/sync` | Session synchronization | `SessionState` |

Authoring-only routes:

| HTTP operation | Purpose |
|---|---|
| `GET /api/authoring/models` | Valid model summaries and diagnostics for invalid candidates |
| `GET /api/authoring/models/{modelId}/source` | Read-only model, translation and declared table-file inspection |
| `POST /api/authoring/models/{modelId}/validate` | Validate model, translations and all declared table sources |
| `GET /api/authoring/sessions` | Paginated summaries from the configured local store |

The authoring UI supports selecting managed models and stored sessions,
starting, changing/resetting, deriving/cloning and finishing configurations,
and inspecting state, results and diagnostics. Source inspection is read-only.
Model-suite execution remains CLI-only. Authoring file paths are resolved
within the configured model root; client-supplied arbitrary paths and URLs are
not accepted.

### Options and lifecycle

- Initial values may set parameters and constant internals, not outputs or
  calculated internals. Set and reset apply only to parameters.
- The API negotiates the response locale from weighted `Accept-Language`
  preferences: exact supported locale, then a supported base-language match,
  then the model's `defaultLocale`, then translation-key fallback. Return the
  core fallback information. The frontend sends its selected UI locale in this
  header. Next-open supports `includeOptional`.
- GET routes are strictly read-only. The REST adapter uses a non-persisting
  session read mode; it does not save observed model/text metadata or extend
  session retention. Mutating options are never hidden in GET requests.
- `POST /api/sessions/{id}/sync` accepts independent `acceptChanges` and
  `refreshData` flags, which may be combined. It explicitly accepts applicable
  model/engine changes and/or reloads pinned table data, then returns state and
  notices. It accepts no file path or table override. Incompatible inputs
  cannot be forced.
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

POST operations may persist session changes. Start and derive have no
Idempotency-Key support in v1: clients must not automatically replay requests
after ambiguous timeouts; a retry can leave a duplicate session, which is
removed by retention cleanup. For an ambiguous existing-session mutation,
reload state before offering a retry.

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
state, notices or blocker details. Finish refusal returns HTTP 200 with the
ordinary `FinishData`. A provisional result must not be treated as an order; a
successful finish returns the final result and locks the session.

## Errors and authentication

The existing library uses `ConfxError` codes such as `invalid_argument`,
`unknown_variable`, `wrong_value`, `model_changed`, `engine_changed`,
`incompatible_inputs`, `data_invalid`, `data_source_error`, `session_finished`
and `storage_error`. Preserve their distinctions when mapping to an HTTP error
envelope; do not fabricate codes for ordinary conflicts or finish refusal.
Use this initial status policy: malformed requests `400`; unauthenticated or
expired credentials `401`; authenticated but unauthorized requests `403`;
missing resources `404`; session/model state conflicts `409`; model or table
validation failures `422`; unexpected/internal failures `500`; service or
catalog unavailability `503`. Preserve the existing error code in the JSON
error envelope. Finish refusal remains HTTP 200. Do not expose stack traces,
secrets, absolute paths or credentials; never log credentials.

The exact core error-code mapping is:

| `ConfxError` code | HTTP status |
|---|---|
| `invalid_usage` | `400 Bad Request` |
| `invalid_argument` | `400 Bad Request` |
| `unknown_variable` | `400 Bad Request` |
| `wrong_value` | `400 Bad Request` |
| `no_snapshot` | `409 Conflict` |
| `model_invalid` | `422 Unprocessable Entity` |
| `unsupported_schema_version` | `422 Unprocessable Entity` |
| `session_not_found` | `404 Not Found` |
| `model_not_found` | `404 Not Found` |
| `model_source_error` | `503 Service Unavailable` |
| `model_changed` | `409 Conflict` |
| `data_invalid` | `422 Unprocessable Entity` |
| `data_source_error` | `503 Service Unavailable` |
| `engine_changed` | `409 Conflict` |
| `incompatible_inputs` | `409 Conflict` |
| `session_finished` | `409 Conflict` |
| `storage_error` | `500 Internal Server Error` |
| `internal_error` | `500 Internal Server Error` |

### Authentication and authorization

- Model listing/detail and `POST /api/auth/guest` are public and rate-limited.
  Guest session routes require a bearer access token and enforce session
  ownership. Public guest clients cannot list sessions; the browser resumes a
  session by its URL/ID, which is not itself authorization.
- The backend issues a 30-minute HS256 JWT with a random guest subject and
  end-user scope. The frontend keeps it in memory and sends it as a bearer
  token. Bootstrap and refresh return
  `{data: {accessToken, tokenType: "Bearer", expiresIn: 1800}, notices: []}`.
- Guest refresh uses a rotating, single-use refresh token in a host-only
  `__Host-` cookie (`Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`, no
  `Domain`). Refresh tokens are idle-expired after 7 days and have a 30-day
  absolute lifetime. Reuse of an old refresh token revokes its token family.
  Refresh state and stable JWT signing keys persist across backend restarts;
  the signing secret is supplied through secret-managed runtime configuration,
  with active/previous keys allowed during rotation. There is no logout
  endpoint in v1.
- Public guest bootstrap is configurable and rate-limited by default to 30
  issuances per IP per minute, 10 session starts per guest per minute, and 20
  unfinished sessions per guest. Operators may tune these values.
- Operator-provisioned API keys are for authors and trusted service clients,
  not public browser users. Send them as bearer credentials. Each key has an
  operator-assigned ID and role; secret values come from a secret manager,
  environment or mounted secret file. Rotation permits old/new keys to overlap;
  there is no public key-management endpoint. Authoring requires the author
  role and local-authoring mode.
- Frontend and API use HTTPS and compatible same-site domains. Credentialed
  CORS allows configured exact HTTPS origins only; wildcard origins are
  forbidden. Local authoring uses same-origin loopback UI/API, validates Host
  and Origin, and requires credentials. Production TLS terminates in Node.js
  using mounted certificate/key files; renewal requires a backend restart.

## Local authoring

The development UI is served by the local backend on loopback over HTTP.
Authoring routes and assets are disabled unless local-authoring mode is
explicitly enabled; that mode refuses non-loopback binds. The UI selects models
by managed ID, lists local sessions as summaries (cursor pagination, newest
first, default 50 and maximum 100), and can inspect source files read-only.
Reject traversal and all symlinks beneath the configured model root.
Legacy session files without guest ownership metadata remain author-only.

## Concurrency and tests

V1 uses the JSON session store on persistent local storage and one backend
process. Serialize all operations for a session within that process. Do not
run the CLI concurrently against the same store and do not deploy multiple
backend instances. Cross-process/multi-instance writes are unsupported.
`GET /api/healthz` reports liveness; `GET /api/readyz` checks required
configuration, model-root accessibility and store availability, but does not
require a valid model. An empty/unusable model catalog returns 503 from model
discovery.

Integration tests must cover all session operations, payloads and notices,
finish refusal, model changes, data pinning and refresh, derivation and
finished reads. Test invalid requests, protected authoring operations, rejected
filesystem paths and symlinks, authentication/ownership, expiry/refresh
rotation, configured limits and per-session operation serialization. Playwright
tests cover both UIs against the backend.
