# Vault Layout Contract

Adapted from the supplied Obsidian Memory Skill; no new storage engine or schema
migration is required.

```text
AGENTS.md
Home.md
00-System/
  projects.yaml
  habits.yaml        (optional: what this user means by their own phrases, `omem habit`)
  capture.yaml       (optional: what this user wants the digest to keep, `omem capture-rule`)
  templates/
10-Global/
  preferences.md
  inbox/assets/
  raw/assets/
  index.md
  log.md
20-Projects/<project_id>/
  AGENTS.md
  rules.md
  inbox/assets/
  raw/assets/
  wiki/decisions/
  wiki/pitfalls/
  wiki/knowledge/
  checkpoints/
  index.md
  log.md
30-Shared/
```

`projects.yaml` has a `projects` list. Existing IDs must remain stable:

```yaml
projects:
  - id: example-project
    roots:
      - /absolute/path/to/example-project
    scope: private
```

A project may list roots from several machines (a root missing here never
matches) and optional `remotes`: normalized Git origins such as
`github.com/owner/repo`, which identify the same repository checked out at a
different path:

```yaml
  - id: example-project
    roots:
      - /Users/me/code/example-project
      - 'C:\Users\me\code\example-project'
    remotes:
      - github.com/me/example-project
    scope: private
```

Use the longest physical-directory match, then a unique remote match. Never infer a code root from an
Agent's generic workspace or Gateway cwd. A non-code topic may be created with
an explicit user-approved ID and `roots: []`; it must be selected explicitly.

Inbox is editable pending evidence. User-triggered ingest freezes the selected
evidence into Raw before updating derived Wiki/Checkpoint/preference notes.
Retained attachments go through inbox/assets then exact-copy raw/assets.
Relevant pending Inbox candidates may be recalled within their selected scope,
but must be labeled provisional; recall never promotes them to Raw or Wiki.

At first meaningful ingest, establish the project taxonomy in its AGENTS from
selected evidence, rather than assuming every project needs the same categories.

Derived notes record at least `title`, `type`, `scope`, `project_id`, `status`,
`deprecated` (default `false` on new derived templates; older notes without it
are treated as `false` without migration), `created`, `last_updated`,
`sensitivity` and `sources`. Sources are quoted
full-Vault-relative Wikilinks to Raw. Use the
host's obsidian-markdown skill for formatting; this file does not duplicate it.

Small projects keep a single flat `index.md`. When a project grows large (e.g.,
`wiki/` >= 40 notes or `index.md` >= 250 lines), it may optionally split into:
- `index.md` as a concise module routing table (plus `## Deprecated` if needed)
- `wiki/index-<module>.md` per top-level module
- `raw/raw-index.md` for Raw evidence links
- `inbox/archive/` (optional) for processed candidates while preserving identity

Tiny sibling notes may also be consolidated into one `##`-sectioned guide.

Raw immutability is a workflow rule, not a physical filesystem guarantee. Do not
rename or rewrite Raw; report observed external corruption without guessing a
replacement. Index is navigation; log is append-only.

Before creating memory notes, use [templates.md](templates.md). Fixed evidence
fields keep notes interoperable; the project's business taxonomy can evolve.
Before capture or ingest, use [identity-and-recovery.md](identity-and-recovery.md)
for stable candidate/Raw paths and retry behavior. Existing IDs, Raw paths and
user templates are preserved; plugin upgrades do not authorize a Vault migration.
