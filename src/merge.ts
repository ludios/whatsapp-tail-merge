// Model-output: Claude Fable 5
//
// Tail-merge two WhatsApp-for-Android message stores (post-2021 "message"-table
// schema). The base database is copied to the output path, then every message
// (and its satellite rows) that exists only in the other database is inserted
// into the copy with all row-id references remapped.
//
// The approach borrows from four prior projects:
// - natario1/whatsapp-database-merger: explicit ref/unique modeling per table.
// - salozubz+tvulin WhatsApp-Db-Merger: column-name conventions for refs,
//   trigger drop/restore, chat/props post-fixes.
// - SenCodeMaker's SQL scripts: pure INSERT..SELECT bulk copies.
// - EkriirkE's WAMerge.py: tail-merge by message key instead of full rebuild.

import { existsSync, rmSync } from "node:fs";
import Database from "better-sqlite3";
import { A } from "ayy";
import { getLogger } from "@logtape/logtape";

const log = getLogger(["wa_tail_merge"]);

/** Raised for expected, user-facing failures (bad inputs, schema mismatch). */
export class MergeError extends Error {
	override name = "MergeError";
}

export interface MergeOptions {
	/** Path to the base msgstore.db; the merge result starts as a copy of it. */
	base_path: string;
	/** Path to the diverged msgstore.db whose extra tail gets merged in. */
	other_path: string;
	/** Path the merged database is written to. Must not already exist. */
	out_path: string;
	/**
	 * Rewrite message.sort_id for the whole table so per-chat display order
	 * follows (timestamp, _id) even when the two tails interleave in time.
	 * Default: only done when an inserted message actually lands out of order.
	 */
	force_sort_renumber?: boolean;
	/** Run VACUUM on the output after a successful merge. Default true. */
	vacuum?: boolean;
}

export interface TableReport {
	/** Rows inserted into the output database for this table. */
	inserted: number;
	/** Source rows recognized as already present (matched, not copied). */
	matched: number;
	/**
	 * Source rows not copied because a ref column the output schema declares
	 * NOT NULL dangles: the parent row is missing even in the other database
	 * (e.g. messages left behind by an imperfectly cascaded chat deletion),
	 * so the row is an invisible orphan there and cannot exist in the output.
	 */
	skipped: number;
}

export interface MergeReport {
	/** Per-table insert/match counts, in processing order. */
	tables: Map<string, TableReport>;
	/** Tables present in both databases with source rows that were not merged. */
	skipped_nonempty_tables: string[];
	/** Whether the global sort_id renumbering pass ran. */
	renumbered_sort_ids: boolean;
	/** Chats that received at least one new message. */
	touched_chats: number;
	/**
	 * Matched messages whose timestamp/message_type/text_data differ between
	 * the two databases (edits or revokes seen by only one device — or a
	 * mismatched pair of input files). The base's version is kept.
	 */
	matched_message_diffs: number;
}

/**
 * Maps a column-name pattern to the table whose _id space that column lives
 * in. Derived from a real 2025-03 schema (244 tables): e.g. message_row_id
 * appears in 140 tables, *jid_row_id variants in ~60. business_owner_jid and
 * seller_jid are INTEGER jid refs despite the name (verified in the schema).
 * First matching rule wins.
 */
const REF_RULES: readonly { pattern: RegExp; parent: string }[] = [
	{ pattern: /^(?:.*_)?jid_row_id$/,                        parent: "jid" },
	{ pattern: /^lid_row_id$/,                                parent: "jid" },
	{ pattern: /^(?:business_owner|seller)_jid$/,             parent: "jid" },
	{ pattern: /^(?:.*_)?chat_row_id$/,                       parent: "chat" },
	{ pattern: /^(?:.*_)?message_row_id$/,                    parent: "message" },
	{ pattern: /^(?:.*_)?message_table_id$/,                  parent: "message" },
	{ pattern: /^message_add_on_row_id$/,                     parent: "message_add_on" },
	{ pattern: /^call_log_row_id$/,                           parent: "call_log" },
	// The plural is NOT call_log: missed_call_log_participant.call_logs_row_id
	// references missed_call_logs._id, per the app's own cascade trigger
	// (missed_call_logs_bd_for_missed_call_log_participant_trigger).
	{ pattern: /^call_logs_row_id$/,                          parent: "missed_call_logs" },
	{ pattern: /^call_link_row_id$/,                          parent: "call_link" },
	{ pattern: /^bcall_session_row_id$/,                      parent: "bcall_session" },
	// label_id, not *_row_id: labeled_messages/labeled_jid point at labels._id.
	// pay_transaction_id is pay_transaction._id (invoice_transactions), unlike
	// the TEXT payment_transaction_id protocol ids elsewhere.
	{ pattern: /^label_id$/,                                  parent: "labels" },
	{ pattern: /^pay_transaction_id$/,                        parent: "pay_transaction" },
	{ pattern: /^reporting_info_row_id$/,                     parent: "reporting_info" },
	{ pattern: /^composition_row_id$/,                        parent: "composition" },
	{ pattern: /^group_participant(?:_user)?_row_id$/,        parent: "group_participant_user" },
	{ pattern: /^vcard_row_id$/,                              parent: "message_vcard" },
	{ pattern: /^message_media_interactive_annotation_row_id$/, parent: "message_media_interactive_annotation" },
	{ pattern: /^message_poll_option_id$/,                    parent: "message_poll_option" },
	// XXX: message_poll.correct_option_id is deliberately absent: despite the
	// name it is an option *index*, not a message_poll_option._id — WhatsApp's
	// protocol metadata models polls as an ordered pollOptions list with a
	// correctOptionIndex (see Baileys' MdStorageMsgRowOpaqueData.proto), so it
	// must be copied verbatim, never remapped.
];

/**
 * Anchor (ownership) overrides where the name conventions alone would
 * mislead.
 */
const ANCHOR_OVERRIDES: ReadonlyMap<string, string> = new Map([
	// One row per (child, parent) association; the row exists because the
	// child message exists.
	["message_association", "child_message_row_id"],
	// A draft belongs to its chat; its quoted_message_row_id is incidental.
	["composition",         "chat_row_id"],
]);

/**
 * Tables never copied from the other database.
 * XXX: receipts / message_thumbnails / messages_quotes / group_participants*
 * are pre-2021 legacy twins that modern versions keep around; WAMerge.py still
 * copies `receipts`, but I could not confirm current builds read it, so it is
 * skipped here (a non-empty skip is reported).
 * XXX: media_refs holds per-path refcounts that this merge does not bump;
 * WhatsApp appears to tolerate stale refcounts, but this is unverified.
 * XXX: status/status_list rows are keyed per contact and conflict with the
 * base's rows; statuses expire within 24h, so they are skipped.
 */
const SKIP_TABLES = new Set([
	"sqlite_sequence", "android_metadata", "props", "backup_changes",
	"receipts", "message_thumbnails", "messages_quotes",
	"group_participants", "group_participants_history", "frequents", "frequent",
	"media_refs", "status", "status_list", "user_device", "user_device_info",
	"deleted_chat_job",
]);

/** Table-name patterns never copied (search indexes get rebuilt by the app). */
const SKIP_PATTERNS: readonly RegExp[] = [/fts/];

/**
 * Tables with no row-id refs at all, merged by their own content-addressed
 * key in a dedicated pass instead of the anchor machinery.
 */
const CONTENT_KEYED_TABLES = new Set(["media_hash_thumbnail"]);

/** Chat columns that point into message/message_add_on id spaces. */
const CHAT_MSG_REF = /(?:message_row_id|message_sort_id|reaction_row_id)$/;

/**
 * Satellites whose ids are referenced from tables anchored on a *different*
 * root: message_add_on_poll_vote_selected_option (anchored on the vote
 * add-on) points into message_poll_option (anchored on the poll message).
 * Copying alone maps only rows whose own anchor is new, so for these tables
 * the id map is additionally filled with *matched* rows — src rows
 * identified with an existing base row via the listed columns (refs compared
 * after remapping). A vote cast on the other phone for a poll both
 * databases share then points at the base's copy of that option.
 * XXX: message_poll_option.vote_total is a cached tally; merged-in votes do
 * not bump it here, assuming the app recounts from the vote add-ons.
 */
const SATELLITE_MATCH_KEYS: ReadonlyMap<string, readonly string[]> = new Map([
	["message_poll_option", ["message_row_id", "option_sha256"]],
	// invoice_transactions.pay_transaction_id may point at a transaction whose
	// own message both databases share; `id` is the app's UNIQUE global
	// transaction id (message_payment_transaction_id_index).
	["pay_transaction",     ["id"]],
]);

/**
 * Per-recipient receipt tables, keyed by (anchor, recipient): the other
 * database may hold rows for anchors both databases share — a delivery/read
 * receipt that arrived while only the other phone was active. Rows for
 * these tables are also copied for *matched* anchors when the base lacks
 * the key; WhatsApp's own UNIQUE indexes (receipt_user_index,
 * receipt_device_index, message_add_on_receipt_device_index) are the keys,
 * so no duplicates are possible, and the base's row wins when both devices
 * recorded the same receipt.
 */
const DIFF_MERGE_TABLES: ReadonlyMap<string, readonly string[]> = new Map([
	["receipt_user",                  ["message_row_id", "receipt_user_jid_row_id"]],
	["receipt_device",                ["message_row_id", "receipt_device_jid_row_id"]],
	["message_add_on_receipt_device", ["message_add_on_row_id", "receipt_device_jid_row_id"]],
]);

/**
 * A message row counts as "displayable" for chat preview purposes.
 * Condition lifted from WhatsApp-Db-Merger's fix_chat.
 * @param alias SQL alias of the message table in the surrounding query.
 * @returns SQL boolean expression.
 */
function displayable_sql(alias: string): string {
	return `(${alias}.message_type NOT IN (0, 7) OR (${alias}.message_type = 0 AND ${alias}.text_data IS NOT NULL))`;
}

/**
 * @param name Identifier straight out of sqlite_master / pragma output.
 * @returns The identifier double-quoted for safe embedding in SQL.
 */
function quote_ident(name: string): string {
	A(!name.includes("\0"), "identifier contains NUL");
	return `"${name.replaceAll(`"`, `""`)}"`;
}

/**
 * @param path Filesystem path destined for an ATTACH statement.
 * @returns The path as a single-quoted SQL string literal.
 */
function quote_path(path: string): string {
	return `'${path.replaceAll("'", "''")}'`;
}

/**
 * @param t0 performance.now() at the start of the measured span.
 * @returns Whole milliseconds elapsed since t0.
 */
function ms_since(t0: number): number {
	return Math.round(performance.now() - t0);
}

/**
 * Exported so the tests can audit the rules against the schema's own
 * cascade-DELETE triggers.
 * @param column Column name to classify.
 * @returns Name of the table whose _id space the column references, or
 *          undefined for plain data columns.
 */
export function ref_parent_of(column: string): string | undefined {
	if (column === "_id") {
		return undefined;
	}
	return REF_RULES.find((r) => r.pattern.test(column))?.parent;
}

/**
 * Performs one merge run. A class because nearly every step shares the same
 * state: the open connection (output db with the other db attached as `src`),
 * the set of id-map temp tables, and the running report.
 */
export class Merger {
	private readonly opts: MergeOptions;
	private db!: Database.Database;
	/** Whether this run created the output file (and so may delete it). */
	private owns_out = false;
	/** Path of the temporary snapshot of the other database, while it exists. */
	private snapshot_path: string | undefined;
	/** Parents for which temp."map_<parent>" (old_id, new_id, inserted) exists. */
	private readonly maps = new Set<string>();
	/** Owner ref per planned satellite, filled by plan_satellites. */
	private readonly anchors = new Map<string, { column: string; parent: string }>();
	private readonly report: MergeReport = {
		tables: new Map(),
		skipped_nonempty_tables: [],
		renumbered_sort_ids: false,
		touched_chats: 0,
		matched_message_diffs: 0,
	};
	private trigger_sql: string[] = [];
	/** Pre-merge orphan count per audited table, from snapshot_orphan_baseline. */
	private readonly orphan_baseline = new Map<string, number>();
	/** sqlite_master and pragma_table_info are static during a run; cache them. */
	private readonly names_cache    = new Map<string, string[]>();
	private readonly columns_cache  = new Map<string, string[]>();
	private readonly common_cache   = new Map<string, string[]>();
	private readonly pk_cache       = new Map<string, { name: string; type: string }[]>();
	private readonly notnull_cache  = new Map<string, Set<string>>();

	constructor(opts: MergeOptions) {
		this.opts = opts;
	}

	// ------------------------------------------------------------------
	// small db helpers
	// ------------------------------------------------------------------

	/**
	 * @param schema "main" (output) or "src" (attached other database).
	 * @returns Names of real tables (no views, no sqlite_* internals).
	 */
	private table_names(schema: string): string[] {
		let names = this.names_cache.get(schema);
		if (names === undefined) {
			const rows = this.db
				.prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
				.all() as { name: string }[];
			names = rows.map((r) => r.name);
			this.names_cache.set(schema, names);
		}
		return names;
	}

	/**
	 * @param schema "main" or "src".
	 * @param table Table to describe.
	 * @returns Column names in declaration order.
	 */
	private table_columns(schema: string, table: string): string[] {
		const key = `${schema}.${table}`;
		let columns = this.columns_cache.get(key);
		if (columns === undefined) {
			const rows = this.db
				.prepare(`SELECT name FROM pragma_table_info(?, ?)`)
				.all(table, schema) as { name: string }[];
			columns = rows.map((r) => r.name);
			this.columns_cache.set(key, columns);
		}
		return columns;
	}

	/**
	 * @param schema "main" or "src".
	 * @param table Table to describe.
	 * @returns The table's PRIMARY KEY columns (name and declared type) in key order.
	 */
	private table_pk_info(schema: string, table: string): { name: string; type: string }[] {
		const key = `${schema}.${table}`;
		let pk = this.pk_cache.get(key);
		if (pk === undefined) {
			pk = this.db
				.prepare(`SELECT name, type FROM pragma_table_info(?, ?) WHERE pk > 0 ORDER BY pk`)
				.all(table, schema) as { name: string; type: string }[];
			this.pk_cache.set(key, pk);
		}
		return pk;
	}

	/**
	 * @param schema "main" or "src".
	 * @param table Table to describe.
	 * @returns Names of the table's columns declared NOT NULL.
	 */
	private not_null_columns(schema: string, table: string): Set<string> {
		const key = `${schema}.${table}`;
		let cols = this.notnull_cache.get(key);
		if (cols === undefined) {
			const rows = this.db
				.prepare(`SELECT name FROM pragma_table_info(?, ?) WHERE "notnull" != 0`)
				.all(table, schema) as { name: string }[];
			cols = new Set(rows.map((r) => r.name));
			this.notnull_cache.set(key, cols);
		}
		return cols;
	}

	/**
	 * WhatsApp names each table's own auto-allocated key `_id` almost
	 * everywhere, but not always (message_add_on_receipt_device uses
	 * receipt_device_id), and some satellites instead reuse a parent ref as
	 * their PRIMARY KEY (invoice_transactions.message_row_id, newsletter's
	 * chat_row_id) and so have no id space of their own.
	 * @param table Table present in both databases.
	 * @returns The single-column INTEGER PRIMARY KEY that is not a ref into
	 *          another table's id space, or undefined if there is none.
	 */
	private own_id_column(table: string): string | undefined {
		const pk = this.table_pk_info("main", table);
		if (pk.length !== 1) {
			return undefined;
		}
		const { name, type } = pk[0]!;
		if (ref_parent_of(name) !== undefined || !/INT/i.test(type)) {
			return undefined;
		}
		return name;
	}

	/**
	 * @param sql Single-value query.
	 * @returns The first column of the first row.
	 */
	// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- return-only <T> keeps call sites free of `as` casts
	private scalar<T>(sql: string): T {
		const row = this.db.prepare(sql).raw().get() as unknown[];
		return row[0] as T;
	}

	/**
	 * Columns of `table` present in both databases; the merge inserts exactly
	 * these, so mild schema drift between the two files is tolerated.
	 * @param table Table present in both databases.
	 * @returns Common column names, in the output database's order.
	 */
	private common_columns(table: string): string[] {
		let cols = this.common_cache.get(table);
		if (cols !== undefined) {
			return cols;
		}
		const src = new Set(this.table_columns("src", table));
		cols = this.table_columns("main", table).filter((c) => src.has(c));
		const only_main = this.table_columns("main", table).filter((c) => !src.has(c));
		if (only_main.length > 0) {
			log.warn("table {table}: columns {columns} missing in the other db; defaults will apply", {
				table,
				columns: only_main,
			});
		}
		this.common_cache.set(table, cols);
		return cols;
	}

	/**
	 * Ensures temp."map_<parent>" exists. Alongside the old_id primary key,
	 * new_id gets its own index: renumber_sort_ids_if_needed and fix_chats
	 * look map rows up by new_id, and without the index those lookups scan
	 * the whole map per message — quadratic, ~30s at 40k messages.
	 * @param parent Table whose id space the map translates (src _id → out _id).
	 */
	private ensure_map(parent: string): void {
		if (this.maps.has(parent)) {
			return;
		}
		this.db.exec(
			`CREATE TABLE temp.${quote_ident(`map_${parent}`)} ` +
			`(old_id INTEGER PRIMARY KEY, new_id INTEGER NOT NULL, inserted INTEGER NOT NULL)`,
		);
		this.db.exec(
			`CREATE INDEX temp.${quote_ident(`map_${parent}_by_new_id`)} ON ${quote_ident(`map_${parent}`)} (new_id)`,
		);
		this.maps.add(parent);
	}

	/**
	 * SQL expression translating src-side column `column` (on alias `x`) into
	 * the output id space. NULL and non-positive sentinel values (0 and -1 are
	 * both used by WhatsApp; see WAMerge.py) pass through untouched. A positive
	 * id absent from the map becomes NULL — dangling refs are counted and
	 * warned about by the caller rather than silently invented.
	 * @param column Column name on the src row alias `x`.
	 * @returns SQL expression, and which map (if any) it consults.
	 */
	private remap_expr(column: string): { expr: string; parent: string | undefined } {
		const parent = ref_parent_of(column);
		const c = `x.${quote_ident(column)}`;
		if (parent === undefined || !this.maps.has(parent)) {
			return { expr: c, parent };
		}
		const map = `temp.${quote_ident(`map_${parent}`)}`;
		return {
			expr: `CASE WHEN ${c} IS NULL OR ${c} <= 0 THEN ${c} ELSE (SELECT new_id FROM ${map} WHERE old_id = ${c}) END`,
			parent,
		};
	}

	/**
	 * Warn about positive ref values in `table` (rows restricted by `where`,
	 * which may use alias `x`) that have no translation and will be NULLed.
	 * @param table Src table being copied.
	 * @param columns Columns that will be inserted.
	 * @param where SQL filter over src alias `x` selecting the copied rows.
	 */
	private warn_dangling_refs(table: string, columns: string[], where: string): void {
		for (const column of columns) {
			const parent = ref_parent_of(column);
			if (parent === undefined) {
				continue;
			}
			const c = `x.${quote_ident(column)}`;
			if (!this.maps.has(parent)) {
				const n = this.scalar<number>(
					`SELECT count(*) FROM src.${quote_ident(table)} x WHERE ${where} AND ${c} > 0`,
				);
				if (n > 0) {
					// XXX: no id map exists for this parent (it was not merged, e.g.
					// because one database lacks the table), so the values are copied
					// verbatim and are only correct if both databases happen to agree
					// on that table's ids.
					log.warn("table {table}.{column}: {n} refs into unmerged table {parent} copied verbatim", {
						table, column, n, parent,
					});
				}
				continue;
			}
			const map = `temp.${quote_ident(`map_${parent}`)}`;
			const n = this.scalar<number>(
				`SELECT count(*) FROM src.${quote_ident(table)} x ` +
				`WHERE ${where} AND ${c} > 0 AND NOT EXISTS (SELECT 1 FROM ${map} WHERE old_id = ${c})`,
			);
			if (n > 0) {
				if (this.not_null_columns("main", table).has(column)) {
					log.warn("table {table}.{column}: {n} refs to {parent} dangle even in the other db; column is NOT NULL, skipping those orphaned rows", {
						table, column, n, parent,
					});
				} else {
					log.warn("table {table}.{column}: {n} dangling refs to {parent} will be NULL in the output", {
						table, column, n, parent,
					});
				}
			}
		}
	}

	/**
	 * Narrows a copy filter to exclude rows that cannot exist in the output:
	 * rows whose ref would degrade to NULL (dangling, or already NULL in the
	 * other database) in a column the output schema declares NOT NULL. Such a
	 * row's parent is missing at the source — WhatsApp only reaches rows by
	 * joining through their parents, so it is an invisible orphan there, not
	 * data this merge could preserve.
	 * @param table Src table being copied.
	 * @param columns Columns that will be inserted.
	 * @param where SQL filter over src alias `x` selecting the copy candidates.
	 * @returns The narrowed filter, and how many candidate rows it excludes.
	 */
	private skip_orphan_rows(table: string, columns: string[], where: string): { where: string; skipped: number } {
		const not_null = this.not_null_columns("main", table);
		const conds: string[] = [];
		for (const column of columns) {
			const parent = ref_parent_of(column);
			if (parent === undefined || !this.maps.has(parent) || !not_null.has(column)) {
				continue;
			}
			const c = `x.${quote_ident(column)}`;
			const map = `temp.${quote_ident(`map_${parent}`)}`;
			conds.push(`(${c} IS NULL OR (${c} > 0 AND NOT EXISTS (SELECT 1 FROM ${map} WHERE old_id = ${c})))`);
		}
		if (conds.length === 0) {
			return { where, skipped: 0 };
		}
		const orphaned = conds.join(" OR ");
		const skipped = this.scalar<number>(
			`SELECT count(*) FROM src.${quote_ident(table)} x WHERE ${where} AND (${orphaned})`,
		);
		return { where: `${where} AND NOT (${orphaned})`, skipped };
	}

	// ------------------------------------------------------------------
	// setup
	// ------------------------------------------------------------------

	/**
	 * Copies base → out and other → a sibling snapshot, both via the online
	 * backup API through read-only connections: the inputs are never opened
	 * writable, so SQLite cannot leave -wal/-shm sidecars on them or
	 * checkpoint into them. The snapshot (removed when the run ends) is what
	 * gets attached as `src`.
	 */
	async open_and_attach(): Promise<void> {
		if (existsSync(this.opts.out_path)) {
			throw new MergeError(`output already exists, refusing to overwrite: ${this.opts.out_path}`);
		}
		this.owns_out = true;
		const base = new Database(this.opts.base_path, { readonly: true, fileMustExist: true });
		try {
			log.info("copying base {base} to {out}", { base: this.opts.base_path, out: this.opts.out_path });
			await base.backup(this.opts.out_path);
		} finally {
			base.close();
		}
		this.snapshot_path = `${this.opts.out_path}.other-snapshot.tmp`;
		rmSync(this.snapshot_path, { force: true });
		const other = new Database(this.opts.other_path, { readonly: true, fileMustExist: true });
		try {
			log.info("snapshotting other {other} to {snapshot}", { other: this.opts.other_path, snapshot: this.snapshot_path });
			await other.backup(this.snapshot_path);
		} finally {
			other.close();
		}
		this.db = new Database(this.opts.out_path, { fileMustExist: true });
		this.db.pragma("foreign_keys = OFF");
		this.db.pragma("journal_mode = TRUNCATE");
		this.db.exec(`ATTACH DATABASE ${quote_path(this.snapshot_path)} AS src`);
	}

	/** Removes the other-db snapshot, if one exists. */
	private remove_snapshot(): void {
		if (this.snapshot_path !== undefined) {
			rmSync(this.snapshot_path, { force: true });
			this.snapshot_path = undefined;
		}
	}

	/**
	 * Removes the output database and its SQLite sidecars — but only when
	 * this run created the output. A failed merge must not leave behind a
	 * file that looks like a finished merge.
	 */
	private remove_outputs(): void {
		if (!this.owns_out) {
			return;
		}
		for (const suffix of ["", "-journal", "-wal", "-shm"]) {
			rmSync(`${this.opts.out_path}${suffix}`, { force: true });
		}
	}

	/** Verifies both files look like healthy post-2021 message stores. */
	sanity_checks(): void {
		for (const schema of ["main", "src"]) {
			const tables = new Set(this.table_names(schema));
			if (!tables.has("message") || !tables.has("chat") || !tables.has("jid")) {
				throw new MergeError(`${schema} database lacks message/chat/jid tables; not a msgstore.db?`);
			}
			const cols = new Set(this.table_columns(schema, "message"));
			for (const c of ["chat_row_id", "from_me", "key_id", "sort_id", "timestamp"]) {
				if (!cols.has(c)) {
					throw new MergeError(`${schema} message table lacks column ${c}; pre-2021 schema is not supported`);
				}
			}
			const check = this.scalar<string>(`PRAGMA ${schema}.integrity_check`);
			if (check !== "ok") {
				throw new MergeError(`${schema} database failed integrity_check: ${check}`);
			}
			log.info("{schema}: integrity ok, {messages} messages, latest timestamp {ts}", () => ({
				schema,
				messages: this.scalar<number>(`SELECT count(*) FROM ${schema}.message`),
				ts: this.scalar<number | null>(`SELECT max(timestamp) FROM ${schema}.message`),
			}));
			const indexes = this.scalar<number>(
				`SELECT count(*) FROM ${schema}.sqlite_master WHERE type = 'index' AND sql IS NOT NULL`,
			);
			if (indexes === 0) {
				// Backup-decrypted databases carry no secondary indexes or
				// triggers (the app rebuilds them on restore); the merge only
				// relies on its own temp indexes, so this is informational.
				log.info("{schema} has no secondary indexes (typical for a backup-decrypted database)", { schema });
			}
		}
	}

	/**
	 * Drops all triggers on the output for the duration of the merge (restored
	 * afterwards). WhatsApp's own FTS/cascade triggers firing on bulk inserts
	 * are a known corruption source; tvulin's fork exists largely because the
	 * original script mangled multi-line triggers.
	 */
	drop_triggers(): void {
		const rows = this.db
			.prepare(`SELECT name, sql FROM main.sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL`)
			.all() as { name: string; sql: string }[];
		this.trigger_sql = rows.map((r) => r.sql);
		for (const r of rows) {
			this.db.exec(`DROP TRIGGER ${quote_ident(r.name)}`);
		}
		log.info("dropped {n} triggers for the duration of the merge", { n: rows.length });
	}

	/** Recreates the triggers captured by drop_triggers. */
	restore_triggers(): void {
		for (const sql of this.trigger_sql) {
			this.db.exec(sql);
		}
		log.info("restored {n} triggers", { n: this.trigger_sql.length });
	}

	// ------------------------------------------------------------------
	// root tables (each gets a full old→new id map)
	// ------------------------------------------------------------------

	/**
	 * Fails with a clear error when the identity join would tie any source
	 * row to several base rows, or several source rows to one base row;
	 * either way an id map would silently glue unrelated rows together.
	 * Reachable in practice because UNIQUE indexes do not deduplicate NULLs
	 * (e.g. two NULL-sender messages sharing a key, or unnamed labels).
	 * @param table Table being matched.
	 * @param match SQL join condition over aliases x (src) and d (main).
	 * @param match_on Column names forming the identity, for the error text.
	 * @param id_column Row id column present on both sides.
	 * @param where Extra SQL filter over the joined rows (may use x and d).
	 */
	private assert_unambiguous_match(table: string, match: string, match_on: readonly string[], id_column = "_id", where = "1"): void {
		const t = quote_ident(table);
		const id = quote_ident(id_column);
		for (const [side, key] of [["source", `x.${id}`], ["base", `d.${id}`]] as const) {
			const n = this.scalar<number>(
				`SELECT count(*) FROM (SELECT ${key} FROM src.${t} x JOIN main.${t} d ON ${match} ` +
				`WHERE ${where} GROUP BY ${key} HAVING count(*) > 1)`,
			);
			if (n > 0) {
				throw new MergeError(
					`${table}: ${n} ${side} rows match multiple rows on (${match_on.join(", ")}); refusing to guess which is which`,
				);
			}
		}
	}

	/**
	 * Generic root merge: match src rows to existing output rows via
	 * `match_on` expressions, insert the rest with refs remapped, and record a
	 * complete id map either way.
	 * @param table Root table name (must have an `_id` primary key).
	 * @param match_on Column names forming the dedup key; ref columns among
	 *                 them are compared after remapping.
	 * @param order_by Src-side ORDER BY for inserted rows (stable ids).
	 * @param null_columns Columns to NULL on insert (fixed by later passes).
	 */
	private merge_root(table: string, match_on: string[], order_by: string, null_columns: RegExp | null): void {
		const t = quote_ident(table);
		this.ensure_map(table);
		const map = `temp.${quote_ident(`map_${table}`)}`;
		const match = match_on
			.map((c) => `d.${quote_ident(c)} IS ${this.remap_expr(c).expr}`)
			.join(" AND ");
		this.assert_unambiguous_match(table, match, match_on);
		this.db.exec(
			`INSERT INTO ${map} (old_id, new_id, inserted) ` +
			`SELECT x._id, d._id, 0 FROM src.${t} x JOIN main.${t} d ON ${match}`,
		);
		const matched = this.scalar<number>(`SELECT count(*) FROM ${map}`);

		const columns = this.common_columns(table).filter((c) => c !== "_id");
		const warnable = columns.filter((c) => null_columns === null || !null_columns.test(c));
		this.warn_dangling_refs(table, warnable, `x._id NOT IN (SELECT old_id FROM ${map})`);
		const { where, skipped } = this.skip_orphan_rows(table, warnable, `x._id NOT IN (SELECT old_id FROM ${map})`);
		this.db.exec(
			`CREATE TABLE temp.pending AS ` +
			`SELECT x._id AS old_id, ` +
			`  (SELECT coalesce(max(_id), 0) FROM main.${t}) + row_number() OVER (ORDER BY ${order_by}) AS new_id ` +
			`FROM src.${t} x WHERE ${where}`,
		);
		const exprs = columns.map((c) => {
			if (null_columns !== null && null_columns.test(c)) {
				return "NULL";
			}
			return this.remap_expr(c).expr;
		});
		const inserted = this.db
			.prepare(
				`INSERT INTO main.${t} (_id, ${columns.map(quote_ident).join(", ")}) ` +
				`SELECT p.new_id, ${exprs.join(", ")} ` +
				`FROM temp.pending p JOIN src.${t} x ON x._id = p.old_id`,
			)
			.run().changes;
		this.db.exec(`INSERT INTO ${map} SELECT old_id, new_id, 1 FROM temp.pending`);
		this.db.exec(`DROP TABLE temp.pending`);

		const total = this.scalar<number>(`SELECT count(*) FROM src.${t}`);
		A.eq(matched + inserted + skipped, total, `${table}: matched ${matched} + inserted ${inserted} + skipped ${skipped} != ${total} source rows`);
		this.report.tables.set(table, { inserted, matched, skipped });
		this.log_root_result(table, matched, inserted, skipped);
	}

	/**
	 * @param table Root table just merged.
	 * @param matched Rows identified with existing base rows.
	 * @param inserted Rows copied in.
	 * @param skipped Orphaned rows excluded by skip_orphan_rows.
	 */
	private log_root_result(table: string, matched: number, inserted: number, skipped: number): void {
		if (skipped > 0) {
			log.info("root {table}: matched {matched}, inserted {inserted}, skipped {skipped} orphaned rows", {
				table, matched, inserted, skipped,
			});
		} else {
			log.info("root {table}: matched {matched}, inserted {inserted}", { table, matched, inserted });
		}
	}

	/** jid: identity is the raw_string (index verified UNIQUE in real schemas). */
	merge_jid(): void {
		this.merge_root("jid", ["raw_string"], "x._id", null);
	}

	/**
	 * chat: identity is the (remapped) jid. Message-pointing columns are
	 * NULLed on insert — messages do not exist yet — and repaired in
	 * fix_chats(); this also breaks the chat↔message reference cycle.
	 */
	merge_chat(): void {
		this.merge_root("chat", ["jid_row_id"], "x._id", CHAT_MSG_REF);
	}

	/** Group membership; identity per (group, user) as in the app's own index. */
	merge_group_participant_user(): void {
		if (this.both_have("group_participant_user")) {
			this.merge_root("group_participant_user", ["group_jid_row_id", "user_jid_row_id"], "x._id", null);
		}
	}

	/**
	 * jid_map links @lid identities to phone-number jids (rolling out since
	 * ~2024) and has no _id of its own; missing pairs are inserted directly.
	 * XXX: jid_map.sort_id is copied verbatim; its semantics are undocumented.
	 */
	merge_jid_map(): void {
		if (!this.both_have("jid_map")) {
			return;
		}
		const columns = this.common_columns("jid_map");
		const exprs = columns.map((c) => this.remap_expr(c).expr);
		const lid = this.remap_expr("lid_row_id").expr;
		const jid = this.remap_expr("jid_row_id").expr;
		const missing = `NOT EXISTS (SELECT 1 FROM main.jid_map d WHERE d.lid_row_id IS ${lid} AND d.jid_row_id IS ${jid})`;
		const { where, skipped } = this.skip_orphan_rows("jid_map", columns, missing);
		const inserted = this.db
			.prepare(
				`INSERT INTO main.jid_map (${columns.map(quote_ident).join(", ")}) ` +
				`SELECT ${exprs.join(", ")} FROM src.jid_map x WHERE ${where}`,
			)
			.run().changes;
		this.report.tables.set("jid_map", { inserted, matched: 0, skipped });
		if (skipped > 0) {
			log.info("jid_map: inserted {inserted} lid↔jid pairs, skipped {skipped} orphaned", { inserted, skipped });
		} else {
			log.info("jid_map: inserted {inserted} lid↔jid pairs", { inserted });
		}
	}

	/** Call links (group-call join tokens); identity is the UNIQUE token. */
	merge_call_link(): void {
		if (this.both_have("call_link")) {
			this.merge_root("call_link", ["token"], "x._id", null);
		}
	}

	/** Broadcast-call session store; identity is the UNIQUE session_id. */
	merge_bcall_session(): void {
		if (this.both_have("bcall_session")) {
			this.merge_root("bcall_session", ["session_id"], "x._id", null);
		}
	}

	/**
	 * Business chat labels; identity is the label name. The schema declares
	 * no UNIQUE index here, so duplicated or NULL names on either side trip
	 * the ambiguity guard instead of merging wrongly.
	 */
	merge_labels(): void {
		if (this.both_have("labels")) {
			this.merge_root("labels", ["label_name"], "x._id", null);
		}
	}

	/** Call history; identity per the app's call_log_key_index. */
	merge_call_log(): void {
		if (this.both_have("call_log")) {
			this.merge_root("call_log", ["jid_row_id", "from_me", "call_id", "transaction_id"], "x.timestamp, x._id", null);
		}
	}

	/**
	 * message and message_add_on share their dedup key: the app's own UNIQUE
	 * index (chat_row_id, from_me, key_id, sender_jid_row_id). NULL and 0
	 * both mean "no specific sender" and are matched as equal — the two
	 * databases were written independently and may encode it differently,
	 * and a missed match here would duplicate a shared message; genuine
	 * NULL/0 twin rows trip the ambiguity guard instead. sort_id is set to
	 * the new _id at insert (WAMerge.py does the same); interleaving is
	 * handled afterwards by renumber_sort_ids_if_needed. Rows whose chat is
	 * gone even at the source (real databases contain such orphans, left by
	 * imperfectly cascaded chat deletions) are skipped via skip_orphan_rows:
	 * chat_row_id is NOT NULL, so they cannot exist in the output.
	 * @param table "message" or "message_add_on".
	 */
	merge_message_like(table: string): void {
		if (!this.both_have(table)) {
			return;
		}
		const has_sort = this.table_columns("main", table).includes("sort_id");
		const t = quote_ident(table);
		this.ensure_map(table);
		const map = `temp.${quote_ident(`map_${table}`)}`;
		const chat_expr = this.remap_expr("chat_row_id").expr;
		const sender_expr = this.remap_expr("sender_jid_row_id").expr;
		const match =
			`d.chat_row_id = ${chat_expr} AND d.from_me = x.from_me ` +
			`AND d.key_id = x.key_id AND coalesce(d.sender_jid_row_id, 0) = coalesce(${sender_expr}, 0)`;
		this.assert_unambiguous_match(table, match, ["chat_row_id", "from_me", "key_id", "sender_jid_row_id"]);
		this.db.exec(
			`INSERT INTO ${map} (old_id, new_id, inserted) ` +
			`SELECT x._id, d._id, 0 FROM src.${t} x JOIN main.${t} d ON ${match}`,
		);
		const matched = this.scalar<number>(`SELECT count(*) FROM ${map}`);

		const skip = new Set(["_id", "sort_id"]);
		const columns = this.common_columns(table).filter((c) => !skip.has(c));
		const unmatched = `x._id NOT IN (SELECT old_id FROM ${map})`;
		this.warn_dangling_refs(table, columns, unmatched);
		const { where, skipped } = this.skip_orphan_rows(table, columns, unmatched);
		this.db.exec(
			`CREATE TABLE temp.pending AS ` +
			`SELECT x._id AS old_id, ` +
			`  (SELECT coalesce(max(_id), 0) FROM main.${t}) + row_number() OVER (ORDER BY x.timestamp, x._id) AS new_id ` +
			`FROM src.${t} x WHERE ${where}`,
		);
		const exprs = columns.map((c) => this.remap_expr(c).expr);
		const sort_cols = has_sort ? `, sort_id` : ``;
		const sort_vals = has_sort ? `, p.new_id` : ``;
		const inserted = this.db
			.prepare(
				`INSERT INTO main.${t} (_id${sort_cols}, ${columns.map(quote_ident).join(", ")}) ` +
				`SELECT p.new_id${sort_vals}, ${exprs.join(", ")} ` +
				`FROM temp.pending p JOIN src.${t} x ON x._id = p.old_id`,
			)
			.run().changes;
		this.db.exec(`INSERT INTO ${map} SELECT old_id, new_id, 1 FROM temp.pending`);
		this.db.exec(`DROP TABLE temp.pending`);

		const total = this.scalar<number>(`SELECT count(*) FROM src.${t}`);
		A.eq(matched + inserted + skipped, total, `${table}: matched ${matched} + inserted ${inserted} + skipped ${skipped} != ${total} source rows`);
		this.report.tables.set(table, { inserted, matched, skipped });
		this.log_root_result(table, matched, inserted, skipped);
	}

	/**
	 * Counts matched messages whose durable content differs between the two
	 * databases. The merge keeps the base's version either way; the count
	 * tells the operator whether the fork also *diverged in place* (message
	 * edits or revokes applied on one device only) — or whether the two
	 * files do not actually share the history they were assumed to share.
	 */
	count_matched_message_diffs(): void {
		const durable = ["timestamp", "message_type", "text_data"]
			.filter((c) => this.common_columns("message").includes(c));
		if (durable.length === 0) {
			return;
		}
		const differs = durable.map((c) => `d.${quote_ident(c)} IS NOT x.${quote_ident(c)}`).join(" OR ");
		const n = this.scalar<number>(
			`SELECT count(*) FROM temp.map_message p ` +
			`JOIN src.message x ON x._id = p.old_id ` +
			`JOIN main.message d ON d._id = p.new_id ` +
			`WHERE p.inserted = 0 AND (${differs})`,
		);
		this.report.matched_message_diffs = n;
		if (n > 0) {
			log.warn("{n} shared messages differ in {columns} between the databases; keeping the base's version", {
				n, columns: durable,
			});
		}
	}

	// ------------------------------------------------------------------
	// satellite tables
	// ------------------------------------------------------------------

	/**
	 * @param table Candidate name.
	 * @returns Whether both databases have the table.
	 */
	private both_have(table: string): boolean {
		return this.table_names("main").includes(table) && this.table_names("src").includes(table);
	}

	/**
	 * Chooses the column that decides which rows of a satellite belong to
	 * the merged tail: the ref to the row's *owner*. Parent priority runs
	 * from most to least specific — the message-ish roots, then satellite
	 * parents (a mention row belongs to its composition, not to the
	 * mentioned jid), then chat, then the remaining roots, with jid last:
	 * nearly every table carries some jid ref that is not ownership. Within
	 * one parent, a column named exactly `<parent>_row_id` beats prefixed
	 * variants (message_comment lives with its own message_row_id, not with
	 * parent_message_row_id).
	 * @param table Table being classified (consults ANCHOR_OVERRIDES).
	 * @param columns The table's columns.
	 * @param anchorable Parents that will own an id map by copy time.
	 * @param roots Subset of anchorable whose maps come from root merges.
	 * @returns Anchor column and its parent, or undefined if unanchored.
	 */
	private anchor_of(
		table: string,
		columns: string[],
		anchorable: ReadonlySet<string>,
		roots: ReadonlySet<string>,
	): { column: string; parent: string } | undefined {
		const override = ANCHOR_OVERRIDES.get(table);
		if (override !== undefined && columns.includes(override)) {
			const parent = ref_parent_of(override);
			if (parent !== undefined && anchorable.has(parent)) {
				return { column: override, parent };
			}
		}
		const first = ["message", "message_add_on", "call_log"];
		const satellites = [...anchorable].filter((p) => !roots.has(p)).toSorted();
		const rest = [...roots].filter((p) => !first.includes(p) && p !== "chat" && p !== "jid").toSorted();
		const priority = [...first, ...satellites, "chat", ...rest, "jid"];
		for (const parent of priority) {
			if (!anchorable.has(parent)) {
				continue;
			}
			const refs = columns.filter((c) => ref_parent_of(c) === parent);
			if (refs.length === 0) {
				continue;
			}
			const exact = refs.find((c) => c === `${parent}_row_id`);
			return { column: exact ?? refs[0]!, parent };
		}
		return undefined;
	}

	/**
	 * Satellite tables to copy: those whose owner ("anchor") will have an id
	 * map by copy time. Roots always do; a satellite qualifies as a parent
	 * once it is itself copyable and owns an id column, so copyability is a
	 * closure (annotation → vertex, composition → media/mention, …).
	 * Anchors are then chosen against the complete closure, and the result
	 * is topologically ordered so a table whose refs point at another
	 * satellite (message_vcard_jid → message_vcard, vertices → annotations)
	 * is processed after its parent.
	 * @returns Table names in safe processing order.
	 */
	plan_satellites(): string[] {
		const roots = new Set(this.maps.keys());
		const merged_roots = new Set(this.report.tables.keys());
		const shared = this.table_names("main").filter((t) =>
			this.table_names("src").includes(t) &&
			!merged_roots.has(t) &&
			!SKIP_TABLES.has(t) &&
			!SKIP_PATTERNS.some((p) => p.test(t)),
		);
		const candidates = new Map<string, string[]>();
		const anchorable = new Set(roots);
		let grew = true;
		while (grew) {
			grew = false;
			for (const t of shared) {
				if (candidates.has(t)) {
					continue;
				}
				const columns = this.common_columns(t);
				if (!columns.some((c) => {
					const p = ref_parent_of(c);
					return p !== undefined && anchorable.has(p);
				})) {
					continue;
				}
				candidates.set(t, columns);
				const own_id = this.own_id_column(t);
				if (own_id !== undefined && columns.includes(own_id)) {
					anchorable.add(t);
				}
				grew = true;
			}
		}
		for (const t of shared) {
			if (!candidates.has(t) && !CONTENT_KEYED_TABLES.has(t)) {
				this.note_skip(t);
			}
		}
		for (const [t, columns] of candidates) {
			const anchor = this.anchor_of(t, columns, anchorable, roots);
			A(anchor !== undefined, `candidate ${t} lost its anchor`);
			this.anchors.set(t, anchor);
			log.debug("planned satellite {table}: anchored on {column} → {parent}", {
				table: t, column: anchor.column, parent: anchor.parent,
			});
		}
		// Kahn toposort over "T references candidate U" edges.
		const order: string[] = [];
		const pending = new Map([...candidates.keys()].map((t) => [t, 0] as const));
		const deps = new Map<string, string[]>();
		for (const [t, columns] of candidates) {
			const parents = new Set(
				columns.map(ref_parent_of).filter((p): p is string => p !== undefined && candidates.has(p) && p !== t),
			);
			deps.set(t, [...parents]);
		}
		const degree = new Map([...deps].map(([t, parents]) => [t, parents.length] as const));
		A.eq(pending.size, degree.size);
		const queue = [...degree].filter(([, d]) => d === 0).map(([t]) => t).toSorted();
		while (queue.length > 0) {
			const t = queue.shift()!;
			order.push(t);
			const next: string[] = [];
			for (const [u, parents] of deps) {
				if (parents.includes(t)) {
					const d = degree.get(u)! - 1;
					degree.set(u, d);
					if (d === 0) {
						next.push(u);
					}
				}
			}
			queue.push(...next.toSorted());
		}
		const cyclic = [...candidates.keys()].filter((t) => !order.includes(t));
		for (const t of cyclic) {
			// XXX: satellite reference cycle; not expected in any observed schema.
			log.error("satellite {table} is part of a reference cycle and will be skipped", { table: t });
			this.note_skip(t);
		}
		return order;
	}

	/**
	 * media_hash_thumbnail is a content-addressed thumbnail store keyed by
	 * the media's file hash (message_media.file_hash joins straight onto it;
	 * WhatsApp-Chat-Exporter reads it the same way). It carries no row-id
	 * refs, so the rows referenced by the merged message_media content are
	 * copied verbatim where the base lacks the hash — without them, media
	 * merged from the other phone would render without thumbnails. Runs
	 * after the satellites so message_media is complete.
	 */
	merge_media_hash_thumbnail(): void {
		if (!this.both_have("media_hash_thumbnail") || !this.both_have("message_media")) {
			return;
		}
		const columns = this.common_columns("media_hash_thumbnail");
		if (!columns.includes("media_hash") || !this.common_columns("message_media").includes("file_hash")) {
			return;
		}
		const inserted = this.db
			.prepare(
				`INSERT INTO main.media_hash_thumbnail (${columns.map(quote_ident).join(", ")}) ` +
				`SELECT ${columns.map((c) => `x.${quote_ident(c)}`).join(", ")} FROM src.media_hash_thumbnail x ` +
				`WHERE x.media_hash IN (SELECT file_hash FROM main.message_media WHERE file_hash IS NOT NULL) ` +
				`AND x.media_hash NOT IN (SELECT media_hash FROM main.media_hash_thumbnail)`,
			)
			.run().changes;
		if (inserted > 0) {
			this.report.tables.set("media_hash_thumbnail", { inserted, matched: 0, skipped: 0 });
			log.info("media_hash_thumbnail: inserted {inserted} thumbnails for merged media", { inserted });
		}
	}

	/**
	 * Records a table we are not copying, but only bothers the report when the
	 * other database actually has rows there.
	 * @param table Skipped table present in both databases.
	 */
	private note_skip(table: string): void {
		const n = this.scalar<number>(`SELECT count(*) FROM src.${quote_ident(table)}`);
		if (n > 0) {
			this.report.skipped_nonempty_tables.push(table);
			log.debug("not merging {table} ({n} rows in the other db)", { table, n });
		}
	}

	/**
	 * Fills a satellite's id map with matched rows: src rows whose match_on
	 * columns (refs remapped) identify an existing base row. Rows with NULL
	 * in any match column stay unmatched — a NULL identity cannot be
	 * compared safely; refs to them later degrade to NULL with a warning.
	 * @param table Satellite with an own id column, listed in
	 *              SATELLITE_MATCH_KEYS.
	 * @param match_on Identity columns to compare.
	 */
	private match_satellite(table: string, match_on: readonly string[]): void {
		const t = quote_ident(table);
		const own_id = this.own_id_column(table);
		A(own_id !== undefined, `satellite ${table} has no own id to map`);
		const common = this.common_columns(table);
		if (!match_on.every((c) => common.includes(c))) {
			log.warn("satellite {table}: identity columns {match_on} missing on one side; shared rows stay unmapped", {
				table, match_on,
			});
			return;
		}
		const id = quote_ident(own_id);
		this.ensure_map(table);
		const map = `temp.${quote_ident(`map_${table}`)}`;
		const not_null = match_on.map((c) => `x.${quote_ident(c)} IS NOT NULL`).join(" AND ");
		const match = match_on.map((c) => `d.${quote_ident(c)} IS ${this.remap_expr(c).expr}`).join(" AND ");
		this.assert_unambiguous_match(table, match, match_on, own_id, not_null);
		this.db.exec(
			`INSERT INTO ${map} (old_id, new_id, inserted) ` +
			`SELECT x.${id}, d.${id}, 0 FROM src.${t} x JOIN main.${t} d ON ${match} WHERE ${not_null}`,
		);
	}

	/**
	 * Builds temp.diff_keys for a DIFF_MERGE_TABLES table: one row per src row
	 * whose anchor is mapped (shared or new), carrying the row's remapped key
	 * columns; rows whose key the base already has are then deleted. This
	 * replaces a correlated NOT EXISTS against main whose probe went quadratic
	 * whenever main lacked a usable index — guaranteed on backup-decrypted
	 * bases, which carry no secondary indexes at all (8+ minutes on a real
	 * receipt_device). Materializing the keys under our own temp index and
	 * pinning the join order makes the anti-join linear regardless of the base
	 * schema.
	 * @param table Diff-merged satellite table.
	 * @param anchor_column The table's anchor ref column.
	 * @param amap SQL name of the anchor's id map.
	 * @param diff_key The app's UNIQUE key columns for the table.
	 * @returns SQL filter over src alias `x` selecting the rows to copy.
	 */
	private materialize_diff_candidates(table: string, anchor_column: string, amap: string, diff_key: readonly string[]): string {
		const t = quote_ident(table);
		const keys = diff_key.map((_, i) => `k${i}`);
		this.db.exec(`DROP TABLE IF EXISTS temp.diff_keys`);
		// INTEGER affinity on the key columns is load-bearing: without it the
		// planner will not probe diff_keys_by_key (affinity mismatch against
		// the INTEGER ref columns) and the DELETE below degrades to a scan of
		// diff_keys per base row. All diff keys are integer row-id refs.
		this.db.exec(`CREATE TABLE temp.diff_keys (src_rowid INTEGER PRIMARY KEY, ${keys.map((k) => `${k} INTEGER`).join(", ")})`);
		this.db.exec(
			`INSERT INTO temp.diff_keys ` +
			`SELECT x.rowid, ${diff_key.map((c) => this.remap_expr(c).expr).join(", ")} FROM src.${t} x ` +
			`WHERE x.${quote_ident(anchor_column)} IN (SELECT old_id FROM ${amap})`,
		);
		this.db.exec(`CREATE INDEX temp.diff_keys_by_key ON diff_keys (${keys.join(", ")})`);
		// CROSS JOIN pins the join order: scan the base table once, probe our
		// indexed temp keys; the planner must not be free to pick the reverse
		// order, whose inner side would be the possibly-index-less base.
		const probe = diff_key.map((c, i) => `dk.${keys[i]} IS d.${quote_ident(c)}`).join(" AND ");
		this.db.exec(
			`DELETE FROM temp.diff_keys WHERE src_rowid IN ` +
			`(SELECT dk.src_rowid FROM main.${t} d CROSS JOIN temp.diff_keys dk WHERE ${probe})`,
		);
		return `x.rowid IN (SELECT src_rowid FROM temp.diff_keys)`;
	}

	/**
	 * Copies the satellite rows belonging to newly inserted anchor rows, with
	 * every recognized ref column remapped. Tables owning an id column (`_id`
	 * or another non-ref INTEGER PRIMARY KEY) get fresh ids and an id map so
	 * grandchildren can follow; copying such a key verbatim would collide with
	 * the base's own numbering.
	 * @param table Satellite table (present in both databases).
	 */
	copy_satellite(table: string): void {
		const t0 = performance.now();
		const t = quote_ident(table);
		const columns = this.common_columns(table);
		const anchor = this.anchors.get(table);
		A(anchor !== undefined, `satellite ${table} lost its anchor`);
		log.debug("satellite {table}: examining", { table });
		const own_id = this.own_id_column(table);
		const id_column = own_id !== undefined && columns.includes(own_id) ? own_id : undefined;
		if (id_column !== undefined) {
			// Children may anchor on this table, so the (possibly empty) map
			// must exist even when nothing gets copied.
			this.ensure_map(table);
		}
		const match_key = SATELLITE_MATCH_KEYS.get(table);
		if (match_key !== undefined) {
			this.match_satellite(table, match_key);
		}
		const amap = `temp.${quote_ident(`map_${anchor.parent}`)}`;
		let diff_key = DIFF_MERGE_TABLES.get(table);
		if (diff_key !== undefined && !diff_key.every((c) => columns.includes(c))) {
			log.warn("table {table}: receipt key columns missing on one side; merging only rows of new anchors", { table });
			diff_key = undefined;
		}
		// Normally a satellite row travels only with a newly inserted anchor.
		// Receipt tables additionally copy rows of *matched* anchors when the
		// base lacks that (anchor, recipient) key.
		const candidates = diff_key === undefined
			? `x.${quote_ident(anchor.column)} IN (SELECT old_id FROM ${amap} WHERE inserted = 1)`
			: this.materialize_diff_candidates(table, anchor.column, amap, diff_key);
		const total = this.scalar<number>(`SELECT count(*) FROM src.${t} x WHERE ${candidates}`);
		if (total === 0) {
			this.db.exec(`DROP TABLE IF EXISTS temp.diff_keys`);
			log.debug("satellite {table}: nothing to copy ({ms} ms)", () => ({ table, ms: ms_since(t0) }));
			return;
		}
		this.warn_dangling_refs(table, columns, candidates);
		const { where, skipped } = this.skip_orphan_rows(table, columns, candidates);

		const data_columns = columns.filter((c) => c !== id_column);
		const exprs = data_columns.map((c) => this.remap_expr(c).expr);
		let inserted: number;
		if (id_column !== undefined) {
			const id = quote_ident(id_column);
			const map = `temp.${quote_ident(`map_${table}`)}`;
			this.db.exec(
				`CREATE TABLE temp.pending AS ` +
				`SELECT x.${id} AS old_id, ` +
				`  (SELECT coalesce(max(${id}), 0) FROM main.${t}) + row_number() OVER (ORDER BY x.${id}) AS new_id ` +
				`FROM src.${t} x WHERE ${where}`,
			);
			inserted = this.db
				.prepare(
					`INSERT INTO main.${t} (${id}, ${data_columns.map(quote_ident).join(", ")}) ` +
					`SELECT p.new_id, ${exprs.join(", ")} ` +
					`FROM temp.pending p JOIN src.${t} x ON x.${id} = p.old_id`,
				)
				.run().changes;
			this.db.exec(`INSERT INTO ${map} SELECT old_id, new_id, 1 FROM temp.pending`);
			this.db.exec(`DROP TABLE temp.pending`);
		} else {
			inserted = this.db
				.prepare(
					`INSERT INTO main.${t} (${data_columns.map(quote_ident).join(", ")}) ` +
					`SELECT ${exprs.join(", ")} FROM src.${t} x WHERE ${where}`,
				)
				.run().changes;
		}
		this.db.exec(`DROP TABLE IF EXISTS temp.diff_keys`);
		A.eq(inserted + skipped, total, `satellite ${table}: inserted ${inserted} + skipped ${skipped} != ${total} candidate rows`);
		this.report.tables.set(table, { inserted, matched: 0, skipped });
		if (skipped > 0) {
			log.info("satellite {table}: inserted {inserted} rows, skipped {skipped} orphaned (anchor {anchor}, {ms} ms)", () => ({
				table, inserted, skipped, anchor: anchor.column, ms: ms_since(t0),
			}));
		} else {
			log.info("satellite {table}: inserted {inserted} rows (anchor {anchor}, {ms} ms)", () => ({
				table, inserted, anchor: anchor.column, ms: ms_since(t0),
			}));
		}
	}

	// ------------------------------------------------------------------
	// post-fixes
	// ------------------------------------------------------------------

	/**
	 * If any inserted message is older than what the base already had, its
	 * appended _id (== sort_id) would render it at the bottom of its chat.
	 * sort_id exists precisely so display order can diverge from _id (history
	 * sync uses it), so the whole column is renumbered by (timestamp, _id).
	 * XXX: renumbering assumes nothing outside chat.* persists sort_id values;
	 * grep of the 2025-03 schema found no other consumer, but WhatsApp
	 * internals are unaudited.
	 */
	renumber_sort_ids_if_needed(): void {
		log.debug("checking whether inserted messages interleave with the base tail");
		const out_of_order = this.scalar<number>(
			`WITH pre AS (` +
			`  SELECT max(d.timestamp) AS latest FROM main.message d ` +
			`  WHERE NOT EXISTS (SELECT 1 FROM temp.map_message p WHERE p.new_id = d._id AND p.inserted = 1)` +
			`) SELECT count(*) FROM main.message m ` +
			`JOIN temp.map_message p ON p.new_id = m._id AND p.inserted = 1 ` +
			`WHERE m.timestamp < (SELECT latest FROM pre)`,
		);
		if (out_of_order === 0 && this.opts.force_sort_renumber !== true) {
			log.info("inserted messages are all newer than the base tail; keeping sort_id = _id");
			return;
		}
		log.info("renumbering sort_id for all messages ({n} inserted rows interleave with the base)", { n: out_of_order });
		this.db.exec(
			`CREATE TABLE temp.sort_order AS SELECT _id AS id, row_number() OVER (ORDER BY timestamp, _id) AS rn FROM main.message`,
		);
		this.db.exec(`CREATE UNIQUE INDEX temp.sort_order_id ON sort_order (id)`);
		this.db.exec(`UPDATE main.message SET sort_id = (SELECT rn FROM temp.sort_order WHERE id = message._id)`);
		// chat.*_message_sort_id mirrors are resynced by fix_chats, which runs
		// right after and covers every chat.
		this.db.exec(`DROP TABLE temp.sort_order`);
		this.report.renumbered_sort_ids = true;
	}

	/**
	 * Rewrites every chat.*_message_sort_id from the sort_id of the message
	 * its *_row_id twin points at. Runs over all chats: both the global
	 * sort_id renumbering and the preview repointing in fix_chats invalidate
	 * these mirrors, and an UPDATE cannot derive one SET column from another
	 * in the same statement (the RHS would see the pre-update row).
	 */
	private sync_chat_sort_columns(): void {
		const chat_columns = this.table_columns("main", "chat");
		const sort_columns = chat_columns.filter((c) => c.endsWith("_message_sort_id"));
		for (const sc of sort_columns) {
			const rc = sc.replace(/_sort_id$/, "_row_id");
			if (!chat_columns.includes(rc)) {
				continue;
			}
			this.db.exec(
				`UPDATE main.chat SET ${quote_ident(sc)} = ` +
				`(SELECT sort_id FROM main.message WHERE _id = chat.${quote_ident(rc)}) ` +
				`WHERE chat.${quote_ident(rc)} IS NOT NULL`,
			);
		}
	}

	/**
	 * For every chat that gained messages: repoint the preview columns at the
	 * newest displayable message, refresh sort_timestamp, unhide, and NULL the
	 * reaction pointers (WhatsApp-Db-Merger does the same; the app recomputes).
	 * Finishes by resyncing every chat's *_message_sort_id mirrors, covering
	 * both the repointing here and a prior global sort_id renumbering.
	 * XXX: read-state columns (last_read_*) keep the base's values, so freshly
	 * merged messages will show as unread/new until the chat is opened.
	 */
	fix_chats(): void {
		this.db.exec(
			`CREATE TABLE temp.touched AS ` +
			`SELECT DISTINCT m.chat_row_id AS chat_id FROM main.message m ` +
			`JOIN temp.map_message p ON p.new_id = m._id AND p.inserted = 1`,
		);
		this.report.touched_chats = this.scalar<number>(`SELECT count(*) FROM temp.touched`);
		const chat_columns = this.table_columns("main", "chat");
		const maybe = (column: string, value: string): string => {
			return chat_columns.includes(column) ? `${quote_ident(column)} = ${value},` : ``;
		};
		this.db.exec(
			`WITH ranked AS (` +
			`  SELECT m.chat_row_id AS chat_id, m._id AS row_id, ` +
			`    row_number() OVER (PARTITION BY m.chat_row_id ORDER BY m.timestamp DESC, m._id DESC) AS rn ` +
			`  FROM main.message m JOIN temp.touched t ON t.chat_id = m.chat_row_id ` +
			`  WHERE ${displayable_sql("m")}` +
			`), best AS (` +
			`  SELECT chat_id, row_id FROM ranked WHERE rn = 1` +
			`), ts AS (` +
			`  SELECT m.chat_row_id AS chat_id, max(m.timestamp) AS latest ` +
			`  FROM main.message m JOIN temp.touched t ON t.chat_id = m.chat_row_id ` +
			`  WHERE m.message_type != 7 GROUP BY m.chat_row_id` +
			`) UPDATE main.chat SET ` +
			`  display_message_row_id = coalesce((SELECT row_id FROM best WHERE chat_id = chat._id), display_message_row_id), ` +
			`  last_message_row_id    = coalesce((SELECT row_id FROM best WHERE chat_id = chat._id), last_message_row_id), ` +
			maybe("last_message_reaction_row_id",      `NULL`) +
			maybe("last_seen_message_reaction_row_id", `NULL`) +
			`  sort_timestamp = coalesce((SELECT latest FROM ts WHERE chat_id = chat._id), sort_timestamp), ` +
			`  hidden = 0 ` +
			`WHERE chat._id IN (SELECT chat_id FROM temp.touched)`,
		);
		this.db.exec(`DROP TABLE temp.touched`);
		this.sync_chat_sort_columns();
		log.info("repointed preview columns on {n} chats that gained messages", { n: this.report.touched_chats });
	}

	/**
	 * props: forces an FTS rebuild on next app start (fts_ready = 0), as
	 * WhatsApp-Db-Merger does. backup_changes is an incremental-backup change
	 * log whose row references are now stale, so it is emptied.
	 */
	fix_props_and_backup_changes(): void {
		if (this.table_names("main").includes("props")) {
			this.db.exec(`DELETE FROM main.props WHERE key = 'fts_index_start'`);
			this.db.exec(`UPDATE main.props SET value = 0 WHERE key = 'fts_ready'`);
		}
		if (this.table_names("main").includes("backup_changes")) {
			const n = this.db.prepare(`DELETE FROM main.backup_changes`).run().changes;
			log.info("cleared {n} stale backup_changes rows", { n });
		}
	}

	/**
	 * @param table Table to audit for rows pointing at missing messages.
	 * @returns The message-ref column the audit checks, or undefined when the
	 *          table has none (or is one whose refs are not message ids).
	 */
	private audit_column(table: string): string | undefined {
		if (table === "message" || table === "jid_map") {
			return undefined;
		}
		return this.common_columns(table).find((c) => ref_parent_of(c) === "message");
	}

	/**
	 * @param table Table present in main.
	 * @param column Message-ref column of that table.
	 * @returns Rows whose positive ref hits no main.message row.
	 */
	private count_message_orphans(table: string, column: string): number {
		return this.scalar<number>(
			`SELECT count(*) FROM main.${quote_ident(table)} x ` +
			`WHERE x.${quote_ident(column)} > 0 AND NOT EXISTS (SELECT 1 FROM main.message m WHERE m._id = x.${quote_ident(column)})`,
		);
	}

	/**
	 * Records, for every table audit() may check, how many rows point at
	 * nonexistent messages before anything is merged. Real bases contain such
	 * orphans (leftovers of deleted messages, like the other db's orphans),
	 * and the audit must not blame them on the merge. Runs before the first
	 * insert.
	 */
	snapshot_orphan_baseline(): void {
		for (const table of this.table_names("main")) {
			if (!this.both_have(table) || SKIP_TABLES.has(table) || SKIP_PATTERNS.some((p) => p.test(table))) {
				continue;
			}
			const column = this.audit_column(table);
			if (column === undefined) {
				continue;
			}
			const n = this.count_message_orphans(table, column);
			if (n > 0) {
				this.orphan_baseline.set(table, n);
				log.info("table {table}.{column}: {n} rows already orphaned in the base before the merge; the audit will ignore them", {
					table, column, n,
				});
			}
		}
	}

	/**
	 * Post-merge invariant checks; throws MergeError on any violation. Orphan
	 * counts are compared against the pre-merge baseline: the invariant is
	 * that the merge does not *create* orphans, not that the base was clean.
	 */
	audit(): void {
		const dup = this.scalar<number>(
			`SELECT count(*) FROM (SELECT 1 FROM main.message ` +
			`GROUP BY chat_row_id, from_me, key_id, coalesce(sender_jid_row_id, 0) HAVING count(*) > 1)`,
		);
		A.eq(dup, 0, "duplicate message keys after merge");
		for (const [table, r] of this.report.tables) {
			if (r.inserted === 0) {
				continue;
			}
			const anchor = this.audit_column(table);
			if (anchor === undefined) {
				continue;
			}
			const orphans = this.count_message_orphans(table, anchor) - (this.orphan_baseline.get(table) ?? 0);
			if (orphans > 0) {
				throw new MergeError(`${table}.${anchor}: ${orphans} merged rows point at nonexistent messages`);
			}
		}
		const check = this.scalar<string>(`PRAGMA main.integrity_check`);
		if (check !== "ok") {
			throw new MergeError(`merged database failed integrity_check: ${check}`);
		}
		log.info("audit passed: keys unique, no new orphans, integrity ok");
	}

	// ------------------------------------------------------------------
	// driver
	// ------------------------------------------------------------------

	/**
	 * Runs the whole pipeline inside one transaction on the output copy; the
	 * base and other databases are never written to. Any failure removes the
	 * output file — a half-made copy must not sit around looking like a
	 * finished merge — and the other-db snapshot is removed either way.
	 * @returns Counts of what was merged and what was skipped.
	 */
	async run(): Promise<MergeReport> {
		try {
			await this.open_and_attach();
			this.sanity_checks();
			this.db.exec("BEGIN IMMEDIATE");
			try {
				this.drop_triggers();
				this.snapshot_orphan_baseline();
				this.merge_jid();
				this.merge_chat();
				this.merge_group_participant_user();
				this.merge_jid_map();
				this.merge_call_link();
				this.merge_bcall_session();
				this.merge_labels();
				this.merge_call_log();
				this.merge_message_like("message");
				this.count_matched_message_diffs();
				this.merge_message_like("message_add_on");
				for (const table of this.plan_satellites()) {
					this.copy_satellite(table);
				}
				this.merge_media_hash_thumbnail();
				this.renumber_sort_ids_if_needed();
				this.fix_chats();
				this.fix_props_and_backup_changes();
				this.restore_triggers();
				this.audit();
				this.db.exec("COMMIT");
			} catch (error) {
				this.db.exec("ROLLBACK");
				throw error;
			}
			if (this.opts.vacuum !== false) {
				log.info("vacuuming output");
				this.db.exec("DETACH DATABASE src");
				this.db.exec("VACUUM");
			}
			// Back to DELETE mode so closing leaves no empty -journal file
			// beside the output (TRUNCATE keeps one around).
			this.db.pragma("journal_mode = DELETE");
			this.db.close();
		} catch (error) {
			const db = this.db as Database.Database | undefined;
			if (db !== undefined && db.open) {
				try {
					db.close();
				} catch {
					// Keep the primary error.
				}
			}
			this.remove_snapshot();
			this.remove_outputs();
			throw error;
		}
		this.remove_snapshot();
		return this.report;
	}
}
