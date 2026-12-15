@echo off
setlocal
set "P0=%LOCALAPPDATA%\StrataComputerP0"
echo Agent Strata - WinApp 0.8.0 local smoke test
echo Creates a disposable test window, enters sample text, invokes Verify,
echo and captures only the test window. No existing document is used.
echo Results stay in %P0%\run-*
echo Close the test window to cancel. Do not click Verify yourself.
pwsh.exe -NoProfile -STA -File "%P0%\probe-computer-windows.ps1"
set "status=%errorlevel%"
if not "%status%"=="0" echo Test incomplete. Keep the error above for diagnosis.
pause
exit /b %status%

