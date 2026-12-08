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

   The token goes to the system credential store (macOS Keychain, the Linux
   desktop keyring through `secret-tool`, Windows DPAPI); where there is none
   (for example a Linux server without a keyring), to
   `~/.laya/state/remotes/hub.json` (0600), and login says so. It is never in the
   Vault, never on a command line, never printed. Never ask the user for it or
   type it yourself. `OMEM_SYNC_TOKEN_STORE=file` forces the file.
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

A candidate missing here is normally pulled back (it may only have moved to `inbox/archive/`). The exception is a `status: discarded` candidate removed by `omem inbox prune`: that deletion is synced like any other (hub recycle bin, then the other machines).

Note writes go over fns's WebSocket in `manualMerge` mode with the last seen
version as `baseHash`, so a machine that wrote in between makes the hub refuse
(code 530) instead of losing its version; the next sync merges it.

Never uploaded: projects marked `transfer: local`, `00-System/import-conflicts/`
and `template-backups/`, dot folders (`.obsidian`, `.claude`, ...), files with a
credential-looking line (reported with path and line number only).

Laya training data (`~/.laya/labels*.jsonl`, trained heads, `decisions.jsonl`)
and the vector index stay local per machine and are never synced to the hub
(any `.omem/` folder on the hub is ignored; use `omem export` / `omem import`
when migrating Laya data to a new machine).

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

## Per machine: projects to ignore or keep read-only

Each machine chooses for itself (kept in its remote config, never in the Vault
or on the hub):

- `omem sync ignore <project>...`: neither pulled nor pushed here. Its folder
  can be deleted on this machine; the next sync does not bring it back and does
  not delete it on the hub.
- `omem sync readonly <project>...`: pulled, never pushed; edits and deletions
  made here stay here.
- `omem sync include <project>...` undoes either; `omem sync scope` lists them.
- `global` stands for 10-Global. Project ids are those in 00-System/projects.yaml.

Change these only when the user asks. A project that must never leave this
machine at all is `transfer: local` (omem projects local <id>) instead.

## The same code under two ids

A project id is the folder name plus a hash of its path, so the same code first
opened on two machines at different paths, without a shared Git remote, becomes
two projects that sync separately. Each sync looks for such pairs (same name,
same code folder, or same remote) and reports them; the next hint tells the user
once. Merge only when the user asks: `omem projects merge <old-id> <new-id>`.

## Within seconds: `omem sync watch`

`omem sync watch` stays running for one Vault: fns pushes every change another
machine makes over the WebSocket, and a sync runs about 2 s later; local edits
sync about 10 s after the last one; a full sync still runs every 10 minutes and
after every reconnect. `omem sync watch --install` runs it at login (launchd on
macOS, `systemd --user` on Linux, Task Scheduler on Windows; `--uninstall`
removes it, `--dry-run` shows what it would do); its log is
`~/.laya/logs/omem-sync-watch.log`. Only one watcher runs per Vault. Start it
only when the user asks.

## Only omem writes to the hub vault

Another program writing to the same fns vault (the fns Obsidian plugin,
FastNodeSync-CLI) merges text line by line and can damage log.md,
projects.yaml and other merged files. Sync reports such writes (fns records
who wrote each note); when a hint says so, tell the user to point that program
at a different vault.

## Commands

- `omem sync [--yes] [--pull-only | --push-only] [--only-project <id>] [--no-global] [--no-index] [--json]`
- `omem sync status`: the same report, never writes.
- `omem sync --reseed --yes`: the hub lost its data or was replaced; upload this Vault again.
- `omem sync watch [--install | --uninstall]`
- `omem sync rollback [<snapshot>] [--yes]`: undo what a sync wrote into this
  Vault (the pre-sync snapshot, as `omem import rollback`). The hub keeps note
  history and a recycle bin of its own.
- `omem remote list | add | login | status | auto <name> on|off | remove`
- `omem doctor` shows the remote, background state and the last sync.

If most of what this Vault agreed with the hub is gone from it (the hub was
emptied, replaced or restored from an old backup), a sync deletes nothing here
and says so; `omem sync --reseed --yes` then uploads this Vault again (it
forgets the old agreement, adds files both ways and parks differing notes).
Writes through a symbolic link that leads outside the Vault are skipped.
A sync refuses to delete more than half of the hub's files at once
(`--allow-mass-delete`), and a two-way sync treats a sync record whose files
are mostly gone as stale and brings the files back instead of deleting them.
