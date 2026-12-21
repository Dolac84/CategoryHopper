# proof-stale-upgrade.ps1
#
# Proves the 2.1.1 installer gets past a leftover 2.0.0-style process:
#   - compiles a real Inno stand-in from the repo's CategoryHopper.iss with a
#     throwaway AppId (the real install and its shortcuts are never touched);
#   - installs it, boots it once headless so runtime\ exists;
#   - plants a running CategoryHopper.exe + node.exe from that folder (the
#     exact leftover: launcher started --no-open, node server on a test port);
#   - installs over the same folder silently: the installer must end both
#     processes itself, succeed (exit 0), and put the real exe in place;
#   - checks the real install (port 4780 process + its registry key) is
#     unchanged, then uninstalls the stand-in and removes the proof key.
#
# Run: powershell -NoProfile -ExecutionPolicy Bypass -File tools\proof-stale-upgrade.ps1

param(
  [string]$Exe = '',
  [string]$Iss = '',
  [string]$Iscc = '',
  [string]$WorkRoot = '',
  [int]$TestPort = 4799
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Split-Path -Parent $here
if (-not $Exe) { $Exe = Join-Path $repo 'dist\CategoryHopper.exe' }
if (-not $Iss) { $Iss = Join-Path $repo 'installer\CategoryHopper.iss' }
if (-not $Iscc) { $Iscc = Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe' }
if (-not $WorkRoot) { $WorkRoot = Join-Path (Split-Path -Parent $repo) 'proof211\stale-upgrade' }

$PROOF_APPID = '{{7E4C2B91-6A3D-4F58-9B11-2D8E5C7A4F63}'
$PROOF_KEY = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{7E4C2B91-6A3D-4F58-9B11-2D8E5C7A4F63}_is1'
$REAL_KEY = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{8F3A5C21-6B4D-4E9A-9C7E-2D1B4A6C8E30}_is1'

function Fail($msg) { Write-Host ('FAIL: ' + $msg); exit 1 }
function Ok($msg) { Write-Host ('ok   ' + $msg) }
function Hash-File($p) { (Get-FileHash -Algorithm SHA256 -LiteralPath $p).Hash.ToLower() }
function Wait-Up($port, $sec) {
  for ($i = 0; $i -lt $sec * 2; $i++) {
    try { $r = Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:$port/api/state") -TimeoutSec 2; if ($r.StatusCode -eq 200) { return $true } } catch { }
    Start-Sleep -Milliseconds 500
  }
  return $false
}
function Port-Listeners($port) { @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) }

if (-not (Test-Path $Exe)) { Fail ("missing exe: $Exe") }
$stage = Join-Path $repo 'stage\CategoryHopper'
if (-not (Test-Path (Join-Path $stage 'CategoryHopper.exe'))) { Fail 'stage\CategoryHopper is missing - run installer\stage.cmd first' }

# Snapshot what must not change: the real 4780 server process and real key.
$realListenBefore = @(Port-Listeners 4780 | ForEach-Object { "$($_.LocalAddress):$($_.OwningProcess)" } | Sort-Object)
$realKeyBefore = Test-Path $REAL_KEY

if (Test-Path $PROOF_KEY) { Remove-Item -Path $PROOF_KEY -Recurse -Force }
if (Test-Path $WorkRoot) { Remove-Item -Recurse -Force $WorkRoot }
New-Item -ItemType Directory -Path $WorkRoot -Force | Out-Null
$outDir = Join-Path $WorkRoot 'out'
$desktopDir = Join-Path $WorkRoot 'sandbox\Desktop'
$groupDir = Join-Path $WorkRoot 'sandbox\StartMenu\Programs\CategoryHopper'
$inst = Join-Path $WorkRoot 'installed\CategoryHopper'
New-Item -ItemType Directory -Path $outDir, $desktopDir, $groupDir, $inst -Force | Out-Null

$newHash = Hash-File $Exe
$log = Join-Path $outDir 'standin.iscc.log'
$a = @(
  '/DAppVersion=2.1.1',
  ('/DAppId=' + $PROOF_APPID),
  ('/DStageDir=' + $stage),
  ('/DOutputDir=' + $outDir),
  '/DOutputBaseFilename=CategoryHopper-proof-2.1.1-setup',
  ('/DDesktopDir=' + $desktopDir),
  ('/DGroupDir=' + $groupDir),
  '/DCreateUninstallRegKeyValue=yes',
  $Iss
)
& $Iscc @a | Out-File -FilePath $log -Encoding utf8
if ($LASTEXITCODE -ne 0) { Get-Content $log | Write-Host; Fail 'ISCC failed' }
$setup = Join-Path $outDir 'CategoryHopper-proof-2.1.1-setup.exe'
if (-not (Test-Path $setup)) { Fail 'stand-in setup missing' }
Ok 'built throwaway-AppId stand-in installer from the repo .iss'

function Run-Setup($tag) {
  $l = Join-Path $outDir ("install-" + $tag + ".log")
  $args = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', ('/DIR="' + $inst + '"'), ('/LOG="' + $l + '"'), '/NOICONS', '/MERGETASKS=!desktopicon')
  $p = Start-Process -FilePath $setup -ArgumentList $args -PassThru -Wait
  return @{ Code = $p.ExitCode; Log = $l }
}

try {
  $r1 = Run-Setup 'first'
  if ($r1.Code -ne 0) { Fail ("first install exit " + $r1.Code) }
  if (-not (Test-Path (Join-Path $inst 'CategoryHopper.exe'))) { Fail 'first install put no exe in place' }

  # Unpack runtime and leave a running launcher + node server (the leftover).
  $env:CATEGORYHOPPER_PORT = [string]$TestPort
  $env:TCS_DATA_DIR = Join-Path $inst 'data'
  $env:CATEGORYHOPPER_NO_OPEN = '1'
  $lp = (Start-Process -FilePath (Join-Path $inst 'CategoryHopper.exe') -PassThru -WindowStyle Hidden).Id
  if (-not (Wait-Up $TestPort 40)) { Stop-Process -Id $lp -Force -ErrorAction SilentlyContinue; Fail 'planted launcher did not serve /api/state' }
  $node = @(Get-CimInstance Win32_Process -Filter ("ParentProcessId=" + $lp + " AND Name='node.exe'"))
  if ($node.Count -lt 1) { Stop-Process -Id $lp -Force -ErrorAction SilentlyContinue; Fail 'planted launcher has no node child' }
  $nodePid = $node[0].ProcessId
  Ok ("planted leftover: CategoryHopper.exe pid $lp + node.exe pid $nodePid on port $TestPort")

  # The upgrade over the running folder.
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $r2 = Run-Setup 'upgrade'
  $sw.Stop()
  if ($r2.Code -ne 0) {
    $keep = Join-Path (Split-Path -Parent $WorkRoot) 'last-failed-upgrade.log'
    Copy-Item -LiteralPath $r2.Log -Destination $keep -Force -ErrorAction SilentlyContinue
    Get-Content -LiteralPath $r2.Log -Tail 60 | Write-Host
    Fail ("upgrade over a running leftover exit " + $r2.Code + " (log copied to " + $keep + ")")
  }
  Ok ("upgrade over the running leftover exited 0 in " + [math]::Round($sw.Elapsed.TotalSeconds, 1) + " s")

  Start-Sleep -Milliseconds 800
  if (Get-Process -Id $lp -ErrorAction SilentlyContinue) { Stop-Process -Id $lp -Force -ErrorAction SilentlyContinue; Fail 'old launcher still running after the upgrade' }
  if (Get-Process -Id $nodePid -ErrorAction SilentlyContinue) { Stop-Process -Id $nodePid -Force -ErrorAction SilentlyContinue; Fail 'old node child still running after the upgrade' }
  if (Port-Listeners $TestPort) { Fail ("port $TestPort still listening after the upgrade") }
  Ok 'installer ended the leftover launcher and node child; test port free'

  $instHash = Hash-File (Join-Path $inst 'CategoryHopper.exe')
  if ($instHash -ne $newHash) { Fail 'installed exe is not the built 2.1.1 exe' }
  Ok 'installed exe matches the built 2.1.1 exe (sha256)'

  $logText = Get-Content -Raw $r2.Log
  if ($logText -notmatch 'leftover process: found ' + $lp + ' CategoryHopper') { Fail 'install log did not record the found launcher' }
  if ($logText -notmatch 'leftover process: ended ' + $lp + ' CategoryHopper') { Fail 'install log did not record the ended launcher' }
  if ($logText -notmatch 'leftover process: ended ' + $nodePid + ' node') { Fail 'install log did not record the ended node child' }
  Ok 'install log names what it found and ended (launcher pid + node pid)'

  # Real install untouched.
  $realListenAfter = @(Port-Listeners 4780 | ForEach-Object { "$($_.LocalAddress):$($_.OwningProcess)" } | Sort-Object)
  if (($realListenBefore -join ',') -ne ($realListenAfter -join ',')) { Fail 'the real 4780 listener changed during the proof' }
  if ((Test-Path $REAL_KEY) -ne $realKeyBefore) { Fail 'the real uninstall key changed during the proof' }
  Ok 'real install (4780 listener and its registry key) unchanged'
}
finally {
  Remove-Item Env:CATEGORYHOPPER_NO_OPEN -ErrorAction SilentlyContinue
  # Stop anything the proof started that is still running from the proof folder.
  Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($WorkRoot, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  # Uninstall the stand-in and drop its key.
  $unins = Get-ChildItem -LiteralPath $inst -Filter 'unins*.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($unins) { $p = Start-Process -FilePath $unins.FullName -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART') -PassThru -Wait; Ok ("stand-in uninstalled (exit " + $p.ExitCode + ")") }
  if (Test-Path $PROOF_KEY) { Remove-Item -Path $PROOF_KEY -Recurse -Force }
  if (Test-Path $WorkRoot) { Remove-Item -Recurse -Force $WorkRoot -ErrorAction SilentlyContinue }
}

Write-Host 'ALL PASS stale-upgrade proof'
