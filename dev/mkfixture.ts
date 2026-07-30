// scratch: build two diverged stores for a CLI smoke test
import { create_schema_db, insert_message, clone_db } from "../tests/helpers.ts";
import Database from "better-sqlite3";
const t = 1_700_000_000_000;
const anc = "/tmp/smoke-ancestor.db";
const db = create_schema_db(anc);
for (let i = 0; i < 50; i++) {
	insert_message(db, { chat_jid: "111@s.whatsapp.net", key_id: `S${i}`, from_me: i % 2, timestamp: t + i * 1000 });
}
db.close();
clone_db(anc, "/tmp/smoke-base.db");
clone_db(anc, "/tmp/smoke-other.db");
const base = new Database("/tmp/smoke-base.db");
for (let i = 0; i < 5; i++) {
	insert_message(base, { chat_jid: "111@s.whatsapp.net", key_id: `A${i}`, from_me: 1, timestamp: t + 60_000 + i * 2000 });
}
base.close();
const other = new Database("/tmp/smoke-other.db");
for (let i = 0; i < 7; i++) {
	insert_message(other, { chat_jid: "222@s.whatsapp.net", key_id: `B${i}`, from_me: 0, timestamp: t + 59_000 + i * 2000 });
}
other.close();
console.error("fixtures ready");
