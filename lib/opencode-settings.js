/** Settings of the OpenCode adapter: <OpenCode config dir>/obsidian-memory.json, written by setup-opencode. */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const OPENCODE_PACKAGE_DIR = "obsidian-memory-plugin";
export const OPENCODE_LOADER = "obsidian-memory.js";

// OpenCode itself reads ~/.config/opencode on every platform; XDG_CONFIG_HOME moves it.
export function openCodeConfigDir({ env = process.env, home = homedir() } = {}) {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return join(xdg && isAbsolute(xdg) ? xdg : join(home, ".config"), "opencode");
}

export const settingsFile = (options) => join(openCodeConfigDir(options), "obsidian-memory.json");

/** { vaultPath, command, projectModels }. A project rule that cannot be read allows no model at all. */
export function parseSettings(value) {
  const out = { vaultPath: null, command: null, projectModels: {} };
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  if (typeof value.vaultPath === "string" && isAbsolute(value.vaultPath)) out.vaultPath = value.vaultPath;
  if (typeof value.command === "string" && value.command && !/[\u0000-\u001f\u007f`]/u.test(value.command)) out.command = value.command;
  if (value.projectModels && typeof value.projectModels === "object") {
    for (const [id, models] of Object.entries(value.projectModels)) {
      out.projectModels[id] = Array.isArray(models) ? models.filter((m) => typeof m === "string" && m.trim()).map((m) => m.trim()) : [];
    }
  }
  return out;
}

export function readSettings(options = {}) {
  let text;
  try { text = readFileSync(settingsFile(options), "utf8"); } catch { return parseSettings(null); }
  // A damaged file must not silently drop the project rules: the caller fails open to "no hint".
  return parseSettings(JSON.parse(text));
}
