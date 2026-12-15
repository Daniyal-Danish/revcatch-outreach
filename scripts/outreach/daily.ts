/**
 * The daily outreach run. GitHub Actions starts it Mon–Thu at 7:45, 8:45, 9:45 and 10:45 am
 * (GitHub sometimes skips a scheduled run) and the PC backup (pc-run.mjs) at 8:30 am.
 * The first run that gets going sends; the others see that today is taken.
 *
 *   1. Skips weekends, Fridays, Ontario holidays and Dec 24 – Jan 1.
 *   2. Sends only between 7 and 11 am. The cloud's 11 am run instead checks that emails went
 *      out today and that leads aren't running out, and fails (GitHub emails you) if not.
 *   3. Takes the day on GitHub (data/ramp.json) before sending, so two runs never both send.
 *      A run that can't send at all (no connection, login refused, crash) gives the day back,
 *      so the next try, cloud or PC, can still send.
 *   4. Handles stop replies and bounces, then picks today's volume (decide()):
 *      10 -> 25 -> 35 -> 50 a day, moving up only after enough days at a level with low
 *      bounces / stop replies and no Gmail pushback, and moving down when those go bad.
 *   5. Sends, then tops up leads (find-leads.ts) when fewer than 3 days' worth are left.
 *
 *   npx tsx scripts/outreach/daily.ts            # real run
 *   npx tsx scripts/outreach/daily.ts --dry      # preview only
 *   npx tsx scripts/outreach/daily.ts --dry --force   # ignore day/time rules (testing)
 *   npx tsx scripts/outreach/daily.ts --check    # the 11 am check, now
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { arg, BLOCK_FILE, DATA_DIR, ERRORS_FILE, LEADS_FILE, loadEnv, readCsv, readSuppress, SENT_FILE, sentOn, ymd, type Lead } from "./lib";

const dry = arg("dry") === "true";
const force = arg("force") === "true";
const EARLIEST_HOUR = 7, LATEST_HOUR = 11;
const REPO = path.join(__dirname, "..", "..");
// "cloud" (GitHub Actions), "pc" (the PC backup's own clone, see pc-run.mjs) or "local" (your folder).
export const RUNNER = process.env.GITHUB_ACTIONS ? "cloud" : process.env.OUTREACH_RUNNER || "local";
// The cloud checkout and the PC backup's clone are throwaway copies of GitHub's, so they may be
// reset to match it. Your own folder never is.
const DISPOSABLE = RUNNER !== "local";

// ---------- adaptive volume ----------
// One Gmail mailbox tops out at 50/day; more than that needs more mailboxes.
export const LEVELS = [10, 25, 35, 50];
const MIN_DAYS = [4, 5, 5]; // sending days at a level before it can move up
const MIN_SAMPLE = 20; // emails at a level before its numbers mean anything
// Bounces above BAD step down first, so 7.5% only applies to the first step up (10 -> 25).
const GOOD = { bounce: 0.075, stop: 0.05 };
const BAD = { bounce: 0.05, stop: 0.08 };
export const RAMP_FILE = path.join(DATA_DIR, "ramp.json");

export type Ramp = {
  level: number; daysAtLevel: number; levelSince: string;
  lastRun?: string; // the day some run took (no other run sends that day)
  claim?: string; // which run took it
  planned?: number; // how many it meant to send (0 = rest day)
  failed?: { day: string; why: string }; // the last time a run gave the day back, and why
};
export type Health = { sample: number; bounce: number; stop: number; errors: number };

/** Pure decision: what to send today, and the new ramp state. */
export function decide(r: Ramp, h: Health, blocked: boolean, today: string): { ramp: Ramp; count: number; note: string } {
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const stats = `${h.sample} sent at this level, ${pct(h.bounce)} bounced, ${pct(h.stop)} stop replies, ${h.errors} Gmail pushbacks`;
  if (blocked) {
    const level = Math.max(0, r.level - 2);
    return { ramp: { level, daysAtLevel: 0, levelSince: today }, count: 0, note: `Gmail pushed back on the last batch: resting today, then ${LEVELS[level]}/day.` };
  }
  if (h.sample >= MIN_SAMPLE && (h.bounce > BAD.bounce || h.stop > BAD.stop) && r.level > 0) {
    const level = r.level - 1;
    return { ramp: { level, daysAtLevel: 0, levelSince: today }, count: LEVELS[level], note: `Stepping DOWN to ${LEVELS[level]}/day (${stats}).` };
  }
  const healthy = h.sample >= MIN_SAMPLE && h.bounce <= GOOD.bounce && h.stop <= GOOD.stop && h.errors === 0;
  if (r.level < LEVELS.length - 1 && r.daysAtLevel >= MIN_DAYS[r.level] && healthy) {
    const level = r.level + 1;
    return { ramp: { level, daysAtLevel: 0, levelSince: today }, count: LEVELS[level], note: `Stepping UP to ${LEVELS[level]}/day (${stats}).` };
  }
  const why =
    r.level === LEVELS.length - 1 ? "at the 50/day ceiling for one mailbox"
    : r.daysAtLevel < MIN_DAYS[r.level] ? `day ${r.daysAtLevel + 1} of at least ${MIN_DAYS[r.level]} at this level`
    : "waiting for healthier numbers";
  return { ramp: r, count: LEVELS[r.level], note: `Staying at ${LEVELS[r.level]}/day: ${why} (${stats}).` };
}

export function loadRamp(today: string): Ramp {
  try { return JSON.parse(fs.readFileSync(RAMP_FILE, "utf8")); } catch { return { level: 0, daysAtLevel: 0, levelSince: today }; }
}
const saveRamp = (r: Ramp) => fs.writeFileSync(RAMP_FILE, JSON.stringify(r, null, 2) + "\n");

/** Bounces, stop replies and Gmail pushbacks among emails sent since the current level began. */
function health(since: string): Health {
  const status = new Map((readCsv(LEADS_FILE) as Lead[]).map((l) => [l.email.toLowerCase(), l.status]));
  const sent = readCsv(SENT_FILE).filter((s) => ymd(new Date(s.sent_at)) >= since);
  const n = sent.length;
  const count = (st: string) => sent.filter((s) => status.get(s.email.toLowerCase()) === st).length;
  // Only Gmail pushback counts against moving up; a network blip says nothing about reputation.
  const errors = readCsv(ERRORS_FILE).filter((e) => e.kind === "pushback" && ymd(new Date(e.at)) >= since).length;
  return { sample: n, bounce: n ? count("bounced") / n : 0, stop: n ? count("unsubscribed") / n : 0, errors };
}

const nthMonday = (y: number, m: number, n: number) => {
  const d = new Date(y, m, 1);
  d.setDate(1 + ((8 - d.getDay()) % 7) + 7 * (n - 1));
  return ymd(d);
};

function badDay(d: Date): string | null {
  const day = d.getDay(), m = d.getMonth(), date = d.getDate(), y = d.getFullYear();
  if (day === 0 || day === 6) return "weekend";
  if (day === 5) return "Friday";
  if ((m === 11 && date >= 24) || (m === 0 && date === 1)) return "holiday season";
  const victoria = new Date(y, 4, 24); victoria.setDate(24 - ((victoria.getDay() + 6) % 7)); // Monday on/before May 24
  const holidays: Record<string, string> = {
    [`${y}-07-01`]: "Canada Day",
    [nthMonday(y, 1, 3)]: "Family Day",
    [ymd(victoria)]: "Victoria Day",
    [nthMonday(y, 7, 1)]: "Civic Holiday",
    [nthMonday(y, 8, 1)]: "Labour Day",
    [nthMonday(y, 9, 2)]: "Thanksgiving",
  };
  return holidays[ymd(d)] ?? null;
}

function available() {
  const sent = new Set(readCsv(SENT_FILE).map((s) => s.email.toLowerCase()));
  const sup = readSuppress();
  return (readCsv(LEADS_FILE) as Lead[]).filter(
    (l) => l.status === "new" && l.email && !sent.has(l.email.toLowerCase()) && !sup.has(l.email.toLowerCase()),
  ).length;
}

function run(script: string, args: string[]) {
  // Relative path + cwd: the project folder has spaces, which break shell-spawned commands.
  const r = spawnSync("npx", ["tsx", `scripts/outreach/${script}`, ...args], { stdio: "inherit", shell: true, cwd: REPO });
  return r.status ?? 1;
}

const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
const git = (...a: string[]) => spawnSync("git", a, { cwd: REPO, encoding: "utf8", env: gitEnv, timeout: 120_000 });
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const firstLine = (s: string | null | undefined) => (s ?? "").trim().split("\n")[0] || "no details";
const alert = (msg: string) => (RUNNER === "cloud" ? `::error title=Outreach needs attention::${msg}` : `ALERT: ${msg}`);

/**
 * Take today on GitHub before sending anything, so the cloud and the PC never both send.
 * Returns the ramp state to use, or null if another run already has today or GitHub can't be
 * reached (then nothing is sent: safer than maybe emailing people twice).
 */
export function claimToday(today: string): Ramp | null {
  if (RUNNER === "local" && git("rev-parse", "--abbrev-ref", "HEAD").stdout.trim() !== "main") {
    console.log("Skipping: this folder isn't on the main branch.");
    return null;
  }
  const id = `${RUNNER} ${new Date().toISOString()}`;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const r = loadRamp(today);
    if (r.lastRun === today && !force) { console.log(`Skipping: today is already taken (${r.claim ?? "an earlier run"}).`); return null; }
    const mine: Ramp = { ...r, lastRun: today, claim: id };
    saveRamp(mine);
    git("add", RAMP_FILE);
    const commit = git("commit", "-q", "-m", `Outreach: ${RUNNER} run takes ${today}`);
    const push = commit.status === 0 ? git("push", "-q", "origin", "HEAD:main") : commit;
    if (push.status === 0) return mine;
    console.log(`Couldn't record today's run on GitHub (try ${attempt}): ${firstLine(push.stderr || push.stdout)}`);
    if (!DISPOSABLE) {
      if (commit.status === 0) git("reset", "-q", "HEAD~1");
      git("checkout", "--", RAMP_FILE);
      return null;
    }
    // Usually another run pushed first: take GitHub's copy and look again.
    if (commit.status === 0) git("reset", "-q", "--hard", "HEAD~1");
    if (git("fetch", "-q", "origin", "main").status === 0) git("reset", "-q", "--hard", "origin/main");
    sleepSync(5_000 * attempt);
  }
  console.log("Skipping: couldn't record today's run on GitHub, so not sending (avoids double emails).");
  return null;
}

/** Give today back (nothing was sent) so the next try, cloud or PC, can still send. */
function releaseToday(before: Ramp, today: string, why: string) {
  const r = loadRamp(today);
  saveRamp({ ...r, lastRun: before.lastRun, claim: undefined, planned: undefined, failed: { day: today, why } });
  // Upload everything now (stop replies found this morning too), so the run that sends next has it all.
  git("add", path.relative(REPO, DATA_DIR));
  if (git("commit", "-q", "-m", `Outreach: ${RUNNER} run gives ${today} back (${why})`).status === 0) git("push", "-q", "origin", "HEAD:main");
  console.log(`Gave today back (${why}): the next try, cloud or PC, can still send before ${LATEST_HOUR} am.`);
}

/** The 11 am check: did emails go out today, and are there leads for the next days? */
function watchdog(today: string) {
  const r = loadRamp(today);
  const n = sentOn(today), left = available(), perDay = LEVELS[r.level] ?? LEVELS[0];
  const problems: string[] = [];
  if (n === 0) {
    problems.push(
      r.lastRun === today && r.planned === 0
        ? "No emails today: Gmail pushed back on the last batch, so today was a rest day and the volume was lowered. Nothing to do unless it keeps happening."
        : r.failed?.day === today
          ? `No emails went out today: the runs couldn't send (last reason: ${r.failed.why}). Ask Claude to look at the log.`
          : r.lastRun === today
            ? "No emails went out today: a run started but didn't send anything. Ask Claude to look at the log."
            : "No emails went out today: GitHub didn't start any of the morning runs and the PC backup didn't send (PC off, signed out, or asleep on battery?).",
    );
  }
  if (left < perDay * 2) problems.push(`Only ${left} unsent leads left at ${perDay}/day: ask Claude to find more, or sending will stop.`);
  if (!problems.length) return console.log(`11 am check: ${n} emails went out today, ${left} unsent leads left. All good.`);
  for (const p of problems) console.log(alert(p));
  process.exitCode = 1;
}

const WHY: Record<number, string> = { 1: "something unexpected went wrong", 2: "couldn't reach Gmail", 4: "Gmail refused the login" };

function topUp(target: number, minutes: number) {
  console.log(`${available()} unsent leads left: looking for up to ${target} more (max ${minutes} min)...`);
  run("find-leads.ts", ["--no-osm", "--target", String(target), "--max-minutes", String(minutes)]);
  console.log(`${available()} unsent leads now.`);
}

function sendToday(before: Ramp, start: Ramp, today: string) {
  // Stop replies and bounces first, so today's decision uses fresh numbers. Never blocks sending.
  if (!dry) run("check-replies.ts", []);
  const blocked = fs.existsSync(BLOCK_FILE);
  const { ramp, count, note } = decide(start, health(start.levelSince), blocked, today);
  console.log(note);
  const state: Ramp = { ...ramp, lastRun: today, claim: start.claim, planned: count };
  if (!dry) {
    if (blocked) fs.renameSync(BLOCK_FILE, BLOCK_FILE.replace(".txt", `-${today}.txt`));
    saveRamp(state);
  }
  if (!count) return;
  // Not enough leads for today: look for more first (but never for long).
  if (!dry && available() < count) topUp(count * 3, 15);

  const code = run("send.ts", [...(dry ? [] : ["--send", "--no-replies"]), "--limit", String(count)]);
  if (dry) { process.exitCode = code; return; }
  const n = sentOn(today);
  if (code === 0 && n > 0) saveRamp({ ...state, daysAtLevel: state.daysAtLevel + 1 });
  if (code === 3) console.log("Gmail pushed back: tomorrow is a rest day, then a lower volume.");
  if (code === 4) {
    console.log(alert(
      "Gmail refused the login. If you changed your Google password or turned off 2-Step Verification, the App Password " +
      "stopped working: make a new one at myaccount.google.com/apppasswords and put it in GitHub (Settings > Secrets > " +
      "Actions > OUTREACH_SMTP_PASS) and in .env. If only the cloud gets this, Google may be blocking GitHub's servers; the PC backup still tries.",
    ));
    if (RUNNER === "cloud") process.exitCode = 1;
  }
  if (code === 1) process.exitCode = 1;
  // Nothing went out and it wasn't Gmail pushing back: let the next try send today.
  if (n === 0 && code !== 0 && code !== 3) return releaseToday(before, today, WHY[code] ?? `send.ts exited with code ${code}`);
  // Find leads for the coming days now, after sending, so it never delays today's emails.
  if (available() < count * 3) topUp(60, 20);
}

function main() {
  const now = new Date();
  console.log(`Daily outreach ${now.toLocaleString()} [${RUNNER}]${dry ? " (dry run)" : ""}`);
  loadEnv();
  const REQUIRED = ["OUTREACH_SMTP_HOST", "OUTREACH_SMTP_PORT", "OUTREACH_SMTP_USER", "OUTREACH_SMTP_PASS",
    "OUTREACH_FROM_NAME", "OUTREACH_MAILING_ADDRESS", "OUTREACH_BOOKING_LINK"];
  const missing = REQUIRED.filter((k) => !process.env[k]?.trim());
  if (missing.length) {
    console.log(alert(`Not sending: these settings are missing or empty (GitHub: Settings > Secrets > Actions): ${missing.join(", ")}`));
    process.exitCode = 1;
    return;
  }
  const today = ymd(now);
  if (arg("check") === "true") return watchdog(today);
  if (!force) {
    const bad = badDay(now);
    if (bad) return console.log(`Skipping: ${bad}.`);
    if (now.getHours() < EARLIEST_HOUR) return console.log(`Skipping: before ${EARLIEST_HOUR} am (a later run will send).`);
    if (now.getHours() >= LATEST_HOUR) {
      if (now.getHours() === LATEST_HOUR && RUNNER === "cloud") return watchdog(today);
      return console.log(`Skipping: it's after ${LATEST_HOUR} am, too late to send today.`);
    }
  }

  const before = loadRamp(today);
  if (!force && before.lastRun === today) return console.log("Skipping: already ran today.");
  const start = dry ? before : claimToday(today);
  if (!start) return;
  try {
    sendToday(before, start, today);
  } catch (e) {
    if (!dry && sentOn(today) === 0) releaseToday(before, today, "the run crashed");
    throw e;
  }
}

if (require.main === module) main();
