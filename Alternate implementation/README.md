# WhatsApp Tail Merger

A conservative TypeScript merger for two **plaintext Android WhatsApp SQLite databases** whose histories are almost identical and whose recent message tails diverged.

The program clones one input, maps stable logical identities across both databases, imports source-only rows while remapping local identifiers, verifies the result, and only then publishes the output. It never opens either input for writing.

> This does not decrypt or encrypt WhatsApp `.crypt*` backups. Supply decrypted/plaintext `msgstore.db`-style SQLite files. It does not copy media files from the filesystem.

## Safety model

The merger is intentionally fail-closed:

- Both inputs are captured with SQLite's online-backup API before inspection, including committed data still present in a live WAL.
- The selected base is cloned to a hidden staging file on the output filesystem.
- All merge writes and database-level verification run in one `BEGIN IMMEDIATE` transaction.
- Generated row identifiers are mapped from source values to destination values; they are never offset blindly.
- A strong unresolved reference, ambiguous logical identity, incompatible required column, duplicate message identity, failed integrity check, or incorrect message union aborts the merge.
- The final output is renamed into place only after verification and close. With `--force`, an existing output remains untouched until that point; stale `-wal`, `-shm`, and `-journal` sidecars are removed during publication.
- Input snapshot hashes and the relevant input, output, and report paths are recorded in a JSON audit report. Output and report files are created with mode `0600` where the platform supports POSIX permissions.

Keep immutable copies of both originals. Inspect the audit report and test a dry run before placing an output database on a device.

## Supported schema families

The program detects and supports compatible inputs from either of these families:

- Modern post-2021 Android schemas with a singular `message` table plus `jid` and `chat`.
- Legacy Android schemas with a plural `messages` table.

Both inputs must use the same family. They may have modest optional-table or optional-column drift, but the selected base schema defines what the output can represent. Source-only tables are reported and not imported. Base-only tables are retained.

Known device-local or derived tables such as `props`, `backup_changes`, composition drafts, and suggestion state remain base-owned. FTS structures are rebuilt or refreshed from merged message data where the recognized schema supports it.

## Requirements

- Node.js 24.4.0 or newer.
- pnpm.
- Enough free storage for two consistent input snapshots, one staging database, and SQLite temporary data.

## Install and build

```bash
pnpm install
pnpm build
```

The compiled CLI is `dist/cli.js`.

## Recommended workflow

First run the full merge and verification without retaining a database:

```bash
node dist/cli.js \
	--left /backups/device-a/msgstore.db \
	--right /backups/device-b/msgstore.db \
	--output /backups/merged/msgstore.db \
	--report /backups/merged/dry-run.report.json \
	--base left \
	--dry-run \
	--strict-conflicts \
	--log-level info
```

A dry run retains the JSON report but deletes the verified temporary database. Review at least:

- `inputs[*].snapshot_sha256`
- `base_path` and `source_path`
- `message_conflict_count` and `message_conflict_samples`
- each table's `source_rows`, `matched_rows`, `inserted_rows`, and warnings
- every field under `verification`
- top-level `warnings`

Then create the real output:

```bash
node dist/cli.js \
	--left /backups/device-a/msgstore.db \
	--right /backups/device-b/msgstore.db \
	--output /backups/merged/msgstore.db \
	--report /backups/merged/msgstore.merge-report.json \
	--base left \
	--strict-conflicts \
	--log-level info
```

The three database paths can also be positional:

```bash
node dist/cli.js left.db right.db merged.db --base newest
```

## CLI options

| Option | Meaning |
| --- | --- |
| `--left PATH` | First immutable input database. |
| `--right PATH` | Second immutable input database. |
| `--output PATH` | New merged database. It must differ from both inputs. |
| `--report PATH` | JSON report path. Defaults to `OUTPUT.merge-report.json`. |
| `--base newest\|left\|right` | Input cloned as the base and preferred for already-matching rows. Default: `newest`. |
| `--strict-conflicts` | Abort when matching messages differ in durable payload columns. |
| `--preserve-sort-ids` | Preserve source `message.sort_id` values instead of assigning imported rows their new `_id`. |
| `--dry-run` | Merge and verify, retain only the report, and delete the temporary output. |
| `--keep-partial` | Publish a failed staging database for forensic inspection when possible. Never restore such a file to WhatsApp. |
| `--force` | Replace an existing output/report after a successful merge. |
| `--log-level LEVEL` | `trace`, `debug`, `info`, `warning`, `error`, or `fatal`. |
| `--help` | Show CLI help. |
| `--version` | Show the program version. |

### Base selection

The base supplies the output schema and wins payload differences for rows that resolve to the same logical identity.

`--base newest` chooses the input with the greatest message timestamp, then the greater message count, then the left input as a deterministic tie-breaker. For a forensic or restoration workflow, an explicit `left` or `right` choice is easier to audit.

Without `--strict-conflicts`, durable differences in a shared message are counted and sampled, but the base copy remains. The source is used to add identities absent from the base, not to field-by-field reconcile two versions of one row.

## Merge model

### Stable identities

For modern databases, the central mappings are:

1. `jid` by `raw_string` when available.
2. `chat` by its remapped JID.
3. `message` by remapped chat, `from_me`, `key_id`, and remapped sender JID.
4. Child and subtype tables by declared unique keys, explicit schema-specific identities, or exact-row identity only when no generated key must be referenced downstream.

For legacy databases, the message identity is `key_remote_jid`, `key_from_me`, and `key_id`.

The planner rejects a source table when downstream rows require an identifier map but no conservative identity is available. It also rejects duplicate identity groups that would make a source-to-destination mapping ambiguous.

### Identifier remapping

Relations are discovered from, in descending confidence:

1. Declared SQLite foreign keys.
2. Reviewed schema overrides for relationships omitted by WhatsApp's schema.
3. Cascade/delete triggers.
4. Conservative naming heuristics.

Temporary mapping tables use the referenced parent key's SQLite affinity. This matters for current Android tables such as quick-reply links, which declare integer local identifiers in TEXT-affinity columns.

Recognized references are transformed through these maps before insert. Unrecognized optional `*_row_id` or `*_table_id` fields are omitted rather than copied with a potentially colliding local value. An unrecognized required identifier causes an abort. Heuristic-only orphan rows can be skipped with an explicit warning, but primary message rows are never skipped; stronger unresolved relations abort.

Several schema assumptions remain marked directly in the source with `// XXX`, including poll option indexing, reaction-pointer variation, display-message selection, and schema relationships not backed by a formal foreign key.

### Derived state and repairs

For modern schemas, the merger can:

- assign imported messages collision-free `_id` and `sort_id` values;
- remap chat display/last-message pointers;
- recompute chat message pointers from the merged rows;
- preserve base-owned reaction pointers when their target convention is uncertain;
- refresh recognized message FTS tables and readiness properties;
- restore captured triggers after bulk insertion;
- switch the completed database back to `journal_mode=DELETE` so the result is self-contained.

Use `--preserve-sort-ids` only when the target schema has a known reason to retain source-local sort identifiers.

## Verification

Before commit, the merger checks:

- `PRAGMA integrity_check`;
- explicit foreign-key violations;
- duplicate stable message identities;
- expected set-union message count versus actual output message count;
- imported modern `sort_id` consistency unless preservation was requested;
- dangling high-confidence inferred references, with bounded samples.

The report also records per-table accounting, schema drift, conservative row exclusions, conflict samples, input snapshot SHA-256 hashes, and whether the run was a dry run.

A successful report demonstrates that the program's declared invariants held. It cannot prove that every private, undocumented WhatsApp semantic in every release has been inferred correctly.

## Programmatic API

```ts
import { merge_whatsapp_databases } from "./dist/index.js";

const report = await merge_whatsapp_databases({
	left_path: "/backups/device-a/msgstore.db",
	right_path: "/backups/device-b/msgstore.db",
	output_path: "/backups/merged/msgstore.db",
	report_path: "/backups/merged/msgstore.merge-report.json",
	base_selection: "left",
	strict_conflicts: true,
	force: false,
});

console.log(report.verification);
```

The logger is optional; callers can provide the exported `MergeLogger` interface. The API throws domain-specific errors exported from `dist/index.js`, including `IncompatibleSchemaError`, `AmbiguousIdentityError`, `UnresolvedReferenceError`, `MessageConflictError`, and `VerificationError`.

## Development and tests

```bash
pnpm lint
pnpm check
pnpm test
pnpm test:smoke
```

The test suite covers modern and legacy schemas, swapped/colliding JID and row IDs, message and add-on collisions, poll options and votes, payment/invoice links, quick-reply IDs stored with TEXT affinity, strict-conflict rollback, rejection of dangling primary-message identities, failed and successful overwrite safety, stale-sidecar cleanup, dry-run cleanup, and capture of a committed uncheckpointed WAL tail.

`test/smoke.ts` is a dependency-light end-to-end suite useful when validating the SQLite merge engine itself.

## Operational limitations

- Only plaintext Android SQLite databases are accepted; `.crypt*` key extraction, decryption, and re-encryption are out of scope.
- Media files, thumbnails, avatars, stickers, and other filesystem content are not copied.
- Both databases should represent compatible releases of the same schema family. Large or novel private-schema changes should fail rather than be guessed through.
- Unknown source-only tables cannot be represented in the selected base schema.
- The tool merges database rows, not account/server state. WhatsApp may apply its own migrations or validity checks when opening a restored database.
- Stop WhatsApp before replacing any on-device database, preserve file ownership/permissions expected by the device, and retain the originals.

## Provenance

The implementation was independently written after reviewing the four supplied merger projects. Their strongest ideas—especially stable JID/chat/message mapping and explicit child-table remapping—were retained, while destructive ID offsets and unchecked `INSERT OR IGNORE` approaches were not.
