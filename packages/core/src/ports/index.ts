export type { StateStore, ReadStateStore, LocalStateData } from './state-store.ts';
export type { WorkspaceLock } from './workspace-lock.ts';
export type { WorkspacePort } from './workspace.ts';
export type { CheckRunner, PreparedCheck } from './check-runner.ts';
export type { ModelProvider } from './model-provider.ts';
export type * from './platform-store.ts';
import type { WorkspacePort } from './workspace.ts';
import type { CheckRunner } from './check-runner.ts';

export interface RuntimeServices {
  workspace(root: string): WorkspacePort;
  checkRunner: CheckRunner;
}
export type { ArtifactFiles } from './artifact-files.ts';
