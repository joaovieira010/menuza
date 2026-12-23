#requires -Version 5.1
param([switch]$Configurar, [switch]$Teste)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$api = 'https://menuzatech.com.br/api/impressao-estacao'
$folder = Join-Path $env:LOCALAPPDATA 'Menuza\Impressao'
$settingsPath = Join-Path $folder 'estacao.json'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Add-Type -AssemblyName System.Drawing, System.Windows.Forms

function Invoke-Estacao([string]$path, $payload) {
    $body = [Text.Encoding]::UTF8.GetBytes(($payload | ConvertTo-Json -Compress))
    Invoke-RestMethod -Uri "$api/$path" -Method Post -MaximumRedirection 0 `
        -ContentType 'application/json; charset=utf-8' -Headers $auth -Body $body -TimeoutSec 20
}

function Open-PrinterPicker([string]$previous) {
    $picker = New-Object Windows.Forms.PrintDialog
    try {
        if ($previous) { $picker.PrinterSettings.PrinterName = $previous }
        $picker.AllowPrintToFile = $false
        $picker.AllowSelection = $false
        $picker.AllowSomePages = $false
        $picker.PrinterSettings.Copies = 1
        if ($picker.ShowDialog() -ne [Windows.Forms.DialogResult]::OK) { return $null }
        if (-not $picker.PrinterSettings.IsValid -or $picker.PrinterSettings.PrintToFile) {
            throw 'Selecione uma impressora instalada.'
        }
        return $picker.PrinterSettings.PrinterName
    } finally { $picker.Dispose() }
}

function Write-ComandaPage($graphics, $box, $rows, $cursor, $regular, $bold, $format) {
    $top = $box.Y
    $initialRow = $cursor.Row
    $initialOffset = $cursor.Offset
    while ($cursor.Row -lt $rows.Count) {
        $row = $rows[$cursor.Row]
        $font = if ($row.negrito) { $bold } else { $regular }
        $height = $box.Bottom - $top
        if ($height -lt $font.GetHeight($graphics)) { break }
        $text = ([string]$row.texto).Substring($cursor.Offset)
        if (-not $text) {
            $top += $font.GetHeight($graphics)
        } else {
            $area = [Drawing.RectangleF]::new($box.X, $top, $box.Width, $height)
            $fitted = 0
            $lineCount = 0
            $size = $graphics.MeasureString($text, $font, $area.Size, $format, [ref]$fitted, [ref]$lineCount)
            if ($fitted -le 0) { break }
            $graphics.DrawString($text.Substring(0, $fitted), $font, [Drawing.Brushes]::Black, $area, $format)
            if ($fitted -lt $text.Length) {
                $cursor.Offset += $fitted
                break
            }
            $top += $size.Height
        }
        $cursor.Row++
        $cursor.Offset = 0
    }
    if ($cursor.Row -lt $rows.Count -and $initialRow -eq $cursor.Row -and $initialOffset -eq $cursor.Offset) {
        throw 'Confira o tamanho do papel nas preferencias da impressora.'
    }
}

function Send-Comanda([string]$name, [string]$content, $styledRows) {
    $document = New-Object Drawing.Printing.PrintDocument
    $font = [Drawing.Font]::new('Arial', 9)
    $bold = [Drawing.Font]::new('Arial', 9, [Drawing.FontStyle]::Bold)
    $format = New-Object Drawing.StringFormat
    try {
        $document.PrinterSettings.PrinterName = $settings.impressora
        $document.PrinterSettings.Copies = 1
        $document.DocumentName = $name
        $document.PrintController = New-Object Drawing.Printing.StandardPrintController
        $format.FormatFlags = [Drawing.StringFormatFlags]::LineLimit
        $rows = if ($styledRows) { @($styledRows) } else {
            @($content -split '\r?\n' | ForEach-Object { [pscustomobject]@{ texto = $_; negrito = $false } })
        }
        $cursor = [pscustomobject]@{ Row = 0; Offset = 0 }
        $writePage = ${function:Write-ComandaPage}
        $onPage = {
            param($sender, $page)
            $available = $page.PageSettings.PrintableArea
            $box = New-Object Drawing.RectangleF(3, 3, ($available.Width - 6), ($available.Height - 6))
            & $writePage $page.Graphics $box $rows $cursor $font $bold $format
            $page.HasMorePages = $cursor.Row -lt $rows.Count
        }.GetNewClosure()
        $document.add_PrintPage($onPage)
        $document.Print()
    } finally {
        $format.Dispose()
        $bold.Dispose()
        $font.Dispose()
        $document.Dispose()
    }
}

$mutex = New-Object Threading.Mutex($false, 'Local\Menuza.Estacao.Impressao')
$ownsMutex = $false
try {
    try { $ownsMutex = $mutex.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $ownsMutex = $true }
    if (-not $ownsMutex) { throw 'Ja existe uma janela de impressao do Menuza aberta. Feche-a antes de continuar.' }

    $settings = if (Test-Path -LiteralPath $settingsPath) { Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json }
    if ($Configurar -or -not $settings) {
        $selection = Open-PrinterPicker $settings.impressora
        if (-not $selection) { return }
        $key = Read-Host 'Cole a chave gerada no painel Menuza (Enter para manter a chave salva)' -AsSecureString
        if ($key.Length -eq 0 -and -not $settings.chave) { throw 'Gere a chave no painel em Impressao automatica.' }
        $protectedKey = if ($key.Length -gt 0) { ConvertFrom-SecureString $key } else { $settings.chave }
        $settings = [pscustomobject]@{ impressora = $selection; chave = $protectedKey }
        New-Item -ItemType Directory -Force -Path $folder | Out-Null
        $temporaryPath = "$settingsPath.tmp"
        $settings | ConvertTo-Json -Compress | Set-Content -LiteralPath $temporaryPath -Encoding UTF8
        if (Test-Path -LiteralPath $settingsPath) { [IO.File]::Replace($temporaryPath, $settingsPath, $null) }
        else { [IO.File]::Move($temporaryPath, $settingsPath) }
    }

    if ($Teste) {
        Send-Comanda 'Menuza - teste' "MENUZA`nCOMANDA DE TESTE`nImpressora: $($settings.impressora)"
        Write-Host 'Teste enviado para a fila do Windows. Confira o papel.'
        return
    }

    $secret = ConvertTo-SecureString $settings.chave
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
    try { $auth = @{ Authorization = 'Bearer ' + [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr); $secret.Dispose() }
    Write-Host "Estacao Menuza aberta na impressora $($settings.impressora). Mantenha esta janela aberta."
    $result = $null
    while ($true) {
        try {
            if ($result) {
                Invoke-Estacao 'resultado' $result | Out-Null
                $result = $null
            }
            $printer = New-Object Drawing.Printing.PrinterSettings
            $printer.PrinterName = $settings.impressora
            $ready = if ($printer.IsValid) { $settings.impressora } else { $null }
            $response = Invoke-Estacao 'proximo' @{ impressora = $ready }
            if ($response.trabalho) {
                $job = $response.trabalho
                $result = @{ id = $job.id; tentativa = $job.tentativa; estado = 'incerto' }
                try {
                    Send-Comanda "Menuza - pedido $($job.numero)" $job.texto $job.linhas
                    $result.estado = 'enviado'
                } catch { Write-Warning "Confira a impressora e o pedido $($job.numero) no painel." }
                continue
            }
            Start-Sleep -Seconds 5
        } catch {
            $status = if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { 0 }
            if ($status -eq 401) { throw 'Chave recusada. Gere outra no painel e execute novamente com -Configurar.' }
            if ($status -eq 404 -and $result) { $result = $null }
            Write-Warning 'Estacao sem acesso ao Menuza. Nova tentativa em 15 segundos.'
            Start-Sleep -Seconds 15
        }
    }
} finally {
    if ($ownsMutex) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
