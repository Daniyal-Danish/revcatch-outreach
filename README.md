# RevCatch outreach

Cold email to plumbers, HVAC and roofing companies, from one Gmail account per region. Runs by itself Mon–Thu around 7:45 am in each region's own time.

## Mailboxes

`scripts/outreach/mailboxes.json` lists them: GTA (`gta`), the rest of Ontario (`ontario`), British Columbia (`bc`), Alberta (`alberta`), Manitoba & Saskatchewan (`prairies`), Atlantic Canada (`atlantic`), US East Coast (`us`), United Kingdom (`uk`), Australia (east coast, `au`). Quebec is left out: it would need French. Each has its own leads, send history and daily volume: GTA's files are in `data/`, every other mailbox's in `data/<id>/`. A business is only ever in one mailbox's leads, and everyone's do-not-email list applies to all of them.

- **GTA** signs in with `OUTREACH_SMTP_USER` / `OUTREACH_SMTP_PASS`.
- **Every other mailbox** signs in with its entry in the `OUTREACH_MAILBOXES` secret (and `.env`), one line of JSON:
  `{"ontario":{"email":"...","pass":"<App Password>"},"us":{...}}`. A mailbox starts sending the first weekday after its entry is added; one with no entry is skipped.
- New mailboxes start at 5 a day to warm up.
- UK and Australia: only businesses whose website shows they're incorporated (Ltd, LLP, plc, Pty Ltd) are emailed, since sole traders count as individuals under those countries' email rules (leads marked `not_company`).

## Who sends

- **GitHub Actions** tries every hour. The gate (`scripts/outreach/gate.mjs`) starts each mailbox that is in its own 7–11 am, side by side (GitHub sometimes skips a scheduled run, hence the outside trigger: cron-job.org, every hour at :45).
- **The PC backup** (Windows Task Scheduler, 8:30 am) runs GTA only, from its own copy of the repo in `.runner/`, and sends only if the cloud hasn't.

Before sending, a run takes the day in the mailbox's `ramp.json` on GitHub, so two runs never both send. A run that can't send at all (no connection, Gmail refusing the login, a crash) gives the day back so the next try can still send.

At 11:30 am (each mailbox's time) a cloud run checks that emails went out and that leads aren't running low. If either fails, the run fails and **GitHub emails you**.

## What a daily run does (`scripts/outreach/daily.ts`)

1. Skips weekends, Fridays, the country's public holidays and Dec 24 – Jan 1. Sends only between 7 and 11 am, and never after noon.
2. Reads the inbox (last 30 days, 4 minutes at most). "Stop" replies and bounces go on the do-not-email list; other replies are marked `replied`.
3. Picks today's volume (5 → 10 → 25 → 35 → 50 a day). It moves up only while bounces and stop replies stay low and Gmail isn't pushing back. If Gmail pushes back, it rests a day and steps down.
4. Sends, 45–120 seconds apart.
   - Network blips are retried, and a lead is never used up by a connection problem.
   - A refused login or Gmail pushback stops the batch.
5. Finds more leads when fewer than 3 days' worth are left.
6. Commits the updated data back to this repo. If that can't be merged, the data goes on an `outreach-data-rescue-…` branch instead of being lost.

## Files

Paths for GTA; other mailboxes have the same files in `data/<id>/` (and `overture.csv` instead of `overture-gta.csv`).

| File | What |
|---|---|
| `scripts/outreach/template.txt` | The email |
| `scripts/outreach/data/leads.csv` | Every lead and its status (`new`, `sent`, `replied`, `unsubscribed`, `bounced`, `error`, `skip`, `no_email`, `not_company`) |
| `scripts/outreach/data/sent.csv` | Every email sent |
| `scripts/outreach/data/suppress.txt` | Do-not-email list |
| `scripts/outreach/data/send-log.txt` | What each cloud run did and why (`send-log-pc.txt` for the PC) |
| `scripts/outreach/data/send-errors.csv` | Every failed send, sorted as login / pushback / network / bad address |
| `scripts/outreach/data/ramp.json` | Current daily volume, and which run took today |

## Controls

- **Pause:** Actions tab → "Daily outreach" → ⋯ → Disable workflow. Also disable the PC task "RevCatch Daily Outreach" in Task Scheduler.
- **Preview:** Actions tab → "Daily outreach" → Run workflow (leave "Preview only" ticked; "mailbox" picks one or `all`).
- **Check a new mailbox's sign-in:** Run workflow with "Send test email to myself" ticked and its id in "mailbox".
- **Secrets** (Settings → Secrets and variables → Actions): `OUTREACH_SMTP_HOST`, `OUTREACH_SMTP_PORT`, `OUTREACH_SMTP_USER`, `OUTREACH_SMTP_PASS`, `OUTREACH_FROM_NAME`, `OUTREACH_MAILING_ADDRESS`, `OUTREACH_BOOKING_LINK`, `OUTREACH_MAILBOXES`. The PC reads the same values from `.env`.

## PC backup

- `scripts/outreach/pc-run.mjs` keeps the PC awake while it runs and waits up to 10 minutes for Wi-Fi.
- It uploads anything an earlier PC run couldn't, matches GitHub's copy, runs `daily.ts`, then uploads the results.
- It works only in `.runner/`, which holds an `.outreach-runner` marker file, and never touches the folder you edit in.
- For it to run, the PC must be signed in and either awake or asleep while **plugged in**. Windows wake timers are off on battery.

## Locally

```
npm install
npm run preview      # dry run, ignores day/time rules (needs a .env with the OUTREACH_ vars)
npx tsx scripts/outreach/daily.ts --check   # the 11 am check, now
$env:OUTREACH_MAILBOX="bc"; npm run preview   # another mailbox (PowerShell)
python scripts/outreach/overture.py --mailbox canada   # refresh map data: canada (all provinces but Quebec), us, uk, au; none = GTA
```

Pull before running anything locally: the runs commit new data every day.
