import type { RuntimeSession, RuntimeEffect, RuntimeObservation } from '@taskweave/contracts';
import type { ContentSnapshot, InputBaseline, ArtifactDelivery, ArtifactApproval, ExecutionRecord, ExecutionTarget, PlatformTask, RuntimeEvent } from '@taskweave/contracts';
import type { PlatformReader, QueuedCommand, WorkflowNodeHead } from '@taskweave/core/ports';
import type { Row, SqliteDatabase } from './driver.ts';
import { fail, identifier, revision } from './values.ts';

export function queued(row: Row): QueuedCommand {
  return {
    command: JSON.parse(String(row.content)), admittedRevision: Number(row.admitted_revision),
    status: row.status as QueuedCommand['status'], claimRevision: Number(row.claim_revision),
    ...(row.claimed_by === null ? {} : { claimedBy: String(row.claimed_by) }),
    ...(row.receipt === null ? {} : { receipt: JSON.parse(String(row.receipt)) })
  };
}

export class SqliteReader implements PlatformReader {
  constructor(protected readonly database: SqliteDatabase, protected readonly ensureActive: () => void) {}
  protected ids(...values: string[]): void { this.ensureActive(); values.forEach(identifier); }
  protected page(limit: number): void { if (!Number.isInteger(limit) || limit < 1 || limit > 500) fail('INVALID_PAGE_LIMIT'); }
  executionCommands(spaceId: string, executionId: string): QueuedCommand[] {
    this.ids(spaceId, executionId);
    return this.database.prepare('SELECT * FROM commands WHERE space_id=? AND execution_id=? ORDER BY queue_id').all(spaceId, executionId).map(queued);
  }
  getRuntimeSession(spaceId: string, executionId: string): RuntimeSession | null {
    this.ids(spaceId, executionId);
    const row = this.database.prepare('SELECT data FROM runtime_sessions WHERE space_id=? AND execution_id=?').get(spaceId, executionId);
    return row ? JSON.parse(String(row.data)) : null;
  }
  runtimeEffects(spaceId: string, executionId: string): RuntimeEffect[] {
    this.ids(spaceId, executionId);
    return this.database.prepare('SELECT data FROM runtime_effects WHERE space_id=? AND execution_id=? ORDER BY key').all(spaceId, executionId).map(row => JSON.parse(String(row.data)));
  }
  runtimeObservations(spaceId: string, executionId: string, after = 0, limit = 100): RuntimeObservation[] {
    this.ids(spaceId, executionId); revision(after); this.page(limit);
    return this.database.prepare('SELECT data FROM runtime_observations WHERE space_id=? AND execution_id=? AND seq>? ORDER BY seq LIMIT ?').all(spaceId, executionId, after, limit).map(row => JSON.parse(String(row.data)));
  }
  ownedExecutions(workerId: string, limit = 100, after?: Pick<ExecutionTarget, 'spaceId' | 'executionId'>): ExecutionRecord[] {
    this.ids(workerId); this.page(limit);
    if (after) this.ids(after.spaceId, after.executionId);
    return this.database.prepare(`SELECT data FROM executions WHERE json_extract(data,'$.ownership.workerId')=?
      AND json_extract(data,'$.status') IN ('queued','running','waiting_input')
      ${after ? 'AND (space_id>? OR (space_id=? AND id>?))' : ''} ORDER BY space_id,id LIMIT ?`)
      .all(workerId, ...(after ? [after.spaceId, after.spaceId, after.executionId] : []), limit).map(row => JSON.parse(String(row.data)));
  }
  getSnapshot(spaceId: string, snapshotId: string): ContentSnapshot | null {
    this.ids(spaceId, snapshotId);
    const row = this.database.prepare('SELECT data FROM content_snapshots WHERE space_id=? AND id=?').get(spaceId, snapshotId);
    return row ? JSON.parse(String(row.data)) : null;
  }
  getBaseline(spaceId: string, executionId: string): InputBaseline | null {
    this.ids(spaceId, executionId);
    const row = this.database.prepare('SELECT data FROM input_baselines WHERE space_id=? AND execution_id=?').get(spaceId, executionId);
    return row ? JSON.parse(String(row.data)) : null;
  }
  getDelivery(spaceId: string, deliveryId: string): ArtifactDelivery | null {
    this.ids(spaceId, deliveryId);
    const row = this.database.prepare('SELECT data FROM artifact_deliveries WHERE space_id=? AND id=?').get(spaceId, deliveryId);
    return row ? JSON.parse(String(row.data)) : null;
  }
  getApproval(spaceId: string, approvalId: string): ArtifactApproval | null {
    this.ids(spaceId, approvalId);
    const row = this.database.prepare('SELECT data FROM artifact_approvals WHERE space_id=? AND id=?').get(spaceId, approvalId);
    return row ? JSON.parse(String(row.data)) : null;
  }
  getTask(spaceId: string, taskId: string): PlatformTask | null {
    this.ids(spaceId, taskId);
    const row = this.database.prepare('SELECT data FROM tasks WHERE space_id=? AND id=?').get(spaceId, taskId);
    return row ? JSON.parse(String(row.data)) : null;
  }
  getExecution(spaceId: string, executionId: string): ExecutionRecord | null {
    this.ids(spaceId, executionId);
    const row = this.database.prepare('SELECT data FROM executions WHERE space_id=? AND id=?').get(spaceId, executionId);
    return row ? JSON.parse(String(row.data)) : null;
  }
  getNodeHead(spaceId: string, runId: string, nodeId: string): WorkflowNodeHead | null {
    this.ids(spaceId, runId, nodeId);
    const row = this.database.prepare('SELECT attempt_id,revision FROM workflow_node_heads WHERE space_id=? AND run_id=? AND node_id=?').get(spaceId, runId, nodeId);
    return row ? { spaceId, runId, nodeId, attemptId: String(row.attempt_id), revision: Number(row.revision) } : null;
  }
  getCommand(spaceId: string, commandId: string): QueuedCommand | null {
    this.ids(spaceId, commandId);
    const row = this.database.prepare('SELECT * FROM commands WHERE space_id=? AND command_id=?').get(spaceId, commandId);
    return row ? queued(row) : null;
  }
  pendingEvents(spaceId: string, executionId: string, limit = 100): RuntimeEvent[] {
    this.ids(spaceId, executionId); this.page(limit);
    return this.database.prepare("SELECT content FROM runtime_event_inbox WHERE space_id=? AND execution_id=? AND status='pending' ORDER BY seq LIMIT ?")
      .all(spaceId, executionId, limit).map(row => JSON.parse(String(row.content)));
  }
  appliedEvents(spaceId: string, executionId: string, after = 0, limit = 100): RuntimeEvent[] {
    this.ids(spaceId, executionId); this.page(limit); revision(after);
    return this.database.prepare('SELECT content FROM events WHERE space_id=? AND execution_id=? AND seq>? ORDER BY seq LIMIT ?')
      .all(spaceId, executionId, after, limit).map(row => JSON.parse(String(row.content)));
  }
}
