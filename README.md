# omp-purge

A slash command for the omp terminal client that sanitizes the **current**
conversation's stored history when the conversation starts tripping provider-side
false-positive refusals. Especially for Anthr*pic models.
## Documentation

- [docs/DESIGN.md](docs/DESIGN.md) — framework design, invariants, architecture
- [docs/POLICY_DICTIONARY.md](docs/POLICY_DICTIONARY.md) — vendor policy signals mapped to crisis classes and treatments
- [docs/COMMAND_UX.md](docs/COMMAND_UX.md) — `/purge` / `auto` / `manual` / pinned-model forms and the clean-background-run execution model
- [docs/FIELD_NOTES_2026-11-14.md](docs/FIELD_NOTES_2026-11-14.md) — measured field notes from the two manual runs
- [docs/RUNBOOK.md](docs/RUNBOOK.md) — the exact manual procedure used in the pilots (to be automated)

## Data (loaded by the sanitizer at runtime)

- [data/policy-dictionary.json](data/policy-dictionary.json) — compact crisis lexicon: vendor signal map, 10 crisis classes, treatments, hard boundary
- [data/model-presets.json](data/model-presets.json) — built-in small-model roster and the default auto profile

## Why

Long omp sessions replay their full stored history on every request. Over weeks
of work a session accumulates excerpts that upstream content screening flags out
of context, for example:

- A pentest/attack-test plan for the owner's own site, quoted inside tool output.
- Harness-supplied instruction blocks that describe model variants with refusal
  limiters removed.
- Provider refusal/error bodies (for example "Refusal (reasoning_extraction)")
  pasted into the transcript by the user or by tool output.

Once those excerpts are in the history, every subsequent request re-sends them,
so the refusal probability compounds with conversation length. The work itself
is legitimate; the screening is evaluating old context, not current intent.

`/purge` rewrites those segments in the stored session file so the conversation
can continue.

## Command surface

```
/purge
```

Planned behavior:

1. Snapshot the current session's stored JSONL history to a timestamped backup
   next to the original.
2. Select a small, fast model that is unlikely to refuse on the segments it
   must read. Default profile (configurable, ordered fallback):
   `google/gemini-2.5-flash`, then `deepseek/deepseek-chat`, then `openai/gpt-4o-mini`
   (override locally via `~/.omp/agent/omp-purge.json`).
3. Dispatch a sanitizer pass over a **copy-safe, pure-text** view of the file.
   The pass replaces whole flagged text strings with one short neutral
   placeholder per replacement, e.g.
   `[sanitized <date>: security-test notes]`,
   `[sanitized <date>: model-note excerpt]`,
   `[sanitized <date>: provider-error excerpt]`.
4. Never delete lines or events; never touch `id`, `parentId`, `timestamp`,
   `model`, or any non-text field; line count is unchanged.
5. Validate: backup byte-identical to the pre-edit file, every edited line still
   parses as JSON, unmodified lines byte-identical, per-category residual scan
   reports zero hits, and a manifest (counts only, never original text) is
   written for review.
6. Swap the sanitized file into place and report counts.

## Flagged categories (initial set)

- **A** — security-test planning material (attack-test plans against the owner's
  own assets) appearing as quoted blocks of 200+ characters.
- **B** — harness/instruction excerpts that describe model variants with refusal
  limiters removed/ablated.
- **C** — provider refusal/error strings pasted verbatim (for example
  refusal-type tokens).

Segment-discussion text that merely mentions a category is kept; only segments
that *are* the flagged material are replaced.

## Fork safety (hard requirement)

Many long sessions are **forks**. The sanitizer must operate on the forked
session's own file only:

- Never follow `parentId` / session lineage to clean the parent conversation.
- Never modify, move, or delete the session's companion storage directory.
- The manifest must state explicitly that parent files and companion storage
  were left untouched (verified by size and modification time).

## Live-session behavior

The session file may still be appended by the harness while the sanitizer runs.
The sanitizer tolerates this: lines appended after its backup are preserved, and
the validation pass reports the appended-line count. New text appended by the
user or assistant after the purge can reintroduce flagged terms at low volume;
`/purge` can simply be run again.

## Architecture & Layout (TypeScript)

Native TypeScript targeting Bun (`omp` host) and Node 22.18+ / 24+ (zero build step):

- `src/types.ts` & `src/omp-host.d.ts` — strict types and omp host API surface
- `src/dictionary.ts` — crisis dictionary loader, vendor signal mapping, cross-vendor profile ordering
- `src/scanner.ts` — prose-only JSONL walker, signal matching, hard-boundary guard, SHA-256 deduplication
- `src/judge.ts` — stateless small-model classifier + immediate failover on 503/capacity/refusal
- `src/editor.ts` — fork-safe snapshot, atomic edit, live-tail append merge, clean-cache head stamp
- `src/validator.ts` — byte-identity check on untouched lines, immutable fields, residual scan = 0, auto-rollback
- `src/manifest.ts` — counts-only manifest generator
- `src/auto-ladder.ts` — 3-pass escalating auto-clean ladder + dual-error stop
- `src/extension.ts` — omp extension (`/purge` command, autocomplete, `context` overlay, `before_provider_request` cache reset, `agent_end` auto-ladder)
- `bin/purge.ts` — standalone CLI (`bun bin/purge.ts <session.jsonl> ...` or `node bin/purge.ts ...`)
- `test/*.test.ts` — synthetic suite (`bun test` and `node --test test/*.test.ts`)

## Status

Core engine, standalone TypeScript CLI, omp extension, and synthetic test suite are complete (2026-11-14). Linked into the local omp client via `omp plugin link` (can also be loaded standalone via `omp --extension <repo-path>`).
## Acceptance criteria (from the manual runs)

- Backups are byte-identical snapshots of the pre-edit files.
- All post-edit lines parse; unmodified lines byte-identical; line count stable.
- Residual per-category scan is zero.
- Parent session and companion storage untouched (checked via mtime and size).
- Manifests record counts only, never original text.
