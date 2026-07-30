// Model-output: ChatGPT 5.6 Pro
import type { DatabaseSync } from "node:sqlite";
import { IncompatibleSchemaError, InvalidDatabaseError } from "./errors.ts";
import { query_rows, quote_identifier, quote_qualified_identifier, to_safe_integer } from "./sqlite.ts";

/** SQLite object classes reported by PRAGMA table_list. */
export type TableType = "table" | "view" | "virtual" | "shadow";

/** One column from PRAGMA table_xinfo. */
export interface ColumnSchema {
	/** Zero-based physical column position; generated columns also receive positions. */
	cid: number;
	/** Exact SQLite column name. */
	name: string;
	/** Declared type text, which may be empty. */
	declared_type: string;
	/** Whether SQLite declares the column NOT NULL. */
	not_null: boolean;
	/** Raw default SQL expression, or null. */
	default_sql: string | null;
	/** One-based position in a composite primary key, or zero. */
	primary_key_position: number;
	/** table_xinfo hidden flag: 0 ordinary, 1 hidden, 2/3 generated. */
	hidden: 0 | 1 | 2 | 3;
}

/** Introspected table or virtual-table metadata. */
export interface TableSchema {
	/** Exact object name. */
	name: string;
	/** CREATE SQL retained by sqlite_schema, or null for internal objects. */
	create_sql: string | null;
	/** SQLite table-list object type. */
	table_type: TableType;
	/** Columns in physical order. */
	columns: readonly ColumnSchema[];
	/** Exact-name column lookup. */
	columns_by_name: ReadonlyMap<string, ColumnSchema>;
	/** Primary-key columns in declared key order. */
	primary_key_columns: readonly string[];
	/** Complete, non-partial, non-expression unique index keys. */
	unique_keys: readonly (readonly string[])[];
	/** Rowid-alias INTEGER PRIMARY KEY column, or null. */
	integer_primary_key_column: string | null;
	/** Whether the table omits the rowid b-tree. */
	without_rowid: boolean;
	/** Whether SQLite STRICT typing is enabled. */
	strict: boolean;
}

/** Trigger definition retained for bulk-merge suspension and restoration. */
export interface TriggerSchema {
	/** Exact trigger name. */
	name: string;
	/** Table on which the trigger is declared. */
	table_name: string;
	/** Complete CREATE TRIGGER SQL. */
	create_sql: string;
}

/** Complete introspection result for main or the attached source snapshot. */
export interface DatabaseSchema {
	/** SQLite schema name represented by this metadata. */
	schema_name: "main" | "source";
	/** Table-like objects indexed by exact name. */
	tables: ReadonlyMap<string, TableSchema>;
	/** Ordinary triggers in deterministic name order. */
	triggers: readonly TriggerSchema[];
}

/** Confidence assigned to one inferred local-identifier relation. */
export type RelationConfidence = "foreign-key" | "override" | "trigger" | "heuristic";

/** One scalar child-column reference that may require source-to-destination remapping. */
export interface ColumnRelation {
	/** Table containing the local reference. */
	child_table: string;
	/** Column containing the parent key. */
	child_column: string;
	/** Referenced table. */
	parent_table: string;
	/** Referenced column or rowid pseudo-column. */
	parent_column: string;
	/** Evidence class used for failure and orphan policy. */
	confidence: RelationConfidence;
}

interface TableListRow {
	name: string;
	type: TableType;
	wr: number | bigint;
	strict: number | bigint;
}

interface RelationCandidate extends ColumnRelation {
	/** Deterministic evidence detail used only to break equal-confidence ties. */
	evidence: string;
}

const excluded_table_names = new Set([
	"android_metadata",
	"backup_changes",
	"deleted_chat_job",
	"deleted_chat_job_details",
	"props",
	"suggest_as_you_type",
	"suggested_replies",
	"smart_suggestions_key_value",
]);

const confidence_rank: Readonly<Record<RelationConfidence, number>> = Object.freeze({
	"foreign-key": 4,
	override: 3,
	trigger: 2,
	heuristic: 1,
});

/**
 * Converts an unknown SQLite scalar to a string while rejecting missing names.
 *
 * @param value - Value returned by an introspection pragma.
 * @param context - Field description for diagnostics.
 * @returns Exact string representation.
 */
function required_string(value: unknown, context: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new InvalidDatabaseError(`${context} is missing or is not text`);
	}
	return value;
}

/**
 * Normalizes table_xinfo's hidden flag.
 *
 * @param value - Raw pragma value.
 * @param context - Column description for diagnostics.
 * @returns Supported hidden flag.
 */
function hidden_flag(value: unknown, context: string): 0 | 1 | 2 | 3 {
	const integer = to_safe_integer(value, context);
	if (integer !== 0 && integer !== 1 && integer !== 2 && integer !== 3) {
		throw new InvalidDatabaseError(`${context} has unsupported value ${integer}`);
	}
	return integer;
}

/**
 * Reads one table's complete non-expression UNIQUE index keys.
 *
 * @param database - Connection containing the requested schema.
 * @param schema_name - main or source.
 * @param table_name - Exact table name.
 * @returns Deterministically ordered unique column lists.
 */
function read_unique_keys(
	database: DatabaseSync,
	schema_name: "main" | "source",
	table_name: string,
): readonly (readonly string[])[] {
	const index_rows = query_rows(
		database,
		`PRAGMA ${quote_identifier(schema_name)}.index_list(${quote_identifier(table_name)})`,
	);
	const keys: string[][] = [];
	for (const index_row of index_rows) {
		if (to_safe_integer(index_row["unique"], `${table_name} index uniqueness`) !== 1) {
			continue;
		}
		if (to_safe_integer(index_row["partial"], `${table_name} partial-index flag`) !== 0) {
			continue;
		}
		const index_name = required_string(index_row["name"], `${table_name} unique index name`);
		const column_rows = query_rows(
			database,
			`PRAGMA ${quote_identifier(schema_name)}.index_xinfo(${quote_identifier(index_name)})`,
		)
			.filter((row) => to_safe_integer(row["key"], `${index_name} key flag`) === 1)
			.sort((left, right) => (
				to_safe_integer(left["seqno"], `${index_name} sequence`)
				- to_safe_integer(right["seqno"], `${index_name} sequence`)
			));
		const columns: string[] = [];
		let complete = true;
		for (const column_row of column_rows) {
			if (typeof column_row["name"] !== "string") {
				complete = false;
				break;
			}
			columns.push(column_row["name"]);
		}
		if (complete && columns.length > 0) {
			keys.push(columns);
		}
	}
	const deduplicated = new Map<string, readonly string[]>();
	for (const key of keys) {
		deduplicated.set(key.join("\u0000"), key);
	}
	return [...deduplicated.values()].sort((left, right) => (
		left.length - right.length || left.join("\u0000").localeCompare(right.join("\u0000"))
	));
}

/**
 * Introspects one table-like object.
 *
 * @param database - Connection containing the requested schema.
 * @param schema_name - main or source.
 * @param row - PRAGMA table_list row.
 * @param create_sql - CREATE statement retained by sqlite_schema.
 * @returns Immutable table metadata used by planning.
 */
function read_table_schema(
	database: DatabaseSync,
	schema_name: "main" | "source",
	row: TableListRow,
	create_sql: string | null,
): TableSchema {
	const column_rows = query_rows(
		database,
		`PRAGMA ${quote_identifier(schema_name)}.table_xinfo(${quote_identifier(row.name)})`,
	);
	const columns = column_rows
		.map((column_row): ColumnSchema => ({
			cid: to_safe_integer(column_row["cid"], `${row.name} column position`),
			name: required_string(column_row["name"], `${row.name} column name`),
			declared_type: typeof column_row["type"] === "string" ? column_row["type"] : "",
			not_null: to_safe_integer(column_row["notnull"], `${row.name} NOT NULL flag`) === 1,
			default_sql: typeof column_row["dflt_value"] === "string" ? column_row["dflt_value"] : null,
			primary_key_position: to_safe_integer(column_row["pk"], `${row.name} primary-key position`),
			hidden: hidden_flag(column_row["hidden"], `${row.name} hidden-column flag`),
		}))
		.sort((left, right) => left.cid - right.cid);
	const columns_by_name = new Map(columns.map((column) => [column.name, column] as const));
	const primary_key_columns = columns
		.filter((column) => column.primary_key_position > 0)
		.sort((left, right) => left.primary_key_position - right.primary_key_position)
		.map((column) => column.name);
	const without_rowid = to_safe_integer(row.wr, `${row.name} WITHOUT ROWID flag`) === 1;
	const integer_primary_key_column = !without_rowid
		&& primary_key_columns.length === 1
		&& columns_by_name.get(primary_key_columns[0] ?? "")?.declared_type.trim().toUpperCase() === "INTEGER"
		? primary_key_columns[0] ?? null
		: null;
	return {
		name: row.name,
		create_sql,
		table_type: row.type,
		columns,
		columns_by_name,
		primary_key_columns,
		unique_keys: row.type === "table" ? read_unique_keys(database, schema_name, row.name) : [],
		integer_primary_key_column,
		without_rowid,
		strict: to_safe_integer(row.strict, `${row.name} STRICT flag`) === 1,
	};
}

/**
 * Reads deterministic table and trigger metadata for one attached schema.
 *
 * @param database - Open connection containing main and optionally source.
 * @param schema_name - Schema to inspect.
 * @returns Complete schema metadata.
 */
export function read_database_schema(
	database: DatabaseSync,
	schema_name: "main" | "source",
): DatabaseSchema {
	const object_rows = query_rows(database, `
		SELECT name, type, sql
		FROM ${quote_qualified_identifier(schema_name, "sqlite_schema")}
		WHERE type IN ('table', 'view')
	`);
	const create_sql_by_name = new Map<string, string | null>();
	for (const row of object_rows) {
		const name = required_string(row["name"], `${schema_name} sqlite_schema object name`);
		create_sql_by_name.set(name, typeof row["sql"] === "string" ? row["sql"] : null);
	}
	const table_list_rows = query_rows(
		database,
		`PRAGMA ${quote_identifier(schema_name)}.table_list`,
	)
		.filter((row) => row["schema"] === schema_name)
		.filter((row) => typeof row["name"] === "string" && !row["name"].startsWith("sqlite_"))
		.map((row): TableListRow => {
			const type = row["type"];
			if (type !== "table" && type !== "view" && type !== "virtual" && type !== "shadow") {
				throw new InvalidDatabaseError(`Unsupported SQLite table type: ${String(type)}`);
			}
			return {
				name: required_string(row["name"], `${schema_name} table name`),
				type,
				wr: to_safe_integer(row["wr"], `${schema_name} WITHOUT ROWID flag`),
				strict: to_safe_integer(row["strict"], `${schema_name} STRICT flag`),
			};
		})
		.sort((left, right) => left.name.localeCompare(right.name));
	const tables = new Map<string, TableSchema>();
	for (const row of table_list_rows) {
		tables.set(
			row.name,
			read_table_schema(database, schema_name, row, create_sql_by_name.get(row.name) ?? null),
		);
	}
	const triggers = query_rows(database, `
		SELECT name, tbl_name, sql
		FROM ${quote_qualified_identifier(schema_name, "sqlite_schema")}
		WHERE type = 'trigger' AND sql IS NOT NULL
		ORDER BY name
	`).map((row): TriggerSchema => ({
		name: required_string(row["name"], `${schema_name} trigger name`),
		table_name: required_string(row["tbl_name"], `${schema_name} trigger table`),
		create_sql: required_string(row["sql"], `${schema_name} trigger SQL`),
	}));
	return { schema_name, tables, triggers };
}

/**
 * Reduces a declared type to SQLite's comparison/storage affinity.
 *
 * @param declared_type - Raw declared type text.
 * @returns SQLite affinity class.
 */
function type_affinity(declared_type: string): "INTEGER" | "TEXT" | "REAL" | "BLOB" | "NUMERIC" {
	const upper = declared_type.toUpperCase();
	if (upper.includes("INT")) {
		return "INTEGER";
	}
	if (upper.includes("CHAR") || upper.includes("CLOB") || upper.includes("TEXT")) {
		return "TEXT";
	}
	if (upper.length === 0 || upper.includes("BLOB")) {
		return "BLOB";
	}
	if (upper.includes("REAL") || upper.includes("FLOA") || upper.includes("DOUB")) {
		return "REAL";
	}
	return "NUMERIC";
}

/**
 * Rejects base/source table drift that cannot be represented by an INSERT column subset.
 *
 * @param base_table - Destination table defining the output representation.
 * @param source_table - Same-named source table.
 */
export function assert_table_insert_compatibility(
	base_table: TableSchema,
	source_table: TableSchema,
): void {
	if (base_table.table_type !== "table" || source_table.table_type !== "table") {
		throw new IncompatibleSchemaError(`Cannot insert non-table object ${base_table.name}`);
	}
	for (const base_column of base_table.columns) {
		if (base_column.hidden !== 0 || source_table.columns_by_name.has(base_column.name)) {
			continue;
		}
		const generated_integer_key = base_table.integer_primary_key_column === base_column.name;
		if (!generated_integer_key && base_column.not_null && base_column.default_sql === null) {
			throw new IncompatibleSchemaError(
				`Source table ${source_table.name} lacks required base column ${base_column.name}`,
			);
		}
	}
	for (const source_column of source_table.columns) {
		const base_column = base_table.columns_by_name.get(source_column.name);
		if (base_column === undefined || base_column.hidden !== 0 || source_column.hidden !== 0) {
			continue;
		}
		if (
			base_table.strict
			&& source_table.strict
			&& type_affinity(base_column.declared_type) !== type_affinity(source_column.declared_type)
		) {
			throw new IncompatibleSchemaError(
				`STRICT column affinity differs for ${base_table.name}.${base_column.name}: `
				+ `${base_column.declared_type || "BLOB"} versus ${source_column.declared_type || "BLOB"}`,
			);
		}
	}
}

/**
 * Selects ordinary content tables safe to consider for source-row import.
 *
 * @param schema - Base/output schema.
 * @returns Deterministic table list; excluded objects remain cloned from the base.
 */
export function mergeable_tables(schema: DatabaseSchema): readonly TableSchema[] {
	return [...schema.tables.values()]
		.filter((table) => table.table_type === "table")
		.filter((table) => !table.name.startsWith("sqlite_"))
		.filter((table) => !excluded_table_names.has(table.name))
		.filter((table) => !/(?:^|_)fts(?:$|_)/iu.test(table.name))
		.sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Returns the referenced scalar key for a candidate parent table.
 *
 * @param table - Candidate parent table.
 * @returns Single primary key or rowid, otherwise null.
 */
function scalar_parent_key(table: TableSchema): string | null {
	if (table.primary_key_columns.length === 1) {
		return table.primary_key_columns[0] ?? null;
	}
	if (!table.without_rowid) {
		return "rowid";
	}
	return null;
}

/**
 * Tests whether a relation points at columns represented by the base schema.
 *
 * @param schema - Base schema.
 * @param relation - Candidate relation.
 * @returns True when child and parent endpoints exist.
 */
function relation_is_representable(schema: DatabaseSchema, relation: ColumnRelation): boolean {
	const child = schema.tables.get(relation.child_table);
	const parent = schema.tables.get(relation.parent_table);
	return child?.table_type === "table"
		&& parent?.table_type === "table"
		&& child.columns_by_name.has(relation.child_column)
		&& (relation.parent_column === "rowid" ? !parent.without_rowid : parent.columns_by_name.has(relation.parent_column));
}

/**
 * Scores equal-confidence parent candidates by semantic specificity.
 *
 * @param candidate - Candidate relation.
 * @returns Higher values are preferred.
 */
function relation_specificity(candidate: RelationCandidate): number {
	let score = 0;
	if (candidate.child_table.startsWith(`${candidate.parent_table}_`)) {
		score += 1000 + candidate.parent_table.length;
	}
	if (candidate.child_column.startsWith(candidate.parent_table)) {
		score += 500 + candidate.parent_table.length;
	}
	if (candidate.parent_column !== "rowid") {
		score += 10;
	}
	return score;
}

/**
 * Chooses the strongest candidate for one child column.
 *
 * @param current - Existing candidate.
 * @param incoming - Newly discovered candidate.
 * @returns Preferred deterministic candidate.
 */
function preferred_relation(
	current: RelationCandidate | undefined,
	incoming: RelationCandidate,
): RelationCandidate {
	if (current === undefined) {
		return incoming;
	}
	const rank_delta = confidence_rank[incoming.confidence] - confidence_rank[current.confidence];
	if (rank_delta !== 0) {
		return rank_delta > 0 ? incoming : current;
	}
	const specificity_delta = relation_specificity(incoming) - relation_specificity(current);
	if (specificity_delta !== 0) {
		return specificity_delta > 0 ? incoming : current;
	}
	const incoming_key = `${incoming.parent_table}\u0000${incoming.parent_column}\u0000${incoming.evidence}`;
	const current_key  = `${current.parent_table}\u0000${current.parent_column}\u0000${current.evidence}`;
	return incoming_key.localeCompare(current_key) < 0 ? incoming : current;
}

/**
 * Inserts a candidate into the one-relation-per-child-column registry.
 *
 * @param schema - Base schema used for endpoint validation.
 * @param relations - Mutable candidate registry.
 * @param candidate - Candidate to validate and rank.
 */
function add_relation_candidate(
	schema: DatabaseSchema,
	relations: Map<string, RelationCandidate>,
	candidate: RelationCandidate,
): void {
	if (!relation_is_representable(schema, candidate)) {
		return;
	}
	const key = `${candidate.child_table}\u0000${candidate.child_column}`;
	relations.set(key, preferred_relation(relations.get(key), candidate));
}

/**
 * Reads declared foreign keys from all ordinary base tables.
 *
 * @param database - Output connection.
 * @param schema - Base schema.
 * @param relations - Mutable relation registry.
 */
function add_declared_foreign_keys(
	database: DatabaseSync,
	schema: DatabaseSchema,
	relations: Map<string, RelationCandidate>,
): void {
	for (const child of schema.tables.values()) {
		if (child.table_type !== "table") {
			continue;
		}
		const rows = query_rows(
			database,
			`PRAGMA ${quote_identifier(schema.schema_name)}.foreign_key_list(${quote_identifier(child.name)})`,
		);
		for (const row of rows) {
			const parent_table = required_string(row["table"], `${child.name} foreign-key parent`);
			const parent = schema.tables.get(parent_table);
			if (parent === undefined) {
				continue;
			}
			const child_column = required_string(row["from"], `${child.name} foreign-key child column`);
			const parent_column = typeof row["to"] === "string" && row["to"].length > 0
				? row["to"]
				: scalar_parent_key(parent);
			if (parent_column === null) {
				continue;
			}
			add_relation_candidate(schema, relations, {
				child_table: child.name,
				child_column,
				parent_table,
				parent_column,
				confidence: "foreign-key",
				evidence: `foreign-key:${String(row["id"])}:${String(row["seq"])}`,
			});
		}
	}
}

/**
 * Adds a reviewed relation only when both schema endpoints exist.
 *
 * @param schema - Base schema.
 * @param relations - Mutable relation registry.
 * @param child_table - Child table name.
 * @param child_column - Child reference column.
 * @param parent_table - Parent table name.
 * @param parent_column - Parent key column.
 * @param evidence - Short source-code assumption label.
 */
function add_override(
	schema: DatabaseSchema,
	relations: Map<string, RelationCandidate>,
	child_table: string,
	child_column: string,
	parent_table: string,
	parent_column: string,
	evidence: string,
): void {
	add_relation_candidate(schema, relations, {
		child_table,
		child_column,
		parent_table,
		parent_column,
		confidence: "override",
		evidence,
	});
}

/**
 * Adds relationships reviewed against modern and legacy WhatsApp schemas.
 *
 * @param schema - Base schema.
 * @param message_table - Actual primary message table.
 * @param relations - Mutable relation registry.
 */
function add_schema_overrides(
	schema: DatabaseSchema,
	message_table: "message" | "messages",
	relations: Map<string, RelationCandidate>,
): void {
	if (message_table === "message") {
		add_override(schema, relations, "chat", "jid_row_id", "jid", "_id", "modern-chat-jid");
		add_override(schema, relations, "message", "chat_row_id", "chat", "_id", "modern-message-chat");
		add_override(schema, relations, "message_add_on", "chat_row_id", "chat", "_id", "modern-add-on-chat");
		add_override(schema, relations, "message_add_on", "parent_message_row_id", "message", "_id", "modern-add-on-parent");
		for (const column of schema.tables.get("chat")?.columns ?? []) {
			if (/(?:^|_)message_row_id$/u.test(column.name)) {
				add_override(schema, relations, "chat", column.name, "message", "_id", "modern-chat-message-pointer");
			}
		}
		add_override(
			schema,
			relations,
			"message_add_on_poll_vote_selected_option",
			"message_poll_option_id",
			"message_poll_option",
			"_id",
			"modern-poll-selected-option",
		);
		add_override(
			schema,
			relations,
			"message_add_on_receipt_device",
			"receipt_device_id",
			"receipt_device",
			"_id",
			"modern-add-on-receipt-device",
		);
		add_override(schema, relations, "quick_reply_keywords", "keyword_id", "keywords", "_id", "quick-reply-keyword");
		// XXX: This unsuffixed column behaves as a local pay_transaction row identifier, but SQLite declares no FK.
		add_override(
			schema,
			relations,
			"invoice_transactions",
			"pay_transaction_id",
			"pay_transaction",
			"_id",
			"invoice-pay-transaction",
		);
		// XXX: Current schemas use this as bcall_session._id without declaring a foreign key or cascade trigger.
		add_override(
			schema,
			relations,
			"message_bcall_session",
			"bcall_session_row_id",
			"bcall_session",
			"_id",
			"message-bcall-session",
		);
		// The button subtype is keyed by the enclosing message_template's inherited message key.
		add_override(
			schema,
			relations,
			"message_template_button",
			"message_row_id",
			"message_template",
			"message_row_id",
			"message-template-button",
		);
	} else {
		add_override(schema, relations, "messages", "quoted_row_id", "messages_quotes", "_id", "legacy-quoted-message");
		for (const column of schema.tables.get("chat_list")?.columns ?? []) {
			if (column.name.endsWith("message_table_id") || column.name === "last_message_table_id") {
				add_override(schema, relations, "chat_list", column.name, "messages", "_id", "legacy-chat-message-pointer");
			}
		}
	}
	for (const table of schema.tables.values()) {
		for (const column of table.columns) {
			if (column.name.endsWith("jid_row_id")) {
				add_override(schema, relations, table.name, column.name, "jid", "_id", "jid-row-id-convention");
			}
		}
	}
}

/**
 * Extracts an identifier from one of the four capture groups in the trigger regex.
 *
 * @param captures - Quoted/backtick/bracket/bare alternatives.
 * @returns Captured identifier.
 */
function captured_identifier(captures: readonly (string | undefined)[]): string {
	const identifier = captures.find((capture) => capture !== undefined);
	if (identifier === undefined) {
		throw new InvalidDatabaseError("Could not parse identifier from trigger SQL");
	}
	return identifier;
}

/**
 * Extracts BEFORE/AFTER DELETE cascades of the form DELETE FROM child WHERE key = OLD.parent_key.
 *
 * @param schema - Base schema with trigger definitions.
 * @param relations - Mutable relation registry.
 */
function add_trigger_relations(
	schema: DatabaseSchema,
	relations: Map<string, RelationCandidate>,
): void {
	const identifier = String.raw`(?:"([^"]+)"|\x60([^\x60]+)\x60|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))`;
	const delete_pattern = new RegExp(
		String.raw`DELETE\s+FROM\s+${identifier}\s+WHERE\s+(?:\(?\s*)?${identifier}(?:\s*\)?\s*)?\s*=\s*(?:OLD|old)\.${identifier}`,
		"giu",
	);
	for (const trigger of schema.triggers) {
		delete_pattern.lastIndex = 0;
		for (let match = delete_pattern.exec(trigger.create_sql); match !== null; match = delete_pattern.exec(trigger.create_sql)) {
			const child_table  = captured_identifier(match.slice(1, 5));
			const child_column = captured_identifier(match.slice(5, 9));
			const parent_column = captured_identifier(match.slice(9, 13));
			add_relation_candidate(schema, relations, {
				child_table,
				child_column,
				parent_table: trigger.table_name,
				parent_column,
				confidence: "trigger",
				evidence: `trigger:${trigger.name}`,
			});
		}
	}
}

/**
 * Generates plausible table names for a conventional *_row_id stem.
 *
 * @param child_table - Table containing the reference.
 * @param stem - Identifier stem before _row_id.
 * @returns Candidate parent names in descending semantic preference.
 */
function heuristic_parent_names(child_table: string, stem: string): readonly string[] {
	const candidates = [
		stem,
		`${stem}s`,
		stem.endsWith("y") ? `${stem.slice(0, -1)}ies` : "",
		`message_${stem}`,
		`message_${stem}s`,
	];
	for (const prefix of ["parent_", "child_", "remote_", "sender_", "receiver_", "target_", "status_"]) {
		if (stem.startsWith(prefix)) {
			candidates.push(stem.slice(prefix.length));
		}
	}
	const child_parts = child_table.split("_");
	for (let length = child_parts.length - 1; length > 0; length -= 1) {
		const prefix = child_parts.slice(0, length).join("_");
		if (prefix.endsWith(stem) || prefix === `message_${stem}`) {
			candidates.unshift(prefix);
		}
	}
	return [...new Set(candidates.filter((candidate) => candidate.length > 0))];
}

/**
 * Adds low-confidence naming-convention relations not covered by stronger evidence.
 *
 * @param schema - Base schema.
 * @param message_table - Actual primary message table.
 * @param relations - Mutable relation registry.
 */
function add_heuristic_relations(
	schema: DatabaseSchema,
	message_table: "message" | "messages",
	relations: Map<string, RelationCandidate>,
): void {
	for (const child of schema.tables.values()) {
		if (child.table_type !== "table") {
			continue;
		}
		for (const column of child.columns) {
			const relation_key = `${child.name}\u0000${column.name}`;
			if (relations.has(relation_key)) {
				continue;
			}
			let parent_name: string | null = null;
			if (column.name === "message_row_id" || column.name.endsWith("_message_row_id")) {
				parent_name = message_table;
			} else if (column.name === "message_table_id" || column.name.endsWith("_message_table_id")) {
				parent_name = message_table;
			} else if (column.name === "chat_row_id" || column.name.endsWith("_chat_row_id")) {
				parent_name = schema.tables.has("chat") ? "chat" : null;
			} else if (column.name.endsWith("_row_id")) {
				const stem = column.name.slice(0, -"_row_id".length);
				parent_name = heuristic_parent_names(child.name, stem)
					.find((candidate) => schema.tables.get(candidate)?.table_type === "table") ?? null;
			}
			if (parent_name === null || parent_name === child.name) {
				continue;
			}
			const parent = schema.tables.get(parent_name);
			const parent_column = parent === undefined ? null : scalar_parent_key(parent);
			if (parent_column === null) {
				continue;
			}
			add_relation_candidate(schema, relations, {
				child_table: child.name,
				child_column: column.name,
				parent_table: parent_name,
				parent_column,
				confidence: "heuristic",
				evidence: "column-name-convention",
			});
		}
	}
}

/**
 * Infers the local scalar-reference graph used for identifier remapping.
 *
 * @param database - Writable base clone, with source attached.
 * @param base_schema - Introspected main schema.
 * @param message_table - Actual primary message table.
 * @returns One strongest relation per child column in deterministic order.
 */
export function infer_column_relations(
	database: DatabaseSync,
	base_schema: DatabaseSchema,
	message_table: "message" | "messages",
): readonly ColumnRelation[] {
	const relations = new Map<string, RelationCandidate>();
	add_declared_foreign_keys(database, base_schema, relations);
	add_schema_overrides(base_schema, message_table, relations);
	add_trigger_relations(base_schema, relations);
	add_heuristic_relations(base_schema, message_table, relations);
	return [...relations.values()]
		.sort((left, right) => (
			left.child_table.localeCompare(right.child_table)
			|| left.child_column.localeCompare(right.child_column)
			|| left.parent_table.localeCompare(right.parent_table)
			|| left.parent_column.localeCompare(right.parent_column)
		))
		.map(({ evidence: _evidence, ...relation }) => relation);
}
