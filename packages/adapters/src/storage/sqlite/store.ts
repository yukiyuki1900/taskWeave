import { lstat, mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { hasCode } from '@taskweave/core';
import type { PlatformStore, PlatformTransaction } from '@taskweave/core/ports';
import { openDatabase } from './driver.ts';
import { SqliteReader } from './reader.ts';
import { migrate } from './schema.ts';
import { SqliteTransaction } from './transaction.ts';
import { fail, storageError } from './values.ts';

/** Optional service-mode adapter. Opening it never reads or migrates local JSON/JSONL state. */
export class SqlitePlatformStore extends SqliteReader implements PlatformStore {
  private readonly lifecycle: { closed: boolean };
  private inTransaction = false;
  private constructor(database: ReturnType<typeof openDatabase>) {
    const lifecycle = { closed: false };
    super(database, () => { if (lifecycle.closed) fail('SQLITE_CLOSED'); });
    this.lifecycle = lifecycle;
  }

  static async open(directory: string, options: { busyTimeoutMs?: number } = {}): Promise<SqlitePlatformStore> {
    const timeout = options.busyTimeoutMs ?? 2_000;
    if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 5_000) fail('INVALID_BUSY_TIMEOUT');
    const root = path.resolve(directory);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink()) fail('STATE_PATH_DENIED');
    const filename = path.join(root, 'platform.sqlite');
    try { const handle = await open(filename, 'wx', 0o600); await handle.close(); }
    catch (error) { if (!hasCode(error, 'EEXIST')) throw error; }
    const fileInfo = await lstat(filename);
    if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) fail('STATE_PATH_DENIED');
    let database: ReturnType<typeof openDatabase> | undefined;
    try {
      database = openDatabase(filename);
      database.exec(`PRAGMA busy_timeout=${timeout}; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL`);
      // Verify identity/migrations before changing the journal mode of an existing database.
      migrate(database);
      const mode = database.prepare('PRAGMA journal_mode=WAL').get();
      if (String(mode?.journal_mode).toLowerCase() !== 'wal') fail('SQLITE_WAL_REQUIRED');
      return new SqlitePlatformStore(database);
    } catch (error) {
      database?.close();
      return storageError(error);
    }
  }

  transaction<T>(action: (transaction: PlatformTransaction) => T): T {
    this.ensureActive();
    if (this.inTransaction) fail('NESTED_TRANSACTION');
    if (action.constructor.name === 'AsyncFunction') fail('ASYNC_TRANSACTION_DENIED');
    let active = true;
    let poisoned = false;
    const transaction = new SqliteTransaction(this.database, () => { if (!active || this.lifecycle.closed) fail('TRANSACTION_CLOSED'); });
    const guarded = new Proxy(transaction, {
      get(target, property, receiver) {
        const value: unknown = Reflect.get(target, property, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          try { return Reflect.apply(value, target, args); }
          catch (error) { poisoned = true; throw error; }
        };
      }
    });
    try { this.database.exec('BEGIN IMMEDIATE'); }
    catch (error) { active = false; return storageError(error); }
    this.inTransaction = true;
    try {
      const result = action(guarded);
      if (result && (typeof result === 'object' || typeof result === 'function') && 'then' in result) {
        // Consume a rejected native Promise so misuse does not create an unhandled rejection.
        if (result instanceof Promise) void result.catch(() => undefined);
        fail('ASYNC_TRANSACTION_DENIED');
      }
      if (poisoned) fail('TRANSACTION_ABORTED');
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      this.database.exec('ROLLBACK');
      return storageError(error);
    } finally { active = false; this.inTransaction = false; }
  }

  close(): void {
    if (this.inTransaction) fail('TRANSACTION_ACTIVE');
    if (!this.lifecycle.closed) { this.database.close(); this.lifecycle.closed = true; }
  }
}
