/**
 * Лічильник переглядів сайту Андріївської гімназії.
 *
 * НАВІЩО. Сайт лежить на GitHub Pages — журналів сервера там немає, тож
 * статистику збирає цей воркер. Браузер після відкриття сторінки надсилає
 * сюди її адресу, а воркер додає одиницю до лічильника в базі D1.
 *
 * ЩО ЗБЕРІГАЄМО — і чого НЕ зберігаємо.
 *   Зберігаємо лише агрегати: «день · сторінка · країна · область → кількість».
 *   IP-адресу, місто, браузер, cookies — НЕ зберігаємо й не ставимо.
 *   Область пишемо тільки для України; для інших країн — лише країну.
 *   Частина родин гімназії лишилася на окупованій території, тому точніших
 *   даних про розташування відвідувачів у базі бути не повинно.
 *
 * ТРИ МАРШРУТИ.
 *   POST /p           — «перегляд»: тіло запиту — шлях сторінки (/novyny/...).
 *   GET  /n           — загальні лічильники новин для карток: { "/novyny/x/": 312 }.
 *                       Публічний, кешується на 5 хвилин. Географії тут НЕМАЄ.
 *   GET  /api/report  — повний звіт для сторінки статистики в адмінпанелі.
 *                       Потрібен GitHub-токен людини з правом запису в репозиторій
 *                       (той самий, з яким вона заходить в адмінпанель).
 *
 * Короткі назви /p і /n — навмисні: блокувальники реклами часто ріжуть
 * запити з «stats», «hit», «track», «counter» в адресі.
 *
 * НАЛАШТУВАННЯ — tools/stats-worker/README.md.
 */

// Шлях сторінки: лише латиниця, цифри, дефіс і скісна риска. Усе інше
// (кирилиця, параметри, #якорі) відкидаємо — так у базу не потрапить сміття.
const PATH_RE = /^\/[a-z0-9\-\/]{0,180}$/;

// Роботи, які виконують JavaScript (headless-браузери, превʼю месенджерів).
const BOT_RE = /bot|crawl|spider|slurp|headless|preview|lighthouse|pagespeed|facebookexternalhit|telegram/i;

const PUBLIC_CACHE_SECONDS = 300;   // /n — 5 хвилин
const AUTH_CACHE_SECONDS = 600;     // перевірка GitHub-токена — 10 хвилин

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const allowed = allowedOrigins(env);
    const cors = corsHeaders(allowed.includes(origin) ? origin : allowed[0]);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...cors, "Access-Control-Max-Age": "86400" } });
    }

    try {
      if (url.pathname === "/p" && request.method === "POST") {
        return await handleHit(request, env, cors, origin, allowed);
      }
      if (url.pathname === "/n" && request.method === "GET") {
        return await handleNewsCounts(request, env, ctx, cors);
      }
      if (url.pathname === "/api/report" && request.method === "GET") {
        return await handleReport(request, url, env, ctx, cors);
      }
    } catch (e) {
      // Помилку бази не показуємо відвідувачу — лише в журнал воркера.
      console.error("pulse-worker:", e && e.stack ? e.stack : e);
      return json({ error: "internal" }, 500, cors);
    }

    return new Response("Лічильник переглядів. Маршрути: POST /p, GET /n, GET /api/report", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", ...cors },
    });
  },
};

/* ------------------------------------------------------------------ */
/*  POST /p — записати перегляд                                       */
/* ------------------------------------------------------------------ */

async function handleHit(request, env, cors, origin, allowed) {
  // Чужі сайти не можуть «накручувати» лічильник із браузера своїх
  // відвідувачів. (Від запиту з curl це не захищає — і не мусить: ціна
  // помилки — неточна цифра на картці новини, а не витік даних.)
  if (!allowed.includes(origin)) return new Response(null, { status: 403, headers: cors });

  const ua = request.headers.get("User-Agent") || "";
  if (!ua || BOT_RE.test(ua)) return new Response(null, { status: 204, headers: cors });

  let path = (await request.text()).trim().toLowerCase();
  if (path.length > 200) return new Response(null, { status: 400, headers: cors });
  // /novyny/x і /novyny/x/ — одна сторінка
  if (path !== "/" && !path.endsWith("/") && !/\.[a-z0-9]+$/.test(path)) path += "/";
  if (!PATH_RE.test(path)) return new Response(null, { status: 400, headers: cors });

  const cf = request.cf || {};
  const country = /^[A-Z]{2}$/.test(cf.country || "") ? cf.country : "XX";
  // Cloudflare віддає код області за ISO 3166-2 без префікса країни
  // («23» для Запорізької). Тримаємо формат «UA-23», щоб не плутати.
  let region = "-";
  if (country === "UA") {
    const code = String(cf.regionCode || "").replace(/^UA-/, "");
    region = /^[0-9]{2}$/.test(code) ? "UA-" + code : "UA-??";
  }

  // День за київським часом: перегляд о 00:30 має потрапити в «сьогодні».
  const day = kyivDay(new Date());

  await env.DB.prepare(
    `INSERT INTO hits (day, path, country, region, n) VALUES (?1, ?2, ?3, ?4, 1)
     ON CONFLICT(day, path, country, region) DO UPDATE SET n = n + 1`
  ).bind(day, path, country, region).run();

  return new Response(null, { status: 204, headers: cors });
}

/* ------------------------------------------------------------------ */
/*  GET /n — загальні лічильники новин (публічно)                       */
/* ------------------------------------------------------------------ */

async function handleNewsCounts(request, env, ctx, cors) {
  const cache = caches.default;
  const cacheKey = new Request(new URL("/n", request.url).toString(), { method: "GET" });

  let cached = await cache.match(cacheKey);
  if (cached) {
    // CORS-заголовки кешованої відповіді могли бути для іншого походження
    const res = new Response(cached.body, cached);
    Object.entries(cors).forEach(([k, v]) => res.headers.set(k, v));
    return res;
  }

  // Лише сторінки окремих новин; рубрики й сторінки пагінації не потрібні.
  const { results } = await env.DB.prepare(
    `SELECT path, SUM(n) AS total FROM hits
     WHERE path LIKE '/novyny/%'
     GROUP BY path`
  ).all();

  const counts = {};
  for (const row of results || []) counts[row.path] = row.total;

  const res = json(counts, 200, {
    ...cors,
    "Cache-Control": `public, max-age=${PUBLIC_CACHE_SECONDS}`,
  });
  ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}

/* ------------------------------------------------------------------ */
/*  GET /api/report — повний звіт (лише для редакторів сайту)           */
/* ------------------------------------------------------------------ */

async function handleReport(request, url, env, ctx, cors) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "").trim();
  if (!token) return json({ error: "no-token" }, 401, cors);

  const access = await checkGithubAccess(token, env, ctx);
  if (access === "invalid") return json({ error: "invalid-token" }, 401, cors);
  if (access !== "ok") return json({ error: "forbidden" }, 403, cors);

  const days = clampInt(url.searchParams.get("days"), 1, 366, 30);
  const today = kyivDay(new Date());
  const from = kyivDay(new Date(Date.now() - (days - 1) * 86400000));

  const q = (sql) => env.DB.prepare(sql).bind(from, today).all().then((r) => r.results || []);

  const [daily, pages, regions, countries] = await Promise.all([
    q(`SELECT day, SUM(n) AS n FROM hits WHERE day BETWEEN ?1 AND ?2 GROUP BY day ORDER BY day`),
    q(`SELECT path, SUM(n) AS n FROM hits WHERE day BETWEEN ?1 AND ?2 GROUP BY path ORDER BY n DESC LIMIT 25`),
    q(`SELECT region, SUM(n) AS n FROM hits WHERE day BETWEEN ?1 AND ?2 AND country = 'UA' GROUP BY region ORDER BY n DESC`),
    q(`SELECT country, SUM(n) AS n FROM hits WHERE day BETWEEN ?1 AND ?2 GROUP BY country ORDER BY n DESC`),
  ]);

  const total = daily.reduce((s, r) => s + r.n, 0);

  return json(
    { from, to: today, days, total, daily, pages, regions, countries },
    200,
    { ...cors, "Cache-Control": "private, no-store" }
  );
}

/**
 * Чи має власник токена право запису в репозиторій сайту.
 * Право запису = доступ до адмінпанелі, тож і статистику бачать ті самі люди.
 * Результат кешуємо на 10 хвилин за хешем токена (сам токен ніде не пишемо),
 * щоб не питати GitHub при кожному перемиканні періоду.
 */
async function checkGithubAccess(token, env, ctx) {
  const hash = await sha256(token);
  const cache = caches.default;
  const key = new Request(`https://pulse-auth.internal/${hash}`);

  const hit = await cache.match(key);
  if (hit) return hit.text();

  const res = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "gymnasium-pulse-worker",
    },
  });

  let verdict;
  if (res.status === 401) verdict = "invalid";
  else if (!res.ok) verdict = "forbidden";
  else {
    const repo = await res.json();
    verdict = repo.permissions && repo.permissions.push ? "ok" : "forbidden";
  }

  // Помилковий токен не кешуємо: людина могла просто перезайти.
  if (verdict !== "invalid") {
    ctx.waitUntil(cache.put(key, new Response(verdict, {
      headers: { "Cache-Control": `max-age=${AUTH_CACHE_SECONDS}` },
    })));
  }
  return verdict;
}

/* ------------------------------------------------------------------ */
/*  Допоміжне                                                          */
/* ------------------------------------------------------------------ */

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin || "",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    Vary: "Origin",
  };
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function kyivDay(date) {
  // en-CA дає формат РРРР-ММ-ДД
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv" }).format(date);
}

function clampInt(value, min, max, fallback) {
  const n = parseInt(value, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
