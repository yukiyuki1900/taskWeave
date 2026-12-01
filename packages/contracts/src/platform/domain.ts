import type { TaskKind, TaskStatus } from '../task.ts';
import type { WorkflowRef } from '../workflow.ts';

/** Platform records are additive; they are not replacements for local v1 checkpoints. */
export interface PlatformUser {
  id: string;
  displayName: string;
  status: 'active' | 'disabled';
  revision: number;
}

export interface PlatformSpace {
  id: string;
  name: string;
  kind: 'personal' | 'team';
  ownerId: string;
  revision: number;
}

export type SpaceRole = 'owner' | 'admin' | 'member' | 'viewer';
export interface SpaceMembership {
  spaceId: string;
  userId: string;
  role: SpaceRole;
  status: 'active' | 'revoked';
  revision: number;
}

/** Version describes our configuration, not the provider's underlying model weights. */
export interface PinnedReference { id: string; version: string; sha256: string }
export type ResourceKind = 'repository' | 'knowledge_base' | 'skill' | 'mcp' | 'file';
export interface ResourceBinding extends PinnedReference { kind: ResourceKind }

export interface PlatformTask {
  id: string;
  spaceId: string;
  ownerId: string;
  kind: TaskKind;
  goal: string;
  acceptanceCriteria: string[];
  status: TaskStatus;
  revision: number;
  currentExecutionId?: string;
  workflow?: WorkflowRef;
}

/** Workflow runId, node attemptId and runtime executionId have separate lifetimes. */
export interface ExecutionTarget {
  spaceId: string;
  taskId: string;
  executionId: string;
  workflow?: WorkflowRef;
}

export type ExecutionStatus = 'queued' | 'running' | 'waiting_input' | 'finished' | 'failed' | 'cancelled' | 'unknown';
export interface WorkerOwnership { workerId: string; epoch: number }
export interface ExecutionRecord extends ExecutionTarget {
  requestedBy: string;
  status: ExecutionStatus;
  revision: number;
  lastEventSeq: number;
  createdAt: string;
  updatedAt: string;
  ownership?: WorkerOwnership;
  checkpoint?: PinnedReference;
  pendingInputCallId?: string;
}

/** blobId is resolved by a controlled adapter; it is never a host path or signed URL. */
export interface ArtifactRevision extends ExecutionTarget {
  id: string;
  artifactId: string;
  version: string;
  path: string;
  sha256: string;
  bytes: number;
  blobId: string;
  createdAt: string;
}
