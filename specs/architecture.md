# confX: Architecture

**Status: initial application decisions recorded; implementation pending.**
Existing core, session and CLI behavior is specified in their respective
documents. The backend, REST API and user-facing frontend are not implemented.
Remaining specification decisions are tracked in [progress.md](progress.md).

confX is a product configuration application. A Node.js backend provides model
management and evaluation through a REST API; an independent React application
provides the end-user interface. Both belong in the same monorepo. The existing
vanilla JavaScript development UI serves model authors and remains a separate
tool.

## Principles

- **Independent builds and deployments:** backend and frontend can be built and
  deployed separately.
- **External models:** domain experts maintain model files separately from
  application code; updates do not require redeploying that code.
- **Replaceable integrations:** model sources, data sources and session storage
  use explicit contracts so implementations can be replaced.
- **Reproducible evaluation:** the core evaluates a model, inputs and table data
  deterministically. Sessions pin table data by default and support explicit
  refresh.
- **Initial scaling boundary:** v1 runs one backend process with per-session
  request serialization. Multi-instance and concurrent CLI/server access to
  one store are not supported.

## System overview

```mermaid
flowchart LR
    User[End user] --> Frontend[React frontend]
    Author[Model author] --> DevUI[Development UI]
    Operator[Operator] --> CLI[CLI]
    Frontend -->|HTTP REST| REST
    DevUI -->|HTTP REST| REST
    subgraph Backend["Backend package"]
        REST[REST API and authentication] --> Session[Session management]
        CLI --> Session
        REST --> Registry[Model management]
        Session --> Registry
        Session --> Data[Data integration]
        Session --> Core[Core evaluation]
        Session --> Store[Session storage]
    end
    Registry --> Models[(External model files)]
    Data --> Tables[(External table data)]
    Store --> Persist[(Persistent session data)]
```

Arrows show conceptual interactions, not a strict stack: in particular, the
pure evaluation core does not call storage. The diagram describes the target:
the existing dev UI currently uses its own local server and must be adapted to
the shared REST API.

## Components and boundaries

| Component | Responsibility | Specification |
|---|---|---|
| React frontend | End-user configuration; independent REST client | [frontend_spec.md](frontend_spec.md) |
| Development UI | Local testing and debugging for model authors; vanilla JavaScript; consumes the shared REST API | Existing tool; adaptation required |
| REST API | HTTP transport, request validation, authentication and response mapping | [rest_api_spec.md](rest_api_spec.md) |
| CLI | Local commands and JSON output; calls the session layer directly | [cli_spec.md](cli_spec.md) |
| Session management | Session lifecycle, orchestration, persistence and change handling | [session_spec.md](session_spec.md) |
| Model management | Discover, load and validate externally maintained models | [model_management_spec.md](model_management_spec.md) |
| Data integration | Load table data through replaceable providers; files first, API providers later | [data_sources_spec.md](data_sources_spec.md) |
| Core | Pure model validation and evaluation | [core_spec.md](core_spec.md) |
| Storage | Persist sessions through a replaceable store; file-backed initially | [storage_spec.md](storage_spec.md) |

REST and CLI are separate exposure components, not separate backend layers.
Both should reuse session behavior without requiring the CLI to communicate
over HTTP. The existing session layer already defines model source, data source
and session store boundaries; the backend must integrate with those contracts or
specify deliberate changes to them.

Both UIs use the same REST layer and session operations. For local authoring,
the model author runs the backend on their own machine against their model files.
The development UI needs equivalents for selecting models and saved sessions,
inspecting model source, testing configurations and viewing diagnostics. These
are authoring capabilities, not automatically available to end users.

Authoring operations are explicitly enabled, require an author API key and are
available only in local-authoring mode bound to loopback. That mode serves the
vanilla-JavaScript development UI from the same origin over loopback HTTP;
authoring routes and assets are disabled in production. The UI selects models
by managed id and saved sessions from the configured store, supports
interactive configuration, validation and read-only inspection of model,
translation and table files. It does not edit files or run model golden suites;
suite execution remains CLI-only. File access is confined to the configured
model root, with symlinks rejected. A loopback address alone is not
authorization: validate the origin and require author credentials. Ordinary
session endpoints do not accept server paths or file URLs.

## Session lifecycle

```mermaid
sequenceDiagram
    actor User
    participant UI as React frontend
    participant API as REST API
    participant Session as Session management
    participant Models as Model management
    participant Data as Data integration
    participant Core as Core evaluation
    participant Store as Session storage
    User->>UI: Select model and start
    UI->>API: Create session
    API->>Session: Start session
    Session->>Models: Resolve model
    Session->>Data: Load table data
    Session->>Core: Evaluate model, inputs and data
    Session->>Store: Persist session and pinned data
    Session-->>API: Initial state
    API-->>UI: Initial state
    User->>UI: Change a parameter
    UI->>API: Update parameter
    API->>Session: Apply change
    Session->>Store: Load session
    Session->>Models: Resolve model source
    Session->>Core: Evaluate with pinned data
    Session->>Store: Persist updated session
    API-->>UI: Updated state
    User->>UI: Finish configuration
    UI->>API: Finish session
    API->>Session: Finish
    Session->>Core: Evaluate completion and result
    Session->>Store: Persist snapshot if finish succeeds
    API-->>UI: Result or blockers
```

The existing session specification governs model and engine change detection,
data refresh, derivation and finished-session snapshots. Pinned data alone does
not imply that an unfinished path-backed session always uses an immutable model.
Conflicts are state; unresolved blockers prevent finishing.

## Deployment and scaling

```mermaid
flowchart LR
    Browser[Browser] --> Web[Independent frontend hosting]
    Browser -->|HTTPS| Server[Node.js backend]
    Server --> ModelFiles[(Model and translation files)]
    Server --> DataFiles[(Table data files)]
    Server --> Sessions[(File-backed session store)]
```

The root `confx` package remains the backend/core/session/CLI package; the
React frontend is an independent workspace package with its own build and
deployment. Production serves frontend assets independently from the Node.js
backend. The frontend loads a deployment-provided runtime configuration for
the backend URL. Frontend and API origins must be HTTPS and same-site for
guest refresh cookies; CORS allows only configured exact origins with
credentials.

The backend uses a YAML config file selected by `CONFX_CONFIG` (default
`./confx.config.yaml`); documented environment variables override file values.
Invalid or incomplete required configuration prevents startup. Production
bind address and HTTPS port are explicit. Node.js terminates TLS using mounted
certificate/key files; operators renew them and restart the backend. Local
authoring binds only to loopback and may use HTTP.

The runtime YAML contract is:

```yaml
mode: production | local-authoring
host: 127.0.0.1
port: 3000
modelRoot: ./models
storeDir: ./.confx
tls:
  certFile: /run/secrets/tls.crt
  keyFile: /run/secrets/tls.key
authoring:
  enabled: false
corsOrigins:
  - https://app.example.com
```

Environment overrides: `CONFX_CONFIG`, `CONFX_MODE`, `CONFX_HOST`,
`CONFX_PORT`, `CONFX_MODEL_ROOT`, `CONFX_STORE`, `CONFX_TLS_CERT_FILE`,
`CONFX_TLS_KEY_FILE`, `CONFX_AUTHORING_ENABLED` and `CONFX_CORS_ORIGINS`
(comma-separated origins). Relative YAML paths resolve from the config file
directory. Production requires TLS files and disables authoring. Local-authoring
mode requires authoring and a loopback host, and does not use TLS.

Backend scripts are `pnpm dev:server` for build-and-run development and
`pnpm start:server` for a previously built server. The entry point is
`dist/server/main.js`.

The configured model root contains model directories and their translations
and table files. Model files are file-backed in v1; update a complete bundle
while the backend is stopped, then restart it. This does not require deploying
application code. The current path-backed session change-detection behavior
continues after restart. The JSON session store resides on persistent local
storage. One backend process serializes operations per session; the CLI must
not use the same store concurrently. There is no multi-instance deployment,
automated session backup or formal v1 availability/throughput SLA.

Public end users do not receive API keys or need accounts. The backend issues
short-lived guest credentials; operator-managed API keys are for authors and
trusted service clients. Guest sessions are owner-scoped and are not recoverable
after the refresh credential expires or is lost. See [rest_api_spec.md](rest_api_spec.md)
and [storage_spec.md](storage_spec.md) for the agreed details and remaining
storage-metadata decision.

## Testing

Use unit tests for evaluation and component contracts, integration tests for
model loading, session persistence and REST behavior, and end-to-end tests for
the frontend workflow. Existing golden tests remain the regression baseline for
core and session behavior.

## M0 decisions

M0 decisions are closed:

- Guest ownership and principal expiry metadata are stored in optional
  backend-only fields on `StoredSession`, atomically with the session.
- Guest-session expiry is capped by the guest principal's absolute expiry as
  well as the session idle and age limits.
- Local authoring exposes no per-call table overrides in v1.
- The exact core `ConfxError` to HTTP status mappings are specified in
  [rest_api_spec.md](rest_api_spec.md).

Horizontal scaling, API-backed data providers, public guest session listing,
model editing and model-suite execution from the UI are explicitly deferred.
Preserve existing core/session behavior except for the noted REST read-only
adapter and stored access metadata requirements.
