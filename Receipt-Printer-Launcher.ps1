# PDF Studio - receipt printing launcher
# 1) lets you pick the printer (it becomes the Windows default printer)
# 2) makes sure PDF Studio is running
# 3) opens PDF Studio in "silent print" mode, so dropped receipts print with no dialog

$root = Split-Path -Parent $MyInvocation.MyCommand.Path

Write-Host ''
Write-Host '  PDF Studio - Receipt printing' -ForegroundColor Cyan
Write-Host '  ------------------------------'
Write-Host ''

# ---- 1. silent printer helper (printer is chosen inside the page) --------
if (-not (Get-NetTCPConnection -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue)) {
  $helper = Join-Path $root 'Printer-Helper.ps1'
  Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $helper + '"')
  )
  Write-Host '  Printer helper started.'
}

# ---- 2. PDF Studio ------------------------------------------------------
function Get-StudioPort {
  $procs = Get-Process -Name 'PDF Studio' -ErrorAction SilentlyContinue
  foreach ($p in $procs) {
    $c = Get-NetTCPConnection -OwningProcess $p.Id -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { return $c.LocalPort }
  }
  return $null
}

$port = Get-StudioPort
if (-not $port) {
  $exe = Join-Path $root 'PDF Studio.exe'
  if (Test-Path $exe) {
    Write-Host '  Starting PDF Studio...'
    Start-Process -FilePath $exe -WorkingDirectory $root
    for ($t = 0; $t -lt 40 -and -not $port; $t++) {
      Start-Sleep -Milliseconds 500
      $port = Get-StudioPort
    }
  }
}
if (-not $port) {
  $typed = Read-Host '  Could not find PDF Studio. Type the port number shown in its black window (example 54321)'
  if ($typed -match '^\d+$') { $port = [int]$typed }
}
if (-not $port) {
  Write-Host '  PDF Studio was not found. Start "PDF Studio.exe" first and run this again.' -ForegroundColor Red
  Read-Host '  Press Enter to close'
  exit 1
}

# ---- 3. browser in silent-print mode ------------------------------------
$candidates = @(
  ($env:ProgramFiles + '\Google\Chrome\Application\chrome.exe'),
  (${env:ProgramFiles(x86)} + '\Google\Chrome\Application\chrome.exe'),
  ($env:LOCALAPPDATA + '\Google\Chrome\Application\chrome.exe'),
  (${env:ProgramFiles(x86)} + '\Microsoft\Edge\Application\msedge.exe'),
  ($env:ProgramFiles + '\Microsoft\Edge\Application\msedge.exe')
)
$browser = $candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $browser) {
  Write-Host '  Chrome or Edge was not found, so silent printing cannot start.' -ForegroundColor Red
  Read-Host '  Press Enter to close'
  exit 1
}

$dataDir = Join-Path $env:LOCALAPPDATA 'PDFStudioPrint'
$url = 'http://127.0.0.1:' + $port + '/#esahulat'
$arguments = @(
  '--kiosk-printing',
  ('--user-data-dir="' + $dataDir + '"'),
  '--no-first-run',
  '--no-default-browser-check',
  ('--app=' + $url)
)
Start-Process -FilePath $browser -ArgumentList $arguments

Write-Host ''
Write-Host '  Done. In the window that opened, drag PEF.pdf onto step 05 -' -ForegroundColor Green
Write-Host '  it is copied to the right half and printed on A4 with no dialog.' -ForegroundColor Green
Write-Host ''
Start-Sleep -Seconds 4
