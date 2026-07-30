// Model-output: ChatGPT 5.6 Pro
import { access, readFile, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { merge_whatsapp_databases, MessageConflictError, UnresolvedReferenceError } from "../src/index.ts";
import { create_legacy_fixture, create_modern_fixture, open_modern_wal_writer_with_tail } from "./fixtures.ts";

/**
 * Reads one safe integer aggregate.
 *
 * @param database - Open fixture connection.
 * @param sql - Query returning an aliased value named count.
 * @returns Safe integer result.
 */
function query_count(database: DatabaseSync, sql: string): number {
	const row = database.prepare(sql).get() as { count?: number | bigint } | undefined;
	expect(row).toBeDefined();
	const value = row?.count;
	expect(["number", "bigint"]).toContain(typeof value);
	const result = Number(value);
	expect(Number.isSafeInteger(result)).toBe(true);
	return result;
}

/**
 * Reads one text result.
 *
 * @param database - Open fixture connection.
 * @param sql - Query returning an aliased value named value.
 * @returns Text result.
 */
function query_text(database: DatabaseSync, sql: string): string {
	const row = database.prepare(sql).get() as { value?: string } | undefined;
	expect(row).toBeDefined();
	expect(typeof row?.value).toBe("string");
	return row?.value ?? "";
}

describe("merge_whatsapp_databases", () => {
	it("merges a modern divergent tail while remapping every representative dependency", async () => {
		const workspace = await create_modern_fixture();
		try {
			const report = await merge_whatsapp_databases({
				left_path: workspace.left_path,
				right_path: workspace.right_path,
				output_path: workspace.output_path,
				report_path: workspace.report_path,
				base_selection: "left",
			});
			expect(report.verification).toMatchObject({
				expected_message_union_count: 5,
				actual_message_union_count: 5,
				duplicate_message_identity_count: 0,
				dangling_reference_count: 0,
			});
			expect(report.message_conflict_count).toBe(0);
			const database = new DatabaseSync(workspace.output_path, { readOnly: true });
			try {
				expect(query_count(database, "SELECT COUNT(*) AS count FROM message")).toBe(5);
				expect(query_count(database, "SELECT COUNT(*) AS count FROM jid")).toBe(6);
				expect(query_count(database, "SELECT COUNT(*) AS count FROM chat")).toBe(3);
				expect(query_count(database, "SELECT COUNT(*) AS count FROM message_add_on")).toBe(3);
				expect(query_count(database, "SELECT COUNT(*) AS count FROM message_poll_option")).toBe(5);
				expect(query_count(database, "SELECT COUNT(*) AS count FROM message_add_on_poll_vote_selected_option")).toBe(1);
				expect(query_count(database, `
					SELECT COUNT(*) AS count
					FROM message_poll_option AS option
					JOIN message AS message ON message._id = option.message_row_id
					WHERE message.key_id = 'shared-1'
				`)).toBe(2);
				expect(query_count(database, `
					SELECT SUM(option.vote_total) AS count
					FROM message_poll_option AS option
					JOIN message AS message ON message._id = option.message_row_id
					WHERE message.key_id = 'shared-1'
				`)).toBe(3);
				expect(query_count(database, `
					SELECT poll.correct_option_id AS count
					FROM message_poll AS poll
					JOIN message AS message ON message._id = poll.message_row_id
					WHERE message.key_id = 'shared-1'
				`)).toBe(1);
				expect(query_count(database, "SELECT COUNT(*) AS count FROM message_vcard_jid")).toBe(1);
				expect(query_count(database, "SELECT COUNT(*) AS count FROM quick_replies")).toBe(2);
				expect(query_count(database, "SELECT COUNT(*) AS count FROM keywords")).toBe(2);
				expect(query_count(database, "SELECT COUNT(*) AS count FROM quick_reply_keywords")).toBe(2);
				expect(query_count(database, "SELECT COUNT(*) AS count FROM pay_transaction")).toBe(2);
				expect(query_count(database, "SELECT COUNT(*) AS count FROM invoice_transactions")).toBe(2);
				expect(query_count(database, "SELECT COUNT(*) AS count FROM bcall_session")).toBe(2);
				expect(query_count(database, "SELECT COUNT(*) AS count FROM message_bcall_session")).toBe(2);
				expect(query_text(database, `
					SELECT j.raw_string AS value
					FROM message AS m
					JOIN jid AS j ON j._id = m.sender_jid_row_id
					WHERE m.key_id = 'right-tail'
				`)).toBe("bob@s.whatsapp.net");
				expect(query_text(database, `
					SELECT j.raw_string AS value
					FROM message_mentions AS mm
					JOIN jid AS j ON j._id = mm.jid_row_id
					JOIN message AS m ON m._id = mm.message_row_id
					WHERE m.key_id = 'right-tail'
				`)).toBe("right-sender@s.whatsapp.net");
				expect(query_text(database, `
					SELECT keyword.keyword AS value
					FROM quick_reply_keywords AS link
					JOIN quick_replies AS reply ON reply._id = link.quick_reply_id
					JOIN keywords AS keyword ON keyword._id = link.keyword_id
					WHERE reply.title = 'right reply'
				`)).toBe("right keyword");
				expect(query_text(database, `
					SELECT payment.id AS value
					FROM invoice_transactions AS invoice
					JOIN message AS message ON message._id = invoice.message_row_id
					JOIN pay_transaction AS payment ON payment._id = invoice.pay_transaction_id
					WHERE message.key_id = 'right-tail'
				`)).toBe("right-payment");
				expect(query_text(database, `
					SELECT session.session_id AS value
					FROM message_bcall_session AS linked
					JOIN bcall_session AS session ON session._id = linked.bcall_session_row_id
					JOIN message AS message ON message._id = linked.message_row_id
					WHERE message.key_id = 'right-tail'
				`)).toBe("right-session");
				expect(query_count(database, `
					SELECT COUNT(*) AS count
					FROM message_add_on_poll_vote_selected_option AS selected
					JOIN message_poll_option AS option ON option._id = selected.message_poll_option_id
					JOIN message AS message ON message._id = option.message_row_id
					WHERE message.key_id = 'right-poll' AND option.option_name = 'Right A'
				`)).toBe(1);
				expect(query_count(database, "SELECT COUNT(*) AS count FROM message WHERE sort_id != _id")).toBe(0);
				expect(query_text(database, "SELECT value AS value FROM props WHERE key = 'fts_ready'")).toBe("0");
			} finally {
				database.close();
			}
		} finally {
			await workspace.cleanup();
		}
	});

	it("reports shared payload divergence and retains the selected base value", async () => {
		const workspace = await create_modern_fixture({ right_shared_text: "divergent shared payload" });
		try {
			const report = await merge_whatsapp_databases({
				left_path: workspace.left_path,
				right_path: workspace.right_path,
				output_path: workspace.output_path,
				report_path: workspace.report_path,
				base_selection: "left",
			});
			expect(report.message_conflict_count).toBe(1);
			expect(report.message_conflict_samples).toHaveLength(1);
			expect(report.message_conflict_samples[0]?.differing_columns).toContain("text_data");
			const database = new DatabaseSync(workspace.output_path, { readOnly: true });
			try {
				expect(query_text(database, "SELECT text_data AS value FROM message WHERE key_id = 'shared-1'"))
					.toBe("shared payload");
			} finally {
				database.close();
			}
		} finally {
			await workspace.cleanup();
		}
	});

	it("rolls back and removes the output when strict conflict mode rejects divergence", async () => {
		const workspace = await create_modern_fixture({ right_shared_text: "divergent shared payload" });
		try {
			await expect(merge_whatsapp_databases({
				left_path: workspace.left_path,
				right_path: workspace.right_path,
				output_path: workspace.output_path,
				report_path: workspace.report_path,
				base_selection: "left",
				strict_conflicts: true,
			})).rejects.toBeInstanceOf(MessageConflictError);
			await expect(access(workspace.output_path)).rejects.toBeDefined();
		} finally {
			await workspace.cleanup();
		}
	});

	it("rejects a dangling primary-message identity reference instead of filtering the message", async () => {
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
			await expect(merge_whatsapp_databases({
				left_path: workspace.left_path,
				right_path: workspace.right_path,
				output_path: workspace.output_path,
				report_path: workspace.report_path,
				base_selection: "left",
			})).rejects.toBeInstanceOf(UnresolvedReferenceError);
			await expect(access(workspace.output_path)).rejects.toBeDefined();
		} finally {
			await workspace.cleanup();
		}
	});

	it("does not replace existing --force artifacts when the merge fails", async () => {
		const workspace = await create_modern_fixture({ right_shared_text: "divergent shared payload" });
		try {
			await writeFile(workspace.output_path, "original output\n", "utf8");
			await writeFile(workspace.report_path, "original report\n", "utf8");
			await expect(merge_whatsapp_databases({
				left_path: workspace.left_path,
				right_path: workspace.right_path,
				output_path: workspace.output_path,
				report_path: workspace.report_path,
				base_selection: "left",
				strict_conflicts: true,
				force: true,
			})).rejects.toBeInstanceOf(MessageConflictError);
			expect(await readFile(workspace.output_path, "utf8")).toBe("original output\n");
			expect(await readFile(workspace.report_path, "utf8")).toBe("original report\n");
		} finally {
			await workspace.cleanup();
		}
	});

	it("replaces existing --force artifacts only after success and removes stale sidecars", async () => {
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
			expect(report.verification.actual_message_union_count).toBe(5);
			const database = new DatabaseSync(workspace.output_path, { readOnly: true });
			try {
				expect(query_count(database, "SELECT COUNT(*) AS count FROM message")).toBe(5);
			} finally {
				database.close();
			}
			expect((await readFile(workspace.report_path, "utf8")).includes('"format_version": 1')).toBe(true);
			await expect(access(workspace.output_path + "-wal")).rejects.toBeDefined();
			await expect(access(workspace.output_path + "-shm")).rejects.toBeDefined();
			await expect(access(workspace.output_path + "-journal")).rejects.toBeDefined();
		} finally {
			await workspace.cleanup();
		}
	});

	it("merges the legacy plural-messages schema and patches deferred pointers", async () => {
		const workspace = await create_legacy_fixture();
		try {
			const report = await merge_whatsapp_databases({
				left_path: workspace.left_path,
				right_path: workspace.right_path,
				output_path: workspace.output_path,
				report_path: workspace.report_path,
				base_selection: "left",
			});
			expect(report.verification).toMatchObject({
				expected_message_union_count: 3,
				actual_message_union_count: 3,
				dangling_reference_count: 0,
			});
			const database = new DatabaseSync(workspace.output_path, { readOnly: true });
			try {
				expect(query_count(database, "SELECT COUNT(*) AS count FROM messages")).toBe(3);
				expect(query_count(database, "SELECT COUNT(*) AS count FROM receipts")).toBe(2);
				expect(query_count(database, `
					SELECT COUNT(*) AS count
					FROM messages AS message
					JOIN messages_quotes AS quote ON quote._id = message.quoted_row_id
					WHERE message.key_id IN ('left-tail', 'right-tail') AND quote.key_id = 'quoted-shared'
				`)).toBe(2);
				expect(query_count(database, `
					SELECT COUNT(*) AS count
					FROM chat_list AS chat
					JOIN messages AS message ON message._id = chat.last_message_table_id
					WHERE chat.key_remote_jid = 'alice@s.whatsapp.net'
				`)).toBe(1);
			} finally {
				database.close();
			}
		} finally {
			await workspace.cleanup();
		}
	});

	it("captures a committed tail that still resides in an open WAL", async () => {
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
			expect(report.verification.expected_message_union_count).toBe(6);
			expect(report.verification.actual_message_union_count).toBe(6);
			const database = new DatabaseSync(workspace.output_path, { readOnly: true });
			try {
				expect(query_text(database, "SELECT text_data AS value FROM message WHERE key_id = 'wal-tail'")).toBe("committed WAL payload");
			} finally {
				database.close();
			}
		} finally {
			writer?.close();
			await workspace.cleanup();
		}
	});

	it("deletes a verified dry-run database but retains its audit report", async () => {
		const workspace = await create_modern_fixture();
		try {
			const report = await merge_whatsapp_databases({
				left_path: workspace.left_path,
				right_path: workspace.right_path,
				output_path: workspace.output_path,
				report_path: workspace.report_path,
				dry_run: true,
			});
			expect(report.dry_run).toBe(true);
			expect(report.verification.actual_message_union_count).toBe(5);
			await expect(access(workspace.output_path)).rejects.toBeDefined();
			await expect(access(workspace.report_path)).resolves.toBeUndefined();
		} finally {
			await workspace.cleanup();
		}
	});
});
