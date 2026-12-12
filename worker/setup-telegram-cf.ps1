# Telegram bot setup that works even when api.telegram.org is blocked locally.
# 1) asks for the bot token in a normal Windows dialog (Ctrl+V works);
# 2) uploads it to Cloudflare as a secret;
# 3) asks the Worker to call getMe and setWebhook from Cloudflare's network.

$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$workerUrl = "https://tg-voice-digest.darkgold200.workers.dev"
$secretFile = Join-Path $scriptDir ".webhook-secret"

$nodeDir = "C:\Users\user\AppData\Local\Temp\opencode\node\node-v26.13.1-win-x64"
$npx = "npx"
if (Test-Path (Join-Path $nodeDir "npx.cmd")) {
  $env:PATH = "$nodeDir;$env:PATH"
  $npx = Join-Path $nodeDir "npx.cmd"
}

# Wrangler установлен локально в worker\node_modules — работать нужно из этой папки,
# иначе npx попытается скачать пакет заново.
Set-Location $scriptDir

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
  $form.Text = "Telegram bot setup"
  $form.ClientSize = New-Object System.Drawing.Size(560, 210)
  $form.StartPosition = "CenterScreen"
  $form.FormBorderStyle = "FixedDialog"
  $form.MaximizeBox = $false
  $form.MinimizeBox = $false
  $form.TopMost = $true
  $form.Font = New-Object System.Drawing.Font("Segoe UI", 10)

  $title = New-Object System.Windows.Forms.Label
  $title.Text = "Вставьте токен бота из @BotFather"
  $title.Font = New-Object System.Drawing.Font("Segoe UI", 12, [System.Drawing.FontStyle]::Bold)
  $title.AutoSize = $true
  $title.Location = New-Object System.Drawing.Point(20, 16)
  $form.Controls.Add($title)

  $hint = New-Object System.Windows.Forms.Label
  $hint.Text = "BotFather -> /newbot или /token. Пример: 123456789:AAHdqTcv..."
  $hint.AutoSize = $false
  $hint.Size = New-Object System.Drawing.Size(520, 36)
  $hint.Location = New-Object System.Drawing.Point(22, 48)
  $form.Controls.Add($hint)

  $textBox = New-Object System.Windows.Forms.TextBox
  $textBox.Location = New-Object System.Drawing.Point(22, 92)
  $textBox.Size = New-Object System.Drawing.Size(516, 30)
  $textBox.UseSystemPasswordChar = $true
  $form.Controls.Add($textBox)

  $show = New-Object System.Windows.Forms.CheckBox
  $show.Text = "Показать токен"
  $show.AutoSize = $true
  $show.Location = New-Object System.Drawing.Point(22, 130)
  $show.Add_CheckedChanged({ $textBox.UseSystemPasswordChar = -not $show.Checked })
  $form.Controls.Add($show)

  $ok = New-Object System.Windows.Forms.Button
  $ok.Text = "Подключить"
  $ok.Size = New-Object System.Drawing.Size(140, 34)
  $ok.Location = New-Object System.Drawing.Point(258, 162)
  $ok.DialogResult = [System.Windows.Forms.DialogResult]::OK
  $form.Controls.Add($ok)
  $form.AcceptButton = $ok

  $cancel = New-Object System.Windows.Forms.Button
  $cancel.Text = "Отмена"
  $cancel.Size = New-Object System.Drawing.Size(100, 34)
  $cancel.Location = New-Object System.Drawing.Point(438, 162)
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
  if (-not (Test-Path $secretFile)) {
    Show-Message "Не найден файл .webhook-secret. Сначала выполните деплой воркера." "Ошибка" "Error"
    exit 1
  }
  $secret = (Get-Content $secretFile -Raw).Trim()

  $token = Show-TokenDialog
  if ($null -eq $token) { exit 0 }

  if ([string]::IsNullOrWhiteSpace($token)) {
    Show-Message "Токен пустой. Скопируйте его в BotFather и попробуйте снова." "Ошибка" "Error"
    exit 1
  }
  if ($token -notmatch '^\d{6,}:[A-Za-z0-9_-]{20,}$') {
    Show-Message "Это не похоже на токен Telegram-бота.`n`nОн должен выглядеть так:`n123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw" "Ошибка" "Error"
    exit 1
  }

  $saved = $token | & $npx wrangler secret put TELEGRAM_BOT_TOKEN 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw "Не удалось загрузить секрет в Cloudflare:`n$saved"
  }

  $headers = @{ "X-Admin-Secret" = $secret }
  $response = Invoke-RestMethod -Method Post `
    -Uri "$workerUrl/admin/setup" `
    -Headers $headers `
    -ContentType "application/json" `
    -Body "{}" `
    -TimeoutSec 60

  if (-not $response.ok) {
    throw "Воркер не смог настроить Telegram: $($response.error)"
  }

  $botName = $response.bot.username
  $hookUrl = $response.webhook.url
  $pending = $response.webhook.pending_update_count

  Show-Message "Готово!`n`nБот: @$botName`nВебхук: $hookUrl`nОжидает обновлений: $pending`n`nОткройте бота и отправьте голосовое сообщение:`nhttps://t.me/$botName" "Успешно" "Information"
} catch {
  Show-Message "Ошибка:`n$($_.Exception.Message)`n`nПроверьте, что Worker доступен:`n$workerUrl/health" "Ошибка" "Error"
  exit 1
}
