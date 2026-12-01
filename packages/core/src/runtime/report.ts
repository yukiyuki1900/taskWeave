import type { PlatformStore } from '../ports/platform-store.ts';
import type { ExecutionTarget } from '@taskweave/contracts';
import type { ModelTurn } from '../types.ts';
import { artifactFailure } from '../artifacts/snapshot.ts';
import { runtimeDeliveryId } from './identity.ts';

export function runtimeReport(store: PlatformStore, target: Pick<ExecutionTarget, 'spaceId' | 'executionId'>) {
  const execution = store.getExecution(target.spaceId, target.executionId);
  if (!execution) artifactFailure('EXECUTION_NOT_FOUND');
  const session = store.getRuntimeSession(target.spaceId, target.executionId);
  const delivery = store.getDelivery(target.spaceId, runtimeDeliveryId(target.executionId));
  const effects = store.runtimeEffects(target.spaceId, target.executionId);
  const models = effects.filter(effect => effect.kind === 'model');
  const tools = effects.filter(effect => effect.kind === 'tool');
  let input = 0; let output = 0; let usageComplete = true;
  for (const effect of models) {
    const usage = (effect.result as { turn?: ModelTurn } | undefined)?.turn?.usage;
    if (effect.state !== 'finished' || !usage || !Number.isSafeInteger(usage.input) || usage.input < 0 || !Number.isSafeInteger(usage.output) || usage.output < 0) usageComplete = false;
    else { input += usage.input; output += usage.output; }
  }
  const now = Date.now(); const delta = session ? Math.max(0, now - Date.parse(session.updatedAt)) : 0;
  const active = ['queued','running','waiting_input'].includes(execution.status);
  const observationTime = active ? new Date(now).toISOString() : execution.updatedAt;
  const commands = store.executionCommands(target.spaceId, target.executionId);
  let inputRequests = 0; let acceptanceRequests = 0; let cursor = 0;
  while (true) {
    const page = store.runtimeObservations(target.spaceId, target.executionId, cursor, 500);
    inputRequests += page.filter(event => event.type === 'input.requested').length;
    acceptanceRequests += page.filter(event => event.type === 'task.waiting_acceptance').length;
    if (page.length < 500) break; cursor = page.at(-1)!.seq;
  }
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output)) usageComplete = false;
  return { version: 1, target: { spaceId: execution.spaceId, taskId: execution.taskId, executionId: execution.executionId, workflow: execution.workflow },
    status: execution.status, businessStatus: store.getTask(execution.spaceId, execution.taskId)?.status ?? null,
    failureCode: session?.failureCode ?? null, workspaceStrategy: 'copy', checkpoint: session?.checkpoint ?? null,
    delivery: delivery ? { id: delivery.id, artifacts: delivery.artifacts } : null,
    dataComplete: Boolean(session) && usageComplete && !effects.some(effect => effect.state === 'started') && execution.status !== 'unknown',
    cost: { inputTokens: usageComplete ? input : null, outputTokens: usageComplete ? output : null,
      knownInputTokens: input, knownOutputTokens: output, usageComplete, modelCalls: models.length, toolCalls: tools.length,
      toolFailures: tools.filter(effect => effect.state === 'finished' && (effect.result as { ok?: boolean })?.ok === false).length,
      unfinishedEffects: effects.filter(effect => effect.state === 'started').length },
    timing: { elapsedMs: Math.max(0, Date.parse(observationTime) - Date.parse(execution.createdAt)),
      executionMs: session ? session.executionMs + (active && session.phase === 'active' ? delta : 0) : null,
      humanWaitMs: session ? session.humanWaitMs + (active && session.phase === 'waiting_input' ? delta : 0) : null },
    human: { inputRequests, acceptanceRequests,
      answers: commands.filter(command => command.command.type === 'execution.answer' && command.receipt?.status === 'completed').length,
      cancellations: commands.filter(command => command.command.type === 'execution.cancel' && command.receipt?.status === 'completed').length },
    generatedAt: new Date(now).toISOString() };
}
