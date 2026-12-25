# PDF Studio - silent printer helper
# Listens on 127.0.0.1:8765 (this computer only). The eSahulat page uses it to
#   GET  /printers            -> list of printers + Windows default
#   POST /print?printer=NAME  -> prints a PNG (A4, no margins) with NO dialog
# Started automatically by Start-Receipt-Printer.bat (hidden window).

param([int]$Port = 8765)

Add-Type -AssemblyName System.Drawing

$logDir = Join-Path $env:LOCALAPPDATA 'PDFStudioPrint'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logFile = Join-Path $logDir 'helper.log'
function Write-Log($text) {
  try { Add-Content -Path $logFile -Value ((Get-Date -Format 's') + ' ' + $text) } catch {}
}

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://127.0.0.1:$Port/")
try {
  $listener.Start()
  Write-Log "helper started on port $Port"
} catch {
  Write-Log ("could not start (already running or blocked): " + $_.Exception.Message)
  exit 0
}

function Send-Json($ctx, [int]$code, $obj) {
  $json = $obj | ConvertTo-Json -Compress -Depth 5
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
  $ctx.Response.StatusCode = $code
  $ctx.Response.ContentType = 'application/json; charset=utf-8'
  $ctx.Response.ContentLength64 = $bytes.Length
  $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
}

function Print-Png([byte[]]$bytes, [string]$printer, [bool]$color, [string]$paper) {
  $ms = New-Object System.IO.MemoryStream(, $bytes)
  $img = [System.Drawing.Image]::FromStream($ms)
  try {
    $doc = New-Object System.Drawing.Printing.PrintDocument
    if ($printer) { $doc.PrinterSettings.PrinterName = $printer }
    if (-not $doc.PrinterSettings.IsValid) { throw "Printer not found: $printer" }
    $doc.DocumentName = 'eSahulat receipt'
    $doc.PrintController = New-Object System.Drawing.Printing.StandardPrintController
    $doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(0, 0, 0, 0)
    $doc.DefaultPageSettings.Color = $color
    $kind = [System.Drawing.Printing.PaperKind]::A4
    if ($paper -and [Enum]::IsDefined([System.Drawing.Printing.PaperKind], $paper)) {
      $kind = [Enum]::Parse([System.Drawing.Printing.PaperKind], $paper)
    }
    foreach ($ps in $doc.PrinterSettings.PaperSizes) {
      if ($ps.Kind -eq $kind) { $doc.DefaultPageSettings.PaperSize = $ps; break }
    }
    # A5 receipt image is already rotated into a portrait A5 sheet, so print portrait.
    $handler = {
      param($sender, $e)
      $g = $e.Graphics
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $hx = $e.PageSettings.HardMarginX
      $hy = $e.PageSettings.HardMarginY
      $pw = [double]$e.PageBounds.Width
      $ph = [double]$e.PageBounds.Height
      $scale = [Math]::Min($pw / $img.Width, $ph / $img.Height)
      $w = $img.Width * $scale
      $h = $img.Height * $scale
      $x = ($pw - $w) / 2 - $hx
      $y = ($ph - $h) / 2 - $hy
      $g.DrawImage($img, [single]$x, [single]$y, [single]$w, [single]$h)
      $e.HasMorePages = $false
    }.GetNewClosure()
    $doc.add_PrintPage($handler)
    $doc.Print()
  } finally {
    $img.Dispose()
    $ms.Dispose()
  }
}

# ---- Card Crop: save the front/back/pic images into a folder and open it ----
function Resolve-SaveBase([string]$base) {
  $b = ($base -replace '/', '\').Trim().Trim('\')
  $desktop = [Environment]::GetFolderPath('Desktop')
  if (-not $b) { return (Join-Path $desktop '5 lack apply') }
  if ($b -match '^[A-Za-z]:\\') { return $b }
  if ($b -match '^(?i)Desktop(\\|$)') { return (Join-Path $desktop ($b -replace '^(?i)Desktop\\?', '')) }
  return (Join-Path $desktop $b)
}

function Safe-Name([string]$name) {
  return (($name -replace '[\\/:*?"<>|]', '').Trim())
}

while ($listener.IsListening) {
  $ctx = $listener.GetContext()
  try {
    $req = $ctx.Request
    $origin = $req.Headers['Origin']
    if ($origin -and $origin -notmatch '^http://(127\.0\.0\.1|localhost)(:\d+)?$') {
      Send-Json $ctx 403 @{ error = 'forbidden' }
      continue
    }
    if ($origin) {
      $ctx.Response.Headers.Add('Access-Control-Allow-Origin', $origin)
      $ctx.Response.Headers.Add('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
      $ctx.Response.Headers.Add('Access-Control-Allow-Headers', 'Content-Type')
      $ctx.Response.Headers.Add('Access-Control-Allow-Private-Network', 'true')
      $ctx.Response.Headers.Add('Vary', 'Origin')
    }
    $path = $req.Url.AbsolutePath
    if ($req.HttpMethod -eq 'OPTIONS') {
      $ctx.Response.StatusCode = 204
    } elseif ($req.HttpMethod -eq 'GET' -and $path -eq '/printers') {
      $names = @([System.Drawing.Printing.PrinterSettings]::InstalledPrinters)
      $def = (New-Object System.Drawing.Printing.PrinterSettings).PrinterName
      Send-Json $ctx 200 @{ printers = $names; default = $def }
    } elseif ($req.HttpMethod -eq 'GET' -and $path -eq '/ping') {
      Send-Json $ctx 200 @{ ok = $true; save = $true }
    } elseif ($req.HttpMethod -eq 'GET' -and $path -eq '/settings') {
      $sf = Join-Path $logDir 'settings.json'
      $obj = @{}
      if (Test-Path $sf) {
        try { $obj = Get-Content -Path $sf -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $obj = @{} }
      }
      Send-Json $ctx 200 $obj
    } elseif ($req.HttpMethod -eq 'POST' -and $path -eq '/settings') {
      $reader = New-Object System.IO.StreamReader($req.InputStream, [System.Text.Encoding]::UTF8)
      $body = $reader.ReadToEnd()
      $obj = $body | ConvertFrom-Json
      $sf = Join-Path $logDir 'settings.json'
      [System.IO.File]::WriteAllText($sf, ($obj | ConvertTo-Json -Compress -Depth 5), [System.Text.Encoding]::UTF8)
      Send-Json $ctx 200 @{ ok = $true }
    } elseif ($req.HttpMethod -eq 'POST' -and $path -eq '/save') {
      $reader = New-Object System.IO.StreamReader($req.InputStream, [System.Text.Encoding]::UTF8)
      $data = $reader.ReadToEnd() | ConvertFrom-Json
      $name = Safe-Name $data.name
      if (-not $name) { throw 'Folder name is empty.' }
      $folder = Join-Path (Resolve-SaveBase $data.base) $name
      New-Item -ItemType Directory -Force -Path $folder | Out-Null
      foreach ($f in $data.files) {
        $fn = Safe-Name $f.name
        if ($fn -notmatch '^(front|back|pic)\.jpg$') { continue }
        [System.IO.File]::WriteAllBytes((Join-Path $folder $fn), [Convert]::FromBase64String($f.data))
      }
      Start-Process -FilePath 'explorer.exe' -ArgumentList ('"' + $folder + '"')
      Send-Json $ctx 200 @{ ok = $true; path = $folder }
    } elseif ($req.HttpMethod -eq 'POST' -and $path -eq '/open') {
      $reader = New-Object System.IO.StreamReader($req.InputStream, [System.Text.Encoding]::UTF8)
      $data = $reader.ReadToEnd() | ConvertFrom-Json
      $folder = Join-Path (Resolve-SaveBase $data.base) (Safe-Name $data.name)
      if (-not (Test-Path $folder)) { throw 'Folder not found.' }
      Start-Process -FilePath 'explorer.exe' -ArgumentList ('"' + $folder + '"')
      Send-Json $ctx 200 @{ ok = $true; path = $folder }
    } elseif ($req.HttpMethod -eq 'POST' -and $path -eq '/print') {
      $buf = New-Object System.IO.MemoryStream
      $req.InputStream.CopyTo($buf)
      $isColor = ($req.QueryString['color'] -ne '0')
      Print-Png $buf.ToArray() $req.QueryString['printer'] $isColor $req.QueryString['paper']
      Send-Json $ctx 200 @{ ok = $true }
    } else {
      Send-Json $ctx 404 @{ error = 'not found' }
    }
  } catch {
    Write-Log ("request error: " + $_.Exception.Message)
    try { Send-Json $ctx 500 @{ error = $_.Exception.Message } } catch {}
  } finally {
    try { $ctx.Response.Close() } catch {}
  }
}
