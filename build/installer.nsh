!macro customInit
  !ifdef APP_ARM64
    !ifndef APP_64
      !ifndef APP_32
        ${ifNot} ${IsNativeARM64}
          MessageBox MB_ICONSTOP|MB_OK "This Kangaroo installer is for Windows ARM64 only.$\r$\nPlease run it on a Windows ARM64 device, or build an x64 installer for this PC."
          Abort
        ${endif}
      !endif
    !endif
  !endif
!macroend

!macro customInstallMode
  StrCpy $isForceMachineInstall "1"
  StrCpy $isForceCurrentInstall "0"
!macroend

!macro customInstall
  !ifdef APP_ARM64
    !ifndef APP_64
      !ifndef APP_32
        SetOutPath "$INSTDIR"
        File /oname=Kangaroo.exe "/Volumes/WisdomT9/SynologyDrive/03_Code/my-textbundle-editor/dist/win-arm64-unpacked/Kangaroo.exe"
        File /oname=d3dcompiler_47.dll "/Volumes/WisdomT9/SynologyDrive/03_Code/my-textbundle-editor/dist/win-arm64-unpacked/d3dcompiler_47.dll"
        File /oname=dxcompiler.dll "/Volumes/WisdomT9/SynologyDrive/03_Code/my-textbundle-editor/dist/win-arm64-unpacked/dxcompiler.dll"
        File /oname=dxil.dll "/Volumes/WisdomT9/SynologyDrive/03_Code/my-textbundle-editor/dist/win-arm64-unpacked/dxil.dll"
        File /oname=ffmpeg.dll "/Volumes/WisdomT9/SynologyDrive/03_Code/my-textbundle-editor/dist/win-arm64-unpacked/ffmpeg.dll"
        File /oname=libEGL.dll "/Volumes/WisdomT9/SynologyDrive/03_Code/my-textbundle-editor/dist/win-arm64-unpacked/libEGL.dll"
        File /oname=libGLESv2.dll "/Volumes/WisdomT9/SynologyDrive/03_Code/my-textbundle-editor/dist/win-arm64-unpacked/libGLESv2.dll"
        File /oname=vk_swiftshader.dll "/Volumes/WisdomT9/SynologyDrive/03_Code/my-textbundle-editor/dist/win-arm64-unpacked/vk_swiftshader.dll"
        File /oname=vulkan-1.dll "/Volumes/WisdomT9/SynologyDrive/03_Code/my-textbundle-editor/dist/win-arm64-unpacked/vulkan-1.dll"
      !endif
    !endif
  !endif
  File /oname=kangarooicon.ico "${BUILD_RESOURCES_DIR}\kangarooicon.ico"

  StrCpy $0 "$appExe"
  StrCpy $1 "$INSTDIR\kangarooicon.ico"
  ${ifNot} ${FileExists} "$0"
    ${if} ${FileExists} "$INSTDIR\electron.exe"
      CopyFiles /SILENT "$INSTDIR\electron.exe" "$0"
    ${endif}
  ${endif}
  ${ifNot} ${FileExists} "$0"
    ${if} ${FileExists} "$INSTDIR\electron.exe"
      StrCpy $0 "$INSTDIR\electron.exe"
    ${endif}
  ${endif}
  ${ifNot} ${FileExists} "$0"
    Delete "$newDesktopLink"
    Delete "$oldDesktopLink"
    Delete "$newStartMenuLink"
    Delete "$oldStartMenuLink"
    MessageBox MB_ICONSTOP|MB_OK "Kangaroo executable was not installed.$\r$\nExpected: $appExe$\r$\nPlease remove the old installation and run this installer again."
    Abort
  ${endif}

  WriteRegStr SHELL_CONTEXT "Software\Classes\Directory\shell\Kangaroo.Open" "" "用 Kangaroo 打开"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Directory\shell\Kangaroo.Open" "MUIVerb" "用 Kangaroo 打开"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Directory\shell\Kangaroo.Open" "Icon" "$1,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Directory\shell\Kangaroo.Open\command" "" '"$0" "%1"'

  WriteRegStr SHELL_CONTEXT "Software\Classes\Directory\Background\shell\Kangaroo.Open" "" "用 Kangaroo 打开"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Directory\Background\shell\Kangaroo.Open" "MUIVerb" "用 Kangaroo 打开"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Directory\Background\shell\Kangaroo.Open" "Icon" "$1,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Directory\Background\shell\Kangaroo.Open\command" "" '"$0" "%V"'

  SetShellVarContext current
  Delete "$DESKTOP\Kangaroo.lnk"
  Delete "$SMPROGRAMS\Kangaroo.lnk"

  SetShellVarContext all
  Delete "$DESKTOP\Kangaroo.lnk"
  Delete "$SMPROGRAMS\Kangaroo.lnk"

  !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
    CreateShortCut "$DESKTOP\Kangaroo.lnk" "$0" "" "$1" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$DESKTOP\Kangaroo.lnk" "${APP_ID}"
  !endif

  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    CreateShortCut "$SMPROGRAMS\Kangaroo.lnk" "$0" "" "$1" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$SMPROGRAMS\Kangaroo.lnk" "${APP_ID}"
  !endif

  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'

  !insertmacro UPDATEFILEASSOC
!macroend

!macro customUnInstall
  DeleteRegKey SHELL_CONTEXT "Software\Classes\Directory\shell\Kangaroo.Open"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\Directory\Background\shell\Kangaroo.Open"

  !insertmacro UPDATEFILEASSOC
!macroend
