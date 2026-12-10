// PC backup for the daily outreach. Windows Task Scheduler ("RevCatch Daily Outreach",
// Mon–Thu 8:30 am) runs run-send.cmd, which runs this. It works in its own copy of the repo
// (outreach-cloud\.runner), never in the folder you edit, and:
//   1. keeps the PC awake while it runs (after a wake timer, Windows sleeps again in ~2 min),
//   2. waits up to 10 min for the internet (Wi-Fi can take a while after waking),
//   3. uploads anything an earlier PC run couldn't, then matches GitHub's copy exactly,
//   4. reinstalls packages if package-lock.json changed,
//   5. runs daily.ts, which sends only if the cloud hasn't already sent today,
//   6. uploads the results, retrying for several minutes.
// Log: scripts/outreach/data/send-log-pc.txt (also on GitHub).
//
// One-time setup, from the outreach-cloud folder:
//   git clone <this repo's GitHub URL> .runner
//   cd .runner && npm ci && type nul > .outreach-runner
// then point the scheduled task at .runner\scripts\outreach\run-send.cmd.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const LOG = path.join(REPO, "scripts", "outreach", "data", "send-log-pc.txt");
const RUN_LOG = path.join(REPO, ".pc-run.log"); // this run's output until it's added to LOG
const MARKER = path.join(REPO, ".outreach-runner");
// Your .env is in the folder above this clone (outreach-cloud\.env); no copy is kept here.
const ENV_FILE = [path.resolve(REPO, "..", ".env"), path.join(REPO, ".env")].find((p) => fs.existsSync(p));
const env = {
  ...process.env, OUTREACH_RUNNER: "pc", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never",
  ...(ENV_FILE ? { OUTREACH_ENV_FILE: ENV_FILE } : {}),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (...a) =>
  spawnSync("git", ["-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=30", ...a],
    { cwd: REPO, encoding: "utf8", env, timeout: 180_000, windowsHide: true });
const ok = (r) => r.status === 0;
const ahead = () => git("rev-list", "--count", "origin/main..HEAD").stdout.trim() !== "0";
function log(s) {
  fs.appendFileSync(RUN_LOG, s + "\n");
  console.log(s);
}

/** Ask Windows not to sleep while this process runs (ES_CONTINUOUS | ES_SYSTEM_REQUIRED). */
function keepAwake() {
  if (process.platform !== "win32") return null;
  const ps =
    "$k = Add-Type -PassThru -Name Awake -Namespace RevCatch -MemberDefinition " +
    "'[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);'; " +
    `[void]$k::SetThreadExecutionState(2147483649); Wait-Process -Id ${process.pid} -ErrorAction SilentlyContinue`;
  try {
    return spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps],
      { stdio: "ignore", windowsHide: true });
  } catch {
    return null;
  }
}

async function waitForGitHub() {
  for (let i = 0; i < 20; i++) {
    if (ok(git("fetch", "-q", "origin", "main"))) return true;
    if (i === 0) log("Waiting for the internet...");
    await sleep(30_000);
  }
  return false;
}

/** Push local commits, rebasing on GitHub's copy if needed. "pushed" | "parked" | "failed". */
async function pushWithRetry() {
  for (let i = 1; i <= 6; i++) {
    if (ok(git("push", "-q", "origin", "HEAD:main"))) return "pushed";
    await sleep(20_000 * i);
    if (!ok(git("fetch", "-q", "origin", "main"))) continue; // offline: wait and retry
    if (!ok(git("rebase", "-q", "origin/main"))) { git("rebase", "--abort"); break; }
  }
  // Couldn't combine with GitHub's copy: park it on its own branch so no send history is lost.
  const branch = `outreach-pc-rescue-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}`;
  if (ok(git("push", "-q", "origin", `HEAD:refs/heads/${branch}`))) {
    log(`Couldn't combine this PC's data with GitHub's: saved it on branch ${branch} (ask Claude to merge it).`);
    return "parked";
  }
  log("Couldn't upload to GitHub; will try again next run.");
  return "failed";
}

/** Data an earlier PC run couldn't upload (e.g. the internet dropped at the end) goes up first. */
async function uploadLeftovers() {
  for (const d of ["rebase-merge", "rebase-apply"]) if (fs.existsSync(path.join(REPO, ".git", d))) git("rebase", "--abort");
  git("add", "scripts/outreach/data");
  git("commit", "-q", "-m", "Outreach data (PC, saved late)");
  if (!ahead()) return true;
  log("Uploading data an earlier PC run couldn't...");
  return (await pushWithRetry()) !== "failed";
}

function install() {
  const hashFile = path.join(REPO, "node_modules", ".pc-run-lock-hash");
  const hash = crypto.createHash("sha256").update(fs.readFileSync(path.join(REPO, "package-lock.json"))).digest("hex");
  if (fs.existsSync(hashFile) && fs.readFileSync(hashFile, "utf8") === hash) return true;
  log("Packages changed: running npm ci...");
  const r = spawnSync("npm ci --no-audit --no-fund", { cwd: REPO, shell: true, encoding: "utf8", env, timeout: 600_000, windowsHide: true });
  if (r.status !== 0) { log((r.stderr || r.stdout || "").trim().split("\n").slice(-3).join("\n")); return false; }
  fs.writeFileSync(hashFile, hash);
  return true;
}

function runDaily(args) {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "node_modules", "tsx", "package.json"), "utf8"));
  const cli = path.join(REPO, "node_modules", "tsx", typeof pkg.bin === "string" ? pkg.bin : pkg.bin.tsx);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, "scripts/outreach/daily.ts", ...args], { cwd: REPO, env, windowsHide: true });
    const tee = (d, out) => { out.write(d); fs.appendFileSync(RUN_LOG, d); };
    child.stdout.on("data", (d) => tee(d, process.stdout));
    child.stderr.on("data", (d) => tee(d, process.stderr));
    child.on("error", (e) => { log(String(e)); resolve(1); });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

/** Add this run's output to the log and upload it with the data. */
async function saveAll() {
  try {
    if (fs.existsSync(RUN_LOG)) {
      fs.appendFileSync(LOG, fs.readFileSync(RUN_LOG, "utf8"));
      fs.rmSync(RUN_LOG);
    }
  } catch {}
  git("add", "scripts/outreach/data");
  git("commit", "-q", "-m", `Outreach data (PC run) ${new Date().toLocaleString()}`);
  if (ahead()) await pushWithRetry();
}

async function main() {
  if (!fs.existsSync(MARKER)) {
    console.log(`${REPO} isn't the PC backup's own copy (no .outreach-runner file), so it won't be reset or run. See pc-run.mjs.`);
    process.exitCode = 1;
    return;
  }
  const awake = keepAwake();
  try {
    log(`\n===== ${new Date().toString()} (PC) =====`);
    if (!(await waitForGitHub())) return log("No internet or GitHub for 10 minutes: not running (the cloud runs too).");
    if (!(await uploadLeftovers())) return log("Not running today: data from an earlier PC run still has to be uploaded first.");
    git("reset", "-q", "--hard", "origin/main");
    git("clean", "-q", "-fd", "--", "scripts");
    if (!install()) return log("Couldn't install packages (npm ci failed): not running today.");
    if (!ENV_FILE) log(`Warning: no .env found next to ${REPO}.`);
    const code = await runDaily(process.argv.slice(2));
    if (code !== 0) log(`(daily.ts exited with code ${code})`);
  } catch (e) {
    log(`PC run error: ${e?.stack ?? e}`);
  } finally {
    await saveAll();
    awake?.kill();
  }
}

main();
