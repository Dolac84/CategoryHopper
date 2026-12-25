# proof-tray.ps1
#
# Proves the 2.4.0 "minimize on close" rule headless, on a private desktop
# (CreateDesktop) so nothing appears on Dolac's screen:
#
#   case 1  data\settings.json has minimizeOnClose:true
#           boot -> window appears -> WM_CLOSE (the X)
#           -> launcher still alive, window hidden (not visible), Node child
#              still running, port still listening after 4 s (past the old
#              close-stops-server behaviour)
#           -> POST /api/quit -> launcher exits, Node gone, port closed
#   case 2  minimizeOnClose:false -> WM_CLOSE -> launcher exits, Node gone,
#           port closed (the 2.1.1 rule still holds)
#
# Not covered here (needs a human at the desktop): clicking the tray icon to
# reopen the window, and the tray menu's Exit / Start-stop watcher entries.
#
# Run: powershell -NoProfile -ExecutionPolicy Bypass -File tools\proof-tray.ps1

param([string]$Exe = '', [string]$WorkRoot = '', [int]$BasePort = 4791)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Split-Path -Parent $here
if (-not $Exe) { $Exe = Join-Path $repo 'dist\CategoryHopper.exe' }
if (-not $WorkRoot) { $WorkRoot = Join-Path (Split-Path -Parent $repo) 'proof240\tray' }

Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class TrayProof {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  public delegate bool EnumProc(IntPtr hwnd, IntPtr l);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateDesktopW(string name, IntPtr dev, IntPtr dm, uint flags, uint access, IntPtr sa);
  [DllImport("user32.dll", SetLastError = true)]
  static extern bool CloseDesktop(IntPtr h);
  [DllImport("user32.dll", SetLastError = true)]
  static extern bool EnumDesktopWindows(IntPtr h, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")]
  static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern int GetWindowTextW(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")]
  static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")]
  static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")]
  static extern bool PostMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr h);

  public static IntPtr CreateDesktop(string name) {
    return CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, 0x01FF, IntPtr.Zero);
  }
  public static bool CloseDesktopHandle(IntPtr h) { return h == IntPtr.Zero || CloseDesktop(h); }

  public static int StartOn(IntPtr desk, string deskName, string exe, string args, string cwd) {
    var si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.lpDesktop = deskName;
    PROCESS_INFORMATION pi;
    string cmd = "\"" + exe + "\"" + (string.IsNullOrEmpty(args) ? "" : " " + args);
    if (!CreateProcessW(exe, cmd, IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, cwd, ref si, out pi)) return 0;
    CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
    return pi.dwProcessId;
  }

  public static IntPtr WaitWindow(IntPtr desk, uint pid, string title, int timeoutMs) {
    var deadline = Environment.TickCount + timeoutMs;
    while (Environment.TickCount < deadline) {
      IntPtr found = IntPtr.Zero;
      EnumDesktopWindows(desk, (h, l) => {
        if (!IsWindowVisible(h)) return true;
        uint wpid; GetWindowThreadProcessId(h, out wpid);
        var sb = new StringBuilder(256); GetWindowTextW(h, sb, 256);
        string t = sb.ToString();
        if (t.Length == 0) return true;
        if (pid != 0 && wpid != pid) return true;
        if (pid == 0 && title.Length > 0 && t != title) return true;
        found = h; return false;
      }, IntPtr.Zero);
      if (found != IntPtr.Zero) return found;
      System.Threading.Thread.Sleep(100);
    }
    return IntPtr.Zero;
  }

  public static bool CloseWindow(IntPtr h) { return PostMessageW(h, 0x0010, IntPtr.Zero, IntPtr.Zero); }
  public static bool Visible(IntPtr h) { return IsWindow(h) && IsWindowVisible(h); }
  public static bool WaitProcessExit(int pid, int timeoutMs) {
    try { return System.Diagnostics.Process.GetProcessById(pid).WaitForExit(timeoutMs); } catch { return true; }
  }
}
'@

function Fail($msg) { Write-Host ('FAIL: ' + $msg); exit 1 }
function Ok($msg) { Write-Host ('ok   ' + $msg) }
function Port-Listeners($port) { @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) }
function Child-Node($ppid) { @(Get-CimInstance Win32_Process -Filter ("ParentProcessId=" + $ppid + " AND Name='node.exe'") -ErrorAction SilentlyContinue) }
function Stop-Tree($procId) { & taskkill /PID $procId /T /F 2>$null | Out-Null }
function Wait-PortUp($port, $sec) {
  for ($i = 0; $i -lt $sec * 2; $i++) {
    try { $r = Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:$port/api/state") -TimeoutSec 2; if ($r.StatusCode -eq 200) { return $true } } catch { }
    Start-Sleep -Milliseconds 500
  }
  return $false
}
function Wait-PortDown($port, $sec) {
  for ($i = 0; $i -lt $sec * 2; $i++) {
    if (-not (Port-Listeners $port)) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

if (-not (Test-Path $Exe)) { Fail ("missing exe: $Exe") }
New-Item -ItemType Directory -Path $WorkRoot -Force | Out-Null

# ---- case 1: minimize on close -> X hides to the tray, app keeps running ----
$case1 = Join-Path $WorkRoot 'minimize-on'
Remove-Item -Recurse -Force $case1 -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path (Join-Path $case1 'data') -Force | Out-Null
Copy-Item $Exe $case1
# What the settings toggle writes (server.js: POST /api/window-settings).
Set-Content -Path (Join-Path $case1 'data\settings.json') -Encoding ASCII -Value '{"minimizeOnClose": true, "launchAtStartup": false}'
$port = $BasePort
$env:CATEGORYHOPPER_PORT = [string]$port
$env:TCS_DATA_DIR = Join-Path $case1 'data'
Remove-Item Env:CATEGORYHOPPER_FORCE_FALLBACK -ErrorAction SilentlyContinue
$deskName = 'CHProofTray1'
$desk = [TrayProof]::CreateDesktop($deskName)
if ($desk -eq [IntPtr]::Zero) { Fail 'could not create a private desktop for case 1' }
$lp = [TrayProof]::StartOn($desk, $deskName, (Join-Path $case1 'CategoryHopper.exe'), '', $case1)
if ($lp -eq 0) { [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'could not start the launcher on the private desktop' }
if (-not (Wait-PortUp $port 40)) { Stop-Tree $lp; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: no /api/state' }
$node = Child-Node $lp
if (@($node).Count -lt 1) { Stop-Tree $lp; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: no node.exe child found' }
$nodePid = $node[0].ProcessId
$hwnd = [TrayProof]::WaitWindow($desk, [uint32]$lp, '', 15000)
if ($hwnd -eq [IntPtr]::Zero) { Stop-Tree $lp; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: no WebView2 window appeared' }
Ok ("case 1 booted: launcher pid $lp, node pid $nodePid, port $port, window visible")
[TrayProof]::CloseWindow($hwnd) | Out-Null
Start-Sleep -Milliseconds 1500
if ([TrayProof]::WaitProcessExit($lp, 1)) { Stop-Tree $lp; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: the launcher exited on X even though minimizeOnClose is on' }
if ([TrayProof]::Visible($hwnd)) { Stop-Tree $lp; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: the window is still visible after the X' }
Ok 'case 1: X with minimizeOnClose on did NOT exit the launcher; window is hidden (not visible)'
Start-Sleep -Seconds 4
if (-not (Wait-PortUp $port 3)) { Stop-Tree $lp; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: the server stopped after the window hid' }
if (-not (Get-Process -Id $nodePid -ErrorAction SilentlyContinue)) { Stop-Tree $lp; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: node.exe child left after the window hid' }
Ok 'case 1: server and node child still running 5+ s after the window hid'
$log1 = Get-Content (Join-Path $case1 'data\launcher.log') -Raw
if ($log1 -notmatch 'closed to the tray') { Stop-Tree $lp; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: launcher.log has no "closed to the tray"' }
if ($log1 -match 'tray icon added') {
  Ok 'case 1: the tray icon was added on this desktop'
} elseif ($log1 -match 'could not add the tray icon \(Shell_NotifyIconW') {
  # Expected on a private CreateDesktop desktop: it has no Explorer taskbar, so
  # there is no notification area to add an icon to. The real desktop is the
  # one place this cannot be proven headless (see the report).
  Ok 'case 1: private desktop has no shell tray, so Shell_NotifyIconW refused (logged with its Win32 error) - the window still hid'
} else {
  Stop-Tree $lp; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: launcher.log has no tray line at all'
}
# Without a tray icon the way back is launching the exe again: the single
# instance check sees the server and just opens the window (the same path
# that gives a second double-click its window).
$lp2 = [TrayProof]::StartOn($desk, $deskName, (Join-Path $case1 'CategoryHopper.exe'), '', $case1)
if ($lp2 -eq 0) { Stop-Tree $lp; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: could not start the second instance' }
$hwnd2 = [TrayProof]::WaitWindow($desk, [uint32]$lp2, '', 15000)
if ($hwnd2 -eq [IntPtr]::Zero) { Stop-Tree $lp; Stop-Tree $lp2; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: launching the exe again did not give a visible window' }
Ok 'case 1: launching the exe again brought a visible window back against the same server'
$nodeAfter = Child-Node $lp
if (@($nodeAfter).Count -lt 1 -or $nodeAfter[0].ProcessId -ne $nodePid) { Stop-Tree $lp; Stop-Tree $lp2; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: the second launch started a different node child' }
# Quit for real from the page's quit route (the tray Exit runs the same exit path).
try { Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:$port/api/quit") -Method POST -TimeoutSec 5 | Out-Null } catch { }
if (-not [TrayProof]::WaitProcessExit($lp, 10000)) { Stop-Tree $lp; Stop-Tree $lp2; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: the owning launcher did not exit after /api/quit' }
# The second window never owned the server (2.1.1 rule), so it stays until closed; end it here.
if (-not [TrayProof]::WaitProcessExit($lp2, 1000)) { Stop-Tree $lp2 }
if (-not (Wait-PortDown $port 10)) { [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: port still listening after quit' }
if (Get-Process -Id $nodePid -ErrorAction SilentlyContinue) { Stop-Process -Id $nodePid -Force -ErrorAction SilentlyContinue; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: node.exe still running after quit' }
[TrayProof]::CloseDesktopHandle($desk) | Out-Null
Ok 'case 1 PASS: quit from a tray-hidden app ended launcher, node and port'

# ---- case 2: minimize on close off -> X exits as in 2.1.1 -------------------
$case2 = Join-Path $WorkRoot 'minimize-off'
Remove-Item -Recurse -Force $case2 -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path (Join-Path $case2 'data') -Force | Out-Null
Copy-Item $Exe $case2
Set-Content -Path (Join-Path $case2 'data\settings.json') -Encoding ASCII -Value '{"minimizeOnClose": false}'
$port = $BasePort + 1
$env:CATEGORYHOPPER_PORT = [string]$port
$env:TCS_DATA_DIR = Join-Path $case2 'data'
$deskName = 'CHProofTray2'
$desk = [TrayProof]::CreateDesktop($deskName)
if ($desk -eq [IntPtr]::Zero) { Fail 'could not create a private desktop for case 2' }
$lp = [TrayProof]::StartOn($desk, $deskName, (Join-Path $case2 'CategoryHopper.exe'), '', $case2)
if ($lp -eq 0) { [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'could not start the launcher for case 2' }
if (-not (Wait-PortUp $port 40)) { Stop-Tree $lp; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 2: no /api/state' }
$node = Child-Node $lp
if (@($node).Count -lt 1) { Stop-Tree $lp; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 2: no node.exe child found' }
$nodePid = $node[0].ProcessId
$hwnd = [TrayProof]::WaitWindow($desk, [uint32]$lp, '', 15000)
if ($hwnd -eq [IntPtr]::Zero) { Stop-Tree $lp; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 2: no window appeared' }
[TrayProof]::CloseWindow($hwnd) | Out-Null
if (-not [TrayProof]::WaitProcessExit($lp, 10000)) { Stop-Tree $lp; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 2: the launcher did not exit on X with minimizeOnClose off' }
if (-not (Wait-PortDown $port 10)) { [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 2: port still listening after the window closed' }
if (Get-Process -Id $nodePid -ErrorAction SilentlyContinue) { Stop-Process -Id $nodePid -Force -ErrorAction SilentlyContinue; [TrayProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 2: node.exe still running after the window closed' }
[TrayProof]::CloseDesktopHandle($desk) | Out-Null
$log2 = Get-Content (Join-Path $case2 'data\launcher.log') -Raw
if ($log2 -match 'closed to the tray') { Fail 'case 2: minimizeOnClose off still hid the window' }
Ok 'case 2 PASS: minimizeOnClose off keeps the 2.1.1 behaviour (X ends launcher, node and port)'

Remove-Item Env:CATEGORYHOPPER_PORT -ErrorAction SilentlyContinue
Remove-Item Env:TCS_DATA_DIR -ErrorAction SilentlyContinue
Write-Host 'ALL PASS tray / minimize-on-close proof'
