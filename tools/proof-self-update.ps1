# proof-self-update.ps1
#
# Proves the 2.2.1 updater applies a newer build end to end, with the real
# launcher, the real server, the real updater stub and a real Inno installer:
#
#   1. builds two throwaway-AppId installers from the repo's .iss - the ancient
#      build (the built 2.2.1 exe) and a stand-in newer build (an exe built from
#      the same source with the version bumped to 2.2.2) - so the real install
#      and its shortcuts are never touched;
#   2. installs 2.2.1 into a proof folder and boots its launcher headless
#      (--no-open, no window on the desktop) on a spare 479x port;
#   3. serves a fake GitHub release pointing at the 2.2.2 installer from a
#      local HTTP server, and lets the app's own /api/update/apply do the
#      handoff (download, verify, pending.json, staged stub, server exit);
#   4. checks the launcher let the staged updater outlive its job (the 2.1.1 /
#      2.2.0 bug: the launcher's kill-on-close job killed the stub on exit),
#      the stub waited for the app pid, ran the installer with exit 0, the
#      version on disk changed to 2.2.2, the relaunched app booted and cleared
#      pending.json as "applied";
#   5. checks the %TEMP% copy was removed by the app on its next start and no
#      PowerShell cleanup helper was spawned (no categoryhopper-cleanup-*.ps1
#      and no 0x800700e8 in updater.log);
#   6. checks the real install (4780 listener and its registry key) is unchanged.
#
# Run: powershell -NoProfile -ExecutionPolicy Bypass -File tools\proof-self-update.ps1 `
#        -ExeNew <path to a 2.2.2-proof CategoryHopper.exe>

param(
  [string]$ExeOld = '',
  [string]$ExeNew = '',
  [string]$Iss = '',
  [string]$Iscc = '',
  [string]$WorkRoot = '',
  [int]$TestPort = 4796
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Split-Path -Parent $here
if (-not $ExeOld) { $ExeOld = Join-Path $repo 'dist\CategoryHopper.exe' }
if (-not $ExeNew) { $ExeNew = Join-Path (Split-Path -Parent $repo) 'proof222\CategoryHopper-2.2.2-proof.exe' }
if (-not $Iss) { $Iss = Join-Path $repo 'installer\CategoryHopper.iss' }
if (-not $Iscc) { $Iscc = Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe' }
if (-not $WorkRoot) { $WorkRoot = Join-Path (Split-Path -Parent $repo) 'proof221\self-update' }

$PROOF_APPID = '{{4D9A7C15-2E63-4B8F-A1C7-5F0D3E6B2A91}'
$PROOF_KEY = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{4D9A7C15-2E63-4B8F-A1C7-5F0D3E6B2A91}_is1'
$REAL_KEY = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{8F3A5C21-6B4D-4E9A-9C7E-2D1B4A6C8E30}_is1'

function Fail($msg) { Write-Host ('FAIL: ' + $msg); exit 1 }
function Ok($msg) { Write-Host ('ok   ' + $msg) }
function Hash-File($p) { (Get-FileHash -Algorithm SHA256 -LiteralPath $p).Hash.ToLower() }
function Version-Of($p) { (Get-Item -LiteralPath $p).VersionInfo.ProductVersion }
function Port-Listeners($port) { @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) }
function Get-State($port) {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:$port/api/state") -TimeoutSec 2
    if ($r.StatusCode -eq 200) { return ($r.Content | ConvertFrom-Json) }
  } catch { }
  return $null
}
function Wait-State($port, $sec, $pred) {
  for ($i = 0; $i -lt $sec * 4; $i++) {
    $s = Get-State $port
    if ($s -and (& $pred $s)) { return $s }
    Start-Sleep -Milliseconds 250
  }
  return $null
}

if (-not (Test-Path $ExeOld)) { Fail ("missing built exe: $ExeOld") }
if (-not (Test-Path $ExeNew)) { Fail ("missing newer proof exe: $ExeNew") }
$vOld = Version-Of $ExeOld
$vNew = Version-Of $ExeNew
if ($vOld -eq $vNew) { Fail ("the two exes have the same version ($vOld) - need an older and a newer build") }
Ok ("older build " + $vOld + " (" + (Hash-File $ExeOld).Substring(0,12) + "), newer build " + $vNew + " (" + (Hash-File $ExeNew).Substring(0,12) + ")")

# What must not change: the real 4780 listener and the real uninstall key.
$realListenBefore = @(Port-Listeners 4780 | ForEach-Object { "$($_.LocalAddress):$($_.OwningProcess)" } | Sort-Object)
$realKeyBefore = Test-Path $REAL_KEY

if (Test-Path $PROOF_KEY) { Remove-Item -Path $PROOF_KEY -Recurse -Force }
if (Test-Path $WorkRoot) { Remove-Item -Recurse -Force $WorkRoot }
New-Item -ItemType Directory -Path $WorkRoot -Force | Out-Null
$outDir = Join-Path $WorkRoot 'out'
$desktopDir = Join-Path $WorkRoot 'sandbox\Desktop'
$groupDir = Join-Path $WorkRoot 'sandbox\StartMenu\Programs\CategoryHopper'
$inst = Join-Path $WorkRoot 'installed\CategoryHopper'
$dataDir = Join-Path $WorkRoot 'data'
New-Item -ItemType Directory -Path $outDir, $desktopDir, $groupDir, $inst, $dataDir -Force | Out-Null

# ---- stand-in stages and installers ----------------------------------------
function New-Stage($name, $exe) {
  $stage = Join-Path $WorkRoot ('stage-' + $name)
  New-Item -ItemType Directory -Path $stage -Force | Out-Null
  Copy-Item -LiteralPath $exe -Destination (Join-Path $stage 'CategoryHopper.exe') -Force
  Copy-Item -LiteralPath (Join-Path $repo 'start.bat') -Destination (Join-Path $stage 'start.bat') -Force
  Copy-Item -LiteralPath (Join-Path $repo 'LICENSE') -Destination (Join-Path $stage 'LICENSE.txt') -Force
  Copy-Item -LiteralPath (Join-Path $repo 'README.md') -Destination (Join-Path $stage 'README.txt') -Force
  return $stage
}
function New-Setup($name, $version, $stage) {
  $log = Join-Path $outDir ('iscc-' + $name + '.log')
  $a = @(
    ('/DAppVersion=' + $version),
    ('/DAppId=' + $PROOF_APPID),
    ('/DStageDir=' + $stage),
    ('/DOutputDir=' + $outDir),
    ('/DOutputBaseFilename=CategoryHopper-proof-' + $name + '-setup'),
    ('/DDesktopDir=' + $desktopDir),
    ('/DGroupDir=' + $groupDir),
    '/DCreateUninstallRegKeyValue=yes',
    $Iss
  )
  & $Iscc @a | Out-File -FilePath $log -Encoding utf8
  if ($LASTEXITCODE -ne 0) { Get-Content $log | Write-Host; Fail ("ISCC failed for " + $name) }
  $p = Join-Path $outDir ('CategoryHopper-proof-' + $name + '-setup.exe')
  if (-not (Test-Path $p)) { Fail ("stand-in setup missing for " + $name) }
  return $p
}

$stageOld = New-Stage 'old' $ExeOld
$stageNew = New-Stage 'new' $ExeNew
$setupOld = New-Setup 'old' $vOld $stageOld
$setupNew = New-Setup 'new' $vNew $stageNew
Ok ("built throwaway-AppId stand-in installers: " + (Split-Path -Leaf $setupOld) + " and " + (Split-Path -Leaf $setupNew))

# ---- local release server (a fake GitHub "latest release") -----------------
$apiPort = 4797
$relJs = Join-Path $WorkRoot 'release-server.js'
@'
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const [port, installerPath, installerName, version] = process.argv.slice(2);
const bytes = fs.readFileSync(installerPath);
const sha = crypto.createHash('sha256').update(bytes).digest('hex');
http.createServer((req, res) => {
  if (req.url === '/releases/latest') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      tag_name: 'v' + version,
      name: 'CategoryHopper ' + version,
      html_url: 'https://github.com/Dolac84/CategoryHopper/releases/tag/v' + version,
      published_at: new Date().toISOString(),
      assets: [
        { name: installerName, browser_download_url: 'http://127.0.0.1:' + port + '/installer.exe', size: bytes.length, digest: 'sha256:' + sha },
        { name: 'CategoryHopper-' + version + '-portable.zip', browser_download_url: 'http://127.0.0.1:' + port + '/portable.zip', size: 1 }
      ]
    }));
    return;
  }
  if (req.url === '/installer.exe') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length });
    res.end(bytes);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('no');
}).listen(Number(port), '127.0.0.1');
'@ | Set-Content -Path $relJs -Encoding ascii

$tempBefore = @(Get-ChildItem -LiteralPath $env:TEMP -Filter 'categoryhopper-*' -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
$apiProc = $null
$launcher = Join-Path $inst 'CategoryHopper.exe'
$launcherPid = 0

try {
  # ---- install the older build ---------------------------------------------
  $l1 = Join-Path $outDir 'install-old.log'
  $p = Start-Process -FilePath $setupOld -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', ('/DIR="' + $inst + '"'), ('/LOG="' + $l1 + '"'), '/NOICONS', '/MERGETASKS=!desktopicon') -PassThru -Wait
  if ($p.ExitCode -ne 0) { Fail ("installing the older build exited " + $p.ExitCode) }
  if ((Hash-File $launcher) -ne (Hash-File $ExeOld)) { Fail 'installed exe is not the older build exe' }
  Ok ("installed the older build (" + $vOld + ") into a proof folder")

  # ---- local release server ------------------------------------------------
  $newName = 'CategoryHopper-' + $vNew + '-setup-win64.exe'
  $apiProc = Start-Process -FilePath 'node' -ArgumentList @($relJs, [string]$apiPort, $setupNew, $newName, $vNew) -PassThru -WindowStyle Hidden
  $apiUp = $false
  for ($i = 0; $i -lt 40; $i++) {
    try { $r = Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:$apiPort/releases/latest") -TimeoutSec 2; if ($r.StatusCode -eq 200) { $apiUp = $true; break } } catch { }
    Start-Sleep -Milliseconds 250
  }
  if (-not $apiUp) { Fail 'local release server did not come up' }
  Ok ("local release server on $apiPort offering v$vNew")

  # ---- boot the older build's launcher headless ----------------------------
  $env:CATEGORYHOPPER_PORT = [string]$TestPort
  $env:TCS_DATA_DIR = $dataDir
  $env:CATEGORYHOPPER_NO_OPEN = '1'
  $env:CATEGORYHOPPER_NO_PRESENCE_EXIT = '1'
  $env:CH_UPDATE_NO_BROWSER = '1'
  $env:CH_UPDATE_API = "http://127.0.0.1:$apiPort/releases/latest"
  $env:CH_UPDATE_TTL_MS = '0'
  $env:CH_UPDATE_FLOOR_MS = '0'
  $env:CH_UPDATE_SKIP_MS = '0'
  $env:CH_UPDATER_EXIT_WAIT_MS = '20000'
  $env:CH_UPDATER_SETTLE_MS = '200'

  $lpProc = Start-Process -FilePath $launcher -PassThru -WindowStyle Hidden
  $launcherPid = $lpProc.Id
  $st = Wait-State $TestPort 40 ({ param($s) $s.app -and $s.app.version -eq $vOld })
  if (-not $st) {
    foreach ($f in 'launcher.log','server-console.log','server.log') {
      $fp = Join-Path $dataDir $f
      if (Test-Path $fp) { Write-Host ("--- " + $f); Get-Content $fp | Select-Object -Last 30 | Write-Host }
    }
    Fail ("the older build's launcher did not serve /api/state on $TestPort")
  }
  Ok ("older build serving on $TestPort (launcher pid $launcherPid, version " + $st.app.version + ")")

  # ---- the app's own update check and apply --------------------------------
  $chk = (Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:$TestPort/api/update/check?force=1") -TimeoutSec 20).Content | ConvertFrom-Json
  if (-not ($chk.available -eq $true -and $chk.latest -eq $vNew -and $chk.assetName -eq $newName -and $chk.assetSha256)) {
    Fail ("update check did not offer v" + $vNew + ": " + ($chk | ConvertTo-Json -Compress))
  }
  Ok ("update check offers v$vNew with asset $newName and a sha256 digest")

  $applyRes = Invoke-WebRequest -UseBasicParsing -Method Post -Uri ("http://127.0.0.1:$TestPort/api/update/apply") -TimeoutSec 120
  $ans = $applyRes.Content | ConvertFrom-Json
  if (-not ($applyRes.StatusCode -eq 200 -and $ans.ok -eq $true -and $ans.restarting -eq $true -and $ans.version -eq $vNew)) {
    Fail ("/api/update/apply did not answer ok: " + ($ans | ConvertTo-Json -Compress))
  }
  Ok ("/api/update/apply answered ok (updater pid " + $ans.updaterPid + ")")

  # The old launcher must exit on its own (its server exited to hand off) and
  # must NOT kill the staged updater.
  $lpProc.WaitForExit(20000) | Out-Null
  if (-not $lpProc.HasExited) { Fail 'the older launcher did not exit after the handoff' }
  Ok ("older launcher exited (code " + $lpProc.ExitCode + ")")

  # ---- wait for the installer, the relaunch and the new version -------------
  $st2 = Wait-State $TestPort 150 ({ param($s) $s.app -and $s.app.version -eq $vNew })
  if (-not $st2) {
    $logPath = Join-Path $dataDir 'updates\updater.log'
    if (Test-Path $logPath) { Get-Content $logPath | Write-Host }
    Fail ("the app did not come back as v$vNew on $TestPort")
  }
  Ok ("the app is back on $TestPort reporting " + $st2.app.version)
  $newLauncherPid = $st2.pid

  # ---- what the update actually did ----------------------------------------
  $instHash = Hash-File $launcher
  if ($instHash -ne (Hash-File $ExeNew)) { Fail ("installed exe is not the newer build (got " + $instHash.Substring(0,12) + ")") }
  Ok ("installed CategoryHopper.exe is the newer build (sha256 " + $instHash.Substring(0,16) + "...)")

  $pkgFile = Join-Path $inst 'runtime\app\package.json'
  if (-not (Test-Path $pkgFile)) { Fail 'runtime\app\package.json was not unpacked - the tree has no version file' }
  $pkg = Get-Content -Raw $pkgFile | ConvertFrom-Json
  if ($pkg.version -ne $vNew) { Fail ("runtime\app\package.json says " + $pkg.version + ", expected " + $vNew) }
  Ok ("runtime\app\package.json on disk says " + $pkg.version)

  $pendOut = (Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:$TestPort/api/update/pending") -TimeoutSec 10).Content | ConvertFrom-Json
  $pendFile = Join-Path $dataDir 'updates\pending.json'
  if (-not ($pendOut.outcome -and $pendOut.outcome.status -eq 'applied')) { Fail ("the new app's verdict is not applied: " + ($pendOut | ConvertTo-Json -Compress)) }
  if (Test-Path $pendFile) { Fail 'pending.json was not cleared after the applied verdict' }
  Ok 'next-boot verdict: applied, and pending.json was cleared'

  $updLog = Get-Content -Raw (Join-Path $dataDir 'updates\updater.log')
  if ($updLog -notmatch [regex]::Escape("app pid ") -or $updLog -notmatch 'installer finished with code 0') {
    Write-Host $updLog
    Fail 'updater.log does not show the app pid going and the installer exiting 0'
  }
  if ($updLog -match '0x800700e8|2147942632|error 214794|when launching') { Write-Host $updLog; Fail 'updater.log contains the old spawn error' }
  if ($updLog -match 'cleanup helper parked') { Write-Host $updLog; Fail 'updater.log still shows a PowerShell cleanup helper being parked' }
  Ok 'updater.log: waited for the app pid, installer exit 0, no PowerShell helper, no 0x800700e8'

  $instLog = Join-Path $dataDir 'updates\install.log'
  if (-not (Test-Path $instLog)) { Fail 'the installer wrote no install.log - it did not run' }
  Ok 'the real Inno installer ran (data\updates\install.log written)'

  $launcherLog = Get-Content -Raw (Join-Path $dataDir 'launcher.log')
  if ($launcherLog -notmatch 'update handoff in progress: leaving the staged updater to finish') {
    Write-Host $launcherLog
    Fail 'launcher.log does not show the launcher leaving the updater running on the handoff'
  }
  Ok 'launcher.log: the launcher saw the handoff and left the staged updater running'

  # %TEMP%: the staged copy went away, and no new PowerShell cleanup script appeared.
  $leftNow = @(Get-ChildItem -LiteralPath $env:TEMP -Filter 'categoryhopper-*' -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
  $newOnes = @($leftNow | Where-Object { $tempBefore -notcontains $_ })
  $newStaged = @($newOnes | Where-Object { $_ -like 'categoryhopper-updater-*' })
  $newPs1 = @($newOnes | Where-Object { $_ -like 'categoryhopper-cleanup-*' })
  $cleanupFile = Join-Path $dataDir 'updates\cleanup.json'
  if ($newStaged.Count -gt 0) { Fail ("staged %TEMP% copies left behind: " + ($newStaged -join ', ')) }
  if ($newPs1.Count -gt 0) { Fail ("PowerShell cleanup scripts were created in %TEMP%: " + ($newPs1 -join ', ')) }
  if (Test-Path $cleanupFile) { Fail 'cleanup.json was not emptied after the sweep' }
  Ok 'the app deleted the staged %TEMP% copy on its next start; no cleanup .ps1 was spawned'

  # ---- real install untouched ----------------------------------------------
  $realListenAfter = @(Port-Listeners 4780 | ForEach-Object { "$($_.LocalAddress):$($_.OwningProcess)" } | Sort-Object)
  if (($realListenBefore -join ',') -ne ($realListenAfter -join ',')) { Fail 'the real 4780 listener changed during the proof' }
  if ((Test-Path $REAL_KEY) -ne $realKeyBefore) { Fail 'the real uninstall key changed during the proof' }
  Ok 'real install (4780 listener and its registry key) unchanged'
}
finally {
  foreach ($v in 'CATEGORYHOPPER_PORT','TCS_DATA_DIR','CATEGORYHOPPER_NO_OPEN','CATEGORYHOPPER_NO_PRESENCE_EXIT','CH_UPDATE_NO_BROWSER','CH_UPDATE_API','CH_UPDATE_TTL_MS','CH_UPDATE_FLOOR_MS','CH_UPDATE_SKIP_MS','CH_UPDATER_EXIT_WAIT_MS','CH_UPDATER_SETTLE_MS') {
    Remove-Item ("Env:" + $v) -ErrorAction SilentlyContinue
  }
  if ($apiProc) { Stop-Process -Id $apiProc.Id -Force -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($WorkRoot, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  $unins = Get-ChildItem -LiteralPath $inst -Filter 'unins*.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($unins) { $p = Start-Process -FilePath $unins.FullName -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART') -PassThru -Wait; Ok ("stand-in uninstalled (exit " + $p.ExitCode + ")") }
  if (Test-Path $PROOF_KEY) { Remove-Item -Path $PROOF_KEY -Recurse -Force }
  if (Test-Path $WorkRoot) { Remove-Item -Recurse -Force $WorkRoot -ErrorAction SilentlyContinue }
}

Write-Host 'ALL PASS self-update proof'
