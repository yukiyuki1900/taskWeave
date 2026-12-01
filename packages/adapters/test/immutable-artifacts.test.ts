import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { ExecutionRecord, ExecutionTarget, PlatformTask, RuntimeCommand } from '@taskweave/contracts';
import { ArtifactService, artifactPath, makeSnapshot, sha256, snapshotChanges, TaskWeaveError } from '@taskweave/core';
import { LocalArtifactFiles } from '../src/storage/artifacts/files.ts';
import { SqlitePlatformStore } from '../src/storage/sqlite/index.ts';
import { openDatabase } from '../src/storage/sqlite/driver.ts';

const [major, minor] = process.versions.node.split('.').map(Number);
const options = { skip: major > 22 || major === 22 && minor >= 13 ? false : 'SQLite integration requires Node 22.13+' };
const time = '2026-11-13T00:00:00.000Z';
const pin = { id: 'config', version: '1', sha256: 'a'.repeat(64) };
const target: ExecutionTarget = { spaceId: 'space_a', taskId: 'task_a', executionId: 'execution_a' };
const owner = { workerId: 'worker_a', epoch: 1 };
function code(action: () => unknown, expected: string): void {
  assert.throws(action, error => error instanceof TaskWeaveError && error.code === expected);
}
function reject(expected: string) { return (error: unknown) => error instanceof TaskWeaveError && error.code === expected; }
async function filesFixture() {
  const cache = path.join(process.cwd(), '.cache'); await mkdir(cache, { recursive: true });
  // Keep failure evidence under the task's cache; never recursively delete a workspace.
  const directory = await mkdtemp(path.join(cache, 'immutable-test-'));
  const source = path.join(directory, 'source'); await mkdir(source);
  const files = await LocalArtifactFiles.open(path.join(directory, 'files'));
  return { directory, source, files };
}
function seed(store: SqlitePlatformStore, value = target) {
  const task: PlatformTask = { id: value.taskId, spaceId: value.spaceId, ownerId: 'user_a', kind: 'code', goal: '生成说明', acceptanceCriteria: [], status: 'pending', revision: 0, ...(value.workflow ? { workflow: value.workflow } : {}) };
  const execution: ExecutionRecord = { ...value, requestedBy: 'user_a', status: 'queued', revision: 0, lastEventSeq: 0, createdAt: time, updatedAt: time };
  store.transaction(tx => { if (value.workflow) tx.setNodeHead({ ...value.workflow, spaceId: value.spaceId, revision: 0 }, null); tx.createTask(task); tx.createExecution(execution, 0); });
}
async function fixture(t: TestContext, value = target) {
  const f = await filesFixture();
  const store = await SqlitePlatformStore.open(path.join(f.directory, 'database'));
  t.after(() => store.close()); seed(store, value);
  return { ...f, store, service: new ArtifactService(store, f.files) };
}
function revision(store: SqlitePlatformStore, value = target) { return store.getExecution(value.spaceId, value.executionId)!.revision; }
function start(store: SqlitePlatformStore, value = target) {
  const baseline = store.getBaseline(value.spaceId, value.executionId)!;
  const command: RuntimeCommand = { protocolVersion: 1, commandId: 'start_' + value.executionId, target: value, type: 'execution.start', expectedRevision: revision(store, value), createdAt: time,
    payload: { task: { kind: 'code', goal: '生成说明', acceptanceCriteria: [] }, agent: pin, model: pin, executionConfig: pin,
      workspace: { id: value.executionId, base: { id: baseline.id, version: '1', sha256: baseline.snapshotId } }, resources: [], budget: { maxSteps: 10, timeoutMs: 60000 } } };
  store.transaction(tx => { tx.enqueueCommand(command); tx.claimNext(owner.workerId); tx.appendEvent({ protocolVersion: 1, eventId: 'started_' + value.executionId, target: value, ownership: owner, createdAt: time, type: 'execution.started', payload: {} }); tx.applyEvent(value.spaceId, 'started_' + value.executionId); });
}
function finish(store: SqlitePlatformStore, value = target) {
  store.transaction(tx => { tx.appendEvent({ protocolVersion: 1, eventId: 'finished_' + value.executionId, target: value, ownership: owner, createdAt: time, type: 'execution.finished', payload: { outcome: 'validation_passed', checkpoint: pin, artifacts: [pin], validation: pin } }); tx.applyEvent(value.spaceId, 'finished_' + value.executionId); });
}
async function prepared(t: TestContext, value = target) {
  const f = await fixture(t, value); await writeFile(path.join(f.source, 'README.md'), 'original');
  const source = await f.service.captureSource(value.spaceId, f.source);
  const request = { target: value, baselineId: 'baseline_' + value.executionId, sourceSnapshotId: source.id, expectedRevision: 0 };
  const attempt = await f.service.prepareAttempt(request);
  return { ...f, snapshot: source, request, ...attempt };
}

test('snapshot encoding is deterministic, bounded and rejects portable path collisions', () => {
  const file = { path: 'b.txt', sha256: sha256('b'), bytes: 1 };
  const a = { ...file, path: 'a.txt' };
  assert.equal(makeSnapshot('space_a', [file, a]).id, makeSnapshot('space_a', [a, file]).id);
  for (const name of ['../a', '/a', 'a\\b', 'a//b', 'C:/a', 'CON', 'a.', 'a?b']) code(() => artifactPath(name), 'INVALID_ARTIFACT_PATH');
  code(() => makeSnapshot('space_a', [a, { ...a, path: 'A.txt' }]), 'SNAPSHOT_PATH_CONFLICT');
  code(() => makeSnapshot('space_a', [{ ...a, path: 'a' }, { ...a, path: 'A/b' }]), 'SNAPSHOT_PATH_CONFLICT');
  code(() => makeSnapshot('space_a', [{ ...a, path: 'Dir/a' }, { ...a, path: 'dir/b' }]), 'SNAPSHOT_PATH_CONFLICT');
  code(() => makeSnapshot('space_a', [{ ...a, bytes: 9 * 1024 * 1024 }]), 'SNAPSHOT_LIMIT');
});

test('change manifests record additions, modifications and deletions', () => {
  const file = (name: string, text: string) => ({ path: name, sha256: sha256(text), bytes: text.length });
  const before = makeSnapshot('space_a', [file('old', 'a'), file('changed', 'a')]);
  const after = makeSnapshot('space_a', [file('new', 'b'), file('changed', 'b')]);
  assert.deepEqual(snapshotChanges(before, after).map(item => [item.path, item.kind]), [['changed', 'modified'], ['new', 'added'], ['old', 'deleted']]);
});

test('capture excludes internal state and credentials; attempts copy bytes without sharing inodes', async () => {
  const f = await filesFixture(); await writeFile(path.join(f.source, 'README.md'), 'original');
  await writeFile(path.join(f.source, '.env'), 'not copied'); await writeFile(path.join(f.source, '.env.example'), 'MODEL=');
  await mkdir(path.join(f.source, '.taskweave')); await writeFile(path.join(f.source, '.taskweave', 'private'), 'private');
  const snapshot = await f.files.capture(target.spaceId, f.source);
  assert.deepEqual(snapshot.files.map(file => file.path), ['.env.example', 'README.md']);
  const first = await f.files.materialize(target, snapshot);
  const second = await f.files.materialize({ ...target, executionId: 'execution_b' }, snapshot);
  await writeFile(path.join(first, 'README.md'), 'changed');
  assert.equal(await readFile(path.join(second, 'README.md'), 'utf8'), 'original');
  assert.equal(Buffer.from(await f.files.read(target.spaceId, sha256('original'))).toString(), 'original');
  await assert.rejects(f.files.materialize(target, snapshot));
  await assert.rejects(f.files.verifyAttempt({ ...target, taskId: 'wrong_task' }, snapshot.id), reject('ATTEMPT_BINDING_CONFLICT'));
});

test('symlinks and file tampering fail closed rather than changing historical bytes', async () => {
  const f = await filesFixture(); await writeFile(path.join(f.source, 'README.md'), 'original');
  await symlink(path.join(f.source, 'README.md'), path.join(f.source, 'link'));
  await assert.rejects(f.files.capture(target.spaceId, f.source), reject('ARTIFACT_PATH_DENIED'));
  await unlink(path.join(f.source, 'link'));
  const snapshot = await f.files.capture(target.spaceId, f.source);
  const blob = path.join(f.directory, 'files', 'spaces', sha256(target.spaceId), 'blobs', sha256('original'));
  await chmod(blob, 0o600); await writeFile(blob, 'tampered');
  await assert.rejects(f.files.verify(snapshot), reject('BLOB_CONTENT_CONFLICT'));
  await assert.rejects(f.files.read('space_b', sha256('original')));
});

test('baselines pin source, context and target; identical preparation is idempotent', options, async t => {
  const f = await prepared(t);
  await writeFile(path.join(f.source, 'README.md'), 'later source');
  assert.equal(await readFile(path.join(f.directory, 'README.md'), 'utf8'), 'original');
  assert.equal((await f.service.prepareAttempt(f.request)).directory, f.directory);
  assert.equal(revision(f.store), 1);
  await assert.rejects(f.service.prepareAttempt({ ...f.request, context: [pin] }), reject('BASELINE_CONTENT_CONFLICT'));
  assert.equal(f.store.getBaseline('space_b', target.executionId), null);
});

test('baseline and snapshot metadata roll back together on a CAS failure', options, async t => {
  const f = await prepared(t);
  const source = makeSnapshot(target.spaceId, []);
  code(() => f.store.transaction(tx => { tx.registerSnapshot(source); tx.bindBaseline({ ...f.baseline, id: 'another_baseline' }, 0); }), 'BASELINE_CONTENT_CONFLICT');
  assert.equal(f.store.getSnapshot(target.spaceId, source.id), null);
});

test('published delivery preserves immutable bytes and records whole-workspace changes', options, async t => {
  const f = await prepared(t); start(f.store);
  await writeFile(path.join(f.directory, 'README.md'), 'delivered');
  await writeFile(path.join(f.directory, 'extra.txt'), 'extra');
  const request = { target, deliveryId: 'delivery_a', paths: ['README.md'], ownership: owner, expectedRevision: revision(f.store) };
  const delivery = await f.service.publish(request);
  assert.equal((await f.service.publish(request)).id, delivery.id);
  assert.deepEqual(delivery.changes.map(item => item.path), ['README.md', 'extra.txt']);
  assert.equal(delivery.artifacts.length, 1);
  await writeFile(path.join(f.directory, 'README.md'), 'late worker write');
  assert.equal(Buffer.from(await f.files.read(target.spaceId, delivery.artifacts[0].blobId)).toString(), 'delivered');
  await assert.rejects(f.service.publish(request), reject('DELIVERY_CONTENT_CONFLICT'));
  assert.equal(f.store.getDelivery('space_b', delivery.id), null);
});

test('publishing rejects wrong worker, stale revision and superseded workflow attempts', options, async t => {
  const value = { ...target, workflow: { runId: 'run_a', nodeId: 'code', attemptId: 'attempt_a' } };
  const f = await prepared(t, value); start(f.store, value);
  const request = { target: value, deliveryId: 'delivery_a', paths: ['README.md'], ownership: owner, expectedRevision: revision(f.store, value) };
  await assert.rejects(f.service.publish({ ...request, ownership: { ...owner, epoch: 2 } }), reject('STALE_WORKER'));
  await assert.rejects(f.service.publish({ ...request, expectedRevision: 0 }), reject('REVISION_CONFLICT'));
  f.store.transaction(tx => tx.setNodeHead({ ...value.workflow, spaceId: value.spaceId, attemptId: 'attempt_b', revision: 1 }, 0));
  await assert.rejects(f.service.publish(request), reject('STALE_EXECUTION'));
  assert.equal(f.store.getDelivery(value.spaceId, request.deliveryId), null);
});

test('confirmation pins exact bytes, increments task revision and does not approve the task', options, async t => {
  const f = await prepared(t); start(f.store);
  const delivery = await f.service.publish({ target, deliveryId: 'delivery_a', paths: ['README.md'], ownership: owner, expectedRevision: revision(f.store) });
  const request = { target, approvalId: 'approval_a', deliveryId: delivery.id, decidedBy: 'user_a', expectedTaskRevision: 1, expectedExecutionRevision: revision(f.store) };
  await assert.rejects(f.service.confirm(request), reject('INVALID_STATE'));
  finish(f.store); request.expectedExecutionRevision = revision(f.store);
  await assert.rejects(f.service.confirm({ ...request, expectedTaskRevision: 0 }), reject('REVISION_CONFLICT'));
  const approval = await f.service.confirm(request);
  assert.deepEqual(await f.service.confirm(request), approval);
  assert.equal(f.store.getTask(target.spaceId, target.taskId)?.revision, 2);
  assert.equal(f.store.getTask(target.spaceId, target.taskId)?.status, 'pending');
  const snapshot = f.store.getSnapshot(target.spaceId, delivery.snapshotId)!;
  assert.equal(snapshot.files[0].sha256, sha256('original'));
});

test('downstream inputs copy only confirmed files and reject conflicting source paths', options, async t => {
  const f = await prepared(t); start(f.store);
  await writeFile(path.join(f.directory, 'README.md'), 'approved');
  await writeFile(path.join(f.directory, 'private.txt'), 'not delivered');
  const delivery = await f.service.publish({ target, deliveryId: 'delivery_a', paths: ['README.md'], ownership: owner, expectedRevision: revision(f.store) });
  finish(f.store);
  await f.service.confirm({ target, approvalId: 'approval_a', deliveryId: delivery.id, decidedBy: 'user_a', expectedTaskRevision: 1, expectedExecutionRevision: revision(f.store) });
  const next = { ...target, taskId: 'task_b', executionId: 'execution_b' }; seed(f.store, next);
  const source = makeSnapshot(target.spaceId, []); await f.files.saveSnapshot(source); f.store.transaction(tx => tx.registerSnapshot(source));
  const request = { target: next, baselineId: 'baseline_b', sourceSnapshotId: source.id, upstreamApprovalIds: ['approval_a'], expectedRevision: 0 };
  await assert.rejects(f.service.prepareAttempt({ ...request, sourceSnapshotId: f.snapshot.id }), reject('BASELINE_PATH_CONFLICT'));
  const prepared = await f.service.prepareAttempt(request);
  assert.equal(await readFile(path.join(prepared.directory, 'README.md'), 'utf8'), 'approved');
  await assert.rejects(readFile(path.join(prepared.directory, 'private.txt')));
  assert.equal(f.store.getBaseline(target.spaceId, next.executionId)?.upstreamApprovalIds[0], 'approval_a');
});

test('migration upgrades v1 without rewriting tasks, rejects future or changed migrations', options, async t => {
  const f = await fixture(t); f.store.close();
  const filename = path.join(f.directory, 'database', 'platform.sqlite');
  const old = openDatabase(filename);
  old.exec('DROP TABLE runtime_observations; DROP TABLE runtime_effects; DROP TABLE runtime_sessions; DROP TABLE artifact_approvals; DROP TABLE artifact_deliveries; DROP TABLE input_baselines; DROP TABLE content_snapshots; DELETE FROM schema_migrations WHERE version>1; PRAGMA user_version=1'); old.close();
  const upgraded = await SqlitePlatformStore.open(path.join(f.directory, 'database')); t.after(() => upgraded.close());
  assert.equal(upgraded.getTask(target.spaceId, target.taskId)?.currentExecutionId, target.executionId);
  assert.equal(upgraded.getBaseline(target.spaceId, target.executionId), null); upgraded.close();
  const broken = openDatabase(filename); broken.exec("UPDATE schema_migrations SET checksum='changed' WHERE version=2"); broken.close();
  await assert.rejects(SqlitePlatformStore.open(path.join(f.directory, 'database')), reject('SQLITE_SCHEMA_MISMATCH'));
});

test('a failed final CAS leaves no ready database reference; partial directories are not adopted', options, async t => {
  const f = await fixture(t); await writeFile(path.join(f.source, 'README.md'), 'original');
  const snapshot = await f.service.captureSource(target.spaceId, f.source);
  const request = { target, baselineId: 'baseline_a', sourceSnapshotId: snapshot.id, expectedRevision: 99 };
  await assert.rejects(f.service.prepareAttempt(request), reject('REVISION_CONFLICT'));
  assert.equal(f.store.getBaseline(target.spaceId, target.executionId), null);
  assert.equal(revision(f.store), 0);
  await assert.rejects(f.service.prepareAttempt({ ...request, expectedRevision: 0 }));
  assert.equal(await readFile(path.join(f.files.attemptDirectory(target), 'README.md'), 'utf8'), 'original');
});

test('metadata admission checks change evidence; late duplicate IDs never mutate previous delivery', options, async t => {
  const f = await prepared(t); start(f.store);
  const delivery = await f.service.publish({ target, deliveryId: 'delivery_a', paths: ['README.md'], ownership: owner, expectedRevision: revision(f.store) });
  code(() => f.store.transaction(tx => tx.publishDelivery({ ...delivery, changes: [{ path: 'README.md', kind: 'deleted', before: sha256('original') }] }, owner, revision(f.store))), 'DELIVERY_CONTENT_CONFLICT');
  code(() => f.store.transaction(tx => tx.publishDelivery({ ...delivery, id: 'delivery_b', changes: [{ path: 'README.md', kind: 'deleted', before: sha256('original') }] }, owner, revision(f.store))), 'CHANGE_MANIFEST_CONFLICT');
  await writeFile(path.join(f.directory, 'README.md'), 'changed after delivery');
  assert.equal(Buffer.from(await f.service.readArtifact(target.spaceId, delivery.id, 'README.md')).toString(), 'original');
  assert.deepEqual(f.store.getDelivery(target.spaceId, delivery.id), delivery);
});

test('SQLite baseline binding prevents an unrelated workspace reference in start commands', options, async t => {
  const f = await prepared(t);
  const command: RuntimeCommand = { protocolVersion: 1, commandId: 'wrong_baseline_start', target, type: 'execution.start', expectedRevision: revision(f.store), createdAt: time,
    payload: { task: { kind: 'code', goal: '生成说明', acceptanceCriteria: [] }, agent: pin, model: pin, executionConfig: pin, workspace: { id: target.executionId, base: pin }, resources: [], budget: { maxSteps: 10, timeoutMs: 60000 } } };
  code(() => f.store.transaction(tx => tx.enqueueCommand(command)), 'BASELINE_CONTENT_CONFLICT');
  assert.equal(f.store.getCommand(target.spaceId, command.commandId), null);
  assert.equal(revision(f.store), 1);
});
