# Registers a daily 6 AM run of `hq ingest daily` in Windows Task Scheduler.
# Run once in PowerShell, after `cd tool; npm install; npm run build`.
$cmd = Join-Path $PSScriptRoot "hq-daily.cmd"
$action   = New-ScheduledTaskAction -Execute $cmd
$trigger  = New-ScheduledTaskTrigger -Daily -At 6am
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -WakeToRun
Register-ScheduledTask -TaskName "hq ingest daily" -Action $action -Trigger $trigger -Settings $settings `
  -Description "File meeting transcripts into the hq repos" -Force
