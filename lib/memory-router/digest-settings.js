/**
 * Which model the session digest uses on this machine: ~/.laya/digest.json, read by every host's digest.
 *
 *   extractor   the main model: auto (default), codex, claude, openclaw, hermes or antigravity, optionally
 *               ":<model>", or off
 *   backup      models tried in this order when the main one fails: ["codex", "claude:haiku"]; none by default
 *   screen      the screening model (screen.js)
 *
 * The user sets the first two with `omem extractor`. OBSIDIAN_MEMORY_DIGEST_EXTRACTOR and
 * OBSIDIAN_MEMORY_DIGEST_BACKUP (comma-separated, or "none") override the file.
 */
import fs from "node:fs";
import path from "node:path";
import { layaHome } from "./paths.js";
import { HOST_CLIS } from "./llm-extract.js";

export function digestSettingsFile(env = process.env) {
  return path.join(layaHome({ env }), "digest.json");
}

export function readDigestSettings(env = process.env) {
  try {
    const data = JSON.parse(fs.readFileSync(digestSettingsFile(env), "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

/** Merge `patch` into the file (undefined removes a key); other settings stay. */
export function writeDigestSettings(patch, env = process.env) {
  const file = digestSettingsFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ ...readDigestSettings(env), ...patch }, null, 2) + "\n", { mode: 0o600 });
  return file;
}

/** "<cli>[:<model>]" as { host, model }, or null. */
export function parseHostSpec(value) {
  const text = String(value ?? "").trim();
  // Split at the first colon only: model names may contain one.
  const colon = text.indexOf(":");
  const host = (colon < 0 ? text : text.slice(0, colon)).toLowerCase();
  const model = colon < 0 ? null : text.slice(colon + 1).trim() || null;
  if (!HOST_CLIS.includes(host) || (model && !/^[\p{L}\p{N}_./:@-]{1,120}$/u.test(model))) return null;
  return { host, model };
}

export const specText = ({ host, model }) => (model ? `${host}:${model}` : host);

/** { preference: "auto" | "off" | <cli>, model }, or null when the value means nothing. */
export function parseExtractorSpec(value) {
  const text = String(value ?? "").trim();
  if (/^(?:auto|off)$/iu.test(text)) return { preference: text.toLowerCase(), model: null };
  const spec = parseHostSpec(text);
  return spec ? { preference: spec.host, model: spec.model } : null;
}

/** The main model: { preference, model, value, source: "env" | "file" | "default" }. An unusable value counts as auto. */
export function readExtractorSetting(env = process.env) {
  const fromEnv = env.OBSIDIAN_MEMORY_DIGEST_EXTRACTOR?.trim();
  const fromFile = fromEnv ? null : readDigestSettings(env).extractor;
  const value = fromEnv || (typeof fromFile === "string" ? fromFile.trim() : "");
  const spec = parseExtractorSpec(value);
  if (!spec) return { preference: "auto", model: null, value: "auto", source: value ? (fromEnv ? "env" : "file") : "default" };
  return { ...spec, value: spec.model ? specText({ host: spec.preference, model: spec.model }) : spec.preference, source: fromEnv ? "env" : "file" };
}

/** { list: [{ host, model }], invalid: [text] } from an array or a comma-separated text; repeated entries once. */
export function parseBackupList(value) {
  const parts = (Array.isArray(value) ? value : String(value ?? "").split(",")).map((v) => String(v ?? "").trim()).filter(Boolean);
  if (parts.length === 1 && /^(?:none|off)$/iu.test(parts[0])) return { list: [], invalid: [] };
  const list = [];
  const invalid = [];
  for (const part of parts) {
    const spec = parseHostSpec(part);
    if (!spec) invalid.push(part);
    else if (!list.some((s) => specText(s) === specText(spec))) list.push(spec);
  }
  return { list, invalid };
}

/** The backups the user chose: { list, invalid, source: "env" | "file" | "default" }. */
export function readBackupSetting(env = process.env) {
  const fromEnv = env.OBSIDIAN_MEMORY_DIGEST_BACKUP?.trim();
  if (fromEnv) return { ...parseBackupList(fromEnv), source: "env" };
  const saved = readDigestSettings(env).backup;
  if (Array.isArray(saved) || typeof saved === "string") return { ...parseBackupList(saved), source: "file" };
  return { list: [], invalid: [], source: "default" };
}
