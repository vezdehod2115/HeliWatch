/*
 * Доступ к SQLite. В браузере предпросмотра нативного плагина нет — все
 * функции возвращают пустой результат, а приложение работает на эфемерной
 * identity (см. db/repo/identity.ts).
 */

import Database from '@tauri-apps/plugin-sql';
import { invoke } from '@tauri-apps/api/core';
import { isNativeRuntime } from '../native/nativeBridge';
import { DB_URL } from './migrations';

let database: Promise<Database | null> | null = null;

export function getDb(): Promise<Database | null> {
  if (!database) {
    database = isNativeRuntime()
      ? Database.load(DB_URL).catch((error: unknown) => {
          console.error('[heliwatch] не удалось открыть SQLite', error);
          database = null;
          return null;
        })
      : Promise.resolve(null);
  }
  return database;
}

/** Строгое чтение для экспорта: отказ не превращается в пустую таблицу. */
export async function selectRowsStrict<T>(query: string, values: unknown[] = []): Promise<T[]> {
  const db = await getDb();
  if (!db) throw new Error('Не удалось открыть SQLite. Повторите экспорт бэкапа');
  try {
    return await db.select<T[]>(query, values);
  } catch {
    throw new Error('Не удалось прочитать SQLite. Бэкап не создан; повторите экспорт');
  }
}

/** SELECT: при ошибке — пустой массив и запись в консоль, UI не падает. */
export async function selectRows<T>(
  query: string,
  values: unknown[] = [],
): Promise<T[]> {
  const db = await getDb();
  if (!db) {
    return [];
  }
  try {
    return await db.select<T[]>(query, values);
  } catch (error) {
    console.error('[heliwatch] SELECT не выполнен', query, error);
    return [];
  }
}

/** INSERT/UPDATE/DELETE: true — запрос прошёл. */
export async function executeSql(
  query: string,
  values: unknown[] = [],
): Promise<boolean> {
  const db = await getDb();
  if (!db) {
    return false;
  }
  try {
    await db.execute(query, values);
    return true;
  } catch (error) {
    console.error('[heliwatch] SQL не выполнен', query, error);
    return false;
  }
}

export interface SqlStatement {
  query: string;
  values: unknown[];
}

export interface IdentityGuard {
  publicJwk: string;
  privateJwk: string;
  userId: string;
}

/** Native transaction owns a single SQLite connection; failures reject. */
export async function executeAtomic(
  statements: SqlStatement[],
  identityGuard: IdentityGuard | null = null,
): Promise<number[]> {
  if (!(await getDb())) throw new Error('SQLite недоступна');
  return invoke<number[]>('db_execute_atomic', { statements, identityGuard });
}
