// Isolation first: never touch the real ~/.laya, Vault or Laya service, however this file is run.
import "./setup-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pruneInbox } from "../lib/vault-inbox.js";
import { main as inboxMain } from "../scripts/inbox-vault.mjs";
import { runOmem } from "../scripts/omem.mjs";
import { checkVault, formatReport } from "../scripts/check-vault.mjs";
import { EXPECTED_TEMPLATES } from "../scripts/check-vault.mjs";
import { bundledTemplate } from "../lib/vault-templates.js";
import { inboxHasHash, runDigest, loadDiscardedHashes } from "../lib/memory-router/digest.js";
import { enqueueCapture, hashKey } from "../lib/memory-router/capture-queue.js";

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const write = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
const sink = () => { let s = ""; return { write: (x) => { s += x; }, get text() { return s; } }; };

function makeVault(root, projectId = "proj-a") {
  mkdirSyncSafe(path.join(root, "00-System", "templates"));
  for (const t of EXPECTED_TEMPLATES) {
    write(path.join(root, "00-System", "templates", t), bundledTemplate(t));
  }
  write(path.join(root, "AGENTS.md"), "# Root AGENTS\n");
  write(path.join(root, "Home.md"), "# Home\n");
  write(path.join(root, "00-System", "projects.yaml"), `projects:\n  - id: ${projectId}\n    roots: []\n    scope: private\n`);
  write(path.join(root, "10-Global", "preferences.md"), "# Preferences\n");
  write(path.join(root, "10-Global", "index.md"), "# Index\n");
  write(path.join(root, "10-Global", "log.md"), "# Log\n");
  mkdirSyncSafe(path.join(root, "10-Global", "inbox"));
  mkdirSyncSafe(path.join(root, "10-Global", "raw"));

  const pDir = path.join(root, "20-Projects", projectId);
  write(path.join(pDir, "AGENTS.md"), "Schema state: `established`\n");
  write(path.join(pDir, "rules.md"), "# Rules\n");
  write(path.join(pDir, "index.md"), "# Index\n");
  write(path.join(pDir, "log.md"), "# Log\n");
  mkdirSyncSafe(path.join(pDir, "inbox"));
  mkdirSyncSafe(path.join(pDir, "raw"));
  mkdirSyncSafe(path.join(pDir, "wiki", "knowledge"));
  return root;
}

function mkdirSyncSafe(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function candNote(id, status, extra = "") {
  return `---\nschema_version: 1\nid: "${id}"\ntitle: "Note ${id}"\ntype: memory-candidate\nscope: "project"\nproject_id: "proj-a"\nstatus: ${status}\ncreated: "2026-12-01T10:00:00.000Z"\nsensitivity: internal\nsource_ref: "session s1"\n${extra}---\n\n# Note ${id}\n`;
}

test("dry-run preserves files; --yes deletes only status: discarded candidates and their assets", () => {
  const base = tmp("om-prune-basic-");
  try {
    const vault = makeVault(path.join(base, "vault"));
    const stateDir = path.join(base, "state");
    const pInbox = path.join(vault, "20-Projects", "proj-a", "inbox");
    const pRaw = path.join(vault, "20-Projects", "proj-a", "raw");

    // 1. Discarded candidate with assets and source_hash
    const discId = "cand-disc-1";
    write(path.join(pInbox, `${discId}.md`), candNote(discId, "DISCARDED", 'source_hash: "deadbeef12345678"\n'));
    write(path.join(pInbox, "assets", discId, "img.png"), Buffer.from([1, 2, 3]));

    // 2. Discarded candidate that has a corresponding raw record -> must be skipped
    const rawProtectedId = "cand-raw-protected";
    write(path.join(pInbox, `${rawProtectedId}.md`), candNote(rawProtectedId, "discarded"));
    write(path.join(pInbox, "assets", rawProtectedId, "keep.png"), Buffer.from([4, 5]));
    write(path.join(pRaw, `raw-${rawProtectedId}.md`), "---\nid: raw-cand-raw-protected\n---\n");

    // 3. Pending, ingested, and plain markdown notes -> must never be deleted
    write(path.join(pInbox, "cand-pending.md"), candNote("cand-pending", "pending-ingest"));
    write(path.join(pInbox, "cand-ingested.md"), candNote("cand-ingested", "ingested"));
    write(path.join(pInbox, "notes.md"), "# Random plain note without frontmatter\n");

    // Dry run
    const dry = pruneInbox(vault, { apply: false, stateDir });
    assert.equal(dry.applied, false);
    assert.equal(dry.deleted.length, 1);
    assert.equal(dry.deleted[0].id, discId);
    assert.deepEqual(dry.deletedAssets, [`20-Projects/proj-a/inbox/assets/${discId}`]);
    assert.equal(dry.skipped.length, 1);
    assert.equal(dry.skipped[0].id, rawProtectedId);
    assert.match(dry.skipped[0].reason, /raw record/i);
    assert.ok(fs.existsSync(path.join(pInbox, `${discId}.md`)));
    assert.ok(fs.existsSync(path.join(pInbox, "assets", discId, "img.png")));

    // Apply with --yes
    let synced = 0;
    const out = sink();
    const err = sink();
    const code = inboxMain(
      ["prune", "--vault", vault, "--yes", "--json"],
      out,
      err,
      { stateDir, autoSync: () => { synced++; } }
    );
    assert.equal(code, 0, err.text);
    assert.equal(synced, 1);
    const parsed = JSON.parse(out.text);
    assert.equal(parsed.applied, true);
    assert.equal(parsed.deleted.length, 1);
    assert.equal(parsed.recordedHashes, 1);

    // Discarded candidate & its assets are gone
    assert.ok(!fs.existsSync(path.join(pInbox, `${discId}.md`)));
    assert.ok(!fs.existsSync(path.join(pInbox, "assets", discId)));

    // Protected & non-discarded files remain intact
    assert.ok(fs.existsSync(path.join(pInbox, `${rawProtectedId}.md`)));
    assert.ok(fs.existsSync(path.join(pInbox, "assets", rawProtectedId, "keep.png")));
    assert.ok(fs.existsSync(path.join(pInbox, "cand-pending.md")));
    assert.ok(fs.existsSync(path.join(pInbox, "cand-ingested.md")));
    assert.ok(fs.existsSync(path.join(pInbox, "notes.md")));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("--project, --global, and --include-archive scope filtering and empty archive dir cleanup", () => {
  const base = tmp("om-prune-scope-");
  try {
    const vault = makeVault(path.join(base, "vault"), "proj-a");
    const stateDir = path.join(base, "state");
    mkdirSyncSafe(path.join(vault, "20-Projects", "proj-b", "inbox"));
    mkdirSyncSafe(path.join(vault, "20-Projects", "proj-b", "raw"));

    const gInbox = path.join(vault, "10-Global", "inbox");
    const aInbox = path.join(vault, "20-Projects", "proj-a", "inbox");
    const bInbox = path.join(vault, "20-Projects", "proj-b", "inbox");

    write(path.join(gInbox, "cand-g.md"), candNote("cand-g", "discarded").replace('scope: "project"', 'scope: "global"'));
    write(path.join(aInbox, "cand-a.md"), candNote("cand-a", "discarded"));
    write(path.join(aInbox, "archive", "2026-11", "cand-a-arch.md"), candNote("cand-a-arch", "discarded"));
    write(path.join(bInbox, "cand-b.md"), candNote("cand-b", "discarded"));

    // --project proj-a without --include-archive leaves global, proj-b, and archive untouched
    const resProj = pruneInbox(vault, { projectId: "proj-a", apply: true, stateDir });
    assert.deepEqual(resProj.deleted.map((d) => d.id), ["cand-a"]);
    assert.ok(fs.existsSync(path.join(gInbox, "cand-g.md")));
    assert.ok(fs.existsSync(path.join(bInbox, "cand-b.md")));
    assert.ok(fs.existsSync(path.join(aInbox, "archive", "2026-11", "cand-a-arch.md")));

    // --project proj-a with --include-archive deletes archived discarded and removes empty 2026-11 dir, keeping archive/
    const resArch = pruneInbox(vault, { projectId: "proj-a", includeArchive: true, apply: true, stateDir });
    assert.deepEqual(resArch.deleted.map((d) => d.id), ["cand-a-arch"]);
    assert.deepEqual(resArch.removedEmptyDirs, ["20-Projects/proj-a/inbox/archive/2026-11"]);
    assert.ok(!fs.existsSync(path.join(aInbox, "archive", "2026-11")));
    assert.ok(fs.existsSync(path.join(aInbox, "archive")));

    // --global deletes only 10-Global
    const resGlobal = pruneInbox(vault, { global: true, apply: true, stateDir });
    assert.deepEqual(resGlobal.deleted.map((d) => d.id), ["cand-g"]);
    assert.ok(fs.existsSync(path.join(bInbox, "cand-b.md")));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("rejects symlink escapes for candidate files and asset directories", () => {
  const base = tmp("om-prune-symlink-");
  try {
    const vault = makeVault(path.join(base, "vault"));
    const stateDir = path.join(base, "state");
    const outsideDir = path.join(base, "outside");
    mkdirSyncSafe(outsideDir);
    const outsideFile = path.join(outsideDir, "secret.md");
    write(outsideFile, candNote("cand-escape", "discarded"));
    const outsideAssets = path.join(outsideDir, "outside-assets");
    write(path.join(outsideAssets, "keep.txt"), "do not delete");

    const pInbox = path.join(vault, "20-Projects", "proj-a", "inbox");
    fs.symlinkSync(outsideFile, path.join(pInbox, "cand-escape.md"));

    write(path.join(pInbox, "cand-asset-escape.md"), candNote("cand-asset-escape", "discarded"));
    mkdirSyncSafe(path.join(pInbox, "assets"));
    fs.symlinkSync(outsideAssets, path.join(pInbox, "assets", "cand-asset-escape"));

    const res = pruneInbox(vault, { apply: true, stateDir });
    assert.equal(res.deleted.length, 0);
    assert.equal(res.skipped.length, 2);
    assert.ok(res.skipped.some((s) => s.rel.endsWith("cand-escape.md") && /symlink/i.test(s.reason)));
    assert.ok(res.skipped.some((s) => s.rel.endsWith("cand-asset-escape.md") && /symlink/i.test(s.reason)));
    assert.ok(fs.existsSync(outsideFile));
    assert.ok(fs.existsSync(path.join(outsideAssets, "keep.txt")));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("pruning auto-digest candidate records source_hash so digest.js does not re-extract it", async () => {
  const base = tmp("om-prune-digest-");
  try {
    const vault = makeVault(path.join(base, "vault"), "proj-a");
    const stateDir = path.join(base, "state");
    const queueDir = path.join(base, "queue");
    const pInbox = path.join(vault, "20-Projects", "proj-a", "inbox");

    const reply = "决定：发布前必须运行全量测试并检查链接。" + "这是一条经过确认的长期工程约束，所有提交在合并前都必须通过完整静态检查与单元测试，避免遗漏回归问题。".repeat(4);
    const textHash = hashKey(reply.replace(/\s+/gu, ""));
    const candId = "cand-00000000-0000-4000-8000-000000000099";
    write(
      path.join(pInbox, `${candId}.md`),
      candNote(candId, "discarded", `origin: auto-digest\nsource_hash: "${textHash}"\n`)
    );

    // Prune with --yes
    const pruned = pruneInbox(vault, { apply: true, stateDir });
    assert.equal(pruned.deleted.length, 1);
    assert.equal(pruned.recordedHashes, 1);
    assert.ok(loadDiscardedHashes(stateDir).has(textHash));
    assert.equal(inboxHasHash(pInbox, textHash, { stateDir }), true);

    // Queue a session with the exact same finding and run digest
    const queued = enqueueCapture(
      "turn",
      { prompt: "请总结这次的规范", reply },
      { host: "codex", sessionKey: "sess-1", vaultPath: vault, projectId: "proj-a" },
      { queueDir }
    );
    assert.ok(queued);

    const digestRes = await runDigest({
      queueDir,
      stateDir,
      force: true,
      extract: async () => ({
        extractor: "test",
        items: [
          {
            kind: "decision",
            scope: "project",
            title: "发布前必须运行全量测试",
            statement: reply,
            evidence: reply,
            turn: 1
          }
        ]
      })
    });
    assert.equal(digestRes.written.length, 0);
    assert.ok(digestRes.skipped.some((s) => s.reason === "duplicate"));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("check-vault.mjs separates discarded from ingested and suggests omem inbox prune", () => {
  const base = tmp("om-prune-check-");
  try {
    const vault = makeVault(path.join(base, "vault"), "proj-a");
    const pInbox = path.join(vault, "20-Projects", "proj-a", "inbox");
    write(path.join(pInbox, "cand-disc.md"), candNote("cand-disc", "discarded"));
    write(path.join(pInbox, "cand-ing.md"), candNote("cand-ing", "ingested"));

    const res = checkVault(vault);
    const stats = res.projects["proj-a"];
    assert.equal(stats.inboxDiscarded, 1);
    assert.equal(stats.inboxIngested, 1);
    assert.ok(stats.warnings.some((w) => w.includes("omem inbox prune")));
    assert.ok(!stats.warnings.some((w) => w.includes("ingested/discarded")));
    const report = formatReport(res);
    assert.match(report, /1 discarded/u);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("omem inbox --help routes via scripts/omem.mjs", () => {
  const out = sink();
  const err = sink();
  const code = runOmem(["inbox", "--help"], out, err);
  assert.equal(code, 0);
});
