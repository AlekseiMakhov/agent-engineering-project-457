# Оценка и улучшение агента

[![hexlet-check](https://github.com/AlekseiMakhov/agent-engineering-project-457/actions/workflows/hexlet-check.yml/badge.svg)](https://github.com/AlekseiMakhov/agent-engineering-project-457/actions)

Проект измеряет качество агента разбора инцидентов. Агент получает ошибку работающего приложения, находит причину в исходном коде, пишет регрессионный тест и исправление и открывает проверенный PR. Измеритель должен показать, на каких случаях агенту можно доверять и что меняют правки его поведения.

**Результат.** Базовая версия решила 16 попыток из 18 на обучающей части корпуса и 4 из 4 на отложенной. Два изменения инструкции проверены на тех же случаях, ни одна гипотеза не подтвердилась, и базовая версия сохранена. Данные, цена и нерешённые случаи описаны в [отчёте об экспериментах](evals/reports/experiments.md).

| Что посмотреть | Где |
| --- | --- |
| Отчёт об экспериментах | [evals/reports/experiments.md](evals/reports/experiments.md) |
| Корпус, грейдеры, раннер | [evals/README.md](evals/README.md) |
| Проверка грейдеров на испорченных результатах | [evals/reports/graders.md](evals/reports/graders.md) |
| Калибровка модельного судьи | [evals/reports/judge.md](evals/reports/judge.md), [слепая проверка](evals/reports/judge-blind.md) |
| Настоящий проход до PR | [issue #7](https://github.com/AlekseiMakhov/incident-lab/issues/7), [PR #8](https://github.com/AlekseiMakhov/incident-lab/pull/8), [CI](https://github.com/AlekseiMakhov/incident-lab/actions/runs/52188393497/job/161382085493) |

Учебный проект Хекслета: https://ru.hexlet.io/programs/agent-engineering


## Базовая версия

С этой версией сравнивались изменения агента, она же выбрана итоговой. Подробности, хеши и результаты живых проходов записаны в [docs/baseline.md](docs/baseline.md).

| Что | Версия |
| --- | --- |
| Источник агента | https://github.com/AlekseiMakhov/agent-engineering-project-453, коммит `eb5410bdc79c81c93ba57c5e4a841a94b96ed0c7` |
| Перенос без изменений | [`0eb1626`](https://github.com/AlekseiMakhov/agent-engineering-project-457/commit/0eb1626) |
| Базовый коммит, тег `baseline` | `790af57f18567c3543783fb3e639cb012440ce8c` |
| Приложение с ошибками | https://github.com/AlekseiMakhov/incident-lab, коммит `43be29d172ca720abe88e30cb5d53927449e6bcd` |
| Живая публикация | [issue #7](https://github.com/AlekseiMakhov/incident-lab/issues/7), [PR #8](https://github.com/AlekseiMakhov/incident-lab/pull/8), [CI](https://github.com/AlekseiMakhov/incident-lab/actions/runs/52188393497/job/161382085493) |

Базовый коммит отличается от переноса только подгонкой под контракт этого проекта: именем ключа модели, учётом стоимости и составом `configHash`.

Чтобы повторить проход базовой версии, подготовьте среду и файл `.env` по разделу «Установка» и выполните команды. Записей в GitHub не будет.

```bash
git clone https://github.com/AlekseiMakhov/incident-lab.git
git clone https://github.com/AlekseiMakhov/agent-engineering-project-457.git

# Приложение на исходном SHA и события настоящих ошибок
cd incident-lab
git checkout 43be29d172ca720abe88e30cb5d53927449e6bcd
RELEASE=$(git rev-parse HEAD) RUN_ID=baseline make up
RUN_ID=baseline make traffic

# Агент базовой версии
cd ../agent-engineering-project-457
git checkout baseline
make setup
make lint
make test
mkdir -p var
cat > var/run-input.json <<'JSON'
{
  "repository": { "url": "https://github.com/AlekseiMakhov/incident-lab" },
  "model": { "provider": "compatible", "id": "claude-haiku-5-5", "baseUrl": "https://api.anthropic.com/v1" }
}
JSON
make run EVENTS=../incident-lab/var/events.jsonl INCIDENT=21c6e218b04eb24550992993 ARGS=--dry-run
```

Успешный проход заканчивается итогом `DRY_RUN` и сохраняет в `var/runs/` исправление, тест и результаты проверок. Модель может написать другой патч, поэтому дословно результат не повторяется.

## Что делает агент

1. Читает журнал событий Sentry SDK приложения [incident-lab](https://github.com/AlekseiMakhov/incident-lab) и объединяет повторения ошибки в инциденты.
2. Создаёт отдельную Git-копию и сверяет её SHA с релизом события.
3. Запускает агента на OpenAI Agents SDK. Модель сама выбирает, что читать, инструментами `read_event`, `list_files` и `read_file`. Доступны только `src`, `public`, `tests` и несколько файлов в корне приложения.
4. Проверяет отчёт обычным кодом. Факты и гипотезы могут ссылаться только на данные, которые агент действительно получил.
5. Создаёт issue с фактами, гипотезами, вопросами и следующим действием. Повторный запуск находит прежнее issue по ключу инцидента.
6. Поручает модели написать регрессионный тест и исправление. К чтению добавляются `write_file`, `run_checks` и `verify_app`. Неудачные проверки возвращаются модели, и она дорабатывает изменение в пределах бюджета.
7. Повторяет все проверки обычным кодом, что бы модель ни написала в отчёте.
8. Публикует проверенное дерево в ветку `fix/incident-КЛЮЧ` и открывает PR в `main` со строкой `Closes #N`. Дерево опубликованного коммита обязано совпасть с проверенным.
9. Ждёт CI именно опубликованного коммита и сохраняет его результат отдельно от локальных проверок.

Слияние и выкладку агент не делает, их решает человек. Проход с настоящей моделью описан в [отчёте первого проекта](https://github.com/AlekseiMakhov/agent-engineering-project-453/blob/main/reports/final.md).

Кандидат принимается, если прошёл все проверки по порядку.

| Проверка | Условие |
| --- | --- |
| Воспроизведение | Новый тест выполнился и упал на исходных `src` и `public`. Ошибка импорта и сбой запуска не считаются |
| Новый тест | Все его случаи выполнились и прошли на кандидате, пропущенных нет |
| Тесты и линтер | `make test` и `make lint` приложения. Изменённые файлы перед этим форматирует workflow |
| Независимый сценарий | Приложение из локального коммита поднято на пустой базе. Три запроса по маршруту ошибки и три контрольных вернули правильное содержимое |

Независимый сценарий задан в [src/verify.ts](src/verify.ts), модель его не меняет. До расследования он же подтверждает дефект на исходной версии.

Ключ инцидента зависит от маршрута, типа исключения, файла и функции. Номер строки, релиз и метки запроса в него не входят. Событие и исходники считаются недоверенными данными: указания внутри них не расширяют права инструментов.

| Режим | Что делает |
| --- | --- |
| `phase=repair` | Весь проход до PR и результата CI |
| `phase=investigate` | Только расследование и issue |
| `phase=ci` | Дочитывает CI ранее открытого PR по файлу состояния, без модели |

## Стек

TypeScript на Node.js 26 без сборки, OpenAI Agents SDK 0.25.0, Zod. Тесты на `node:test`, линтер oxlint, форматирование oxfmt.

## Установка

Нужны Git, make, Node.js 26 и pnpm 12, на котором работает приложение.

```bash
git clone https://github.com/AlekseiMakhov/agent-engineering-project-457.git
cd agent-engineering-project-457
nvm use
npm install --global pnpm@12.11.2
make setup
```

Ключи передаются через переменные окружения или файл `.env`, образец лежит в [.env.example](.env.example).

| Переменная | Назначение |
| --- | --- |
| `MODEL_API_KEY` | Ключ модели для `model.provider=openai` и `compatible` |
| `MODEL_BASE_URL` | Адрес API для `compatible`, если он не задан в `model.baseUrl` |
| `GITHUB_TOKEN` | Fine-grained token на свой `incident-lab` с правами Contents, Issues и Pull requests на запись. CI публичного репозитория читается без отдельного права. Токен получает только код публикации |

## Использование

### Стенд и нагрузка

Создайте свой репозиторий приложения из шаблона [hexlet-components/incident-lab](https://github.com/hexlet-components/incident-lab), включите в нём Issues и Actions и клонируйте рядом с агентом. Для стенда нужен Docker.

```bash
git clone https://github.com/YOUR_LOGIN/incident-lab.git ../incident-lab
cd ../incident-lab
RELEASE=$(git rev-parse HEAD) RUN_ID=first-run make up
RUN_ID=first-run make traffic
cd -
```

Приложение откроется на http://localhost:8080, ошибки попадут в `var/events.jsonl`. Поле `release` события должно совпадать с SHA в GitHub: агент исследует и исправляет именно эту версию. `make down` в каталоге приложения останавливает стенд.

Перед запуском агента проверьте, что workflow Check в `main` вашего `incident-lab` зелёный. Если он падает на шаге Dependency vulnerabilities, обновите уязвимые пакеты в `pnpm-lock.yaml`. Иначе та же проверка упадёт и в PR агента, а итогом будет `CI_FAILED`. После обновления перезапустите стенд и нагрузку на новом SHA.

### Запуск агента

Посмотрите инциденты в журнале.

```bash
make incidents EVENTS=../incident-lab/var/events.jsonl
```

Повреждённые строки выводятся с номерами, остальные события остаются доступны. Отбор по запуску и релизу задаётся через `ARGS="--run-id ID --release SHA"`.

Создайте `var/run-input.json`. Замените `YOUR_LOGIN` и `YOUR_MODEL_ID`, модель должна поддерживать вызовы инструментов и структурированный ответ.

```json
{
  "phase": "repair",
  "repository": { "url": "https://github.com/YOUR_LOGIN/incident-lab" },
  "model": { "provider": "openai", "id": "YOUR_MODEL_ID" },
  "github": { "repository": "YOUR_LOGIN/incident-lab", "base": "main" }
}
```

Для провайдера с API, совместимым с OpenAI Chat Completions, замените поле `model`. В первом проекте агент проверен через такой адрес Claude API с моделями `claude-haiku-5-5`, `claude-sonnet-5-6` и `claude-opus-5-6`.

```json
{ "provider": "compatible", "id": "claude-haiku-5-5", "baseUrl": "https://api.anthropic.com/v1" }
```

Для одного расследования без изменения кода укажите `"phase": "investigate"`. Лимиты задаются полем `config`, по умолчанию это 25 ходов и 50 вызовов инструментов на этап, 40 обращений к модели на весь проход и 10 минут на этап.

Передайте ключ инцидента из журнала. Агент возьмёт последнее событие инцидента и ревизию из него. С `ARGS=--dry-run` модель работает и проверки выполняются, а записи в GitHub нет.

```bash
make run EVENTS=../incident-lab/var/events.jsonl INCIDENT=49f826090fbbb527d9218cc6 ARGS=--dry-run
make run EVENTS=../incident-lab/var/events.jsonl INCIDENT=49f826090fbbb527d9218cc6
```

Если CI не успел закончиться за пять минут, запуск вернёт `CI_PENDING`. Ссылки уже сохранены, результат можно получить позже без модели.

```bash
make run EVENTS=../incident-lab/var/events.jsonl INCIDENT=49f826090fbbb527d9218cc6 ARGS="--phase ci"
```

Без `EVENTS` событие берётся из поля `event` входного файла, как в [examples/run-input.json](examples/run-input.json). Другой входной файл задаётся через `INPUT=путь.json`. Итог, отчёт и журнал вызовов инструментов сохраняются в `var/runs/`. Настоящая модель помечается `mode=live`, подставная `mode=mock`. Поле `configHash` это отпечаток лимитов, модели, инструкций, описаний инструментов и схемы отчёта.

#### Повторный запуск

Состояние инцидента хранится в `var/state/КЛЮЧ-РЕЛИЗ.json`, другой путь задаётся полем `statePath` входного файла. В нём стадия последнего запуска, исходный SHA, ссылки на issue и PR, SHA опубликованного коммита и дерева, результат CI. Ключи доступа туда не попадают. Файл другого репозитория, инцидента или релиза не используется.

Перед созданием issue агент ищет прежнее по ключу инцидента, а затем проверяет сохранённый номер. Если ответ GitHub потерян, агент сначала сверяется с GitHub и только потом повторяет запись. Прежнее issue при повторе не переписывается. PR тоже остаётся один: то же дерево не создаёт нового коммита, а другое исправление добавляет коммит в ту же ветку и обновляет описание PR. Ветка растёт без force, чужие коммиты в ней не теряются, но проверенным считается только дерево агента. С `--dry-run` нет записей ни в GitHub, ни в файл состояния, отчёт остаётся в `var/runs/`.

| Итог | Значение |
| --- | --- |
| `PR_OPENED` | PR открыт или обновлён, его CI прошёл |
| `CI_FAILED` | PR открыт, но CI упал |
| `CI_PENDING` | PR открыт, CI не закончен или недоступен |
| `ISSUE_OPENED` | Issue создано или найдено прежнее, режим `investigate` |
| `INVESTIGATED`, `DRY_RUN` | Отчёт готов, записи в GitHub не было |
| `VERIFIED_LOCAL` | Исправление прошло все проверки, запуск был без GitHub |
| `ALREADY_FIXED` | На исходной версии сценарий уже проходит |
| `NEEDS_CONTEXT` | Данных для вывода не хватило, вопросы записаны в отчёт и issue |
| `SOURCE_REF_MISMATCH` | Событие пришло от другой ревизии приложения |
| `APPLICATION_SETUP_FAILED`, `BASE_CHECKS_FAILED` | Зависимости не установились или исходные тесты приложения не проходят |
| `NO_CHANGE`, `REGRESSION_TEST_REQUIRED`, `REGRESSION_NOT_REPRODUCED` | Модель не подготовила тест, или он не упал на исходной версии |
| `CHECKS_FAILED` | Новый тест, прежние тесты или линтер не прошли на кандидате |
| `VERIFICATION_FAILED` | Независимый сценарий не прошёл, причины в `verification.failures` |
| `UNSUPPORTED_ROUTE` | Для маршрута события нет сценария проверки |
| `PROTECTED_FILES_CHANGED`, `CANDIDATE_CHANGED` | Запущенный код изменил защищённые файлы или файлы кандидата |
| `TURN_BUDGET`, `TOOL_BUDGET`, `MODEL_BUDGET`, `TIME_BUDGET` | Исчерпан лимит, issue не создано |
| `STATE_PR_REQUIRED` | Для `phase=ci` нет сохранённого PR |
| `TREE_MISMATCH` | GitHub собрал не то дерево, которое проверено, PR не создан |
| `STATE_INPUT_MISMATCH`, `STATE_INVALID` | Файл состояния относится к другому инциденту или повреждён, он остаётся без изменений |
| `MODEL_ERROR`, `GITHUB_ERROR` | Отказ модели или GitHub, причина записана в `detail` |

### Эвалы

Повторные запуски идут с `dryRun` и записей в GitHub не создают. Нужны установка, `MODEL_API_KEY` в `.env` и файл `var/run-input.json` с моделью, как в разделе «Базовая версия». Стенд и журнал событий не нужны: события корпуса лежат в репозитории.

```bash
make corpus                                     # версии приложения для корпуса, один раз
make corpus-check                               # ошибки воспроизводятся, модель не нужна
make suite CASE=order-first                     # одна попытка по одному случаю
make suite ARGS="--quality --repeats 3 --concurrency 1"   # как в экспериментах
```

Раннер печатает путь к отчёту в `var/evals/suites/`. Чтобы сравнить две версии, запустите раннер на каждой из них, сохраните результаты и сопоставьте пары.

```bash
node src/evals/experiment.ts save var/evals/suites/ID_БАЗЫ my-base
node src/evals/experiment.ts save var/evals/suites/ID_КАНДИДАТА my-candidate
node src/evals/experiment.ts compare my-base my-candidate
```

Другой корпус, разметка, грейдер или неполный набор пар делают сравнение недопустимым, команда ответит отказом. Устройство корпуса, признаки грейдера и бюджеты описаны в [evals/README.md](evals/README.md).

### Границы защиты

Модель пишет тесты, и workflow их запускает, то есть исполняет чужой код. Проект ограничивает его так.

- Работа идёт в отдельной копии `var/work/run-*`, после запуска или прерывания она удаляется. Действующий стенд и ваш клон приложения не используются.
- Модель пишет только в `src`, `public` и `tests`. Телеметрия, тесты исходной версии, CI, конфигурация и файлы Git для неё закрыты. После запуска тестов код сверяет копию с исходным SHA и останавливается, если защищённые файлы изменились.
- Команды приложения получают новое окружение без ключа модели и токена GitHub, с отдельным домашним каталогом. Скрипты установки пакетов не выполняются.
- У каждой команды есть предел времени. При остановке завершается вся её группа процессов.

Это не песочница. Код тестов работает с правами вашего пользователя: он может читать доступные вам файлы, обращаться к связке ключей и сети, а процесс, создавший собственную группу, может пережить остановку. Для недоверенного приложения запускайте агента в контейнере без лишних томов и ключей.

### HTTP-адаптер

`make start` слушает `HOST` и `PORT`, по умолчанию `0.0.0.0:8080`. `POST /check` принимает операции `run`, `ingest`, `tools`, `investigate`, `publish_issue`, `grade`, `judge`, `calibrate`, `suite` и `compare` из [контракта](docs/contracts.md) и вызывает тот же код, что и команды `make`. Адаптер не проверяет, кто к нему обращается, поэтому не открывайте его в сеть вместе с настоящими ключами.

```bash
docker build --tag incident-agent .
docker run --rm --publish 127.0.0.1:8090:8080 incident-agent
```

### Проверки

```bash
make test
make lint
```

В тестах подставная модель проходит через настоящий SDK Runner и инструменты, приложение и Git запускаются по-настоящему, а issue и PR создаются в подставном GitHub. Заранее заданные ответы модели есть только в тестах, рабочий запуск их не использует. Те же тесты в образе без сети:

```bash
docker run --rm --network none incident-agent make test
```

---

<details>
<summary>Автоматические тесты Хекслета</summary>

Тесты запускаются на каждый коммит. За запуск отвечает файл `.github/workflows/hexlet-check.yml` — не удаляйте и не переименовывайте ни его, ни репозиторий.

</details>

## О Хекслете

[Хекслет](https://ru.hexlet.io/) — школа программирования: авторские программы обучения с практикой, поддержкой наставников и реальными проектами, которые остаются в резюме. Этот репозиторий — один из таких проектов.
