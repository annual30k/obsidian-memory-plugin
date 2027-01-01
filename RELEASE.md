# Release boundary

`obsidian-memory-plugin` is a standalone, host-neutral Plugin and Skill package.
It is not a submodule, runtime service, database, or private extension of an application that happens to use it.

## Release artifact

Each release publishes one immutable `npm pack` archive and a checksum. The archive contains the Plugin entry point, manifests, Skill, references, templates and runtime validation scripts; the tests are in neither the archive nor the repository; they stay on the maintainer's machine. It never contains `node_modules`, a Vault, user notes, or another application's source tree.

## Compatibility

Host integrations consume a pinned plugin version and checksum. An application-level adapter may write health- or product-specific facts to the selected Vault project, but must not copy this Plugin's workflow or silently change its Vault configuration.

## Before a GitHub Release

The tests exist only on the maintainer's machine (`tests/` is git-ignored) and CI cannot run them, so a release must be prepared where `tests/` is present. `npm test` in a checkout without them prints "Nothing was tested" and proves nothing.

1. Confirm that the release remains covered by the repository's MIT License.
2. Set the version in every manifest with `npm run version:set -- <X.Y.Z>` (tests fail when manifests disagree). If any file in `skills/obsidian-memory/assets/templates/` changed, run `npm run templates:hashes` (it needs the git tags) so `omem templates` recognises Vaults still on the previous templates. Then run `npm run check`, `npm test`, `npm run check:antigravity`, `npm run check:codex`, `npm run check:claude`, `hermes plugins validate .` (when Hermes is available), and `npm run pack` (writes the archive to `dist/`).
3. Run `node tests/host-package-smoke.mjs <archive.tgz>` and `node tests/openclaw-smoke.mjs <archive.tgz>` against that exact archive. These cover packaged Antigravity, Codex and Hermes entrypoints, the shared Skill, and isolated OpenClaw host loading; they do not prove model behavior. In an isolated `CODEX_HOME`, also add this repository as a Marketplace and install `obsidian-memory@obsidian-memory` after the release commit is public; verify the installed version matches the tag.
4. For memory behavior changes, run the relevant isolated, synthetic-Vault conversations in `tests/skill-scenarios.md` on the intended host/model. Record the observed recall, provenance, scope, writes and latency; passing unit and package tests alone is not proof of agent behavior.

## Publishing the GitHub Release

Pushing a `v<X.Y.Z>` tag publishes the release. Pushing `main` does not, and a tag is pushed only when the maintainer has asked for a release.

1. Tag the release commit and push the tag:
   ```bash
   git tag "v<X.Y.Z>"
   git push origin "v<X.Y.Z>"
   ```
2. `.github/workflows/release.yml` then checks that the tag matches the version in `package.json`, packs the archive, and creates the GitHub Release with `obsidian-memory-plugin-<X.Y.Z>.tgz` and `SHA256SUMS`, both built by the workflow. Do not upload a locally built archive or checksum: the checksum must belong to the published archive.
3. The workflow uses the bare tag as the title and generated notes. Replace both, including any change in host compatibility in the notes:
   ```bash
   gh release edit "v<X.Y.Z>" --title "v<X.Y.Z> — <Short description>" --notes-file "<path-to-release-notes.md>"
   ```
   The title **must begin with the version number**:
   - ✅ `v0.5.2 — Laya proactive memory & zero-config auto mode`
   - ❌ `Obsidian Memory v0.5.2` (product name before the version)
4. Check the result: the workflow succeeded, the Release holds both files, and the downloaded archive passes `shasum -a 256 -c SHA256SUMS`.

If the workflow fails for a temporary reason, rerun it; it replaces the files of an existing Release. If the release itself is faulty, fix it under a new version number.
