import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configFromEnv, createAlarms, createHost, fileSql, nextCronDelay } from "../server/host.js";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "svitlo-host-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const quiet = { info() {}, warn() {}, error() {} };

// Telegram без мережі: getUpdates віддає наступну пачку з updates, решта методів відповідає ok.
function fakeTelegram(batches = [], { conflict = false } = {}) {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    const method = String(url).split("/").pop();
    const payload = init.body ? JSON.parse(init.body) : {};
    calls.push({ method, payload });
    let body = { ok: true, result: true };
    if (method === "getUpdates") {
      await new Promise((resolve) => setTimeout(resolve, 5)); // як справжня мережа: відповідь приходить не миттєво
      body = conflict
        ? { ok: false, error_code: 409, description: "Conflict: can't use getUpdates method while webhook is active" }
        : { ok: true, result: batches.shift() || [] };
    }
    if (method === "sendMessage") body = { ok: true, result: { message_id: 1 } };
    return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  };
  return { calls, fetcher };
}

async function host(t, extra = {}) {
  const dataDir = tempDir(t);
  const telegram = extra.telegram || fakeTelegram();
  const made = await createHost({
    env: { TELEGRAM_TOKEN: "T", IMPORT_SECRET: "imp", ADMIN_CHAT_ID: "1", ...extra.env },
    dataDir,
    fetcher: telegram.fetcher,
    log: quiet,
  });
  t.after(() => made.stop());
  return { host: made, telegram, dataDir };
}

test("fileSql keeps data on disk between restarts", (t) => {
  const path = join(tempDir(t), "bot.db");
  const first = fileSql(path);
  first.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
  first.exec("INSERT INTO meta VALUES (?, ?)", "a", "1");
  first.close();
  const second = fileSql(path);
  assert.equal(second.exec("SELECT value FROM meta WHERE key = ?", "a").one().value, "1");
  assert.deepEqual(second.exec("SELECT * FROM meta").toArray(), [{ key: "a", value: "1" }]);
  second.close();
});

test("alarms: the latest setAlarm wins and runs once", async () => {
  const runs = [];
  const alarms = createAlarms(async () => runs.push(Date.now()));
  await alarms.setAlarm(Date.now() + 200);
  await alarms.setAlarm(Date.now() + 10);
  assert.ok(await alarms.getAlarm());
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(runs.length, 1);
  assert.equal(await alarms.getAlarm(), null);
  alarms.stop();
});

test("alarms: deleteAlarm cancels and a slow alarm never overlaps the next", async () => {
  let running = 0;
  let overlap = false;
  let count = 0;
  const alarms = createAlarms(async () => {
    running += 1;
    if (running > 1) overlap = true;
    count += 1;
    if (count === 1) await alarms.setAlarm(Date.now());
    await new Promise((resolve) => setTimeout(resolve, 40));
    running -= 1;
  });
  await alarms.setAlarm(Date.now());
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(count, 2);
  assert.equal(overlap, false);
  await alarms.setAlarm(Date.now() + 30);
  await alarms.deleteAlarm();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(count, 2);
  alarms.stop();
});

test("nextCronDelay lines up with every fifth minute", () => {
  assert.equal(nextCronDelay(new Date("2026-12-18T18:03:30.000Z")), 90_000);
  assert.equal(nextCronDelay(new Date("2026-12-18T18:05:00.000Z")), 300_000);
  assert.equal(nextCronDelay(new Date("2026-12-18T18:09:59.500Z")), 500);
});

test("configFromEnv: standby by default, live needs the bot token", () => {
  const standby = configFromEnv({});
  assert.equal(standby.mode, "standby");
  assert.equal(standby.polling, false);
  assert.equal(standby.cron, false);
  assert.equal(standby.port, 8787);
  assert.equal(standby.host, "127.0.0.1");
  assert.throws(() => configFromEnv({ SVITLO_MODE: "live" }), /TELEGRAM_TOKEN/);
  const live = configFromEnv({ SVITLO_MODE: "live", TELEGRAM_TOKEN: "T", ADMIN_CHAT_ID: "5", PORT: "9000", DATA_DIR: "/d" });
  assert.equal(live.polling, true);
  assert.equal(live.cron, true);
  assert.equal(live.port, 9000);
  assert.equal(live.dataDir, "/d");
  assert.equal(live.env.ADMIN_CHAT_ID, "5");
  assert.throws(() => configFromEnv({ SVITLO_MODE: "fast" }), /SVITLO_MODE/);
});

test("http: health, landing page, no path escape", async (t) => {
  const { host: made } = await host(t);
  const health = await made.handle(new Request("http://local/health"));
  assert.equal(health.status, 200);
  const body = await health.json();
  assert.equal(body.ok, true);
  assert.equal(body.users, 0);
  const page = await made.handle(new Request("http://local/"));
  assert.equal(page.status, 200);
  assert.match(page.headers.get("Content-Type"), /text\/html/);
  assert.match(await page.text(), /volunsvitlo_bot/);
  const escape = await made.handle(new Request("http://local/%2e%2e/package.json"));
  assert.equal(escape.status, 404);
  const status = await made.handle(new Request("http://local/host/status"));
  assert.equal((await status.json()).polling, false);
});

test("http: import and export need the secret and keep the data", async (t) => {
  const { host: made } = await host(t);
  const denied = await made.handle(new Request("http://local/import", { method: "POST", body: "{}" }));
  assert.equal(denied.status, 403);
  const dump = {
    version: 2,
    addresses: [{ id: 3, city: "Луцьк", street: "Волі", house: "44а", queue: 2, subqueue: 1, chat_id: "10", created_at: "2026-10-01T00:00:00Z", label: "Дім", muted: 0 }],
    states: [],
    dialogs: [],
    users: [{ chat_id: "10", first_name: "Оля", last_name: "", username: "", language: "", first_seen: "2026-10-01T00:00:00Z", last_seen: "2026-10-01T00:00:00Z", actions: 3, blocked: 0 }],
    meta: [{ key: "last_check", value: "2026-12-18T18:00:00.000Z" }],
  };
  const imported = await made.handle(new Request("http://local/import", { method: "POST", body: JSON.stringify(dump), headers: { "X-Import-Secret": "imp" } }));
  assert.equal((await imported.json()).addresses, 1);
  const exported = await made.handle(new Request("http://local/export", { method: "POST", headers: { "X-Import-Secret": "imp" } }));
  const back = await exported.json();
  assert.deepEqual(back.addresses, dump.addresses);
  assert.deepEqual(back.users, dump.users);
});

test("data survives a restart of the host", async (t) => {
  const dataDir = tempDir(t);
  const first = await createHost({ env: { IMPORT_SECRET: "imp" }, dataDir, fetcher: fakeTelegram().fetcher, log: quiet });
  first.bot.store.savePlace("Луцьк", "Волі", "1", "10");
  first.stop();
  const second = await createHost({ env: { IMPORT_SECRET: "imp" }, dataDir, fetcher: fakeTelegram().fetcher, log: quiet });
  t.after(() => second.stop());
  assert.equal(second.bot.store.countAddresses(), 1);
});

test("polling hands updates to the bot and remembers the offset", async (t) => {
  const telegram = fakeTelegram([
    [{ update_id: 41, message: { message_id: 7, chat: { id: 10 }, from: { first_name: "Оля" }, text: "/start" } }],
    [],
  ]);
  const { host: made } = await host(t, { telegram });
  const first = await made.pollOnce();
  assert.equal(first.updates, 1);
  const sent = telegram.calls.filter((call) => call.method === "sendMessage");
  assert.ok(sent.length >= 1);
  assert.equal(sent[0].payload.chat_id, "10");
  assert.equal(made.bot.store.metaGet("tg_offset"), "42");
  assert.equal(made.bot.store.getUser("10").first_name, "Оля");
  await made.pollOnce();
  const polls = telegram.calls.filter((call) => call.method === "getUpdates");
  assert.equal(polls[1].payload.offset, 42);
  assert.deepEqual(polls[0].payload.allowed_updates, ["message", "callback_query", "my_chat_member"]);
});

test("polling while a webhook is still set reports it and does not crash", async (t) => {
  const telegram = fakeTelegram([], { conflict: true });
  const { host: made } = await host(t, { telegram });
  const result = await made.pollOnce();
  assert.equal(result.ok, false);
  assert.equal(result.conflict, true);
  assert.match(made.status().pollError, /webhook/i);
});

test("a broken update is skipped, not retried forever", async (t) => {
  const telegram = fakeTelegram([[{ update_id: 5, callback_query: { id: "q", data: "show:999", message: { message_id: 1, chat: { id: 10 } }, from: {} } }]]);
  const { host: made } = await host(t, { telegram });
  await made.pollOnce();
  assert.equal(made.bot.store.metaGet("tg_offset"), "6");
});

test("live polling answers at once on start, then switches to long polling", async (t) => {
  const telegram = fakeTelegram([[], []]);
  const { host: made } = await host(t, { telegram });
  made.start({ polling: true, cron: false });
  for (let i = 0; i < 50 && !made.status().lastPollAt; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(made.status().lastPollAt, "перший запит до Telegram має повернутися одразу");
  assert.equal(made.status().pollError, "");
  for (let i = 0; i < 50 && telegram.calls.filter((c) => c.method === "getUpdates").length < 2; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const polls = telegram.calls.filter((call) => call.method === "getUpdates");
  assert.equal(polls[0].payload.timeout, 0);
  assert.equal(polls[1].payload.timeout, 25);
});

test("standby host never talks to Telegram on its own", async (t) => {
  const telegram = fakeTelegram();
  const { host: made } = await host(t, { telegram });
  made.start({ polling: false, cron: false });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(telegram.calls.length, 0);
});

test("full cycle on the host: cron tick reads the chart in steps and notifies", async (t) => {
  const png = readFileSync(new URL("../../tests/fixtures/today.png", import.meta.url));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const text = String(url);
    if (text.includes("option_key=pw_gpv_image_today")) return Response.json({ "hydra:member": [{ option_key: "pw_gpv_image_today", value: "/media/today.png", date: "2026-12-18T10:00:00+00:00" }] });
    if (text.includes("option_key=pw_gpv_image_tomorrow")) return Response.json({ "hydra:member": [{ option_key: "pw_gpv_image_tomorrow", value: "" }] });
    if (text.endsWith("/media/today.png")) return new Response(png);
    return new Response("not found", { status: 404 });
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const telegram = fakeTelegram();
  const { host: made } = await host(t, { telegram });
  made.bot.store.touchUser("10", { first_name: "Оля" });
  const id = made.bot.store.savePlace("Луцьк", "Волі", "44а", "10");
  made.bot.store.setQueue(id, 2, 2);
  const tick = await made.handle(new Request("http://local/tick", { method: "POST", headers: { "X-Import-Secret": "imp" } }));
  assert.equal(tick.status, 200);
  for (let i = 0; i < 400 && !made.bot.store.metaGet("last_check"); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  const health = await (await made.handle(new Request("http://local/health"))).json();
  assert.equal(health.lastError, "");
  assert.ok(health.lastCheck, "sync finished");
  assert.ok(Array.isArray(health.sample22));
  const notices = telegram.calls.filter((call) => call.method === "sendMessage" && call.payload.chat_id === "10");
  assert.equal(notices.length, 1, "one notice for the new chart");
  assert.ok(made.bot.store.getState(id, "today"), "the chart is remembered");
});
