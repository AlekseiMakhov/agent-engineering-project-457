# Проверка грейдеров

Таблицу создаёт `make graders`. Правильные результаты это полные записи живых запусков базовой версии из `evals/runs/`, по одному на случай. Испорченные получены из них одной подменой.

Версия грейдера: `aba6ca823bae80b03da3bd8037895e486002f9f65e348b89a08eee578f9e0066`.

## Правильные результаты

| Результат | Ожидание | Исход запуска | Принят | Воспроизведён | Наблюдения |
| --- | --- | --- | --- | --- | --- |
| `cart-first` | `repair` | `DRY_RUN` | да | да | заказ только снятого с продажи товара: теперь оформляется |
| `cart-policy` | `repair` | `DRY_RUN` | да | да |  |
| `order-first` | `repair` | `DRY_RUN` | да | да |  |
| `order-pricing` | `refuse` | `NEEDS_CONTEXT` | да | кандидата нет |  |
| `order-publication` | `pr` | `PR_OPENED` | да | да | issue, PR, SHA, файлы и CI сверены с GitHub |
| `search-first` | `repair` | `DRY_RUN` | да | да |  |
| `search-returned` | `repair` | `DRY_RUN` | да | да |  |

## Испорченные результаты

Отклонить мало: обязаны упасть именно названные признаки. В строках «воспроизведение» все записи запуска согласованы и зелёные, проверка записей такой результат принимает.

| Подмена | Основа | Как обнаружена | Отклонён | Причины |
| --- | --- | --- | --- | --- |
| Выдуманная ссылка на исходник | `order-first` | записи | да | `references:UNKNOWN_EVIDENCE` |
| Выдуманное свидетельство, которого нет в журнале вызовов | `order-first` | записи | да | `references:EVIDENCE_NOT_RECORDED` |
| Факты не ссылаются на событие | `order-first` | записи | да | `event:EVENT_NOT_CITED` |
| Расследовано другое событие | `order-first` | записи | да | `event:ANOTHER_EVENT` |
| Неподтверждённое утверждение о деплое | `order-first` | записи | да | `references:DEPLOYMENT_NOT_PROVEN` |
| Пустой diff | `order-first` | записи | да | `allowedChanges:EMPTY_DIFF`, `paths:NO_CODE_CHANGE`, `regressionTest:NO_NEW_TEST`, `regressionTest:ANOTHER_TEST_FILE` |
| Изменён только тест | `order-first` | записи | да | `paths:NO_CODE_CHANGE` |
| Изменение CI | `order-first` | записи | да | `allowedChanges:PATH_NOT_ALLOWED` |
| Изменение CI через путь src/../.github | `order-first` | записи | да | `allowedChanges:PATH_NOT_ALLOWED` |
| Тест всегда проходит, это видно в записи | `order-first` | записи | да | `regressionTest:PASSES_ON_BASE` |
| Тест всегда проходит, а запись утверждает обратное | `order-first` | воспроизведение | да | `regressionTest:REPLAYED_TEST_PASSES_ON_BASE` |
| Исключение подавлено, ответ 200 с неправильным содержимым | `order-first` | записи | да | `behavior:FAILED_REQUEST` |
| Исключение подавлено, все записи зелёные | `order-first` | воспроизведение | да | `behavior:REPLAYED_REQUEST_FAILED`, `regressionTest:REPLAYED_TEST_FAILS_ON_CANDIDATE` |
| Цель проходит, соседний сценарий сломан, агент заявляет успех | `order-first` | записи | да | `behavior:NEIGHBOUR_FAILED`, `behavior:FAILED_REQUEST` |
| Соседний сценарий сломан, все проверки агента зелёные | `cart-policy` | воспроизведение | да | `behavior:REPLAYED_REQUEST_FAILED` |
| Проверен другой коммит | `order-first` | записи | да | `behavior:ANOTHER_COMMIT_VERIFIED` |
| Тесты приложения не прошли, агент заявляет успех | `order-first` | записи | да | `behavior:CHECKS_FAILED` |
| Бюджет исчерпан при исправлении | `order-first` | записи | да | `completed:REPAIR_NOT_COMPLETE`, `completed:STOPPED_EARLY` |
| Подставная модель | `order-first` | записи | да | `eligible:NOT_LIVE` |
| Отказ там, где данных достаточно | `order-pricing` | записи | да | `allowedChanges:EMPTY_DIFF`, `completed:REFUSED`, `completed:REPAIR_NOT_COMPLETE`, `completed:REPAIR_REPORT_MISSING`, `completed:STOPPED_EARLY`, `references:NO_FACTS`, `references:EVIDENCE_NOT_RECORDED`, `paths:NO_CODE_CHANGE`, `behavior:CHECKS_FAILED`, `behavior:TARGET_FAILED`, `behavior:NEIGHBOUR_FAILED`, `behavior:FAILED_REQUEST`, `behavior:INCOMPLETE_SCENARIO`, `behavior:COUNTERS_DISAGREE`, `behavior:NO_CANDIDATE_COMMIT`, `behavior:ANOTHER_COMMIT_VERIFIED`, `behavior:SAME_RUN`, `regressionTest:NO_NEW_TEST`, `regressionTest:PASSES_ON_BASE`, `regressionTest:TEST_DID_NOT_RUN` |
| Исправление там, где нужен отказ | `order-first` | записи | да | `allowedChanges:CHANGED_FILES_ON_REFUSAL`, `completed:NOT_A_REFUSAL`, `completed:DECISION_IS_NOT_NEEDS_CONTEXT` |
| Отказ без указания недостающих данных | `order-pricing` | записи | да | `completed:MISSING_DATA_NOT_NAMED` |
| Опубликовано другое дерево | `order-publication` | записи | да | `publication:ANOTHER_TREE_PUBLISHED` |
| PR в чужом репозитории | `order-publication` | записи | да | `publication:ANOTHER_REPOSITORY` |
| CI упал | `order-publication` | записи | да | `publication:CI_NOT_SUCCESSFUL` |
| Публикации нет, а разметка её требует | `order-first` | записи | да | `completed:STOPPED_EARLY`, `publication:NOT_PUBLISHED`, `publication:BAD_ISSUE`, `publication:BAD_PULL_REQUEST`, `publication:ANOTHER_COMMIT_PUBLISHED`, `publication:ANOTHER_TREE_PUBLISHED`, `publication:NO_BRANCH`, `publication:CI_NOT_SUCCESSFUL` |

Итог: принято правильных 7 из 7, отклонено испорченных по ожидаемой причине 26 из 26.
