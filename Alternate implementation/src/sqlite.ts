// Model-output: ChatGPT 5.6 Pro
import { constants as fs_constants } from "node:fs";
import { access, copyFile, rm } from "node:fs/promises";
import { backup, DatabaseSync, type StatementResultingChanges } from "node:sqlite";
import { MergeError } from "./errors.ts";
import type { MergeLogger, SqlValue } from "./types.ts";

/** Object-shaped row returned by node:sqlite. */
export type SqlRow = Record<string, SqlValue>;

/**
 * Quotes one SQLite identifier without treating it as SQL text.
 *
 * @param identifier - Unqualified table, column, index, trigger, or schema name.
 * @returns Safely double-quoted SQLite identifier.
 */
export function quote_identifier(identifier: string): string {
	if (identifier.includes("\u0000")) {
		throw new MergeError("SQLite identifiers cannot contain a NUL byte");
	}
	return `"${identifier.replaceAll('"', '""')}"`;
}

/**
 * Quotes a schema-qualified SQLite identifier.
 *
 * @param schema_name - Attached schema name such as main, source, or temp.
 * @param identifier - Table or other object name inside that schema.
 * @returns Safely quoted qualified identifier.
 */
export function quote_qualified_identifier(schema_name: string, identifier: string): string {
	return `${quote_identifier(schema_name)}.${quote_identifier(identifier)}`;
}

/**
 * Executes a query and returns all object-shaped rows.
 *
 * @param database - Open SQLite connection.
 * @param sql - SQL statement containing positional placeholders.
 * @param parameters - Positional SQLite values bound to the statement.
 * @returns All result rows in database order.
 */
export function query_rows(
	database: DatabaseSync,
	sql: string,
	...parameters: readonly SqlValue[]
): readonly SqlRow[] {
	return database.prepare(sql).all(...parameters) as unknown as readonly SqlRow[];
}

/**
 * Executes a query and returns its first row.
 *
 * @param database - Open SQLite connection.
 * @param sql - SQL statement containing positional placeholders.
 * @param parameters - Positional SQLite values bound to the statement.
 * @returns First result row, or undefined when the result is empty.
 */
export function query_row(
	database: DatabaseSync,
	sql: string,
	...parameters: readonly SqlValue[]
): SqlRow | undefined {
	return database.prepare(sql).get(...parameters) as unknown as SqlRow | undefined;
}

/**
 * Converts a SQLite integer representation to a safe JavaScript number.
 *
 * @param value - Number, bigint, or decimal string returned by SQLite.
 * @param context - Human-readable field description used in failures.
 * @returns The exact integer as a JavaScript number.
 */
export function to_safe_integer(value: unknown, context: string): number {
	let integer: bigint;
	if (typeof value === "bigint") {
		integer = value;
	} else if (typeof value === "number") {
		if (!Number.isSafeInteger(value)) {
			throw new MergeError(`${context} is not a safe integer: ${String(value)}`);
		}
		return value;
	} else if (typeof value === "string" && /^-?\d+$/u.test(value)) {
		integer = BigInt(value);
	} else {
		throw new MergeError(`${context} is not an integer: ${String(value)}`);
	}
	if (integer < BigInt(Number.MIN_SAFE_INTEGER) || integer > BigInt(Number.MAX_SAFE_INTEGER)) {
		throw new MergeError(`${context} exceeds JavaScript's exact integer range: ${integer.toString(10)}`);
	}
	return Number(integer);
}

/**
 * Executes a scalar integer query.
 *
 * @param database - Open SQLite connection.
 * @param sql - SQL statement expected to produce one scalar row.
 * @param parameters - Positional SQLite values bound to the statement.
 * @returns Exact safe integer from the first column of the first row.
 */
export function query_integer(
	database: DatabaseSync,
	sql: string,
	...parameters: readonly SqlValue[]
): number {
	const row = query_row(database, sql, ...parameters);
	if (row === undefined) {
		throw new MergeError("Integer query returned no rows");
	}
	const values = Object.values(row);
	if (values.length !== 1) {
		throw new MergeError(`Integer query returned ${values.length} columns instead of one`);
	}
	return to_safe_integer(values[0], "SQLite scalar result");
}

/**
 * Converts a node:sqlite mutation result to a safe row-change count.
 *
 * @param result - Result returned by StatementSync.run().
 * @returns Number of rows changed by that statement.
 */
export function statement_change_count(result: StatementResultingChanges): number {
	return to_safe_integer(result.changes, "SQLite statement change count");
}

/**
 * Opens an existing database with writes disabled.
 *
 * @param database_path - Plaintext SQLite database path.
 * @returns Open read-only connection owned by the caller.
 */
export function open_read_only_database(database_path: string): DatabaseSync {
	const database = new DatabaseSync(database_path, {
		readOnly: true,
		enableForeignKeyConstraints: false,
		timeout: 30_000,
	});
	database.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 30000;");
	return database;
}

/**
 * Opens a writable output database with all automatic relation enforcement disabled.
 *
 * @param database_path - Existing cloned SQLite database path.
 * @returns Open writable connection owned by the caller.
 */
export function open_write_database(database_path: string): DatabaseSync {
	const database = new DatabaseSync(database_path, {
		readOnly: false,
		enableForeignKeyConstraints: false,
		timeout: 30_000,
	});
	database.exec(`
		PRAGMA foreign_keys = OFF;
		PRAGMA recursive_triggers = OFF;
		PRAGMA busy_timeout = 30000;
	`);
	return database;
}

/**
 * Attaches one immutable snapshot under the fixed source schema name.
 *
 * @param database - Writable output connection.
 * @param source_path - Closed source-snapshot path.
 */
export function attach_source_database(database: DatabaseSync, source_path: string): void {
	database.prepare(`ATTACH DATABASE ? AS ${quote_identifier("source")}`).run(source_path);
}

/**
 * Detaches the source snapshot from an output connection.
 *
 * @param database - Connection with source attached.
 */
export function detach_source_database(database: DatabaseSync): void {
	database.exec(`DETACH DATABASE ${quote_identifier("source")}`);
}

/**
 * Runs synchronous work inside BEGIN IMMEDIATE with guaranteed rollback on failure.
 *
 * @param database - Writable SQLite connection.
 * @param operation - Synchronous operation whose return value is preserved.
 * @returns The operation's return value after a successful commit.
 */
export function in_immediate_transaction<Result>(
	database: DatabaseSync,
	operation: () => Result,
): Result {
	database.exec("BEGIN IMMEDIATE");
	try {
		const result = operation();
		database.exec("COMMIT");
		return result;
	} catch (error) {
		try {
			database.exec("ROLLBACK");
		} catch {
			// Preserve the original transaction failure.
		}
		throw error;
	}
}

/**
 * Tests whether a filesystem path currently exists.
 *
 * @param candidate_path - File or directory path to test.
 * @returns True when stat/access succeeds, false only for ENOENT.
 */
export async function path_exists(candidate_path: string): Promise<boolean> {
	try {
		await access(candidate_path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return false;
		}
		throw error;
	}
}

/**
 * Deletes SQLite sidecars associated with one database path.
 *
 * @param database_path - Main database path whose sidecars should be removed.
 */
export async function remove_database_sidecars(database_path: string): Promise<void> {
	await Promise.all([
		rm(`${database_path}-wal`,     { force: true }),
		rm(`${database_path}-shm`,     { force: true }),
		rm(`${database_path}-journal`, { force: true }),
	]);
}

/**
 * Deletes a database and every common SQLite sidecar.
 *
 * @param database_path - Main database path to remove.
 */
export async function remove_database_files(database_path: string): Promise<void> {
	await Promise.all([
		rm(database_path, { force: true }),
		remove_database_sidecars(database_path),
	]);
}

/**
 * Creates a consistent closed snapshot of a potentially live SQLite input.
 *
 * @param source_path - Existing plaintext SQLite database.
 * @param snapshot_path - New private snapshot path.
 * @param logger - Progress logger.
 */
export async function snapshot_database(
	source_path: string,
	snapshot_path: string,
	logger: MergeLogger,
): Promise<void> {
	await remove_database_files(snapshot_path);
	const source_database = open_read_only_database(source_path);
	try {
		logger.debug("Creating consistent SQLite snapshot", { source_path, snapshot_path });
		const pages = await backup(source_database, snapshot_path, {
			rate: 256,
			progress({ totalPages, remainingPages }) {
				logger.trace("SQLite snapshot progress", {
					source_path,
					total_pages: totalPages,
					remaining_pages: remainingPages,
				});
			},
		});
		logger.debug("Created consistent SQLite snapshot", { source_path, snapshot_path, pages });
	} catch (error) {
		await remove_database_files(snapshot_path);
		throw new MergeError(`Could not snapshot SQLite database: ${source_path}`, error);
	} finally {
		source_database.close();
	}
}

/**
 * Clones a closed base snapshot into the output staging path.
 *
 * @param snapshot_path - Closed consistent base snapshot.
 * @param staging_path - New staging database path.
 * @param logger - Progress logger.
 */
export async function clone_snapshot(
	snapshot_path: string,
	staging_path: string,
	logger: MergeLogger,
): Promise<void> {
	await remove_database_files(staging_path);
	try {
		await copyFile(snapshot_path, staging_path, fs_constants.COPYFILE_EXCL);
		logger.debug("Cloned base snapshot", { snapshot_path, staging_path });
	} catch (error) {
		await remove_database_files(staging_path);
		throw new MergeError(`Could not clone base snapshot to ${staging_path}`, error);
	}
}
