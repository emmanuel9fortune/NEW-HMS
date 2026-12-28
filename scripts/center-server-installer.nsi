Unicode true
!include "MUI2.nsh"
; Keep compression per-file so NSIS does not need to map the full 300+ MB
; payload into one solid stream on lower-memory build and install PCs.
SetCompressor lzma

!ifndef PAYLOAD
  !error "PAYLOAD is required"
!endif
!ifndef OUTPUT
  !error "OUTPUT is required"
!endif

Name "Carepoint Server"
OutFile "${OUTPUT}"
InstallDir "$PROGRAMFILES64\Carepoint Center Server"
InstallDirRegKey HKLM "Software\Carepoint\CenterServer" "InstallDir"
RequestExecutionLevel admin
ShowInstDetails show
ShowUnInstDetails show

!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_TITLE "Carepoint server installed"
!define MUI_FINISHPAGE_TEXT "A fresh empty database is installed, the Carepoint database schema is initialized, and the server is started automatically. No MongoDB patient records are imported during installation."
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Var CarepointData

Function .onInit
  ReadEnvStr $CarepointData "ProgramData"
  StrCpy $CarepointData "$CarepointData\Carepoint"
FunctionEnd

Function un.onInit
  ReadEnvStr $CarepointData "ProgramData"
  StrCpy $CarepointData "$CarepointData\Carepoint"
FunctionEnd

Section "Install Carepoint Server" SEC_SERVER
  SetOutPath "$PLUGINSDIR"
  File "${PAYLOAD}\scripts\stop-center-server-before-upgrade.ps1"
  CreateDirectory "$CarepointData\logs"
  DetailPrint "Stopping Carepoint services before replacing PostgreSQL files..."
  ExecWait '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\stop-center-server-before-upgrade.ps1" -InstallRoot "$INSTDIR" -DataRoot "$CarepointData"' $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP|MB_OK "Carepoint could not stop its existing server or PostgreSQL service (exit code $0). No files were replaced. See $CarepointData\logs\upgrade-stop.log for the exact reason."
    Abort
  ${EndIf}

  SetOutPath "$INSTDIR"
  File /r "${PAYLOAD}\*"
  WriteRegStr HKLM "Software\Carepoint\CenterServer" "InstallDir" "$INSTDIR"
  CreateDirectory "$SMPROGRAMS\Carepoint"
  CreateShortcut "$SMPROGRAMS\Carepoint\Server logs.lnk" "$WINDIR\System32\notepad.exe" "$CarepointData\logs\center-server.log"
  CreateShortcut "$SMPROGRAMS\Carepoint\Initial Super Admin passkey.lnk" "$WINDIR\System32\notepad.exe" "$CarepointData\initial-admin-passkey.txt"
  CreateShortcut "$SMPROGRAMS\Carepoint\Initialize Carepoint Database.lnk" "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" "-NoLogo -NoProfile -ExecutionPolicy Bypass -File $\"$INSTDIR\scripts\initialize-carepoint-database.ps1$\" -InstallRoot $\"$INSTDIR$\" -DataRoot $\"$CarepointData$\"" "$INSTDIR\runtime\node.exe" 0 SW_SHOWNORMAL "" "Runs the administrator-requested database schema migration and starts Carepoint. Run as Administrator."

  CreateDirectory "$CarepointData\logs"
  FileOpen $1 "$CarepointData\logs\setup.log" a
  FileWrite $1 "Carepoint installer is launching PowerShell setup.$\r$\n"
  FileClose $1

  DetailPrint "Installing PostgreSQL, creating a fresh empty database, and starting Carepoint..."
  ExecWait '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\scripts\setup-center-server.ps1" -InstallRoot "$INSTDIR" -DataRoot "$CarepointData"' $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP|MB_OK "Carepoint setup did not complete (exit code $0). No existing hospital records were imported. Review the exact failing step in: $CarepointData\logs\setup.log"
    Abort
  ${EndIf}

  DetailPrint "Applying the Carepoint database schema and starting the server..."
  ExecWait '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\scripts\initialize-carepoint-database.ps1" -InstallRoot "$INSTDIR" -DataRoot "$CarepointData"' $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP|MB_OK "Carepoint files and PostgreSQL were installed, but database initialization or server startup failed (exit code $0). Review $CarepointData\logs\manual-migration.log and center-server.log."
    Abort
  ${EndIf}

  ExecShell "open" "$CarepointData\initial-admin-passkey.txt"

  WriteUninstaller "$INSTDIR\Uninstall.exe"
SectionEnd

Section "Uninstall"
  ExecWait '"$SYSDIR\schtasks.exe" /End /TN "Carepoint Center Server"'
  ExecWait '"$SYSDIR\schtasks.exe" /Delete /F /TN "Carepoint Center Server"'
  ExecWait '"$SYSDIR\net.exe" stop CarepointPostgreSQL'
  ExecWait '"$INSTDIR\postgres\bin\pg_ctl.exe" unregister -N CarepointPostgreSQL'
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="Carepoint Hospital Server LAN"'
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="Carepoint LAN Discovery"'
  Delete "$SMPROGRAMS\Carepoint\Server logs.lnk"
  Delete "$SMPROGRAMS\Carepoint\Initial Super Admin passkey.lnk"
  Delete "$SMPROGRAMS\Carepoint\Initialize Carepoint Database.lnk"
  RMDir "$SMPROGRAMS\Carepoint"
  DeleteRegKey HKLM "Software\Carepoint\CenterServer"
  RMDir /r "$INSTDIR"
  DetailPrint "Database and credentials in $CarepointData were preserved."
SectionEnd
