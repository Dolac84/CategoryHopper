' start-hidden.vbs — run the CategoryHopper server with no window at all.
'
' The server is silent by design now: its output goes to the app's console tab
' and to data\server.log. This launcher exists only so the process starts
' without a black window sitting in the taskbar. Nothing else changes.
'
' Started by start.bat:  wscript start-hidden.vbs
Dim sh, here, cmd
Set sh = CreateObject("WScript.Shell")
here = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
sh.CurrentDirectory = here
cmd = "cmd /c node server.js > nul 2>&1"
' 0 = hidden window, False = do not wait for it to exit
sh.Run cmd, 0, False
