import { randomUUID } from 'node:crypto';
import { sha256 } from '../hash.ts';
import type { ExecutionFailureCode, ExecutionRecord, ExecutionSpec, ExecutionTarget, PinnedReference, RuntimeEvent, RuntimeSession, WorkerOwnership } from '@taskweave/contracts';
import type { ArtifactFiles, ModelProvider, PlatformStore, QueuedCommand, RuntimeServices, WorkspaceLock } from '../ports/index.ts';
import type { RuntimeConfig, Task } from '../types.ts';
import { TaskEngine } from '../agent/engine.ts';
import { ArtifactService } from '../artifacts/service.ts';
import { artifactFailure, artifactId } from '../artifacts/snapshot.ts';
import { assertRuntimeOwner, ExecutionStateStore, saveRuntimeBlob } from './state.ts';
import { runtimeDeliveryId, runtimeInputId } from './identity.ts';

export interface ResolvedExecution { provider: ModelProvider; services: RuntimeServices; config: RuntimeConfig; lock: WorkspaceLock }
export interface RuntimeResolver {
  resolve(target: ExecutionTarget, spec: ExecutionSpec, directory: string): Promise<ResolvedExecution>;
}
interface ActiveExecution {
  record: QueuedCommand;
  controller: AbortController;
  promise: Promise<void>;
  cancel?: QueuedCommand;
}
function claim(record: QueuedCommand) {
  return { spaceId: record.command.target.spaceId, commandId: record.command.commandId, workerId: record.claimedBy!, claimRevision: record.claimRevision };
}
const key = (target: ExecutionTarget): string => `${target.spaceId}/${target.executionId}`;
function failureCode(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  return /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'RUNTIME_INTERNAL';
}
function category(code: string): ExecutionFailureCode {
  if (code === 'TIMEOUT') return 'timeout';
  if (code === 'BUDGET_EXCEEDED') return 'budget';
  if (/^(PROVIDER_|MODEL_|INVALID_MODEL_|EMPTY_MODEL_)/.test(code)) return 'provider';
  if (/^(CONTEXT_|HANDOFF_|SKILL_)/.test(code)) return 'context';
  return 'internal';
}

/** One host owns polling; model work is launched asynchronously so controls keep being consumed. */
export class RuntimeWorker {
  private readonly active = new Map<string, ActiveExecution>();
  private polling = false;
  readonly errors: { executionId: string; code: string }[] = [];
  constructor(readonly store: PlatformStore, readonly files: ArtifactFiles, readonly resolver: RuntimeResolver,
    readonly workerId: string, readonly maxConcurrent = 1) {
    artifactId(workerId);
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 8) artifactFailure('INVALID_RUNTIME_CONCURRENCY');
  }
  get activeCount(): number { return this.active.size; }
  private owner(target: ExecutionTarget): WorkerOwnership {
    const owner = this.store.getExecution(target.spaceId, target.executionId)?.ownership;
    if (!owner || owner.workerId !== this.workerId) artifactFailure('STALE_WORKER'); return owner;
  }
  private observe(record: QueuedCommand, observation: Pick<RuntimeEvent, 'type' | 'payload'>, receipt = false): void {
    const target = record.command.target; const owner = this.owner(target);
    this.store.transaction(tx => {
      const event = tx.appendEvent({ protocolVersion: 1, eventId: 'runtime_' + randomUUID().replaceAll('-', ''), target,
        ownership: owner, createdAt: new Date().toISOString(), ...observation } as Parameters<typeof tx.appendEvent>[0]);
      if (!['applied','duplicate'].includes(tx.applyEvent(target.spaceId, event.eventId))) artifactFailure('RUNTIME_EVENT_REJECTED');
      if (receipt) tx.finishCommand(claim(record), { status: 'completed', code: 'HANDLED' });
    });
  }
  async pollOnce(): Promise<number> {
    if (this.polling) artifactFailure('RUNTIME_POLL_BUSY'); this.polling = true;
    let count = 0;
    try {
      for (const current of this.active.values()) {
        try { assertRuntimeOwner(this.store, current.record.command.target, this.owner(current.record.command.target)); }
        catch { current.controller.abort(); }
      }
      // Cancellation has priority over answering and new work. Never await a model here.
      for (let index = 0; index < 16; index++) {
        const record = this.store.transaction(tx => tx.claimNext(this.workerId, ['execution.cancel']));
        if (!record) break; count++;
        const running = this.active.get(key(record.command.target));
        if (running) { running.cancel = record; running.controller.abort(); }
        else {
          this.terminalSession(record.command.target);
          this.observe(record, { type: 'execution.cancelled', payload: this.checkpointPayload(record.command.target) }, true);
          this.settleOriginal(record.command.target);
        }
      }
      while (this.active.size < this.maxConcurrent) {
        const answer = this.store.transaction(tx => tx.claimNext(this.workerId, ['execution.answer']));
        const record = answer ?? this.store.transaction(tx => tx.claimNext(this.workerId, ['execution.start']));
        if (!record) break; count++; this.launch(record);
      }
      return count;
    } finally { this.polling = false; }
  }
  private checkpointPayload(target: ExecutionTarget): { checkpoint?: PinnedReference } {
    const checkpoint = this.store.getRuntimeSession(target.spaceId, target.executionId)?.checkpoint;
    return checkpoint ? { checkpoint } : {};
  }
  private terminalSession(target: ExecutionTarget, phase: RuntimeSession['phase'] = 'terminal', failure?: string): void {
    const old = this.store.getRuntimeSession(target.spaceId, target.executionId); if (!old) return;
    const now = new Date(Math.max(Date.now(), Date.parse(old.updatedAt))).toISOString(); const delta = Date.parse(now) - Date.parse(old.updatedAt);
    this.store.transaction(tx => tx.saveRuntimeSession({ ...old, revision: old.revision + 1, phase, updatedAt: now, ...(failure ? { failureCode: failure } : {}),
      executionMs: old.executionMs + (old.phase === 'active' ? delta : 0), humanWaitMs: old.humanWaitMs + (old.phase === 'waiting_input' ? delta : 0) }, this.owner(target), old.revision));
  }
  private settleOriginal(target: ExecutionTarget): void {
    const session = this.store.getRuntimeSession(target.spaceId, target.executionId);
    if (!session) return;
    const original = this.store.getCommand(target.spaceId, session.startCommandId);
    if (original?.status === 'claimed' && original.claimedBy === this.workerId) this.store.transaction(tx => tx.finishCommand(claim(original), { status: 'completed', code: 'HANDLED' }));
  }
  private launch(record: QueuedCommand): void {
    const active: ActiveExecution = { record, controller: new AbortController(), promise: Promise.resolve() };
    if (this.active.has(key(record.command.target))) artifactFailure('RUNTIME_EXECUTION_BUSY');
    const cancellation = this.store.transaction(tx => tx.claimNext(this.workerId, ['execution.cancel'], record.command.target));
    if (cancellation) { active.cancel = cancellation; active.controller.abort(); }
    this.active.set(key(record.command.target), active);
    active.promise = this.execute(active).catch(error => {
      this.errors.push({ executionId: record.command.target.executionId, code: failureCode(error) });
      if (this.errors.length > 100) this.errors.shift();
      // Keep the claim and effects for explicit recovery; never requeue failed finalization.
    }).finally(() => this.active.delete(key(record.command.target)));
  }
  private async execute(active: ActiveExecution): Promise<void> {
    const record = active.record; const target = record.command.target; const owner = this.owner(target);
    try {
      let session = this.store.getRuntimeSession(target.spaceId, target.executionId);
      if (record.command.type === 'execution.start') session = this.store.transaction(tx => tx.openRuntimeSession(target, owner, record.command.commandId));
      if (!session) artifactFailure('RUNTIME_SESSION_MISSING');
      const start = this.store.getCommand(target.spaceId, session.startCommandId)?.command;
      if (!start || start.type !== 'execution.start') artifactFailure('INVALID_RUNTIME_START');
      const baseline = this.store.getBaseline(target.spaceId, target.executionId);
      const snapshot = baseline && this.store.getSnapshot(target.spaceId, baseline.snapshotId);
      if (!baseline || !snapshot || start.payload.workspace.base.id !== baseline.id || start.payload.workspace.base.sha256 !== snapshot.id) artifactFailure('BASELINE_CONTENT_CONFLICT');
      if ([start.payload.agent, start.payload.model, start.payload.executionConfig].some(pin => !baseline.context.some(bound =>
        bound.id === pin.id && bound.version === pin.version && bound.sha256 === pin.sha256))) artifactFailure('RUNTIME_PROFILE_MISMATCH');
      await this.files.verify(snapshot);
      const directory = await this.files.verifyAttempt(target, snapshot.id);
      const resolved = await this.resolver.resolve(target, start.payload, directory);
      assertRuntimeOwner(this.store, target, owner);
      if (active.controller.signal.aborted) {
        this.terminalSession(target); this.observe(record, { type: 'execution.cancelled', payload: this.checkpointPayload(target) }, true);
        this.finishCancel(active); return;
      }
      if (this.store.runtimeEffects(target.spaceId, target.executionId).some(effect => effect.state === 'started')) artifactFailure('SIDE_EFFECT_UNKNOWN');
      const state = new ExecutionStateStore(directory, this.store, this.files, target, owner, resolved.lock);
      const engine = new TaskEngine(state.guardedServices(resolved.services), state, state.meteredProvider(resolved.provider), resolved.config);
      let task: Task;
      if (record.command.type === 'execution.answer') {
        if (!session.taskIdLocal || !session.checkpoint) artifactFailure('RUNTIME_CHECKPOINT_MISSING');
        task = await state.load(session.taskIdLocal);
        if (task.status !== 'waiting_input' || !task.awaitingInput
          || runtimeInputId(task.steps, task.awaitingInput.callId) !== record.command.payload.callId) artifactFailure('INPUT_MISMATCH');
      } else {
        if (session.taskIdLocal) artifactFailure('RUNTIME_START_ALREADY_PREPARED');
        // Checkpoint import for a new execution requires an explicit migration policy, not implicit replay.
        if (start.payload.checkpoint) artifactFailure('CHECKPOINT_IMPORT_UNSUPPORTED');
        task = await engine.create({ ...start.payload.task, managed: true, maxSteps: start.payload.budget.maxSteps });
      }
      this.observe(record, { type: 'execution.started', payload: {} });
      task = await engine.run(task.id, { managed: true, signal: active.controller.signal, timeoutMs: start.payload.budget.timeoutMs,
        ...(record.command.type === 'execution.answer' ? { answer: record.command.payload.answer } : {}) });
      assertRuntimeOwner(this.store, target, owner);
      const unknown = this.store.runtimeEffects(target.spaceId, target.executionId).some(effect => effect.state === 'started');
      if (unknown) { this.retire(record); this.finishCancel(active, true); return; }
      const checkpoint = this.store.getRuntimeSession(target.spaceId, target.executionId)!.checkpoint!;
      if (active.controller.signal.aborted || task.status === 'cancelled') {
        this.observe(record, { type: 'execution.cancelled', payload: { checkpoint } }, true); this.finishCancel(active); return;
      }
      if (task.status === 'waiting_input' && task.awaitingInput) {
        this.observe(record, { type: 'execution.waiting_input', payload: {
          callId: runtimeInputId(task.steps, task.awaitingInput.callId), question: task.awaitingInput.question, checkpoint } }, true); return;
      }
      if (['failed','budget_exceeded'].includes(task.status)) {
        const code = task.status === 'budget_exceeded' ? 'BUDGET_EXCEEDED' : failureCode({ code: task.errorCode ?? 'AGENT_FAILED' });
        this.terminalSession(target, 'terminal', code);
        this.observe(record, { type: 'execution.failed', payload: { code: category(code), checkpoint } }, true); return;
      }
      if (!['completed','waiting_acceptance','validation_failed'].includes(task.status)
        || !task.validation || !['passed','failed'].includes(task.validation.status)) artifactFailure('RUNTIME_RESULT_INCOMPLETE');
      // No directory writes remain. Publish exact files before recording finished.
      let artifactPins: PinnedReference[] = [];
      if (task.artifacts.length) {
        const delivery = await new ArtifactService(this.store, this.files).publish({ target, deliveryId: runtimeDeliveryId(target.executionId),
          paths: task.artifacts.map(file => file.path), ownership: owner, expectedRevision: this.store.getExecution(target.spaceId, target.executionId)!.revision });
        artifactPins = delivery.artifacts.map(file => ({ id: file.id, version: file.version, sha256: file.sha256 }));
      }
      const validation = await saveRuntimeBlob(this.files, target.spaceId, task.validation);
      if (active.controller.signal.aborted) {
        this.observe(record, { type: 'execution.cancelled', payload: { checkpoint } }, true); this.finishCancel(active); return;
      }
      this.observe(record, { type: 'execution.finished', payload: { outcome: task.validation.status === 'failed' ? 'validation_failed' : 'validation_passed',
        checkpoint, artifacts: artifactPins, validation } }, true);
    } catch (error) {
      const execution = this.store.getExecution(target.spaceId, target.executionId);
      if (!execution || !['queued','running','waiting_input'].includes(execution.status)) throw error;
      if (this.store.runtimeEffects(target.spaceId, target.executionId).some(effect => effect.state === 'started')) { this.retire(record); this.finishCancel(active, true); return; }
      // Admission/configuration errors are terminal observations, never a trigger to retry tools.
      assertRuntimeOwner(this.store, target, owner);
      this.terminalSession(target, 'terminal', failureCode(error));
      this.observe(record, { type: active.controller.signal.aborted ? 'execution.cancelled' : 'execution.failed',
        payload: active.controller.signal.aborted ? this.checkpointPayload(target) : { code: category(failureCode(error)), ...this.checkpointPayload(target) } }, true);
      this.finishCancel(active);
      this.errors.push({ executionId: target.executionId, code: failureCode(error) });
      if (this.errors.length > 100) this.errors.shift();
    }
  }
  private finishCancel(active: ActiveExecution, unknown = false): void {
    if (active.cancel) this.store.transaction(tx => tx.finishCommand(claim(active.cancel!), { status: unknown ? 'unknown' : 'completed', code: unknown ? 'SIDE_EFFECT_UNKNOWN' : 'HANDLED' }));
  }
  private retire(record: QueuedCommand): void {
    this.terminalSession(record.command.target, 'unknown', 'SIDE_EFFECT_UNKNOWN');
    this.store.transaction(tx => {
      const target = record.command.target;
      tx.markExecutionUnknown(target, this.owner(target), tx.getExecution(target.spaceId, target.executionId)!.revision);
      tx.finishCommand(claim(record), { status: 'unknown', code: 'SIDE_EFFECT_UNKNOWN' });
    });
  }
  private *ownedExecutions(): Generator<ExecutionRecord> {
    let after: Pick<ExecutionTarget, 'spaceId' | 'executionId'> | undefined;
    while (true) {
      const page = this.store.ownedExecutions(this.workerId, 500, after);
      yield* page;
      if (page.length < 500) return;
      after = page.at(-1)!;
    }
  }
  private resumableWaiting(execution: ExecutionRecord): boolean {
    try { assertRuntimeOwner(this.store, execution, execution.ownership!); } catch { return false; }
    const session = this.store.getRuntimeSession(execution.spaceId, execution.executionId);
    return execution.status === 'waiting_input' && session?.phase === 'waiting_input' && Boolean(session.checkpoint)
      && this.store.getCommand(execution.spaceId, session!.startCommandId)?.receipt?.status === 'completed'
      && !this.store.runtimeEffects(execution.spaceId, execution.executionId).some(effect => effect.state === 'started')
      && !this.store.executionCommands(execution.spaceId, execution.executionId).some(command => command.status === 'claimed');
  }
  requiresRecovery(): boolean { for (const execution of this.ownedExecutions()) if (!this.resumableWaiting(execution)) return true; return false; }
  /** Only after acquiring the host lock and confirming the previous host and its child processes exited. */
  recoverInterrupted(): number {
    let count = 0;
    for (const execution of this.ownedExecutions()) {
      while (true) {
        const page = this.store.pendingEvents(execution.spaceId, execution.executionId, 500);
        if (!page.length) break;
        for (const event of page) {
          const result = this.store.transaction(tx => tx.applyEvent(execution.spaceId, event.eventId));
          if (result === 'gap') artifactFailure('RUNTIME_EVENT_GAP');
        }
      }
      const current = this.store.getExecution(execution.spaceId, execution.executionId)!;
      if (!['queued','running','waiting_input'].includes(current.status)) continue;
      const session = this.store.getRuntimeSession(execution.spaceId, execution.executionId);
      // Waiting for a human with a settled command is the only automatic continuation point.
      const commands = this.store.executionCommands(execution.spaceId, execution.executionId);
      if (this.resumableWaiting(current)) continue;
      if (session) {
        try { this.terminalSession(execution, 'unknown', 'HOST_INTERRUPTED'); }
        catch (error) { if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'STALE_EXECUTION') throw error; }
      }
      this.store.transaction(tx => tx.markExecutionUnknown(execution, execution.ownership!, tx.getExecution(execution.spaceId, execution.executionId)!.revision)); count++;
      for (const command of commands.filter(command => command.status === 'claimed')) this.store.transaction(tx => tx.finishCommand(claim(command), { status: 'unknown', code: 'HOST_INTERRUPTED' }));
    }
    return count;
  }
  async run(signal: AbortSignal, options: { once?: boolean; pollMs?: number } = {}): Promise<void> {
    const pollMs = options.pollMs ?? 100;
    if (!Number.isInteger(pollMs) || pollMs < 10 || pollMs > 5000) artifactFailure('INVALID_RUNTIME_POLL');
    try {
      while (!signal.aborted) {
        const handled = await this.pollOnce();
        if (options.once && !handled && !this.active.size) break;
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
          const timer = setTimeout(done, pollMs); signal.addEventListener('abort', done, { once: true }); if (signal.aborted) done();
        });
      }
    } finally {
      for (const active of this.active.values()) active.controller.abort();
      await Promise.allSettled([...this.active.values()].map(active => active.promise));
    }
  }
}
