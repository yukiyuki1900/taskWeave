import { classifyRuntimeCommand, classifyRuntimeEvent, parseRuntimeCommand, parseRuntimeEvent } from '@taskweave/contracts';
import type { ExecutionRecord, ExecutionTarget, PlatformTask, RuntimeCommand, RuntimeEvent, WorkerOwnership } from '@taskweave/contracts';
import { sha256, TaskWeaveError } from '@taskweave/core';
import type { ApplyEventResult, CommandClaim, CommandReceipt, PlatformTransaction, QueuedCommand, RuntimeEventDraft, WorkflowNodeHead } from '@taskweave/core/ports';
import { queued } from './reader.ts';
import { SqliteRuntimeTransaction } from './runtime-transaction.ts';
import { canonical, fail, identifier, revision, sameTarget, timestamp, validateTask } from './values.ts';

const commandTypes: RuntimeCommand['type'][] = ['execution.start', 'execution.cancel', 'execution.answer'];

export class SqliteTransaction extends SqliteRuntimeTransaction implements PlatformTransaction {
  private current(target: ExecutionTarget): ExecutionRecord {
    const execution = this.getExecution(target.spaceId, target.executionId);
    const task = this.getTask(target.spaceId, target.taskId);
    if (!execution || !task || !sameTarget(execution, target) || task.currentExecutionId !== execution.executionId
      || task.workflow?.runId !== target.workflow?.runId || task.workflow?.nodeId !== target.workflow?.nodeId
      || task.workflow?.attemptId !== target.workflow?.attemptId) return fail('STALE_EXECUTION');
    if (target.workflow) {
      const head = this.getNodeHead(target.spaceId, target.workflow.runId, target.workflow.nodeId);
      if (head?.attemptId !== target.workflow.attemptId) return fail('STALE_EXECUTION');
    }
    return execution;
  }

  private updateExecution(execution: ExecutionRecord, previousRevision: number): void {
    const result = this.database.prepare('UPDATE executions SET revision=?,data=? WHERE space_id=? AND id=? AND revision=?')
      .run(execution.revision, canonical(execution), execution.spaceId, execution.executionId, previousRevision);
    if (Number(result.changes) !== 1) fail('REVISION_CONFLICT');
  }

  createTask(task: PlatformTask): void {
    this.ensureActive(); validateTask(task);
    if (task.revision !== 0 || task.currentExecutionId !== undefined || task.status !== 'pending') fail('INVALID_INITIAL_TASK');
    this.database.prepare('INSERT INTO tasks(space_id,id,revision,current_execution_id,data) VALUES (?,?,?,NULL,?)')
      .run(task.spaceId, task.id, 0, canonical(task));
  }

  replaceTask(task: PlatformTask, expectedRevision: number): void {
    this.ensureActive(); validateTask(task); revision(expectedRevision);
    const old = this.getTask(task.spaceId, task.id);
    if (!old || old.revision !== expectedRevision || task.revision !== expectedRevision + 1) fail('REVISION_CONFLICT');
    // Execution creation owns this pointer; arbitrary task edits must not bypass its checks.
    if (task.currentExecutionId !== old.currentExecutionId) fail('EXECUTION_POINTER_MANAGED');
    const execution = old.currentExecutionId ? this.getExecution(old.spaceId, old.currentExecutionId) : null;
    if (execution && ['queued','running','waiting_input'].includes(execution.status)
      && canonical({ kind: old.kind, goal: old.goal, acceptanceCriteria: old.acceptanceCriteria, workflow: old.workflow, ownerId: old.ownerId })
        !== canonical({ kind: task.kind, goal: task.goal, acceptanceCriteria: task.acceptanceCriteria, workflow: task.workflow, ownerId: task.ownerId })) fail('EXECUTION_ACTIVE');
    const result = this.database.prepare('UPDATE tasks SET revision=?,data=? WHERE space_id=? AND id=? AND revision=?')
      .run(task.revision, canonical(task), task.spaceId, task.id, expectedRevision);
    if (Number(result.changes) !== 1) fail('REVISION_CONFLICT');
  }

  setNodeHead(head: WorkflowNodeHead, expectedRevision: number | null): void {
    this.ids(head.spaceId, head.runId, head.nodeId, head.attemptId); revision(head.revision);
    if (expectedRevision === null) {
      if (head.revision !== 0) fail('INVALID_REVISION');
      this.database.prepare('INSERT INTO workflow_node_heads VALUES (?,?,?,?,?)').run(head.spaceId, head.runId, head.nodeId, head.attemptId, 0);
    } else {
      revision(expectedRevision);
      if (head.revision !== expectedRevision + 1) fail('REVISION_CONFLICT');
      const result = this.database.prepare('UPDATE workflow_node_heads SET attempt_id=?,revision=? WHERE space_id=? AND run_id=? AND node_id=? AND revision=?')
        .run(head.attemptId, head.revision, head.spaceId, head.runId, head.nodeId, expectedRevision);
      if (Number(result.changes) !== 1) fail('REVISION_CONFLICT');
    }
  }

  createExecution(execution: ExecutionRecord, expectedTaskRevision: number): void {
    this.ids(execution.spaceId, execution.taskId, execution.executionId, execution.requestedBy); revision(expectedTaskRevision);
    timestamp(execution.createdAt); timestamp(execution.updatedAt);
    if (execution.status !== 'queued' || execution.revision !== 0 || execution.lastEventSeq !== 0
      || execution.ownership !== undefined || execution.pendingInputCallId !== undefined || execution.checkpoint !== undefined) fail('INVALID_INITIAL_EXECUTION');
    const task = this.getTask(execution.spaceId, execution.taskId);
    if (!task || task.revision !== expectedTaskRevision) return fail('REVISION_CONFLICT');
    if (canonical(task.workflow ?? null) !== canonical(execution.workflow ?? null)) fail('STALE_EXECUTION');
    if (execution.workflow && this.getNodeHead(execution.spaceId, execution.workflow.runId, execution.workflow.nodeId)?.attemptId !== execution.workflow.attemptId) fail('STALE_EXECUTION');
    if (task.currentExecutionId) {
      const previous = this.getExecution(task.spaceId, task.currentExecutionId);
      if (!previous || ['queued', 'running', 'waiting_input'].includes(previous.status)) fail('EXECUTION_ACTIVE');
      if (this.pendingEvents(task.spaceId, previous.executionId, 1).length) fail('EVENTS_PENDING');
    }
    this.database.prepare('INSERT INTO executions(space_id,id,task_id,revision,data) VALUES (?,?,?,?,?)')
      .run(execution.spaceId, execution.executionId, execution.taskId, 0, canonical(execution));
    const next = { ...task, revision: task.revision + 1, currentExecutionId: execution.executionId };
    const result = this.database.prepare('UPDATE tasks SET current_execution_id=?,revision=?,data=? WHERE space_id=? AND id=? AND revision=?')
      .run(execution.executionId, next.revision, canonical(next), task.spaceId, task.id, expectedTaskRevision);
    if (Number(result.changes) !== 1) fail('REVISION_CONFLICT');
  }

  enqueueCommand(input: RuntimeCommand): QueuedCommand {
    this.ensureActive();
    const command = parseRuntimeCommand(input);
    const content = canonical(command);
    const existing = this.database.prepare('SELECT * FROM commands WHERE space_id=? AND command_id=?').get(command.target.spaceId, command.commandId);
    if (existing) {
      if (existing.content !== content || existing.digest !== sha256(content)) fail('COMMAND_CONTENT_CONFLICT');
      return queued(existing);
    }
    const execution = this.current(command.target);
    const classification = classifyRuntimeCommand({ target: execution, revision: execution.revision, status: execution.status, pendingInputCallId: execution.pendingInputCallId }, command);
    if (classification !== 'apply') fail(classification.toUpperCase());
    if (command.type === 'execution.start') {
      const task = this.getTask(execution.spaceId, execution.taskId)!;
      const baseline = this.getBaseline(execution.spaceId, execution.executionId);
      if (baseline && (command.payload.workspace.base.id !== baseline.id || command.payload.workspace.base.version !== '1'
        || command.payload.workspace.base.sha256 !== baseline.snapshotId || command.payload.workspace.id !== execution.executionId)) fail('BASELINE_CONTENT_CONFLICT');
      if (canonical(command.payload.task) !== canonical({ kind: task.kind, goal: task.goal, acceptanceCriteria: task.acceptanceCriteria })) fail('EXECUTION_SPEC_MISMATCH');
    }
    const intent = command.type === 'execution.answer' ? command.payload.callId : command.type;
    if (this.database.prepare('SELECT command_id FROM commands WHERE space_id=? AND execution_id=? AND type=? AND intent_key=?')
      .get(execution.spaceId, execution.executionId, command.type, intent)) fail('COMMAND_INTENT_CONFLICT');
    const next = { ...execution, revision: execution.revision + 1, updatedAt: new Date().toISOString() };
    this.updateExecution(next, execution.revision);
    this.database.prepare(`INSERT INTO commands(space_id,command_id,execution_id,task_id,type,intent_key,content,digest,admitted_revision,status)
      VALUES (?,?,?,?,?,?,?,?,?,'pending')`).run(execution.spaceId, command.commandId, execution.executionId, execution.taskId, command.type, intent, content, sha256(content), next.revision);
    return this.getCommand(execution.spaceId, command.commandId)!;
  }

  claimNext(workerId: string, types = commandTypes, target?: Pick<ExecutionTarget, 'spaceId' | 'executionId'>): QueuedCommand | null {
    this.ids(workerId);
    if (target) this.ids(target.spaceId, target.executionId);
    if (!types.length || types.length > 3 || new Set(types).size !== types.length || types.some(type => !commandTypes.includes(type))) fail('INVALID_COMMAND_FILTER');
    // A bounded scan also records stale work as rejected; subsequent polls continue past it.
    const rows = this.database.prepare(`SELECT c.* FROM commands c JOIN executions e ON e.space_id=c.space_id AND e.id=c.execution_id
      WHERE c.status='pending' ${target ? 'AND c.space_id=? AND c.execution_id=?' : ''} AND c.type IN (${types.map(() => '?').join(',')})
      AND ((c.type='execution.start' AND json_extract(e.data,'$.ownership.workerId') IS NULL)
        OR json_extract(e.data,'$.ownership.workerId')=?) ORDER BY c.queue_id LIMIT 100`).all(...(target ? [target.spaceId, target.executionId] : []), ...types, workerId);
    for (const row of rows) {
      const record = queued(row);
      let execution: ExecutionRecord;
      try { execution = this.current(record.command.target); }
      catch (error) {
        if (!(error instanceof TaskWeaveError) || error.code !== 'STALE_EXECUTION') throw error;
        this.rejectPending(record, 'STALE_EXECUTION'); continue;
      }
      const command = record.command;
      if (command.type !== 'execution.start' && !execution.ownership) continue; // Start must assign ownership first.
      if (execution.ownership && execution.ownership.workerId !== workerId) continue;
      const classification = classifyRuntimeCommand({ target: execution, revision: execution.revision, status: execution.status, pendingInputCallId: execution.pendingInputCallId }, { ...command, expectedRevision: execution.revision });
      if (classification !== 'apply') { this.rejectPending(record, classification.toUpperCase()); continue; }
      if (command.type === 'execution.start') {
        if (execution.ownership) { this.rejectPending(record, 'EXECUTION_ALREADY_OWNED'); continue; }
        execution = { ...execution, ownership: { workerId, epoch: 1 }, revision: execution.revision + 1, updatedAt: new Date().toISOString() };
        this.updateExecution(execution, execution.revision - 1);
      }
      const result = this.database.prepare("UPDATE commands SET status='claimed',claim_revision=claim_revision+1,claimed_by=? WHERE space_id=? AND command_id=? AND status='pending' AND claim_revision=?")
        .run(workerId, command.target.spaceId, command.commandId, record.claimRevision);
      if (Number(result.changes) !== 1) fail('CLAIM_CONFLICT');
      return this.getCommand(command.target.spaceId, command.commandId)!;
    }
    return null;
  }

  private rejectPending(record: QueuedCommand, code: string): void {
    this.database.prepare("UPDATE commands SET status='rejected',receipt=? WHERE space_id=? AND command_id=? AND status='pending'")
      .run(canonical({ status: 'rejected', code }), record.command.target.spaceId, record.command.commandId);
  }

  finishCommand(claim: CommandClaim, receipt: CommandReceipt): QueuedCommand {
    this.ids(claim.spaceId, claim.commandId, claim.workerId); revision(claim.claimRevision); identifier(receipt.code);
    if (!['completed','rejected','unknown'].includes(receipt.status)) fail('INVALID_COMMAND_RECEIPT');
    const record = this.getCommand(claim.spaceId, claim.commandId);
    if (!record || record.claimedBy !== claim.workerId || record.claimRevision !== claim.claimRevision) fail('CLAIM_CONFLICT');
    if (record.receipt) {
      if (canonical(record.receipt) !== canonical(receipt)) fail('RECEIPT_CONTENT_CONFLICT');
      return record;
    }
    if (record.status !== 'claimed') fail('CLAIM_CONFLICT');
    const result = this.database.prepare("UPDATE commands SET status=?,receipt=? WHERE space_id=? AND command_id=? AND status='claimed' AND claim_revision=? AND claimed_by=?")
      .run(receipt.status, canonical(receipt), claim.spaceId, claim.commandId, claim.claimRevision, claim.workerId);
    if (Number(result.changes) !== 1) fail('CLAIM_CONFLICT');
    if (receipt.status === 'unknown') {
      const execution = this.getExecution(record.command.target.spaceId, record.command.target.executionId)!;
      const cursor = this.database.prepare('SELECT produced_seq FROM executions WHERE space_id=? AND id=?').get(execution.spaceId, execution.executionId)!;
      // Already-persisted observations must drain before a recovery decision closes the execution.
      if (Number(cursor.produced_seq) === execution.lastEventSeq && execution.ownership?.workerId === claim.workerId
        && ['queued','running','waiting_input'].includes(execution.status)) {
        this.updateExecution({ ...execution, status: 'unknown', revision: execution.revision + 1, updatedAt: new Date().toISOString() }, execution.revision);
      }
    }
    return this.getCommand(claim.spaceId, claim.commandId)!;
  }

  markExecutionUnknown(target: ExecutionTarget, ownership: WorkerOwnership, expectedRevision: number): void {
    this.ids(target.spaceId, target.taskId, target.executionId, ownership.workerId); revision(expectedRevision);
    // Recovery can retire an old execution after its workflow attempt was superseded.
    const execution = this.getExecution(target.spaceId, target.executionId);
    if (!execution || !sameTarget(execution, target)) fail('STALE_EXECUTION');
    if (execution.revision !== expectedRevision) fail('REVISION_CONFLICT');
    if (!execution.ownership || execution.ownership.workerId !== ownership.workerId || execution.ownership.epoch !== ownership.epoch) fail('STALE_WORKER');
    if (this.pendingEvents(target.spaceId, target.executionId, 1).length) fail('EVENTS_PENDING');
    if (execution.status === 'unknown') return;
    if (!['queued','running','waiting_input'].includes(execution.status)) fail('INVALID_STATE');
    this.updateExecution({ ...execution, status: 'unknown', revision: execution.revision + 1, updatedAt: new Date().toISOString() }, expectedRevision);
  }

  appendEvent(draft: RuntimeEventDraft): RuntimeEvent {
    this.ensureActive();
    // Parse before lookups. The actual producer sequence is assigned below, inside this transaction.
    const parsed = parseRuntimeEvent({ ...draft, seq: 1 });
    const existing = this.database.prepare('SELECT * FROM runtime_event_inbox WHERE space_id=? AND event_id=?').get(parsed.target.spaceId, parsed.eventId);
    if (existing) {
      const candidate = canonical({ ...parsed, seq: Number(existing.seq) });
      if (existing.content !== candidate || existing.digest !== sha256(candidate)) fail('EVENT_CONTENT_CONFLICT');
      return JSON.parse(String(existing.content));
    }
    const execution = this.current(parsed.target);
    if (!execution.ownership || execution.ownership.workerId !== parsed.ownership.workerId || execution.ownership.epoch !== parsed.ownership.epoch) fail('STALE_WORKER');
    if (!['queued','running','waiting_input'].includes(execution.status)) fail('INVALID_STATE');
    const row = this.database.prepare('SELECT produced_seq FROM executions WHERE space_id=? AND id=?').get(execution.spaceId, execution.executionId)!;
    const previous = Number(row.produced_seq); revision(previous);
    const event: RuntimeEvent = { ...parsed, seq: previous + 1 };
    const content = canonical(event);
    this.database.prepare("INSERT INTO runtime_event_inbox(space_id,event_id,execution_id,task_id,seq,content,digest,status) VALUES (?,?,?,?,?,?,?,'pending')")
      .run(execution.spaceId, event.eventId, execution.executionId, execution.taskId, event.seq, content, sha256(content));
    const result = this.database.prepare('UPDATE executions SET produced_seq=? WHERE space_id=? AND id=? AND produced_seq=?')
      .run(event.seq, execution.spaceId, execution.executionId, previous);
    if (Number(result.changes) !== 1) fail('EVENT_SEQUENCE_CONFLICT');
    return event;
  }

  applyEvent(spaceId: string, eventId: string): ApplyEventResult {
    this.ids(spaceId, eventId);
    const row = this.database.prepare('SELECT * FROM runtime_event_inbox WHERE space_id=? AND event_id=?').get(spaceId, eventId);
    if (!row) fail('EVENT_NOT_FOUND');
    const event = parseRuntimeEvent(JSON.parse(String(row.content)));
    if (row.digest !== sha256(canonical(event))) fail('EVENT_CONTENT_CONFLICT');
    const applied = this.database.prepare('SELECT event_id,content,digest FROM events WHERE space_id=? AND execution_id=? AND seq=?').get(spaceId, event.target.executionId, event.seq);
    if (applied) {
      if (applied.event_id !== eventId || applied.content !== row.content || applied.digest !== row.digest) fail('EVENT_CONTENT_CONFLICT');
      return 'duplicate';
    }
    if (row.status === 'rejected') return row.rejection as ApplyEventResult;
    let execution: ExecutionRecord;
    try { execution = this.current(event.target); }
    catch (error) {
      if (!(error instanceof TaskWeaveError) || error.code !== 'STALE_EXECUTION') throw error;
      return this.rejectEvent(spaceId, eventId, 'stale_execution');
    }
    if (!execution.ownership) return this.rejectEvent(spaceId, eventId, 'stale_worker');
    const result = classifyRuntimeEvent({ target: execution, ownership: execution.ownership, lastEventSeq: execution.lastEventSeq, status: execution.status }, event);
    if (result === 'gap') return 'gap';
    if (result === 'duplicate') fail('EVENT_CONTENT_CONFLICT'); // Cursor cannot exist without its event row.
    if (result !== 'apply') return this.rejectEvent(spaceId, eventId, result);
    if (event.type === 'execution.started') {
      if (execution.status === 'running') return this.rejectEvent(spaceId, eventId, 'invalid_state');
      const type = execution.status === 'waiting_input' ? 'execution.answer' : 'execution.start';
      const intent = execution.status === 'waiting_input' ? execution.pendingInputCallId! : type;
      const command = this.database.prepare("SELECT command_id FROM commands WHERE space_id=? AND execution_id=? AND type=? AND intent_key=? AND status IN ('claimed','completed','unknown') AND claimed_by=?")
        .get(spaceId, execution.executionId, type, intent, execution.ownership.workerId);
      if (!command) return this.rejectEvent(spaceId, eventId, 'invalid_state');
    }
    const next: ExecutionRecord = { ...execution, revision: execution.revision + 1, lastEventSeq: event.seq, updatedAt: new Date().toISOString() };
    switch (event.type) {
      case 'execution.started': next.status = 'running'; delete next.pendingInputCallId; break;
      case 'execution.waiting_input': next.status = 'waiting_input'; next.pendingInputCallId = event.payload.callId; next.checkpoint = event.payload.checkpoint; break;
      case 'execution.checkpointed': next.checkpoint = event.payload.checkpoint; break;
      case 'execution.finished': next.status = 'finished'; next.checkpoint = event.payload.checkpoint; delete next.pendingInputCallId; break;
      case 'execution.failed': next.status = 'failed'; delete next.pendingInputCallId; if (event.payload.checkpoint) next.checkpoint = event.payload.checkpoint; break;
      case 'execution.cancelled': next.status = 'cancelled'; delete next.pendingInputCallId; if (event.payload.checkpoint) next.checkpoint = event.payload.checkpoint; break;
    }
    this.updateExecution(next, execution.revision);
    this.database.prepare('INSERT INTO events VALUES (?,?,?,?,?,?)').run(spaceId, execution.executionId, event.seq, eventId, String(row.content), String(row.digest));
    this.database.prepare("UPDATE runtime_event_inbox SET status='applied' WHERE space_id=? AND event_id=?").run(spaceId, eventId);
    // Runtime facts deliberately do not approve tasks or schedule downstream workflow nodes.
    return 'applied';
  }

  private rejectEvent(spaceId: string, eventId: string, reason: Exclude<ApplyEventResult, 'applied' | 'duplicate' | 'gap'>): ApplyEventResult {
    this.database.prepare("UPDATE runtime_event_inbox SET status='rejected',rejection=? WHERE space_id=? AND event_id=?").run(reason, spaceId, eventId);
    return reason;
  }
}
