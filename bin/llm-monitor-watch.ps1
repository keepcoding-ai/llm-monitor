# Vigia do llm-monitor: sobe o servidor, espera ele terminar, anota no err.log e religa com backoff.
param([string]$AppDir, [string]$RunDir, [string]$Port, [string]$Heap = '96')
$ErrorActionPreference = 'Continue'
$env:LLM_MONITOR_PORT = $Port
$errLog = Join-Path $RunDir 'err.log'
$outLog = Join-Path $RunDir 'out.log'
$errRun = Join-Path $RunDir 'err.run.log'
$outRun = Join-Path $RunDir 'out.run.log'
$runPid = Join-Path $RunDir 'run.pid'
$delays = @(5, 30, 120)
$crashes = New-Object System.Collections.ArrayList
$attempt = 0

function Note([string]$m) { Add-Content -Path $errLog -Value ("[{0}] watch: {1}" -f (Get-Date -Format 's'), $m) }
function Merge {
  foreach ($pair in @(@($outRun, $outLog), @($errRun, $errLog))) {
    if (Test-Path $pair[0]) {
      $c = Get-Content -Raw -Path $pair[0] -ErrorAction SilentlyContinue
      if ($c) { Add-Content -Path $pair[1] -Value $c }
      Remove-Item -Path $pair[0] -ErrorAction SilentlyContinue
    }
  }
}
Merge
while ($true) {
  $started = Get-Date
  $p = Start-Process -FilePath node -ArgumentList "--max-old-space-size=$Heap", '--max-semi-space-size=1', "$AppDir\dist-server\index.mjs" `
    -WorkingDirectory $AppDir -WindowStyle Hidden -PassThru -RedirectStandardOutput $outRun -RedirectStandardError $errRun
  $null = $p.Handle
  Set-Content -Path $runPid -Value $p.Id -NoNewline
  $p.WaitForExit()
  $code = $p.ExitCode
  Merge
  Note ("server PID {0} exited with code {1} after {2}s" -f $p.Id, $code, [int]((Get-Date) - $started).TotalSeconds)
  $now = Get-Date
  [void]$crashes.Add($now)
  while ($crashes.Count -gt 0 -and ($now - $crashes[0]).TotalMinutes -gt 10) { $crashes.RemoveAt(0) }
  if ($crashes.Count -ge 5) { Note 'giving up: 5 crashes in 10 minutes'; Remove-Item $runPid -ErrorAction SilentlyContinue; break }
  if (((Get-Date) - $started).TotalMinutes -gt 10) { $attempt = 0 }
  $d = $delays[[Math]::Min($attempt, $delays.Count - 1)]
  $attempt++
  Note "restarting in ${d}s"
  Start-Sleep -Seconds $d
}
