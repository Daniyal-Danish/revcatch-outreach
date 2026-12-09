@echo off
rem Daily outreach run (Windows Task Scheduler, Mon-Thu 7:45 am).
rem All the rules (skip days, ramp-up, lead top-up) live in daily.ts.
rem Output is appended to scripts\outreach\data\send-log.txt.
rem Usage: run-send.cmd [--dry] [--force]
cd /d "%~dp0..\.."
echo. >> "scripts\outreach\data\send-log.txt"
echo ===== %DATE% %TIME% ===== >> "scripts\outreach\data\send-log.txt"
call npx tsx scripts/outreach/daily.ts %* >> "scripts\outreach\data\send-log.txt" 2>&1
