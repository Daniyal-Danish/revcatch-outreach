/**
 * The daily outreach run, started by Windows Task Scheduler (run-send.cmd) Mon–Thu at 7:45 am.
 *
 *   1. Skips weekends, Fridays, Ontario holidays and Dec 22 – Jan 2.
 *   2. Skips if it starts after 11 am (PC was off/asleep), so emails never land at a bad time.
 *   3. Adapts volume (see decide()): 10 -> 25 -> 35 -> 50 a day, moving up only after
 *      enough days at a level with low bounces / stop replies and no Gmail errors,
 *      and moving down when those go bad. State lives in data/ramp.json.
 *   4. Tops up leads (find-leads.ts) when fewer than 3 days' worth are left.
 *   5. Runs send.ts, which first handles stop replies and bounces.
 *
 *   npx tsx scripts/outreach/daily.ts            # real run
 *   npx tsx scripts/outreach/daily.ts --dry      # preview only
 *   npx tsx scripts/outreach/daily.ts --dry --force   # ignore day/time rules (testing)
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { arg, DATA_DIR, LEADS_FILE, loadEnv, readCsv, readSuppress, SENT_FILE, type Lead } from "./lib";

const dry = arg("dry") === "true";
const force = arg("force") === "true";
const EARLIEST_HOUR = 7, LATEST_HOUR = 11;

// ---------- adaptive volume ----------
// One Gmail mailbox tops out at 50/day; more than that needs more mailboxes.
export const LEVELS = [10, 25, 35, 50];
const MIN_DAYS = [4, 5, 5]; // sending days at a level before it can move up
const MIN_SAMPLE = 20; // emails at a level before its numbers mean anything
const GOOD = { bounce: 0.03, stop: 0.05 };
const BAD = { bounce: 0.05, stop: 0.08 };
const RAMP_FILE = path.join(DATA_DIR, "ramp.json");
export const BLOCK_FILE = path.join(DATA_DIR, "gmail-blocked.txt");

export type Ramp = { level: number; daysAtLevel: number; levelSince: string; lastRun?: string };
export type Health = { sample: number; bounce: number; stop: number; errors: number };

/** Pure decision: what to send today, and the new ramp state. */
export function decide(r: Ramp, h: Health, blocked: boolean, today: string): { ramp: Ramp; count: number; note: string } {
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const stats = `${h.sample} sent at this level, ${pct(h.bounce)} bounced, ${pct(h.stop)} stop replies, ${h.errors} send errors`;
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

function loadRamp(today: string): Ramp {
  try { return JSON.parse(fs.readFileSync(RAMP_FILE, "utf8")); } catch { return { level: 0, daysAtLevel: 0, levelSince: today }; }
}

/** Bounces, stop replies and send errors among emails sent since the current level began. */
function health(since: string): Health {
  const status = new Map((readCsv(LEADS_FILE) as Lead[]).map((l) => [l.email.toLowerCase(), l.status]));
  const sent = readCsv(SENT_FILE).filter((s) => ymd(new Date(s.sent_at)) >= since);
  const n = sent.length;
  const count = (st: string) => sent.filter((s) => status.get(s.email.toLowerCase()) === st).length;
  const errFile = path.join(DATA_DIR, "send-errors.csv");
  const errLines = fs.existsSync(errFile) ? fs.readFileSync(errFile, "utf8").split("\n") : [];
  const errors = errLines.filter((l) => l.trim() && ymd(new Date(l.split(",")[0])) >= since).length;
  return { sample: n, bounce: n ? count("bounced") / n : 0, stop: n ? count("unsubscribed") / n : 0, errors };
}

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const nthMonday = (y: number, m: number, n: number) => {
  const d = new Date(y, m, 1);
  d.setDate(1 + ((8 - d.getDay()) % 7) + 7 * (n - 1));
  return ymd(d);
};

function badDay(d: Date): string | null {
  const day = d.getDay(), m = d.getMonth(), date = d.getDate(), y = d.getFullYear();
  if (day === 0 || day === 6) return "weekend";
  if (day === 5) return "Friday";
  if ((m === 11 && date >= 22) || (m === 0 && date <= 2)) return "holiday season";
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
  const r = spawnSync("npx", ["tsx", `scripts/outreach/${script}`, ...args], {
    stdio: "inherit", shell: true, cwd: path.join(__dirname, "..", ".."),
  });
  return r.status ?? 1;
}

/** Write lastRun=today to ramp.json and push it. Returns false if it couldn't be pushed. */
function claimToday(r: Ramp, today: string): boolean {
  fs.writeFileSync(RAMP_FILE, JSON.stringify({ ...r, lastRun: today }, null, 2));
  const repo = path.join(__dirname, "..", "..");
  const git = (...a: string[]) => spawnSync("git", a, { cwd: repo, encoding: "utf8" });
  git("add", RAMP_FILE);
  git("commit", "-q", "-m", `Outreach: claim ${today} run`);
  // A failed push means another run (cloud or PC) pushed first: play safe and don't send.
  return git("push", "-q").status === 0;
}

function main() {
  const now = new Date();
  console.log(`Daily outreach ${now.toLocaleString()}${dry ? " (dry run)" : ""}`);
  loadEnv();
  const REQUIRED = ["OUTREACH_SMTP_HOST", "OUTREACH_SMTP_PORT", "OUTREACH_SMTP_USER", "OUTREACH_SMTP_PASS",
    "OUTREACH_FROM_NAME", "OUTREACH_MAILING_ADDRESS", "OUTREACH_BOOKING_LINK"];
  const missing = REQUIRED.filter((k) => !process.env[k]?.trim());
  if (missing.length) {
    console.log(`Stopping: these settings are missing or empty (GitHub: Settings > Secrets > Actions): ${missing.join(", ")}`);
    process.exitCode = 1;
    return;
  }
  if (!force) {
    const bad = badDay(now);
    if (bad) return console.log(`Skipping: ${bad}.`);
    if (now.getHours() < EARLIEST_HOUR) return console.log(`Skipping: before ${EARLIEST_HOUR} am (the other scheduled run will send).`);
    if (now.getHours() >= LATEST_HOUR) return console.log(`Skipping: it's after ${LATEST_HOUR} am, too late to send today.`);
  }

  const today = ymd(now);
  const before = loadRamp(today);
  // The cloud fires twice a day (UTC vs daylight saving) and the PC is a backup: only the first one sends.
  if (!force && before.lastRun === today) return console.log("Skipping: already ran today.");
  // Claim today on GitHub *before* sending, so the backup sees it even while a long batch is still going.
  if (!dry && !claimToday(before, today)) return console.log("Skipping: couldn't record today's run on GitHub, so not sending (avoids double emails).");
  // Handle stop replies and bounces first, so today's decision uses fresh numbers.
  if (!dry) run("check-replies.ts", []);
  const blocked = fs.existsSync(BLOCK_FILE);
  const { ramp, count, note } = decide(before, health(before.levelSince), blocked, today);
  console.log(note);
  if (!dry) {
    if (blocked) fs.renameSync(BLOCK_FILE, BLOCK_FILE.replace(".txt", `-${today}.txt`));
    fs.writeFileSync(RAMP_FILE, JSON.stringify({ ...ramp, lastRun: today }, null, 2));
  }
  if (!count) return;

  if (available() < count * 3) {
    console.log(`Only ${available()} unsent leads left: finding more...`);
    run("find-leads.ts", ["--no-osm", "--target", "60"]);
    console.log(`${available()} unsent leads now.`);
  }

  const code = run("send.ts", [...(dry ? [] : ["--send"]), "--limit", String(count)]);
  if (!dry && code === 0) fs.writeFileSync(RAMP_FILE, JSON.stringify({ ...ramp, lastRun: today, daysAtLevel: ramp.daysAtLevel + 1 }, null, 2));
  process.exitCode = code;
}

if (require.main === module) main();
