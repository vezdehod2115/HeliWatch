import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';

// Execute repository SQL against real SQLite, using the production schema.
const db = new DatabaseSync(':memory:');
const schema = readFileSync(new URL('../../src-tauri/src/db.rs', import.meta.url), 'utf8');
for (const match of schema.matchAll(/sql: r#"([\s\S]*?)"#/g)) db.exec(match[1]);
const dm = readFileSync(new URL('../../src/db/repo/dm.ts', import.meta.url), 'utf8');
const columns = dm.match(/const COLUMNS = `([^`]+)`/)[1];
function query(name) {
  const method = dm.slice(dm.indexOf(`export async function ${name}(`));
  return method.match(/`([\s\S]*?)`/)[1].replaceAll('${COLUMNS}', columns);
}
db.exec('BEGIN');
const insert = db.prepare("INSERT INTO dm_messages (id,peer_user_id,dir,kind,body,ts,status) VALUES (?,?,?,'text','message',?,'delivered')");
const expected = new Map();
for (let i = 0; i < 50000; i++) {
  const peer = `peer${i % 50}`;
  const id = i.toString().padStart(8, '0');
  const ts = Math.floor(i / 100);
  insert.run(id, peer, i % 3 ? 'in' : 'out', ts);
  if (i % 100 < 50) expected.set(peer, id);
}
db.exec('COMMIT');
const start = performance.now();
const last = db.prepare(query('listLastMessages')).all();
assert.equal(last.length, 50);
for (const row of last) assert.equal(row.id, expected.get(row.peer_user_id));
const marks = { peer0: 250, peer1: 400 };
const unread = db.prepare(query('countUnread')).all({ $1: JSON.stringify(marks) });
for (const row of unread) {
  const reference = db.prepare("SELECT COUNT(*) AS n FROM dm_messages WHERE peer_user_id=? AND dir='in' AND ts>?")
    .get(row.peer_user_id, marks[row.peer_user_id] ?? 0);
  assert.equal(row.unread, reference.n);
}
const conversation = db.prepare(query('listConversation')).all({ $1: 'peer0', $2: 200 });
assert.equal(conversation.length, 200);
assert.equal(conversation[0].ts, 499);
const stats = readFileSync(new URL('../../src/db/repo/stats.ts', import.meta.url), 'utf8');
const upsert = stats.slice(stats.indexOf('export async function addPeerTime(')).match(/`([\s\S]*?)`/)[1];
const add = (mode, seconds, session) => db.prepare(upsert).run({ $1: 'peer0', $2: '2026-12-12', $3: session,
  $4: seconds, $5: seconds, $6: seconds, $7: JSON.stringify(session ? { [mode]: 1 } : {}), $8: 1000, $9: `$.${mode}` });
add('site', .25, 1); add('local', .75, 1); add('site', .5, 0);
const total = db.prepare('SELECT * FROM peer_stats').get();
assert.equal(total.seconds_total, 1.5);
assert.deepEqual(JSON.parse(total.modes_json), { site: 1, local: 1 });
console.log(JSON.stringify({ rows: 50000, latestPerPeer: 'passed', unread: 'passed', conversation: 'passed',
  fractionalTime: 'passed', atomicModes: 'passed', queryMs: Math.round(performance.now() - start) }));
db.close();
