import type { ArtifactApproval, ArtifactDelivery, ContentSnapshot, ExecutionTarget, InputBaseline, PinnedReference, WorkerOwnership } from '@taskweave/contracts';
import type { ArtifactFiles } from '../ports/artifact-files.ts';
import type { PlatformStore } from '../ports/platform-store.ts';
import { artifactFailure, artifactId, artifactPath, makeSnapshot, snapshotChanges } from './snapshot.ts';
import { sha256 } from '../hash.ts';

/** Trusted host service: authorization is performed by its caller. Never invoke from a DB transaction. */
export class ArtifactService {
  constructor(private readonly store: PlatformStore, private readonly files: ArtifactFiles) {}

  async captureSource(spaceId: string, directory: string): Promise<ContentSnapshot> {
    const snapshot = await this.files.capture(spaceId, directory);
    this.store.transaction(tx => tx.registerSnapshot(snapshot));
    return snapshot;
  }

  async readArtifact(spaceId: string, deliveryId: string, filePath: string): Promise<Uint8Array> {
    artifactPath(filePath);
    const delivery = this.store.getDelivery(spaceId, deliveryId);
    const artifact = delivery?.artifacts.find(file => file.path === filePath);
    const snapshot = delivery && this.store.getSnapshot(spaceId, delivery.snapshotId);
    if (!artifact || !snapshot) artifactFailure('ARTIFACT_NOT_FOUND');
    await this.files.verify(snapshot);
    return this.files.read(spaceId, artifact.blobId);
  }

  async prepareAttempt(input: {
    target: ExecutionTarget; baselineId: string; sourceSnapshotId: string;
    upstreamApprovalIds?: string[]; context?: PinnedReference[]; expectedRevision: number;
  }): Promise<{ baseline: InputBaseline; directory: string }> {
    artifactId(input.baselineId);
    const source = this.store.getSnapshot(input.target.spaceId, input.sourceSnapshotId);
    if (!source) artifactFailure('SNAPSHOT_NOT_FOUND');
    await this.files.verify(source);
    const files = new Map(source.files.map(file => [file.path, file]));
    for (const approvalId of input.upstreamApprovalIds ?? []) {
      const approval = this.store.getApproval(input.target.spaceId, approvalId);
      const delivery = approval && this.store.getDelivery(input.target.spaceId, approval.deliveryId);
      const snapshot = delivery && this.store.getSnapshot(input.target.spaceId, delivery.snapshotId);
      if (!delivery || !snapshot) artifactFailure('APPROVED_DELIVERY_NOT_FOUND');
      await this.files.verify(snapshot);
      // Only explicitly delivered files become upstream inputs, not the producer's whole workspace.
      for (const artifact of delivery.artifacts) {
        const old = files.get(artifact.path);
        if (old && (old.sha256 !== artifact.sha256 || old.bytes !== artifact.bytes)) artifactFailure('BASELINE_PATH_CONFLICT');
        files.set(artifact.path, { path: artifact.path, sha256: artifact.sha256, bytes: artifact.bytes });
      }
    }
    const snapshot = makeSnapshot(input.target.spaceId, [...files.values()]);
    await this.files.saveSnapshot(snapshot);
    const baseline: InputBaseline = { ...input.target, id: input.baselineId, snapshotId: snapshot.id, sourceSnapshotId: input.sourceSnapshotId,
      upstreamApprovalIds: [...(input.upstreamApprovalIds ?? [])], context: structuredClone(input.context ?? []), createdAt: this.store.getBaseline(input.target.spaceId, input.target.executionId)?.createdAt ?? new Date().toISOString() };
    if (this.store.getBaseline(input.target.spaceId, input.target.executionId)) {
      this.store.transaction(tx => tx.bindBaseline(baseline, input.expectedRevision));
      return { baseline, directory: await this.files.verifyAttempt(input.target, baseline.snapshotId) };
    }
    // A failed DB CAS may leave an unreferenced directory; it can never be admitted as a new baseline.
    const directory = await this.files.materialize(input.target, snapshot);
    this.store.transaction(tx => { tx.registerSnapshot(snapshot); tx.bindBaseline(baseline, input.expectedRevision); });
    return { baseline, directory };
  }

  async publish(input: {
    target: ExecutionTarget; deliveryId: string; paths: string[]; ownership: WorkerOwnership; expectedRevision: number;
  }): Promise<ArtifactDelivery> {
    artifactId(input.deliveryId);
    if (!Array.isArray(input.paths) || !input.paths.length || input.paths.length > 512 || new Set(input.paths).size !== input.paths.length) artifactFailure('INVALID_DELIVERY_PATHS');
    input.paths.forEach(artifactPath);
    const baseline = this.store.getBaseline(input.target.spaceId, input.target.executionId);
    const before = baseline && this.store.getSnapshot(input.target.spaceId, baseline.snapshotId);
    if (!baseline || !before) artifactFailure('BASELINE_NOT_FOUND');
    const directory = await this.files.verifyAttempt(input.target, baseline.snapshotId);
    await this.files.verify(before);
    const snapshot = await this.files.capture(input.target.spaceId, directory);
    const createdAt = this.store.getDelivery(input.target.spaceId, input.deliveryId)?.createdAt ?? new Date().toISOString();
    const artifacts = [...input.paths].sort().map(filePath => {
      const file = snapshot.files.find(file => file.path === filePath);
      if (!file) artifactFailure('ARTIFACT_NOT_FOUND');
      return { ...input.target, ...file, id: sha256(JSON.stringify([input.deliveryId, file.path])), artifactId: sha256(JSON.stringify([input.target.taskId, file.path])),
        version: input.deliveryId, blobId: file.sha256, createdAt };
    });
    const delivery: ArtifactDelivery = { ...input.target, id: input.deliveryId, baselineId: baseline.id,
      snapshotId: snapshot.id, artifacts, changes: snapshotChanges(before, snapshot), createdAt };
    this.store.transaction(tx => { tx.registerSnapshot(snapshot); tx.publishDelivery(delivery, input.ownership, input.expectedRevision); });
    return delivery;
  }

  async confirm(input: {
    target: ExecutionTarget; approvalId: string; deliveryId: string; decidedBy: string;
    expectedTaskRevision: number; expectedExecutionRevision: number;
  }): Promise<ArtifactApproval> {
    const delivery = this.store.getDelivery(input.target.spaceId, input.deliveryId);
    const snapshot = delivery && this.store.getSnapshot(input.target.spaceId, delivery.snapshotId);
    if (!snapshot) artifactFailure('DELIVERY_NOT_FOUND');
    await this.files.verify(snapshot);
    const approval: ArtifactApproval = { ...input.target, id: input.approvalId, deliveryId: input.deliveryId,
      decidedBy: input.decidedBy, createdAt: this.store.getApproval(input.target.spaceId, input.approvalId)?.createdAt ?? new Date().toISOString() };
    this.store.transaction(tx => tx.confirmDelivery(approval, input.expectedTaskRevision, input.expectedExecutionRevision));
    return approval;
  }
}
