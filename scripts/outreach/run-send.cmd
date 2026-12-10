@echo off
rem Backup for the GitHub Actions run (Windows Task Scheduler, Mon-Thu 8:30 am).
rem It pulls first and skips if the cloud already ran today, so emails never go out twice.
rem All the rules (skip days, ramp, lead top-up) live in daily.ts.
rem Output is appended to scripts\outreach\data\send-log-pc.txt, then the data is
rem pushed to GitHub so the cloud run always has the latest send history.
rem Usage: run-send.cmd [--dry] [--force]
cd /d "%~dp0..\.."
git pull --quiet --rebase --autostash >nul 2>&1
echo. >> "scripts\outreach\data\send-log-pc.txt"
echo ===== %DATE% %TIME% (PC) ===== >> "scripts\outreach\data\send-log-pc.txt"
call npx tsx scripts/outreach/daily.ts %* >> "scripts\outreach\data\send-log-pc.txt" 2>&1
git add scripts/outreach/data >nul 2>&1
git diff --cached --quiet || git commit --quiet -m "Outreach data (PC run) %DATE% %TIME%"
git push --quiet >nul 2>&1
