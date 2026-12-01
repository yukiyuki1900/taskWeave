import type { Artifact } from '../artifact.ts';
import type { ArtifactRevision, ExecutionTarget, PinnedReference } from './domain.ts';

/** Paths are portable relative file names; hashes cover bytes, not host paths. */
export interface ContentSnapshot {
  spaceId: string;
  id: string;
  sha256: string;
  files: Artifact[];
}
export interface InputBaseline extends ExecutionTarget {
  id: string;
  snapshotId: string;
  sourceSnapshotId: string;
  upstreamApprovalIds: string[];
  context: PinnedReference[];
  createdAt: string;
}
export interface FileChange {
  path: string;
  kind: 'added' | 'modified' | 'deleted';
  before?: string;
  after?: string;
}
export interface ArtifactDelivery extends ExecutionTarget {
  id: string;
  baselineId: string;
  snapshotId: string;
  artifacts: ArtifactRevision[];
  changes: FileChange[];
  createdAt: string;
}
/** An immutable confirmation of exact delivery bytes; not task/workflow approval. */
export interface ArtifactApproval extends ExecutionTarget {
  id: string;
  deliveryId: string;
  decidedBy: string;
  createdAt: string;
}
