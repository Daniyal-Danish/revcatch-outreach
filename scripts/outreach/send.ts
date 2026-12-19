/**
 * Sends the template to one mailbox's leads (OUTREACH_MAILBOX, see lib.ts) over plain SMTP.
 * Dry run by default: prints what it would send. Add --send to really send.
 *
 *   npx tsx scripts/outreach/send.ts                 # preview
 *   npx tsx scripts/outreach/send.ts --send --limit 30
 *
 * .env needs: OUTREACH_SMTP_HOST, OUTREACH_SMTP_PORT, OUTREACH_SMTP_USER,
 * OUTREACH_SMTP_PASS, OUTREACH_FROM_NAME, OUTREACH_MAILING_ADDRESS, OUTREACH_BOOKING_LINK
 *
 * Before sending, check-replies.ts reads the inbox: "stop" replies and bounces go on
 * data/suppress.txt automatically (CASL: honour within 10 business days).
 * --no-replies skips that (daily.ts has just done it).
 *
 * Exit codes (daily.ts acts on them):
 *   0 finished (or stopped at noon)    1 something unexpected
 *   2 couldn't reach Gmail (network)   3 Gmail pushed back (limits / spam block): stop for today
 *   4 Gmail refused the login (App Password wrong or revoked, or Google blocked the sign-in)
 */
import fs from "node:fs";
import path from "node:path";
import nodemailer, { type SendMailOptions } from "nodemailer";
import { checkReplies } from "./check-replies";
import {
  arg, BLOCK_FILE, ERROR_COLS, ERRORS_FILE, LEAD_COLS, LEADS_FILE, loadEnv, MAILBOX, readCsv, readSuppress, SENT_FILE, sleep, writeCsv,
  type Lead,
} from "./lib";

loadEnv();
const live = arg("send") === "true";
const limit = Number(arg("limit", "30"));
const templateFile = arg("template", path.join(__dirname, "template.txt"))!;
// 45–120 s apart: looks human, and a 50-email day stays well inside GitHub's free minutes.
const minGap = Number(arg("min-gap", "45")) * 1000;
const maxGap = Number(arg("max-gap", "120")) * 1000;
// Never email at or after noon (e.g. the PC went to sleep mid-batch and woke up in the evening).
const STOP_HOUR = 12;

const env = (k: string) => {
  const v = process.env[k];
  if (!v && live) throw new Error(`Missing ${k} in .env`);
  return v ?? `<${k}>`;
};
const oneLine = (e: unknown) => String((e as Error)?.message ?? e).replace(/\s+/g, " ").trim();

const TRADE: Record<string, string> = { plumber: "plumbing", hvac: "HVAC", roofer: "roofing" };
// The urgent call each trade can't afford to miss.
// UK homes heat with boilers, Australian ones are about air conditioning.
const HOOK: Record<string, string> = {
  plumber: "a burst pipe", roofer: "a roof leak",
  hvac: { GB: "a broken boiler", AU: "a broken air conditioner" }[MAILBOX.country as string] ?? "a dead furnace",
};
// "Mississauga homeowner"; region names like "Peel Region" or "GTA" fall back to plain "homeowner".
// With its article: "an Etobicoke homeowner", "a Mississauga homeowner".
const caller = (city: string) => {
  const who = city && !/region|gta/i.test(city) ? `${city} homeowner` : "homeowner";
  return `${/^[aeiou]/i.test(who) ? "an" : "a"} ${who}`;
};

function render(tpl: string, l: Lead) {
  const vars: Record<string, string> = {
    business: l.business.replace(/[,\s]+(inc|ltd|limited|incorporated|corp|corporation|co)\.?$/i, "").trim(), city: l.city, category: l.category, website: l.website,
    trade: TRADE[l.category] ?? "your", hook: HOOK[l.category] ?? "a job", caller: caller(l.city),
    from_name: env("OUTREACH_FROM_NAME"), mailing_address: env("OUTREACH_MAILING_ADDRESS"), booking_link: env("OUTREACH_BOOKING_LINK"),
  };
  const out = tpl.replace(/{{\s*(\w+)\s*}}/g, (_, k) => vars[k] ?? "");
  const [first, ...rest] = out.split(/\r?\n/);
  if (!/^subject:/i.test(first)) throw new Error("Template's first line must be 'Subject: ...'");
  const body = rest.join("\n").trim();
  // Links are written [label](url): plain text shows "label: url", HTML shows a clickable label.
  const LINK = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
  const text = body.replace(LINK, "$1: $2") + "\n";
  const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html =
    '<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#222">' +
    body
      .split(/\n{2,}/)
      .map((para) => `<p style="margin:0 0 12px">${esc(para).replace(LINK, '<a href="$2">$1</a>').replace(/\n/g, "<br>")}</p>`)
      .join("") +
    "</div>";
  return { subject: first.replace(/^subject:\s*/i, ""), text, html };
}

export type ErrorKind = "auth" | "pushback" | "network" | "recipient" | "other";

/** What a Gmail/SMTP error means for the rest of the batch. */
export function classify(e: unknown): ErrorKind {
  const err = e as { code?: string; responseCode?: number };
  const code = String(err?.code ?? ""), rc = Number(err?.responseCode ?? 0), msg = oneLine(e);
  // Rate limits, daily caps, spam blocks, too many logins.
  if ([421, 450, 451, 452, 454].includes(rc) || /\b(4\.7\.\d+|5\.4\.5)\b/.test(msg) ||
      /rate[- ]?limit|too many|suspicious|unusual|quota|limit exceeded|try again later|temporarily (blocked|rejected|deferred)/i.test(msg))
    return "pushback";
  // Wrong or revoked App Password, or Google blocking the sign-in ("log in via your web browser").
  if (code === "EAUTH" || rc === 534 || rc === 535 || /\b5\.7\.(8|9|14)\b|Username and Password not accepted|Application-specific password/i.test(msg))
    return "auth";
  if (/\b5\.7\.\d+\b/.test(msg)) return "pushback"; // other 5.7.x: rejected as spam / policy
  if (/^E(CONNECTION|DNS|SOCKET|TIMEDOUT|CONNRESET|CONNREFUSED|NOTFOUND|AI_AGAIN|NETUNREACH|HOSTUNREACH|PIPE)$/.test(code) ||
      /timeout|timed out|greeting never received|connection closed|socket|getaddrinfo|network/i.test(msg))
    return "network";
  if (code === "EENVELOPE" || /\b5\.1\.\d+\b|\b5\.5\.\d+\b|invalid (recipient|address|mailbox)/i.test(msg)) return "recipient";
  return "other";
}
// Network errors that happen before Gmail has the email, so trying again can't send it twice.
const BEFORE_GMAIL_HAS_IT = /connection timeout|greeting never received|getaddrinfo|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH/i;

function logError(email: string, kind: ErrorKind, error: string) {
  const rows = readCsv(ERRORS_FILE);
  rows.push({ at: new Date().toISOString(), email, kind, error });
  writeCsv(ERRORS_FILE, ERROR_COLS, rows);
}

type Transport = ReturnType<typeof nodemailer.createTransport>;

/** Log in to Gmail, retrying network hiccups. Returns the error if it never worked. */
async function connect(t: Transport): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    try {
      await t.verify();
      return null;
    } catch (e) {
      if (classify(e) !== "network" || attempt === 3) return e;
      console.log(`Couldn't reach Gmail (${oneLine(e)}); trying again in ${attempt * 30}s...`);
      await sleep(attempt * 30_000);
    }
  }
}

type Outcome = { sent: true } | { sent: false; markError: boolean; exitCode?: number };

async function sendOne(t: Transport, mail: SendMailOptions, label: string): Promise<Outcome> {
  const to = String(mail.to);
  for (let attempt = 1; ; attempt++) {
    try {
      await t.sendMail(mail);
      console.log(`${label} sent -> ${to}`);
      return { sent: true };
    } catch (e) {
      const kind = classify(e), msg = oneLine(e);
      logError(to, kind, msg);
      if (kind === "network" && BEFORE_GMAIL_HAS_IT.test(msg) && attempt < 3) {
        console.log(`${label} couldn't reach Gmail (${msg}); trying again in ${attempt * 30}s`);
        await sleep(attempt * 30_000);
        continue;
      }
      console.log(`${label} FAILED ${to} (${kind}): ${msg}`);
      if (kind === "recipient" || kind === "other") return { sent: false, markError: true };
      if (kind === "network") {
        console.log("Network trouble: stopping this batch; the rest go out next time.");
        // If the connection dropped mid-send, Gmail may have the email: don't risk a second copy.
        return { sent: false, markError: !BEFORE_GMAIL_HAS_IT.test(msg), exitCode: 2 };
      }
      if (kind === "auth") {
        console.log("Gmail refused the login mid-batch: stopping.");
        return { sent: false, markError: false, exitCode: 4 };
      }
      // Gmail is rate-limiting or flagging the account: stop now; daily.ts rests a day and steps down.
      fs.writeFileSync(BLOCK_FILE, `${new Date().toISOString()} ${msg}\n`);
      console.log("Gmail is pushing back. Stopping this batch to protect the account.");
      return { sent: false, markError: false, exitCode: 3 };
    }
  }
}

async function main() {
  const tpl = fs.readFileSync(templateFile, "utf8");
  // Handle "stop" replies, bounces and interested replies before emailing anyone.
  // A problem reading the inbox must never stop the day's sending.
  if (live && arg("no-replies") !== "true") {
    try { await checkReplies({ quiet: true }); }
    catch (e) { console.log(`Warning: couldn't check the inbox (${oneLine(e)}). Sending anyway; it'll be checked next run.`); }
  }
  const leads = readCsv(LEADS_FILE) as Lead[];
  const sent = readCsv(SENT_FILE);
  const sentSet = new Set(sent.map((s) => s.email.toLowerCase()));
  const suppressed = readSuppress();

  const queue = leads
    .filter((l) => l.status === "new" && l.email && !sentSet.has(l.email.toLowerCase()) && !suppressed.has(l.email.toLowerCase()))
    .sort((a, b) => Number(a.priority || 9) - Number(b.priority || 9))
    .slice(0, limit);

  if (!queue.length) return console.log("Nothing to send (no leads with status=new that aren't sent/suppressed).");
  // Render everything first: a template problem stops here, before anyone is emailed.
  const emails = queue.map((lead) => ({ lead, ...render(tpl, lead) }));

  const user = env("OUTREACH_SMTP_USER");
  const from = `"${env("OUTREACH_FROM_NAME")}" <${user}>`;
  const transport = live
    ? nodemailer.createTransport({
        host: env("OUTREACH_SMTP_HOST"),
        port: Number(env("OUTREACH_SMTP_PORT")),
        secure: Number(env("OUTREACH_SMTP_PORT")) === 465,
        auth: { user, pass: env("OUTREACH_SMTP_PASS").replace(/\s/g, "") },
      })
    : null;
  if (transport) {
    const err = await connect(transport);
    if (err) {
      const kind = classify(err);
      console.log(kind === "auth"
        ? `Gmail refused the login: ${oneLine(err)}`
        : `Couldn't connect to Gmail (${kind}): ${oneLine(err)}`);
      process.exitCode = kind === "auth" ? 4 : kind === "pushback" ? 3 : 2;
      return;
    }
  }

  // --test you@x.com (or --test self: this mailbox's own address): send the first queued lead's email to yourself; nothing is logged or marked sent.
  // --test-count N: N test emails, each rendered for a different upcoming lead.
  const testTo = arg("test") === "self" ? user : arg("test");
  if (testTo && testTo !== "true") {
    const n = Math.min(Number(arg("test-count", "1")), emails.length);
    for (let i = 0; i < n; i++) {
      const { lead, subject, text, html } = emails[i];
      if (!transport) { console.log(`DRY RUN: would send test of "${subject}" to ${testTo}. Add --send.`); continue; }
      await transport.sendMail({ from, to: testTo, subject, text, html });
      console.log(`[${i + 1}/${n}] test sent to ${testTo} (rendered for ${lead.business})`);
      if (i < n - 1) await sleep(minGap + Math.random() * (maxGap - minGap));
    }
    return;
  }
  console.log(`${live ? "SENDING" : "DRY RUN"}: ${emails.length} emails\n`);

  const save = () => {
    writeCsv(SENT_FILE, ["email", "business", "subject", "sent_at"], sent);
    writeCsv(LEADS_FILE, LEAD_COLS, leads);
  };
  let failsInARow = 0;
  for (const [i, { lead, subject, text, html }] of emails.entries()) {
    if (!transport) {
      if (i === 0) console.log(`--- To: ${lead.email}\nSubject: ${subject}\n\n${text}---\nHTML: ${html}\n---\n`);
      else console.log(`would send -> ${lead.email} (${lead.business})`);
      continue;
    }
    if (new Date().getHours() >= STOP_HOUR) {
      console.log(`Stopping: it's past noon. The other ${emails.length - i} go out next time.`);
      break;
    }
    const outcome = await sendOne(transport, {
      from, to: lead.email, subject, text, html,
      headers: { "List-Unsubscribe": `<mailto:${user}?subject=unsubscribe>` },
    }, `[${i + 1}/${emails.length}]`);
    if (outcome.sent) {
      lead.status = "sent";
      sent.push({ email: lead.email, business: lead.business, subject, sent_at: new Date().toISOString() });
      failsInARow = 0;
    } else {
      if (outcome.markError) lead.status = "error";
      failsInARow++;
    }
    // save after every email so a crash never causes a double-send
    save();
    if (!outcome.sent && outcome.exitCode) { process.exitCode = outcome.exitCode; return; }
    if (failsInARow >= 3) {
      console.log("3 failures in a row: stopping this batch to be safe.");
      process.exitCode = 1;
      return;
    }
    if (i < emails.length - 1) await sleep(minGap + Math.random() * (maxGap - minGap));
  }
}

if (require.main === module) main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
