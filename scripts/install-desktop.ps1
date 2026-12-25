[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or -not [Environment]::Is64BitOperatingSystem) {
    throw 'This launcher is for 64-bit Windows.'
}
$Root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$Node = (Get-Command node.exe -CommandType Application -TotalCount 1 -ErrorAction Stop).Source
$Project = Join-Path $Root 'desktop\AccountHub.Desktop.csproj'
$Local = [Environment]::GetFolderPath('LocalApplicationData')
$Settings = Join-Path $Local 'AI Account Hub'
$Base = Join-Path $Local 'Programs\AI Account Hub'
# The old desktop can keep its window and unsaved edits open through migration.
$Legacy = Join-Path $Base 'AI Account Hub.exe'
$Install = Join-Path $Base 'Manager'
$App = Join-Path $Install 'AI Account Hub.exe'
if (Get-Process -Name 'AI Account Hub' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $App }) {
    throw 'Close the AI Account Hub window before installing. Leave the service running.'
}
if (-not (Test-Path -LiteralPath (Join-Path $Root 'node_modules\@modelcontextprotocol\sdk\package.json'))) {
    throw 'Install the Hub dependencies first. See docs/desktop.md.'
}
$NodeVersion = & $Node -p 'process.versions.node'
if ($LASTEXITCODE -ne 0 -or [version]$NodeVersion -lt [version]'22.13.0') {
    throw 'Node.js 22.13 or later is required.'
}
$Shortcuts = @('DesktopDirectory', 'Programs') | ForEach-Object {
    Join-Path ([Environment]::GetFolderPath($_)) 'AI Account Hub.lnk'
}
$Shell = New-Object -ComObject WScript.Shell
foreach ($LinkPath in $Shortcuts) {
    if ((Test-Path -LiteralPath $LinkPath) -and $Shell.CreateShortcut($LinkPath).TargetPath -notin @($App, $Legacy)) {
        throw "An unrelated shortcut already exists at $LinkPath."
    }
}
& dotnet restore $Project --locked-mode -p:SelfContained=true --verbosity quiet
if ($LASTEXITCODE -ne 0) { throw 'Desktop package restore failed.' }
& dotnet publish $Project --no-restore --self-contained true -c Release -o $Install --verbosity quiet
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $App -PathType Leaf)) {
    throw 'Desktop publish failed.'
}
[IO.Directory]::CreateDirectory($Settings) | Out-Null
$Config = @{ root = $Root; node = $Node } | ConvertTo-Json
[IO.File]::WriteAllText((Join-Path $Settings 'installation.json'), $Config, [Text.UTF8Encoding]::new($false))
foreach ($LinkPath in $Shortcuts) {
    $Link = $Shell.CreateShortcut($LinkPath)
    $Link.TargetPath = $App
    $Link.WorkingDirectory = $Install
    $Link.Arguments = ''
    $Link.IconLocation = "$App,0"
    $Link.Description = 'AI Account Hub'
    $Link.Save()
}
Write-Output 'AI Account Hub installed for this user. Open it from the desktop or Start menu.'
