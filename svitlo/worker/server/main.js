// Запуск бота на власному сервері: HTTP за nginx, база SQLite у файлі, перевірка графіків кожні 5 хв.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import worker, { SvitloBot } from "../src/index.js";
import { createDurable } from "./runtime.js";
import { fileSql } from "./sqlite.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const publicDir = join(here, "..", "public");
const port = Number(process.env.PORT || 8097);
const host = process.env.HOST || "127.0.0.1";
const dbPath = process.env.DB_PATH || join(here, "..", "data", "bot.sqlite");
const TYPES = { ".html": "text/html; charset=utf-8", ".jpg": "image/jpeg", ".png": "image/png", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".ico": "image/x-icon" };

const env = { ...process.env };
const sql = fileSql(dbPath);
const durable = createDurable(SvitloBot, env, sql);
env.BOT = durable.namespace;
env.ASSETS = { fetch: serveAsset };

async function serveAsset(request) {
  const path = new URL(request.url).pathname;
  const file = normalize(join(publicDir, path === "/" ? "index.html" : path));
  if (!file.startsWith(publicDir)) return new Response("not found", { status: 404 });
  try {
    const body = await readFile(file);
    return new Response(body, { headers: { "Content-Type": TYPES[extname(file)] || "application/octet-stream" } });
  } catch {
    return new Response("not found", { status: 404 });
  }
}

const server = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const proto = req.headers["x-forwarded-proto"] || "http";
    const url = `${proto}://${req.headers.host || "localhost"}${req.url}`;
    const method = req.method || "GET";
    const request = new Request(url, {
      method,
      headers: Object.entries(req.headers).filter(([, v]) => typeof v === "string"),
      body: method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks),
    });
    const response = await worker.fetch(request, env);
    const headers = {};
    for (const [key, value] of response.headers) if (key !== "set-cookie") headers[key] = value;
    const cookies = response.headers.getSetCookie();
    if (cookies.length) headers["set-cookie"] = cookies;
    res.writeHead(response.status, headers);
    res.end(method === "HEAD" ? undefined : Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error("http:", error);
    if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("error");
  }
});

// Як cron "*/5 * * * *" у Cloudflare: рівно на 0, 5, 10… хвилині.
function scheduleTick() {
  const period = 5 * 60 * 1000;
  setTimeout(async () => {
    scheduleTick();
    try {
      await worker.scheduled({}, env, durable.ctx);
    } catch (error) {
      console.error("tick:", error);
    }
  }, period - (Date.now() % period) + 1000);
}

server.listen(port, host, () => {
  console.log(`svitlo bot on http://${host}:${port}, db ${dbPath}`);
  if (process.env.DISABLE_CRON !== "1") scheduleTick();
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    durable.stop();
    server.close(() => {
      sql.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
