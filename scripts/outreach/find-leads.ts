/**
 * Finds ICP businesses in one mailbox's region (OUTREACH_MAILBOX, see lib.ts) and the contact email each one
 * publishes on its own website. Phone-only businesses are kept too
 * (status "no_email") so you can call them.
 *
 *   npx tsx scripts/outreach/find-leads.ts                    # plumbers + HVAC + roofers, all GTA
 *   npx tsx scripts/outreach/find-leads.ts --icp plumber,hvac # just those
 *
 * Sources:
 *   - OpenStreetMap: free, no key, but only lists ~100 GTA trades businesses.
 *   - Overture Maps: free open data, ~2,700 GTA trades businesses. Run
 *     `python scripts/outreach/overture.py` first to download them.
 *   - Google Places (if GOOGLE_PLACES_API_KEY is in .env): thousands. ~400 calls
 *     per full run, inside Google's monthly free tier.
 *
 * CASL: only emails conspicuously published by the business itself are kept,
 * pages that say "no unsolicited email" are skipped, and the page each email
 * came from is saved in source_url as your record of implied consent.
 */
import path from "node:path";
import { allLeads, arg, DATA_DIR, LEAD_COLS, LEADS_FILE, loadEnv, MAILBOX, readCsv, readSuppress, sleep, writeCsv, type Lead } from "./lib";
import { findEmail, normUrl, NOT_CONTRACTOR_NAME } from "./site-email";

loadEnv();
// Written by overture.py: GTA's predates the other mailboxes, hence its name.
const OVERTURE_FILE = path.join(DATA_DIR, MAILBOX.id === "gta" ? "overture-gta.csv" : "overture.csv");
const GTA = MAILBOX.id === "gta"; // OpenStreetMap and Google searches are set up for the GTA only
// UK and Australia: incorporated businesses only (see findEmail).
const COMPANY: RegExp | undefined = {
  GB: /\b(ltd|limited|llp|plc)\b|company (no|number|reg)|registered in (england|scotland|wales|northern ireland)/i,
  AU: /\bpty\.?\s*(ltd|limited)\b|\bproprietary limited\b|\bACN\b/i,
}[MAILBOX.country as string];

// ICP: priority 1 = main target, 2 = second.
const ICP: Record<string, { priority: number; osm: string[]; google: string[] }> = {
  plumber: { priority: 1, osm: ['["craft"="plumber"]'], google: ["plumber"] },
  hvac: {
    priority: 1,
    osm: ['["craft"="hvac"]', '["shop"="hvac"]'],
    google: ["HVAC contractor", "furnace and air conditioning repair"],
  },
  roofer: { priority: 2, osm: ['["craft"="roofer"]'], google: ["roofing contractor"] },
};

const OSM_REGIONS = ["Toronto", "Peel Region", "York Region", "Durham Region", "Halton Region"];
// Google caps each search at 60 results, so Toronto is split into its districts.
const GTA_PLACES = [
  "Downtown Toronto", "Midtown Toronto", "West End Toronto", "East End Toronto", "Etobicoke", "North York",
  "Scarborough", "East York", "York, Toronto",
  "Mississauga", "Brampton", "Caledon",
  "Vaughan", "Markham", "Richmond Hill", "Newmarket", "Aurora", "King City", "Stouffville", "East Gwillimbury", "Georgina",
  "Pickering", "Ajax", "Whitby", "Oshawa", "Clarington", "Uxbridge",
  "Oakville", "Burlington", "Milton", "Halton Hills",
];

const icpKeys = arg("icp", Object.keys(ICP).join(","))!.split(",").map((s) => s.trim()).filter((k) => ICP[k]);

type Place = { name: string; website: string; phone: string; city: string; category: string };

// ---------- OpenStreetMap ----------
async function overpassQuery(q: string) {
  const mirrors = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"];
  for (let attempt = 0; attempt < 6; attempt++) {
    const url = mirrors[attempt % mirrors.length];
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "User-Agent": "revcatch-lead-finder/1.0", Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        body: "data=" + encodeURIComponent(q),
        signal: AbortSignal.timeout(150000),
      });
      if (res.ok) return ((await res.json()) as { elements: { tags?: Record<string, string> }[] }).elements;
    } catch {}
    console.log(`  ${new URL(url).host} busy, retrying...`);
    await sleep(2000 * 2 ** attempt);
  }
  throw new Error("Overpass unavailable. Try again in a few minutes.");
}

async function fromOsm(): Promise<Place[]> {
  // One query for everything (the free servers rate-limit many small ones).
  // Each region's results are followed by a "marker" element naming the region.
  const sel = icpKeys.flatMap((c) => ICP[c].osm.map((f) => `nwr${f}(area.a);`)).join("");
  const q =
    "[out:json][timeout:180];" +
    OSM_REGIONS.map(
      (r) => `area["name"="${r}"]["boundary"="administrative"]["admin_level"="6"]->.a;(${sel});out tags;make marker region="${r}";out;`,
    ).join("");
  const els = (await overpassQuery(q)) as { type?: string; tags?: Record<string, string> }[];
  const out: Place[] = [];
  let pending: Record<string, string>[] = [];
  const catOf = (t: Record<string, string>) =>
    icpKeys.find((c) => ICP[c].osm.some((f) => { const [, k, v] = f.match(/"(.+)"="(.+)"/)!; return t[k] === v; }))!;
  for (const e of els) {
    const t = e.tags ?? {};
    if (e.type !== "marker") { if (t.name) pending.push(t); continue; }
    for (const p of pending) {
      out.push({
        name: p.name,
        website: normUrl(p.website || p["contact:website"] || ""),
        phone: p.phone || p["contact:phone"] || "",
        city: p["addr:city"] || t.region,
        category: catOf(p),
      });
    }
    pending = [];
  }
  console.log(`OpenStreetMap: ${out.length} businesses`);
  return out;
}

// ---------- Google Places (New) ----------
async function fromGoogle(key: string): Promise<Place[]> {
  const byId = new Map<string, Place>();
  let calls = 0;
  for (const cat of icpKeys) {
    for (const term of ICP[cat].google) {
      for (const place of GTA_PLACES) {
        let pageToken: string | undefined;
        do {
          const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Goog-Api-Key": key,
              "X-Goog-FieldMask":
                "places.id,places.displayName,places.websiteUri,places.nationalPhoneNumber,places.addressComponents,places.businessStatus,nextPageToken",
            },
            body: JSON.stringify({ textQuery: `${term} in ${place}, Ontario`, pageSize: 20, pageToken, regionCode: "CA" }),
          });
          calls++;
          if (!res.ok) throw new Error(`Google Places ${res.status}: ${(await res.text()).slice(0, 300)}`);
          const j = (await res.json()) as {
            places?: {
              id: string; displayName?: { text: string }; websiteUri?: string; nationalPhoneNumber?: string;
              businessStatus?: string; addressComponents?: { longText: string; types: string[] }[];
            }[];
            nextPageToken?: string;
          };
          for (const p of j.places ?? []) {
            if (byId.has(p.id) || p.businessStatus === "CLOSED_PERMANENTLY" || !p.displayName) continue;
            const city = p.addressComponents?.find((c) => c.types.includes("locality"))?.longText ?? place;
            byId.set(p.id, {
              name: p.displayName.text, website: p.websiteUri ?? "", phone: p.nationalPhoneNumber ?? "", city, category: cat,
            });
          }
          pageToken = j.nextPageToken;
          if (pageToken) await sleep(500);
        } while (pageToken);
      }
      console.log(`  Google: "${ICP[cat].google.length > 1 ? term : cat}" done, ${byId.size} unique so far`);
    }
  }
  console.log(`Google Places: ${byId.size} businesses (${calls} API calls)`);
  return [...byId.values()];
}

// ---------- Overture Maps (run overture.py first) ----------
function fromOverture(): Place[] {
  const rows = readCsv(OVERTURE_FILE);
  if (!rows.length) { console.log(`No ${path.basename(OVERTURE_FILE)}: run \`python scripts/outreach/overture.py --mailbox ${MAILBOX.id}\`.`); return []; }
  const out = rows
    .filter((r) => icpKeys.includes(r.category))
    .map((r) => ({ name: r.name, category: r.category, website: normUrl(r.website), phone: r.phone, city: r.city }));
  console.log(`Overture Maps: ${out.length} businesses`);
  return out;
}

const digits = (s: string) => s.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
const hostOf = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };

async function main() {
  console.log(`ICP: ${icpKeys.join(", ")} | area: ${MAILBOX.label}`);
  const places: Place[] = arg("no-osm") || !GTA ? [] : await fromOsm();
  places.push(...fromOverture());
  const gkey = process.env.GOOGLE_PLACES_API_KEY;
  if (gkey && GTA) places.push(...(await fromGoogle(gkey)));
  else if (GTA) console.log("No GOOGLE_PLACES_API_KEY in .env: skipping Google Places.");

  // dedupe businesses across sources by website host, then phone
  const uniq: Place[] = [];
  const keys = new Set<string>();
  for (const p of places) {
    const k = [hostOf(p.website), digits(p.phone)].filter(Boolean);
    if (!k.length || k.some((x) => keys.has(x))) continue;
    k.forEach((x) => keys.add(x));
    uniq.push(p);
  }

  const existing = readCsv(LEADS_FILE) as Lead[];
  // Every mailbox's leads: a business is only ever emailed from one mailbox.
  const seen = new Set(allLeads().flatMap((l) => [l.email.toLowerCase(), digits(l.phone), hostOf(l.website)]).filter(Boolean));
  const todo = uniq
    .filter((p) => ![hostOf(p.website), digits(p.phone)].some((k) => k && seen.has(k)))
    .filter((p) => !NOT_CONTRACTOR_NAME.test(p.name)) // suppliers, manufacturers, duct cleaners...
    .sort((a, b) => ICP[a.category].priority - ICP[b.category].priority);
  console.log(`${uniq.length} unique businesses, ${todo.length} new. Checking websites for emails...\n`);

  const suppressed = readSuppress();
  const fresh: Lead[] = [];
  let done = 0;
  const today = new Date().toISOString().slice(0, 10);

  const target = Number(arg("target", "0")); // stop after this many new emails (0 = check everything)
  // stop looking after this many minutes (0 = no limit), so a slow crawl never holds up sending
  const maxMinutes = Number(arg("max-minutes", "0"));
  const deadline = maxMinutes ? Date.now() + maxMinutes * 60_000 : Infinity;
  const save = () =>
    writeCsv(LEADS_FILE, LEAD_COLS, [...existing, ...fresh].sort(
      (a, b) => Number(a.priority || 9) - Number(b.priority || 9) || a.category.localeCompare(b.category),
    ));
  const emailCount = () => fresh.filter((l) => l.status === "new").length;

  const worker = async () => {
    while (todo.length && (!target || emailCount() < target) && Date.now() < deadline) {
      const p = todo.shift()!;
      const hit = p.website ? await findEmail(p.website, COMPANY && !COMPANY.test(p.name) ? COMPANY : undefined) : null;
      done++;
      const email = hit && "email" in hit ? hit.email : "";
      if (email && (seen.has(email) || suppressed.has(email))) continue;
      if (email) seen.add(email);
      const status = hit && "blocked" in hit ? "do_not_email" : hit && "offIcp" in hit ? "skip"
        : hit && "notCompany" in hit ? "not_company" : email ? "new" : "no_email";
      fresh.push({
        email, business: p.name, category: p.category, priority: String(ICP[p.category].priority), city: p.city,
        website: p.website, phone: p.phone, source_url: email ? (hit as { source: string }).source : "",
        found_at: today, status,
      });
      console.log(`[${done}] ${p.category.padEnd(7)} ${p.name}: ${email || status}`);
      if (done % 25 === 0) { save(); console.log(`  -- ${emailCount()} new emails so far (saved)`); }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  if (Date.now() >= deadline) console.log(`\nStopped after ${maxMinutes} min; the rest are checked next time.`);

  save();
  const withEmail = emailCount();
  console.log(`\n+${fresh.length} leads (${withEmail} with email, ${fresh.length - withEmail} phone/website only) -> ${LEADS_FILE}`);
  console.log(`Review the file. Set status to "skip" on any row you don't want to email.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
