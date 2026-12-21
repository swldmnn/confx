# confX: Storage and Persistence Specification

**Status: draft for backend integration.** The current session record and
injectable storage contract are defined by [session_spec.md](session_spec.md)
and the session library. This document does not define a replacement record
format or imply that a database implementation already exists.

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
semantics. The store does not evaluate the model. Listing, retention,
expiration, pagination and a separate audit-log service are not part of this
contract; their need and behavior are undecided. Existing source/data change
records are part of the stored session and must not be discarded.

## Existing file store

`JsonSessionStore` is the current default. The local directory is selected by
`storeDir`, then `CONFX_STORE`, then `./.confx/`; the CLI's `--store` supplies
the local override. Current files are stored as `<storeDir>/<sessionId>.json`;
reads also support the legacy `<storeDir>/sessions/<sessionId>.json` location.

Writes use a unique temporary file and replacement rename. Report missing
sessions as `session_not_found` and storage failures as `storage_error` in
accordance with the session contract. File replacement protects against
partially written session files but is **not** a concurrency-control mechanism.
No automatic 30-day expiration or cleanup is specified.

## Concurrency and scaling

The existing `load`/`save` contract has no version check or lock across an
operation. Concurrent read-modify-write operations on one session can lose
updates, even on a single backend instance, or when a CLI process shares its
store. Reads can also persist observed metadata or requested refreshes.

Before deploying with concurrent writers, define the guarantee and coordinate
the entire session operation, not just individual writes. Possible future
approaches include a revision/compare-and-swap contract with conflict handling
or an appropriately scoped lock/transaction. Either requires a specified
interface and behavior change; using a transactional database merely for
`save` does not prevent stale overwrites. Cross-process and multi-instance
coordination must include all writers and appropriate failure recovery.

A future shared store must preserve the session record and its observable
semantics, support consistent access across instances, and have an explicit
migration and backup strategy. A concrete database, schema, retention policy,
locking mechanism and scaling target have not been selected.

## Security and operations

Protect session data and files using suitable filesystem or database
permissions and deployment controls. Validate session identifiers and restrict
access at the HTTP authorization boundary; possession of an identifier alone
is not authorization. Do not expose server file paths, stored credentials or
internal error details to ordinary HTTP clients. The session ownership and
retention policies remain open.

## Verification

Test store round trips for unfinished sessions, pinned data, audit metadata and
finished snapshots; missing or corrupt records; write failures; and existing
legacy reads. Test competing operations across the processes and instances
covered by any future concurrency guarantee, including CLI access where
supported. Migration tests must verify old records remain readable and
session behavior is preserved.
