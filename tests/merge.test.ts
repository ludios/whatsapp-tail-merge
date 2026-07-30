// Model-output: Claude Fable 5

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { assert as fc_assert, asyncProperty, integer, record, tuple } from "fast-check";
import Database from "better-sqlite3";
import { configureSync } from "@logtape/logtape";
import { Merger } from "../src/merge.ts";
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
