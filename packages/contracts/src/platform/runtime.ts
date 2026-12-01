import type { TaskKind } from '../task.ts';
import type { ExecutionTarget, PinnedReference, ResourceBinding, WorkerOwnership } from './domain.ts';

export const RUNTIME_PROTOCOL_VERSION = 1 as const;

/** Resolve references under the target space and verify their hashes before execution. */
export interface ExecutionSpec {
  task: { kind: TaskKind; goal: string; acceptanceCriteria: string[] };
  agent: PinnedReference;
  model: PinnedReference;
  executionConfig: PinnedReference;
  workspace: { id: string; base: PinnedReference };
  resources: ResourceBinding[];
  budget: { maxSteps: number; timeoutMs: number };
  checkpoint?: PinnedReference;
}

interface CommandEnvelope {
  protocolVersion: typeof RUNTIME_PROTOCOL_VERSION;
  commandId: string;
  target: ExecutionTarget;
  /** Execution record revision, checked atomically when admitting the command. */
  expectedRevision: number;
  createdAt: string;
}

/** Acceptance, rejection and workflow advancement belong to Server, not this protocol. */
export type RuntimeCommand = CommandEnvelope & (
  | { type: 'execution.start'; payload: ExecutionSpec }
  | { type: 'execution.cancel'; payload: { reason: string } }
  | { type: 'execution.answer'; payload: { callId: string; answer: string } }
);

interface EventEnvelope {
  protocolVersion: typeof RUNTIME_PROTOCOL_VERSION;
  eventId: string;
  target: ExecutionTarget;
  ownership: WorkerOwnership;
  /** Persisted, contiguous sequence for one execution, including ownership changes. */
  seq: number;
  createdAt: string;
}

export type ExecutionFailureCode = 'provider' | 'tool' | 'timeout' | 'budget' | 'context' | 'interrupted' | 'internal';
type FinishedPayload = {
  checkpoint: PinnedReference;
  artifacts: PinnedReference[];
} & (
  | { outcome: 'generated'; validation?: never }
  | { outcome: 'validation_passed' | 'validation_failed'; validation: PinnedReference }
);

/** Execution completion is an observation; it never grants business acceptance. */
export type RuntimeEvent = EventEnvelope & (
  | { type: 'execution.started'; payload: Record<string, never> }
  | { type: 'message.delta'; payload: { messageId: string; delta: string } }
  | { type: 'tool.started'; payload: { callId: string; toolName: string } }
  | { type: 'tool.finished'; payload: { callId: string; toolName: string; ok: boolean } }
  | { type: 'execution.checkpointed'; payload: { checkpoint: PinnedReference } }
  | { type: 'execution.waiting_input'; payload: { callId: string; question: string; checkpoint: PinnedReference } }
  | { type: 'execution.finished'; payload: FinishedPayload }
  | { type: 'execution.failed'; payload: { code: ExecutionFailureCode; checkpoint?: PinnedReference } }
  | { type: 'execution.cancelled'; payload: { checkpoint?: PinnedReference } }
);
