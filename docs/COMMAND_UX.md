# Command UX: /purge

Status: design (2026-11-14). Contracts DESIGN.md invariants and uses
`data/policy-dictionary.json` + `data/model-presets.json`.

## 1. Forms

| Input | Behavior |
|---|---|
| `/purge` | Run one normal purge **now** (default model profile, DESIGN section 8.1). This is the manual one-shot form. |
| `/purge manual` | Same one-shot purge, but open the model picker first (same list as the client's model autocomplete); the chosen model is pinned for this run. |
| `/purge <model-id>` | One-shot purge pinned to that exact model (any model the client knows, not just presets). |
| `/purge auto` | **Toggle** the auto-clean switch for this session (see section 3.1). Echoes the new state. |
| `/purge auto on` / `/purge auto off` | Explicitly set the auto-clean switch. Stored per session; default off. |
| `/purge --dry-run [manual\|<model-id>]` | Locate + judge + report only; no edits, no backup swap. |
| `/purge --clean-cache` | Normal purge, plus rewrite the history head with a purge stamp so the next request is a guaranteed cold start (one full-price request). Autocomplete also offers this as `clean cache`. |
| `/purge force` | Force mode (DESIGN section 8.2): everything with a class signal goes, all classes, clean-cache and continuity notice bundled. One up-front warning confirmation; no per-option choices afterwards. |
| `/purge --categories <id,id>` | Restrict treatments to the listed crisis classes (normal mode only; force ignores this). |

Autocomplete also suggests `force` and `clean cache` after the model forms.
`force` is never the default suggestion and carries a warning glyph in the
picker; selecting it shows the DESIGN section 8.2 warning once.
## 2. Autocomplete contract

Typing `/purge ` offers, in order:

1. `auto` / `auto on` / `auto off` — "auto-clean on refusal (minimal pass), currently: <state>"
2. `manual` — "choose the sanitizer model for a one-shot purge"
3. Every preset from `data/model-presets.json`, rendered as
   `<model-id> — <displayName> (<tier>, <contextWindow>)`
4. Any user-configured extra models, after the presets.

Free text that matches a known model id is accepted as a pin; unknown text is
an error with the valid options listed (never silently treated as a model id).

## 3. Execution model ("clean conversation in the background")

The purge never runs inside the polluted conversation — that conversation is
precisely the thing upstream screening is choking on. Instead:

1. The TUI snapshots the current session file path and forks a **clean
   background run**: a fresh, empty context holding only (a) the dispatch
   brief, (b) the crisis dictionary, (c) file paths. No session history is
   replayed into it, so the run itself cannot re-trigger the screening.
2. The background run executes: backup -> locate -> judge (dictionary classes)
   -> scripted edit -> validate -> rescan -> manifest.
3. Progress is a single updating status line in the TUI (phase name + segments
   so far). The user can keep working meanwhile; the session file tolerates
   concurrent appends (DESIGN §5).
4. On completion the TUI posts the manifest summary into the current
   conversation as a compact system note: counts per class, sizes, validation
   verdicts, backup path. Nothing from the original segments is ever shown.
5. On failure (all models unavailable, validation failed), the TUI reports the
   failure and confirms the original file is untouched; the backup path is
   still shown for manual inspection.

### 3.1 Auto-clean on refusal (the `auto` switch)

With the switch on, a provider refusal (or a blocked request) in the current
conversation automatically starts the three-pass ladder (DESIGN section 8.3),
without asking:

1. **Pass 1 (minimal):** purge once, scoped to the crisis class mapped from
   the refusal signal; flagged segments only. Then retry the conversation.
2. **Pass 2 (wider):** if the retry refuses again, purge once more — the
   mapped class plus refusal-body pastes, borderline segments included. Then
   retry.
3. **Pass 3 (normal):** if it still refuses, run a full normal purge (all
   classes). Then retry.

Each pass runs in the same clean background conversation as a manual purge,
keeps every invariant (backup, validation, counts), and posts a one-line
summary (`auto-purge pass N: class X, M segments replaced`) so the state is
visible without opening the manifest.

If the third retry still fails, auto-clean stops and shows **two errors**
together:

1. **The provider's original error, preserved verbatim** — exactly as last
   received from the provider. The plugin never edits, truncates, or
   re-interprets it.
2. **The plugin's own notice** (fixed English text):

> [omp-purge] Auto-clean failed after 3 attempts. The provider error above is
> unchanged. Please consider: running `/purge` manually, starting a new
> conversation, or using `/purge force`.

The switch is per session and sticky until toggled again; `/purge auto` with
no argument flips it and echoes `auto-clean: on|off`.

## 4. Model selection (auto mode)

Profile order from `data/model-presets.json` (user-overridable). Selection
rules, applied in order:

1. Skip models from the refusing vendor when the crisis class is
   vendor-shaped (the signal came from that vendor's category codes).
2. Try the first remaining model; on capacity errors (503-class) fail over
   immediately to the next entry — do not burn a long retry budget on an empty
   pool (pilot evidence: 1,343 s wasted).
3. On content refusal *by the sanitizer model itself*, fail over to the next
   entry as well; a sanitizer that will not read the segments cannot judge
   them.
4. If the profile is exhausted, stop and report; change nothing.

## 5. Manual mode

`/purge manual` opens the picker before anything runs:

- Lists presets + user models with tier and context annotations.
- The pick is one-shot: it does not rewrite the stored profile.
- Everything after the pick is identical to auto mode (same clean background
  run, same invariants, same manifest).

## 6. Guardrails in the UX

- Fork detection: if the current session is a fork, the status line says so,
  and the run re-affirms the fork-safety clause internally (single writable
  file; parent and companion storage are never touched; manifest verifies
  their size/mtime afterwards).
- Dry-run is the recommended first run on an unfamiliar session.
- One purge at a time per session file; a second `/purge` while one is running
  attaches to the running job's status instead of starting a duplicate.
