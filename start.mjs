// One-command start for running the paper bot on your own computer: `npm start`.
// Simulated money only. It works the same on Mac and Windows:
//   - checks that Node is new enough,
//   - reads optional Alpaca PRACTICE keys from alpaca-keys.txt (left blank = no copy to Alpaca),
//   - turns on 1-minute checks unless BAR_MINUTES is already set,
//   - starts the bot and the private dashboard at http://localhost:8080.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 6)) {
  console.error(`This bot needs Node 22.6 or newer. You have ${process.versions.node}.`);
  console.error("Install the LTS version from https://nodejs.org, close this window, open a new one and try again.");
  process.exit(1);
}

const env = { ...process.env };
const keysFile = join(here, "alpaca-keys.txt");
if (existsSync(keysFile)) {
  for (const line of readFileSync(keysFile, "utf8").split(/\r?\n/)) {
    const m = /^\s*(ALPACA_PAPER_KEY_ID|ALPACA_PAPER_SECRET_KEY)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && m[2] && !env[m[1]]) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
if (!env.BAR_MINUTES) env.BAR_MINUTES = "1";

const needsFlag = !process.features?.typescript;
const args = [...(needsFlag ? ["--experimental-strip-types"] : []), "--disable-warning=ExperimentalWarning", join(here, "src", "server.ts")];
const child = spawn(process.execPath, args, { cwd: here, env, stdio: "inherit" });
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
child.on("exit", (code) => process.exit(code ?? 0));
