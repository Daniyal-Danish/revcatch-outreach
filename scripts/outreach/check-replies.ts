/**
 * Reads the outreach Gmail inbox (read-only, nothing is marked as read) and:
 *   - "stop" / "unsubscribe" / "not interested" -> do-not-email list (suppress.txt), status "unsubscribed"
 *   - bounces (bad address)                      -> do-not-email list, status "bounced"
 *   - any other reply                            -> status "replied", printed so you can follow up
 * Out-of-office auto-replies are ignored.
 *
 * Runs automatically at the start of send.ts. Run it on its own any time:
 *   npx tsx scripts/outreach/check-replies.ts
 */
import fs from "node:fs";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { LEAD_COLS, LEADS_FILE, loadEnv, readCsv, readSuppress, SENT_FILE, SUPPRESS_FILE, writeCsv, type Lead } from "./lib";

export const STOP = /\b(stop|unsubscribe|remove me|take me off|opt.?out|not interested|no thanks|no thank you|(don'?t|do not) (email|contact|message))\b/i;
const AUTO = /^(auto(matic)?[ -]?reply|out of (the )?office|away from|autoreply|vacation)/i;
const AUTO_BODY = /(has been received|we have received your|we('| ha)ve received your|thank you for (contacting|reaching out to) us|ticket (number|#|id)|reference (number|#|no)|this is an automated|do not reply to this|auto-?generated|will (get back|respond) to you (shortly|within|as soon))/i;
const FREE_MAIL =/^(gmail|googlemail|yahoo|hotmail|outlook|live|icloud|aol|rogers|bell|sympatico|cogeco|bellnet|msn|comcast|verizon|att|btinternet|sky|virginmedia|talktalk|bigpond|optusnet|iinet|tpg)\./i;

// Keep only what the person wrote, not the quoted original email.
// Our own template text, in case a mail app quotes it without ">" markers.
const OURS = /who picks up\?|RevCatch answers the calls you miss|RevCatch picks up for you|Not interested\? Reply/i;

export function ownWords(text: string) {
  const lines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    // "On Wed, Dec 9 ... wrote:" (Gmail sometimes wraps it over two lines)
    if (/wrote:\s*$/i.test(line)) { if (/^On /i.test(lines[lines.length - 1] ?? "")) lines.pop(); break; }
    if (/^-{2,}\s*Original Message/i.test(line) || /^(From|Sent|De): /i.test(line) || OURS.test(line)) break;
    if (!line.startsWith(">")) lines.push(line);
  }
  return lines.join(" ").replace(/\s+/g, " ").trim();
}

export async function checkReplies({ quiet = false } = {}) {
  loadEnv();
  const user = process.env.OUTREACH_SMTP_USER;
  const pass = (process.env.OUTREACH_SMTP_PASS ?? "").replace(/\s/g, "");
  if (!user || !pass) throw new Error("Missing OUTREACH_SMTP_USER / OUTREACH_SMTP_PASS in .env");

  const sent = readCsv(SENT_FILE);
  if (!sent.length) { if (!quiet) console.log("No emails sent yet, so no replies to check."); return { replied: 0, stopped: 0, bounced: 0 }; }

  const sentEmails = new Set(sent.map((s) => s.email.toLowerCase()));
  // Replies sometimes come from a colleague at the same company: match on the domain too.
  const byDomain = new Map<string, string>();
  for (const e of sentEmails) { const d = e.split("@")[1]; if (!FREE_MAIL.test(d)) byDomain.set(d, e); }
  const matchLead = (from: string) => {
    from = from.toLowerCase();
    return sentEmails.has(from) ? from : byDomain.get(from.split("@")[1]);
  };

  // Look back 30 days at most: each reply is recorded the first time it's seen, and reading the
  // whole (growing) inbox every morning would get slower and slower.
  const firstSend = Math.min(...sent.map((s) => Date.parse(s.sent_at)));
  const since = new Date(Math.max(firstSend - 86400000, Date.now() - 30 * 86400000));
  const client = new ImapFlow({
    host: process.env.OUTREACH_IMAP_HOST || "imap.gmail.com", port: 993, secure: true, auth: { user, pass }, logger: false,
    connectionTimeout: 30_000, greetingTimeout: 20_000, socketTimeout: 120_000,
  });
  // A slow or stuck inbox must never hold up the day's emails: give up after 4 minutes.
  let timedOut = false;
  const guard = setTimeout(() => { timedOut = true; try { client.close(); } catch {} }, 4 * 60_000);

  const updates = new Map<string, { status: "replied" | "unsubscribed" | "bounced"; note: string }>();
  try {
    await client.connect();
    await readInbox(client, since, sentEmails, matchLead, updates);
    await client.logout().catch(() => {});
  } catch (e) {
    try { client.close(); } catch {}
    throw timedOut ? new Error("the inbox check took over 4 minutes, so it was skipped") : e;
  } finally {
    clearTimeout(guard);
  }
  return applyUpdates(updates, quiet);
}

type Update = { status: "replied" | "unsubscribed" | "bounced"; note: string };

async function readInbox(client: ImapFlow, since: Date, sentEmails: Set<string>, matchLead: (from: string) => string | undefined, updates: Map<string, Update>) {
  const lock = await client.getMailboxLock("INBOX");
  try {
    const uids = (await client.search({ since }, { uid: true })) || [];
    for await (const msg of client.fetch(uids, { source: true }, { uid: true })) {
      if (!msg.source) continue;
      const mail = await simpleParser(msg.source);
      const from = mail.from?.value[0]?.address?.toLowerCase() ?? "";
      const subject = mail.subject ?? "";
      const body = mail.text ?? "";

      if (/mailer-daemon|postmaster/i.test(from)) {
        // Bounce: find which of our recipients it's about.
        const hit = [...sentEmails].find((e) => body.toLowerCase().includes(e));
        if (hit) updates.set(hit, { status: "bounced", note: subject });
        continue;
      }
      const lead = matchLead(from);
      if (!lead) continue;
      if (AUTO.test(subject) || mail.headers.get("auto-submitted")?.toString().startsWith("auto-")) continue;

      const words = ownWords(body);
      // Ticket systems / helpdesks: "your request has been received", "reference number", etc.
      if (AUTO_BODY.test(words)) continue;
      const prev = updates.get(lead);
      if (STOP.test(words) || STOP.test(subject)) updates.set(lead, { status: "unsubscribed", note: words.slice(0, 140) });
      else if (prev?.status !== "unsubscribed") updates.set(lead, { status: "replied", note: words.slice(0, 140) });
    }
  } finally {
    lock.release();
  }
}

function applyUpdates(updates: Map<string, Update>, quiet: boolean) {
  // Apply: only report changes we haven't recorded before.
  const leads = readCsv(LEADS_FILE) as Lead[];
  const suppressed = readSuppress();
  const newSuppress: string[] = [];
  const counts = { replied: 0, stopped: 0, bounced: 0 };
  for (const [email, u] of updates) {
    const lead = leads.find((l) => l.email.toLowerCase() === email);
    if (u.status !== "replied" && !suppressed.has(email)) { newSuppress.push(email); suppressed.add(email); }
    if (!lead || lead.status === u.status) continue;
    lead.status = u.status;
    const label = { replied: "REPLIED", unsubscribed: "STOP", bounced: "BOUNCED" }[u.status];
    if (u.status === "replied") counts.replied++; else if (u.status === "unsubscribed") counts.stopped++; else counts.bounced++;
    console.log(`  ${label.padEnd(7)} ${lead.business} <${email}>${u.note ? `: "${u.note}"` : ""}`);
  }
  if (newSuppress.length) fs.appendFileSync(SUPPRESS_FILE, newSuppress.join("\n") + "\n");
  writeCsv(LEADS_FILE, LEAD_COLS, leads);
  if (!quiet || counts.replied + counts.stopped + counts.bounced)
    console.log(`Inbox check: ${counts.replied} new replies, ${counts.stopped} unsubscribed, ${counts.bounced} bounced.\n`);
  return counts;
}

if (require.main === module) checkReplies().catch((e) => { console.error(e.message ?? e); process.exit(1); });
