# confX: Data Sources Specification

**Status: confined v1 file provider implemented; HTTP integration remains for M4.**
Existing table semantics and
`DataSource` contracts are authoritative in [core_spec.md](core_spec.md)
section 3.12 and [session_spec.md](session_spec.md).

## Responsibilities

External table rows provide reference data such as prices and availability.
The model declares table shape; the session layer loads and validates the data
before passing it to the pure core. File-backed sources are the initial
implementation. v1 uses file-backed providers only; API-backed providers are
deferred. The injectable `DataSource` boundary remains available for future
providers.

```yaml
tables:
  - id: products
    key: articleId
    columns:
      - {id: basePrice, type: float}
      - {id: availableQuantity, type: int}
      - {id: label, type: string}
    source: data/products.yaml
```

Each row must contain the string key and exactly the declared columns:

```yaml
- {articleId: "4711-00", basePrice: 35.9, availableQuantity: 3, label: "Birch"}
```

Keys are non-empty and unique; row order is preserved. Values must match their
declared types, with safe integers and finite floats. Missing, extra, duplicate
or wrongly typed data is rejected as `data_invalid`, not coerced or partially
accepted. Empty row lists are valid. CEL exposes the table as a map by its id,
for example `products[product].basePrice`.

## Existing provider boundary

The injected session-layer `DataSource` operates on the model as a whole:

```ts
interface DataSource {
  load(model: Model, context: {
    sessionId: string;
    reason: "start" | "refresh" | "derive";
  }): Promise<{
    tables: Record<string, unknown[]>;
    dataVersion: string | null;
  }>;
}
```

The session layer validates the returned tables, computes the data identity
and persists the pinned rows. `dataVersion` is an optional informational
provider label. Provider composition, identifiers and configuration for API providers are
deferred; any future implementation must adapt to this contract or explicitly
specify and migrate a replacement.

## File sources and overrides

The default loader accepts YAML or JSON row lists from a table's `source`,
resolved relative to a path-backed model file. In the backend, the model root
is the single configured root for models, translations and table files; all
resolved paths must remain beneath it. Symlinks are rejected beneath this root.
An embedded model has no filesystem base, so it requires an injected provider,
explicit file overrides, or `keepData` when deriving. Missing or unreadable
sources produce `data_source_error`; malformed or invalid table data produces
`data_invalid`.

Local library and CLI callers may pass per-table `dataFiles` / `--data`
overrides. Overrides apply to that call only and are not persisted as source
configuration; later refreshes use the configured source again. For an
existing session, `dataFiles` requires `refreshData`; derive cannot combine
`dataFiles` with `keepData`. Relative override paths resolve against the
working directory.

For example:

```bash
confx start models/cutToSizePanels/cutToSizePanels.yaml \
  --data products=models/cutToSizePanels/data/panels.yaml
```

Public session endpoints cannot supply file paths or URLs. The local authoring
API validates the model's declared table sources beneath the configured root.
V1 does not expose per-call table overrides. Authoring uses only declared
model table sources resolved beneath the configured model root; arbitrary
client paths and URLs are rejected. The CLI retains its existing local
`--data` override behavior.

## Session lifecycle

1. **Start:** load and validate all declared tables; persist rows and
   `DataIdentity` (`dataHash`, optional `dataVersion`, `loadedAt`).
2. **Ordinary operations:** use the pinned rows without reloading. An
   unfinished path-backed model itself is not pinned.
3. **Explicit refresh:** load and validate again before the requested
   unfinished-session operation. If the hash changes, record a `dataChanges`
   entry and return a `data_changed` notice. Inputs remain unchanged; changed
   choices and prices can create conflicts or change results. A refused finish
   can still persist its requested refresh.
4. **Finish:** embed pinned rows and their identity and history in the finished
   snapshot. Finished reads do not refresh.
5. **Derive:** load fresh data by default; `keepData` copies the source's
   pinned data, validated against the target model. A data change does not
   mutate the source session.

Failed loading or validation must be reported without saving partial data.
Exact data hashing, validation and change semantics are defined in the core
and session specifications.

## Future providers and verification

An API-backed provider requires a separately specified mapping from models to
trusted sources, credentials, timeouts, failure behavior and caching policy.
Do not let arbitrary client or model URLs select privileged outbound requests.
Caching must not bypass explicit refresh or make its freshness guarantee
ambiguous.

Test valid and invalid rows, missing sources, file overrides, injected
providers, pinning and refresh (including a refused finish), derivation with
and without `keepData`, embedded sources and failure atomicity. Integration
Tests must also cover the authoring access boundary, configured-root
confinement, symlink rejection, and author validation of declared table files.
