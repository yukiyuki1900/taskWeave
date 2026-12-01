import { AsyncLocalStorage } from 'node:async_hooks';
import { hostname } from 'node:os';
import { lstat, open, readFile, unlink } from 'node:fs/promises';
import { hasCode, TaskWeaveError } from '@taskweave/core';
import type { WorkspaceLock } from '@taskweave/core/ports';

/** Uses the existing run.lock format; only cooperating local executors observe this lock. */
export class FileWorkspaceLock implements WorkspaceLock {
  private readonly context = new AsyncLocalStorage<{ active: boolean }>();
  constructor(private readonly file: string) {}

  async withLock<T>(action: () => Promise<T>): Promise<T> {
    let handle;
    try { handle = await open(this.file, 'wx', 0o600); }
    catch (error) {
      if (hasCode(error, 'EEXIST')) throw new TaskWeaveError('WORKSPACE_BUSY', '工作区已有执行器或遗留锁；确认进程退出后使用 unlock');
      throw error;
    }
    const token = { active: true };
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, host: hostname(), createdAt: new Date().toISOString() }));
      await handle.sync();
      return await this.context.run(token, action);
    } finally {
      token.active = false;
      await handle.close();
      await unlink(this.file);
    }
  }

  assertLocked(): void {
    if (!this.context.getStore()?.active) throw new TaskWeaveError('LOCK_REQUIRED', '内部操作必须持有当前工作区锁');
  }

  async unlock(): Promise<void> {
    let info;
    try { info = await lstat(this.file); }
    catch (error) { if (hasCode(error, 'ENOENT')) return; throw error; }
    if (!info.isFile() || info.isSymbolicLink()) throw new TaskWeaveError('LOCK_INVALID', '锁文件类型无效');
    const value = JSON.parse(await readFile(this.file, 'utf8')) as { pid?: number; host?: string };
    if (value.host !== hostname() || !Number.isSafeInteger(value.pid) || Number(value.pid) < 1) {
      throw new TaskWeaveError('LOCK_INVALID', '无法确认锁归属，不会自动删除');
    }
    try {
      process.kill(value.pid!, 0);
      throw new TaskWeaveError('WORKSPACE_BUSY', '锁所属进程仍然存活');
    } catch (error) { if (!hasCode(error, 'ESRCH')) throw error; }
    const current = await lstat(this.file);
    if (current.ino !== info.ino || current.mtimeMs !== info.mtimeMs) throw new TaskWeaveError('WORKSPACE_BUSY', '锁已变化，请重新检查');
    await unlink(this.file);
  }
}
