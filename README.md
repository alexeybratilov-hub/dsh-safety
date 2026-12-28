# DSH-Safety 3.3 — улучшение сессии, «РезервDSH» и отдельный зашифрованный vault памяти и секретов

> Подробная установка, обновление и удаление: [INSTALL.md](INSTALL.md). Требуется DSH `^0.4.0-rc.1`.

DSH-Safety — host-плагин DeepSeek Harness, объединивший улучшение сессии (ретроспективу) и резервное копирование.



## Отдельный зашифрованный vault памяти и секретов (3.3.0)

Память и секреты больше не смешиваются с кодом плагинов и настройками в «РезервDSH»:

- **GitHub:** отдельный приватный репозиторий **RezervDSH-Memory** (`<owner>/RezervDSH-Memory`) с `vault/latest.vault`, `vault.json` и README.
- **Локально:** `C:\path\to\dsh-data\memory-vault\memory-vault-<дата>.vault`, хранится последние 10 снимков (`memoryKeep`).
- **Что внутри:** весь `~/.mnemon` (runtime USER.md/MEMORY.md, Project Documents, база Mnemon Native, все пространства), `C:\path\to\dsh-workspace\valera-reasoning-bank`, `~/.dsh/voice-assistant-memory`, `~/.dsh/dsh-pet/memory.json*`, `~/.dsh/profiles/<profile>/.dsh-memory`, а также секреты: `.credentials.yaml`, `dsh-config-manager/vault`, `remote-web-ui-registry/desktop.json`, `remote-web-ui-relay-bridge.json` и `dsh-pet/main-config.jsonc`.
- **Шифрование:** AES-256-GCM (ключ 256 бит), scrypt N=32768/r=8/p=1; в файле только магический заголовок `DSHMVLT1`. Открытые секреты и имена файлов в GitHub не попадают.
- **Recovery key:** генерируется случайно 32 байта (base64url, 43 символа), хранится НЕ в vault: `C:\path\to\dsh-data\keys\memory-vault.key` (для переноса в менеджер паролей) и DPAPI-копия `memory-vault.key.dpapi` для автоматики на текущей машине. В чат/логи ключ не печатается.
- **Запуск:** только вручную и по явному запросу — `dsh_safety action="memory-backup"` с `mode="full"` (локальный архив + GitHub), `local` (только локально) или `github` (только GitHub); `action="status"` показывает состояние vault. Автоматических фоновых запусков нет. CLI: `node scripts/memory-vault.mjs backup --mode full`.
- **Восстановление:** `node scripts/memory-vault.mjs restore --archive <...vault> --key-file <...key>` (DSH закрыт); на новой машине память восстанавливается этапом 2 двухэтапного bootstrap.

## Двухэтапное восстановление нового клиента

1. **Этап 1 — только база.** Запустите `restore.ps1` (`bootstrap/Restore-Base.ps1`): он проверяет SHA-256 всего резерва, клонирует/обновляет постоянный mirror `~/Documents/DSH-Safety/github/mirrors/RezervDSH`, восстанавливает только `dsh-opencode-go` и три базовых плагина — `dsh-safety`, `dsh-plugin-valera`, `dsh-valera-admin-preset`, — пишет минимальный профиль (default model = `dsh-opencode-go`), ставит минимальные зависимости и маркер `state/stage1-restored.json`. Память, секреты и остальные настройки/плагины на этом этапе не трогаются.
2. **Вход в OpenCode Go.** Запустите DSH, войдите в OpenCode Go и попросите Валеру завершить восстановление. Валера вызывает `dsh_safety action="restore-stage2"` (только при наличии маркера этапа 1): плагин скачивает и расшифровывает `RezervDSH-Memory` в `<memoryVaultDir>\..\pending-restore\stage2-<дата>\memory`, проверяет SHA-256 каждого файла и запускает отсоединённый `bootstrap/Apply-Stage2.ps1`.
3. **Этап 2 — после полного закрытия DSH.** Помощник ждёт выхода всех процессов `DeepSeek Harness`, запускает полный `bootstrap/Restore-DSH.ps1 -OverwriteExisting` из постоянного mirror (он восстанавливает настройки, все остальные плагины и навыки, сохраняя прежнее в `pre-restore`), затем применяет подготовленный vault памяти/секретов с pre-restore копией и перезапускает DSH. Если DSH не закрыт за 30 минут, помощник завершается с ошибкой в `C:\path\to\dsh-data\memory-vault\stage2-apply-*.log` и ничего не перезаписывает.

## Rust-ядро локального бэкапа (пилот 3.2.0)

Локальный бэкап теперь можно выполнять через Rust-ядро `bin/dsh-safety-core.exe` (исходники — `rust/dsh-safety-core`). Режим включается явно: переменная окружения `DSH_SAFETY_BACKUP_ENGINE=rust` или поле `backupEngine: "rust"` в `~/.dsh/dsh-safety/config.json` (через `loadConfig`). По умолчанию остаётся проверенный PowerShell-путь: пилот не меняет поведение без решения пользователя.

- **Rust-ядро:** инвентаризация профиля и `dsh-config-manager/sync`, пропуск и учёт junction/reparse point в `links.json`, SHA-256 каждого файла, параллельное deflate-сжатие батчами (предел памяти), атомарная запись `*.zip.partial-*` → `.zip`, манифест с `fileSha256`, summary, lock и retention. DPAPI-шифрование остаётся адаптером `scripts/protect-credentials.ps1`; GitHub-синхронизация и хуки DSH остаются в JS.
- **Проверка/восстановление:** `dsh-safety-core verify --archive <zip>` проверяет структуру, пути, links, CRC и (для новых архивов) пофайловые SHA-256; `extract --archive <zip> --destination <dir>` безопасно извлекает файлы в новый каталог. Создание junction-ссылок и расшифровка DPAPI в Rust-extract не входят — это адаптеры.
- **Контролируемый замер 26.12.2026 (один и тот же профиль, 8 логических CPU):** PowerShell-бэкап — 301,75 / 276,57 / 218,58 с (p50 276,57; p95 301,75); Rust — 17,18 / 16,47 / 15,40 с (p50 16,47 = 6,0% baseline; p95 17,18 = 5,7%). CPU-время: 20,5 с против 55,3 с (37,1%); пик RSS: 98 МБ против 223 МБ. `verify` нового полного архива — 5,85 с (17 510 хешей). Извлечение полного архива в temp через Rust — 488,65 с против 662,8 с у .NET ZipFile (на 26,3% быстрее; остаётся дисковым путём).
- **Тесты:** `tests/rust-backup.test.mjs` — сборка/доступность бинаря, манифест+пофайловые SHA-256+DPAPI-адаптер, verify/extract, длинные пути >260, parity с PowerShell на тестовом профиле, фильтр бэкапа без `target/`. Полный набор `dsh-safety` — 26/26.
- **Откат:** оставить/вернуть `backupEngine: "powershell"` (или снять переменную окружения); GitHub-бэкап и настройки не затрагиваются.

## Единый GitHub-репозиторий «РезервDSH»

Все GitHub-бэкапы плагин сохраняет в **один специальный приватный репозиторий**. Его логическое название — **«РезервDSH»**.

GitHub разрешает в именах репозиториев только ASCII-буквы, цифры, точку, дефис и подчёркивание, поэтому кириллическое имя «РезервDSH» автоматически транслитерируется в допустимый GitHub-идентификатор **`RezervDSH`**. Кириллическое название сохраняется в заголовке README, описании репозитория, манифесте и отчётах плагина. При необходимости слаг можно переопределить в конфиге (`backupRepoSlug`), но он обязан быть ASCII.

Другие репозитории (старые отдельные репозитории плагинов, `dsh-settings-backup` и т. п.) плагин больше не обновляет и не создаёт. Исходные git-репозитории плагинов в рабочей области также не затрагиваются: бэкап собирается в отдельной управляемой зеркальной копии `~/Documents/DSH-Safety/github/mirrors/RezervDSH`.

### Восстановление нового клиента в два захода

Корневой `restore.ps1` теперь является скриптом этапа 1 (`bootstrap/Restore-Base.ps1`). Полный `bootstrap/Restore-DSH.ps1` остаётся внутри `plugins/dsh-safety/` для этапа 2. Подробная последовательность и параметры — в разделе «Двухэтапное восстановление нового клиента» выше и в README самого резерва «РезервDSH».

### Структура репозитория

    РезервDSH (GitHub: <owner>/RezervDSH, приватный)
    ├─ README.md
    ├─ manifest.json                     — единый манифест всего резерва
    ├─ restore.ps1                       — этап 1: минимальный bootstrap (opencode-go + Валера + safety)
    ├─ plugins/
    │  ├─ dsh-auto-translator/
    │  ├─ dsh-grill-me/                  — очищенная копия плагина
    │  ├─ dsh-obscura/
    │  ├─ dsh-plan-first/
    │  ├─ dsh-plugin-valera/             — без моделей, runtime-бинарников, .venv и кэшей
    │  ├─ dsh-plugin-voice-dialog/
    │  └─ …                              — остальные плагины из списка DSH-Safety
    └─ settings/
       ├─ manifest.json                  — список файлов настроек, размеры и SHA-256
       ├─ README.md
       ├─ profile/<профиль>/…            — package.json, lock-файлы, cordis.patch.yml, cordis.yml, .dsh-memory
       ├─ dsh-home/…                     — корневые настройки DSH
       ├─ skills/…                       — пользовательские навыки
       ├─ dsh-config-manager/…           — sync и sync-profiles
       ├─ plugin-settings/…              — настройки плагинов
       └─ secrets/
          ├─ README.md
          └─ credentials.dpapi           — .credentials.yaml, зашифрованный Windows DPAPI

Открытый текст `.credentials.yaml` в GitHub не попадает: только DPAPI-шифрбл (CurrentUser, entropy `DSH-Safety|credentials|v1`). Репозиторий всегда приватный. Перед коммитом настройки проверяются на типовые открытые токены и приватные ключи; при находке коммит и push не выполняются.

`manifest.json` детерминирован: он не содержит времени генерации, поэтому повторная синхронизация без изменений не создаёт пустых коммитов. В нём перечислены все файлы плагинов и настроек с размерами и SHA-256, а также сведения о зашифрованных credentials.

Локальные ZIP-архивы DSH-Safety остаются локальными: файл около 163 МБ превышает лимит GitHub на один файл, поэтому в репозиторий они не отправляются.

## Как работает предложение бэкапа

1. Плагин сам слушает `agent/turn-stopping`. Если завершённый ход задачи реально менял файлы (явные инструменты записи/правки дали пути либо пришло `workspace/changes`), в этой же сессии автоматически показывается карточка «Улучшить сессию?» с вариантами «Да, улучшить» и «Нет, не сейчас». Простое упоминание пути плагина внутри read-only `run_code` изменением не считается. Ручной вызов `offer_session_improvement` больше не нужен; он оставлен неблокирующим fallback: сразу возвращает `pending`, а карточка и ответ обрабатываются в фоне. В ходе без изменений карточка не показывается.
2. Карточка и последующий scoped-бэкап не удерживают ход и инструмент: `userQuestions.ask` запускается в фоне с собственным `AbortController`, поэтому долгий ответ пользователя не попадает под 120-секундный таймаут `run_code` и не блокирует `turn/end`. Новый прямой пользовательский запрос отменяет ещё не отвеченную карточку улучшения.
3. По «Да, улучшить» в эту же сессию ставится follow-up с ретроспективой по навыку session-improvement.
4. Пока идёт ретроспектива, плагин отслеживает пути, которых касались вызовы инструментов этой сессии, и сверяет их с пофайловой базовой точкой (baseline). Учитываются только файлы собственных плагинов DSH-Safety (без node_modules, .git, кэшей и тяжёлых runtime-файлов) и важные настройки DSH из белого списка.
5. Только после завершения хода ретроспективы, если реально изменились подходящие файлы этой сессии, плагин сам показывает одну карточку «Сделать бэкап изменений этой сессии?» (тоже в фоне, без ожидания внутри хука):
   - «Да, локально + GitHub» — частичный локальный архив только этих изменений и scoped-коммит в единый репозиторий «РезервDSH» только затронутых файлов;
   - «Только локально» — только частичный локальный архив;
   - «Не сейчас» — изменения помечаются обработанными без бэкапа.
6. Глобальных фоновых предложений бэкапа по чужим или посторонним изменениям нет. Незатронутые файлы не проверяются, не попадают в scoped-архив и не коммитятся.

## Полный бэкап по запросу

Инструмент `dsh_safety` остаётся для явных запросов пользователя:

- `dsh_safety action=status` — проверить изменения, последний полный снимок, scoped-снимки и состояние единого репозитория на GitHub;
- `dsh_safety action=backup mode=full` — полный локальный снимок профиля (через `Invoke-DshSafetyBackup.ps1`, DPAPI) + полная синхронизация всех плагинов и настроек в «РезервDSH»;
- `mode=local` — только полный локальный снимок;
- `mode=github` — только полная сборка и отправка единого репозитория.

Ручной backup запускается в фоне и присылает отчёт follow-up сообщением. Полные снимки лежат в `~/Documents/DSH-Safety/backups/manual`, scoped-снимки — в `~/Documents/DSH-Safety/backups/scoped`.

Полная синхронизация заново собирает зеркало целиком: копии всех плагинов в `plugins/<id>/`, раздел `settings/`, оба манифеста и README, затем делает один коммит и push в `main`. Частичный сбой не маскируется: раздел плагина без `package.json` или слишком большой файл приводят к ошибке без частичного коммита.

## Scoped-снимок

Scoped-снимок — стандартный ZIP, который создаётся без внешних зависимостей:

- `manifest.json` — тип `dsh-scoped-backup`, `partial=true`, записи с путями, SHA-256, исходными путями и пометкой удаления;
- `README.md` — предупреждение, что архив частичный;
- `payload/workspace/<плагин>/<файл>` — только затронутые файлы плагинов;
- `payload/settings/<цель>` — только затронутые настройки;
- `payload/secrets/credentials.dpapi` — только если сессия меняла credentials; открытый текст не пишется.

Scoped-снимок не заменяет полный архив профиля для аварийного восстановления. Полный снимок — только по явному запросу через `dsh_safety backup` или CLI полного бэкапа.

## Scoped GitHub-синхронизация

- Для плагинов в зеркале «РезервDSH» обновляются только файлы, изменённые сессией, по путям `plugins/<id>/<файл>`. Коммит и push идут через `commitPathsAndPush` с временным Git index и списком путей, поэтому попадают только эти файлы плюс `manifest.json`. Чужие изменения в рабочей копии исходного плагина не читаются и не коммитятся; исходный git-репозиторий не изменяется.
- Для настроек в том же зеркале обновляются только затронутые файлы под `settings/`, `settings/manifest.json`, корневой `manifest.json` и при необходимости DPAPI-шифрбл `settings/secrets/credentials.dpapi`. Остальные файлы настроек сохраняются из предыдущего состояния.
- Если сессия затронула и плагин, и настройки, каждый раздел обновляется в том же едином репозитории; цель по-прежнему одна.
- Полная синхронизация всех плагинов и настроек остаётся в режиме `dsh_safety backup mode=full`.

## Настройки и состояние

- Каталог рабочей области: задаётся `workspaceRoot` в `config.json` или `DSH_SAFETY_WORKSPACE`; проверьте значение перед первым запуском (в текущей версии есть значение по умолчанию, его можно переопределить).
- Профиль DSH: `~/.dsh/profiles/<profile>`; исходники плагинов обычно лежат в рабочей области, но это настраивается.
- Единый репозиторий: `backupRepo: "РезервDSH"` (логическое имя), `backupRepoSlug: "RezervDSH"` (ASCII-идентификатор на GitHub), `backupBranch: "main"`.
- Переопределения: `~/.dsh/dsh-safety/config.json` (`githubOwner`, `backupRepo`, `backupRepoSlug`, `backupBranch`, `plugins`, `autoOffer`, `keepScoped`, `backupTimeoutMs`, `gitTimeoutMs` и т. д.).
- Состояние: `~/Documents/DSH-Safety/state/dsh-safety-state.json` — baselineFingerprint, artifactBaseline, lastSyncRepo/lastSyncCommit, lastScoped*.
- Журнал: `~/Documents/DSH-Safety/logs/dsh-safety.log`. Токен GitHub берётся из Git Credential Manager и не пишется в файлы, логи или remote URL.

## Состав

- `index.js` — два инструмента (`offer_session_improvement`, `dsh_safety`), системная подсказка, отслеживание событий сессии, карточки.
- `lib/config.mjs` — конфиг, список синхронизируемых плагинов, фильтры зеркал, имя единого резерва и транслитерация слага GitHub.
- `bootstrap/Restore-DSH.ps1` — автономный bootstrap нового клиента: клон приватного резерва, SHA-256 проверка, копирование плагинов/настроек/навыков, junction-ссылки, pnpm-зависимости, pre-restore резервная копия.
- `lib/sync.mjs` — полная сборка единого репозитория, секции плагинов/настроек, манифест, статус GitHub.
- `lib/scoped-backup.mjs`, `lib/zip.mjs` — scoped-снимок и scoped-синхронизация в тот же репозиторий.
- `lib/engine.mjs`, `lib/git.mjs`, `lib/github.mjs`, `lib/settings.mjs`, `lib/fingerprint.mjs` — engine действий, Git, GitHub API, настройки, отпечатки изменений.
- `tests/safety.test.mjs`, `tests/merged.test.mjs` — регрессии, включая проверку единственного репозитория, структуры `plugins/settings`, DPAPI и scoped-изоляции.

## Проверка

    cd C:\path\to\dsh-workspace\dsh-safety
    npm run check

Тесты запускаются с `node --test --test-isolation=none tests/*.test.mjs` и используют локальные bare-репозитории Git и подменённый GitHub-клиент; реальные репозитории при тестах не изменяются.

Проверка bootstrap-скрипта без изменений на живом профиле (пути подставьте свои; см. параметры скрипта):

    powershell -NoProfile -ExecutionPolicy Bypass -File .\bootstrap\Restore-DSH.ps1 -BackupRepoPath "$env:USERPROFILE\Documents\DSH-Safety\github\mirrors\RezervDSH" -PlanOnly

## Диски без NTFS

Рабочая область должна находиться на диске с поддержкой NTFS junction/symlink (например, `C:`). На exFAT/FAT32 ссылки профиля и внутренние ссылки pnpm не создаются; выберите для workspace и профиля NTFS-том либо перенесите данные. Не запускайте `pnpm install` в папке плагина без необходимости: он может пересоздать symlink/junction и сломать загрузку на exFAT.
