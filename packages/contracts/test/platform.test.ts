import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RUNTIME_PROTOCOL_VERSION, RuntimeProtocolError, classifyRuntimeCommand, classifyRuntimeEvent, parseRuntimeCommand, parseRuntimeEvent
} from '../src/index.ts';
import type { ExecutionEventCursor, RuntimeCommand, RuntimeEvent } from '../src/index.ts';

const pin = { id: 'config_example', version: '1', sha256: 'a'.repeat(64) };
const target = { spaceId: 'space_example', taskId: 'tw_example', executionId: 'exe_example', workflow: { runId: 'wf_example', nodeId: 'requirements', attemptId: 'att_example' } };
const commandBase = { protocolVersion: RUNTIME_PROTOCOL_VERSION, commandId: 'cmd_example', target, expectedRevision: 0, createdAt: '2026-11-13T00:00:00.000Z' };
const start: Extract<RuntimeCommand, { type: 'execution.start' }> = {
  ...commandBase, type: 'execution.start', payload: {
    task: { kind: 'requirements', goal: '整理需求', acceptanceCriteria: ['说明输入范围'] },
    agent: pin, model: pin, executionConfig: pin, workspace: { id: 'workspace_example', base: pin },
    resources: [{ ...pin, kind: 'skill' }], budget: { maxSteps: 24, timeoutMs: 300_000 }
  }
};
const eventBase = { protocolVersion: RUNTIME_PROTOCOL_VERSION, eventId: 'evt_example', target, ownership: { workerId: 'worker_example', epoch: 1 }, seq: 1, createdAt: commandBase.createdAt };
const cursor: ExecutionEventCursor = { target, ownership: eventBase.ownership, lastEventSeq: 0, status: 'queued' };
const started: RuntimeEvent = { ...eventBase, type: 'execution.started', payload: {} };
const invalid = (action: () => unknown): void => { assert.throws(action, error => error instanceof RuntimeProtocolError && error.code === 'INVALID_RUNTIME_MESSAGE'); };

test('runtime commands round-trip, detach nested references and preserve standalone targets', () => {
  const parsed = parseRuntimeCommand(start);
  assert.deepEqual(parseRuntimeCommand(JSON.parse(JSON.stringify(start))), start);
  assert.deepEqual(parsed, start);
  assert.notEqual(parsed.target, start.target);
  assert.equal(parsed.type, 'execution.start');
  if (parsed.type !== 'execution.start') throw new Error('expected start');
  assert.notEqual(parsed.payload.agent, pin);
  assert.notEqual(parsed.payload.resources[0], start.payload.resources[0]);
  const standalone = { spaceId: 'space_example', taskId: 'tw_example', executionId: 'exe_example' };
  const commands: RuntimeCommand[] = [
    { ...commandBase, target: standalone, type: 'execution.cancel', payload: { reason: '停止执行' } },
    { ...commandBase, type: 'execution.answer', payload: { callId: 'call_example', answer: '只处理字符串' } },
    { ...start, payload: { ...start.payload, checkpoint: { ...pin, version: '1.0.0+fixture' } } }
  ];
  for (const command of commands) assert.deepEqual(parseRuntimeCommand(command), command);
});

test('protocol rejects unknown credential/path fields and business acceptance commands', () => {
  for (const value of [
    { ...start, apiKey: 'fixture-secret' },
    { ...start, payload: { ...start.payload, env: { KEY: 'fixture-secret' } } },
    { ...start, payload: { ...start.payload, model: { ...pin, apiKey: 'fixture-secret' } } },
    { ...start, payload: { ...start.payload, workspace: { ...start.payload.workspace, root: '/host/path' } } },
    { ...start, target: { ...target, requestedBy: 'forged-user' } },
    { ...commandBase, type: 'execution.accept', payload: {} },
    { ...commandBase, type: 'execution.rework', payload: {} }
  ]) invalid(() => parseRuntimeCommand(value));
  try { parseRuntimeCommand({ ...start, 'fixture-secret': 'fixture-secret' }); }
  catch (error) { assert.ok(error instanceof Error && !error.message.includes('fixture-secret')); }
});

test('version, identifier, timestamp, budget and reference validation reject malformed transport JSON', () => {
  assert.throws(() => parseRuntimeCommand({ ...start, protocolVersion: 2 }), error => error instanceof RuntimeProtocolError && error.code === 'UNSUPPORTED_PROTOCOL_VERSION');
  for (const value of [null, [], 'command', { ...start, commandId: '../command' },
    { ...start, expectedRevision: -1 }, { ...start, expectedRevision: 0.5 },
    { ...start, createdAt: '2026-02-30T00:00:00.000Z' },
    { ...start, createdAt: '2026-11-13' },
    { ...start, target: { ...target, workflow: { runId: 'wf_example', nodeId: 'requirements' } } },
    { ...start, payload: { ...start.payload, agent: { ...pin, sha256: 'broken' } } },
    { ...start, payload: { ...start.payload, budget: { maxSteps: 201, timeoutMs: 1 } } },
    { ...start, payload: { ...start.payload, budget: { maxSteps: 1, timeoutMs: 3_600_001 } } },
    { ...start, payload: { ...start.payload, resources: [start.payload.resources[0], start.payload.resources[0]] } },
    { ...start, payload: { ...start.payload, task: { ...start.payload.task, goal: 'x'.repeat(20_001) } } },
    { ...start, payload: { ...start.payload, task: { ...start.payload.task, acceptanceCriteria: Array(1) } } },
    { ...start, payload: { ...start.payload, checkpoint: null } }
  ]) invalid(() => parseRuntimeCommand(value));
});

test('every runtime event variant round-trips with bounded, typed payloads', () => {
  const events: RuntimeEvent[] = [
    started,
    { ...eventBase, type: 'message.delta', payload: { messageId: 'msg_example', delta: '\n ' } },
    { ...eventBase, type: 'tool.started', payload: { callId: 'call_example', toolName: 'write_file' } },
    { ...eventBase, type: 'tool.finished', payload: { callId: 'call_example', toolName: 'write_file', ok: false } },
    { ...eventBase, type: 'execution.checkpointed', payload: { checkpoint: pin } },
    { ...eventBase, type: 'execution.waiting_input', payload: { callId: 'call_example', question: '是否处理其他类型？', checkpoint: pin } },
    { ...eventBase, type: 'execution.finished', payload: { outcome: 'generated', checkpoint: pin, artifacts: [] } },
    { ...eventBase, type: 'execution.finished', payload: { outcome: 'validation_passed', checkpoint: pin, artifacts: [pin], validation: pin } },
    { ...eventBase, type: 'execution.finished', payload: { outcome: 'validation_failed', checkpoint: pin, artifacts: [], validation: pin } },
    { ...eventBase, type: 'execution.failed', payload: { code: 'interrupted', checkpoint: pin } },
    { ...eventBase, type: 'execution.failed', payload: { code: 'provider' } },
    { ...eventBase, type: 'execution.cancelled', payload: { checkpoint: pin } },
    { ...eventBase, type: 'execution.cancelled', payload: {} }
  ];
  for (const event of events) assert.deepEqual(parseRuntimeEvent(event), event);
});

test('event validation rejects forged acceptance, missing evidence, duplicate artifacts and raw errors', () => {
  for (const value of [
    { ...started, type: 'task.accepted' },
    { ...started, seq: 0 },
    { ...started, ownership: { workerId: 'worker_example', epoch: 0 } },
    { ...started, payload: { accepted: true } },
    { ...eventBase, type: 'execution.finished', payload: { outcome: 'accepted', checkpoint: pin, artifacts: [] } },
    { ...eventBase, type: 'execution.finished', payload: { outcome: 'validation_passed', checkpoint: pin, artifacts: [] } },
    { ...eventBase, type: 'execution.finished', payload: { outcome: 'generated', checkpoint: pin, artifacts: [], validation: pin } },
    { ...eventBase, type: 'execution.finished', payload: { outcome: 'generated', checkpoint: pin, artifacts: [pin, pin] } },
    { ...eventBase, type: 'execution.failed', payload: { code: 'provider', rawError: 'fixture-secret' } },
    { ...eventBase, type: 'message.delta', payload: { messageId: 'msg_example', delta: 'x'.repeat(16_001) } },
    { ...eventBase, type: 'tool.finished', payload: { callId: 'call_example', toolName: 'read_file', ok: 'false' } }
  ]) invalid(() => parseRuntimeEvent(value));
});

test('command admission requires current execution, revision, state and pending input call', () => {
  const current = { target, revision: 0, status: 'queued' as const };
  assert.equal(classifyRuntimeCommand(current, start), 'apply');
  assert.equal(classifyRuntimeCommand({ ...current, revision: 1 }, start), 'revision_conflict');
  assert.equal(classifyRuntimeCommand({ ...current, status: 'running' }, start), 'invalid_state');
  const answer: RuntimeCommand = { ...commandBase, type: 'execution.answer', payload: { callId: 'call_example', answer: '确认' } };
  assert.equal(classifyRuntimeCommand(current, answer), 'invalid_state');
  assert.equal(classifyRuntimeCommand({ ...current, status: 'waiting_input', pendingInputCallId: 'other' }, answer), 'input_mismatch');
  assert.equal(classifyRuntimeCommand({ ...current, status: 'waiting_input', pendingInputCallId: 'call_example' }, answer), 'apply');
  const cancel: RuntimeCommand = { ...commandBase, type: 'execution.cancel', payload: { reason: '停止' } };
  for (const status of ['queued', 'running', 'waiting_input'] as const) assert.equal(classifyRuntimeCommand({ ...current, status }, cancel), 'apply');
  for (const status of ['finished', 'failed', 'cancelled', 'unknown'] as const) assert.equal(classifyRuntimeCommand({ ...current, status }, cancel), 'invalid_state');
});

test('commands and events reject other spaces, tasks, executions, workflow runs, nodes and attempts', () => {
  const targets = [
    { ...target, spaceId: 'other' }, { ...target, taskId: 'other' }, { ...target, executionId: 'other' },
    ...(['runId', 'nodeId', 'attemptId'] as const).map(key => ({ ...target, workflow: { ...target.workflow, [key]: 'other' } })),
    { spaceId: target.spaceId, taskId: target.taskId, executionId: target.executionId }
  ];
  for (const other of targets) {
    assert.equal(classifyRuntimeCommand({ target: other, revision: 0, status: 'queued' }, start), 'stale_execution');
    assert.equal(classifyRuntimeEvent({ ...cursor, target: other }, started), 'stale_execution');
  }
});

test('event admission separates duplicate delivery, gaps, stale workers and terminal-state writes', () => {
  assert.equal(classifyRuntimeEvent(cursor, started), 'apply');
  assert.equal(classifyRuntimeEvent({ ...cursor, lastEventSeq: 1, status: 'running' }, started), 'duplicate');
  assert.equal(classifyRuntimeEvent(cursor, { ...started, seq: 2 }), 'gap');
  assert.equal(classifyRuntimeEvent(cursor, { ...started, ownership: { ...cursor.ownership, epoch: 2 } }), 'stale_worker');
  assert.equal(classifyRuntimeEvent(cursor, { ...started, ownership: { ...cursor.ownership, workerId: 'other' } }), 'stale_worker');
  const delta: RuntimeEvent = { ...eventBase, seq: 2, type: 'message.delta', payload: { messageId: 'msg_example', delta: 'result' } };
  for (const status of ['finished', 'failed', 'cancelled', 'unknown'] as const) {
    assert.equal(classifyRuntimeEvent({ ...cursor, status }, started), 'invalid_state');
    assert.equal(classifyRuntimeEvent({ ...cursor, lastEventSeq: 1, status }, delta), 'invalid_state');
    assert.equal(classifyRuntimeEvent({ ...cursor, status }, { ...started, seq: 3 }), 'invalid_state');
  }
  assert.equal(classifyRuntimeEvent({ ...cursor, status: 'finished', lastEventSeq: 1 }, started), 'duplicate');
  assert.equal(classifyRuntimeEvent({ ...cursor, lastEventSeq: 1, status: 'running' }, delta), 'apply');
});
