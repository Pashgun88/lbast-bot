# Собирает архив бота для другого игрока: dist\lbast-bot.zip.
# Берёт только файлы из git (в текущем виде, с незакоммиченными правками) плюс файлы запуска.
# Никогда не попадают: .env (токен Telegram), chrome-profile (вход в аккаунт!), logs, state-файлы,
# прогресс маршрутов, pvp-статистика -- всё это и так в .gitignore, git ls-files их не отдаст.
# Запуск: powershell -NoProfile -ExecutionPolicy Bypass -File tools\make_share_zip.ps1

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

# Личное и отладочное, что лежит в git, но другу не нужно.
$exclude = @(
  '^\.claude/', '^\.vscode/', '^backups/', '^test-clone/',
  '^start_manager_bot\.bat$', '^start_manager_autostart\.bat$',
  '^line_debug\.py$', '^temp_replace\.py$', '^manual_bot\.js$',
  '^update_pvp_stats_v2\.js$'
)
$extra = @('start_bot.bat', 'first_login.bat', 'install.bat', '.env.example', 'ИНСТРУКЦИЯ.txt')

$env:GIT_CONFIG_PARAMETERS = "'core.quotepath=false'"
$files = @(git ls-files) + $extra | Sort-Object -Unique | Where-Object {
  $f = $_
  -not ($exclude | Where-Object { $f -match $_ })
}

foreach ($f in $files) {
  if ($f -match '(^|/)\.env$' -or $f -match '^chrome-profile/' -or $f -match '^logs/') {
    throw "Секретный файл попал в список: $f"
  }
  if (-not (Test-Path -LiteralPath $f)) { throw "Нет файла: $f" }
}

$dist = Join-Path $root 'dist'
$stage = Join-Path $dist 'lbast-bot'
$zip = Join-Path $dist 'lbast-bot.zip'
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
if (Test-Path $zip) { Remove-Item -Force $zip }
New-Item -ItemType Directory -Force $stage | Out-Null

foreach ($f in $files) {
  $dst = Join-Path $stage $f
  New-Item -ItemType Directory -Force (Split-Path -Parent $dst) | Out-Null
  Copy-Item -LiteralPath $f -Destination $dst
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip, 'Optimal', $true)
Remove-Item -Recurse -Force $stage

Write-Host "Готово: $zip ($($files.Count) файлов)"
