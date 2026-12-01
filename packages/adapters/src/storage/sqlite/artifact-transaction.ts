import type { ArtifactApproval, ArtifactDelivery, ContentSnapshot, ExecutionRecord, ExecutionTarget, InputBaseline, WorkerOwnership } from '@taskweave/contracts';
import { digest, makeSnapshot, snapshotChanges, validateSnapshot } from '@taskweave/core';
import { SqliteReader } from './reader.ts';
import { canonical, fail, identifier, revision, sameTarget, timestamp } from './values.ts';

/** Metadata methods trust host-verified durable bytes, not client-provided host paths. */
export class SqliteArtifactTransaction extends SqliteReader {
  private requireArtifactTarget(target: ExecutionTarget, expectedRevision: number): ExecutionRecord {
    this.ids(target.spaceId, target.taskId, target.executionId); revision(expectedRevision);
    const execution = this.getExecution(target.spaceId, target.executionId);
    const task = this.getTask(target.spaceId, target.taskId);
    if (!execution || !task || !sameTarget(execution, target) || task.currentExecutionId !== target.executionId
      || canonical(task.workflow ?? null) !== canonical(target.workflow ?? null)) fail('STALE_EXECUTION');
    if (target.workflow && this.getNodeHead(target.spaceId, target.workflow.runId, target.workflow.nodeId)?.attemptId !== target.workflow.attemptId) fail('STALE_EXECUTION');
    if (execution.revision !== expectedRevision) fail('REVISION_CONFLICT');
    return execution;
  }
  private advance(execution: ExecutionRecord): void {
    const next = { ...execution, revision: execution.revision + 1, updatedAt: new Date().toISOString() };
    const changed = this.database.prepare('UPDATE executions SET revision=?,data=? WHERE space_id=? AND id=? AND revision=?')
      .run(next.revision, canonical(next), next.spaceId, next.executionId, execution.revision);
    if (Number(changed.changes) !== 1) fail('REVISION_CONFLICT');
  }
  registerSnapshot(snapshot: ContentSnapshot): void {
    this.ensureActive(); validateSnapshot(snapshot);
    const content = canonical(snapshot);
    const old = this.getSnapshot(snapshot.spaceId, snapshot.id);
    if (old) { if (canonical(old) !== content) fail('SNAPSHOT_CONTENT_CONFLICT'); return; }
    this.database.prepare('INSERT INTO content_snapshots VALUES (?,?,?)').run(snapshot.spaceId, snapshot.id, content);
  }
  bindBaseline(baseline: InputBaseline, expectedRevision: number): void {
    this.ids(baseline.id, baseline.spaceId, baseline.taskId, baseline.executionId, baseline.sourceSnapshotId, baseline.snapshotId); timestamp(baseline.createdAt);
    const content = canonical(baseline);
    const old = this.getBaseline(baseline.spaceId, baseline.executionId);
    if (old) { if (canonical(old) !== content) fail('BASELINE_CONTENT_CONFLICT'); return; }
    const execution = this.requireArtifactTarget(baseline, expectedRevision);
    if (execution.status !== 'queued' || execution.ownership
      || this.database.prepare("SELECT command_id FROM commands WHERE space_id=? AND execution_id=? AND type='execution.start'").get(baseline.spaceId, baseline.executionId)) fail('BASELINE_ALREADY_STARTED');
    if (!Array.isArray(baseline.upstreamApprovalIds) || baseline.upstreamApprovalIds.length > 30
      || new Set(baseline.upstreamApprovalIds).size !== baseline.upstreamApprovalIds.length
      || !Array.isArray(baseline.context) || baseline.context.length > 30) fail('INVALID_BASELINE');
    for (const pin of baseline.context) {
      identifier(pin.id); digest(pin.sha256);
      if (typeof pin.version !== 'string' || !pin.version.trim() || pin.version.length > 160 || pin.version.includes('\0')) fail('INVALID_BASELINE');
    }
    const source = this.getSnapshot(baseline.spaceId, baseline.sourceSnapshotId);
    const snapshot = this.getSnapshot(baseline.spaceId, baseline.snapshotId);
    if (!source || !snapshot) fail('SNAPSHOT_NOT_FOUND');
    const files = new Map(source.files.map(file => [file.path, file]));
    for (const id of baseline.upstreamApprovalIds) {
      identifier(id);
      const approval = this.getApproval(baseline.spaceId, id);
      const delivery = approval && this.getDelivery(baseline.spaceId, approval.deliveryId);
      if (!delivery || delivery.executionId === baseline.executionId) fail('APPROVED_DELIVERY_NOT_FOUND');
      for (const artifact of delivery.artifacts) {
        const previous = files.get(artifact.path);
        if (previous && (previous.sha256 !== artifact.sha256 || previous.bytes !== artifact.bytes)) fail('BASELINE_PATH_CONFLICT');
        files.set(artifact.path, { path: artifact.path, sha256: artifact.sha256, bytes: artifact.bytes });
      }
    }
    if (makeSnapshot(baseline.spaceId, [...files.values()]).id !== snapshot.id) fail('BASELINE_CONTENT_CONFLICT');
    this.database.prepare('INSERT INTO input_baselines VALUES (?,?,?,?,?,?)')
      .run(baseline.spaceId, baseline.id, baseline.executionId, baseline.snapshotId, baseline.sourceSnapshotId, content);
    this.advance(execution);
  }
  publishDelivery(delivery: ArtifactDelivery, ownership: WorkerOwnership, expectedRevision: number): void {
    this.ids(delivery.spaceId, delivery.id, delivery.executionId, delivery.taskId, delivery.baselineId, delivery.snapshotId, ownership.workerId); timestamp(delivery.createdAt);
    const content = canonical(delivery); const old = this.getDelivery(delivery.spaceId, delivery.id);
    if (old) { if (canonical(old) !== content) fail('DELIVERY_CONTENT_CONFLICT'); return; }
    const execution = this.requireArtifactTarget(delivery, expectedRevision);
    if (!execution.ownership || execution.ownership.workerId !== ownership.workerId || execution.ownership.epoch !== ownership.epoch) fail('STALE_WORKER');
    if (!['running', 'finished'].includes(execution.status) || this.pendingEvents(delivery.spaceId, delivery.executionId, 1).length) fail('INVALID_STATE');
    const baseline = this.getBaseline(delivery.spaceId, delivery.executionId);
    const before = baseline && this.getSnapshot(delivery.spaceId, baseline.snapshotId);
    const after = this.getSnapshot(delivery.spaceId, delivery.snapshotId);
    if (!baseline || baseline.id !== delivery.baselineId || !sameTarget(baseline, delivery) || !before || !after) fail('BASELINE_NOT_FOUND');
    if (canonical(snapshotChanges(before, after)) !== canonical(delivery.changes)) fail('CHANGE_MANIFEST_CONFLICT');
    if (!Array.isArray(delivery.artifacts) || !delivery.artifacts.length || delivery.artifacts.length > 512) fail('INVALID_DELIVERY_PATHS');
    const paths = new Set<string>(); const ids = new Set<string>();
    for (const artifact of delivery.artifacts) {
      identifier(artifact.id); identifier(artifact.artifactId); timestamp(artifact.createdAt);
      const file = after.files.find(item => item.path === artifact.path);
      if (!file || paths.has(file.path) || ids.has(artifact.id) || !sameTarget(artifact, delivery)
        || artifact.sha256 !== file.sha256 || artifact.bytes !== file.bytes || artifact.blobId !== file.sha256 || artifact.version !== delivery.id) fail('ARTIFACT_CONTENT_CONFLICT');
      paths.add(file.path); ids.add(artifact.id);
    }
    this.database.prepare('INSERT INTO artifact_deliveries VALUES (?,?,?,?,?,?)')
      .run(delivery.spaceId, delivery.id, delivery.executionId, delivery.baselineId, delivery.snapshotId, content);
    this.advance(execution);
  }
  confirmDelivery(approval: ArtifactApproval, expectedTaskRevision: number, expectedExecutionRevision: number): void {
    this.ids(approval.spaceId, approval.id, approval.deliveryId, approval.decidedBy); timestamp(approval.createdAt); revision(expectedTaskRevision);
    const content = canonical(approval); const old = this.getApproval(approval.spaceId, approval.id);
    if (old) { if (canonical(old) !== content) fail('APPROVAL_CONTENT_CONFLICT'); return; }
    const execution = this.requireArtifactTarget(approval, expectedExecutionRevision);
    const task = this.getTask(approval.spaceId, approval.taskId)!;
    const delivery = this.getDelivery(approval.spaceId, approval.deliveryId);
    if (!delivery || !sameTarget(delivery, approval)) fail('DELIVERY_NOT_FOUND');
    if (execution.status !== 'finished' || this.pendingEvents(approval.spaceId, approval.executionId, 1).length) fail('INVALID_STATE');
    if (task.revision !== expectedTaskRevision) fail('REVISION_CONFLICT');
    this.database.prepare('INSERT INTO artifact_approvals VALUES (?,?,?,?)').run(approval.spaceId, approval.id, approval.deliveryId, content);
    // Record a concurrent business decision without approving the task or advancing its workflow.
    const next = { ...task, revision: task.revision + 1 };
    const changed = this.database.prepare('UPDATE tasks SET revision=?,data=? WHERE space_id=? AND id=? AND revision=?')
      .run(next.revision, canonical(next), task.spaceId, task.id, task.revision);
    if (Number(changed.changes) !== 1) fail('REVISION_CONFLICT');
  }
}
