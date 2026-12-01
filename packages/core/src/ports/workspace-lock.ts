/** Serializes local workspace execution; it is neither a database transaction nor a lease. */
export interface WorkspaceLock {
  withLock<T>(action: () => Promise<T>): Promise<T>;
  assertLocked(): void;
}
