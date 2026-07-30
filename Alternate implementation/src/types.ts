// Model-output: ChatGPT 5.6 Pro

/** Values accepted and returned by node:sqlite for ordinary columns. */
export type SqlValue = null | number | bigint | string | Uint8Array;

/** Structured properties attached to one log record. */
export type LogProperties = Readonly<Record<string, unknown>>;

/** Console logging thresholds accepted by the CLI. */
export type LogLevel = "trace" | "debug" | "info" | "warning" | "error" | "fatal";

/** Narrow logging contract used by the merge engine. */
export interface MergeLogger {
	/** Emits very detailed diagnostic state. */
	trace(message: string, properties?: LogProperties): void;
	/** Emits diagnostic state useful when investigating a merge. */
	debug(message: string, properties?: LogProperties): void;
	/** Emits normal operator progress. */
	info(message: string, properties?: LogProperties): void;
	/** Emits a recoverable anomaly or conservative omission. */
	warning(message: string, properties?: LogProperties): void;
	/** Emits a merge failure or other non-recoverable condition. */
	error(message: string, properties?: LogProperties): void;
}

/** Policy used to choose which input supplies the output schema and shared values. */
export type BaseSelection = "newest" | "left" | "right";

/** Supported generations of the Android WhatsApp message schema. */
export type MessageSchemaFamily = "modern" | "legacy";

/** Public configuration for one database merge. */
export interface MergeOptions {
	/** First immutable plaintext SQLite database. */
	left_path: string;
	/** Second immutable plaintext SQLite database. */
	right_path: string;
	/** Destination database path, distinct from both inputs. */
	output_path: string;
	/** Optional JSON audit-report path. */
	report_path?: string;
	/** Input selected as the clone/base, or newest-tail automatic selection. */
	base_selection?: BaseSelection;
	/** Whether successful publication may replace an existing output and report. */
	force?: boolean;
	/** Whether to verify a temporary output and retain only the report. */
	dry_run?: boolean;
	/** Whether durable shared-message differences abort the transaction. */
	strict_conflicts?: boolean;
	/** Whether to publish a failed staging database for forensic inspection. */
	keep_partial?: boolean;
	/** Whether imported modern message sort identifiers should remain source-owned. */
	preserve_sort_ids?: boolean;
	/** Optional structured logger; a no-op logger is used when omitted. */
	logger?: MergeLogger;
}

/** Audit metadata for the exact consistent snapshot used from one input. */
export interface InputSummary {
	/** Resolved original input path. */
	path: string;
	/** SHA-256 of the closed snapshot actually inspected and merged. */
	snapshot_sha256: string;
	/** Snapshot file size in bytes. */
	snapshot_size_bytes: number;
	/** Detected message schema generation. */
	message_schema_family: MessageSchemaFamily;
	/** Concrete primary message table. */
	message_table: "message" | "messages";
	/** Number of rows in the primary message table. */
	message_count: number;
	/** Greatest message timestamp, or null for an empty message table. */
	maximum_message_timestamp: number | null;
	/** Number of ordinary SQLite tables reported by introspection. */
	table_count: number;
	/** Joined PRAGMA quick_check result. */
	quick_check: string;
}

/** Per-table accounting emitted by the transaction-scoped merge engine. */
export interface TableMergeResult {
	/** Destination table name. */
	table: string;
	/** Stable matching columns, exact-row fallback, or no usable identity. */
	identity: readonly string[] | "exact-row" | "none";
	/** Total source rows before conservative filters. */
	source_rows: number;
	/** Eligible source rows already represented in the base. */
	matched_rows: number;
	/** Source-only rows inserted into the output. */
	inserted_rows: number;
	/** Source rows represented in a source-to-destination key map. */
	mapped_rows: number;
	/** Whether this table needed a runtime key map. */
	map_required: boolean;
	/** Explanation when the table was deliberately not imported. */
	skipped_reason?: string;
	/** Bounded table-specific warnings and omissions. */
	warnings: readonly string[];
}

/** Bounded description of one shared message whose durable payload differs. */
export interface MessageConflictSample {
	/** Stable message identity fields from the source row. */
	identity: Readonly<Record<string, SqlValue>>;
	/** Durable columns that differ between source and selected base. */
	differing_columns: readonly string[];
}

/** Structural and semantic checks performed before commit. */
export interface VerificationResult {
	/** Raw PRAGMA integrity_check rows. */
	integrity_check: readonly string[];
	/** Number of declared SQLite foreign-key violations. */
	foreign_key_violation_count: number;
	/** Number of excess rows sharing a stable message identity. */
	duplicate_message_identity_count: number;
	/** Predicted cardinality of the stable message identity union. */
	expected_message_union_count: number;
	/** Actual cardinality after insertion. */
	actual_message_union_count: number;
	/** Imported modern messages whose sort_id differs from _id. */
	imported_sort_id_mismatch_count: number;
	/** Number of dangling high-confidence inferred references. */
	dangling_reference_count: number;
	/** Bounded samples of dangling inferred references. */
	dangling_reference_samples: readonly Readonly<Record<string, unknown>>[];
}

/** Complete machine-readable audit result for one successful merge. */
export interface MergeReport {
	/** Report schema version. */
	format_version: 1;
	/** Merger package version. */
	program_version: string;
	/** ISO timestamp captured before filesystem work begins. */
	started_at: string;
	/** ISO timestamp captured after database verification and closure. */
	completed_at: string;
	/** Whether the verified database was intentionally discarded. */
	dry_run: boolean;
	/** Exact snapshots used for both inputs, in left/right order. */
	inputs: readonly [InputSummary, InputSummary];
	/** Original path selected as the cloned base. */
	base_path: string;
	/** Original path selected as the imported source. */
	source_path: string;
	/** Requested output path, even for a dry run. */
	output_path: string;
	/** Detected schema generation shared by both inputs. */
	message_schema_family: MessageSchemaFamily;
	/** Per-table merge accounting. */
	tables: readonly TableMergeResult[];
	/** Sum of inserted rows across merged tables. */
	total_inserted_rows: number;
	/** Number of matching messages with durable payload differences. */
	message_conflict_count: number;
	/** Bounded conflict samples. */
	message_conflict_samples: readonly MessageConflictSample[];
	/** Pre-commit verification results. */
	verification: VerificationResult;
	/** Deduplicated schema, omission, and operational warnings. */
	warnings: readonly string[];
}
