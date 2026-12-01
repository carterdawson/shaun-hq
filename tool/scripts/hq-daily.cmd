@echo off
rem Runs the daily transcript job. Zoom, Google, Anthropic and GitHub/GitLab keys come from your user environment variables.
cd /d "%~dp0\..\.."
if not exist "%USERPROFILE%\.hq" mkdir "%USERPROFILE%\.hq"
node tool\dist\cli.js ingest daily >> "%USERPROFILE%\.hq\ingest.log" 2>&1
