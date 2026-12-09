# RevCatch outreach

Cold email to GTA plumbers, HVAC and roofing companies. Runs by itself on GitHub Actions, Mon–Thu around 7:45 am Toronto time.

## What a daily run does (`scripts/outreach/daily.ts`)

1. Skips weekends, Fridays, Ontario holidays and Dec 22 – Jan 2.
2. Reads the inbox: "stop" replies and bounces go on the do-not-email list; other replies are marked `replied`.
3. Picks today's volume (10 → 25 → 35 → 50 a day), moving up only while bounces and stop replies stay low and Gmail isn't pushing back.
4. Finds more leads when fewer than 3 days' worth are left.
5. Sends, spaced 1–3 minutes apart, then commits the updated data back to this repo.

## Files

| File | What |
|---|---|
| `scripts/outreach/template.txt` | The email |
| `scripts/outreach/data/leads.csv` | Every lead and its status (`new`, `sent`, `replied`, `unsubscribed`, `bounced`, `skip`) |
| `scripts/outreach/data/sent.csv` | Every email sent |
| `scripts/outreach/data/suppress.txt` | Do-not-email list |
| `scripts/outreach/data/send-log.txt` | What each run did and why |
| `scripts/outreach/data/ramp.json` | Current daily volume level |

## Controls

- **Pause:** Actions tab → "Daily outreach" → ⋯ → Disable workflow.
- **Preview:** Actions tab → "Daily outreach" → Run workflow (leave "Preview only" ticked).
- **Secrets** (Settings → Secrets and variables → Actions): `OUTREACH_SMTP_HOST`, `OUTREACH_SMTP_PORT`, `OUTREACH_SMTP_USER`, `OUTREACH_SMTP_PASS`, `OUTREACH_FROM_NAME`, `OUTREACH_MAILING_ADDRESS`, `OUTREACH_BOOKING_LINK`.

## Locally

```
npm install
npm run preview      # dry run, ignores day/time rules (needs a .env with the OUTREACH_ vars)
```

Pull before running anything locally: the cloud run commits new data every day.
