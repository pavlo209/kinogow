import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.js";
import { SvitloBot } from "../src/bot.js";
import { Store } from "../src/store.js";
import { memorySql } from "./helpers.js";

function freshStore() {
  const store = new Store(memorySql());
  store.migrate();
  return store;
}

function filled() {
  const store = freshStore();
  store.touchUser("10", { first_name: "Оля", username: "olya" }, new Date("2026-10-18T08:00:00Z"));
  store.touchUser("20", { first_name: "Іван" }, new Date("2026-10-19T08:00:00Z"));
  store.markBlocked("20");
  const id = store.savePlace("Луцьк", "Волі", "44а", "10");
  store.setQueue(id, 2, 1);
  store.setLabel(id, "Дім");
  store.setMuted(id, true);
  store.savePlace("Ковель", "Миру", "3", "20");
  store.saveState(id, "today", { signature: "2026-12-18|0-4", schedule_date: "18.12.2026", ranges: [[0, 4]], image_url: "https://x/1.png" });
  store.setDialog("20", "street", "Ковель", "", 0);
  store.metaSet("today_slots", "[1,2]");
  store.metaSet("last_check", "2026-12-18T18:00:00.000Z");
  return { store, id };
}

test("exportState copies every table", () => {
  const { store } = filled();
  const dump = store.exportState();
  assert.equal(dump.version, 2);
  assert.equal(dump.addresses.length, 2);
  assert.equal(dump.addresses[0].label, "Дім");
  assert.equal(dump.addresses[0].muted, 1);
  assert.equal(dump.states.length, 1);
  assert.equal(dump.users.length, 2);
  assert.equal(dump.dialogs.length, 1);
  assert.equal(dump.meta.find((row) => row.key === "today_slots").value, "[1,2]");
});

test("importState of a full export restores the same data", () => {
  const { store, id } = filled();
  const dump = JSON.parse(JSON.stringify(store.exportState()));
  const target = freshStore();
  target.savePlace("Старе", "Місце", "1", "99");
  target.metaSet("stale", "yes");
  const result = target.importState(dump);
  assert.deepEqual(result, { ok: true, addresses: 2, states: 1, users: 2, dialogs: 1, meta: dump.meta.length });
  const strip = ({ exported_at: _at, ...rest }) => rest;
  assert.deepEqual(strip(target.exportState()), strip(store.exportState()));
  assert.equal(target.metaGet("stale"), "", "a full import replaces meta");
  assert.equal(target.getUser("20").blocked, 1);
  assert.equal(target.getDialog("20").city, "Ковель");
  const next = target.savePlace("Луцьк", "Нова", "1", "10");
  assert.ok(next > id, "new ids continue after the imported ones");
});

test("importState still takes the old addresses and states only body", () => {
  const target = freshStore();
  target.metaSet("keep", "1");
  const result = target.importState({
    addresses: [{ id: 5, city: "Луцьк", street: "Волі", house: "1", queue: 1, subqueue: 2, chat_id: "7", created_at: "2026-10-01T00:00:00Z" }],
    states: [{ address_id: 5, part: "today", signature: "s", schedule_date: "01.10.2026", ranges_json: "[]" }],
  });
  assert.equal(result.addresses, 1);
  assert.equal(target.getAddress(5).label, "");
  assert.equal(target.metaGet("keep"), "1", "an old body leaves meta alone");
  assert.equal(target.getUser("7").first_seen, "2026-10-01T00:00:00Z", "users are backfilled");
});

test("/export needs the import secret and reaches the bot", async () => {
  const seen = [];
  const stub = { fetch: async (url, init = {}) => { seen.push({ url: String(url), method: init.method }); return new Response("{}"); } };
  const env = { IMPORT_SECRET: "imp", BOT: { idFromName: () => "id", get: () => stub } };
  const denied = await worker.fetch(new Request("https://x/export", { method: "POST" }), env);
  assert.equal(denied.status, 403);
  const allowed = await worker.fetch(new Request("https://x/export", { method: "POST", headers: { "X-Import-Secret": "imp" } }), env);
  assert.equal(allowed.status, 200);
  assert.equal(seen[0].url, "https://bot.internal/export");
});

test("the bot answers /export with its data", async () => {
  const ctx = { storage: { sql: memorySql(), setAlarm: async () => {} }, blockConcurrencyWhile: (fn) => fn() };
  const bot = new SvitloBot(ctx, {}, { telegram: async () => ({ ok: true }) });
  bot.store.savePlace("Луцьк", "Волі", "1", "10");
  const response = await bot.fetch(new Request("https://bot.internal/export", { method: "POST", body: "{}" }));
  const dump = await response.json();
  assert.equal(dump.addresses.length, 1);
  assert.equal(dump.addresses[0].city, "Луцьк");
});
