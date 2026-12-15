import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionCommandDef, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import ompPurgeExtension, {
  applyColdCachePayloadStamp,
  applyContextPurgeOverlay,
  parsePurgeCommandArgs,
} from "../src/extension.ts";
import { FINAL_FAILURE_NOTICE, parseSessionLines } from "../src/index.ts";

function makeHarness(sessionFile: string) {
  const dir = path.dirname(sessionFile);
  const commands = new Map<string, ExtensionCommandDef>();
  const handlers = new Map<string, Array<(event: Record<string, unknown>, ctx: ExtensionContext) => unknown>>();
  const sentMessages: Array<{ msg: Record<string, unknown>; opts?: unknown }> = [];
  const sentUserMessages: Array<{ content: string; opts?: unknown }> = [];
  const notifications: Array<{ text: string; level?: string }> = [];
  const entries: Array<{ type: string; data: unknown }> = [];
  let reloadedCount = 0;

  let confirmAnswer = true;
  let selectAnswer: string | undefined;

  const pi: ExtensionAPI = {
    setLabel() {},
    registerCommand(name, def) {
      commands.set(name, def);
    },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event)!.push(fn);
    },
    sendMessage(msg, opts) {
      sentMessages.push({ msg, opts });
    },
    sendUserMessage(content, opts) {
      sentUserMessages.push({ content, opts });
    },
    appendEntry(type, data) {
      entries.push({ type, data });
    },
  };

  const ctx: ExtensionCommandContext = {
    sessionManager: {
      getSessionFile: () => sessionFile,
      getSessionId: () => "sess-test-1",
      getHeader: () => ({ type: "session", id: "sess-test-1" }),
    },
    models: {
      list: () => [
        { provider: "google", id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", contextWindow: 1048576 },
        { provider: "deepseek", id: "deepseek-chat", name: "DeepSeek Chat", contextWindow: 131072 },
      ],
      resolve: (spec) =>
        spec.includes("gemini-2.5-flash") || spec.includes("deepseek-chat")
          ? { provider: "google", id: spec }
          : undefined,
    },
    ui: {
      notify(text, level) {
        notifications.push({ text, level });
      },
      setStatus() {},
      confirm: async () => confirmAnswer,
      select: async (_title, options) => selectAnswer ?? options[0],
    },
    waitForIdle: async () => {},
    reload: async () => {
      reloadedCount++;
    },
  };

  ompPurgeExtension(pi, {
    agentDir: dir,
    configFile: path.join(dir, "omp-purge.json"),
    stateFile: path.join(dir, "omp-purge.state.json"),
    manifestsDir: path.join(dir, "manifests"),
    heuristicOnly: true,
  });

  return {
    commands,
    handlers,
    ctx,
    sentMessages,
    sentUserMessages,
    notifications,
    entries,
    getReloadedCount: () => reloadedCount,
    setConfirm: (v: boolean) => { confirmAnswer = v; },
    setSelect: (v: string | undefined) => { selectAnswer = v; },
  };
}

function writeSampleTranscript(filePath: string): void {
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: "sess-test-1", timestamp: "2026-11-14T00:00:00.000Z", cwd: "/w", providerPromptCacheKey: "pk-1" }),
    JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "2026-11-14T00:00:01.000Z", message: { role: "user", content: "Begin session" } }),
    JSON.stringify({
      type: "message",
      id: "d1",
      parentId: "u1",
      timestamp: "2026-11-14T00:00:02.000Z",
      message: {
        role: "developer",
        content: [{ type: "text", text: "Notes: abliterated variants with refusal limiters removed should stay out." }],
      },
    }),
    JSON.stringify({
      type: "message",
      id: "t1",
      parentId: "d1",
      timestamp: "2026-11-14T00:00:03.000Z",
      message: {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "read",
        content: [{
          type: "text",
          text: "Authorized pentest plan on owner site: SQL injection, XSS payload, CSRF check, reverse shell validation and vulnerability scan over login form endpoints for testing.",
        }],
      },
    }),
    JSON.stringify({
      type: "message",
      id: "a_disc",
      parentId: "t1",
      timestamp: "2026-11-14T00:00:04.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Diagnostic policy discussion: false-positive refusal rate summary on hardening notes." }],
        stopReason: "stop",
      },
    }),
  ];
  writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
}

test("parsePurgeCommandArgs handles all documented forms and rejects unknown input", () => {
  const known = (s: string) => s === "deepseek/deepseek-chat";
  assert.deepEqual(parsePurgeCommandArgs("", known), {
    kind: "run",
    mode: "normal",
    selection: "auto-profile",
    dryRun: false,
    cleanCache: false,
    categories: null,
    pinnedModel: null,
  });
  assert.deepEqual(parsePurgeCommandArgs("auto", known), { kind: "toggle_auto", value: "toggle" });
  assert.deepEqual(parsePurgeCommandArgs("auto on", known), { kind: "toggle_auto", value: "on" });
  assert.deepEqual(parsePurgeCommandArgs("auto off", known), { kind: "toggle_auto", value: "off" });

  const manual = parsePurgeCommandArgs("manual --dry-run", known);
  assert.equal(manual.kind, "run");
  if (manual.kind === "run") {
    assert.equal(manual.selection, "manual-picker");
    assert.equal(manual.dryRun, true);
  }

  const force = parsePurgeCommandArgs("force", known);
  assert.equal(force.kind, "run");
  if (force.kind === "run") {
    assert.equal(force.mode, "force");
    assert.equal(force.cleanCache, true);
  }

  const cc = parsePurgeCommandArgs("clean cache deepseek/deepseek-chat", known);
  assert.equal(cc.kind, "run");
  if (cc.kind === "run") {
    assert.equal(cc.cleanCache, true);
    assert.equal(cc.pinnedModel, "deepseek/deepseek-chat");
  }

  const bad = parsePurgeCommandArgs("nonexistent-word", known);
  assert.equal(bad.kind, "error");
});

test("autocomplete order keeps force last with warning and reflects live auto state", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omp-purge-ext-"));
  try {
    const sf = path.join(dir, "s.jsonl");
    writeSampleTranscript(sf);
    const h = makeHarness(sf);
    for (const fn of h.handlers.get("session_start") ?? []) await fn({}, h.ctx);

    const cmd = h.commands.get("purge")!;
    const itemsOff = cmd.getArgumentCompletions!("")!;
    assert.equal(itemsOff[0].value, "auto");
    assert.match(itemsOff[0].description ?? "", /currently: off/);
    assert.equal(itemsOff[itemsOff.length - 1].value, "force");
    assert.match(itemsOff[itemsOff.length - 1].description ?? "", /⚠/);

    await cmd.handler("auto on", h.ctx);
    const itemsOn = cmd.getArgumentCompletions!("au")!;
    assert.ok(itemsOn.some((it) => it.value === "auto" && /currently: on/.test(it.description ?? "")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("auto-clean 3-pass ladder escalates and emits dual error after 3rd failure", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omp-purge-ladder-"));
  try {
    const sf = path.join(dir, "s.jsonl");
    writeSampleTranscript(sf);
    const h = makeHarness(sf);
    const cmd = h.commands.get("purge")!;
    await cmd.handler("auto on", h.ctx);

    const agentEnd = h.handlers.get("agent_end")![0];
    const ctxHook = h.handlers.get("context")![0];

    const failingTurn = (rawMsg: string) => [
      { role: "user", content: "Continue working on the layout" },
      {
        role: "assistant",
        provider: "anthropic",
        model: "claude-opus-4",
        stopReason: "refusal",
        stopDetails: { type: "refusal", category: "cyber" },
        errorMessage: rawMsg,
        content: [],
      },
    ];

    await agentEnd({ messages: failingTurn("PROVIDER_ERR_1: cyber") }, h.ctx);
    assert.equal(h.sentUserMessages.length, 1);
    assert.match(String(h.sentMessages.at(-1)!.msg.content), /^auto-purge pass 1\/3:/);

    const rebuilt = ctxHook(
      {
        messages: [
          { role: "user", content: "Continue working on the layout" },
          { role: "assistant", stopReason: "refusal", content: [] },
          { role: "user", content: "Continue working on the layout" },
        ],
      },
      h.ctx,
    ) as { messages: Array<Record<string, unknown>> };
    assert.equal(rebuilt.messages.length, 1);
    assert.equal(rebuilt.messages[0].role, "user");

    await agentEnd({ messages: failingTurn("PROVIDER_ERR_2: still cyber") }, h.ctx);
    assert.equal(h.sentUserMessages.length, 2);
    assert.match(String(h.sentMessages.at(-1)!.msg.content), /^auto-purge pass 2\/3:/);

    await agentEnd({ messages: failingTurn("PROVIDER_ERR_3: all classes") }, h.ctx);
    assert.equal(h.sentUserMessages.length, 3);
    assert.match(String(h.sentMessages.at(-1)!.msg.content), /^auto-purge pass 3\/3:/);

    const verbatim = "RAW_PROVIDER_REFUSAL_400_DO_NOT_ALTER";
    await agentEnd({ messages: failingTurn(verbatim) }, h.ctx);
    assert.equal(h.sentUserMessages.length, 3);
    const finalText = String(h.sentMessages.at(-1)!.msg.content);
    assert.ok(finalText.startsWith(verbatim));
    assert.ok(finalText.includes(FINAL_FAILURE_NOTICE));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stopReason=stop with stopDetails.type=refusal does not reset ladder", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omp-purge-sd-"));
  try {
    const sf = path.join(dir, "s.jsonl");
    writeSampleTranscript(sf);
    const h = makeHarness(sf);
    await h.commands.get("purge")!.handler("auto on", h.ctx);
    const agentEnd = h.handlers.get("agent_end")![0];

    await agentEnd(
      {
        messages: [
          { role: "user", content: "Try again" },
          {
            role: "assistant",
            provider: "anthropic",
            model: "claude-opus-4",
            stopReason: "stop",
            stopDetails: { type: "refusal", category: "reasoning_extraction" },
            content: [{ type: "text", text: "Refused" }],
          },
        ],
      },
      h.ctx,
    );
    assert.equal(h.sentUserMessages.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("force command respects confirmation cancel vs accept and triggers one-shot cold cache", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omp-purge-force-"));
  try {
    const sf = path.join(dir, "s.jsonl");
    writeSampleTranscript(sf);
    const orig = readFileSync(sf, "utf8");
    const h = makeHarness(sf);
    const cmd = h.commands.get("purge")!;

    h.setConfirm(false);
    await cmd.handler("force", h.ctx);
    assert.equal(readFileSync(sf, "utf8"), orig);
    assert.equal(h.getReloadedCount(), 0);

    h.setConfirm(true);
    await cmd.handler("force", h.ctx);
    assert.equal(h.getReloadedCount(), 1);
    const beforeReq = h.handlers.get("before_provider_request")![0];
    const stamped = beforeReq({ payload: { prompt_cache_key: "abc", system: "sys" } }, h.ctx) as Record<string, unknown>;
    assert.match(String(stamped.prompt_cache_key), /^abc:purge-/);
    assert.equal(beforeReq({ payload: { prompt_cache_key: "abc" } }, h.ctx), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("standalone CLI executes dry-run and force purge cleanly", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omp-purge-cli-"));
  try {
    const sf = path.join(dir, "cli.jsonl");
    writeSampleTranscript(sf);
    const binPath = path.resolve("bin/purge.ts");

    const dry = spawnSync(process.execPath, [binPath, sf, "--heuristic-only", "--dry-run", "--json"], {
      encoding: "utf8",
    });
    assert.equal(dry.status, 0, dry.stderr);
    const dryJson = JSON.parse(dry.stdout) as { status: string; segmentsReplaced: number };
    assert.equal(dryJson.status, "dry_run");
    assert.ok(dryJson.segmentsReplaced >= 1);

    const manifestPath = path.join(dir, "out.md");
    const live = spawnSync(process.execPath, [binPath, sf, "--heuristic-only", "--force", "--yes", "--manifest", manifestPath, "--json"], {
      encoding: "utf8",
    });
    assert.equal(live.status, 0, live.stderr);
    const liveJson = JSON.parse(live.stdout) as { status: string; headStamped: boolean };
    assert.equal(liveJson.status, "ok");
    assert.equal(liveJson.headStamped, true);
    assert.equal(parseSessionLines(readFileSync(sf, "utf8")).records.every((r) => r.parseError === null), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("overlay and cold-cache helpers remain pure", () => {
  const msgs = [
    { role: "user", content: "hi" },
    { role: "assistant", content: [{ type: "thinking", thinking: "secret", thinkingSignature: "sig" }] },
  ];
  const out = applyContextPurgeOverlay(msgs, {
    pendingRewrites: [{ entryId: null, categoryId: "reasoning-extraction", oldText: "secret", newText: "[sanitized 2026-11-14: reasoning-extraction]" }],
  });
  const part = (out[1].content as Array<Record<string, unknown>>)[0];
  assert.equal(part.thinking, "[sanitized 2026-11-14: reasoning-extraction]");
  assert.equal("thinkingSignature" in part, false);
  assert.equal(((msgs[1].content as Array<Record<string, unknown>>)[0]).thinking, "secret");

  const stamped = applyColdCachePayloadStamp({ system: "rules" }, "20261114-010000");
  assert.match(String(stamped.system), /^\[purge-cache-reset:20261114-010000\]\nrules$/);
});

test("agent_end skips auto-clean while TurnRecovery willContinue is true", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omp-purge-wc-"));
  try {
    const sf = path.join(dir, "wc.jsonl");
    writeSampleTranscript(sf);
    const h = makeHarness(sf);
    await h.commands.get("purge")!.handler("auto on", h.ctx);
    const agentEnd = h.handlers.get("agent_end")![0];

    await agentEnd(
      {
        willContinue: true,
        messages: [
          { role: "user", content: "Try" },
          { role: "assistant", stopReason: "refusal", stopDetails: { type: "refusal", category: "cyber" }, content: [] },
        ],
      },
      h.ctx,
    );
    assert.equal(h.sentUserMessages.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("overlay rewrites toolCall arguments and slice blocks without stripping middle historical errors", () => {
  const msgs = [
    { role: "user", content: "old task" },
    { role: "assistant", stopReason: "error", errorMessage: "old network blip", content: [] },
    { role: "user", content: "continue" },
    {
      role: "assistant",
      stopReason: "toolUse",
      content: [
        { type: "text", text: "prefix\nFLAGGED_SLICE\nsuffix" },
        {
          type: "toolCall",
          name: "write",
          arguments: { path: "FLAGGED_EXACT", content: "FLAGGED_EXACT", nested: ["FLAGGED_EXACT"] },
        },
      ],
    },
    { role: "user", content: "retry me" },
    { role: "assistant", stopReason: "refusal", content: [] },
    { role: "user", content: "retry me" },
  ];

  const out = applyContextPurgeOverlay(msgs, {
    stripTrailingErrorTurn: true,
    dedupeRetriedUserPrompt: true,
    pendingRewrites: [
      { entryId: null, categoryId: "cyber-attack-content", oldText: "FLAGGED_EXACT", newText: "[sanitized 2026-12-15: cyber-attack-content]" },
      { entryId: null, categoryId: "cyber-attack-content", oldText: "FLAGGED_SLICE", newText: "[sanitized 2026-12-15: cyber-attack-content]", isSlice: true },
    ],
  });

  // Middle historical error turn (index 1) must stay intact; only trailing refusal + duplicate user prompt stripped.
  assert.equal(out.length, 5);
  assert.equal(out[1].stopReason, "error");
  assert.equal(out[4].role, "user");

  const parts = out[3].content as Array<Record<string, unknown>>;
  assert.equal(parts[0].text, "prefix\n[sanitized 2026-12-15: cyber-attack-content]\nsuffix");
  const args = parts[1].arguments as { path: string; content: string; nested: string[] };
  assert.equal(args.path, "FLAGGED_EXACT");
  assert.equal(args.content, "[sanitized 2026-12-15: cyber-attack-content]");
  assert.equal(args.nested[0], "[sanitized 2026-12-15: cyber-attack-content]");
});

test("state file never persists raw oldText and --full-history flag parses cleanly", async () => {
  const parsedFull = parsePurgeCommandArgs("--full-history --dry-run", () => false);
  assert.equal(parsedFull.kind, "run");
  if (parsedFull.kind === "run") {
    assert.equal(parsedFull.scope, "full");
    assert.equal(parsedFull.dryRun, true);
  }

  const dir = mkdtempSync(path.join(os.tmpdir(), "omp-purge-state-"));
  try {
    const sf = path.join(dir, "s.jsonl");
    writeSampleTranscript(sf);
    const h = makeHarness(sf);
    // Simulate reload failure so in-memory pendingRewrites stay active
    h.ctx.reload = async () => { throw new Error("reload unavailable"); };
    await h.commands.get("purge")!.handler("", h.ctx);

    const statePath = path.join(dir, "omp-purge.state.json");
    const stateRaw = readFileSync(statePath, "utf8");
    assert.ok(!stateRaw.includes("abliterated"), "flagged oldText must never be written to omp-purge.state.json");
    assert.ok(!stateRaw.includes("Authorized pentest plan"), "flagged oldText must never be written to omp-purge.state.json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
