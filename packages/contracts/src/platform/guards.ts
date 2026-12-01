import type { ExecutionStatus, ExecutionTarget, WorkerOwnership } from './domain.ts';
import type { RuntimeCommand, RuntimeEvent } from './runtime.ts';

function sameTarget(left: ExecutionTarget, right: ExecutionTarget): boolean {
  return left.spaceId === right.spaceId && left.taskId === right.taskId && left.executionId === right.executionId
    && left.workflow?.runId === right.workflow?.runId && left.workflow?.nodeId === right.workflow?.nodeId
    && left.workflow?.attemptId === right.workflow?.attemptId;
}

export interface CommandAdmission {
  target: ExecutionTarget;
  revision: number;
  status: ExecutionStatus;
  pendingInputCallId?: string;
}
export type CommandAdmissionResult = 'apply' | 'stale_execution' | 'revision_conflict' | 'invalid_state' | 'input_mismatch';

/** Run after authorization and receipt lookup, inside the transaction that admits the command. */
export function classifyRuntimeCommand(current: CommandAdmission, command: RuntimeCommand): CommandAdmissionResult {
  if (!sameTarget(current.target, command.target)) return 'stale_execution';
  if (current.revision !== command.expectedRevision) return 'revision_conflict';
  if (command.type === 'execution.start') return current.status === 'queued' ? 'apply' : 'invalid_state';
  if (command.type === 'execution.cancel') return ['queued', 'running', 'waiting_input'].includes(current.status) ? 'apply' : 'invalid_state';
  if (current.status !== 'waiting_input') return 'invalid_state';
  return current.pendingInputCallId === command.payload.callId ? 'apply' : 'input_mismatch';
}

export interface ExecutionEventCursor {
  target: ExecutionTarget;
  ownership: WorkerOwnership;
  lastEventSeq: number;
  status: ExecutionStatus;
}
export type EventAdmissionResult = 'apply' | 'duplicate' | 'gap' | 'stale_execution' | 'stale_worker' | 'invalid_state';

/** The caller supplies authoritative current-attempt/current-execution state, never message state. */
export function classifyRuntimeEvent(current: ExecutionEventCursor, event: RuntimeEvent): EventAdmissionResult {
  if (!sameTarget(current.target, event.target)) return 'stale_execution';
  if (current.ownership.workerId !== event.ownership.workerId || current.ownership.epoch !== event.ownership.epoch) return 'stale_worker';
  // A duplicate classification still requires stored event ID/content comparison before ACK.
  if (event.seq <= current.lastEventSeq) return 'duplicate';
  if (!['queued', 'running', 'waiting_input'].includes(current.status)) return 'invalid_state';
  if (event.seq !== current.lastEventSeq + 1) return 'gap';
  if (event.type === 'execution.started' || event.type === 'execution.failed' || event.type === 'execution.cancelled') {
    return ['queued', 'running', 'waiting_input'].includes(current.status) ? 'apply' : 'invalid_state';
  }
  return current.status === 'running' ? 'apply' : 'invalid_state';
}
