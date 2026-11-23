!define TRAJECTORY_SHORTCUT_ICON "Trajectory-Desk-Tj-Porcelain.ico"

!macro NotifyTrajectoryItem path
  ; SHCNE_UPDATEITEM, SHCNF_PATHW | SHCNF_FLUSHNOWAIT
  System::Call 'shell32::SHChangeNotify(i 0x2000, i 0x2005, w "${path}", p 0)'
!macroend

; Named shortcuts may predate either the product name or the executable name.
!macro MigrateTrajectoryShortcut folder
  ${If} ${FileExists} "${folder}\${TRAJECTORY_INSTALL_KEY}.lnk"
    StrCpy $R9 "${folder}\${TRAJECTORY_INSTALL_KEY}.lnk"
    Call RefreshTrajectoryShortcut
    !insertmacro IsShortcutTarget "${folder}\${TRAJECTORY_INSTALL_KEY}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 == 1
      ${If} ${FileExists} "${folder}\${PRODUCTNAME}.lnk"
        !insertmacro IsShortcutTarget "${folder}\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
        Pop $0
        ${If} $0 == 1
          Delete "${folder}\${TRAJECTORY_INSTALL_KEY}.lnk"
        ${EndIf}
      ${Else}
        Rename "${folder}\${TRAJECTORY_INSTALL_KEY}.lnk" "${folder}\${PRODUCTNAME}.lnk"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro RefreshTrajectoryFolder folder
  !if "${TRAJECTORY_INSTALL_KEY}" != "${PRODUCTNAME}"
    !insertmacro MigrateTrajectoryShortcut "${folder}"
  !endif
  StrCpy $R9 "${folder}\${PRODUCTNAME}.lnk"
  Call RefreshTrajectoryShortcut
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro RefreshTrajectoryFolder "$SMPROGRAMS"
  !if "${STARTMENUFOLDER}" != ""
    !insertmacro RefreshTrajectoryFolder "$SMPROGRAMS\$AppStartMenuFolder"
  !endif
  !insertmacro RefreshTrajectoryFolder "$DESKTOP"
  !insertmacro NotifyTrajectoryItem "$INSTDIR\${TRAJECTORY_SHORTCUT_ICON}"
  !insertmacro NotifyTrajectoryItem "$INSTDIR\${MAINBINARYNAME}.exe"
!macroend
