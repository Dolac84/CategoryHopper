# proof-window-close.ps1
#
# Proves the 2.1.1 rule "the server stops when the window closes", headless:
# the app window is created on a private desktop (CreateDesktop) so nothing
# appears on Dolac's screen.
#
#   case 1  WebView2 window: boot, window appears, WM_CLOSE -> launcher exits,
#           node child gone, test port closed
#   case 2  Edge fallback (CATEGORYHOPPER_FORCE_FALLBACK=1): boot, Edge window
#           appears, WM_CLOSE -> Edge exits, launcher exits, node gone, port closed
#   case 3  --no-open, then kill the launcher (only that PID): the job object
#           takes the node child with it, port closed
#
# Run: powershell -NoProfile -ExecutionPolicy Bypass -File tools\proof-window-close.ps1

param([string]$Exe = '', [string]$WorkRoot = '', [int]$BasePort = 4791)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Split-Path -Parent $here
if (-not $Exe) { $Exe = Join-Path $repo 'dist\CategoryHopper.exe' }
if (-not $WorkRoot) { $WorkRoot = Join-Path (Split-Path -Parent $repo) 'proof211\window-close' }

Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class DeskProof {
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
    if (!CreateProcessW(exe, cmd, IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, cwd, ref si, out pi)) {
      return 0;
    }
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return pi.dwProcessId;
  }

  public static IntPtr WaitWindow(IntPtr desk, uint pid, string title, int timeoutMs) {
    var deadline = Environment.TickCount + timeoutMs;
    while (Environment.TickCount < deadline) {
      IntPtr found = IntPtr.Zero;
      EnumDesktopWindows(desk, (h, l) => {
        if (!IsWindowVisible(h)) return true;
        uint wpid; GetWindowThreadProcessId(h, out wpid);
        var sb = new StringBuilder(256);
        GetWindowTextW(h, sb, 256);
        string t = sb.ToString();
        if (t.Length == 0) return true;
        if (pid != 0 && wpid != pid) return true;
        if (pid == 0 && title.Length > 0 && t != title) return true;
        found = h;
        return false;
      }, IntPtr.Zero);
      if (found != IntPtr.Zero) return found;
      System.Threading.Thread.Sleep(100);
    }
    return IntPtr.Zero;
  }

  public static string WindowTitle(IntPtr h) {
    var sb = new StringBuilder(256);
    GetWindowTextW(h, sb, 256);
    return sb.ToString();
  }
  public static bool CloseWindow(IntPtr h) {
    return PostMessageW(h, 0x0010, IntPtr.Zero, IntPtr.Zero);
  }
  public static bool WaitProcessExit(int pid, int timeoutMs) {
    try {
      var p = System.Diagnostics.Process.GetProcessById(pid);
      return p.WaitForExit(timeoutMs);
    } catch { return true; }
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
if (Test-Path (Join-Path $WorkRoot 'data')) { Remove-Item -Recurse -Force (Join-Path $WorkRoot 'data') }
New-Item -ItemType Directory -Path $WorkRoot -Force | Out-Null

# ---- case 1: WebView2 window close ---------------------------------------
$case1 = Join-Path $WorkRoot 'webview2'
Remove-Item -Recurse -Force $case1 -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $case1 -Force | Out-Null
Copy-Item $Exe $case1
$port = $BasePort
$env:CATEGORYHOPPER_PORT = [string]$port
$env:TCS_DATA_DIR = Join-Path $case1 'data'
Remove-Item Env:CATEGORYHOPPER_FORCE_FALLBACK -ErrorAction SilentlyContinue
$deskName = 'CHProofWebView'
$desk = [DeskProof]::CreateDesktop($deskName)
if ($desk -eq [IntPtr]::Zero) { Fail 'could not create a private desktop for case 1' }
$lp = [DeskProof]::StartOn($desk, $deskName, (Join-Path $case1 'CategoryHopper.exe'), '', $case1)
if ($lp -eq 0) { [DeskProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'could not start the launcher on the private desktop' }
if (-not (Wait-PortUp $port 40)) { Stop-Tree $lp; [DeskProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: no /api/state' }
$node = Child-Node $lp
if (@($node).Count -lt 1) { Stop-Tree $lp; [DeskProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: no node.exe child found' }
$nodePid = $node[0].ProcessId
Ok ("case 1 booted: launcher pid $lp, node pid $nodePid, port $port")
$hwnd = [DeskProof]::WaitWindow($desk, [uint32]$lp, '', 15000)
if ($hwnd -eq [IntPtr]::Zero) {
  Stop-Tree $lp; [DeskProof]::CloseDesktopHandle($desk) | Out-Null
  Write-Host (Get-Content (Join-Path $case1 'data\launcher.log') -ErrorAction SilentlyContinue)
  Fail 'case 1: no WebView2 window appeared on the private desktop'
}
Ok ("case 1 window: '" + [DeskProof]::WindowTitle($hwnd) + "'")
[DeskProof]::CloseWindow($hwnd) | Out-Null
$exited = [DeskProof]::WaitProcessExit($lp, 10000)
if (-not $exited) { Stop-Tree $lp; [DeskProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: launcher did not exit after the window closed' }
if (-not (Wait-PortDown $port 10)) { Stop-Tree $lp; [DeskProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: port still listening after the window closed' }
$stillNode = Get-Process -Id $nodePid -ErrorAction SilentlyContinue
if ($stillNode) { Stop-Process -Id $nodePid -Force -ErrorAction SilentlyContinue; [DeskProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 1: node.exe child still running after the window closed' }
[DeskProof]::CloseDesktopHandle($desk) | Out-Null
$log1 = Get-Content (Join-Path $case1 'data\launcher.log') -Raw
if ($log1 -notmatch 'WebView2 window owns') { Fail 'case 1 did not use the WebView2 path' }
Ok 'case 1 PASS: closing the WebView2 window ended launcher, node child and port'

# ---- case 2: Edge fallback window close ----------------------------------
$case2 = Join-Path $WorkRoot 'edge-fallback'
Remove-Item -Recurse -Force $case2 -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $case2 -Force | Out-Null
Copy-Item $Exe $case2
$port = $BasePort + 1
$env:CATEGORYHOPPER_PORT = [string]$port
$env:TCS_DATA_DIR = Join-Path $case2 'data'
$env:CATEGORYHOPPER_FORCE_FALLBACK = '1'
$deskName = 'CHProofEdge'
$desk = [DeskProof]::CreateDesktop($deskName)
if ($desk -eq [IntPtr]::Zero) { Fail 'could not create a private desktop for case 2' }
$lp = [DeskProof]::StartOn($desk, $deskName, (Join-Path $case2 'CategoryHopper.exe'), '', $case2)
if ($lp -eq 0) { [DeskProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'could not start the launcher (fallback)' }
if (-not (Wait-PortUp $port 40)) { Stop-Tree $lp; [DeskProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 2: no /api/state' }
$node = Child-Node $lp
if (@($node).Count -lt 1) { Stop-Tree $lp; [DeskProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case 2: no node.exe child found' }
$nodePid = $node[0].ProcessId
$hwnd = [DeskProof]::WaitWindow($desk, 0, 'CategoryHopper', 30000)
if ($hwnd -eq [IntPtr]::Zero) {
  Stop-Tree $lp
  [DeskProof]::CloseDesktopHandle($desk) | Out-Null
  Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'edge-fallback-profile' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Write-Host (Get-Content (Join-Path $case2 'data\launcher.log') -ErrorAction SilentlyContinue)
  Fail 'case 2: no Edge window appeared on the private desktop'
}
Ok ("case 2 booted: launcher pid $lp, node pid $nodePid, window '" + [DeskProof]::WindowTitle($hwnd) + "'")
[DeskProof]::CloseWindow($hwnd) | Out-Null
$exited = [DeskProof]::WaitProcessExit($lp, 15000)
if (-not $exited) {
  Stop-Tree $lp
  Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'edge-fallback-profile' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  [DeskProof]::CloseDesktopHandle($desk) | Out-Null
  Fail 'case 2: launcher did not exit after the Edge window closed'
}
if (-not (Wait-PortDown $port 10)) { Fail 'case 2: port still listening after the Edge window closed' }
if (Get-Process -Id $nodePid -ErrorAction SilentlyContinue) { Stop-Process -Id $nodePid -Force -ErrorAction SilentlyContinue; Fail 'case 2: node.exe child still running after the Edge window closed' }
[DeskProof]::CloseDesktopHandle($desk) | Out-Null
$leftEdge = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'edge-fallback-profile' })
if (@($leftEdge).Count -gt 0) { $leftEdge | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Fail 'case 2: an Edge process for the fallback profile is still running' }
$log2 = Get-Content (Join-Path $case2 'data\launcher.log') -Raw
if ($log2 -notmatch 'Edge --app window owns') { Fail 'case 2 did not use the Edge fallback path' }
Ok 'case 2 PASS: closing the Edge fallback window ended Edge, launcher, node child and port'

# ---- case 3: launcher killed, no window ----------------------------------
Remove-Item Env:CATEGORYHOPPER_FORCE_FALLBACK -ErrorAction SilentlyContinue
$case3 = Join-Path $WorkRoot 'killed'
Remove-Item -Recurse -Force $case3 -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $case3 -Force | Out-Null
Copy-Item $Exe $case3
$port = $BasePort + 2
$env:CATEGORYHOPPER_PORT = [string]$port
$env:TCS_DATA_DIR = Join-Path $case3 'data'
$env:CATEGORYHOPPER_NO_OPEN = '1'
$lp = (Start-Process -FilePath (Join-Path $case3 'CategoryHopper.exe') -PassThru -WindowStyle Hidden).Id
if (-not (Wait-PortUp $port 40)) { Stop-Tree $lp; Fail 'case 3: no /api/state' }
$node = Child-Node $lp
if (@($node).Count -lt 1) { Stop-Tree $lp; Fail 'case 3: no node.exe child found' }
$nodePid = $node[0].ProcessId
Stop-Process -Id $lp -Force
if (-not (Wait-PortDown $port 10)) { Stop-Process -Id $nodePid -Force -ErrorAction SilentlyContinue; Fail 'case 3: node server still listening after the launcher was killed' }
if (Get-Process -Id $nodePid -ErrorAction SilentlyContinue) { Stop-Process -Id $nodePid -Force -ErrorAction SilentlyContinue; Fail 'case 3: node child still running after the launcher was killed' }
Remove-Item Env:CATEGORYHOPPER_NO_OPEN -ErrorAction SilentlyContinue
Ok ("case 3 PASS: killing launcher pid $lp took node pid $nodePid and port $port with it")

Write-Host 'ALL PASS window-close proof'
