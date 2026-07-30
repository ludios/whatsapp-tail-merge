// Model-output: ChatGPT 5.6 Pro
import type { DatabaseSync } from "node:sqlite";
import { A } from "ayy";
import {
	AmbiguousIdentityError,
	IncompatibleSchemaError,
	MessageConflictError,
	UnresolvedReferenceError,
} from "./errors.ts";
import { build_table_plans, type IdentityPlan, type TablePlan } from "./planner.ts";
import {
	assert_table_insert_compatibility,
	mergeable_tables,
	type ColumnRelation,
	type DatabaseSchema,
	type TableSchema,
} from "./schema.ts";
import {
	query_integer,
	query_row,
	query_rows,
	quote_identifier,
	quote_qualified_identifier,
	statement_change_count,
	type SqlRow,
} from "./sqlite.ts";
import type {
	MergeLogger,
	MessageConflictSample,
	SqlValue,
	TableMergeResult,
	VerificationResult,
} from "./types.ts";
import { count_distinct_message_identities, verify_merged_database } from "./verify.ts";

/** Runtime map connecting one source row key to its destination row key. */
interface RowMap {
	/** Table whose keys are mapped. */
	table: string;
	/** Source/destination key column or rowid. */
	key_column: string;
	/** Temporary SQLite map table. */
	map_name: string;
}

/** A relation column omitted during insertion and patched after all parent maps exist. */
interface DeferredColumn {
	/** Table plan owning the column. */
	plan: TablePlan;
	/** Omitted destination column. */
	column: string;
	/** Parent relationship requiring a later map. */
	relation: ColumnRelation;
}

/** Runtime SQL expressions for one table insertion. */
interface TransformPlan {
	/** Common destination columns inserted explicitly. */
	insert_columns: readonly string[];
	/** Source expressions corresponding one-to-one with insert_columns. */
	insert_expressions: readonly string[];
	/** Expression by destination column for identity matching. */
	expressions_by_column: ReadonlyMap<string, string>;
	/** LEFT JOIN clauses needed by transformed source identifiers. */
	joins: readonly string[];
	/** Filters excluding heuristic references that cannot be mapped. */
	validity_filters: readonly string[];
	/** Columns intentionally omitted for deferred patching. */
	deferred_columns: readonly DeferredColumn[];
	/** Effective identity after unsafe/deferred columns are removed. */
	identity: IdentityPlan;
	/** Operator-facing warnings discovered while planning this table. */
	warnings: readonly string[];
}

/** Results returned by the transaction-scoped merge session. */
export interface MergeSessionResult {
	/** Per-table accounting. */
	tables: readonly TableMergeResult[];
	/** Durable shared-message conflict count. */
	message_conflict_count: number;
	/** Bounded durable shared-message conflict samples. */
	message_conflict_samples: readonly MessageConflictSample[];
	/** Verification result for the uncommitted merged database. */
	verification: VerificationResult;
	/** Conservative schema assumptions and skipped data notices. */
	warnings: readonly string[];
}

/** Options needed by a transaction-scoped merge session. */
export interface MergeSessionOptions {
	/** Writable base clone with source attached. */
	database: DatabaseSync;
	/** Introspected base schema. */
	base_schema: DatabaseSchema;
	/** Introspected source schema. */
	source_schema: DatabaseSchema;
	/** Inferred identifier graph. */
	relations: readonly ColumnRelation[];
	/** Actual primary message table. */
	message_table: "message" | "messages";
	/** Abort on durable shared-message differences. */
	strict_conflicts: boolean;
	/** Preserve imported modern sort identifiers. */
	preserve_sort_ids: boolean;
	/** Structured progress logger. */
	logger: MergeLogger;
}

const durable_modern_message_columns = [
	"timestamp",
	"message_type",
	"text_data",
	"broadcast",
	"recipient_count",
	"participant_hash",
	"origination_flags",
	"origin",
	"view_mode",
	"translated_text",
] as const;

const durable_legacy_message_columns = [
	"data",
	"timestamp",
	"media_url",
	"media_mime_type",
	"media_wa_type",
	"media_size",
	"media_name",
	"media_caption",
	"media_hash",
	"media_duration",
	"origin",
	"latitude",
	"longitude",
	"raw_data",
	"recipient_count",
	"participant_hash",
	"mentioned_jids",
	"multicast_id",
	"media_enc_hash",
	"payment_transaction_id",
	"forwarded",
	"preview_type",
	"send_count",
	"future_message_type",
] as const;

const chat_derived_sort_columns = new Set([
	"last_read_message_sort_id",
	"display_message_sort_id",
	"last_message_sort_id",
	"last_read_receipt_sent_message_sort_id",
]);

const chat_uncertain_reaction_columns = new Set([
	"last_message_reaction_row_id",
	"last_seen_message_reaction_row_id",
]);

/**
 * Converts a table name to a collision-free temporary object suffix.
 *
 * @param table_name - SQLite table identifier.
 * @returns Identifier-safe suffix.
 */
function temporary_suffix(table_name: string): string {
	return table_name.replaceAll(/[^A-Za-z0-9_]/gu, (character) => `_${character.codePointAt(0)?.toString(16) ?? "x"}_`);
}

/**
 * Renders a column or rowid reference through a table alias.
 *
 * @param alias - SQL table alias.
 * @param column - Real column or rowid pseudo-column.
 * @returns SQL expression.
 */
function aliased_key(alias: string, column: string): string {
	return column === "rowid" ? `${alias}.rowid` : `${alias}.${quote_identifier(column)}`;
}

/**
 * Compares two SQL values, including byte arrays by content.
 *
 * @param left - First SQLite value.
 * @param right - Second SQLite value.
 * @returns True when values are semantically equal.
 */
function sql_values_equal(left: SqlValue | undefined, right: SqlValue | undefined): boolean {
	if (left instanceof Uint8Array && right instanceof Uint8Array) {
		if (left.byteLength !== right.byteLength) {
			return false;
		}
		return left.every((value, index) => value === right[index]);
	}
	return Object.is(left, right);
}

/**
 * Classifies columns whose raw numeric values must not cross databases without a map.
 *
 * @param plan - Table plan owning the column.
 * @param column - Candidate column.
 * @returns True when the column should be omitted conservatively.
 */
function is_unrecognized_identifier_column(plan: TablePlan, column: string): boolean {
	if (plan.row_key?.column === column) {
		return false;
	}
	if (plan.relations.has(column)) {
		return false;
	}
	if (plan.base_table.name === "chat" && chat_derived_sort_columns.has(column)) {
		return true;
	}
	if (plan.base_table.name === "chat" && chat_uncertain_reaction_columns.has(column)) {
		return true;
	}
	if (plan.base_table.name === "message_poll" && column === "correct_option_id") {
		// XXX: Despite its database name, current poll metadata represents this value as an option index, not message_poll_option._id.
		return false;
	}
	return /(?:_row_id|_table_id)$/u.test(column);
}

/**
 * Reduces an arbitrary declared SQLite type to a safe affinity keyword.
 *
 * @param plan - Table whose scalar key is being mapped.
 * @returns SQLite affinity used by both map key columns.
 */
function row_key_affinity(plan: TablePlan): "INTEGER" | "TEXT" | "REAL" | "BLOB" | "NUMERIC" {
	const row_key = plan.row_key;
	A(row_key !== null, `Table ${plan.base_table.name} must have a row key`);
	if (row_key.column === "rowid") {
		return "INTEGER";
	}
	const column = plan.base_table.columns_by_name.get(row_key.column);
	A(column !== undefined, `Row key ${plan.base_table.name}.${row_key.column} must exist`);
	const declared_type = column.declared_type.toUpperCase();
	if (declared_type.includes("INT")) {
		return "INTEGER";
	}
	if (["CHAR", "CLOB", "TEXT"].some((token) => declared_type.includes(token))) {
		return "TEXT";
	}
	if (declared_type.length === 0 || declared_type.includes("BLOB")) {
		return "BLOB";
	}
	if (["REAL", "FLOA", "DOUB"].some((token) => declared_type.includes(token))) {
		return "REAL";
	}
	return "NUMERIC";
}

/**
 * Returns a SQL predicate recognizing null and WhatsApp's zero/-1 absent-ID sentinels.
 *
 * @param expression - Source reference expression.
 * @returns SQL predicate.
 */
function sentinel_predicate(expression: string): string {
	return `(${expression} IS NULL OR ${expression} = 0 OR ${expression} = -1)`;
}

/** Stateful transaction-scoped WhatsApp merge engine. */
export class MergeSession {
	readonly #database: DatabaseSync;
	readonly #base_schema: DatabaseSchema;
	readonly #source_schema: DatabaseSchema;
	readonly #relations: readonly ColumnRelation[];
	readonly #message_table: "message" | "messages";
	readonly #strict_conflicts: boolean;
	readonly #preserve_sort_ids: boolean;
	readonly #logger: MergeLogger;
	readonly #plans: readonly TablePlan[];
	readonly #plans_by_table: ReadonlyMap<string, TablePlan>;
	readonly #maps = new Map<string, RowMap>();
	readonly #deferred_columns: DeferredColumn[] = [];
	readonly #results: TableMergeResult[] = [];
	readonly #warnings: string[] = [];
	message_conflict_count = 0;
	message_conflict_samples: MessageConflictSample[] = [];
	expected_message_union_count = 0;

	/**
	 * Creates a merge session around an already cloned and attached database.
	 *
	 * @param options - Schema, policy, and logging context.
	 */
	public constructor(options: MergeSessionOptions) {
		this.#database          = options.database;
		this.#base_schema       = options.base_schema;
		this.#source_schema     = options.source_schema;
		this.#relations         = options.relations;
		this.#message_table     = options.message_table;
		this.#strict_conflicts  = options.strict_conflicts;
		this.#preserve_sort_ids = options.preserve_sort_ids;
		this.#logger            = options.logger;
		const mergeable = mergeable_tables(this.#base_schema);
		const mergeable_names = new Set(mergeable.map((table) => table.name));
		this.#plans = build_table_plans(
			this.#base_schema,
			this.#source_schema,
			this.#relations,
			this.#message_table,
			mergeable_names,
		);
		this.#plans_by_table = new Map(this.#plans.map((plan) => [plan.base_table.name, plan] as const));
	}

	/**
	 * Determines whether a parent key can differ between source and destination.
	 *
	 * @param parent_table - Referenced table.
	 * @param parent_column - Referenced key column.
	 * @param visited - Cycle guard for inherited primary keys.
	 * @returns True when a temporary source-to-destination map is required.
	 */
	#parent_key_needs_mapping(parent_table: string, parent_column: string, visited = new Set<string>()): boolean {
		const cycle_key = `${parent_table}\u0000${parent_column}`;
		if (visited.has(cycle_key)) {
			return true;
		}
		visited.add(cycle_key);
		const parent_plan = this.#plans_by_table.get(parent_table);
		if (parent_plan?.row_key?.column !== parent_column) {
			return false;
		}
		if (parent_plan.row_key.generated) {
			return true;
		}
		const inherited_relation = parent_plan.relations.get(parent_column);
		if (inherited_relation === undefined) {
			return false;
		}
		return this.#parent_key_needs_mapping(
			inherited_relation.parent_table,
			inherited_relation.parent_column,
			visited,
		);
	}

	/**
	 * Returns the map needed for a relation, when the parent key is remapped.
	 *
	 * @param relation - Child-to-parent relationship.
	 * @returns Existing parent map, null for stable keys, or undefined while unavailable.
	 */
	#relation_map(relation: ColumnRelation): RowMap | null | undefined {
		if (!this.#parent_key_needs_mapping(relation.parent_table, relation.parent_column)) {
			return null;
		}
		return this.#maps.get(relation.parent_table);
	}

	/**
	 * Tests whether a table can be processed with available parent maps.
	 *
	 * @param plan - Candidate table plan.
	 * @returns True when required/identity mappings are ready; nullable non-identity references may defer.
	 */
	#can_process(plan: TablePlan): boolean {
		const source_table = plan.source_table;
		if (source_table === null) {
			return true;
		}
		const identity_columns = new Set(plan.identity.columns);
		for (const column of source_table.columns) {
			const base_column = plan.base_table.columns_by_name.get(column.name);
			if (base_column === undefined || base_column.hidden !== 0) {
				continue;
			}
			const relation = plan.relations.get(column.name);
			if (relation === undefined || !this.#parent_key_needs_mapping(relation.parent_table, relation.parent_column)) {
				continue;
			}
			if (relation.parent_table === plan.base_table.name) {
				if (identity_columns.has(column.name)) {
					return false;
				}
				if (base_column.not_null && base_column.default_sql === null) {
					return false;
				}
				continue;
			}
			if (this.#maps.has(relation.parent_table)) {
				continue;
			}
			if (identity_columns.has(column.name)) {
				return false;
			}
			if (plan.row_key?.column === column.name && !plan.row_key.generated) {
				return false;
			}
			if (base_column.not_null && base_column.default_sql === null) {
				return false;
			}
		}
		return true;
	}

	/**
	 * Creates a source-reference transformation and checks missing parent maps.
	 *
	 * @param plan - Child table plan.
	 * @param column - Child reference column.
	 * @param relation - Parent relationship.
	 * @param join_index - Unique SQL alias suffix.
	 * @param joins - Mutable JOIN list.
	 * @param validity_filters - Mutable filters for skipped heuristic orphans.
	 * @param warnings - Mutable operator warnings.
	 * @returns Transformed source expression.
	 */
	#mapped_expression(
		plan: TablePlan,
		column: string,
		relation: ColumnRelation,
		join_index: number,
		joins: string[],
		validity_filters: string[],
		warnings: string[],
	): string {
		const parent_map = this.#relation_map(relation);
		const source_expression = `s.${quote_identifier(column)}`;
		if (parent_map === null) {
			return source_expression;
		}
		if (parent_map === undefined) {
			throw new IncompatibleSchemaError(
				`Table ${plan.base_table.name} was scheduled before parent map ${relation.parent_table}`,
			);
		}
		const alias = `r${join_index}`;
		joins.push(
			`LEFT JOIN ${quote_qualified_identifier("temp", parent_map.map_name)} AS ${alias} `
			+ `ON ${alias}.source_key IS ${source_expression}`,
		);
		const missing_count = query_integer(this.#database, `
			SELECT COUNT(*)
			FROM ${quote_qualified_identifier("source", plan.base_table.name)} AS s
			LEFT JOIN ${quote_qualified_identifier("temp", parent_map.map_name)} AS p
				ON p.source_key IS ${source_expression}
			WHERE NOT ${sentinel_predicate(source_expression)} AND p.source_key IS NULL
		`);
		if (missing_count > 0) {
			const identity_reference = plan.identity.columns.includes(column);
			const fatal_reference = relation.confidence !== "heuristic"
				|| identity_reference
				|| plan.base_table.name === this.#message_table;
			if (fatal_reference) {
				throw new UnresolvedReferenceError(
					`${plan.base_table.name}.${column} has ${missing_count} non-sentinel values missing from `
					+ `${relation.parent_table}.${relation.parent_column}`,
				);
			}
			const warning = `${plan.base_table.name}.${column}: skipped ${missing_count} rows with an unresolvable heuristic reference`;
			warnings.push(warning);
			this.#warnings.push(warning);
			validity_filters.push(`${sentinel_predicate(source_expression)} OR ${alias}.source_key IS NOT NULL`);
		}
		return `CASE WHEN ${sentinel_predicate(source_expression)} THEN ${source_expression} ELSE ${alias}.destination_key END`;
	}

	/**
	 * Builds source expressions, deferrals, and an effective identity.
	 *
	 * @param plan - Ready table plan.
	 * @returns Runtime transform plan.
	 */
	#build_transform(plan: TablePlan): TransformPlan {
		const source_table = plan.source_table;
		A(source_table !== null, "A transform requires a source table");
		assert_table_insert_compatibility(plan.base_table, source_table);
		const joins: string[] = [];
		const validity_filters: string[] = [];
		const warnings: string[] = [];
		const deferred_columns: DeferredColumn[] = [];
		const expressions_by_column = new Map<string, string>();
		const insert_columns: string[] = [];
		const insert_expressions: string[] = [];
		let join_index = 0;
		for (const base_column of plan.base_table.columns) {
			if (base_column.hidden !== 0 || !source_table.columns_by_name.has(base_column.name)) {
				continue;
			}
			if (plan.row_key?.generated === true && plan.row_key.column === base_column.name) {
				continue;
			}
			if (is_unrecognized_identifier_column(plan, base_column.name)) {
				if (base_column.not_null && base_column.default_sql === null) {
					throw new IncompatibleSchemaError(
						`Cannot omit unrecognized required identifier ${plan.base_table.name}.${base_column.name}`,
					);
				}
				if (plan.base_table.name === "chat" && chat_derived_sort_columns.has(base_column.name)) {
					continue;
				}
				const source_expression = `s.${quote_identifier(base_column.name)}`;
				const populated_count = query_integer(this.#database, `
					SELECT COUNT(*)
					FROM ${quote_qualified_identifier("source", plan.base_table.name)} AS s
					WHERE NOT ${sentinel_predicate(source_expression)}
				`);
				if (populated_count > 0) {
					const warning = `${plan.base_table.name}.${base_column.name}: omitted ${populated_count} non-sentinel values because the identifier target is unknown`;
					warnings.push(warning);
					this.#warnings.push(warning);
				}
				continue;
			}
			const relation = plan.relations.get(base_column.name);
			if (relation !== undefined && this.#parent_key_needs_mapping(relation.parent_table, relation.parent_column)) {
				const parent_map = this.#maps.get(relation.parent_table);
				if (parent_map === undefined) {
					if (base_column.not_null && base_column.default_sql === null) {
						throw new IncompatibleSchemaError(
							`Required relation ${plan.base_table.name}.${base_column.name} cannot be deferred`,
						);
					}
					deferred_columns.push({ plan, column: base_column.name, relation });
					continue;
				}
				const expression = this.#mapped_expression(
					plan,
					base_column.name,
					relation,
					join_index,
					joins,
					validity_filters,
					warnings,
				);
				join_index += 1;
				expressions_by_column.set(base_column.name, expression);
				insert_columns.push(base_column.name);
				insert_expressions.push(expression);
				continue;
			}
			const expression = `s.${quote_identifier(base_column.name)}`;
			expressions_by_column.set(base_column.name, expression);
			insert_columns.push(base_column.name);
			insert_expressions.push(expression);
		}
		const deferred_names = new Set(deferred_columns.map((column) => column.column));
		const effective_identity_columns = plan.identity.columns.filter((column) => (
			!deferred_names.has(column)
			&& !is_unrecognized_identifier_column(plan, column)
			&& expressions_by_column.has(column)
		));
		if (plan.identity.kind === "columns" && effective_identity_columns.length !== plan.identity.columns.length) {
			throw new IncompatibleSchemaError(
				`Stable identity for ${plan.base_table.name} depends on a deferred or unknown identifier column`,
			);
		}
		const identity: IdentityPlan = effective_identity_columns.length === 0
			? { kind: "none", columns: [], declared_unique: false }
			: {
				kind: plan.identity.kind,
				columns: effective_identity_columns,
				declared_unique: plan.identity.declared_unique,
			};
		return {
			insert_columns,
			insert_expressions,
			expressions_by_column,
			joins,
			validity_filters,
			deferred_columns,
			identity,
			warnings,
		};
	}

	/**
	 * Builds null-safe destination/source identity equality.
	 *
	 * @param plan - Table plan.
	 * @param transform - Runtime transform.
	 * @param destination_alias - Destination table alias.
	 * @returns SQL predicate.
	 */
	#identity_condition(plan: TablePlan, transform: TransformPlan, destination_alias: string): string {
		if (plan.base_table.name === "jid" && transform.expressions_by_column.has("raw_string")) {
			const raw_string = transform.expressions_by_column.get("raw_string");
			A(raw_string !== undefined, "JID raw_string expression must exist");
			const fallback_columns = ["user", "server", "agent", "device", "type"]
				.filter((column) => transform.expressions_by_column.has(column));
			const fallback = fallback_columns
				.map((column) => `${destination_alias}.${quote_identifier(column)} IS ${transform.expressions_by_column.get(column)}`)
				.join(" AND ");
			const raw_match = `((${raw_string}) IS NOT NULL AND ${destination_alias}.${quote_identifier("raw_string")} IS (${raw_string}))`;
			if (fallback.length === 0) {
				return raw_match;
			}
			const fallback_match = `((${raw_string}) IS NULL AND ${destination_alias}.${quote_identifier("raw_string")} IS NULL AND ${fallback})`;
			return `(${raw_match} OR ${fallback_match})`;
		}
		const comparisons = transform.identity.columns.map((column) => {
			const expression = transform.expressions_by_column.get(column);
			A(expression !== undefined, `Identity expression ${plan.base_table.name}.${column} must exist`);
			const destination = `${destination_alias}.${quote_identifier(column)}`;
			if (
				["message", "message_add_on"].includes(plan.base_table.name)
				&& column === "sender_jid_row_id"
			) {
				return `COALESCE(${destination}, 0) = COALESCE((${expression}), 0)`;
			}
			return `${destination} IS (${expression})`;
		});
		A(comparisons.length > 0, `Identity for ${plan.base_table.name} must not be empty`);
		return comparisons.join(" AND ");
	}

	/**
	 * Renders source joins and filters.
	 *
	 * @param transform - Runtime transform.
	 * @returns SQL fragments with leading keywords when non-empty.
	 */
	#source_fragments(transform: TransformPlan): { joins_sql: string; filter_sql: string } {
		const joins_sql = transform.joins.length === 0 ? "" : `\n${transform.joins.join("\n")}`;
		const filter_sql = transform.validity_filters.length === 0
			? ""
			: `(${transform.validity_filters.join(") AND (")})`;
		return { joins_sql, filter_sql };
	}

	/**
	 * Counts duplicate source identities for a non-declared identity.
	 *
	 * @param plan - Table plan.
	 * @param transform - Runtime transform.
	 * @returns Number of duplicate identity groups.
	 */
	#source_duplicate_identity_count(plan: TablePlan, transform: TransformPlan): number {
		if (transform.identity.declared_unique || transform.identity.kind === "none") {
			return 0;
		}
		if (plan.base_table.name === "jid") {
			return 0;
		}
		const expressions = transform.identity.columns.map((column) => {
			const expression = transform.expressions_by_column.get(column);
			A(expression !== undefined, "Identity expression must exist");
			return expression;
		});
		const { joins_sql, filter_sql } = this.#source_fragments(transform);
		const where_sql = filter_sql === "" ? "" : `WHERE ${filter_sql}`;
		return query_integer(this.#database, `
			SELECT COUNT(*)
			FROM (
				SELECT ${expressions.join(", ")}
				FROM ${quote_qualified_identifier("source", plan.base_table.name)} AS s${joins_sql}
				${where_sql}
				GROUP BY ${expressions.join(", ")}
				HAVING COUNT(*) > 1
			)
		`);
	}

	/**
	 * Creates the temporary map table for a processed parent.
	 *
	 * @param plan - Processed table plan.
	 * @returns Runtime map descriptor.
	 */
	#create_map_table(plan: TablePlan): RowMap {
		const row_key = plan.row_key;
		A(row_key !== null, `Map table ${plan.base_table.name} requires a row key`);
		const map_name = `_wam_map_${temporary_suffix(plan.base_table.name)}`;
		const key_affinity = row_key_affinity(plan);
		this.#database.exec(`
			DROP TABLE IF EXISTS ${quote_qualified_identifier("temp", map_name)};
			CREATE TEMP TABLE ${quote_identifier(map_name)} (
				source_key ${key_affinity} PRIMARY KEY,
				destination_key ${key_affinity} NOT NULL,
				is_new INTEGER NOT NULL CHECK (is_new IN (0, 1))
			) WITHOUT ROWID;
		`);
		const map = { table: plan.base_table.name, key_column: row_key.column, map_name };
		this.#maps.set(plan.base_table.name, map);
		return map;
	}

	/**
	 * Processes one source table into the cloned base.
	 *
	 * @param plan - Ready table plan.
	 * @returns Per-table accounting.
	 */
	#merge_table(plan: TablePlan): TableMergeResult {
		const source_table = plan.source_table;
		if (source_table === null) {
			if (plan.map_required) {
				this.#create_map_table(plan);
			}
			return {
				table: plan.base_table.name,
				identity: "none",
				source_rows: 0,
				matched_rows: 0,
				inserted_rows: 0,
				mapped_rows: 0,
				map_required: plan.map_required,
				skipped_reason: "table is absent from the source schema",
				warnings: [],
			};
		}
		const source_rows = query_integer(
			this.#database,
			`SELECT COUNT(*) FROM ${quote_qualified_identifier("source", plan.base_table.name)}`,
		);
		const transform = this.#build_transform(plan);
		const requires_map = plan.map_required || transform.deferred_columns.length > 0;
		if (transform.identity.kind === "none" || transform.insert_columns.length === 0) {
			if (source_rows > 0 && requires_map) {
				throw new IncompatibleSchemaError(
					`Cannot map ${source_rows} source rows in ${plan.base_table.name} without a conservative row identity`,
				);
			}
			if (requires_map) {
				this.#create_map_table(plan);
			}
			const warning = `Retained base-only table ${plan.base_table.name}: no conservative row identity is available`;
			this.#warnings.push(warning);
			return {
				table: plan.base_table.name,
				identity: "none",
				source_rows,
				matched_rows: 0,
				inserted_rows: 0,
				mapped_rows: 0,
				map_required: requires_map,
				skipped_reason: "no conservative row identity",
				warnings: [...transform.warnings, warning],
			};
		}
		const duplicate_source_identities = this.#source_duplicate_identity_count(plan, transform);
		if (duplicate_source_identities > 0 && (requires_map || transform.identity.kind === "columns")) {
			throw new AmbiguousIdentityError(
				`Source table ${plan.base_table.name} has ${duplicate_source_identities} duplicate logical identity groups`,
			);
		}
		const { joins_sql, filter_sql } = this.#source_fragments(transform);
		const identity_condition = this.#identity_condition(plan, transform, "d");
		const validity_prefix = filter_sql === "" ? "" : `${filter_sql} AND `;
		const eligible_rows = query_integer(this.#database, `
			SELECT COUNT(*)
			FROM ${quote_qualified_identifier("source", plan.base_table.name)} AS s${joins_sql}
			${filter_sql === "" ? "" : `WHERE ${filter_sql}`}
		`);
		if (eligible_rows < source_rows) {
			if (plan.base_table.name === this.#message_table) {
				throw new UnresolvedReferenceError(
					`${plan.base_table.name}: refusing to exclude ${source_rows - eligible_rows} primary message rows`,
				);
			}
			const warning = `${plan.base_table.name}: ${source_rows - eligible_rows} source rows were excluded by conservative reference filters`;
			this.#warnings.push(warning);
		}
		const destination_columns_sql = transform.insert_columns.map(quote_identifier).join(", ");
		const source_expressions_sql = transform.insert_expressions.join(", ");
		let inserted_rows = 0;
		let matched_rows = 0;
		let mapped_rows = 0;
		if (plan.row_key === null) {
			const result = this.#database.prepare(`
				INSERT INTO ${quote_qualified_identifier("main", plan.base_table.name)} (${destination_columns_sql})
				SELECT ${source_expressions_sql}
				FROM ${quote_qualified_identifier("source", plan.base_table.name)} AS s${joins_sql}
				WHERE ${validity_prefix}NOT EXISTS (
					SELECT 1
					FROM ${quote_qualified_identifier("main", plan.base_table.name)} AS d
					WHERE ${identity_condition}
				)
			`).run();
			inserted_rows = statement_change_count(result);
			matched_rows = eligible_rows - inserted_rows;
		} else {
			const new_name = `_wam_new_${temporary_suffix(plan.base_table.name)}`;
			this.#database.exec(`
				DROP TABLE IF EXISTS ${quote_qualified_identifier("temp", new_name)};
				CREATE TEMP TABLE ${quote_identifier(new_name)} (source_key PRIMARY KEY) WITHOUT ROWID;
			`);
			const source_key = aliased_key("s", plan.row_key.column);
			this.#database.exec(`
				INSERT INTO ${quote_qualified_identifier("temp", new_name)} (source_key)
				SELECT ${source_key}
				FROM ${quote_qualified_identifier("source", plan.base_table.name)} AS s${joins_sql}
				WHERE ${validity_prefix}NOT EXISTS (
					SELECT 1
					FROM ${quote_qualified_identifier("main", plan.base_table.name)} AS d
					WHERE ${identity_condition}
				)
			`);
			const new_rows = query_integer(
				this.#database,
				`SELECT COUNT(*) FROM ${quote_qualified_identifier("temp", new_name)}`,
			);
			matched_rows = eligible_rows - new_rows;
			if (new_rows > 0) {
				const ordering_columns = plan.base_table.name === this.#message_table
					&& source_table.columns_by_name.has("timestamp")
					? `s.${quote_identifier("timestamp")}, ${source_key}`
					: source_key;
				const result = this.#database.prepare(`
					INSERT INTO ${quote_qualified_identifier("main", plan.base_table.name)} (${destination_columns_sql})
					SELECT ${source_expressions_sql}
					FROM ${quote_qualified_identifier("source", plan.base_table.name)} AS s${joins_sql}
					JOIN ${quote_qualified_identifier("temp", new_name)} AS n ON n.source_key IS ${source_key}
					${filter_sql === "" ? "" : `WHERE ${filter_sql}`}
					ORDER BY ${ordering_columns}
				`).run();
				inserted_rows = statement_change_count(result);
				if (inserted_rows !== new_rows) {
					throw new AmbiguousIdentityError(
						`${plan.base_table.name}: expected ${new_rows} inserts but SQLite inserted ${inserted_rows}`,
					);
				}
			}
			if (requires_map) {
				const map = this.#create_map_table(plan);
				const destination_key = aliased_key("d", plan.row_key.column);
				const ambiguous_rows = query_integer(this.#database, `
					SELECT COUNT(*)
					FROM (
						SELECT ${source_key}
						FROM ${quote_qualified_identifier("source", plan.base_table.name)} AS s${joins_sql}
						JOIN ${quote_qualified_identifier("main", plan.base_table.name)} AS d ON ${identity_condition}
						${filter_sql === "" ? "" : `WHERE ${filter_sql}`}
						GROUP BY ${source_key}
						HAVING COUNT(*) != 1
					)
				`);
				if (ambiguous_rows > 0) {
					throw new AmbiguousIdentityError(
						`${plan.base_table.name}: ${ambiguous_rows} source rows match multiple destination rows`,
					);
				}
				this.#database.exec(`
					INSERT INTO ${quote_qualified_identifier("temp", map.map_name)}
						(source_key, destination_key, is_new)
					SELECT ${source_key}, ${destination_key}, CASE WHEN n.source_key IS NULL THEN 0 ELSE 1 END
					FROM ${quote_qualified_identifier("source", plan.base_table.name)} AS s${joins_sql}
					JOIN ${quote_qualified_identifier("main", plan.base_table.name)} AS d ON ${identity_condition}
					LEFT JOIN ${quote_qualified_identifier("temp", new_name)} AS n ON n.source_key IS ${source_key}
					${filter_sql === "" ? "" : `WHERE ${filter_sql}`}
				`);
				mapped_rows = query_integer(
					this.#database,
					`SELECT COUNT(*) FROM ${quote_qualified_identifier("temp", map.map_name)}`,
				);
				if (mapped_rows !== eligible_rows) {
					throw new AmbiguousIdentityError(
						`${plan.base_table.name}: mapped ${mapped_rows} of ${eligible_rows} eligible source rows`,
					);
				}
			}
			this.#database.exec(`DROP TABLE ${quote_qualified_identifier("temp", new_name)}`);
		}
		this.#deferred_columns.push(...transform.deferred_columns);
		const identity_for_report = transform.identity.kind === "exact-row"
			? "exact-row"
			: transform.identity.columns;
		const warnings = [...transform.warnings];
		if (eligible_rows < source_rows) {
			warnings.push(`${source_rows - eligible_rows} source rows were excluded by reference filters`);
		}
		if (inserted_rows > 0 || source_rows > 0) {
			this.#logger.info("Merged table", {
				table: plan.base_table.name,
				source_rows,
				matched_rows,
				inserted_rows,
				mapped_rows,
			});
		}
		return {
			table: plan.base_table.name,
			identity: identity_for_report,
			source_rows,
			matched_rows,
			inserted_rows,
			mapped_rows,
			map_required: requires_map,
			warnings,
		};
	}

	/**
	 * Captures durable payload differences for messages shared by both inputs.
	 */
	#detect_message_conflicts(): void {
		const map = this.#maps.get(this.#message_table);
		if (map === undefined) {
			throw new IncompatibleSchemaError(`Primary message map ${this.#message_table} was not created`);
		}
		const base_message = this.#base_schema.tables.get(this.#message_table);
		const source_message = this.#source_schema.tables.get(this.#message_table);
		A(base_message !== undefined && source_message !== undefined, "Message tables must exist in both schemas");
		const candidate_columns = this.#message_table === "message"
			? durable_modern_message_columns
			: durable_legacy_message_columns;
		const durable_columns = candidate_columns.filter((column) => (
			base_message.columns_by_name.has(column) && source_message.columns_by_name.has(column)
		));
		if (durable_columns.length === 0) {
			return;
		}
		const difference_predicate = durable_columns
			.map((column) => `d.${quote_identifier(column)} IS NOT s.${quote_identifier(column)}`)
			.join(" OR ");
		this.message_conflict_count = query_integer(this.#database, `
			SELECT COUNT(*)
			FROM ${quote_qualified_identifier("temp", map.map_name)} AS mm
			JOIN ${quote_qualified_identifier("source", this.#message_table)} AS s
				ON ${aliased_key("s", map.key_column)} IS mm.source_key
			JOIN ${quote_qualified_identifier("main", this.#message_table)} AS d
				ON ${aliased_key("d", map.key_column)} IS mm.destination_key
			WHERE mm.is_new = 0 AND (${difference_predicate})
		`);
		if (this.message_conflict_count === 0) {
			return;
		}
		const select_pairs = durable_columns.flatMap((column) => [
			`s.${quote_identifier(column)} AS ${quote_identifier(`s_${column}`)}`,
			`d.${quote_identifier(column)} AS ${quote_identifier(`d_${column}`)}`,
		]);
		const identity_columns = this.#message_table === "message"
			? ["key_id", "from_me", "chat_row_id", "sender_jid_row_id"]
			: ["key_remote_jid", "key_from_me", "key_id"];
		const identity_select = identity_columns
			.filter((column) => source_message.columns_by_name.has(column))
			.map((column) => `s.${quote_identifier(column)} AS ${quote_identifier(`i_${column}`)}`);
		const sample_rows = query_rows(this.#database, `
			SELECT ${[...identity_select, ...select_pairs].join(", ")}
			FROM ${quote_qualified_identifier("temp", map.map_name)} AS mm
			JOIN ${quote_qualified_identifier("source", this.#message_table)} AS s
				ON ${aliased_key("s", map.key_column)} IS mm.source_key
			JOIN ${quote_qualified_identifier("main", this.#message_table)} AS d
				ON ${aliased_key("d", map.key_column)} IS mm.destination_key
			WHERE mm.is_new = 0 AND (${difference_predicate})
			LIMIT 20
		`);
		this.message_conflict_samples = sample_rows.map((row): MessageConflictSample => {
			const identity: Record<string, SqlValue> = {};
			for (const column of identity_columns) {
				const value = row[`i_${column}`];
				if (value !== undefined) {
					identity[column] = value;
				}
			}
			const differing_columns = durable_columns.filter((column) => (
				!sql_values_equal(row[`s_${column}`], row[`d_${column}`])
			));
			return { identity, differing_columns };
		});
		this.#logger.warning("Shared messages have durable payload conflicts; base values were retained", {
			message_conflict_count: this.message_conflict_count,
		});
		this.#warnings.push(
			`${this.message_conflict_count} shared messages differ in durable payload columns; base rows were retained`,
		);
		if (this.#strict_conflicts) {
			throw new MessageConflictError(
				`Strict conflict mode rejected ${this.message_conflict_count} shared message payload conflicts`,
			);
		}
	}

	/**
	 * Patches columns omitted until their parent maps became available.
	 */
	#patch_deferred_columns(): void {
		const grouped = new Map<string, DeferredColumn[]>();
		for (const deferred of this.#deferred_columns) {
			let columns = grouped.get(deferred.plan.base_table.name);
			if (columns === undefined) {
				columns = [];
				grouped.set(deferred.plan.base_table.name, columns);
			}
			columns.push(deferred);
		}
		for (const [table_name, deferred_columns] of grouped) {
			const table_map = this.#maps.get(table_name);
			const plan = deferred_columns[0]?.plan;
			if (table_map === undefined || plan?.row_key === null || plan === undefined) {
				throw new IncompatibleSchemaError(`Deferred table ${table_name} has no source row map`);
			}
			for (const deferred of deferred_columns) {
				const parent_map = this.#relation_map(deferred.relation);
				if (parent_map === null) {
					continue;
				}
				if (parent_map === undefined) {
					throw new IncompatibleSchemaError(
						`Deferred parent map ${deferred.relation.parent_table} was never created`,
					);
				}
				const source_reference = `s.${quote_identifier(deferred.column)}`;
				const mapped_value = `CASE WHEN ${sentinel_predicate(source_reference)} `
					+ `THEN ${source_reference} ELSE pm.destination_key END`;
				const missing_count = query_integer(this.#database, `
					SELECT COUNT(*)
					FROM ${quote_qualified_identifier("source", table_name)} AS s
					JOIN ${quote_qualified_identifier("temp", table_map.map_name)} AS tm
						ON tm.source_key IS ${aliased_key("s", table_map.key_column)}
					LEFT JOIN ${quote_qualified_identifier("temp", parent_map.map_name)} AS pm
						ON pm.source_key IS ${source_reference}
					WHERE tm.is_new = 1 AND NOT ${sentinel_predicate(source_reference)} AND pm.source_key IS NULL
				`);
				if (missing_count > 0) {
					if (deferred.relation.confidence !== "heuristic") {
						throw new UnresolvedReferenceError(
							`Deferred ${table_name}.${deferred.column} has ${missing_count} missing parent rows`,
						);
					}
					const warning = `${table_name}.${deferred.column}: left NULL for ${missing_count} unresolvable heuristic references`;
					this.#warnings.push(warning);
				}
				const destination_key = aliased_key("d", table_map.key_column);
				this.#database.exec(`
					UPDATE ${quote_qualified_identifier("main", table_name)} AS d
					SET ${quote_identifier(deferred.column)} = (
						SELECT ${mapped_value}
						FROM ${quote_qualified_identifier("source", table_name)} AS s
						JOIN ${quote_qualified_identifier("temp", table_map.map_name)} AS tm
							ON tm.source_key IS ${aliased_key("s", table_map.key_column)}
						LEFT JOIN ${quote_qualified_identifier("temp", parent_map.map_name)} AS pm
							ON pm.source_key IS ${source_reference}
						WHERE tm.destination_key IS ${destination_key} AND tm.is_new = 1
					)
					WHERE EXISTS (
						SELECT 1
						FROM ${quote_qualified_identifier("temp", table_map.map_name)} AS tm
						WHERE tm.destination_key IS ${destination_key} AND tm.is_new = 1
					)
				`);
			}
		}
	}

	/**
	 * Repairs sort identifiers for newly imported modern messages.
	 */
	#repair_imported_sort_ids(): void {
		if (this.#message_table !== "message" || this.#preserve_sort_ids) {
			return;
		}
		const message_schema = this.#base_schema.tables.get("message");
		const message_map = this.#maps.get("message");
		if (message_schema?.columns_by_name.has("sort_id") !== true || message_map === undefined) {
			return;
		}
		// XXX: Reviewed post-2021 Android schemas and both recent merger projects keep imported sort_id equal to the new message _id.
		this.#database.exec(`
			UPDATE ${quote_qualified_identifier("main", "message")} AS m
			SET sort_id = m._id
			WHERE EXISTS (
				SELECT 1
				FROM ${quote_qualified_identifier("temp", message_map.map_name)} AS mm
				WHERE mm.destination_key = m._id AND mm.is_new = 1
			)
		`);
	}

	/**
	 * Recomputes merged chat tail pointers while preserving local read/unread state.
	 */
	#repair_affected_chats(): void {
		if (this.#message_table !== "message") {
			return;
		}
		const chat_schema = this.#base_schema.tables.get("chat");
		const message_schema = this.#base_schema.tables.get("message");
		const message_map = this.#maps.get("message");
		if (chat_schema === undefined || message_schema === undefined || message_map === undefined) {
			return;
		}
		const affected_chats = query_rows(this.#database, `
			SELECT DISTINCT m.chat_row_id
			FROM ${quote_qualified_identifier("main", "message")} AS m
			JOIN ${quote_qualified_identifier("temp", message_map.map_name)} AS mm ON mm.destination_key = m._id
			WHERE mm.is_new = 1
		`).map((row) => row["chat_row_id"]);
		const has_message_type = message_schema.columns_by_name.has("message_type");
		const has_text_data = message_schema.columns_by_name.has("text_data");
		for (const chat_id of affected_chats) {
			if (chat_id === undefined || chat_id === null) {
				continue;
			}
			const latest = query_row(this.#database, `
				SELECT _id, ${message_schema.columns_by_name.has("sort_id") ? "sort_id" : "_id AS sort_id"}, timestamp
				FROM ${quote_qualified_identifier("main", "message")}
				WHERE chat_row_id IS ?
				ORDER BY COALESCE(${message_schema.columns_by_name.has("sort_id") ? "sort_id" : "_id"}, _id) DESC, _id DESC
				LIMIT 1
			`, chat_id);
			if (latest === undefined) {
				continue;
			}
			const display_filter = has_message_type
				? has_text_data
					? "AND (message_type NOT IN (0, 7) OR (message_type = 0 AND text_data IS NOT NULL))"
					: "AND message_type != 7"
				: "";
			// XXX: WhatsApp does not publish display-message semantics; this predicate matches the recent shell merger's observed behavior.
			const display = query_row(this.#database, `
				SELECT _id, ${message_schema.columns_by_name.has("sort_id") ? "sort_id" : "_id AS sort_id"}
				FROM ${quote_qualified_identifier("main", "message")}
				WHERE chat_row_id IS ? ${display_filter}
				ORDER BY COALESCE(${message_schema.columns_by_name.has("sort_id") ? "sort_id" : "_id"}, _id) DESC, _id DESC
				LIMIT 1
			`, chat_id) ?? latest;
			const assignments: string[] = [];
			const values: SqlValue[] = [];
			const assign = (column: string, value: SqlValue | undefined): void => {
				if (chat_schema.columns_by_name.has(column) && value !== undefined) {
					assignments.push(`${quote_identifier(column)} = ?`);
					values.push(value);
				}
			};
			assign("last_message_row_id", latest["_id"]);
			assign("last_message_sort_id", latest["sort_id"]);
			assign("display_message_row_id", display["_id"]);
			assign("display_message_sort_id", display["sort_id"]);
			if (chat_schema.columns_by_name.has("sort_timestamp") && latest["timestamp"] !== undefined) {
				assignments.push(`${quote_identifier("sort_timestamp")} = MAX(COALESCE(${quote_identifier("sort_timestamp")}, 0), ?)`);
				values.push(latest["timestamp"] ?? 0);
			}
			if (assignments.length > 0) {
				values.push(chat_id);
				this.#database.prepare(`
					UPDATE ${quote_qualified_identifier("main", "chat")}
					SET ${assignments.join(", ")}
					WHERE _id IS ?
				`).run(...values);
			}
		}
		this.#repair_chat_sort_columns();
	}

	/**
	 * Derives chat sort pointers from their corresponding remapped message pointers.
	 */
	#repair_chat_sort_columns(): void {
		const chat_schema = this.#base_schema.tables.get("chat");
		const message_schema = this.#base_schema.tables.get("message");
		if (chat_schema === undefined || message_schema?.columns_by_name.has("sort_id") !== true) {
			return;
		}
		const pairs = [
			["last_read_message_row_id", "last_read_message_sort_id"],
			["display_message_row_id", "display_message_sort_id"],
			["last_message_row_id", "last_message_sort_id"],
			["last_read_receipt_sent_message_row_id", "last_read_receipt_sent_message_sort_id"],
		] as const;
		for (const [row_column, sort_column] of pairs) {
			if (!chat_schema.columns_by_name.has(row_column) || !chat_schema.columns_by_name.has(sort_column)) {
				continue;
			}
			this.#database.exec(`
				UPDATE ${quote_qualified_identifier("main", "chat")} AS c
				SET ${quote_identifier(sort_column)} = (
					SELECT m.sort_id
					FROM ${quote_qualified_identifier("main", "message")} AS m
					WHERE m._id IS c.${quote_identifier(row_column)}
				)
				WHERE c.${quote_identifier(row_column)} IS NOT NULL
			`);
		}
		// XXX: Reaction pointer targets vary across WhatsApp releases. Existing base pointers are preserved;
		// imported chat rows leave these columns at their destination defaults instead of copying raw source IDs.
	}

	/**
	 * Clears stale search indexes and internal backup-change bookkeeping.
	 */
	#invalidate_derived_state(): void {
		for (const table of this.#base_schema.tables.values()) {
			if (table.table_type !== "virtual" || !table.name.toLowerCase().includes("fts")) {
				continue;
			}
			try {
				this.#database.exec(`DELETE FROM ${quote_qualified_identifier("main", table.name)}`);
			} catch (error) {
				const warning = `Could not clear derived FTS table ${table.name}: ${String(error)}`;
				this.#warnings.push(warning);
				this.#logger.warning("Unable to clear a derived FTS table", { table: table.name, error: String(error) });
			}
		}
		if (this.#base_schema.tables.has("props")) {
			const props = this.#base_schema.tables.get("props");
			if (props?.columns_by_name.has("key") === true) {
				// XXX: These property keys are observed in current Android schemas; unknown future FTS readiness keys remain base-owned.
				this.#database.exec(`
					DELETE FROM ${quote_qualified_identifier("main", "props")} WHERE key = 'fts_index_start';
					UPDATE ${quote_qualified_identifier("main", "props")} SET value = 0 WHERE key = 'fts_ready';
				`);
			}
		}
		if (this.#base_schema.tables.has("backup_changes")) {
			this.#database.exec(`DELETE FROM ${quote_qualified_identifier("main", "backup_changes")}`);
		}
	}

	/** Drops all base triggers so bulk inserts do not emit backup/FTS side effects. */
	#drop_triggers(): void {
		for (const trigger of this.#base_schema.triggers) {
			this.#database.exec(`DROP TRIGGER ${quote_qualified_identifier("main", trigger.name)}`);
		}
		this.#logger.debug("Dropped triggers for controlled bulk merge", {
			trigger_count: this.#base_schema.triggers.length,
		});
	}

	/** Restores captured base triggers exactly. */
	#restore_triggers(): void {
		for (const trigger of this.#base_schema.triggers) {
			this.#database.exec(trigger.create_sql);
		}
		this.#logger.debug("Restored base triggers", { trigger_count: this.#base_schema.triggers.length });
	}

	/**
	 * Processes every table while resolving parent-before-child map dependencies.
	 */
	#merge_tables(): void {
		const remaining = new Map(this.#plans.map((plan) => [plan.base_table.name, plan] as const));
		while (remaining.size > 0) {
			let progressed = false;
			for (const plan of [...remaining.values()]) {
				if (!this.#can_process(plan)) {
					continue;
				}
				const result = this.#merge_table(plan);
				this.#results.push(result);
				remaining.delete(plan.base_table.name);
				progressed = true;
				if (plan.base_table.name === this.#message_table) {
					this.expected_message_union_count += result.inserted_rows;
					this.#detect_message_conflicts();
				}
			}
			if (!progressed) {
				const blocked = [...remaining.values()].map((plan) => {
					const dependencies = [...plan.relations.values()]
						.filter((relation) => this.#parent_key_needs_mapping(relation.parent_table, relation.parent_column))
						.filter((relation) => !this.#maps.has(relation.parent_table))
						.map((relation) => `${relation.child_column}->${relation.parent_table}.${relation.parent_column}`);
					return `${plan.base_table.name}[${dependencies.join(", ")}]`;
				});
				throw new IncompatibleSchemaError(`Could not resolve table dependency cycle: ${blocked.join("; ")}`);
			}
		}
	}

	/**
	 * Runs the complete transaction-scoped merge and verification workflow.
	 *
	 * @returns Audit accounting and verification.
	 */
	public run(): MergeSessionResult {
		this.expected_message_union_count = count_distinct_message_identities(
			this.#database,
			"main",
			this.#message_table,
		);
		this.#drop_triggers();
		this.#merge_tables();
		this.#patch_deferred_columns();
		this.#repair_imported_sort_ids();
		this.#repair_affected_chats();
		this.#invalidate_derived_state();
		this.#restore_triggers();
		const message_map = this.#maps.get(this.#message_table);
		const verification = verify_merged_database(this.#database, {
			message_table: this.#message_table,
			expected_message_union_count: this.expected_message_union_count,
			base_schema: this.#base_schema,
			relations: this.#relations,
			message_map_name: message_map?.map_name ?? null,
			preserve_sort_ids: this.#preserve_sort_ids,
		});
		return {
			tables: this.#results,
			message_conflict_count: this.message_conflict_count,
			message_conflict_samples: this.message_conflict_samples,
			verification,
			warnings: [...new Set(this.#warnings)],
		};
	}
}
