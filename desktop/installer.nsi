; safeDoc 설치 파일 (NSIS 3). 직접 부르지 않고 `npm run package:installer`로 만든다.
;
; - 관리자 권한 없이 현재 사용자용으로 설치한다.
; - AI 모델(약 3.4GB)은 넣지 않는다. 설치 중에 model-setup.exe가 옆에 있는 파일을 복사하거나 인터넷에서 받는다.
;   모델 없이도 설치는 끝난다. 설치 파일을 다시 실행하면 모델만 이어서 준비한다.
; - 설치한 파일의 이름을 하나씩 지운다(files.nsh). 폴더를 통째로 지우지 않으므로 이용자가 넣은 파일은 남는다.

Unicode true
ManifestDPIAware true
RequestExecutionLevel user
SetCompressor /SOLID lzma

!include MUI2.nsh
!include FileFunc.nsh
!include LogicLib.nsh
!include WinVer.nsh
!include x64.nsh
!include "${LISTS}\files.nsh"

!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\safeDoc"
!define DATA_DIR "$LOCALAPPDATA\kr.safedoc.desktop"
!define EDGE_CLIENTS "Microsoft\EdgeUpdate\Clients"
; Microsoft가 배포하는 WebView2 Evergreen 부트스트래퍼와 그 제품 번호
!ifndef WEBVIEW_URL
  !define WEBVIEW_URL "https://go.microsoft.com/fwlink/p/?LinkId=2124703"
!endif
!ifndef WEBVIEW_ID
  !define WEBVIEW_ID "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
!endif

Name "safeDoc"
BrandingText "safeDoc ${VERSION}"
SetFont /LANG=1042 "맑은 고딕" 9
SpaceTexts "프로그램 크기(AI 모델 제외): " "남은 디스크 공간: "
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\safeDoc"
InstallDirRegKey HKCU "${UNINSTALL_KEY}" "InstallLocation"

VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=1042 "ProductName" "safeDoc"
VIAddVersionKey /LANG=1042 "FileDescription" "safeDoc 설치"
VIAddVersionKey /LANG=1042 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=1042 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=1042 "LegalCopyright" "safeDoc"

Var FinishText

!define MUI_ICON "icons\icon.ico"
!define MUI_UNICON "icons\icon.ico"
!define MUI_ABORTWARNING
!define MUI_WELCOMEFINISHPAGE_BITMAP "icons\installer-side.bmp"

!define MUI_WELCOMEPAGE_TITLE "safeDoc을 설치합니다"
!define MUI_WELCOMEPAGE_TEXT "문서 속 개인정보를 이 PC 안에서 찾아 가리는 프로그램입니다.$\r$\n$\r$\nAI 모델(약 3.4GB)은 설치 중에 준비합니다. 설치 파일과 같은 폴더에 모델 파일이 있으면 그것을 쓰고, 없으면 인터넷에서 받습니다. 인터넷 속도에 따라 몇 분에서 수십 분이 걸립니다.$\r$\n$\r$\n문서와 개인정보는 어디로도 보내지 않습니다.$\r$\n$\r$\n[다음]을 누르십시오."
!insertmacro MUI_PAGE_WELCOME

!define MUI_DIRECTORYPAGE_TEXT_TOP "아래 폴더에 설치합니다. 그대로 두고 [설치]를 누르면 됩니다.$\r$\n$\r$\nAI 모델까지 약 3.6GB가 필요합니다. 공간이 모자라면 [찾아보기]에서 다른 디스크를 고르십시오."
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfInstalled
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE CheckWritable
!insertmacro MUI_PAGE_DIRECTORY

!insertmacro MUI_PAGE_INSTFILES

!define MUI_FINISHPAGE_TITLE "설치가 끝났습니다"
!define MUI_FINISHPAGE_TEXT "$FinishText"
!define MUI_FINISHPAGE_TEXT_LARGE
!define MUI_FINISHPAGE_RUN "$INSTDIR\safeDoc.exe"
!define MUI_FINISHPAGE_RUN_TEXT "safeDoc 실행"
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "Korean"

; 실행 중인 파일은 쓰기로 열 수 없다. 열리지 않으면 $1을 1로 한다.
!macro CheckInUse FILE
  ${If} ${FileExists} "${FILE}"
    ClearErrors
    FileOpen $0 "${FILE}" a
    ${If} ${Errors}
      StrCpy $1 1
    ${Else}
      FileClose $0
    ${EndIf}
  ${EndIf}
!macroend

; 강제로 끄지 않고 이용자가 작업을 저장하고 닫게 한다
!macro WaitUntilClosed
  ${Do}
    StrCpy $1 0
    !insertmacro CheckInUse "$INSTDIR\safeDoc.exe"
    !insertmacro CheckInUse "$INSTDIR\engine\llama-server.exe"
    ${If} $1 = 0
      ${ExitDo}
    ${EndIf}
    ${If} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "safeDoc이 실행 중입니다.$\r$\n작업을 저장하고 safeDoc 창을 닫은 뒤 [다시 시도]를 누르십시오." /SD IDCANCEL IDCANCEL`
      SetErrorLevel 1
      Quit
    ${EndIf}
  ${Loop}
!macroend

Function .onInit
  ${IfNot} ${RunningX64}
  ${OrIfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "safeDoc은 64비트 Windows 10 이상에서 쓸 수 있습니다." /SD IDOK
    Abort
  ${EndIf}
  System::Call 'kernel32::CreateMutex(p 0, i 0, t "safeDocSetup") p .r1 ?e'
  Pop $0
  ${If} $0 = 183 ; ERROR_ALREADY_EXISTS
    MessageBox MB_OK|MB_ICONEXCLAMATION "safeDoc 설치가 이미 실행 중입니다." /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

; 이미 설치했으면 같은 자리에 덮어쓴다. 다른 폴더를 고르면 앞의 설치와 모델이 버려진 채 남는다.
Function SkipIfInstalled
  ReadRegStr $0 HKCU "${UNINSTALL_KEY}" "InstallLocation"
  ${If} $0 == $INSTDIR
  ${AndIf} ${FileExists} "$INSTDIR\uninstall.exe"
    Abort
  ${EndIf}
FunctionEnd

Function CheckWritable
  ClearErrors
  CreateDirectory "$INSTDIR"
  FileOpen $0 "$INSTDIR\safedoc-write-test.tmp" w
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONEXCLAMATION "이 폴더에는 설치할 수 없습니다. 다른 폴더를 고르십시오."
    Abort
  ${EndIf}
  FileClose $0
  Delete "$INSTDIR\safedoc-write-test.tmp"
  RMDir "$INSTDIR" ; 비어 있을 때만 지워진다
FunctionEnd

; $0에 설치된 WebView2 버전을 담는다. 없으면 빈 값.
Function FindWebView
  ReadRegStr $0 HKLM "SOFTWARE\WOW6432Node\${EDGE_CLIENTS}\${WEBVIEW_ID}" "pv"
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    ReadRegStr $0 HKCU "Software\${EDGE_CLIENTS}\${WEBVIEW_ID}" "pv"
  ${EndIf}
  ${If} $0 == "0.0.0.0"
    StrCpy $0 ""
  ${EndIf}
FunctionEnd

Section "" PROGRAM
  !insertmacro WaitUntilClosed

  ; 앞 버전이 설치한 파일은 앞 버전의 제거 프로그램이 안다. 모델과 바로가기는 남긴다.
  ${If} ${FileExists} "$INSTDIR\uninstall.exe"
    DetailPrint "이전에 설치한 프로그램 파일을 바꿉니다"
    ExecWait '"$INSTDIR\uninstall.exe" /S /UPDATE _?=$INSTDIR'
  ${EndIf}

  SetOutPath "$INSTDIR"
  File /r "${STAGE}\*"
  WriteUninstaller "$INSTDIR\uninstall.exe"

  CreateShortcut "$SMPROGRAMS\safeDoc.lnk" "$INSTDIR\safeDoc.exe"
  CreateShortcut "$DESKTOP\safeDoc.lnk" "$INSTDIR\safeDoc.exe"

  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "safeDoc"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\safeDoc.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "safeDoc"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1

  InitPluginsDir
  File "/oname=$PLUGINSDIR\model-setup.exe" "${HELPER}"
  File "/oname=$PLUGINSDIR\models.json" "${MODEL_SPEC}"
  StrCpy $FinishText "바탕화면이나 시작 메뉴의 safeDoc을 눌러 실행하십시오."

  Call FindWebView
  ${If} $0 == ""
    DetailPrint "화면을 여는 데 필요한 Microsoft WebView2를 설치합니다"
    ExecWait '"$PLUGINSDIR\model-setup.exe" --fetch "${WEBVIEW_URL}" "$PLUGINSDIR\webview2.exe"' $1
    ${If} $1 = 0
      ExecWait '"$PLUGINSDIR\webview2.exe" /silent /install'
    ${EndIf}
    Call FindWebView
    ${If} $0 == ""
      MessageBox MB_OK|MB_ICONEXCLAMATION "safeDoc 창을 여는 데 필요한 Microsoft WebView2를 설치하지 못했습니다.$\r$\n인터넷 연결을 확인한 뒤 설치 파일을 다시 실행하십시오." /SD IDOK
    ${EndIf}
  ${EndIf}

  DetailPrint "AI 모델을 준비합니다"
  StrCpy $2 "--owner $HWNDPARENT"
  ${If} ${Silent}
    StrCpy $2 "--quiet"
  ${EndIf}
  ; $EXEDIR이 드라이브 루트(E:\)이면 끝의 \가 따옴표를 먹으므로 \.을 붙인다
  ClearErrors
  ExecWait '"$PLUGINSDIR\model-setup.exe" --spec "$PLUGINSDIR\models.json" --source "$EXEDIR\." --dest "$INSTDIR\models" $2' $1
  ${If} ${Errors}
    StrCpy $1 1
  ${EndIf}
  ${If} $1 = 2
    DetailPrint "AI 속도 향상 파일은 준비하지 못했습니다"
    StrCpy $FinishText "$FinishText$\r$\n$\r$\nAI 속도를 높이는 파일은 받지 못했습니다. 그대로 써도 되고, 설치 파일을 다시 실행하면 받습니다."
  ${ElseIf} $1 <> 0
    DetailPrint "AI 모델은 준비하지 못했습니다"
    StrCpy $FinishText "$FinishText$\r$\n$\r$\nAI 모델은 아직 준비되지 않았습니다. 규칙으로 찾는 기능은 지금도 쓸 수 있습니다.$\r$\n설치 파일을 다시 실행하면 모델을 이어서 준비합니다."
  ${EndIf}

  ; 앱 목록에 보이는 크기(KB). ${GetSize}는 2GB가 넘는 파일을 세지 못하므로 모델은 64비트 크기로 더한다.
  SectionGetSize ${PROGRAM} $0
  FindFirst $1 $2 "$INSTDIR\models\*.gguf*"
  ${DoWhile} $2 != ""
    StrCpy $5 "$INSTDIR\models\$2"
    System::Call 'kernel32::GetCompressedFileSizeW(w r5, *i 0 r3) i .r4'
    IntOp $3 $3 << 22
    IntOp $4 $4 >>> 10
    IntOp $0 $0 + $3
    IntOp $0 $0 + $4
    FindNext $1 $2
  ${Loop}
  FindClose $1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "EstimatedSize" $0
SectionEnd

; 오른쪽 클릭 메뉴는 이 설치본을 가리킬 때만 지운다 (폴더로 받은 다른 safeDoc의 것은 남긴다)
!macro RemoveContextMenu EXT
  ReadRegStr $0 HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\safeDoc\command" ""
  ${If} $0 == '"$INSTDIR\safeDoc.exe" "%1"'
    DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\safeDoc"
  ${EndIf}
!macroend

Section "Uninstall"
  !insertmacro WaitUntilClosed
  SetOutPath "$TEMP"

  !insertmacro RemoveProgramFiles
  ${GetParameters} $1
  ClearErrors
  ${GetOptions} $1 "/UPDATE" $2
  ${IfNot} ${Errors}
    Return
  ${EndIf}

  !insertmacro RemoveModelFiles
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"

  Delete "$DESKTOP\safeDoc.lnk"
  Delete "$SMPROGRAMS\safeDoc.lnk"
  !insertmacro RemoveContextMenu txt
  !insertmacro RemoveContextMenu csv
  !insertmacro RemoveContextMenu xlsx
  !insertmacro RemoveContextMenu docx
  !insertmacro RemoveContextMenu hwpx
  !insertmacro RemoveContextMenu hwp
  !insertmacro RemoveContextMenu pdf
  DeleteRegKey HKCU "${UNINSTALL_KEY}"

  ${If} ${FileExists} "${DATA_DIR}\*"
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "safeDoc에서 저장한 설정(처리 방식, 직접 만든 규칙과 목록)도 지울까요?$\r$\n다시 설치할 계획이면 [아니요]를 누르십시오. 문서는 어느 쪽이든 지우지 않습니다." /SD IDNO IDNO +2
      RMDir /r "${DATA_DIR}"
  ${EndIf}
SectionEnd
