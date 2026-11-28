# Sync with the memory hub (`omem remote`, `omem sync`)

The memory hub is one self-hosted
[fast-note-sync-service](https://github.com/haierkeys/fast-note-sync-service)
(fns) vault that every machine of the user syncs with. Each machine keeps its
full local Vault; recall, ingest and Laya keep working offline. There is exactly
one hub; other storage backends are not supported.

## Setup (done by the user)

1. In the fns web interface: create a vault (for example `memory`) and an API
   token for it with protocols `rest,ws`, functions `note_rw,file_rw`, limited
   to that vault.
2. On each machine:

   ```sh
   omem remote add hub https://<server> --vault memory
   omem remote login hub          # paste the token at the hidden prompt
   omem sync                      # dry run: what would move
   omem sync --yes
   ```

   The token is stored in `~/.laya/state/remotes/hub.json` (0600), never in the
   Vault, never printed. Never ask the user for it or type it yourself.
   HTTPS is required except on this machine (`--allow-http` overrides).
3. The first machine uploads its Vault; the others pull it. A machine that
   already has its own Vault merges like an import with no shared history: new
   files are added both ways, notes that differ are parked as conflicts.

## What a sync does

The hub is one more peer of the three-way merge `omem import` already does
(`references/transfer.md`): its current state is merged as an incoming bundle,
so projects.yaml, log.md, candidates, Raw, templates, deletions and renames are
handled exactly as in an import. Then, on the hub:

| Here | On the hub | Result |
|---|---|---|
| changed since the last agreed version | unchanged | uploaded |
| changed | changed too | hub version parked in `00-System/import-conflicts/`; this one waits |
| `log.md`, `projects.yaml`, fold ledger | anything | union of both sides uploaded when this side adds to it |
| new | missing | created |
| deleted | unchanged | moved to the hub's recycle bin |
| empty folder | missing | created |

Note writes go over fns's WebSocket in `manualMerge` mode with the last seen
version as `baseHash`, so a machine that wrote in between makes the hub refuse
(code 530) instead of losing its version; the next sync merges it.

Never uploaded: projects marked `transfer: local`, `00-System/import-conflicts/`
and `template-backups/`, dot folders (`.obsidian`, `.claude`, ...), files with a
credential-looking line (reported with path and line number only).

Laya labels (`~/.laya/labels*.jsonl`) are shared as one line-merged copy per
file under `.omem/laya/` on the hub, without rows of `transfer: local` projects
(`--no-laya` leaves them out). Trained heads and the vector index stay per
machine.

## Background sync

Once a remote is logged in, every host's per-turn hook starts
`omem sync --yes --auto` detached when one is due (at most every 10 minutes;
`OBSIDIAN_MEMORY_SYNC_INTERVAL_MIN`), and `omem ingest complete --yes` starts
one right away. Turn it off per remote with `omem remote auto hub off`, or
everywhere with `OBSIDIAN_MEMORY_SYNC=off`. Background sync is off when more
than one remote is logged in.

Each run leaves a status file beside the sync record. The next hint tells the
user, once per situation, about notes waiting for a merge, files held back for
credential-looking lines, or a failed run. When notes wait for a merge:

1. Tell the user in one sentence; merge only when asked.
2. Merge the parked copy into the note as for import conflicts (canonical note
   updated, real conflicts marked, Raw unchanged).
3. Delete the parked copy. The next sync uploads the merged note.

## Commands

- `omem sync [--yes] [--pull-only | --push-only] [--only-project <id>] [--no-global] [--no-laya] [--no-index] [--json]`
- `omem sync status`: the same report, never writes.
- `omem sync rollback [<snapshot>] [--yes]`: undo what a sync wrote into this
  Vault (the pre-sync snapshot, as `omem import rollback`). The hub keeps note
  history and a recycle bin of its own.
- `omem remote list | add | login | status | auto <name> on|off | remove`
- `omem doctor` shows the remote, background state and the last sync.

A sync refuses to delete more than half of the hub's files at once
(`--allow-mass-delete`), and a two-way sync treats a sync record whose files
are mostly gone as stale and brings the files back instead of deleting them.
