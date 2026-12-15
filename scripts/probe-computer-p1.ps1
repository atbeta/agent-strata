param(
    [string]$Root = (Join-Path $env:LOCALAPPDATA 'StrataComputerP0')
)

$ErrorActionPreference = 'Stop'

function Get-UiNode($Nodes) {
    if ($null -eq $Nodes) { return }
    foreach ($node in $Nodes) {
        $node
        if ($node.children) { Get-UiNode $node.children }
    }
}

function ConvertTo-NormalizedText($Value) {
    if ($null -eq $Value) { return '' }
    return (([string]$Value) -replace "`r`n", "`n") -replace "`r", "`n"
}

function Set-Check([string]$Name, [string]$Status, [string]$Detail = '') {
    $script:report.checks[$Name] = [ordered]@{ status = $Status; detail = $Detail }
}

function Invoke-WinApp {
    param(
        [Parameter(Mandatory = $true)][string]$Step,
        [Parameter(Mandatory = $true)][AllowEmptyString()][string[]]$Command,
        [long]$Window = 0,
        [switch]$AllowFailure,
        [int]$TimeoutMs = 20000
    )

    $proc = [Diagnostics.Process]::new()
    $info = $proc.StartInfo
    $info.FileName = $script:winapp
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    $arguments = @('ui') + $Command
    if ($Window -gt 0) { $arguments += @('-w', "$Window") }
    $arguments += '--json'
    foreach ($arg in $arguments) { $info.ArgumentList.Add($arg) }

    $timer = [Diagnostics.Stopwatch]::StartNew()
    $started = $false
    try {
        $started = $proc.Start()
        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $stderrTask = $proc.StandardError.ReadToEndAsync()
        if (!$proc.WaitForExit($TimeoutMs)) {
            $proc.Kill($true)
            $proc.WaitForExit()
            throw "$Step timed out; not retrying a possibly mutating command"
        }
        $proc.WaitForExit()
        $stdout = $stdoutTask.GetAwaiter().GetResult()
        $stderr = $stderrTask.GetAwaiter().GetResult()
        $stdout | Set-Content -LiteralPath (Join-Path $script:run "$Step.stdout.json") -Encoding utf8
        $stderr | Set-Content -LiteralPath (Join-Path $script:run "$Step.stderr.txt") -Encoding utf8
        $parsed = $null
        if (![string]::IsNullOrWhiteSpace($stdout)) {
            $parsed = $stdout | ConvertFrom-Json -Depth 100 -NoEnumerate
        }
        $result = [pscustomobject]@{
            data = $parsed
            exitCode = $proc.ExitCode
            ms = $timer.ElapsedMilliseconds
            stderr = $stderr
        }
        if ($proc.ExitCode -ne 0 -and !$AllowFailure) {
            throw "$Step exited $($proc.ExitCode)"
        }
        $result
    } finally {
        try {
            if ($started -and !$proc.HasExited) {
                $proc.Kill($true)
                $null = $proc.WaitForExit(2000)
            }
            $code = if ($started -and $proc.HasExited) { $proc.ExitCode }
            $script:report.steps[$Step] = @{ ms = $timer.ElapsedMilliseconds; exitCode = $code }
        } finally {
            $proc.Dispose()
        }
    }
}

function Resolve-SingleWindow([int]$ProcessId, [string]$Prefix) {
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        $result = Invoke-WinApp -Step "$Prefix-windows-$attempt" -Command @('list-windows', '-a', "$ProcessId") -AllowFailure
        if ($result.exitCode -eq 0 -and $null -ne $result.data) {
            $windows = @($result.data | Where-Object { $_.width -gt 100 -and $_.height -gt 100 })
            if ($windows.Count -eq 1) { return [long]$windows[0].hwnd }
        }
        Start-Sleep -Milliseconds 700
    }
    throw "Could not resolve exactly one visible window for PID $ProcessId"
}

function Assert-OneWindow($Tree, [long]$Hwnd, [string]$Label) {
    $windows = @($Tree.windows)
    if ($windows.Count -ne 1 -or $windows[0].hwnd -ne $Hwnd) {
        throw "$Label target is not exactly one preserved window"
    }
}

function Find-EditableSelector($Tree, [long]$Hwnd) {
    Assert-OneWindow $Tree $Hwnd 'Notepad'
    $nodes = @(Get-UiNode $Tree.windows[0].elements)
    $candidates = @($nodes | Where-Object {
        ($_.type -eq 'Edit' -or $_.type -eq 'Document') -and $_.isEnabled -and !$_.isOffscreen
    })
    $writable = @($candidates | Where-Object { $_.isEditable -eq $true })
    if ($writable.Count -eq 1 -and $writable[0].selector) {
        return [string]$writable[0].selector
    }
    if ($candidates.Count -eq 1 -and $candidates[0].selector) {
        return [string]$candidates[0].selector
    }
    throw "Notepad editable control is not unique: candidates=$($candidates.Count), writable=$($writable.Count)"
}

function Find-AutomationNode($Tree, [long]$Hwnd, [string]$AutomationId) {
    Assert-OneWindow $Tree $Hwnd 'Calculator'
    $nodes = @(Get-UiNode $Tree.windows[0].elements)
    $matches = @($nodes | Where-Object {
        $_.automationId -eq $AutomationId -and $_.isEnabled -and !$_.isOffscreen
    })
    if ($matches.Count -ne 1 -or !$matches[0].selector) {
        throw "Calculator control $AutomationId is not unique: matches=$($matches.Count)"
    }
    return $matches[0]
}

function Read-ElementText([string]$Step, [long]$Hwnd, [string]$Selector) {
    $result = Invoke-WinApp -Step $Step -Command @('get-value', $Selector) -Window $Hwnd
    return ConvertTo-NormalizedText $result.data.text
}

function Test-ExactText([string]$Actual, [string]$Expected) {
    return (ConvertTo-NormalizedText $Actual) -ceq $Expected
}

function Reset-NotepadEditor([long]$Hwnd, [string]$Editor, [string]$Prefix) {
    $null = Invoke-WinApp -Step "$Prefix-clear-set" -Command @('set-value', $Editor, '') -Window $Hwnd -AllowFailure
    try {
        $semanticActual = Read-ElementText "$Prefix-clear-set-read" $Hwnd $Editor
        if (Test-ExactText $semanticActual '') {
            Set-Check "$Prefix-clear" 'pass' 'test document empty after programmatic clear'
            return
        }
    } catch {}
    $null = Invoke-WinApp -Step "$Prefix-clear-keys" -Command @('send-keys', 'ctrl+a delete', '--target', $Editor, '--via', 'send-input') -Window $Hwnd -AllowFailure
    $actual = Read-ElementText "$Prefix-clear-read" $Hwnd $Editor
    if (!(Test-ExactText $actual '')) {
        throw "Could not restore the Notepad test document to empty; remaining length $($actual.Length)"
    }
    Set-Check "$Prefix-clear" 'pass' 'test document empty after ctrl+a delete'
}

function Test-Capture([string]$Name, [long]$Hwnd, [string]$Path, [switch]$CaptureScreen) {
    $command = @('screenshot', '--output', $Path)
    if ($CaptureScreen) { $command += '--capture-screen' }
    $result = $null
    try {
        $result = Invoke-WinApp -Step $Name -Command $command -Window $Hwnd -AllowFailure
    } catch {
        Set-Check $Name 'fail' "capture command did not complete: $($_.Exception.Message)"
        return
    }
    if ($result.exitCode -ne 0) {
        Set-Check $Name 'fail' "capture command exit $($result.exitCode)"
        return
    }
    if ($result.data.hwnd -ne $Hwnd -or $null -ne $result.data.windows) {
        Set-Check $Name 'fail' 'capture command returned an unexpected scope'
        return
    }
    $image = $null
    try {
        $image = [Drawing.Image]::FromFile($Path)
        if ($image.Width -ne $result.data.width -or $image.Height -ne $result.data.height) {
            Set-Check $Name 'fail' 'image dimensions differ from JSON'
        } else {
            Set-Check $Name 'pass' "$($image.Width)x$($image.Height); visual review still required"
        }
    } catch {
        Set-Check $Name 'fail' "could not validate PNG: $($_.Exception.Message)"
    } finally {
        if ($null -ne $image) { $image.Dispose() }
    }
}

function Test-NotepadInput([string]$Name, [string]$Sample, [long]$Hwnd, [string]$Editor, [string]$Transport) {
    $command = @('send-keys', $Sample, '--target', $Editor, '--verbatim')
    if ($Transport -eq 'send-input') { $command += @('--via', 'send-input') }
    $sent = Invoke-WinApp -Step $Name -Command $command -Window $Hwnd -AllowFailure
    $actual = $null
    $readError = $null
    try {
        $actual = Read-ElementText "$Name-read" $Hwnd $Editor
    } catch {
        $readError = $_.Exception.Message
    }
    if ($null -ne $readError) {
        Set-Check $Name 'fail' "transport=$Transport; readback failed: $readError"
    } elseif ($sent.exitCode -eq 0 -and (Test-ExactText $actual $Sample)) {
        Set-Check $Name 'pass' "transport=$Transport; exact Unicode round trip"
    } elseif ($sent.exitCode -ne 0) {
        Set-Check $Name 'fail' "transport=$Transport; command exit $($sent.exitCode)"
    } else {
        Set-Check $Name 'fail' "transport=$Transport; command succeeded but text mismatch (length $($actual.Length), expected $($Sample.Length))"
    }
}

function Get-TrailingDigits([string]$Text) {
    $matches = [regex]::Matches((ConvertTo-NormalizedText $Text), '\d+')
    if ($matches.Count -eq 0) { return '' }
    return $matches[$matches.Count - 1].Value
}

function Invoke-CalculatorButton([string]$Step, [long]$Hwnd, [string]$Selector) {
    $result = Invoke-WinApp -Step $Step -Command @('invoke', $Selector, '--action', 'invoke') -Window $Hwnd
    if ($result.data.performedAction -ne 'invoke') {
        throw "$Step did not perform the requested InvokePattern"
    }
}

function Wait-NotepadProcess([int]$LauncherId) {
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        $items = @(Get-Process notepad -ErrorAction SilentlyContinue)
        $windowed = @($items | Where-Object {
            try { $_.MainWindowHandle -ne 0 } catch { $false }
        })
        if ($windowed.Count -eq 1) { return $windowed[0] }
        if ($windowed.Count -gt 1) { throw "Unexpectedly found $($windowed.Count) Notepad processes with windows" }
        $nonLauncher = @($items | Where-Object { $_.Id -ne $LauncherId })
        if ($nonLauncher.Count -eq 1 -and $attempt -ge 2) { return $nonLauncher[0] }
        if ($nonLauncher.Count -gt 1) { throw "Unexpectedly found $($nonLauncher.Count) non-launcher Notepad processes" }
        Start-Sleep -Milliseconds 400
    }
    throw 'Real Notepad process did not appear'
}

function Test-Notepad {
    $script:noteFile = Join-Path $Root 'notepad-p1-input.txt'
    [IO.File]::WriteAllText($script:noteFile, '', [Text.UTF8Encoding]::new($false))
    $script:report.noteFile = $script:noteFile
    $script:noteProc = Start-Process -FilePath 'notepad.exe' -ArgumentList ('"' + $script:noteFile + '"') -PassThru
    $script:noteProc = Wait-NotepadProcess $script:noteProc.Id
    Start-Sleep -Milliseconds 500
    $script:noteHwnd = Resolve-SingleWindow $script:noteProc.Id 'note'
    $tree = (Invoke-WinApp -Step 'note-inspect-initial' -Command @('inspect', '--depth', '10') -Window $script:noteHwnd).data
    $expectedFileName = [IO.Path]::GetFileName($script:noteFile)
    if (($tree.windows[0].title -as [string]) -notlike "*$expectedFileName*") {
        throw "The active Notepad window does not name the disposable test file '$expectedFileName'; refusing to mutate it"
    }
    $editor = Find-EditableSelector $tree $script:noteHwnd
    $script:noteEditor = $editor
    $initial = Read-ElementText 'note-initial-read' $script:noteHwnd $editor
    if (!(Test-ExactText $initial '')) {
        throw "The new Notepad test document is not empty; refusing to mutate it"
    }
    Set-Check 'note-open' 'pass' "pid=$($script:noteProc.Id), hwnd=$script:noteHwnd, editor=$editor"

    $setSample = "SetValue 中文验证 $script:id"
    $set = Invoke-WinApp -Step 'note-set-value' -Command @('set-value', $editor, $setSample) -Window $script:noteHwnd -AllowFailure
    $setActual = $null
    $setReadError = $null
    try {
        $setActual = Read-ElementText 'note-set-value-read' $script:noteHwnd $editor
    } catch {
        $setReadError = $_.Exception.Message
    }
    if ($null -ne $setReadError) {
        Set-Check 'note-set-value' 'fail' "readback failed: $setReadError"
    } elseif ($set.exitCode -eq 0 -and (Test-ExactText $setActual $setSample)) {
        Set-Check 'note-set-value' 'pass' 'programmatic Unicode write and exact readback'
    } elseif ($set.exitCode -ne 0) {
        Set-Check 'note-set-value' 'fail' "command exit $($set.exitCode)"
    } else {
        Set-Check 'note-set-value' 'fail' "command succeeded but text mismatch (length $($setActual.Length), expected $($setSample.Length))"
    }
    Reset-NotepadEditor $script:noteHwnd $editor 'note-after-set'

    $keyboardSample = "Keyboard 中文输入 $script:id"
    Test-NotepadInput 'note-type-send-input' $keyboardSample $script:noteHwnd $editor 'send-input'
    Test-Capture 'note-capture-send-input' $script:noteHwnd (Join-Path $script:run 'notepad-send-input.png')
    Reset-NotepadEditor $script:noteHwnd $editor 'note-after-send-input'

    $postSample = "PostMessage 中文输入 $script:id"
    Test-NotepadInput 'note-type-post-message' $postSample $script:noteHwnd $editor 'post-message'
    Test-Capture 'note-capture-post-message' $script:noteHwnd (Join-Path $script:run 'notepad-post-message.png')
    Reset-NotepadEditor $script:noteHwnd $editor 'note-final'
}

function Wait-CalculatorProcess {
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        $items = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
            $_.ProcessName -in @('CalculatorApp', 'Calculator')
        })
        if ($items.Count -eq 1) { return $items[0] }
        if ($items.Count -gt 1) { throw "Unexpectedly found $($items.Count) calculator processes" }
        Start-Sleep -Milliseconds 400
    }
    throw 'Calculator process did not appear'
}

function Test-Calculator {
    $null = Start-Process 'ms-calculator:'
    $script:calcProc = Wait-CalculatorProcess
    Start-Sleep -Milliseconds 700
    $script:calcHwnd = Resolve-SingleWindow $script:calcProc.Id 'calc'
    $tree = (Invoke-WinApp -Step 'calc-inspect-initial' -Command @('inspect', '--depth', '14') -Window $script:calcHwnd).data
    $resultNode = Find-AutomationNode $tree $script:calcHwnd 'CalculatorResults'
    $sevenNode = Find-AutomationNode $tree $script:calcHwnd 'num7Button'
    $twoNode = Find-AutomationNode $tree $script:calcHwnd 'num2Button'
    $clearNode = $null
    foreach ($clearId in @('clearEntryButton', 'clearButton')) {
        $nodes = @(Get-UiNode $tree.windows[0].elements | Where-Object {
            $_.automationId -eq $clearId -and $_.isEnabled -and !$_.isOffscreen
        })
        if ($nodes.Count -eq 1) { $clearNode = $nodes[0]; break }
    }
    if ($null -eq $clearNode -or !$clearNode.selector) { throw 'Calculator clear control not found' }
    Set-Check 'calc-open' 'pass' "pid=$($script:calcProc.Id), hwnd=$script:calcHwnd, seven=$($sevenNode.selector), result=$($resultNode.selector)"

    Invoke-CalculatorButton 'calc-clear' $script:calcHwnd $clearNode.automationId
    Start-Sleep -Milliseconds 350
    $cleared = Read-ElementText 'calc-cleared-read' $script:calcHwnd $resultNode.automationId
    if ((Get-TrailingDigits $cleared) -ne '0') {
        throw "Calculator did not return to a recognizable zero state: '$cleared'"
    }

    Invoke-CalculatorButton 'calc-press-7' $script:calcHwnd $sevenNode.automationId
    Start-Sleep -Milliseconds 350
    $afterSeven = Read-ElementText 'calc-after-7-read' $script:calcHwnd $resultNode.automationId
    Invoke-CalculatorButton 'calc-press-2' $script:calcHwnd $twoNode.automationId
    Start-Sleep -Milliseconds 450
    $afterTwo = Read-ElementText 'calc-after-2-read' $script:calcHwnd $resultNode.automationId
    if ((Get-TrailingDigits $afterTwo) -eq '72' -and (Get-TrailingDigits $afterSeven) -eq '7') {
        Set-Check 'calc-semantic-input' 'pass' "cleared='$cleared'; after7='$afterSeven'; after72='$afterTwo'"
    } else {
        Set-Check 'calc-semantic-input' 'fail' "unexpected display state: cleared='$cleared'; after7='$afterSeven'; after72='$afterTwo'"
    }

    Test-Capture 'calc-capture-default' $script:calcHwnd (Join-Path $script:run 'calculator-default.png')
    Test-Capture 'calc-capture-screen' $script:calcHwnd (Join-Path $script:run 'calculator-screen.png') -CaptureScreen
}

function Stop-StartedProcess($Process) {
    if ($null -eq $Process) { return $false }
    try {
        $Process.Refresh()
        if (!$Process.HasExited) {
            try { $null = $Process.CloseMainWindow() } catch {}
            if (!$Process.WaitForExit(5000)) {
                Stop-Process -Id $Process.Id -Force -ErrorAction SilentlyContinue
            }
        }
        $Process.Refresh()
        return $Process.HasExited
    } catch {
        return $false
    }
}

if (!$IsWindows -or ![Environment]::UserInteractive -or [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) {
    throw 'Start from a signed-in Windows desktop, not an SSH session.'
}

$script:winapp = Join-Path $Root 'bin\winapp.exe'
if ((Get-FileHash -LiteralPath $script:winapp).Hash -ne '2F39DE49B8AE37017D1C7B168883834F7A7EB607FACC8C1DE62AB114454892E7') {
    throw 'Expected the verified WinApp CLI 0.8.0 x64 executable'
}
if (@(Get-Process notepad -ErrorAction SilentlyContinue).Count -ne 0) {
    throw 'Close every Notepad window before running this probe.'
}
if (@(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -in @('CalculatorApp', 'Calculator') }).Count -ne 0) {
    throw 'Close every Calculator window before running this probe.'
}

$script:id = [guid]::NewGuid().ToString('N').Substring(0, 8)
$script:run = (New-Item -ItemType Directory -Path (Join-Path $Root "run-p1-$script:id")).FullName
$script:report = [ordered]@{
    run = $script:id
    kind = 'real-apps-p1'
    status = 'failed'
    checks = [ordered]@{}
    steps = [ordered]@{}
}
$script:noteProc = $null
$script:calcProc = $null
$script:noteFile = $null
Write-Host "Local results: $script:run"

try {
    try {
        Test-Notepad
    } catch {
        Set-Check 'notepad-fatal' 'fail' $_.Exception.Message
    }
    try {
        Test-Calculator
    } catch {
        Set-Check 'calculator-fatal' 'fail' $_.Exception.Message
    }

    $failed = @($script:report.checks.GetEnumerator() | Where-Object { $_.Value.status -eq 'fail' })
    if ($failed.Count -eq 0 -and $script:report.checks.Count -gt 0) {
        $script:report.status = 'pending_visual_check'
    } elseif ($script:report.checks.Count -gt 0) {
        $script:report.status = 'completed_with_failures'
    }
    Write-Host "Probe status: $($script:report.status)"
} catch {
    $script:report.error = $_.Exception.Message
    throw
} finally {
    $null = Stop-StartedProcess $script:noteProc
    $null = Stop-StartedProcess $script:calcProc
    if ($script:noteFile -and (Test-Path -LiteralPath $script:noteFile)) {
        $script:report.noteFileRetained = $script:noteFile
    }
    $script:report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $script:run 'report.json') -Encoding utf8
}
