import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { validateVaultPath } from "../lib/managed-block.js";
import { binDir, linkCommand } from "../lib/cli-link.js";
import { openCodeConfigDir, OPENCODE_LOADER, OPENCODE_PACKAGE_DIR, parseSettings, settingsFile } from "../lib/opencode-settings.js";
import { stateFile } from "../lib/memory-router/paths.js";

const PACKAGE_ROOT = fileURLToPath(new URL("../", import.meta.url));
// What the adapter needs at run time (no tests, no other host's manifests).
const PACKAGE_PARTS = ["package.json", "lib", "scripts", "skills", "opencode"];
const MARKER = "// obsidian-memory-plugin: written by setup-opencode";

const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };

/** The file OpenCode loads. The package is imported lazily so a missing copy cannot stop OpenCode from starting. */
export function loaderSource({ node, stateDir }) {
  return `${MARKER}
const node = ${JSON.stringify(node)};
const stateDir = ${JSON.stringify(stateDir)};
export default {
  id: "obsidian-memory",
  setup: async (ctx) => {
    try {
      const { existsSync } = await import("node:fs");
      const root = new URL("../${OPENCODE_PACKAGE_DIR}/", import.meta.url);
      const { createPlugin } = await import(new URL("opencode/plugin.js", root).href);
      const script = decodeURIComponent(new URL("scripts/opencode-hook.mjs", root).pathname).replace(/^\\/([A-Za-z]:)/, "$1");
      return await createPlugin({ node: existsSync(node) ? node : "node", script, stateDir }).setup(ctx);
    } catch {}
  }
};
`;
}

const isOurLoader = (file) => { try { return readFileSync(file, "utf8").startsWith(MARKER); } catch { return false; } };
const isOurPackage = (dir) => readJson(join(dir, "package.json"))?.name === "obsidian-memory-plugin";

/** Copy the package next to the plugins folder; an earlier copy of ours is swapped out, anything else is refused. */
export function installPackage(configDir, source = PACKAGE_ROOT) {
  const target = join(configDir, OPENCODE_PACKAGE_DIR);
  if (existsSync(target) && (lstatSync(target).isSymbolicLink() || !isOurPackage(target))) throw new TypeError(`${target} exists and is not this plugin's copy; left unchanged`);
  const next = `${target}.new-${process.pid}`, old = `${target}.old-${process.pid}`;
  mkdirSync(next, { recursive: true });
  try {
    for (const part of PACKAGE_PARTS) cpSync(join(source, part), join(next, part), { recursive: true, filter: (f) => !/(?:__pycache__|\.pyc$|\.DS_Store$)/u.test(f) });
    if (existsSync(target)) renameSync(target, old);
    renameSync(next, target);
  } catch (error) {
    if (!existsSync(target) && existsSync(old)) renameSync(old, target);
    throw error;
  } finally {
    rmSync(next, { recursive: true, force: true });
    if (existsSync(target)) rmSync(old, { recursive: true, force: true });
  }
  return target;
}

function parseArgs(args) {
  const options = { confirm: false, dryRun: false, uninstall: false, projectModels: {} };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--vault" || arg === "--project-models") {
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new TypeError(`${arg} requires a value`);
      if (arg === "--vault") { options.vaultPath = value; continue; }
      const m = /^([^=]+)=(.*)$/u.exec(value);
      if (!m) throw new TypeError("--project-models needs <projectId>=<model,model,...>");
      options.projectModels[m[1].trim()] = m[2].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg === "--yes") options.confirm = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--uninstall") options.uninstall = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new TypeError(`Unknown option: ${arg}`);
  }
  return options;
}

const HELP = `Usage: node scripts/setup-opencode.mjs [--vault <absolute-path>] [--project-models <projectId>=<model,...>]
                                       [--yes] [--dry-run] [--uninstall]

Adds long-term memory to OpenCode 2 for this user (lookup and save hints each turn, automatic capture of finished
sessions as on the other hosts): a copy of this package in
~/.config/opencode/${OPENCODE_PACKAGE_DIR}, a small loader in ~/.config/opencode/plugins/${OPENCODE_LOADER}
and the settings in ~/.config/opencode/obsidian-memory.json. OBSIDIAN_MEMORY_AUTO_CAPTURE=off turns the capture off.

--project-models limits a project's notes to models whose name starts with one of the given words
(repeatable, kept on later runs), e.g. --project-models internal-1a2b3c4d=deepseek,qwen
Set OBSIDIAN_MEMORY_HINTS=off for a single OpenCode process that should get no hints
and leave no memory.
`;

export async function runSetup(args, { input = process.stdin, output = process.stdout, env = process.env, source = PACKAGE_ROOT } = {}) {
  const options = parseArgs(args);
  if (options.help) { output.write(HELP); return; }
  const configDir = openCodeConfigDir({ env });
  const loader = join(configDir, "plugins", OPENCODE_LOADER);
  const packageDir = join(configDir, OPENCODE_PACKAGE_DIR);
  const settingsPath = settingsFile({ env });
  if (existsSync(loader) && !isOurLoader(loader)) throw new TypeError(`${loader} exists and is not this plugin's; left unchanged`);
  if (options.confirm && !options.vaultPath && !options.uninstall) throw new TypeError("--yes requires an explicit --vault path");
  const prompt = createInterface({ input, output });
  try {
    const confirmed = async (question) => options.confirm || /^(y|yes)$/iu.test((await prompt.question(question)).trim());
    if (options.uninstall) {
      if (options.dryRun) { output.write(`Would remove ${loader} and ${packageDir}\n`); return; }
      if (!(await confirmed("Remove Obsidian Memory from OpenCode? [y/N] "))) { output.write("No files changed.\n"); return; }
      rmSync(loader, { force: true });
      if (isOurPackage(packageDir) && !lstatSync(packageDir).isSymbolicLink()) rmSync(packageDir, { recursive: true, force: true });
      output.write(`Removed Obsidian Memory from OpenCode (settings kept in ${settingsPath}). Restart OpenCode.\n`);
      return;
    }
    const vaultPath = validateVaultPath(options.vaultPath ?? env.OBSIDIAN_MEMORY_VAULT ?? await prompt.question("Obsidian Vault absolute path: "));
    // Unreadable settings may hold project rules: stop instead of replacing them.
    const previous = existsSync(settingsPath) ? parseSettings(JSON.parse(readFileSync(settingsPath, "utf8"))) : parseSettings(null);
    const settings = { vaultPath, command: "omem", projectModels: { ...previous.projectModels, ...options.projectModels } };
    if (options.dryRun) { output.write(`${loader}\n${packageDir}\n${settingsPath}\n${JSON.stringify(settings, null, 2)}\n`); return; }
    if (!(await confirmed("Turn on memory hints and automatic capture for every OpenCode session of this user? [y/N] "))) { output.write("No files changed.\n"); return; }
    mkdirSync(dirname(loader), { recursive: true });
    installPackage(configDir, source);
    // The hint names a command. Keep an `omem` that works (another host's setup linked it); else link this copy's.
    const omem = join(binDir({ env }), process.platform === "win32" ? "omem.cmd" : "omem");
    if (!existsSync(omem)) {
      const link = linkCommand("omem", join(packageDir, "scripts", "omem.mjs"), { env });
      output.write(link.ok ? `Linked the 'omem' command at ${link.path}.\n` : `Could not link the 'omem' command: ${link.reason}.\n`);
    }
    if (existsSync(omem) && !/\s/u.test(omem)) settings.command = omem;
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
    writeFileSync(loader, loaderSource({ node: process.execPath, stateDir: stateFile("opencode-hints", { env }) }));
    output.write(`Configured Obsidian Memory for OpenCode in ${configDir}. Restart OpenCode (and apps that run it) to load it.\n`);
  } finally {
    prompt.close();
  }
}

const isEntrypoint = process.argv[1] && (() => {
  try { return realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url); } catch { return false; }
})();
if (isEntrypoint) {
  runSetup(process.argv.slice(2)).catch((error) => {
    console.error(`OpenCode setup failed: ${error.message}`);
    process.exitCode = 1;
  });
}
