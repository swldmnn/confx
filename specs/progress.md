# confX Implementation Progress

## Current state

The core, session layer, CLI and golden test harness are implemented in the
existing single-package TypeScript project. The core evaluates and validates
models, including tables; sessions support pinned data, refresh, derivation,
change detection, finish snapshots and diffs. The CLI exposes the implemented
session and model-test workflows. Existing models and tests provide working
examples and regression coverage.

The implementation currently supports the local CLI/development workflow. The
target application described in [architecture.md](architecture.md) is not yet
complete:

| Area | State |
|---|---|
| Core evaluation and model validation | Implemented |
| Session lifecycle, file store and data-source contracts | Implemented |
| CLI and model golden-test harness | Implemented |
| Existing vanilla-JavaScript development UI | Exists; uses its own local server and is not adapted to shared REST |
| Backend package/server and REST API | Not implemented |
| Managed model registry/discovery | Not implemented |
| HTTP authentication, authorization and protected authoring API | Not implemented |
| REST-safe storage/concurrency guarantees | Not implemented; current file store can lose concurrent updates |
| Independent React end-user frontend | Not implemented |
| Full application integration, deployment and browser tests | Not implemented |

The specifications describe the required core/session behavior and propose the
remaining application components. Those proposals are drafts: resolve the
decisions in Milestone 0 before implementation. Do not treat an unresolved
choice below as an implementation default.

## Roadmap

Milestones are ordered by dependency. Complete Milestone 0 first; implementation
work must not start until its decisions and acceptance criteria are recorded
in the relevant specifications. Subsequent milestones can then be addressed
one at a time.

### M0 — Clarify the specification (mandatory first step)

**Goal:** Turn the architecture and component-spec drafts into an agreed,
testable implementation contract. Record decisions in the normative component
specifications, not only in this progress document.

**Subtasks**
- Decide initial deployment topology, configuration, model/data roots and
  what “external models without application redeployment” means operationally.
- Finalize managed model discovery: identifiers, metadata/localization,
  duplicates, invalid candidates, version selection, freshness/cache behavior
  and consistent publication of model, translation and table resources.
- Finalize REST routes and versioning, request/response schemas, status/error
  mappings, validation exposure, locale/options placement and safe-method,
  retry/idempotency and caching behavior.
- Define API-key issuance/rotation, browser credential delivery, key
  permissions, session ownership/isolation, CORS and production HTTPS
  termination. A static frontend must not contain a shared secret.
- Define local authoring capabilities, enablement, authentication and origin
  protections; configured-root policy; path and symlink rules; model/session
  selection; and the operations exposed to authors.
- Select the initial session concurrency guarantee across REST requests,
  CLI processes and backend instances. Decide whether file storage is
  single-writer only or will gain coordination; define failure behavior.
- Decide session retention/expiration and whether listing is needed. Clarify
  whether API-backed data providers are out of scope for the first release.
- Select frontend build/routing/styling/state tools, deployment URL
  configuration and application-string localization approach.
- Define release and test acceptance criteria, including the resolution of the
  locally patched CEL dependency before publishing.

**Open questions / points to specify**
- All bullets above are open in [architecture.md](architecture.md) or the
  draft REST, model-management, data-source, storage and frontend specs.
- Which decisions are release blockers, and which are explicitly deferred?
- Who/what is the authority for approving and recording the decisions?

**Exit criteria:** No blocking behavior is left implicit; the component specs
agree on contracts and security boundaries; deferred work is explicitly
identified.

### M1 — Backend package and runtime foundation

**Goal:** Establish the independently buildable/deployable Node.js backend
without changing the public core/session contracts.

**Subtasks**
- Add the backend package and server entry point to the monorepo; keep the core
  free of Node-only imports and preserve existing exports and CLI behavior.
- Add validated server configuration for deployment mode, bind address,
  trusted origins, model/data roots and session store.
- Establish separate production and local-authoring modes; authoring is off by
  default outside the explicitly enabled local setup.
- Add focused package/build checks and a minimal server startup/integration
  test.

**Open questions / points to specify**
- Confirm package layout, build output, start command and environment/config
  schema.
- Specify health/readiness behavior and how runtime configuration errors are
  surfaced.

### M2 — Model registry and backend data integration

**Goal:** Resolve managed identifiers to trusted models and provide the
backend's model/data source adapters.

**Subtasks**
- Implement model discovery, metadata and deterministic identifier resolution
  according to M0 decisions; report invalid candidates and discovery failures
  explicitly.
- Adapt registry model loads to the existing `ModelSource` contract, including
  translations and coherent reads of related resources.
- Adapt file-backed table loading to the existing `DataSource` contract;
  preserve strict validation, per-session pinning and explicit refresh.
- Enforce configured-root confinement for model, translation and table
  references, including traversal and symlink escape rejection.
- Test discovery, updates without code redeployment, invalid resources,
  isolation from arbitrary client-supplied paths and session behavior after
  source changes.

**Open questions / points to specify**
- Final registry identifiers, metadata schema, duplicate policy and invalid
  model handling.
- Model/resource freshness, cache invalidation and atomic publication rules.
- Whether provider composition or non-file data providers are part of the
  initial release.

### M3 — Session storage and concurrency policy

**Goal:** Make persistence behavior safe and explicit for the selected
deployment and all supported writers.

**Subtasks**
- Preserve the complete `StoredSession` contract, including pinned data,
  source/data audit history, accepted changes and finished snapshots.
- Implement the selected coordination strategy across the entire
  read-modify-write operation, not only the final save.
- Define and implement behavior for competing updates, lock/version conflicts,
  process failure and stale writes.
- Add round-trip, migration/legacy-read, corruption, write-failure and
  concurrent-operation tests for the chosen guarantee.

**Open questions / points to specify**
- Selected store and concurrency mechanism (single-writer restriction,
  locking, revision/CAS or another specified contract).
- Whether CLI and REST may share a store; cross-process/instance guarantee and
  recovery behavior.
- Retention, expiration, backup/migration and session listing requirements.

### M4 — REST API and security

**Goal:** Expose the session operations to both UIs through a stable, secured
HTTP contract.

**Subtasks**
- Implement model discovery/metadata and the approved session routes by
  invoking the session layer directly.
- Map session envelopes, notices, diagnostics, conflicts, finish refusal,
  derivation results and typed errors without losing distinctions.
- Implement API-key authentication and server-side authorization, session
  isolation, HTTPS/proxy assumptions and configured CORS.
- Implement authoring endpoints separately; enforce opt-in, loopback,
  credentials, origin protections and configured-root restrictions.
- Reject arbitrary paths, file URLs and data-file overrides on ordinary
  endpoints; sanitize errors and never expose secrets or internal paths.
- Test all mappings, validation, unauthorized access, path/symlink escapes,
  retries and concurrency under the selected policy.

**Open questions / points to specify**
- Final route/version contract, HTTP status mapping and public error details.
- Credential provisioning/rotation and browser-compatible authorization
  without embedding a shared API key in static assets.
- Session ownership/access model and which authoring actions each role may use.
- Placement of `force`/refresh options and safe-method, retry and cache policy.

### M5 — Adapt the development UI

**Goal:** Keep the existing vanilla-JavaScript authoring tool while moving its
session operations to the shared backend REST API.

**Subtasks**
- Replace direct/local session behavior with REST calls; retain model and saved
  session selection, inspection, testing and diagnostics through authorized
  authoring operations.
- Handle authentication, notices, validation errors, conflicts, model/data
  changes and finished snapshots explicitly.
- Verify UI file operations stay within configured roots and remain disabled
  in normal deployments.
- Add integration/browser coverage against the same backend used by the
  end-user frontend.

**Open questions / points to specify**
- Final authoring workflow and which capabilities remain local-only.
- How authors provision credentials and select permitted model/session roots.
- Whether any existing dev-UI behaviors are intentionally removed or changed.

### M6 — Independent React end-user frontend

**Goal:** Deliver the responsive, accessible end-user application using only
the public REST contract.

**Subtasks**
- Set up the selected TypeScript frontend toolchain and independent build.
- Implement model discovery, session start, parameter set/reset, dynamic
  choices, state/conflict rendering, next-open guidance and provisional
  results.
- Implement finish refusal/success, read-only finished sessions and any
  authorized derivation flow.
- Support backend-localized model content and separately localized
  application-owned strings.
- Handle request failures, authentication/authorization errors, stale
  responses and ambiguous mutation timeouts without silently replaying
  requests.
- Add accessibility, responsive-layout, component and browser workflow tests.

**Open questions / points to specify**
- Approved UI framework/tooling, routing, styling and client state approach.
- Application locale policy and supported locales.
- Browser credential acquisition and session-recovery UX, based on M0's
  authorization decision.

### M7 — End-to-end release and operational verification

**Goal:** Verify the full target system and document how to run and deploy it.

**Subtasks**
- Build/test backend and frontend independently and verify the production
  frontend-to-backend HTTPS/CORS configuration.
- Exercise end-user and local authoring flows end-to-end, including data
  refresh, model changes, finish blockers, snapshots and derivation.
- Verify storage guarantees with the supported mix of REST, CLI and server
  instances; confirm model updates are observed according to policy.
- Document local setup, deployment configuration, security boundaries,
  operational limitations and release procedure.
- Confirm core/session goldens remain green and add application-level tests
  without moving transport/UI behavior into the core harness.

**Open questions / points to specify**
- Final deployment topology, operational monitoring/logging and backup
  expectations.
- Release criteria and the supported concurrency/scaling envelope.
- CEL patch upstream/bundling resolution required for package publication.

## Validation

Keep the existing regression baseline green with:

```sh
pnpm check
```

Each milestone must add and run the focused tests for its contracts before
moving to the next milestone. Documentation-only roadmap edits do not require
test execution.
