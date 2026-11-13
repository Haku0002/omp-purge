# Runbook: manual sanitize procedure (pre-implementation)

This is the exact procedure used for the 2026-11-14 pilot, written down so
anyone (or the Phase 1 script) can repeat it before the omp integration exists.
It is also the specification the implementation must automate.

## 0. Identify the target

- Sessions live under `~/.omp/agent/sessions/<workspace-slug>/*.jsonl`.
- The current session is the newest `.jsonl` for the workspace. Confirm by
  modification time and by a title/content spot-check — never guess.
- If the session is a **fork**, identify the parent file and the companion
  directory (`<same-stem>/`), then write down their sizes and modification
  times for the post-run comparison. They must not change.

## 1. Write the dispatch brief

One brief file per run (template in FIELD_NOTES §"Dispatch brief contract").
Neutral language only: describe category signals as "where to look" patterns,
never paste the flagged text. The brief names three writable paths — target,
backup, manifest — and nothing else.

## 2. Choose the runner

```powershell
omp -p --model google/gemini-2.5-flash --no-session `
  --tools read,bash,write --max-time 1800 "@<brief-file>"
```

Run it in the background and let it finish; do not poll it (the run returns on
its own). If the primary model reports provider capacity errors and burns its
retry budget, re-run the **identical brief** with a fallback model (such as
`deepseek/deepseek-chat`). Do not "improve" the brief between
attempts unless the first attempt actually edited files (check for the backup).

## 3. Agent obligations (enforced by the brief)

1. Create the timestamped backup first (`cp`, byte-identical).
2. Line-by-line JSON parse; replace whole flagged string values only.
3. Never edit `id`, `parentId`, `timestamp`, `model`, roles, tool data.
4. Validate (DESIGN §3.4) and re-scan for residual hits (must be 0).
5. Write the manifest with counts only.

## 4. Post-run owner checklist

- [ ] Backup exists and its size equals the pre-edit size.
- [ ] Post-edit file parses fully; line count matches (modulo appends).
- [ ] Residual signal scan on the edited file is 0 for every category.
- [ ] Manifest exists, contains counts only (no session text).
- [ ] Fork runs only: parent file size/mtime unchanged, companion directory
      mtime unchanged.
- [ ] Resume the session and watch the next few turns; if the owner pastes a
      refusal body or the assistant quotes category terms again, expect small
      residual counts and simply re-run.

## 5. Rollback

If anything looks wrong, restore from the timestamped backup next to the
session file (`*.bak-sanitize-YYYYMMDD-HHMMSS`). The sanitized file is never the
only copy.
