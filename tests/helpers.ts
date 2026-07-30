// Model-output: Claude Fable 5
//
// Fixture builders for the merge tests. The schema is a verbatim dump
// (tables + indexes + triggers) of a real 2025-03 msgstore.db, so the tests
// exercise the same UNIQUE indexes and column sets the tool will meet in the
// wild.

import { readFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { A } from "ayy";

const schema_sql = readFileSync(join(import.meta.dirname, "fixtures", "schema_2025_03.sql"), "utf8");

/** Path of the lazily built empty-schema template (694 DDL objects is slow). */
let schema_template: string | undefined;

/** Message rows the tests insert; everything else takes schema defaults. */
export interface TestMessage {
	/** raw jid string of the chat the message belongs to. */
	chat_jid: string;
	/** Globally unique message key, like WhatsApp's stanza ids. */
	key_id: string;
	/** 1 for own outgoing messages. */
	from_me: number;
	/** Milliseconds-style ordering timestamp. */
	timestamp: number;
	/** Message body; NULL for media placeholders. */
	text?: string;
}

/**
 * @param path Where to create the database.
 * @returns An open handle to a fresh database with the full 2025-03 schema.
 */
export function create_schema_db(path: string): Database.Database {
	if (schema_template === undefined) {
		schema_template = join(tmpdir(), `whatsapp-tail-merge-schema-${process.pid}.db`);
		const t = new Database(schema_template);
		// One transaction, or each of the 694 DDL statements fsyncs on its own
		// auto-commit (~5s total, enough to blow vitest's per-test timeout).
		t.exec("BEGIN");
		t.exec(schema_sql);
		t.exec("COMMIT");
		t.close();
	}
	copyFileSync(schema_template, path);
	return new Database(path);
}

/**
 * Ensures a jid row exists.
 * @param db Open fixture database.
 * @param raw Raw jid string, e.g. "12345@s.whatsapp.net" or "…@g.us".
 * @returns jid._id.
 */
export function upsert_jid(db: Database.Database, raw: string): number {
	const found = db.prepare(`SELECT _id FROM jid WHERE raw_string = ?`).get(raw) as { _id: number } | undefined;
	if (found !== undefined) {
		return found._id;
	}
	const [user, server] = raw.split("@");
	A(user !== undefined && server !== undefined, `bad jid ${raw}`);
	const r = db.prepare(
		`INSERT INTO jid (user, server, agent, type, raw_string, device) VALUES (?, ?, 0, ?, ?, 0)`,
	).run(user, server, server === "g.us" ? 1 : 0, raw);
	return Number(r.lastInsertRowid);
}

/**
 * Ensures a chat row exists for a jid.
 * @param db Open fixture database.
 * @param raw Raw jid string of the chat.
 * @returns chat._id.
 */
export function upsert_chat(db: Database.Database, raw: string): number {
	const jid_id = upsert_jid(db, raw);
	const found = db.prepare(`SELECT _id FROM chat WHERE jid_row_id = ?`).get(jid_id) as { _id: number } | undefined;
	if (found !== undefined) {
		return found._id;
	}
	const r = db.prepare(
		`INSERT INTO chat (jid_row_id, hidden, created_timestamp, sort_timestamp) VALUES (?, 0, 1, 1)`,
	).run(jid_id);
	return Number(r.lastInsertRowid);
}

/**
 * Inserts a message the way WhatsApp stores plain chat texts.
 * @param db Open fixture database.
 * @param m Message description.
 * @returns message._id (== sort_id, as in an organically grown database).
 */
export function insert_message(db: Database.Database, m: TestMessage): number {
	const chat_id = upsert_chat(db, m.chat_jid);
	const r = db.prepare(
		`INSERT INTO message (chat_row_id, from_me, key_id, sender_jid_row_id, status, timestamp, message_type, text_data, sort_id)
		 VALUES (?, ?, ?, 0, 0, ?, 0, ?, 0)`,
	).run(chat_id, m.from_me, m.key_id, m.timestamp, m.text ?? `text for ${m.key_id}`);
	const id = Number(r.lastInsertRowid);
	db.prepare(`UPDATE message SET sort_id = ? WHERE _id = ?`).run(id, id);
	db.prepare(`UPDATE chat SET display_message_row_id = ?, last_message_row_id = ?, sort_timestamp = ? WHERE _id = ?`)
		.run(id, id, m.timestamp, chat_id);
	return id;
}

/**
 * Inserts a reaction (message_add_on) on an existing message, with one
 * per-device delivery receipt row, the way WhatsApp records an incoming
 * reaction.
 * @param db Open fixture database.
 * @param parent_key_id key_id of the message being reacted to.
 * @param key_id Stanza key of the reaction itself.
 * @param sender_raw Raw jid of the reacting sender (created if missing).
 * @returns message_add_on._id.
 */
export function insert_reaction(db: Database.Database, parent_key_id: string, key_id: string, sender_raw: string): number {
	const parent = db.prepare(`SELECT _id, chat_row_id, timestamp FROM message WHERE key_id = ?`).get(parent_key_id) as
		{ _id: number; chat_row_id: number; timestamp: number } | undefined;
	A(parent !== undefined, `no message with key_id ${parent_key_id}`);
	const sender = upsert_jid(db, sender_raw);
	const r = db.prepare(
		`INSERT INTO message_add_on (chat_row_id, from_me, key_id, sender_jid_row_id, parent_message_row_id, timestamp, message_add_on_type)
		 VALUES (?, 0, ?, ?, ?, ?, 1)`,
	).run(parent.chat_row_id, key_id, sender, parent._id, parent.timestamp + 1);
	const add_on_id = Number(r.lastInsertRowid);
	db.prepare(`INSERT INTO message_add_on_reaction (message_add_on_row_id, reaction, sender_timestamp) VALUES (?, '👍', ?)`)
		.run(add_on_id, parent.timestamp + 1);
	db.prepare(
		`INSERT INTO message_add_on_receipt_device (message_add_on_row_id, receipt_device_jid_row_id, receipt_device_timestamp)
		 VALUES (?, ?, ?)`,
	).run(add_on_id, sender, parent.timestamp + 2);
	return add_on_id;
}

/**
 * @param db Open database.
 * @param raw Raw jid string of a chat.
 * @returns key_ids of the chat's messages ordered as WhatsApp would display
 *          them (by sort_id).
 */
export function chat_keys_in_display_order(db: Database.Database, raw: string): string[] {
	const rows = db.prepare(
		`SELECT m.key_id FROM message m
		 JOIN chat c ON c._id = m.chat_row_id JOIN jid j ON j._id = c.jid_row_id
		 WHERE j.raw_string = ? ORDER BY m.sort_id`,
	).all(raw) as { key_id: string }[];
	return rows.map((r) => r.key_id);
}

/**
 * Clones a fixture database file. The handle must be closed by the caller
 * before cloning so the file is complete on disk.
 * @param from Source path.
 * @param to Destination path.
 */
export function clone_db(from: string, to: string): void {
	copyFileSync(from, to);
}
