//! Миграции SQLite для `@tauri-apps/plugin-sql`.
//!
//! Схема соответствует `src/db/migrations.ts` и §5 плана. Миграции живут в
//! Rust, чтобы применяться один раз при `Database.load()` на любом устройстве.
//! Этап 2 создал profile/keys/settings/recent_rooms, этап 3 добавляет room_chat
//! (история чата комнаты — только по желанию пользователя), этап 6 — blocklist
//! (локальный бан-лист хоста) и режим `stream` в recent_rooms. Этап 7 добавляет
//! друзей, личные сообщения, outbox, сессии/статистику, аватары и файловый
//! кэш фото (LRU 200 МБ).

use tauri_plugin_sql::{Migration, MigrationKind};

pub const DB_URL: &str = "sqlite:heliwatch.db";

pub fn migrations() -> Vec<Migration> {
    vec![
        Migration {
            version: 1,
            description: "profile, keys, settings, recent_rooms",
            sql: r#"
CREATE TABLE IF NOT EXISTS profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    user_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    name_color TEXT NOT NULL DEFAULT '#6ff0c4',
    avatar_hash TEXT,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS keys (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    public_jwk TEXT NOT NULL,
    private_jwk TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recent_rooms (
    code TEXT PRIMARY KEY,
    mode TEXT NOT NULL CHECK (mode IN ('site', 'local')),
    last_join_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_recent_rooms_at ON recent_rooms (last_join_at DESC);
"#,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 2,
            description: "room_chat — история чата комнаты (по желанию)",
            sql: r#"
CREATE TABLE IF NOT EXISTS room_chat (
    id TEXT PRIMARY KEY,
    room_code TEXT NOT NULL,
    ts INTEGER NOT NULL,
    from_user_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('text', 'image')),
    body TEXT NOT NULL DEFAULT '',
    image_path TEXT,
    saved INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_room_chat_room_ts ON room_chat (room_code, ts);
CREATE INDEX IF NOT EXISTS idx_room_chat_ts ON room_chat (ts);
"#,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 3,
            description: "blocklist, recent_rooms с режимом stream (этап 6)",
            sql: r#"
CREATE TABLE IF NOT EXISTS blocklist (
    user_id TEXT PRIMARY KEY,
    reason TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_blocklist_expires ON blocklist (expires_at);

CREATE TABLE recent_rooms_v3 (
    code TEXT PRIMARY KEY,
    mode TEXT NOT NULL CHECK (mode IN ('site', 'local', 'stream')),
    last_join_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO recent_rooms_v3 (code, mode, last_join_at)
    SELECT code, mode, last_join_at FROM recent_rooms;

DROP TABLE recent_rooms;

ALTER TABLE recent_rooms_v3 RENAME TO recent_rooms;

CREATE INDEX IF NOT EXISTS idx_recent_rooms_at ON recent_rooms (last_join_at DESC);
"#,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 4,
            description: "друзья, DM, outbox, сессии, статистика, аватары, кэш фото (этап 7)",
            sql: r#"
CREATE TABLE IF NOT EXISTS friends (
    user_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    name_color TEXT NOT NULL DEFAULT '#6ff0c4',
    avatar_hash TEXT,
    added_at INTEGER NOT NULL,
    last_meet_at INTEGER,
    blocked INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_friends_added ON friends (added_at DESC);

CREATE TABLE IF NOT EXISTS dm_messages (
    id TEXT PRIMARY KEY,
    peer_user_id TEXT NOT NULL,
    dir TEXT NOT NULL CHECK (dir IN ('in', 'out')),
    kind TEXT NOT NULL CHECK (kind IN ('text', 'image')),
    body TEXT NOT NULL DEFAULT '',
    image_path TEXT,
    ts INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('pending', 'sent', 'delivered')),
    sig TEXT
);

CREATE INDEX IF NOT EXISTS idx_dm_peer_ts ON dm_messages (peer_user_id, ts);
CREATE INDEX IF NOT EXISTS idx_dm_ts ON dm_messages (ts);

CREATE TABLE IF NOT EXISTS outbox (
    id TEXT PRIMARY KEY,
    to_user_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    sig TEXT,
    created_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'delivered'))
);

CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox (status, next_attempt_at);

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    room_code TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('site', 'local', 'stream')),
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    last_heartbeat INTEGER NOT NULL,
    end_reason TEXT CHECK (end_reason IN ('left', 'host-left', 'timeout', 'kick', 'banned', 'closed', 'error')),
    peers_json TEXT NOT NULL DEFAULT '[]',
    host_user_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions (started_at DESC);

CREATE TABLE IF NOT EXISTS peer_stats (
    peer_user_id TEXT NOT NULL,
    day TEXT NOT NULL,
    sessions INTEGER NOT NULL DEFAULT 0,
    seconds_total INTEGER NOT NULL DEFAULT 0,
    seconds_voice INTEGER NOT NULL DEFAULT 0,
    seconds_watch INTEGER NOT NULL DEFAULT 0,
    modes_json TEXT NOT NULL DEFAULT '{}',
    last_meet_at INTEGER NOT NULL,
    PRIMARY KEY (peer_user_id, day)
);

CREATE TABLE IF NOT EXISTS avatars (
    hash TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    size INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_avatars_used ON avatars (last_used_at);

CREATE TABLE IF NOT EXISTS media_cache (
    hash TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    size INTEGER NOT NULL,
    mime TEXT NOT NULL DEFAULT 'image/jpeg',
    w INTEGER NOT NULL DEFAULT 0,
    h INTEGER NOT NULL DEFAULT 0,
    last_used_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_media_used ON media_cache (last_used_at);
"#,
            kind: MigrationKind::Up,
        },
    ]
}

#[derive(serde::Deserialize)]
pub struct SqlStatement {
    query: String,
    values: Vec<serde_json::Value>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdentityGuard {
    public_jwk: String,
    private_jwk: String,
    user_id: String,
}

/// A single transaction owns one connection. Drop rolls back on every error,
/// including cancellation; COMMIT is the only point that publishes any writes.
async fn execute_atomic(
    pool: &sqlx::SqlitePool,
    statements: Vec<SqlStatement>,
    identity_guard: Option<IdentityGuard>,
) -> Result<Vec<u64>, String> {
    let mut tx = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|e| e.to_string())?;
    if let Some(guard) = identity_guard {
        let matches: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM keys k JOIN profile p ON p.id = k.id
             WHERE k.id = 1 AND k.public_jwk = ? AND k.private_jwk = ? AND p.user_id = ?",
        )
        .bind(guard.public_jwk)
        .bind(guard.private_jwk)
        .bind(guard.user_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
        if matches != 1 {
            return Err("Локальная идентичность изменилась во время импорта".into());
        }
    }
    let mut changed = Vec::with_capacity(statements.len());
    for statement in statements {
        let mut query = sqlx::query(&statement.query);
        for value in statement.values {
            query = match value {
                serde_json::Value::Null => query.bind(Option::<String>::None),
                serde_json::Value::String(v) => query.bind(v),
                serde_json::Value::Bool(v) => query.bind(v),
                serde_json::Value::Number(v) => {
                    if let Some(n) = v.as_i64() {
                        query.bind(n)
                    } else if let Some(n) = v.as_f64() {
                        query.bind(n)
                    } else {
                        return Err("Неподдерживаемое число SQLite".into());
                    }
                }
                _ => return Err("Значение SQLite должно быть скалярным".into()),
            };
        }
        changed.push(
            query
                .execute(&mut *tx)
                .await
                .map_err(|e| e.to_string())?
                .rows_affected(),
        );
    }
    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(changed)
}

#[tauri::command]
pub async fn db_execute_atomic(
    databases: tauri::State<'_, tauri_plugin_sql::DbInstances>,
    statements: Vec<SqlStatement>,
    identity_guard: Option<IdentityGuard>,
) -> Result<Vec<u64>, String> {
    let instances = databases.0.read().await;
    let Some(tauri_plugin_sql::DbPool::Sqlite(pool)) = instances.get(DB_URL) else {
        return Err("SQLite недоступна".into());
    };
    execute_atomic(pool, statements, identity_guard).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn statement(query: &str, values: Vec<serde_json::Value>) -> SqlStatement {
        SqlStatement {
            query: query.into(),
            values,
        }
    }

    async fn database() -> sqlx::SqlitePool {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(2)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        for migration in migrations() {
            sqlx::raw_sql(migration.sql).execute(&pool).await.unwrap();
        }
        pool
    }

    #[test]
    fn sqlite_rollback_preserves_every_table_and_delivered_outbox() {
        tauri::async_runtime::block_on(async {
            let pool = database().await;
            sqlx::raw_sql(
                "INSERT INTO settings VALUES ('original', 'true');
                INSERT INTO friends VALUES ('friend', 'name', '#fff', NULL, 1, NULL, 0);
                INSERT INTO keys VALUES (1, 'public', 'private', 1);
                INSERT INTO profile VALUES (1, 'user', 'name', '#fff', NULL, 1);
                INSERT INTO outbox VALUES ('sent', 'peer', '{}', NULL, 1, 7, 900, 'sent');
                INSERT INTO outbox VALUES ('done', 'peer', '{}', NULL, 2, 3, 800, 'delivered');",
            )
            .execute(&pool)
            .await
            .unwrap();
            let tables = ["settings", "friends", "keys", "profile", "outbox"];
            let mut before = Vec::new();
            for table in tables {
                let rows: Vec<String> = sqlx::query_scalar(&format!("SELECT json_object('row', json_array({})) FROM {} ORDER BY 1", match table {
                    "settings" => "key, value_json", "friends" => "user_id, display_name, name_color, avatar_hash, added_at, last_meet_at, blocked",
                    "keys" => "id, public_jwk, private_jwk, created_at", "profile" => "id, user_id, display_name, name_color, avatar_hash, created_at",
                    _ => "id, to_user_id, payload_json, sig, created_at, attempts, next_attempt_at, status",
                }, table)).fetch_all(&pool).await.unwrap();
                before.push(rows);
            }
            let mut batch: Vec<SqlStatement> = tables
                .iter()
                .map(|t| statement(&format!("DELETE FROM {t}"), vec![]))
                .collect();
            batch.push(statement(
                "INSERT INTO settings VALUES (?, ?)",
                vec![json!("new"), json!("123")],
            ));
            // A real SQLite trigger fails late, after deletes and a successful insert.
            sqlx::raw_sql("CREATE TRIGGER fail_restore BEFORE INSERT ON profile BEGIN SELECT RAISE(ABORT, 'injected disk write failure'); END;")
                .execute(&pool).await.unwrap();
            batch.push(statement(
                "INSERT INTO profile VALUES (1, 'new', 'new', '#fff', NULL, 2)",
                vec![],
            ));
            assert!(execute_atomic(&pool, batch, None)
                .await
                .unwrap_err()
                .contains("injected"));
            for (i, table) in tables.iter().enumerate() {
                let columns = match *table {
                    "settings" => "key, value_json", "friends" => "user_id, display_name, name_color, avatar_hash, added_at, last_meet_at, blocked",
                    "keys" => "id, public_jwk, private_jwk, created_at", "profile" => "id, user_id, display_name, name_color, avatar_hash, created_at",
                    _ => "id, to_user_id, payload_json, sig, created_at, attempts, next_attempt_at, status",
                };
                let rows: Vec<String> = sqlx::query_scalar(&format!(
                    "SELECT json_object('row', json_array({columns})) FROM {table} ORDER BY 1"
                ))
                .fetch_all(&pool)
                .await
                .unwrap();
                assert_eq!(rows, before[i], "{table} changed on failed restore");
            }
        });
    }

    #[test]
    fn sqlite_identity_guard_rejects_before_writes() {
        tauri::async_runtime::block_on(async {
            let pool = database().await;
            sqlx::query("INSERT INTO settings VALUES ('keep', '1')")
                .execute(&pool)
                .await
                .unwrap();
            let result = execute_atomic(
                &pool,
                vec![statement("DELETE FROM settings", vec![])],
                Some(IdentityGuard {
                    public_jwk: "stale".into(),
                    private_jwk: "stale".into(),
                    user_id: "stale".into(),
                }),
            )
            .await;
            assert!(result.is_err());
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM settings")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(count, 1);
        });
    }

    #[test]
    fn sqlite_commit_failure_rolls_back_writes() {
        tauri::async_runtime::block_on(async {
            let pool = database().await;
            sqlx::raw_sql("CREATE TABLE parent (id INTEGER PRIMARY KEY);
                CREATE TABLE child (parent_id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);")
                .execute(&pool).await.unwrap();
            let result = execute_atomic(
                &pool,
                vec![
                    statement(
                        "INSERT INTO settings VALUES ('must-rollback', 'true')",
                        vec![],
                    ),
                    statement("INSERT INTO child VALUES (99)", vec![]),
                ],
                None,
            )
            .await;
            assert!(result.unwrap_err().contains("FOREIGN KEY"));
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM settings")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(count, 0);
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM child")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(count, 0);
        });
    }

    #[test]
    fn sqlite_success_commits_and_reports_changes() {
        tauri::async_runtime::block_on(async {
            let pool = database().await;
            let changed = execute_atomic(
                &pool,
                vec![
                    statement(
                        "INSERT INTO settings VALUES (?, ?)",
                        vec![json!("new"), json!("42")],
                    ),
                    statement(
                        "INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO NOTHING",
                        vec![json!("new"), json!("43")],
                    ),
                ],
                None,
            )
            .await
            .unwrap();
            assert_eq!(changed, vec![1, 0]);
            let value: String =
                sqlx::query_scalar("SELECT value_json FROM settings WHERE key = 'new'")
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            assert_eq!(value, "42");
        });
    }
}
