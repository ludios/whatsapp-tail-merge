// Model-output: ChatGPT 5.6 Pro
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { A } from "ayy";
import { IncompatibleSchemaError, InvalidDatabaseError, MergeError } from "./errors.ts";
import { null_logger } from "./logger.ts";
import { MergeSession, type MergeSessionResult } from "./merge_session.ts";
import { infer_column_relations, read_database_schema, type DatabaseSchema } from "./schema.ts";
import {
	attach_source_database,
	clone_snapshot,
	detach_source_database,
	in_immediate_transaction,
	open_read_only_database,
	open_write_database,
	path_exists,
	query_integer,
	query_row,
	query_rows,
	quote_qualified_identifier,
	remove_database_files,
	remove_database_sidecars,
	snapshot_database,
	to_safe_integer,
} from "./sqlite.ts";
import type {
	BaseSelection,
	InputSummary,
	MergeLogger,
	MergeOptions,
	MergeReport,
	MessageSchemaFamily,
	SqlValue,
} from "./types.ts";
import { program_version } from "./version.ts";

/** Fully normalized paths and policies for one merge. */
interface NormalizedMergeOptions {
	/** Resolved first input path. */
	left_path: string;
	/** Resolved second input path. */
	right_path: string;
	/** Resolved requested output path. */
	output_path: string;
	/** Resolved audit-report path. */
	report_path: string;
	/** Base selection policy. */
	base_selection: BaseSelection;
	/** Whether existing artifacts may be replaced. */
	force: boolean;
	/** Whether the verified output is temporary. */
	dry_run: boolean;
	/** Whether durable shared-message conflicts abort. */
	strict_conflicts: boolean;
	/** Whether a failed output is retained. */
	keep_partial: boolean;
	/** Whether imported modern sort IDs remain untouched. */
	preserve_sort_ids: boolean;
	/** Structured logger. */
	logger: MergeLogger;
}

/** An input summary paired with the closed snapshot inspected to produce it. */
interface PreparedInput {
	/** Public audit summary. */
	summary: InputSummary;
	/** Closed consistent snapshot used for all reads. */
	snapshot_path: string;
}

/** Base/source orientation selected for the transaction. */
interface SelectedInputs {
	/** Chosen cloned base. */
	base: PreparedInput;
	/** Chosen imported source. */
	source: PreparedInput;
}

/** Required columns for stable modern message identity and tail ordering. */
const modern_message_columns = [
	"_id",
	"chat_row_id",
	"from_me",
	"key_id",
	"sender_jid_row_id",
	"timestamp",
] as const;

/** Required columns for stable legacy message identity and tail ordering. */
const legacy_message_columns = [
	"_id",
	"key_remote_jid",
	"key_from_me",
	"key_id",
	"timestamp",
] as const;

/**
 * Resolves and defaults caller options without touching the filesystem.
 *
 * @param options - Public merge options.
 * @returns Complete internal options with absolute paths.
 */
function normalize_options(options: MergeOptions): NormalizedMergeOptions {
	const left_path   = resolve(options.left_path);
	const right_path  = resolve(options.right_path);
	const output_path = resolve(options.output_path);
	const report_path = resolve(options.report_path ?? `${output_path}.merge-report.json`);
	return {
		left_path,
		right_path,
		output_path,
		report_path,
		base_selection: options.base_selection ?? "newest",
		force: options.force ?? false,
		dry_run: options.dry_run ?? false,
		strict_conflicts: options.strict_conflicts ?? false,
		keep_partial: options.keep_partial ?? false,
		preserve_sort_ids: options.preserve_sort_ids ?? false,
		logger: options.logger ?? null_logger,
	};
}

/**
 * Confirms that a path names a readable regular file.
 *
 * @param path - Candidate input path.
 * @param label - Operator-facing input label.
 */
async function assert_input_file(path: string, label: string): Promise<void> {
	let metadata;
	try {
		metadata = await stat(path);
	} catch (error) {
		throw new InvalidDatabaseError(`${label} input does not exist or cannot be read: ${path}`, error);
	}
	if (!metadata.isFile()) {
		throw new InvalidDatabaseError(`${label} input is not a regular file: ${path}`);
	}
}

/**
 * Validates input/output path invariants and overwrite policy.
 *
 * @param options - Normalized merge options.
 */
async function validate_paths(options: NormalizedMergeOptions): Promise<void> {
	await Promise.all([
		assert_input_file(options.left_path, "Left"),
		assert_input_file(options.right_path, "Right"),
	]);
	if (options.left_path === options.right_path) {
		throw new MergeError("Left and right inputs resolve to the same path");
	}
	if ([options.left_path, options.right_path].includes(options.output_path)) {
		throw new MergeError("The output path must not overwrite either input database");
	}
	if ([options.left_path, options.right_path, options.output_path].includes(options.report_path)) {
		throw new MergeError("The report path must be distinct from both inputs and the output database");
	}
	const output_exists = await path_exists(options.output_path);
	const report_exists = await path_exists(options.report_path);
	if (!options.dry_run && output_exists && !options.force) {
		throw new MergeError(`Output already exists; pass --force to replace it: ${options.output_path}`);
	}
	if (report_exists && !options.force) {
		throw new MergeError(`Audit report already exists; pass --force to replace it: ${options.report_path}`);
	}
}

/**
 * Allocates a hidden staging path on the output filesystem.
 *
 * @param output_path - Requested final output database path.
 * @returns Unique sibling path suitable for an atomic final rename.
 */
function database_staging_path(output_path: string): string {
	return join(
		dirname(output_path),
		`.${basename(output_path)}.${process.pid}.${randomUUID()}.partial`,
	);
}

/**
 * Publishes a fully closed database from its sibling staging path.
 *
 * @param staging_path - Verified database in the destination directory.
 * @param output_path - Requested final database path.
 * @param replace_existing - Whether a previously validated destination may be replaced.
 */
async function publish_database(
	staging_path: string,
	output_path: string,
	replace_existing: boolean,
): Promise<void> {
	if (!await path_exists(staging_path)) {
		throw new MergeError(`Staged output does not exist: ${staging_path}`);
	}
	if (replace_existing) {
		await remove_database_sidecars(output_path);
	} else if (await path_exists(output_path)) {
		throw new MergeError(`Output appeared while the merge was running: ${output_path}`);
	}
	await rename(staging_path, output_path);
	await remove_database_sidecars(output_path);
}

/**
 * Detects the primary WhatsApp message schema and validates its identity columns.
 *
 * @param schema - Introspected input schema.
 * @param path - Original input path for diagnostics.
 * @returns Message family and actual table name.
 */
function detect_message_schema(
	schema: DatabaseSchema,
	path: string,
): { family: MessageSchemaFamily; table: "message" | "messages" } {
	const has_modern = schema.tables.has("message");
	const has_legacy = schema.tables.has("messages");
	if (has_modern === has_legacy) {
		throw new IncompatibleSchemaError(
			has_modern
				? `Input contains both message and messages tables; schema family is ambiguous: ${path}`
				: `Input contains neither message nor messages: ${path}`,
		);
	}
	if (has_modern) {
		for (const required_table of ["jid", "chat"]) {
			if (!schema.tables.has(required_table)) {
				throw new IncompatibleSchemaError(`Modern input lacks required ${required_table} table: ${path}`);
			}
		}
		const message = schema.tables.get("message");
		A(message !== undefined, "Detected modern table must exist");
		const missing = modern_message_columns.filter((column) => !message.columns_by_name.has(column));
		if (missing.length > 0) {
			throw new IncompatibleSchemaError(`Modern message table is missing required columns ${missing.join(", ")}: ${path}`);
		}
		return { family: "modern", table: "message" };
	}
	const messages = schema.tables.get("messages");
	A(messages !== undefined, "Detected legacy table must exist");
	const missing = legacy_message_columns.filter((column) => !messages.columns_by_name.has(column));
	if (missing.length > 0) {
		throw new IncompatibleSchemaError(`Legacy messages table is missing required columns ${missing.join(", ")}: ${path}`);
	}
	return { family: "legacy", table: "messages" };
}

/**
 * Converts MAX(timestamp) to a safe number while accepting an empty table.
 *
 * @param value - SQLite aggregate value.
 * @param path - Input path for diagnostics.
 * @returns Maximum timestamp or null.
 */
function maximum_timestamp(value: SqlValue | undefined, path: string): number | null {
	if (value === null || value === undefined) {
		return null;
	}
	return to_safe_integer(value, `maximum message timestamp in ${path}`);
}

/**
 * Computes a streaming SHA-256 digest without retaining a database in memory.
 *
 * @param path - Closed snapshot file.
 * @returns Lowercase hexadecimal SHA-256 digest.
 */
async function sha256_file(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) {
		hash.update(chunk);
	}
	return hash.digest("hex");
}

/**
 * Opens and validates a consistent input snapshot.
 *
 * @param original_path - User-supplied input path after resolution.
 * @param snapshot_path - Closed snapshot path.
 * @param snapshot_sha256 - Digest of the exact snapshot being inspected.
 * @param snapshot_size_bytes - Byte length of the exact snapshot being inspected.
 * @returns Public summary paired with the inspected snapshot.
 */
function inspect_snapshot(
	original_path: string,
	snapshot_path: string,
	snapshot_sha256: string,
	snapshot_size_bytes: number,
): PreparedInput {
	const database = open_read_only_database(snapshot_path);
	try {
		const quick_check_rows = query_rows(database, "PRAGMA quick_check")
			.map((row) => String(row["quick_check"]));
		const quick_check = quick_check_rows.join("; ");
		if (quick_check_rows.length !== 1 || quick_check_rows[0]?.toLowerCase() !== "ok") {
			throw new InvalidDatabaseError(`PRAGMA quick_check failed for ${original_path}: ${quick_check}`);
		}
		const schema = read_database_schema(database, "main");
		const detected = detect_message_schema(schema, original_path);
		const message_count = query_integer(
			database,
			`SELECT COUNT(*) FROM ${quote_qualified_identifier("main", detected.table)}`,
		);
		const timestamp_row = query_row(
			database,
			`SELECT MAX(timestamp) AS maximum_timestamp FROM ${quote_qualified_identifier("main", detected.table)}`,
		);
		const table_count = [...schema.tables.values()].filter((table) => table.table_type === "table").length;
		return {
			summary: {
				path: original_path,
				snapshot_sha256,
				snapshot_size_bytes,
				message_schema_family: detected.family,
				message_table: detected.table,
				message_count,
				maximum_message_timestamp: maximum_timestamp(timestamp_row?.["maximum_timestamp"], original_path),
				table_count,
				quick_check,
			},
			snapshot_path,
		};
	} finally {
		database.close();
	}
}

/**
 * Creates and inspects a transactionally consistent input snapshot.
 *
 * @param original_path - Resolved input path.
 * @param snapshot_path - New temporary path.
 * @param logger - Progress logger.
 * @returns Validated prepared input.
 */
async function prepare_input(
	original_path: string,
	snapshot_path: string,
	logger: MergeLogger,
): Promise<PreparedInput> {
	logger.info("Creating consistent input snapshot", { input_path: original_path });
	await snapshot_database(original_path, snapshot_path, logger);
	const [snapshot_sha256, snapshot_metadata] = await Promise.all([
		sha256_file(snapshot_path),
		stat(snapshot_path),
	]);
	const prepared = inspect_snapshot(
		original_path,
		snapshot_path,
		snapshot_sha256,
		snapshot_metadata.size,
	);
	logger.info("Validated input snapshot", {
		input_path: original_path,
		message_schema_family: prepared.summary.message_schema_family,
		message_count: prepared.summary.message_count,
		maximum_message_timestamp: prepared.summary.maximum_message_timestamp,
		table_count: prepared.summary.table_count,
	});
	return prepared;
}

/**
 * Chooses which snapshot is cloned and therefore wins shared-row payload conflicts.
 *
 * @param left - Prepared left input.
 * @param right - Prepared right input.
 * @param selection - Explicit or newest-selection policy.
 * @returns Chosen base/source orientation.
 */
function select_inputs(left: PreparedInput, right: PreparedInput, selection: BaseSelection): SelectedInputs {
	if (selection === "left") {
		return { base: left, source: right };
	}
	if (selection === "right") {
		return { base: right, source: left };
	}
	const left_timestamp  = left.summary.maximum_message_timestamp ?? Number.NEGATIVE_INFINITY;
	const right_timestamp = right.summary.maximum_message_timestamp ?? Number.NEGATIVE_INFINITY;
	if (left_timestamp !== right_timestamp) {
		return left_timestamp > right_timestamp
			? { base: left, source: right }
			: { base: right, source: left };
	}
	if (left.summary.message_count !== right.summary.message_count) {
		return left.summary.message_count > right.summary.message_count
			? { base: left, source: right }
			: { base: right, source: left };
	}
	return { base: left, source: right };
}

/**
 * Confirms both inputs belong to the same supported schema family.
 *
 * @param left - Prepared left input.
 * @param right - Prepared right input.
 */
function assert_compatible_families(left: PreparedInput, right: PreparedInput): void {
	if (
		left.summary.message_schema_family !== right.summary.message_schema_family
		|| left.summary.message_table !== right.summary.message_table
	) {
		throw new IncompatibleSchemaError(
			`Inputs use different message schema families: `
			+ `${left.summary.message_schema_family}/${left.summary.message_table} versus `
			+ `${right.summary.message_schema_family}/${right.summary.message_table}`,
		);
	}
}

/**
 * Reports top-level schema asymmetries without treating optional table drift as corruption.
 *
 * @param base_schema - Output schema.
 * @param source_schema - Imported source schema.
 * @returns Human-readable warnings.
 */
function schema_drift_warnings(base_schema: DatabaseSchema, source_schema: DatabaseSchema): readonly string[] {
	const warnings: string[] = [];
	const base_only = [...base_schema.tables.keys()]
		.filter((table) => !source_schema.tables.has(table))
		.sort();
	const source_only = [...source_schema.tables.keys()]
		.filter((table) => !base_schema.tables.has(table))
		.sort();
	if (base_only.length > 0) {
		warnings.push(`Base-only tables retained without source rows: ${base_only.join(", ")}`);
	}
	if (source_only.length > 0) {
		warnings.push(`Source-only tables cannot be represented by the base schema and were not imported: ${source_only.join(", ")}`);
	}
	return warnings;
}

/**
 * Switches the completed output to a self-contained rollback-journal database.
 *
 * @param database - Open output connection after the merge transaction.
 * @param logger - Progress logger.
 */
function finalize_database_file(database: DatabaseSync, logger: MergeLogger): void {
	try {
		database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	} catch (error) {
		logger.debug("WAL checkpoint was not applicable", { error: String(error) });
	}
	const row = query_row(database, "PRAGMA journal_mode = DELETE");
	logger.debug("Finalized output journal mode", { journal_mode: row === undefined ? null : Object.values(row)[0] });
}

/**
 * Encodes values unsupported by vanilla JSON while preserving forensic meaning.
 *
 * @param _key - JSON property key, unused.
 * @param value - Candidate report value.
 * @returns JSON-compatible replacement.
 */
function report_json_replacer(_key: string, value: unknown): unknown {
	if (typeof value === "bigint") {
		return value.toString(10);
	}
	if (value instanceof Uint8Array) {
		return { encoding: "hex", data: Buffer.from(value).toString("hex") };
	}
	return value;
}

/**
 * Atomically writes the machine-readable audit report with restrictive permissions.
 *
 * @param report_path - Final report path.
 * @param report - Completed report object.
 * @param replace_existing - Whether a previously validated report may be replaced.
 */
async function write_report(report_path: string, report: MergeReport, replace_existing: boolean): Promise<void> {
	await mkdir(dirname(report_path), { recursive: true });
	const temporary_path = join(
		dirname(report_path),
		`.${basename(report_path)}.${process.pid}.${randomUUID()}.tmp`,
	);
	try {
		const json = `${JSON.stringify(report, report_json_replacer, "\t")}\n`;
		await writeFile(temporary_path, json, { encoding: "utf8", mode: 0o600, flag: "wx" });
		if (!replace_existing && await path_exists(report_path)) {
			throw new MergeError(`Audit report appeared while the merge was running: ${report_path}`);
		}
		await rename(temporary_path, report_path);
	} catch (error) {
		await rm(temporary_path, { force: true });
		throw error;
	}
}

/**
 * Executes the attached-database merge inside one immediate transaction.
 *
 * @param database - Writable output with source attached.
 * @param base_schema - Introspected output schema.
 * @param source_schema - Introspected attached source schema.
 * @param message_table - Supported primary message table.
 * @param options - Runtime policies and logger.
 * @returns Session accounting and verification.
 */
function run_merge_session(
	database: DatabaseSync,
	base_schema: DatabaseSchema,
	source_schema: DatabaseSchema,
	message_table: "message" | "messages",
	options: NormalizedMergeOptions,
): MergeSessionResult {
	const relations = infer_column_relations(database, base_schema, message_table);
	options.logger.debug("Inferred identifier relationships", { relation_count: relations.length });
	const session = new MergeSession({
		database,
		base_schema,
		source_schema,
		relations,
		message_table,
		strict_conflicts: options.strict_conflicts,
		preserve_sort_ids: options.preserve_sort_ids,
		logger: options.logger,
	});
	return in_immediate_transaction(database, () => session.run());
}

/**
 * Merges two compatible WhatsApp Android databases without modifying either input.
 *
 * @param options - Input paths, output path, conflict policy, and logger.
 * @returns Completed audit report after all verification succeeds.
 */
export async function merge_whatsapp_databases(options: MergeOptions): Promise<MergeReport> {
	const normalized = normalize_options(options);
	const started_at = new Date().toISOString();
	await validate_paths(normalized);
	const work_directory = await mkdtemp(join(tmpdir(), "wa-tail-merge-"));
	const left_snapshot  = join(work_directory, "left.snapshot.db");
	const right_snapshot = join(work_directory, "right.snapshot.db");
	const actual_output = normalized.dry_run
		? join(work_directory, "dry-run-output.db")
		: database_staging_path(normalized.output_path);
	let database: DatabaseSync | null = null;
	let source_attached = false;
	let output_published = false;
	try {
		const [left, right] = await Promise.all([
			prepare_input(normalized.left_path, left_snapshot, normalized.logger),
			prepare_input(normalized.right_path, right_snapshot, normalized.logger),
		]);
		assert_compatible_families(left, right);
		const selected = select_inputs(left, right, normalized.base_selection);
		normalized.logger.info("Selected merge orientation", {
			base_path: selected.base.summary.path,
			source_path: selected.source.summary.path,
			selection: normalized.base_selection,
		});
		await clone_snapshot(selected.base.snapshot_path, actual_output, normalized.logger);
		await chmod(actual_output, 0o600);
		database = open_write_database(actual_output);
		attach_source_database(database, selected.source.snapshot_path);
		source_attached = true;
		const base_schema   = read_database_schema(database, "main");
		const source_schema = read_database_schema(database, "source");
		const drift_warnings = schema_drift_warnings(base_schema, source_schema);
		for (const warning of drift_warnings) {
			normalized.logger.warning(warning);
		}
		const session_result = run_merge_session(
			database,
			base_schema,
			source_schema,
			selected.base.summary.message_table,
			normalized,
		);
		detach_source_database(database);
		source_attached = false;
		finalize_database_file(database, normalized.logger);
		database.close();
		database = null;
		if (!normalized.dry_run) {
			await publish_database(actual_output, normalized.output_path, normalized.force);
			output_published = true;
		}
		const completed_at = new Date().toISOString();
		const dry_run_warning = normalized.dry_run
			? ["Dry-run output was verified and then deleted; only the audit report was retained."]
			: [];
		const report: MergeReport = {
			format_version: 1,
			program_version,
			started_at,
			completed_at,
			dry_run: normalized.dry_run,
			inputs: [left.summary, right.summary],
			base_path: selected.base.summary.path,
			source_path: selected.source.summary.path,
			output_path: normalized.output_path,
			message_schema_family: selected.base.summary.message_schema_family,
			tables: session_result.tables,
			total_inserted_rows: session_result.tables.reduce((sum, table) => sum + table.inserted_rows, 0),
			message_conflict_count: session_result.message_conflict_count,
			message_conflict_samples: session_result.message_conflict_samples,
			verification: session_result.verification,
			warnings: [...new Set([...drift_warnings, ...session_result.warnings, ...dry_run_warning])],
		};
		await write_report(normalized.report_path, report, normalized.force);
		if (normalized.dry_run) {
			await remove_database_files(actual_output);
		}
		normalized.logger.info("Merge completed and verified", {
			output_path: normalized.dry_run ? null : normalized.output_path,
			report_path: normalized.report_path,
			total_inserted_rows: report.total_inserted_rows,
			message_conflict_count: report.message_conflict_count,
		});
		return report;
	} catch (error) {
		if (database !== null) {
			if (source_attached) {
				try {
					detach_source_database(database);
				} catch {
					// Closing the connection below releases the attachment.
				}
			}
			try {
				database.close();
			} catch {
				// Preserve the primary merge failure.
			}
		}
		if (!output_published && normalized.keep_partial && !normalized.dry_run) {
			try {
				await publish_database(actual_output, normalized.output_path, normalized.force);
				output_published = true;
				normalized.logger.warning("Retained failed output for forensic inspection", {
					output_path: normalized.output_path,
				});
			} catch (retention_error) {
				normalized.logger.error("Could not retain failed output", {
					output_path: normalized.output_path,
					error: String(retention_error),
				});
			}
		}
		if (!output_published) {
			await remove_database_files(actual_output);
		}
		throw error;
	} finally {
		await rm(work_directory, { recursive: true, force: true });
	}
}
