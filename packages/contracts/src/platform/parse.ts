import { isTaskKind } from '../task.ts';
import type { ExecutionTarget, PinnedReference, ResourceBinding } from './domain.ts';
import { RUNTIME_PROTOCOL_VERSION } from './runtime.ts';
import type { ExecutionSpec, RuntimeCommand, RuntimeEvent } from './runtime.ts';

export class RuntimeProtocolError extends Error {
  constructor(readonly code: 'INVALID_RUNTIME_MESSAGE' | 'UNSUPPORTED_PROTOCOL_VERSION', field: string) {
    // Never include the supplied value, provider response or unknown property name.
    super(code === 'UNSUPPORTED_PROTOCOL_VERSION' ? '不支持的 Runtime 协议版本' : `Runtime 协议字段无效：${field}`);
    this.name = 'RuntimeProtocolError';
  }
}

function fail(field: string): never { throw new RuntimeProtocolError('INVALID_RUNTIME_MESSAGE', field); }
function record(value: unknown, fields: string[], field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return fail(field);
  if (Object.keys(value).some(key => !fields.includes(key))) return fail(field);
  return value as Record<string, unknown>;
}
function text(value: unknown, field: string, maximum: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || value.includes('\0')) return fail(field);
  return value;
}
function id(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value)) return fail(field);
  return value;
}
function integer(value: unknown, field: string, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) return fail(field);
  return Number(value);
}
function bool(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') return fail(field);
  return value;
}
function choice<T extends string>(value: unknown, choices: readonly T[], field: string): T {
  if (typeof value !== 'string' || !choices.includes(value as T)) return fail(field);
  return value as T;
}
function timestamp(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
    || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) return fail('createdAt');
  return value;
}
function list<T>(value: unknown, field: string, maximum: number, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > maximum) return fail(field);
  return Array.from(value, parse);
}
function reference(value: unknown, field: string): PinnedReference {
  const item = record(value, ['id', 'version', 'sha256'], field);
  if (typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) return fail(field);
  if (typeof item.version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/.test(item.version)) return fail(field);
  return { id: id(item.id, field), version: item.version, sha256: item.sha256 };
}
function target(value: unknown): ExecutionTarget {
  const item = record(value, ['spaceId', 'taskId', 'executionId', 'workflow'], 'target');
  const result: ExecutionTarget = { spaceId: id(item.spaceId, 'spaceId'), taskId: id(item.taskId, 'taskId'), executionId: id(item.executionId, 'executionId') };
  if (Object.hasOwn(item, 'workflow')) {
    const workflow = record(item.workflow, ['runId', 'nodeId', 'attemptId'], 'workflow');
    result.workflow = { runId: id(workflow.runId, 'runId'), nodeId: id(workflow.nodeId, 'nodeId'), attemptId: id(workflow.attemptId, 'attemptId') };
  }
  return result;
}
function optionalCheckpoint(item: Record<string, unknown>): { checkpoint?: PinnedReference } {
  return Object.hasOwn(item, 'checkpoint') ? { checkpoint: reference(item.checkpoint, 'checkpoint') } : {};
}
function spec(value: unknown): ExecutionSpec {
  const item = record(value, ['task', 'agent', 'model', 'executionConfig', 'workspace', 'resources', 'budget', 'checkpoint'], 'payload');
  const task = record(item.task, ['kind', 'goal', 'acceptanceCriteria'], 'task');
  if (!isTaskKind(task.kind)) return fail('kind');
  const workspace = record(item.workspace, ['id', 'base'], 'workspace');
  const budget = record(item.budget, ['maxSteps', 'timeoutMs'], 'budget');
  const resources = list(item.resources, 'resources', 64, raw => {
    const resource = record(raw, ['kind', 'id', 'version', 'sha256'], 'resource');
    const kind = choice(resource.kind, ['repository', 'knowledge_base', 'skill', 'mcp', 'file'] as const, 'resource.kind');
    return { kind, ...reference({ id: resource.id, version: resource.version, sha256: resource.sha256 }, 'resource') } satisfies ResourceBinding;
  });
  if (new Set(resources.map(resource => `${resource.kind}:${resource.id}`)).size !== resources.length) return fail('resources');
  return {
    task: { kind: task.kind, goal: text(task.goal, 'goal', 20_000), acceptanceCriteria: list(task.acceptanceCriteria, 'acceptanceCriteria', 30, value => text(value, 'acceptanceCriteria', 2_000)) },
    agent: reference(item.agent, 'agent'), model: reference(item.model, 'model'), executionConfig: reference(item.executionConfig, 'executionConfig'),
    workspace: { id: id(workspace.id, 'workspace.id'), base: reference(workspace.base, 'workspace.base') }, resources,
    budget: { maxSteps: integer(budget.maxSteps, 'maxSteps', 1, 200), timeoutMs: integer(budget.timeoutMs, 'timeoutMs', 1, 3_600_000) },
    ...optionalCheckpoint(item)
  };
}
function envelope(value: unknown, fields: string[]): Record<string, unknown> {
  const item = record(value, fields, 'envelope');
  if (item.protocolVersion !== RUNTIME_PROTOCOL_VERSION) throw new RuntimeProtocolError('UNSUPPORTED_PROTOCOL_VERSION', 'protocolVersion');
  return item;
}

/** Validate untrusted transport JSON and return newly allocated, allowlisted objects. */
export function parseRuntimeCommand(value: unknown): RuntimeCommand {
  const item = envelope(value, ['protocolVersion', 'commandId', 'target', 'expectedRevision', 'createdAt', 'type', 'payload']);
  const base = { protocolVersion: RUNTIME_PROTOCOL_VERSION, commandId: id(item.commandId, 'commandId'), target: target(item.target), expectedRevision: integer(item.expectedRevision, 'expectedRevision'), createdAt: timestamp(item.createdAt) };
  switch (item.type) {
    case 'execution.start': return { ...base, type: item.type, payload: spec(item.payload) };
    case 'execution.cancel': {
      const payload = record(item.payload, ['reason'], 'payload');
      return { ...base, type: item.type, payload: { reason: text(payload.reason, 'reason', 2_000) } };
    }
    case 'execution.answer': {
      const payload = record(item.payload, ['callId', 'answer'], 'payload');
      return { ...base, type: item.type, payload: { callId: id(payload.callId, 'callId'), answer: text(payload.answer, 'answer', 20_000) } };
    }
    default: return fail('type');
  }
}

export function parseRuntimeEvent(value: unknown): RuntimeEvent {
  const item = envelope(value, ['protocolVersion', 'eventId', 'target', 'ownership', 'seq', 'createdAt', 'type', 'payload']);
  const ownership = record(item.ownership, ['workerId', 'epoch'], 'ownership');
  const base = { protocolVersion: RUNTIME_PROTOCOL_VERSION, eventId: id(item.eventId, 'eventId'), target: target(item.target),
    ownership: { workerId: id(ownership.workerId, 'workerId'), epoch: integer(ownership.epoch, 'epoch', 1) },
    seq: integer(item.seq, 'seq', 1), createdAt: timestamp(item.createdAt) };
  switch (item.type) {
    case 'execution.started':
      record(item.payload, [], 'payload'); return { ...base, type: item.type, payload: {} };
    case 'message.delta': {
      const payload = record(item.payload, ['messageId', 'delta'], 'payload');
      if (typeof payload.delta !== 'string' || !payload.delta.length || payload.delta.length > 16_000 || payload.delta.includes('\0')) return fail('delta');
      return { ...base, type: item.type, payload: { messageId: id(payload.messageId, 'messageId'), delta: payload.delta } };
    }
    case 'tool.started': {
      const payload = record(item.payload, ['callId', 'toolName'], 'payload');
      return { ...base, type: item.type, payload: { callId: id(payload.callId, 'callId'), toolName: id(payload.toolName, 'toolName') } };
    }
    case 'tool.finished': {
      const payload = record(item.payload, ['callId', 'toolName', 'ok'], 'payload');
      return { ...base, type: item.type, payload: { callId: id(payload.callId, 'callId'), toolName: id(payload.toolName, 'toolName'), ok: bool(payload.ok, 'ok') } };
    }
    case 'execution.checkpointed': {
      const payload = record(item.payload, ['checkpoint'], 'payload');
      return { ...base, type: item.type, payload: { checkpoint: reference(payload.checkpoint, 'checkpoint') } };
    }
    case 'execution.waiting_input': {
      const payload = record(item.payload, ['callId', 'question', 'checkpoint'], 'payload');
      return { ...base, type: item.type, payload: { callId: id(payload.callId, 'callId'), question: text(payload.question, 'question', 4_000), checkpoint: reference(payload.checkpoint, 'checkpoint') } };
    }
    case 'execution.finished': {
      const payload = record(item.payload, ['outcome', 'checkpoint', 'artifacts', 'validation'], 'payload');
      const outcome = choice(payload.outcome, ['generated', 'validation_passed', 'validation_failed'] as const, 'outcome');
      const common = { checkpoint: reference(payload.checkpoint, 'checkpoint'), artifacts: list(payload.artifacts, 'artifacts', 256, value => reference(value, 'artifact')) };
      if (new Set(common.artifacts.map(artifact => artifact.id)).size !== common.artifacts.length) return fail('artifacts');
      if (outcome === 'generated') {
        if (Object.hasOwn(payload, 'validation')) return fail('validation');
        return { ...base, type: item.type, payload: { ...common, outcome } };
      }
      return { ...base, type: item.type, payload: { ...common, outcome, validation: reference(payload.validation, 'validation') } };
    }
    case 'execution.failed': {
      const payload = record(item.payload, ['code', 'checkpoint'], 'payload');
      const code = choice(payload.code, ['provider', 'tool', 'timeout', 'budget', 'context', 'interrupted', 'internal'] as const, 'code');
      return { ...base, type: item.type, payload: { code, ...optionalCheckpoint(payload) } };
    }
    case 'execution.cancelled': {
      const payload = record(item.payload, ['checkpoint'], 'payload');
      return { ...base, type: item.type, payload: optionalCheckpoint(payload) };
    }
    default: return fail('type');
  }
}
