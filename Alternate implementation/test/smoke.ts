// Model-output: ChatGPT 5.6 Pro
import assert from "node:assert/strict";
import { access, readFile, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { merge_whatsapp_databases, MessageConflictError, UnresolvedReferenceError } from "../src/index.ts";
import { create_legacy_fixture, create_modern_fixture, open_modern_wal_writer_with_tail } from "./fixtures.ts";

/**
 * Returns one integer aggregate from a database.
 *
 * @param database - Open SQLite connection.
 * @param sql - Query returning one aliased value named count.
 * @returns Safe aggregate value.
 */
function query_count(database: DatabaseSync, sql: string): number {
	const row = database.prepare(sql).get() as { count?: number | bigint } | undefined;
	assert.ok(row !== undefined);
	const value = row.count;
	assert.ok(typeof value === "number" || typeof value === "bigint");
	const result = Number(value);
	assert.ok(Number.isSafeInteger(result));
	return result;
}

/**
 * Returns one text value from a database.
 *
 * @param database - Open SQLite connection.
 * @param sql - Query returning one aliased value named value.
 * @returns Text query result.
 */
function query_text(database: DatabaseSync, sql: string): string {
	const row = database.prepare(sql).get() as { value?: string } | undefined;
	assert.ok(row !== undefined);
	const value = row.value;
	assert.ok(typeof value === "string");
	return value;
}

/** Verifies the modern schema merge and every representative dependency chain. */
async function smoke_modern_merge(): Promise<void> {
	const workspace = await create_modern_fixture();
	try {
		const report = await merge_whatsapp_databases({
			left_path: workspace.left_path,
			right_path: workspace.right_path,
			output_path: workspace.output_path,
			report_path: workspace.report_path,
			base_selection: "left",
		});
		assert.equal(report.verification.expected_message_union_count, 5);
		assert.equal(report.verification.actual_message_union_count, 5);
		assert.equal(report.verification.dangling_reference_count, 0);
		assert.equal(report.verification.duplicate_message_identity_count, 0);
		assert.equal(report.message_conflict_count, 0);
		const database = new DatabaseSync(workspace.output_path, { readOnly: true });
		try {
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM message"), 5);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM jid"), 6);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM chat"), 3);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM message_media"), 2);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM message_mentions"), 1);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM message_add_on"), 3);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM message_add_on_reaction"), 2);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM message_poll"), 3);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM message_poll_option"), 5);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM message_add_on_poll_vote"), 1);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM message_add_on_poll_vote_selected_option"), 1);
			assert.equal(query_count(database, `
				SELECT COUNT(*) AS count
				FROM message_poll_option AS option
				JOIN message AS message ON message._id = option.message_row_id
				WHERE message.key_id = 'shared-1'
			`), 2);
			assert.equal(query_count(database, `
				SELECT SUM(option.vote_total) AS count
				FROM message_poll_option AS option
				JOIN message AS message ON message._id = option.message_row_id
				WHERE message.key_id = 'shared-1'
			`), 3);
			assert.equal(query_count(database, `
				SELECT poll.correct_option_id AS count
				FROM message_poll AS poll
				JOIN message AS message ON message._id = poll.message_row_id
				WHERE message.key_id = 'shared-1'
			`), 1);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM receipt_device"), 2);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM message_add_on_receipt_device"), 2);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM message_vcard"), 2);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM message_vcard_jid"), 1);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM message_details"), 1);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM quick_replies"), 2);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM keywords"), 2);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM quick_reply_keywords"), 2);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM pay_transaction"), 2);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM invoice_transactions"), 2);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM bcall_session"), 2);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM message_bcall_session"), 2);
			assert.equal(query_text(database, `
				SELECT j.raw_string AS value
				FROM message AS m
				JOIN jid AS j ON j._id = m.sender_jid_row_id
				WHERE m.key_id = 'right-tail'
			`), "bob@s.whatsapp.net");
			assert.equal(query_text(database, `
				SELECT j.raw_string AS value
				FROM message_mentions AS mm
				JOIN jid AS j ON j._id = mm.jid_row_id
				JOIN message AS m ON m._id = mm.message_row_id
				WHERE m.key_id = 'right-tail'
			`), "right-sender@s.whatsapp.net");
			assert.equal(query_text(database, `
				SELECT keyword.keyword AS value
				FROM quick_reply_keywords AS link
				JOIN quick_replies AS reply ON reply._id = link.quick_reply_id
				JOIN keywords AS keyword ON keyword._id = link.keyword_id
				WHERE reply.title = 'right reply'
			`), "right keyword");
			assert.equal(query_text(database, `
				SELECT payment.id AS value
				FROM invoice_transactions AS invoice
				JOIN message AS message ON message._id = invoice.message_row_id
				JOIN pay_transaction AS payment ON payment._id = invoice.pay_transaction_id
				WHERE message.key_id = 'right-tail'
			`), "right-payment");
			assert.equal(query_text(database, `
				SELECT session.session_id AS value
				FROM message_bcall_session AS linked
				JOIN bcall_session AS session ON session._id = linked.bcall_session_row_id
				JOIN message AS message ON message._id = linked.message_row_id
				WHERE message.key_id = 'right-tail'
			`), "right-session");
			assert.equal(query_count(database, `
				SELECT COUNT(*) AS count
				FROM message_add_on_poll_vote_selected_option AS selected
				JOIN message_poll_option AS option ON option._id = selected.message_poll_option_id
				JOIN message AS message ON message._id = option.message_row_id
				WHERE message.key_id = 'right-poll' AND option.option_name = 'Right A'
			`), 1);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM message WHERE sort_id != _id"), 0);
			assert.equal(query_text(database, "SELECT value AS value FROM props WHERE key = 'fts_ready'"), "0");
		} finally {
			database.close();
		}
	} finally {
		await workspace.cleanup();
	}
}

/** Verifies non-strict and strict durable shared-message conflict handling. */
async function smoke_conflicts(): Promise<void> {
	const permissive = await create_modern_fixture({ right_shared_text: "divergent shared payload" });
	try {
		const report = await merge_whatsapp_databases({
			left_path: permissive.left_path,
			right_path: permissive.right_path,
			output_path: permissive.output_path,
			report_path: permissive.report_path,
			base_selection: "left",
		});
		assert.equal(report.message_conflict_count, 1);
		assert.equal(report.message_conflict_samples.length, 1);
		const database = new DatabaseSync(permissive.output_path, { readOnly: true });
		try {
			assert.equal(query_text(database, "SELECT text_data AS value FROM message WHERE key_id = 'shared-1'"), "shared payload");
		} finally {
			database.close();
		}
	} finally {
		await permissive.cleanup();
	}
	const strict = await create_modern_fixture({ right_shared_text: "divergent shared payload" });
	try {
		await assert.rejects(
			merge_whatsapp_databases({
				left_path: strict.left_path,
				right_path: strict.right_path,
				output_path: strict.output_path,
				report_path: strict.report_path,
				base_selection: "left",
				strict_conflicts: true,
			}),
			MessageConflictError,
		);
		await assert.rejects(access(strict.output_path));
	} finally {
		await strict.cleanup();
	}
}

/** Verifies that a primary-message identity reference is never silently filtered. */
async function smoke_rejects_dangling_message_identity(): Promise<void> {
	const workspace = await create_modern_fixture();
	try {
		const base_database   = new DatabaseSync(workspace.left_path);
		const source_database = new DatabaseSync(workspace.right_path);
		try {
			base_database.exec("DROP TRIGGER jid_bd_message");
			source_database.prepare("UPDATE message SET sender_jid_row_id = 999 WHERE key_id = 'right-tail'").run();
		} finally {
			base_database.close();
			source_database.close();
		}
		await assert.rejects(
			merge_whatsapp_databases({
				left_path: workspace.left_path,
				right_path: workspace.right_path,
				output_path: workspace.output_path,
				report_path: workspace.report_path,
				base_selection: "left",
			}),
			UnresolvedReferenceError,
		);
		await assert.rejects(access(workspace.output_path));
	} finally {
		await workspace.cleanup();
	}
}

/** Verifies that --force does not replace prior artifacts until a merge succeeds. */
async function smoke_force_preserves_existing_on_failure(): Promise<void> {
	const workspace = await create_modern_fixture({ right_shared_text: "divergent shared payload" });
	try {
		await writeFile(workspace.output_path, "original output\n", "utf8");
		await writeFile(workspace.report_path, "original report\n", "utf8");
		await assert.rejects(
			merge_whatsapp_databases({
				left_path: workspace.left_path,
				right_path: workspace.right_path,
				output_path: workspace.output_path,
				report_path: workspace.report_path,
				base_selection: "left",
				strict_conflicts: true,
				force: true,
			}),
			MessageConflictError,
		);
		assert.equal(await readFile(workspace.output_path, "utf8"), "original output\n");
		assert.equal(await readFile(workspace.report_path, "utf8"), "original report\n");
	} finally {
		await workspace.cleanup();
	}
}

/** Verifies successful --force publication and removal of stale SQLite sidecars. */
async function smoke_force_replaces_existing_on_success(): Promise<void> {
	const workspace = await create_modern_fixture();
	try {
		await writeFile(workspace.output_path, "original output\n", "utf8");
		await writeFile(workspace.output_path + "-wal", "stale wal\n", "utf8");
		await writeFile(workspace.output_path + "-shm", "stale shm\n", "utf8");
		await writeFile(workspace.output_path + "-journal", "stale journal\n", "utf8");
		await writeFile(workspace.report_path, "original report\n", "utf8");
		const report = await merge_whatsapp_databases({
			left_path: workspace.left_path,
			right_path: workspace.right_path,
			output_path: workspace.output_path,
			report_path: workspace.report_path,
			base_selection: "left",
			force: true,
		});
		assert.equal(report.verification.actual_message_union_count, 5);
		const database = new DatabaseSync(workspace.output_path, { readOnly: true });
		try {
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM message"), 5);
		} finally {
			database.close();
		}
		assert.match(await readFile(workspace.report_path, "utf8"), /"format_version": 1/);
		await assert.rejects(access(workspace.output_path + "-wal"));
		await assert.rejects(access(workspace.output_path + "-shm"));
		await assert.rejects(access(workspace.output_path + "-journal"));
	} finally {
		await workspace.cleanup();
	}
}

/** Verifies the legacy plural-messages merge and deferred pointer repair. */
async function smoke_legacy_merge(): Promise<void> {
	const workspace = await create_legacy_fixture();
	try {
		const report = await merge_whatsapp_databases({
			left_path: workspace.left_path,
			right_path: workspace.right_path,
			output_path: workspace.output_path,
			report_path: workspace.report_path,
			base_selection: "left",
		});
		assert.equal(report.verification.expected_message_union_count, 3);
		assert.equal(report.verification.actual_message_union_count, 3);
		assert.equal(report.verification.dangling_reference_count, 0);
		const database = new DatabaseSync(workspace.output_path, { readOnly: true });
		try {
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM messages"), 3);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM messages_quotes"), 1);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM receipts"), 2);
			assert.equal(query_count(database, "SELECT COUNT(*) AS count FROM message_thumbnails"), 2);
			assert.equal(query_count(database, `
				SELECT COUNT(*) AS count
				FROM messages AS message
				JOIN messages_quotes AS quote ON quote._id = message.quoted_row_id
				WHERE message.key_id IN ('left-tail', 'right-tail') AND quote.key_id = 'quoted-shared'
			`), 2);
			assert.equal(query_count(database, `
				SELECT COUNT(*) AS count
				FROM chat_list AS chat
				JOIN messages AS message ON message._id = chat.last_message_table_id
				WHERE chat.key_remote_jid = 'alice@s.whatsapp.net'
			`), 1);
		} finally {
			database.close();
		}
	} finally {
		await workspace.cleanup();
	}
}

/** Verifies that a committed, uncheckpointed WAL tail is present in the input snapshot. */
async function smoke_live_wal_snapshot(): Promise<void> {
	const workspace = await create_modern_fixture();
	let writer: DatabaseSync | null = null;
	try {
		writer = open_modern_wal_writer_with_tail(workspace.right_path);
		const report = await merge_whatsapp_databases({
			left_path: workspace.left_path,
			right_path: workspace.right_path,
			output_path: workspace.output_path,
			report_path: workspace.report_path,
			base_selection: "left",
		});
		assert.equal(report.verification.expected_message_union_count, 6);
		assert.equal(report.verification.actual_message_union_count, 6);
		const database = new DatabaseSync(workspace.output_path, { readOnly: true });
		try {
			assert.equal(query_text(database, "SELECT text_data AS value FROM message WHERE key_id = 'wal-tail'"), "committed WAL payload");
		} finally {
			database.close();
		}
	} finally {
		writer?.close();
		await workspace.cleanup();
	}
}

/** Verifies dry-run cleanup while retaining a complete report. */
async function smoke_dry_run(): Promise<void> {
	const workspace = await create_modern_fixture();
	try {
		const report = await merge_whatsapp_databases({
			left_path: workspace.left_path,
			right_path: workspace.right_path,
			output_path: workspace.output_path,
			report_path: workspace.report_path,
			dry_run: true,
		});
		assert.equal(report.dry_run, true);
		assert.equal(report.verification.actual_message_union_count, 5);
		await assert.rejects(access(workspace.output_path));
		await access(workspace.report_path);
	} finally {
		await workspace.cleanup();
	}
}

/** Runs the dependency-free integration smoke suite. */
async function main(): Promise<void> {
	await smoke_modern_merge();
	await smoke_conflicts();
	await smoke_rejects_dangling_message_identity();
	await smoke_force_preserves_existing_on_failure();
	await smoke_force_replaces_existing_on_success();
	await smoke_legacy_merge();
	await smoke_live_wal_snapshot();
	await smoke_dry_run();
	process.stdout.write("smoke suite passed\n");
}

await main();
