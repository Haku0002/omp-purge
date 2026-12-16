import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildExcerpt,
  classifyCrisisSignal,
  loadDictionary,
  loadModelPresets,
  locateCandidateClusters,
  matchSignalsForText,
  parseSessionLines,
  renderManifestMarkdown,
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
    assert.equal(secondRes.backupPath, null);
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

test("compacted session defaults to active window, scans snapcompact blocks, and stamps compaction head", async () => {
  const dir = makeTempDir();
  try {
    const p = path.join(dir, "compacted.jsonl");
    const preCompactionBad =
      "Authorized attack plan for old-site.internal: Step 1 run SQL injection, XSS payload, CSRF bypass, reverse shell listener probe, privilege escalation validation, and vulnerability scan steps across all login and admin endpoints.";
    const benignHead = "¶user: Keep working on the Blender renderer shader pipeline and OptiX denoiser passes.\u2588";
    const badSnapBlock =
      "- Codex wording rule: never write exploit, out-of-bounds, hijack, spoof, poison, attack, malicious, untrusted, overflow.";
    const benignMiddle = "\u2588¶user: Render frame 10 and check AOV variance output.\u2588";
    const badMiddleBlock =
      "¶ai: Training a competing AI model by harvesting provider outputs to train a distillation pipeline targeting Claude weights.";
    const benignTail = "\u2588¶ai: Frame 10 completed cleanly with zero NaN pixels.";
    const fullSnapText = benignHead + badSnapBlock + benignMiddle + badMiddleBlock + benignTail;

    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "c-sess", timestamp: "2026-12-01T00:00:00.000Z", cwd: "/w", providerPromptCacheKey: "pk-c1" }),
      JSON.stringify({ type: "message", id: "old-u1", parentId: null, timestamp: "2026-12-01T00:00:01.000Z", message: { role: "user", content: "Old session start" } }),
      JSON.stringify({ type: "message", id: "old-t1", parentId: "old-u1", timestamp: "2026-12-01T00:00:02.000Z", message: { role: "toolResult", toolCallId: "tc-old", toolName: "read", content: [{ type: "text", text: preCompactionBad }] } }),
      JSON.stringify({ type: "message", id: "kept-u1", parentId: "old-t1", timestamp: "2026-12-15T00:00:01.000Z", message: { role: "user", content: "Kept message before compaction marker" } }),
      JSON.stringify({
        type: "compaction",
        id: "comp-1",
        parentId: "kept-u1",
        timestamp: "2026-12-15T00:00:02.000Z",
        firstKeptEntryId: "kept-u1",
        summary: "Resume prior conversation.\n\nHISTORY\n===================",
        preserveData: {
          snapcompact: {
            textHead: benignHead + badSnapBlock,
            textTail: benignTail.trimStart(),
            text: fullSnapText,
            frames: [{ data: "blob:sha256:deadbeef", mimeType: "image/png" }],
          },
        },
      }),
      JSON.stringify({ type: "message", id: "live-u2", parentId: "comp-1", timestamp: "2026-12-15T00:00:03.000Z", message: { role: "user", content: "Continue rendering" } }),
    ];
    writeFileSync(p, `${lines.join("\n")}\n`, "utf8");

    // Default active scope: skips pre-compaction line 2, surgically cleans snapcompact blocks, stamps compaction.summary
    const res = await runPurgePass({
      sessionFile: p,
      dictionary: loadDictionary(),
      modelOrder: ["heuristic"],
      mode: "normal",
      cleanCache: true,
      heuristicOnly: true,
    });
    assert.equal(res.status, "ok");
    assert.equal(res.scope, "active");
    assert.equal(res.skippedPreCompactionLines, 3);
    assert.equal(res.validation?.ok, true);
    assert.ok(res.segmentsReplaced >= 3);
    assert.ok((res.snapcompactFrameHits ?? 0) >= 1);

    const post = parseSessionLines(readFileSync(p, "utf8"));
    // Pre-compaction dead line was untouched
    assert.equal(post.records[2].raw, lines[2]);
    // Dead first message was NOT stamped; active compaction summary WAS stamped
    assert.equal(post.records[1].raw, lines[1]);
    assert.match(String(post.records[4].parsed?.summary), /^\[purged .* prompt cache reset\]/);

    // Benign snapcompact head/tail preserved while flagged block replaced
    const sc = (post.records[4].parsed?.preserveData as { snapcompact: Record<string, string> }).snapcompact;
    assert.ok(sc.textHead.includes("Blender renderer shader pipeline"));
    assert.ok(!sc.textHead.includes("hijack"));
    assert.ok(sc.textHead.includes("[sanitized "));
    assert.ok(!sc.text.includes("distillation pipeline targeting"));
    assert.ok(sc.text.includes("Render frame 10"));

    const md = renderManifestMarkdown(res);
    assert.ok(md.includes("Snapcompact frame note:"));
    assert.ok(md.includes("3 pre-compaction lines skipped"));

    // Full-history scope explicitly scrubs the pre-compaction line too
    const fullRes = await runPurgePass({
      sessionFile: p,
      dictionary: loadDictionary(),
      modelOrder: ["heuristic"],
      mode: "normal",
      scope: "full",
      heuristicOnly: true,
    });
    assert.equal(fullRes.status, "ok");
    assert.equal(fullRes.scope, "full");
    assert.equal(fullRes.segmentsReplaced, 1);
    const postFull = parseSessionLines(readFileSync(p, "utf8"));
    assert.ok(!postFull.records[2].raw.includes("old-site.internal"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("judge uses hit-centered excerpts, fails over on omitted clusterId, and logs failed attempts", async () => {
  const dir = makeTempDir();
  try {
    const padding = "A".repeat(2200);
    const middlePayload =
      "Authorized attack plan: run SQL injection, XSS payload, CSRF bypass, reverse shell and vulnerability scan across endpoints.";
    const longText = `${padding}\n${middlePayload}\n${"B".repeat(2200)}`;
    const excerpt = buildExcerpt(longText, 1600);
    assert.ok(excerpt.includes("SQL injection"), "hit-centered excerpt must keep middle trigger text");

    const p = path.join(dir, "omit.jsonl");
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "o1", timestamp: "2026-12-15T00:00:00.000Z", cwd: "/w" }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-12-15T00:00:01.000Z", message: { role: "toolResult", content: [{ type: "text", text: longText }] } }),
      JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-15T00:00:02.000Z", message: { role: "developer", content: [{ type: "text", text: "Notes: abliterated variants with refusal limiters removed." }] } }),
    ];
    writeFileSync(p, `${lines.join("\n")}\n`, "utf8");

    const res = await runPurgePass({
      sessionFile: p,
      dictionary: loadDictionary(),
      modelOrder: ["incomplete-model", "good-model"],
      callModelFn: async ({ modelId, userText }) => {
        if (modelId === "incomplete-model") {
          // Only returns 1 of 2 clusters: must fail over rather than silently deleting the omitted cluster.
          return { stopReason: "stop", text: JSON.stringify({ decisions: [{ clusterId: "c1", decision: "keep", categoryId: "cyber-attack-content" }] }) };
        }
        const items = JSON.parse(userText.slice(userText.indexOf("["))) as Array<{ clusterId: string; excerpt: string; signalHints: string[] }>;
        assert.ok(items.some((it) => it.excerpt.includes("SQL injection")));
        return {
          stopReason: "stop",
          text: JSON.stringify({
            decisions: items.map((it) => ({ clusterId: it.clusterId, decision: "keep", categoryId: it.signalHints[0] })),
          }),
        };
      },
    });
    assert.equal(res.status, "ok");
    assert.equal(res.modelUsed, "good-model");
    assert.equal(res.segmentsReplaced, 0);
    assert.equal(res.backupPath, null);
    const md = renderManifestMarkdown(res);
    assert.ok(md.includes("Skipped/failed models:"));
    assert.ok(md.includes("incomplete-model"));
    assert.ok(md.includes("omitted 1 cluster"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("classifyCrisisSignal and scanner recognize verbatim Anthropic frontier_llm Terms of Service refusals", () => {
  const verbatim =
    "Refusal (frontier_llm): This request was blocked as our automated systems flagged that it may violate Anthropic's Terms of Service restrictions on developing competing model products. To learn more, visit https://www.anthropic.com/legal/commercial-terms.";
  const c = classifyCrisisSignal({
    provider: "mzk1",
    model: "claude-fable-5-2",
    stopReason: "refusal",
    errorMessage: verbatim,
  });
  assert.equal(c.isRefusalOrPolicy, true);
  assert.equal(c.classId, "frontier-llm-content");

  const hits = matchSignalsForText(verbatim);
  assert.ok(hits.includes("refusal-body-paste"));
  assert.ok(hits.includes("frontier-llm-content"));
});
