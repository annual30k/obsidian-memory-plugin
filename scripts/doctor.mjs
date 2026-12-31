#!/usr/bin/env node
/**
 * One read-only look at every place this plugin is installed and configured.
 *
 *   npm run doctor            # human-readable report
 *   npm run doctor -- --json  # machine-readable
 *
 * The Vault path is configured per host (each host has its own config format), so it lives in
 * several places. This lists them side by side and flags a disagreement, an outdated plugin copy,
 * a copy linked to a development checkout, Codex hooks that are missing, not approved yet
 * or registered twice, the Laya service state, and the session digest (queue backlog, last run, candidates
 * written). Nothing is written.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { INDEX_CACHE_FILE, vaultPathFromRuleText } from "../lib/memory-router/vault-index.js";
import { describeRemote, listRemotes } from "../lib/vault-sync/remotes.js";
import { autoSyncDisabled, readSyncStatus } from "../lib/vault-sync/auto.js";
import { layaHome } from "../lib/memory-router/paths.js";
import { resolveExtractor } from "../lib/memory-router/llm-extract.js";
import { readBackupSetting, readExtractorSetting, specText } from "../lib/memory-router/digest-settings.js";
import { binDir } from "../lib/cli-link.js";
import { openCodeConfigDir, OPENCODE_LOADER, OPENCODE_PACKAGE_DIR, parseSettings, settingsFile } from "../lib/opencode-settings.js";

const PLUGIN_ID = "obsidian-memory-plugin";

const readText = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } };
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
const physical = (p) => { try { return realpathSync(p); } catch { return p; } };
const DAY_MS = 24 * 60 * 60 * 1000;

const QUEUE_FILE = /^([0-9a-f]{16})(?:\.\d+-\d+\.claimed)?\.jsonl$/u;
const QUEUE_FILE_MAX_BYTES = 2 * 1024 * 1024;

/** Session digest status from ~/.laya (read only: no migration, no lock). */
export function digestStatus(dir, now = Date.now()) {
  const sessions = new Map();
  let oversized = 0;
  try {
    for (const name of fs.readdirSync(path.join(dir, "capture-queue"))) {
      const m = QUEUE_FILE.exec(name);
      if (!m) continue;
      try {
        const st = fs.statSync(path.join(dir, "capture-queue", name));
        sessions.set(m[1], Math.max(sessions.get(m[1]) ?? 0, st.mtimeMs));
        if (!name.includes(".claimed.") && st.size > QUEUE_FILE_MAX_BYTES) oversized++;
      } catch {}
    }
  } catch {}
  const queue = [...sessions.values()];
  const log = (readText(path.join(dir, "digest-log.jsonl")) ?? "").split("\n").filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const runs = log.filter((r) => !r.action);
  const recent = runs.filter((r) => now - Date.parse(r.ts) < 7 * DAY_MS);
  const waiter = readJson(path.join(dir, "state", "digest-waiter.json"));
  let waiterAlive = false;
  if (waiter?.pid) { try { process.kill(waiter.pid, 0); waiterAlive = true; } catch (err) { waiterAlive = err?.code === "EPERM"; } }
  let held = 0;
  try { held = fs.readdirSync(path.join(dir, "state", "held")).filter((n) => /^held-[0-9a-f]{8}\.json$/u.test(n)).length; } catch {}
  const backfill = readJson(path.join(dir, "state", "embed-backfill.json"));
  const backoff = readJson(path.join(dir, "state", "extract-backoff.json"));
  const index = readJson(path.join(dir, "cache", INDEX_CACHE_FILE));
  // Requests that kept host-injected text after stripping (capture-queue.js noteHostResidue): a host's format changed.
  const residue = (readJson(path.join(dir, "state", "host-residue.json"))?.events ?? []).filter((e) => now - Date.parse(e?.at) < 7 * DAY_MS);
  return {
    queuedSessions: queue.length,
    oldestQueuedMs: queue.length ? now - Math.min(...queue) : null,
    oversizedQueues: oversized,
    waiterAlive,
    lastRun: runs.at(-1)?.ts ?? null,
    written7d: recent.reduce((n, r) => n + (Array.isArray(r.written) ? r.written.length : 0), 0),
    errors7d: recent.filter((r) => (r.skipped ?? []).some((x) => String(x).startsWith("error:") || x === "vault_unreadable" || x === "stale_queue_dropped")).length,
    extractFailures7d: recent.filter((r) => r.extractError).length,
    // Runs a backup model did because the main one failed (omem extractor).
    backupRuns7d: recent.filter((r) => r.fallback).length,
    lastBackupReason: recent.filter((r) => r.fallback).at(-1)?.fallback ?? null,
    onBackupNow: Boolean(recent.filter((r) => r.extractor || r.extractError).at(-1)?.fallback),
    lastExtractError: recent.filter((r) => r.extractError).at(-1)?.extractError ?? null,
    held,
    extractPausedUntil: typeof backoff?.until === "number" && backoff.until > now ? new Date(backoff.until).toISOString() : null,
    backfillPausedUntil: typeof backfill?.pausedUntil === "number" && backfill.pausedUntil > now ? new Date(backfill.pausedUntil).toISOString() : null,
    indexTruncated: index?.truncated && typeof index.truncated === "object" ? index.truncated : null,
    hostResidue7d: residue.length,
    hostResidueMarkers: [...new Set(residue.map((e) => String(e.marker ?? "")).filter(Boolean))].slice(0, 5)
  };
}

/** OpenClaw can load the plugin straight from a directory (plugins.load.paths) instead of an extension copy. */
function openClawLoadPath(config) {
  for (const dir of config?.plugins?.load?.paths ?? []) {
    const pkg = readJson(path.join(dir, "package.json"));
    const manifest = readJson(path.join(dir, "openclaw.plugin.json"));
    if (pkg?.name === PLUGIN_ID || manifest?.id === PLUGIN_ID) return { installed: true, dir, linkedTo: null, loadPath: true, version: pkg?.version ?? null };
  }
  return null;
}

function installInfo(dir, versionOf) {
  let stat;
  try { stat = fs.lstatSync(dir); } catch { return { installed: false, dir }; }
  const linkedTo = stat.isSymbolicLink() ? fs.readlinkSync(dir) : null;
  return { installed: true, dir, linkedTo, version: versionOf(dir) };
}
const versionFromJson = (file) => (dir) => readJson(path.join(dir, file))?.version ?? null;
const versionFromYaml = (dir) => /^version:\s*(\S+)\s*$/mu.exec(readText(path.join(dir, "plugin.yaml")) ?? "")?.[1] ?? null;

/** Best-effort read of `plugins.entries.<id>.settings.vault_path` and `plugins.enabled` from Hermes' config.yaml. */
export function hermesSettings(yamlText) {
  const out = { enabled: false, vaultPath: null };
  if (typeof yamlText !== "string") return out;
  const lines = yamlText.split(/\r?\n/u);
  let inEnabled = false, entryIndent = -1;
  for (const line of lines) {
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    if (/^enabled:\s*$/u.test(trimmed)) { inEnabled = true; continue; }
    if (inEnabled) {
      if (trimmed.startsWith("- ")) { if (trimmed.slice(2).trim() === PLUGIN_ID) out.enabled = true; continue; }
      if (trimmed) inEnabled = false;
    }
    if (trimmed === `${PLUGIN_ID}:`) { entryIndent = indent; continue; }
    if (entryIndent >= 0) {
      if (trimmed && indent <= entryIndent) { entryIndent = -1; continue; }
      const m = /^vault_path:\s*(.+)$/u.exec(trimmed);
      if (m) out.vaultPath = m[1].trim().replace(/^(['"])(.*)\1$/u, "$2") || null;
    }
  }
  return out;
}

export const CLAUDE_PLUGIN_KEY = "obsidian-memory@obsidian-memory";

/** Claude Code's view of the plugin: { host, enabled, vaults, install }. */
export function claudeCodeHost({ home = os.homedir(), env = process.env } = {}) {
  const claudeHome = env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude");
  const claudeMd = path.join(claudeHome, "CLAUDE.md");
  const vault = vaultPathFromRuleText(readText(claudeMd));
  const registry = readJson(path.join(claudeHome, "plugins", "installed_plugins.json"));
  const raw = registry?.plugins?.[CLAUDE_PLUGIN_KEY];
  const record = (Array.isArray(raw) ? raw : raw ? [raw] : []).find((r) => r && typeof r === "object") ?? null;
  const settings = readJson(path.join(claudeHome, "settings.json"));
  const flag = settings?.enabledPlugins?.[CLAUDE_PLUGIN_KEY];
  const dir = record?.installPath ?? path.join(claudeHome, "plugins", "cache", "obsidian-memory", "obsidian-memory");
  const version = record?.version ?? readJson(path.join(dir, ".claude-plugin", "plugin.json"))?.version ?? null;
  return {
    host: "Claude Code",
    enabled: Boolean(record) && flag !== false,
    vaults: vault ? [{ where: claudeMd, path: vault }] : [],
    install: record ? { installed: true, dir, linkedTo: null, version } : { installed: false, dir }
  };
}

/** OpenCode 2: a loader in ~/.config/opencode/plugins, a copy of this package beside it, settings in obsidian-memory.json. */
export function openCodeHost({ home = os.homedir(), env = process.env } = {}) {
  const dir = openCodeConfigDir({ env, home });
  const loader = readText(path.join(dir, "plugins", OPENCODE_LOADER));
  const file = settingsFile({ env, home });
  const raw = readJson(file);
  const { vaultPath } = parseSettings(raw);
  const node = /^const node = (".*");$/mu.exec(loader ?? "")?.[1];
  return {
    host: "OpenCode",
    enabled: loader !== null,
    vaults: vaultPath ? [{ where: file, path: vaultPath }] : [],
    install: installInfo(path.join(dir, OPENCODE_PACKAGE_DIR), versionFromJson("package.json")),
    settingsBroken: loader !== null && fs.existsSync(file) && raw === null,
    nodeMissing: node ? !fs.existsSync(JSON.parse(node)) : false
  };
}

/** Collect the report. `home`/`env` are injectable for tests. */
export function collect({ home = os.homedir(), env = process.env, packageVersion = null } = {}) {
  const hosts = [];
  const codexHome = env.CODEX_HOME?.trim() || path.join(home, ".codex");

  // OpenClaw: plugins.entries.<id>.config.{vaultPath, agentConfigs.*.vaultPath}
  const ocConfigPath = env.OPENCLAW_CONFIG_PATH?.trim() || path.join(home, ".openclaw", "openclaw.json");
  const ocConfig = readJson(ocConfigPath);
  const ocEntry = ocConfig?.plugins?.entries?.[PLUGIN_ID] ?? null;
  const ocVaults = [];
  if (ocEntry?.config?.vaultPath) ocVaults.push({ where: `${ocConfigPath} (config.vaultPath)`, path: ocEntry.config.vaultPath });
  for (const [agent, cfg] of Object.entries(ocEntry?.config?.agentConfigs ?? {})) {
    if (cfg?.vaultPath) ocVaults.push({ where: `${ocConfigPath} (agent "${agent}")`, path: cfg.vaultPath });
  }
  hosts.push({ host: "OpenClaw", enabled: ocEntry ? ocEntry.enabled !== false : false, vaults: ocVaults,
    install: openClawLoadPath(ocConfig) ?? installInfo(path.join(home, ".openclaw", "extensions", PLUGIN_ID), versionFromJson("package.json")) });

  // Codex: managed block in AGENTS.override.md (when non-empty) or AGENTS.md; marketplace install in the plugin cache.
  const override = path.join(codexHome, "AGENTS.override.md");
  const rules = (readText(override) ?? "").trim() ? override : path.join(codexHome, "AGENTS.md");
  const codexVault = vaultPathFromRuleText(readText(rules));
  const cacheRoot = path.join(codexHome, "plugins", "cache", "obsidian-memory", "obsidian-memory");
  let codexVersions = [];
  try { codexVersions = fs.readdirSync(cacheRoot).filter((v) => /^\d+\.\d+\.\d+/u.test(v)).sort(); } catch {}
  const codexToml = readText(path.join(codexHome, "config.toml")) ?? "";
  const codexEnabled = /\[plugins\."obsidian-memory@obsidian-memory"\][^[]*enabled\s*=\s*true/u.test(codexToml);
  const userHooks = readText(path.join(codexHome, "hooks.json")) ?? "";
  hosts.push({ host: "Codex", enabled: codexEnabled, vaults: codexVault ? [{ where: rules, path: codexVault }] : [],
    install: codexVersions.length
      ? { installed: true, dir: path.join(cacheRoot, codexVersions.at(-1)), linkedTo: null, version: codexVersions.at(-1) }
      : { installed: false, dir: cacheRoot },
    // The plugin's hooks (hooks/hooks.json) run once approved on the plugin page / via /hooks; Codex records
    // [hooks.state."obsidian-memory@obsidian-memory:hooks/hooks.json:<event>:i:j"]. A user-level copy in
    // ~/.codex/hooks.json ("setup-codex --hooks") is the fallback, recorded under the hooks.json path.
    hooks: ["UserPromptSubmit", "Stop"].map((event) => {
      const script = event === "Stop" ? "codex-stop-hook.mjs" : "codex-hook.mjs";
      const snake = event === "Stop" ? "stop" : "user_prompt_submit";
      const trustedUnder = (prefix) => codexToml.split("[hooks.state.").some((block) => block.startsWith(`"${prefix}:${snake}:`) && /trusted_hash\s*=/u.test(block));
      const installed = codexVersions.length ? readText(path.join(cacheRoot, codexVersions.at(-1), "hooks", "hooks.json")) ?? "" : "";
      const inPlugin = installed.includes(`"${event}"`) && installed.includes(script);
      const inUser = new RegExp(`"${event}"[\\s\\S]*?${script.replace(".", "\\.")}`, "u").test(userHooks);
      return {
        event, inPlugin, inUser,
        trusted: (inPlugin && trustedUnder("obsidian-memory@obsidian-memory:hooks/hooks.json")) || (inUser && trustedUnder(path.join(codexHome, "hooks.json")))
      };
    }) });

  // Claude Code: managed block in ~/.claude/CLAUDE.md; plugin recorded in plugins/installed_plugins.json and
  // switched on in settings.json enabledPlugins. Its hooks (the plugin's hooks/hooks.json) need no approval.
  hosts.push(claudeCodeHost({ home, env }));

  // Antigravity: managed block in ~/.gemini/GEMINI.md; plugin in ~/.gemini/config/plugins/<id>.
  const gemini = path.join(home, ".gemini", "GEMINI.md");
  const agVault = vaultPathFromRuleText(readText(gemini));
  hosts.push({ host: "Antigravity", enabled: Boolean(agVault), vaults: agVault ? [{ where: gemini, path: agVault }] : [],
    install: installInfo(path.join(home, ".gemini", "config", "plugins", PLUGIN_ID), versionFromJson("plugin.json")) });

  // Hermes: settings.vault_path in config.yaml; plugin in ~/.hermes/plugins/<id>.
  const hermesHome = env.HERMES_HOME?.trim() || path.join(home, ".hermes");
  const hs = hermesSettings(readText(path.join(hermesHome, "config.yaml")));
  hosts.push({ host: "Hermes", enabled: hs.enabled, vaults: hs.vaultPath ? [{ where: path.join(hermesHome, "config.yaml"), path: hs.vaultPath }] : [],
    install: installInfo(path.join(hermesHome, "plugins", PLUGIN_ID), versionFromYaml) });

  hosts.push(openCodeHost({ home, env }));

  const envVault = env.OBSIDIAN_MEMORY_VAULT?.trim() || null;

  // Laya
  const layaDir = layaHome({ env, homedir: () => home });
  const service = readJson(path.join(layaDir, "service.json"));
  let cli = null;
  try { cli = fs.readlinkSync(path.join(home, ".local", "bin", "laya")); } catch {}
  const laya = {
    service: service ? { endpoint: service.endpoint ?? null, pid: service.pid ?? null } : null,
    userHead: fs.existsSync(path.join(layaDir, "recall-head.json")) ? path.join(layaDir, "recall-head.json") : null,
    labels: (() => { try { return fs.readdirSync(layaDir).filter((f) => /^labels.*\.jsonl$/u.test(f)); } catch { return []; } })(),
    cli
  };
  const digest = digestStatus(layaDir);
  // Which model the digest extracts with (see scripts/memory-digest.mjs): none means the keyword selection.
  const digestEnv = { ...env, HOME: home, OBSIDIAN_MEMORY_LAYA_DIR: layaDir };
  const { preference: wanted, model: wantedModel } = readExtractorSetting(digestEnv);
  const backup = readBackupSetting(digestEnv).list;
  const extractor = resolveExtractor({ preference: wanted, model: wantedModel, backup, env: digestEnv, codexHome: env.CODEX_HOME || path.join(home, ".codex") });
  digest.extractor = extractor ? (extractor.model ? `${extractor.name}/${extractor.model}` : extractor.name) : null;
  digest.extractorSetting = wanted;
  digest.backups = wanted === "auto" || wanted === "off" ? [] : backup.map(specText);

  // Findings
  const issues = [];
  const allVaults = [...hosts.flatMap((h) => h.vaults.map((v) => ({ ...v, host: h.host }))), ...(envVault ? [{ host: "env", where: "OBSIDIAN_MEMORY_VAULT", path: envVault }] : [])];
  const distinct = [...new Set(allVaults.map((v) => physical(v.path)))];
  if (distinct.length > 1) issues.push(`Vault paths disagree: ${distinct.join(" | ")}`);
  for (const v of allVaults) if (!fs.existsSync(v.path)) issues.push(`${v.host}: Vault path does not exist: ${v.path}`);
  for (const h of hosts) {
    if (h.install.installed && h.install.linkedTo) issues.push(`${h.host}: plugin is a symlink to ${h.install.linkedTo} (tracks a checkout, not a release)`);
    if (packageVersion && h.install.installed && h.install.version && h.install.version !== packageVersion) {
      issues.push(`${h.host}: installed ${h.install.version}, this package is ${packageVersion}`);
    }
    if (h.enabled && h.vaults.length === 0 && !envVault) issues.push(`${h.host}: enabled but no Vault path configured`);
    if (h.host === "OpenCode" && h.enabled) {
      if (!h.install.installed) issues.push("OpenCode: the loader is there but the plugin copy is missing, so no hints appear; run setup-opencode again");
      if (h.settingsBroken) issues.push("OpenCode: obsidian-memory.json is not valid JSON, so no hints appear; fix it or delete it and run setup-opencode again");
      if (h.nodeMissing) issues.push("OpenCode: the Node.js recorded at setup is gone; hints use the node on PATH, run setup-opencode again");
    }
    if (h.host === "Codex" && h.enabled && h.hooks) {
      const missing = h.hooks.filter((x) => !x.inPlugin && !x.inUser).map((x) => x.event);
      const pending = h.hooks.filter((x) => (x.inPlugin || x.inUser) && !x.trusted).map((x) => x.event);
      const twice = h.hooks.filter((x) => x.inPlugin && x.inUser).map((x) => x.event);
      if (missing.length) issues.push(`Codex: ${missing.join(" and ")} hook missing from the installed plugin; update the plugin (codex plugin marketplace upgrade)`);
      if (pending.length) issues.push(`Codex: ${pending.join(" and ")} hook not approved yet; in the Codex app open Plugins > Obsidian Memory and choose "Trust all" under Hooks (or /hooks in the Codex CLI). Until then ${pending.includes("UserPromptSubmit") ? "Codex gets no memory hints" : ""}${pending.length > 1 ? " and " : ""}${pending.includes("Stop") ? "nothing is captured at the end of a Codex turn" : ""}`);
      if (twice.length) issues.push(`Codex: ${twice.join(" and ")} hook registered both by the plugin and in ~/.codex/hooks.json (runs twice); remove the obsidian-memory entries from ~/.codex/hooks.json`);
    }
  }
  if (digest.queuedSessions && digest.oldestQueuedMs > DAY_MS && !digest.waiterAlive) {
    issues.push(`Session digest: ${digest.queuedSessions} queued session(s), oldest ${Math.round(digest.oldestQueuedMs / 3600000)} h, and no digest is waiting; run 'omem digest' to process them`);
  }
  if (digest.errors7d) issues.push(`Session digest: ${digest.errors7d} run(s) in the last 7 days could not finish (see ${path.join(layaDir, "digest-log.jsonl")})`);
  if (!digest.extractor && wanted !== "off" && hosts.some((h) => h.enabled || h.install.installed)) issues.push("Session digest: no Codex (logged in) or Hermes CLI found for model extraction, so automatic capture falls back to keyword selection (mostly status reports); install or log in to one, or set OBSIDIAN_MEMORY_DIGEST_EXTRACTOR=off to accept that");
  if (digest.extractFailures7d) issues.push(`Session digest: model extraction failed ${digest.extractFailures7d} time(s) in the last 7 days (queues are kept and retried${digest.extractPausedUntil ? `; paused until ${digest.extractPausedUntil}, changing the model or Codex config resumes it` : ""}); last error: ${digest.lastExtractError}${wanted !== "auto" && !digest.backups.length ? `. Only ${wanted} is used; 'omem extractor --backup <cli>' sets one to stand in when it fails` : ""}`);
  if (digest.onBackupNow) issues.push(`Session digest: the main model failed, so a backup did the latest run (${digest.backupRuns7d} run(s) in the last 7 days); reason: ${digest.lastBackupReason}`);
  if (digest.held) issues.push(`Session digest: ${digest.held} finding(s) held for your decision (no project, or about another project than their session's); list them with 'omem digest --held', then file or discard each`);
  if (digest.oversizedQueues) issues.push(`Session digest: ${digest.oversizedQueues} session queue(s) reached 2 MB and stopped taking turns; run 'omem digest --now'`);
  if (digest.hostResidue7d) issues.push(`Capture: ${digest.hostResidue7d} request(s) in the last 7 days still held text a host injected (${digest.hostResidueMarkers.map((m) => JSON.stringify(m)).join(", ")}) after the plugin removed what it recognizes, so it went to the digest as the user's words; the host (Orca) probably changed its format. Update the plugin, or report the marker`);
  if (digest.indexTruncated) issues.push(`Vault index: over 2000 notes, so some were left out of Vault hints (${Object.entries(digest.indexTruncated).map(([id, n]) => `${id} ${n}`).join(", ")}); newest notes of every project are kept`);
  if (laya.cli && !fs.existsSync(path.resolve(path.join(home, ".local", "bin"), laya.cli))) issues.push(`laya CLI points to a missing file: ${laya.cli}`);
  // The `omem` memory-tools command, linked by every host's setup (a .cmd shim on Windows).
  const omemDir = binDir({ env, home });
  const omem = { path: path.join(omemDir, process.platform === "win32" ? "omem.cmd" : "omem"), target: null, linked: false };
  try {
    if (process.platform === "win32") { omem.target = /node "([^"]+)"/u.exec(fs.readFileSync(omem.path, "utf8"))?.[1] ?? null; omem.linked = true; }
    else { omem.target = path.resolve(omemDir, fs.readlinkSync(omem.path)); omem.linked = true; }
  } catch {}
  if (omem.linked && omem.target && !fs.existsSync(omem.target)) issues.push(`omem command points to a missing file: ${omem.target}; re-run a host setup script`);
  // Sync with the memory hub (omem remote / omem sync).
  const syncVault = distinct[0] ?? null;
  const sync = { remotes: listRemotes({ layaDir }).map(describeRemote), disabled: autoSyncDisabled(env), vault: syncVault, status: null };
  if (syncVault && sync.remotes.some((r) => r.loggedIn)) {
    const st = readSyncStatus(syncVault, { layaDir });
    if (st?.at) sync.status = { remote: st.remote, at: st.at, ok: st.ok, auto: st.auto, pushed: st.pushed, pulled: st.pulled, waiting: (st.waiting ?? []).length, blocked: (st.blocked ?? []).length, failed: (st.failed ?? []).length + (st.raced ?? []).length, error: st.error, foreign: st.foreign ?? null, duplicates: st.duplicates ?? [] };
  }
  for (const r of sync.remotes) if (!r.loggedIn) issues.push(`Sync: remote ${r.name} has no token; run 'omem remote login ${r.name}'`);
  if (sync.remotes.filter((r) => r.loggedIn).length > 1) issues.push("Sync: several remotes are logged in, so background sync is off; keep one (omem remote remove <name>)");
  const st = sync.status;
  if (st?.error) issues.push(`Sync: the last sync failed (${st.error}); 'omem remote status' checks the connection`);
  if (st?.waiting) issues.push(`Sync: ${st.waiting} note(s) changed on two machines wait for a merge under 00-System/import-conflicts/; 'omem sync status' lists them`);
  if (st?.blocked) issues.push(`Sync: ${st.blocked} file(s) are not uploaded because they contain credential-looking lines; 'omem sync status' lists them`);
  if (st?.duplicates?.length) issues.push(`Sync: ${st.duplicates.length} project pair(s) look like the same code under two ids (${st.duplicates.map((p) => p.join(" / ")).join("; ")}); merge with 'omem projects merge <old-id> <new-id>'`);
  if (st?.foreign?.count) issues.push(`Sync: ${st.foreign.count} note(s) on the hub were written by another program (${(st.foreign.clients ?? []).join(", ")}); only omem should write to that vault`);
  if (st?.failed) issues.push(`Sync: ${st.failed} file(s) could not be synced last time; run 'omem sync' to retry`);
  return { packageVersion, envVault, hosts, laya, omem, digest, sync, issues };
}

function render(report, stdout) {
  const w = (s = "") => stdout.write(s + "\n");
  w(`Obsidian Memory doctor (this package: ${report.packageVersion ?? "?"})`);
  w(`OBSIDIAN_MEMORY_VAULT: ${report.envVault ?? "(not set)"}`);
  for (const h of report.hosts) {
    const inst = h.install.installed
      ? `${h.install.version ?? "?"}${h.install.linkedTo ? ` (symlink -> ${h.install.linkedTo})` : ""}${h.install.loadPath ? ` (loaded from ${h.install.dir})` : ""}`
      : "not installed";
    w(`\n${h.host}: plugin ${inst}${h.enabled ? ", enabled" : ""}`);
    if (h.vaults.length === 0) w("  Vault: (none)");
    for (const v of h.vaults) w(`  Vault: ${v.path}\n    from ${v.where}`);
  }
  const l = report.laya;
  w(`\nLaya: service ${l.service ? `registered at ${l.service.endpoint} (pid ${l.service.pid})` : "not running"}; ` +
    `recall head ${l.userHead ?? "bundled / zero-shot"}; labels ${l.labels.length ? l.labels.join(", ") : "none"}; CLI -> ${l.cli ?? "(not linked)"}`);
  const o = report.omem;
  if (o) w(`omem command: ${o.linked ? `${o.path} -> ${o.target ?? "?"}` : "not linked (any host setup script links it)"}`);
  const d = report.digest;
  w(`Session digest: ${d.queuedSessions} queued session(s)${d.waiterAlive ? ", waiting to digest" : ""}; last run ${d.lastRun ?? "never"}; ` +
    `${d.written7d} candidate(s) staged in the last 7 days${d.held ? `; ${d.held} held (no project)` : ""}; ` +
    `extraction: ${d.extractor ?? (d.extractorSetting === "off" ? "off (keyword selection)" : "none found (keyword selection)")}` +
    (d.backups?.length ? `; backup: ${d.backups.join(", then ")}${d.backupRuns7d ? ` (used ${d.backupRuns7d} time(s) in 7 days)` : ""}` : ""));
  const sy = report.sync;
  if (sy) {
    if (!sy.remotes.length) w("Memory hub sync: not set up (omem remote add <name> <url>, then omem remote login <name>)");
    for (const r of sy.remotes) {
      w(`Memory hub sync: ${r.name} ${r.url} vault ${r.vault}; ${r.loggedIn ? "logged in" : "no token"}; background ${sy.disabled ? "off (OBSIDIAN_MEMORY_SYNC)" : r.auto ? "on" : "off"}`);
      if (r.ignore?.length || r.readonly?.length) w(`  this machine ignores ${r.ignore.join(", ") || "none"}; read-only ${r.readonly.join(", ") || "none"}`);
    }
    if (sy.status) w(`  last sync ${sy.status.at}${sy.status.auto ? " (background)" : ""}: ${sy.status.pushed} up, ${sy.status.pulled} written here${sy.status.waiting ? `, ${sy.status.waiting} waiting for a merge` : ""}${sy.status.error ? `, failed: ${sy.status.error}` : ""}`);
  }
  if (d.backfillPausedUntil) w(`Vault embeddings: backfill paused until ${d.backfillPausedUntil} after a slow or failed retriever call`);
  w(report.issues.length ? `\n${report.issues.length} issue(s):` : "\nNo issues found.");
  for (const i of report.issues) w(`  - ${i}`);
}

const isMain = process.argv[1] && (() => { try { return realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url); } catch { return false; } })();
if (isMain) {
  const pkg = readJson(fileURLToPath(new URL("../package.json", import.meta.url)));
  const report = collect({ packageVersion: pkg?.version ?? null });
  if (process.argv.includes("--json")) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  else render(report, process.stdout);
}
