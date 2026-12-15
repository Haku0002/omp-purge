import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { PurgePassResult } from "./types.ts";

/**
 * Render a strictly counts-only manifest (DESIGN §2.4: NEVER quote original text).
 */
export function renderManifestMarkdown(result: PurgePassResult): string {
  const lines: string[] = [];
  lines.push(`# Purge manifest (${result.date})`);
  lines.push("");
  lines.push(`- **Status:** ${result.status}`);
  lines.push(`- **Mode:** ${result.mode}${result.dryRun ? " (dry-run)" : ""}`);
  if (result.scope) {
    const scopeNote =
      result.scope === "active" && (result.skippedPreCompactionLines ?? 0) > 0
        ? `active (from line ${(result.activeStartLine ?? 0) + 1}; ${result.skippedPreCompactionLines} pre-compaction lines skipped)`
        : result.scope;
    lines.push(`- **Scope:** ${scopeNote}`);
  }
  lines.push(`- **Target file:** \`${result.sessionFile}\``);
  if (result.backupPath) {
    lines.push(`- **Backup path:** \`${result.backupPath}\``);
  }
  lines.push(`- **Model used:** ${result.modelUsed || "none"}`);
  const failedAttempts = (result.attempts || []).filter((a) => a.status === "failed");
  if (failedAttempts.length > 0) {
    lines.push(`- **Skipped/failed models:** ${failedAttempts.map((a) => `${a.model} (${a.reason || "failed"})`).join("; ")}`);
  }
  lines.push(`- **Size (bytes):** ${result.preEditSize} -> ${result.postEditSize ?? result.preEditSize}`);
  lines.push(`- **Lines:** ${result.preLineCount} -> ${result.postLineCount ?? result.preLineCount} (appended during run: ${result.appendedLineCount ?? 0})`);
  lines.push(`- **Lines touched:** ${result.modifiedLineCount} (untouched lines byte-identical: ${result.validation?.stats?.untouchedChecked ?? result.preLineCount - result.modifiedLineCount})`);
  lines.push(`- **Segments replaced:** ${result.segmentsReplaced} (characters removed approx: ${result.charsRemoved})`);
  if (result.turnsCoarsened > 0) {
    lines.push(`- **Whole turns coarsened (force):** ${result.turnsCoarsened}`);
  }
  lines.push(`- **Clean-cache head stamp:** ${result.headStamped ? "applied" : "not applied"}`);
  lines.push("");
  lines.push("## Category counts");
  lines.push("");
  const entries = Object.entries(result.categoryCounts || {});
  if (entries.length === 0) {
    lines.push("- None (0 segments replaced)");
  } else {
    for (const [cat, count] of entries.sort((a, b) => a[0].localeCompare(b[0]))) {
      lines.push(`- \`${cat}\`: ${count}`);
    }
  }
  if (result.keptCount > 0) {
    lines.push(`- Kept (discuss-level / keepIf): ${result.keptCount}`);
  }
  if (result.secretsDetected) {
    lines.push("");
    lines.push("- **Security note:** credential-shaped secrets were replaced; the backup copy still contains them, so rotate any real credentials.");
  }
  if ((result.snapcompactFrameHits ?? 0) > 0) {
    lines.push("");
    lines.push(
      `- **Snapcompact frame note:** ${result.snapcompactFrameHits} replaced segment(s) also appeared inside pre-rendered snapcompact PNG frames. The plain-text archive was updated for future compactions; if refusals persist immediately, run \`/handoff\` or start a fresh session.`,
    );
  }

  lines.push("");
  lines.push("## Validation & fork safety");
  lines.push("");
  if (result.dryRun) {
    lines.push("- Dry-run: no edits written, no backup created.");
  } else if (result.modifiedLineCount === 0 && !result.backupPath && result.validation) {
    lines.push("- No edits needed: original file untouched, no redundant backup written.");
    lines.push(`- **Validation verdict:** ${result.validation.ok ? "PASS" : "FAIL"}`);
    const fsStats = result.validation.stats.forkSafety;
    lines.push(`- **Parent session untouched:** ${fsStats.parentUntouched ? "yes" : "NO"} (${fsStats.parentReason})`);
    lines.push(`- **Companion storage untouched:** ${fsStats.companionUntouched ? "yes" : "NO"} (${fsStats.companionReason})`);
  } else if (result.validation) {
    lines.push(`- **Validation verdict:** ${result.validation.ok ? "PASS" : "FAIL"}`);
    lines.push(`- **Residual hits (replaced / unkept):** ${result.validation.stats.residualReplaced} / ${result.validation.stats.residualUnkept}`);
    const fsStats = result.validation.stats.forkSafety;
    lines.push(`- **Parent session untouched:** ${fsStats.parentUntouched ? "yes" : "NO"} (${fsStats.parentReason})`);
    lines.push(`- **Companion storage untouched:** ${fsStats.companionUntouched ? "yes" : "NO"} (${fsStats.companionReason})`);
    if (result.validation.errors.length > 0) {
      lines.push("- **Errors:**");
      for (const err of result.validation.errors) {
        lines.push(`  - ${err}`);
      }
    }
  }

  return lines.join("\n") + "\n";
}

export function writeManifestFile(manifestPath: string, result: PurgePassResult): string {
  const md = renderManifestMarkdown(result);
  mkdirSync(path.dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, md, "utf8");
  return md;
}
