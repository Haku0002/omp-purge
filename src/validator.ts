import { copyFileSync, readFileSync, statSync } from "node:fs";
import { locateCandidateClusters, parseSessionLines } from "./scanner.ts";
import type { PathStatObservation, ValidationResult } from "./types.ts";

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
  preLineCount: number;
  appendedLineCount?: number;
  modifiedLineIndices: Set<number>;
  keptHashes?: Set<string>;
  replacedHashes?: Set<string>;
  allowedClasses?: string[] | null;
  minSegmentChars?: number;
  includeBorderline?: boolean;
  parentBefore?: PathStatObservation | null;
  companionBefore?: PathStatObservation | null;
}

export function validatePurgeOutput(opts: ValidatePurgeOptions): ValidationResult {
  const {
    sessionFile,
    backupPath,
    preEditSize,
    preLineCount,
    appendedLineCount = 0,
    modifiedLineIndices,
    keptHashes = new Set<string>(),
    replacedHashes = new Set<string>(),
    allowedClasses = null,
    minSegmentChars = 200,
    includeBorderline = false,
    parentBefore = null,
    companionBefore = null,
  } = opts;

  const errors: string[] = [];

  const backupStat = statSync(backupPath);
  if (backupStat.size !== preEditSize) {
    errors.push(`Backup size mismatch: expected ${preEditSize}, got ${backupStat.size}`);
  }

  const backupRaw = readFileSync(backupPath, "utf8");
  const postRaw = readFileSync(sessionFile, "utf8");
  const preParsed = parseSessionLines(backupRaw);
  const postParsed = parseSessionLines(postRaw);

  const expectedLines = preLineCount + appendedLineCount;
  if (postParsed.records.length !== expectedLines) {
    errors.push(`Line count mismatch: expected ${expectedLines} (${preLineCount}+${appendedLineCount}), got ${postParsed.records.length}`);
  }

  const invalidLines = postParsed.records.filter((r) => r.parseError !== null).map((r) => r.index + 1);
  if (invalidLines.length > 0) {
    errors.push(`Invalid JSON lines after edit: ${invalidLines.slice(0, 10).join(", ")}`);
  }

  const checkCount = Math.min(preParsed.records.length, postParsed.records.length, preLineCount);
  let untouchedChecked = 0;
  let fieldDiffs = 0;
  let byteDiffs = 0;

  for (let i = 0; i < checkCount; i++) {
    const preRec = preParsed.records[i];
    const postRec = postParsed.records[i];
    if (!modifiedLineIndices.has(i)) {
      untouchedChecked++;
      if (preRec.raw !== postRec.raw) {
        byteDiffs++;
        if (byteDiffs <= 3) {
          errors.push(`Untouched line ${i + 1} changed bytes unexpectedly`);
        }
      }
      continue;
    }
    const a = preRec.parsed;
    const b = postRec.parsed;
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
  }
  if (byteDiffs > 3) errors.push(`Total untouched lines with byte diffs: ${byteDiffs}`);

  const preWindowRecords = postParsed.records.slice(0, preLineCount);
  const rescan = locateCandidateClusters(preWindowRecords, {
    allowedClasses,
    minSegmentChars,
    includeBorderline,
  });

  let residualReplaced = 0;
  let residualUnkept = 0;
  for (const c of rescan.clusters) {
    if (replacedHashes.has(c.hash)) {
      residualReplaced += c.occurrences.length;
    }
    if (!keptHashes.has(c.hash)) {
      residualUnkept += c.occurrences.length;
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
      postSize: statSync(sessionFile).size,
      preLineCount,
      postLineCount: postParsed.records.length,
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
