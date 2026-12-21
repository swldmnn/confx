# confX: Model Management Specification

**Status: draft; registry and backend integration are not implemented.**
The model format and validation rules are authoritative in
[core_spec.md](core_spec.md); session source and change behavior are
authoritative in [session_spec.md](session_spec.md).

## Responsibilities

Model management makes externally maintained models available to the backend:

- Discover available models and resolve a managed identifier to a model source.
- Load model and translation contents through the existing `ModelSource`
  boundary. Delegate parsing and validation to the core/session APIs.
- Supply metadata for model discovery and diagnostics for authors, without
  requiring application-code redeployment when files change.
- Support the local author's configured model files through restricted
  authoring capabilities; the production client does not select server paths.

The repository currently has models such as
`models/desk/desk.yaml` with sibling `i18n/` files, and
`models/cutToSizePanels/cutToSizePanels.yaml` with sibling `data/` and `i18n/`
directories. Production models can be maintained separately.

## Sources and validation

The existing session layer accepts a `ModelSource` whose `load` receives a
path-backed or embedded `ModelReference` and returns model text and translation
contents. Default path-backed loading resolves translation files relative to
the model file. Embedded sources contain their model and translations and do
not require those files. The core parses supplied content without file I/O.

Model validation reports structured diagnostics; missing translation keys are
warnings with localization fallback, not a requirement that every key exist.
Missing or unparseable referenced translation files are errors. An unsupported
`schemaVersion` is rejected, not a compatibility warning. Table validation
follows [data_sources_spec.md](data_sources_spec.md) and the existing
`validateModelFile` rules; validation does not automatically load every table
source file.

## Registry and identifiers

The registry must let clients discover models and start a session by a managed
identifier. Identifiers must resolve deterministically to authorized sources;
the model's optional `model` field is informational and is not by itself a
guaranteed unique registry key. Never treat an arbitrary HTTP identifier as a
filesystem path.

The discovery convention, ID assignment, duplicate handling, metadata and
localization schema, invalid-model reporting, and support for multiple model
versions remain open. A discovery failure or invalid candidate must not be
silently presented as a successful empty registry. Exact HTTP routes and status
codes are proposals in [rest_api_spec.md](rest_api_spec.md). No model-list or
model-show CLI command is currently specified.

## Updates and consistency

- Model files can change without deploying application code. The backend must
  observe changes according to a documented freshness policy; a cache, if
  introduced, must not silently serve indefinitely stale files or translations.
- Unfinished path-backed sessions resolve their source and apply existing
  logic-hash, text-hash and engine-version checks. Logic or engine-major
  changes can require `force`; incompatible stored inputs cannot be forced.
  Data remains pinned unless explicitly refreshed.
- Finished sessions read their embedded snapshots. They are not repointed
  automatically when source files change. Derivation follows the session
  specification, including embedded-source and target-selection rules.
- Failed loading or validation must report an error; do not silently substitute
  a stale cached model. Define a coherent publication/read strategy for model
  files and referenced resources so updates do not mix incompatible versions.
- Multi-instance deployments need consistent model visibility and a defined
  rollout and cache-coherence policy. A shared cache alone is not a consistency
  guarantee.

## Authoring and security

Local authoring runs against configured roots on the author's own backend.
Restrict authoring operations to authorized authors, bind them to loopback,
disable them by default in normal deployments, and enforce origin protections.
Resolve paths safely, including model references to translations and table
sources; reject traversal and symlink escapes. Ordinary REST requests must not
provide arbitrary file paths or URLs. The exact authoring endpoints and
credential provisioning remain open.

## Verification

Test model discovery and duplicate/error handling once their rules are
specified; local selection within configured roots; unauthorized and escaped
paths; invalid models and translations; and updates without redeployment.
Exercise unfinished-session change checks, incompatible inputs, finished
snapshot reads and multi-instance visibility against the selected policy.
