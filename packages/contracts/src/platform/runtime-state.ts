import type { ExecutionTarget, PinnedReference } from './domain.ts';

export interface RuntimeSession extends ExecutionTarget {
  startCommandId: string;
  revision: number;
  phase: 'active' | 'waiting_input' | 'terminal' | 'unknown';
  taskIdLocal?: string;
  checkpoint?: PinnedReference;
  localSeq: number;
  failureCode?: string;
  createdAt: string;
  updatedAt: string;
  executionMs: number;
  humanWaitMs: number;
}
export interface RuntimeEffect {
  key: string;
  kind: 'model' | 'tool' | 'check';
  inputDigest: string;
  state: 'started' | 'finished';
  startedAt: string;
  finishedAt?: string;
  result?: unknown;
}
export interface RuntimeObservation {
  seq: number;
  time: string;
  type: string;
  data: Record<string, unknown>;
}
