# Runs every night on the Windows PC (set up by windows-service.ps1 install). If GitHub has newer code it pulls it,
# rebuilds, checks that the agent still loads, and restarts the agent. If anything fails it goes back to the version
# that was running. Nothing to do by hand. What it did: state\update.log
$ErrorActionPreference = 'Stop'
$Agent = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Repo = (Resolve-Path (Join-Path $Agent '..')).Path
$Safe = $Repo.Replace('\', '/')
$Log = Join-Path $Agent 'state\update.log'
function Say($m) { New-Item -ItemType Directory -Force -Path (Split-Path $Log) | Out-Null; ("{0} | {1}" -f (Get-Date -Format 's'), $m) | Add-Content -Encoding UTF8 $Log }
function Git { & git -c "safe.directory=$Safe" -C $Repo @args; if ($LASTEXITCODE -ne 0) { throw "git $($args -join ' ') failed" } }
function Build {
  Push-Location $Repo; try { & npm.cmd install --no-audit --no-fund 2>&1 | Out-Null; if ($LASTEXITCODE -ne 0) { throw 'npm install (repo) failed' } } finally { Pop-Location }
  Push-Location $Agent
  try {
    & npm.cmd install --no-audit --no-fund 2>&1 | Out-Null; if ($LASTEXITCODE -ne 0) { throw 'npm install (agent) failed' }
    & npm.cmd run build:core 2>&1 | Out-Null; if ($LASTEXITCODE -ne 0) { throw 'build:core failed' }
    & node -e "Promise.all([import('./src/config.js'),import('./src/agent.js'),import('./dist/erp-core.mjs')]).then(()=>process.exit(0),e=>{console.error(e);process.exit(1)})" 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'the new code does not load' }
  } finally { Pop-Location }
}
function Restart-Agent { & (Join-Path $PSScriptRoot 'windows-service.ps1') stop | Out-Null; & (Join-Path $PSScriptRoot 'windows-service.ps1') start | Out-Null }

$old = $null
try {
  Git fetch origin main | Out-Null
  $old = (Git rev-parse HEAD | Select-Object -First 1)
  $new = (Git rev-parse origin/main | Select-Object -First 1)
  if ($old -eq $new) { exit 0 }
  Say "updating $($old.Substring(0,7)) -> $($new.Substring(0,7))"
  Git merge --ff-only origin/main | Out-Null
  Build
  Restart-Agent
  Say 'updated and restarted'
} catch {
  Say "FAILED: $_"
  if ($old) {
    try { Git reset --hard $old | Out-Null; Build; Restart-Agent; Say 'went back to the previous version' } catch { Say "could not go back: $_" }
  }
  exit 1
}
