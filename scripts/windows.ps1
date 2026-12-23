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
$DataPath=$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DataDir)
$Record=Join-Path $DataPath 'windows-server.json'
function Get-HubServer {
  if (-not (Test-Path -LiteralPath $Record -PathType Leaf)) { return }
  # A stale or truncated record is not authority to attach to a listener.
  # Read UTF-8 explicitly because Windows PowerShell assumes ANSI without a BOM.
  $Text=[IO.File]::ReadAllText($Record)
  if (-not $Text.TrimStart().StartsWith('{')) { return }
  try { $Info=ConvertFrom-Json -InputObject $Text -ErrorAction Stop } catch { return }
  if (($Info.processId -isnot [int] -and $Info.processId -isnot [long]) -or
      $Info.processId -lt 1 -or $Info.processId -gt [int]::MaxValue -or
      ($Info.port -isnot [int] -and $Info.port -isnot [long]) -or
      $Info.port -lt 1024 -or $Info.port -gt 65535 -or
      $Info.instance -isnot [string] -or $Info.instance -cnotmatch '\A[a-f0-9]{32}\z' -or
      $Info.started -isnot [string] -or $Info.started -notmatch '\A[0-9]{1,19}\z' -or
      ($null -ne $Info.executablePath -and $Info.executablePath -isnot [string]) -or
      ($null -ne $Info.cliPath -and $Info.cliPath -isnot [string])) { return }
  $Existing=Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId = "+[int]$Info.processId)
  $ExpectedNode=if ($Info.executablePath) { $Info.executablePath } else { $Node }
  $ExpectedCli=if ($Info.cliPath) { $Info.cliPath } else { $Cli }
  if ($ExpectedNode -notmatch '\\node\.exe\z' -or $ExpectedCli -notmatch '\\bin\\ai-account-hub\.js\z') { return }
  $Arguments='"'+$ExpectedCli+'" serve --port '+[int]$Info.port
  # Windows PowerShell 5.1 appends a space to Start-Process arguments.
  if ($Existing -and $Existing.ExecutablePath -eq $ExpectedNode -and $Existing.CommandLine -and
      $Existing.CommandLine.TrimEnd().EndsWith($Arguments,[StringComparison]::OrdinalIgnoreCase) -and
      $Existing.CreationDate.ToUniversalTime().Ticks.ToString() -eq $Info.started) { return $Info }
}
function Test-HubReady([int]$OwnerId, [int]$ServerPort) {
  $Listener=@(Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $ServerPort -State Listen -ErrorAction SilentlyContinue)
  if ($Listener.Count -ne 1 -or $Listener[0].OwningProcess -ne $OwnerId) { return $false }
  # Keep the same policy on Windows PowerShell 5.1, which lacks Invoke-WebRequest -NoProxy.
  Add-Type -AssemblyName System.Net.Http
  $Handler=[Net.Http.HttpClientHandler]::new()
  $Handler.UseProxy=$false
  $Handler.AllowAutoRedirect=$false
  $Client=[Net.Http.HttpClient]::new($Handler)
  $Client.Timeout=[TimeSpan]::FromSeconds(2)
  $Client.MaxResponseContentBufferSize=262144
  $Reply=$null
  try {
    $Reply=$Client.GetAsync("http://127.0.0.1:$ServerPort/").GetAwaiter().GetResult()
    return ([int]$Reply.StatusCode -eq 200 -and
        $Reply.Content.ReadAsStringAsync().GetAwaiter().GetResult().Contains('<title>AI Account Hub</title>'))
  } catch { return $false }
  finally {
    if ($Reply) { $Reply.Dispose() }
    $Client.Dispose()
  }
}
function Write-HubRecord($Info) {
  # The desktop reads without taking the startup mutex. Publish a complete file in one rename.
  $Temp=Join-Path $DataPath ('.windows-server-'+[Guid]::NewGuid().ToString('N')+'.tmp')
  try {
    [IO.File]::WriteAllText($Temp,($Info | ConvertTo-Json),[Text.UTF8Encoding]::new($false))
    if ([IO.File]::Exists($Record)) {
      [IO.File]::Replace($Temp,$Record,[System.Management.Automation.Language.NullString]::Value)
    } else {
      [IO.File]::Move($Temp,$Record)
    }
  } finally {
    if ([IO.File]::Exists($Temp)) { [IO.File]::Delete($Temp) }
  }
}
if ($Action -eq 'Install') {
  if (Get-HubServer) { throw 'Stop the managed process before replacing dependencies.' }
  Push-Location -LiteralPath $Root
  try {
    & npm.cmd ci --ignore-scripts --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
  } finally { Pop-Location }
  & $Node $Cli --home $DataPath init --adopt
  if ($LASTEXITCODE -ne 0) { throw 'Account initialization failed' }
  return
}
if ($Action -eq 'Token') { & $Node $Cli --home $DataPath token admin;exit $LASTEXITCODE }
if ($Action -eq 'McpToken') { & $Node $Cli --home $DataPath token mcp;exit $LASTEXITCODE }
if ($Action -eq 'Probe') { & $Node $Cli --home $DataPath probe;exit $LASTEXITCODE }
function Invoke-ManagedHub {
  $Running=Get-HubServer
  if ($Action -eq 'Stop') {
    if ($Running) {
      # An invisible PowerShell host can decode native stdout using the system
      # code page, corrupting JSON when the data path contains non-ASCII text.
      $Status=[Diagnostics.ProcessStartInfo]::new($Node,('"'+$Cli+'" status'))
      $Status.UseShellExecute=$false
      $Status.CreateNoWindow=$true
      $Status.RedirectStandardOutput=$true
      $Status.StandardOutputEncoding=[Text.UTF8Encoding]::new($false)
      $Status.EnvironmentVariables['AI_HUB_HOME']=$DataPath
      $Check=[Diagnostics.Process]::Start($Status)
      try {
        $Raw=$Check.StandardOutput.ReadToEnd()
        $Check.WaitForExit()
        if ($Check.ExitCode -ne 0 -or ($Raw | ConvertFrom-Json).running -ne 0) {
          throw 'Check running jobs before stopping the server.'
        }
      } finally { $Check.Dispose() }
      if ($Running.instance -notmatch '^[a-f0-9]{32}$') { throw 'Unrecognized server record. Check the managed process.' }
      $Request=Join-Path $DataPath ('.stop-'+$Running.instance)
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
  if ($Running) {
    if (-not (Test-HubReady $Running.processId $Running.port)) { throw 'The managed server is not ready.' }
    # Earlier controllers omitted one or both paths. Get-HubServer has already
    # matched those fallbacks to the live command line, executable and start time.
    if ($Action -eq 'Start' -and (-not $Running.cliPath -or -not $Running.executablePath)) {
      if (-not $Running.cliPath) { Add-Member -InputObject $Running -NotePropertyName cliPath -NotePropertyValue $Cli -Force }
      if (-not $Running.executablePath) { Add-Member -InputObject $Running -NotePropertyName executablePath -NotePropertyValue $Node -Force }
      Write-HubRecord $Running
    }
    Write-Output ("Running at http://127.0.0.1:"+$Running.port)
    return
  }
  if ($Action -eq 'Status') { Write-Output 'Stopped';return }
  if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) { throw "Port $Port is already listening." }
  & $Node $Cli --home $DataPath init | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Initialize the hub before starting' }
  $Log=Join-Path $DataPath 'windows-service.log'
  $Stdout=Join-Path $DataPath 'windows-stdout.log'
  $InstanceId=[Guid]::NewGuid().ToString('N')
  $OldInstance=$env:AI_HUB_WINDOWS_INSTANCE
  $OldHome=$env:AI_HUB_HOME
  try {
    $env:AI_HUB_HOME=$DataPath
    $env:AI_HUB_WINDOWS_INSTANCE=$InstanceId
    $Child=Start-Process -FilePath $Node -ArgumentList ('"'+$Cli+'" serve --port '+$Port) -WorkingDirectory $Root -WindowStyle Hidden -PassThru -RedirectStandardError $Log -RedirectStandardOutput $Stdout
  } finally {
    $env:AI_HUB_WINDOWS_INSTANCE=$OldInstance
    $env:AI_HUB_HOME=$OldHome
  }
  $Published=$false
  try {
    $Ready=$false
    $Elapsed=[Diagnostics.Stopwatch]::StartNew()
    while ($Elapsed.Elapsed.TotalSeconds -lt 30) {
      if ($Child.HasExited) { throw "Server exited. Check $Log" }
      if (Test-HubReady $Child.Id $Port) { $Ready=$true;break }
      Start-Sleep -Milliseconds 250
    }
    $Instance=Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId = "+[int]$Child.Id)
    if (-not $Ready -or -not $Instance -or -not $Instance.ExecutablePath -or $Child.HasExited) {
      throw "Server startup failed. Check $Log"
    }
    Write-HubRecord @{processId=$Child.Id;port=$Port;instance=$InstanceId;executablePath=$Instance.ExecutablePath;cliPath=$Cli;started=$Instance.CreationDate.ToUniversalTime().Ticks.ToString()}
    $Published=$true
  } finally {
    # Only this invocation's child can be rolled back if readiness or publication fails.
    if (-not $Published -and -not $Child.HasExited) {
      $Child.Kill()
      [void]$Child.WaitForExit(5000)
    }
    $Child.Dispose()
  }
  Write-Output "AI Account Hub http://127.0.0.1:$Port"
}

# A second desktop launch can overlap a controller whose window already closed.
# Serialize the probe, startup and ownership record across processes in this session.
$Gate=[Threading.Mutex]::new($false,'Local\AIAccountHub.WindowsService.v1')
$Acquired=$false
try {
  try { $Acquired=$Gate.WaitOne(60000) }
  catch [Threading.AbandonedMutexException] { $Acquired=$true }
  if (-not $Acquired) { throw 'Another controller is still starting or stopping the hub.' }
  Invoke-ManagedHub
} finally {
  if ($Acquired) { $Gate.ReleaseMutex() }
  $Gate.Dispose()
}
