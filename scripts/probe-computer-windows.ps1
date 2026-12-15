# Local, user-launched smoke test. Never target an existing application.
param(
    [string]$Root = (Join-Path $env:LOCALAPPDATA 'StrataComputerP0')
)

$ErrorActionPreference = 'Stop'

function Get-UiNode($Nodes) {
    foreach ($node in $Nodes) {
        $node
        if ($node.children) { Get-UiNode $node.children }
    }
}

function Get-Selector($Tree, $Window, $Name) {
    if ($Tree.windows.Count -ne 1 -or $Tree.windows[0].hwnd -ne $Window) {
        throw 'Expected exactly the test window, without popups'
    }
    $nodes = @(Get-UiNode $Tree.windows[0].elements | Where-Object {
        $_.name -eq $Name -or $_.selector -eq $Name
    })
    if ($nodes.Count -ne 1 -or !$nodes[0].selector -or $nodes[0].isOffscreen -or !$nodes[0].isEnabled) {
        throw "No unique usable control: $Name"
    }
    $nodes[0].selector
}

function Assert-Target {
    if ($form.IsDisposed -or !$form.Visible -or $form.Handle.ToInt64() -ne $hwnd) {
        throw 'Test window closed or replaced'
    }
}

function Invoke-Ui([string]$Step, [string[]]$Command) {
    Assert-Target
    Write-Host "[$Step]"
    $proc = [Diagnostics.Process]::new()
    $info = $proc.StartInfo
    $info.FileName = $winapp
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    foreach ($arg in @('ui') + $Command + @('-w', "$hwnd", '--json')) {
        $info.ArgumentList.Add($arg)
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $started = $false
    try {
        $started = $proc.Start()
        $stdout = $proc.StandardOutput.ReadToEndAsync()
        $stderr = $proc.StandardError.ReadToEndAsync()
        # UIA calls back into the form; blocking its UI thread deadlocks inspection.
        while (!$proc.WaitForExit(15)) {
            [Windows.Forms.Application]::DoEvents()
            Assert-Target
            if ($timer.ElapsedMilliseconds -gt 20000) { throw "$Step timed out; do not retry writes" }
        }
        [Windows.Forms.Application]::DoEvents()
        Assert-Target
        $json = $stdout.GetAwaiter().GetResult()
        $json | Set-Content -LiteralPath (Join-Path $run "$Step.json") -Encoding utf8
        $stderr.GetAwaiter().GetResult() | Set-Content -LiteralPath (Join-Path $run "$Step.stderr.txt") -Encoding utf8
        if ($proc.ExitCode -ne 0) { throw "$Step exited $($proc.ExitCode)" }
        $json | ConvertFrom-Json -Depth 100
    } finally {
        try {
            if ($started -and !$proc.HasExited) {
                $proc.Kill($true)
                $null = $proc.WaitForExit(2000)
            }
            $code = if ($started -and $proc.HasExited) { $proc.ExitCode }
            $report.steps[$Step] = @{ ms = $timer.ElapsedMilliseconds; exitCode = $code }
        } finally {
            $proc.Dispose()
        }
    }
}

if (!$IsWindows -or ![Environment]::UserInteractive -or [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) {
    throw 'Start from a signed-in Windows desktop, not an SSH session.'
}

Add-Type -AssemblyName System.Windows.Forms
$winapp = Join-Path $Root 'bin\winapp.exe'
if ((Get-FileHash -LiteralPath $winapp).Hash -ne '2F39DE49B8AE37017D1C7B168883834F7A7EB607FACC8C1DE62AB114454892E7') {
    throw 'Expected the verified WinApp CLI 0.8.0 x64 executable'
}
$id = [guid]::NewGuid().ToString('N').Substring(0, 8)
$run = (New-Item -ItemType Directory -Path (Join-Path $Root "run-$id")).FullName
Write-Host "Local results: $run"
$report = [ordered]@{ run = $id; status = 'failed'; steps = [ordered]@{} }
$form = [Windows.Forms.Form]::new()
try {
    $form.Text = "Strata P0 - $id"
    $form.ClientSize = [Drawing.Size]::new(470, 180)
    $form.StartPosition = 'CenterScreen'
    $form.Font = [Drawing.Font]::new('Microsoft YaHei UI', 12)
    $box = [Windows.Forms.TextBox]::new()
    $box.Name = $box.AccessibleName = 'StrataInput'
    $box.SetBounds(20, 20, 430, 35)
    $button = [Windows.Forms.Button]::new()
    $button.Name = $button.AccessibleName = 'StrataVerify'
    $button.Text = 'Verify'
    $button.SetBounds(20, 65, 140, 42)
    $label = [Windows.Forms.Label]::new()
    $label.SetBounds(20, 120, 430, 44)
    $label.Text = 'Waiting'
    $sample = "Strata 中文验证 $id"
    $script:clicks = 0
    $button.Add_Click({
        $script:clicks++
        if ($box.Text -ceq $sample) { $label.Text = "Verified $id" }
    })
    $form.Controls.AddRange(@($box, $button, $label))
    $form.Show()
    [Windows.Forms.Application]::DoEvents()
    $hwnd = $form.Handle.ToInt64()
    $tree = Invoke-Ui 'before' @('inspect', '--depth', '8')
    $editor = Get-Selector $tree $hwnd 'StrataInput'
    if ($box.Text.Length -ne 0) { throw 'Test field is not empty' }
    $null = Invoke-Ui 'write' @('set-value', $editor, $sample)
    $read = Invoke-Ui 'read' @('get-value', $editor)
    if ($read.text -cne $sample -or $box.Text -cne $sample) { throw 'Unicode round trip failed' }
    $tree = Invoke-Ui 'updated' @('inspect', '--depth', '8')
    $verify = Get-Selector $tree $hwnd 'StrataVerify'
    $null = Invoke-Ui 'press' @('invoke', $verify, '--action', 'invoke')
    $observed = Invoke-Ui 'wait' @('wait-for', "Verified $id", '--timeout', '4000')
    if (!$observed.found -or $script:clicks -ne 1 -or $label.Text -cne "Verified $id") {
        throw 'Button verification failed'
    }
    $report.semanticActions = 'verified'
    $png = Join-Path $run 'window.png'
    $shot = Invoke-Ui 'capture' @('screenshot', '--output', $png)
    if ($shot.hwnd -ne $hwnd -or $shot.windows.Count -gt 1) { throw 'Unexpected capture scope' }
    $image = [Drawing.Image]::FromFile($png)
    try {
        if ($image.Width -ne $shot.width -or $image.Height -ne $shot.height) { throw 'Image dimensions differ' }
    } finally {
        $image.Dispose()
    }
    $report.status = 'pending_visual_check'
    Write-Host "UIA checks passed. Check window.png for Chinese text and Verified $id."
} catch {
    $report.error = $_.Exception.Message
    throw
} finally {
    $form.Dispose()
    $report | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $run 'report.json') -Encoding utf8
}
