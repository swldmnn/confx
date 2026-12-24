# confX: User-Facing Frontend Specification

**Status: initial decisions recorded; not implemented.** This is the independent React frontend for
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
- Use Vite, React and TypeScript with React Router, CSS Modules, and built-in
  React state/reducer; no external state/cache library initially.
- Load the backend URL from a deployment-provided runtime config file so the
  same built frontend can target different environments.
- Browser-to-backend production traffic uses HTTPS and credentialed CORS for
  configured exact origins. Frontend and API must be on compatible same-site
  domains for the guest refresh cookie.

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

Use the explicit synchronization action when the user chooses to accept
applicable model/engine changes or refresh table data. Never silently apply
`force` or discard incompatibility diagnostics.

The current guest session is addressable by a session route such as
`/sessions/:id`. Public users do not receive a server-side session listing;
the session ID in the URL is not authorization, and the guest credential is
still required to resume it.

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
applying stale responses out of order. Do not automatically replay requests
after ambiguous timeouts. Reload state before offering a retry for an existing
session. A timed-out `start` or `derive` can create an unknown duplicate
session in v1; such duplicates expire through retention cleanup.

Client-side coordination does not protect against other browsers. The backend
serializes per-session operations within its single process; concurrent
CLI/server access to one store and multiple backend instances are unsupported
in v1.

## Localization and credentials

The application-owned UI supports English and German. Initialize from the
browser locale when supported, otherwise English; provide a language selector
and remember the user's preference locally. Send that selected locale through
`Accept-Language`; the backend negotiates a model-supported locale and returns
fallback information. Do not hardcode model-specific labels.

Public end users do not need accounts, identity-provider setup or API keys.
The backend issues a 30-minute guest access JWT; keep it in memory only. A
rotating `Secure`, `HttpOnly`, `SameSite=Strict` refresh cookie restores the
same guest principal for 7 idle days, up to 30 days absolute. Refresh-token
reuse revokes the token family. There is no logout endpoint in v1. Lost or
expired refresh credentials cannot be recovered; do not treat a session ID as
a credential or expose access/refresh tokens in URLs or persistent browser
storage. Author API keys are only for the local development UI.

Differentiate authentication/authorization errors from missing or expired
sessions. A missing session alone does not prove expiration.

## Verification

Test discovery, parameter inputs, dynamic availability, structured conflicts,
warnings, localization fallbacks, provisional results, finish refusal and
success, finished reads, derivation diagnostics, and request failures. Test
rapid input and ambiguous network failures without relying on client-side
serialization as a server concurrency guarantee. Use Playwright for browser
end-to-end tests of the frontend and local development UI against the shared
API.
