# confX: Storage and Persistence Specification

**Status: v1 storage decisions recorded; backend integration is not implemented.**
The current session record and injectable storage contract are defined by
[session_spec.md](session_spec.md) and the session library. The v1 backend
retains the JSON file store; no database is selected.

## Responsibility and contract

Session storage persists the complete `StoredSession`, not just a result or
finished snapshot. It includes the model source and content, user inputs and
input definitions, pinned table data and identity, model/engine and change
metadata, and a snapshot for finished sessions. Preserve existing source,
audit, data and snapshot fields when moving between stores.

The existing interface is:

```ts
interface SessionStore {
  load(sessionId: string): Promise<StoredSession>;
  save(session: StoredSession): Promise<void>;
  delete(sessionId: string): Promise<void>;
}
```

The session layer accepts an injected `store`; it owns evaluation and session
semantics. The store does not evaluate the model. Existing source/data change
records are part of the stored session and must not be discarded.

The local authoring API needs a store-backed session listing. Return paginated
summaries containing session ID, status, model/version and created/last-mutated
timestamps, newest last mutation first and session ID as the tie-breaker.
Use cursor pagination with a default page size of 50 and maximum of 100. This
listing is author-only; public guest clients have no session-list endpoint and
resume sessions using a URL/ID plus their guest credential.

## Existing file store

`JsonSessionStore` is the v1 backend store. The local directory is selected by
`storeDir`, then `CONFX_STORE`, then `./.confx/`; the CLI's `--store` supplies
the local override. Current files are stored as `<storeDir>/<sessionId>.json`;
reads also support the legacy `<storeDir>/sessions/<sessionId>.json` location.

Writes use a unique temporary file and replacement rename. Report missing
sessions as `session_not_found` and storage failures as `storage_error` in
accordance with the session contract. File replacement protects against
partially written session files but is **not** a concurrency-control mechanism.

Guest sessions are inaccessible immediately when expired. A daily cleanup
removes them at the earlier of seven days after the last successful mutation
or 30 days after session creation. GET reads do not extend retention. The
30-day guest refresh-token absolute lifetime is measured from guest-principal
creation; whether session expiry must also be capped by that principal expiry
remains an open point in [progress.md](progress.md). Legacy CLI session files
without owner/expiry metadata remain author-only and are not assigned to a
guest. No automated session-store backup/restore is provided in v1; host or
storage loss loses sessions. Operators back up model files separately.

Guest refresh-token state is persisted on the local data volume, stored as
non-reusable token verifiers, and survives backend restarts. JWT signing keys
are stable mounted secrets across restarts. Auth/session data is not backed up
by the v1 policy.

## Concurrency and scaling

The existing `load`/`save` contract has no version check or lock across an
operation. Concurrent read-modify-write operations on one session can lose
updates, even on a single backend instance, or when a CLI process shares its
store. Reads can also persist observed metadata or requested refreshes.

The v1 backend runs as one process and serializes all operations for each
session within that process. The CLI must not concurrently operate on the
backend's session directory; multiple backend instances are unsupported.
Atomic file replacement protects against partial files, not lost updates.
Cross-process and multi-instance coordination is deferred and requires
coordination across the whole session operation, not just the final write.

A future shared store must preserve the session record and its observable
semantics, support consistent access across instances, and have an explicit
migration, backup and concurrency strategy.

## Security and operations

Protect session data and files using suitable filesystem or database
permissions and deployment controls. Validate session identifiers and restrict
access at the HTTP authorization boundary; possession of an identifier alone
is not authorization. Do not expose server file paths, stored credentials or
internal error details to ordinary HTTP clients. Guest sessions are
owner-scoped. The exact placement of owner/expiry metadata (in the session
record or a separate persistent registry) is not yet decided; either design
must preserve the ownership association through session updates and restarts.

## Verification

Test store round trips for unfinished sessions, pinned data, audit metadata,
finished snapshots and guest ownership; missing or corrupt records; write
failures; legacy reads and author-only access; session listing/pagination;
expiry and cleanup; and persistence of refresh-token state across restart.
Test per-session serialization in one backend process. Do not claim safe
concurrent CLI/server or multi-instance access in v1. Migration tests must
verify old records remain readable and session behavior is preserved.
