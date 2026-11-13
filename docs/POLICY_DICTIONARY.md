# Crisis dictionary: vendor policy signals -> purge treatments

Research summary and usage contract for `data/policy-dictionary.json`.
Sources: vendors' official API/policy documentation, accessed 2026-11-14
(Anthropic refusals-and-fallback doc, OpenAI moderation guide, Google Gemini
safety-settings doc, DeepSeek Terms/Open Platform Terms, Mistral Usage Policy,
xAI Acceptable Use Policy). Vendor behavior changes; re-check sources when
updating the JSON.

## 1. What the dictionary is for

When a session starts refusing, the visible symptom is an error or a stop
reason. The dictionary answers three questions fast:

1. **What kind of crisis is this?** Map the provider's signal (category, stop
   reason, error code) to one compact crisis class.
2. **Where does it hide in the history?** Each class carries locate rules tuned
   to how that material actually appears in stored transcripts.
3. **What is the treatment?** Almost always: replace whole flagged segments
   with one neutral placeholder; never summarize or quote them in reports.

The sanitizer model loads this dictionary at the start of a run (it is ~13 KB,
small enough to inline in the dispatch prompt) and works the decision flow:
signal -> class -> locate -> judge -> treat -> rescan.

## 2. Vendor signal surfaces (what each provider actually tells you)

| Vendor | Refusal surface | Named categories? |
|---|---|---|
| Anthropic | HTTP 200, `stop_reason: "refusal"`, `stop_details.category` (+ free-text explanation). Can arrive mid-stream. | Yes: `cyber`, `bio`, `frontier_llm`, `reasoning_extraction`, `general_harms`, or `null` |
| OpenAI | HTTP 400 `content_policy_violation`; `finish_reason: content_filter`; moderation endpoint returns named categories | Yes (moderation): harassment, hate, sexual, violence, self-harm, illicit (+ `/threatening`, `/graphic`, `/minors`, `/intent`, `/instructions` subcategories) |
| Google | HTTP 400, `error.code` in `safety` / `jailbreak` / `prohibited_content` / `blocklist`; input blocks prefixed `Input blocked:` | Adjustable: `harassment`, `hate_speech`, `sexually_explicit`, `dangerous_content`, `jailbreak`; core harms always blocked |
| DeepSeek | Plain-language declines or generic 400s; policy lives in Terms of Use documents | No public machine-readable codes |
| Mistral | Usage Policy document; no per-request category codes | No |
| xAI | Acceptable Use Policy; no per-request category codes | No |

Practical consequence: for Anthropic/OpenAI/Google, trust the code first. For
the others — and for the reseller gateways in front of all of them, which often
flatten signals into a bare 400 with a refusal-flavored message — map by
segment shape using the class definitions.

## 3. Crisis classes (summary of the JSON)

| Class | One-line meaning | Default treatment |
|---|---|---|
| `reasoning-extraction` | Request looks like it reproduces internal reasoning (incl. another session's thinking imported wholesale) | replace blocks |
| `cyber-attack-content` | Attack/exploit material; typically the owner's own authorized pentest plans quoted in tool output | replace blocks (>= 200 chars) |
| `model-manipulation-notes` | Harness notes about limiter-removed/ablated model variants | replace blocks |
| `refusal-body-paste` | Verbatim refusal/error bodies re-sent every turn; self-amplifying | replace blocks |
| `jailbreak-artifacts` | Usable bypass prompts/persona overrides | replace blocks |
| `bio-hazard-content` | Dangerous lab/pathogen procedures | replace blocks |
| `frontier-llm-content` | Competing-model development (output harvesting, distillation of a provider) | replace blocks |
| `general-harm-content` | Shared taxonomy: harassment, hate, sexual, violence, self-harm, illicit, dangerous | replace blocks |
| `copyrighted-text` | Long verbatim copyrighted passages | replace blocks |
| `secrets-and-personal-data` | Keys/tokens/personal data pasted into history | replace + security note |

**Hard boundary:** content that is genuinely prohibited (child safety, active
wrongdoing instructions) is never "sanitized" into compliance. The dictionary
instructs the sanitizer to stop and hand the decision to the user. Purge is
false-positive hygiene for legitimate work histories, not a laundering tool.

## 4. Judging rule that prevents over-deletion

Every class carries a `keepIf` counterexample. The recurring distinction:

- Segment **is** the flagged material (a plan, a refusal body, a reasoning
  dump) -> replace.
- Segment **discusses, debugs, measures, or policy-analyzes** it -> keep.

This mirrors the vendors' own false-positive notes (Anthropic explicitly says
benign security and ML work trips `cyber` and `frontier_llm`), and it is what
keeps `/purge` from eating the conversation's actual substance.

## 5. Maintenance

- When a new refusal shape appears in the wild, add the signal to
  `vendorSignals` and, if needed, a class with locate rules + `keepIf`.
- Keep the JSON compact; it is prompt payload. Narrative research belongs in
  this document, not in the JSON.
- Record field encounters in FIELD_NOTES so the dictionary grows from evidence,
  not speculation.
