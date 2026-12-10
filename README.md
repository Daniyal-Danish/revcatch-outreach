# RevCatch outreach

Cold email to GTA plumbers, HVAC and roofing companies. Runs by itself Mon–Thu around 7:45 am Toronto time.

## Who sends

- **GitHub Actions** tries at 7:45, 8:45, 9:45 and 10:45 am (GitHub sometimes skips a scheduled run).
- **The PC backup** (Windows Task Scheduler, 8:30 am) runs from its own copy of the repo in `.runner/` and sends only if the cloud hasn't.

Before sending, a run takes the day in `data/ramp.json` on GitHub, so two runs never both send. A run that can't send at all (no connection, Gmail refusing the login, a crash) gives the day back so the next try can still send.

At 11 am a cloud run checks that emails went out and that leads aren't running low. If either fails, the run fails and **GitHub emails you**.

## What a daily run does (`scripts/outreach/daily.ts`)

1. Skips weekends, Fridays, Ontario holidays and Dec 22 – Jan 2. Sends only between 7 and 11 am, and never after noon.
2. Reads the inbox (last 30 days, 4 minutes at most). "Stop" replies and bounces go on the do-not-email list; other replies are marked `replied`.
3. Picks today's volume (10 → 25 → 35 → 50 a day). It moves up only while bounces and stop replies stay low and Gmail isn't pushing back. If Gmail pushes back, it rests a day and steps down.
4. Sends, 45–120 seconds apart.
   - Network blips are retried, and a lead is never used up by a connection problem.
   - A refused login or Gmail pushback stops the batch.
5. Finds more leads when fewer than 3 days' worth are left.
6. Commits the updated data back to this repo. If that can't be merged, the data goes on an `outreach-data-rescue-…` branch instead of being lost.

## Files

| File | What |
|---|---|
| `scripts/outreach/template.txt` | The email |
| `scripts/outreach/data/leads.csv` | Every lead and its status (`new`, `sent`, `replied`, `unsubscribed`, `bounced`, `error`, `skip`) |
| `scripts/outreach/data/sent.csv` | Every email sent |
| `scripts/outreach/data/suppress.txt` | Do-not-email list |
| `scripts/outreach/data/send-log.txt` | What each cloud run did and why (`send-log-pc.txt` for the PC) |
| `scripts/outreach/data/send-errors.csv` | Every failed send, sorted as login / pushback / network / bad address |
| `scripts/outreach/data/ramp.json` | Current daily volume, and which run took today |

## Controls

- **Pause:** Actions tab → "Daily outreach" → ⋯ → Disable workflow. Also disable the PC task "RevCatch Daily Outreach" in Task Scheduler.
- **Preview:** Actions tab → "Daily outreach" → Run workflow (leave "Preview only" ticked).
- **Secrets** (Settings → Secrets and variables → Actions): `OUTREACH_SMTP_HOST`, `OUTREACH_SMTP_PORT`, `OUTREACH_SMTP_USER`, `OUTREACH_SMTP_PASS`, `OUTREACH_FROM_NAME`, `OUTREACH_MAILING_ADDRESS`, `OUTREACH_BOOKING_LINK`. The PC reads the same values from `.env`.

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
```

Pull before running anything locally: the runs commit new data every day.
