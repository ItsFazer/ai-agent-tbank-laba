# Шлюз, память и инструменты агента

Ветка участника 2 содержит LiteLLM Proxy, хранилище истории, долговременную память и инструменты. Воркер по умолчанию запускает демонстрационный обработчик участника 3. Ядро участника 1 подключается по контракту ниже.

## Запуск шлюза из PowerShell

1. Скопируйте `.env.example` в `.env`, если локального файла ещё нет. Задайте `LITELLM_MASTER_KEY` (случайный ключ с префиксом `sk-`), `LITELLM_UPSTREAM_API_KEY` (ключ провайдера команды) и отдельный `GATEWAY_COSTS_TOKEN`. Укажите `GATEWAY_COSTS_DOCKER_URL=http://task-costs:4001/costs`. Для CLI на хосте вместо Docker укажите `GATEWAY_COSTS_URL=http://127.0.0.1:4001/costs`.
2. По умолчанию шлюз использует модели OpenAI из `.env.example`. Для другого OpenAI-совместимого сервиса поменяйте `LITELLM_UPSTREAM_API_BASE`, `LITELLM_UPSTREAM_CHAT_MODEL` и `LITELLM_UPSTREAM_EMBEDDING_MODEL`. Для других типов провайдеров адаптируйте `litellm.yaml`. Приложение обращается к именам `chat` и `embeddings`. Шлюз хранит данные учёта в схеме `litellm` базы PostgreSQL. Если пароль базы нуждается в URL-кодировании, задайте полный `LITELLM_DATABASE_URL`.
3. Поднимите базу, воркер, шлюз и сервис расходов.

   ```powershell
   docker compose --profile gateway up --build -d worker litellm task-costs
   docker compose --profile gateway logs --tail 30 litellm
   ```

4. После запуска LiteLLM создайте виртуальный ключ воркера. Пример ниже разрешает две модели и задаёт бюджет в один доллар на 30 дней. Подставьте согласованный бюджет при необходимости.

   ```powershell
   $secure = Read-Host 'LITELLM_MASTER_KEY' -AsSecureString
   $master = [System.Net.NetworkCredential]::new('', $secure).Password
   $virtual = Invoke-RestMethod -Uri 'http://127.0.0.1:4000/key/generate' -Method Post `
     -Headers @{ Authorization = "Bearer $master" } -ContentType 'application/json' `
     -Body '{"models":["chat","embeddings"],"max_budget":1,"budget_duration":"30d"}'
   $virtual.key
   Remove-Variable secure,master,virtual
   ```

   Сохраните выданный ключ в `LITELLM_API_KEY` в `.env`. Повторите команду запуска из шага 3, чтобы воркер получил ключ. Мастер-ключ нужен для управления шлюзом. Храните реальные ключи только локально или в хранилище секретов команды.

5. Проверьте два запроса чата с нативным вызовом инструмента, эмбеддинг и расходы по UUID. Эти команды используют настроенного провайдера и расходуют бюджет виртуального ключа.

   ```powershell
   $task = docker compose exec -T worker node src/cli.js create 'Проверка шлюза' --conversation participant2 --json | ConvertFrom-Json
   docker compose exec -T worker node src/check-gateway.js $task.id
   docker compose exec -T worker node src/cli.js costs $task.id --json
   ```

   В выводе должны появиться запрос `demo_check`, ответ после инструмента, размер вектора и строка расходов в USD. В LiteLLM UI на `http://127.0.0.1:4000/ui` можно сверить токены и стоимость вызовов. Сервис расходов суммирует значения заголовка `x-litellm-response-cost` по UUID задачи и хранит десятичную сумму в PostgreSQL. Для моделей с пользовательской маршрутизацией задайте цены в LiteLLM и проверьте наличие заголовка на обоих маршрутах. Отсутствие цены хранится как неизвестное значение.

## Подключение к ядру

Создайте общий пул через `openAgentDatabase()` из `src/agent-storage.js`. Создайте `createParticipant2({ db })` из `src/participant-2.js` один раз на воркер и закройте пул при завершении процесса. Для каждой задачи вызовите `await participant2.forTask(task, { signal, runModel, files })`. `task` передаётся существующим воркером и содержит `id`, `owner_id` и `conversation_id`. В `finally` вызовите `await services.close()`.

| Свойство | Как использовать |
| --- | --- |
| `services.chat(body)` | Вызов чата OpenAI-совместимого формата. Передавайте `messages` и нативные `tools`. Для сокращения истории используйте этот же метод. `runModel` из воркера обеспечивает трассировку, сигнал отмены и ID вызова. |
| `services.history.load({ limit, beforeId })` | Получить записи в хронологическом порядке, с `message` и `id`. Для предыдущей страницы передайте `id` первой полученной записи. |
| `services.history.append([{ key, message }])` | Записать блок OpenAI-совместимых сообщений одним запросом. Для повтора одной задачи используйте стабильные ключи, например `input`, `assistant:0` и `tool:<id>`. Дождитесь записи перед завершением задачи. |
| `services.history.saveState(state)` и `loadState()` | Хранить состояние беседы, например резюме после сокращения истории и ID границы резюме. Ядро решает, когда сокращать историю и какие записи дальше включать в запрос. |
| `services.memories.put({ key, text, source, sourceAt, expiresAt })` | Сохранить или обновить факт. Стабильный `key`, например `report-format`, связывает версии одного факта. Старый источник не перезаписывает новый. `sourceAt` по умолчанию равен текущему моменту. `expiresAt` необязателен. |
| `services.memories.search(query, { limit, minScore })` | Найти несколько фактов владельца по смыслу. По умолчанию возвращает до трёх результатов с оценкой от 0.65. Подберите порог на своих примерах. |
| `services.memories.remove(key)` | Удалить факт владельца. |
| `services.tools` | Зарегистрировать у ядра `name`, `description` и `inputSchema` каждого инструмента. После валидации вызвать `tool.run(args, context)` через `runTool((context) => tool.run(args, context))` воркера. Результат имеет форму `{ ok: true, result }` или `{ ok: false, error: { code, message } }`. |
| `services.toolErrors` | Показать ошибки подключения к MCP в диагностике. Доступные серверы продолжают работать. |

Храните долговременно явно сообщённые предпочтения, устойчивые факты и решения по проекту. Используйте `expiresAt` для временных сведений. Результаты инструментов, пароли и токены не следует переносить в долговременную память. Поиск вычисляет косинусную близость в Node.js по нормализованным векторам владельца. Реализация рассчитана на объём учебного проекта. После смены модели или размерности задайте новую `LITELLM_EMBEDDING_VERSION` и заново сохраните нужные факты.

Для файлов и shell откройте одну `withSandboxWorkspace(async ({ execute, files }) => { … }, { signal })` из `src/sandbox.js` на всю задачу. Передайте `files` в `forTask`, а `execute` используйте для shell. Инструменты `file_read`, `file_write`, `directory_list` и `directory_tree` тогда будут видеть одну `/workspace`. Дерево возвращает относительные пути с типами объектов и поддерживает глубину 1–5. Текущий запуск этой песочницы предполагает воркер или её исполнитель на хосте с Docker CLI, как в существующей реализации.

## GitHub, календарь и маркетплейсы

- `GITHUB_MCP_TOKEN` включает официальный GitHub MCP в режиме чтения репозиториев, issues и PR. Другие MCP-серверы описываются в `MCP_SERVERS_JSON`. Для HTTP используйте `{"server":{"url":"https://…/mcp","tokenEnv":"MY_MCP_TOKEN"}}`, для локального процесса `{"server":{"command":"node","args":["path/to/server.js"],"env":["MY_MCP_TOKEN"]}}`. Секреты берутся из окружения процесса, запускающего клиент. Имена инструментов получают префикс сервера.
- `calendar_list_upcoming` использует существующие переменные `GOOGLE_CALENDAR_CLIENT_ID`, `GOOGLE_CALENDAR_CLIENT_SECRET` и `GOOGLE_CALENDAR_REFRESH_TOKEN`. Верните пользователю время, название события и при необходимости следующую страницу через `pageToken`.
- `normalizeMarketplaceOffers(offers, { currency, maxPrice, availableOnly })` из `src/marketplace-offers.js` принимает предложения с полями `source`, `title`, `price`, `currency`, `url` и необязательными `offerId` и `available`. Согласуйте эти поля с источниками участника 3. Функция фильтрует предложения и удаляет повторы внутри одного источника по ID предложения или очищенной ссылке.

## Проверки

Для тестов на хосте нужны Node.js с npm, запущенный Docker и PostgreSQL из Compose.

```powershell
docker compose up -d --wait postgres
npm.cmd ci
npm.cmd run migrate
npm.cmd run test:participant2
npm.cmd run test:sandbox
```

Тест памяти сохраняет факт о CSV, обновляет его на XLSX, открывает новое соединение с базой и проверяет поиск перефразированного запроса. Дополнительно он проверяет изоляцию владельцев, просроченные факты и пустой результат на посторонний запрос. Тесты шлюза и MCP используют локальные ответы. Тесты песочницы проверяют работу shell и файлов с общей рабочей областью.
