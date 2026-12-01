import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { ExecutionRecord, PlatformTask, RuntimeCommand } from '@taskweave/contracts';
import { TaskWeaveError } from '@taskweave/core';
import type { PlatformTransaction, RuntimeEventDraft } from '@taskweave/core/ports';
import { SqlitePlatformStore } from '../src/storage/sqlite/index.ts';
import { openDatabase } from '../src/storage/sqlite/driver.ts';

const [major, minor] = process.versions.node.split('.').map(Number);
const supported = major > 22 || (major === 22 && minor >= 13);
const options = { skip: supported ? false : 'SQLite integration requires Node 22.13+; local CLI still supports Node 20.19+' };
const time = '2026-11-13T00:00:00.000Z';
const pin = { id: 'fixture_config', version: '1', sha256: 'a'.repeat(64) };
const target = { spaceId: 'space_fixture', taskId: 'task_fixture', executionId: 'execution_fixture' };
const task: PlatformTask = { id: target.taskId, spaceId: target.spaceId, ownerId: 'user_fixture', kind: 'code', goal: '规范化标题', acceptanceCriteria: ['覆盖空白输入'], status: 'pending', revision: 0 };
const execution: ExecutionRecord = { ...target, requestedBy: task.ownerId, status: 'queued', revision: 0, lastEventSeq: 0, createdAt: time, updatedAt: time };
const start: Extract<RuntimeCommand, { type: 'execution.start' }> = {
  protocolVersion: 1, commandId: 'command_start', target, expectedRevision: 0, createdAt: time, type: 'execution.start',
  payload: { task: { kind: task.kind, goal: task.goal, acceptanceCriteria: task.acceptanceCriteria }, agent: pin, model: pin,
    executionConfig: pin, workspace: { id: 'workspace_fixture', base: pin }, resources: [], budget: { maxSteps: 24, timeoutMs: 60_000 } }
};
const started: RuntimeEventDraft = { protocolVersion: 1, eventId: 'event_started', target, ownership: { workerId: 'worker_one', epoch: 1 }, createdAt: time, type: 'execution.started', payload: {} };
function code(action: () => unknown, expected: string): void {
  assert.throws(action, error => error instanceof TaskWeaveError && error.code === expected);
}
async function fixture(t: TestContext) {
  const cache = path.join(process.cwd(), '.cache');
  await mkdir(cache, { recursive: true });
  const directory = await mkdtemp(path.join(cache, 'sqlite-test-'));
  const stores: SqlitePlatformStore[] = [];
  const connect = async () => { const store = await SqlitePlatformStore.open(directory); stores.push(store); return store; };
  t.after(async () => {
    for (const store of stores) store.close();
    for (const file of await readdir(directory)) await unlink(path.join(directory, file));
    await rmdir(directory);
  });
  return { directory, connect, store: await connect() };
}
function seed(store: SqlitePlatformStore): void {
  store.transaction(tx => { tx.createTask(task); tx.createExecution(execution, 0); });
}
function running(store: SqlitePlatformStore): void {
  seed(store);
  store.transaction(tx => tx.enqueueCommand(start));
  store.transaction(tx => tx.claimNext('worker_one'));
  store.transaction(tx => { tx.appendEvent(started); tx.applyEvent(target.spaceId, started.eventId); });
}
async function child(directory: string, action: string, workerId: string, catchErrors = false) {
  const script = `import { SqlitePlatformStore } from '@taskweave/adapters/sqlite';
    const store = await SqlitePlatformStore.open(process.argv[1], { busyTimeoutMs: 5000 });
    try { console.log(JSON.stringify(store.transaction(tx => ${action}))); }
    catch (error) { if (!${catchErrors}) throw error; console.log(JSON.stringify({ error: error.code })); }
    finally { store.close(); }`;
  const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, directory, workerId], { cwd: process.cwd() });
  return JSON.parse(result.stdout.trim());
}

test('SQLite module is optional on the Node 20 local CLI baseline', { skip: supported }, async t => {
  await assert.rejects(fixture(t), error => error instanceof TaskWeaveError && error.code === 'SQLITE_UNAVAILABLE');
});

test('migrations reopen durable state and keep space-scoped reads separate', options, async t => {
  const { store, connect } = await fixture(t);
  seed(store);
  assert.equal(store.getTask(target.spaceId, task.id)?.revision, 1);
  const second = await connect();
  assert.deepEqual(second.getExecution(target.spaceId, execution.executionId), execution);
  assert.equal(second.getTask('other_space', task.id), null);
  store.close();
  assert.equal(second.getTask(target.spaceId, task.id)?.currentExecutionId, execution.executionId);
});

test('task/execution creation, command admission and caller failure roll back together', options, async t => {
  const { store } = await fixture(t);
  code(() => store.transaction(tx => {
    tx.createTask(task); tx.createExecution(execution, 0);
    tx.enqueueCommand({ ...start, expectedRevision: 8 });
  }), 'REVISION_CONFLICT');
  assert.equal(store.getTask(target.spaceId, task.id), null);
  assert.equal(store.getExecution(target.spaceId, execution.executionId), null);
  assert.equal(store.getCommand(target.spaceId, start.commandId), null);
});

test('catching an operation failure cannot commit an earlier partial mutation', options, async t => {
  const { store } = await fixture(t);
  code(() => store.transaction(tx => {
    tx.createTask(task);
    try { tx.createExecution(execution, 9); } catch { /* caller must not turn a failed transaction into success */ }
  }), 'TRANSACTION_ABORTED');
  assert.equal(store.getTask(target.spaceId, task.id), null);
});

test('transactions reject async, thenables, nesting and escaped transaction handles', options, async t => {
  const { store } = await fixture(t);
  let escaped: PlatformTransaction | undefined;
  code(() => store.transaction(async tx => { tx.createTask(task); }), 'ASYNC_TRANSACTION_DENIED');
  code(() => store.transaction(tx => { tx.createTask(task); return { then() {} }; }), 'ASYNC_TRANSACTION_DENIED');
  assert.equal(store.getTask(target.spaceId, task.id), null);
  code(() => store.transaction(() => store.transaction(() => 1)), 'NESTED_TRANSACTION');
  store.transaction(tx => { escaped = tx; });
  code(() => escaped!.createTask(task), 'TRANSACTION_CLOSED');
});

test('command retries compare content before returning the original admission/receipt', options, async t => {
  const { store } = await fixture(t); seed(store);
  const first = store.transaction(tx => tx.enqueueCommand(start));
  assert.equal(first.admittedRevision, 1);
  assert.deepEqual(store.transaction(tx => tx.enqueueCommand(JSON.parse(JSON.stringify(start)))), first);
  code(() => store.transaction(tx => tx.enqueueCommand({ ...start, createdAt: '2026-11-13T00:00:01.000Z' })), 'COMMAND_CONTENT_CONFLICT');
  assert.equal(store.getExecution(target.spaceId, execution.executionId)?.revision, 1);
});

test('revision CAS and logical start uniqueness reject different command IDs', options, async t => {
  const { store } = await fixture(t); seed(store);
  store.transaction(tx => tx.enqueueCommand(start));
  code(() => store.transaction(tx => tx.enqueueCommand({ ...start, commandId: 'other_start' })), 'REVISION_CONFLICT');
  code(() => store.transaction(tx => tx.enqueueCommand({ ...start, commandId: 'other_start', expectedRevision: 1 })), 'COMMAND_INTENT_CONFLICT');
  assert.equal(store.getExecution(target.spaceId, execution.executionId)?.revision, 1);
  code(() => store.transaction(tx => tx.replaceTask({ ...store.getTask(target.spaceId, task.id)!, goal: '另一个目标', revision: 2 }, 1)), 'EXECUTION_ACTIVE');
});

test('two processes cannot claim the same pending command', options, async t => {
  const { directory, store } = await fixture(t); seed(store);
  store.transaction(tx => tx.enqueueCommand(start));
  const claims = await Promise.all([
    child(directory, 'tx.claimNext(process.argv[2])', 'worker_one'),
    child(directory, 'tx.claimNext(process.argv[2])', 'worker_two')
  ]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(store.getCommand(target.spaceId, start.commandId)?.claimRevision, 1);
  assert.equal(store.getExecution(target.spaceId, execution.executionId)?.ownership?.workerId, claims.find(Boolean).claimedBy);
});

test('two processes admitting commands at the same revision cannot both commit', options, async t => {
  const { directory, store } = await fixture(t); seed(store);
  const action = `tx.enqueueCommand({ ...${JSON.stringify(start)}, commandId: process.argv[2] })`;
  const results = await Promise.all([
    child(directory, action, 'command_one', true), child(directory, action, 'command_two', true)
  ]);
  assert.equal(results.filter(result => result.status === 'pending').length, 1);
  assert.equal(results.filter(result => result.error === 'REVISION_CONFLICT').length, 1);
  assert.equal(store.getExecution(target.spaceId, execution.executionId)?.revision, 1);
});

test('a rolled-back claim leaves neither ownership nor a consumed queue item', options, async t => {
  const { store } = await fixture(t); seed(store);
  store.transaction(tx => tx.enqueueCommand(start));
  assert.throws(() => store.transaction(tx => { tx.claimNext('worker_one'); throw new Error('interrupted'); }));
  assert.equal(store.getCommand(target.spaceId, start.commandId)?.status, 'pending');
  assert.equal(store.getExecution(target.spaceId, execution.executionId)?.ownership, undefined);
  assert.equal(store.transaction(tx => tx.claimNext('worker_two'))?.claimedBy, 'worker_two');
});

test('claim receipts are conditional, content-checked, durable and unknown is never requeued', options, async t => {
  const { store, connect } = await fixture(t); seed(store);
  store.transaction(tx => { tx.enqueueCommand(start); tx.claimNext('worker_one'); });
  const claim = { spaceId: target.spaceId, commandId: start.commandId, workerId: 'worker_one', claimRevision: 1 };
  code(() => store.transaction(tx => tx.finishCommand({ ...claim, workerId: 'worker_two' }, { status: 'completed', code: 'OK' })), 'CLAIM_CONFLICT');
  const receipt = { status: 'unknown', code: 'INTERRUPTED' } as const;
  store.transaction(tx => tx.finishCommand(claim, receipt));
  assert.deepEqual(store.transaction(tx => tx.finishCommand(claim, receipt)).receipt, receipt);
  code(() => store.transaction(tx => tx.finishCommand(claim, { status: 'completed', code: 'OK' })), 'RECEIPT_CONTENT_CONFLICT');
  const reopened = await connect();
  assert.equal(reopened.getExecution(target.spaceId, execution.executionId)?.status, 'unknown');
  assert.equal(reopened.transaction(tx => tx.claimNext('worker_two')), null);
  assert.deepEqual(reopened.transaction(tx => tx.enqueueCommand(start)).receipt, receipt);
});

test('claimed work stays claimed across restart without timeout-based takeover', options, async t => {
  const { store, connect } = await fixture(t); seed(store);
  store.transaction(tx => { tx.enqueueCommand(start); tx.claimNext('worker_one'); });
  store.close();
  const reopened = await connect();
  assert.equal(reopened.getCommand(target.spaceId, start.commandId)?.status, 'claimed');
  assert.equal(reopened.transaction(tx => tx.claimNext('worker_two')), null);
});

test('unknown command receipts do not discard already-persisted completion observations', options, async t => {
  const { store } = await fixture(t); seed(store);
  const finished: RuntimeEventDraft = { ...started, eventId: 'event_finished', type: 'execution.finished', payload: { outcome: 'generated', checkpoint: pin, artifacts: [] } };
  store.transaction(tx => {
    tx.enqueueCommand(start); tx.claimNext('worker_one'); tx.appendEvent(started); tx.appendEvent(finished);
    tx.finishCommand({ spaceId: target.spaceId, commandId: start.commandId, workerId: 'worker_one', claimRevision: 1 }, { status: 'unknown', code: 'INTERRUPTED' });
  });
  assert.equal(store.getExecution(target.spaceId, execution.executionId)?.status, 'queued');
  store.transaction(tx => { tx.applyEvent(target.spaceId, started.eventId); tx.applyEvent(target.spaceId, finished.eventId); });
  assert.equal(store.getExecution(target.spaceId, execution.executionId)?.status, 'finished');
});

test('explicit recovery requires ownership, revision and a reconciled inbox before a new execution', options, async t => {
  const { store } = await fixture(t); running(store);
  const checkpoint: RuntimeEventDraft = { ...started, eventId: 'event_checkpoint', type: 'execution.checkpointed', payload: { checkpoint: pin } };
  store.transaction(tx => tx.appendEvent(checkpoint));
  const current = store.getExecution(target.spaceId, execution.executionId)!;
  code(() => store.transaction(tx => tx.markExecutionUnknown(target, started.ownership, current.revision)), 'EVENTS_PENDING');
  store.transaction(tx => tx.applyEvent(target.spaceId, checkpoint.eventId));
  code(() => store.transaction(tx => tx.markExecutionUnknown(target, started.ownership, current.revision)), 'REVISION_CONFLICT');
  const latest = store.getExecution(target.spaceId, execution.executionId)!;
  code(() => store.transaction(tx => tx.markExecutionUnknown(target, { workerId: 'worker_two', epoch: 1 }, latest.revision)), 'STALE_WORKER');
  store.transaction(tx => tx.markExecutionUnknown(target, started.ownership, latest.revision));
  assert.equal(store.getExecution(target.spaceId, execution.executionId)?.status, 'unknown');
  store.transaction(tx => tx.createExecution({ ...execution, executionId: 'execution_recovery' }, 1));
  assert.equal(store.getTask(target.spaceId, task.id)?.currentExecutionId, 'execution_recovery');
});

test('events persist before projection, do not skip gaps and replay without duplicate state changes', options, async t => {
  const { store, connect } = await fixture(t); seed(store);
  store.transaction(tx => { tx.enqueueCommand(start); tx.claimNext('worker_one'); });
  const message: RuntimeEventDraft = { ...started, eventId: 'event_message', type: 'message.delta', payload: { messageId: 'message_one', delta: '准备执行' } };
  store.transaction(tx => { tx.appendEvent(started); tx.appendEvent(message); });
  assert.equal(store.getExecution(target.spaceId, execution.executionId)?.lastEventSeq, 0);
  assert.equal(store.transaction(tx => tx.applyEvent(target.spaceId, message.eventId)), 'gap');
  const reopened = await connect();
  assert.equal(reopened.transaction(tx => tx.applyEvent(target.spaceId, started.eventId)), 'applied');
  assert.equal(reopened.transaction(tx => tx.applyEvent(target.spaceId, message.eventId)), 'applied');
  const previous = reopened.getExecution(target.spaceId, execution.executionId)!;
  assert.equal(reopened.transaction(tx => tx.applyEvent(target.spaceId, message.eventId)), 'duplicate');
  assert.deepEqual(reopened.getExecution(target.spaceId, execution.executionId), previous);
  assert.deepEqual(reopened.appliedEvents(target.spaceId, execution.executionId, 1).map(event => event.seq), [2]);
});

test('producer sequence rolls back with its event; IDs reject conflicting content and old workers', options, async t => {
  const { store } = await fixture(t); seed(store);
  store.transaction(tx => { tx.enqueueCommand(start); tx.claimNext('worker_one'); });
  assert.throws(() => store.transaction(tx => { tx.appendEvent(started); throw new Error('caller interrupted'); }));
  assert.equal(store.transaction(tx => tx.appendEvent(started)).seq, 1);
  assert.equal(store.transaction(tx => tx.appendEvent(started)).seq, 1);
  code(() => store.transaction(tx => tx.appendEvent({ ...started, createdAt: '2026-11-13T00:00:01.000Z' })), 'EVENT_CONTENT_CONFLICT');
  code(() => store.transaction(tx => tx.appendEvent({ ...started, eventId: 'event_old_worker', ownership: { workerId: 'worker_one', epoch: 2 } })), 'STALE_WORKER');
  assert.equal(store.pendingEvents(target.spaceId, execution.executionId).length, 1);
});

test('two processes apply one event once with an atomic projection and inbox marker', options, async t => {
  const { directory, store } = await fixture(t); seed(store);
  store.transaction(tx => { tx.enqueueCommand(start); tx.claimNext('worker_one'); tx.appendEvent(started); });
  const results = await Promise.all([
    child(directory, "tx.applyEvent('space_fixture','event_started')", 'worker_one'),
    child(directory, "tx.applyEvent('space_fixture','event_started')", 'worker_two')
  ]);
  assert.deepEqual(results.sort(), ['applied', 'duplicate']);
  assert.equal(store.appliedEvents(target.spaceId, execution.executionId).length, 1);
});

test('current workflow attempt is rechecked at claiming and command admission', options, async t => {
  const { store } = await fixture(t);
  const workflow = { runId: 'workflow_fixture', nodeId: 'implementation', attemptId: 'attempt_one' };
  const node = { ...workflow, spaceId: target.spaceId, revision: 0 };
  store.transaction(tx => {
    tx.setNodeHead(node, null); tx.createTask({ ...task, workflow }); tx.createExecution({ ...execution, workflow }, 0);
    tx.enqueueCommand({ ...start, target: { ...target, workflow } });
    tx.setNodeHead({ ...node, attemptId: 'attempt_two', revision: 1 }, 0);
  });
  assert.equal(store.transaction(tx => tx.claimNext('worker_one')), null);
  assert.equal(store.getCommand(target.spaceId, start.commandId)?.receipt?.code, 'STALE_EXECUTION');
  code(() => store.transaction(tx => tx.enqueueCommand({ ...start, commandId: 'late_command', target: { ...target, workflow }, expectedRevision: 1 })), 'STALE_EXECUTION');
});

test('a previously persisted event cannot project results into a changed workflow attempt', options, async t => {
  const { store } = await fixture(t);
  const workflow = { runId: 'workflow_fixture', nodeId: 'implementation', attemptId: 'attempt_one' };
  const node = { ...workflow, spaceId: target.spaceId, revision: 0 };
  const event: RuntimeEventDraft = { ...started, target: { ...target, workflow } };
  store.transaction(tx => {
    tx.setNodeHead(node, null); tx.createTask({ ...task, workflow }); tx.createExecution({ ...execution, workflow }, 0);
    tx.enqueueCommand({ ...start, target: { ...target, workflow } }); tx.claimNext('worker_one'); tx.appendEvent(event);
    tx.setNodeHead({ ...node, attemptId: 'attempt_two', revision: 1 }, 0);
  });
  assert.equal(store.transaction(tx => tx.applyEvent(target.spaceId, event.eventId)), 'stale_execution');
  assert.equal(store.appliedEvents(target.spaceId, execution.executionId).length, 0);
  assert.equal(store.getExecution(target.spaceId, execution.executionId)?.lastEventSeq, 0);
});

test('answers bind a pending call, allow one logical answer and controls stay with their owner', options, async t => {
  const { store } = await fixture(t); running(store);
  const waiting: RuntimeEventDraft = { ...started, eventId: 'event_waiting', type: 'execution.waiting_input', payload: { callId: 'call_one', question: '确认输入类型', checkpoint: pin } };
  store.transaction(tx => { tx.appendEvent(waiting); tx.applyEvent(target.spaceId, waiting.eventId); });
  const answer: Extract<RuntimeCommand, { type: 'execution.answer' }> = { ...start, commandId: 'command_answer', expectedRevision: store.getExecution(target.spaceId, execution.executionId)!.revision, type: 'execution.answer', payload: { callId: 'call_one', answer: '字符串' } };
  code(() => store.transaction(tx => tx.enqueueCommand({ ...answer, payload: { callId: 'call_wrong', answer: '字符串' } })), 'INPUT_MISMATCH');
  store.transaction(tx => tx.enqueueCommand(answer));
  code(() => store.transaction(tx => tx.enqueueCommand({ ...answer, commandId: 'second_answer', expectedRevision: answer.expectedRevision + 1 })), 'COMMAND_INTENT_CONFLICT');
  assert.equal(store.transaction(tx => tx.claimNext('worker_two', ['execution.answer'])), null);
  assert.equal(store.transaction(tx => tx.claimNext('worker_one', ['execution.answer']))?.command.commandId, answer.commandId);
});

test('finished observations preserve validation evidence without approving business tasks', options, async t => {
  const { store } = await fixture(t); running(store);
  const finished: RuntimeEventDraft = { ...started, eventId: 'event_finished', type: 'execution.finished', payload: { outcome: 'validation_passed', checkpoint: pin, artifacts: [pin], validation: pin } };
  store.transaction(tx => { tx.appendEvent(finished); tx.applyEvent(target.spaceId, finished.eventId); });
  assert.equal(store.getExecution(target.spaceId, execution.executionId)?.status, 'finished');
  assert.equal(store.getTask(target.spaceId, task.id)?.status, 'pending');
  assert.equal(store.appliedEvents(target.spaceId, execution.executionId).at(-1)?.type, 'execution.finished');
  code(() => store.transaction(tx => tx.appendEvent({ ...started, eventId: 'late_started' })), 'INVALID_STATE');
});

test('future database versions and modified migration records fail closed', options, async t => {
  const { store, directory } = await fixture(t); seed(store); store.close();
  const database = openDatabase(path.join(directory, 'platform.sqlite'));
  database.exec('PRAGMA user_version=99'); database.close();
  await assert.rejects(SqlitePlatformStore.open(directory), error => error instanceof TaskWeaveError && error.code === 'SQLITE_SCHEMA_MISMATCH');
  const changed = openDatabase(path.join(directory, 'platform.sqlite'));
  changed.exec("PRAGMA user_version=1; UPDATE schema_migrations SET checksum='changed'"); changed.close();
  await assert.rejects(SqlitePlatformStore.open(directory), error => error instanceof TaskWeaveError && error.code === 'SQLITE_SCHEMA_MISMATCH');
});
