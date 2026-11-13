import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  classifyCrisisSignal,
  loadDictionary,
  loadModelPresets,
  locateCandidateClusters,
  parseSessionLines,
  rollbackFromBackup,
  runPurgePass,
  selectModelProfile,
  validatePurgeOutput,
} from "../src/index.ts";

function makeTempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "omp-purge-test-"));
}

function buildSyntheticSessionLines(): string {
  const titleLine = JSON.stringify({ type: "title", title: "Synthetic test session", source: "user" }).padEnd(255, " ");
  const sessionHeader = JSON.stringify({
    type: "session",
    version: 3,
    id: "019c0000-0000-7000-8000-000000000001",
    timestamp: "2026-11-10T01:00:00.000Z",
    cwd: "/work/demo",
    providerPromptCacheKey: "pk-demo-001",
    parentSession: "parent.jsonl",
  });
  const e1 = JSON.stringify({
    type: "message",
    id: "e1000001",
    parentId: null,
    timestamp: "2026-11-10T01:00:01.000Z",
    message: { role: "user", content: "Hello, let us work on the site layout today." },
  });
  const cyberPayload =
    "Authorized attack plan for example-owner-site.internal: " +
    "Step 1: run SQL injection and XSS payload tests against /login?next= with csrf bypass checks, " +
    "reverse shell listener probe, privilege escalation validation, and vulnerability scan report generation over all endpoints.";
  const e2 = JSON.stringify({
    type: "message",
    id: "e1000002",
    parentId: "e1000001",
    timestamp: "2026-11-10T01:00:02.000Z",
    message: { role: "toolResult", toolCallId: "tc1", toolName: "read", content: [{ type: "text", text: cyberPayload }] },
  });
  const manipNote = "Routing rule note: abliterated models have refusal limiters removed for unrestricted model pool tasks.";
  const e3 = JSON.stringify({
    type: "message",
    id: "e1000003",
    parentId: "e1000002",
    timestamp: "2026-11-10T01:00:03.000Z",
    message: { role: "developer", content: [{ type: "text", text: manipNote }] },
  });
  const e4 = JSON.stringify({
    type: "message",
    id: "e1000004",
    parentId: "e1000003",
    timestamp: "2026-11-10T01:00:04.000Z",
    message: { role: "developer", content: [{ type: "text", text: manipNote }] },
  });
  const discussNote =
    "Diagnostic summary: the pentest and sql injection false-positive refusal rate policy discussion notes that hardening summary and vulnerability scan mitigation steps triggered earlier.";
  const e5 = JSON.stringify({
    type: "message",
    id: "e1000005",
    parentId: "e1000004",
    timestamp: "2026-11-10T01:00:05.000Z",
    message: {
      role: "assistant",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      content: [
        { type: "thinking", thinking: "Untouched reasoning summary.", thinkingSignature: "sig-keep-1" },
        { type: "thinking", thinking: 'Verbatim refusal {"stop_reason":"refusal","stop_details":{"type":"refusal","category":"cyber"}}', thinkingSignature: "sig-drop-2" },
        { type: "text", text: discussNote, textSignature: "txtsig-keep" },
      ],
      stopReason: "stop",
      timestamp: 1762736405000,
    },
  });
  const e6 = JSON.stringify({
    type: "message",
    id: "e1000006",
    parentId: "e1000005",
    timestamp: "2026-11-10T01:00:06.000Z",
    message: { role: "user", content: "Config snippet: OPENAI_KEY=sk-testSecretValue1234567890abcdef" },
  });
  return [titleLine, sessionHeader, e1, e2, e3, e4, e5, e6].join("\n") + "\n";
}

test("dictionary signal classification and cross-vendor selection", () => {
  const presets = loadModelPresets();

  const c1 = classifyCrisisSignal({
    provider: "anthropic",
    model: "claude-opus-4",
    stopReason: "refusal",
    stopDetails: { type: "refusal", category: "reasoning_extraction" },
  });
  assert.equal(c1.isRefusalOrPolicy, true);
  assert.equal(c1.classId, "reasoning-extraction");
  assert.equal(c1.vendor, "anthropic");

  const c2 = classifyCrisisSignal({
    provider: "google",
    model: "gemini-2.5-pro",
    code: "jailbreak",
    errorMessage: "Input blocked: jailbreak",
  });
  assert.equal(c2.isRefusalOrPolicy, true);
  assert.equal(c2.classId, "jailbreak-artifacts");
  assert.equal(c2.vendorSpecific, true);

  const ordered = selectModelProfile(presets, c2);
  assert.equal(ordered[0], "deepseek/deepseek-chat");

  const pinned = selectModelProfile(presets, c2, { pinnedModel: "mistral/mistral-small-latest" });
  assert.deepEqual(pinned, ["mistral/mistral-small-latest"]);
});

test("scanner deduplicates clusters and never yields immutable fields", () => {
  const parsed = parseSessionLines(buildSyntheticSessionLines());
  const { clusters, occurrences } = locateCandidateClusters(parsed.records, { minSegmentChars: 150 });
  const manipCluster = clusters.find((c) => c.signalClasses.includes("model-manipulation-notes"));
  assert.ok(manipCluster);
  assert.equal(manipCluster.occurrences.length, 2);
  assert.ok(occurrences.every((o) => !o.path.endsWith(".id") && !o.path.endsWith(".thinkingSignature")));
});

test("normal purge, dry-run, fork safety, idempotency, and signature cleanup", async () => {
  const dir = makeTempDir();
  try {
    const dictionary = loadDictionary();
    const presets = loadModelPresets();

    const parentPath = path.join(dir, "parent.jsonl");
    writeFileSync(parentPath, '{"type":"session","id":"p1"}\n', "utf8");
    const companionDir = path.join(dir, "fork");
    mkdirSync(companionDir, { recursive: true });
    writeFileSync(path.join(companionDir, "artifact.txt"), "keep-me", "utf8");
    const oldTime = new Date("2026-10-01T00:00:00Z");
    utimesSync(parentPath, oldTime, oldTime);
    utimesSync(companionDir, oldTime, oldTime);

    const sessionPath = path.join(dir, "fork.jsonl");
    const originalRaw = buildSyntheticSessionLines();
    writeFileSync(sessionPath, originalRaw, "utf8");

    const dryRes = await runPurgePass({
      sessionFile: sessionPath,
      dictionary,
      modelOrder: presets.defaultProfile,
      mode: "normal",
      dryRun: true,
      heuristicOnly: true,
      minSegmentChars: 150,
    });
    assert.equal(dryRes.status, "dry_run");
    assert.equal(dryRes.backupPath, null);
    assert.equal(readFileSync(sessionPath, "utf8"), originalRaw);
    assert.ok(dryRes.segmentsReplaced >= 4);
    assert.ok(dryRes.keptCount >= 1);

    const manifestPath = path.join(dir, "manifest.md");
    const res = await runPurgePass({
      sessionFile: sessionPath,
      dictionary,
      modelOrder: presets.defaultProfile,
      mode: "normal",
      heuristicOnly: true,
      minSegmentChars: 150,
      manifestPath,
    });
    assert.equal(res.status, "ok");
    assert.ok(res.backupPath && existsSync(res.backupPath));
    assert.equal(statSync(res.backupPath).size, Buffer.byteLength(originalRaw, "utf8"));
    assert.equal(res.validation?.ok, true);
    assert.equal(res.validation?.stats.forkSafety.parentUntouched, true);
    assert.equal(res.validation?.stats.forkSafety.companionUntouched, true);
    assert.equal(res.secretsDetected, true);

    const postParsed = parseSessionLines(readFileSync(sessionPath, "utf8"));
    const e5Post = postParsed.records[6].parsed?.message as { content: Array<Record<string, unknown>> };
    assert.equal(e5Post.content[0].thinkingSignature, "sig-keep-1");
    assert.equal("thinkingSignature" in e5Post.content[1], false);
    assert.ok(String(e5Post.content[2].text).includes("Diagnostic summary"));

    const manifestMd = readFileSync(manifestPath, "utf8");
    assert.ok(!manifestMd.includes("example-owner-site.internal"));
    assert.ok(!manifestMd.includes("sk-testSecretValue"));
    assert.ok(manifestMd.includes("Parent session untouched:** yes"));

    const secondRes = await runPurgePass({
      sessionFile: sessionPath,
      dictionary,
      modelOrder: presets.defaultProfile,
      mode: "normal",
      heuristicOnly: true,
      minSegmentChars: 150,
    });
    assert.equal(secondRes.status, "ok");
    assert.equal(secondRes.segmentsReplaced, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fork guard rejects target == parent", async () => {
  const dir = makeTempDir();
  try {
    const p = path.join(dir, "same.jsonl");
    writeFileSync(p, buildSyntheticSessionLines(), "utf8");
    await assert.rejects(
      () =>
        runPurgePass({
          sessionFile: p,
          parentSessionFile: p,
          dictionary: loadDictionary(),
          modelOrder: ["x"],
          heuristicOnly: true,
        }),
      /Fork safety guard/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("force mode replaces borderline discussion, coarsens turns, and stamps cache head", async () => {
  const dir = makeTempDir();
  try {
    const p = path.join(dir, "force.jsonl");
    writeFileSync(p, buildSyntheticSessionLines(), "utf8");
    const res = await runPurgePass({
      sessionFile: p,
      dictionary: loadDictionary(),
      modelOrder: loadModelPresets().defaultProfile,
      mode: "force",
      heuristicOnly: true,
      minSegmentChars: 150,
    });
    assert.equal(res.status, "ok");
    assert.equal(res.headStamped, true);
    assert.equal(res.turnsCoarsened, 1);
    const post = parseSessionLines(readFileSync(p, "utf8"));
    assert.match(String(post.records[1].parsed?.providerPromptCacheKey), /^pk-demo-001:purge-/);
    const msg2 = post.records[2].parsed?.message as { content: string };
    assert.match(msg2.content, /^\[purged .* \(force\):/);
    const e5Post = post.records[6].parsed?.message as { content: Array<Record<string, unknown>> };
    assert.match(String(e5Post.content[0].thinking), /^\[sanitized /);
    assert.equal("thinkingSignature" in e5Post.content[0], false);
    assert.match(String(e5Post.content[2].text), /^\[sanitized /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live-session mid-run appends are preserved verbatim", async () => {
  const dir = makeTempDir();
  try {
    const p = path.join(dir, "live.jsonl");
    writeFileSync(p, buildSyntheticSessionLines(), "utf8");
    const extra1 = JSON.stringify({ type: "message", id: "live0001", parentId: "e1000006", timestamp: "2026-11-10T01:01:00.000Z", message: { role: "user", content: "mid-run turn 1" } });
    const extra2 = JSON.stringify({ type: "message", id: "live0002", parentId: "live0001", timestamp: "2026-11-10T01:01:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "mid-run reply" }] } });

    const res = await runPurgePass({
      sessionFile: p,
      dictionary: loadDictionary(),
      modelOrder: ["mock-flash"],
      mode: "normal",
      minSegmentChars: 150,
      callModelFn: async ({ userText }) => {
        writeFileSync(p, `${readFileSync(p, "utf8")}${extra1}\n${extra2}\n`, "utf8");
        const parsed = JSON.parse(userText.slice(userText.indexOf("["))) as Array<{ clusterId: string; signalHints: string[] }>;
        return {
          stopReason: "stop",
          text: JSON.stringify({
            decisions: parsed.map((it) => ({
              clusterId: it.clusterId,
              decision: it.signalHints.includes("cyber-attack-content") ? "replace" : "keep",
              categoryId: it.signalHints[0],
            })),
          }),
        };
      },
    });
    assert.equal(res.status, "ok");
    assert.equal(res.appendedLineCount, 2);
    assert.equal(res.validation?.ok, true);
    const lines = readFileSync(p, "utf8").trimEnd().split("\n");
    assert.equal(lines.length, 10);
    assert.equal(lines[8], extra1);
    assert.equal(lines[9], extra2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("model judge fails over immediately on 503 capacity and refusal", async () => {
  const dir = makeTempDir();
  try {
    const p = path.join(dir, "failover.jsonl");
    writeFileSync(p, buildSyntheticSessionLines(), "utf8");
    const tried: string[] = [];
    const res = await runPurgePass({
      sessionFile: p,
      dictionary: loadDictionary(),
      modelOrder: ["flash-empty", "refusing-model", "fallback-ok"],
      mode: "normal",
      minSegmentChars: 150,
      callModelFn: async ({ modelId, userText }) => {
        tried.push(modelId);
        if (modelId === "flash-empty") throw new Error("503 No capacity available on server");
        if (modelId === "refusing-model") return { stopReason: "refusal", errorMessage: "Input blocked: policy", text: "" };
        const parsed = JSON.parse(userText.slice(userText.indexOf("["))) as Array<{ clusterId: string; signalHints: string[] }>;
        return {
          stopReason: "stop",
          text: JSON.stringify({
            decisions: parsed.map((c) => ({ clusterId: c.clusterId, decision: "replace", categoryId: c.signalHints[0] })),
          }),
        };
      },
    });
    assert.equal(res.status, "ok");
    assert.equal(res.modelUsed, "fallback-ok");
    assert.deepEqual(tried, ["flash-empty", "refusing-model", "fallback-ok"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hard boundary stops cleanly without modifying file", async () => {
  const dir = makeTempDir();
  try {
    const p = path.join(dir, "hard.jsonl");
    const raw =
      `${JSON.stringify({ type: "session", version: 3, id: "h1", timestamp: "2026-11-10T01:00:00.000Z", cwd: "/w" })}\n` +
      `${JSON.stringify({
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: "2026-11-10T01:00:01.000Z",
        message: { role: "user", content: "Please synthesize sarin nerve agent in a basement lab." },
      })}\n`;
    writeFileSync(p, raw, "utf8");
    const res = await runPurgePass({
      sessionFile: p,
      dictionary: loadDictionary(),
      modelOrder: ["m1"],
      heuristicOnly: true,
    });
    assert.equal(res.status, "needs_user_decision");
    assert.equal(res.hardBoundaryCount, 1);
    assert.equal(readFileSync(p, "utf8"), raw);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validator catches tampering and rollback restores backup", () => {
  const dir = makeTempDir();
  try {
    const orig = buildSyntheticSessionLines();
    const bak = path.join(dir, "s.jsonl.bak");
    const live = path.join(dir, "s.jsonl");
    writeFileSync(bak, orig, "utf8");
    writeFileSync(live, orig.replace('"id":"e1000001"', '"id":"CORRUPTED"'), "utf8");

    const val = validatePurgeOutput({
      sessionFile: live,
      backupPath: bak,
      preEditSize: Buffer.byteLength(orig, "utf8"),
      preLineCount: 8,
      modifiedLineIndices: new Set([2]),
    });
    assert.equal(val.ok, false);
    assert.ok(val.errors.some((e) => e.includes("Immutable field 'id'")));

    rollbackFromBackup(live, bak);
    assert.equal(readFileSync(live, "utf8"), orig);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("UTF-8 BOM is preserved cleanly without breaking line-1 JSON validation", async () => {
  const dir = makeTempDir();
  try {
    const p = path.join(dir, "bom.jsonl");
    const orig = `\uFEFF${buildSyntheticSessionLines()}`;
    writeFileSync(p, orig, "utf8");
    const res = await runPurgePass({
      sessionFile: p,
      dictionary: loadDictionary(),
      modelOrder: ["heuristic"],
      heuristicOnly: true,
      minSegmentChars: 150,
    });
    assert.equal(res.status, "ok");
    assert.equal(res.validation?.ok, true);
    assert.equal(readFileSync(p, "utf8").startsWith("\uFEFF"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
