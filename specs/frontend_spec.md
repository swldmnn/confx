# confX: User-Facing Frontend Specification

**Status: draft; not implemented.** This is the independent React frontend for
end-user product configuration, not the existing vanilla JavaScript
development UI. Both will use the shared backend REST API; authors run a
local backend for development workflows. See [architecture.md](architecture.md)
and [rest_api_spec.md](rest_api_spec.md).

## Scope and deployment

- Build and deploy the React application independently of the Node.js backend
  within the monorepo. The browser communicates with the backend over the
  REST API; it does not call the session library or access server files.
- Support responsive layouts and accessible semantic controls, including
  keyboard and screen-reader access.
- Use TypeScript. Build tooling, routing, styling and state-management
  libraries are not yet selected.
- Configure the backend URL for the deployment. Browser-to-backend production
  traffic uses HTTPS and compatible, restricted CORS settings when
  cross-origin.

## User workflow

1. Discover available models and select one using a managed identifier.
2. Start a session and render the returned state and notices.
3. Set or reset parameters; display updated values, available choices,
   constraints, warnings, errors and conflicts.
4. Display next-open guidance and a provisional result when requested.
5. Finish only when the backend permits it. Display refusal blockers and
   updated state if finish is refused; on success display the final result and
   treat the session as read-only.
6. Where exposed and authorized, derive a new session and show dropped inputs,
   differences and an unavailable-baseline diagnostic rather than modifying
   the source session.

The UI must handle model/data refresh and model/engine change errors explicitly
when the eventual API exposes these operations. It must not silently apply
`force` or discard incompatibility diagnostics.

## State and rendering

The authoritative shape is [core_spec.md](core_spec.md) sections 3.9-3.10,
as transported by the eventual REST contract:

- `SessionState.variables` is keyed by id and includes kind, type, `value`,
  status, availability, effective constraints and choices. Multiple selection
  is a `choice` with `multiple: true`, not a separate `multichoice` type.
  Render sections using the returned section tree.
- Only parameters can be changed after start. Constant internals may be supplied
  only as initial values for start or derive; outputs and calculated internals
  are read-only.
- Preserve selected but unavailable choices so conflicts remain visible.
  Conflicts are structured state, not strings or automatic request errors.
  Show relevant errors and blockers, including unresolved positions; do not
  claim a conflicted configuration can be finished.
- `getOrderLines` returns a `Result` with `status`, `items`, `currency` and
  `total`; items use `id`, `article`, `quantity`, `unitPrice` and `total`.
  Unresolved values and totals can be `null`. A provisional result is a
  preview and must not be used to create an order.
- Keep command notices separate from state warnings and validation
  diagnostics. Failed requests must be visible and must not be rendered as
  successful updates.

## Requests, concurrency and recovery

Use the REST contract once finalized; do not send server paths, file URLs or
store directories. Treat the server state as authoritative after every
operation. Within one browser, coordinate overlapping mutations and avoid
applying stale responses out of order. An ambiguous timeout may have occurred
after a mutation succeeded: reload the session before offering an informed
retry, rather than automatically replaying a non-idempotent request.

Client-side coordination does not protect against other browsers, CLI
processes or backend instances. Cross-client concurrency guarantees and
conflict handling remain open in the backend/storage specifications.

## Localization and credentials

Use backend-localized model texts when a locale is requested, retaining the
core's fallback information. Application-owned UI strings are localized
separately; do not hardcode model-specific variable labels into the app.

API keys are the initial backend authentication choice, but browser
credential acquisition, storage and session authorization are not decided.
Do not embed a shared secret in static frontend assets or assume localStorage
is a secure credential vault. Authentication failures and authorization
failures must be distinguishable from expired or missing configuration
sessions; a missing session alone does not prove expiration.

## Verification

Test discovery, parameter inputs, dynamic availability, structured conflicts,
warnings, localization fallbacks, provisional results, finish refusal and
success, finished reads, derivation diagnostics, and request failures. Test
rapid input and ambiguous network failures without relying on client-side
serialization as a server concurrency guarantee. Browser tests exercise the
frontend against the shared API; development UI authoring workflows are tested
separately against the same backend.
