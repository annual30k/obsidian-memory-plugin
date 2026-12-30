# Scope Resolution and Project Onboarding

Load this file only when resolving a project scope, onboarding an unbound code
project, or handling ambiguous Global/project scope.

## Choose the scope before resolving a project

- Connection checks and authorized Vault initialization need a Vault, not a
  project. Do not bind a project as a side effect of either operation.
- Explicit cross-project preferences belong to `10-Global/`. A request such as
  "always answer me in Chinese" needs no code directory or project binding,
  even when the adapter has a default project. Do not read `projects.yaml` for it.
- Project facts, decisions, pitfalls and handoffs belong to that project's
  private scope; resolve it below. "This project uses Chinese UI" is not a
  global preference. Adapter defaults are routing hints, not permission to
  recategorize the user's intent.
- Shared knowledge requires explicit approval and de-identification. Never
  promote project-private information automatically.
- For ambiguous scope, ask one focused question before writing. Split mixed
  Global/project material into separate candidates; do not copy private details
  into a Global candidate. If only one scope is unresolved, hold that part.

## Resolve and onboard a project (project operations only)

1. Read `00-System/projects.yaml`. Use the user's explicitly selected project
   or the adapter's configured `projectId`; validate that it exists.
2. For a code project without an explicit ID, resolve the user's actual code
   workspace (or configured `projectRoot`) to a physical path. Use its Git root
   when available, otherwise the actual project directory. Match by the longest
   configured directory root, with path-segment boundaries rather than a bare
   string prefix. With no root match, a linked Git worktree (its `.git` is a
   file whose git dir has a `commondir`; made by `git worktree add`, Orca,
   Codex and similar tools) belongs to its main checkout's project: match the
   same place in the main checkout (`<commondir>/..`) against the roots. Still
   no match, a project whose `remotes` include the checkout's Git origin is the
   same repository at another path (another machine sharing this Vault). If ID
   and root disagree, stop and clarify.
3. A directory under a project's `hubs` (an agent team's workspace, such as
   Orca's `~/.orca/bots`, where every bot starts whatever it works on) is a
   multi-project hub, not the project itself: resolve the project from what
   the task operates on (a project it names, the repository, paths or servers
   it touches). The project declaring the hub applies only to work on the hub
   itself (its agents, roles, configuration). If unclear, ask; never onboard a
   hub folder as a new project.
4. The OpenClaw Gateway cwd or Agent workspace is not automatically a code
   project. If the target cannot be established, ask for it instead of scanning
   other projects. Do not read unrelated private scopes to find a likely match.
5. A checkout matched only by its remote is bound, not onboarded: run
   `omem projects bind <id> <git root> --yes`, which appends this root (and
   remote) to that project, and give a one-line receipt. Never create a second
   ID for a repository whose remote is already registered. A linked worktree
   is temporary: never record its own path and never onboard it as a new
   project. `bind` on one records its main checkout instead (or nothing for a
   bare repository's worktree); if neither the main checkout nor the remote
   identifies a project, hold the findings and ask, as for an unresolved scope.
6. On first use of a confirmed, unbound code project, onboard only that project:
   a filesystem-safe root name plus the first eight SHA-256 characters of its
   physical absolute path is the `project_id`. Append its private mapping
   without changing existing entries. If that ID belongs to another root, stop.
   Then `omem projects bind <id> <git root> --yes` records its Git remote.
7. Create missing project directories and seed `AGENTS.md`/`rules.md`/`index.md`/`log.md`
   from Vault templates, filling only known identity fields. Template selection
   and missing template handling are in [templates.md](templates.md).
   The unit contains `AGENTS.md`, `rules.md`, `inbox/assets/`, `raw/assets/`,
   baseline `wiki/decisions/`, `wiki/pitfalls/`, `wiki/knowledge/`,
   `checkpoints/`, `index.md` and `log.md`.
8. Give a short first-binding receipt. Never bulk-discover projects, create a
   separate nested binding when its Git root is bound, or change an existing
   binding without explicit user approval. Do not invent project facts. When
   the same code turns out to be registered under two ids, offer
   `omem projects merge` ([transfer.md](transfer.md)).
