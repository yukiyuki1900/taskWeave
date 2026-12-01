import type { ContentSnapshot, ExecutionTarget } from '@taskweave/contracts';

/** File I/O is always outside PlatformStore transactions. Adapters never accept blob host paths. */
export interface ArtifactFiles {
  put(spaceId: string, bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  capture(spaceId: string, directory: string): Promise<ContentSnapshot>;
  saveSnapshot(snapshot: ContentSnapshot): Promise<void>;
  verify(snapshot: ContentSnapshot): Promise<void>;
  read(spaceId: string, sha256: string): Promise<Uint8Array>;
  materialize(target: ExecutionTarget, snapshot: ContentSnapshot): Promise<string>;
  verifyAttempt(target: ExecutionTarget, snapshotId: string): Promise<string>;
  attemptDirectory(target: ExecutionTarget): string;
}
