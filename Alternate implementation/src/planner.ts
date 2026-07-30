// Model-output: ChatGPT 5.6 Pro
import { A } from "ayy";
import type { ColumnRelation, DatabaseSchema, TableSchema } from "./schema.ts";

/** How a source row is matched to an existing destination row. */
export interface IdentityPlan {
	/** Human-readable identity kind. */
	kind: "columns" | "exact-row" | "none";
	/** Destination columns compared to transformed source values. */
	columns: readonly string[];
	/** Whether the identity is backed by a declared UNIQUE or PRIMARY KEY constraint. */
	declared_unique: boolean;
}

/** Row-key behavior for source-to-destination mapping. */
export interface RowKeyPlan {
	/** Source and destination key column, or the rowid pseudo-column. */
	column: string;
	/** Whether insertion should omit this key and let SQLite allocate it. */
	generated: boolean;
}

/** Static plan for one base/source table pair. */
export interface TablePlan {
	/** Destination schema. */
	base_table: TableSchema;
	/** Source schema, or null when absent in the source. */
	source_table: TableSchema | null;
	/** Row identifier used by downstream remapping. */
	row_key: RowKeyPlan | null;
	/** Whether another inferred relation points at this row key. */
	map_required: boolean;
	/** Candidate identity before runtime deferrals are considered. */
	identity: IdentityPlan;
	/** Relations declared on common source/destination columns. */
	relations: ReadonlyMap<string, ColumnRelation>;
	/** Deterministic core-first processing rank. */
	priority: number;
}

const explicit_identity_candidates: Readonly<Record<string, readonly (readonly string[])[]>> = Object.freeze({
	jid: [["raw_string"], ["user", "server", "agent", "device", "type"]],
	chat: [["jid_row_id"]],
	chat_list: [["key_remote_jid"]],
	message: [["chat_row_id", "from_me", "key_id", "sender_jid_row_id"]],
	messages: [["key_remote_jid", "key_from_me", "key_id"]],
	message_add_on: [["chat_row_id", "from_me", "key_id", "sender_jid_row_id"]],
	messages_quotes: [["key_remote_jid", "key_from_me", "key_id"]],
	call_log: [["jid_row_id", "from_me", "call_id", "transaction_id"]],
	labels: [["label_name"]],
	quick_replies: [["title"]],
	group_participant_user: [["group_jid_row_id", "user_jid_row_id"]],
	reporting_info: [
		["message_row_id", "reporting_tag", "stanza_id"],
		["message_row_id", "reporting_tag", "stanza_id_text"],
		["message_row_id", "reporting_tag"],
		["message_row_id"],
	],
	message_poll_option: [
		["message_row_id", "option_sha256"],
		["message_row_id", "option_hash"],
		["message_row_id", "option_name"],
	],
	message_add_on_poll_vote_selected_option: [["message_add_on_row_id", "message_poll_option_id"]],
	receipts: [["key_remote_jid", "key_id", "remote_resource"]],
	addon_message_media: [["message_row_id", "addon_message_index"]],
	bot_memory_metadata: [["message_row_id", "memory_id", "bot_jid_row_id"]],
	group_participants_history: [["timestamp", "gjid", "jid", "action", "old_phash", "new_phash"]],
	message_span_indices: [["message_row_id", "start_index", "end_index", "span_type"]],
	message_sticker_pack_stickers: [["message_row_id", "file_name"]],
	message_template_button: [["message_row_id", "button_type", "selected_index", "text_data"]],
	message_ui_elements: [["message_row_id", "element_type", "element_content"]],
	mms_metadata: [["message_row_id", "handle", "type"]],
	newsletter_linked_account: [["chat_row_id", "link"]],
	newsletter_message_enforcements: [["message_row_id"]],
	newsletter_subscribers: [["chat_row_id", "jid_row_id"]],
	priority_inbox: [["chat_row_id"]],
	quick_reply_attachments: [["quick_reply_id", "uri", "media_type"]],
	quick_reply_keywords: [["quick_reply_id", "keyword_id"]],
	quick_reply_usage: [["quick_reply_id", "usage_date"]],
	transcription_segment: [["message_row_id", "substring_start", "substring_length"]],
	url_tracking_map_element: [["message_row_id", "card_index", "original_url"]],
});

/**
 * Returns true when every candidate column exists in both versions of the table.
 *
 * @param candidate - Identity column names.
 * @param base_table - Destination table.
 * @param source_table - Source table.
 * @returns Whether the candidate can be evaluated.
 */
function candidate_is_available(
	candidate: readonly string[],
	base_table: TableSchema,
	source_table: TableSchema,
): boolean {
	return candidate.every((column) => (
		base_table.columns_by_name.has(column) && source_table.columns_by_name.has(column)
	));
}

/**
 * Tests whether a candidate exactly matches a declared unique key.
 *
 * @param candidate - Candidate identity.
 * @param table - Destination table.
 * @returns True when key order and columns match a UNIQUE/PRIMARY key.
 */
function is_declared_unique(candidate: readonly string[], table: TableSchema): boolean {
	if (
		candidate.length === table.primary_key_columns.length
		&& candidate.every((column, index) => column === table.primary_key_columns[index])
	) {
		return true;
	}
	return table.unique_keys.some((key) => (
		candidate.length === key.length && candidate.every((column, index) => column === key[index])
	));
}

/**
 * Selects the most meaningful stable identity available in both schemas.
 *
 * @param base_table - Destination table.
 * @param source_table - Source table.
 * @param generated_key_column - Auto-allocated row key excluded from identities.
 * @returns Column identity, exact-row fallback placeholder, or none.
 */
function choose_identity(
	base_table: TableSchema,
	source_table: TableSchema,
	generated_key_column: string | null,
): IdentityPlan {
	for (const candidate of explicit_identity_candidates[base_table.name] ?? []) {
		if (candidate_is_available(candidate, base_table, source_table)) {
			return {
				kind: "columns",
				columns: candidate,
				declared_unique: is_declared_unique(candidate, base_table),
			};
		}
	}
	const unique_candidates = base_table.unique_keys
		.filter((candidate) => !candidate.includes(generated_key_column ?? ""))
		.filter((candidate) => candidate_is_available(candidate, base_table, source_table))
		.sort((left, right) => left.length - right.length || left.join("\u0000").localeCompare(right.join("\u0000")));
	const unique_candidate = unique_candidates[0];
	if (unique_candidate !== undefined) {
		return { kind: "columns", columns: unique_candidate, declared_unique: true };
	}
	if (
		base_table.primary_key_columns.length > 0
		&& !base_table.primary_key_columns.includes(generated_key_column ?? "")
		&& candidate_is_available(base_table.primary_key_columns, base_table, source_table)
	) {
		return {
			kind: "columns",
			columns: base_table.primary_key_columns,
			declared_unique: true,
		};
	}
	const exact_columns = base_table.columns
		.filter((column) => column.hidden === 0)
		.filter((column) => column.name !== generated_key_column)
		.filter((column) => source_table.columns_by_name.has(column.name))
		.map((column) => column.name);
	if (exact_columns.length > 0) {
		return { kind: "exact-row", columns: exact_columns, declared_unique: false };
	}
	return { kind: "none", columns: [], declared_unique: false };
}

/**
 * Assigns a stable parent-before-child preference without replacing dependency checks.
 *
 * @param table_name - Table to rank.
 * @param message_table - Actual primary message table.
 * @returns Lower values are attempted first.
 */
function table_priority(table_name: string, message_table: "message" | "messages"): number {
	const priority_tables = [
		"jid",
		"chat",
		"chat_list",
		message_table,
		"messages_quotes",
		"call_link",
		"call_log",
		"message_add_on",
		"labels",
		"quick_replies",
		"group_participant_user",
		"message_vcard",
		"reporting_info",
		"message_poll_option",
	];
	const index = priority_tables.indexOf(table_name);
	return index < 0 ? 100 : index;
}

/**
 * Determines which table key must be remapped.
 *
 * @param table - Destination table.
 * @param table_relations - Relations declared by the table's columns.
 * @param parent_columns - Columns of this table referenced by children.
 * @returns Row key semantics, or null when no scalar row key exists.
 */
function choose_row_key(
	table: TableSchema,
	table_relations: ReadonlyMap<string, ColumnRelation>,
	parent_columns: ReadonlySet<string>,
): RowKeyPlan | null {
	const integer_primary_key = table.integer_primary_key_column;
	if (integer_primary_key !== null) {
		const inherited_relation = table_relations.get(integer_primary_key);
		const generated = inherited_relation === undefined
			&& (integer_primary_key === "_id" || integer_primary_key === "receipt_device_id");
		return { column: integer_primary_key, generated };
	}
	if (parent_columns.has("rowid") && !table.without_rowid) {
		return { column: "rowid", generated: true };
	}
	if (table.primary_key_columns.length === 1) {
		return { column: table.primary_key_columns[0] ?? "", generated: false };
	}
	return null;
}

/**
 * Builds table plans for all ordinary base tables.
 *
 * @param base_schema - Cloned output schema.
 * @param source_schema - Attached source schema.
 * @param relations - Inferred remapping graph.
 * @param message_table - Actual primary message table.
 * @param mergeable_table_names - Tables allowed to receive source rows.
 * @returns Plans sorted by core-first preference and name.
 */
export function build_table_plans(
	base_schema: DatabaseSchema,
	source_schema: DatabaseSchema,
	relations: readonly ColumnRelation[],
	message_table: "message" | "messages",
	mergeable_table_names: ReadonlySet<string>,
): readonly TablePlan[] {
	const child_relations = new Map<string, Map<string, ColumnRelation>>();
	const parent_columns = new Map<string, Set<string>>();
	for (const relation of relations) {
		let by_column = child_relations.get(relation.child_table);
		if (by_column === undefined) {
			by_column = new Map();
			child_relations.set(relation.child_table, by_column);
		}
		by_column.set(relation.child_column, relation);
		let columns = parent_columns.get(relation.parent_table);
		if (columns === undefined) {
			columns = new Set();
			parent_columns.set(relation.parent_table, columns);
		}
		columns.add(relation.parent_column);
	}
	const plans: TablePlan[] = [];
	for (const base_table of base_schema.tables.values()) {
		if (!mergeable_table_names.has(base_table.name)) {
			continue;
		}
		const source_table = source_schema.tables.get(base_table.name) ?? null;
		const table_relations = child_relations.get(base_table.name) ?? new Map<string, ColumnRelation>();
		const row_key = choose_row_key(base_table, table_relations, parent_columns.get(base_table.name) ?? new Set());
		const map_required = row_key !== null && (
			(parent_columns.get(base_table.name)?.has(row_key.column) ?? false)
			|| ["jid", "chat", message_table, "message_add_on"].includes(base_table.name)
		);
		const identity = source_table === null
			? { kind: "none", columns: [], declared_unique: false } as const
			: choose_identity(base_table, source_table, row_key?.generated === true ? row_key.column : null);
		plans.push({
			base_table,
			source_table,
			row_key,
			map_required,
			identity,
			relations: table_relations,
			priority: table_priority(base_table.name, message_table),
		});
	}
	plans.sort((left, right) => left.priority - right.priority || left.base_table.name.localeCompare(right.base_table.name));
	for (const plan of plans) {
		if (plan.map_required) {
			A(plan.row_key !== null, `Referenced table ${plan.base_table.name} must have a scalar row key`);
		}
	}
	return plans;
}
