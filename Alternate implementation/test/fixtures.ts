// Model-output: ChatGPT 5.6 Pro
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Temporary paths and cleanup for one pair of fixture databases. */
export interface FixtureWorkspace {
	/** Left/base candidate database. */
	left_path: string;
	/** Right/source candidate database. */
	right_path: string;
	/** Requested merged output path. */
	output_path: string;
	/** Requested JSON report path. */
	report_path: string;
	/** Removes the entire private fixture directory. */
	cleanup(): Promise<void>;
}

/** Optional modern-fixture payload mutations. */
export interface ModernFixtureOptions {
	/** Text stored in the right copy of the shared message. */
	right_shared_text?: string;
}

/**
 * Allocates an isolated fixture directory and standard file paths.
 *
 * @param prefix - Human-readable temporary-directory prefix.
 * @returns Paths plus recursive cleanup.
 */
async function create_workspace(prefix: string): Promise<FixtureWorkspace> {
	const directory = await mkdtemp(join(tmpdir(), prefix));
	return {
		left_path: join(directory, "left.db"),
		right_path: join(directory, "right.db"),
		output_path: join(directory, "merged.db"),
		report_path: join(directory, "merged.report.json"),
		async cleanup(): Promise<void> {
			await rm(directory, { recursive: true, force: true });
		},
	};
}

/**
 * Creates the representative post-2021 schema used by integration tests.
 *
 * @param database - Empty writable SQLite database.
 */
function create_modern_schema(database: DatabaseSync): void {
	database.exec(`
		PRAGMA journal_mode = DELETE;
		PRAGMA foreign_keys = OFF;

		CREATE TABLE jid (
			_id INTEGER PRIMARY KEY,
			raw_string TEXT UNIQUE,
			user TEXT,
			server TEXT,
			agent INTEGER,
			device INTEGER,
			type INTEGER
		);
		CREATE TABLE chat (
			_id INTEGER PRIMARY KEY,
			jid_row_id INTEGER NOT NULL UNIQUE,
			display_message_row_id INTEGER,
			last_message_row_id INTEGER,
			last_read_message_row_id INTEGER,
			last_read_receipt_sent_message_row_id INTEGER,
			sort_timestamp INTEGER,
			display_message_sort_id INTEGER,
			last_message_sort_id INTEGER,
			last_read_message_sort_id INTEGER,
			last_read_receipt_sent_message_sort_id INTEGER,
			last_message_reaction_row_id INTEGER,
			last_seen_message_reaction_row_id INTEGER
		);
		CREATE TABLE message (
			_id INTEGER PRIMARY KEY,
			chat_row_id INTEGER NOT NULL,
			from_me INTEGER NOT NULL,
			key_id TEXT NOT NULL,
			sender_jid_row_id INTEGER,
			timestamp INTEGER,
			sort_id INTEGER NOT NULL DEFAULT 0,
			message_type INTEGER,
			text_data TEXT,
			broadcast INTEGER,
			recipient_count INTEGER,
			participant_hash TEXT,
			origination_flags INTEGER,
			origin INTEGER,
			view_mode INTEGER,
			translated_text TEXT
		);
		CREATE TABLE message_media (
			message_row_id INTEGER PRIMARY KEY,
			file_path TEXT,
			mime_type TEXT
		);
		CREATE TABLE message_mentions (
			_id INTEGER PRIMARY KEY,
			message_row_id INTEGER NOT NULL,
			jid_row_id INTEGER NOT NULL,
			UNIQUE(message_row_id, jid_row_id)
		);
		CREATE TABLE message_add_on (
			_id INTEGER PRIMARY KEY,
			chat_row_id INTEGER,
			from_me INTEGER,
			key_id TEXT NOT NULL,
			sender_jid_row_id INTEGER,
			parent_message_row_id INTEGER,
			timestamp INTEGER,
			status INTEGER,
			message_add_on_type INTEGER
		);
		CREATE TABLE message_add_on_reaction (
			message_add_on_row_id INTEGER PRIMARY KEY,
			reaction TEXT
		);
		CREATE TABLE message_poll (
			message_row_id INTEGER PRIMARY KEY,
			correct_option_id INTEGER,
			selectable_options_count INTEGER,
			invalid_state INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE message_poll_option (
			_id INTEGER PRIMARY KEY,
			message_row_id INTEGER NOT NULL,
			option_name TEXT NOT NULL,
			vote_total INTEGER NOT NULL DEFAULT 0,
			UNIQUE(message_row_id, option_name)
		);
		CREATE TABLE message_add_on_poll_vote (
			message_add_on_row_id INTEGER PRIMARY KEY,
			selected_option_count INTEGER
		);
		CREATE TABLE message_add_on_poll_vote_selected_option (
			_id INTEGER PRIMARY KEY,
			message_add_on_row_id INTEGER NOT NULL,
			message_poll_option_id INTEGER NOT NULL,
			UNIQUE(message_add_on_row_id, message_poll_option_id)
		);
		CREATE TABLE receipt_device (
			_id INTEGER PRIMARY KEY,
			message_row_id INTEGER NOT NULL,
			receipt_device_jid_row_id INTEGER NOT NULL,
			receipt_device_timestamp INTEGER,
			UNIQUE(message_row_id, receipt_device_jid_row_id)
		);
		CREATE TABLE message_add_on_receipt_device (
			receipt_device_id INTEGER PRIMARY KEY,
			message_add_on_row_id INTEGER,
			receipt_device_jid_row_id INTEGER,
			receipt_device_timestamp INTEGER
		);
		CREATE TABLE message_vcard (
			_id INTEGER PRIMARY KEY,
			message_row_id INTEGER NOT NULL,
			vcard_index INTEGER NOT NULL,
			vcard TEXT,
			UNIQUE(message_row_id, vcard_index)
		);
		CREATE TABLE message_vcard_jid (
			_id INTEGER PRIMARY KEY,
			message_row_id INTEGER NOT NULL,
			vcard_row_id INTEGER NOT NULL,
			jid_row_id INTEGER NOT NULL,
			UNIQUE(vcard_row_id, jid_row_id)
		);
		CREATE TABLE message_details (
			message_row_id INTEGER PRIMARY KEY,
			detail TEXT
		);
		CREATE TABLE quick_replies (
			_id INTEGER PRIMARY KEY,
			title TEXT NOT NULL UNIQUE,
			message TEXT
		);
		CREATE TABLE keywords (
			_id INTEGER PRIMARY KEY,
			keyword TEXT NOT NULL UNIQUE
		);
		CREATE TABLE quick_reply_keywords (
			_id INTEGER PRIMARY KEY,
			quick_reply_id TEXT NOT NULL,
			keyword_id TEXT NOT NULL,
			UNIQUE(quick_reply_id, keyword_id)
		);
		CREATE TABLE pay_transaction (
			_id INTEGER PRIMARY KEY,
			message_row_id INTEGER,
			id TEXT NOT NULL UNIQUE,
			timestamp INTEGER
		);
		CREATE TABLE invoice_transactions (
			message_row_id INTEGER PRIMARY KEY,
			pay_transaction_id INTEGER
		);
		CREATE TABLE bcall_session (
			_id INTEGER PRIMARY KEY,
			session_id TEXT NOT NULL UNIQUE,
			media_type INTEGER NOT NULL,
			master_key BLOB NOT NULL
		);
		CREATE TABLE message_bcall_session (
			message_row_id INTEGER PRIMARY KEY,
			bcall_session_row_id INTEGER
		);
		CREATE TABLE props (
			key TEXT PRIMARY KEY,
			value TEXT
		) WITHOUT ROWID;
		CREATE TABLE backup_changes (
			_id INTEGER PRIMARY KEY,
			operation TEXT,
			table_name TEXT,
			table_row_id INTEGER
		);

		CREATE TRIGGER jid_bd_message BEFORE DELETE ON jid BEGIN
			DELETE FROM message WHERE sender_jid_row_id = OLD._id;
		END;
		CREATE TRIGGER message_bd_media BEFORE DELETE ON message BEGIN
			DELETE FROM message_media WHERE message_row_id = OLD._id;
		END;
		CREATE TRIGGER message_bd_mentions BEFORE DELETE ON message BEGIN
			DELETE FROM message_mentions WHERE message_row_id = OLD._id;
		END;
		CREATE TRIGGER message_bd_add_on BEFORE DELETE ON message BEGIN
			DELETE FROM message_add_on WHERE parent_message_row_id = OLD._id;
		END;
		CREATE TRIGGER message_bd_poll BEFORE DELETE ON message BEGIN
			DELETE FROM message_poll WHERE message_row_id = OLD._id;
		END;
		CREATE TRIGGER message_bd_receipt_device BEFORE DELETE ON message BEGIN
			DELETE FROM receipt_device WHERE message_row_id = OLD._id;
		END;
		CREATE TRIGGER message_bd_vcard BEFORE DELETE ON message BEGIN
			DELETE FROM message_vcard WHERE message_row_id = OLD._id;
		END;
		CREATE TRIGGER message_bd_vcard_jid BEFORE DELETE ON message BEGIN
			DELETE FROM message_vcard_jid WHERE message_row_id = OLD._id;
		END;
		CREATE TRIGGER message_bd_details BEFORE DELETE ON message BEGIN
			DELETE FROM message_details WHERE message_row_id = OLD._id;
		END;
		CREATE TRIGGER message_bd_payment BEFORE DELETE ON message BEGIN
			DELETE FROM pay_transaction WHERE message_row_id = OLD._id;
		END;
		CREATE TRIGGER message_bd_invoice BEFORE DELETE ON message BEGIN
			DELETE FROM invoice_transactions WHERE message_row_id = OLD._id;
		END;
		CREATE TRIGGER message_bd_bcall_link BEFORE DELETE ON message BEGIN
			DELETE FROM message_bcall_session WHERE message_row_id = OLD._id;
		END;
		CREATE TRIGGER message_add_on_bd_reaction BEFORE DELETE ON message_add_on BEGIN
			DELETE FROM message_add_on_reaction WHERE message_add_on_row_id = OLD._id;
		END;
		CREATE TRIGGER message_add_on_bd_vote BEFORE DELETE ON message_add_on BEGIN
			DELETE FROM message_add_on_poll_vote WHERE message_add_on_row_id = OLD._id;
		END;
		CREATE TRIGGER message_add_on_bd_receipt BEFORE DELETE ON message_add_on BEGIN
			DELETE FROM message_add_on_receipt_device WHERE message_add_on_row_id = OLD._id;
		END;
		CREATE TRIGGER message_poll_bd_option BEFORE DELETE ON message_poll BEGIN
			DELETE FROM message_poll_option WHERE message_row_id = OLD.message_row_id;
		END;
		CREATE TRIGGER message_add_on_vote_bd_selected BEFORE DELETE ON message_add_on_poll_vote BEGIN
			DELETE FROM message_add_on_poll_vote_selected_option WHERE message_add_on_row_id = OLD.message_add_on_row_id;
		END;
		CREATE TRIGGER message_vcard_bd_jid BEFORE DELETE ON message_vcard BEGIN
			DELETE FROM message_vcard_jid WHERE vcard_row_id = OLD._id;
		END;
		CREATE TRIGGER quick_replies_bd_keywords BEFORE DELETE ON quick_replies BEGIN
			DELETE FROM quick_reply_keywords WHERE quick_reply_id = OLD._id;
		END;
		CREATE TRIGGER receipt_device_bd_add_on BEFORE DELETE ON receipt_device BEGIN
			DELETE FROM message_add_on_receipt_device WHERE receipt_device_id = OLD._id;
		END;
	`);
}

/**
 * Inserts the left half of the modern fixture.
 *
 * @param database - Modern fixture database.
 */
function insert_modern_left(database: DatabaseSync): void {
	database.exec(`
		BEGIN IMMEDIATE;
		INSERT INTO jid VALUES
			(1, 'alice@s.whatsapp.net', 'alice', 's.whatsapp.net', 0, 0, 0),
			(2, 'bob@s.whatsapp.net', 'bob', 's.whatsapp.net', 0, 0, 0),
			(3, 'left-sender@s.whatsapp.net', 'left-sender', 's.whatsapp.net', 0, 0, 0),
			(4, 'left-group@g.us', 'left-group', 'g.us', 0, 0, 0);
		INSERT INTO chat VALUES
			(1, 1, 2, 2, 1, 1, 200, 2, 2, 1, 1, NULL, NULL),
			(2, 4, 3, 3, 3, 3, 300, 3, 3, 3, 3, NULL, NULL);
		INSERT INTO message
			(_id, chat_row_id, from_me, key_id, sender_jid_row_id, timestamp, sort_id, message_type, text_data)
		VALUES
			(1, 1, 0, 'shared-1', 2, 100, 1, 0, 'shared payload'),
			(2, 1, 0, 'left-tail', 3, 200, 2, 0, 'left payload'),
			(3, 2, 1, 'left-poll', NULL, 300, 3, 1, 'left poll');
		INSERT INTO message_media VALUES (2, 'left.jpg', 'image/jpeg');
		INSERT INTO message_add_on VALUES
			(1, 1, 0, 'shared-addon', 2, 1, 110, 0, 1),
			(2, 1, 0, 'left-reaction', 3, 2, 210, 0, 1);
		INSERT INTO message_add_on_reaction VALUES
			(1, '❤'),
			(2, '+1');
		INSERT INTO message_poll VALUES
			(1, 1, 1, 0),
			(3, 0, 1, 0);
		INSERT INTO message_poll_option VALUES
			(1, 1, 'Shared A', 1),
			(2, 1, 'Shared B', 2),
			(3, 3, 'Left A', 0);
		INSERT INTO receipt_device VALUES (1, 2, 2, 220);
		INSERT INTO message_add_on_receipt_device VALUES (1, 2, 2, 220);
		INSERT INTO message_vcard VALUES (1, 2, 0, 'BEGIN:VCARD\\nFN:Left\\nEND:VCARD');
		INSERT INTO quick_replies VALUES (1, 'left reply', 'left reply body');
		INSERT INTO keywords VALUES (1, 'left keyword');
		INSERT INTO quick_reply_keywords VALUES (1, '1', '1');
		INSERT INTO pay_transaction VALUES (1, 2, 'left-payment', 230);
		INSERT INTO invoice_transactions VALUES (2, 1);
		INSERT INTO bcall_session VALUES (1, 'left-session', 1, X'01');
		INSERT INTO message_bcall_session VALUES (2, 1);
		INSERT INTO props VALUES ('fts_ready', '1');
		COMMIT;
	`);
}

/**
 * Inserts the right half of the modern fixture with intentionally colliding local IDs.
 *
 * @param database - Modern fixture database.
 * @param shared_text - Payload for the shared message copy.
 */
function insert_modern_right(database: DatabaseSync, shared_text: string): void {
	const insert_shared = database.prepare(`
		INSERT INTO message
			(_id, chat_row_id, from_me, key_id, sender_jid_row_id, timestamp, sort_id, message_type, text_data)
		VALUES (2, 2, 0, 'shared-1', 1, 100, 2, 0, ?)
	`);
	database.exec(`
		BEGIN IMMEDIATE;
		INSERT INTO jid VALUES
			(1, 'bob@s.whatsapp.net', 'bob', 's.whatsapp.net', 0, 0, 0),
			(2, 'alice@s.whatsapp.net', 'alice', 's.whatsapp.net', 0, 0, 0),
			(3, 'right-sender@s.whatsapp.net', 'right-sender', 's.whatsapp.net', 0, 0, 0),
			(4, 'right-group@g.us', 'right-group', 'g.us', 0, 0, 0);
		INSERT INTO chat VALUES
			(1, 4, 3, 3, 3, 3, 500, 3, 3, 3, 3, NULL, NULL),
			(2, 2, 1, 1, 2, 2, 400, 1, 1, 2, 2, NULL, NULL);
		INSERT INTO message
			(_id, chat_row_id, from_me, key_id, sender_jid_row_id, timestamp, sort_id, message_type, text_data)
		VALUES
			(1, 2, 0, 'right-tail', 1, 400, 1, 0, 'right payload'),
			(3, 1, 1, 'right-poll', 3, 500, 3, 1, 'right poll');
	`);
	insert_shared.run(shared_text);
	database.exec(`
		INSERT INTO message_media VALUES (1, 'right.jpg', 'image/jpeg');
		INSERT INTO message_mentions VALUES (1, 1, 3);
		INSERT INTO message_add_on VALUES
			(1, 1, 1, 'right-vote', 3, 3, 510, 0, 2),
			(2, 2, 0, 'shared-addon', 1, 2, 110, 0, 1);
		INSERT INTO message_poll VALUES
			(2, 1, 1, 0),
			(3, 0, 1, 0);
		INSERT INTO message_poll_option VALUES
			(1, 3, 'Right A', 0),
			(2, 2, 'Shared B', 2),
			(3, 2, 'Shared A', 1),
			(4, 3, 'Right B', 0);
		INSERT INTO message_add_on_poll_vote VALUES (1, 1);
		INSERT INTO message_add_on_poll_vote_selected_option VALUES (1, 1, 1);
		INSERT INTO receipt_device VALUES (1, 1, 3, 420);
		INSERT INTO message_add_on_receipt_device VALUES (1, 1, 3, 420);
		INSERT INTO message_vcard VALUES (1, 1, 0, 'BEGIN:VCARD\\nFN:Right\\nEND:VCARD');
		INSERT INTO message_vcard_jid VALUES (1, 1, 1, 3);
		INSERT INTO message_details VALUES (1, 'right details');
		INSERT INTO quick_replies VALUES (1, 'right reply', 'right reply body');
		INSERT INTO keywords VALUES (1, 'right keyword');
		INSERT INTO quick_reply_keywords VALUES (1, '1', '1');
		INSERT INTO pay_transaction VALUES (1, 1, 'right-payment', 430);
		INSERT INTO invoice_transactions VALUES (1, 1);
		INSERT INTO bcall_session VALUES (1, 'right-session', 2, X'02');
		INSERT INTO message_bcall_session VALUES (1, 1);
		INSERT INTO props VALUES ('fts_ready', '1');
		COMMIT;
	`);
}

/**
 * Creates both modern fixture inputs.
 *
 * @param options - Optional shared-payload divergence.
 * @returns Temporary fixture workspace.
 */
export async function create_modern_fixture(options: ModernFixtureOptions = {}): Promise<FixtureWorkspace> {
	const workspace = await create_workspace("wa-tail-modern-");
	const left  = new DatabaseSync(workspace.left_path);
	const right = new DatabaseSync(workspace.right_path);
	try {
		create_modern_schema(left);
		create_modern_schema(right);
		insert_modern_left(left);
		insert_modern_right(right, options.right_shared_text ?? "shared payload");
	} catch (error) {
		await workspace.cleanup();
		throw error;
	} finally {
		left.close();
		right.close();
	}
	return workspace;
}

/**
 * Creates the representative legacy plural-messages schema.
 *
 * @param database - Empty writable SQLite database.
 */
function create_legacy_schema(database: DatabaseSync): void {
	database.exec(`
		PRAGMA journal_mode = DELETE;
		PRAGMA foreign_keys = OFF;
		CREATE TABLE messages_quotes (
			_id INTEGER PRIMARY KEY,
			key_remote_jid TEXT NOT NULL,
			key_from_me INTEGER NOT NULL,
			key_id TEXT NOT NULL,
			data TEXT,
			UNIQUE(key_remote_jid, key_from_me, key_id)
		);
		CREATE TABLE messages (
			_id INTEGER PRIMARY KEY,
			key_remote_jid TEXT NOT NULL,
			key_from_me INTEGER NOT NULL,
			key_id TEXT NOT NULL,
			timestamp INTEGER,
			data TEXT,
			quoted_row_id INTEGER
		);
		CREATE TABLE receipts (
			_id INTEGER PRIMARY KEY,
			key_remote_jid TEXT NOT NULL,
			key_id TEXT NOT NULL,
			remote_resource TEXT NOT NULL,
			status INTEGER,
			timestamp INTEGER,
			message_table_id INTEGER,
			UNIQUE(key_remote_jid, key_id, remote_resource)
		);
		CREATE TABLE message_thumbnails (
			_id INTEGER PRIMARY KEY,
			message_row_id INTEGER NOT NULL UNIQUE,
			thumbnail BLOB
		);
		CREATE TABLE chat_list (
			_id INTEGER PRIMARY KEY,
			key_remote_jid TEXT NOT NULL UNIQUE,
			last_message_table_id INTEGER,
			sort_timestamp INTEGER
		);
		CREATE TRIGGER messages_quotes_bd_messages BEFORE DELETE ON messages_quotes BEGIN
			DELETE FROM messages WHERE quoted_row_id = OLD._id;
		END;
		CREATE TRIGGER messages_bd_receipts BEFORE DELETE ON messages BEGIN
			DELETE FROM receipts WHERE message_table_id = OLD._id;
		END;
		CREATE TRIGGER messages_bd_thumbnails BEFORE DELETE ON messages BEGIN
			DELETE FROM message_thumbnails WHERE message_row_id = OLD._id;
		END;
	`);
}

/**
 * Inserts one side of the legacy fixture.
 *
 * @param database - Legacy fixture database.
 * @param side - Left/base or right/source data orientation.
 */
function insert_legacy_side(database: DatabaseSync, side: "left" | "right"): void {
	if (side === "left") {
		database.exec(`
			BEGIN IMMEDIATE;
			INSERT INTO messages_quotes VALUES (1, 'alice@s.whatsapp.net', 0, 'quoted-shared', 'quoted payload');
			INSERT INTO messages VALUES
				(1, 'alice@s.whatsapp.net', 0, 'shared-legacy', 100, 'shared legacy', NULL),
				(2, 'alice@s.whatsapp.net', 0, 'left-tail', 200, 'left legacy', 1);
			INSERT INTO receipts VALUES (1, 'alice@s.whatsapp.net', 'left-tail', 'server', 1, 210, 2);
			INSERT INTO message_thumbnails VALUES (1, 2, X'01');
			INSERT INTO chat_list VALUES (1, 'alice@s.whatsapp.net', 2, 200);
			COMMIT;
		`);
		return;
	}
	database.exec(`
		BEGIN IMMEDIATE;
		INSERT INTO messages_quotes VALUES (2, 'alice@s.whatsapp.net', 0, 'quoted-shared', 'quoted payload');
		INSERT INTO messages VALUES
			(1, 'alice@s.whatsapp.net', 0, 'right-tail', 300, 'right legacy', 2),
			(2, 'alice@s.whatsapp.net', 0, 'shared-legacy', 100, 'shared legacy', NULL);
		INSERT INTO receipts VALUES (1, 'alice@s.whatsapp.net', 'right-tail', 'server', 1, 310, 1);
		INSERT INTO message_thumbnails VALUES (1, 1, X'02');
		INSERT INTO chat_list VALUES (1, 'alice@s.whatsapp.net', 1, 300);
		COMMIT;
	`);
}

/**
 * Creates both legacy fixture inputs.
 *
 * @returns Temporary fixture workspace.
 */
export async function create_legacy_fixture(): Promise<FixtureWorkspace> {
	const workspace = await create_workspace("wa-tail-legacy-");
	const left  = new DatabaseSync(workspace.left_path);
	const right = new DatabaseSync(workspace.right_path);
	try {
		create_legacy_schema(left);
		create_legacy_schema(right);
		insert_legacy_side(left, "left");
		insert_legacy_side(right, "right");
	} catch (error) {
		await workspace.cleanup();
		throw error;
	} finally {
		left.close();
		right.close();
	}
	return workspace;
}

/**
 * Commits one additional source message while retaining an open WAL connection.
 *
 * @param database_path - Existing right-side modern fixture database.
 * @returns Open writer that must remain alive until snapshotting completes.
 */
export function open_modern_wal_writer_with_tail(database_path: string): DatabaseSync {
	const database = new DatabaseSync(database_path);
	database.exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA wal_autocheckpoint = 0;
		BEGIN IMMEDIATE;
		INSERT INTO message
			(_id, chat_row_id, from_me, key_id, sender_jid_row_id, timestamp, sort_id, message_type, text_data)
		VALUES (99, 2, 0, 'wal-tail', 1, 600, 99, 0, 'committed WAL payload');
		COMMIT;
	`);
	return database;
}
