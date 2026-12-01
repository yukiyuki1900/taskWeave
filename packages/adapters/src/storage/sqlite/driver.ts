import { createRequire } from 'node:module';
import { TaskWeaveError } from '@taskweave/core';

// Keep the optional SQLite entry compatible with the Node 20 type baseline of the local CLI.
// This surface is the subset of node:sqlite supported from Node 22.13 onward.
export type SqlValue = string | number | null;
export type Row = Record<string, SqlValue>;
export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...values: SqlValue[]): Row | undefined;
    all(...values: SqlValue[]): Row[];
    run(...values: SqlValue[]): { changes: number | bigint };
  };
  close(): void;
}

export function openDatabase(filename: string): SqliteDatabase {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    throw new TaskWeaveError('SQLITE_UNAVAILABLE', 'SQLite 适配需要 Node.js 22.13+；本地文件模式不受影响');
  }
  const require = createRequire(import.meta.url);
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (file: string, options: { enableForeignKeyConstraints: boolean; allowExtension: boolean }) => SqliteDatabase;
  };
  return new DatabaseSync(filename, { enableForeignKeyConstraints: true, allowExtension: false });
}
