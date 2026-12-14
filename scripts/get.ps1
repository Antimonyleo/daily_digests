# Install DailyDigest on Windows with one line in PowerShell:
#
#   powershell -ExecutionPolicy ByPass -c "irm https://raw.githubusercontent.com/Antimonyleo/daily_digests/main/scripts/get.ps1 | iex"
#
# It puts DailyDigest in %USERPROFILE%\DailyDigest, adds DailyDigest to the
# Start menu, and opens it in your browser. Running it again just starts
# DailyDigest; your reading data is never touched. No administrator rights.
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"   # the progress bar makes downloads far slower

$HomeDir = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
$Dest = if ($env:DAILYDIGEST_HOME) { $env:DAILYDIGEST_HOME } else { Join-Path $HomeDir "DailyDigest" }
$Archive = if ($env:DAILYDIGEST_ARCHIVE) { $env:DAILYDIGEST_ARCHIVE } else {
    "https://codeload.github.com/Antimonyleo/daily_digests/zip/refs/heads/main"
}

function Say($Text) { Write-Host ""; Write-Host "==> $Text" }

if (Test-Path (Join-Path $Dest "pyproject.toml")) {
    Say "DailyDigest is already in $Dest"
} else {
    if ((Test-Path $Dest) -and (Get-ChildItem -Force $Dest | Select-Object -First 1)) {
        Write-Host "$Dest already exists and is not DailyDigest. Move it, or set DAILYDIGEST_HOME to another folder." -ForegroundColor Red
        exit 1
    }
    Say "Downloading DailyDigest into $Dest"
    $Tmp = Join-Path ([IO.Path]::GetTempPath()) ("dailydigest-" + [guid]::NewGuid())
    New-Item -ItemType Directory -Path $Tmp | Out-Null
    $Zip = Join-Path $Tmp "dailydigest.zip"
    if (Test-Path $Archive) { Copy-Item $Archive $Zip } else { Invoke-WebRequest -UseBasicParsing $Archive -OutFile $Zip }
    Expand-Archive $Zip -DestinationPath $Tmp
    $Top = Get-ChildItem -Directory $Tmp | Select-Object -First 1
    New-Item -ItemType Directory -Force -Path $Dest | Out-Null
    Get-ChildItem -Force $Top.FullName | Move-Item -Destination $Dest
    Remove-Item -Recurse -Force $Tmp
}

$UvBin = Join-Path $HomeDir ".local\bin"
$env:Path = $UvBin + [IO.Path]::PathSeparator + $env:Path
if ($null -eq (Get-Command uv -ErrorAction SilentlyContinue)) {
    Say "Installing uv, the Python tool DailyDigest runs on (one time)"
    $env:UV_PRINT_QUIET = "1"
    Invoke-RestMethod "https://astral.sh/uv/install.ps1" | Invoke-Expression
}

if ($env:APPDATA) {
    Say "Adding DailyDigest to the Start menu"
    $Programs = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
    $Shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $Programs "DailyDigest.lnk"))
    $Shortcut.TargetPath = Join-Path $Dest "DailyDigest-Windows.bat"
    $Shortcut.WorkingDirectory = $Dest
    $Shortcut.Save()
    Write-Host "Open it any time from the Start menu: DailyDigest."
}

Say "Starting DailyDigest. It opens in your browser at http://127.0.0.1:8765"
Write-Host "Keep this window open while you use it; close it to stop DailyDigest."
& (Join-Path $Dest "scripts\start.ps1") -NoBrowser:($env:NO_BROWSER -eq "1")
