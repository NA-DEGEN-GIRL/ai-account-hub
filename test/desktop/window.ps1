# Opt-in smoke test on an interactive Windows desktop. Run with PowerShell 7.
[CmdletBinding()]
param([switch]$WithSsh)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$Exe = Join-Path $env:LOCALAPPDATA 'Programs\AI Account Hub\Manager\AI Account Hub.exe'
$DesktopLink = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'AI Account Hub.lnk'
$StartLink = Join-Path ([Environment]::GetFolderPath('Programs')) 'AI Account Hub.lnk'
$Shell = New-Object -ComObject WScript.Shell
foreach ($Path in $DesktopLink, $StartLink) {
    if (-not (Test-Path -LiteralPath $Path) -or $Shell.CreateShortcut($Path).TargetPath -ne $Exe) {
        throw 'Install the desktop app before running this test.'
    }
}
function Get-DesktopProcess {
    Get-Process -Name 'AI Account Hub' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Exe }
}
function Get-DesktopControl([string]$Id) {
    $Process = Get-DesktopProcess
    if (@($Process).Count -ne 1) { return }
    $Handle = $Process.MainWindowHandle
    if ($Handle -eq [IntPtr]::Zero) { return }
    $Form = [System.Windows.Automation.AutomationElement]::FromHandle($Handle)
    $Condition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::AutomationIdProperty, $Id)
    $Form.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $Condition)
}
function Wait-DesktopConnection([string]$Expected) {
    $Clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Start-Sleep -Milliseconds 300
        $Current = (Get-DesktopControl 'ConnectionStatus').Current.Name
        if ($Current -eq $Expected) { return }
        if ($Current -eq '연결 안 됨') { throw 'Desktop connection failed.' }
    } while ($Clock.Elapsed.TotalSeconds -lt 80)
    throw 'Timed out opening the desktop dashboard.'
}
function Select-DesktopTarget([string]$Id) {
    (Get-DesktopControl $Id).GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}
if (Get-Process -Name 'AI Account Hub' -ErrorAction SilentlyContinue) { throw 'Close your app window before starting this check.' }
if ($WithSsh) {
    $ProfilePath = Join-Path $env:LOCALAPPDATA 'AI Account Hub\desktop.json'
    $RemotePort = [int](Get-Content -LiteralPath $ProfilePath -Raw | ConvertFrom-Json).port
    if (Get-NetTCPConnection -LocalPort $RemotePort -State Listen -ErrorAction SilentlyContinue) {
        throw 'The SSH port is already occupied.'
    }
}
$App = $null
try {
    Start-Process -FilePath $DesktopLink
    Wait-DesktopConnection '로컬 연결됨'
    $App = Get-DesktopProcess
    $App.Refresh()
    $Startup = ((Get-Date) - $App.StartTime).TotalSeconds
    $Private = $App.PrivateMemorySize64 / 1MB
    if (Get-CimInstance Win32_Process -Filter "ParentProcessId=$($App.Id) AND Name='msedgewebview2.exe'") {
        throw 'The native client started a browser process.'
    }
    Write-Output ('Local dashboard detected at {0:F2} s, private memory {1:F1} MiB.' -f $Startup, $Private)
    Start-Process -FilePath $StartLink
    Start-Sleep -Milliseconds 1800
    if (@(Get-DesktopProcess).Count -ne 1 -or (Get-DesktopProcess).Id -ne $App.Id) { throw 'Duplicate app.' }
    if ($WithSsh) {
        Select-DesktopTarget 'Remote'
        Wait-DesktopConnection 'SSH 연결됨'
        $Owner = (Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $RemotePort -State Listen).OwningProcess
        if ((Get-Process -Id $Owner).ProcessName -ne 'ssh') { throw 'Unexpected listener.' }
        Select-DesktopTarget 'Local'
        Wait-DesktopConnection '로컬 연결됨'
        Select-DesktopTarget 'Remote'
        Wait-DesktopConnection 'SSH 연결됨'
        if ((Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $RemotePort -State Listen).OwningProcess -ne $Owner) {
            throw 'The tunnel was not reused.'
        }
    }
} finally {
    if (-not $App) { $App = Get-DesktopProcess }
    if ($App -and -not $App.HasExited) {
        if (-not $App.CloseMainWindow() -or -not $App.WaitForExit(12000)) { throw 'The window did not close.' }
    }
}
if ($WithSsh -and (Get-NetTCPConnection -LocalPort $RemotePort -State Listen -ErrorAction SilentlyContinue)) {
    throw 'The app did not release the SSH port.'
}
Write-Output 'Desktop smoke test passed.'
