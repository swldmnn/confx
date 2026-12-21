# confX: Data Sources Specification

**Status: draft for backend integration.** Existing table semantics and
`DataSource` contracts are authoritative in [core_spec.md](core_spec.md)
section 3.12 and [session_spec.md](session_spec.md).

## Responsibilities

External table rows provide reference data such as prices and availability.
The model declares table shape; the session layer loads and validates the data
before passing it to the pure core. File-backed sources are the initial
implementation; an injected provider can later obtain data from an API or
another system without changing the model evaluator.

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
provider label. A provider-composition mechanism, identifiers and configuration
for API providers remain open; any implementation must adapt to this contract
or explicitly specify and migrate a replacement.

## File sources and overrides

The default loader accepts YAML or JSON row lists from a table's `source`,
resolved relative to a path-backed model file. An embedded model has no
filesystem base, so it requires an injected provider, explicit file overrides,
or `keepData` when deriving. Missing or unreadable sources produce
`data_source_error`; malformed or invalid table data produces `data_invalid`.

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

Ordinary HTTP requests cannot supply file paths or URLs. Any local authoring
override mechanism must be explicitly authorized and constrained to configured
roots, including referenced files and symlinks. Its API remains open.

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
tests must also cover the authoring access boundary.
