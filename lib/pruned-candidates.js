/**
 * Candidates this machine removed with `omem inbox prune`, by id (state/pruned-candidates.json).
 *
 * A candidate missing from the Vault is normally not taken as deleted by sync or import (it may have moved
 * to inbox/archive/ or still be pending elsewhere), only when the incoming copy itself says
 * `status: discarded`. A candidate discarded and pruned here before a sync uploaded that status still has
 * its pending copy on the hub, and the next pull brought it back as pending (2026-12-11). This record lets
 * the pull keep such a candidate deleted, and so lets that deletion reach the hub.
 */

import fs from "node:fs";
import path from "node:path";

export const PRUNED_CANDIDATES_FILE = "pruned-candidates.json";
export const MAX_PRUNED_CANDIDATES = 5000;
const CANDIDATE_ID = /^cand-[A-Za-z0-9-]{1,80}$/u;

function file(stateDir) {
  return path.join(stateDir, PRUNED_CANDIDATES_FILE);
}

/** Ids of the candidates pruned on this machine (a Set; empty when there is no record). */
export function readPrunedCandidates(stateDir) {
  try {
    const data = JSON.parse(fs.readFileSync(file(stateDir), "utf8"));
    const ids = Array.isArray(data?.ids) ? data.ids : [];
    return new Set(ids.filter((id) => typeof id === "string" && CANDIDATE_ID.test(id)));
  } catch {
    return new Set();
  }
}

/** Add these candidate ids to the record (oldest dropped past `max`). Returns how many were new. */
export function recordPrunedCandidates(ids, { stateDir, max = MAX_PRUNED_CANDIDATES } = {}) {
  const incoming = (Array.isArray(ids) ? ids : [ids]).filter((id) => typeof id === "string" && CANDIDATE_ID.test(id));
  if (!incoming.length) return 0;
  const kept = [...readPrunedCandidates(stateDir)];
  const seen = new Set(kept);
  let added = 0;
  for (const id of incoming) if (!seen.has(id)) { seen.add(id); kept.push(id); added++; }
  if (!added) return 0;
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const target = file(stateDir);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, ids: kept.slice(-max) }) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, target);
  return added;
}
