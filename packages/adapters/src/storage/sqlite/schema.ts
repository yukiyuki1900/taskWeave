import { sha256, TaskWeaveError } from '@taskweave/core';
import type { SqliteDatabase } from './driver.ts';

const APPLICATION_ID = 0x54575636;
const initialSchema = `
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, checksum TEXT NOT NULL) STRICT;
CREATE TABLE tasks (
  space_id TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision >= 0),
  current_execution_id TEXT, data TEXT NOT NULL CHECK(json_valid(data)), PRIMARY KEY(space_id,id)
) STRICT;
CREATE TABLE workflow_node_heads (
  space_id TEXT NOT NULL, run_id TEXT NOT NULL, node_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision >= 0),
  PRIMARY KEY(space_id,run_id,node_id)
) STRICT;
CREATE TABLE executions (
  space_id TEXT NOT NULL, id TEXT NOT NULL, task_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision >= 0), produced_seq INTEGER NOT NULL DEFAULT 0 CHECK(produced_seq >= 0),
  data TEXT NOT NULL CHECK(json_valid(data)), PRIMARY KEY(space_id,id), UNIQUE(space_id,id,task_id),
  FOREIGN KEY(space_id,task_id) REFERENCES tasks(space_id,id)
) STRICT;
CREATE TABLE commands (
  queue_id INTEGER PRIMARY KEY AUTOINCREMENT, space_id TEXT NOT NULL, command_id TEXT NOT NULL,
  execution_id TEXT NOT NULL, task_id TEXT NOT NULL, type TEXT NOT NULL,
  intent_key TEXT NOT NULL, content TEXT NOT NULL CHECK(json_valid(content)), digest TEXT NOT NULL,
  admitted_revision INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','claimed','completed','rejected','unknown')),
  claim_revision INTEGER NOT NULL DEFAULT 0, claimed_by TEXT,
  receipt TEXT CHECK(receipt IS NULL OR json_valid(receipt)),
  UNIQUE(space_id,command_id), UNIQUE(space_id,execution_id,type,intent_key),
  FOREIGN KEY(space_id,execution_id,task_id) REFERENCES executions(space_id,id,task_id)
) STRICT;
CREATE INDEX commands_pending ON commands(status,queue_id);
CREATE TABLE runtime_event_inbox (
  space_id TEXT NOT NULL, event_id TEXT NOT NULL, execution_id TEXT NOT NULL, task_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK(seq > 0), content TEXT NOT NULL CHECK(json_valid(content)), digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','applied','rejected')), rejection TEXT,
  PRIMARY KEY(space_id,event_id), UNIQUE(space_id,execution_id,seq),
  FOREIGN KEY(space_id,execution_id,task_id) REFERENCES executions(space_id,id,task_id)
) STRICT;
CREATE INDEX inbox_pending ON runtime_event_inbox(space_id,execution_id,status,seq);
CREATE TABLE events (
  space_id TEXT NOT NULL, execution_id TEXT NOT NULL, seq INTEGER NOT NULL,
  event_id TEXT NOT NULL, content TEXT NOT NULL CHECK(json_valid(content)), digest TEXT NOT NULL,
  PRIMARY KEY(space_id,execution_id,seq), UNIQUE(space_id,event_id),
  FOREIGN KEY(space_id,event_id) REFERENCES runtime_event_inbox(space_id,event_id)
) STRICT;
`;

const artifactSchema = `
CREATE TABLE content_snapshots (
  space_id TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)),
  PRIMARY KEY(space_id,id)
) STRICT;
CREATE TABLE input_baselines (
  space_id TEXT NOT NULL, id TEXT NOT NULL, execution_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL, source_snapshot_id TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)),
  PRIMARY KEY(space_id,id), UNIQUE(space_id,execution_id), UNIQUE(space_id,id,execution_id),
  FOREIGN KEY(space_id,execution_id) REFERENCES executions(space_id,id),
  FOREIGN KEY(space_id,snapshot_id) REFERENCES content_snapshots(space_id,id),
  FOREIGN KEY(space_id,source_snapshot_id) REFERENCES content_snapshots(space_id,id)
) STRICT;
CREATE TABLE artifact_deliveries (
  space_id TEXT NOT NULL, id TEXT NOT NULL, execution_id TEXT NOT NULL,
  baseline_id TEXT NOT NULL, snapshot_id TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)),
  PRIMARY KEY(space_id,id), UNIQUE(space_id,execution_id),
  FOREIGN KEY(space_id,execution_id) REFERENCES executions(space_id,id),
  FOREIGN KEY(space_id,baseline_id,execution_id) REFERENCES input_baselines(space_id,id,execution_id),
  FOREIGN KEY(space_id,snapshot_id) REFERENCES content_snapshots(space_id,id)
) STRICT;
CREATE TABLE artifact_approvals (
  space_id TEXT NOT NULL, id TEXT NOT NULL, delivery_id TEXT NOT NULL,
  data TEXT NOT NULL CHECK(json_valid(data)), PRIMARY KEY(space_id,id), UNIQUE(space_id,delivery_id),
  FOREIGN KEY(space_id,delivery_id) REFERENCES artifact_deliveries(space_id,id)
) STRICT;
`;
const runtimeSchema = `
CREATE TABLE runtime_sessions (
  space_id TEXT NOT NULL, execution_id TEXT NOT NULL, revision INTEGER NOT NULL,
  data TEXT NOT NULL CHECK(json_valid(data)), PRIMARY KEY(space_id,execution_id),
  FOREIGN KEY(space_id,execution_id) REFERENCES executions(space_id,id)
) STRICT;
CREATE TABLE runtime_effects (
  space_id TEXT NOT NULL, execution_id TEXT NOT NULL, key TEXT NOT NULL,
  data TEXT NOT NULL CHECK(json_valid(data)), PRIMARY KEY(space_id,execution_id,key),
  FOREIGN KEY(space_id,execution_id) REFERENCES runtime_sessions(space_id,execution_id)
) STRICT;
CREATE TABLE runtime_observations (
  space_id TEXT NOT NULL, execution_id TEXT NOT NULL, seq INTEGER NOT NULL,
  data TEXT NOT NULL CHECK(json_valid(data)), PRIMARY KEY(space_id,execution_id,seq),
  FOREIGN KEY(space_id,execution_id) REFERENCES runtime_sessions(space_id,execution_id)
) STRICT;
`;
const migrations = [initialSchema, artifactSchema, runtimeSchema];

/** Append-only migrations: v1 checksum is unchanged; upgrades are one short transaction. */
export function migrate(database: SqliteDatabase): void {
  database.exec('BEGIN IMMEDIATE');
  try {
    const version = Number(database.prepare('PRAGMA user_version').get()!.user_version);
    const application = Number(database.prepare('PRAGMA application_id').get()!.application_id);
    if (!Number.isInteger(version) || version < 0 || version > migrations.length || (application !== 0 && application !== APPLICATION_ID)) {
      throw new TaskWeaveError('SQLITE_SCHEMA_MISMATCH', '数据库版本或归属不受当前适配器支持');
    }
    if (version === 0) {
      if (database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'").get()) {
        throw new TaskWeaveError('SQLITE_SCHEMA_MISMATCH', '拒绝在非空的未知数据库中初始化平台表');
      }
    } else {
      if (application !== APPLICATION_ID || !database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get()) {
        throw new TaskWeaveError('SQLITE_SCHEMA_MISMATCH', '数据库迁移记录与当前适配器不一致');
      }
      const records = database.prepare('SELECT version,checksum FROM schema_migrations ORDER BY version').all();
      if (records.length !== version || records.some((row, index) => Number(row.version) !== index + 1 || row.checksum !== sha256(migrations[index]))) {
        throw new TaskWeaveError('SQLITE_SCHEMA_MISMATCH', '数据库迁移记录与当前适配器不一致');
      }
    }
    for (let index = version; index < migrations.length; index++) {
      database.exec(migrations[index]);
      database.prepare('INSERT INTO schema_migrations VALUES (?,?)').run(index + 1, sha256(migrations[index]));
    }
    database.exec(`PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=${migrations.length}`);
    database.exec('COMMIT');
  } catch (error) { database.exec('ROLLBACK'); throw error; }
}
