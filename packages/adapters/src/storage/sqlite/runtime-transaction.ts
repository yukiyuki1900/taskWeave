import type { ExecutionRecord, ExecutionTarget, RuntimeEffect, RuntimeObservation, RuntimeSession, WorkerOwnership } from '@taskweave/contracts';
import { digest } from '@taskweave/core';
import { SqliteArtifactTransaction } from './artifact-transaction.ts';
import { canonical, fail, identifier, revision, sameTarget, timestamp } from './values.ts';

export class SqliteRuntimeTransaction extends SqliteArtifactTransaction {
  protected runtimeOwner(target: ExecutionTarget, owner: WorkerOwnership): ExecutionRecord {
    this.ids(target.spaceId, target.taskId, target.executionId, owner.workerId);
    const execution = this.getExecution(target.spaceId, target.executionId);
    const task = this.getTask(target.spaceId, target.taskId);
    if (!execution || !task || !sameTarget(execution, target) || task.currentExecutionId !== target.executionId
      || canonical(task.workflow ?? null) !== canonical(target.workflow ?? null)
      || target.workflow && this.getNodeHead(target.spaceId, target.workflow.runId, target.workflow.nodeId)?.attemptId !== target.workflow.attemptId) fail('STALE_EXECUTION');
    if (!execution.ownership || execution.ownership.workerId !== owner.workerId || execution.ownership.epoch !== owner.epoch) fail('STALE_WORKER');
    if (!['queued', 'running', 'waiting_input'].includes(execution.status)) fail('INVALID_STATE');
    return execution;
  }
  openRuntimeSession(target: ExecutionTarget, owner: WorkerOwnership, startCommandId: string): RuntimeSession {
    this.runtimeOwner(target, owner); identifier(startCommandId);
    const command = this.getCommand(target.spaceId, startCommandId);
    if (!command || command.command.type !== 'execution.start' || !sameTarget(command.command.target, target)
      || command.status !== 'claimed' || command.claimedBy !== owner.workerId || !this.getBaseline(target.spaceId, target.executionId)) fail('INVALID_RUNTIME_START');
    const previous = this.getRuntimeSession(target.spaceId, target.executionId);
    if (previous) { if (previous.startCommandId !== startCommandId) fail('RUNTIME_SESSION_CONFLICT'); return previous; }
    const now = new Date().toISOString();
    const session: RuntimeSession = { ...target, startCommandId, revision: 0, phase: 'active', localSeq: 0, createdAt: now, updatedAt: now, executionMs: 0, humanWaitMs: 0 };
    this.database.prepare('INSERT INTO runtime_sessions VALUES (?,?,?,?)').run(target.spaceId, target.executionId, 0, canonical(session));
    return session;
  }
  saveRuntimeSession(session: RuntimeSession, owner: WorkerOwnership, expectedRevision: number, observation?: RuntimeObservation): void {
    this.runtimeOwner(session, owner); revision(expectedRevision); timestamp(session.createdAt); timestamp(session.updatedAt);
    const old = this.getRuntimeSession(session.spaceId, session.executionId);
    if (!old || old.revision !== expectedRevision || session.revision !== expectedRevision + 1) fail('REVISION_CONFLICT');
    if (!sameTarget(old, session) || old.startCommandId !== session.startCommandId || old.createdAt !== session.createdAt
      || old.taskIdLocal && old.taskIdLocal !== session.taskIdLocal
      || !['active','waiting_input','terminal','unknown'].includes(session.phase)) fail('RUNTIME_SESSION_CONFLICT');
    if (session.taskIdLocal !== undefined) identifier(session.taskIdLocal);
    if (session.failureCode !== undefined) identifier(session.failureCode);
    if (session.checkpoint) { identifier(session.checkpoint.id); digest(session.checkpoint.sha256); if (session.checkpoint.version !== '1') fail('INVALID_CHECKPOINT'); }
    for (const value of [session.executionMs, session.humanWaitMs, session.localSeq]) revision(value);
    if (session.executionMs < old.executionMs || session.humanWaitMs < old.humanWaitMs || Date.parse(session.updatedAt) < Date.parse(old.updatedAt)) fail('RUNTIME_SESSION_CONFLICT');
    if (observation) {
      timestamp(observation.time);
      if (observation.seq !== old.localSeq + 1 || session.localSeq !== observation.seq || typeof observation.type !== 'string' || observation.type.length > 100) fail('RUNTIME_SEQUENCE_CONFLICT');
      this.database.prepare('INSERT INTO runtime_observations VALUES (?,?,?,?)').run(session.spaceId, session.executionId, observation.seq, canonical(observation));
    } else if (session.localSeq !== old.localSeq) fail('RUNTIME_SEQUENCE_CONFLICT');
    const changed = this.database.prepare('UPDATE runtime_sessions SET revision=?,data=? WHERE space_id=? AND execution_id=? AND revision=?')
      .run(session.revision, canonical(session), session.spaceId, session.executionId, expectedRevision);
    if (Number(changed.changes) !== 1) fail('REVISION_CONFLICT');
  }
  beginRuntimeEffect(target: ExecutionTarget, owner: WorkerOwnership, effect: RuntimeEffect): RuntimeEffect {
    this.runtimeOwner(target, owner); identifier(effect.key); digest(effect.inputDigest); timestamp(effect.startedAt);
    if (!this.getRuntimeSession(target.spaceId, target.executionId) || !['tool','check','model'].includes(effect.kind)
      || effect.state !== 'started' || effect.result !== undefined || effect.finishedAt !== undefined) fail('INVALID_EFFECT');
    const old = this.runtimeEffects(target.spaceId, target.executionId).find(item => item.key === effect.key);
    if (old) {
      if (old.kind !== effect.kind || old.inputDigest !== effect.inputDigest) fail('EFFECT_CONTENT_CONFLICT');
      return old;
    }
    if (Number(this.database.prepare('SELECT count(*) AS count FROM runtime_effects WHERE space_id=? AND execution_id=?').get(target.spaceId, target.executionId)!.count) >= 10000) fail('RUNTIME_EFFECT_LIMIT');
    this.database.prepare('INSERT INTO runtime_effects VALUES (?,?,?,?)').run(target.spaceId, target.executionId, effect.key, canonical(effect));
    return effect;
  }
  finishRuntimeEffect(target: ExecutionTarget, owner: WorkerOwnership, key: string, inputDigest: string, result: unknown): RuntimeEffect {
    this.runtimeOwner(target, owner); identifier(key); digest(inputDigest);
    const old = this.runtimeEffects(target.spaceId, target.executionId).find(item => item.key === key);
    if (!old || old.inputDigest !== inputDigest) fail('EFFECT_CONTENT_CONFLICT');
    if (old.state === 'finished') { if (canonical(old.result) !== canonical(result)) fail('EFFECT_CONTENT_CONFLICT'); return old; }
    const next: RuntimeEffect = { ...old, state: 'finished', result, finishedAt: new Date().toISOString() };
    this.database.prepare('UPDATE runtime_effects SET data=? WHERE space_id=? AND execution_id=? AND key=?').run(canonical(next), target.spaceId, target.executionId, key);
    return next;
  }
}
