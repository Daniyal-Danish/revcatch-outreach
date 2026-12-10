@echo off
rem PC backup for the daily outreach (Task Scheduler "RevCatch Daily Outreach", Mon-Thu 8:30 am).
rem Task Scheduler runs the copy in outreach-cloud\.runner, the backup's own clone of the repo.
rem It sends only if the cloud hasn't sent today. Details: pc-run.mjs. Log: data\send-log-pc.txt.
rem Usage: run-send.cmd [--dry] [--force]
rem It's all one ( ) block because cmd reads a block in full before running it, and the run
rem updates this very file from GitHub while it's going.
(
  cd /d "%~dp0..\.."
  node scripts\outreach\pc-run.mjs %*
  exit /b
)
