// Запуск того самого коду бота на звичайному сервері (Node.js), без Cloudflare.
// Тут імітуються три речі Cloudflare: база Durable Object (SQLite у файлі),
// будильник alarm і cron раз на 5 хвилин. Повідомлення з Telegram бот забирає сам
// (long polling), тож серверу не потрібні домен і відкритий порт.
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { SvitloBot } from "../src/bot.js";
import worker from "../src/index.js";
import { createTelegram } from "../src/telegram.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const PUBLIC_DIR = resolve(HERE, "../public");
export const UPDATES = ["message", "callback_query", "my_chat_member"];
const CRON_MS = 5 * 60 * 1000;
const POLL_TIMEOUT_S = 25;
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
};

// Те саме API, що й ctx.storage.sql у Durable Object: exec(query, ...bindings).
export function fileSql(path) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  return {
    exec(query, ...bindings) {
      const statement = db.prepare(query);
      const rows = statement.columns().length ? statement.all(...bindings).map((row) => ({ ...row })) : (statement.run(...bindings), []);
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`Expected one row, got ${rows.length}`);
          return rows[0];
        },
      };
    },
    close() {
      if (db.isOpen) db.close();
    },
  };
}

// Як alarm у Durable Object: один будильник, новий замінює старий, виклики не накладаються.
export function createAlarms(run, log = console) {
  let timer = null;
  let at = null;
  let running = Promise.resolve();
  let stopped = false;
  const fire = () => {
    timer = null;
    at = null;
    running = running.then(async () => {
      if (stopped) return;
      try {
        await run();
      } catch (error) {
        log.error("alarm failed:", error?.message || error);
      }
    });
  };
  return {
    async setAlarm(time) {
      if (stopped) return;
      if (timer) clearTimeout(timer);
      at = Number(time instanceof Date ? time.getTime() : time);
      timer = setTimeout(fire, Math.max(0, at - Date.now()));
    },
    async getAlarm() {
      return at;
    },
    async deleteAlarm() {
      if (timer) clearTimeout(timer);
      timer = null;
      at = null;
    },
    idle: () => running,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      at = null;
    },
  };
}

// Скільки чекати до наступної п'ятої хвилини (як cron "*/5 * * * *").
export function nextCronDelay(now = new Date()) {
  return CRON_MS - (now.getTime() % CRON_MS);
}

export function configFromEnv(source = process.env) {
  const mode = String(source.SVITLO_MODE || "standby").trim();
  if (!["standby", "live"].includes(mode)) throw new Error(`SVITLO_MODE має бути standby або live, а не "${mode}"`);
  const updates = String(source.TELEGRAM_UPDATES || "polling").trim();
  if (mode === "live" && !String(source.TELEGRAM_TOKEN || "").trim()) throw new Error("Для SVITLO_MODE=live потрібен TELEGRAM_TOKEN");
  const env = {};
  for (const key of ["TELEGRAM_TOKEN", "WEBHOOK_SECRET", "IMPORT_SECRET", "ADMIN_CHAT_ID", "PUBLIC_URL", "TELEGRAM_API"]) {
    const value = String(source[key] ?? "").trim();
    if (value) env[key] = value;
  }
  return {
    mode,
    polling: mode === "live" && updates === "polling",
    cron: mode === "live",
    port: Number(source.PORT) || 8787,
    host: String(source.HOST || "127.0.0.1"),
    dataDir: String(source.DATA_DIR || resolve(HERE, "../data")),
    env,
  };
}

export async function createHost({ env = {}, dataDir, fetcher = (url, init) => fetch(url, init), log = console, publicDir = PUBLIC_DIR } = {}) {
  const sql = fileSql(join(dataDir, "svitlo.db"));
  let bot = null;
  const alarms = createAlarms(() => bot.alarm(), log);
  const pending = new Set();
  const ctx = {
    storage: { sql, setAlarm: alarms.setAlarm, getAlarm: alarms.getAlarm, deleteAlarm: alarms.deleteAlarm },
    blockConcurrencyWhile: (fn) => fn(),
  };
  const workerEnv = { ...env };
  bot = new SvitloBot(ctx, workerEnv, { telegram: createTelegram(workerEnv, fetcher) });
  const stub = { fetch: (url, init) => bot.fetch(new Request(url, init)) };
  workerEnv.BOT = { idFromName: (name) => name, get: () => stub };
  workerEnv.ASSETS = { fetch: (request) => serveStatic(publicDir, request) };

  const state = {
    polling: false,
    cron: false,
    lastPollAt: "",
    pollError: "",
    lastCronAt: "",
    startedAt: new Date().toISOString(),
  };
  let stopped = false;
  let pollAbort = null;
  let cronTimer = null;
  let server = null;

  async function handle(request) {
    const url = new URL(request.url);
    if (url.pathname === "/host/status") return Response.json(status());
    return worker.fetch(request, workerEnv);
  }

  function status() {
    return { mode: state.polling || state.cron ? "live" : "standby", ...state };
  }

  async function telegramCall(method, payload, signal) {
    const base = String(workerEnv.TELEGRAM_API || "https://api.telegram.org").replace(/\/+$/, "");
    const response = await fetcher(`${base}/bot${workerEnv.TELEGRAM_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
    return (await response.json().catch(() => null)) ?? { ok: false, error_code: response.status, description: `HTTP ${response.status}` };
  }

  // Один запит getUpdates: передає оновлення боту і запам'ятовує, де зупинились.
  async function pollOnce({ timeout = 0, signal } = {}) {
    const offset = Number(bot.store.metaGet("tg_offset") || 0);
    let answer;
    try {
      answer = await telegramCall("getUpdates", { offset, timeout, allowed_updates: UPDATES }, signal);
    } catch (error) {
      if (signal?.aborted) return { ok: true, updates: 0 };
      state.pollError = `Telegram недоступний: ${String(error?.message || error).slice(0, 200)}`;
      return { ok: false, updates: 0 };
    }
    state.lastPollAt = new Date().toISOString();
    if (!answer.ok) {
      const conflict = answer.error_code === 409;
      state.pollError = conflict
        ? "Telegram ще надсилає оновлення на webhook (Cloudflare). Спершу приберіть webhook."
        : `getUpdates: ${String(answer.description || "помилка").slice(0, 200)}`;
      return { ok: false, conflict, updates: 0, retryAfter: Number(answer.parameters?.retry_after) || 0 };
    }
    state.pollError = "";
    const updates = Array.isArray(answer.result) ? answer.result : [];
    for (const update of updates) {
      // bot.fetch сам ловить помилки, тож зламане оновлення не зупиняє інші.
      const job = stub.fetch("https://bot.internal/telegram", {
        method: "POST",
        body: JSON.stringify(update),
        headers: { "Content-Type": "application/json" },
      });
      pending.add(job);
      try {
        await job;
      } catch (error) {
        log.error("update failed:", error?.message || error);
      } finally {
        pending.delete(job);
      }
      bot.store.metaSet("tg_offset", String(Number(update.update_id) + 1));
    }
    return { ok: true, updates: updates.length };
  }

  async function pollLoop() {
    state.polling = true;
    let pause = 1000;
    let first = true; // перший запит без очікування: одразу видно, що зв'язок з Telegram є
    while (!stopped && state.polling) {
      pollAbort = new AbortController();
      const result = await pollOnce({ timeout: first ? 0 : POLL_TIMEOUT_S, signal: pollAbort.signal });
      first = false;
      if (stopped || !state.polling) break;
      if (result.ok) {
        pause = 1000;
        continue;
      }
      if (result.conflict) log.warn(state.pollError);
      else log.warn("polling:", state.pollError);
      const wait = result.retryAfter ? result.retryAfter * 1000 : pause;
      pause = Math.min(pause * 2, 30_000);
      await sleep(wait);
    }
  }

  function scheduleCron() {
    if (stopped || !state.cron) return;
    cronTimer = setTimeout(async () => {
      state.lastCronAt = new Date().toISOString();
      const waits = [];
      try {
        await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now() }, workerEnv, { waitUntil: (promise) => waits.push(promise) });
        await Promise.allSettled(waits);
      } catch (error) {
        log.error("cron failed:", error?.message || error);
      }
      scheduleCron();
    }, nextCronDelay());
  }

  function start({ polling = false, cron = false } = {}) {
    if (cron) {
      state.cron = true;
      scheduleCron();
    }
    if (polling) pollLoop().catch((error) => log.error("polling stopped:", error?.message || error));
  }

  function listen(port, hostname = "127.0.0.1") {
    server = createServer((req, res) => {
      toRequest(req, port, hostname)
        .then(handle)
        .then((response) => writeResponse(res, response))
        .catch((error) => {
          log.error("http failed:", error?.message || error);
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("server error");
        });
    });
    return new Promise((done) => server.listen(port, hostname, () => done(server)));
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    state.polling = false;
    state.cron = false;
    pollAbort?.abort();
    if (cronTimer) clearTimeout(cronTimer);
    alarms.stop();
    if (server) await new Promise((done) => server.close(() => done()));
    await Promise.allSettled([...pending]);
    sql.close();
  }

  return { bot, env: workerEnv, handle, pollOnce, start, listen, status, stop, idle: alarms.idle };
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

function serveStatic(root, request) {
  const url = new URL(request.url);
  let path;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return notFound();
  }
  if (path.endsWith("/")) path += "index.html";
  const base = resolve(root);
  const file = normalize(join(base, path));
  if (file !== base && !file.startsWith(base + sep)) return notFound();
  try {
    if (!statSync(file).isFile()) return notFound();
    return new Response(readFileSync(file), {
      headers: { "Content-Type": TYPES[extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": "public, max-age=300" },
    });
  } catch {
    return notFound();
  }
}

function notFound() {
  return new Response("not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

async function toRequest(req, port, hostname) {
  const host = req.headers.host || `${hostname}:${port}`;
  const proto = String(req.headers["x-forwarded-proto"] || "http").split(",")[0].trim();
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    else if (value != null) headers.set(key, value);
  }
  const init = { method: req.method, headers };
  if (!["GET", "HEAD"].includes(req.method)) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    init.body = Buffer.concat(chunks);
  }
  return new Request(`${proto}://${host}${req.url}`, init);
}

async function writeResponse(res, response) {
  const headers = {};
  response.headers.forEach((value, key) => {
    if (key !== "set-cookie") headers[key] = value;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) headers["set-cookie"] = cookies;
  res.writeHead(response.status, headers);
  res.end(Buffer.from(await response.arrayBuffer()));
}
