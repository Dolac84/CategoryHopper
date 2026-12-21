; CategoryHopper 2.0.0 - per-user installer, no admin.
; Build: ISCC.exe /DAppVersion=2.0.0 CategoryHopper.iss
;
; Installs CategoryHopper.exe (which carries its own Node runtime and the whole
; app inside it) plus the launcher, license and readme to
; %LOCALAPPDATA%\Programs\CategoryHopper, with a Start-menu and optional desktop
; shortcut. Writes no registry keys outside HKCU. Uninstall removes the program
; folder only; the user's data\ folder (game -> category map, default-category
; choice and the encrypted Twitch link) is left alone.
;
; The AppId GUID is 1.1.0's and 1.2.0's, unchanged, so 2.0.0 upgrades that
; install in place instead of appearing as a second entry in Add/Remove.
;
; No prerequisite: 1.2.0 needed Node on PATH, this build does not.

#ifndef AppVersion
  #define AppVersion "2.0.0"
#endif
#define AppName "CategoryHopper"
#define Launcher "CategoryHopper.exe"
#define StageDir "..\stage\CategoryHopper"

[Setup]
AppId={{8F3A5C21-6B4D-4E9A-9C7E-2D1B4A6C8E30}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=Dolac84
AppPublisherURL=https://github.com/Dolac84/CategoryHopper
AppSupportURL=https://github.com/Dolac84/CategoryHopper
VersionInfoVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=
OutputDir=..\dist
OutputBaseFilename={#AppName}-{#AppVersion}-setup-win64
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
Name: "{group}\{#AppName}"; Filename: "{app}\{#Launcher}"; WorkingDir: "{app}"; IconFilename: "{app}\{#Launcher}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#Launcher}"; WorkingDir: "{app}"; IconFilename: "{app}\{#Launcher}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#Launcher}"; Description: "Start {#AppName}"; Flags: nowait postinstall skipifsilent
