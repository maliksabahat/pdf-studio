# Installs the PDF Studio printer helper so it starts by itself every time Windows starts,
# and starts it right now. Run once (double-click Install-Printer-Helper.bat).

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$helper = Join-Path $root 'Printer-Helper.ps1'
$startup = [Environment]::GetFolderPath('Startup')
$vbs = Join-Path $startup 'PDFStudioPrinterHelper.vbs'

if (-not (Test-Path $helper)) {
  Write-Host '  Printer-Helper.ps1 was not found next to this file.' -ForegroundColor Red
  Read-Host '  Press Enter to close'
  exit 1
}

$cmd = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""' + $helper + '""'
$content = 'CreateObject("WScript.Shell").Run "' + $cmd + '", 0, False'
Set-Content -Path $vbs -Value $content -Encoding ASCII

# stop an older copy that may still be running, so the new version loads
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like '*Printer-Helper.ps1*' -and $_.ProcessId -ne $PID } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 500

# start it now (hidden)
Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + $vbs + '"')
Start-Sleep -Seconds 3

try {
  $r = Invoke-RestMethod -Uri 'http://127.0.0.1:8765/printers' -TimeoutSec 5
  Write-Host ''
  Write-Host '  Printer helper is running. Printers found:' -ForegroundColor Green
  $r.printers | ForEach-Object { Write-Host ('   - ' + $_) }
  Write-Host ''
  Write-Host '  It will start by itself from now on. Open PDF Studio and press Refresh.' -ForegroundColor Green
} catch {
  Write-Host ''
  Write-Host '  Helper did not answer. Look at this log file and send me its text:' -ForegroundColor Yellow
  Write-Host ('  ' + (Join-Path $env:LOCALAPPDATA 'PDFStudioPrint\helper.log'))
}
Write-Host ''
Read-Host '  Press Enter to close'
