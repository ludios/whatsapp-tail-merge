// Model-output: Claude Fable 5

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { assert as fc_assert, asyncProperty, integer, record, tuple } from "fast-check";
import Database from "better-sqlite3";
import { configureSync } from "@logtape/logtape";
import { Merger, ref_parent_of } from "../src/merge.ts";
import {
	chat_keys_in_display_order, clone_db, create_schema_db, insert_message, insert_reaction, upsert_chat, upsert_jid,
	type TestMessage,
} from "./helpers.ts";

const ALICE = "111@s.whatsapp.net";
const BOB   = "222@s.whatsapp.net";
const CAROL = "333@s.whatsapp.net";

let dir: string;

beforeAll(() => {
	// oxlint-disable-next-line @logtape/require-meta-sink -- tests deliberately silence all logging, including logtape's own
	configureSync({ sinks: {}, loggers: [
		{ category: ["wa_tail_merge"],   sinks: [] },
		{ category: ["logtape", "meta"], sinks: [], lowestLevel: "error" },
	] });
});

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "whatsapp-tail-merge-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/**
 * Builds the shared-history ancestor, clones it into base/other, and applies
 * the given divergent tails.
 * @param shared Messages both databases have (identical _ids, as after a real
 *               backup/restore fork).
 * @param base_tail Messages only the base has.
 * @param other_tail Messages only the other has.
 * @returns Paths of the two diverged databases.
 */
function build_diverged(shared: TestMessage[], base_tail: TestMessage[], other_tail: TestMessage[]): { base: string; other: string } {
	const ancestor = join(dir, "ancestor.db");
	const db = create_schema_db(ancestor);
	for (const m of shared) {
		insert_message(db, m);
	}
	db.close();
	const base  = join(dir, "base.db");
	const other = join(dir, "other.db");
	clone_db(ancestor, base);
	clone_db(ancestor, other);
	for (const [path, tail] of [[base, base_tail], [other, other_tail]] as const) {
		const d = new Database(path);
		for (const m of tail) {
			insert_message(d, m);
		}
		d.close();
	}
	return { base, other };
}

/**
 * @param m Regex match whose groups a..b-1 are alternative spellings of one identifier.
 * @param a First group index (1-based, inclusive).
 * @param b Last group index (exclusive).
 * @returns The captured identifier.
 */
function pick_capture(m: RegExpExecArray, a: number, b: number): string {
	const found = m.slice(a, b).find((x) => x !== undefined);
	expect(found).toBeDefined();
	return found!;
}

/**
 * Records a user-level read receipt on an existing message.
 * @param db Open fixture database.
 * @param key_id key_id of the received message.
 * @param user_raw Raw jid of the recipient the receipt is from.
 * @param read_ts Read timestamp; receipt_timestamp is read_ts - 1.
 */
function add_receipt(db: Database.Database, key_id: string, user_raw: string, read_ts: number): void {
	const m = (db.prepare(`SELECT _id FROM message WHERE key_id = ?`).get(key_id) as { _id: number })._id;
	db.prepare(
		`INSERT INTO receipt_user (message_row_id, receipt_user_jid_row_id, receipt_timestamp, read_timestamp)
		 VALUES (?, ?, ?, ?)`,
	).run(m, upsert_jid(db, user_raw), read_ts - 1, read_ts);
}

/**
 * @param paths Base/other pair to merge.
 * @returns Path of the merged database.
 */
async function run_merge(paths: { base: string; other: string }): Promise<string> {
	const out = join(dir, "merged.db");
	const merger = new Merger({ base_path: paths.base, other_path: paths.other, out_path: out, vacuum: false });
	await merger.run();
	return out;
}

test("plain diverged tails: union of messages, correct display order", async () => {
	const t = 1_000_000;
	const shared = [
		{ chat_jid: ALICE, key_id: "S1", from_me: 0, timestamp: t + 1 },
		{ chat_jid: ALICE, key_id: "S2", from_me: 1, timestamp: t + 2 },
		{ chat_jid: BOB,   key_id: "S3", from_me: 0, timestamp: t + 3 },
	];
	const base_tail = [
		{ chat_jid: ALICE, key_id: "A1", from_me: 1, timestamp: t + 100 },
		{ chat_jid: ALICE, key_id: "A2", from_me: 0, timestamp: t + 120 },
	];
	const other_tail = [
		{ chat_jid: ALICE, key_id: "B1", from_me: 0, timestamp: t + 90 },  // interleaves before A1
		{ chat_jid: BOB,   key_id: "B2", from_me: 1, timestamp: t + 130 },
		{ chat_jid: CAROL, key_id: "C1", from_me: 1, timestamp: t + 140 }, // brand new contact + chat
	];
	const out = await run_merge(build_diverged(shared, base_tail, other_tail));

	const db = new Database(out, { readonly: true });
	expect(db.prepare(`SELECT count(*) n FROM message`).get()).toEqual({ n: 8 });
	// Interleaved tail must display in timestamp order despite append-order _ids.
	expect(chat_keys_in_display_order(db, ALICE)).toEqual(["S1", "S2", "B1", "A1", "A2"]);
	expect(chat_keys_in_display_order(db, BOB)).toEqual(["S3", "B2"]);
	expect(chat_keys_in_display_order(db, CAROL)).toEqual(["C1"]);
	// The new chat's jid was carried over and wired up.
	const carol = db.prepare(
		`SELECT c._id FROM chat c JOIN jid j ON j._id = c.jid_row_id WHERE j.raw_string = ?`,
	).get(CAROL) as { _id: number };
	expect(carol).toBeDefined();
	// Chat preview points at the newest displayable message of each chat.
	const alice_chat = db.prepare(
		`SELECT c.last_message_row_id AS lm FROM chat c JOIN jid j ON j._id = c.jid_row_id WHERE j.raw_string = ?`,
	).get(ALICE) as { lm: number };
	const a2 = db.prepare(`SELECT _id FROM message WHERE key_id = 'A2'`).get() as { _id: number };
	expect(alice_chat.lm).toBe(a2._id);
	db.close();
});

test("satellites follow their messages with remapped ids", async () => {
	const t = 2_000_000;
	const shared = [{ chat_jid: ALICE, key_id: "S1", from_me: 0, timestamp: t + 1 }];
	const paths = build_diverged(shared, [], []);

	// Diverge by hand so the other db gains a media message, a vcard chain,
	// and a reaction (message_add_on) on the *shared* message.
	const other = new Database(paths.other);
	const b1 = insert_message(other, { chat_jid: ALICE, key_id: "B1", from_me: 0, timestamp: t + 50 });
	const chat_id = upsert_chat(other, ALICE);
	other.prepare(`INSERT INTO message_media (message_row_id, chat_row_id, file_path, file_size) VALUES (?, ?, ?, ?)`)
		.run(b1, chat_id, "Media/WhatsApp Images/IMG-B1.jpg", 12345);
	const vcard = other.prepare(`INSERT INTO message_vcard (message_row_id, vcard) VALUES (?, ?)`).run(b1, "BEGIN:VCARD");
	const carol_jid = upsert_jid(other, CAROL);
	other.prepare(`INSERT INTO message_vcard_jid (vcard_jid_row_id, vcard_row_id, message_row_id) VALUES (?, ?, ?)`)
		.run(carol_jid, Number(vcard.lastInsertRowid), b1);
	const shared_id = (other.prepare(`SELECT _id FROM message WHERE key_id = 'S1'`).get() as { _id: number })._id;
	other.prepare(
		`INSERT INTO message_add_on (chat_row_id, from_me, key_id, sender_jid_row_id, parent_message_row_id, timestamp, message_add_on_type)
		 VALUES (?, 1, 'R1', 0, ?, ?, 1)`,
	).run(chat_id, shared_id, t + 60);
	other.close();
	// Give the base its own tail so ids collide across the fork.
	const base = new Database(paths.base);
	insert_message(base, { chat_jid: BOB, key_id: "A1", from_me: 1, timestamp: t + 40 });
	base.close();

	const out = await run_merge(paths);
	const db = new Database(out, { readonly: true });
	const b1_merged = (db.prepare(`SELECT _id FROM message WHERE key_id = 'B1'`).get() as { _id: number })._id;
	const media = db.prepare(`SELECT chat_row_id, file_path FROM message_media WHERE message_row_id = ?`).get(b1_merged) as
		{ chat_row_id: number; file_path: string };
	expect(media.file_path).toBe("Media/WhatsApp Images/IMG-B1.jpg");
	const alice_chat_merged = db.prepare(
		`SELECT c._id FROM chat c JOIN jid j ON j._id = c.jid_row_id WHERE j.raw_string = ?`,
	).get(ALICE) as { _id: number };
	expect(media.chat_row_id).toBe(alice_chat_merged._id);
	// vcard chain: message_vcard_jid.vcard_row_id must follow message_vcard's new _id.
	const vj = db.prepare(
		`SELECT v.vcard FROM message_vcard_jid vj JOIN message_vcard v ON v._id = vj.vcard_row_id WHERE vj.message_row_id = ?`,
	).get(b1_merged) as { vcard: string };
	expect(vj.vcard).toBe("BEGIN:VCARD");
	// The reaction hangs off the base's copy of the shared message.
	const s1_merged = (db.prepare(`SELECT _id FROM message WHERE key_id = 'S1'`).get() as { _id: number })._id;
	const addon = db.prepare(`SELECT parent_message_row_id p FROM message_add_on WHERE key_id = 'R1'`).get() as { p: number };
	expect(addon.p).toBe(s1_merged);
	db.close();
});

test("reactions with device receipts on both sides: non-_id primary keys get fresh ids", async () => {
	const t = 4_000_000;
	const shared = [{ chat_jid: ALICE, key_id: "S1", from_me: 1, timestamp: t + 1 }];
	const paths = build_diverged(shared, [], []);
	// Each side gains its own message plus a reaction carrying a
	// message_add_on_receipt_device row. That table's PRIMARY KEY is
	// receipt_device_id (not _id) and counts from 1 on both sides, so copying
	// it verbatim would collide.
	const base = new Database(paths.base);
	insert_message(base, { chat_jid: ALICE, key_id: "A1", from_me: 0, timestamp: t + 10 });
	insert_reaction(base, "A1", "RA", BOB);
	base.close();
	const other = new Database(paths.other);
	insert_message(other, { chat_jid: ALICE, key_id: "B1", from_me: 0, timestamp: t + 20 });
	insert_reaction(other, "B1", "RB", CAROL);
	other.close();

	const out = await run_merge(paths);
	const db = new Database(out, { readonly: true });
	const receipts = db.prepare(
		`SELECT a.key_id, r.receipt_device_id, j.raw_string FROM message_add_on_receipt_device r
		 JOIN message_add_on a ON a._id = r.message_add_on_row_id
		 JOIN jid j ON j._id = r.receipt_device_jid_row_id ORDER BY a.key_id`,
	).all() as { key_id: string; receipt_device_id: number; raw_string: string }[];
	expect(receipts.map((r) => [r.key_id, r.raw_string])).toEqual([["RA", BOB], ["RB", CAROL]]);
	expect(new Set(receipts.map((r) => r.receipt_device_id)).size).toBe(2);
	db.close();
});

test("ambiguous identity match fails closed with a clear error", async () => {
	const t = 5_000_000;
	const shared = [{ chat_jid: ALICE, key_id: "S1", from_me: 0, timestamp: t + 1 }];
	const paths = build_diverged(shared, [], []);
	// Two NULL-sender rows sharing a message key are permitted by WhatsApp's
	// unique index (NULLs never collide there); a source row would then match
	// both, and no id map can be right. The merge must refuse, not guess.
	for (const path of [paths.base, paths.other]) {
		const db = new Database(path);
		const chat_id = upsert_chat(db, ALICE);
		const dup = db.prepare(
			`INSERT INTO message (chat_row_id, from_me, key_id, sender_jid_row_id, timestamp, message_type, sort_id)
			 VALUES (?, 0, 'DUP', NULL, ?, 0, 0)`,
		);
		dup.run(chat_id, t + 10);
		if (path === paths.base) {
			dup.run(chat_id, t + 11);
		}
		db.close();
	}
	await expect(run_merge(paths)).rejects.toThrow(/match multiple/);
});

test("poll votes: shared-poll votes hit the base's option rows, new-poll votes get remapped ids", async () => {
	const t = 6_000_000;

	const add_poll = (db: Database.Database, key_id: string, ts: number, shas: string[]): void => {
		const poll = insert_message(db, { chat_jid: ALICE, key_id, from_me: 1, timestamp: ts, text: `poll ${key_id}` });
		db.prepare(`INSERT INTO message_poll (message_row_id, selectable_options_count) VALUES (?, 1)`).run(poll);
		for (const sha of shas) {
			db.prepare(`INSERT INTO message_poll_option (message_row_id, option_sha256, option_name) VALUES (?, ?, ?)`)
				.run(poll, sha, `option ${sha}`);
		}
	};
	const add_vote = (db: Database.Database, poll_key: string, vote_key: string, sha: string): void => {
		const poll = (db.prepare(`SELECT _id, chat_row_id FROM message WHERE key_id = ?`).get(poll_key) as
			{ _id: number; chat_row_id: number });
		const r = db.prepare(
			`INSERT INTO message_add_on (chat_row_id, from_me, key_id, sender_jid_row_id, parent_message_row_id, timestamp, message_add_on_type)
			 VALUES (?, 0, ?, 0, ?, ?, 3)`,
		).run(poll.chat_row_id, vote_key, poll._id, t + 500);
		const vote_id = Number(r.lastInsertRowid);
		db.prepare(`INSERT INTO message_add_on_poll_vote (message_add_on_row_id, sender_timestamp) VALUES (?, ?)`)
			.run(vote_id, t + 500);
		const opt = db.prepare(`SELECT _id FROM message_poll_option WHERE message_row_id = ? AND option_sha256 = ?`)
			.get(poll._id, sha) as { _id: number };
		db.prepare(`INSERT INTO message_add_on_poll_vote_selected_option (message_add_on_row_id, message_poll_option_id) VALUES (?, ?)`)
			.run(vote_id, opt._id);
	};

	const shared = [{ chat_jid: ALICE, key_id: "S1", from_me: 1, timestamp: t + 1 }];
	const paths = build_diverged(shared, [], []);
	// The shared poll predates the fork: both clones get identical rows.
	for (const path of [paths.base, paths.other]) {
		const db = new Database(path);
		add_poll(db, "POLL", t + 10, ["SHA-YES", "SHA-NO"]);
		db.close();
	}
	// Each side then gains its own new poll, so option _ids collide across the
	// fork; the other side also votes on the *shared* poll and on its own.
	const base = new Database(paths.base);
	add_poll(base, "POLL-A", t + 100, ["SHA-A1", "SHA-A2"]);
	base.close();
	const other = new Database(paths.other);
	add_poll(other, "POLL-B", t + 110, ["SHA-B1", "SHA-B2"]);
	add_vote(other, "POLL", "V1", "SHA-NO");
	add_vote(other, "POLL-B", "V2", "SHA-B2");
	other.close();

	const out = await run_merge(paths);
	const db = new Database(out, { readonly: true });
	const votes = db.prepare(
		`SELECT a.key_id AS vote, po.option_sha256 AS sha, pm.key_id AS poll
		 FROM message_add_on_poll_vote_selected_option so
		 JOIN message_add_on a ON a._id = so.message_add_on_row_id
		 JOIN message_poll_option po ON po._id = so.message_poll_option_id
		 JOIN message pm ON pm._id = po.message_row_id
		 ORDER BY a.key_id`,
	).all();
	expect(votes).toEqual([
		{ vote: "V1", sha: "SHA-NO", poll: "POLL" },
		{ vote: "V2", sha: "SHA-B2", poll: "POLL-B" },
	]);
	expect(db.prepare(`SELECT count(*) n FROM message_add_on_poll_vote`).get()).toEqual({ n: 2 });
	db.close();
});

test("call links and labels merge as roots; their refs remap instead of copying verbatim", async () => {
	const t = 7_000_000;
	const shared = [{ chat_jid: ALICE, key_id: "S1", from_me: 1, timestamp: t + 1 }];
	const paths = build_diverged(shared, [], []);
	// Each side creates its own call_link and label, so _ids collide across
	// the fork; the other side's new call and labeled message reference its
	// local rows and must resolve to the same token/name after the merge.
	const base = new Database(paths.base);
	{
		const link = base.prepare(`INSERT INTO call_link (token, creator_jid_row_id) VALUES ('tokA', 0)`).run();
		base.prepare(
			`INSERT INTO call_log (jid_row_id, from_me, call_id, transaction_id, timestamp, call_link_row_id)
			 VALUES (?, 1, 'CALL-A', 0, ?, ?)`,
		).run(upsert_jid(base, BOB), t + 10, Number(link.lastInsertRowid));
		base.prepare(`INSERT INTO labels (label_name) VALUES ('family')`).run();
	}
	base.close();
	const other = new Database(paths.other);
	{
		const link = other.prepare(`INSERT INTO call_link (token, creator_jid_row_id) VALUES ('tokB', 0)`).run();
		other.prepare(
			`INSERT INTO call_log (jid_row_id, from_me, call_id, transaction_id, timestamp, call_link_row_id)
			 VALUES (?, 0, 'CALL-B', 0, ?, ?)`,
		).run(upsert_jid(other, CAROL), t + 20, Number(link.lastInsertRowid));
		const label = other.prepare(`INSERT INTO labels (label_name) VALUES ('work')`).run();
		const m = insert_message(other, { chat_jid: ALICE, key_id: "B1", from_me: 0, timestamp: t + 30 });
		other.prepare(`INSERT INTO labeled_messages (label_id, message_row_id) VALUES (?, ?)`)
			.run(Number(label.lastInsertRowid), m);
	}
	other.close();

	const out = await run_merge(paths);
	const db = new Database(out, { readonly: true });
	const calls = db.prepare(
		`SELECT c.call_id, l.token FROM call_log c JOIN call_link l ON l._id = c.call_link_row_id ORDER BY c.call_id`,
	).all();
	expect(calls).toEqual([{ call_id: "CALL-A", token: "tokA" }, { call_id: "CALL-B", token: "tokB" }]);
	const labeled = db.prepare(
		`SELECT l.label_name, m.key_id FROM labeled_messages lm
		 JOIN labels l ON l._id = lm.label_id JOIN message m ON m._id = lm.message_row_id`,
	).all();
	expect(labeled).toEqual([{ label_name: "work", key_id: "B1" }]);
	db.close();
});

test("satellite-anchored chains follow: annotation vertices, comments on shared parents, drafts of new chats", async () => {
	const t = 8_000_000;
	const shared = [{ chat_jid: ALICE, key_id: "PARENT", from_me: 0, timestamp: t + 1 }];
	const paths = build_diverged(shared, [], []);

	const add_annotated_media = (db: Database.Database, key_id: string, ts: number, x: number): number => {
		const m = insert_message(db, { chat_jid: ALICE, key_id, from_me: 1, timestamp: ts });
		const ann = db.prepare(
			`INSERT INTO message_media_interactive_annotation (message_row_id, location_latitude, location_longitude, sort_order)
			 VALUES (?, 1.5, 2.5, 0)`,
		).run(m);
		for (const [i, vx] of [[0, x], [1, x + 1]] as const) {
			db.prepare(
				`INSERT INTO message_media_interactive_annotation_vertex (message_media_interactive_annotation_row_id, x, y, sort_order)
				 VALUES (?, ?, 9, ?)`,
			).run(Number(ann.lastInsertRowid), vx, i);
		}
		return m;
	};

	// Base gets its own annotated message so annotation/vertex ids collide.
	const base = new Database(paths.base);
	add_annotated_media(base, "A1", t + 10, 100);
	base.close();

	const other = new Database(paths.other);
	add_annotated_media(other, "B1", t + 20, 200);
	// A comment message on the *shared* parent; message_comment's first
	// declared column is parent_message_row_id, which must not be its anchor.
	const comment = insert_message(other, { chat_jid: ALICE, key_id: "CMT", from_me: 0, timestamp: t + 30 });
	const parent = (other.prepare(`SELECT _id FROM message WHERE key_id = 'PARENT'`).get() as { _id: number })._id;
	other.prepare(`INSERT INTO message_comment (parent_message_row_id, message_row_id) VALUES (?, ?)`).run(parent, comment);
	// A brand-new chat with an unsent draft: composition + media + mention.
	const dave_chat = upsert_chat(other, "444@s.whatsapp.net");
	const draft = other.prepare(
		`INSERT INTO composition (chat_row_id, timestamp, message_type, composition_type, text) VALUES (?, ?, 0, 0, 'draft text')`,
	).run(dave_chat, t + 40);
	other.prepare(`INSERT INTO composition_media (composition_row_id, media_uri) VALUES (?, 'file:///draft.jpg')`)
		.run(Number(draft.lastInsertRowid));
	other.prepare(`INSERT INTO composition_mention (composition_row_id, jid_row_id) VALUES (?, ?)`)
		.run(Number(draft.lastInsertRowid), upsert_jid(other, CAROL));
	other.close();

	const out = await run_merge(paths);
	const db = new Database(out, { readonly: true });
	// Vertices of the other side's annotation followed with remapped parent ids.
	const vertices = db.prepare(
		`SELECT v.x FROM message_media_interactive_annotation_vertex v
		 JOIN message_media_interactive_annotation a ON a._id = v.message_media_interactive_annotation_row_id
		 JOIN message m ON m._id = a.message_row_id WHERE m.key_id = 'B1' ORDER BY v.sort_order`,
	).all();
	expect(vertices).toEqual([{ x: 200 }, { x: 201 }]);
	// The comment link survived and points at the base's copy of the parent.
	const cmt = db.prepare(
		`SELECT pm.key_id AS parent, cm.key_id AS comment FROM message_comment c
		 JOIN message pm ON pm._id = c.parent_message_row_id
		 JOIN message cm ON cm._id = c.message_row_id`,
	).get();
	expect(cmt).toEqual({ parent: "PARENT", comment: "CMT" });
	// The new chat's draft chain came over with remapped refs.
	const draft_row = db.prepare(
		`SELECT co.text, cm.media_uri, j.raw_string FROM composition co
		 JOIN chat c ON c._id = co.chat_row_id JOIN jid cj ON cj._id = c.jid_row_id
		 JOIN composition_media cm ON cm.composition_row_id = co._id
		 JOIN composition_mention cme ON cme.composition_row_id = co._id
		 JOIN jid j ON j._id = cme.jid_row_id
		 WHERE cj.raw_string = '444@s.whatsapp.net'`,
	).get();
	expect(draft_row).toEqual({ text: "draft text", media_uri: "file:///draft.jpg", raw_string: CAROL });
	db.close();
});

test("a shared message stored with sender 0 on one side and NULL on the other does not duplicate", async () => {
	const t = 9_000_000;
	const shared = [
		{ chat_jid: ALICE, key_id: "S1", from_me: 1, timestamp: t + 1 },
		{ chat_jid: ALICE, key_id: "S2", from_me: 0, timestamp: t + 2 },
	];
	const paths = build_diverged(shared, [], []);
	// The helper writes sender_jid_row_id = 0; different app builds encode
	// "no sender" as NULL instead. Same logical message either way.
	const other = new Database(paths.other);
	other.prepare(`UPDATE message SET sender_jid_row_id = NULL WHERE key_id = 'S1'`).run();
	other.close();

	const out = await run_merge(paths);
	const db = new Database(out, { readonly: true });
	expect(db.prepare(`SELECT count(*) n FROM message WHERE key_id = 'S1'`).get()).toEqual({ n: 1 });
	expect(db.prepare(`SELECT count(*) n FROM message`).get()).toEqual({ n: 2 });
	db.close();
});

test("receipts for shared messages and shared reactions diff-merge; base wins on common keys", async () => {
	const t = 10_000_000;
	const DAVE = "444@s.whatsapp.net";
	const shared = [{ chat_jid: ALICE, key_id: "S1", from_me: 1, timestamp: t + 1 }];
	const paths = build_diverged(shared, [], []);
	// The same reaction exists on both sides (pre-divergence): its add-on
	// rows must match, not duplicate.
	for (const path of [paths.base, paths.other]) {
		const db = new Database(path);
		insert_reaction(db, "S1", "R1", CAROL);
		// Both sides know CAROL read S1, at slightly different local times.
		add_receipt(db, "S1", CAROL, path === paths.base ? 500 : 900);
		db.close();
	}
	// Only the other phone was online when BOB's read receipt and DAVE's
	// reaction-delivery receipt arrived.
	const other = new Database(paths.other);
	add_receipt(other, "S1", BOB, 700);
	{
		const r1 = (other.prepare(`SELECT _id FROM message_add_on WHERE key_id = 'R1'`).get() as { _id: number })._id;
		other.prepare(
			`INSERT INTO message_add_on_receipt_device (message_add_on_row_id, receipt_device_jid_row_id, receipt_device_timestamp)
			 VALUES (?, ?, ?)`,
		).run(r1, upsert_jid(other, DAVE), 800);
	}
	other.close();

	const out = await run_merge(paths);
	const db = new Database(out, { readonly: true });
	expect(db.prepare(`SELECT count(*) n FROM message_add_on`).get()).toEqual({ n: 1 });
	const receipts = db.prepare(
		`SELECT j.raw_string, r.read_timestamp FROM receipt_user r
		 JOIN jid j ON j._id = r.receipt_user_jid_row_id
		 JOIN message m ON m._id = r.message_row_id WHERE m.key_id = 'S1' ORDER BY j.raw_string`,
	).all();
	// BOB's receipt came over; CAROL's kept the base's timestamp.
	expect(receipts).toEqual([
		{ raw_string: BOB,   read_timestamp: 700 },
		{ raw_string: CAROL, read_timestamp: 500 },
	]);
	const addon_receipts = db.prepare(
		`SELECT j.raw_string FROM message_add_on_receipt_device r
		 JOIN jid j ON j._id = r.receipt_device_jid_row_id
		 JOIN message_add_on a ON a._id = r.message_add_on_row_id WHERE a.key_id = 'R1' ORDER BY j.raw_string`,
	).all();
	expect(addon_receipts).toEqual([{ raw_string: CAROL }, { raw_string: DAVE }]);
	db.close();
});

test("chat sort-id mirrors match the messages their row-id twins point at", async () => {
	const t = 11_000_000;
	const shared = [
		{ chat_jid: ALICE, key_id: "S1", from_me: 0, timestamp: t + 1 },
		{ chat_jid: BOB,   key_id: "S2", from_me: 1, timestamp: t + 2 },
	];
	// ALICE's newest message comes from the other side (repoints the preview);
	// BOB's tails interleave (forces the global sort_id renumbering).
	const base_tail = [
		{ chat_jid: BOB, key_id: "A1", from_me: 1, timestamp: t + 200 },
	];
	const other_tail = [
		{ chat_jid: ALICE, key_id: "B1", from_me: 0, timestamp: t + 300 },
		{ chat_jid: BOB,   key_id: "B2", from_me: 0, timestamp: t + 100 }, // older than A1
	];
	const out = await run_merge(build_diverged(shared, base_tail, other_tail));
	const db = new Database(out, { readonly: true });
	for (const pair of [["display_message_sort_id", "display_message_row_id"], ["last_message_sort_id", "last_message_row_id"]] as const) {
		const desynced = db.prepare(
			`SELECT count(*) n FROM chat WHERE ${pair[1]} IS NOT NULL ` +
			`AND ${pair[0]} IS NOT (SELECT sort_id FROM message WHERE _id = chat.${pair[1]})`,
		).get() as { n: number };
		expect({ column: pair[0], ...desynced }).toEqual({ column: pair[0], n: 0 });
	}
	// And the pointer itself is the newest message, with its real sort_id.
	const alice = db.prepare(
		`SELECT m.key_id, c.display_message_sort_id = m.sort_id AS twin_ok FROM chat c
		 JOIN jid j ON j._id = c.jid_row_id JOIN message m ON m._id = c.display_message_row_id
		 WHERE j.raw_string = ?`,
	).get(ALICE);
	expect(alice).toEqual({ key_id: "B1", twin_ok: 1 });
	db.close();
});

test("shared messages that diverged in place are counted; the base's content is kept", async () => {
	const t = 12_000_000;
	const shared = [
		{ chat_jid: ALICE, key_id: "S1", from_me: 1, timestamp: t + 1, text: "original" },
		{ chat_jid: ALICE, key_id: "S2", from_me: 0, timestamp: t + 2 },
	];
	const paths = build_diverged(shared, [], []);
	// The other phone saw an edit of S1 that the base never received.
	const other = new Database(paths.other);
	other.prepare(`UPDATE message SET text_data = 'edited on the other phone' WHERE key_id = 'S1'`).run();
	other.close();

	const out = join(dir, "merged.db");
	const merger = new Merger({ base_path: paths.base, other_path: paths.other, out_path: out, vacuum: false });
	const report = await merger.run();
	expect(report.matched_message_diffs).toBe(1);
	const db = new Database(out, { readonly: true });
	expect(db.prepare(`SELECT text_data FROM message WHERE key_id = 'S1'`).get()).toEqual({ text_data: "original" });
	db.close();
});

test("a failed merge removes its output; inputs stay byte-identical; existing outputs are refused untouched", async () => {
	const t = 13_000_000;
	const shared = [{ chat_jid: ALICE, key_id: "S1", from_me: 1, timestamp: t + 1 }];
	const paths = build_diverged(shared, [], []);
	// Not a msgstore at all: the sanity checks reject it after the copies.
	const bogus = join(dir, "bogus.db");
	{
		const db = new Database(bogus);
		db.exec("CREATE TABLE junk (x)");
		db.close();
	}
	const base_bytes = readFileSync(paths.base);
	const bogus_bytes = readFileSync(bogus);
	const out = join(dir, "merged.db");
	const failing = new Merger({ base_path: paths.base, other_path: bogus, out_path: out, vacuum: false });
	await expect(failing.run()).rejects.toThrow(/lacks message/);
	expect(existsSync(out)).toBe(false);
	expect(existsSync(`${out}.other-snapshot.tmp`)).toBe(false);
	expect(readFileSync(paths.base).equals(base_bytes)).toBe(true);
	expect(readFileSync(bogus).equals(bogus_bytes)).toBe(true);
	// A pre-existing output is refused and left exactly as it was.
	writeFileSync(out, "precious");
	const refusing = new Merger({ base_path: paths.base, other_path: paths.other, out_path: out, vacuum: false });
	await expect(refusing.run()).rejects.toThrow(/already exists/);
	expect(readFileSync(out, "utf8")).toBe("precious");
});

test("missed-call participants follow missed_call_logs, whose id space is not call_log's", async () => {
	const t = 14_000_000;
	const shared = [{ chat_jid: ALICE, key_id: "S1", from_me: 0, timestamp: t + 1 }];
	const paths = build_diverged(shared, [], []);
	// Each side records its own missed group call, so missed_call_logs._id
	// collides across the fork; participants hang off that id.
	const add_missed_call = (db: Database.Database, key_id: string, ts: number, participant_raw: string): void => {
		const m = insert_message(db, { chat_jid: ALICE, key_id, from_me: 0, timestamp: ts });
		const call = db.prepare(`INSERT INTO missed_call_logs (message_row_id, timestamp, video_call) VALUES (?, ?, 0)`).run(m, ts);
		db.prepare(`INSERT INTO missed_call_log_participant (call_logs_row_id, jid, call_result) VALUES (?, ?, 5)`)
			.run(Number(call.lastInsertRowid), participant_raw);
	};
	const base = new Database(paths.base);
	add_missed_call(base, "MISS-A", t + 10, BOB);
	base.close();
	const other = new Database(paths.other);
	add_missed_call(other, "MISS-B", t + 20, CAROL);
	other.close();

	const out = await run_merge(paths);
	const db = new Database(out, { readonly: true });
	const participants = db.prepare(
		`SELECT m.key_id, p.jid FROM missed_call_log_participant p
		 JOIN missed_call_logs c ON c._id = p.call_logs_row_id
		 JOIN message m ON m._id = c.message_row_id ORDER BY m.key_id`,
	).all();
	expect(participants).toEqual([{ key_id: "MISS-A", jid: BOB }, { key_id: "MISS-B", jid: CAROL }]);
	db.close();
});

test("REF_RULES agree with the schema's own cascade-DELETE triggers", () => {
	const db = create_schema_db(join(dir, "trigger-audit.db"));
	const triggers = db.prepare(
		`SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL`,
	).all() as { name: string; tbl_name: string; sql: string }[];
	db.close();
	// WhatsApp's BEFORE-DELETE cascades ("DELETE FROM child WHERE col = OLD.key")
	// are the schema's own statement of which id space a column lives in.
	const ident = String.raw`(?:"([^"]+)"|\x60([^\x60]+)\x60|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))`;
	const cascade = new RegExp(
		String.raw`DELETE\s+FROM\s+${ident}\s+WHERE\s+${ident}\s*=\s*(?:OLD|old)\.${ident}`,
		"giu",
	);
	// Relations the rules deliberately leave alone: TEXT protocol/global ids
	// copied verbatim, and quick-reply state tables that are not merged.
	const allowlist = new Set([
		"bot_memory_metadata.memory_annotated_user_message_key_id",
		"payment_background_order.background_id",
		"quick_reply_attachments.quick_reply_id",
		"quick_reply_keywords.quick_reply_id",
		"quick_reply_usage.quick_reply_id",
	]);
	const unexplained = new Set<string>();
	for (const t of triggers) {
		cascade.lastIndex = 0;
		for (let m = cascade.exec(t.sql); m !== null; m = cascade.exec(t.sql)) {
			const child = pick_capture(m, 1, 5);
			const column = pick_capture(m, 5, 9);
			const parent_column = pick_capture(m, 9, 13);
			if (/fts/.test(child)) {
				continue; // search shadow tables are skipped and rebuilt
			}
			const ours = ref_parent_of(column);
			if (ours === t.tbl_name) {
				continue; // direct agreement
			}
			if (ours !== undefined && ref_parent_of(parent_column) === ours) {
				continue; // same id space through a PK-as-ref chain (message_quoted etc.)
			}
			if (allowlist.has(`${child}.${column}`)) {
				continue;
			}
			unexplained.add(`${child}.${column} -> ${t.tbl_name}.${parent_column}`);
		}
	}
	expect([...unexplained].toSorted()).toEqual([]);
});

test("content-addressed media thumbnails follow merged media by file hash", async () => {
	const t = 15_000_000;
	const shared = [{ chat_jid: ALICE, key_id: "S1", from_me: 1, timestamp: t + 1 }];
	const paths = build_diverged(shared, [], []);
	const add_media = (db: Database.Database, key_id: string, ts: number, hash: string, thumb: string | null): void => {
		const m = insert_message(db, { chat_jid: ALICE, key_id, from_me: 0, timestamp: ts });
		const chat_id = upsert_chat(db, ALICE);
		db.prepare(`INSERT INTO message_media (message_row_id, chat_row_id, file_path, file_hash) VALUES (?, ?, ?, ?)`)
			.run(m, chat_id, `Media/IMG-${key_id}.jpg`, hash);
		if (thumb !== null) {
			db.prepare(`INSERT INTO media_hash_thumbnail (media_hash, thumbnail) VALUES (?, ?)`).run(hash, Buffer.from(thumb));
		}
	};
	const base = new Database(paths.base);
	add_media(base, "A1", t + 10, "hashA", "thumbA");
	base.close();
	const other = new Database(paths.other);
	add_media(other, "B1", t + 20, "hashB", "thumbB");
	// Same hash as the base's media, different bytes: the base's row must win.
	other.prepare(`INSERT INTO media_hash_thumbnail (media_hash, thumbnail) VALUES ('hashA', ?)`).run(Buffer.from("thumbA-other"));
	// A thumbnail no merged media references must not come over.
	other.prepare(`INSERT INTO media_hash_thumbnail (media_hash, thumbnail) VALUES ('hashX', ?)`).run(Buffer.from("thumbX"));
	other.close();

	const out = await run_merge(paths);
	const db = new Database(out, { readonly: true });
	const thumbs = db.prepare(`SELECT media_hash, thumbnail FROM media_hash_thumbnail ORDER BY media_hash`).all() as
		{ media_hash: string; thumbnail: Buffer }[];
	expect(thumbs.map((r) => [r.media_hash, r.thumbnail.toString()])).toEqual([["hashA", "thumbA"], ["hashB", "thumbB"]]);
	db.close();
});

test("messages orphaned in the other db (chat row gone) are skipped, not crashed on", async () => {
	const t = 16_000_000;
	const shared     = [{ chat_jid: ALICE, key_id: "S1", from_me: 0, timestamp: t + 1 }];
	const other_tail = [{ chat_jid: BOB,   key_id: "B1", from_me: 0, timestamp: t + 50 }];
	const paths = build_diverged(shared, [], other_tail);
	const other = new Database(paths.other);
	// An orphan as found in real databases: the chat row is gone (imperfectly
	// cascaded deletion) but its messages remain, referencing a dead chat id.
	// message.chat_row_id is NOT NULL, so such a row cannot be remapped-to-NULL
	// like other dangling refs; it must be skipped.
	other.prepare(
		`INSERT INTO message (chat_row_id, from_me, key_id, sender_jid_row_id, status, timestamp, message_type, text_data, sort_id)
		 VALUES (9999, 0, 'ORPH', 0, 0, ?, 0, 'orphan', 9999)`,
	).run(t + 60);
	add_receipt(other, "ORPH", CAROL, t + 61);
	other.close();

	const out = join(dir, "merged.db");
	const merger = new Merger({ base_path: paths.base, other_path: paths.other, out_path: out, vacuum: false });
	const report = await merger.run();
	expect(report.tables.get("message")).toEqual({ matched: 1, inserted: 1, skipped: 1 });

	const db = new Database(out, { readonly: true });
	expect(db.prepare(`SELECT count(*) n FROM message WHERE key_id = 'ORPH'`).get()).toEqual({ n: 0 });
	// The orphan's satellite rows must not follow it in.
	expect(db.prepare(`SELECT count(*) n FROM receipt_user`).get()).toEqual({ n: 0 });
	// The rest of the tail merges as usual.
	expect(chat_keys_in_display_order(db, BOB)).toEqual(["B1"]);
	db.close();
});

test("satellite rows with a dangling NOT NULL ref are skipped, not crashed on", async () => {
	const t = 17_000_000;
	const shared     = [{ chat_jid: ALICE, key_id: "S1", from_me: 0, timestamp: t + 1 }];
	const other_tail = [{ chat_jid: ALICE, key_id: "B1", from_me: 0, timestamp: t + 50 }];
	const paths = build_diverged(shared, [], other_tail);
	const other = new Database(paths.other);
	// A label assignment whose labels row is gone: label_id dangles and is
	// NOT NULL, so the row cannot exist in the output.
	const b1 = (other.prepare(`SELECT _id FROM message WHERE key_id = 'B1'`).get() as { _id: number })._id;
	other.prepare(`INSERT INTO labeled_messages (label_id, message_row_id) VALUES (9999, ?)`).run(b1);
	other.close();

	const out = join(dir, "merged.db");
	const merger = new Merger({ base_path: paths.base, other_path: paths.other, out_path: out, vacuum: false });
	const report = await merger.run();
	expect(report.tables.get("labeled_messages")).toEqual({ inserted: 0, matched: 0, skipped: 1 });

	const db = new Database(out, { readonly: true });
	expect(db.prepare(`SELECT count(*) n FROM labeled_messages`).get()).toEqual({ n: 0 });
	expect(chat_keys_in_display_order(db, ALICE)).toEqual(["S1", "B1"]);
	db.close();
});

test("rows already orphaned in the base do not fail the audit", async () => {
	const t = 18_000_000;
	const shared     = [{ chat_jid: ALICE, key_id: "S1", from_me: 0, timestamp: t + 1 }];
	const other_tail = [
		{ chat_jid: ALICE, key_id: "B1", from_me: 0, timestamp: t + 50 },
		{ chat_jid: ALICE, key_id: "B2", from_me: 0, timestamp: t + 51 },
	];
	const paths = build_diverged(shared, [], other_tail);
	const base = new Database(paths.base);
	// Base-native dirt, as found in real databases: an association whose
	// child message was deleted. The audit must not blame the merge for it.
	base.prepare(`INSERT INTO message_association (child_message_row_id, parent_message_row_id, association_type) VALUES (9999, 9999, 1)`).run();
	base.close();
	const other = new Database(paths.other);
	// A valid association among the merged tail, so the audit does examine
	// message_association (it only checks tables that received rows).
	const b1 = (other.prepare(`SELECT _id FROM message WHERE key_id = 'B1'`).get() as { _id: number })._id;
	const b2 = (other.prepare(`SELECT _id FROM message WHERE key_id = 'B2'`).get() as { _id: number })._id;
	other.prepare(`INSERT INTO message_association (child_message_row_id, parent_message_row_id, association_type) VALUES (?, ?, 1)`).run(b2, b1);
	other.close();

	const out = join(dir, "merged.db");
	const merger = new Merger({ base_path: paths.base, other_path: paths.other, out_path: out, vacuum: false });
	const report = await merger.run();
	expect(report.tables.get("message_association")?.inserted).toBe(1);

	const db = new Database(out, { readonly: true });
	// The merged association points at the tail's new ids; the base's orphan
	// row is preserved untouched.
	expect(db.prepare(`SELECT count(*) n FROM message_association`).get()).toEqual({ n: 2 });
	db.close();
});

test("an index- and trigger-less base (as decrypted backups are) merges correctly", async () => {
	const t = 19_000_000;
	const shared = [
		{ chat_jid: ALICE, key_id: "S1", from_me: 1, timestamp: t + 1 },
		{ chat_jid: BOB,   key_id: "S2", from_me: 1, timestamp: t + 2 },
	];
	const paths = build_diverged(
		shared,
		[{ chat_jid: ALICE, key_id: "A1", from_me: 0, timestamp: t + 100 }],
		[{ chat_jid: BOB,   key_id: "B1", from_me: 0, timestamp: t + 110 }],
	);
	const other = new Database(paths.other);
	// Receipts the other device holds for a shared message: the diff-merge
	// path, which must not depend on the base having WhatsApp's indexes.
	add_receipt(other, "S1", CAROL, t + 20);
	add_receipt(other, "B1", CAROL, t + 120);
	other.close();
	const base = new Database(paths.base);
	add_receipt(base, "S2", CAROL, t + 21);
	const droppable = base.prepare(
		`SELECT name, type FROM sqlite_master WHERE type IN ('index', 'trigger') AND sql IS NOT NULL`,
	).all() as { name: string; type: string }[];
	for (const d of droppable) {
		base.exec(`DROP ${d.type.toUpperCase()} "${d.name.replaceAll(`"`, `""`)}"`);
	}
	base.close();

	const out = await run_merge(paths);
	const db = new Database(out, { readonly: true });
	expect(chat_keys_in_display_order(db, ALICE)).toEqual(["S1", "A1"]);
	expect(chat_keys_in_display_order(db, BOB)).toEqual(["S2", "B1"]);
	const receipts = db.prepare(
		`SELECT m.key_id FROM receipt_user r JOIN message m ON m._id = r.message_row_id ORDER BY m.key_id`,
	).all() as { key_id: string }[];
	expect(receipts.map((r) => r.key_id)).toEqual(["B1", "S1", "S2"]);
	db.close();
});

test("merge is idempotent when the other db has nothing new", async () => {
	const t = 3_000_000;
	const shared = [
		{ chat_jid: ALICE, key_id: "S1", from_me: 0, timestamp: t + 1 },
		{ chat_jid: BOB,   key_id: "S2", from_me: 1, timestamp: t + 2 },
	];
	const out = await run_merge(build_diverged(shared, [{ chat_jid: BOB, key_id: "A1", from_me: 0, timestamp: t + 9 }], []));
	const db = new Database(out, { readonly: true });
	expect(db.prepare(`SELECT count(*) n FROM message`).get()).toEqual({ n: 3 });
	expect(db.prepare(`SELECT count(*) n FROM jid`).get()).toEqual(
		(new Database(join(dir, "base.db"), { readonly: true })).prepare(`SELECT count(*) n FROM jid`).get(),
	);
	db.close();
});

test("property: merged store is the union, displayed in timestamp order", async () => {
	const chats = [ALICE, BOB];
	const arb_msg = (prefix: string, index: number, ts_min: number, ts_max: number) => {
		return record({
			chat:      integer({ min: 0, max: 1 }),
			from_me:   integer({ min: 0, max: 1 }),
			timestamp: integer({ min: ts_min, max: ts_max }),
		}).map((r) => ({
			chat_jid:  chats[r.chat]!,
			key_id:    `${prefix}${index}`,
			from_me:   r.from_me,
			timestamp: r.timestamp,
		}));
	};
	// Each device appends in local receive order, so every generated store is
	// internally timestamp-ordered: tails come strictly after the shared
	// history, are sorted before insertion, and only interleave *each other*.
	const arb_tail = (prefix: string, ts_min: number, ts_max: number) => {
		return integer({ min: 0, max: 6 })
			.chain((n) => {
				return tuple(...Array.from({ length: n }, (_, i) => arb_msg(prefix, i, ts_min, ts_max)));
			})
			.map((tail) => tail.toSorted((a, b) => a.timestamp - b.timestamp));
	};
	await fc_assert(
		asyncProperty(
			arb_tail("S", 1, 1000), arb_tail("A", 1001, 2000), arb_tail("B", 1001, 2000),
			async (shared, base_tail, other_tail) => {
			const sub = mkdtempSync(join(dir, "prop-"));
			const saved_dir = dir;
			dir = sub;
			try {
				const out = await run_merge(build_diverged([...shared], [...base_tail], [...other_tail]));
				const db = new Database(out, { readonly: true });
				const keys = new Set(
					(db.prepare(`SELECT key_id FROM message`).all() as { key_id: string }[]).map((r) => r.key_id),
				);
				const expected = new Set([...shared, ...base_tail, ...other_tail].map((m) => m.key_id));
				expect(keys).toEqual(expected);
				for (const chat of chats) {
					const in_order = db.prepare(
						`SELECT m.timestamp FROM message m
						 JOIN chat c ON c._id = m.chat_row_id JOIN jid j ON j._id = c.jid_row_id
						 WHERE j.raw_string = ? ORDER BY m.sort_id`,
					).all(chat) as { timestamp: number }[];
					for (let i = 1; i < in_order.length; i++) {
						expect(in_order[i]!.timestamp).toBeGreaterThanOrEqual(in_order[i - 1]!.timestamp);
					}
				}
				db.close();
			} finally {
				dir = saved_dir;
			}
		}),
		{ numRuns: 8 },
	);
}, 120_000);
