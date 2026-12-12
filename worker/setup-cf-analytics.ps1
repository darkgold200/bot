# Подключает токен Cloudflare Analytics к админке.
# 1) спрашивает токен в обычном окне Windows (Ctrl+V работает);
# 2) проверяет его через API Cloudflare;
# 3) сохраняет как секрет CLOUDFLARE_API_TOKEN.

$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $scriptDir

$nodeDir = "C:\Users\user\AppData\Local\Temp\opencode\node\node-v26.13.1-win-x64"
$node = Join-Path $nodeDir "node.exe"
$wrangler = Join-Path $scriptDir "node_modules\wrangler\bin\wrangler.js"

function Show-Message([string]$text, [string]$title, [string]$icon) {
  [System.Windows.Forms.MessageBox]::Show(
    $text,
    $title,
    [System.Windows.Forms.MessageBoxButtons]::OK,
    $icon
  ) | Out-Null
}

function Show-TokenDialog {
  $form = New-Object System.Windows.Forms.Form
  $form.Text = "Cloudflare Analytics"
  $form.ClientSize = New-Object System.Drawing.Size(620, 250)
  $form.StartPosition = "CenterScreen"
  $form.FormBorderStyle = "FixedDialog"
  $form.MaximizeBox = $false
  $form.MinimizeBox = $false
  $form.TopMost = $true
  $form.Font = New-Object System.Drawing.Font("Segoe UI", 10)

  $title = New-Object System.Windows.Forms.Label
  $title.Text = "Вставьте токен Cloudflare API"
  $title.Font = New-Object System.Drawing.Font("Segoe UI", 12, [System.Drawing.FontStyle]::Bold)
  $title.AutoSize = $true
  $title.Location = New-Object System.Drawing.Point(20, 16)
  $form.Controls.Add($title)

  $hint = New-Object System.Windows.Forms.Label
  $hint.Text = "dash.cloudflare.com/profile/api-tokens -> Create Token -> Custom token`nPermission: Account - Account Analytics - Read. Затем скопируйте токен."
  $hint.AutoSize = $false
  $hint.Size = New-Object System.Drawing.Size(570, 50)
  $hint.Location = New-Object System.Drawing.Point(22, 48)
  $form.Controls.Add($hint)

  $textBox = New-Object System.Windows.Forms.TextBox
  $textBox.Location = New-Object System.Drawing.Point(22, 108)
  $textBox.Size = New-Object System.Drawing.Size(570, 30)
  $textBox.UseSystemPasswordChar = $true
  $form.Controls.Add($textBox)

  $show = New-Object System.Windows.Forms.CheckBox
  $show.Text = "Показать токен"
  $show.AutoSize = $true
  $show.Location = New-Object System.Drawing.Point(22, 146)
  $show.Add_CheckedChanged({ $textBox.UseSystemPasswordChar = -not $show.Checked })
  $form.Controls.Add($show)

  $ok = New-Object System.Windows.Forms.Button
  $ok.Text = "Подключить"
  $ok.Size = New-Object System.Drawing.Size(150, 34)
  $ok.Location = New-Object System.Drawing.Point(258, 192)
  $ok.DialogResult = [System.Windows.Forms.DialogResult]::OK
  $form.Controls.Add($ok)
  $form.AcceptButton = $ok

  $cancel = New-Object System.Windows.Forms.Button
  $cancel.Text = "Отмена"
  $cancel.Size = New-Object System.Drawing.Size(110, 34)
  $cancel.Location = New-Object System.Drawing.Point(482, 192)
  $cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
  $form.Controls.Add($cancel)
  $form.CancelButton = $cancel

  $form.Add_Shown({ $form.Activate(); $textBox.Focus() })

  $result = $form.ShowDialog()
  $value = $textBox.Text.Trim()
  $form.Dispose()

  if ($result -ne [System.Windows.Forms.DialogResult]::OK) { return $null }
  return $value
}

try {
  if (-not (Test-Path $node)) { throw "Не найден Node.js: $node" }
  if (-not (Test-Path $wrangler)) { throw "Не найден wrangler: $wrangler" }

  $token = Show-TokenDialog
  if ($null -eq $token) { exit 0 }
  if ([string]::IsNullOrWhiteSpace($token)) {
    Show-Message "Токен пустой." "Ошибка" "Error"
    exit 1
  }

  $headers = @{ Authorization = "Bearer $token" }
  try {
    $verify = Invoke-RestMethod -Uri "https://api.cloudflare.com/client/v4/user/tokens/verify" `
      -Headers $headers -TimeoutSec 20
  } catch {
    Show-Message "Cloudflare не принял токен.`n`nПроверьте, что скопирован весь токен и у него есть право Account Analytics: Read." "Ошибка" "Error"
    exit 1
  }
  if (-not $verify.success) {
    Show-Message "Токен недействителен: $($verify.errors.message)" "Ошибка" "Error"
    exit 1
  }

  $saved = $token | & $node $wrangler secret put CLOUDFLARE_API_TOKEN 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw "Не удалось сохранить секрет в Cloudflare:`n$saved"
  }

  Show-Message "Готово!`n`nОткройте админку:`nhttps://tg-voice-digest.darkgold200.workers.dev/admin`n`nЕсли метрики не появились сразу — подождите пару минут: Cloudflare агрегирует данные с задержкой." "Успешно" "Information"
} catch {
  Show-Message "Ошибка:`n$($_.Exception.Message)" "Ошибка" "Error"
  exit 1
}
