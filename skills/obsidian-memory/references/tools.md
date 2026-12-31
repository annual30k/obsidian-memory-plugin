# Plugin tools

Read when a Recall step calls for `omem search`, on a lint request, or after an
ingest that changed many notes. Those three are read-only for the Vault.

Each tool is an `omem` subcommand (host setup links the command; older
installs also accept `laya <tool>`). Without the `omem` command, run the script
from the plugin root (the folder that contains `skills/`, two folders above
`SKILL.md`) with the same arguments: `node <plugin root>/scripts/<script> ...`.
Only `omem index` needs the Laya service.

Export, import and cross-machine project binding are in [transfer.md](transfer.md).
Template install and checks (`omem templates`) are in [templates.md](templates.md).
`omem ingest freeze|complete|status` is part of the Ingest steps in SKILL.md;
`omem reconcile` is in [transfer.md](transfer.md).

## Section search: `omem search` (`search-vault.mjs`)

`omem search "<query>" --cwd <project root>`

- Use it when the user describes something in their own words rather than the
  notes' exact terms, or when `rg` finds nothing. Prefer `rg` for exact names,
  UI controls, error codes and code symbols.
- Searches the current project and Global (`--scope all` or
  `--project <id>` to widen or pin), skips deprecated notes unless
  `--include-deprecated`, and returns each hit as `path:startLine-endLine`, the
  best `##` section and a snippet. Read only that line range. `--json` for
  structured output.
- Works without the Laya service (word search over titles, headings and body);
  with the service it adds semantic matching.

## Vault check: `check-vault.mjs`

`node <plugin root>/scripts/check-vault.mjs --vault <vault path>`
(or `npm run check:vault -- --vault <path>` in the plugin folder)

Run it first on a lint request and report its findings. It checks templates
(present, and carrying their core fields),
broken links and sources, `superseded_by` targets of deprecated pages,
sub-index links, scale thresholds (>= 40 Wiki notes or >= 250 `index.md` lines
without a split), wiki references to repository files that no longer exist
(renamed or moved: update the path; deprecate only if the approach is
obsolete), notes missing core frontmatter fields, and plaintext credentials.
Then review what it cannot see: contradictions, outdated claims, orphan pages,
missing concepts.

## Inbox triage & pruning: `omem inbox` (`inbox-vault.mjs`)

- `omem inbox review [--vault <path>] [--project <id> | --global] [--stale-days <n>] [--json]`
  Read-only triage table of `status: pending-ingest` candidates, sorted by
  priority: `contradicts` (conflicts with an active Wiki page), `already-frozen`
  (Raw exists), `check-dup` (active Wiki title match), `stale` (`>= stale-days`,
  default 14), and `later:<n>` (`## Later statement` count).
- `omem inbox discard [<id>...] [--all-pending] [--older-than <days>] [--project <id> | --global] [--prune] [--yes] [--json]`
  Dry-run by default. With `--yes`, atomically changes `status: pending-ingest`
  to `status: discarded` while preserving all other bytes (refuses symlinks and
  candidates with an existing `raw/raw-<id>.md`). Conditions
  combine (ids with `--older-than` keep only the old ones). `--prune` with `--yes`
  also deletes the candidates discarded by this command, and only those, and
  records their `source_hash`.
- `omem inbox prune [--vault <path>] [--project <id>] [--global] [--include-archive] [--yes] [--json]`

- Removes Inbox candidates whose frontmatter has `status: discarded` along
  with their matching `inbox/assets/<candidate_id>/` directories.
- Dry-run by default: lists candidates, asset folders, and skipped items (such
  as candidates that already have a `raw/raw-<id>.md` record) without deleting
  any files. Pass `--yes` to execute deletion.
- Before deleting, any `source_hash` on a pruned `auto-digest` candidate is
  recorded in `discarded-hashes.json` so background session digest will not
  re-extract the same finding.
- By default scans `10-Global/inbox/` and `20-Projects/*/inbox/` top-level
  files; pass `--global` or `--project <id>` to narrow scope, and
  `--include-archive` to also scan `inbox/archive/YYYY-MM/`.

## Vector backfill: `omem index` (`index-vault.mjs`)

`omem index [--max-minutes 30]`

Semantic hints only see a note once its vectors exist; hooks add them gradually,
one batch per turn. After an ingest or edit that added or rewrote many notes
(dozens or more, a migration, a bulk import), tell the user that `omem index`
builds them all at once. It needs the Laya service and writes only the plugin's
cache under `~/.laya/cache/`, never the Vault.

## The user's own phrases: `omem habit` (`habit-vault.mjs`)

- `omem habit` lists them; `omem habit add --say "<phrase>" --means "<meaning>"
  [--action lint|ingest|recall|none]`; `omem habit remove "<phrase>"`.
- Kept in the Vault (`00-System/habits.yaml`), so each user has their own and every
  host reads them. When the user says a recorded phrase, as a whole message or one
  clause of it, the per-turn hint says what they mean.
- `--action` only when it is one of the four memory operations; otherwise leave it
  out and put the meaning in `--means`, in the user's words.
- Record a phrase only from what the user said about it, never from one use of it.
  Say in one short sentence that it was recorded. Rules and preferences that are not
  about what a phrase means are captured in the Inbox as usual.

## Models of the session digest: `omem extractor` (`extractor-model.mjs`)

- `omem extractor` shows the main model, the backups and the CLIs on this machine;
  `omem extractor <cli>[:<model>] | auto | off`; `--backup <cli>[:<model>][,…] | none`;
  `--check` asks each chosen model one made-up question. Antigravity models: `agy models`.
- A backup is used only when the main model fails, for extraction and screening. It spends
  that CLI's quota and sends it the session text, so set one only when the user names it.
- "The digest keeps failing": run `omem doctor` for the reason first (quota, login, network).

## What the user wants kept: `omem capture-rule` (`capture-rule.mjs`)

- `omem capture-rule` shows it; `omem capture-rule set "<rule>"`; `omem capture-rule clear`.
- One text per user, kept in the Vault (`00-System/capture.yaml`). The digest's screening
  pass follows it where it differs from the shared rules; without it nothing changes.
  Explicit "remember this" requests are never screened.
- Set it only when the user says which kinds of finding they do or do not want recorded.
  Show them the text first: it decides what is silently left out from then on.
- Write how to tell the kinds apart by what a finding is about ("how I want work done" /
  "what one product is like now"). A bare "not what will change later" does little: a
  model cannot tell what will change.
