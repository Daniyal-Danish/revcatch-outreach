/**
 * Finds the contact email a business publishes on its own website (used by find-leads.ts).
 *
 * Only addresses a visitor can see count: the page text, mailto: links, and addresses
 * that Cloudflare hides from bots (decoded here). Code (<script>, <style>), HTML comments
 * and tag attributes are ignored, so font licences, theme settings, form placeholders
 * and site-builder support addresses don't get picked up. Placeholders such as
 * you@company.com are dropped, and the address's domain must accept mail, so a typo or
 * text run into the address ("info@abc.caServing the GTA") never gets emailed.
 *
 * CASL: a page that says "no unsolicited email" blocks the business, and the page each
 * email came from is returned as the record of implied consent.
 */
import { Resolver } from "node:dns/promises";

const UA = "Mozilla/5.0 (compatible; revcatch-lead-finder/1.0)";

export type Hit = { email: string; source: string } | { blocked: true } | { offIcp: true } | { notCompany: true } | null;

// Not a contractor: suppliers, distributors, manufacturers, filter/parts shops, duct cleaners.
// Checked against the business name (find-leads) and the home page's title and description.
export const NOT_CONTRACTOR_NAME =
  /suppl(y|ies)|wholesale|distribut|manufactur|\bmfg\b|filtration|\bfilters?\b|\bducts?\b|\bvalves?\b|specialties|\bparts\b|showroom|engineering|rentals?\b|\bstores?\b|plastics|^(weil-mclain|lennox|carrier|trane|goodman|daikin|rheem|bradford white|navien|viessmann|grundfos|uponor|stelpro|fantech|ipex|moen|kohler)\b/i;
const NOT_CONTRACTOR_SITE =
  /\b(suppliers?|distributors?|distributing|wholesalers?|wholesale|manufacturers?|manufacturing|parts and accessories|one[- ]stop (hvac )?shop|lowest prices)\b/i;
// Duct cleaning or water filtration alone; many contractors offer it next to repairs and installs.
const ONLY_CLEANING = /\b(duct cleaning|filtration)\b/i;
const CONTRACTOR_WORK = /repair|install|plumb|heat pumps?|air condition|\bac\b|furnace (service|replacement)/i;
type Page = { url: string; html: string };

export function normUrl(u: string) {
  if (!u) return "";
  return /^https?:\/\//i.test(u) ? u : `https://${u}`;
}

const hostOf = (u: string) => {
  try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; }
};

async function get(url: string): Promise<Page | null> {
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(12000), redirect: "follow" });
    if (!res.ok || !(res.headers.get("content-type") ?? "").includes("html")) return null;
    return { url: res.url || url, html: (await res.text()).slice(0, 1_500_000) };
  } catch {
    return null;
  }
}

// ---------- reading addresses off a page ----------
// The top-level domain ends where its letters stop or change case: "info@abc.caServing" -> info@abc.ca.
const EMAIL_RE =
  /[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+(?:[a-z]{2,24}(?![a-z])|[A-Z]{2,24}(?![A-Z])|[A-Z][a-z]{1,23}(?![a-z]))/g;
// A tag, with quoted attribute values that may contain ">".
const TAG_RE = /<[A-Za-z!/?](?:[^>"']|"[^"]*"|'[^']*')*>/g;
const NAMED: Record<string, string> = { nbsp: " ", amp: "&", commat: "@", period: ".", lt: "<", gt: ">", quot: '"', apos: "'" };

// Placeholders, examples and vendors (sites, themes, builders, error trackers), never the business.
const JUNK_DOMAIN =
  /(^|\.)(example|domain|yourdomain|yoursite|mysite|website|email|company|business|customer|acme|acmeproperties|test|sample|sentry|wixpress|godaddy|webador|lnk|bold-themes)\.[a-z.]+$/;
const JUNK_LOCAL =
  /^(you|your|your-?name|your-?email|name|user|username|first\.?last|firstname\.?lastname|john\.?doe|jane\.?doe|someone|example|sample|test)$/;
const FILE_EXT = /\.(png|jpe?g|gif|webp|svg|css|js)$/;

function entities(s: string) {
  return s
    .replace(/&#(x[0-9a-f]+|\d+);?/gi, (m, n: string) => {
      const c = n[0] === "x" || n[0] === "X" ? parseInt(n.slice(1), 16) : Number(n);
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : m;
    })
    .replace(/&([a-z]+);/gi, (m, n: string) => NAMED[n.toLowerCase()] ?? m);
}

function uriDecode(s: string) {
  try { return decodeURIComponent(s); } catch { return s; }
}

// Cloudflare "email protection": hex, first byte is the key every other byte is XORed with.
function cfDecode(hex: string) {
  const key = parseInt(hex.slice(0, 2), 16);
  let s = "";
  for (let i = 2; i + 1 < hex.length; i += 2) s += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ key);
  return s;
}

function isJunk(e: string) {
  const [local, domain] = e.split("@");
  return JUNK_LOCAL.test(local) || JUNK_DOMAIN.test(domain) || /^\d/.test(domain) || FILE_EXT.test(e);
}

/** Addresses a visitor can see: page text, mailto: links and Cloudflare-hidden addresses. */
export function visibleEmails(html: string): string[] {
  // One left-to-right pass, as a browser reads it: a script ends at the first </script> even
  // when an old-style "<!--" inside it is never closed, and a commented-out script stays hidden.
  const markup = html
    .replace(/<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/(?:<!--|<(?:script|style)\b)[\s\S]*$/i, " ");
  const bits: string[] = [];
  for (const m of markup.matchAll(/href\s*=\s*["']?\s*mailto:\s*([^"'>\s]+)/gi)) bits.push(uriDecode(entities(m[1])));
  for (const m of markup.matchAll(/(?:data-cfemail\s*=\s*["']?|\/cdn-cgi\/l\/email-protection#)([0-9a-f]{4,})/gi)) {
    bits.push(uriDecode(cfDecode(m[1])));
  }
  // Tags become spaces, so text in neighbouring elements never runs into an address.
  bits.push(entities(markup.replace(/<wbr\s*\/?>/gi, "").replace(TAG_RE, " ")));

  const found = new Set<string>();
  for (const bit of bits) {
    const text = bit
      .replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, "")
      .replace(/\s*[[({]\s*at\s*[\])}]\s*/gi, "@")
      .replace(/\s*[[({]\s*dot\s*[\])}]\s*/gi, ".");
    for (const m of text.matchAll(EMAIL_RE)) {
      const e = m[0].toLowerCase().replace(/^[._%+-]+/, "");
      if (!isJunk(e)) found.add(e);
    }
  }
  return [...found];
}

// ---------- which pages to read ----------
const NO_SOLICIT = /(no|do not|don't)\s+(send\s+)?(unsolicited|commercial|marketing|solicit)/i;
const LINK_RANK = [/contact/i, /quote|estimate/i, /about|team|location/i];
// Social, map and directory pages: an address there is not the business's own site.
const NOT_OWN_SITE =
  /(^|\.)(facebook|instagram|linkedin|twitter|x|tiktok|youtube|pinterest|google|yelp|yellowpages|yp|canpages|411|n49|homestars|houzz|bbb|trustedpros|homeadvisor|thumbtack|kijiji|linktr|lnk|can1business|yell|checkatrade|mybuilder|ratedpeople|trustatrader|hipages|oneflare|truelocal|angi|angieslist|nextdoor|porch|bark|buildzoom|houzz)\.[a-z.]+$|(^|\.)(goo\.gl|g\.co|g\.page|wa\.me|share\.google|about\.google)$/;

function contactLinks(home: Page): string[] {
  const host = hostOf(home.url);
  const ranked: string[][] = LINK_RANK.map(() => []);
  const seen = new Set([home.url]);
  for (const m of home.html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)) {
    const r = LINK_RANK.findIndex((re) => re.test(m[1]));
    if (r === -1) continue;
    try {
      const u = new URL(entities(m[1]).trim(), home.url);
      u.hash = "";
      if (!/^https?:$/.test(u.protocol) || hostOf(u.href) !== host || /\.(pdf|jpe?g|png|gif|webp|svg|docx?|zip)$/i.test(u.pathname)) continue;
      if (seen.has(u.href)) continue;
      seen.add(u.href);
      ranked[r].push(u.href);
    } catch {}
  }
  return ranked.flat().slice(0, 3);
}

// ---------- choosing one ----------
const ROLE_RANK = ["info", "contact", "hello", "office", "admin", "service", "sales", "dispatch", "estimates", "quotes"];
const NOT_FOR_SALES =
  /no-?reply|privacy|careers|jobs|^hr\b|billing|accounting|payments?|invoices?|receivable|payable|^pap$|^ap$|^ar$|wordpress|postmaster|abuse/;
const WEBMAIL = new Set([
  "gmail.com", "googlemail.com", "hotmail.com", "hotmail.ca", "outlook.com", "live.com", "live.ca", "msn.com",
  "yahoo.com", "yahoo.ca", "ymail.com", "rocketmail.com", "icloud.com", "me.com", "mac.com", "aol.com",
  "rogers.com", "bell.net", "bellnet.ca", "sympatico.ca", "cogeco.ca", "cogeco.net", "teksavvy.com", "shaw.ca",
  "telus.net", "videotron.ca", "eastlink.ca", "protonmail.com", "proton.me", "gmx.com", "mail.com", "zoho.com",
  "comcast.net", "verizon.net", "att.net", "sbcglobal.net", "bellsouth.net", "optonline.net",
  "btinternet.com", "sky.com", "virginmedia.com", "talktalk.net", "yahoo.co.uk", "hotmail.co.uk", "outlook.co.uk",
  "bigpond.com", "bigpond.net.au", "optusnet.com.au", "iinet.net.au", "tpg.com.au", "outlook.com.au",
]);

function score(e: string, hosts: string[]) {
  const [local, dom] = e.split("@");
  let s = 0;
  if (hosts.some((h) => h && (dom === h || dom.endsWith("." + h) || h.endsWith("." + dom)))) s += 10;
  else if (WEBMAIL.has(dom)) s += 6; // a webmail address on a small business's site is its own
  const r = ROLE_RANK.indexOf(local);
  if (r !== -1) s += 5 - r * 0.1;
  if (NOT_FOR_SALES.test(local)) s -= 20;
  return s;
}

// Does the domain accept mail (MX record, or an address record standing in for one)?
// Only a definite "no" counts: a DNS hiccup never drops a lead.
const resolver = new Resolver({ timeout: 4000, tries: 2 });
const mailDomains = new Map<string, Promise<boolean>>();
function takesMail(domain: string): Promise<boolean> {
  let p = mailDomains.get(domain);
  if (!p) {
    const code = (e: unknown) => (e as { code?: string }).code;
    p = resolver.resolveMx(domain).then(
      (mx) => mx.some((r) => r.exchange && r.exchange !== "."),
      (e) => code(e) === "ENOTFOUND" ? false
        : code(e) !== "ENODATA" ? true
        : resolver.resolve4(domain).then(() => true, (e2) => code(e2) !== "ENOTFOUND" && code(e2) !== "ENODATA"),
    );
    mailDomains.set(domain, p);
  }
  return p;
}

async function deliverable(email: string, hosts: string[]): Promise<string | null> {
  const at = email.lastIndexOf("@");
  const local = email.slice(0, at), domain = email.slice(at + 1);
  if (await takesMail(domain)) return email;
  // Text run into a lower-case address ("info@abc.caservice"): fixable only when it starts
  // with the site's own domain or a webmail one.
  const known = [...hosts, ...WEBMAIL].find((d) => d && domain.startsWith(d) && /^[a-z]+$/.test(domain.slice(d.length)));
  return known && (await takesMail(known)) ? `${local}@${known}` : null;
}

/**
 * company: in the UK and Australia a sole trader counts as a person under the email rules, so
 * there only incorporated businesses are emailed: the site must say so ("Ltd", "Pty Ltd", ...).
 */
export async function findEmail(website: string, company?: RegExp): Promise<Hit> {
  const home = await get(website);
  if (!home || [website, home.url].some((u) => NOT_OWN_SITE.test(hostOf(u)))) return null;
  if (NO_SOLICIT.test(home.html)) return { blocked: true };
  const title = home.html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "";
  const desc = home.html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)/i)?.[1] ?? "";
  const about = entities(`${title} ${desc}`);
  if (NOT_CONTRACTOR_SITE.test(about) || (ONLY_CLEANING.test(about) && !CONTRACTOR_WORK.test(about))) return { offIcp: true };
  const pages = [home];
  const links = contactLinks(home);
  const read = async (url: string) => {
    const page = await get(url);
    if (page) pages.push(page);
    return page && NO_SOLICIT.test(page.html);
  };
  for (const link of links) if (await read(link)) return { blocked: true };

  const found = () => pages.flatMap((p) => visibleEmails(p.html).map((e) => ({ e, url: p.url })));
  let all = found();
  // Menus built by JavaScript hide the contact page from us: try the usual addresses.
  if (!all.length && !links.some((l) => /contact/i.test(l))) {
    for (const path of ["/contact", "/contact-us"]) {
      const before = pages.length;
      if (await read(new URL(path, home.url).href)) return { blocked: true };
      if (pages.length > before) { all = found(); break; }
    }
  }

  if (company && !pages.some((p) => company.test(entities(p.html.replace(TAG_RE, " "))))) return { notCompany: true };
  const hosts = [...new Set([hostOf(website), hostOf(home.url)])];
  const ranked = [...new Set(all.map((x) => x.e))]
    .map((e) => ({ e, s: score(e, hosts) }))
    .filter((x) => x.s > -10)
    .sort((a, b) => b.s - a.s);
  for (const { e } of ranked) {
    const email = await deliverable(e, hosts);
    if (email) return { email, source: all.find((x) => x.e === e)!.url };
  }
  return null;
}
