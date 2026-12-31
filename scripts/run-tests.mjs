#!/usr/bin/env node
/**
 * `npm test`. The tests stay on the maintainer's machine (tests/ is git-ignored: they can quote real
 * prompts, project names and paths), so a public checkout, CI included, has none to run.
 */
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
if (!existsSync(fileURLToPath(new URL("../tests/setup-env.mjs", import.meta.url)))) {
  console.log("No tests in this checkout: they are kept on the maintainer's machine. Nothing was tested.");
  process.exit(0);
}
const extra = process.argv.slice(2);
const run = spawnSync(process.execPath, ["--import", "./tests/setup-env.mjs", "--test", ...extra, "tests/*.test.mjs"], { cwd: root, stdio: "inherit" });
if (run.error) console.error(run.error.message);
process.exit(run.status ?? 1);
