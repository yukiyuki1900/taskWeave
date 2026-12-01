import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { ExecutionTarget, RuntimeCommand } from '@taskweave/contracts';
import { ArtifactService, RuntimeWorker, runtimeReport, sha256, TaskWeaveError } from '@taskweave/core';
import type { ModelProvider, ModelTurn } from '@taskweave/core/types';
import { LocalArtifactFiles } from '@taskweave/adapters';
import { SqlitePlatformStore } from '@taskweave/adapters/sqlite';
import { openDatabase } from '../../../packages/adapters/src/storage/sqlite/driver.ts';
import { main } from '../src/main.ts';
import { LocalRuntimeResolver } from '../src/profile.ts';

const [major, minor] = process.versions.node.split('.').map(Number);
const options = { skip: major > 22 || major === 22 && minor >= 13 ? false : 'Runtime integration requires Node 22.13+' };
function code(action: () => unknown, expected: string) { assert.throws(action, error => error instanceof TaskWeaveError && error.code === expected); }
function output() { const out: string[] = []; const errors: string[] = []; return { out, errors, io: { out: (text: string) => out.push(text), err: (text: string) => errors.push(text) } }; }
async function fixture(t: TestContext, config?: unknown) {
  const cache = path.join(process.cwd(), '.cache'); await mkdir(cache, { recursive: true });
  const directory = await mkdtemp(path.join(cache, 'runtime-test-')); const source = path.join(directory, 'source'); await mkdir(source);
  await writeFile(path.join(source, 'input.txt'), 'source');
  const recipe = path.join(directory, 'request.json'); await writeFile(recipe, JSON.stringify({ kind: 'document', goal: '生成说明文档', maxSteps: 10, ...(config ? { config } : {}) }));
  const state = path.join(directory, 'state'); const result = output();
  assert.equal(await main(['submit','--file',recipe,'--source',source,'--state',state,'--demo'], result.io), 0, result.errors.join('\n'));
  const submitted = JSON.parse(result.out[0]) as ExecutionTarget & { commandId: string };
  const target: ExecutionTarget = { spaceId: submitted.spaceId, taskId: submitted.taskId, executionId: submitted.executionId };
  const store = await SqlitePlatformStore.open(path.join(state, 'database')); t.after(() => store.close());
  const files = await LocalArtifactFiles.open(path.join(state, 'files'));
  const resolver = new LocalRuntimeResolver(files, true);
  const worker = (provider?: ModelProvider) => new RuntimeWorker(store, files, provider ? { resolve: async (...args) => ({ ...await resolver.resolve(...args), provider }) } : resolver, 'worker_fixture');
  return { directory, source, recipe, state, target, commandId: submitted.commandId, store, files, resolver, worker };
}
async function drain(worker: RuntimeWorker) { await worker.run(new AbortController().signal, { once: true, pollMs: 10 }); }
async function until(condition: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!condition()) { if (Date.now() > deadline) assert.fail('runtime did not reach expected state'); await new Promise(resolve => setTimeout(resolve, 5)); }
}
const write = (content = 'delivered'): ModelTurn => ({ content: '写文件', toolCalls: [{ id: 'write_one', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'README.md', content, expected_sha256: null }) } }], usage: { input: 12, output: 3 } });
function provider(turns: ModelTurn[]): ModelProvider {
  let index = 0;
  return { id: 'demo:v1', complete: async (_messages, _tools, signal) => { signal.throwIfAborted(); return turns[Math.min(index++, turns.length - 1)]; } };
}
function control(f: Awaited<ReturnType<typeof fixture>>, type: 'answer' | 'cancel', payload: { callId: string; answer: string } | { reason: string }): RuntimeCommand {
  const execution = f.store.getExecution(f.target.spaceId, f.target.executionId)!;
  const command = { protocolVersion: 1, commandId: type + '_' + sha256(JSON.stringify(payload)).slice(0, 24), target: f.target,
    expectedRevision: execution.revision, createdAt: new Date().toISOString(), type: type === 'answer' ? 'execution.answer' : 'execution.cancel', payload } as RuntimeCommand;
  f.store.transaction(tx => tx.enqueueCommand(command)); return command;
}

test('runtime runs Agent Loop, publishes immutable output and leaves business approval to Server', options, async t => {
  const f = await fixture(t); const worker = f.worker(provider([write(), { content: '完成', toolCalls: [], usage: { input: 20, output: 4 } }]));
  await drain(worker); assert.deepEqual(worker.errors, []);
  const execution = f.store.getExecution(f.target.spaceId, f.target.executionId)!;
  assert.equal(execution.status, 'finished');
  assert.equal(f.store.getTask(f.target.spaceId, f.target.taskId)?.status, 'pending');
  const delivery = f.store.getDelivery(f.target.spaceId, 'delivery_' + sha256(f.target.executionId).slice(0, 32))!;
  assert.equal(Buffer.from(await new ArtifactService(f.store, f.files).readArtifact(f.target.spaceId, delivery.id, 'README.md')).toString(), 'delivered');
  const report = runtimeReport(f.store, f.target);
  assert.equal(report.cost.inputTokens, 32); assert.equal(report.cost.outputTokens, 7); assert.equal(report.cost.modelCalls, 2); assert.equal(report.cost.toolCalls, 1);
  assert.equal(report.dataComplete, true); assert.equal(report.human.acceptanceRequests, 1);
  const events = f.store.appliedEvents(f.target.spaceId, f.target.executionId, 0, 500);
  assert.ok(events.some(event => event.type === 'tool.started')); assert.ok(events.some(event => event.type === 'tool.finished'));
  assert.equal(events.at(-1)?.type, 'execution.finished');
  assert.equal(f.store.getCommand(f.target.spaceId, f.commandId)?.receipt?.status, 'completed');
});

test('waiting input survives reopening and answer reuses the pinned checkpoint without repeating completed tools', options, async t => {
  const f = await fixture(t);
  const ask: ModelTurn = { content: '需要确认', toolCalls: [{ id: 'question_one', type: 'function', function: { name: 'ask_user', arguments: '{"question":"确认范围"}' } }], usage: { input: 1, output: 1 } };
  await drain(f.worker(provider([write(), ask])));
  assert.equal(f.store.getExecution(f.target.spaceId, f.target.executionId)?.status, 'waiting_input');
  const reopened = await SqlitePlatformStore.open(path.join(f.state, 'database')); t.after(() => reopened.close());
  const worker = new RuntimeWorker(reopened, f.files, { resolve: async (...args) => ({ ...await f.resolver.resolve(...args), provider: provider([{ content: '收到确认，完成', toolCalls: [], usage: { input: 2, output: 1 } }]) }) }, 'worker_fixture');
  const answer = control(f, 'answer', { callId: f.store.getExecution(f.target.spaceId, f.target.executionId)!.pendingInputCallId!, answer: '确认' });
  await drain(worker); assert.deepEqual(worker.errors, []);
  assert.equal(reopened.getExecution(f.target.spaceId, f.target.executionId)?.status, 'finished');
  assert.equal(reopened.getCommand(f.target.spaceId, answer.commandId)?.receipt?.status, 'completed');
  assert.equal(reopened.runtimeEffects(f.target.spaceId, f.target.executionId).filter(effect => effect.kind === 'tool').length, 1);
  const report = runtimeReport(reopened, f.target); assert.equal(report.human.inputRequests, 1); assert.equal(report.human.answers, 1);
});

test('a pending queued cancellation prevents any model call', options, async t => {
  const f = await fixture(t); let calls = 0;
  const cancel = control(f, 'cancel', { reason: '停止' });
  await drain(f.worker({ id: 'demo:v1', complete: async () => { calls++; return { content: '不应执行', toolCalls: [] }; } }));
  assert.equal(calls, 0); assert.equal(f.store.getExecution(f.target.spaceId, f.target.executionId)?.status, 'cancelled');
  assert.equal(f.store.getCommand(f.target.spaceId, cancel.commandId)?.receipt?.status, 'completed');
});

test('control polling cancels a model request while it is still pending', options, async t => {
  const f = await fixture(t); let entered = false;
  const worker = f.worker({ id: 'demo:v1', complete: async (_messages, _tools, signal) => {
    entered = true;
    return new Promise<ModelTurn>((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }); if (signal.aborted) reject(new Error('cancelled')); });
  } });
  await worker.pollOnce(); await until(() => entered);
  control(f, 'cancel', { reason: '用户取消' }); await worker.pollOnce(); await until(() => worker.activeCount === 0);
  assert.equal(f.store.getExecution(f.target.spaceId, f.target.executionId)?.status, 'cancelled');
  assert.equal(runtimeReport(f.store, f.target).cost.inputTokens, null);
});

test('cancelling a stable waiting-input execution does not start the model again', options, async t => {
  const f = await fixture(t);
  await drain(f.worker(provider([{ content: '询问', toolCalls: [{ id: 'question_one', type: 'function', function: { name: 'ask_user', arguments: '{"question":"是否继续"}' } }] }])));
  const cancel = control(f, 'cancel', { reason: '结束等待' });
  const worker = f.worker(); await drain(worker);
  assert.equal(f.store.getExecution(f.target.spaceId, f.target.executionId)?.status, 'cancelled');
  assert.equal(f.store.getCommand(f.target.spaceId, cancel.commandId)?.receipt?.status, 'completed');
  assert.equal(f.store.runtimeEffects(f.target.spaceId, f.target.executionId).filter(effect => effect.kind === 'model').length, 1);
});

test('recovery retires a claim and an unfinished effect; it never invokes the provider', options, async t => {
  const f = await fixture(t);
  const claimed = f.store.transaction(tx => tx.claimNext('worker_fixture'))!;
  const owner = f.store.getExecution(f.target.spaceId, f.target.executionId)!.ownership!;
  f.store.transaction(tx => {
    tx.openRuntimeSession(f.target, owner, claimed.command.commandId);
    tx.beginRuntimeEffect(f.target, owner, { key: 'tool_fixture', kind: 'tool', state: 'started', inputDigest: sha256('input'), startedAt: new Date().toISOString() });
  });
  const worker = f.worker(); assert.equal(worker.recoverInterrupted(), 1);
  assert.equal(f.store.getExecution(f.target.spaceId, f.target.executionId)?.status, 'unknown');
  assert.equal(f.store.getCommand(f.target.spaceId, claimed.command.commandId)?.receipt?.status, 'unknown');
  assert.equal(f.store.runtimeEffects(f.target.spaceId, f.target.executionId)[0].state, 'started');
  assert.equal(runtimeReport(f.store, f.target).dataComplete, false);
});

test('effect admission and receipts are space-scoped, content checked and transactional', options, async t => {
  const f = await fixture(t); const claimed = f.store.transaction(tx => tx.claimNext('worker_fixture'))!;
  const owner = f.store.getExecution(f.target.spaceId, f.target.executionId)!.ownership!;
  f.store.transaction(tx => tx.openRuntimeSession(f.target, owner, claimed.command.commandId));
  const effect = { key: 'check_fixture', kind: 'check' as const, state: 'started' as const, inputDigest: sha256('check'), startedAt: new Date().toISOString() };
  assert.throws(() => f.store.transaction(tx => { tx.beginRuntimeEffect(f.target, owner, effect); throw new Error('rollback'); }));
  assert.deepEqual(f.store.runtimeEffects(f.target.spaceId, f.target.executionId), []);
  f.store.transaction(tx => tx.beginRuntimeEffect(f.target, owner, effect));
  code(() => f.store.transaction(tx => tx.beginRuntimeEffect(f.target, owner, { ...effect, inputDigest: sha256('changed') })), 'EFFECT_CONTENT_CONFLICT');
  f.store.transaction(tx => tx.finishRuntimeEffect(f.target, owner, effect.key, effect.inputDigest, { state: 'finished', result: { status: 'passed' } }));
  code(() => f.store.transaction(tx => tx.finishRuntimeEffect(f.target, owner, effect.key, effect.inputDigest, { changed: true })), 'EFFECT_CONTENT_CONFLICT');
  assert.equal(f.store.getRuntimeSession('another_space', f.target.executionId), null);
  assert.deepEqual(f.store.runtimeEffects('another_space', f.target.executionId), []);
});

test('model usage missing is explicit rather than reported as zero', options, async t => {
  const f = await fixture(t); await drain(f.worker());
  const report = runtimeReport(f.store, f.target);
  assert.equal(report.status, 'finished'); assert.equal(report.cost.usageComplete, false);
  assert.equal(report.cost.inputTokens, null); assert.equal(report.dataComplete, false);
});

test('managed Agent execution rejects unplanned local child-task creation', options, async t => {
  const f = await fixture(t); let hidden = false;
  const custom: ModelProvider = { id: 'demo:v1', complete: async (messages, tools) => {
    hidden = !tools.some(tool => tool.function.name === 'create_task');
    if (!messages.some(message => message.role === 'assistant')) return { content: '尝试创建任务', toolCalls: [{ id: 'child_one', type: 'function', function: { name: 'create_task', arguments: '{"kind":"code","title":"子任务","goal":"不允许","acceptance_criteria":["完成"]}' } }] };
    return { content: '结束', toolCalls: [] };
  } };
  await drain(f.worker(custom)); assert.equal(hidden, true);
  const result = f.store.runtimeEffects(f.target.spaceId, f.target.executionId).find(effect => effect.kind === 'tool')!.result as { error: { code: string } };
  assert.equal(result.error.code, 'PLATFORM_MANAGED_TASK');
});

test('CLI run, report and trace work without opening a service port', options, async t => {
  const f = await fixture(t); const io = output();
  assert.equal(await main(['run','--state',f.state,'--worker','worker_fixture','--once','--demo'], io.io), 0, io.errors.join('\n'));
  assert.equal(await main(['report',f.target.executionId,'--space',f.target.spaceId,'--state',f.state], io.io), 0);
  assert.equal(JSON.parse(io.out[1]).status, 'finished');
  assert.equal(await main(['events',f.target.executionId,'--space',f.target.spaceId,'--state',f.state,'--trace'], io.io), 0);
  assert.ok(JSON.parse(io.out[2]).some((event: { type: string }) => event.type === 'model.started'));
  const artifactIO = output();
  assert.equal(await main(['artifacts',f.target.executionId,'--space',f.target.spaceId,'--state',f.state], artifactIO.io), 0);
  const delivered = JSON.parse(artifactIO.out[0]).artifacts[0];
  assert.equal(await main(['artifacts',f.target.executionId,'--space',f.target.spaceId,'--state',f.state,'--path',delivered.path], artifactIO.io), 0);
  assert.match(artifactIO.out[1], /TaskWeave/);
  const bad = output(); assert.equal(await main(['report',f.target.executionId,'--state',f.state], bad.io), 1);
});

test('CLI requires explicit recovery for an unsettled previous host', options, async t => {
  const f = await fixture(t); f.store.transaction(tx => tx.claimNext('worker_fixture'));
  const io = output();
  assert.equal(await main(['run','--state',f.state,'--worker','worker_fixture','--once','--demo'], io.io), 1);
  assert.equal(await main(['recover','--state',f.state,'--worker','worker_fixture'], io.io), 1);
  assert.equal(await main(['recover','--state',f.state,'--worker','worker_fixture','--confirm-stopped'], io.io), 0);
  assert.equal(f.store.getExecution(f.target.spaceId, f.target.executionId)?.status, 'unknown');
});

test('a changed host profile is rejected before any model invocation', options, async t => {
  const f = await fixture(t); const sessionCommand = f.store.getCommand(f.target.spaceId, f.commandId)!.command;
  assert.equal(sessionCommand.type, 'execution.start');
  const worker = new RuntimeWorker(f.store, f.files, { resolve: async () => { throw new TaskWeaveError('RUNTIME_PROFILE_MISMATCH', '配置变化'); } }, 'worker_fixture');
  await drain(worker);
  assert.equal(f.store.getExecution(f.target.spaceId, f.target.executionId)?.status, 'failed');
  assert.equal(f.store.runtimeEffects(f.target.spaceId, f.target.executionId).length, 0);
});

test('v2 databases migrate to runtime schema while retaining artifact and task rows', options, async t => {
  const f = await fixture(t); f.store.close();
  const database = openDatabase(path.join(f.state, 'database', 'platform.sqlite'));
  database.exec('DROP TABLE runtime_observations; DROP TABLE runtime_effects; DROP TABLE runtime_sessions; DELETE FROM schema_migrations WHERE version=3; PRAGMA user_version=2'); database.close();
  const reopened = await SqlitePlatformStore.open(path.join(f.state, 'database')); t.after(() => reopened.close());
  assert.equal(reopened.getExecution(f.target.spaceId, f.target.executionId)?.status, 'queued');
  assert.ok(reopened.getBaseline(f.target.spaceId, f.target.executionId));
  assert.deepEqual(reopened.runtimeEffects(f.target.spaceId, f.target.executionId), []);
});

test('session CAS and worker fencing reject writes without changing the checkpoint', options, async t => {
  const f = await fixture(t); const claimed = f.store.transaction(tx => tx.claimNext('worker_fixture'))!;
  const owner = f.store.getExecution(f.target.spaceId, f.target.executionId)!.ownership!;
  const session = f.store.transaction(tx => tx.openRuntimeSession(f.target, owner, claimed.command.commandId));
  const changed = { ...session, revision: 1, executionMs: 1 };
  f.store.transaction(tx => tx.saveRuntimeSession(changed, owner, 0));
  code(() => f.store.transaction(tx => tx.saveRuntimeSession(changed, owner, 0)), 'REVISION_CONFLICT');
  code(() => f.store.transaction(tx => tx.saveRuntimeSession({ ...changed, revision: 2 }, { ...owner, epoch: owner.epoch + 1 }, 1)), 'STALE_WORKER');
  assert.equal(f.store.getRuntimeSession(f.target.spaceId, f.target.executionId)?.revision, 1);
});

test('an interrupted check leaves the execution unknown and is never automatically run again', options, async t => {
  const f = await fixture(t, { version: 1, checks: { verify: { command: 'node', args: [] } }, validation: { document: { checks: ['verify'] } } });
  let runs = 0;
  const worker = new RuntimeWorker(f.store, f.files, { resolve: async (...args) => {
    const resolved = await f.resolver.resolve(...args);
    return { ...resolved, provider: provider([{ content: '检查交付', toolCalls: [], usage: { input: 1, output: 1 } }]), services: {
      ...resolved.services, checkRunner: { prepare: async () => ({ run: async () => { runs++; throw new Error('lost command result'); } }) }
    } };
  } }, 'worker_fixture');
  await drain(worker);
  assert.equal(runs, 1); assert.equal(f.store.getExecution(f.target.spaceId, f.target.executionId)?.status, 'unknown');
  assert.ok(f.store.runtimeEffects(f.target.spaceId, f.target.executionId).some(effect => effect.kind === 'check' && effect.state === 'started'));
  await drain(worker); assert.equal(runs, 1);
});

test('a tampered waiting-input checkpoint is rejected before the model or any tool resumes', options, async t => {
  const f = await fixture(t);
  await drain(f.worker(provider([{ content: '询问', toolCalls: [{ id: 'question_one', type: 'function', function: { name: 'ask_user', arguments: '{"question":"确认"}' } }] }])));
  const checkpoint = f.store.getRuntimeSession(f.target.spaceId, f.target.executionId)!.checkpoint!;
  await writeFile(path.join(f.state, 'files', 'spaces', sha256(f.target.spaceId), 'blobs', checkpoint.sha256), '{}');
  control(f, 'answer', { callId: f.store.getExecution(f.target.spaceId, f.target.executionId)!.pendingInputCallId!, answer: '确认' }); let calls = 0;
  await drain(f.worker({ id: 'demo:v1', complete: async () => { calls++; return { content: '不应到达', toolCalls: [] }; } }));
  assert.equal(calls, 0); assert.equal(f.store.getExecution(f.target.spaceId, f.target.executionId)?.status, 'failed');
  assert.equal(runtimeReport(f.store, f.target).failureCode, 'BLOB_CONTENT_CONFLICT');
});

test('provider failure retains a typed reason and incomplete usage', options, async t => {
  const f = await fixture(t);
  await drain(f.worker({ id: 'demo:v1', complete: async () => { throw new TaskWeaveError('PROVIDER_HTTP', 'HTTP 400'); } }));
  const report = runtimeReport(f.store, f.target);
  assert.equal(report.status, 'failed'); assert.equal(report.failureCode, 'PROVIDER_HTTP'); assert.equal(report.cost.inputTokens, null);
  const event = f.store.appliedEvents(f.target.spaceId, f.target.executionId, 0, 500).at(-1)!;
  assert.equal(event.type, 'execution.failed'); if (event.type === 'execution.failed') assert.equal(event.payload.code, 'provider');
});

test('repeated provider question IDs use different platform intents while preserving model history IDs', options, async t => {
  const f = await fixture(t); const rawId = 'provider/' + 'a'.repeat(180);
  const ask: ModelTurn = { content: '再次确认', toolCalls: [{ id: rawId, type: 'function', function: { name: 'ask_user', arguments: '{"question":"确认范围"}' } }] };
  await drain(f.worker(provider([ask])));
  const first = f.store.getExecution(f.target.spaceId, f.target.executionId)!.pendingInputCallId!;
  assert.match(first, /^input_[a-f0-9]{64}$/);
  control(f, 'answer', { callId: first, answer: '第一次确认' }); await drain(f.worker(provider([ask])));
  const second = f.store.getExecution(f.target.spaceId, f.target.executionId)!.pendingInputCallId!;
  assert.notEqual(second, first);
  control(f, 'answer', { callId: second, answer: '第二次确认' });
  let observedRawId = false;
  await drain(f.worker({ id: 'demo:v1', complete: async messages => {
    observedRawId = messages.filter(message => message.role === 'tool').every(message => message.tool_call_id === rawId);
    return { content: '完成', toolCalls: [] };
  } }));
  assert.equal(observedRawId, true); assert.equal(f.store.getExecution(f.target.spaceId, f.target.executionId)?.status, 'finished');
  assert.equal(runtimeReport(f.store, f.target).human.answers, 2);
});
