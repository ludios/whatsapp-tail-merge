## Implemented

The complete project tree is available here:

[Open the `whatsapp-tail-merger` project directory](sandbox:/mnt/data/whatsapp-tail-merger/)

Key files:

* [README and operating instructions](sandbox:/mnt/data/whatsapp-tail-merger/README.md)
* [Package configuration](sandbox:/mnt/data/whatsapp-tail-merger/package.json)
* [Public TypeScript API](sandbox:/mnt/data/whatsapp-tail-merger/src/index.ts)
* [Command-line interface](sandbox:/mnt/data/whatsapp-tail-merger/src/cli.ts)
* [Merge orchestration](sandbox:/mnt/data/whatsapp-tail-merger/src/merge.ts)
* [Transactional merge engine](sandbox:/mnt/data/whatsapp-tail-merger/src/merge_session.ts)
* [Schema and identity planner](sandbox:/mnt/data/whatsapp-tail-merger/src/planner.ts)
* [Verification logic](sandbox:/mnt/data/whatsapp-tail-merger/src/verify.ts)
* [Integration tests](sandbox:/mnt/data/whatsapp-tail-merger/test/merge.integration.test.ts)
* [Dependency-light end-to-end suite](sandbox:/mnt/data/whatsapp-tail-merger/test/smoke.ts)
* [Compiled CLI](sandbox:/mnt/data/whatsapp-tail-merger/dist/cli.js)

The final convenience `.zip` and checksum were not produced before the packaging step was interrupted. The project tree itself is complete. Its temporary `node_modules` directory contains offline test stubs rather than real installed packages; dependencies should be installed from `package.json`.

## Merge design

The program is deliberately non-destructive:

1. Snapshot both plaintext databases using Node’s SQLite backup API.
2. Inspect and compare their schemas.
3. Select or explicitly accept one database as the base.
4. Clone that base into a sibling staging file.
5. Attach the other snapshot and execute one immediate transaction.
6. Build typed source-to-destination identifier maps.
7. Import source-only logical identities and remap all recognized dependencies.
8. Repair derived chat pointers and recognized search indexes.
9. Run integrity, message-union, and dangling-reference verification.
10. Close the database before atomically publishing it and its JSON report.

Node documents its SQLite backup operation as suitable while the source database remains usable; the implementation also passed a local test involving a committed but uncheckpointed WAL tail. ([Node.js][1])

The merger supports both:

* Modern schemas centered on singular `message`, `jid`, and `chat` tables.
* Older schemas centered on plural `messages`.

Modern message identity is based on remapped chat identity, `from_me`, `key_id`, and sender identity—not on local `_id` values. Generated IDs are mapped table by table, so two databases may independently reuse the same numeric JID, chat, message, poll, add-on, payment, or quick-reply IDs without cross-linking the wrong rows.

Shared logical rows use **base-wins** payload semantics. Durable differences are recorded in the JSON report; `--strict-conflicts` turns relevant differences into a complete rollback rather than arbitrarily choosing data.

Unknown optional `*_row_id` and `*_table_id` fields are omitted instead of importing unsafe local numbers. Unknown required references, ambiguous identities, missing primary-message dependencies, failed integrity checks, or an incorrect message union abort the transaction.

## Documented uncertainties

The implementation contains explicit `// XXX` annotations for schema-dependent assumptions, including:

* Ambiguous relationships not declared by SQLite foreign keys.
* Unsuffixed payment references such as `invoice_transactions.pay_transaction_id`.
* Text-affinity quick-reply identifier columns.
* B-call message relationships.
* Chat sorting and last-message pointer semantics.
* Reaction pointer variations.
* Recognized FTS property keys.
* The display-message predicate used when reconstructing chat pointers.
* Poll quiz answer representation.

In particular, `message_poll.correct_option_id` is preserved as a scalar option index rather than remapped as a database row ID. This is consistent with current reverse-engineered WhatsApp metadata, which describes an ordered `pollOptions` collection and a `correctOptionIndex` field. ([GitHub][2])

## Verification completed

The following checks passed:

* Source TypeScript typecheck.
* Test TypeScript typecheck.
* Dependency-light modern-schema end-to-end suite.
* Dependency-light legacy plural-`messages` suite.
* Populated regression using the supplied 2025-era WhatsApp schema.
* Compiled CLI syntax and end-to-end regression.
* Committed, uncheckpointed WAL capture.
* Strict-conflict rollback.
* Dry-run cleanup.
* Failed and successful forced-output replacement.
* Stale `-wal`, `-shm`, and `-journal` cleanup.
* Swapped and colliding JID, chat, message, add-on, poll, reaction, payment, invoice, quick-reply, and keyword IDs.
* Shared poll options with differing vote totals.
* Shared reporting metadata with differing mutable tokens.
* Rejection of unresolved primary-message dependencies.
* Input-file immutability checks.

The compiled production-schema regression produced:

* 29 imported dependent rows.
* Expected message union: 5.
* Actual message union: 5.
* Zero reported conflicts.
* Zero dangling inferred references.
* Zero warnings.
* `PRAGMA integrity_check = ok`.
* Final `journal_mode = delete`.
* Byte-identical input files.
* Output database and report permissions of `0600`.

The real packaged Vitest and Oxlint commands could not execute in this environment because `pnpm` was unavailable and the configured package registry did not contain the requested dependencies. Their configurations and test suites are included. The TypeScript checks, dependency-light suite, populated supplied-schema regression, and compiled-CLI regression all ran successfully.

## Operational boundary

This operates on **plaintext SQLite databases**. It does not decrypt or re-encrypt `.crypt*` WhatsApp backups, and it does not merge or copy the media filesystem.

The recommended first operation is a strict dry run while retaining both original databases. The exact command-line options and recovery guidance are in the [README](sandbox:/mnt/data/whatsapp-tail-merger/README.md).

[1]: https://nodejs.org/docs/latest-v24.x/api/sqlite.html "SQLite | Node.js v24.18.1 Documentation"
[2]: https://github.com/innovatorssoft/Baileys/blob/main/WAProto/MdStorageMsgRowOpaqueData/MdStorageMsgRowOpaqueData.proto "Baileys/WAProto/MdStorageMsgRowOpaqueData/MdStorageMsgRowOpaqueData.proto at main · innovatorssoft/Baileys · GitHub"
