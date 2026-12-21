# proof-window-size.ps1
#
# Proves the 2.2.0 window-size rules headless, on a private desktop:
#
#   case A  first launch (no data\window.json): the window opens at the
#           default 1120x860 logical; resizing it and closing writes the new
#           size to data\window.json
#   case B  next launch opens at the saved size; the window is freely resizable
#   case C  a nonsense window.json falls back to the default instead of opening
#           a 5x5 window
#
# Run: powershell -NoProfile -ExecutionPolicy Bypass -File tools\proof-window-size.ps1

param([string]$Exe = '', [string]$WorkRoot = '', [int]$BasePort = 4794)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Split-Path -Parent $here
if (-not $Exe) { $Exe = Join-Path $repo 'dist\CategoryHopper.exe' }
if (-not $WorkRoot) { $WorkRoot = Join-Path (Split-Path -Parent $repo) 'proof220\window-size' }

Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class WinSizeProof {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int L, T, R, B; }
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
  [DllImport("user32.dll")]
  static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")]
  static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")]
  static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")]
  static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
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
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return pi.dwProcessId;
  }

  public static IntPtr WaitWindow(IntPtr desk, uint pid, int timeoutMs) {
    var deadline = Environment.TickCount + timeoutMs;
    while (Environment.TickCount < deadline) {
      IntPtr found = IntPtr.Zero;
      EnumDesktopWindows(desk, (h, l) => {
        if (!IsWindowVisible(h)) return true;
        uint wpid; GetWindowThreadProcessId(h, out wpid);
        if (wpid != pid) return true;
        var sb = new StringBuilder(256);
        GetWindowTextW(h, sb, 256);
        if (sb.ToString() != "CategoryHopper") return true;
        found = h;
        return false;
      }, IntPtr.Zero);
      if (found != IntPtr.Zero) return found;
      System.Threading.Thread.Sleep(100);
    }
    return IntPtr.Zero;
  }

  public static bool CloseWindow(IntPtr h) { return PostMessageW(h, 0x0010, IntPtr.Zero, IntPtr.Zero); }

  public static bool WaitProcessExit(int pid, int timeoutMs) {
    try {
      var p = System.Diagnostics.Process.GetProcessById(pid);
      return p.WaitForExit(timeoutMs);
    } catch { return true; }
  }

  // "w x h" of the client area in logical pixels (the units the window is
  // built in), and the matching outer size in physical pixels.
  public static string ClientLogical(IntPtr h) {
    RECT cr, wr; GetClientRect(h, out cr); GetWindowRect(h, out wr);
    uint dpi = GetDpiForWindow(h);
    if (dpi == 0) dpi = 96;
    double w = (cr.R - cr.L) * 96.0 / dpi;
    double hh = (cr.B - cr.T) * 96.0 / dpi;
    return Math.Round(w) + " " + Math.Round(hh) + " dpi=" + dpi + " outer=" + (wr.R - wr.L) + "x" + (wr.B - wr.T);
  }

  // Resize so the client area becomes wantW x wantH logical pixels.
  public static bool ResizeClientLogical(IntPtr h, int wantW, int wantH) {
    RECT cr, wr; GetClientRect(h, out cr); GetWindowRect(h, out wr);
    uint dpi = GetDpiForWindow(h);
    if (dpi == 0) dpi = 96;
    int frameW = (wr.R - wr.L) - (cr.R - cr.L);
    int frameH = (wr.B - wr.T) - (cr.B - cr.T);
    int cw = (int)Math.Round(wantW * dpi / 96.0) + frameW;
    int ch = (int)Math.Round(wantH * dpi / 96.0) + frameH;
    return SetWindowPos(h, IntPtr.Zero, wr.L, wr.T, cw, ch, 0x0004 | 0x0010); // NOZORDER | NOACTIVATE
  }
}
'@

function Fail($msg) { Write-Host ('FAIL: ' + $msg); exit 1 }
function Ok($msg) { Write-Host ('ok   ' + $msg) }
function Port-Listeners($port) { @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) }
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
function Client-Size($hwnd) {
  $txt = [WinSizeProof]::ClientLogical($hwnd)
  $parts = $txt.Split(' ')
  return @{ Text = $txt; W = [int]$parts[0]; H = [int]$parts[1] }
}

if (-not (Test-Path $Exe)) { Fail ("missing exe: $Exe") }
New-Item -ItemType Directory -Path $WorkRoot -Force | Out-Null

# ---- case A: first launch default size, resize, close, save -----------------
$dir = Join-Path $WorkRoot 'first-launch'
Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $dir -Force | Out-Null
Copy-Item $Exe $dir
$port = $BasePort
$env:CATEGORYHOPPER_PORT = [string]$port
$env:TCS_DATA_DIR = Join-Path $dir 'data'
Remove-Item Env:CATEGORYHOPPER_FORCE_FALLBACK -ErrorAction SilentlyContinue
$deskName = 'CHProofSizeA'
$desk = [WinSizeProof]::CreateDesktop($deskName)
if ($desk -eq [IntPtr]::Zero) { Fail 'could not create a private desktop' }
$lp = [WinSizeProof]::StartOn($desk, $deskName, (Join-Path $dir 'CategoryHopper.exe'), '', $dir)
if ($lp -eq 0) { [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'could not start the launcher' }
if (-not (Wait-PortUp $port 40)) { Stop-Tree $lp; [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case A: no /api/state' }
$hwnd = [WinSizeProof]::WaitWindow($desk, [uint32]$lp, 15000)
if ($hwnd -eq [IntPtr]::Zero) { Stop-Tree $lp; [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case A: no window appeared' }
Start-Sleep -Milliseconds 700
$s = Client-Size $hwnd
Ok ("case A first launch client: " + $s.Text)
if ($s.W -ne 1120 -or $s.H -ne 860) { Stop-Tree $lp; [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail ("case A expected 1120x860, got " + $s.W + "x" + $s.H) }

if (-not [WinSizeProof]::ResizeClientLogical($hwnd, 1260, 800)) { Stop-Tree $lp; [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case A: resize failed' }
Start-Sleep -Milliseconds 700
$s2 = Client-Size $hwnd
Ok ("case A after resize to 1260x800: " + $s2.Text)
if ([Math]::Abs($s2.W - 1260) -gt 2 -or [Math]::Abs($s2.H - 800) -gt 2) { Stop-Tree $lp; [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail ("case A resize did not take: " + $s2.W + "x" + $s2.H) }

[WinSizeProof]::CloseWindow($hwnd) | Out-Null
if (-not [WinSizeProof]::WaitProcessExit($lp, 10000)) { Stop-Tree $lp; [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case A: launcher did not exit' }
if (-not (Wait-PortDown $port 10)) { Fail 'case A: port still listening' }
[WinSizeProof]::CloseDesktopHandle($desk) | Out-Null
$winFile = Join-Path $dir 'data\window.json'
if (-not (Test-Path $winFile)) { Fail 'case A: data\window.json was not written on close' }
$saved = Get-Content $winFile -Raw
Ok ("case A window.json: " + $saved.Trim())
if ($saved -notmatch '"width":1260' -or $saved -notmatch '"height":800') { Fail ("case A: window.json does not hold the resized size: " + $saved) }

# ---- case B: next launch opens at the saved size, and can be resized again ---
$port = $BasePort + 1
$env:CATEGORYHOPPER_PORT = [string]$port
$deskName = 'CHProofSizeB'
$desk = [WinSizeProof]::CreateDesktop($deskName)
$lp = [WinSizeProof]::StartOn($desk, $deskName, (Join-Path $dir 'CategoryHopper.exe'), '', $dir)
if ($lp -eq 0) { [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case B: could not start the launcher' }
if (-not (Wait-PortUp $port 40)) { Stop-Tree $lp; [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case B: no /api/state' }
$hwnd = [WinSizeProof]::WaitWindow($desk, [uint32]$lp, 15000)
if ($hwnd -eq [IntPtr]::Zero) { Stop-Tree $lp; [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case B: no window appeared' }
Start-Sleep -Milliseconds 700
$s = Client-Size $hwnd
Ok ("case B second launch client (saved size wins): " + $s.Text)
if ([Math]::Abs($s.W - 1260) -gt 2 -or [Math]::Abs($s.H - 800) -gt 2) { Stop-Tree $lp; [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail ("case B expected 1260x800, got " + $s.W + "x" + $s.H) }
if (-not [WinSizeProof]::ResizeClientLogical($hwnd, 900, 620)) { Stop-Tree $lp; [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case B: second resize failed' }
Start-Sleep -Milliseconds 700
$s2 = Client-Size $hwnd
Ok ("case B after resize to 900x620: " + $s2.Text)
if ([Math]::Abs($s2.W - 900) -gt 2 -or [Math]::Abs($s2.H - 620) -gt 2) { Stop-Tree $lp; [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case B: window did not resize freely' }
[WinSizeProof]::CloseWindow($hwnd) | Out-Null
if (-not [WinSizeProof]::WaitProcessExit($lp, 10000)) { Stop-Tree $lp; [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case B: launcher did not exit' }
if (-not (Wait-PortDown $port 10)) { Fail 'case B: port still listening' }
[WinSizeProof]::CloseDesktopHandle($desk) | Out-Null
$saved = (Get-Content $winFile -Raw).Trim()
Ok ("case B window.json after second close: " + $saved)
if ($saved -notmatch '"width":900' -or $saved -notmatch '"height":620') { Fail ("case B: window.json not updated: " + $saved) }

# ---- case C: nonsense window.json falls back to the default -----------------
$dirC = Join-Path $WorkRoot 'bad-file'
Remove-Item -Recurse -Force $dirC -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path (Join-Path $dirC 'data') -Force | Out-Null
Copy-Item $Exe $dirC
Set-Content (Join-Path $dirC 'data\window.json') '{"width":5,"height":5}' -NoNewline
$port = $BasePort + 2
$env:CATEGORYHOPPER_PORT = [string]$port
$env:TCS_DATA_DIR = Join-Path $dirC 'data'
$deskName = 'CHProofSizeC'
$desk = [WinSizeProof]::CreateDesktop($deskName)
$lp = [WinSizeProof]::StartOn($desk, $deskName, (Join-Path $dirC 'CategoryHopper.exe'), '', $dirC)
if ($lp -eq 0) { [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case C: could not start the launcher' }
if (-not (Wait-PortUp $port 40)) { Stop-Tree $lp; [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case C: no /api/state' }
$hwnd = [WinSizeProof]::WaitWindow($desk, [uint32]$lp, 15000)
if ($hwnd -eq [IntPtr]::Zero) { Stop-Tree $lp; [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case C: no window appeared' }
Start-Sleep -Milliseconds 700
$s = Client-Size $hwnd
Ok ("case C nonsense window.json -> client: " + $s.Text)
if ($s.W -ne 1120 -or $s.H -ne 860) { Stop-Tree $lp; [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail ("case C expected the 1120x860 default, got " + $s.W + "x" + $s.H) }
[WinSizeProof]::CloseWindow($hwnd) | Out-Null
if (-not [WinSizeProof]::WaitProcessExit($lp, 10000)) { Stop-Tree $lp; [WinSizeProof]::CloseDesktopHandle($desk) | Out-Null; Fail 'case C: launcher did not exit' }
if (-not (Wait-PortDown $port 10)) { Fail 'case C: port still listening' }
[WinSizeProof]::CloseDesktopHandle($desk) | Out-Null
$saved = (Get-Content (Join-Path $dirC 'data\window.json') -Raw).Trim()
Ok ("case C window.json after close: " + $saved)
if ($saved -notmatch '"width":1120' -or $saved -notmatch '"height":860') { Fail ("case C: the bad file was not replaced by the default: " + $saved) }

Remove-Item Env:CATEGORYHOPPER_PORT -ErrorAction SilentlyContinue
Remove-Item Env:TCS_DATA_DIR -ErrorAction SilentlyContinue
Write-Host 'ALL PASS window-size proof'
