; Terminate any running godwit-maild.exe inside this installation before upgrade or uninstall.
!macro NSIS_HOOK_PREINSTALL
  ${If} ${FileExists} "$INSTDIR\godwit-maild.exe"
    nsExec::ExecToLog 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "Get-Process -Name godwit-maild -ErrorAction SilentlyContinue | Where-Object { $$_.Path -ieq $\'$INSTDIR\godwit-maild.exe$\' } | Stop-Process -Force -ErrorAction SilentlyContinue"'
    Sleep 400
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ${If} ${FileExists} "$INSTDIR\godwit-maild.exe"
    nsExec::ExecToLog 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "Get-Process -Name godwit-maild -ErrorAction SilentlyContinue | Where-Object { $$_.Path -ieq $\'$INSTDIR\godwit-maild.exe$\' } | Stop-Process -Force -ErrorAction SilentlyContinue"'
    Sleep 400
  ${EndIf}
!macroend
