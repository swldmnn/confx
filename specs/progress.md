# confX Implementation Progress

## Current state

The core, session layer, CLI and golden test harness are implemented in the
existing single-package TypeScript project. The core evaluates and validates
models, including tables. Sessions support pinned data, refresh, derivation,
change detection, finish snapshots and diffs. Existing models and tests
provide working examples and regression coverage.

The implemented product is currently the local CLI/development workflow. The
target application in [architecture.md](architecture.md) is not yet complete:

| Area | State |
|---|---|
| Core evaluation and model validation | Implemented |
| Session lifecycle, file store and data-source contracts | Implemented |
| CLI and model golden-test harness | Implemented |
| Existing vanilla-JavaScript development UI | Exists; uses its own local server and is not adapted to shared REST |
| Backend package/server and REST API | Not implemented |
| Managed model registry/discovery | Not implemented |
| HTTP authentication, authorization and protected authoring API | Not implemented |
| REST-safe storage/concurrency guarantees | Not implemented |
| Independent React end-user frontend | Not implemented |
| Application integration, deployment and browser tests | Not implemented |

## Roadmap

Milestone 0 is the mandatory first step: resolve remaining specification gaps
before starting implementation. Record decisions in the relevant component
specifications. Once M0 is closed, work through the implementation milestones
in order, updating this document as each milestone changes state.

### M0 — Clarify the specification (in progress)

**Goal:** Ensure the architecture and component specifications form an agreed,
testable implementation contract.

**Recorded decisions:** Deployment uses a separately hosted frontend and a
single Node.js backend configured by YAML/environment overrides. The root
package remains the backend/core/session/CLI; the frontend is an independent
Vite/React/TypeScript workspace. Models are discovered by managed directory
IDs under one configured root; v1 uses file-backed tables and stop/replace/
restart model publication. The REST API is unversioned under `/api`, uses
explicit guest and operator-managed author credentials, read-only GETs and
explicit synchronization, and applies the documented status/error policy.
Local authoring is opt-in, loopback-only, authenticated and root-confined.
V1 uses JSON session files, one backend process and per-session serialization;
concurrent CLI/server access and multiple instances are unsupported. Guest
session listing is not public; retention, frontend behavior, Playwright
coverage and release constraints are documented in the component specs.

**Remaining points to specify**
- Decide whether backend-only ownership/expiry metadata belongs in each
  session record or in a separate persistent registry.
- Decide whether guest-session absolute expiry is additionally capped by
  guest-principal creation/expiry time.
- Decide whether local authoring exposes per-call table overrides confined to
  the configured model root. Public endpoints do not accept file paths, URLs
  or table overrides.
- Specify exact HTTP status mappings for individual error codes under the
  agreed general status policy.

**Subtasks**
- [x] Record the decisions above in the relevant component specifications.
- [ ] Resolve the remaining points and reconcile cross-spec references.
- [ ] Confirm the component specs agree and mark M0 complete before M1 starts.

**Exit criteria:** No blocking behavior is implicit; unresolved/deferred
behavior is explicitly identified; the contracts and security boundaries
agree across the component specs.

### M1 — Backend package and runtime foundation

**Goal:** Establish the independently deployable Node.js backend without
changing public core/session behavior.

**Subtasks**
- Add the backend server entry point and validated runtime configuration.
- Implement production and local-authoring modes; authoring stays disabled
  unless explicitly enabled and bound to loopback.
- Implement liveness/readiness behavior specified by the REST contract.
- Add focused package/build checks and a minimal startup/integration test.

**Open points**
- Set concrete config keys, environment-variable names and build/start scripts
  within the agreed YAML configuration contract.

### M2 — Model registry and backend data integration

**Goal:** Resolve managed model IDs and adapt model/table loading to existing
`ModelSource` and `DataSource` contracts.

**Subtasks**
- Implement root-based discovery, metadata/localization and author diagnostics.
- Integrate file-backed table loading, validation, pinning and explicit refresh.
- Enforce configured-root confinement and reject traversal and symlinks.
- Verify invalid resources, model updates after restart and session behavior
  after source changes.

**Open points**
- No product-scope choices remain beyond M0; determine internal adapter and
  diagnostic implementation details without changing the agreed contracts.

### M3 — Session storage and concurrency

**Goal:** Safely persist complete sessions within the selected v1 deployment
boundary.

**Subtasks**
- Preserve inputs, pinned data, audit/change history, ownership/expiry data
  and finished snapshots.
- Serialize every operation for a session in the single backend process.
- Implement author-only paginated listing, guest ownership checks, expiry and
  daily cleanup.
- Add round-trip, legacy-read, corruption, write-failure, expiry and
  serialization tests.

**Open points**
- Implement the ownership/expiry representation and expiry rule after M0
  resolves the remaining persistence and principal-lifetime questions.
- Preserve legacy sessions as author-only; do not assign them to guests.

### M4 — REST API and security

**Goal:** Expose the session operations to both UIs through the agreed secured
HTTP contract.

**Subtasks**
- Implement discovery, session, guest-auth and local-authoring routes.
- Map envelopes, notices, diagnostics, conflicts, finish refusal and typed
  errors without losing distinctions.
- Implement guest refresh rotation, API-key authorization, rate limits,
  ownership, CORS and TLS configuration.
- Reject arbitrary paths/URLs and sanitize responses and logs.
- Test status/error mappings, access control, expiry, refresh, rate limits and
  session behavior.

**Open points**
- Resolve the per-error status table in M0; define only safe structured error
  details during implementation.

### M5 — Adapt the development UI

**Goal:** Keep the vanilla-JavaScript authoring tool and move its session
operations to the shared REST API.

**Subtasks**
- Connect model/session selection, configuration, inspection and diagnostics
  to authorized authoring operations.
- Handle authentication, notices, validation errors, conflicts and snapshots.
- Keep inspection read-only and file access inside the configured roots.
- Add integration/browser coverage against the shared backend.

**Open points**
- Resolve in M0 whether authoring needs root-confined per-call table
  overrides; do not expose arbitrary client paths or URLs.

### M6 — Independent React end-user frontend

**Goal:** Deliver the responsive, accessible end-user application using only
the public REST contract.

**Subtasks**
- Build the independent TypeScript frontend with React Router, CSS Modules
  and built-in React state.
- Implement discovery, session configuration, next-open guidance, results,
  finish refusal/success and authorized derivation.
- Support English/German UI strings, browser-locale default, user selection
  and runtime backend URL configuration.
- Handle ambiguous mutation timeouts without automatic replay.
- Add accessibility, responsive, component and Playwright workflow tests.

**Open points**
- Finalize visual design and application-string organization during
  implementation without changing the chosen stack or locale behavior.

### M7 — End-to-end release and operational verification

**Goal:** Verify the full application and document local setup and deployment.

**Subtasks**
- Build/test backend and frontend independently; verify production HTTPS and
  credentialed CORS configuration.
- Exercise guest and authoring flows, model/data changes, snapshots,
  derivation, expiry and cleanup end to end.
- Run `pnpm check` and application/browser tests; verify the single-process
  v1 operating boundary.
- Document configuration, security boundaries, operational limitations and
  release procedure.
- Keep the first release application-only. Do not publish the npm package
  until the locally patched CEL dependency is upstreamed or safely
  bundled/forked.

**Open points**
- Capture operational logging/monitoring and deployment procedures as part
  of release documentation; v1 has no formal availability/throughput SLA.

## Validation

Keep the existing regression baseline green with:

```sh
pnpm check
```

Each implementation milestone must add and run focused tests for its
contracts. Documentation-only roadmap updates do not require test execution.
