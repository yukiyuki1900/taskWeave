import { randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { ExecutionTarget, PlatformTask, RuntimeCommand, TaskKind } from '@taskweave/contracts';
import { ArtifactService, errorMessage, isTaskKind, parseConfig, RuntimeWorker, runtimeReport, runtimeDeliveryId, sha256, TaskWeaveError } from '@taskweave/core';
import { FileWorkspaceLock, LocalArtifactFiles } from '@taskweave/adapters';
import { SqlitePlatformStore } from '@taskweave/adapters/sqlite';
import { LocalRuntimeResolver, pinProfile } from './profile.ts';

export interface RuntimeIO { out(value: string): void; err(value: string): void }
const ioDefault: RuntimeIO = { out: value => console.log(value), err: value => console.error(value) };
const HELP = `TaskWeave Runtime（同机 SQLite，要求 Node 22.13+）
  submit --file <request.json> --source <目录> --state <目录> [--space local] [--demo]
  run --state <目录> [--worker local-runtime] [--once] [--demo]
  answer <executionId> --space <spaceId> --call <callId> --answer <内容> --state <目录>
  cancel <executionId> --space <spaceId> --reason <原因> --state <目录>
  report <executionId> --space <spaceId> --state <目录>
  events <executionId> --space <spaceId> --state <目录> [--after 0] [--trace]
  artifacts <executionId> --space <spaceId> --state <目录> [--path <交付路径>]
  recover --state <目录> --worker <原 workerId> --confirm-stopped
submit/answer/cancel 是可信宿主操作入口；不是无认证的远程 API。
run 只轮询数据库，不监听端口。--once 处理可领取任务后退出，等待人工输入不会阻塞退出。`;
const id = (prefix: string) => prefix + randomUUID().replaceAll('-', '');
function fail(message: string): never { throw new TaskWeaveError('INVALID_RUNTIME_OPTION', message); }
function numeric(value: string | undefined, fallback: number, max: number, min = 0): number {
  const result = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(result) || result < min || result > max) fail('数字选项超出允许范围'); return result;
}
async function request(filename: string): Promise<Record<string, unknown>> {
  const info = await lstat(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 65536) fail('请求必须是最多 64 KiB 的普通 JSON 文件');
  const raw: unknown = JSON.parse(await readFile(filename, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !['kind','goal','acceptanceCriteria','maxSteps','timeoutMs','config'].includes(key))) fail('请求字段无效');
  return raw as Record<string, unknown>;
}
export async function main(argv: string[], io: RuntimeIO = ioDefault): Promise<number> {
  let store: SqlitePlatformStore | undefined;
  try {
    const parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, options: {
      state: { type: 'string' }, source: { type: 'string' }, file: { type: 'string' }, space: { type: 'string' },
      worker: { type: 'string' }, call: { type: 'string' }, answer: { type: 'string' }, reason: { type: 'string' },
      revision: { type: 'string' }, after: { type: 'string' }, demo: { type: 'boolean' }, once: { type: 'boolean' },
      path: { type: 'string' },
      trace: { type: 'boolean' }, 'confirm-stopped': { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
    } });
    if (parsed.values.help || !parsed.positionals.length) { io.out(HELP); return 0; }
    const [command, executionId, ...extra] = parsed.positionals; const flags = parsed.values;
    const allowed: Record<string, string[]> = {
      submit: ['file','source','space','demo'], run: ['worker','demo','once'], answer: ['space','call','answer','revision'],
      cancel: ['space','reason','revision'], report: ['space'], events: ['space','after','trace'], artifacts: ['space','path'], recover: ['worker','confirm-stopped']
    };
    const needsId = ['answer','cancel','report','events','artifacts'].includes(command);
    if (!allowed[command] || extra.length || Boolean(executionId) !== needsId || !flags.state) fail('命令、执行 ID 或 --state 无效，查看 --help');
    for (const [name, value] of Object.entries(flags)) if (value !== undefined && name !== 'state' && !allowed[command].includes(name)) fail('当前命令不支持该选项');
    if (command === 'submit' && (!flags.file || !flags.source)) fail('submit 需要 --file 和 --source');
    if (needsId && !flags.space) fail('必须显式指定 --space');
    if (command === 'answer' && (!flags.call || !flags.answer?.trim())) fail('answer 需要 --call 和非空 --answer');
    if (command === 'cancel' && !flags.reason?.trim()) fail('cancel 需要非空 --reason');
    if (command === 'recover' && (!flags.worker || !flags['confirm-stopped'])) fail('recover 需要原 --worker 和 --confirm-stopped，先确认旧宿主及子进程已退出');
    const state = path.resolve(flags.state);
    store = await SqlitePlatformStore.open(path.join(state, 'database'));
    const files = await LocalArtifactFiles.open(path.join(state, 'files'));
    const spaceId = flags.space ?? 'local';
    if (command === 'submit') {
      const raw = await request(flags.file!);
      if (!isTaskKind(raw.kind) || typeof raw.goal !== 'string' || !raw.goal.trim() || raw.goal.length > 20000) fail('kind 或 goal 无效');
      const kind: TaskKind = raw.kind;
      const criteria = raw.acceptanceCriteria ?? [];
      if (!Array.isArray(criteria) || criteria.length > 30 || criteria.some(value => typeof value !== 'string' || !value.trim() || value.length > 2000)) fail('acceptanceCriteria 无效');
      const maxSteps = raw.maxSteps === undefined ? 24 : raw.maxSteps;
      const timeoutMs = raw.timeoutMs === undefined ? 300000 : raw.timeoutMs;
      if (!Number.isSafeInteger(maxSteps) || Number(maxSteps) < 1 || Number(maxSteps) > 200 || !Number.isSafeInteger(timeoutMs) || Number(timeoutMs) < 1 || Number(timeoutMs) > 3600000) fail('任务预算无效');
      const config = parseConfig(raw.config ?? { version: 1 });
      const refs = await pinProfile(files, spaceId, kind, config, Boolean(flags.demo));
      const artifacts = new ArtifactService(store, files);
      const source = await artifacts.captureSource(spaceId, path.resolve(flags.source!));
      const target: ExecutionTarget = { spaceId, taskId: id('task_'), executionId: id('exec_') };
      const task: PlatformTask = { id: target.taskId, spaceId, ownerId: 'local-operator', kind, goal: raw.goal, acceptanceCriteria: criteria as string[], status: 'pending', revision: 0 };
      const now = new Date().toISOString();
      store.transaction(tx => { tx.createTask(task); tx.createExecution({ ...target, requestedBy: task.ownerId, status: 'queued', revision: 0, lastEventSeq: 0, createdAt: now, updatedAt: now }, 0); });
      const { baseline } = await artifacts.prepareAttempt({ target, baselineId: 'baseline_' + sha256(target.executionId).slice(0, 32), sourceSnapshotId: source.id,
        context: [refs.agent, refs.model, refs.executionConfig], expectedRevision: 0 });
      const start: RuntimeCommand = { protocolVersion: 1, commandId: id('command_'), target, expectedRevision: store.getExecution(spaceId, target.executionId)!.revision,
        createdAt: new Date().toISOString(), type: 'execution.start', payload: { task: { kind, goal: task.goal, acceptanceCriteria: task.acceptanceCriteria }, ...refs,
          workspace: { id: target.executionId, base: { id: baseline.id, version: '1', sha256: baseline.snapshotId } }, resources: [], budget: { maxSteps: Number(maxSteps), timeoutMs: Number(timeoutMs) } } };
      store.transaction(tx => tx.enqueueCommand(start));
      io.out(JSON.stringify({ ...target, commandId: start.commandId, workspaceStrategy: 'copy' }, null, 2)); return 0;
    }
    if (command === 'run' || command === 'recover') {
      const workerId = flags.worker ?? 'local-runtime'; const lock = new FileWorkspaceLock(path.join(state, 'runtime.lock'));
      if (command === 'recover') await lock.unlock();
      return await lock.withLock(async () => {
        const worker = new RuntimeWorker(store!, files, new LocalRuntimeResolver(files, Boolean(flags.demo)), workerId);
        if (command === 'recover') { io.out(JSON.stringify({ retired: worker.recoverInterrupted() })); return 0; }
        if (worker.requiresRecovery()) throw new TaskWeaveError('RUNTIME_RECOVERY_REQUIRED', '发现未收口执行，确认旧宿主与子进程退出后使用 recover');
        const controller = new AbortController(); const stop = () => controller.abort();
        process.once('SIGINT', stop); process.once('SIGTERM', stop);
        try { await worker.run(controller.signal, { once: Boolean(flags.once) }); io.out(JSON.stringify({ stopped: true, errors: worker.errors })); return worker.errors.length ? 1 : 0; }
        finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
      });
    }
    const execution = store.getExecution(spaceId, executionId!);
    if (!execution) fail('当前空间没有该执行');
    if (command === 'report') { io.out(JSON.stringify(runtimeReport(store, execution), null, 2)); return 0; }
    if (command === 'artifacts') {
      const delivery = store.getDelivery(spaceId, runtimeDeliveryId(executionId!));
      if (!delivery) fail('当前执行还没有发布产物');
      if (flags.path === undefined) io.out(JSON.stringify(delivery, null, 2));
      else {
        const bytes = await new ArtifactService(store, files).readArtifact(spaceId, delivery.id, flags.path);
        if (bytes.byteLength > 1_048_576) fail('文本预览最多 1 MiB');
        io.out(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      }
      return 0;
    }
    if (command === 'events') {
      const after = numeric(flags.after, 0, Number.MAX_SAFE_INTEGER);
      io.out(JSON.stringify(flags.trace ? store.runtimeObservations(spaceId, executionId!, after, 500) : store.appliedEvents(spaceId, executionId!, after, 500), null, 2)); return 0;
    }
    const control: RuntimeCommand = { protocolVersion: 1, commandId: id('command_'), target: { spaceId, taskId: execution.taskId, executionId: executionId!, ...(execution.workflow ? { workflow: execution.workflow } : {}) },
      expectedRevision: numeric(flags.revision, execution.revision, Number.MAX_SAFE_INTEGER), createdAt: new Date().toISOString(),
      ...(command === 'answer' ? { type: 'execution.answer' as const, payload: { callId: flags.call!, answer: flags.answer! } } : { type: 'execution.cancel' as const, payload: { reason: flags.reason! } }) };
    io.out(JSON.stringify(store.transaction(tx => tx.enqueueCommand(control)), null, 2)); return 0;
  } catch (error) { io.err(`TaskWeave Runtime: ${errorMessage(error)}`); return 1; }
  finally { store?.close(); }
}
