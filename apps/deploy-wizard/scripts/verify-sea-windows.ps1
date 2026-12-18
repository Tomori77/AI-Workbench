param(
  [string]$ExePath = (Join-Path $PSScriptRoot "..\dist\sea\deploy-wizard.exe")
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $ExePath)) {
  throw "SEA executable not found: $ExePath"
}
$ExePath = (Resolve-Path -LiteralPath $ExePath).Path

$originalPath = $env:PATH
$testRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("sea 验证 " + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $testRoot -Force | Out-Null
$exeCopy = Join-Path $testRoot "deploy-wizard.exe"
Copy-Item -LiteralPath $ExePath -Destination $exeCopy

function Get-StatusCode {
  param(
    [string]$Uri,
    [string]$Method = "GET",
    [hashtable]$Headers = @{},
    [string]$Body = $null
  )
  try {
    $params = @{
      Uri = $Uri
      Method = $Method
      Headers = $Headers
      UseBasicParsing = $true
    }
    if ($null -ne $Body) {
      $params.Body = $Body
      $params.ContentType = "application/json"
    }
    $response = Invoke-WebRequest @params
    return [int]$response.StatusCode
  } catch {
    if ($null -ne $_.Exception.Response) {
      return [int]$_.Exception.Response.StatusCode.value__
    }
    throw
  }
}

function Start-Wizard {
  param([string]$WorkingDirectory)
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exeCopy
  $psi.Arguments = "--no-open"
  $psi.WorkingDirectory = $WorkingDirectory
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.EnvironmentVariables["PATH"] = "$env:SystemRoot\System32;$env:SystemRoot"
  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $psi
  [void]$process.Start()
  $line = $process.StandardOutput.ReadLine()
  if ($null -eq $line) {
    $err = $process.StandardError.ReadToEnd()
    throw "Deployment wizard did not print a startup URL. stderr: $err"
  }
  $match = [regex]::Match($line, "http://127\.0\.0\.1:(\d+)/")
  if (-not $match.Success) {
    throw "Unexpected startup output: $line"
  }
  return @{ Process = $process; Url = $match.Value; Port = [int]$match.Groups[1].Value }
}

function Wait-ProcessExit {
  param($Process, [int]$TimeoutMs = 5000)
  if (-not $Process.WaitForExit($TimeoutMs)) {
    throw "Process did not exit within ${TimeoutMs}ms"
  }
  if ($Process.ExitCode -ne 0) {
    throw "Process exited with code $($Process.ExitCode)"
  }
}

try {
  # Prove the EXE is launched with no Node/pnpm/Wrangler available on PATH.
  $env:PATH = "$env:SystemRoot\System32;$env:SystemRoot"
  if (Get-Command node -ErrorAction SilentlyContinue) { throw "node is still on PATH" }
  if (Get-Command pnpm -ErrorAction SilentlyContinue) { throw "pnpm is still on PATH" }
  if (Get-Command wrangler -ErrorAction SilentlyContinue) { throw "wrangler is still on PATH" }

  $first = Start-Wizard -WorkingDirectory $testRoot
  $firstBaseUrl = $first.Url.TrimEnd("/")
  try {
    $port = $first.Port
    $listeners = @(Get-NetTCPConnection -OwningProcess $first.Process.Id -State Listen -ErrorAction SilentlyContinue)
    if ($listeners.Count -eq 0) {
      throw "No listening socket found for process $($first.Process.Id)"
    }
    foreach ($listener in $listeners) {
      if ($listener.LocalAddress -ne "127.0.0.1") {
        throw "Unexpected listening address: $($listener.LocalAddress)"
      }
      if ($listener.LocalPort -ne $port) {
        throw "Unexpected listening port: $($listener.LocalPort)"
      }
    }

    $htmlResponse = Invoke-WebRequest -Uri $firstBaseUrl -UseBasicParsing
    if ($htmlResponse.StatusCode -ne 200) { throw "HTML status $($htmlResponse.StatusCode)" }
    if ($htmlResponse.Headers["Content-Type"] -notmatch "text/html") { throw "HTML content type mismatch" }
    $html = $htmlResponse.Content
    $tokenMatch = [regex]::Match($html, 'meta name="deploy-wizard-access-token" content="([^"]+)"')
    if (-not $tokenMatch.Success) { throw "Access token meta tag missing" }
    $token = $tokenMatch.Groups[1].Value
    if ($html.Contains("__DEPLOY_WIZARD_ACCESS_TOKEN__")) { throw "Access token placeholder not replaced" }
    if (-not $html.Contains("shutdown-wizard-button")) { throw "Shutdown button missing from embedded UI" }

    foreach ($asset in @(
      @{ Path = "/ui/styles.css"; Type = "text/css" },
      @{ Path = "/ui/main.js"; Type = "text/javascript" },
      @{ Path = "/ui/app.js"; Type = "text/javascript" }
    )) {
      $response = Invoke-WebRequest -Uri ($firstBaseUrl + $asset.Path) -UseBasicParsing
      if ($response.StatusCode -ne 200) { throw "$($asset.Path) status $($response.StatusCode)" }
      if ($response.Headers["Content-Type"] -notmatch $asset.Type) {
        throw "$($asset.Path) content type mismatch: $($response.Headers['Content-Type'])"
      }
      if ($response.RawContentLength -le 0) { throw "$($asset.Path) is empty" }
    }

    $planBody = '{"accountId":"account","apiToken":"token","workbenchPassword":"password"}'
    if ((Get-StatusCode -Uri "$firstBaseUrl/api/plan" -Method "POST" -Body $planBody) -ne 401) {
      throw "Unauthorized /api/plan did not return 401"
    }
    $authHeaders = @{ "x-deploy-wizard-token" = $token }
    if ((Get-StatusCode -Uri "$firstBaseUrl/api/plan" -Method "POST" -Headers $authHeaders -Body $planBody) -ne 501) {
      throw "Authorized stage-1 /api/plan did not return 501"
    }
    if ((Get-StatusCode -Uri "$firstBaseUrl/api/shutdown" -Method "POST" -Headers $authHeaders -Body "{}") -ne 200) {
      throw "Authorized /api/shutdown did not return 200"
    }
    Wait-ProcessExit -Process $first.Process

    $client = New-Object System.Net.Sockets.TcpClient
    try {
      $async = $client.BeginConnect("127.0.0.1", $port, $null, $null)
      if ($async.AsyncWaitHandle.WaitOne(500)) {
        $client.EndConnect($async)
        throw "Port $port is still open after shutdown"
      }
    } finally {
      $client.Close()
    }

    $second = Start-Wizard -WorkingDirectory $testRoot
    $secondBaseUrl = $second.Url.TrimEnd("/")
    try {
      if ($second.Port -eq $first.Port) {
        throw "Port was not randomly reassigned across runs: $($second.Port)"
      }
      $secondToken = [regex]::Match(
        (Invoke-WebRequest -Uri $secondBaseUrl -UseBasicParsing).Content,
        'meta name="deploy-wizard-access-token" content="([^"]+)"'
      ).Groups[1].Value
      $secondHeaders = @{ "x-deploy-wizard-token" = $secondToken }
      if ((Get-StatusCode -Uri "$secondBaseUrl/api/shutdown" -Method "POST" -Headers $secondHeaders -Body "{}") -ne 200) {
        throw "Second run /api/shutdown failed"
      }
      Wait-ProcessExit -Process $second.Process
    } finally {
      if (-not $second.Process.HasExited) { $second.Process.Kill() }
    }

    $leftover = @(Get-ChildItem -LiteralPath $testRoot -Force | Where-Object { $_.Name -ne "deploy-wizard.exe" })
    if ($leftover.Count -gt 0) {
      throw "Unexpected runtime files: $($leftover.Name -join ', ')"
    }

    [pscustomobject]@{
      Result = "PASS"
      PathWithChineseAndSpaces = $testRoot
      NodeOnPath = $false
      FirstPort = $first.Port
      SecondPort = $second.Port
      HtmlCssJsLoaded = $true
      TokenInjected = $true
      UnauthorizedStatus = 401
      AuthorizedStage1PlanStatus = 501
      ShutdownStatus = 200
      ProcessExitCode = 0
      PortReleased = $true
      RuntimeFilesLeft = 0
    } | Format-List
  } finally {
    if (-not $first.Process.HasExited) { $first.Process.Kill() }
  }
} finally {
  $env:PATH = $originalPath
  Remove-Item -LiteralPath $testRoot -Recurse -Force -ErrorAction SilentlyContinue
}
