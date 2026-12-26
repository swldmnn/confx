# confX: Model Management Specification

**Status: internal registry and file adapters implemented; HTTP routes remain for M4.**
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

### v1 discovery contract

- The configured model root contains one directory per model, as an immediate
  child. The directory name is the case-sensitive managed model ID and must
  match the model identifier pattern. The optional model `model` field remains
  informational and need not match this ID.
- A candidate directory must contain exactly one top-level `*.yaml` file.
  Missing/ambiguous model files, invalid IDs, parse/schema/translation errors
  make that candidate invalid.
- Public listing returns valid candidates only. Author-only discovery also
  returns structured diagnostics for invalid candidates, without exposing
  absolute paths. A root with no candidates or no valid candidates returns an
  explicit catalog-unavailable error, not a successful empty list. If some
  candidates are valid, they remain discoverable while authors see diagnostics
  for the rest.
- Each directory ID identifies its one current model. The registry does not
  expose immutable revisions, selection or rollback in v1; `modelVersion`
  remains informational.
- Public summaries contain `id`, `modelVersion`, localized `name` and optional
  `description`, `defaultLocale`, supported locales and fallback information.
  Names use top-level `nameKey`/`descriptionKey` with defaults
  `model.name`/`model.description`; missing translations warn and fall back to
  the key. Public responses do not expose source paths or file contents.
- Raw model YAML, translations and table files are available only to
  authorized local authors through read-only inspection. Model discovery and
  authoring routes are described in [rest_api_spec.md](rest_api_spec.md).

## Updates and consistency

- Model files can change without deploying application code. v1 does not cache
  registry contents: requests read current files. To avoid mixed model,
  translation and table versions, operators stop the backend, replace the
  complete model bundle under the configured root, then restart it. No
  in-process hot reload or revision activation is provided.
- Unfinished path-backed sessions resolve their source and apply existing
  logic-hash, text-hash and engine-version checks. Logic or engine-major
  changes can require `force`; incompatible stored inputs cannot be forced.
  Data remains pinned unless explicitly refreshed.
- Finished sessions read their embedded snapshots. They are not repointed
  automatically when source files change. Derivation follows the session
  specification, including embedded-source and target-selection rules.
- Failed loading or validation must report an error; do not silently substitute
  a stale cached model. The stop/replace/restart publication procedure keeps
  model files and referenced resources from being updated during requests.
- Multi-instance deployments and cross-instance visibility are deferred.

The backend's internal registry provides discovery, diagnostics, managed-ID
resolution and file-backed model validation. Table providers are scoped to the
target model path for each operation, so derive and refresh use the correct
directory. Embedded targets have no file base and require pinned data or an
appropriate provider. These internal operations are not HTTP endpoints; M4 must
apply the documented authorization and response policies before exposing them.

## Authoring and security

Local authoring runs against the configured model and session roots on the
author's own backend. It is disabled by default, requires an author API key,
binds to loopback and validates the browser origin. The same backend serves
the development UI on that origin. The model root includes model files,
translations and table resources; reject traversal and all symlinks beneath
the root. Ordinary REST requests accept no arbitrary paths or URLs. The UI may
inspect source files read-only and validate declared table sources; it does
not edit source files or run model suites.

## Verification

Test directory-based discovery, invalid-candidate diagnostics, empty/unusable
catalog errors, localized metadata, root confinement, symlink rejection,
author-only source inspection, validation and updates without application-code
redeployment. Exercise unfinished-session change checks, incompatible inputs
and finished-snapshot reads. Do not claim multi-instance behavior in v1.
