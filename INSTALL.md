# Установка DSH-Safety — улучшение сессии, резервные копии и зашифрованный vault

Пакет: `dsh-safety` · версия `3.3.0` · совместимость с DSH `^0.4.0-rc.1`. Для DSH 0.4 требуется Node.js 24.22.3+ (или 26.13.1+).

## Требования

- Windows 10/11 (DPAPI, PowerShell, Rust-ядро) и Git for Windows; Node.js 24.22.3+.
- Для GitHub-синхронизации — Git Credential Manager с доступом к вашим репозиториям.
- Приватные репозитории для резервов создаются отдельно; публичный плагин не содержит учётных данных.

## 1. Установка из GitHub Release (рекомендуется)

1. Скачайте на странице релизов
   [`dsh-safety-3.3.0.tgz`](https://github.com/alexeybratilov-hub/dsh-safety/releases/latest) и файл
   `SHA256SUMS` из того же релиза.
2. Проверьте целостность архива. В PowerShell:

   ```powershell
   $file = '.\dsh-safety-3.3.0.tgz'
   (Get-FileHash $file -Algorithm SHA256).Hash.ToLower()
   Select-String -Path .\SHA256SUMS -Pattern ([regex]::Escape('dsh-safety-3.3.0.tgz'))
   ```

   Строка в `SHA256SUMS` должна содержать тот же SHA-256 (сравнение без учёта регистра).
   В Linux/macOS: `sha256sum -c SHA256SUMS`.
3. Установите пакет в профиль DSH (обычно `desktop`):

   ```powershell
   dsh plugin --profile desktop add .\dsh-safety-3.3.0.tgz
   ```

   Для другого профиля замените `desktop` на его имя. Если команда `dsh` недоступна в PATH, используйте Plugin Manager в DSH (Plugins → добавить плагин → локальный путь) или `plugin_manager` `action: install_bundle` с абсолютным путём к распакованной папке/архиву.
4. Перезапустите DSH (для клиентских плагинов также обновите страницу). В Plugins или через `plugin_manager list_plugins` убедитесь, что строка плагина активна (`active`).
5. Проверьте работу:
   - `dsh_safety action="status"` показывает статус локального снимка и GitHub-синхронизации; `memory-backup mode="local"` создаёт `.vault` в `memoryVaultDir`.

## 2. Установка из исходников

```powershell
git clone https://github.com/alexeybratilov-hub/dsh-safety.git
cd dsh-safety
dsh plugin --profile desktop add .
```

Для разработки/сборки: npm run check (29 тестов + syntax); Rust-ядро: cargo test --release --manifest-path rust/dsh-safety-core/Cargo.toml.

## 3. Что нужно знать после установки

- После установки в Plugins активна строка `dsh-safety`.
- Полный бэкап вручную: инструмент `dsh_safety` с `action: "backup"`, `mode: "full"` (локальный снимок + приватный GitHub `RezervDSH`).
- Отдельный зашифрованный vault памяти и секретов: `action: "memory-backup"`, `mode: "full"`; recovery key хранится отдельно и никогда не попадает в архив или GitHub.
- Восстановление нового клиента двухэтапное: сначала `bootstrap/Restore-Base.ps1`, затем `dsh_safety action="restore-stage2"` после входа в провайдер. Подробности и параметры путей — в README/CHANGELOG.
- Пути `workspaceRoot`, `memoryVaultDir`, `memoryKeyDir` и владелец GitHub настраиваются в `config.json`/параметрах; проверьте их перед первым запуском.

## 4. Обновление и удаление

- **Обновление из релиза:** скачайте новый `.tgz` и `SHA256SUMS`, проверьте хеш. Если DSH не предлагает обновить пакет сам, удалите старую версию и установите новую:

  ```powershell
  dsh plugin --profile desktop remove dsh-safety
  dsh plugin --profile desktop add .\dsh-safety-3.3.0.tgz
  ```

  Пользовательские данные плагина при этом обычно сохраняются (см. раздел «Безопасность и данные»).
- **Обновление из git:** `git pull` в каталоге плагина, затем `dsh plugin --profile desktop add .` или перезагрузка профиля.
- **Удаление:** `dsh plugin --profile desktop remove dsh-safety`; при необходимости удалите данные плагина вручную (см. ниже).

## 5. Безопасность и данные

- Секреты и credentials в основном резерве хранятся только в DPAPI-зашифрованном виде; vault памяти шифруется AES-256-GCM со scrypt, ключ не входит в архив и GitHub.
- Репозитории резервов должны быть приватными; не публикуйте `.dsh`, ключи, каталог `DSH-Safety` и содержимое резервов.
- Плагин выполняет бэкап по явному запросу (полный — вручную; scoped — после ретроспективы); scoped-режим не следит за посторонними файлами.

## 6. Проверка и разработка

- `dsh_safety action="status"` показывает статус локального снимка и GitHub-синхронизации; `memory-backup mode="local"` создаёт `.vault` в `memoryVaultDir`.
- npm run check (29 тестов + syntax); Rust-ядро: cargo test --release --manifest-path rust/dsh-safety-core/Cargo.toml.

## Лицензия

MIT. См. файл [LICENSE](LICENSE) в репозитории.
