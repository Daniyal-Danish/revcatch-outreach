"""
Pulls plumbers, HVAC and roofing businesses from Overture Maps (open data, free, no key)
for a mailbox's region, which find-leads.ts then uses:
  GTA -> data/overture-gta.csv; any other mailbox -> data/<id>/overture.csv.

    pip install duckdb
    python scripts/outreach/overture.py                     # GTA: adds new places, keeps the rows already there
    python scripts/outreach/overture.py --mailbox ontario   # the 5 Ontario mailboxes outside the GTA, in one pull
    python scripts/outreach/overture.py --mailbox us        # or uk, au
    python scripts/outreach/overture.py --categories        # GTA: what's taken, by Overture category

Which places count:
  - Overture's trade categories (plumbing, HVAC, roofing), at any confidence: a weak
    match only costs find-leads one website check.
  - Places in general contractor, home service and neighbouring categories, or with no
    category, whose name says the trade ("... Plumbing & Heating", "... Mechanical", "... Eavestrough").
  - Not suppliers, cleaners, or waterproofers (unless they also do plumbing or drains).

CASL: the email Overture has for a place comes from map listings, not the business's own
website, so it isn't kept, and neither are social, directory or manufacturer pages given as
a website. find-leads then only finds emails on the business's own site.
"""
import csv, os, re, sys, urllib.request
from collections import Counter
from urllib.parse import urlparse
import duckdb

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "data", "overture-gta.csv")
COLS = ["name", "category", "website", "email", "phone", "city"]

# GTA bounding box (Burlington -> Clarington, Lake Ontario -> Georgina)
XMIN, XMAX, YMIN, YMAX = -80.0, -78.45, 43.28, 44.45
# Places inside that box but outside the GTA
NOT_GTA = re.compile(
    r"hamilton|stoney creek|ancaster|dundas|waterdown|grimsby|guelph|barrie|bradford|innisfil|orangeville|port perry\b(?!.*scugog)|peterborough|cambridge|kitchener|waterloo|brantford|st\.? catharines|niagara|erin\b|mono\b|new tecumseth|alliston|beeton|tottenham"
    r"|essa\b|angus|adjala|tosorontio|everett|new lowell|clearview|springwater|midhurst|minesing|oro-medonte|cookstown|gilford|churchill|belle ewart|lefroy|stroud|thornton|egbert|midland"  # Simcoe
    r"|kawartha|lindsay|omemee|woodville|janetville|reaboro|bethany|little britain|pontypool|cavan|millbrook|ennismore|port hope|cobourg"  # Kawartha Lakes, Peterborough, Northumberland
    r"|lincoln|kingston|comber"  # elsewhere in Ontario
    r"|newfane|olcott|burt\b|appleton|hartland|lockport",  # New York, across the lake
    re.I,
)

# Overture category -> our ICP: taken whatever the name.
PRIMARY = {"plumbing": "plumber", "hvac_service": "hvac", "roofing": "roofer"}
# Categories where the name decides: general contractors and home services, uncategorized places,
# and neighbours that also hold trades businesses (a fireplace shop that's really "Heating & Air",
# an eavestrougher, the many roofers and plumbers filed as building supply stores).
BY_NAME = {
    None, "contractor", "home_service", "building_or_construction_service", "handyman", "professional_service",
    "corporate_or_business_office", "b2b_service", "commercial_industrial", "shopping", "home_improvement_store",
    "building_supply_store",
    "gutter_service", "siding", "ceiling_service", "chimney_sweep", "masonry_concrete", "electrician",
    "appliance_repair_service", "fireplace_service", "air_duct_cleaning_service", "commercial_refrigeration",
    "bathroom_remodeling", "damage_restoration", "fire_and_water_damage_restoration", "landscaping",
    "engineering_service", "home_cleaning", "cleaning_service", "waterproofing", "septic_service",
}
# The trade a name says, first match wins.
TRADES = [
    ("plumber", re.compile(r"plumb|\bdrains?\b|rooter|\bsewers?\b|water heater", re.I)),
    ("hvac", re.compile(r"hvac|heating|furnace|air ?condition|cooling|\bair (systems?|comfort)\b|mechanical|hydronic|boiler", re.I)),
    ("roofer", re.compile(r"\broof(s|ing|ers?)?\b|eavestrough|\beaves\b|\bgutters?\b|downspout", re.I)),
]
# Eavestroughers often go by what else they do ("... Siding & Aluminum"): enough inside gutter_service.
GUTTER_CO = re.compile(r"siding|alumin(i)?um|sheet metal", re.I)
NAME_HINT = r"(?i)plumb|drain|rooter|sewer|water heater|hvac|heating|furnace|air ?condition|cooling|air system|air comfort|mechanical|hydronic|boiler|roof|eaves|gutter|downspout"
# Not a trades business, whatever the category.
NOT_ICP = re.compile(r"funeral|undertak|cemetery|suppl(y|ies)|wholesale|distribut|warehouse|showroom|\bmart\b|\bstores?\b|\bparts\b|rental|window|carpet|\bducts?\b|chimney|fireplace|security|engineer|consult|design|union|associat|institute|realt|career|school|college", re.I)
# Waterproofers and cleaners are out too, unless they also do plumbing or drains.
SIDELINE = re.compile(r"waterproof|basement|foundation|clean", re.I)
PLUMBING = re.compile(r"plumb|drain|sewer|rooter", re.I)

# Websites that aren't the business's own: social, directories, link shorteners, manufacturers' dealer pages.
NOT_OWN_SITE = re.compile(
    r"(^|\.)(facebook\.com|instagram\.com|linkedin\.com|twitter\.com|x\.com|tiktok\.com|youtube\.com|pinterest\.c(a|om)"
    r"|wa\.me|g\.co|g\.page|goo\.gl|share\.google|google\.[a-z.]+|yelp\.[a-z.]+|yp\.ca|yellowpages\.[a-z.]+|canpages\.ca|411\.ca"
    r"|yell\.com|checkatrade\.com|mybuilder\.com|ratedpeople\.com|trustatrader\.com|hipages\.com\.au|oneflare\.com\.au|truelocal\.com\.au"
    r"|angi\.com|angieslist\.com|nextdoor\.com|porch\.com|bark\.com|buildzoom\.com|houzz\.[a-z.]+"
    r"|n49\.com|homestars\.com|houzz\.c(a|om)|bbb\.org|trustedpros\.ca|homeadvisor\.com|thumbtack\.com|kijiji\.ca|linktr\.ee|lnk\.bio"
    r"|lennox(dealer|pros)?\.com|gentek\.ca|goodmanmfg\.com|carrier\.c(a|om)|trane\.com)$",
    re.I,
)


def latest_release() -> str:
    xml = urllib.request.urlopen(
        "https://overturemaps-us-west-2.s3.amazonaws.com/?list-type=2&prefix=release/&delimiter=/"
    ).read().decode()
    return sorted(re.findall(r"release/([^<]+)/", xml))[-1]


def host(url: str) -> str:
    if not url:
        return ""
    try:
        return (urlparse(url if re.match(r"(?i)^https?://", url) else "https://" + url).hostname or "").removeprefix("www.").lower()
    except ValueError:
        return ""


def own_site(url: str) -> str:
    h = host(url)
    return "" if not h or (NOT_OWN_SITE.search(h) and not h.startswith("sites.google.")) else url


def digits(phone: str) -> str:
    d = re.sub(r"\D", "", phone or "")
    return d[1:] if len(d) == 11 and d.startswith("1") else d


def clean_city(city: str) -> str:
    """The email says "a {city} homeowner": "AJAX, ON" -> "Ajax"."""
    c = re.split(r"\s*,", city or "")[0].strip(" .")
    if not c or c.upper() == "GTA":
        return "GTA"
    return c.title() if c.islower() or c.isupper() else c


def icp(name: str, primary: str, alternates: list) -> str | None:
    if NOT_ICP.search(name) or (SIDELINE.search(name) and not PLUMBING.search(name)):
        return None
    cat = PRIMARY.get(primary or "") or next((PRIMARY[a] for a in alternates or [] if a in PRIMARY), None)
    if cat or primary not in BY_NAME:
        return cat
    if primary == "gutter_service" and GUTTER_CO.search(name):
        return "roofer"
    return next((c for c, rx in TRADES if rx.search(name)), None)


def main():
    rel = latest_release()
    print(f"Overture release {rel}")
    con = duckdb.connect()
    con.execute("INSTALL httpfs; LOAD httpfs; SET s3_region='us-west-2';")
    cats = ", ".join(f"'{c}'" for c in [*PRIMARY, *BY_NAME] if c)
    rows = con.execute(
        f"""
        SELECT names.primary, taxonomy.primary, taxonomy.alternates, websites[1], phones[1],
               addresses[1].locality, addresses[1].region, operating_status, confidence
        FROM read_parquet('s3://overturemaps-us-west-2/release/{rel}/theme=places/type=place/*', hive_partitioning=1)
        WHERE bbox.xmin BETWEEN {XMIN} AND {XMAX} AND bbox.ymin BETWEEN {YMIN} AND {YMAX}
          AND (taxonomy.primary IN ({cats}) OR list_has_any(taxonomy.alternates, [{", ".join(f"'{c}'" for c in PRIMARY)}])
               OR regexp_matches(coalesce(names.primary, ''), '{NAME_HINT}'))
        """
    ).fetchall()

    if "--categories" in sys.argv:
        taken = Counter(r[1] for r in rows if r[0] and icp(r[0], r[1], r[2]))
        print("Taken, by Overture category:", taken.most_common())
        other = Counter(r[1] for r in rows if r[0] and r[1] not in PRIMARY and r[1] not in BY_NAME)
        print("Trade-sounding names in categories not looked at:", other.most_common(40))
        return

    found = []
    for name, primary, alts, web, phone, city, region, status, conf in rows:
        if not name or (status and status != "open") or (region and region not in ("CA-ON", "ON")):
            continue
        if city and NOT_GTA.search(city):
            continue
        cat = icp(name, primary, alts)
        web = own_site(web or "")
        if cat and (web or phone):
            found.append(({"name": name, "category": cat, "website": web, "email": "", "phone": phone or "",
                           "city": clean_city(city)}, conf or 0))
    found.sort(key=lambda x: -x[1])  # surest first: find-leads checks places in file order

    # Keep the rows already in the file (find-leads has checked some) except any outside the GTA,
    # then add the places that are new (not sharing a website or phone with a row we have).
    old = []
    if os.path.exists(OUT):
        with open(OUT, newline="", encoding="utf8") as f:
            old = list(csv.DictReader(f))
    out, keys = [], set()

    def add(r: dict, new: bool) -> bool:
        k = {x for x in (host(r["website"]), digits(r["phone"])) if x}
        if not k or (new and k & keys):
            return False
        keys.update(k)
        out.append(r)
        return True

    kept = sum(
        add({**r, "email": "", "website": own_site(r["website"]), "city": clean_city(r["city"])}, False)
        for r in old if not NOT_GTA.search(r["city"])
    )
    added = [r for r, _ in found if add(r, True)]

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", newline="", encoding="utf8") as f:
        w = csv.DictWriter(f, fieldnames=COLS, lineterminator="\n")
        w.writeheader()
        w.writerows(out)
    print(f"{kept} of {len(old)} existing rows kept, {len(added)} new places added -> {OUT}")
    print("New:", Counter(r["category"] for r in added), "| with website:", sum(1 for r in added if r["website"]))


# ---------- mailboxes outside the GTA ----------
US_EAST = "CT DE DC FL GA ME MD MA MI NH NJ NY NC OH PA RI SC VT VA WV".split()
AU_EAST = "NSW VIC QLD ACT TAS".split()
# name -> (bounding box xmin, xmax, ymin, ymax; country; regions kept, None = all)
PULLS = {
    "ontario": ((-95.2, -74.3, 41.6, 56.9), "CA", ["ON"]),
    "us": ((-87.7, -66.9, 24.4, 47.5), "US", US_EAST),
    "uk": ((-8.7, 1.8, 49.8, 60.9), "GB", None),
    "au": ((138.5, 154.0, -43.7, -10.0), "AU", AU_EAST),
}
CAP = 6000  # places kept per mailbox, surest first: years of sending at 50 a day


def ontario_mailbox(lon: float, lat: float, city: str) -> str | None:
    """Which Ontario mailbox a place belongs to (None = GTA, which has its own pull)."""
    if XMIN <= lon <= XMAX and YMIN <= lat <= YMAX and not NOT_GTA.search(city or ""):
        return None
    if lat >= 45.9 or (lat >= 45.3 and lon < -79.5):
        return "northern"  # Sudbury, North Bay, Sault Ste. Marie, Thunder Bay, Timmins, Parry Sound
    if lon > -77.6 and lat >= 44.85:
        return "ottawa"  # Ottawa, Ottawa Valley, Cornwall
    if lat < 43.42 and lon > -80.45:
        return "hamilton"  # Hamilton, Niagara, Brantford, Haldimand-Norfolk
    if lon < -80.0 and lat < 44.75:
        return "southwest"  # Kitchener-Waterloo, Cambridge, Guelph, London, Windsor, Sarnia
    return "eastern"  # Barrie, Muskoka, Peterborough, Kingston, Belleville, Brockville


def region_code(region: str | None) -> str:
    return (region or "").upper().split("-")[-1]


def pull_region(name: str):
    (xmin, xmax, ymin, ymax), country, regions = PULLS[name]
    rel = latest_release()
    print(f"Overture release {rel}: {name}")
    con = duckdb.connect()
    con.execute("INSTALL httpfs; LOAD httpfs; SET s3_region='us-west-2';")
    cats = ", ".join(f"'{c}'" for c in [*PRIMARY, *BY_NAME] if c)
    rows = con.execute(
        f"""
        SELECT names.primary, taxonomy.primary, taxonomy.alternates, websites[1], phones[1],
               addresses[1].locality, addresses[1].region, operating_status, confidence,
               addresses[1].country, bbox.xmin, bbox.ymin
        FROM read_parquet('s3://overturemaps-us-west-2/release/{rel}/theme=places/type=place/*', hive_partitioning=1)
        WHERE bbox.xmin BETWEEN {xmin} AND {xmax} AND bbox.ymin BETWEEN {ymin} AND {ymax}
          AND (taxonomy.primary IN ({cats}) OR list_has_any(taxonomy.alternates, [{", ".join(f"'{c}'" for c in PRIMARY)}])
               OR regexp_matches(coalesce(names.primary, ''), '{NAME_HINT}'))
        """
    ).fetchall()
    print(f"{len(rows)} candidate places")

    by_box: dict[str, list] = {}
    for name_, primary, alts, web, phone, city, region, status, conf, ctry, lon, lat in rows:
        if not name_ or (status and status != "open") or (ctry and ctry.upper() != country):
            continue
        if regions and region_code(region) not in regions:
            continue
        box = ontario_mailbox(lon, lat, city) if name == "ontario" else name
        if not box:
            continue
        cat = icp(name_, primary, alts)
        web = own_site(web or "")
        if cat and (web or phone):
            by_box.setdefault(box, []).append(({"name": name_, "category": cat, "website": web, "email": "",
                                                "phone": phone or "", "city": clean_city(city)}, conf or 0))

    # Places already in another mailbox's list (GTA's included) stay there.
    data = os.path.join(HERE, "data")
    taken = set()
    for root, _, files in os.walk(data):
        for f in files:
            if f.startswith("overture") and f.endswith(".csv") and os.path.basename(root) not in by_box:
                with open(os.path.join(root, f), newline="", encoding="utf8") as fh:
                    for r in csv.DictReader(fh):
                        taken.update(x for x in (host(r["website"]), digits(r["phone"])) if x)

    for box, found in sorted(by_box.items()):
        found.sort(key=lambda x: -x[1])
        out_file = os.path.join(data, box, "overture.csv")
        old = []
        if os.path.exists(out_file):
            with open(out_file, newline="", encoding="utf8") as f:
                old = list(csv.DictReader(f))
        out, keys = [], set(taken)

        def add(r: dict, new: bool) -> bool:
            k = {x for x in (host(r["website"]), digits(r["phone"])) if x}
            if not k or (new and k & keys) or len(out) >= CAP:
                return False
            keys.update(k)
            out.append(r)
            return True

        kept = sum(add(r, False) for r in old)
        added = [r for r, _ in found if add(r, True)]
        os.makedirs(os.path.dirname(out_file), exist_ok=True)
        with open(out_file, "w", newline="", encoding="utf8") as f:
            w = csv.DictWriter(f, fieldnames=COLS, lineterminator="\n")
            w.writeheader()
            w.writerows(out)
        print(f"{box}: {kept} kept, {len(added)} added ({sum(1 for r in out if r['website'])} with a website) -> {out_file}")


if __name__ == "__main__":
    if "--mailbox" in sys.argv and sys.argv[sys.argv.index("--mailbox") + 1] != "gta":
        pull_region(sys.argv[sys.argv.index("--mailbox") + 1])
    else:
        main()
