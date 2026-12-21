; CategoryHopper 2.1.0 - per-user installer, no admin.
; Build: ISCC.exe /DAppVersion=2.1.0 CategoryHopper.iss
;
; Installs CategoryHopper.exe (which carries its own Node runtime and the whole
; app inside it) plus the launcher, license and readme to
; %LOCALAPPDATA%\Programs\CategoryHopper, with a Start-menu and optional desktop
; shortcut. Writes no registry keys outside HKCU. Uninstall removes the program
; folder only; the user's data\ folder (game -> category map, settings and the
; encrypted Twitch link) is left alone.
;
; The AppId GUID is unchanged, so 2.1.0 upgrades an existing install in place.
; An upgrade removes the previous version ONLY when the registry entry for this
; AppId names this same folder (see CleanPreviousVersion below), then leaves
; data\ byte-intact because no data file ever appears in an install log.

#ifndef AppVersion
  #define AppVersion "2.1.0"
#endif
#ifndef AppId
  #define AppId "{{8F3A5C21-6B4D-4E9A-9C7E-2D1B4A6C8E30}"
#endif
#define AppName "CategoryHopper"
#define Launcher "CategoryHopper.exe"

; Proof builds override these so a stand-in install can never collide with the
; real AppId, real shortcuts or the release output folder.
#ifndef StageDir
  #define StageDir "..\stage\CategoryHopper"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist"
#endif
#ifndef OutputBaseFilename
  #define OutputBaseFilename "CategoryHopper-" + AppVersion + "-setup-win64"
#endif
#ifndef DesktopDir
  #define DesktopDir "{autodesktop}"
#endif
#ifndef GroupDir
  #define GroupDir "{group}"
#endif
#ifndef CreateUninstallRegKeyValue
  #define CreateUninstallRegKeyValue "yes"
#endif

[Setup]
AppId={#AppId}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=Dolac84
AppPublisherURL=https://github.com/Dolac84/CategoryHopper
AppSupportURL=https://github.com/Dolac84/CategoryHopper
VersionInfoVersion={#AppVersion}.0
VersionInfoCompany=Dolac84
VersionInfoDescription={#AppName} {#AppVersion} Setup
VersionInfoProductName={#AppName}
VersionInfoProductVersion={#AppVersion}.0
DefaultDirName={localappdata}\Programs\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=
UsePreviousAppDir=yes
CreateUninstallRegKey={#CreateUninstallRegKeyValue}
OutputDir={#OutputDir}
OutputBaseFilename={#OutputBaseFilename}
SetupIconFile=..\assets\CategoryHopper.ico
UninstallDisplayIcon={app}\{#Launcher}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName={#AppName} {#AppVersion}
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
ChangesAssociations=no
AllowNoIcons=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Shortcuts:"

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

; The exe unpacks its own Node runtime and app files into runtime\ on first
; run. Inno only removes files it installed, so name that folder explicitly or
; an uninstall would leave ~90 MB of unpacked runtime behind. data\ is NOT in
; this list, on purpose: the learned map and the encrypted link stay put.
[UninstallDelete]
Type: filesandordirs; Name: "{app}\runtime"

[Icons]
Name: "{#GroupDir}\{#AppName}"; Filename: "{app}\{#Launcher}"; WorkingDir: "{app}"; IconFilename: "{app}\{#Launcher}"
Name: "{#DesktopDir}\{#AppName}"; Filename: "{app}\{#Launcher}"; WorkingDir: "{app}"; IconFilename: "{app}\{#Launcher}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#Launcher}"; Description: "Start {#AppName}"; Flags: nowait postinstall skipifsilent

[Code]
// Inno has no "uninstall the old version first" switch: UsePreviousAppDir only
// chooses the folder. Run the previous version's own uninstaller here, and only
// when its InstallLocation is the folder this setup is about to write into. A
// second copy installed elsewhere is somebody else's install and is left alone.
// The old uninstaller removes only the files its own install log recorded; no
// data\ file is ever in that log, so data\ survives by construction.

function NormalizePath(const P: String): String;
var
  S: String;
begin
  S := Trim(P);
  while (Length(S) > 0) and (S[Length(S)] = '\') do
    Delete(S, Length(S), 1);
  Result := Lowercase(S);
end;

function KeyIsOurs(const SubKeyName: String): Boolean;
var
  A: String;
  B: String;
begin
  A := SubKeyName;
  StringChangeEx(A, '{', '', True);
  StringChangeEx(A, '}', '', True);
  B := '{#AppId}' + '_is1';
  StringChangeEx(B, '{', '', True);
  StringChangeEx(B, '}', '', True);
  Result := CompareText(A, B) = 0;
end;

function PreviousUninstallString(): String;
var
  Names: TArrayOfString;
  I: Integer;
  Key: String;
  OldDir: String;
  NewDir: String;
begin
  Result := '';
  if not RegGetSubkeyNames(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall', Names) then exit;
  NewDir := NormalizePath(ExpandConstant('{app}'));
  for I := 0 to GetArrayLength(Names) - 1 do begin
    if KeyIsOurs(Names[I]) then begin
      Key := 'Software\Microsoft\Windows\CurrentVersion\Uninstall\' + Names[I];
      if not RegQueryStringValue(HKCU, Key, 'InstallLocation', OldDir) then exit;
      if NormalizePath(OldDir) <> NewDir then begin
        Log('A different CategoryHopper install exists at ' + OldDir +
            '; this install is going to ' + ExpandConstant('{app}') + ', so it is left alone.');
        exit;
      end;
      if RegQueryStringValue(HKCU, Key, 'UninstallString', Result) then exit;
    end;
  end;
  Result := '';
end;

function CleanPreviousVersion(): Boolean;
var
  Cmd: String;
  Exe: String;
  ResultCode: Integer;
begin
  Result := False;
  Cmd := PreviousUninstallString();
  if Cmd = '' then exit;

  Exe := Trim(Cmd);
  if (Length(Exe) > 0) and (Exe[1] = '"') then begin
    Delete(Exe, 1, 1);
    if Pos('"', Exe) > 0 then Exe := Copy(Exe, 1, Pos('"', Exe) - 1);
  end else begin
    if Pos(' ', Exe) > 0 then Exe := Copy(Exe, 1, Pos(' ', Exe) - 1);
  end;
  if not FileExists(Exe) then exit;

  Log('Removing the previous CategoryHopper in the same folder: ' + Exe);
  if Exec(Exe, '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART', '',
      SW_HIDE, ewWaitUntilTerminated, ResultCode) then begin
    Log('Previous uninstaller exit code: ' + IntToStr(ResultCode));
    Result := True;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  CleanPreviousVersion();
  Result := '';
end;
