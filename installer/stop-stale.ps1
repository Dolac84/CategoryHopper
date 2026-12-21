# CategoryHopper installer helper: end leftover CategoryHopper / Node processes
# that live in the install folder being upgraded, before the installer writes
# over them.
#
# 2.0.0 could leave its launcher and Node server running after the browser
# window closed. An installer then met a process holding CategoryHopper.exe,
# and Inno's own "close applications" step could not close it (the launcher has
# no window), so the upgrade stopped. This stops only processes whose image is
# inside the target folder; any other copy is left alone.
#
# Output: one line per process to -Out ("found"/"ended"/"failed"/"still"), or
# "none". Exit 0 when nothing is left, 2 when something could not be stopped.

param(
  [Parameter(Mandatory = $true)][string]$Root,
  [Parameter(Mandatory = $true)][string]$Out
)

$ErrorActionPreference = 'Continue'
$root = [System.IO.Path]::GetFullPath($Root).TrimEnd('\')
$lines = New-Object 'System.Collections.Generic.List[string]'

function Get-Stale {
  Get-Process -ErrorAction SilentlyContinue | Where-Object {
    $p = $_
    $path = $null
    try { $path = $p.Path } catch { $path = $null }
    if (-not $path) { return $false }
    if (-not $path.StartsWith($root + '\', [System.StringComparison]::OrdinalIgnoreCase)) { return $false }
    return ($p.ProcessName -ieq 'CategoryHopper') -or ($p.ProcessName -ieq 'node')
  }
}

$stale = @(Get-Stale)
if ($stale.Count -eq 0) {
  $lines.Add('none')
  Set-Content -LiteralPath $Out -Value $lines -Encoding UTF8
  exit 0
}

foreach ($p in $stale) {
  $lines.Add(('found ' + $p.Id + ' ' + $p.ProcessName + ' ' + $p.Path))
  try {
    Stop-Process -Id $p.Id -Force -ErrorAction Stop
    $lines.Add(('ended ' + $p.Id + ' ' + $p.ProcessName))
  } catch {
    $lines.Add(('failed ' + $p.Id + ' ' + $p.ProcessName + ' ' + $p.Path + ' :: ' + $_.Exception.Message))
  }
}

Start-Sleep -Milliseconds 500
$left = @(Get-Stale)
foreach ($p in $left) {
  $lines.Add(('still ' + $p.Id + ' ' + $p.ProcessName + ' ' + $p.Path))
}

Set-Content -LiteralPath $Out -Value $lines -Encoding UTF8
if ($left.Count -gt 0) { exit 2 } else { exit 0 }
