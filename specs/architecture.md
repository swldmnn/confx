# confX: Architecture

**Status: proposal under refinement.** Existing core, session and CLI behavior is
specified in their respective documents. The backend, REST API and user-facing
frontend are proposed, not implemented. New component specs are drafts and need
the open decisions below to be resolved before implementation.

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
- **Scaling path:** the design permits horizontal scaling, but the initial
  file-backed deployment does not by itself provide safe multi-instance writes.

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
| React frontend | End-user configuration; independent REST client | [frontend_spec.md](frontend_spec.md) (draft) |
| Development UI | Local testing and debugging for model authors; vanilla JavaScript; consumes the shared REST API | Existing tool; adaptation required |
| REST API | HTTP transport, request validation, authentication and response mapping | [rest_api_spec.md](rest_api_spec.md) (draft) |
| CLI | Local commands and JSON output; calls the session layer directly | [cli_spec.md](cli_spec.md) |
| Session management | Session lifecycle, orchestration, persistence and change handling | [session_spec.md](session_spec.md) |
| Model management | Discover, load and validate externally maintained models | [model_management_spec.md](model_management_spec.md) (draft) |
| Data integration | Load table data through replaceable providers; files first, API providers later | [data_sources_spec.md](data_sources_spec.md) (draft) |
| Core | Pure model validation and evaluation | [core_spec.md](core_spec.md) |
| Storage | Persist sessions through a replaceable store; file-backed initially | [storage_spec.md](storage_spec.md) (draft) |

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

Authoring operations must be explicitly enabled and restricted to authorized
authors; local authoring endpoints bind to loopback and are disabled in normal
deployments. File access must be confined to explicitly configured roots,
including protection against path traversal and symlink escapes. A loopback
address alone is not authorization: protect browser requests against untrusted
origins and require appropriate credentials. Ordinary session endpoints must not
accept arbitrary server paths or file URLs. The exact authoring API and
credential provisioning remain to be specified.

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

The initial target is a standalone Node.js server and independently hosted
frontend assets. For local authoring, a local instance of that same backend
serves the development UI and accesses the author's configured model and
session directories. Model files must be updateable without redeploying application
code. File-backed sessions provide a simple starting point, but concurrent
writes can lose updates even on a single server; CLI and server access to the
same store also requires coordination. Horizontal scaling requires shared,
consistent model availability and a session store with appropriate concurrency
control, not merely multiple server instances.

The initial authentication choice is API keys. HTTPS is required in production.
How browser users obtain credentials, which operations each credential may
perform, and how the development UI authenticates are still open decisions.

## Testing

Use unit tests for evaluation and component contracts, integration tests for
model loading, session persistence and REST behavior, and end-to-end tests for
the frontend workflow. Existing golden tests remain the regression baseline for
core and session behavior.

## Open decisions

- What are the exact authoring endpoints, configured file roots and permission
  model for the local development workflow?
- How are API keys issued and used by browser clients, and what authorization
  and session isolation are required?
- How are model discovery, updates and compatibility handled across instances
  and existing sessions?
- What concurrency guarantees are required for initial deployment, including
  simultaneous REST and CLI operations?
- How should REST endpoints map the existing session contracts, diagnostics,
  data refresh and model-change behavior?

See the component specifications above for details. Preserve the existing
core and session contracts as the remaining decisions are made.
