# Telegram bot setup for tg-voice-digest.
# Run setup-telegram.cmd (double-click) or:
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-telegram.ps1
#
# The bot token is read locally with a hidden prompt and uploaded to Cloudflare
# as a secret. It is not written to disk.

$ErrorActionPreference = "Stop"

$nodeDir = "C:\Users\user\AppData\Local\Temp\opencode\node\node-v26.13.1-win-x64"
$npx = "npx"
if (Test-Path (Join-Path $nodeDir "node.exe")) {
  $env:PATH = "$nodeDir;$env:PATH"
  $npx = Join-Path $nodeDir "npx.cmd"
}

Set-Location $PSScriptRoot

$workerUrl = "https://tg-voice-digest.darkgold200.workers.dev"
$secretFile = Join-Path $PSScriptRoot ".webhook-secret"

Write-Host "=== Telegram bot setup ===" -ForegroundColor Cyan
Write-Host ""

if (-not (Test-Path $secretFile)) {
  Write-Host "ERROR: .webhook-secret not found." -ForegroundColor Red
  Write-Host "Run the Cloudflare deployment steps first." -ForegroundColor Red
  exit 1
}
$secret = (Get-Content $secretFile -Raw).Trim()

Write-Host "1. Open @BotFather in Telegram"
Write-Host "2. Send /newbot (or /token for an existing bot)"
Write-Host "3. Copy the token"
Write-Host ""

$secure = Read-Host "Paste bot token (input is hidden)" -AsSecureString
$token = [System.Net.NetworkCredential]::new("", $secure).Password

if ([string]::IsNullOrWhiteSpace($token)) {
  Write-Host "ERROR: empty token." -ForegroundColor Red
  exit 1
}
if ($token -notmatch '^\d{6,}:[A-Za-z0-9_-]{20,}$') {
  Write-Host "ERROR: this does not look like a Telegram bot token." -ForegroundColor Red
  exit 1
}

Write-Host ""
Write-Host "Checking token..." -ForegroundColor Yellow
try {
  $me = Invoke-RestMethod -Uri "https://api.telegram.org/bot$token/getMe" -TimeoutSec 30
  if (-not $me.ok) { throw "getMe returned ok=false" }
  Write-Host "Bot: @$($me.result.username) ($($me.result.first_name))" -ForegroundColor Green
} catch {
  Write-Host "ERROR: token check failed: $($_.Exception.Message)" -ForegroundColor Red
  exit 1
}

Write-Host ""
Write-Host "Uploading TELEGRAM_BOT_TOKEN to Cloudflare..." -ForegroundColor Yellow
$token | & $npx wrangler secret put TELEGRAM_BOT_TOKEN
if ($LASTEXITCODE -ne 0) {
  Write-Host "ERROR: wrangler secret put failed." -ForegroundColor Red
  exit 1
}

Write-Host ""
Write-Host "Setting webhook..." -ForegroundColor Yellow
$body = @{
  url                  = "$workerUrl/webhook"
  secret_token         = $secret
  allowed_updates      = @("message")
  drop_pending_updates = $true
} | ConvertTo-Json

try {
  $result = Invoke-RestMethod -Method Post `
    -Uri "https://api.telegram.org/bot$token/setWebhook" `
    -ContentType "application/json" `
    -Body $body `
    -TimeoutSec 30
  if (-not $result.ok) { throw "setWebhook returned ok=false: $($result.description)" }
  Write-Host "Webhook set: $workerUrl/webhook" -ForegroundColor Green
} catch {
  Write-Host "ERROR: setWebhook failed: $($_.Exception.Message)" -ForegroundColor Red
  exit 1
}

Write-Host ""
Write-Host "Checking webhook..." -ForegroundColor Yellow
try {
  $info = Invoke-RestMethod -Uri "https://api.telegram.org/bot$token/getWebhookInfo" -TimeoutSec 30
  $info.result | ConvertTo-Json -Depth 4
} catch {
  Write-Host "WARNING: could not read webhook info: $($_.Exception.Message)" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "Done! Open your bot and send a voice message." -ForegroundColor Green
Write-Host "Bot link: https://t.me/$($me.result.username)"
