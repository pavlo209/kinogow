import assert from "node:assert/strict";
import test from "node:test";
import { summarize } from "../src/admin.js";
import { SvitloBot } from "../src/bot.js";
import { chartDates } from "../src/source.js";
import { fakeTelegram, memorySql } from "./helpers.js";

async function makeBot() {
  const telegram = await fakeTelegram();
  const ctx = {
    storage: { sql: memorySql(), setAlarm: async () => {} },
    blockConcurrencyWhile: (fn) => fn(),
  };
  const bot = new SvitloBot(ctx, { TELEGRAM_TOKEN: "T", ADMIN_CHAT_ID: "1" }, { telegram: telegram.call });
  return { bot, calls: telegram.calls };
}

function seed(bot, part, ranges, iso) {
  const flags = new Array(48).fill(0);
  for (const [start, end] of ranges) {
    const from = Number(start.slice(0, 2)) * 2 + (start.endsWith("30") ? 1 : 0);
    const to = Number(end.slice(0, 2)) * 2 + (end.endsWith("30") ? 1 : 0);
    for (let slot = from; slot < to; slot += 1) flags[slot] = 1;
  }
  const slots = {};
  for (let queue = 1; queue <= 6; queue += 1) for (const sub of [1, 2]) slots[`${queue}.${sub}`] = flags;
  const [year, month, day] = iso.split("-");
  bot.store.metaSet(`${part}_slots`, JSON.stringify(slots));
  bot.store.metaSet(`${part}_iso`, iso);
  bot.store.metaSet(`${part}_label`, `${day}.${month}.${year}`);
}

function clearTomorrow(bot) {
  bot.store.metaSet("tomorrow_slots", "");
}

async function sync(bot, now, clear = false) {
  bot.startSync(clear);
  await bot.syncStep(now);
}

const sent = (calls) => calls.filter((call) => call.method === "sendMessage");

test("графік, оновлений о 22:10 за Києвом, лишається на сьогодні", () => {
  // Так сайт віддає час 08.12 о 22:10 за Києвом (20:10 UTC).
  assert.deepEqual(chartDates(new Date("2026-12-08T20:10:29Z")), { today: "2026-12-08", tomorrow: "2026-12-09" });
  assert.deepEqual(chartDates(new Date("2026-07-08T20:30:00Z")), { today: "2026-07-08", tomorrow: "2026-07-09" });
  assert.deepEqual(chartDates(new Date("2026-12-31T21:30:00Z")), { today: "2026-12-31", tomorrow: "2027-01-01" });
  assert.deepEqual(chartDates(new Date("2026-12-31T22:30:00Z")), { today: "2027-01-01", tomorrow: "2027-01-02" });
});

test("після півночі той самий графік не приходить удруге", async () => {
  const { bot, calls } = await makeBot();
  bot.store.savePlace("Луцьк", "Волі", "1", "10");
  seed(bot, "today", [["08:00", "10:00"]], "2026-12-08");
  seed(bot, "tomorrow", [["14:00", "18:00"]], "2026-12-09");
  await sync(bot, new Date("2026-12-08T20:10:00Z"));
  assert.equal(sent(calls).length, 2, "увечері: сьогодні й завтра");
  assert.match(sent(calls)[1].payload.text, /Графік на завтра/);

  calls.length = 0;
  seed(bot, "today", [["14:00", "18:00"]], "2026-12-09");
  clearTomorrow(bot);
  await sync(bot, new Date("2026-12-08T22:05:00Z"), true);
  assert.equal(sent(calls).length, 0, "опівночі «завтра» стало «сьогодні» — нічого не надсилаємо");

  await sync(bot, new Date("2026-12-08T22:35:00Z"), true);
  assert.equal(sent(calls).length, 0, "і на наступних перевірках теж");
});

test("якщо за ніч години змінились, приходить «Графік змінився»", async () => {
  const { bot, calls } = await makeBot();
  bot.store.savePlace("Луцьк", "Волі", "1", "10");
  seed(bot, "today", [["08:00", "10:00"]], "2026-12-08");
  seed(bot, "tomorrow", [["14:00", "18:00"]], "2026-12-09");
  await sync(bot, new Date("2026-12-08T20:10:00Z"));
  calls.length = 0;
  seed(bot, "today", [["16:00", "20:00"]], "2026-12-09");
  clearTomorrow(bot);
  await sync(bot, new Date("2026-12-08T22:05:00Z"), true);
  assert.equal(sent(calls).length, 1);
  assert.match(sent(calls)[0].payload.text, /Графік змінився/);
});

test("без графіка на завтра новий день приходить як звичайно", async () => {
  const { bot, calls } = await makeBot();
  bot.store.savePlace("Луцьк", "Волі", "1", "10");
  seed(bot, "today", [["08:00", "10:00"]], "2026-12-08");
  await sync(bot, new Date("2026-12-08T10:00:00Z"));
  calls.length = 0;
  seed(bot, "today", [["08:00", "10:00"]], "2026-12-09");
  await sync(bot, new Date("2026-12-09T06:00:00Z"), true);
  assert.equal(sent(calls).length, 1);
  assert.match(sent(calls)[0].payload.text, /Графік на сьогодні/);
});

test("графік нових людей в адмінці не губить день переведення годинника", () => {
  for (const now of ["2026-03-29T21:30:00Z", "2026-10-25T21:30:00Z", "2026-10-26T00:30:00Z"]) {
    const days = summarize({ now: new Date(now) }).daily.map((day) => day.iso);
    assert.equal(days.length, 14);
    assert.equal(new Set(days).size, 14, `${now}: дні не повторюються`);
    for (let index = 1; index < days.length; index += 1) {
      const gap = (Date.parse(days[index]) - Date.parse(days[index - 1])) / 864e5;
      assert.equal(gap, 1, `${now}: ${days[index - 1]} → ${days[index]}`);
    }
  }
});
