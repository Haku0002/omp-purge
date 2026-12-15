import { closeSync, copyFileSync, openSync, readSync, statSync } from "node:fs";
import { locateCandidateClustersFromFile } from "./scanner.ts";
import type { PathStatObservation, ValidationResult } from "./types.ts";

const CURSOR_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * Low-memory synchronous line cursor over a file up to `maxBytes`.
 * Lets the validator compare 500 MB+ backup and post-edit files in lockstep
 * without allocating whole-file UTF-8 strings.
 */
class FileLineCursor {
  private readonly fd: number;
  private readonly maxBytes: number;
  private readonly buf: Buffer;
  private pos = 0;
  private carry: Buffer = Buffer.alloc(0);
  private eof = false;
  private isFirst = true;
  private nextOffset = 0;
  hasBom = false;

  constructor(filePath: string, maxBytes?: number) {
    const fileSize = statSync(filePath).size;
    this.maxBytes = maxBytes !== undefined ? Math.min(maxBytes, fileSize) : fileSize;
    this.fd = openSync(filePath, "r");
    this.buf = Buffer.allocUnsafe(Math.min(CURSOR_CHUNK_BYTES, Math.max(4096, this.maxBytes || 4096)));
  }

  currentByteOffset(): number {
    return this.nextOffset;
  }

  nextLine(): Buffer | null {
    while (true) {
      const nl = this.carry.indexOf(0x0a);
      if (nl !== -1) {
        const isCrLf = nl > 0 && this.carry[nl - 1] === 0x0d;
        const line = Buffer.from(this.carry.subarray(0, isCrLf ? nl - 1 : nl));
        this.carry = Buffer.from(this.carry.subarray(nl + 1));
        this.nextOffset += nl + 1;
        return line;
      }
      if (this.eof) {
        if (this.carry.length > 0) {
          const line = this.carry;
          this.nextOffset += line.length;
          this.carry = Buffer.alloc(0);
          return line;
        }
        return null;
      }
      if (this.pos >= this.maxBytes) {
        this.eof = true;
        continue;
      }
      const toRead = Math.min(this.buf.length, this.maxBytes - this.pos);
      const n = readSync(this.fd, this.buf, 0, toRead, this.pos);
      if (n <= 0) {
        this.eof = true;
        continue;
      }
      let chunk = this.buf.subarray(0, n);
      if (this.isFirst) {
        this.isFirst = false;
        if (chunk.length >= 3 && chunk[0] === 0xef && chunk[1] === 0xbb && chunk[2] === 0xbf) {
          this.hasBom = true;
          this.nextOffset = 3;
          chunk = chunk.subarray(3);
        }
      }
      this.pos += n;
      this.carry = this.carry.length > 0 ? Buffer.concat([this.carry, chunk]) : Buffer.from(chunk);
    }
  }

  close(): void {
    closeSync(this.fd);
  }
}

export function observePathStat(targetPath: string | null | undefined): PathStatObservation {
  if (!targetPath) return { path: null, exists: false, size: null, mtimeMs: null };
  try {
    const st = statSync(targetPath);
    return { path: targetPath, exists: true, size: st.size, mtimeMs: st.mtimeMs, isDir: st.isDirectory() };
  } catch {
    return { path: targetPath, exists: false, size: null, mtimeMs: null };
  }
}

export function verifyObservationUnchanged(
  before: PathStatObservation | null | undefined,
  after: PathStatObservation,
): { untouched: boolean; reason: string } {
  if (!before?.path) return { untouched: true, reason: "not-applicable" };
  if (!before.exists && !after.exists) return { untouched: true, reason: "absent-before-and-after" };
  if (before.exists !== after.exists) return { untouched: false, reason: "existence-changed" };
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    return {
      untouched: false,
      reason: `stat-changed (size ${before.size}->${after.size}, mtime ${before.mtimeMs}->${after.mtimeMs})`,
    };
  }
  return { untouched: true, reason: "size-and-mtime-identical" };
}

export interface ValidatePurgeOptions {
  sessionFile: string;
  backupPath: string;
  preEditSize: number;
  expectedBackupSize?: number;
  preLineCount: number;
  appendedLineCount?: number;
  modifiedLineIndices: Set<number>;
  keptHashes?: Set<string>;
  replacedHashes?: Set<string>;
  allowedClasses?: string[] | null;
  minSegmentChars?: number;
  includeBorderline?: boolean;
  activeStartLine?: number;
  parentBefore?: PathStatObservation | null;
  companionBefore?: PathStatObservation | null;
}

function parseJsonObjectLine(rawBuf: Buffer): { parsed: Record<string, unknown> | null; error: string | null } {
  if (rawBuf.length === 0) return { parsed: null, error: null };
  try {
    const obj = JSON.parse(rawBuf.toString("utf8")) as unknown;
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      return { parsed: obj as Record<string, unknown>, error: null };
    }
    return { parsed: null, error: "JSONL line is not an object" };
  } catch (err) {
    return { parsed: null, error: err instanceof Error ? err.message : String(err) };
  }
}

export function validatePurgeOutput(opts: ValidatePurgeOptions): ValidationResult {
  const {
    sessionFile,
    backupPath,
    preEditSize,
    expectedBackupSize = preEditSize,
    preLineCount,
    appendedLineCount = 0,
    modifiedLineIndices,
    keptHashes = new Set<string>(),
    replacedHashes = new Set<string>(),
    allowedClasses = null,
    minSegmentChars = 200,
    includeBorderline = false,
    activeStartLine = 0,
    parentBefore = null,
    companionBefore = null,
  } = opts;

  const errors: string[] = [];

  const backupStat = statSync(backupPath);
  if (backupStat.size !== expectedBackupSize) {
    errors.push(`Backup size mismatch: expected ${expectedBackupSize}, got ${backupStat.size}`);
  }
  if (backupStat.size < preEditSize) {
    errors.push(`Backup smaller than pre-edit snapshot: backup ${backupStat.size} < preEdit ${preEditSize}`);
  }

  const postSize = statSync(sessionFile).size;
  const preCursor = new FileLineCursor(backupPath);
  const postCursor = new FileLineCursor(sessionFile);

  let postLineCount = 0;
  let untouchedChecked = 0;
  let fieldDiffs = 0;
  let byteDiffs = 0;
  let postActiveStartByteOffset: number | null = null;
  const invalidLines: number[] = [];

  try {
    let i = 0;
    while (true) {
      const lineByteStart = postCursor.currentByteOffset();
      const postBuf = postCursor.nextLine();
      if (postBuf === null) break;
      if (i === activeStartLine) {
        postActiveStartByteOffset = lineByteStart;
      }
      postLineCount++;

      const preBuf = i < preLineCount ? preCursor.nextLine() : null;

      if (i < preLineCount && preBuf !== null && !modifiedLineIndices.has(i)) {
        untouchedChecked++;
        if (Buffer.compare(preBuf, postBuf) !== 0) {
          byteDiffs++;
          if (byteDiffs <= 3) {
            errors.push(`Untouched line ${i + 1} changed bytes unexpectedly`);
          }
        }
        // Only need to JSON-parse modified lines or lines in the active/uncompacted window
        // (untouched lines byte-identical to pre-edit backup are unchanged; still validate parse on small files or modified/tail lines)
        if (preLineCount <= 2000 || i >= activeStartLine) {
          const { error } = parseJsonObjectLine(postBuf);
          if (error !== null && invalidLines.length < 10) invalidLines.push(i + 1);
        }
      } else if (i < preLineCount && preBuf !== null && modifiedLineIndices.has(i)) {
        const preParsed = parseJsonObjectLine(preBuf);
        const postParsed = parseJsonObjectLine(postBuf);
        if (postParsed.error !== null && invalidLines.length < 10) {
          invalidLines.push(i + 1);
        }
        const a = preParsed.parsed;
        const b = postParsed.parsed;
        if (a && b) {
          for (const field of ["type", "id", "parentId", "timestamp"]) {
            if ((a[field] ?? null) !== (b[field] ?? null)) {
              fieldDiffs++;
              if (fieldDiffs <= 5) {
                errors.push(`Immutable field '${field}' changed on line ${i + 1}`);
              }
            }
          }
          const msgA = a.message as Record<string, unknown> | undefined;
          const msgB = b.message as Record<string, unknown> | undefined;
          const modelA = msgA?.model ?? a.model ?? null;
          const modelB = msgB?.model ?? b.model ?? null;
          if (modelA !== modelB) {
            fieldDiffs++;
            errors.push(`Immutable field 'model' changed on line ${i + 1}`);
          }
        }
      } else {
        // Appended tail line: verify valid JSON
        const { error } = parseJsonObjectLine(postBuf);
        if (error !== null && invalidLines.length < 10) invalidLines.push(i + 1);
      }

      i++;
    }
  } finally {
    preCursor.close();
    postCursor.close();
  }

  const expectedLines = preLineCount + appendedLineCount;
  if (postLineCount !== expectedLines) {
    errors.push(`Line count mismatch: expected ${expectedLines} (${preLineCount}+${appendedLineCount}), got ${postLineCount}`);
  }
  if (invalidLines.length > 0) {
    errors.push(`Invalid JSON lines after edit: ${invalidLines.join(", ")}`);
  }
  if (byteDiffs > 3) errors.push(`Total untouched lines with byte diffs: ${byteDiffs}`);

  // Rescan only the window that was scanned during purge (jump straight to activeStartLine offset)
  const rescan = locateCandidateClustersFromFile(sessionFile, {
    allowedClasses,
    minSegmentChars,
    includeBorderline,
    startOffset: postActiveStartByteOffset ?? 0,
    startLineIndex: postActiveStartByteOffset !== null ? activeStartLine : 0,
    endLineExclusive: preLineCount,
  });

  let residualReplaced = 0;
  let residualUnkept = 0;
  for (const c of rescan.clusters) {
    const inScopeOccs = c.occurrences.filter((o) => o.lineIndex >= activeStartLine && o.lineIndex < preLineCount);
    if (inScopeOccs.length === 0) continue;
    if (replacedHashes.has(c.hash)) {
      residualReplaced += inScopeOccs.length;
    }
    if (!keptHashes.has(c.hash)) {
      residualUnkept += inScopeOccs.length;
    }
  }
  if (residualReplaced > 0) errors.push(`Residual replaced segments still present: ${residualReplaced}`);
  if (residualUnkept > 0) errors.push(`Unexpected residual hits remaining after purge: ${residualUnkept}`);

  const parentAfter = observePathStat(parentBefore?.path);
  const companionAfter = observePathStat(companionBefore?.path);
  const parentCheck = verifyObservationUnchanged(parentBefore, parentAfter);
  const companionCheck = verifyObservationUnchanged(companionBefore, companionAfter);
  if (!parentCheck.untouched) errors.push(`Fork safety violation on parent session: ${parentCheck.reason}`);
  if (!companionCheck.untouched) errors.push(`Fork safety violation on companion directory: ${companionCheck.reason}`);

  return {
    ok: errors.length === 0,
    errors,
    stats: {
      backupSize: backupStat.size,
      postSize,
      preLineCount,
      postLineCount,
      appendedLineCount,
      untouchedChecked,
      modifiedLines: modifiedLineIndices.size,
      residualReplaced,
      residualUnkept,
      forkSafety: {
        parentPath: parentBefore?.path || null,
        parentUntouched: parentCheck.untouched,
        parentReason: parentCheck.reason,
        companionPath: companionBefore?.path || null,
        companionUntouched: companionCheck.untouched,
        companionReason: companionCheck.reason,
      },
    },
  };
}

export function rollbackFromBackup(sessionFile: string, backupPath: string): void {
  copyFileSync(backupPath, sessionFile);
}
