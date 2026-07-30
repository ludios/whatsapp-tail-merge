// Model-output: ChatGPT 5.6 Pro
import type { DatabaseSync } from "node:sqlite";
import { VerificationError } from "./errors.ts";
import type { ColumnRelation, DatabaseSchema } from "./schema.ts";
import { query_integer, query_rows, quote_identifier, quote_qualified_identifier } from "./sqlite.ts";
import type { VerificationResult } from "./types.ts";

/**
 * Counts distinct stable message identities in one schema.
 *
 * @param database - Connection containing the requested schema.
 * @param schema_name - main or source.
 * @param message_table - Singular modern or plural legacy table.
 * @returns Number of distinct stable message identities.
 */
export function count_distinct_message_identities(
	database: DatabaseSync,
	schema_name: "main" | "source",
	message_table: "message" | "messages",
): number {
	const qualified_table = quote_qualified_identifier(schema_name, message_table);
	if (message_table === "message") {
		return query_integer(database, `
			SELECT COUNT(*)
			FROM (
				SELECT chat_row_id, from_me, key_id, COALESCE(sender_jid_row_id, 0)
				FROM ${qualified_table}
				GROUP BY chat_row_id, from_me, key_id, COALESCE(sender_jid_row_id, 0)
			)
		`);
	}
	return query_integer(database, `
		SELECT COUNT(*)
		FROM (
			SELECT key_remote_jid, key_from_me, key_id
			FROM ${qualified_table}
			GROUP BY key_remote_jid, key_from_me, key_id
		)
	`);
}

/**
 * Counts duplicate stable message identities in the output.
 *
 * @param database - Output connection.
 * @param message_table - Singular modern or plural legacy table.
 * @returns Number of excess rows beyond one per identity.
 */
function count_duplicate_message_identities(database: DatabaseSync, message_table: "message" | "messages"): number {
	const table = quote_qualified_identifier("main", message_table);
	if (message_table === "message") {
		return query_integer(database, `
			SELECT COALESCE(SUM(identity_count - 1), 0)
			FROM (
				SELECT COUNT(*) AS identity_count
				FROM ${table}
				GROUP BY chat_row_id, from_me, key_id, COALESCE(sender_jid_row_id, 0)
				HAVING COUNT(*) > 1
			)
		`);
	}
	return query_integer(database, `
		SELECT COALESCE(SUM(identity_count - 1), 0)
		FROM (
			SELECT COUNT(*) AS identity_count
			FROM ${table}
			GROUP BY key_remote_jid, key_from_me, key_id
			HAVING COUNT(*) > 1
		)
	`);
}

/**
 * Counts explicit SQLite foreign-key violations.
 *
 * @param database - Output connection.
 * @returns Number of PRAGMA foreign_key_check rows.
 */
function count_foreign_key_violations(database: DatabaseSync): number {
	return query_rows(database, "PRAGMA main.foreign_key_check").length;
}

/**
 * Checks strong inferred references and collects bounded samples.
 *
 * @param database - Output connection.
 * @param schema - Base schema metadata.
 * @param relations - Inferred references.
 * @returns Total dangling count and bounded sample objects.
 */
function check_dangling_references(
	database: DatabaseSync,
	schema: DatabaseSchema,
	relations: readonly ColumnRelation[],
): { count: number; samples: readonly Readonly<Record<string, unknown>>[] } {
	let count = 0;
	const samples: Readonly<Record<string, unknown>>[] = [];
	for (const relation of relations) {
		if (relation.confidence === "heuristic") {
			continue;
		}
		const child_table = schema.tables.get(relation.child_table);
		const parent_table = schema.tables.get(relation.parent_table);
		if (child_table?.table_type !== "table" || parent_table?.table_type !== "table") {
			continue;
		}
		if (
			!child_table.columns_by_name.has(relation.child_column)
			|| (relation.parent_column !== "rowid" && !parent_table.columns_by_name.has(relation.parent_column))
		) {
			continue;
		}
		const child = quote_qualified_identifier("main", relation.child_table);
		const parent = quote_qualified_identifier("main", relation.parent_table);
		const child_column = quote_identifier(relation.child_column);
		const parent_column = relation.parent_column === "rowid" ? "rowid" : quote_identifier(relation.parent_column);
		const missing_count = query_integer(database, `
			SELECT COUNT(*)
			FROM ${child} AS c
			LEFT JOIN ${parent} AS p ON p.${parent_column} IS c.${child_column}
			WHERE c.${child_column} IS NOT NULL
				AND c.${child_column} != 0
				AND c.${child_column} != -1
				AND p.${parent_column} IS NULL
		`);
		count += missing_count;
		if (missing_count > 0 && samples.length < 50) {
			const values = query_rows(database, `
				SELECT c.${child_column} AS missing_value
				FROM ${child} AS c
				LEFT JOIN ${parent} AS p ON p.${parent_column} IS c.${child_column}
				WHERE c.${child_column} IS NOT NULL
					AND c.${child_column} != 0
					AND c.${child_column} != -1
					AND p.${parent_column} IS NULL
				LIMIT ?
			`, 50 - samples.length);
			for (const value of values) {
				samples.push({
					child_table: relation.child_table,
					child_column: relation.child_column,
					parent_table: relation.parent_table,
					parent_column: relation.parent_column,
					missing_value: value["missing_value"],
				});
			}
		}
	}
	return { count, samples };
}

/** Inputs needed to verify the merged output while temporary maps still exist. */
export interface VerificationOptions {
	/** Primary message table. */
	message_table: "message" | "messages";
	/** Expected stable identity union size computed before insertion. */
	expected_message_union_count: number;
	/** Base schema metadata. */
	base_schema: DatabaseSchema;
	/** Strong and heuristic inferred references. */
	relations: readonly ColumnRelation[];
	/** Temporary map for the primary message table, when one exists. */
	message_map_name: string | null;
	/** Whether imported modern message sort identifiers were intentionally preserved. */
	preserve_sort_ids: boolean;
}

/**
 * Runs structural and semantic verification against the uncommitted output.
 *
 * @param database - Output connection with source and temp maps attached.
 * @param options - Expected union and schema context.
 * @returns Detailed verification results.
 */
export function verify_merged_database(database: DatabaseSync, options: VerificationOptions): VerificationResult {
	const integrity_check = query_rows(database, "PRAGMA main.integrity_check")
		.map((row) => String(row["integrity_check"]));
	const foreign_key_violation_count = count_foreign_key_violations(database);
	const duplicate_message_identity_count = count_duplicate_message_identities(database, options.message_table);
	const actual_message_union_count = count_distinct_message_identities(database, "main", options.message_table);
	let imported_sort_id_mismatch_count = 0;
	const message_schema = options.base_schema.tables.get(options.message_table);
	if (
		options.message_table === "message"
		&& options.message_map_name !== null
		&& message_schema?.columns_by_name.has("sort_id") === true
	) {
		imported_sort_id_mismatch_count = query_integer(database, `
			SELECT COUNT(*)
			FROM ${quote_qualified_identifier("main", "message")} AS m
			JOIN ${quote_qualified_identifier("temp", options.message_map_name)} AS mm
				ON mm.destination_key = m._id
			WHERE mm.is_new = 1 AND m.sort_id IS NOT m._id
		`);
	}
	const dangling = check_dangling_references(database, options.base_schema, options.relations);
	const verification: VerificationResult = {
		integrity_check,
		foreign_key_violation_count,
		duplicate_message_identity_count,
		expected_message_union_count: options.expected_message_union_count,
		actual_message_union_count,
		imported_sort_id_mismatch_count,
		dangling_reference_count: dangling.count,
		dangling_reference_samples: dangling.samples,
	};
	const integrity_ok = integrity_check.length === 1 && integrity_check[0]?.toLowerCase() === "ok";
	const sort_ids_ok = options.preserve_sort_ids || imported_sort_id_mismatch_count === 0;
	if (
		!integrity_ok
		|| foreign_key_violation_count !== 0
		|| duplicate_message_identity_count !== 0
		|| actual_message_union_count !== options.expected_message_union_count
		|| !sort_ids_ok
		|| dangling.count !== 0
	) {
		throw new VerificationError(
			"Merged database verification failed: "
			+ JSON.stringify({
				integrity_ok,
				foreign_key_violation_count,
				duplicate_message_identity_count,
				expected_message_union_count: options.expected_message_union_count,
				actual_message_union_count,
				imported_sort_id_mismatch_count,
				dangling_reference_count: dangling.count,
			}),
		);
	}
	return verification;
}
