/**
 * Sends the template to leads in data/leads.csv over plain SMTP.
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
 */
import fs from "node:fs";
import path from "node:path";
import nodemailer from "nodemailer";
import { checkReplies } from "./check-replies";
import { arg, DATA_DIR, LEAD_COLS, LEADS_FILE, loadEnv, readCsv, readSuppress, SENT_FILE, sleep, writeCsv, type Lead } from "./lib";

const ERRORS_FILE = path.join(DATA_DIR, "send-errors.csv");
const BLOCK_FILE = path.join(DATA_DIR, "gmail-blocked.txt");
// Gmail rate limits, daily caps, "suspicious activity" and login refusals.
const BLOCKED = /\b(421|4\.7\.\d+|5\.4\.5|5\.7\.\d+)\b|\b(limit|rate[- ]limit|too many|suspicious|unusual|temporarily|not accepted|disabled|locked)\b/i;

loadEnv();
const live = arg("send") === "true";
const limit = Number(arg("limit", "30"));
const templateFile = arg("template", path.join(__dirname, "template.txt"))!;
// 45–120 s apart: looks human, and a 50-email day stays well inside GitHub's free minutes.
const minGap = Number(arg("min-gap", "45")) * 1000;
const maxGap = Number(arg("max-gap", "120")) * 1000;

const env = (k: string) => {
  const v = process.env[k];
  if (!v && live) throw new Error(`Missing ${k} in .env`);
  return v ?? `<${k}>`;
};

const TRADE: Record<string, string> = { plumber: "plumbing", hvac: "HVAC", roofer: "roofing" };
// The urgent call each trade can't afford to miss.
const HOOK: Record<string, string> = { plumber: "a burst pipe", hvac: "a dead furnace", roofer: "a roof leak" };
// "Mississauga homeowner"; region names like "Peel Region" or "GTA" fall back to plain "homeowner".
const caller = (city: string) => (city && !/region|gta/i.test(city) ? `${city} homeowner` : "homeowner");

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

async function main() {
  const tpl = fs.readFileSync(templateFile, "utf8");
  // Handle "stop" replies, bounces and interested replies before emailing anyone.
  // A problem reading the inbox must never stop the day's sending.
  if (live) {
    try { await checkReplies({ quiet: true }); }
    catch (e) { console.log(`Warning: couldn't check the inbox (${(e as Error).message}). Sending anyway; it'll be checked next run.`); }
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

  const user = env("OUTREACH_SMTP_USER");
  const transport = live
    ? nodemailer.createTransport({
        host: env("OUTREACH_SMTP_HOST"),
        port: Number(env("OUTREACH_SMTP_PORT")),
        secure: Number(env("OUTREACH_SMTP_PORT")) === 465,
        auth: { user, pass: env("OUTREACH_SMTP_PASS").replace(/\s/g, "") },
      })
    : null;
  if (transport) await transport.verify();

  // --test you@x.com: send the first queued lead's email to yourself; nothing is logged or marked sent.
  const testTo = arg("test");
  if (testTo && testTo !== "true") {
    // --test-count N: N test emails, each rendered for a different upcoming lead.
    const n = Math.min(Number(arg("test-count", "1")), queue.length);
    for (let i = 0; i < n; i++) {
      const { subject, text, html } = render(tpl, queue[i]);
      if (!transport) { console.log(`DRY RUN: would send test of "${subject}" to ${testTo}. Add --send.`); continue; }
      await transport.sendMail({ from: `"${env("OUTREACH_FROM_NAME")}" <${user}>`, to: testTo, subject, text, html });
      console.log(`[${i + 1}/${n}] test sent to ${testTo} (rendered for ${queue[i].business})`);
      if (i < n - 1) await sleep(minGap + Math.random() * (maxGap - minGap));
    }
    return;
  }
  console.log(`${live ? "SENDING" : "DRY RUN"}: ${queue.length} emails\n`);

  for (const [i, lead] of queue.entries()) {
    const { subject, text, html } = render(tpl, lead);
    if (!transport) {
      if (i === 0) console.log(`--- To: ${lead.email}\nSubject: ${subject}\n\n${text}---\nHTML: ${html}\n---\n`);
      else console.log(`would send -> ${lead.email} (${lead.business})`);
      continue;
    }
    try {
      await transport.sendMail({
        from: `"${env("OUTREACH_FROM_NAME")}" <${user}>`,
        to: lead.email,
        subject,
        text,
        html,
        headers: { "List-Unsubscribe": `<mailto:${user}?subject=unsubscribe>` },
      });
      lead.status = "sent";
      sent.push({ email: lead.email, business: lead.business, subject, sent_at: new Date().toISOString() });
      console.log(`[${i + 1}/${queue.length}] sent -> ${lead.email}`);
    } catch (e) {
      const msg = (e as Error).message.replace(/\s+/g, " ");
      lead.status = "error";
      console.log(`[${i + 1}/${queue.length}] FAILED ${lead.email}: ${msg}`);
      fs.appendFileSync(ERRORS_FILE, `${new Date().toISOString()},${lead.email},"${msg.replace(/"/g, "'")}"\n`);
      if (BLOCKED.test(msg)) {
        // Gmail is rate-limiting or flagging the account: stop now; daily.ts rests a day and steps down.
        fs.writeFileSync(BLOCK_FILE, `${new Date().toISOString()} ${msg}\n`);
        writeCsv(SENT_FILE, ["email", "business", "subject", "sent_at"], sent);
        writeCsv(LEADS_FILE, LEAD_COLS, leads);
        console.log("Gmail is pushing back. Stopping this batch to protect the account.");
        break;
      }
    }
    // save after every email so a crash never causes a double-send
    writeCsv(SENT_FILE, ["email", "business", "subject", "sent_at"], sent);
    writeCsv(LEADS_FILE, LEAD_COLS, leads);
    if (i < queue.length - 1) await sleep(minGap + Math.random() * (maxGap - minGap));
  }
}

main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
