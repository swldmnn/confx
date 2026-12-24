# confX specifications

Start with [architecture.md](architecture.md) for the system overview,
diagrams, deployment considerations and open decisions.

## Component specifications

- [core_spec.md](core_spec.md): model format and evaluation.
- [session_spec.md](session_spec.md): session lifecycle and persistence.
- [cli_spec.md](cli_spec.md): command-line interface.
- [rest_api_spec.md](rest_api_spec.md): HTTP API contract; not implemented.
- [model_management_spec.md](model_management_spec.md): model management contract; not implemented.
- [data_sources_spec.md](data_sources_spec.md): data integration contract; not implemented.
- [storage_spec.md](storage_spec.md): storage contract; backend integration not implemented.
- [frontend_spec.md](frontend_spec.md): user-facing frontend contract; not implemented.
- [test_harness_spec.md](test_harness_spec.md): model testing.

Application decisions are recorded in the component specs. Resolve remaining
open points in [progress.md](progress.md) before implementation.
