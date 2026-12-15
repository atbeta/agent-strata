@echo off
setlocal
set "P0=%LOCALAPPDATA%\StrataComputerP0"
echo Agent Strata - WinApp 0.8.0 real application probe
echo Close every Notepad and Calculator window before continuing.
echo The probe opens one disposable Notepad test file and one Calculator instance,
echo writes sample text, presses calculator buttons through UI Automation,
echo and captures only those windows.
echo Do not use the mouse or keyboard while it runs.
echo Results stay in %P0%\run-p1-*
pwsh.exe -NoProfile -STA -File "%P0%\probe-computer-p1.ps1"
set "status=%errorlevel%"
if not "%status%"=="0" echo Probe incomplete. Keep the error above for diagnosis.
pause
exit /b %status%
