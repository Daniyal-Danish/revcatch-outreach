import fs from "node:fs";
import path from "node:path";

export const DATA_DIR = path.join(__dirname, "data");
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

export function readSuppress(): Set<string> {
  if (!fs.existsSync(SUPPRESS_FILE)) return new Set();
  return new Set(
    fs.readFileSync(SUPPRESS_FILE, "utf8").split(/\r?\n/).map((s) => s.trim().toLowerCase()).filter(Boolean),
  );
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Local date as YYYY-MM-DD (Toronto time on the cloud, via TZ). */
export const ymd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** How many emails went out on a given day. */
export const sentOn = (day: string) => readCsv(SENT_FILE).filter((s) => ymd(new Date(s.sent_at)) === day).length;
