"""
Pulls GTA plumbers, HVAC and roofing businesses from Overture Maps (open data,
free, no key) into data/overture-gta.csv, which find-leads.ts then uses.

    pip install duckdb
    python scripts/outreach/overture.py            # latest release
    python scripts/outreach/overture.py --categories   # list matching categories
"""
import csv, os, re, sys, urllib.request
import duckdb

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "data", "overture-gta.csv")

# GTA bounding box (Burlington -> Clarington, Lake Ontario -> Georgina)
XMIN, XMAX, YMIN, YMAX = -80.0, -78.45, 43.28, 44.45
# Places inside that box but outside the GTA
NOT_GTA = re.compile(r"hamilton|stoney creek|ancaster|dundas|waterdown|grimsby|guelph|barrie|bradford|innisfil|orangeville|port perry\b(?!.*scugog)|peterborough|cambridge|kitchener|waterloo|brantford|st\.? catharines|niagara|erin\b|mono\b|new tecumseth|alliston|beeton|tottenham", re.I)

# Overture's primary category -> our ICP (suppliers and waterproofers left out)
PRIMARY = {"plumbing": "plumber", "hvac_service": "hvac", "roofing": "roofer"}


def latest_release() -> str:
    xml = urllib.request.urlopen(
        "https://overturemaps-us-west-2.s3.amazonaws.com/?list-type=2&prefix=release/&delimiter=/"
    ).read().decode()
    return sorted(re.findall(r"release/([^<]+)/", xml))[-1]


def main():
    rel = latest_release()
    print(f"Overture release {rel}")
    con = duckdb.connect()
    con.execute("INSTALL httpfs; LOAD httpfs; SET s3_region='us-west-2';")
    rows = con.execute(
        f"""
        SELECT names.primary, basic_category, taxonomy.primary, array_to_string(taxonomy.alternates, ' '),
               websites[1], emails[1], phones[1], addresses[1].locality, operating_status, confidence
        FROM read_parquet('s3://overturemaps-us-west-2/release/{rel}/theme=places/type=place/*', hive_partitioning=1)
        WHERE bbox.xmin BETWEEN {XMIN} AND {XMAX} AND bbox.ymin BETWEEN {YMIN} AND {YMAX}
          AND regexp_matches(coalesce(basic_category,'') || ' ' || coalesce(taxonomy.primary,'') || ' ' ||
                             coalesce(array_to_string(taxonomy.alternates,' '),''), '(?i)plumb|drain|sewer|hvac|heating|air_condition|furnace|roof')
        """
    ).fetchall()

    if "--categories" in sys.argv:
        from collections import Counter
        print(Counter(r[2] for r in rows).most_common(40))
        return

    out = []
    for name, basic, primary, alts, web, email, phone, city, status, conf in rows:
        if not name or (status and status != "open") or (city and NOT_GTA.search(city)):
            continue
        if not (web or email or phone):
            continue
        cat = PRIMARY.get(primary or "")
        if not cat or (conf or 0) < 0.5:
            continue
        out.append({"name": name, "category": cat, "website": web or "", "email": email or "",
                    "phone": phone or "", "city": city or "GTA"})

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", newline="", encoding="utf8") as f:
        w = csv.DictWriter(f, fieldnames=["name", "category", "website", "email", "phone", "city"])
        w.writeheader()
        w.writerows(out)
    from collections import Counter
    print(f"{len(out)} businesses -> {OUT}")
    print(Counter(r["category"] for r in out), "| with website:", sum(1 for r in out if r["website"]))


if __name__ == "__main__":
    main()
