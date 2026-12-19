// Picks which mailboxes this GitHub run should start (the workflow's gate job). Plain Node, no
// packages, so it answers in seconds: most hourly tries start nothing.
//
// A mailbox runs when it is set up (GTA: OUTREACH_SMTP_PASS; others: an entry in
// OUTREACH_MAILBOXES) and, in its own time zone, it is Mon–Thu and either 7–11 am with today not
// yet taken (ramp.json), or 11:30–noon (the 11 am check). Manual runs, previews and self-tests
// take every mailbox that is set up, or just the one asked for. daily.ts still checks holidays.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const boxes = JSON.parse(fs.readFileSync(path.join(HERE, "mailboxes.json"), "utf8"));
let creds = {};
try { creds = JSON.parse(process.env.OUTREACH_MAILBOXES || "{}"); }
catch { console.log("::warning title=OUTREACH_MAILBOXES::The secret isn't valid JSON, so only GTA can run."); }
const manual = process.env.MANUAL === "true";
const only = (process.env.ONLY || "").trim().toLowerCase();
const now = process.env.GATE_NOW ? new Date(process.env.GATE_NOW) : new Date(); // GATE_NOW: testing

function local(tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    hourCycle: "h23", weekday: "short",
  }).formatToParts(now).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute), weekday: p.weekday };
}

const list = [];
for (const m of boxes) {
  if (only && only !== "all" && m.id !== only) continue;
  const ready = m.id === "gta" ? !!process.env.GTA_PASS : !!(creds[m.id]?.email && creds[m.id]?.pass);
  if (!ready) { console.log(`${m.id}: not set up yet`); continue; }
  const t = local(m.tz);
  let go = manual, why = "manual run";
  if (!manual) {
    let ramp = {};
    try { ramp = JSON.parse(fs.readFileSync(path.join(HERE, "data", ...(m.id === "gta" ? [] : [m.id]), "ramp.json"), "utf8")); } catch {}
    const at = `${t.weekday} ${t.hour}:${String(t.minute).padStart(2, "0")}`;
    if (["Fri", "Sat", "Sun"].includes(t.weekday)) why = `${at}, no sending Fri–Sun`;
    else if (t.hour >= 7 && t.hour < 11) { go = ramp.lastRun !== t.day; why = go ? `${at}, sending time` : `${at}, today already taken`; }
    else if (t.hour === 11 && t.minute >= 30) { go = true; why = `${at}, the 11 am check`; }
    else why = `${at}, outside 7–11 am`;
  }
  console.log(`${m.id}: ${go ? "GO" : "skip"} (${why})`);
  if (go) list.push({ mailbox: m.id, tz: m.tz });
}
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `list=${JSON.stringify(list)}\n`);
else console.log(JSON.stringify(list));
