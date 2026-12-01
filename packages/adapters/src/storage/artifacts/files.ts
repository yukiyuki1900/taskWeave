import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Artifact, ContentSnapshot, ExecutionTarget } from '@taskweave/contracts';
import { artifactFailure, artifactId, artifactPath, digest, hasCode, makeSnapshot, sha256, SNAPSHOT_LIMITS, validateSnapshot } from '@taskweave/core';
import type { ArtifactFiles } from '@taskweave/core/ports';

const excluded = new Set(['.git', '.taskweave', '.worktrees', 'node_modules']);
function omitted(name: string): boolean { return excluded.has(name) || ((name === '.env' || name.startsWith('.env.')) && name !== '.env.example'); }

/** Private local storage. Integrity checks are not a sandbox against same-UID hostile processes. */
export class LocalArtifactFiles implements ArtifactFiles {
  private constructor(private readonly root: string) {}
  static async open(directory: string): Promise<LocalArtifactFiles> {
    const root = path.resolve(directory);
    // Parent of the configured root is administered by the host, just like the SQLite directory.
    await mkdir(root, { recursive: true, mode: 0o700 });
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink()) artifactFailure('ARTIFACT_PATH_DENIED');
    return new LocalArtifactFiles(root);
  }
  private space(spaceId: string): string { artifactId(spaceId); return path.join(this.root, 'spaces', sha256(spaceId)); }
  private async directories(directory: string, create: boolean): Promise<void> {
    const relative = path.relative(this.root, directory);
    if (relative.startsWith('..') || path.isAbsolute(relative)) artifactFailure('ARTIFACT_PATH_DENIED');
    let current = this.root;
    for (const component of ['', ...relative.split('/').filter(Boolean)]) {
      if (component) current = path.join(current, component);
      if (create) {
        try { await mkdir(current, { mode: 0o700 }); await this.syncDirectory(path.dirname(current)); }
        catch (error) { if (!hasCode(error, 'EEXIST')) throw error; }
      }
      const info = await lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink()) artifactFailure('ARTIFACT_PATH_DENIED');
    }
  }
  private async bytes(file: string, maximum = SNAPSHOT_LIMITS.fileBytes): Promise<Buffer> {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size > maximum) artifactFailure('ARTIFACT_PATH_DENIED');
      // Bounded read also handles a file growing after stat; never allocate an unbounded readFile.
      const buffer = Buffer.alloc(Math.min(before.size + 1, maximum + 1));
      let length = 0;
      while (length < buffer.length) {
        const result = await handle.read(buffer, length, buffer.length - length, length);
        if (!result.bytesRead) break;
        length += result.bytesRead;
      }
      const after = await handle.stat();
      if (length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) artifactFailure('SOURCE_CHANGED');
      return buffer.subarray(0, length);
    } finally { await handle.close(); }
  }
  private async syncDirectory(directory: string): Promise<void> {
    const handle = await open(directory, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  }
  private async immutable(file: string, data: Uint8Array): Promise<void> {
    await this.directories(path.dirname(file), true);
    const temporary = path.join(path.dirname(file), `_pending-${randomUUID()}`);
    const handle = await open(temporary, 'wx', 0o600);
    try {
      try { await handle.writeFile(data); await handle.chmod(0o444); await handle.sync(); }
      finally { await handle.close(); }
      try { await link(temporary, file); }
      catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error;
        const existing = await this.bytes(file, Math.max(SNAPSHOT_LIMITS.fileBytes, data.byteLength));
        if (!existing.equals(Buffer.from(data))) artifactFailure('BLOB_CONTENT_CONFLICT');
      }
      await this.syncDirectory(path.dirname(file));
    } finally { await unlink(temporary); }
  }
  async put(spaceId: string, bytes: Uint8Array): Promise<{ sha256: string; bytes: number }> {
    artifactId(spaceId);
    if (bytes.byteLength > SNAPSHOT_LIMITS.fileBytes) artifactFailure('SNAPSHOT_LIMIT');
    const copy = Buffer.from(bytes); const hash = sha256(copy);
    await this.immutable(path.join(this.space(spaceId), 'blobs', hash), copy);
    return { sha256: hash, bytes: copy.byteLength };
  }
  async read(spaceId: string, hash: string): Promise<Uint8Array> {
    digest(hash); const directory = path.join(this.space(spaceId), 'blobs');
    await this.directories(directory, false);
    const data = await this.bytes(path.join(directory, hash));
    if (sha256(data) !== hash) artifactFailure('BLOB_CONTENT_CONFLICT');
    return data;
  }
  async saveSnapshot(snapshot: ContentSnapshot): Promise<void> {
    validateSnapshot(snapshot);
    for (const file of snapshot.files) {
      const data = await this.read(snapshot.spaceId, file.sha256);
      if (data.byteLength !== file.bytes) artifactFailure('BLOB_CONTENT_CONFLICT');
    }
    await this.immutable(path.join(this.space(snapshot.spaceId), 'snapshots', snapshot.id + '.json'), Buffer.from(JSON.stringify(makeSnapshot(snapshot.spaceId, snapshot.files))));
  }
  async verify(snapshot: ContentSnapshot): Promise<void> {
    validateSnapshot(snapshot);
    const directory = path.join(this.space(snapshot.spaceId), 'snapshots');
    await this.directories(directory, false);
    const manifest = await this.bytes(path.join(directory, snapshot.id + '.json'));
    if (manifest.toString('utf8') !== JSON.stringify(makeSnapshot(snapshot.spaceId, snapshot.files))) artifactFailure('SNAPSHOT_CONTENT_CONFLICT');
    for (const file of snapshot.files) {
      if ((await this.read(snapshot.spaceId, file.sha256)).byteLength !== file.bytes) artifactFailure('BLOB_CONTENT_CONFLICT');
    }
  }
  async capture(spaceId: string, directory: string): Promise<ContentSnapshot> {
    artifactId(spaceId); const source = path.resolve(directory);
    const info = await lstat(source);
    if (!info.isDirectory() || info.isSymbolicLink()) artifactFailure('ARTIFACT_PATH_DENIED');
    const storeRelative = path.relative(source, this.root);
    if (!storeRelative || (!storeRelative.startsWith('..') && !path.isAbsolute(storeRelative) && !omitted(storeRelative.split(path.sep)[0]))) artifactFailure('ARTIFACT_STORE_IN_SOURCE');
    const files: Artifact[] = []; let total = 0; let entries = 0;
    const walk = async (current: string, prefix: string): Promise<void> => {
      // Reject symlink directories again immediately before descending.
      const stat = await lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) artifactFailure('ARTIFACT_PATH_DENIED');
      for (const entry of (await readdir(current)).sort()) {
        if (omitted(entry)) continue;
        if (++entries > 4096) artifactFailure('SNAPSHOT_LIMIT');
        const name = prefix ? prefix + '/' + entry : entry; artifactPath(name);
        if (name.split('/').length > 32) artifactFailure('SNAPSHOT_LIMIT');
        const file = path.join(current, entry); const item = await lstat(file);
        if (item.isSymbolicLink() || (!item.isDirectory() && !item.isFile())) artifactFailure('ARTIFACT_PATH_DENIED');
        if (item.isDirectory()) { await walk(file, name); continue; }
        if (item.nlink !== 1 || files.length >= SNAPSHOT_LIMITS.files || item.size > SNAPSHOT_LIMITS.fileBytes) artifactFailure('SNAPSHOT_LIMIT');
        const data = await this.bytes(file); total += data.byteLength;
        if (total > SNAPSHOT_LIMITS.totalBytes) artifactFailure('SNAPSHOT_LIMIT');
        const hash = sha256(data);
        await this.immutable(path.join(this.space(spaceId), 'blobs', hash), data);
        files.push({ path: name, sha256: hash, bytes: data.byteLength });
      }
    };
    await walk(source, '');
    const snapshot = makeSnapshot(spaceId, files); await this.saveSnapshot(snapshot); return snapshot;
  }
  attemptDirectory(target: ExecutionTarget): string {
    artifactId(target.taskId); artifactId(target.executionId);
    if (target.workflow) { artifactId(target.workflow.runId); artifactId(target.workflow.nodeId); artifactId(target.workflow.attemptId); }
    return path.join(this.space(target.spaceId), 'attempts', sha256(target.executionId), 'workspace');
  }
  async materialize(target: ExecutionTarget, snapshot: ContentSnapshot): Promise<string> {
    if (target.spaceId !== snapshot.spaceId) artifactFailure('SNAPSHOT_SPACE_MISMATCH');
    await this.verify(snapshot);
    const workspace = this.attemptDirectory(target); const attempt = path.dirname(workspace);
    await this.directories(path.dirname(attempt), true);
    // Reserve once. An existing or partial directory is never reused or silently cleaned.
    await mkdir(attempt, { mode: 0o700 });
    await this.syncDirectory(path.dirname(attempt));
    await mkdir(workspace, { mode: 0o700 });
    await this.syncDirectory(attempt);
    for (const file of snapshot.files) {
      const destination = path.join(workspace, ...file.path.split('/'));
      await this.directories(path.dirname(destination), true);
      const handle = await open(destination, 'wx', 0o600);
      try { await handle.writeFile(await this.read(target.spaceId, file.sha256)); await handle.sync(); }
      finally { await handle.close(); }
    }
    const parents = new Set(snapshot.files.map(file => path.dirname(path.join(workspace, ...file.path.split('/')))));
    for (const parent of parents) await this.syncDirectory(parent);
    await this.syncDirectory(workspace);
    await this.immutable(path.join(attempt, 'ready.json'), Buffer.from(JSON.stringify({ target, snapshotId: snapshot.id })));
    return workspace;
  }
  async verifyAttempt(target: ExecutionTarget, snapshotId: string): Promise<string> {
    digest(snapshotId);
    const directory = this.attemptDirectory(target); const attempt = path.dirname(directory);
    await this.directories(directory, false);
    const marker = JSON.parse((await this.bytes(path.join(attempt, 'ready.json'))).toString('utf8')) as { target: ExecutionTarget; snapshotId: string };
    // Compare fields, not caller property order.
    if (marker.snapshotId !== snapshotId || marker.target.spaceId !== target.spaceId || marker.target.taskId !== target.taskId
      || marker.target.executionId !== target.executionId || marker.target.workflow?.runId !== target.workflow?.runId
      || marker.target.workflow?.nodeId !== target.workflow?.nodeId || marker.target.workflow?.attemptId !== target.workflow?.attemptId) artifactFailure('ATTEMPT_BINDING_CONFLICT');
    return directory;
  }
}
