import { isTaskKind, RuntimeProtocolError } from '@taskweave/contracts';
import type { ExecutionTarget, PlatformTask } from '@taskweave/contracts';
import { TaskWeaveError } from '@taskweave/core';

export function fail(code: string): never { throw new TaskWeaveError(code, `平台存储操作未完成：${code}`); }
export function identifier(value: string): void {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value)) fail('INVALID_PLATFORM_ID');
}
export function revision(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER) fail('INVALID_REVISION');
}
export function timestamp(value: string): void {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) fail('INVALID_TIMESTAMP');
}
export function sameTarget(a: ExecutionTarget, b: ExecutionTarget): boolean {
  return a.spaceId === b.spaceId && a.taskId === b.taskId && a.executionId === b.executionId
    && a.workflow?.runId === b.workflow?.runId && a.workflow?.nodeId === b.workflow?.nodeId && a.workflow?.attemptId === b.workflow?.attemptId;
}
export function validateTask(task: PlatformTask): void {
  identifier(task.spaceId); identifier(task.id); identifier(task.ownerId); revision(task.revision);
  if (task.currentExecutionId !== undefined) identifier(task.currentExecutionId);
  if (!isTaskKind(task.kind) || typeof task.goal !== 'string' || !task.goal.trim() || task.goal.includes('\0') || task.goal.length > 20_000
    || !Array.isArray(task.acceptanceCriteria) || task.acceptanceCriteria.length > 30
    || task.acceptanceCriteria.some(value => typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > 2_000)
    || !['pending','running','waiting_input','validating','validation_failed','waiting_acceptance','completed','failed','cancelled','budget_exceeded'].includes(task.status)) fail('INVALID_PLATFORM_TASK');
  if (task.workflow) { identifier(task.workflow.runId); identifier(task.workflow.nodeId); identifier(task.workflow.attemptId); }
}

/** Stable JSON comparison, not a credential store. Bound stored payloads and reject non-JSON values. */
export function canonical(value: unknown): string {
  function visit(item: unknown, depth: number): unknown {
    if (depth > 24) return fail('PLATFORM_PAYLOAD_LIMIT');
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item;
    if (typeof item === 'number' && Number.isFinite(item)) return item;
    if (Array.isArray(item)) return item.map(child => visit(child, depth + 1));
    if (item && typeof item === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(item))) {
      return Object.fromEntries(Object.entries(item).filter(([, child]) => child !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, child]) => [key, visit(child, depth + 1)]));
    }
    return fail('INVALID_PLATFORM_PAYLOAD');
  }
  const encoded = JSON.stringify(visit(value, 0));
  if (typeof encoded !== 'string') fail('INVALID_PLATFORM_PAYLOAD');
  if (Buffer.byteLength(encoded) > 1_048_576) fail('PLATFORM_PAYLOAD_LIMIT');
  return encoded;
}

export function storageError(error: unknown): never {
  if (error instanceof TaskWeaveError || error instanceof RuntimeProtocolError) throw error;
  const code = error && typeof error === 'object' && 'errcode' in error ? Number(error.errcode) & 0xff : 0;
  if (code === 5 || code === 6) fail('SQLITE_BUSY');
  if (code === 19) fail('PLATFORM_CONSTRAINT_CONFLICT');
  fail('SQLITE_STORAGE_ERROR');
}
