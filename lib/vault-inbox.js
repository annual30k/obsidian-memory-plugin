/**
 * Inbox maintenance utilities (`omem inbox review | discard | prune`).
 *
 * - `reviewInbox`: read-only triage overview of `status: pending-ingest` candidates, flagging
 *   contradictions, existing Raw records, `## Later statement` revisions, age, and Wiki title matches.
 * - `discardInboxCandidates`: dry-run by default; atomically sets `status: pending-ingest` to
 *   `status: discarded` without touching other frontmatter or body bytes (refusing symlinks/Raw).
 * - `pruneInbox`: prunes `status: discarded` candidates (and their `inbox/assets/<id>/` attachments).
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

function normalizeForMatch(s) {
  return String(s ?? "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function collectActiveWikiTitles(scopeAbs) {
  const out = [];
  const wikiDir = path.join(scopeAbs, "wiki");
  if (!fs.existsSync(wikiDir)) return out;
  let cats = [];
  try { cats = fs.readdirSync(wikiDir, { withFileTypes: true }); } catch { return out; }
  for (const cat of cats) {
    if (!cat.isDirectory() || cat.name.startsWith(".")) continue;
    const catDir = path.join(wikiDir, cat.name);
    let files = [];
    try { files = fs.readdirSync(catDir, { withFileTypes: true }); } catch { continue; }
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith(".md")) continue;
      try {
        const text = normalizeEol(fs.readFileSync(path.join(catDir, f.name), "utf8"));
        const { data } = parseFrontmatter(text);
        if (data?.deprecated === true || String(data?.status ?? "").toLowerCase() === "deprecated") continue;
        const title = typeof data?.title === "string" && data.title.trim() ? data.title.trim() : f.name.slice(0, -3);
        const norm = normalizeForMatch(title);
        if (norm.length >= 4) out.push({ title, rel: `wiki/${cat.name}/${f.name}`, norm });
      } catch {}
    }
  }
  return out;
}

function findWikiTitleMatch(title, wikiTitles) {
  const norm = normalizeForMatch(title);
  if (norm.length < 4) return null;
  for (const w of wikiTitles) {
    if (w.norm === norm || (norm.length >= 6 && w.norm.length >= 6 && (w.norm.includes(norm) || norm.includes(w.norm)))) {
      return w.title;
    }
  }
  return null;
}

function replacePendingStatusAtomically(filePath, rawText) {
  // Edited since it was read (Obsidian, sync): leave it.
  if (fs.readFileSync(filePath, "utf8") !== rawText) return false;
  const m = rawText.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)/u);
  if (!m) return false;
  const statusRe = /^(status:[ \t]*)(['"]?)pending-ingest\2([ \t]*(?:#.*)?)$/mu;
  if (!statusRe.test(m[2])) return false;
  const updatedFm = m[2].replace(statusRe, "$1discarded$3");
  const updated = m[1] + updatedFm + m[3] + rawText.slice(m[0].length);
  if (updated === rawText) return false;
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.omem-discard-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
  const mode = fs.statSync(filePath).mode & 0o777;
  try {
    fs.writeFileSync(tmp, updated, { encoding: "utf8", mode });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  return true;
}

function resolveVaultRoot(vaultPath) {
  try {
    const vaultRoot = fs.realpathSync(vaultPath);
    if (!fs.statSync(vaultRoot).isDirectory()) {
      throw new Error(`Vault directory is not a directory: ${vaultPath}`);
    }
    return vaultRoot;
  } catch (err) {
    throw new Error(`Vault directory does not exist or is not readable: ${vaultPath}`, { cause: err });
  }
}

/**
 * Read-only triage table of `status: pending-ingest` candidates across the selected scopes.
 */
export function reviewInbox(vaultPath, {
  projectId = null,
  global = false,
  staleDays = 14,
  now = Date.now()
} = {}) {
  const vaultRoot = resolveVaultRoot(vaultPath);
  const scopes = resolveScopes(vaultRoot, { global, projectId });
  const items = [];
  const skipped = [];

  for (const scopeRel of scopes) {
    const scopeAbs = path.join(vaultRoot, ...scopeRel.split("/"));
    const inboxAbs = path.join(scopeAbs, "inbox");
    if (!fs.existsSync(inboxAbs)) continue;
    let inboxReal;
    try { inboxReal = fs.realpathSync(inboxAbs); } catch { continue; }
    if (!isInside(vaultRoot, inboxReal) || !fs.statSync(inboxReal).isDirectory()) {
      skipped.push({ rel: `${scopeRel}/inbox`, reason: "inbox symlink escapes vault" });
      continue;
    }
    const rawDir = path.join(scopeAbs, "raw");
    const wikiTitles = collectActiveWikiTitles(scopeAbs);
    const { files } = collectMarkdownFiles(inboxReal, false);

    for (const entry of files) {
      const rel = toPosix(path.relative(vaultRoot, entry.abs));
      let realFile;
      try { realFile = fs.realpathSync(entry.abs); } catch { continue; }
      if (!isInside(inboxReal, realFile)) {
        skipped.push({ rel, reason: "symlink escapes inbox" });
        continue;
      }
      let lst;
      try { lst = fs.lstatSync(entry.abs); } catch { continue; }
      if (lst.isSymbolicLink() || !lst.isFile()) continue;

      let text;
      try { text = normalizeEol(fs.readFileSync(realFile, "utf8")); } catch { continue; }
      const { data } = parseFrontmatter(text);
      if (typeof data?.status !== "string" || data.status.trim().toLowerCase() !== "pending-ingest") continue;

      const stem = path.basename(entry.abs, ".md");
      const candId = typeof data.id === "string" && data.id.trim() ? data.id.trim() : stem;
      const title = typeof data.title === "string" && data.title.trim() ? data.title.trim() : candId;
      const origin = typeof data.origin === "string" ? data.origin.trim() : "manual";
      const autoKind = typeof data.auto_kind === "string" ? data.auto_kind.trim() : null;
      const created = typeof data.created === "string" ? data.created.trim() : null;
      const createdMs = created ? Date.parse(created) : NaN;
      const ageDays = Number.isFinite(createdMs) ? Math.max(0, Math.floor((now - createdMs) / 86400000)) : null;
      const stale = ageDays !== null && ageDays >= staleDays;
      const laterCount = (text.match(/^## Later statement\b/gmu) ?? []).length;
      const hasRaw = isSafeSingleSegment(candId) && fs.existsSync(path.join(rawDir, `raw-${candId}.md`));
      const contradicts = typeof data.contradicts === "string" && data.contradicts.trim() ? data.contradicts.trim() : null;
      const wikiMatch = contradicts ? null : findWikiTitleMatch(title, wikiTitles);
      const suggestedAction = contradicts
        ? "conflict"
        : hasRaw
          ? "already-frozen"
          : wikiMatch
            ? "check-dup"
            : stale
              ? "stale"
              : "review";

      items.push({
        id: candId,
        scopeRel,
        rel,
        title,
        origin,
        autoKind,
        created,
        ageDays,
        stale,
        laterCount,
        hasRaw,
        contradicts,
        wikiMatch,
        suggestedAction
      });
    }
  }

  const priority = { conflict: 0, "already-frozen": 1, "check-dup": 2, stale: 3, review: 4 };
  items.sort((a, b) => (priority[a.suggestedAction] ?? 9) - (priority[b.suggestedAction] ?? 9) || (b.ageDays ?? -1) - (a.ageDays ?? -1) || a.rel.localeCompare(b.rel));

  const byScope = {};
  for (const it of items) byScope[it.scopeRel] = (byScope[it.scopeRel] ?? 0) + 1;
  return {
    vaultPath: vaultRoot,
    staleDays,
    items,
    skipped,
    summary: {
      totalPending: items.length,
      conflicts: items.filter((i) => i.contradicts).length,
      alreadyFrozen: items.filter((i) => i.hasRaw).length,
      possibleDuplicates: items.filter((i) => i.wikiMatch).length,
      stale: items.filter((i) => i.stale).length,
      byScope
    }
  };
}

/**
 * Mark selected `status: pending-ingest` candidates as `status: discarded` (dry-run by default).
 * Refuses symlinks, path escapes, or candidates that already have a frozen `raw/raw-<id>.md` record.
 */
export function discardInboxCandidates(vaultPath, {
  ids = [],
  allPending = false,
  olderThanDays = null,
  projectId = null,
  global = false,
  apply = false,
  now = Date.now()
} = {}) {
  const vaultRoot = resolveVaultRoot(vaultPath);
  const idSet = new Set(ids.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()));
  if (!allPending && idSet.size === 0 && olderThanDays === null) {
    throw new Error("Specify candidate id(s), --all-pending, or --older-than <days>.");
  }
  if (allPending && idSet.size > 0) throw new Error("Give candidate id(s) or --all-pending, not both.");

  const scopes = resolveScopes(vaultRoot, { global, projectId });
  const planned = [];
  const skipped = [];
  const matchedIds = new Set();

  for (const scopeRel of scopes) {
    const scopeAbs = path.join(vaultRoot, ...scopeRel.split("/"));
    const inboxAbs = path.join(scopeAbs, "inbox");
    if (!fs.existsSync(inboxAbs)) continue;
    let inboxReal;
    try { inboxReal = fs.realpathSync(inboxAbs); } catch { continue; }
    if (!isInside(vaultRoot, inboxReal) || !fs.statSync(inboxReal).isDirectory()) {
      skipped.push({ id: null, rel: `${scopeRel}/inbox`, reason: "inbox symlink escapes vault" });
      continue;
    }
    const rawDir = path.join(scopeAbs, "raw");
    const { files } = collectMarkdownFiles(inboxReal, false);

    for (const entry of files) {
      const rel = toPosix(path.relative(vaultRoot, entry.abs));
      let lst;
      try { lst = fs.lstatSync(entry.abs); } catch { continue; }
      if (lst.isSymbolicLink()) {
        const stem = path.basename(entry.abs, ".md");
        if (idSet.has(stem)) skipped.push({ id: stem, rel, reason: "refusing to modify symlink" });
        continue;
      }
      if (!lst.isFile()) continue;
      let realFile;
      try { realFile = fs.realpathSync(entry.abs); } catch { continue; }
      if (!isInside(inboxReal, realFile)) {
        skipped.push({ id: null, rel, reason: "symlink escapes inbox" });
        continue;
      }

      const rawText = fs.readFileSync(realFile, "utf8");
      const { data } = parseFrontmatter(normalizeEol(rawText));
      if (typeof data?.status !== "string" || data.status.trim().toLowerCase() !== "pending-ingest") continue;

      const stem = path.basename(entry.abs, ".md");
      const fmId = typeof data.id === "string" ? data.id.trim() : "";
      const candId = fmId || stem;
      if (!isSafeSingleSegment(candId)) {
        skipped.push({ id: candId, rel, reason: "invalid candidate id" });
        continue;
      }

      const ageMs = typeof data.created === "string" ? now - Date.parse(data.created) : NaN;
      const ageDays = Number.isFinite(ageMs) ? Math.max(0, Math.floor(ageMs / 86400000)) : null;

      // Every condition given must hold: ids narrowed by --older-than keep only the old ones.
      if (idSet.size > 0 && !idSet.has(candId) && !idSet.has(stem)) continue;
      matchedIds.add(candId);
      matchedIds.add(stem);
      if (olderThanDays !== null && !(ageDays !== null && ageDays >= olderThanDays)) {
        if (idSet.size > 0) skipped.push({ id: candId, rel, reason: `not older than ${olderThanDays} day(s)` });
        continue;
      }

      const rawExists = fs.existsSync(path.join(rawDir, `raw-${candId}.md`)) ||
        (fmId && fmId !== stem && isSafeSingleSegment(stem) && fs.existsSync(path.join(rawDir, `raw-${stem}.md`)));
      if (rawExists) {
        skipped.push({ id: candId, rel, reason: "corresponding raw record already exists" });
        continue;
      }

      planned.push({ id: candId, rel, scopeRel, title: typeof data.title === "string" ? data.title.trim() : candId, abs: realFile, rawText });
    }
  }

  const notFound = [...idSet].filter((id) => !matchedIds.has(id));
  const discarded = [];
  if (apply) {
    for (const item of planned) {
      if (replacePendingStatusAtomically(item.abs, item.rawText)) {
        discarded.push({ id: item.id, rel: item.rel, scopeRel: item.scopeRel, title: item.title });
      } else {
        skipped.push({ id: item.id, rel: item.rel, reason: "status line could not be updated safely" });
      }
    }
  } else {
    for (const item of planned) {
      discarded.push({ id: item.id, rel: item.rel, scopeRel: item.scopeRel, title: item.title });
    }
  }

  return {
    vaultPath: vaultRoot,
    applied: Boolean(apply),
    discarded,
    skipped,
    notFound,
    summary: {
      matchedCount: planned.length,
      discardedCount: discarded.length,
      skippedCount: skipped.length,
      notFoundCount: notFound.length
    }
  };
}

/**
 * Scan and optionally prune `status: discarded` candidates from Vault inbox directories.
 * Dry-run by default (`apply: false`). `only`: Vault-relative paths; other discarded candidates are left alone.
 */
export function pruneInbox(vaultPath, {
  projectId = null,
  global = false,
  includeArchive = false,
  apply = false,
  only = null,
  stateDir = digestStateDir()
} = {}) {
  const vaultRoot = resolveVaultRoot(vaultPath);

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
      const rel = toPosix(path.relative(vaultRoot, entry.abs));
      if (only && !only.includes(rel)) continue;
      scannedFiles += 1;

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
