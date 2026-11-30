param([Parameter(Mandatory)][string]$ReleaseDirectory)
$ErrorActionPreference = 'Stop'
$release = Get-Content -Raw (Join-Path $ReleaseDirectory 'release-manifest.json') | ConvertFrom-Json
$install = Join-Path $env:RUNNER_TEMP 'starlite-agent-install'
$cache = Join-Path $env:LOCALAPPDATA 'StarCried\StarLite\companions'
if (Test-Path $cache) { throw 'This check requires a clean Windows runner.' }
$archive = Join-Path $ReleaseDirectory $release.packages[0].file
npm install --prefix $install --no-audit --no-fund $archive
if ($LASTEXITCODE) { throw "npm install failed ($LASTEXITCODE)" }
$bin = Join-Path $install 'node_modules\.bin\starlite-bridge.cmd'
foreach ($agent in 'codex','antigravity') {
    $snippet = & $bin snippet $agent | Out-String
    if ($LASTEXITCODE -or !$snippet.Contains('bridge.js') -or !$snippet.Contains('=== Prompt ===')) {
        throw "Missing $agent setup in the installed CLI"
    }
}
$cli = Join-Path $install 'node_modules\dsh-starlite\dist\bridge.js'
$start = [Diagnostics.ProcessStartInfo]::new((Get-Command node).Source)
foreach ($arg in $cli,'mcp','--agent','codex') { $start.ArgumentList.Add($arg) }
$start.UseShellExecute = $false
$start.RedirectStandardInput = $true
$start.RedirectStandardOutput = $true
$bridge = [Diagnostics.Process]::Start($start)
try {
    $bridge.StandardInput.WriteLine('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}')
    $reply = $bridge.StandardOutput.ReadLineAsync().WaitAsync([TimeSpan]::FromSeconds(60)).GetAwaiter().GetResult() | ConvertFrom-Json
    if ($reply.result.serverInfo.version -ne $release.version) { throw 'Unexpected MCP server version' }
    $deadline = [DateTime]::UtcNow.AddSeconds(90)
    do {
        $health = & $bin doctor | ConvertFrom-Json
        if ($health.hubReachable) { break }
        Start-Sleep -Milliseconds 500
    } while (!$bridge.HasExited -and [DateTime]::UtcNow -lt $deadline)
    if (!$health.hubReachable) { throw 'Standalone MCP could not reach the Windows companion' }
    $model = (Get-Content -Raw "$PSScriptRoot/../release/default-models.json" | ConvertFrom-Json).defaultModels | Where-Object id -eq 'weiguang-default'
    $cached = @(Get-ChildItem -LiteralPath $cache -Recurse -File -Filter 'weiguang-default.vrm')
    if ($cached.Count -ne 1 -or (Get-FileHash -LiteralPath $cached[0].FullName).Hash -ne $model.sha256) {
        throw 'Standalone first launch did not acquire the pinned default model'
    }
    Write-Output "Verified both Agent setups and a standalone MCP launch with the published model."
} finally {
    $bridge.StandardInput.Close()
    if (!$bridge.WaitForExit(15000)) { $bridge.Kill() }
    $bridge.Dispose()
}
