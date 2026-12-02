# flowdini-cli

Автономный рантайм исполнения ролей flowdini. Сам читает SPEC, сам вызывает
LLM-провайдеров через их API, сам держит MCP-клиент к `vv-db-mcp`, сам пишет
журнал. **Без Hermes / Codex / Claude Code** — внешних агентов нет.

`flowdini-engine` — детерминированная библиотека (планирование, валидация,
снапшоты). `flowdini-cli` — исполнитель поверх неё.

## Установка и запуск

```bash
npm install
npm run build

flowdini run <taskDir> \
  --spec-conf fd.spec.yaml \
  --provider-conf fd.provider.yaml \
  --model-conf fd.model.yaml \
  --role-conf fd.role.yaml \
  --mcp-conf fd.mcp.yaml \
  --max-steps 8 \
  --dry-run
```

`flowdini` без аргументов показывает версию и полный список флагов (exit 0).

## Манифест проекта (`flowdini.yaml`)

`flowdini.yaml` — «рут» проекта: лежит в корне (как `package.json`) и указывает
пути к конфигам + опц. `task-dir` (корень задач) и `vault-dir`; относительные пути —
от каталога манифеста. CLI ищет его от cwd и от `<taskDir>` вверх по дереву; без
манифеста — дефолты `./fd.*.yaml` в cwd. Флаг CLI перебивает манифест.

```yaml
spec-conf: flowdini/fd.spec.yaml         # обязателен
provider-conf: flowdini/fd.provider.yaml # обязателен
model-conf: flowdini/fd.model.yaml       # обязателен
role-conf: flowdini/fd.role.yaml         # обязателен
mcp-conf: flowdini/fd.mcp.yaml           # обязателен
task-dir: tasks                          # опц. — корень задач (имя задачи в `run` резолвится сюда)
vault-dir: flowdini/knowledge            # опц. — корень vault (дефолт taskDir)
```

Имя соединения БД (`connection`) в манифесте НЕ задаётся — оно в `fd.mcp.yaml`;
любой иной ключ манифеста — ошибка на старте (fail-closed). При наличии
манифеста запуск без флагов: `flowdini run <taskDir>`; если `<taskDir>` не
является путём и в манифесте задан `task-dir`, значение трактуется как имя задачи
внутри `<корень>/<task>` (полный путь тоже работает).

Флаги:

- `--spec-conf <path>` — SPEC-конфиг (оси цикла + `budget`/`context` по ролям); по умолчанию из манифеста, иначе `fd.spec.yaml` в cwd.
- `--provider-conf <path>` — вендоры LLM (реквизиты доступа); по умолчанию из манифеста, иначе `fd.provider.yaml` в cwd.
- `--model-conf <path>` — каталог моделей (наше имя → вендор); по умолчанию из манифеста, иначе `fd.model.yaml` в cwd.
- `--role-conf <path>` — роли → модели + права MCP (`mcp.<алиас>.allow`); по умолчанию из манифеста, иначе `fd.role.yaml` в cwd.
- `--mcp-conf <path>` — каталог встроенных MCP-серверов (`mcp.<алиас>.config-dir` + `connection`); по умолчанию из манифеста, иначе `fd.mcp.yaml` в cwd.
- `--vault-dir <path>` — корень vault для `context`/`fd-vault`; по умолчанию из манифеста (`vault-dir`), иначе `<taskDir>`.
- `--max-steps <n>` — лимит шагов за запуск (целое ≥ 1); по умолчанию 20. Проверяется до подъёма MCP.
- `--dry-run` — не писать в журнал; печатать раздел в stdout. Пропускается только
  `execute_sql` (БД не меняется), остальные MCP-инструменты вызываются реально.

Ключи провайдеров лежат прямо в `fd.provider.yaml` (`api-key`). Файл с ключами
в git не коммитить.

## Конфиги

`fd.spec.yaml` — SPEC-конфиг (см. канон `flowdini-engine/README.md`):
оси цикла (`review-limit`/`fix-mode`/`fix-reference`) и лимиты/контекст по ролям
(`budget`, `context`). Модель роли и инструменты — в отдельных файлах ниже.

`fd.role.yaml` — роли → модель (наше имя из `fd.model.yaml`) + права на инструменты
встроенных MCP-серверов (`mcp.<алиас>.allow`). `INSTANCE` наследует `FUNC`
(`AI.CODER.JUNIOR` без своей записи берёт `model`/`mcp` от `AI.CODER`); массив
`allow` при наследовании заменяется целиком:

```yaml
role:
  AI.ANALYST:
    model: deepseek-v4-pro
    mcp:
      database:
        allow: [get_definition, describe_table, list_tables, list_views, list_routines]
  AI.CODER:
    model: deepseek-v4-pro
    mcp:
      database:
        allow: [execute_sql, get_definition, describe_table, list_tables, list_views, list_routines]
  AI.CODER.JUNIOR:
    model: deepseek-v4-pro
  AI.REVIEWER:
    model: deepseek-v4-pro
    mcp:
      database:
        allow: [get_definition, describe_table, list_tables, list_views, list_routines]
```

`fd.mcp.yaml` — каталог встроенных MCP-серверов: алиас (фиксированное встроенное
имя, сейчас один — `database` = `vv-db-mcp`) → `config-dir` (путь к конфигу сервера
`.connect.json`: абсолютный или относительный к каталогу этого файла) +
`connection` (имя соединения внутри этого конфига — передаётся инструментам как
аргумент `connection`). Файл коммитится; креды живут в gitignore-енном
`.connect.json`, поэтому machine-specific путей в коммите нет:

```yaml
mcp:
  database:
    config-dir: ../.connect.json
    connection: mssql
```

`fd.provider.yaml` — вендоры (реквизиты доступа):

```yaml
provider:
  deepseek:
    base-url: https://api.deepseek.com/v1
    api-key: sk-...
  routerai:
    base-url: https://routerai.ru/api/v1
    api-key: ...
```

`fd.model.yaml` — каталог моделей (наше имя → вендор + имя у вендора):

```yaml
model:
  deepseek-v4-pro:
    vendor: deepseek
  claude-sonnet:
    vendor: routerai
    vendor-model: ~anthropic/claude-sonnet-latest
```

Модель роли — наше имя из `fd.model.yaml` (см. `fd.role.yaml`); `vendor-model`
(если задан) — имя, под которым модель известна вендору. Модель без
существующего вендора — ошибка при загрузке; незакреплённая модель — стоп
прогона. Права роли на инструменты MCP задаёт `fd.role.yaml: mcp.<алиас>.allow`
(наследование `INSTANCE`→`FUNC`); `execute_sql` без ограничений, поэтому граница
«что роли можно менять» держится промптом роли, а не техническим фильтром.

## Цикл исполнения

`nextStep` → `roleBrief` → агент-роль (LLM + инструменты MCP) → раздел журнала →
`taskCheck` → снапшот (после `CODE`/`FIX`). Останавливается, когда:

- `nextStep` вернул `null` (DONE или нет открытых дуг);
- следующая дуга адресована `HUMAN.*` — рантайм не исполняет людей, ждёт их
  вручную (в т.ч. гибридный гейт `## Q` к `HUMAN.CODER`);
- сбой (ошибка SPEC, роли, сверки плана, снапшота, недоступный инструмент MCP) —
  exit-код 1;
- исчерпан `--max-steps` при открытых дугах — exit-код 0 с подсказкой «запусти снова».

Запуск продолжает журнал: можно гонять многократно, каждый раз исполняется
очередной AI-шаг до первого `HUMAN.*` или DONE. Полного детерминированного
повтора нет — каждый шаг делает новый LLM-вызов; но штатное продолжение
стартует от уже записанного журнала (`taskCheck` проверяет его до агента).

## Аварии, снапшоты, база знаний

- **CRASH**: при детерминированном сбое (`taskCheck` на выходе роли, исключение
  раннера) в журнал пишется `# CRASH n` — терминальный маркер, ход не даётся,
  DONE не ставится. Тело — подсказка + ошибки в тильда-fence, при `taskCheck` —
  сырой ответ модели. Новый `# ISSUE` его не снимает — прогон останавливается
  (`isCrashed`) при любом сохранившемся `# CRASH`; переоткрытие — вручную удалить
  маркер `# CRASH` из журнала и перезапустить.
- **Снапшоты**: после `CODE`/`FIX` рантайм пишет снимок всех объектов в
  `snapshots/<iteration>/`; первый — `snapshots/baseline/` (итерационный снимок
  «до всех изменений», снимается при первом входе кодера после сверки плана).
  Снимок фиксируется (манифест) только при полном наборе; при неполном — ошибка
  в `result.errors` и стоп, базовый манифест не пишется, чтобы следующий запуск
  доснял его по-новому.
- **`knowledge-candidates.md`**: кандидаты в базу знаний (объектные описания +
  резюме) — отдельный файл в `<taskDir>`, не индексируется `taskCheck` (как
  `issue-draft.md`/`issue-dom.md`), то есть не участвует в дугах журнала.

## Инструменты БД (MCP)

`vv-db-mcp` — встроенный npm-пакет (зависимость `flowdini-cli`), поднимается как
stdio-подпроцесс из `node_modules`. Алиас `database` в `fd.mcp.yaml` резолвится
встроенным реестром `BUILTIN_MCP`; `config-dir` — путь к конфигу сервера
`.connect.json` (абсолютный или относительный к каталогу `fd.mcp.yaml`),
`connection` — имя соединения из этого конфига (аргумент инструментов БД).
Роли получают инструменты по `fd.role.yaml: mcp.database.allow`; роль, ссылающаяся
на сервер, которого нет в `fd.mcp.yaml`, падает на старте (fail-closed). Кодер —
`execute_sql` / `get_definition`, аналитик/ревьюер — read-only
(`get_definition` / `describe_*`).

Лог вызовов MCP не ведём (решение владельца, 2026-11-22): аудит — журнал таска
+ снапшоты.

## Модули

- `config.ts` — конфиги: вендоры, каталог моделей, роли→модель+права, MCP (каталог серверов) + манифест `flowdini.yaml` (`parseManifest`/`loadManifest`/`findManifest`).
- `llm.ts` — OpenAI-совместимый клиент (`chat/completions`, fetch).
- `agent.ts` — tool-calling цикл роли.
- `mcp.ts` — MCP-клиент к `vv-db-mcp` (stdio).
- `driver.ts` — цикл исполнения.
- `cli.ts` — точка входа.
