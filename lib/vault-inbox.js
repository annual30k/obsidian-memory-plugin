/**
 * Inbox maintenance utilities (`omem inbox prune`).
 *
 * Prunes `status: discarded` candidates (and their `inbox/assets/<id>/` attachments) from the
 * Vault's inbox directories without touching `pending-ingest`, `ingested`, or ordinary notes.
 * Dry-run by default; requires explicit `{ apply: true }` (`--yes`) to delete anything.
 */

import fs from "node:fs";
import path from "node:path";
import { digestStateDir, recordDiscardedHashes } from "./memory-router/digest.js";
import { parseFrontmatter } from "./memory-router/vault-index.js";
import { normalizeEol } from "./vault-templates.js";
import { recordPrunedCandidates } from "./pruned-candidates.js";

const toPosix = (p) => p.split(path.sep).join("/");

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isSafeSingleSegment(name) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("..")
  );
}

function resolveScopes(vaultRoot, { global = false, projectId = null } = {}) {
  if (global && projectId) {
    throw new Error("Cannot combine --global and --project.");
  }
  if (projectId !== null && projectId !== undefined) {
    if (!isSafeSingleSegment(projectId)) {
      throw new Error(`Invalid project id: ${projectId}`);
    }
    return [`20-Projects/${projectId}`];
  }
  if (global) {
    return ["10-Global"];
  }
  const scopes = [];
  if (fs.existsSync(path.join(vaultRoot, "10-Global"))) {
    scopes.push("10-Global");
  }
  const projectsDir = path.join(vaultRoot, "20-Projects");
  if (fs.existsSync(projectsDir)) {
    let entries = [];
    try { entries = fs.readdirSync(projectsDir, { withFileTypes: true }); } catch {}
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const abs = path.join(projectsDir, entry.name);
      try {
        const real = fs.realpathSync(abs);
        if (isInside(vaultRoot, real) && fs.statSync(real).isDirectory()) {
          scopes.push(`20-Projects/${entry.name}`);
        }
      } catch {}
    }
  }
  return scopes;
}

function collectMarkdownFiles(inboxReal, includeArchive) {
  const files = [];
  const archiveSubDirs = [];
  let entries = [];
  try { entries = fs.readdirSync(inboxReal, { withFileTypes: true }); } catch { return { files, archiveSubDirs }; }

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const abs = path.join(inboxReal, entry.name);
    if (entry.name === "archive" && includeArchive) {
      let archiveReal;
      try { archiveReal = fs.realpathSync(abs); } catch { continue; }
      if (!isInside(inboxReal, archiveReal)) continue;
      try { if (!fs.statSync(archiveReal).isDirectory()) continue; } catch { continue; }
      let subEntries = [];
      try { subEntries = fs.readdirSync(archiveReal, { withFileTypes: true }); } catch {}
      for (const sub of subEntries) {
        if (sub.name.startsWith(".")) continue;
        const subAbs = path.join(archiveReal, sub.name);
        let subReal;
        try { subReal = fs.realpathSync(subAbs); } catch { continue; }
        if (!isInside(inboxReal, subReal)) continue;
        let st;
        try { st = fs.statSync(subReal); } catch { continue; }
        if (st.isFile() && sub.name.endsWith(".md")) {
          files.push({ abs: subAbs, archived: true });
        } else if (st.isDirectory()) {
          archiveSubDirs.push(subReal);
          let leafEntries = [];
          try { leafEntries = fs.readdirSync(subReal, { withFileTypes: true }); } catch {}
          for (const leaf of leafEntries) {
            if (leaf.name.startsWith(".") || !leaf.name.endsWith(".md")) continue;
            files.push({ abs: path.join(subReal, leaf.name), archived: true });
          }
        }
      }
      continue;
    }
    if (entry.name.endsWith(".md")) {
      files.push({ abs, archived: false });
    }
  }
  return { files, archiveSubDirs };
}

function resolveAssetDir(inboxReal, vaultRoot, candId) {
  if (!isSafeSingleSegment(candId)) return null;
  const assetsAbs = path.join(inboxReal, "assets");
  if (!fs.existsSync(assetsAbs)) return null;
  let assetsReal;
  try { assetsReal = fs.realpathSync(assetsAbs); } catch { return null; }
  if (!isInside(inboxReal, assetsReal)) return null;
  try { if (!fs.statSync(assetsReal).isDirectory()) return null; } catch { return null; }

  const targetAbs = path.join(assetsReal, candId);
  let lst;
  try { lst = fs.lstatSync(targetAbs); } catch { return null; }
  if (lst.isSymbolicLink()) return { blocked: true, reason: "asset directory is a symlink" };
  let targetReal;
  try { targetReal = fs.realpathSync(targetAbs); } catch { return null; }
  if (!isInside(assetsReal, targetReal) || targetReal === assetsReal) {
    return { blocked: true, reason: "asset directory escapes inbox/assets" };
  }
  try {
    if (!fs.statSync(targetReal).isDirectory()) return null;
  } catch {
    return null;
  }
  return { abs: targetReal, rel: toPosix(path.relative(vaultRoot, targetReal)) };
}

/**
 * Scan and optionally prune `status: discarded` candidates from Vault inbox directories.
 * Dry-run by default (`apply: false`).
 */
export function pruneInbox(vaultPath, {
  projectId = null,
  global = false,
  includeArchive = false,
  apply = false,
  stateDir = digestStateDir()
} = {}) {
  let vaultRoot;
  try {
    vaultRoot = fs.realpathSync(vaultPath);
    if (!fs.statSync(vaultRoot).isDirectory()) {
      throw new Error(`Vault directory is not a directory: ${vaultPath}`);
    }
  } catch (err) {
    throw new Error(`Vault directory does not exist or is not readable: ${vaultPath}`, { cause: err });
  }

  const scopes = resolveScopes(vaultRoot, { global, projectId });
  const planned = [];
  const skipped = [];
  const archiveSubDirsToCheck = new Set();
  let scannedFiles = 0;

  for (const scopeRel of scopes) {
    const scopeAbs = path.join(vaultRoot, ...scopeRel.split("/"));
    const inboxAbs = path.join(scopeAbs, "inbox");
    if (!fs.existsSync(inboxAbs)) continue;

    let inboxReal;
    try { inboxReal = fs.realpathSync(inboxAbs); } catch {
      skipped.push({ id: null, rel: `${scopeRel}/inbox`, reason: "unreadable inbox path" });
      continue;
    }
    if (!isInside(vaultRoot, inboxReal) || !fs.statSync(inboxReal).isDirectory()) {
      skipped.push({ id: null, rel: `${scopeRel}/inbox`, reason: "inbox symlink escapes vault" });
      continue;
    }

    const rawDir = path.join(scopeAbs, "raw");
    const { files, archiveSubDirs } = collectMarkdownFiles(inboxReal, includeArchive);
    for (const d of archiveSubDirs) archiveSubDirsToCheck.add(d);

    for (const entry of files) {
      scannedFiles += 1;
      const rel = toPosix(path.relative(vaultRoot, entry.abs));

      let realFile;
      try {
        realFile = fs.realpathSync(entry.abs);
      } catch {
        skipped.push({ id: null, rel, reason: "unreadable file or broken symlink" });
        continue;
      }
      if (!isInside(inboxReal, realFile)) {
        skipped.push({ id: null, rel, reason: "symlink escapes inbox" });
        continue;
      }
      let lst;
      try { lst = fs.lstatSync(entry.abs); } catch { continue; }
      if (lst.isSymbolicLink()) {
        skipped.push({ id: null, rel, reason: "refusing to delete symlink" });
        continue;
      }
      if (!lst.isFile()) continue;

      let text;
      try { text = normalizeEol(fs.readFileSync(realFile, "utf8")); } catch { continue; }
      if (!text.startsWith("---\n") || text.indexOf("\n---", 3) === -1) continue;

      const { data } = parseFrontmatter(text);
      if (typeof data.status !== "string" || data.status.trim().toLowerCase() !== "discarded") {
        continue;
      }

      const stem = path.basename(entry.abs, ".md");
      const fmId = typeof data.id === "string" ? data.id.trim() : "";
      if (fmId && !isSafeSingleSegment(fmId)) {
        skipped.push({ id: fmId, rel, reason: "invalid candidate id" });
        continue;
      }
      const candId = fmId || stem;
      if (!isSafeSingleSegment(candId)) {
        skipped.push({ id: candId, rel, reason: "invalid candidate id" });
        continue;
      }

      // Raw protection check: never prune if a corresponding raw/raw-<id>.md exists.
      const rawExistsForId = fs.existsSync(path.join(rawDir, `raw-${candId}.md`));
      const rawExistsForStem = fmId && fmId !== stem && isSafeSingleSegment(stem)
        ? fs.existsSync(path.join(rawDir, `raw-${stem}.md`))
        : false;
      if (rawExistsForId || rawExistsForStem) {
        skipped.push({ id: candId, rel, reason: "corresponding raw record already exists" });
        continue;
      }

      const assetInfo = resolveAssetDir(inboxReal, vaultRoot, candId);
      if (assetInfo?.blocked) {
        skipped.push({ id: candId, rel, reason: assetInfo.reason });
        continue;
      }

      const sourceHash = typeof data.source_hash === "string" && data.source_hash.trim()
        ? data.source_hash.trim()
        : null;

      planned.push({
        id: candId,
        abs: realFile,
        rel,
        scopeRel,
        archived: entry.archived,
        sourceHash,
        assetDirAbs: assetInfo?.abs ?? null,
        assetsRel: assetInfo?.rel ?? null
      });
    }
  }

  let recordedHashes = 0;
  const deletedAssets = [];
  const removedEmptyDirs = [];

  if (apply) {
    const hashes = planned.map((item) => item.sourceHash).filter(Boolean);
    if (hashes.length) {
      recordedHashes = recordDiscardedHashes(hashes, { stateDir });
    }
    // Before deleting: a sync that runs before this machine uploaded the discarded status must not bring
    // the hub's pending copy back (see pruned-candidates.js).
    recordPrunedCandidates(planned.map((item) => item.id), { stateDir });
    for (const item of planned) {
      fs.unlinkSync(item.abs);
      if (item.assetDirAbs) {
        fs.rmSync(item.assetDirAbs, { recursive: true, force: true });
        deletedAssets.push(item.assetsRel);
      }
    }
    if (includeArchive) {
      for (const dirAbs of archiveSubDirsToCheck) {
        try {
          if (fs.existsSync(dirAbs) && fs.readdirSync(dirAbs).length === 0) {
            fs.rmdirSync(dirAbs);
            removedEmptyDirs.push(toPosix(path.relative(vaultRoot, dirAbs)));
          }
        } catch {}
      }
    }
  } else {
    for (const item of planned) {
      if (item.assetsRel) deletedAssets.push(item.assetsRel);
    }
  }

  const deleted = planned.map(({ abs: _abs, assetDirAbs: _assetAbs, ...rest }) => rest);

  return {
    vaultPath: vaultRoot,
    applied: Boolean(apply),
    includeArchive: Boolean(includeArchive),
    deleted,
    deletedAssets,
    removedEmptyDirs,
    skipped,
    recordedHashes,
    summary: {
      scannedFiles,
      matchedDiscarded: planned.length + skipped.filter((s) => s.reason === "corresponding raw record already exists").length,
      deletedCount: deleted.length,
      deletedAssetsCount: deletedAssets.length,
      removedEmptyDirsCount: removedEmptyDirs.length,
      skippedCount: skipped.length
    }
  };
}
