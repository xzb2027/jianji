; 简记 NSIS 安装脚本
!define APP_NAME "简记"
!define APP_VERSION "2027.1.2"
!define APP_EXE "简记.exe"
!define SRC_EXE "mdnote2.exe"
!define APP_PUBLISHER "简记"

Name "${APP_NAME} ${APP_VERSION}"
OutFile "简记_v${APP_VERSION}_安装包.exe"
InstallDir "$PROGRAMFILES64\${APP_NAME}"
InstallDirRegKey HKLM "Software\${APP_NAME}" "InstallDir"
RequestExecutionLevel admin
SetCompressor /SOLID lzma

; 界面（MUI2 + 品牌横幅，替代默认朴素向导）
!include "MUI2.nsh"
!define MUI_ABORTWARNING
!define MUI_ICON "src-tauri\icons\icon.ico"
!define MUI_UNICON "src-tauri\icons\icon.ico"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_BITMAP "installer-assets\header.bmp"
!define MUI_HEADERIMAGE_RIGHT
!define MUI_WELCOMEFINISHPAGE_BITMAP "installer-assets\welcome.bmp"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "installer-assets\welcome.bmp"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

; 安装
Section "MainSection" SEC01
  SetOutPath "$INSTDIR"
  File "src-tauri\target\x86_64-pc-windows-gnu\release\${SRC_EXE}"
  ; exe 静态导入 WebView2Loader.dll（import table 可见 __IMPORT_DESCRIPTOR_WebView2Loader），
  ; 必须与 exe 同级分发，否则启动报缺。用编译期 !if /FileExists 判断：存在才写 File 语句，
  ; 缺文件时跳过而不让 makensis 中止。
  !if /FileExists "src-tauri\target\x86_64-pc-windows-gnu\release\WebView2Loader.dll"
    File "src-tauri\target\x86_64-pc-windows-gnu\release\WebView2Loader.dll"
  !endif
  ; 先清上次残留的 .old，避免 Rename 因目标已存在失败；成败一律看 IfErrors。
  ; 不能用 IfFileExists 当成功判据：.old 残留时两次 Rename 都失败，但 简记.exe 仍在，
  ; 会误判成功、继续写注册表，用户看到「安装完成」却还是旧版本。
  Delete /REBOOTOK "$INSTDIR\${APP_EXE}.old"
  IfFileExists "$INSTDIR\${APP_EXE}" 0 no_old_exe
    ClearErrors
    Rename "$INSTDIR\${APP_EXE}" "$INSTDIR\${APP_EXE}.old"
    IfErrors 0 no_old_exe
      ; 旧 exe 被占用：明确报错中止，不静默假成功
      MessageBox MB_OK|MB_ICONSTOP "无法替换 $INSTDIR\${APP_EXE}（文件被占用）。$\r$\n请先关闭正在运行的简记后重新安装。" /SD IDOK
      Abort
  no_old_exe:
  ClearErrors
  Rename "$INSTDIR\${SRC_EXE}" "$INSTDIR\${APP_EXE}"
  IfErrors 0 rename_ok
    IfFileExists "$INSTDIR\${APP_EXE}.old" 0 +2
      Rename "$INSTDIR\${APP_EXE}.old" "$INSTDIR\${APP_EXE}"   ; 回滚
    MessageBox MB_OK|MB_ICONSTOP "安装失败：无法写入 $INSTDIR\${APP_EXE}。$\r$\n请检查目录权限或关闭占用程序。" /SD IDOK
    Abort
  rename_ok:
  Delete /REBOOTOK "$INSTDIR\${APP_EXE}.old"
  ; 写注册表
  WriteRegStr HKLM "Software\${APP_NAME}" "InstallDir" "$INSTDIR"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_NAME}" "DisplayName" "${APP_NAME} ${APP_VERSION}"
  ; 路径含空格（默认 $PROGRAMFILES64\简记），UninstallString 必须带引号，「设置 → 应用」才能启动卸载器
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_NAME}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_NAME}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_NAME}" "DisplayVersion" "${APP_VERSION}"
  ; 卸载器
  WriteUninstaller "$INSTDIR\uninstall.exe"
  ; 开始菜单
  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortcut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
  CreateShortcut "$SMPROGRAMS\${APP_NAME}\卸载.lnk" "$INSTDIR\uninstall.exe"
SectionEnd

; 卸载时清理简记通过「打开方式」写入的文件关联残留，
; 否则卸载后文件类型仍关联到「简记 文档」，且已无程序入口可恢复。
!macro RemoveAssoc EXT
  DeleteRegValue HKCU "Software\Classes\.${EXT}\OpenWithProgids" "MDNote2.File"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.${EXT}\OpenWithProgids" "MDNote2.File"
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.${EXT}\UserChoice" "ProgId"
  StrCmp $0 "MDNote2.File" 0 +2
    DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.${EXT}\UserChoice"
!macroend

; 卸载
Section "Uninstall"
  Delete "$INSTDIR\${APP_EXE}"
  Delete "$INSTDIR\${SRC_EXE}"
  Delete "$INSTDIR\${APP_EXE}.old"   ; 清掉备份，否则 RMDir "$INSTDIR" 删不掉
  Delete "$INSTDIR\WebView2Loader.dll"
  Delete "$INSTDIR\uninstall.exe"
  ; $INSTDIR\data 与 %APPDATA%\com.mdnote.editor2 都可能存 config.json + snapshots（未保存草稿），
  ; 所以两处统一询问后再决定是否删除；/SD IDNO 让静默卸载（uninstall.exe /S）默认保留数据。
  MessageBox MB_YESNO|MB_ICONQUESTION "是否同时删除简记的用户设置与未保存草稿？$\r$\n$\r$\n位置：$INSTDIR\data 与 %APPDATA%\com.mdnote.editor2$\r$\n$\r$\n选择「否」：仅卸载程序，保留这些数据。" /SD IDNO IDYES del_user_data
    Goto keep_user_data
  del_user_data:
    RMDir /r "$INSTDIR\data"
    RMDir /r "$APPDATA\com.mdnote.editor2"
  keep_user_data:
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\卸载.lnk"
  RMDir "$SMPROGRAMS\${APP_NAME}"
  DeleteRegKey HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_NAME}"
  DeleteRegKey HKLM "Software\${APP_NAME}"
  ; 清理文件关联，让文件类型恢复系统默认打开方式
  DeleteRegKey HKCU "Software\Classes\MDNote2.File"
  ; 用户数据删除统一由上方询问处理（含静默 /SD），此处只清理文件关联，不再重复弹框。
  !insertmacro RemoveAssoc md
  !insertmacro RemoveAssoc markdown
  !insertmacro RemoveAssoc mdown
  !insertmacro RemoveAssoc txt
  !insertmacro RemoveAssoc log
  !insertmacro RemoveAssoc py
  !insertmacro RemoveAssoc ps1
  !insertmacro RemoveAssoc bat
  !insertmacro RemoveAssoc ini
  !insertmacro RemoveAssoc json
  System::Call 'shell32::SHChangeNotify(i0x08000000,i0,i0,i0)'
SectionEnd
