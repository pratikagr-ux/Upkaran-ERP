# Runs the agent in the background on a Windows PC: starts when the PC starts (nobody needs to log in), restarts itself
# if it crashes or WhatsApp drops, and the PC is kept from sleeping.
# Open PowerShell AS ADMINISTRATOR in the agent folder and run (the first words let the script run once):
#   powershell -ExecutionPolicy Bypass -File .\scripts\windows-service.ps1 install
# Other words: start | stop | status | logs | update (check for new code now) | uninstall
param([Parameter(Position = 0)][string]$Action = '')
$ErrorActionPreference = 'Stop'
$Name = 'UpkaranAgent'
$Dir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Log = Join-Path $Dir 'state\agent.log'
$Run = Join-Path $Dir 'scripts\run-agent.cmd'

function Stop-Agent {
  Stop-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like '*src\run.mjs*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

switch ($Action) {
  'install' {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js is not installed (install Node 20 or newer from nodejs.org, then open a NEW PowerShell window).' }
    if (-not (Test-Path (Join-Path $Dir '.env'))) { throw "Create $Dir\.env first (copy .env.example, fill it in)." }
    if (-not (Test-Path (Join-Path $Dir 'dist\erp-core.mjs'))) { throw 'Run: npm run build:core' }
    New-Item -ItemType Directory -Force -Path (Join-Path $Dir 'state') | Out-Null
    $node = (Get-Command node).Source
    # the loop restarts the agent 30 seconds after it ends for any reason ("ping" is the wait: "timeout" does not work without a screen)
    @"
@echo off
cd /d "$Dir"
:loop
"$node" src\run.mjs >> state\agent.log 2>&1
ping -n 31 127.0.0.1 >nul
goto loop
"@ | Set-Content -Encoding ASCII $Run
    Stop-Agent
    $act = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$Run`"" -WorkingDirectory $Dir
    $trg = New-ScheduledTaskTrigger -AtStartup
    $pri = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
      -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $Name -Action $act -Trigger $trg -Principal $pri -Settings $set -Force | Out-Null
    # never sleep or hibernate while plugged in (the screen may still turn off)
    powercfg /change standby-timeout-ac 0 | Out-Null; powercfg /change hibernate-timeout-ac 0 | Out-Null
    Start-ScheduledTask -TaskName $Name
    # every night at 3:30: fetch newer code from GitHub (needs Git); what it did is in state\update.log
    if (Get-Command git -ErrorAction SilentlyContinue) {
      $ua = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $Dir 'scripts\windows-autoupdate.ps1')`""
      $ut = New-ScheduledTaskTrigger -Daily -At '03:30'
      $us = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 1)
      Register-ScheduledTask -TaskName "$Name-Update" -Action $ua -Trigger $ut -Principal $pri -Settings $us -Force | Out-Null
      Write-Host 'Nightly self-update is on (3:30 am).'
    } else { Write-Host 'Git is not installed, so there is NO nightly self-update. Install Git and run install again.' }
    Write-Host "Installed and started. It starts by itself whenever this PC starts. Logs: $Log"
  }
  'start' { Start-ScheduledTask -TaskName $Name; Write-Host 'started' }
  'stop' { Stop-Agent; Write-Host 'stopped' }
  'status' {
    $t = Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
    if (-not $t) { Write-Host 'not installed' } else { Write-Host ("task: " + $t.State) }
    $p = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like '*src\run.mjs*' }
    if ($p) { Write-Host ("agent running, pid " + ($p.ProcessId -join ',')) } else { Write-Host 'agent NOT running' }
    if (Test-Path $Log) { Get-Content $Log -Tail 8 }
    $u = Join-Path $Dir 'state\update.log'; if (Test-Path $u) { Write-Host '--- last updates'; Get-Content $u -Tail 5 }
  }
  'logs' { Get-Content $Log -Tail 60 -Wait }
  'update' { & (Join-Path $PSScriptRoot 'windows-autoupdate.ps1'); $u = Join-Path $Dir 'state\update.log'; if (Test-Path $u) { Get-Content $u -Tail 5 } }
  'uninstall' { Stop-Agent; Unregister-ScheduledTask -TaskName $Name -Confirm:$false -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName "$Name-Update" -Confirm:$false -ErrorAction SilentlyContinue; Write-Host 'removed' }
  default { Write-Host 'usage: windows-service.ps1 install | start | stop | status | logs | uninstall' }
}
