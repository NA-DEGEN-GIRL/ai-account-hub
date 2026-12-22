[CmdletBinding()]
param(
  [ValidateSet('Start','Stop','Status','Token','McpToken','Probe','Install')]
  [string]$Action='Start',
  [ValidateRange(1024,65535)][int]$Port=4765,
  [string]$DataDir=$env:AI_HUB_HOME
)
$ErrorActionPreference='Stop'
$Root=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$Cli=Join-Path $Root 'bin\ai-account-hub.js'
$Node=(Get-Command node.exe -ErrorAction Stop).Source
if (-not $DataDir) { $DataDir=Join-Path $HOME '.local\state\ai-account-hub' }
$env:AI_HUB_HOME=[IO.Path]::GetFullPath($DataDir)
$Record=Join-Path $env:AI_HUB_HOME 'windows-server.json'
function Get-HubServer {
  if (-not (Test-Path -LiteralPath $Record -PathType Leaf)) { return }
  $Info=Get-Content -Raw -LiteralPath $Record | ConvertFrom-Json
  $Existing=Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId = "+[int]$Info.processId)
  if ($Existing -and $Existing.ExecutablePath -eq $Node -and $Existing.CommandLine.Contains('"'+$Cli+'" serve --port '+[int]$Info.port) -and $Existing.CreationDate.ToUniversalTime().Ticks.ToString() -eq $Info.started) { return $Info }
}
if ($Action -eq 'Install') {
  if (Get-HubServer) { throw 'Stop the managed process before replacing dependencies.' }
  Push-Location -LiteralPath $Root
  try {
    & npm.cmd ci --ignore-scripts --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
  } finally { Pop-Location }
  & $Node $Cli init --adopt
  if ($LASTEXITCODE -ne 0) { throw 'Account initialization failed' }
  return
}
if ($Action -eq 'Token') { & $Node $Cli token admin;exit $LASTEXITCODE }
if ($Action -eq 'McpToken') { & $Node $Cli token mcp;exit $LASTEXITCODE }
if ($Action -eq 'Probe') { & $Node $Cli probe;exit $LASTEXITCODE }
$Running=Get-HubServer
if ($Action -eq 'Stop') {
  if ($Running) {
    $Summary=& $Node $Cli status | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or $Summary.running -gt 0) { throw 'Check running jobs before stopping the server.' }
    if ($Running.instance -notmatch '^[a-f0-9]{32}
    Remove-Item -LiteralPath $Record -Force
    Write-Output 'Server stopped'
  } else { Write-Output 'No managed process' }
  return
}
if ($Running) { Write-Output ("Running at http://127.0.0.1:"+$Running.port);return }
if ($Action -eq 'Status') { Write-Output 'Stopped';return }
& $Node $Cli init | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Initialize the hub before starting' }
$Log=Join-Path $env:AI_HUB_HOME 'windows-service.log'
if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) { throw "Port $Port is already listening." }
$InstanceId=[Guid]::NewGuid().ToString('N')
$OldInstance=$env:AI_HUB_WINDOWS_INSTANCE
try {
  $env:AI_HUB_WINDOWS_INSTANCE=$InstanceId
  $Child=Start-Process -FilePath $Node -ArgumentList ('"'+$Cli+'" serve --port '+$Port) -WorkingDirectory $Root -WindowStyle Hidden -PassThru -RedirectStandardError $Log
} finally { $env:AI_HUB_WINDOWS_INSTANCE=$OldInstance }
$Ready=$false
for ($i=0;$i -lt 60;$i++) {
  if ($Child.HasExited) { throw "Server exited. Check $Log" }
  try {
    $Reply=Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/" -TimeoutSec 2
    if ($Reply.StatusCode -eq 200 -and $Reply.Content.Contains('AI Account Hub')) {
      $Listener=Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
      if ($Listener -and $Listener.OwningProcess -eq $Child.Id) { $Ready=$true;break }
    }
  } catch {}
  Start-Sleep -Milliseconds 250
}
$Instance=Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId = "+[int]$Child.Id)
if (-not $Ready -or -not $Instance -or $Child.HasExited) {
  if (-not $Child.HasExited) { $Child.Kill() }
  throw "Server startup failed. Check $Log"
}
@{processId=$Child.Id;port=$Port;instance=$InstanceId;started=$Instance.CreationDate.ToUniversalTime().Ticks.ToString()} | ConvertTo-Json | Set-Content -LiteralPath $Record -Encoding ASCII
Write-Output "AI Account Hub http://127.0.0.1:$Port"
Write-Output 'Use .\scripts\windows.ps1 Token for the local admin key.'
) { throw 'Unrecognized server record. Check the managed process.' }
    $Request=Join-Path $env:AI_HUB_HOME ('.stop-'+$Running.instance)
    [IO.File]::WriteAllText($Request,'stop')
    $ServerProcess=Get-Process -Id ([int]$Running.processId) -ErrorAction SilentlyContinue
    if ($ServerProcess -and -not $ServerProcess.WaitForExit(30000)) {
      throw 'The service is still draining. Check Status before starting another instance.'
    }
    Remove-Item -LiteralPath $Record -Force
    Write-Output 'Server stopped'
  } else { Write-Output 'No managed process' }
  return
}
if ($Running) { Write-Output ("Running at http://127.0.0.1:"+$Running.port);return }
if ($Action -eq 'Status') { Write-Output 'Stopped';return }
& $Node $Cli init | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Initialize the hub before starting' }
$Log=Join-Path $env:AI_HUB_HOME 'windows-service.log'
$Child=Start-Process -FilePath $Node -ArgumentList ('"'+$Cli+'" serve --port '+$Port) -WorkingDirectory $Root -WindowStyle Hidden -PassThru -RedirectStandardError $Log
$Ready=$false
for ($i=0;$i -lt 60;$i++) {
  if ($Child.HasExited) { throw "Server exited. Check $Log" }
  try {
    $Reply=Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/" -TimeoutSec 2
    if ($Reply.StatusCode -eq 200 -and $Reply.Content.Contains('AI Account Hub')) {
      $Listener=Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
      if ($Listener -and $Listener.OwningProcess -eq $Child.Id) { $Ready=$true;break }
    }
  } catch {}
  Start-Sleep -Milliseconds 250
}
$Instance=Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId = "+[int]$Child.Id)
if (-not $Ready -or -not $Instance -or $Child.HasExited) {
  if (-not $Child.HasExited) { $Child.Kill() }
  throw "Server startup failed. Check $Log"
}
@{processId=$Child.Id;port=$Port;started=$Instance.CreationDate.ToUniversalTime().Ticks.ToString()} | ConvertTo-Json | Set-Content -LiteralPath $Record -Encoding ASCII
Write-Output "AI Account Hub http://127.0.0.1:$Port"
Write-Output 'Use .\scripts\windows.ps1 Token for the local admin key.'
