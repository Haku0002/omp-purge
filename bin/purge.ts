#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output, stderr } from "node:process";
import {
  classifyCrisisSignal,
  createOmpCliCaller,
  createOpenAICompatCaller,
  loadDictionary,
  loadModelPresets,
  renderManifestMarkdown,
  runPurgePass,
  selectModelProfile,
} from "../src/index.ts";

const FORCE_WARNING = [
  "WARNING: Force purge replaces EVERYTHING with a flagged-class signal,",
  "including borderline discussion, and coarsens dominated turns.",
  "This can delete real work, distort prompts, and confuse the model.",
  "The next request will be a full cold-cache request (token cost spikes once).",
  "A byte-identical backup is kept before any edit. Continue only if normal purge failed.",
].join("\n");

interface CliOptions {
  sessionFile: string | null;
  dryRun: boolean;
  force: boolean;
  fullHistory: boolean;
  cleanCache: boolean;
  categories: string[] | null;
  pinnedModel: string | null;
  heuristicOnly: boolean;
  baseUrl: string | null;
  apiKeyEnv: string;
  parentSessionFile: string | null;
  manifestPath: string | null;
  minSegmentChars: number;
  yes: boolean;
  json: boolean;
  help: boolean;
}

function usage(): string {
  return [
    "Usage: omp-purge <session-file.jsonl> [options]",
    "",
    "Options:",
    "  --dry-run                Report planned edits only; write no files",
    "  --force                  Replace all classes incl. borderline & turns (bundles --clean-cache)",
    "  --full-history           Scan entire JSONL history (default: active post-compaction window)",
    "  --clean-cache            Stamp history head for a 100% cold-cache start",
    "  --categories <a,b>       Comma-separated crisis class ids (normal mode)",
    "  --model <provider/id>    Pin one model id instead of the default ordered profile",
    "  --heuristic-only         Use offline deterministic rules (no LLM calls)",
    "  --base-url <url>         Use an OpenAI-compatible HTTP endpoint directly",
    "  --api-key-env <VAR>      Env var holding API key for --base-url (default: OPENAI_API_KEY)",
    "  --parent <file.jsonl>    Parent session path for fork-safety verification",
    "  --manifest <out.md>      Write counts-only manifest Markdown to this path",
    "  --min-chars <n>          Minimum char length for cyber-attack segments (default: 200)",
    "  --yes, -y                Confirm --force warning non-interactively",
    "  --json                   Output machine-readable JSON summary",
    "  --help, -h               Show this help",
  ].join("\n");
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    sessionFile: null,
    dryRun: false,
    force: false,
    fullHistory: false,
    cleanCache: false,
    categories: null,
    pinnedModel: null,
    heuristicOnly: false,
    baseUrl: null,
    apiKeyEnv: "OPENAI_API_KEY",
    parentSessionFile: null,
    manifestPath: null,
    minSegmentChars: 200,
    yes: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--full-history") opts.fullHistory = true;
    else if (a === "--force") {
      opts.force = true;
      opts.cleanCache = true;
    } else if (a === "--clean-cache") opts.cleanCache = true;
    else if (a === "--heuristic-only") opts.heuristicOnly = true;
    else if (a === "--yes" || a === "-y") opts.yes = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--categories") opts.categories = argv[++i]?.split(",").map((s) => s.trim()).filter(Boolean) || null;
    else if (a.startsWith("--categories=")) opts.categories = a.slice("--categories=".length).split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--model") opts.pinnedModel = argv[++i] || null;
    else if (a.startsWith("--model=")) opts.pinnedModel = a.slice("--model=".length);
    else if (a === "--base-url") opts.baseUrl = argv[++i] || null;
    else if (a.startsWith("--base-url=")) opts.baseUrl = a.slice("--base-url=".length);
    else if (a === "--api-key-env") opts.apiKeyEnv = argv[++i] || "OPENAI_API_KEY";
    else if (a === "--parent") opts.parentSessionFile = argv[++i] || null;
    else if (a === "--manifest") opts.manifestPath = argv[++i] || null;
    else if (a === "--min-chars") opts.minSegmentChars = Number(argv[++i] || 200);
    else if (!a.startsWith("-") && !opts.sessionFile) opts.sessionFile = a;
    else throw new Error(`Unknown or duplicate argument: ${a}`);
  }
  return opts;
}

async function confirmForce(): Promise<boolean> {
  stderr.write(`${FORCE_WARNING}\n`);
  if (!input.isTTY) {
    throw new Error("Force purge requires --yes when stdin is not a TTY.");
  }
  const rl = readline.createInterface({ input, output: stderr });
  try {
    const ans = await rl.question("Proceed with force purge? [y/N] ");
    return /^y(?:es)?$/i.test(ans.trim());
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.sessionFile) {
    output.write(`${usage()}\n`);
    process.exit(opts.help ? 0 : 1);
  }
  if (!existsSync(opts.sessionFile)) {
    throw new Error(`Session file not found: ${opts.sessionFile}`);
  }
  if (opts.force && !opts.dryRun && !opts.yes) {
    const ok = await confirmForce();
    if (!ok) {
      stderr.write("Force purge cancelled.\n");
      process.exit(2);
    }
  }

  const dictionary = loadDictionary();
  const presets = loadModelPresets();

  let userConfig: {
    modelProfile?: string[];
    presets?: typeof presets.presets;
    placeholderTemplate?: string;
  } = {};
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const cfgFile = home ? path.join(home, ".omp", "agent", "omp-purge.json") : "";
  if (cfgFile && existsSync(cfgFile)) {
    try { userConfig = JSON.parse(readFileSync(cfgFile, "utf8")) as typeof userConfig; } catch {}
  }

  const effectivePresets = userConfig.presets?.length
    ? { ...presets, presets: [...userConfig.presets, ...presets.presets] }
    : presets;

  const modelOrder = selectModelProfile(effectivePresets, classifyCrisisSignal({}), {
    pinnedModel: opts.pinnedModel,
    modelProfile: userConfig.modelProfile,
  });

  const callModelFn = opts.heuristicOnly
    ? null
    : opts.baseUrl
      ? createOpenAICompatCaller({ baseUrl: opts.baseUrl, apiKey: process.env[opts.apiKeyEnv] || "" })
      : createOmpCliCaller();

  const result = await runPurgePass({
    sessionFile: opts.sessionFile,
    dictionary,
    modelOrder,
    mode: opts.force ? "force" : "normal",
    scope: opts.fullHistory ? "full" : "active",
    allowedClasses: opts.force ? null : opts.categories,
    minSegmentChars: opts.minSegmentChars,
    cleanCache: opts.cleanCache,
    dryRun: opts.dryRun,
    placeholderTemplate: userConfig.placeholderTemplate,
    parentSessionFile: opts.parentSessionFile,
    manifestPath: opts.manifestPath,
    callModelFn,
    heuristicOnly: opts.heuristicOnly,
    onProgress: opts.json ? null : (phase) => stderr.write(`[omp-purge] phase: ${phase}\n`),
  });

  if (opts.json) {
    const safeSummary = { ...result, inMemoryRewrites: undefined, headStamp: undefined };
    output.write(`${JSON.stringify(safeSummary, null, 2)}\n`);
  } else {
    output.write(renderManifestMarkdown(result));
  }

  if (result.status === "needs_user_decision") process.exit(2);
  if (result.status !== "ok" && result.status !== "dry_run") process.exit(1);
}

main().catch((err: unknown) => {
  stderr.write(`[omp-purge] error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
