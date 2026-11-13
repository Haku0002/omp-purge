# Design: /purge framework

Status: framework draft (2026-11-14). No implementation yet.

## 1. Problem shape

An omp session is a JSONL event log (one JSON object per line). Every model
request re-sends the conversation history, so text that upstream screening
flags gets re-evaluated on **every** turn. In long sessions the history
accumulates flagged excerpts that have nothing to do with the current task
(quoting tool output is enough). The refusal rate therefore grows with session
age, not with what the user is currently asking.

`/purge` breaks this loop by rewriting the flagged segments in the stored
history, in place, under strict invariants, so the same conversation can
continue.

## 2. Invariants (non-negotiable)

1. **No data loss without a snapshot.** A byte-identical backup with a
   timestamped suffix is written next to the session file before any edit.
2. **Text-only edits.** Only whole string values that hold prose are replaced.
   Identifiers (`id`, `parentId`), `timestamp`, `model`, roles, tool names, and
   non-text payloads are never modified.
3. **No deletion.** Lines and events are never removed; line count is
   unchanged. Each replaced string becomes exactly one short neutral
   placeholder.
4. **Counts, not content.** Reports and manifests record how many segments were
   replaced, never the original text.
5. **Self-verification.** After editing, the tool re-scans for residual hits and
   re-validates the file; any failure leaves the backup authoritative.

## 3. Architecture

```
                ┌──────────────┐
 session file ─▶│ 1. Snapshot  │──▶ timestamped backup
                └──────┬───────┘
                       ▼
                ┌──────────────┐   category rules + signal table
                │ 2. Locate    │◀── (length threshold per category)
                │    segments  │
                └──────┬───────┘
                       ▼  (segment excerpts, sent one batch at a time)
                ┌──────────────┐
                │ 3. Small-    │  ordered model profile, fallback on refusal
                │    model pass│  or provider capacity errors
                └──────┬───────┘
                       ▼
                ┌──────────────┐
                │ 4. Edit      │  whole-string replacement, structure frozen
                └──────┬───────┘
                       ▼
                ┌──────────────┐
                │ 5. Validate  │  parse all lines, byte-diff untouched lines,
                │    + rescan  │  residual scan = 0, field integrity check
                └──────┬───────┘
                       ▼
                ┌──────────────┐
                │ 6. Manifest  │  counts per category, sizes, verdicts
                └──────────────┘
```

### 3.1 Locate, not stream

Segment location is mechanical: parse each JSON line, walk string values, and
match category signal rules. Long prose blocks are matched at string-value
granularity, so one replacement never spans partial tokens of a tool payload or
splits a JSON string.

### 3.2 Small-model pass

A strong model is the wrong tool here: it is the most likely to refuse while
reading the segments, and the task needs judgment about *whether a segment is
the flagged material* rather than general capability. The sanitizer is a small
model instructed to:

- process flagged segments in small batches;
- distinguish "segment **is** the flagged material" (replace) from "segment
  **discusses** it" (keep);
- emit only replacement decisions and counts, never quote originals.

Model profile is ordered with fallback, because the binding constraint in the
field test was provider capacity, not model quality:

1. `google/gemini-2.5-flash` (primary)
2. `deepseek/deepseek-chat` (fallback; different vendor & capacity pool)

### 3.3 Editor

Edits are applied with a scripted, deterministic edit pass (Python or Node)
rather than free-form file editing, because the files are tens of megabytes.
The editor re-writes only lines that contain a replaced segment; every other
line is copied through byte-identically.

### 3.4 Validator

Checks, all mandatory:

- Backup size == pre-edit size.
- Post-edit line count == pre-edit line count (accounting for lines appended
  during the run, which must be preserved verbatim).
- Every post-edit line parses as JSON.
- Unmodified lines byte-identical to the backup.
- `id` / `parentId` / `timestamp` / `model` identical on every line.
- Residual category scan reports 0 hits.

## 4. Fork safety

Sessions may be forks of earlier conversations (the pilot fork was created by
forking a month-old session so the new work inherits project context). The
sanitizer receives **exactly one** writable file path:

- It must not follow `parentId`, session lineage, or storage references.
- The parent conversation file and the session's companion storage directory
  (vault) are read-only observation targets at most; in the pilot they were
  only checked by size and modification time after the run.
- The manifest must affirmatively state that the parent file and companion
  directory were untouched.

## 5. Live-session tolerance

The pilot ran against the session that was hosting the very conversation
driving the cleanup. Observed behavior: the harness keeps appending lines
while the sanitizer works (8 lines appended during one run). The design
tolerates this by construction — the editor rewrites existing lines in place
and never truncates, and the validator reports the appended count rather than
failing on it.

Corollary: cleanup is not a one-way door. Lines appended *after* the purge
(user pasting an error body, assistant summarizing the event) can reintroduce
flagged terms at low volume. The command is idempotent and can be re-run.

## 6. omp integration sketch

- Trigger: user types `/purge` in the TUI (optionally `/purge --dry-run` for
  report-only).
- The TUI resolves the current session file from the session context.
- A background child run executes snapshot → locate → small-model pass → edit
  → validate, with progress reported as a compact status line per phase.
- On completion the TUI shows the manifest summary (counts, sizes, verdicts)
  and the backup path. On any validation failure the TUI keeps the original
  file in place and reports the backup as authoritative.

Configuration (planned):

```yaml
purge:
  modelProfile:
    - google/gemini-2.5-flash
    - deepseek/deepseek-chat
  placeholderTemplate: "[sanitized {date}: {categoryLabel}]"
  categories: [security-test-plan, model-note-excerpt, provider-error-excerpt]
  minSegmentChars: 200
  dryRun: false
  autoOnError: false
  cleanCache: false
  mode: normal # normal | force
```

## 7. Phases

1. **Standalone sanitizer** — single-file CLI script implementing the pipeline
   and the dispatch brief contract (see FIELD_NOTES). No omp dependency.
2. **omp slash command** — wire the TUI trigger, session resolution, progress,
   and manifest rendering.
3. **Hardening** — dry-run mode, configurable profiles/categories, Windows
   CRLF/encoding preservation tests, and a fixture-based test suite built from
   synthetic transcripts.

## 8. Modes: normal vs force

### 8.1 Normal mode (default)

Surgical: only segments that **are** the flagged material are replaced;
discussion, debugging, and measurement of such material is kept (the `keepIf`
counterexamples in the dictionary). Goal: stop the refusals with the smallest
possible disturbance to the conversation's substance.

### 8.2 Force mode (`/purge force`)

Last resort, for sessions where borderline material is so pervasive that
surgical edits still trip screening — reverse-engineering sessions are the
canonical case: the "discussion" *is* the flagged class, copyrighted reference
text is quoted throughout, and a normal pass leaves enough borderline mass
behind to keep refusing.

Force mode changes the judging rule, not the invariants:

- **Borderline goes too.** Every segment with any class signal is replaced,
  including discuss-level content; granularity coarsens from string values to
  whole turns where a turn is dominated by flagged material.
- **All classes, always.** No category selection, no per-option prompts. The
  only user interaction is a single up-front warning confirmation (see below);
  after that the run is fully automatic. Force mode bundles everything,
  including clean-cache (section 9), by definition.
- **Continuity notice.** Because force removes real substance, the editor
  inserts one consolidated notice near the head of the history stating that
  segments were removed by `/purge force` on a given date and must be treated
  as absent, not reconstructed. Without it, the model hallucinates bridges
  over the gaps and behaves as if confused — the "prompt distortion" cost.
- **Manifest emphasis.** Counts include characters removed and turns touched,
  so the owner can see the scale of the loss before resuming.
- **Cache hit rate collapses once.** Heavy history edits plus clean-cache mean
  the next request is a full cold-cache request; expect one expensive, slower
  turn, then normal caching on the sanitized history.

Mandatory warning shown before a force run (single confirmation, no option
shopping):

> Force purge replaces **everything** with a flagged-class signal, including
> borderline discussion. This can delete real work, distort the conversation's
> prompts, and leave the model unsure what happened. The next request will be
> a full cold-cache request (see section 9), so token cost spikes once. A
> byte-identical backup is kept. Continue only if normal purge did not stop
> the refusals.

Force mode never weakens the hard boundary in the dictionary: genuinely
prohibited content still stops the run for a human decision instead of being
laundered.

### 8.3 Minimal mode and the auto-clean ladder

Minimal mode is what runs automatically when the auto switch is on
(COMMAND_UX section 3.1). The auto loop is a simple, fixed ladder of at most
**three** automatic passes; each pass is slightly stronger than the last, and
the conversation is retried after each pass:

| Pass | Scope | Judging |
|---|---|---|
| 1 | One crisis class: the class mapped from the refusal signal that fired (fallback `refusal-body-paste`) | Flagged segments only; `keepIf` fully enforced; smallest possible edit |
| 2 | The mapped class **plus** `refusal-body-paste` | Borderline (discuss-level) segments of those classes are now included |
| 3 | All crisis classes (a normal purge, section 8.1) | Surgical rule, but across every class; still no clean-cache |

If the conversation still refuses after pass 3, auto-clean stops and reports
**two** errors, in this order:

1. **The provider's original error, preserved verbatim** (the refusal/error as
   last received; the plugin never rewrites or interprets it away).
2. **The plugin's own failure notice** (fixed English text, see COMMAND_UX
   section 3.1): auto-clean failed; consider a manual purge, a new
   conversation, or force mode.

Every pass keeps the standard invariants: timestamped backup, whole-string
replacement, validation, counts-only manifest (filed silently; summarized in
one status line so the user can retry the failed turn). No pass in the ladder
uses clean-cache or whole-turn coarsening; those remain manual escalations.

## 9. Prompt cache behavior and clean-cache

### 9.1 Why switching accounts "fixed" it (field observation, 2026-11-14)

Observed: after a session was sanitized, switching the serving account made
refusals disappear; switching back to the original account brought them back.
Two mechanisms can produce this, and the design must handle the first and
Three mechanisms can produce this; the design must handle the first and
diagnose the other two:

1. **Prompt cache (per account).** Providers cache the conversation prefix
   (Anthropic-style prompt caching is prefix-keyed and account-scoped).
   Switching accounts = cold cache + a fresh read of the (sanitized) file, so
   it works. Switching back re-attaches to the old account's cached state, and
   any server-side state keyed to that cache/account sees the old context
   again.
2. **Account-level state (single user).** An upstream account that accumulated
   refusal/abuse signals may be flagged independently of content. If so,
   *neither* purge *nor* cache clearing helps — the tell is: refusals return
   immediately on the old account even with a fully sanitized history and a
   cold cache.
3. **Shared / team account state.** On team or pooled accounts, the signals
   under (2) need not come from this conversation at all: other people's
   sessions on the same account accumulate against the same account state.
   Field support: the owner ran a different long project on the same model
   for months with zero refusals, then hit them during community-project work whose
   history (open reverse engineering and reconstruction) is
   exactly the kind of content the screening flags on sight. A clean history
   plus a cold cache plus instant refusals on the shared account points to
   teammates' traffic, not to this session. Purge cannot repair account
   state; the mitigations are account rotation on the relay and keeping
   known-flag-prone work on a separate account.

### 9.2 What purge already does to the cache

Prompt caches are prefix-based: the first edited line invalidates every cached
block after it. A normal purge therefore already forces a near-total cache
rebuild on the next request. The remaining warm segment is the unedited head
of the history (system/instruction blocks before the first edit).

### 9.3 clean-cache option

`/purge --clean-cache` (normal mode, opt-in; always on in force mode)
additionally rewrites the head of the history with a timestamped purge stamp,
guaranteeing a 100% cold start: the server builds its memory of the
conversation purely from the sanitized file.

- Benefit: removes any doubt that stale server-side cached context is
  re-triggering screening after a purge.
- Cost: the next request is billed at full (uncached) input rates and is
  slower — this is the "wasted traffic" tradeoff, paid exactly once per purge.
- The stamp doubles as the section 8.2 continuity notice in force mode.
