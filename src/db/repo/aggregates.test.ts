import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { countUnread, listAllDmMessages, listLastMessages } from './dm';
import { mediaCacheSize } from './media';
import { addPeerTime, listPeerStats } from './stats';

const bridge = vi.hoisted(() => ({
  db: null as DatabaseSync | null,
  select: vi.fn(),
  execute: vi.fn(),
}));

vi.mock('../../native/nativeBridge', () => ({ isNativeRuntime: () => true }));
vi.mock('@tauri-apps/plugin-sql', () => ({
  default: { load: async () => ({ select: bridge.select, execute: bridge.execute }) },
}));

const migrations = readFileSync(new URL('../../../src-tauri/src/db.rs', import.meta.url), 'utf8');

function bindings(values: SQLInputValue[]) {
  return Object.fromEntries(values.map((value, index) => [`$${index + 1}`, value]));
}

beforeEach(() => {
  const db = new DatabaseSync(':memory:');
  bridge.db = db;
  for (const match of migrations.matchAll(/sql: r#"([\s\S]*?)"#,/g)) db.exec(match[1]!);
  bridge.select.mockReset();
  bridge.select.mockImplementation(async (sql: string, values: SQLInputValue[]) => {
    const statement = db.prepare(sql);
    return values.length ? statement.all(bindings(values)) : statement.all();
  });
  bridge.execute.mockReset();
  bridge.execute.mockImplementation(async (sql: string, values: SQLInputValue[]) => db.prepare(sql).run(bindings(values)));
});

afterEach(() => {
  bridge.db?.close();
  bridge.db = null;
});

describe('агрегация в SQLite', () => {
  it('возвращает пустые счётчики для пустой базы', async () => {
    await expect(countUnread({ absent: 42 })).resolves.toEqual({});
    await expect(listLastMessages()).resolves.toEqual(new Map());
    await expect(mediaCacheSize()).resolves.toEqual({ bytes: 0, files: 0 });
  });

  it('считает только входящие после отметки и принимает более тысячи меток в одном параметре', async () => {
    bridge.db!.exec(`
      INSERT INTO dm_messages (id, peer_user_id, dir, kind, ts) VALUES
        ('old', 'alice', 'in', 'text', 8),
        ('at-mark', 'alice', 'in', 'text', 9),
        ('after-mark', 'alice', 'in', 'text', 10),
        ('outgoing', 'alice', 'out', 'text', 11),
        ('no-mark-zero', 'bob', 'in', 'text', 0),
        ('no-mark-positive', 'bob', 'in', 'text', 1),
        ('negative', 'eve', 'in', 'text', -1),
        ('fractional', 'peer".[]', 'in', 'text', 1.5),
        ('read', 'read-peer', 'in', 'text', 3);
    `);
    await expect(countUnread({})).resolves.toEqual({ alice: 3, bob: 1, 'peer".[]': 1, 'read-peer': 1 });

    const marks: Record<string, number> = Object.fromEntries(
      Array.from({ length: 1_100 }, (_, index) => [`absent-${index}`, index]),
    );
    Object.assign(marks, { alice: 9, eve: -2, 'peer".[]': 1.25, 'read-peer': 3 });
    await expect(countUnread(marks)).resolves.toEqual({ alice: 1, bob: 1, eve: 1, 'peer".[]': 1 });
    expect(bridge.select.mock.lastCall?.[1]).toEqual([JSON.stringify(marks)]);
  });

  it('выбирает первое сообщение при равных ts и сохраняет порядок диалогов', async () => {
    bridge.db!.exec(`
      INSERT INTO dm_messages (id, peer_user_id, dir, kind, ts, image_path) VALUES
        ('old-alice', 'alice', 'out', 'text', 4, NULL),
        ('latest-bob', 'bob', 'out', 'text', 10, NULL),
        ('z-first', 'alice', 'in', 'image', 10, 'photos/first.jpg'),
        ('a-second', 'alice', 'out', 'text', 10, NULL),
        ('old-bob', 'bob', 'in', 'text', 5, NULL);
    `);
    const messages = await listAllDmMessages();
    const last = await listLastMessages();
    expect([...last]).toEqual([
      ['bob', messages.find(({ id }) => id === 'latest-bob')],
      ['alice', messages.find(({ id }) => id === 'z-first')],
    ]);
    expect(await bridge.select.mock.results.at(-1)?.value).toHaveLength(2);
  });

  it('обновляет длительность без чтения и отдельно учитывает режимы по локальным дням', async () => {
    const evening = new Date(2026, 11, 13, 23, 59, 0).getTime();
    const morning = new Date(2026, 11, 14, 0, 0, 0).getTime();
    const peerUserId = 'peer';
    const rawModes = (day: string) => bridge.db!.prepare(
      'SELECT modes_json FROM peer_stats WHERE peer_user_id = ? AND day = ?',
    ).get(peerUserId, day)?.modes_json;

    await expect(addPeerTime({ peerUserId, at: evening, mode: 'site', secondsTotal: 10 })).resolves.toBe(true);
    expect(bridge.select).toHaveBeenCalledTimes(0);
    expect(rawModes('2026-12-13')).toBe('{}');

    await expect(addPeerTime({ peerUserId, at: evening + 1, mode: 'site', newSession: true,
      secondsTotal: 10, secondsVoice: 3, secondsWatch: 4 })).resolves.toBe(true);
    await expect(addPeerTime({ peerUserId, at: evening + 2, mode: 'stream', newSession: true,
      secondsTotal: 20, secondsVoice: 2, secondsWatch: 7 })).resolves.toBe(true);
    expect(bridge.select).toHaveBeenCalledTimes(2);

    const modesJson = '{ "site": 1, "stream": 1 }';
    bridge.db!.prepare('UPDATE peer_stats SET modes_json = ? WHERE peer_user_id = ?').run(modesJson, peerUserId);
    await expect(addPeerTime({ peerUserId, at: evening, mode: 'local', newSession: false,
      secondsTotal: 1.6, secondsVoice: -1, secondsWatch: 2.5 })).resolves.toBe(true);
    await expect(addPeerTime({ peerUserId, at: morning, mode: 'local', secondsTotal: 6 })).resolves.toBe(true);
    expect(bridge.select).toHaveBeenCalledTimes(2);
    expect(bridge.execute).toHaveBeenCalledTimes(5);
    expect(rawModes('2026-12-13')).toBe(modesJson);
    expect(rawModes('2026-12-14')).toBe('{}');

    await expect(addPeerTime({ peerUserId, at: evening + 1, mode: 'site', newSession: true,
      secondsTotal: 0 })).resolves.toBe(true);

    await expect(listPeerStats()).resolves.toEqual([
      { peerUserId, day: '2026-12-14', sessions: 0, secondsTotal: 6, secondsVoice: 0,
        secondsWatch: 0, modes: {}, lastMeetAt: morning },
      { peerUserId, day: '2026-12-13', sessions: 3, secondsTotal: 42, secondsVoice: 5,
        secondsWatch: 14, modes: { site: 2, stream: 1 }, lastMeetAt: evening + 2 },
    ]);
  });

  it('передаёт по IPC только итоговые строки и сохраняет результаты на большой истории', async () => {
    const db = bridge.db!;
    db.exec(`
      WITH RECURSIVE ids(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM ids WHERE n < 60000)
      INSERT INTO dm_messages (id, peer_user_id, dir, kind, body, ts)
      SELECT 'dm-' || n, 'peer-' || (n % 100),
        CASE WHEN n % 3 = 0 THEN 'out' ELSE 'in' END,
        'text', 'History message ' || n, (n - 1) / 200 FROM ids;

      WITH RECURSIVE ids(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM ids WHERE n < 2000)
      INSERT INTO media_cache (hash, path, size, last_used_at)
      SELECT 'hash-' || n, 'cache/' || n, 32768 + n, n FROM ids;
    `);

    const marks = Object.fromEntries(Array.from({ length: 90 }, (_, index) => [`peer-${index}`, 295 + index % 2]));
    const incoming = db.prepare("SELECT peer_user_id, ts FROM dm_messages WHERE dir = 'in'").all() as
      { peer_user_id: string; ts: number }[];
    const oldUnread: Record<string, number> = {};
    for (const row of incoming) {
      if (row.ts > (marks[row.peer_user_id] ?? 0)) {
        oldUnread[row.peer_user_id] = (oldUnread[row.peer_user_id] ?? 0) + 1;
      }
    }
    await expect(countUnread(marks)).resolves.toEqual(oldUnread);
    expect(incoming).toHaveLength(40_000);
    expect(await bridge.select.mock.results.at(-1)?.value).toHaveLength(100);

    const latestRows = db.prepare(`SELECT peer_user_id, id FROM dm_messages AS m
      WHERE ts = (SELECT MAX(ts) FROM dm_messages WHERE peer_user_id = m.peer_user_id)`).all() as
        { peer_user_id: string; id: string }[];
    const oldLast = new Map<string, string>();
    for (const row of latestRows) {
      if (!oldLast.has(row.peer_user_id)) oldLast.set(row.peer_user_id, row.id);
    }
    const last = await listLastMessages();
    expect([...last].map(([peer, message]) => [peer, message.id])).toEqual([...oldLast]);
    expect(latestRows).toHaveLength(200);
    expect(await bridge.select.mock.results.at(-1)?.value).toHaveLength(100);

    const media = db.prepare('SELECT size FROM media_cache').all() as { size: number }[];
    await expect(mediaCacheSize()).resolves.toEqual({
      bytes: media.reduce((sum, row) => sum + row.size, 0),
      files: media.length,
    });
    expect(media).toHaveLength(2_000);
    expect(await bridge.select.mock.results.at(-1)?.value).toHaveLength(1);
  });
});
