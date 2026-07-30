// Model-output: ChatGPT 5.6 Pro
import {
	configure,
	dispose,
	getConsoleSink,
	getLogger,
	type LogLevel as LogTapeLevel,
} from "@logtape/logtape";
import { MergeError } from "./errors.ts";
import { merge_whatsapp_databases } from "./merge.ts";
import type {
	BaseSelection,
	LogLevel,
	LogProperties,
	MergeLogger,
	MergeOptions,
} from "./types.ts";
import { program_version } from "./version.ts";

/** Parsed command-line values before they are converted to the public API. */
interface CliArguments {
	/** First input database. */
	left_path: string;
	/** Second input database. */
	right_path: string;
	/** New output database. */
	output_path: string;
	/** Optional report override. */
	report_path?: string;
	/** Base-selection policy. */
	base_selection: BaseSelection;
	/** Replace existing artifacts. */
	force: boolean;
	/** Verify against a temporary output. */
	dry_run: boolean;
	/** Reject durable shared-message differences. */
	strict_conflicts: boolean;
	/** Retain failed output. */
	keep_partial: boolean;
	/** Keep imported sort IDs. */
	preserve_sort_ids: boolean;
	/** Console logging threshold. */
	log_level: LogLevel;
}

/** Mutable option values accumulated by the parser. */
interface PartialCliArguments {
	left_path?: string;
	right_path?: string;
	output_path?: string;
	report_path?: string;
	base_selection?: BaseSelection;
	log_level?: LogLevel;
	force: boolean;
	dry_run: boolean;
	strict_conflicts: boolean;
	keep_partial: boolean;
	preserve_sort_ids: boolean;
}

const usage = `whatsapp-tail-merger ${program_version}

Usage:
  wa-tail-merge --left LEFT.db --right RIGHT.db --output MERGED.db [options]
  wa-tail-merge LEFT.db RIGHT.db MERGED.db [options]

Required:
  --left PATH                  First immutable msgstore database
  --right PATH                 Second immutable msgstore database
  --output PATH                New merged database to create

Options:
  --report PATH                JSON audit report (default: OUTPUT.merge-report.json)
  --base newest|left|right     Clone this input; shared-row conflicts retain its values
  --strict-conflicts           Abort if shared messages differ in durable payload columns
  --preserve-sort-ids          Do not set imported modern message.sort_id to its new _id
  --dry-run                    Merge and verify in a temporary database, then delete it
  --keep-partial               Retain a failed non-dry-run output for forensic inspection
  --force                      Replace an existing output/report
  --log-level LEVEL            trace, debug, info, warning, error, or fatal (default: info)
  -h, --help                   Show this help
  -V, --version                Show the program version

The inputs are never modified. Make verified backups before restoring a merged database to a device.
`;

/**
 * Raises a command-line usage error.
 *
 * @param message - Specific invalid argument explanation.
 * @returns Never returns.
 */
function usage_error(message: string): never {
	throw new MergeError(`${message}\n\n${usage}`);
}

/**
 * Normalizes a user-supplied logging level.
 *
 * @param value - Raw level spelling.
 * @returns Supported LogTape level.
 */
function parse_log_level(value: string): LogLevel {
	const normalized = value === "warn" ? "warning" : value;
	if (!["trace", "debug", "info", "warning", "error", "fatal"].includes(normalized)) {
		return usage_error(`Invalid --log-level value: ${value}`);
	}
	return normalized as LogLevel;
}

/**
 * Validates an explicit base-selection value.
 *
 * @param value - Raw selection spelling.
 * @returns Supported base-selection policy.
 */
function parse_base_selection(value: string): BaseSelection {
	if (!["newest", "left", "right"].includes(value)) {
		return usage_error(`Invalid --base value: ${value}`);
	}
	return value as BaseSelection;
}

/**
 * Assigns a single-valued option and rejects duplicate declarations.
 *
 * @param current - Existing value, when already assigned.
 * @param value - New option value.
 * @param option_name - Option name for diagnostics.
 * @returns The new value.
 */
function assign_once(current: string | undefined, value: string, option_name: string): string {
	if (current !== undefined) {
		return usage_error(`Option ${option_name} was specified more than once`);
	}
	if (value.length === 0) {
		return usage_error(`Option ${option_name} requires a non-empty value`);
	}
	return value;
}

/**
 * Reads an option's inline or following value.
 *
 * @param arguments_ - Complete argument vector.
 * @param index - Current option index.
 * @param inline_value - Value after an equals sign, when present.
 * @param option_name - Option name for diagnostics.
 * @returns Parsed value and the next argument index to process.
 */
function read_option_value(
	arguments_: readonly string[],
	index: number,
	inline_value: string | undefined,
	option_name: string,
): { value: string; next_index: number } {
	if (inline_value !== undefined) {
		if (inline_value.length === 0) {
			return usage_error(`Option ${option_name} requires a non-empty value`);
		}
		return { value: inline_value, next_index: index + 1 };
	}
	const value = arguments_[index + 1];
	if (value === undefined || value === "--" || value.startsWith("--")) {
		return usage_error(`Option ${option_name} requires a value`);
	}
	return { value, next_index: index + 2 };
}

/**
 * Parses long options, short help/version flags, and three optional positionals.
 *
 * @param arguments_ - Process arguments excluding node and script path.
 * @returns Complete validated CLI arguments, or null after help/version output.
 */
function parse_arguments(arguments_: readonly string[]): CliArguments | null {
	const parsed: PartialCliArguments = {
		force: false,
		dry_run: false,
		strict_conflicts: false,
		keep_partial: false,
		preserve_sort_ids: false,
	};
	const positionals: string[] = [];
	let options_ended = false;
	for (let index = 0; index < arguments_.length;) {
		const argument = arguments_[index];
		if (argument === undefined) {
			break;
		}
		if (options_ended || !argument.startsWith("-") || argument === "-") {
			positionals.push(argument);
			index += 1;
			continue;
		}
		if (argument === "--") {
			options_ended = true;
			index += 1;
			continue;
		}
		if (argument === "-h" || argument === "--help") {
			process.stdout.write(usage);
			return null;
		}
		if (argument === "-V" || argument === "--version") {
			process.stdout.write(`${program_version}\n`);
			return null;
		}
		const equals_index = argument.indexOf("=");
		const option_name = equals_index < 0 ? argument : argument.slice(0, equals_index);
		const inline_value = equals_index < 0 ? undefined : argument.slice(equals_index + 1);
		if (["--force", "--dry-run", "--strict-conflicts", "--keep-partial", "--preserve-sort-ids"].includes(option_name)) {
			if (inline_value !== undefined) {
				return usage_error(`Boolean option ${option_name} does not accept a value`);
			}
			switch (option_name) {
				case "--force": {
					parsed.force = true;
					break;
				}
				case "--dry-run": {
					parsed.dry_run = true;
					break;
				}
				case "--strict-conflicts": {
					parsed.strict_conflicts = true;
					break;
				}
				case "--keep-partial": {
					parsed.keep_partial = true;
					break;
				}
				case "--preserve-sort-ids": {
					parsed.preserve_sort_ids = true;
					break;
				}
				default: {
					return usage_error(`Unsupported option: ${option_name}`);
				}
			}
			index += 1;
			continue;
		}
		const read = read_option_value(arguments_, index, inline_value, option_name);
		switch (option_name) {
			case "--left": {
				parsed.left_path = assign_once(parsed.left_path, read.value, option_name);
				break;
			}
			case "--right": {
				parsed.right_path = assign_once(parsed.right_path, read.value, option_name);
				break;
			}
			case "--output": {
				parsed.output_path = assign_once(parsed.output_path, read.value, option_name);
				break;
			}
			case "--report": {
				parsed.report_path = assign_once(parsed.report_path, read.value, option_name);
				break;
			}
			case "--base": {
				if (parsed.base_selection !== undefined) {
					return usage_error("Option --base was specified more than once");
				}
				parsed.base_selection = parse_base_selection(read.value);
				break;
			}
			case "--log-level": {
				if (parsed.log_level !== undefined) {
					return usage_error("Option --log-level was specified more than once");
				}
				parsed.log_level = parse_log_level(read.value);
				break;
			}
			default: {
				return usage_error(`Unknown option: ${option_name}`);
			}
		}
		index = read.next_index;
	}
	if (positionals.length > 3) {
		return usage_error(`Expected at most three positional paths, received ${positionals.length}`);
	}
	const positional_names = ["left_path", "right_path", "output_path"] as const;
	for (let index = 0; index < positionals.length; index += 1) {
		const name = positional_names[index];
		const value = positionals[index];
		if (name === undefined || value === undefined) {
			continue;
		}
		if (parsed[name] !== undefined) {
			return usage_error(`Path ${name.replace("_path", "")} was provided both positionally and by option`);
		}
		parsed[name] = value;
	}
	if (parsed.left_path === undefined || parsed.right_path === undefined || parsed.output_path === undefined) {
		return usage_error("Left, right, and output database paths are required");
	}
	return {
		left_path: parsed.left_path,
		right_path: parsed.right_path,
		output_path: parsed.output_path,
		...(parsed.report_path === undefined ? {} : { report_path: parsed.report_path }),
		base_selection: parsed.base_selection ?? "newest",
		force: parsed.force,
		dry_run: parsed.dry_run,
		strict_conflicts: parsed.strict_conflicts,
		keep_partial: parsed.keep_partial,
		preserve_sort_ids: parsed.preserve_sort_ids,
		log_level: parsed.log_level ?? "info",
	};
}

/**
 * Adapts a configured LogTape logger to the merge engine's narrow logger contract.
 *
 * @param log_level - Lowest console log severity.
 * @returns Configured merge logger.
 */
async function configure_logger(log_level: LogLevel): Promise<MergeLogger> {
	await configure({
		sinks: {
			console: getConsoleSink(),
		},
		loggers: [
			{ category: ["logtape", "meta"], lowestLevel: "warning", sinks: ["console"] },
			{ category: ["whatsapp-tail-merger"], lowestLevel: log_level as LogTapeLevel, sinks: ["console"] },
		],
	});
	const logger = getLogger(["whatsapp-tail-merger"]);
	const properties_or_empty = (properties: LogProperties | undefined): Record<string, unknown> => (
		properties === undefined ? {} : { ...properties }
	);
	return {
		trace(message: string, properties?: LogProperties): void {
			logger.trace(message, properties_or_empty(properties));
		},
		debug(message: string, properties?: LogProperties): void {
			logger.debug(message, properties_or_empty(properties));
		},
		info(message: string, properties?: LogProperties): void {
			logger.info(message, properties_or_empty(properties));
		},
		warning(message: string, properties?: LogProperties): void {
			logger.warning(message, properties_or_empty(properties));
		},
		error(message: string, properties?: LogProperties): void {
			logger.error(message, properties_or_empty(properties));
		},
	};
}

/**
 * Converts parsed CLI fields to the public merge API without undefined option values.
 *
 * @param arguments_ - Complete parsed command-line values.
 * @param logger - Configured merge logger.
 * @returns Public merge options.
 */
function to_merge_options(arguments_: CliArguments, logger: MergeLogger): MergeOptions {
	return {
		left_path: arguments_.left_path,
		right_path: arguments_.right_path,
		output_path: arguments_.output_path,
		...(arguments_.report_path === undefined ? {} : { report_path: arguments_.report_path }),
		base_selection: arguments_.base_selection,
		force: arguments_.force,
		dry_run: arguments_.dry_run,
		strict_conflicts: arguments_.strict_conflicts,
		keep_partial: arguments_.keep_partial,
		preserve_sort_ids: arguments_.preserve_sort_ids,
		logger,
	};
}

/**
 * Extracts useful diagnostics without serializing arbitrary cyclic error objects.
 *
 * @param error - Unknown thrown value.
 * @returns Safe structured logging properties.
 */
function error_properties(error: unknown): Record<string, unknown> {
	if (!(error instanceof Error)) {
		return { error: String(error) };
	}
	const properties: Record<string, unknown> = {
		error_name: error.name,
		error_message: error.message,
	};
	if (error.cause instanceof Error) {
		properties["cause_name"]    = error.cause.name;
		properties["cause_message"] = error.cause.message;
	} else if (error.cause !== undefined) {
		properties["cause"] = String(error.cause);
	}
	return properties;
}

/**
 * Runs the command-line application and sets process.exitCode on failure.
 *
 * @param arguments_ - Process arguments excluding node and script path.
 */
async function main(arguments_: readonly string[]): Promise<void> {
	let logger: MergeLogger | null = null;
	try {
		const parsed = parse_arguments(arguments_);
		if (parsed === null) {
			return;
		}
		logger = await configure_logger(parsed.log_level);
		const report = await merge_whatsapp_databases(to_merge_options(parsed, logger));
		process.stdout.write(`${JSON.stringify({
			output_path: parsed.dry_run ? null : report.output_path,
			report_path: parsed.report_path ?? `${parsed.output_path}.merge-report.json`,
			total_inserted_rows: report.total_inserted_rows,
			message_conflict_count: report.message_conflict_count,
		}, null, "\t")}\n`);
	} catch (error) {
		process.exitCode = 1;
		if (logger === null) {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		} else {
			logger.error("Merge failed", error_properties(error));
		}
	} finally {
		if (logger !== null) {
			await dispose();
		}
	}
}

await main(process.argv.slice(2));
