; Nion Windows Installer (NSIS 3.x Unicode + Modern UI 2)
; Built via scripts/build-release.ps1
Unicode True
!include "MUI2.nsh"
!include "FileFunc.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "1.0.1"
!endif
!ifndef STAGE_DIR
  !error "STAGE_DIR must be defined via /DSTAGE_DIR=..."
!endif
!ifndef OUT_FILE
  !error "OUT_FILE must be defined via /DOUT_FILE=..."
!endif
!ifndef ICON_FILE
  !error "ICON_FILE must be defined via /DICON_FILE=..."
!endif

!define APP_NAME "Nion"
!define APP_PUBLISHER "WILLFU09"
!define APP_URL "https://github.com/WILLFU09/BaiJing"
!define APP_EXE "baijing.exe"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Nion"

Name "${APP_NAME} ${APP_VERSION}"
OutFile "${OUT_FILE}"
InstallDir "$LOCALAPPDATA\Nion"
InstallDirRegKey HKCU "${UNINST_KEY}" "InstallLocation"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 32
BrandingText "Nion ${APP_VERSION} · Local-First Personal Agent Canvas"

VIProductVersion "${APP_VERSION}.0"
VIAddVersionKey "ProductName" "${APP_NAME}"
VIAddVersionKey "CompanyName" "${APP_PUBLISHER}"
VIAddVersionKey "FileDescription" "Nion ${APP_VERSION} Windows 安装程序"
VIAddVersionKey "FileVersion" "${APP_VERSION}.0"
VIAddVersionKey "ProductVersion" "${APP_VERSION}"
VIAddVersionKey "LegalCopyright" "Copyright (c) 2026 ${APP_PUBLISHER}"

!define MUI_ABORTWARNING
!define MUI_ICON "${ICON_FILE}"
!define MUI_UNICON "${ICON_FILE}"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 Nion"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

Section "Nion 主程序与运行时" SecMain
  SectionIn RO

  ; 升级安装前温和结束正在运行的 Nion 进程，避免 exe 文件占用
  nsExec::ExecToStack 'taskkill /IM ${APP_EXE} /T'
  Pop $0
  Pop $1
  Sleep 500
  nsExec::ExecToStack 'taskkill /F /IM ${APP_EXE} /T'
  Pop $0
  Pop $1
  Sleep 300

  SetOutPath "$INSTDIR"
  SetOverwrite on

  ; 安装全部核心程序、运行时与预编译前端（排除 ECHO.md 单独做不覆盖保护）
  File /r /x "ECHO.md" "${STAGE_DIR}\*.*"

  ; 首次安装写入洁净长期记忆模板；覆盖升级时绝不覆盖用户既有 ECHO.md
  SetOutPath "$INSTDIR\grow\memory"
  SetOverwrite off
  File "${STAGE_DIR}\grow\memory\ECHO.md"
  SetOverwrite on

  ; 写入图标文件用于快捷方式与系统“应用与功能”展示
  SetOutPath "$INSTDIR"
  File "/oname=nion.ico" "${ICON_FILE}"

  ; 创建开始菜单与桌面快捷方式
  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortcut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\nion.ico" 0
  CreateShortcut "$SMPROGRAMS\${APP_NAME}\卸载 ${APP_NAME}.lnk" "$INSTDIR\Uninstall.exe" "" "$INSTDIR\nion.ico" 0
  CreateShortcut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\nion.ico" 0

  ; 生成卸载程序并注册 Windows 系统“应用”列表
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0

  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKCU "${UNINST_KEY}" "URLInfoAbout" "${APP_URL}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\nion.ico"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINST_KEY}" "EstimatedSize" "$0"
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  nsExec::ExecToStack 'taskkill /IM ${APP_EXE} /T'
  Pop $0
  Pop $1
  Sleep 400
  nsExec::ExecToStack 'taskkill /F /IM ${APP_EXE} /T'
  Pop $0
  Pop $1
  Sleep 300

  Delete "$DESKTOP\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\卸载 ${APP_NAME}.lnk"
  RMDir "$SMPROGRAMS\${APP_NAME}"

  DeleteRegKey HKCU "${UNINST_KEY}"

  ; 卸载清理程序目录（如用户数据仍需保留请先通过蓝图导出）
  RMDir /r "$INSTDIR"
SectionEnd
