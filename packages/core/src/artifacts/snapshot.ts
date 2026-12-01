import type { Artifact, ContentSnapshot, FileChange } from '@taskweave/contracts';
import { sha256 } from '../hash.ts';
import { TaskWeaveError } from '../errors.ts';

export const SNAPSHOT_LIMITS = Object.freeze({ files: 512, fileBytes: 8 * 1024 * 1024, totalBytes: 32 * 1024 * 1024 });
export function artifactFailure(code: string): never { throw new TaskWeaveError(code, `产物操作未完成：${code}`); }
export function artifactId(value: string): void {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value)) artifactFailure('INVALID_PLATFORM_ID');
}
export function artifactPath(value: string): void {
  if (typeof value !== 'string' || !value || value.length > 512 || value.normalize('NFC') !== value
    || /[\\\x00-\x1f\x7f:<>"|?*]/.test(value) || value.split('/').some(part => !part || part === '.' || part === '..'
      || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part))) artifactFailure('INVALID_ARTIFACT_PATH');
}
export function digest(value: string): void {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) artifactFailure('INVALID_CONTENT_DIGEST');
}
/** Fixed field order and lexical path ordering form the versioned v1 manifest encoding. */
export function makeSnapshot(spaceId: string, input: Artifact[]): ContentSnapshot {
  artifactId(spaceId);
  if (!Array.isArray(input) || input.length > SNAPSHOT_LIMITS.files) artifactFailure('SNAPSHOT_LIMIT');
  const paths = new Set<string>(); const casing = new Map<string, string>(); let total = 0;
  const files = input.map(file => {
    artifactPath(file.path); digest(file.sha256);
    const collision = file.path.toLowerCase();
    if (paths.has(collision)) artifactFailure('SNAPSHOT_PATH_CONFLICT');
    paths.add(collision);
    const components = file.path.split('/');
    for (let length = 1; length <= components.length; length++) {
      const prefix = components.slice(0, length).join('/'); const key = prefix.toLowerCase();
      if (casing.has(key) && casing.get(key) !== prefix) artifactFailure('SNAPSHOT_PATH_CONFLICT');
      casing.set(key, prefix);
    }
    if (!Number.isSafeInteger(file.bytes) || file.bytes < 0 || file.bytes > SNAPSHOT_LIMITS.fileBytes) artifactFailure('SNAPSHOT_LIMIT');
    total += file.bytes;
    return { path: file.path, sha256: file.sha256, bytes: file.bytes };
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  // A file cannot also be a parent directory, including on case-insensitive hosts.
  for (const file of files) {
    const parts = file.path.toLowerCase().split('/'); parts.pop();
    while (parts.length) { if (paths.has(parts.join('/'))) artifactFailure('SNAPSHOT_PATH_CONFLICT'); parts.pop(); }
  }
  if (total > SNAPSHOT_LIMITS.totalBytes) artifactFailure('SNAPSHOT_LIMIT');
  const hash = sha256(JSON.stringify({ version: 1, files }));
  return { spaceId, id: hash, sha256: hash, files };
}
export function validateSnapshot(snapshot: ContentSnapshot): void {
  const expected = makeSnapshot(snapshot.spaceId, snapshot.files);
  if (snapshot.id !== expected.id || snapshot.sha256 !== expected.sha256
    || snapshot.files.some((file, index) => file.path !== expected.files[index].path || file.sha256 !== expected.files[index].sha256 || file.bytes !== expected.files[index].bytes)) artifactFailure('SNAPSHOT_CONTENT_CONFLICT');
}
export function snapshotChanges(before: ContentSnapshot, after: ContentSnapshot): FileChange[] {
  validateSnapshot(before); validateSnapshot(after);
  if (before.spaceId !== after.spaceId) artifactFailure('SNAPSHOT_SPACE_MISMATCH');
  const old = new Map(before.files.map(file => [file.path, file.sha256]));
  const next = new Map(after.files.map(file => [file.path, file.sha256]));
  return [...new Set([...old.keys(), ...next.keys()])].sort().flatMap(path => {
    const a = old.get(path); const b = next.get(path);
    if (a === b) return [];
    return [{ path, kind: a === undefined ? 'added' : b === undefined ? 'deleted' : 'modified',
      ...(a === undefined ? {} : { before: a }), ...(b === undefined ? {} : { after: b }) } as FileChange];
  });
}
