/**
 * What this user wants kept in long-term memory, in one text of their own. The shared rules (MEMORY_RULES)
 * are the same for everybody; a user who wants less, or something else, says so here and the digest's
 * screening pass follows it. Without the file nothing changes. It lives in the Vault, 00-System/capture.yaml,
 * so every host reads it and it travels with the Vault. Written by `omem capture-rule`; also editable by hand:
 *
 *   rule: "Keep how I want work done. Do not keep what a product is like now."
 *
 * It only screens what the digest found by itself: an explicit "remember this" is never screened.
 */

import fs from "node:fs";
import path from "node:path";
import { containsSensitiveContent } from "./fast-path.js";
import { scalar } from "./habits.js";

export const CAPTURE_RULE_REL = "00-System/capture.yaml";
export const MAX_CAPTURE_RULE = 1500;
const MAX_FILE = 64 * 1024;

/** The rule as one line, or null when it is empty, too long or holds a credential. */
export function normalizeCaptureRule(value) {
  const text = typeof value === "string" ? value.replace(/[\s\u0000-\u001f\u007f\u2028\u2029]+/gu, " ").trim() : "";
  return text && text.length <= MAX_CAPTURE_RULE && !containsSensitiveContent(text) ? text : null;
}

export function parseCaptureRule(text) {
  const m = /^rule:[ \t]*(.*)$/mu.exec(String(text ?? "").replace(/\r\n?/gu, "\n"));
  return m ? normalizeCaptureRule(scalar(m[1])) : null;
}

/** The Vault's rule; null when there is none or the file cannot be read. */
export function readCaptureRule(vaultPath) {
  try {
    if (typeof vaultPath !== "string" || !vaultPath) return null;
    const file = path.join(vaultPath, CAPTURE_RULE_REL);
    const stat = fs.lstatSync(file);
    return stat.isFile() && stat.size <= MAX_FILE ? parseCaptureRule(fs.readFileSync(file, "utf8")) : null;
  } catch { return null; }
}

/** The file to write, after checking that this is a memory Vault and nothing odd is in its place. */
function target(vaultPath) {
  const root = fs.realpathSync(vaultPath);
  const dir = path.join(root, "00-System");
  if (!fs.existsSync(path.join(root, "AGENTS.md")) || !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Not an initialized memory Vault: ${vaultPath}`);
  const file = path.join(root, CAPTURE_RULE_REL);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`${CAPTURE_RULE_REL} is not a regular file; left as it is.`);
  return { file, exists: Boolean(stat) };
}

/** Record the rule. Returns { file, rule, previous }. */
export function writeCaptureRule(vaultPath, value) {
  const rule = normalizeCaptureRule(value);
  if (!rule) throw new Error(`The rule must be 1 to ${MAX_CAPTURE_RULE} characters and hold no credentials.`);
  const { file } = target(vaultPath);
  const previous = readCaptureRule(vaultPath);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `# What this user wants kept in long-term memory (\`omem capture-rule\`).\nrule: ${JSON.stringify(rule)}\n`, { flag: "wx" });
  fs.renameSync(tmp, file);
  return { file, rule, previous };
}

/** Back to the shared rules only. Returns the removed rule; null when there was none. */
export function clearCaptureRule(vaultPath) {
  const { file, exists } = target(vaultPath);
  if (!exists) return null;
  const previous = readCaptureRule(vaultPath);
  fs.rmSync(file);
  return previous ?? "";
}
