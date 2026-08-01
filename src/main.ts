// Model-output: Claude Fable 5
//
// CLI wrapper around the tail merge. See merge.ts for the mechanics and
// README.md for the workflow around this tool (decrypt → merge → restore).

import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { exit } from "node:process";
import { ansiColorFormatter, configureSync, getConsoleSink, getLogger } from "@logtape/logtape";
import { MergeError, Merger } from "./merge.ts";

const log = getLogger(["wa_tail_merge"]);

const USAGE = `whatsapp-tail-merge --base BASE.db --other OTHER.db --out MERGED.db [options]

Merges the recently-diverged tails of two decrypted WhatsApp-for-Android
msgstore.db files (post-2021 schema). BASE should be the database you trust
more / used more recently; everything OTHER has that BASE lacks is copied in.

Options:
  --base PATH            base database (copied to --out first; never modified)
  --other PATH           diverged database to merge from (never modified)
  --out PATH             output path; must not exist yet
  --force-sort-renumber  renumber message.sort_id even if tails don't interleave
  --no-vacuum            skip the final VACUUM
  --verbose              debug-level logging
  --help                 this text`;

/**
 * @param argv Raw process arguments (no node/script prefix).
 * @returns Parsed and validated options plus the verbosity flag.
 */
function parse_cli(argv: string[]): {
	base: string; other: string; out: string;
	force_sort_renumber: boolean; vacuum: boolean; verbose: boolean;
} {
	const { values } = parseArgs({
		args: argv,
		options: {
			"base":                { type: "string" },
			"other":               { type: "string" },
			"out":                 { type: "string" },
			"force-sort-renumber": { type: "boolean", default: false },
			"no-vacuum":           { type: "boolean", default: false },
			"verbose":             { type: "boolean", default: false },
			"help":                { type: "boolean", default: false },
		},
	});
	if (values.help) {
		console.error(USAGE);
		exit(0);
	}
	for (const key of ["base", "other", "out"] as const) {
		if (values[key] === undefined) {
			throw new MergeError(`--${key} is required\n\n${USAGE}`);
		}
	}
	const base  = values.base!;
	const other = values.other!;
	const out   = values.out!;
	if (!existsSync(base)) {
		throw new MergeError(`base database not found: ${base}`);
	}
	if (!existsSync(other)) {
		throw new MergeError(`other database not found: ${other}`);
	}
	if (existsSync(out)) {
		throw new MergeError(`output already exists, refusing to overwrite: ${out}`);
	}
	return {
		base, other, out,
		force_sort_renumber: values["force-sort-renumber"],
		vacuum:              !values["no-vacuum"],
		verbose:             values.verbose,
	};
}

/** Entry point: configure logging, run the merge, print a summary. */
async function main(): Promise<void> {
	let cli;
	try {
		cli = parse_cli(process.argv.slice(2));
	} catch (error) {
		if (error instanceof MergeError) {
			console.error(error.message);
			exit(2);
		}
		throw error;
	}
	configureSync({
		sinks:   { console: getConsoleSink({ formatter: ansiColorFormatter }) },
		loggers: [
			{ category: ["wa_tail_merge"], sinks: ["console"], lowestLevel: cli.verbose ? "debug" : "info" },
			{ category: ["logtape", "meta"], sinks: ["console"], lowestLevel: "warning" },
		],
	});
	const merger = new Merger({
		base_path:  cli.base,
		other_path: cli.other,
		out_path:   cli.out,
		force_sort_renumber: cli.force_sort_renumber,
		vacuum:              cli.vacuum,
	});
	try {
		const report = await merger.run();
		const inserted = [...report.tables].filter(([, r]) => r.inserted > 0);
		log.info("merge complete: {tables} tables received rows, {chats} chats touched", {
			tables: inserted.length,
			chats:  report.touched_chats,
		});
		for (const [table, r] of inserted) {
			log.info("  {table}: +{inserted}", { table, inserted: r.inserted });
		}
		const orphaned = [...report.tables].filter(([, r]) => r.skipped > 0);
		if (orphaned.length > 0) {
			log.warn("skipped rows orphaned in --other (their required parent row is gone there too): {details}", () => ({
				details: orphaned.map(([table, r]) => `${table}: ${r.skipped}`).join(", "),
			}));
		}
		if (report.skipped_nonempty_tables.length > 0) {
			log.warn("not merged (state/legacy tables with rows in --other): {tables}", () => ({
				tables: report.skipped_nonempty_tables.join(", "),
			}));
		}
		log.info("wrote {out}", { out: cli.out });
	} catch (error) {
		if (error instanceof MergeError) {
			log.error("merge failed: {message}", { message: error.message });
			exit(1);
		}
		throw error;
	}
}

await main();
