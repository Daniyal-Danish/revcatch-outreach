import fs from "node:fs";
import path from "node:path";

/**
 * Mailboxes (mailboxes.json): each sends to its own region from its own Gmail account, with its
 * own leads, send history and volume ramp. Every script works on one mailbox, picked by
 * OUTREACH_MAILBOX (default "gta"). GTA's files stay in data/; every other mailbox's are in
 * data/<id>/. The do-not-email lists of all mailboxes are honoured by all of them.
 */
export type Country = "CA" | "US" | "GB" | "AU";
export type Mailbox = { id: string; label: string; tz: string; country: Country };
export const MAILBOXES: Mailbox[] = JSON.parse(fs.readFileSync(path.join(__dirname, "mailboxes.json"), "utf8"));
export const MAILBOX: Mailbox = (() => {
  const id = process.env.OUTREACH_MAILBOX || "gta";
  const m = MAILBOXES.find((x) => x.id === id);
  if (!m) throw new Error(`Unknown mailbox "${id}": see scripts/outreach/mailboxes.json`);
  return m;
})();
// Dates and hours are the mailbox's own (7-11 am in Sydney for Australia). Child processes inherit it.
process.env.TZ = MAILBOX.tz;
export const DATA_ROOT = path.join(__dirname, "data");
export const dataDirOf = (id: string) => (id === "gta" ? DATA_ROOT : path.join(DATA_ROOT, id));
export const DATA_DIR = dataDirOf(MAILBOX.id);
export const LEADS_FILE = path.join(DATA_DIR, "leads.csv");
export const SENT_FILE = path.join(DATA_DIR, "sent.csv");
export const SUPPRESS_FILE = path.join(DATA_DIR, "suppress.txt");
export const ERRORS_FILE = path.join(DATA_DIR, "send-errors.csv");
export const ERROR_COLS = ["at", "email", "kind", "error"] as const;
// Written when Gmail pushes back mid-batch; daily.ts then rests a day and lowers the volume.
export const BLOCK_FILE = path.join(DATA_DIR, "gmail-blocked.txt");

export const LEAD_COLS = [
  "email", "business", "category", "priority", "city", "website", "phone", "source_url", "found_at", "status",
] as const;
export type Lead = Record<(typeof LEAD_COLS)[number], string>;

export function loadEnv() {
  // The PC backup's clone points OUTREACH_ENV_FILE at your .env instead of keeping a copy.
  const p = process.env.OUTREACH_ENV_FILE || path.join(__dirname, "..", "..", ".env");
  if (fs.existsSync(p)) process.loadEnvFile(p);
  if (MAILBOX.id === "gta") return;
  // Other mailboxes sign in with their entry in OUTREACH_MAILBOXES:
  //   {"ottawa": {"email": "...", "pass": "<App Password>"}, ...}
  // Never fall back to GTA's account.
  let all: Record<string, { email?: string; pass?: string }> = {};
  try { all = JSON.parse(process.env.OUTREACH_MAILBOXES || "{}"); } catch { console.log("OUTREACH_MAILBOXES isn't valid JSON."); }
  process.env.OUTREACH_SMTP_USER = all[MAILBOX.id]?.email?.trim() ?? "";
  process.env.OUTREACH_SMTP_PASS = all[MAILBOX.id]?.pass ?? "";
}

export function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith("--") ? v : "true";
}

// --- minimal CSV (quoted fields, commas/newlines inside quotes) ---
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field.replace(/\r$/, "")); rows.push(row); row = []; field = ""; }
    else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [head, ...body] = rows.filter((r) => r.some((f) => f.trim()));
  if (!head) return [];
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), r[i] ?? ""])));
}

const esc = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export function writeCsv(file: string, cols: readonly string[], rows: Record<string, string>[]) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const out = [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c] ?? "")).join(","))];
  fs.writeFileSync(file, out.join("\n") + "\n");
}

export function readCsv(file: string) {
  return fs.existsSync(file) ? parseCsv(fs.readFileSync(file, "utf8")) : [];
}

/** Everyone on any mailbox's do-not-email list. */
export function readSuppress(): Set<string> {
  const files = MAILBOXES.map((m) => path.join(dataDirOf(m.id), "suppress.txt")).filter((f) => fs.existsSync(f));
  return new Set(
    files.flatMap((f) => fs.readFileSync(f, "utf8").split(/\r?\n/)).map((s) => s.trim().toLowerCase()).filter(Boolean),
  );
}

/** Every mailbox's leads, so no business is emailed from two mailboxes. */
export const allLeads = () => MAILBOXES.flatMap((m) => readCsv(path.join(dataDirOf(m.id), "leads.csv")) as Lead[]);

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Local date as YYYY-MM-DD (in the mailbox's own time zone). */
export const ymd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** How many emails went out on a given day. */
export const sentOn = (day: string) => readCsv(SENT_FILE).filter((s) => ymd(new Date(s.sent_at)) === day).length;
