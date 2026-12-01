import type { ExecutionTarget, PinnedReference, RuntimeEffect, RuntimeObservation, RuntimeSession, WorkerOwnership, WorkflowEvent, WorkflowRun } from '@taskweave/contracts';
import type { ArtifactFiles, ModelProvider, PlatformStore, RuntimeServices, StateStore, WorkspaceLock } from '../ports/index.ts';
import type { ModelTurn, Task, TaskEvent, ToolResult } from '../types.ts';
import { artifactFailure } from '../artifacts/snapshot.ts';
import { sha256 } from '../hash.ts';

export function assertRuntimeOwner(store: PlatformStore, target: ExecutionTarget, owner: WorkerOwnership): void {
  const execution = store.getExecution(target.spaceId, target.executionId);
  const task = store.getTask(target.spaceId, target.taskId);
  if (!execution || !task || execution.taskId !== target.taskId || task.currentExecutionId !== target.executionId
    || !equalWorkflow(execution.workflow, target.workflow)
    || !equalWorkflow(task.workflow, target.workflow)
    || target.workflow && store.getNodeHead(target.spaceId, target.workflow.runId, target.workflow.nodeId)?.attemptId !== target.workflow.attemptId) artifactFailure('STALE_EXECUTION');
  if (!execution.ownership || execution.ownership.workerId !== owner.workerId || execution.ownership.epoch !== owner.epoch) artifactFailure('STALE_WORKER');
  if (!['queued','running','waiting_input'].includes(execution.status)) artifactFailure('INVALID_STATE');
}
export async function saveRuntimeBlob(files: ArtifactFiles, spaceId: string, value: unknown): Promise<PinnedReference> {
  const saved = await files.put(spaceId, Buffer.from(JSON.stringify(value)));
  return { id: saved.sha256, version: '1', sha256: saved.sha256 };
}
function equalWorkflow(a: ExecutionTarget['workflow'], b: ExecutionTarget['workflow']): boolean {
  return a?.runId === b?.runId && a?.nodeId === b?.nodeId && a?.attemptId === b?.attemptId;
}

/** The local Agent Loop runs inside an execution; its mutable state belongs to SQLite + immutable blobs. */
export class ExecutionStateStore implements StateStore {
  private currentTask?: Task;
  constructor(readonly workspace: string, readonly platform: PlatformStore, readonly files: ArtifactFiles,
    readonly target: ExecutionTarget, readonly ownership: WorkerOwnership, private readonly lock: WorkspaceLock) {}
  assertLocked(): void { this.lock.assertLocked(); assertRuntimeOwner(this.platform, this.target, this.ownership); }
  withLock<T>(action: () => Promise<T>): Promise<T> { return this.lock.withLock(action); }
  unlock(): Promise<void> { return this.lock.unlock(); }
  async load(id: string): Promise<Task> {
    const session = this.session();
    if (!session.checkpoint || session.taskIdLocal !== id) artifactFailure('RUNTIME_CHECKPOINT_MISSING');
    const bytes = await this.files.read(this.target.spaceId, session.checkpoint.sha256);
    const envelope = JSON.parse(Buffer.from(bytes).toString('utf8')) as { version: number; target: ExecutionTarget; task: Task };
    const task = envelope.task;
    if (envelope.version !== 1 || envelope.target.spaceId !== this.target.spaceId || envelope.target.taskId !== this.target.taskId
      || envelope.target.executionId !== this.target.executionId || !equalWorkflow(envelope.target.workflow, this.target.workflow)
      || task.id !== id || task.workspace !== this.workspace || task.version !== 1 || task.workflow || !Array.isArray(task.messages)
      || !Array.isArray(task.pendingCalls) || !Number.isSafeInteger(task.steps) || task.seq !== session.localSeq) artifactFailure('RUNTIME_CHECKPOINT_CONFLICT');
    this.currentTask = task;
    return task;
  }
  session(): RuntimeSession {
    const session = this.platform.getRuntimeSession(this.target.spaceId, this.target.executionId);
    if (!session) artifactFailure('RUNTIME_SESSION_MISSING');
    return session;
  }
  async list(): Promise<Task[]> { const id = this.session().taskIdLocal; return id ? [await this.load(id)] : []; }
  async save(task: Task): Promise<void> { await this.persist(task); }
  private async persist(task: Task, observation?: RuntimeObservation): Promise<void> {
    this.assertLocked();
    if (task.workspace !== this.workspace || task.workflow || task.childTaskIds.length) artifactFailure('RUNTIME_CHECKPOINT_CONFLICT');
    const checkpoint = await saveRuntimeBlob(this.files, this.target.spaceId, { version: 1, target: this.target, task });
    this.assertLocked();
    const old = this.session(); const now = new Date(Math.max(Date.now(), Date.parse(old.updatedAt))).toISOString();
    const delta = Date.parse(now) - Date.parse(old.updatedAt);
    const phase: RuntimeSession['phase'] = task.status === 'waiting_input' ? 'waiting_input'
      : ['completed','waiting_acceptance','validation_failed','failed','cancelled','budget_exceeded'].includes(task.status) ? 'terminal' : 'active';
    const session: RuntimeSession = { ...old, taskIdLocal: task.id, checkpoint, localSeq: task.seq, phase,
      revision: old.revision + 1, updatedAt: now, executionMs: old.executionMs + (old.phase === 'active' ? delta : 0),
      humanWaitMs: old.humanWaitMs + (old.phase === 'waiting_input' ? delta : 0) };
    this.platform.transaction(tx => {
      tx.saveRuntimeSession(session, this.ownership, old.revision, observation);
      // Persist the latest immutable checkpoint in the execution projection too.
      const execution = tx.getExecution(this.target.spaceId, this.target.executionId)!;
      if (execution.status === 'running') {
        const event = tx.appendEvent({ protocolVersion: 1, eventId: 'checkpoint_' + sha256(`${this.target.executionId}:${session.revision}:${checkpoint.sha256}`),
          target: this.target, ownership: this.ownership, createdAt: now, type: 'execution.checkpointed', payload: { checkpoint } });
        if (!['applied','duplicate'].includes(tx.applyEvent(this.target.spaceId, event.eventId))) artifactFailure('RUNTIME_EVENT_REJECTED');
      }
      if (execution.status === 'running' && observation && ['tool.started','tool.completed','tool.failed'].includes(observation.type)
        && typeof observation.data.callId === 'string' && observation.data.name !== 'ask_user') {
        const toolName = String(observation.data.name ?? 'unknown');
        const payload = { callId: sha256(`${task.steps}:${observation.data.callId}`), toolName: /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(toolName) ? toolName : 'unknown' };
        const toolEvent = tx.appendEvent({ protocolVersion: 1, eventId: 'tool_' + sha256(`${this.target.executionId}:${observation.seq}`), target: this.target,
          ownership: this.ownership, createdAt: observation.time, ...(observation.type === 'tool.started'
            ? { type: 'tool.started' as const, payload }
            : { type: 'tool.finished' as const, payload: { ...payload, ok: observation.type === 'tool.completed' } }) });
        if (!['applied','duplicate'].includes(tx.applyEvent(this.target.spaceId, toolEvent.eventId))) artifactFailure('RUNTIME_EVENT_REJECTED');
      }
    });
    this.currentTask = task;
  }
  async emit(task: Task, type: string, data: Record<string, unknown> = {}): Promise<TaskEvent> {
    task.seq = this.session().localSeq + 1; task.updatedAt = new Date().toISOString();
    const event: TaskEvent = { taskId: task.id, seq: task.seq, time: task.updatedAt, type, data };
    await this.persist(task, { seq: event.seq, time: event.time, type, data }); return event;
  }
  async events(id: string, after = 0): Promise<TaskEvent[]> {
    if (id !== this.session().taskIdLocal) artifactFailure('RUNTIME_CHECKPOINT_CONFLICT');
    const events: TaskEvent[] = []; let cursor = after;
    while (true) {
      const page = this.platform.runtimeObservations(this.target.spaceId, this.target.executionId, cursor, 500);
      events.push(...page.map(event => ({ ...event, taskId: id })));
      if (page.length < 500) return events; cursor = page.at(-1)!.seq;
    }
  }
  begin(key: string, kind: RuntimeEffect['kind'], input: unknown): RuntimeEffect {
    this.assertLocked();
    return this.platform.transaction(tx => tx.beginRuntimeEffect(this.target, this.ownership, {
      key, kind, inputDigest: sha256(JSON.stringify(input)), state: 'started', startedAt: new Date().toISOString()
    }));
  }
  finish(effect: RuntimeEffect, result: unknown): void {
    this.assertLocked(); this.platform.transaction(tx => tx.finishRuntimeEffect(this.target, this.ownership, effect.key, effect.inputDigest, result));
  }
  async receipt(taskId: string, callKey: string): Promise<ToolResult | null> {
    if (taskId !== this.currentTask?.id) artifactFailure('RUNTIME_CHECKPOINT_CONFLICT');
    const call = this.currentTask.pendingCalls[0];
    if (!call || `${this.currentTask.steps}:${call.id}` !== callKey) artifactFailure('RUNTIME_CHECKPOINT_CONFLICT');
    const key = 'tool_' + sha256(callKey);
    const previous = this.platform.runtimeEffects(this.target.spaceId, this.target.executionId).find(item => item.key === key);
    const effect = this.begin(key, 'tool', call);
    if (effect.state === 'finished') return effect.result as ToolResult;
    if (previous) artifactFailure('SIDE_EFFECT_UNKNOWN');
    return null;
  }
  async saveReceipt(taskId: string, callKey: string, result: ToolResult): Promise<void> {
    if (taskId !== this.currentTask?.id) artifactFailure('RUNTIME_CHECKPOINT_CONFLICT');
    const effect = this.platform.runtimeEffects(this.target.spaceId, this.target.executionId).find(item => item.key === 'tool_' + sha256(callKey));
    if (!effect) artifactFailure('EFFECT_CONTENT_CONFLICT'); this.finish(effect, result);
  }
  async checkRecord<T>(taskId: string, key: string): Promise<T | null> {
    this.assertLocked(); if (taskId !== this.currentTask?.id) artifactFailure('RUNTIME_CHECKPOINT_CONFLICT');
    const effect = this.platform.runtimeEffects(this.target.spaceId, this.target.executionId).find(item => item.key === 'check_' + sha256(key));
    return effect ? (effect.state === 'finished' ? effect.result : { state: 'started' }) as T : null;
  }
  async saveCheckRecord(taskId: string, key: string, record: unknown): Promise<void> {
    if (taskId !== this.currentTask?.id) artifactFailure('RUNTIME_CHECKPOINT_CONFLICT');
    const effect = this.begin('check_' + sha256(key), 'check', { taskId, key });
    if ((record as { state: string }).state === 'finished') this.finish(effect, record);
  }
  meteredProvider(provider: ModelProvider): ModelProvider {
    return { id: provider.id, complete: async (messages, tools, signal) => {
      const key = 'model_' + this.currentTask!.steps;
      const previous = this.platform.runtimeEffects(this.target.spaceId, this.target.executionId).find(item => item.key === key);
      const effect = this.begin(key, 'model', { messages, tools, provider: provider.id });
      if (previous) artifactFailure('MODEL_CALL_ALREADY_STARTED');
      let turn: ModelTurn;
      try { turn = await provider.complete(messages, tools, signal); }
      catch (error) {
        // A request ending with an error does not prove that provider billing was zero.
        this.finish(effect, { failed: true }); throw error;
      }
      // A failed durable receipt must stay unresolved, even after a successful provider response.
      this.finish(effect, { turn }); return turn;
    } };
  }
  guardedServices(services: RuntimeServices): RuntimeServices {
    return { workspace: root => {
      if (root !== this.workspace) artifactFailure('RUNTIME_PATH_DENIED');
      const workspace = services.workspace(root);
      return { root, walk: (...args) => { this.assertLocked(); return workspace.walk(...args); },
        read: (...args) => { this.assertLocked(); return workspace.read(...args); },
        write: (...args) => { this.assertLocked(); return workspace.write(...args); } };
    }, checkRunner: { prepare: async (...args) => {
      this.assertLocked(); if (args[2] !== this.workspace) artifactFailure('RUNTIME_PATH_DENIED');
      const prepared = await services.checkRunner.prepare(...args);
      return { run: signal => { this.assertLocked(); return prepared.run(signal); } };
    } } };
  }
  async loadWorkflow(_id: string): Promise<WorkflowRun> { return artifactFailure('PLATFORM_WORKFLOW_EXTERNAL'); }
  async listWorkflows(): Promise<WorkflowRun[]> { return []; }
  async saveWorkflow(_run: WorkflowRun): Promise<void> { artifactFailure('PLATFORM_WORKFLOW_EXTERNAL'); }
  async workflowEvents(_id: string, _after?: number): Promise<WorkflowEvent[]> { return []; }
  async emitWorkflow(_run: WorkflowRun, _type: string, _data?: Record<string, unknown>): Promise<WorkflowEvent> { return artifactFailure('PLATFORM_WORKFLOW_EXTERNAL'); }
}
