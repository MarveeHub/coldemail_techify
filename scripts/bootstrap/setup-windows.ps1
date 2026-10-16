[CmdletBinding()]
param(
    [switch]$SkipDependencyInstall
)

$ErrorActionPreference = 'Stop'

function Get-NodeExecutable {
    $command = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }

    $installed = 'C:\Program Files\nodejs\node.exe'
    if (Test-Path -LiteralPath $installed) { return $installed }
    return $null
}

function Get-NpmExecutable([string]$NodeExecutable) {
    $besideNode = Join-Path (Split-Path -Parent $NodeExecutable) 'npm.cmd'
    if (Test-Path -LiteralPath $besideNode) { return $besideNode }

    $command = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    return $null
}

function Get-NodeMajor([string]$NodeExecutable) {
    $version = (& $NodeExecutable --version 2>$null).Trim()
    if ($LASTEXITCODE -ne 0 -or $version -notmatch '^v(\d+)\.') { return $null }
    return [int]$Matches[1]
}

try {
    $nodeExecutable = Get-NodeExecutable
    $nodeAction = 'already_available'
    $nodeMajor = if ($nodeExecutable) { Get-NodeMajor $nodeExecutable } else { $null }

    if ($nodeMajor -ne 24) {
        $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
        if (-not $winget) {
            throw 'Node.js 24 LTS is required, and Windows Package Manager is unavailable. Install Node.js 24 LTS from https://nodejs.org and restart the coding app.'
        }

        & $winget.Source install --id OpenJS.NodeJS.LTS --exact --silent --accept-package-agreements --accept-source-agreements
        if ($LASTEXITCODE -ne 0) {
            throw 'Windows could not install Node.js 24 LTS automatically. Install it from https://nodejs.org and restart the coding app.'
        }
        $nodeAction = 'installed'
        $nodeExecutable = Get-NodeExecutable
        $nodeMajor = if ($nodeExecutable) { Get-NodeMajor $nodeExecutable } else { $null }
    }

    if (-not $nodeExecutable -or $nodeMajor -ne 24) {
        throw 'Node.js was installed, but this coding session cannot use Node.js 24 yet. Restart the coding app and continue setup.'
    }

    $npmExecutable = Get-NpmExecutable $nodeExecutable
    if (-not $npmExecutable) {
        throw 'npm is unavailable. Repair the Node.js 24 LTS installation, restart the coding app, and continue setup.'
    }

    $nodeVersion = (& $nodeExecutable --version).Trim()
    $npmVersion = (& $npmExecutable --version).Trim()
    if ($LASTEXITCODE -ne 0) { throw 'npm could not start.' }

    $dependencies = 'skipped'
    if (-not $SkipDependencyInstall) {
        & $npmExecutable ci --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw 'Project dependencies could not be installed from the lockfile.' }
        $dependencies = 'installed'
    }

    [ordered]@{
        status = 'ready'
        node = $nodeVersion
        npm = $npmVersion
        nodeAction = $nodeAction
        dependencies = $dependencies
    } | ConvertTo-Json -Compress
} catch {
    [ordered]@{
        status = 'action_required'
        message = $_.Exception.Message
    } | ConvertTo-Json -Compress | Write-Error
    exit 1
}
