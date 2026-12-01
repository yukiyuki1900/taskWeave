import type { RuntimeSession, RuntimeEffect, RuntimeObservation } from '@taskweave/contracts';
import type { ContentSnapshot, InputBaseline, ArtifactDelivery, ArtifactApproval } from '@taskweave/contracts';
import type { ExecutionRecord, ExecutionTarget, PlatformTask, RuntimeCommand, RuntimeEvent, WorkerOwnership, WorkflowRef } from '@taskweave/contracts';

export interface WorkflowNodeHead extends WorkflowRef { spaceId: string; revision: number }
export type CommandStatus = 'pending' | 'claimed' | 'completed' | 'rejected' | 'unknown';
export interface CommandReceipt { status: 'completed' | 'rejected' | 'unknown'; code: string }
export interface QueuedCommand {
  command: RuntimeCommand;
  admittedRevision: number;
  status: CommandStatus;
  claimRevision: number;
  claimedBy?: string;
  receipt?: CommandReceipt;
}
export interface CommandClaim { spaceId: string; commandId: string; workerId: string; claimRevision: number }
type EventWithoutSequence<T> = T extends RuntimeEvent ? Omit<T, 'seq'> : never;
export type RuntimeEventDraft = EventWithoutSequence<RuntimeEvent>;
export type ApplyEventResult = 'applied' | 'duplicate' | 'gap' | 'stale_execution' | 'stale_worker' | 'invalid_state';

/** Internal, space-scoped persistence. The calling service authenticates and authorizes access. */
export interface PlatformReader {
  executionCommands(spaceId: string, executionId: string): QueuedCommand[];
  getRuntimeSession(spaceId: string, executionId: string): RuntimeSession | null;
  runtimeEffects(spaceId: string, executionId: string): RuntimeEffect[];
  runtimeObservations(spaceId: string, executionId: string, after?: number, limit?: number): RuntimeObservation[];
  ownedExecutions(workerId: string, limit?: number, after?: Pick<ExecutionTarget, 'spaceId' | 'executionId'>): ExecutionRecord[];
  getSnapshot(spaceId: string, snapshotId: string): ContentSnapshot | null;
  getBaseline(spaceId: string, executionId: string): InputBaseline | null;
  getDelivery(spaceId: string, deliveryId: string): ArtifactDelivery | null;
  getApproval(spaceId: string, approvalId: string): ArtifactApproval | null;
  getTask(spaceId: string, taskId: string): PlatformTask | null;
  getExecution(spaceId: string, executionId: string): ExecutionRecord | null;
  getNodeHead(spaceId: string, runId: string, nodeId: string): WorkflowNodeHead | null;
  getCommand(spaceId: string, commandId: string): QueuedCommand | null;
  pendingEvents(spaceId: string, executionId: string, limit?: number): RuntimeEvent[];
  appliedEvents(spaceId: string, executionId: string, after?: number, limit?: number): RuntimeEvent[];
}

/** All operations share one short transaction. Never perform model, file or network work here. */
export interface PlatformTransaction extends PlatformReader {
  openRuntimeSession(target: ExecutionTarget, ownership: WorkerOwnership, startCommandId: string): RuntimeSession;
  saveRuntimeSession(session: RuntimeSession, ownership: WorkerOwnership, expectedRevision: number, observation?: RuntimeObservation): void;
  beginRuntimeEffect(target: ExecutionTarget, ownership: WorkerOwnership, effect: RuntimeEffect): RuntimeEffect;
  finishRuntimeEffect(target: ExecutionTarget, ownership: WorkerOwnership, key: string, inputDigest: string, result: unknown): RuntimeEffect;
  /** Internal metadata admission: caller verifies and durably publishes file bytes first. */
  registerSnapshot(snapshot: ContentSnapshot): void;
  bindBaseline(baseline: InputBaseline, expectedRevision: number): void;
  publishDelivery(delivery: ArtifactDelivery, ownership: WorkerOwnership, expectedRevision: number): void;
  confirmDelivery(approval: ArtifactApproval, expectedTaskRevision: number, expectedExecutionRevision: number): void;
  createTask(task: PlatformTask): void;
  replaceTask(task: PlatformTask, expectedRevision: number): void;
  setNodeHead(head: WorkflowNodeHead, expectedRevision: number | null): void;
  createExecution(execution: ExecutionRecord, expectedTaskRevision: number): void;
  enqueueCommand(command: RuntimeCommand): QueuedCommand;
  claimNext(workerId: string, types?: RuntimeCommand['type'][], target?: Pick<ExecutionTarget, 'spaceId' | 'executionId'>): QueuedCommand | null;
  finishCommand(claim: CommandClaim, receipt: CommandReceipt): QueuedCommand;
  /** Recovery only, after the host confirms the old executor stopped and reconciles its inbox. */
  markExecutionUnknown(target: ExecutionTarget, ownership: WorkerOwnership, expectedRevision: number): void;
  /** Assigns producer seq and persists the event together; retries reuse the same eventId/content. */
  appendEvent(event: RuntimeEventDraft): RuntimeEvent;
  applyEvent(spaceId: string, eventId: string): ApplyEventResult;
}

export interface PlatformStore extends PlatformReader {
  transaction<T>(action: (transaction: PlatformTransaction) => T): T;
  close(): void;
}
