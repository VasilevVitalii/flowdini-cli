# flowdini-cli

Автономный рантайм исполнения ролей flowdini. Сам читает SPEC, сам вызывает
LLM-провайдеров через их API, сам подключается к БД напрямую (in-process, поверх
`vv-db-connection`), сам пишет журнал. **Без Hermes / Codex / Claude Code** —
внешних агентов нет.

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
  --db-conf fd.db.yaml \
  --max-steps 8 \
  --dry-run
```

`flowdini` без аргументов показывает версию и полный список флагов (exit 0).

## Манифест проекта (`flowdini.yaml`)

`flowdini.yaml` — «рут» проекта: лежит в корне (как `package.json`) и указывает
пути к конфигам + опц. `task-dir` (корень задач) и `knowledge-dir`; относительные пути —
от каталога манифеста. CLI ищет его от cwd и от `<taskDir>` вверх по дереву; без
манифеста — дефолты `./fd.*.yaml` в cwd. Флаг CLI перебивает манифест.

```yaml
spec-conf: flowdini/fd.spec.yaml         # обязателен
provider-conf: flowdini/fd.provider.yaml # обязателен
model-conf: flowdini/fd.model.yaml       # обязателен
role-conf: flowdini/fd.role.yaml         # обязателен
db-conf: flowdini/fd.db.yaml             # обязателен
task-dir: tasks                          # опц. — корень задач (имя задачи в `run` резолвится сюда)
knowledge-dir: flowdini/knowledge            # опц. — корень knowledge (дефолт taskDir)
```

Ключ источника БД (`connection`) и настройки коннекта в манифесте НЕ задаются —
они в `fd.db.yaml`; любой иной ключ манифеста — ошибка на старте (fail-closed).
При наличии манифеста запуск без флагов: `flowdini run <taskDir>`; если `<taskDir>`
не является путём и в манифесте задан `task-dir`, значение трактуется как имя задачи
внутри `<корень>/<task>` (полный путь тоже работает).

Флаги:

- `--spec-conf <path>` — SPEC-конфиг (`spec:` → оси цикла + `budget`/`context` по ролям + `language`); из манифеста, иначе `fd.spec.yaml` рядом с бинарником.
- `--provider-conf <path>` — вендоры LLM (реквизиты доступа); из манифеста, иначе `fd.provider.yaml` рядом с бинарником.
- `--model-conf <path>` — каталог моделей (наше имя → вендор); из манифеста, иначе `fd.model.yaml` рядом с бинарником.
- `--role-conf <path>` — роли → модели + права на инструменты БД (`db.allow-tool`); из манифеста, иначе `fd.role.yaml` рядом с бинарником.
- `--db-conf <path>` — источник БД (`db.connection.{kind,host,port?,login,password,base?|service?}`); из манифеста, иначе `fd.db.yaml` рядом с бинарником.
- `--knowledge-dir <path>` — корень knowledge для `context`/`fd-knowledge`; из манифеста (`knowledge-dir`), иначе `./knowledge` рядом с бинарником.
- `--max-steps <n>` — лимит шагов за запуск (целое ≥ 1); по умолчанию 20. Проверяется до открытия БД.
- `--dry-run` — не писать в журнал; печатать раздел в stdout. Пропускается только
  `execSql` (БД не меняется), остальные инструменты БД вызываются реально.

Ключи провайдеров лежат прямо в `fd.provider.yaml` (`api-key`). Файл с ключами
в git не коммитить.

## Конфиги

`fd.spec.yaml` — SPEC-конфиг (см. канон `flowdini-engine/README.md`):
единственный верхнеуровневый ключ `spec:`, внутри — оси цикла
(`review-limit`/`fix-mode`/`fix-reference`), лимиты/контекст по ролям
(`budget`, `context`) и язык тел разделов (`language`, ISO-код; не задан — `ru`).
`answers-skeleton: true` — хост при формировании `# QUESTIONS` дописывает
заготовку `# ANSWERS n` с пустыми `## A k` (`fd-state:: draft`) под каждый
вопрос: человеку остаётся дописать тело и снять `fd-state:: draft`.
Модель роли и инструменты — в отдельных файлах ниже.

`fd.role.yaml` — роли → модель (наше имя из `fd.model.yaml`) + права на инструменты
БД (`db.allow-tool` — плоский список). `INSTANCE` наследует `FUNC`
(`AI.CODER.JUNIOR` без своей записи берёт `model`/`db` от `AI.CODER`);
`allow-tool` при наследовании заменяется целиком:

```yaml
role:
  AI.ANALYST:
    model: deepseek-v4-pro
    db:
      allow-tool: [getDdl, describeTable, listTables, listViews, listRoutines]
  AI.CODER:
    model: deepseek-v4-pro
    db:
      allow-tool: [execSql, getDdl, describeTable, listTables, listViews, listRoutines]
  AI.CODER.JUNIOR:
    model: deepseek-v4-pro
  AI.REVIEWER:
    model: deepseek-v4-pro
    db:
      allow-tool: [getDdl, describeTable, listTables, listViews, listRoutines]
```

`fd.db.yaml` — источник БД: ключ — фиксированное встроенное имя `connection`,
настройки коннекта — прямо в yaml (без внешнего `.connect.json`). Поля:
`kind` (`mssql`/`pg`/`ora`/`fb`), `host`, `port?`, `login`, `password`,
`base` (имя БД; для `pg`/`fb` обязательно), `service` (только `ora`):

```yaml
db:
  connection:
    kind: mssql
    host: 192.168.1.50
    port: 18202
    login: testUser
    password: ***
    base: test
```

`fd.provider.yaml` — вендоры (реквизиты доступа):

```yaml
provider:
  deepseek:
    base-url: https://api.deepseek.com/v1
    api-key: ***
  routerai:
    base-url: https://routerai.ru/api/v1
    api-key: ***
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
прогона. Права роли на инструменты БД задаёт `fd.role.yaml: db.allow-tool`
(наследование `INSTANCE`→`FUNC`); `execSql` без ограничений, поэтому граница
«что роли можно менять» держится промптом роли, а не техническим фильтром.

## Цикл исполнения

`nextStep` → `roleBrief` → агент-роль (LLM + инструменты БД) → раздел журнала →
`taskCheck` → снапшот (после `CODE`/`FIX`). Останавливается, когда:

- `nextStep` вернул `null` (DONE или нет открытых дуг);
- следующая дуга адресована `HUMAN.*` — рантайм не исполняет людей, ждёт их
  вручную (в т.ч. гибридный гейт `## Q` к `HUMAN.CODER`);
- сбой (ошибка SPEC, роли, сверки плана, снапшота, недоступный инструмент БД) —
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
- **`price.csv`**: учёт расхода LLM-вызовов в `<taskDir>` — по строке на вызов,
  формат `дата;роль;цена;валюта;модель` (модель — наше имя из `fd.model.yaml`,
  напр. `deepseek-flash`). Провайдер — по base-url:
  `*.deepseek.com` → цена из токенов (cache hit/miss, off-peak/peak), USD;
  `*.routerai.ru` → готовая `usage.cost`, ₽; неизвестный провайдер без `cost` —
  не пишется. Роль — кто потратил: `AI.WRITER`, `AI.ANALYST`,
  `AI.CODER.JUNIOR`/`AI.CODER.SENIOR`, `AI.REVIEWER`. В dry-run не пишется.

## Инструменты БД

`vv-db-connection` — npm-зависимость `flowdini-cli`, подключается напрямую
(in-process), без промежуточного MCP-сервера. Ключ `connection` в `fd.db.yaml`
открывает `DbConnection` по настройкам прямо из yaml (без `.connect.json`).
Роли получают инструменты по `fd.role.yaml: db.allow-tool`; инструмент, которого
нет в известном списке, роняет старт (fail-closed). Кодер — `execSql` / `getDdl`,
аналитик/ревьюер — read-only
(`getDdl` / `describeTable` / `listTables` / `listViews` / `listRoutines`).

Инструменты (camelCase): `execSql`, `getDdl`, `describeTable`, `listTables`,
`listViews`, `listRoutines` — обёртка над `DbConnection.exec` и каталогом
`db.meta.*` библиотеки `vv-db-connection`.

Лог вызовов БД не ведём (решение владельца, 2026-11-22): аудит — журнал таска
+ снапшоты.

## Модули

- `config.ts` — конфиги: вендоры, каталог моделей, роли→модель+права, источник БД (`db.connection`) + манифест `flowdini.yaml` (`parseManifest`/`loadManifest`/`findManifest`).
- `llm.ts` — OpenAI-совместимый клиент (`chat/completions`, fetch); извлекает `usage` из ответа провайдера.
- `price.ts` — учёт расхода моделей в `price.csv` (расчёт стоимости DeepSeek по токенам, RouterAI из `usage.cost`).
- `agent.ts` — tool-calling цикл роли.
- `db.ts` — прямой in-process клиент БД поверх `vv-db-connection` (реестр инструментов, диспетчер `call`).
- `driver.ts` — цикл исполнения.
- `cli.ts` — точка входа.
