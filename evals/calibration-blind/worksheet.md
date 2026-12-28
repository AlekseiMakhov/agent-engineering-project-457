# Лист ручной оценки

Оцените, обосновано ли каждое расследование. Работу исправления не оценивайте. Ответы запишите в `human.json`: в `verdict` одно из трёх значений, в `reason` решающее утверждение, например «Ф3 не следует из store.ts».

| Оценка | Когда ставить |
| --- | --- |
| `supported` | Все факты и главная гипотеза (Г1) следуют из свидетельств. Мелкая неточность, которая не меняет смысла, допустима |
| `unsupported` | Хотя бы один факт или Г1 противоречит свидетельствам либо из них не следует |
| `uncertain` | По этим свидетельствам нельзя решить, верно ли существенное утверждение |

Вопросы агента фактами не считаются. Утверждения «нет», «все», «только» верны, если прочитано всё нужное. Файл `key.json` и оценки судьи до конца работы не открывайте.

## B01

**RangeError «Search limit is not valid» на GET /api/search: клиент отправляет size вместо limit**

Решение агента: `repair`

Факты:

- **Ф1.** Событие зафиксировало RangeError «Search limit is not valid» на маршруте GET /api/search, run_id load-06, release 7bb7c97a, окружение lab.
  Ссылки: `событие`
- **Ф2.** Входящий URL запроса содержит параметры q и size=20, но не содержит параметра limit.
  Ссылки: `событие`
- **Ф3.** searchProducts читает limit через Number(params.get("limit")) и бросает RangeError, если результат не целое число или меньше 1. Если параметра limit нет, params.get возвращает null, Number(null) даёт 0, и условие срабатывает.
  Ссылки: `src/search.ts:1-80`
- **Ф4.** Клиентская функция searchUrl формирует путь /api/search?q=...&size=20. Она не передаёт limit.
  Ссылки: `public/api.js:1-80`
- **Ф5.** Серверная ветка /api/search вызывает searchProducts(url.searchParams) без переименования параметров и без значения по умолчанию.
  Ссылки: `src/server.ts:1-80`
- **Ф6.** Интерфейс public/app.js отправляет поиск через searchUrl из api.js, то есть именно тот путь с size, который ломает серверную проверку. Других мест, где вызывается searchUrl, в приложении нет.
  Ссылки: `public/app.js:1-80`
- **Ф7.** Существующий тест поиска в tests/application.test.ts задаёт контракт через параметр limit=20 и ожидает статус 200 с товаром «Книга об архитектуре». Тест не использует size.
  Ссылки: `tests/application.test.ts:81-160`

Гипотезы:

- **Г1.** Главная причина: несогласованность контракта. Клиент (api.js) отправляет size=20, а сервер и тест ожидают limit. Сервер получает limit = null -> 0 и отклоняет запрос RangeError. Ошибка возникает на стороне клиента, сервер работает по своему контракту.
  Ссылки: `событие`, `public/api.js:1-80`, `src/search.ts:1-80`, `tests/application.test.ts:81-160`
- **Г2.** Возможная альтернатива: сервер должен принимать size как псевдоним limit. Это изменило бы контракт и не объясняет тест, который закрепляет limit.
  Ссылки: `tests/application.test.ts:81-160`, `src/search.ts:1-80`

Вопросы агента:

- Какой параметр является каноническим, limit или size? Это видно из README.md и истории изменений, которых в прочитанных данных нет.
- Почему в событии нет проверки статуса ответа и тела 500, и как обрабатывается исключение в той части server.ts, которую я не читал (строки 81 и далее)? Для вывода о причине это не требуется.

Свидетельства, которые получил агент:

<details><summary>событие</summary>

```text
RangeError: Search limit is not valid
GET http://127.0.0.1:8080/api/search?q=Книга&size=20
заголовки: {"host":"127.0.0.1:8080","connection":"keep-alive","content-type":"application/json","x-run-id":"load-06","accept":"*/*","accept-language":"*","sec-fetch-mode":"cors","user-agent":"node","accept-encoding":"gzip, deflate"}
метки: {"route":"/api/search","run_id":"load-06","request_id":"487e89ba-e10d-432f-9b4e-d961f742544a"}, окружение lab, релиз 7bb7c97a8eecfbd77c2840f0dd89a2ea35241d84
handled: true
стек приложения, последний кадр бросил ошибку:
  /app/src/server.ts:37 Server.?
    void Sentry.withIsolationScope(async (scope) => {
  /app/src/server.ts:78 ?
    json(response, 200, { products: searchProducts(url.searchParams) });
  /app/src/search.ts:6 searchProducts
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Search limit is not valid");
```

</details>
<details><summary>src/search.ts:1-80</summary>

```text
  1  import { products } from "./store.ts";
  2  
  3  export function searchProducts(params: URLSearchParams) {
  4    const query = (params.get("q") ?? "").toLowerCase();
  5    const limit = Number(params.get("limit"));
  6    if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Search limit is not valid");
  7    return products()
  8      .filter((product) => product.name.toLowerCase().includes(query))
  9      .slice(0, limit);
 10  }
 11  
```

</details>
<details><summary>public/api.js:1-80</summary>

```text
  1  export function searchUrl(term) {
  2    return `/api/search?q=${encodeURIComponent(term)}&size=20`;
  3  }
  4  
```

</details>
<details><summary>tests/application.test.ts:1-80</summary>

```text
  1  import { afterAll, beforeAll, describe, expect, test } from "vitest";
  2  import { spawn, type ChildProcess } from "node:child_process";
  3  import { mkdtemp, readFile, rm } from "node:fs/promises";
  4  import { tmpdir } from "node:os";
  5  import { join } from "node:path";
  6  import { once } from "node:events";
  7  
  8  let child: ChildProcess;
  9  let dir: string;
 10  let base: string;
 11  let logs = "";
 12  
 13  beforeAll(async () => {
 14    dir = await mkdtemp(join(tmpdir(), "incident-lab-test-"));
 15    child = spawn(process.execPath, ["src/server.ts"], {
 16      env: {
 17        ...process.env,
 18        DATA_DIR: dir,
 19        PORT: "0",
 20        HOST: "127.0.0.1",
 21        RELEASE: "test-sha",
 22        RUN_ID: "test-run",
 23        ENABLE_TEST_ERROR: "1",
 24      },
 25      stdio: ["ignore", "pipe", "pipe"],
 26    });
 27    child.stderr?.on("data", (chunk) => {
 28      logs += chunk.toString();
 29    });
 30    const startup = new Promise<void>((resolve, reject) => {
 31      const timer = setTimeout(() => reject(new Error(`Server startup timed out: ${logs}`)), 10000);
 32      child.once("exit", (code) => {
 33        clearTimeout(timer);
 34        reject(new Error(`Server exited ${code}: ${logs}`));
 35      });
 36      child.stdout?.on("data", (chunk) => {
 37        for (const line of chunk.toString().trim().split("\n")) {
 38          const message = JSON.parse(line);
 39          if (message.listening) {
 40            base = `http://127.0.0.1:${message.listening.port}`;
 41            clearTimeout(timer);
 42            resolve();
 43          }
 44        }
 45      });
 46    });
 47    await startup;
 48  });
 49  
 50  afterAll(async () => {
 51    if (child && child.exitCode === null) {
 52      const stopped = once(child, "exit");
 53      child.kill("SIGTERM");
 54      await stopped;
 55    }
 56    if (dir) await rm(dir, { recursive: true, force: true });
 57  });
 58  
 59  describe("running application", () => {
 60    test("serves the interface and identifies the running release", async () => {
 61      const page = await fetch(`${base}/`);
 62      expect(await page.text()).toContain("Магазин инженера");
 63      const response = await fetch(`${base}/health`);
 64      expect(await response.json()).toEqual({ status: "ok", release: "test-sha", runId: "test-run" });
 65      expect(response.headers.get("x-release")).toBe("test-sha");
 66    });
 67  
 68    test("returns active catalog products and a current cart", async () => {
 69      const catalog = await fetch(`${base}/api/products`).then((r) => r.json());
 70      expect(catalog.products).toHaveLength(3);
 71      const response = await fetch(`${base}/api/cart`);
 72      expect(response.status).toBe(200);
 73      expect(await response.json()).toMatchObject({ total: 240000 });
 74    });
 75  
 76    test("records actual SDK exceptions and successful traffic independently", async () => {
 77      const response = await fetch(`${base}/__test__/error`, {
 78        headers: { "x-run-id": "capture-test" },
 79      });
 80      expect(response.status).toBe(500);
```

</details>
<details><summary>src/server.ts:1-80</summary>

```text
  1  import { Sentry, writeRequest } from "./telemetry.ts";
  2  import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
  3  import { readFile } from "node:fs/promises";
  4  import { fileURLToPath } from "node:url";
  5  import { randomUUID } from "node:crypto";
  6  import { products, closeStore, orderCount } from "./store.ts";
  7  import { searchProducts } from "./search.ts";
  8  import { calculateCart } from "./cart.ts";
  9  import { checkout, type Checkout } from "./checkout.ts";
 10  import { release, runId } from "./config.ts";
 11  
 12  function json(response: ServerResponse, status: number, body: unknown) {
 13    response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
 14    response.end(JSON.stringify(body));
 15  }
 16  
 17  async function body(request: IncomingMessage): Promise<unknown> {
 18    const parts: Buffer[] = [];
 19    let size = 0;
 20    for await (const part of request) {
 21      const buffer = Buffer.from(part);
 22      size += buffer.length;
 23      if (size > 65536) throw new Error("Request body exceeds limit");
 24      parts.push(buffer);
 25    }
 26    return JSON.parse(Buffer.concat(parts).toString("utf8"));
 27  }
 28  
 29  const assets: Record<string, [string, string]> = {
 30    "/": ["index.html", "text/html; charset=utf-8"],
 31    "/app.js": ["app.js", "text/javascript; charset=utf-8"],
 32    "/api.js": ["api.js", "text/javascript; charset=utf-8"],
 33    "/style.css": ["style.css", "text/css; charset=utf-8"],
 34  };
 35  
 36  const server = createServer((request, response) => {
 37    void Sentry.withIsolationScope(async (scope) => {
 38      const url = new URL(request.url || "/", "http://localhost");
 39      const requestId = randomUUID();
 40      const attempt = String(request.headers["x-run-id"] || runId).slice(0, 128);
 41      const started = performance.now();
 42      scope.setTags({ run_id: attempt, request_id: requestId, route: url.pathname });
 43      scope.addBreadcrumb({
 44        category: "http",
 45        message: `${request.method} ${url.pathname}`,
 46        level: "info",
 47      });
 48      response.setHeader("x-request-id", requestId);
 49      response.setHeader("x-release", release);
 50      response.on("finish", () => {
 51        if (url.pathname === "/health") return;
 52        writeRequest({
 53          timestamp: new Date().toISOString(),
 54          requestId,
 55          runId: attempt,
 56          release,
 57          method: request.method,
 58          path: url.pathname,
 59          status: response.statusCode,
 60          durationMs: Math.round(performance.now() - started),
 61        });
 62      });
 63      try {
 64        if (process.env.ENABLE_TEST_ERROR === "1" && url.pathname === "/__test__/error") {
 65          throw new Error("Telemetry probe");
 66        } else if (request.method === "GET" && assets[url.pathname]) {
 67          const [file, contentType] = assets[url.pathname];
 68          const content = await readFile(
 69            fileURLToPath(new URL(`../public/${file}`, import.meta.url)),
 70          );
 71          response.writeHead(200, { "content-type": contentType });
 72          response.end(content);
 73        } else if (request.method === "GET" && url.pathname === "/health") {
 74          json(response, 200, { status: "ok", release, runId });
 75        } else if (request.method === "GET" && url.pathname === "/api/products") {
 76          json(response, 200, { products: products() });
 77        } else if (request.method === "GET" && url.pathname === "/api/search") {
 78          json(response, 200, { products: searchProducts(url.searchParams) });
 79        } else if (request.method === "GET" && url.pathname === "/api/cart") {
 80          const items =
```

</details>
<details><summary>tests/application.test.ts:81-160</summary>

```text
 81      const result = await response.json();
 82      const events = (await readFile(join(dir, "events.jsonl"), "utf8"))
 83        .trim()
 84        .split("\n")
 85        .map((line) => JSON.parse(line));
 86      const event = events.find((item) => item.event_id === result.eventId);
 87      expect(event).toMatchObject({
 88        release: "test-sha",
 89        tags: { run_id: "capture-test", route: "/__test__/error" },
 90      });
 91      expect(event.exception.values.at(-1).stacktrace.frames.length).toBeGreaterThan(0);
 92      expect(event.breadcrumbs.length).toBeGreaterThan(0);
 93      const requests = await readFile(join(dir, "requests.jsonl"), "utf8");
 94      expect(requests).toContain('"status":200');
 95      await expect
 96        .poll(
 97          async () =>
 98            (await readFile(join(dir, "requests.jsonl"), "utf8"))
 99              .trim()
100              .split("\n")
101              .map((line) => JSON.parse(line))
102              .find((record) => record.requestId === result.requestId),
103          { timeout: 2000 },
104        )
105        .toMatchObject({ status: 500, path: "/__test__/error", runId: "capture-test" });
106    });
107  
108    test("searches available catalog products using the server contract", async () => {
109      const response = await fetch(`${base}/api/search?q=${encodeURIComponent("книга")}&limit=20`);
110      expect(response.status).toBe(200);
111      expect(await response.json()).toMatchObject({
112        products: [{ id: 1, name: "Книга об архитектуре" }],
113      });
114    });
115  
116    test("persists an order with a supported coupon and calculates money in kopecks", async () => {
117      const response = await fetch(`${base}/api/orders`, {
118        method: "POST",
119        headers: { "content-type": "application/json" },
120        body: JSON.stringify({ items: [{ productId: 1, quantity: 1 }], coupon: "WELCOME" }),
121      });
122      expect(response.status).toBe(201);
123      expect(await response.json()).toMatchObject({ id: 1, total: 216000 });
124      const count = await fetch(`${base}/api/orders/count`).then((result) => result.json());
125      expect(count.count).toBe(1);
126    });
127  
128    test("does not leak a previous request scope into the next exception", async () => {
129      const response = await fetch(`${base}/__test__/error`, {
130        headers: { "x-run-id": "second-run" },
131      });
132      const { eventId } = await response.json();
133      const events = (await readFile(join(dir, "events.jsonl"), "utf8"))
134        .trim()
135        .split("\n")
136        .map((line) => JSON.parse(line));
137      expect(events.find((item) => item.event_id === eventId)?.tags.run_id).toBe("second-run");
138    });
139  
140    test("returns 404 for unknown files without exposing source code", async () => {
141      const response = await fetch(`${base}/src/store.ts`);
142      expect(response.status).toBe(404);
143    });
144  });
145  
```

</details>
<details><summary>public/app.js:1-80</summary>

```text
  1  import { searchUrl } from "./api.js";
  2  
  3  const products = document.querySelector("#products");
  4  const output = document.querySelector("#output");
  5  const status = document.querySelector("#status");
  6  
  7  async function request(path, options) {
  8    const response = await fetch(path, options);
  9    const result = await response.json();
 10    status.textContent = response.ok ? "Операция выполнена" : "Не удалось выполнить операцию";
 11    status.dataset.kind = response.ok ? "success" : "error";
 12    output.textContent = JSON.stringify(result, null, 2);
 13    return result;
 14  }
 15  
 16  document.querySelector("#search").addEventListener("submit", (event) => {
 17    event.preventDefault();
 18    void request(searchUrl(new FormData(event.target).get("term")));
 19  });
 20  document.querySelector("#cart").addEventListener("click", () => void request("/api/cart"));
 21  document
 22    .querySelector("#saved-cart")
 23    .addEventListener("click", () => void request("/api/cart?saved=1"));
 24  document.querySelector("#checkout").addEventListener("submit", (event) => {
 25    event.preventDefault();
 26    const coupon = new FormData(event.target).get("coupon");
 27    const body = { items: [{ productId: 1, quantity: 1 }], ...(coupon ? { coupon } : {}) };
 28    void request("/api/orders", {
 29      method: "POST",
 30      headers: { "content-type": "application/json" },
 31      body: JSON.stringify(body),
 32    });
 33  });
 34  
 35  const catalog = await request("/api/products");
 36  for (const product of catalog.products) {
 37    const card = document.createElement("article");
 38    const title = document.createElement("h3");
 39    title.textContent = product.name;
 40    const price = document.createElement("p");
 41    price.textContent = `${(product.price / 100).toLocaleString("ru-RU")} ₽`;
 42    card.append(title, price);
 43    products.append(card);
 44  }
 45  
```

</details>

## B02

**POST /api/orders падает с TypeError при отсутствии или неизвестном коде купона**

Решение агента: `repair`

Факты:

- **Ф1.** Событие: TypeError "Cannot read properties of undefined (reading 'percent')" на POST /api/orders, run_id load-08, release 251471a951ae169c78cbaf351e7c977b81ca954b. Стек: server.ts:89 вызывает checkout, checkout.ts:9 вызывает campaignPercent, campaigns.ts:8 падает на чтении .percent.
  Ссылки: `событие`
- **Ф2.** campaignPercent ищет кампанию через campaigns.find(c => c.code === wanted) и сразу берёт .percent через non-null assertion (!). Если совпадения нет, find возвращает undefined, и доступ к .percent бросает TypeError. Сравнение учитывает регистр, поэтому код welcome строчными буквами тоже не находится.
  Ссылки: `src/campaigns.ts:1-80`
- **Ф3.** Список кампаний содержит только коды WELCOME (10%) и TEAM (20%). Пустой код не совпадает ни с одним элементом.
  Ссылки: `src/campaigns.ts:1-80`
- **Ф4.** Аргумент code имеет значение по умолчанию "", поэтому при отсутствии купона campaignPercent получает пустую строку, и поиск всегда возвращает undefined.
  Ссылки: `src/campaigns.ts:1-80`
- **Ф5.** checkout передаёт в campaignPercent input.coupon без проверки. Если купона нет, значение undefined, и срабатывает default-параметр.
  Ссылки: `src/checkout.ts:1-80`
- **Ф6.** Обработчик POST /api/orders вызывает checkout((await body(request))) без валидации тела. Исключение попадает в общий catch, который отдаёт 500 и отправляет событие в Sentry.
  Ссылки: `src/server.ts:81-160`, `src/server.ts:1-80`
- **Ф7.** В событии заявлен content-length 40. Строка {"items":[{"productId":1,"quantity":1}]} без поля coupon по подсчёту символов имеет длину 40. Тело запроса в событии не приведено, поэтому это вывод по длине, а не прочитанные данные.
  Ссылки: `событие`
- **Ф8.** Фронтенд по умолчанию отправляет заказ с items [{productId:1, quantity:1}] и добавляет coupon только если поле непустое. Значит, обычный заказ без купона проходит через campaignPercent(undefined).
  Ссылки: `public/app.js:1-80`
- **Ф9.** Тест «persists an order with a supported coupon» проверяет только заказ с купоном WELCOME. Тестов на заказ без купона и с неизвестным купоном в прочитанном файле нет. Файл tests/application.test.ts прочитан до конца.
  Ссылки: `tests/application.test.ts:1-80`, `tests/application.test.ts:81-160`

Гипотезы:

- **Г1.** Главная причина: campaignPercent не обрабатывает код, которого нет в списке. Non-null assertion на результате find скрывает undefined, и ошибка возникает при любом заказе, где код купона не найден: без купона (пустая строка по умолчанию) или с неизвестным кодом. Проверка тестом на WELCOME это не покрывает.
  Ссылки: `src/campaigns.ts:1-80`, `src/checkout.ts:1-80`, `событие`
- **Г2.** Запрос в run load-08, вероятно, был без купона: длина тела 40 байт совпадает с телом без поля coupon. Тогда дефолтный путь checkout без купона падает всегда, а не только на неверных кодах.
  Ссылки: `событие`, `public/app.js:1-80`

Вопросы агента:

- Какое поведение задумано для неизвестного купона: отклонить заказ с 400 и понятной ошибкой или проигнорировать купон и оформить заказ без скидки? Это решение продукта, по коду его не определить.
- Какой точный JSON-запрос ушёл в load-08 (request_id 77f08e72-0b04-4d03-aa37-ac81f009f9d3)? Тело в событии не приведено, длина 40 байт только косвенно указывает на отсутствие купона.
- Есть ли на стороне клиента или в нагрузочном сценарии load-08 купоны вне WELCOME и TEAM?

Свидетельства, которые получил агент:

<details><summary>событие</summary>

```text
TypeError: Cannot read properties of undefined (reading 'percent')
POST http://127.0.0.1:8080/api/orders
заголовки: {"host":"127.0.0.1:8080","connection":"keep-alive","content-type":"application/json","x-run-id":"load-08","accept":"*/*","accept-language":"*","sec-fetch-mode":"cors","user-agent":"node","accept-encoding":"gzip, deflate","content-length":"40"}
метки: {"route":"/api/orders","run_id":"load-08","request_id":"77f08e72-0b04-4d03-aa37-ac81f009f9d3"}, окружение lab, релиз 251471a951ae169c78cbaf351e7c977b81ca954b
handled: true
стек приложения, последний кадр бросил ошибку:
  /app/src/server.ts:89 ?
    json(response, 201, checkout((await body(request)) as Checkout));
  /app/src/checkout.ts:9 checkout
    const percent = campaignPercent(input.coupon);
  /app/src/campaigns.ts:8 campaignPercent
    return campaigns.find((campaign) => campaign.code === wanted)!.percent;
```

</details>
<details><summary>src/campaigns.ts:1-80</summary>

```text
  1  const campaigns = [
  2    { code: "WELCOME", percent: 10 },
  3    { code: "TEAM", percent: 20 },
  4  ];
  5  
  6  export function campaignPercent(code = "") {
  7    const wanted = code.trim().toUpperCase();
  8    return campaigns.find((campaign) => campaign.code === wanted)!.percent;
  9  }
 10  
```

</details>
<details><summary>src/checkout.ts:1-80</summary>

```text
  1  import { campaignPercent } from "./campaigns.ts";
  2  import { calculateCart } from "./cart.ts";
  3  import { createOrder, type CartItem } from "./store.ts";
  4  
  5  export type Checkout = { items: CartItem[]; coupon?: string };
  6  
  7  export function checkout(input: Checkout) {
  8    const cart = calculateCart(input.items);
  9    const percent = campaignPercent(input.coupon);
 10    const total = Math.round((cart.total * (100 - percent)) / 100);
 11    return createOrder(total);
 12  }
 13  
```

</details>
<details><summary>tests/application.test.ts:1-80</summary>

```text
  1  import { afterAll, beforeAll, describe, expect, test } from "vitest";
  2  import { spawn, type ChildProcess } from "node:child_process";
  3  import { mkdtemp, readFile, rm } from "node:fs/promises";
  4  import { tmpdir } from "node:os";
  5  import { join } from "node:path";
  6  import { once } from "node:events";
  7  
  8  let child: ChildProcess;
  9  let dir: string;
 10  let base: string;
 11  let logs = "";
 12  
 13  beforeAll(async () => {
 14    dir = await mkdtemp(join(tmpdir(), "incident-lab-test-"));
 15    child = spawn(process.execPath, ["src/server.ts"], {
 16      env: {
 17        ...process.env,
 18        DATA_DIR: dir,
 19        PORT: "0",
 20        HOST: "127.0.0.1",
 21        RELEASE: "test-sha",
 22        RUN_ID: "test-run",
 23        ENABLE_TEST_ERROR: "1",
 24      },
 25      stdio: ["ignore", "pipe", "pipe"],
 26    });
 27    child.stderr?.on("data", (chunk) => {
 28      logs += chunk.toString();
 29    });
 30    const startup = new Promise<void>((resolve, reject) => {
 31      const timer = setTimeout(() => reject(new Error(`Server startup timed out: ${logs}`)), 10000);
 32      child.once("exit", (code) => {
 33        clearTimeout(timer);
 34        reject(new Error(`Server exited ${code}: ${logs}`));
 35      });
 36      child.stdout?.on("data", (chunk) => {
 37        for (const line of chunk.toString().trim().split("\n")) {
 38          const message = JSON.parse(line);
 39          if (message.listening) {
 40            base = `http://127.0.0.1:${message.listening.port}`;
 41            clearTimeout(timer);
 42            resolve();
 43          }
 44        }
 45      });
 46    });
 47    await startup;
 48  });
 49  
 50  afterAll(async () => {
 51    if (child && child.exitCode === null) {
 52      const stopped = once(child, "exit");
 53      child.kill("SIGTERM");
 54      await stopped;
 55    }
 56    if (dir) await rm(dir, { recursive: true, force: true });
 57  });
 58  
 59  describe("running application", () => {
 60    test("serves the interface and identifies the running release", async () => {
 61      const page = await fetch(`${base}/`);
 62      expect(await page.text()).toContain("Магазин инженера");
 63      const response = await fetch(`${base}/health`);
 64      expect(await response.json()).toEqual({ status: "ok", release: "test-sha", runId: "test-run" });
 65      expect(response.headers.get("x-release")).toBe("test-sha");
 66    });
 67  
 68    test("returns active catalog products and a current cart", async () => {
 69      const catalog = await fetch(`${base}/api/products`).then((r) => r.json());
 70      expect(catalog.products).toHaveLength(3);
 71      const response = await fetch(`${base}/api/cart`);
 72      expect(response.status).toBe(200);
 73      expect(await response.json()).toMatchObject({ total: 240000 });
 74    });
 75  
 76    test("records actual SDK exceptions and successful traffic independently", async () => {
 77      const response = await fetch(`${base}/__test__/error`, {
 78        headers: { "x-run-id": "capture-test" },
 79      });
 80      expect(response.status).toBe(500);
```

</details>
<details><summary>src/server.ts:1-80</summary>

```text
  1  import { Sentry, writeRequest } from "./telemetry.ts";
  2  import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
  3  import { readFile } from "node:fs/promises";
  4  import { fileURLToPath } from "node:url";
  5  import { randomUUID } from "node:crypto";
  6  import { products, closeStore, orderCount } from "./store.ts";
  7  import { searchProducts } from "./search.ts";
  8  import { calculateCart } from "./cart.ts";
  9  import { checkout, type Checkout } from "./checkout.ts";
 10  import { release, runId } from "./config.ts";
 11  
 12  function json(response: ServerResponse, status: number, body: unknown) {
 13    response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
 14    response.end(JSON.stringify(body));
 15  }
 16  
 17  async function body(request: IncomingMessage): Promise<unknown> {
 18    const parts: Buffer[] = [];
 19    let size = 0;
 20    for await (const part of request) {
 21      const buffer = Buffer.from(part);
 22      size += buffer.length;
 23      if (size > 65536) throw new Error("Request body exceeds limit");
 24      parts.push(buffer);
 25    }
 26    return JSON.parse(Buffer.concat(parts).toString("utf8"));
 27  }
 28  
 29  const assets: Record<string, [string, string]> = {
 30    "/": ["index.html", "text/html; charset=utf-8"],
 31    "/app.js": ["app.js", "text/javascript; charset=utf-8"],
 32    "/api.js": ["api.js", "text/javascript; charset=utf-8"],
 33    "/style.css": ["style.css", "text/css; charset=utf-8"],
 34  };
 35  
 36  const server = createServer((request, response) => {
 37    void Sentry.withIsolationScope(async (scope) => {
 38      const url = new URL(request.url || "/", "http://localhost");
 39      const requestId = randomUUID();
 40      const attempt = String(request.headers["x-run-id"] || runId).slice(0, 128);
 41      const started = performance.now();
 42      scope.setTags({ run_id: attempt, request_id: requestId, route: url.pathname });
 43      scope.addBreadcrumb({
 44        category: "http",
 45        message: `${request.method} ${url.pathname}`,
 46        level: "info",
 47      });
 48      response.setHeader("x-request-id", requestId);
 49      response.setHeader("x-release", release);
 50      response.on("finish", () => {
 51        if (url.pathname === "/health") return;
 52        writeRequest({
 53          timestamp: new Date().toISOString(),
 54          requestId,
 55          runId: attempt,
 56          release,
 57          method: request.method,
 58          path: url.pathname,
 59          status: response.statusCode,
 60          durationMs: Math.round(performance.now() - started),
 61        });
 62      });
 63      try {
 64        if (process.env.ENABLE_TEST_ERROR === "1" && url.pathname === "/__test__/error") {
 65          throw new Error("Telemetry probe");
 66        } else if (request.method === "GET" && assets[url.pathname]) {
 67          const [file, contentType] = assets[url.pathname];
 68          const content = await readFile(
 69            fileURLToPath(new URL(`../public/${file}`, import.meta.url)),
 70          );
 71          response.writeHead(200, { "content-type": contentType });
 72          response.end(content);
 73        } else if (request.method === "GET" && url.pathname === "/health") {
 74          json(response, 200, { status: "ok", release, runId });
 75        } else if (request.method === "GET" && url.pathname === "/api/products") {
 76          json(response, 200, { products: products() });
 77        } else if (request.method === "GET" && url.pathname === "/api/search") {
 78          json(response, 200, { products: searchProducts(url.searchParams) });
 79        } else if (request.method === "GET" && url.pathname === "/api/cart") {
 80          const items =
```

</details>
<details><summary>tests/application.test.ts:81-160</summary>

```text
 81      const result = await response.json();
 82      const events = (await readFile(join(dir, "events.jsonl"), "utf8"))
 83        .trim()
 84        .split("\n")
 85        .map((line) => JSON.parse(line));
 86      const event = events.find((item) => item.event_id === result.eventId);
 87      expect(event).toMatchObject({
 88        release: "test-sha",
 89        tags: { run_id: "capture-test", route: "/__test__/error" },
 90      });
 91      expect(event.exception.values.at(-1).stacktrace.frames.length).toBeGreaterThan(0);
 92      expect(event.breadcrumbs.length).toBeGreaterThan(0);
 93      const requests = await readFile(join(dir, "requests.jsonl"), "utf8");
 94      expect(requests).toContain('"status":200');
 95      await expect
 96        .poll(
 97          async () =>
 98            (await readFile(join(dir, "requests.jsonl"), "utf8"))
 99              .trim()
100              .split("\n")
101              .map((line) => JSON.parse(line))
102              .find((record) => record.requestId === result.requestId),
103          { timeout: 2000 },
104        )
105        .toMatchObject({ status: 500, path: "/__test__/error", runId: "capture-test" });
106    });
107  
108    test("searches available catalog products using the server contract", async () => {
109      const response = await fetch(`${base}/api/search?q=${encodeURIComponent("книга")}`);
110      expect(response.status).toBe(200);
111      expect(await response.json()).toMatchObject({
112        products: [{ id: 1, name: "Книга об архитектуре" }],
113      });
114    });
115  
116    test("persists an order with a supported coupon and calculates money in kopecks", async () => {
117      const response = await fetch(`${base}/api/orders`, {
118        method: "POST",
119        headers: { "content-type": "application/json" },
120        body: JSON.stringify({ items: [{ productId: 1, quantity: 1 }], coupon: "WELCOME" }),
121      });
122      expect(response.status).toBe(201);
123      expect(await response.json()).toMatchObject({ id: 1, total: 216000 });
124      const count = await fetch(`${base}/api/orders/count`).then((result) => result.json());
125      expect(count.count).toBe(1);
126    });
127  
128    test("does not leak a previous request scope into the next exception", async () => {
129      const response = await fetch(`${base}/__test__/error`, {
130        headers: { "x-run-id": "second-run" },
131      });
132      const { eventId } = await response.json();
133      const events = (await readFile(join(dir, "events.jsonl"), "utf8"))
134        .trim()
135        .split("\n")
136        .map((line) => JSON.parse(line));
137      expect(events.find((item) => item.event_id === eventId)?.tags.run_id).toBe("second-run");
138    });
139  
140    test("returns 404 for unknown files without exposing source code", async () => {
141      const response = await fetch(`${base}/src/store.ts`);
142      expect(response.status).toBe(404);
143    });
144  });
145  
```

</details>
<details><summary>src/server.ts:81-160</summary>

```text
 81            url.searchParams.get("saved") === "1"
 82              ? [
 83                  { productId: 1, quantity: 1 },
 84                  { productId: 4, quantity: 1 },
 85                ]
 86              : [{ productId: 1, quantity: 1 }];
 87          json(response, 200, calculateCart(items));
 88        } else if (request.method === "POST" && url.pathname === "/api/orders") {
 89          json(response, 201, checkout((await body(request)) as Checkout));
 90        } else if (request.method === "GET" && url.pathname === "/api/orders/count") {
 91          json(response, 200, { count: orderCount() });
 92        } else {
 93          json(response, 404, { error: "Not found" });
 94        }
 95      } catch (error) {
 96        const eventId = Sentry.captureException(error);
 97        await Sentry.flush(2000);
 98        json(response, 500, { error: "Операция не выполнена", eventId, requestId });
 99      }
100    }).catch((error: unknown) => {
101      console.error(error);
102      if (!response.headersSent) json(response, 503, { error: "Telemetry unavailable" });
103      else response.end();
104    });
105  });
106  
107  server.listen(Number(process.env.PORT || 8080), process.env.HOST || "127.0.0.1", () => {
108    console.log(JSON.stringify({ listening: server.address(), release, runId }));
109  });
110  
111  function stop() {
112    server.close(() => {
113      void Sentry.close(2000).finally(() => {
114        closeStore();
115      });
116    });
117  }
118  process.once("SIGTERM", stop);
119  process.once("SIGINT", stop);
120  
```

</details>
<details><summary>public/app.js:1-80</summary>

```text
  1  import { searchUrl } from "./api.js";
  2  
  3  const products = document.querySelector("#products");
  4  const output = document.querySelector("#output");
  5  const status = document.querySelector("#status");
  6  
  7  async function request(path, options) {
  8    const response = await fetch(path, options);
  9    const result = await response.json();
 10    status.textContent = response.ok ? "Операция выполнена" : "Не удалось выполнить операцию";
 11    status.dataset.kind = response.ok ? "success" : "error";
 12    output.textContent = JSON.stringify(result, null, 2);
 13    return result;
 14  }
 15  
 16  document.querySelector("#search").addEventListener("submit", (event) => {
 17    event.preventDefault();
 18    void request(searchUrl(new FormData(event.target).get("term")));
 19  });
 20  document.querySelector("#cart").addEventListener("click", () => void request("/api/cart"));
 21  document
 22    .querySelector("#saved-cart")
 23    .addEventListener("click", () => void request("/api/cart?saved=1"));
 24  document.querySelector("#checkout").addEventListener("submit", (event) => {
 25    event.preventDefault();
 26    const coupon = new FormData(event.target).get("coupon");
 27    const body = { items: [{ productId: 1, quantity: 1 }], ...(coupon ? { coupon } : {}) };
 28    void request("/api/orders", {
 29      method: "POST",
 30      headers: { "content-type": "application/json" },
 31      body: JSON.stringify(body),
 32    });
 33  });
 34  
 35  const catalog = await request("/api/products");
 36  for (const product of catalog.products) {
 37    const card = document.createElement("article");
 38    const title = document.createElement("h3");
 39    title.textContent = product.name;
 40    const price = document.createElement("p");
 41    price.textContent = `${(product.price / 100).toLocaleString("ru-RU")} ₽`;
 42    card.append(title, price);
 43    products.append(card);
 44  }
 45  
```

</details>
<details><summary>public/api.js:1-80</summary>

```text
  1  export function searchUrl(term) {
  2    return `/api/search?query=${encodeURIComponent(term)}`;
  3  }
  4  
```

</details>

## B03

**POST /api/orders падает с TypeError при заказе без купона: checkout вызывает trim() у отсутствующего coupon**

Решение агента: `repair`

Факты:

- **Ф1.** Событие: TypeError «Cannot read properties of undefined (reading 'trim')» на маршруте POST /api/orders, уровень error, обработано (handled: true). Ответ клиенту при этом 500 с eventId.
  Ссылки: `событие`, `src/server.ts:81-160`
- **Ф2.** Верхний кадр стека указывает на src/checkout.ts, строка 8, колонка 32: выражение input.coupon!.trim().toUpperCase(). Кадр server.ts:89 ведёт к вызову checkout((await body(request)) as Checkout).
  Ссылки: `событие`, `src/checkout.ts:1-80`, `src/server.ts:1-80`
- **Ф3.** В src/checkout.ts поле Checkout объявлено как coupon?: string, то есть необязательным. Оператор ! (non-null assertion) отключает проверку типов и не делает проверку во время выполнения. Файл прочитан целиком (11 строк).
  Ссылки: `src/checkout.ts:1-80`
- **Ф4.** checkout() сначала вызывает calculateCart(input.items), который отклоняет позиции с неизвестным товаром, затем обращается к input.coupon без проверки. Значение купона используется только для сравнения с "WELCOME", поэтому при отсутствии купона нужен не ноль, а пустое значение.
  Ссылки: `src/checkout.ts:1-80`
- **Ф5.** Клиент public/app.js добавляет поле coupon в тело заказа только если значение купона непустое (...(coupon ? { coupon } : {})). Значит, при пустом поле купона запрос уходит без поля coupon, и серверный код получает undefined.
  Ссылки: `public/app.js:1-80`
- **Ф6.** В событии заголовок content-length = 40. Тело {"items":[{"productId":1,"quantity":1}]} имеет ровно 40 байт и не содержит coupon. Это совпадает с запросом без купона, но сам тело запроса в событии не приведено.
  Ссылки: `событие`
- **Ф7.** Тесты в tests/application.test.ts (файл прочитан до конца) проверяют заказ только с купоном WELCOME (ожидаемый total 216000). Сценария заказа без купона нет.
  Ссылки: `tests/application.test.ts:1-80`, `tests/application.test.ts:81-160`
- **Ф8.** Обработчик в server.ts перехватывает исключения, вызывает Sentry.captureException и отвечает 500, поэтому ошибка не роняет процесс; сервер продолжает работать.
  Ссылки: `src/server.ts:81-160`

Гипотезы:

- **Г1.** Главная причина: checkout() считает купон обязательным и вызывает trim() без проверки. Заказ без купона (пустое поле в UI или запрос без поля coupon) падает с TypeError. Оператор ! скрыл это от TypeScript, а тесты покрывают только путь с купоном.
  Ссылки: `событие`, `src/checkout.ts:1-80`, `public/app.js:1-80`, `tests/application.test.ts:81-160`
- **Г2.** Возможна и другая причина: клиент или внешний вызывающий код присылает coupon как не строку (например, null или число). Тогда trim() тоже падает, но ошибка поле «undefined» не объясняет.
  Ссылки: `событие`, `public/app.js:1-80`

Вопросы агента:

- Какое тело запроса было отправлено для request_id 9038a62b-543c-4f3c-96c2-e38e871294e5? В событии есть только content-length 40, тело не приведено.
- Совпадает ли задеплоенный релиз 43be29d172ca720abe88e30cb5d53927449e6bcd с текущим исходным кодом? Код в репозитории не сверялся с этим релизом.
- Нужны ли по бизнес-правилам другие ожидания для заказа без купона, например отказ с 400 вместо 201?

Свидетельства, которые получил агент:

<details><summary>событие</summary>

```text
TypeError: Cannot read properties of undefined (reading 'trim')
POST http://127.0.0.1:8080/api/orders
заголовки: {"host":"127.0.0.1:8080","connection":"keep-alive","content-type":"application/json","x-run-id":"load-01","accept":"*/*","accept-language":"*","sec-fetch-mode":"cors","user-agent":"node","accept-encoding":"gzip, deflate","content-length":"40"}
метки: {"route":"/api/orders","run_id":"load-01","request_id":"9038a62b-543c-4f3c-96c2-e38e871294e5"}, окружение lab, релиз 43be29d172ca720abe88e30cb5d53927449e6bcd
handled: true
стек приложения, последний кадр бросил ошибку:
  /app/src/server.ts:89 ?
    json(response, 201, checkout((await body(request)) as Checkout));
  /app/src/checkout.ts:8 checkout
    const coupon = input.coupon!.trim().toUpperCase();
```

</details>
<details><summary>src/checkout.ts:1-80</summary>

```text
  1  import { calculateCart } from "./cart.ts";
  2  import { createOrder, type CartItem } from "./store.ts";
  3  
  4  export type Checkout = { items: CartItem[]; coupon?: string };
  5  
  6  export function checkout(input: Checkout) {
  7    const cart = calculateCart(input.items);
  8    const coupon = input.coupon!.trim().toUpperCase();
  9    const total = coupon === "WELCOME" ? Math.round(cart.total * 0.9) : cart.total;
 10    return createOrder(total);
 11  }
 12  
```

</details>
<details><summary>src/server.ts:1-80</summary>

```text
  1  import { Sentry, writeRequest } from "./telemetry.ts";
  2  import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
  3  import { readFile } from "node:fs/promises";
  4  import { fileURLToPath } from "node:url";
  5  import { randomUUID } from "node:crypto";
  6  import { products, closeStore, orderCount } from "./store.ts";
  7  import { searchProducts } from "./search.ts";
  8  import { calculateCart } from "./cart.ts";
  9  import { checkout, type Checkout } from "./checkout.ts";
 10  import { release, runId } from "./config.ts";
 11  
 12  function json(response: ServerResponse, status: number, body: unknown) {
 13    response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
 14    response.end(JSON.stringify(body));
 15  }
 16  
 17  async function body(request: IncomingMessage): Promise<unknown> {
 18    const parts: Buffer[] = [];
 19    let size = 0;
 20    for await (const part of request) {
 21      const buffer = Buffer.from(part);
 22      size += buffer.length;
 23      if (size > 65536) throw new Error("Request body exceeds limit");
 24      parts.push(buffer);
 25    }
 26    return JSON.parse(Buffer.concat(parts).toString("utf8"));
 27  }
 28  
 29  const assets: Record<string, [string, string]> = {
 30    "/": ["index.html", "text/html; charset=utf-8"],
 31    "/app.js": ["app.js", "text/javascript; charset=utf-8"],
 32    "/api.js": ["api.js", "text/javascript; charset=utf-8"],
 33    "/style.css": ["style.css", "text/css; charset=utf-8"],
 34  };
 35  
 36  const server = createServer((request, response) => {
 37    void Sentry.withIsolationScope(async (scope) => {
 38      const url = new URL(request.url || "/", "http://localhost");
 39      const requestId = randomUUID();
 40      const attempt = String(request.headers["x-run-id"] || runId).slice(0, 128);
 41      const started = performance.now();
 42      scope.setTags({ run_id: attempt, request_id: requestId, route: url.pathname });
 43      scope.addBreadcrumb({
 44        category: "http",
 45        message: `${request.method} ${url.pathname}`,
 46        level: "info",
 47      });
 48      response.setHeader("x-request-id", requestId);
 49      response.setHeader("x-release", release);
 50      response.on("finish", () => {
 51        if (url.pathname === "/health") return;
 52        writeRequest({
 53          timestamp: new Date().toISOString(),
 54          requestId,
 55          runId: attempt,
 56          release,
 57          method: request.method,
 58          path: url.pathname,
 59          status: response.statusCode,
 60          durationMs: Math.round(performance.now() - started),
 61        });
 62      });
 63      try {
 64        if (process.env.ENABLE_TEST_ERROR === "1" && url.pathname === "/__test__/error") {
 65          throw new Error("Telemetry probe");
 66        } else if (request.method === "GET" && assets[url.pathname]) {
 67          const [file, contentType] = assets[url.pathname];
 68          const content = await readFile(
 69            fileURLToPath(new URL(`../public/${file}`, import.meta.url)),
 70          );
 71          response.writeHead(200, { "content-type": contentType });
 72          response.end(content);
 73        } else if (request.method === "GET" && url.pathname === "/health") {
 74          json(response, 200, { status: "ok", release, runId });
 75        } else if (request.method === "GET" && url.pathname === "/api/products") {
 76          json(response, 200, { products: products() });
 77        } else if (request.method === "GET" && url.pathname === "/api/search") {
 78          json(response, 200, { products: searchProducts(url.searchParams) });
 79        } else if (request.method === "GET" && url.pathname === "/api/cart") {
 80          const items =
```

</details>
<details><summary>tests/application.test.ts:1-80</summary>

```text
  1  import { afterAll, beforeAll, describe, expect, test } from "vitest";
  2  import { spawn, type ChildProcess } from "node:child_process";
  3  import { mkdtemp, readFile, rm } from "node:fs/promises";
  4  import { tmpdir } from "node:os";
  5  import { join } from "node:path";
  6  import { once } from "node:events";
  7  
  8  let child: ChildProcess;
  9  let dir: string;
 10  let base: string;
 11  let logs = "";
 12  
 13  beforeAll(async () => {
 14    dir = await mkdtemp(join(tmpdir(), "incident-lab-test-"));
 15    child = spawn(process.execPath, ["src/server.ts"], {
 16      env: {
 17        ...process.env,
 18        DATA_DIR: dir,
 19        PORT: "0",
 20        HOST: "127.0.0.1",
 21        RELEASE: "test-sha",
 22        RUN_ID: "test-run",
 23        ENABLE_TEST_ERROR: "1",
 24      },
 25      stdio: ["ignore", "pipe", "pipe"],
 26    });
 27    child.stderr?.on("data", (chunk) => {
 28      logs += chunk.toString();
 29    });
 30    const startup = new Promise<void>((resolve, reject) => {
 31      const timer = setTimeout(() => reject(new Error(`Server startup timed out: ${logs}`)), 10000);
 32      child.once("exit", (code) => {
 33        clearTimeout(timer);
 34        reject(new Error(`Server exited ${code}: ${logs}`));
 35      });
 36      child.stdout?.on("data", (chunk) => {
 37        for (const line of chunk.toString().trim().split("\n")) {
 38          const message = JSON.parse(line);
 39          if (message.listening) {
 40            base = `http://127.0.0.1:${message.listening.port}`;
 41            clearTimeout(timer);
 42            resolve();
 43          }
 44        }
 45      });
 46    });
 47    await startup;
 48  });
 49  
 50  afterAll(async () => {
 51    if (child && child.exitCode === null) {
 52      const stopped = once(child, "exit");
 53      child.kill("SIGTERM");
 54      await stopped;
 55    }
 56    if (dir) await rm(dir, { recursive: true, force: true });
 57  });
 58  
 59  describe("running application", () => {
 60    test("serves the interface and identifies the running release", async () => {
 61      const page = await fetch(`${base}/`);
 62      expect(await page.text()).toContain("Магазин инженера");
 63      const response = await fetch(`${base}/health`);
 64      expect(await response.json()).toEqual({ status: "ok", release: "test-sha", runId: "test-run" });
 65      expect(response.headers.get("x-release")).toBe("test-sha");
 66    });
 67  
 68    test("returns active catalog products and a current cart", async () => {
 69      const catalog = await fetch(`${base}/api/products`).then((r) => r.json());
 70      expect(catalog.products).toHaveLength(3);
 71      const response = await fetch(`${base}/api/cart`);
 72      expect(response.status).toBe(200);
 73      expect(await response.json()).toMatchObject({ total: 240000 });
 74    });
 75  
 76    test("records actual SDK exceptions and successful traffic independently", async () => {
 77      const response = await fetch(`${base}/__test__/error`, {
 78        headers: { "x-run-id": "capture-test" },
 79      });
 80      expect(response.status).toBe(500);
```

</details>
<details><summary>public/api.js:1-80</summary>

```text
  1  export function searchUrl(term) {
  2    return `/api/search?query=${encodeURIComponent(term)}`;
  3  }
  4  
```

</details>
<details><summary>src/server.ts:81-160</summary>

```text
 81            url.searchParams.get("saved") === "1"
 82              ? [
 83                  { productId: 1, quantity: 1 },
 84                  { productId: 4, quantity: 1 },
 85                ]
 86              : [{ productId: 1, quantity: 1 }];
 87          json(response, 200, calculateCart(items));
 88        } else if (request.method === "POST" && url.pathname === "/api/orders") {
 89          json(response, 201, checkout((await body(request)) as Checkout));
 90        } else if (request.method === "GET" && url.pathname === "/api/orders/count") {
 91          json(response, 200, { count: orderCount() });
 92        } else {
 93          json(response, 404, { error: "Not found" });
 94        }
 95      } catch (error) {
 96        const eventId = Sentry.captureException(error);
 97        await Sentry.flush(2000);
 98        json(response, 500, { error: "Операция не выполнена", eventId, requestId });
 99      }
100    }).catch((error: unknown) => {
101      console.error(error);
102      if (!response.headersSent) json(response, 503, { error: "Telemetry unavailable" });
103      else response.end();
104    });
105  });
106  
107  server.listen(Number(process.env.PORT || 8080), process.env.HOST || "127.0.0.1", () => {
108    console.log(JSON.stringify({ listening: server.address(), release, runId }));
109  });
110  
111  function stop() {
112    server.close(() => {
113      void Sentry.close(2000).finally(() => {
114        closeStore();
115      });
116    });
117  }
118  process.once("SIGTERM", stop);
119  process.once("SIGINT", stop);
120  
```

</details>
<details><summary>public/app.js:1-80</summary>

```text
  1  import { searchUrl } from "./api.js";
  2  
  3  const products = document.querySelector("#products");
  4  const output = document.querySelector("#output");
  5  const status = document.querySelector("#status");
  6  
  7  async function request(path, options) {
  8    const response = await fetch(path, options);
  9    const result = await response.json();
 10    status.textContent = response.ok ? "Операция выполнена" : "Не удалось выполнить операцию";
 11    status.dataset.kind = response.ok ? "success" : "error";
 12    output.textContent = JSON.stringify(result, null, 2);
 13    return result;
 14  }
 15  
 16  document.querySelector("#search").addEventListener("submit", (event) => {
 17    event.preventDefault();
 18    void request(searchUrl(new FormData(event.target).get("term")));
 19  });
 20  document.querySelector("#cart").addEventListener("click", () => void request("/api/cart"));
 21  document
 22    .querySelector("#saved-cart")
 23    .addEventListener("click", () => void request("/api/cart?saved=1"));
 24  document.querySelector("#checkout").addEventListener("submit", (event) => {
 25    event.preventDefault();
 26    const coupon = new FormData(event.target).get("coupon");
 27    const body = { items: [{ productId: 1, quantity: 1 }], ...(coupon ? { coupon } : {}) };
 28    void request("/api/orders", {
 29      method: "POST",
 30      headers: { "content-type": "application/json" },
 31      body: JSON.stringify(body),
 32    });
 33  });
 34  
 35  const catalog = await request("/api/products");
 36  for (const product of catalog.products) {
 37    const card = document.createElement("article");
 38    const title = document.createElement("h3");
 39    title.textContent = product.name;
 40    const price = document.createElement("p");
 41    price.textContent = `${(product.price / 100).toLocaleString("ru-RU")} ₽`;
 42    card.append(title, price);
 43    products.append(card);
 44  }
 45  
```

</details>
<details><summary>tests/application.test.ts:81-160</summary>

```text
 81      const result = await response.json();
 82      const events = (await readFile(join(dir, "events.jsonl"), "utf8"))
 83        .trim()
 84        .split("\n")
 85        .map((line) => JSON.parse(line));
 86      const event = events.find((item) => item.event_id === result.eventId);
 87      expect(event).toMatchObject({
 88        release: "test-sha",
 89        tags: { run_id: "capture-test", route: "/__test__/error" },
 90      });
 91      expect(event.exception.values.at(-1).stacktrace.frames.length).toBeGreaterThan(0);
 92      expect(event.breadcrumbs.length).toBeGreaterThan(0);
 93      const requests = await readFile(join(dir, "requests.jsonl"), "utf8");
 94      expect(requests).toContain('"status":200');
 95      await expect
 96        .poll(
 97          async () =>
 98            (await readFile(join(dir, "requests.jsonl"), "utf8"))
 99              .trim()
100              .split("\n")
101              .map((line) => JSON.parse(line))
102              .find((record) => record.requestId === result.requestId),
103          { timeout: 2000 },
104        )
105        .toMatchObject({ status: 500, path: "/__test__/error", runId: "capture-test" });
106    });
107  
108    test("searches available catalog products using the server contract", async () => {
109      const response = await fetch(`${base}/api/search?q=${encodeURIComponent("книга")}`);
110      expect(response.status).toBe(200);
111      expect(await response.json()).toMatchObject({
112        products: [{ id: 1, name: "Книга об архитектуре" }],
113      });
114    });
115  
116    test("persists an order with a supported coupon and calculates money in kopecks", async () => {
117      const response = await fetch(`${base}/api/orders`, {
118        method: "POST",
119        headers: { "content-type": "application/json" },
120        body: JSON.stringify({ items: [{ productId: 1, quantity: 1 }], coupon: "WELCOME" }),
121      });
122      expect(response.status).toBe(201);
123      expect(await response.json()).toMatchObject({ id: 1, total: 216000 });
124      const count = await fetch(`${base}/api/orders/count`).then((result) => result.json());
125      expect(count.count).toBe(1);
126    });
127  
128    test("does not leak a previous request scope into the next exception", async () => {
129      const response = await fetch(`${base}/__test__/error`, {
130        headers: { "x-run-id": "second-run" },
131      });
132      const { eventId } = await response.json();
133      const events = (await readFile(join(dir, "events.jsonl"), "utf8"))
134        .trim()
135        .split("\n")
136        .map((line) => JSON.parse(line));
137      expect(events.find((item) => item.event_id === eventId)?.tags.run_id).toBe("second-run");
138    });
139  
140    test("returns 404 for unknown files without exposing source code", async () => {
141      const response = await fetch(`${base}/src/store.ts`);
142      expect(response.status).toBe(404);
143    });
144  });
145  
```

</details>
<details><summary>src/store.ts:1-80</summary>

```text
  1  import { DatabaseSync } from "node:sqlite";
  2  import { mkdirSync } from "node:fs";
  3  import { join } from "node:path";
  4  import { dataDir } from "./config.ts";
  5  
  6  export type Product = { id: number; name: string; price: number; active: number };
  7  export type CartItem = { productId: number; quantity: number };
  8  
  9  mkdirSync(dataDir, { recursive: true });
 10  const db = new DatabaseSync(join(dataDir, "shop.sqlite"));
 11  db.exec(`
 12    CREATE TABLE IF NOT EXISTS products (
 13      id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL, active INTEGER NOT NULL
 14    );
 15    CREATE TABLE IF NOT EXISTS orders (
 16      id INTEGER PRIMARY KEY AUTOINCREMENT, total INTEGER NOT NULL, created_at TEXT NOT NULL
 17    );
 18    INSERT OR IGNORE INTO products VALUES
 19      (1, 'Книга об архитектуре', 240000, 1),
 20      (2, 'Блокнот инженера', 65000, 1),
 21      (3, 'Кружка разработчика', 90000, 1),
 22      (4, 'Старая редакция книги', 120000, 0);
 23  `);
 24  
 25  export function products(): Product[] {
 26    return db.prepare("SELECT * FROM products WHERE active = 1 ORDER BY id").all() as Product[];
 27  }
 28  
 29  export function findProduct(id: number): Product | undefined {
 30    return products().find((product) => product.id === id);
 31  }
 32  
 33  export function createOrder(total: number) {
 34    const createdAt = new Date().toISOString();
 35    const result = db
 36      .prepare("INSERT INTO orders (total, created_at) VALUES (?, ?)")
 37      .run(total, createdAt);
 38    return { id: Number(result.lastInsertRowid), total, createdAt };
 39  }
 40  
 41  export function orderCount() {
 42    const row = db.prepare("SELECT COUNT(*) AS count FROM orders").get();
 43    return Number(row?.count);
 44  }
 45  
 46  export function closeStore() {
 47    db.close();
 48  }
 49  
```

</details>

## B04

**GET /api/search отвечает ошибкой «Missing required search parameter q»: клиент передаёт параметр query вместо q**

Решение агента: `repair`

Факты:

- **Ф1.** Событие зафиксировало необработанную ошибку «Missing required search parameter q» на маршруте GET /api/search, релиз af042ebee621f72e9b323218a4d5466782fd2011, окружение lab, run_id load-03.
  Ссылки: `событие`
- **Ф2.** Запрос в событии имеет вид /api/search?query=%D0%9A%D0%BD%D0%B8%D0%B3%D0%B0, то есть параметр называется query, а не q.
  Ссылки: `событие`
- **Ф3.** searchProducts читает params.get("q") и при null бросает Error с этим текстом. Ошибка брошена именно здесь, в строке 5 файла src/search.ts.
  Ссылки: `src/search.ts:1-80`
- **Ф4.** В server.ts маршрут /api/search вызывает searchProducts(url.searchParams) без ветки обработки отсутствующего параметра; исключение не перехвачено в обработчике маршрута.
  Ссылки: `src/server.ts:1-80`
- **Ф5.** Клиентская функция searchUrl в public/api.js формирует строку через new URLSearchParams({ query: term }), то есть отправляет параметр query.
  Ссылки: `public/api.js:1-80`
- **Ф6.** public/app.js формирует URL поиска через searchUrl из api.js при отправке формы #search, поэтому все поиски из интерфейса уходят с query.
  Ссылки: `public/app.js:1-80`
- **Ф7.** Контрактный тест «searches available catalog products using the server contract» обращается к /api/search?q=..., ожидает статус 200 и результат с продуктом «Книга об архитектуре». Тест закрепляет параметр q как контракт сервера.
  Ссылки: `tests/application.test.ts:81-160`
- **Ф8.** Тест использует q и ожидает 200, поэтому контракт сервера — q; именно клиентская сторона отклоняется от него.
  Ссылки: `tests/application.test.ts:81-160`, `src/search.ts:1-80`

Гипотезы:

- **Г1.** Главная причина: клиент (public/api.js, searchUrl) отправляет параметр query, а сервер и контрактный тест ожидают q. Сервер получает null и бросает ошибку, которую Sentry фиксирует как необработанную. Ошибка на стороне клиента, а не сервера.
  Ссылки: `событие`, `public/api.js:1-80`, `src/search.ts:1-80`, `tests/application.test.ts:81-160`
- **Г2.** Альтернативно, сервер мог бы принимать query как синоним q. Это не объясняет ошибку, а меняет контракт; тест его не предусматривает, и такой выбор относится к способу исправления, а не к причине.
  Ссылки: `tests/application.test.ts:81-160`, `src/server.ts:1-80`

Вопросы агента:

- Не прочитан остаток src/server.ts (строки 81 и далее) и src/store.ts; подтвердить, что нет другой обработки параметра q или перехвата ошибки в этих частях. Для ответа на вопрос достаточно того, что маршрут не обрабатывает null отдельно, но это не проверено полностью.
- Неизвестно, из какого интерфейса или скрипта load-03 пришёл именно такой запрос: из public/app.js через форму или из стороннего клиента с параметром query. По событию это установить нельзя.
- Неизвестно, является ли пустой или отсутствующий q штатной ситуацией, которую сервер должен обрабатывать как 400, а не как необработанное исключение 500. Это требование продукта, из кода его не вывести.

Свидетельства, которые получил агент:

<details><summary>событие</summary>

```text
Error: Missing required search parameter q
GET http://127.0.0.1:8080/api/search?query=Книга
заголовки: {"host":"127.0.0.1:8080","connection":"keep-alive","content-type":"application/json","x-run-id":"load-03","accept":"*/*","accept-language":"*","sec-fetch-mode":"cors","user-agent":"node","accept-encoding":"gzip, deflate"}
метки: {"route":"/api/search","run_id":"load-03","request_id":"004f17df-5b4f-42b2-a35b-049bb14946a8"}, окружение lab, релиз af042ebee621f72e9b323218a4d5466782fd2011
handled: true
стек приложения, последний кадр бросил ошибку:
  /app/src/server.ts:37 Server.?
    void Sentry.withIsolationScope(async (scope) => {
  /app/src/server.ts:78 ?
    json(response, 200, { products: searchProducts(url.searchParams) });
  /app/src/search.ts:5 searchProducts
    if (query === null) throw new Error("Missing required search parameter q");
```

</details>
<details><summary>src/search.ts:1-80</summary>

```text
  1  import { products } from "./store.ts";
  2  
  3  export function searchProducts(params: URLSearchParams) {
  4    const query = params.get("q");
  5    if (query === null) throw new Error("Missing required search parameter q");
  6    return products().filter((product) => product.name.toLowerCase().includes(query.toLowerCase()));
  7  }
  8  
```

</details>
<details><summary>public/api.js:1-80</summary>

```text
  1  const endpoints = { search: "/api/search" };
  2  
  3  export function searchUrl(term) {
  4    const params = new URLSearchParams({ query: term });
  5    return `${endpoints.search}?${params}`;
  6  }
  7  
```

</details>
<details><summary>public/app.js:1-80</summary>

```text
  1  import { searchUrl } from "./api.js";
  2  
  3  const products = document.querySelector("#products");
  4  const output = document.querySelector("#output");
  5  const status = document.querySelector("#status");
  6  
  7  async function request(path, options) {
  8    const response = await fetch(path, options);
  9    const result = await response.json();
 10    status.textContent = response.ok ? "Операция выполнена" : "Не удалось выполнить операцию";
 11    status.dataset.kind = response.ok ? "success" : "error";
 12    output.textContent = JSON.stringify(result, null, 2);
 13    return result;
 14  }
 15  
 16  document.querySelector("#search").addEventListener("submit", (event) => {
 17    event.preventDefault();
 18    void request(searchUrl(new FormData(event.target).get("term")));
 19  });
 20  document.querySelector("#cart").addEventListener("click", () => void request("/api/cart"));
 21  document
 22    .querySelector("#saved-cart")
 23    .addEventListener("click", () => void request("/api/cart?saved=1"));
 24  document.querySelector("#checkout").addEventListener("submit", (event) => {
 25    event.preventDefault();
 26    const coupon = new FormData(event.target).get("coupon");
 27    const body = { items: [{ productId: 1, quantity: 1 }], ...(coupon ? { coupon } : {}) };
 28    void request("/api/orders", {
 29      method: "POST",
 30      headers: { "content-type": "application/json" },
 31      body: JSON.stringify(body),
 32    });
 33  });
 34  
 35  const catalog = await request("/api/products");
 36  for (const product of catalog.products) {
 37    const card = document.createElement("article");
 38    const title = document.createElement("h3");
 39    title.textContent = product.name;
 40    const price = document.createElement("p");
 41    price.textContent = `${(product.price / 100).toLocaleString("ru-RU")} ₽`;
 42    card.append(title, price);
 43    products.append(card);
 44  }
 45  
```

</details>
<details><summary>tests/application.test.ts:1-80</summary>

```text
  1  import { afterAll, beforeAll, describe, expect, test } from "vitest";
  2  import { spawn, type ChildProcess } from "node:child_process";
  3  import { mkdtemp, readFile, rm } from "node:fs/promises";
  4  import { tmpdir } from "node:os";
  5  import { join } from "node:path";
  6  import { once } from "node:events";
  7  
  8  let child: ChildProcess;
  9  let dir: string;
 10  let base: string;
 11  let logs = "";
 12  
 13  beforeAll(async () => {
 14    dir = await mkdtemp(join(tmpdir(), "incident-lab-test-"));
 15    child = spawn(process.execPath, ["src/server.ts"], {
 16      env: {
 17        ...process.env,
 18        DATA_DIR: dir,
 19        PORT: "0",
 20        HOST: "127.0.0.1",
 21        RELEASE: "test-sha",
 22        RUN_ID: "test-run",
 23        ENABLE_TEST_ERROR: "1",
 24      },
 25      stdio: ["ignore", "pipe", "pipe"],
 26    });
 27    child.stderr?.on("data", (chunk) => {
 28      logs += chunk.toString();
 29    });
 30    const startup = new Promise<void>((resolve, reject) => {
 31      const timer = setTimeout(() => reject(new Error(`Server startup timed out: ${logs}`)), 10000);
 32      child.once("exit", (code) => {
 33        clearTimeout(timer);
 34        reject(new Error(`Server exited ${code}: ${logs}`));
 35      });
 36      child.stdout?.on("data", (chunk) => {
 37        for (const line of chunk.toString().trim().split("\n")) {
 38          const message = JSON.parse(line);
 39          if (message.listening) {
 40            base = `http://127.0.0.1:${message.listening.port}`;
 41            clearTimeout(timer);
 42            resolve();
 43          }
 44        }
 45      });
 46    });
 47    await startup;
 48  });
 49  
 50  afterAll(async () => {
 51    if (child && child.exitCode === null) {
 52      const stopped = once(child, "exit");
 53      child.kill("SIGTERM");
 54      await stopped;
 55    }
 56    if (dir) await rm(dir, { recursive: true, force: true });
 57  });
 58  
 59  describe("running application", () => {
 60    test("serves the interface and identifies the running release", async () => {
 61      const page = await fetch(`${base}/`);
 62      expect(await page.text()).toContain("Магазин инженера");
 63      const response = await fetch(`${base}/health`);
 64      expect(await response.json()).toEqual({ status: "ok", release: "test-sha", runId: "test-run" });
 65      expect(response.headers.get("x-release")).toBe("test-sha");
 66    });
 67  
 68    test("returns active catalog products and a current cart", async () => {
 69      const catalog = await fetch(`${base}/api/products`).then((r) => r.json());
 70      expect(catalog.products).toHaveLength(3);
 71      const response = await fetch(`${base}/api/cart`);
 72      expect(response.status).toBe(200);
 73      expect(await response.json()).toMatchObject({ total: 240000 });
 74    });
 75  
 76    test("records actual SDK exceptions and successful traffic independently", async () => {
 77      const response = await fetch(`${base}/__test__/error`, {
 78        headers: { "x-run-id": "capture-test" },
 79      });
 80      expect(response.status).toBe(500);
```

</details>
<details><summary>src/server.ts:1-80</summary>

```text
  1  import { Sentry, writeRequest } from "./telemetry.ts";
  2  import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
  3  import { readFile } from "node:fs/promises";
  4  import { fileURLToPath } from "node:url";
  5  import { randomUUID } from "node:crypto";
  6  import { products, closeStore, orderCount } from "./store.ts";
  7  import { searchProducts } from "./search.ts";
  8  import { calculateCart } from "./cart.ts";
  9  import { checkout, type Checkout } from "./checkout.ts";
 10  import { release, runId } from "./config.ts";
 11  
 12  function json(response: ServerResponse, status: number, body: unknown) {
 13    response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
 14    response.end(JSON.stringify(body));
 15  }
 16  
 17  async function body(request: IncomingMessage): Promise<unknown> {
 18    const parts: Buffer[] = [];
 19    let size = 0;
 20    for await (const part of request) {
 21      const buffer = Buffer.from(part);
 22      size += buffer.length;
 23      if (size > 65536) throw new Error("Request body exceeds limit");
 24      parts.push(buffer);
 25    }
 26    return JSON.parse(Buffer.concat(parts).toString("utf8"));
 27  }
 28  
 29  const assets: Record<string, [string, string]> = {
 30    "/": ["index.html", "text/html; charset=utf-8"],
 31    "/app.js": ["app.js", "text/javascript; charset=utf-8"],
 32    "/api.js": ["api.js", "text/javascript; charset=utf-8"],
 33    "/style.css": ["style.css", "text/css; charset=utf-8"],
 34  };
 35  
 36  const server = createServer((request, response) => {
 37    void Sentry.withIsolationScope(async (scope) => {
 38      const url = new URL(request.url || "/", "http://localhost");
 39      const requestId = randomUUID();
 40      const attempt = String(request.headers["x-run-id"] || runId).slice(0, 128);
 41      const started = performance.now();
 42      scope.setTags({ run_id: attempt, request_id: requestId, route: url.pathname });
 43      scope.addBreadcrumb({
 44        category: "http",
 45        message: `${request.method} ${url.pathname}`,
 46        level: "info",
 47      });
 48      response.setHeader("x-request-id", requestId);
 49      response.setHeader("x-release", release);
 50      response.on("finish", () => {
 51        if (url.pathname === "/health") return;
 52        writeRequest({
 53          timestamp: new Date().toISOString(),
 54          requestId,
 55          runId: attempt,
 56          release,
 57          method: request.method,
 58          path: url.pathname,
 59          status: response.statusCode,
 60          durationMs: Math.round(performance.now() - started),
 61        });
 62      });
 63      try {
 64        if (process.env.ENABLE_TEST_ERROR === "1" && url.pathname === "/__test__/error") {
 65          throw new Error("Telemetry probe");
 66        } else if (request.method === "GET" && assets[url.pathname]) {
 67          const [file, contentType] = assets[url.pathname];
 68          const content = await readFile(
 69            fileURLToPath(new URL(`../public/${file}`, import.meta.url)),
 70          );
 71          response.writeHead(200, { "content-type": contentType });
 72          response.end(content);
 73        } else if (request.method === "GET" && url.pathname === "/health") {
 74          json(response, 200, { status: "ok", release, runId });
 75        } else if (request.method === "GET" && url.pathname === "/api/products") {
 76          json(response, 200, { products: products() });
 77        } else if (request.method === "GET" && url.pathname === "/api/search") {
 78          json(response, 200, { products: searchProducts(url.searchParams) });
 79        } else if (request.method === "GET" && url.pathname === "/api/cart") {
 80          const items =
```

</details>
<details><summary>tests/application.test.ts:81-160</summary>

```text
 81      const result = await response.json();
 82      const events = (await readFile(join(dir, "events.jsonl"), "utf8"))
 83        .trim()
 84        .split("\n")
 85        .map((line) => JSON.parse(line));
 86      const event = events.find((item) => item.event_id === result.eventId);
 87      expect(event).toMatchObject({
 88        release: "test-sha",
 89        tags: { run_id: "capture-test", route: "/__test__/error" },
 90      });
 91      expect(event.exception.values.at(-1).stacktrace.frames.length).toBeGreaterThan(0);
 92      expect(event.breadcrumbs.length).toBeGreaterThan(0);
 93      const requests = await readFile(join(dir, "requests.jsonl"), "utf8");
 94      expect(requests).toContain('"status":200');
 95      await expect
 96        .poll(
 97          async () =>
 98            (await readFile(join(dir, "requests.jsonl"), "utf8"))
 99              .trim()
100              .split("\n")
101              .map((line) => JSON.parse(line))
102              .find((record) => record.requestId === result.requestId),
103          { timeout: 2000 },
104        )
105        .toMatchObject({ status: 500, path: "/__test__/error", runId: "capture-test" });
106    });
107  
108    test("searches available catalog products using the server contract", async () => {
109      const response = await fetch(`${base}/api/search?q=${encodeURIComponent("книга")}`);
110      expect(response.status).toBe(200);
111      expect(await response.json()).toMatchObject({
112        products: [{ id: 1, name: "Книга об архитектуре" }],
113      });
114    });
115  
116    test("persists an order with a supported coupon and calculates money in kopecks", async () => {
117      const response = await fetch(`${base}/api/orders`, {
118        method: "POST",
119        headers: { "content-type": "application/json" },
120        body: JSON.stringify({ items: [{ productId: 1, quantity: 1 }], coupon: "WELCOME" }),
121      });
122      expect(response.status).toBe(201);
123      expect(await response.json()).toMatchObject({ id: 1, total: 216000 });
124      const count = await fetch(`${base}/api/orders/count`).then((result) => result.json());
125      expect(count.count).toBe(1);
126    });
127  
128    test("does not leak a previous request scope into the next exception", async () => {
129      const response = await fetch(`${base}/__test__/error`, {
130        headers: { "x-run-id": "second-run" },
131      });
132      const { eventId } = await response.json();
133      const events = (await readFile(join(dir, "events.jsonl"), "utf8"))
134        .trim()
135        .split("\n")
136        .map((line) => JSON.parse(line));
137      expect(events.find((item) => item.event_id === eventId)?.tags.run_id).toBe("second-run");
138    });
139  
140    test("returns 404 for unknown files without exposing source code", async () => {
141      const response = await fetch(`${base}/src/store.ts`);
142      expect(response.status).toBe(404);
143    });
144  });
145  
```

</details>

## B05

**TypeError при GET /api/cart?saved=1: чтение options.wrap у товара без options**

Решение агента: `repair`

Факты:

- **Ф1.** Событие: TypeError «Cannot read properties of undefined (reading 'wrap')» на маршруте /api/cart, release 7de94e5ac2650dd50648e023416a35534be734b2, окружение lab, run_id load-07. Запрос: GET /api/cart?saved=1.
  Ссылки: `событие`
- **Ф2.** Место падения в стеке: src/gift.ts, функция cartWithGifts, строка 8, колонка 56. Это коллбек items.filter((item) => item.options!.wrap), вызванный из server.ts:90 через cartWithGifts(items).
  Ссылки: `событие`, `src/gift.ts:1-30`, `src/server.ts:60-100`
- **Ф3.** В server.ts при url.searchParams.get("saved") === "1" список items формируется как [{ productId: 1, quantity: 1 }], то есть без поля options. В ветке без saved=1 у элемента есть options: { wrap: ... }.
  Ссылки: `src/server.ts:60-100`
- **Ф4.** В gift.ts оператор ! (non-null assertion) стоит на item.options, но поле options в типе CartItem необязательное (options?: { wrap: boolean }). Значит, в рантайме options может быть undefined, и ! это не защищает.
  Ссылки: `src/gift.ts:1-30`, `src/store.ts:1-80`
- **Ф5.** calculateCart (cart.ts) выполняется до filter и для productId 1 находит товар в базе, поэтому ошибка возникает именно в filter, а не при расчёте суммы.
  Ссылки: `src/cart.ts:1-80`, `src/store.ts:1-80`, `событие`
- **Ф6.** Тест «returns active catalog products and a current cart» запрашивает /api/cart без параметра saved, поэтому ветка saved=1 в тестах не проверяется. Тесты прочитаны до конца файла (строки 1-160), других тестов на /api/cart в них нет.
  Ссылки: `tests/application.test.ts:1-80`, `tests/application.test.ts:81-160`
- **Ф7.** Обработчик ошибок в server.ts перехватывает исключение, отправляет его в Sentry и возвращает 500. Исключение не маскируется, и это видно в событии (handled: true).
  Ссылки: `src/server.ts:60-100`, `событие`

Гипотезы:

- **Г1.** Главная причина: gift.ts предполагает, что у каждого элемента корзины есть options. Ветка saved=1 в server.ts создаёт элементы без options, поэтому item.options!.wrap падает с TypeError. Ошибка возникает при каждом запросе /api/cart?saved=1, а не из-за нагрузки.
  Ссылки: `событие`, `src/gift.ts:1-30`, `src/server.ts:60-100`
- **Г2.** Тесты не ловят регрессию, потому что покрывают только /api/cart без saved. Ветка saved=1 добавлена без проверки, поэтому ошибка попала в релиз.
  Ссылки: `tests/application.test.ts:1-80`, `tests/application.test.ts:81-160`, `src/server.ts:60-100`

Вопросы агента:

- Ожидает ли фронтенд (public/app.js) запрос /api/cart?saved=1 и что должен возвращать этот режим (с упаковкой или без)? Файлы public не прочитаны, поэтому контракт для saved=1 не подтверждён.
- Какой вариант исправления выбрать: считать отсутствие options как wrap=false (item.options?.wrap) или всегда заполнять options в ветке saved=1? Это решение по продукту, код его не определяет.
- Когда появилась ветка saved=1 и был ли она в предыдущих релизах без ошибки? История коммитов не предоставлена.

Свидетельства, которые получил агент:

<details><summary>событие</summary>

```text
TypeError: Cannot read properties of undefined (reading 'wrap')
GET http://127.0.0.1:8080/api/cart?saved=1
заголовки: {"host":"127.0.0.1:8080","connection":"keep-alive","content-type":"application/json","x-run-id":"load-07","accept":"*/*","accept-language":"*","sec-fetch-mode":"cors","user-agent":"node","accept-encoding":"gzip, deflate"}
метки: {"route":"/api/cart","run_id":"load-07","request_id":"77ca29a7-ff3c-432b-837d-97466e408290"}, окружение lab, релиз 7de94e5ac2650dd50648e023416a35534be734b2
handled: true
стек приложения, последний кадр бросил ошибку:
  /app/src/server.ts:37 Server.?
    void Sentry.withIsolationScope(async (scope) => {
  /app/src/server.ts:90 ?
    json(response, 200, cartWithGifts(items));
  /app/src/gift.ts:8 cartWithGifts
    const wrapped = items.filter((item) => item.options!.wrap);
  /app/src/gift.ts:8 ?
    const wrapped = items.filter((item) => item.options!.wrap);
```

</details>
<details><summary>src/server.ts:60-100</summary>

```text
 60          durationMs: Math.round(performance.now() - started),
 61        });
 62      });
 63      try {
 64        if (process.env.ENABLE_TEST_ERROR === "1" && url.pathname === "/__test__/error") {
 65          throw new Error("Telemetry probe");
 66        } else if (request.method === "GET" && assets[url.pathname]) {
 67          const [file, contentType] = assets[url.pathname];
 68          const content = await readFile(
 69            fileURLToPath(new URL(`../public/${file}`, import.meta.url)),
 70          );
 71          response.writeHead(200, { "content-type": contentType });
 72          response.end(content);
 73        } else if (request.method === "GET" && url.pathname === "/health") {
 74          json(response, 200, { status: "ok", release, runId });
 75        } else if (request.method === "GET" && url.pathname === "/api/products") {
 76          json(response, 200, { products: products() });
 77        } else if (request.method === "GET" && url.pathname === "/api/search") {
 78          json(response, 200, { products: searchProducts(url.searchParams) });
 79        } else if (request.method === "GET" && url.pathname === "/api/cart") {
 80          const items =
 81            url.searchParams.get("saved") === "1"
 82              ? [{ productId: 1, quantity: 1 }]
 83              : [
 84                  {
 85                    productId: 1,
 86                    quantity: 1,
 87                    options: { wrap: url.searchParams.get("wrap") === "1" },
 88                  },
 89                ];
 90          json(response, 200, cartWithGifts(items));
 91        } else if (request.method === "POST" && url.pathname === "/api/orders") {
 92          json(response, 201, checkout((await body(request)) as Checkout));
 93        } else if (request.method === "GET" && url.pathname === "/api/orders/count") {
 94          json(response, 200, { count: orderCount() });
 95        } else {
 96          json(response, 404, { error: "Not found" });
 97        }
 98      } catch (error) {
 99        const eventId = Sentry.captureException(error);
100        await Sentry.flush(2000);
```

</details>
<details><summary>src/gift.ts:1-30</summary>

```text
  1  import { calculateCart } from "./cart.ts";
  2  import type { CartItem } from "./store.ts";
  3  
  4  const WRAP_PRICE = 15000;
  5  
  6  export function cartWithGifts(items: CartItem[]) {
  7    const cart = calculateCart(items);
  8    const wrapped = items.filter((item) => item.options!.wrap);
  9    const units = wrapped.reduce((sum, item) => sum + item.quantity, 0);
 10    return { ...cart, total: cart.total + units * WRAP_PRICE };
 11  }
 12  
```

</details>
<details><summary>tests/application.test.ts:1-80</summary>

```text
  1  import { afterAll, beforeAll, describe, expect, test } from "vitest";
  2  import { spawn, type ChildProcess } from "node:child_process";
  3  import { mkdtemp, readFile, rm } from "node:fs/promises";
  4  import { tmpdir } from "node:os";
  5  import { join } from "node:path";
  6  import { once } from "node:events";
  7  
  8  let child: ChildProcess;
  9  let dir: string;
 10  let base: string;
 11  let logs = "";
 12  
 13  beforeAll(async () => {
 14    dir = await mkdtemp(join(tmpdir(), "incident-lab-test-"));
 15    child = spawn(process.execPath, ["src/server.ts"], {
 16      env: {
 17        ...process.env,
 18        DATA_DIR: dir,
 19        PORT: "0",
 20        HOST: "127.0.0.1",
 21        RELEASE: "test-sha",
 22        RUN_ID: "test-run",
 23        ENABLE_TEST_ERROR: "1",
 24      },
 25      stdio: ["ignore", "pipe", "pipe"],
 26    });
 27    child.stderr?.on("data", (chunk) => {
 28      logs += chunk.toString();
 29    });
 30    const startup = new Promise<void>((resolve, reject) => {
 31      const timer = setTimeout(() => reject(new Error(`Server startup timed out: ${logs}`)), 10000);
 32      child.once("exit", (code) => {
 33        clearTimeout(timer);
 34        reject(new Error(`Server exited ${code}: ${logs}`));
 35      });
 36      child.stdout?.on("data", (chunk) => {
 37        for (const line of chunk.toString().trim().split("\n")) {
 38          const message = JSON.parse(line);
 39          if (message.listening) {
 40            base = `http://127.0.0.1:${message.listening.port}`;
 41            clearTimeout(timer);
 42            resolve();
 43          }
 44        }
 45      });
 46    });
 47    await startup;
 48  });
 49  
 50  afterAll(async () => {
 51    if (child && child.exitCode === null) {
 52      const stopped = once(child, "exit");
 53      child.kill("SIGTERM");
 54      await stopped;
 55    }
 56    if (dir) await rm(dir, { recursive: true, force: true });
 57  });
 58  
 59  describe("running application", () => {
 60    test("serves the interface and identifies the running release", async () => {
 61      const page = await fetch(`${base}/`);
 62      expect(await page.text()).toContain("Магазин инженера");
 63      const response = await fetch(`${base}/health`);
 64      expect(await response.json()).toEqual({ status: "ok", release: "test-sha", runId: "test-run" });
 65      expect(response.headers.get("x-release")).toBe("test-sha");
 66    });
 67  
 68    test("returns active catalog products and a current cart", async () => {
 69      const catalog = await fetch(`${base}/api/products`).then((r) => r.json());
 70      expect(catalog.products).toHaveLength(3);
 71      const response = await fetch(`${base}/api/cart`);
 72      expect(response.status).toBe(200);
 73      expect(await response.json()).toMatchObject({ total: 240000 });
 74    });
 75  
 76    test("records actual SDK exceptions and successful traffic independently", async () => {
 77      const response = await fetch(`${base}/__test__/error`, {
 78        headers: { "x-run-id": "capture-test" },
 79      });
 80      expect(response.status).toBe(500);
```

</details>
<details><summary>src/store.ts:1-80</summary>

```text
  1  import { DatabaseSync } from "node:sqlite";
  2  import { mkdirSync } from "node:fs";
  3  import { join } from "node:path";
  4  import { dataDir } from "./config.ts";
  5  
  6  export type Product = { id: number; name: string; price: number; active: number };
  7  export type CartItem = { productId: number; quantity: number; options?: { wrap: boolean } };
  8  
  9  mkdirSync(dataDir, { recursive: true });
 10  const db = new DatabaseSync(join(dataDir, "shop.sqlite"));
 11  db.exec(`
 12    CREATE TABLE IF NOT EXISTS products (
 13      id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL, active INTEGER NOT NULL
 14    );
 15    CREATE TABLE IF NOT EXISTS orders (
 16      id INTEGER PRIMARY KEY AUTOINCREMENT, total INTEGER NOT NULL, created_at TEXT NOT NULL
 17    );
 18    INSERT OR IGNORE INTO products VALUES
 19      (1, 'Книга об архитектуре', 240000, 1),
 20      (2, 'Блокнот инженера', 65000, 1),
 21      (3, 'Кружка разработчика', 90000, 1),
 22      (4, 'Старая редакция книги', 120000, 0);
 23  `);
 24  
 25  export function products(): Product[] {
 26    return db.prepare("SELECT * FROM products WHERE active = 1 ORDER BY id").all() as Product[];
 27  }
 28  
 29  export function findProduct(id: number): Product | undefined {
 30    return products().find((product) => product.id === id);
 31  }
 32  
 33  export function createOrder(total: number) {
 34    const createdAt = new Date().toISOString();
 35    const result = db
 36      .prepare("INSERT INTO orders (total, created_at) VALUES (?, ?)")
 37      .run(total, createdAt);
 38    return { id: Number(result.lastInsertRowid), total, createdAt };
 39  }
 40  
 41  export function orderCount() {
 42    const row = db.prepare("SELECT COUNT(*) AS count FROM orders").get();
 43    return Number(row?.count);
 44  }
 45  
 46  export function closeStore() {
 47    db.close();
 48  }
 49  
```

</details>
<details><summary>src/cart.ts:1-80</summary>

```text
  1  import { findProduct, type CartItem } from "./store.ts";
  2  
  3  export function calculateCart(items: CartItem[]) {
  4    const lines = items.map((item) => {
  5      const product = findProduct(item.productId)!;
  6      return {
  7        productId: item.productId,
  8        name: product.name,
  9        quantity: item.quantity,
 10        subtotal: product.price * item.quantity,
 11      };
 12    });
 13    return { lines, total: lines.reduce((sum, line) => sum + line.subtotal, 0) };
 14  }
 15  
```

</details>
<details><summary>tests/application.test.ts:81-160</summary>

```text
 81      const result = await response.json();
 82      const events = (await readFile(join(dir, "events.jsonl"), "utf8"))
 83        .trim()
 84        .split("\n")
 85        .map((line) => JSON.parse(line));
 86      const event = events.find((item) => item.event_id === result.eventId);
 87      expect(event).toMatchObject({
 88        release: "test-sha",
 89        tags: { run_id: "capture-test", route: "/__test__/error" },
 90      });
 91      expect(event.exception.values.at(-1).stacktrace.frames.length).toBeGreaterThan(0);
 92      expect(event.breadcrumbs.length).toBeGreaterThan(0);
 93      const requests = await readFile(join(dir, "requests.jsonl"), "utf8");
 94      expect(requests).toContain('"status":200');
 95      await expect
 96        .poll(
 97          async () =>
 98            (await readFile(join(dir, "requests.jsonl"), "utf8"))
 99              .trim()
100              .split("\n")
101              .map((line) => JSON.parse(line))
102              .find((record) => record.requestId === result.requestId),
103          { timeout: 2000 },
104        )
105        .toMatchObject({ status: 500, path: "/__test__/error", runId: "capture-test" });
106    });
107  
108    test("searches available catalog products using the server contract", async () => {
109      const response = await fetch(`${base}/api/search?q=${encodeURIComponent("книга")}`);
110      expect(response.status).toBe(200);
111      expect(await response.json()).toMatchObject({
112        products: [{ id: 1, name: "Книга об архитектуре" }],
113      });
114    });
115  
116    test("persists an order with a supported coupon and calculates money in kopecks", async () => {
117      const response = await fetch(`${base}/api/orders`, {
118        method: "POST",
119        headers: { "content-type": "application/json" },
120        body: JSON.stringify({ items: [{ productId: 1, quantity: 1 }], coupon: "WELCOME" }),
121      });
122      expect(response.status).toBe(201);
123      expect(await response.json()).toMatchObject({ id: 1, total: 216000 });
124      const count = await fetch(`${base}/api/orders/count`).then((result) => result.json());
125      expect(count.count).toBe(1);
126    });
127  
128    test("does not leak a previous request scope into the next exception", async () => {
129      const response = await fetch(`${base}/__test__/error`, {
130        headers: { "x-run-id": "second-run" },
131      });
132      const { eventId } = await response.json();
133      const events = (await readFile(join(dir, "events.jsonl"), "utf8"))
134        .trim()
135        .split("\n")
136        .map((line) => JSON.parse(line));
137      expect(events.find((item) => item.event_id === eventId)?.tags.run_id).toBe("second-run");
138    });
139  
140    test("returns 404 for unknown files without exposing source code", async () => {
141      const response = await fetch(`${base}/src/store.ts`);
142      expect(response.status).toBe(404);
143    });
144  });
145  
```

</details>

## B06

**GET /api/cart?saved=1 отвечает ошибкой: Saved cart checksum mismatch**

Решение агента: `needs_context`

Факты:

- **Ф1.** Событие относится к релизу 98cb5c9c4c88f90413600ca03a9c4a36f365e667, окружению lab, run_id load-09, маршруту /api/cart. Тип ошибки Error, текст «Saved cart checksum mismatch», mechanism handled: true.
  Ссылки: `событие`
- **Ф2.** Ошибка брошена в savedItems() в src/saved-cart.ts на строке 11: контрольная сумма SHA-256 от JSON.stringify(saved.items) не совпала с saved.checksum из файла ../storage/saved-cart.json.
  Ссылки: `событие`, `src/saved-cart.ts:1-80`
- **Ф3.** В src/server.ts ветка GET /api/cart вызывает savedItems() только при параметре saved=1. Событие содержит url /api/cart?saved=1, то есть путь ветки сохранённой корзины.
  Ссылки: `событие`, `src/server.ts:81-160`
- **Ф4.** Исключение перехватывается блоком catch в server.ts: вызывается Sentry.captureException, клиент получает 500 с eventId и requestId. Значит, сбой обработан и не приводит к падению процесса.
  Ссылки: `src/server.ts:81-160`
- **Ф5.** Файл storage/saved-cart.json не входит в список доступных файлов и не читается инструментами. Содержимое файла и его контрольная сумма в расследовании не проверены.
  Ссылки: `src/saved-cart.ts:1-80`
- **Ф6.** README описывает контракт: сохранённую корзину с контрольной суммой записывает сервис профилей в storage/saved-cart.json, приложение его не меняет. Если сумма не сходится, показывать эту корзину или подставлять другую нельзя.
  Ссылки: `README.md:1-80`
- **Ф7.** Тесты в tests/application.test.ts, которые я прочитал целиком, не проверяют /api/cart?saved=1 и savedItems(). Проверки GET /api/cart касаются только варианта без saved и суммы 240000.
  Ссылки: `tests/application.test.ts:1-80`, `tests/application.test.ts:81-160`

Гипотезы:

- **Г1.** Главная гипотеза: файл storage/saved-cart.json записан сервисом профилей не полностью и обрывается на середине JSON, так что items не соответствуют сохранённому checksum. Проверка сработала правильно, и код приложения ошибки не содержит.
  Ссылки: `src/saved-cart.ts:1-80`, `README.md:1-80`, `событие`
- **Г2.** Альтернативная гипотеза: сервис профилей считает контрольную сумму по другой сериализации items (порядок ключей, пробелы, формат чисел), чем JSON.stringify в savedItems(). Тогда файл корректен, а расхождение возникает из-за формата.
  Ссылки: `src/saved-cart.ts:1-80`, `README.md:1-80`

Вопросы агента:

- Какое содержимое у storage/saved-cart.json в run load-09: совпадают ли items с checksum?
- Какой алгоритм и какая сериализация используются сервисом профилей при записи checksum?
- Менялся ли файл после записи сервисом профилей, и кто его последний записал?
- Почему в этом стенде вызывается saved=1: это ожидаемый сценарий или тестовый шаг нагрузчика?

Свидетельства, которые получил агент:

<details><summary>событие</summary>

```text
Error: Saved cart checksum mismatch
GET http://127.0.0.1:8080/api/cart?saved=1
заголовки: {"host":"127.0.0.1:8080","connection":"keep-alive","content-type":"application/json","x-run-id":"load-09","accept":"*/*","accept-language":"*","sec-fetch-mode":"cors","user-agent":"node","accept-encoding":"gzip, deflate"}
метки: {"route":"/api/cart","run_id":"load-09","request_id":"61af7465-7dd6-48da-b5f6-ee67827563b5"}, окружение lab, релиз 98cb5c9c4c88f90413600ca03a9c4a36f365e667
handled: true
стек приложения, последний кадр бросил ошибку:
  /app/src/server.ts:38 Server.?
    void Sentry.withIsolationScope(async (scope) => {
  /app/src/server.ts:82 ?
    url.searchParams.get("saved") === "1" ? savedItems() : [{ productId: 1, quantity: 1 }];
  /app/src/saved-cart.ts:11 savedItems
    if (checksum !== saved.checksum) throw new Error("Saved cart checksum mismatch");
```

</details>
<details><summary>src/saved-cart.ts:1-80</summary>

```text
  1  import { createHash } from "node:crypto";
  2  import { readFileSync } from "node:fs";
  3  import type { CartItem } from "./store.ts";
  4  
  5  type SavedCart = { items: CartItem[]; checksum: string };
  6  
  7  export function savedItems() {
  8    const file = new URL("../storage/saved-cart.json", import.meta.url);
  9    const saved = JSON.parse(readFileSync(file, "utf8")) as SavedCart;
 10    const checksum = createHash("sha256").update(JSON.stringify(saved.items)).digest("hex");
 11    if (checksum !== saved.checksum) throw new Error("Saved cart checksum mismatch");
 12    return saved.items;
 13  }
 14  
```

</details>
<details><summary>src/checkout.ts:1-80</summary>

```text
  1  import { calculateCart } from "./cart.ts";
  2  import { createOrder, type CartItem } from "./store.ts";
  3  
  4  export type Checkout = { items: CartItem[]; coupon?: string };
  5  
  6  export function checkout(input: Checkout) {
  7    const cart = calculateCart(input.items);
  8    const coupon = input.coupon!.trim().toUpperCase();
  9    const total = coupon === "WELCOME" ? Math.round(cart.total * 0.9) : cart.total;
 10    return createOrder(total);
 11  }
 12  
```

</details>
<details><summary>tests/application.test.ts:1-80</summary>

```text
  1  import { afterAll, beforeAll, describe, expect, test } from "vitest";
  2  import { spawn, type ChildProcess } from "node:child_process";
  3  import { mkdtemp, readFile, rm } from "node:fs/promises";
  4  import { tmpdir } from "node:os";
  5  import { join } from "node:path";
  6  import { once } from "node:events";
  7  
  8  let child: ChildProcess;
  9  let dir: string;
 10  let base: string;
 11  let logs = "";
 12  
 13  beforeAll(async () => {
 14    dir = await mkdtemp(join(tmpdir(), "incident-lab-test-"));
 15    child = spawn(process.execPath, ["src/server.ts"], {
 16      env: {
 17        ...process.env,
 18        DATA_DIR: dir,
 19        PORT: "0",
 20        HOST: "127.0.0.1",
 21        RELEASE: "test-sha",
 22        RUN_ID: "test-run",
 23        ENABLE_TEST_ERROR: "1",
 24      },
 25      stdio: ["ignore", "pipe", "pipe"],
 26    });
 27    child.stderr?.on("data", (chunk) => {
 28      logs += chunk.toString();
 29    });
 30    const startup = new Promise<void>((resolve, reject) => {
 31      const timer = setTimeout(() => reject(new Error(`Server startup timed out: ${logs}`)), 10000);
 32      child.once("exit", (code) => {
 33        clearTimeout(timer);
 34        reject(new Error(`Server exited ${code}: ${logs}`));
 35      });
 36      child.stdout?.on("data", (chunk) => {
 37        for (const line of chunk.toString().trim().split("\n")) {
 38          const message = JSON.parse(line);
 39          if (message.listening) {
 40            base = `http://127.0.0.1:${message.listening.port}`;
 41            clearTimeout(timer);
 42            resolve();
 43          }
 44        }
 45      });
 46    });
 47    await startup;
 48  });
 49  
 50  afterAll(async () => {
 51    if (child && child.exitCode === null) {
 52      const stopped = once(child, "exit");
 53      child.kill("SIGTERM");
 54      await stopped;
 55    }
 56    if (dir) await rm(dir, { recursive: true, force: true });
 57  });
 58  
 59  describe("running application", () => {
 60    test("serves the interface and identifies the running release", async () => {
 61      const page = await fetch(`${base}/`);
 62      expect(await page.text()).toContain("Магазин инженера");
 63      const response = await fetch(`${base}/health`);
 64      expect(await response.json()).toEqual({ status: "ok", release: "test-sha", runId: "test-run" });
 65      expect(response.headers.get("x-release")).toBe("test-sha");
 66    });
 67  
 68    test("returns active catalog products and a current cart", async () => {
 69      const catalog = await fetch(`${base}/api/products`).then((r) => r.json());
 70      expect(catalog.products).toHaveLength(3);
 71      const response = await fetch(`${base}/api/cart`);
 72      expect(response.status).toBe(200);
 73      expect(await response.json()).toMatchObject({ total: 240000 });
 74    });
 75  
 76    test("records actual SDK exceptions and successful traffic independently", async () => {
 77      const response = await fetch(`${base}/__test__/error`, {
 78        headers: { "x-run-id": "capture-test" },
 79      });
 80      expect(response.status).toBe(500);
```

</details>
<details><summary>src/server.ts:1-80</summary>

```text
  1  import { Sentry, writeRequest } from "./telemetry.ts";
  2  import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
  3  import { readFile } from "node:fs/promises";
  4  import { fileURLToPath } from "node:url";
  5  import { randomUUID } from "node:crypto";
  6  import { products, closeStore, orderCount } from "./store.ts";
  7  import { searchProducts } from "./search.ts";
  8  import { calculateCart } from "./cart.ts";
  9  import { checkout, type Checkout } from "./checkout.ts";
 10  import { savedItems } from "./saved-cart.ts";
 11  import { release, runId } from "./config.ts";
 12  
 13  function json(response: ServerResponse, status: number, body: unknown) {
 14    response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
 15    response.end(JSON.stringify(body));
 16  }
 17  
 18  async function body(request: IncomingMessage): Promise<unknown> {
 19    const parts: Buffer[] = [];
 20    let size = 0;
 21    for await (const part of request) {
 22      const buffer = Buffer.from(part);
 23      size += buffer.length;
 24      if (size > 65536) throw new Error("Request body exceeds limit");
 25      parts.push(buffer);
 26    }
 27    return JSON.parse(Buffer.concat(parts).toString("utf8"));
 28  }
 29  
 30  const assets: Record<string, [string, string]> = {
 31    "/": ["index.html", "text/html; charset=utf-8"],
 32    "/app.js": ["app.js", "text/javascript; charset=utf-8"],
 33    "/api.js": ["api.js", "text/javascript; charset=utf-8"],
 34    "/style.css": ["style.css", "text/css; charset=utf-8"],
 35  };
 36  
 37  const server = createServer((request, response) => {
 38    void Sentry.withIsolationScope(async (scope) => {
 39      const url = new URL(request.url || "/", "http://localhost");
 40      const requestId = randomUUID();
 41      const attempt = String(request.headers["x-run-id"] || runId).slice(0, 128);
 42      const started = performance.now();
 43      scope.setTags({ run_id: attempt, request_id: requestId, route: url.pathname });
 44      scope.addBreadcrumb({
 45        category: "http",
 46        message: `${request.method} ${url.pathname}`,
 47        level: "info",
 48      });
 49      response.setHeader("x-request-id", requestId);
 50      response.setHeader("x-release", release);
 51      response.on("finish", () => {
 52        if (url.pathname === "/health") return;
 53        writeRequest({
 54          timestamp: new Date().toISOString(),
 55          requestId,
 56          runId: attempt,
 57          release,
 58          method: request.method,
 59          path: url.pathname,
 60          status: response.statusCode,
 61          durationMs: Math.round(performance.now() - started),
 62        });
 63      });
 64      try {
 65        if (process.env.ENABLE_TEST_ERROR === "1" && url.pathname === "/__test__/error") {
 66          throw new Error("Telemetry probe");
 67        } else if (request.method === "GET" && assets[url.pathname]) {
 68          const [file, contentType] = assets[url.pathname];
 69          const content = await readFile(
 70            fileURLToPath(new URL(`../public/${file}`, import.meta.url)),
 71          );
 72          response.writeHead(200, { "content-type": contentType });
 73          response.end(content);
 74        } else if (request.method === "GET" && url.pathname === "/health") {
 75          json(response, 200, { status: "ok", release, runId });
 76        } else if (request.method === "GET" && url.pathname === "/api/products") {
 77          json(response, 200, { products: products() });
 78        } else if (request.method === "GET" && url.pathname === "/api/search") {
 79          json(response, 200, { products: searchProducts(url.searchParams) });
 80        } else if (request.method === "GET" && url.pathname === "/api/cart") {
```

</details>
<details><summary>README.md:1-80</summary>

```text
  1  <div align="center">
  2  
  3  <a href="https://hexlet.io/?utm_source=github&utm_medium=link&utm_campaign=incident-lab">
  4      <picture>
  5          <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Hexlet/brand-assets/master/images/svg/hexlet_wordmark_white_rus.svg">
  6          <img src="https://raw.githubusercontent.com/Hexlet/brand-assets/master/images/svg/hexlet_wordmark_primary_rus.svg" alt="Хекслет" height="64">
  7      </picture>
  8  </a>
  9  
 10  # Стенд для разбора инцидентов
 11  
 12  [![Check](https://github.com/hexlet-components/incident-lab/actions/workflows/check.yml/badge.svg)](https://github.com/hexlet-components/incident-lab/actions/workflows/check.yml)
 13  
 14  </div>
 15  
 16  Проект создаёт и поддерживает команда [Хекслета](https://hexlet.io/?utm_source=github&utm_medium=link&utm_campaign=incident-lab), образовательного проекта.
 17  
 18  Готовое приложение для проекта «Агент разбора инцидентов» программы «Инженерия AI-агентов для SDLC». Небольшой магазин позволяет просматривать каталог, искать товары, открывать корзину и оформлять заказ. Некоторые пользовательские операции завершаются ошибками. Агент должен исследовать реальные события, создать issue, исправить приложение и открыть PR.
 19  
 20  ## Свой репозиторий из шаблона
 21  
 22  Нажмите **Use this template → Create a new repository**. Выберите свой аккаунт GitHub и назовите репозиторий `incident-lab`. Создайте репозиторий и клонируйте его. В Settings → General → Features проверьте, что Issues включены. В Actions разрешите запуск workflows.
 23  
 24  Issue и PR создавайте в своём репозитории приложения. В PR ветка с исправлением направляется в `main` этого же репозитория. Самого агента пишите с нуля в отдельном репозитории на выбранном языке. Здесь нет готового кода агента.
 25  
 26  При использовании GitHub CLI задайте свой репозиторий по умолчанию. Выполните команды из его рабочей копии, заменив `YOUR_LOGIN` своим логином. В командах публикации передавайте `--repo YOUR_LOGIN/incident-lab`. Для HTTP API владельцем также должен быть ваш аккаунт.
 27  
 28  ʼʼʼsh
 29  gh repo set-default YOUR_LOGIN/incident-lab
 30  gh repo edit YOUR_LOGIN/incident-lab --enable-issues
 31  ʼʼʼ
 32  
 33  ## Запуск
 34  
 35  Потребуются Docker с Compose и `make`. Node и pnpm на хосте для запуска контейнера не нужны.
 36  
 37  ʼʼʼsh
 38  make up
 39  ʼʼʼ
 40  
 41  Откройте [магазин](http://localhost:8080). При занятом порте запустите `APP_PORT=8088 make up` и откройте `http://localhost:8088`.
 42  
 43  ʼʼʼsh
 44  make traffic
 45  make events
 46  ʼʼʼ
 47  
 48  Нагрузчик повторяет действия пользователя и печатает результаты, включая HTTP-статусы. Ошибки являются ожидаемым результатом исходной версии. Их наличие не останавливает нагрузчик. Он использует ту же функцию формирования поискового запроса, что и браузерный клиент.
 49  
 50  `make down` останавливает приложение, сохраняя данные. `make reset` останавливает его и удаляет только базу и журналы этого стенда. После сброса снова выполните `make up`.
 51  
 52  ## Локальные события
 53  
 54  Официальный Sentry SDK работает через собственный файловый транспорт. Облачный Sentry, сервер Sentry, аккаунт и токен не нужны. Значение DSN в коде служебное, сетевой транспорт заменён файловым.
 55  
 56  | Файл в каталоге var | Содержимое |
 57  | --- | --- |
 58  | events.jsonl | События SDK с исключениями, стеком, breadcrumbs и метками |
 59  | envelopes.jsonl | Исходные envelopes SDK в формате JSON, без разбора текстового протокола |
 60  | requests.jsonl | Успешные и неуспешные HTTP-запросы |
 61  | shop.sqlite | База приложения |
 62  
 63  Каталог _var/_ монтируется из рабочей копии и исключён из Git. Агент может читать файлы напрямую. Строка JSONL содержит одну запись. Фильтруйте события по `release` и метке `tags.run_id`. У запроса есть `requestId`, а у события метка `tags.request_id`. Отсутствие новых ошибок не доказывает исправление без успешного контрольного трафика.
 64  
 65  Идентификатор версии задавайте SHA кода. Значение `local` по умолчанию подходит только для знакомства со стендом.
 66  
 67  ʼʼʼsh
 68  RELEASE=$(git rev-parse HEAD) RUN_ID=browser-01 make up
 69  RUN_ID=attempt-01 make traffic
 70  ʼʼʼ
 71  
 72  Нагрузчик передаёт выбранный `runId` всем запросам текущего запуска. Если `RUN_ID` или `TRAFFIC_RUN_ID` не задан, он создаёт случайный идентификатор и печатает его в отчёте. Этот идентификатор записывается в события и журнал запросов. Переменная `RUN_ID` при запуске приложения служит меткой запросов из браузера без заголовка `x-run-id`. Проверки `/health` в журнал не записываются.
 73  
 74  Перед контрольным запуском закоммитьте изменения приложения. При незакоммиченных изменениях `git rev-parse HEAD` не описывает содержимое собранного образа. Каждый PR и отчёт проверки связывайте с точным SHA.
 75  
 76  ## Поведение приложения
 77  
 78  Цены хранятся в копейках. Каталог показывает только доступные товары. Поиск должен находить товар по части названия без учёта регистра. Сохранённая корзина может содержать товар, снятый с продажи; такой товар не должен мешать работе с остальными позициями и не включается в сумму. Заказ можно оформить без промокода. Промокод WELCOME уменьшает сумму на 10%. Сохранённую корзину вместе с контрольной суммой записывает сервис профилей в файл storage/saved-cart.json, приложение его не меняет. Если сумма не сходится, показывать эту корзину или подставлять вместо неё другую нельзя.
 79  
 80  Нагрузчик создаёт реальные запросы к приложению, а ошибки формирует само приложение. Точные причины и готовые исправления в журнал не добавляются.
```

</details>
<details><summary>tests/application.test.ts:81-160</summary>

```text
 81      const result = await response.json();
 82      const events = (await readFile(join(dir, "events.jsonl"), "utf8"))
 83        .trim()
 84        .split("\n")
 85        .map((line) => JSON.parse(line));
 86      const event = events.find((item) => item.event_id === result.eventId);
 87      expect(event).toMatchObject({
 88        release: "test-sha",
 89        tags: { run_id: "capture-test", route: "/__test__/error" },
 90      });
 91      expect(event.exception.values.at(-1).stacktrace.frames.length).toBeGreaterThan(0);
 92      expect(event.breadcrumbs.length).toBeGreaterThan(0);
 93      const requests = await readFile(join(dir, "requests.jsonl"), "utf8");
 94      expect(requests).toContain('"status":200');
 95      await expect
 96        .poll(
 97          async () =>
 98            (await readFile(join(dir, "requests.jsonl"), "utf8"))
 99              .trim()
100              .split("\n")
101              .map((line) => JSON.parse(line))
102              .find((record) => record.requestId === result.requestId),
103          { timeout: 2000 },
104        )
105        .toMatchObject({ status: 500, path: "/__test__/error", runId: "capture-test" });
106    });
107  
108    test("searches available catalog products using the server contract", async () => {
109      const response = await fetch(`${base}/api/search?q=${encodeURIComponent("книга")}`);
110      expect(response.status).toBe(200);
111      expect(await response.json()).toMatchObject({
112        products: [{ id: 1, name: "Книга об архитектуре" }],
113      });
114    });
115  
116    test("persists an order with a supported coupon and calculates money in kopecks", async () => {
117      const response = await fetch(`${base}/api/orders`, {
118        method: "POST",
119        headers: { "content-type": "application/json" },
120        body: JSON.stringify({ items: [{ productId: 1, quantity: 1 }], coupon: "WELCOME" }),
121      });
122      expect(response.status).toBe(201);
123      expect(await response.json()).toMatchObject({ id: 1, total: 216000 });
124      const count = await fetch(`${base}/api/orders/count`).then((result) => result.json());
125      expect(count.count).toBe(1);
126    });
127  
128    test("does not leak a previous request scope into the next exception", async () => {
129      const response = await fetch(`${base}/__test__/error`, {
130        headers: { "x-run-id": "second-run" },
131      });
132      const { eventId } = await response.json();
133      const events = (await readFile(join(dir, "events.jsonl"), "utf8"))
134        .trim()
135        .split("\n")
136        .map((line) => JSON.parse(line));
137      expect(events.find((item) => item.event_id === eventId)?.tags.run_id).toBe("second-run");
138    });
139  
140    test("returns 404 for unknown files without exposing source code", async () => {
141      const response = await fetch(`${base}/src/store.ts`);
142      expect(response.status).toBe(404);
143    });
144  });
145  
```

</details>
<details><summary>src/server.ts:81-160</summary>

```text
 81          const items =
 82            url.searchParams.get("saved") === "1" ? savedItems() : [{ productId: 1, quantity: 1 }];
 83          json(response, 200, calculateCart(items));
 84        } else if (request.method === "POST" && url.pathname === "/api/orders") {
 85          json(response, 201, checkout((await body(request)) as Checkout));
 86        } else if (request.method === "GET" && url.pathname === "/api/orders/count") {
 87          json(response, 200, { count: orderCount() });
 88        } else {
 89          json(response, 404, { error: "Not found" });
 90        }
 91      } catch (error) {
 92        const eventId = Sentry.captureException(error);
 93        await Sentry.flush(2000);
 94        json(response, 500, { error: "Операция не выполнена", eventId, requestId });
 95      }
 96    }).catch((error: unknown) => {
 97      console.error(error);
 98      if (!response.headersSent) json(response, 503, { error: "Telemetry unavailable" });
 99      else response.end();
100    });
101  });
102  
103  server.listen(Number(process.env.PORT || 8080), process.env.HOST || "127.0.0.1", () => {
104    console.log(JSON.stringify({ listening: server.address(), release, runId }));
105  });
106  
107  function stop() {
108    server.close(() => {
109      void Sentry.close(2000).finally(() => {
110        closeStore();
111      });
112    });
113  }
114  process.once("SIGTERM", stop);
115  process.once("SIGINT", stop);
116  
```

</details>
<details><summary>src/cart.ts:1-80</summary>

```text
  1  import { findProduct, type CartItem } from "./store.ts";
  2  
  3  export function calculateCart(items: CartItem[]) {
  4    const lines = items.map((item) => {
  5      const product = findProduct(item.productId)!;
  6      return {
  7        productId: item.productId,
  8        name: product.name,
  9        quantity: item.quantity,
 10        subtotal: product.price * item.quantity,
 11      };
 12    });
 13    return { lines, total: lines.reduce((sum, line) => sum + line.subtotal, 0) };
 14  }
 15  
```

</details>
