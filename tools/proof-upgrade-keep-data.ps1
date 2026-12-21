# proof-upgrade-keep-data.ps1
#
# Proves the installer upgrade path without touching the real install:
#   - compiles a real Inno stand-in for 2.0.0 and 2.1.0 with a throwaway AppId,
#     shortcuts redirected into the sandbox, and the same CategoryHopper.iss;
#   - installs 2.0.0, boots it once so runtime\ exists, then plants the user's
#     settings.json / category-map.json / twitch-link.enc and hashes them;
#   - installs 2.1.0 over the same folder: the old version's files and runtime\
#     are removed, the new exe is in place, and every user data hash is equal;
#   - boots 2.1.0 headless and confirms /api/state says 2.1.0;
#   - installs 2.1.0 into a SECOND folder while 2.0.0 exists in a first folder
#     and confirms the first folder is left alone;
#   - uninstalls and confirms data\ survives, no process/port is left, and the
#     real install's registry entry and shortcuts are unchanged.
#
# Run: powershell -NoProfile -ExecutionPolicy Bypass -File tools\proof-upgrade-keep-data.ps1

param(
  [string]$NewExe = '',
  [string]$NewIss = '',
  [string]$OldZip = '',
  [string]$Iscc = '',
  [string]$WorkRoot = ''
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Split-Path -Parent $here
if (-not $NewExe) { $NewExe = Join-Path $repo 'dist\CategoryHopper.exe' }
if (-not $NewIss) { $NewIss = Join-Path $repo 'installer\CategoryHopper.iss' }
if (-not $Iscc) { $Iscc = Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe' }
if (-not $WorkRoot) { $WorkRoot = Join-Path (Split-Path -Parent $repo) 'upgrade-proof' }
$oldZipUrl = 'https://github.com/Dolac84/CategoryHopper/releases/download/v2.0.0/CategoryHopper-2.0.0-portable.zip'

$PROOF_APPID = '{{7E4C2B91-6A3D-4F58-9B11-2D8E5C7A4F63}'
$PROOF_KEY = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{7E4C2B91-6A3D-4F58-9B11-2D8E5C7A4F63}_is1'
$REAL_KEY = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{8F3A5C21-6B4D-4E9A-9C7E-2D1B4A6C8E30}_is1'

function Fail($msg) {
  Write-Host ('FAIL: ' + $msg)
  exit 1
}
function Hash-File($p) { (Get-FileHash -Algorithm SHA256 -LiteralPath $p).Hash.ToLower() }
function Find-Uninstaller($dir) {
  $u = Get-ChildItem -LiteralPath $dir -Filter 'unins*.exe' -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1
  if (-not $u) { Fail ("no uninstaller found in $dir") }
  return $u.FullName
}
function Norm-Path($p) {
  if (-not $p) { return '' }
  return $p.Trim().TrimEnd('\').ToLower()
}
function Read-RealProfile() {
  $desk = @(Get-ChildItem (Join-Path $env:USERPROFILE 'Desktop') -Filter '*CategoryHopper*' -ErrorAction SilentlyContinue | ForEach-Object FullName | Sort-Object)
  $menu = @(Get-ChildItem (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs') -Filter '*CategoryHopper*' -Recurse -ErrorAction SilentlyContinue | ForEach-Object FullName | Sort-Object)
  $key = $null
  if (Test-Path $REAL_KEY) {
    $v = Get-ItemProperty $REAL_KEY
    $key = @($v.DisplayVersion, $v.InstallLocation, $v.UninstallString) -join '|'
  }
  return @{ Desk = ($desk -join ';'); Menu = ($menu -join ';'); Key = [string]$key }
}
function Start-Boot($exe, $dir, $port) {
  $env:CATEGORYHOPPER_PORT = [string]$port
  $env:CATEGORYHOPPER_NO_OPEN = '1'
  $env:TCS_DATA_DIR = Join-Path $dir 'data'
  $p = Start-Process -FilePath $exe -PassThru -WindowStyle Hidden
  $state = $null
  for ($i = 0; $i -lt 120; $i++) {
    Start-Sleep -Milliseconds 500
    try {
      $r = Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:$port/api/state") -TimeoutSec 2
      if ($r.StatusCode -eq 200) { $state = $r.Content | ConvertFrom-Json; break }
    } catch { }
  }
  if (-not $state) {
    & taskkill /PID $p.Id /T /F | Out-Null
    Fail ("no /api/state on port $port from $exe")
  }
  & taskkill /PID $p.Id /T /F | Out-Null
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 300
    $listen = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    if (-not $listen) { break }
  }
  return $state
}
function Run-Setup($setup, $dir, $log) {
  $args = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', ('/DIR="' + $dir + '"'), ('/LOG="' + $log + '"'), '/NOICONS', '/MERGETASKS=!desktopicon')
  return Start-Process -FilePath $setup -ArgumentList $args -PassThru -Wait
}
function Build-StandIn($version, $stage, $outName, $outDir, $desktopDir, $groupDir) {
  $log = Join-Path $outDir ($outName + '.iscc.log')
  $a = @(
    ('/DAppVersion=' + $version),
    ('/DAppId=' + $PROOF_APPID),
    ('/DStageDir=' + $stage),
    ('/DOutputDir=' + $outDir),
    ('/DOutputBaseFilename=' + $outName),
    ('/DDesktopDir=' + $desktopDir),
    ('/DGroupDir=' + $groupDir),
    '/DCreateUninstallRegKeyValue=yes',
    $NewIss
  )
  & $Iscc @a | Out-File -FilePath $log -Encoding utf8
  if ($LASTEXITCODE -ne 0) {
    Get-Content $log | Write-Host
    Fail ("ISCC failed for $outName")
  }
  $setup = Join-Path $outDir ($outName + '.exe')
  if (-not (Test-Path $setup)) { Fail ("stand-in installer missing: $setup") }
  return $setup
}

$realBefore = Read-RealProfile
$newHash = Hash-File $NewExe

if (Test-Path $PROOF_KEY) { Remove-Item -Path $PROOF_KEY -Recurse -Force }
if (Test-Path $WorkRoot) { Remove-Item -Recurse -Force $WorkRoot }
New-Item -ItemType Directory -Path $WorkRoot -Force | Out-Null
$outDir = Join-Path $WorkRoot 'out'
$desktopDir = Join-Path $WorkRoot 'sandbox\Desktop'
$groupDir = Join-Path $WorkRoot 'sandbox\StartMenu\Programs\CategoryHopper'
New-Item -ItemType Directory -Path $outDir, $desktopDir, $groupDir -Force | Out-Null

Write-Host ('work: ' + $WorkRoot)
Write-Host ('new exe: {0} bytes, sha256 {1}' -f (Get-Item $NewExe).Length, $newHash)

# ---- old 2.0.0 payload from the public portable release -------------------
$oldZipPath = $OldZip
if (-not $oldZipPath) { $oldZipPath = Join-Path $WorkRoot 'CategoryHopper-2.0.0-portable.zip' }
if (-not (Test-Path $oldZipPath)) {
  Write-Host 'downloading the 2.0.0 portable release...'
  Invoke-WebRequest -UseBasicParsing -Uri $oldZipUrl -OutFile $oldZipPath
}
$oldExtract = Join-Path $WorkRoot 'old-extract'
Expand-Archive -LiteralPath $oldZipPath -DestinationPath $oldExtract -Force
$oldExe = Join-Path $oldExtract 'CategoryHopper\CategoryHopper.exe'
if (-not (Test-Path $oldExe)) { Fail 'old portable zip did not contain CategoryHopper\CategoryHopper.exe' }

# ---- two stages -----------------------------------------------------------
$oldStage = Join-Path $WorkRoot 'old-stage'
$newStage = Join-Path $WorkRoot 'new-stage'
Copy-Item -Recurse -Force (Join-Path $oldExtract 'CategoryHopper') $oldStage
New-Item -ItemType Directory -Path $newStage -Force | Out-Null
Copy-Item $NewExe (Join-Path $newStage 'CategoryHopper.exe') -Force
Copy-Item (Join-Path $repo 'start.bat') (Join-Path $newStage 'start.bat') -Force
Copy-Item (Join-Path $repo 'LICENSE') (Join-Path $newStage 'LICENSE.txt') -Force
Copy-Item (Join-Path $repo 'README.md') (Join-Path $newStage 'README.txt') -Force

$oldSetup = Build-StandIn '2.0.0' $oldStage 'CategoryHopper-proof-2.0.0-setup' $outDir $desktopDir $groupDir
$newSetup = Build-StandIn '2.1.1' $newStage 'CategoryHopper-proof-2.1.1-setup' $outDir $desktopDir $groupDir
Write-Host ('stand-ins: ' + (Split-Path -Leaf $oldSetup) + ' / ' + (Split-Path -Leaf $newSetup))

# ---- case 1: same folder upgrade keeps data and removes old runtime -------
$appA = Join-Path $WorkRoot 'app-a'
$p = Run-Setup $oldSetup $appA (Join-Path $WorkRoot 'a-old-install.log')
if ($p.ExitCode -ne 0) { Fail ("2.0.0 install exit $($p.ExitCode)") }
if (-not (Test-Path (Join-Path $appA 'CategoryHopper.exe'))) { Fail 'old exe not installed' }

$stOld = Start-Boot (Join-Path $appA 'CategoryHopper.exe') $appA 4794
Write-Host ('old on same-folder: /api/state version ' + $stOld.app.version)
if ($stOld.app.version -ne '2.0.0') { Fail ('old version wrong: ' + $stOld.app.version) }
if (-not (Test-Path (Join-Path $appA 'runtime\node.exe'))) { Fail 'old runtime was not unpacked' }

$dataA = Join-Path $appA 'data'
New-Item -ItemType Directory -Path $dataA -Force | Out-Null
$userFiles = @{
  'settings.json' = '{"defaultCategory":"justChatting","watchOn":true,"update":{"checkOnLaunch":false,"checkDaily":true},"userMarker":"keep-me-A"}'
  'category-map.json' = '{"entries":{"440":{"gameId":"1","name":"Team Fortress 2","via":"auto"},"999":{"gameId":"2","name":"Proof Game","via":"manual"}}}'
  'twitch-link.enc' = [Convert]::ToBase64String([byte[]](1..96 | ForEach-Object { $_ % 251 }))
}
$beforeHash = @{}
foreach ($k in $userFiles.Keys) {
  [IO.File]::WriteAllText((Join-Path $dataA $k), $userFiles[$k], (New-Object System.Text.UTF8Encoding($false)))
  $beforeHash[$k] = Hash-File (Join-Path $dataA $k)
}

$p = Run-Setup $newSetup $appA (Join-Path $WorkRoot 'a-new-install.log')
if ($p.ExitCode -ne 0) { Fail ("2.1.1 upgrade exit $($p.ExitCode)") }

$afterHash = @{}
foreach ($k in $userFiles.Keys) { $afterHash[$k] = Hash-File (Join-Path $dataA $k) }
$dataOk = $true
foreach ($k in $userFiles.Keys) { if ($afterHash[$k] -ne $beforeHash[$k]) { $dataOk = $false; Write-Host ("  changed: $k") } }
if (-not $dataOk) { Fail 'user data changed across the same-folder upgrade' }
Write-Host 'ok   user data files are byte-identical across the 2.0.0 -> 2.1.1 upgrade'

$instExe = Join-Path $appA 'CategoryHopper.exe'
if ((Hash-File $instExe) -ne $newHash) { Fail 'installed 2.1.1 exe is not the built exe' }
Write-Host 'ok   installed exe matches the built 2.1.1 exe'

if (Test-Path (Join-Path $appA 'runtime')) {
  Fail 'previous runtime\ was not removed by the same-folder upgrade'
}
Write-Host 'ok   previous runtime\ was removed before the new version unpacked'

if (-not (Test-Path $PROOF_KEY)) { Fail 'proof AppId uninstall key missing after upgrade' }
$reg = Get-ItemProperty $PROOF_KEY
if ((Norm-Path $reg.InstallLocation) -ne (Norm-Path $appA)) { Fail ('uninstall key points at ' + $reg.InstallLocation) }
Write-Host ('ok   one uninstall entry points at the same folder (DisplayVersion ' + $reg.DisplayVersion + ')')

$stNew = Start-Boot $instExe $appA 4794
Write-Host ('new on same-folder: /api/state version ' + $stNew.app.version)
if ($stNew.app.version -ne '2.1.1') { Fail ('new version wrong: ' + $stNew.app.version) }
foreach ($k in $userFiles.Keys) {
  if ((Hash-File (Join-Path $dataA $k)) -ne $beforeHash[$k]) { Fail ("user data changed after boot: $k") }
}
Write-Host 'ok   new exe boots on the upgraded folder and data is still byte-identical'

$up = Start-Process -FilePath (Find-Uninstaller $appA) -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART' -PassThru -Wait
if ($up.ExitCode -ne 0) { Fail ("uninstall exit $($up.ExitCode)") }
foreach ($k in $userFiles.Keys) {
  if ((Hash-File (Join-Path $dataA $k)) -ne $beforeHash[$k]) { Fail ("user data changed on uninstall: $k") }
}
if (Test-Path (Join-Path $appA 'runtime')) { Fail 'runtime\ survived uninstall' }
if (Test-Path $PROOF_KEY) { Fail 'proof uninstall key survived uninstall' }
Write-Host 'ok   uninstall keeps data\ byte-identical and removes the program/runtime'

# ---- case 2: a different folder is NOT an upgrade --------------------------
$appB = Join-Path $WorkRoot 'app-b'
$appC = Join-Path $WorkRoot 'app-c'
$p = Run-Setup $oldSetup $appB (Join-Path $WorkRoot 'b-old-install.log')
if ($p.ExitCode -ne 0) { Fail ("app-b old install exit $($p.ExitCode)") }
$dataB = Join-Path $appB 'data'
New-Item -ItemType Directory -Path $dataB -Force | Out-Null
$markerB = Join-Path $dataB 'category-map.json'
[IO.File]::WriteAllText($markerB, '{"entries":{"777":{"gameId":"9","name":"Other Copy","via":"manual"}}}', (New-Object System.Text.UTF8Encoding($false)))
$hashB = Hash-File $markerB

$p = Run-Setup $newSetup $appC (Join-Path $WorkRoot 'c-new-install.log')
if ($p.ExitCode -ne 0) { Fail ("app-c new install exit $($p.ExitCode)") }
if (-not (Test-Path (Join-Path $appB 'CategoryHopper.exe'))) { Fail 'different-folder install deleted the other copy' }
if ((Hash-File (Join-Path $appC 'CategoryHopper.exe')) -ne $newHash) { Fail 'app-c does not hold the new exe' }
Write-Host 'ok   installing 2.1.1 into a second folder leaves the first folder alone'

$regC = Get-ItemProperty $PROOF_KEY
if ((Norm-Path $regC.InstallLocation) -ne (Norm-Path $appC)) { Fail 'new install registry key does not point at app-c' }
$upC = Start-Process -FilePath (Find-Uninstaller $appC) -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART' -PassThru -Wait
if ($upC.ExitCode -ne 0) { Fail ("app-c uninstall exit $($upC.ExitCode)") }
$upB = Start-Process -FilePath (Find-Uninstaller $appB) -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART' -PassThru -Wait
if ($upB.ExitCode -ne 0) { Fail ("app-b uninstall exit $($upB.ExitCode)") }
if ((Hash-File $markerB) -ne $hashB) { Fail 'the other copy lost its data' }
Write-Host 'ok   both copies uninstalled with their data intact'

# ---- cleanup and profile guards -------------------------------------------
if (Test-Path $PROOF_KEY) { Remove-Item -Path $PROOF_KEY -Recurse -Force -ErrorAction SilentlyContinue }
$realAfter = Read-RealProfile
if ($realAfter.Desk -ne $realBefore.Desk -or $realAfter.Menu -ne $realBefore.Menu) {
  Fail 'real Desktop or Start Menu shortcuts changed'
}
if ($realAfter.Key -ne $realBefore.Key) { Fail 'real CategoryHopper uninstall registry entry changed' }
Write-Host 'ok   real shortcuts and the real CategoryHopper uninstall entry are unchanged'

$listen4 = Get-NetTCPConnection -LocalPort 4794 -State Listen -ErrorAction SilentlyContinue
if ($listen4) { Fail 'port 4794 still listening' }
Write-Host 'ok   no test port or process was left running'

Remove-Item -Recurse -Force $WorkRoot -ErrorAction SilentlyContinue
Write-Host 'RESULT: PASS'
exit 0
