$ErrorActionPreference = 'Stop'

# Ensure TLS 1.2+ on Windows PowerShell 5.1
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
    # Ignore on runtimes where ServicePointManager is managed automatically
}

$repo = 'AkaraChen/cc-remote'
$installDir = if ($env:CC_REMOTE_INSTALL_DIR) {
    $env:CC_REMOTE_INSTALL_DIR
} else {
    Join-Path $env:LOCALAPPDATA 'cc-remote\bin'
}

$arch = $null
try {
    $osArch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
    switch ($osArch) {
        'X64'   { $arch = 'x64' }
        'Arm64' { $arch = 'arm64' }
    }
} catch {
    # Fallback to environment variables below
}

if (-not $arch) {
    $envArch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    switch ($envArch.ToUpperInvariant()) {
        'AMD64' { $arch = 'x64' }
        'ARM64' { $arch = 'arm64' }
    }
}

if (-not $arch) {
    throw "Unsupported Windows architecture. Only x64 and arm64 are supported."
}

$asset = "cc-remote-windows-$arch.exe"

if ($env:CC_REMOTE_DOWNLOAD_BASE_URL) {
    $baseUrl = $env:CC_REMOTE_DOWNLOAD_BASE_URL.TrimEnd('/')
} elseif (-not $env:CC_REMOTE_VERSION -or $env:CC_REMOTE_VERSION -eq 'latest') {
    $baseUrl = "https://github.com/$repo/releases/latest/download"
} else {
    $ver = if ($env:CC_REMOTE_VERSION.StartsWith('v')) { $env:CC_REMOTE_VERSION } else { "v$($env:CC_REMOTE_VERSION)" }
    $baseUrl = "https://github.com/$repo/releases/download/$ver"
}

$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("cc-remote-install-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null

try {
    $tmpBin = Join-Path $tmpDir $asset
    $sumsPath = Join-Path $tmpDir 'SHA256SUMS'

    Write-Host "Downloading $asset..."
    $prevProgress = $ProgressPreference
    $ProgressPreference = 'SilentlyContinue'
    try {
        Invoke-WebRequest -Uri "$baseUrl/$asset" -OutFile $tmpBin -UseBasicParsing
        Invoke-WebRequest -Uri "$baseUrl/SHA256SUMS" -OutFile $sumsPath -UseBasicParsing
    } finally {
        $ProgressPreference = $prevProgress
    }

    $expectedSha = $null
    foreach ($line in (Get-Content -Path $sumsPath)) {
        if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
            if ($Matches[2] -eq $asset) {
                $expectedSha = $Matches[1].ToLowerInvariant()
                break
            }
        }
    }

    if (-not $expectedSha) {
        throw "No SHA256 checksum found for $asset in SHA256SUMS"
    }

    $actualSha = (Get-FileHash -Path $tmpBin -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualSha -ne $expectedSha) {
        throw "SHA256 mismatch for $asset (expected $expectedSha, got $actualSha)"
    }
    Write-Host "Verified SHA256 ($actualSha)"

    New-Item -ItemType Directory -Force -Path $installDir | Out-Null
    $targetPath = Join-Path $installDir 'cc-remote.exe'
    $action = if (Test-Path -LiteralPath $targetPath) { 'Updated' } else { 'Installed' }
    Move-Item -LiteralPath $tmpBin -Destination $targetPath -Force
    Write-Host "$action $targetPath"

    $normalizedInstallDir = $installDir.TrimEnd('\', '/')
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $userEntries = @()
    if ($userPath) {
        $userEntries = $userPath.Split(';') | Where-Object { $_ -and $_.Trim() -ne '' }
    }

    $inUserPath = $false
    foreach ($entry in $userEntries) {
        if ($entry.Trim().TrimEnd('\', '/').Equals($normalizedInstallDir, [StringComparison]::OrdinalIgnoreCase)) {
            $inUserPath = $true
            break
        }
    }

    if (-not $inUserPath) {
        $newUserPath = if ($userPath) { "$userPath;$installDir" } else { $installDir }
        [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
        Write-Host "Added $installDir to your user PATH. Open a new terminal if cc-remote is not found."
    }

    $processEntries = @()
    if ($env:Path) {
        $processEntries = $env:Path.Split(';') | Where-Object { $_ -and $_.Trim() -ne '' }
    }
    $inProcessPath = $false
    foreach ($entry in $processEntries) {
        if ($entry.Trim().TrimEnd('\', '/').Equals($normalizedInstallDir, [StringComparison]::OrdinalIgnoreCase)) {
            $inProcessPath = $true
            break
        }
    }
    if (-not $inProcessPath) {
        $env:Path = if ($env:Path) { "$env:Path;$installDir" } else { $installDir }
    }
} finally {
    if (Test-Path -LiteralPath $tmpDir) {
        Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
