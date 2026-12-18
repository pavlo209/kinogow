import assert from "node:assert/strict";
import test from "node:test";
import { Store } from "../src/store.js";
import { handleCallback, handleText } from "../src/talk.js";
import { addressList } from "../src/views.js";
import { memorySql } from "./helpers.js";

// У довіднику Луцьк, Рівненська, 4 має дві черги: 3.2 і 5.2.
const CHAT = "505113365";
const NOW = new Date("2026-10-18T12:00:00Z");
const SCHEDULE = {
  today: { label: "18.10.2026", iso: "2026-10-18", image: "", ranges: (queue) => (queue === 3 ? [["14:30", "18:00"]] : [["20:00", "22:00"]]) },
  tomorrow: null,
};

function setup() {
  const db = new Store(memorySql());
  db.migrate();
  const say = (text) => list(handleText(db, SCHEDULE, CHAT, text, { now: NOW }));
  const tap = (data, chat = CHAT) => list(handleCallback(db, SCHEDULE, chat, data, { now: NOW }));
  return { db, say, tap };
}

const list = (result) => (Array.isArray(result) ? result : [result]);
const buttons = (result) => (result.markup?.inline_keyboard ?? []).flat();
const datas = (result) => buttons(result).map((item) => item.callback_data);

test("a house with two queues asks to pick one and offers both as buttons", () => {
  const { db, say } = setup();
  const [result] = say("Луцьк, Рівненська, 4");
  assert.match(result.text, /Черги <b>3\.2<\/b>, <b>5\.2<\/b>/);
  assert.match(result.text, /Оберіть свою чергу/);
  const pick = buttons(result).filter((item) => /^q:1:\d$/.test(item.callback_data));
  assert.deepEqual(pick.map((item) => item.text), ["⚡ 3.2", "⚡ 5.2"]);
  assert.equal(db.getAddress(1).queue, 0);
  assert.doesNotMatch(result.text, /Напишу, щойно графік зміниться/, "no notifications until a queue is chosen");
  assert.match(result.text, /Сповіщення почнуться, щойно оберете чергу/);
});

test("picking a queue saves it and the card shows only that queue", () => {
  const { db, say, tap } = setup();
  say("Луцьк, Рівненська, 4");
  const [result] = tap("q:1:1");
  const saved = db.getAddress(1);
  assert.deepEqual([saved.queue, saved.subqueue], [5, 2]);
  assert.match(result.text, /Черга <b>5\.2<\/b>/);
  assert.doesNotMatch(result.text, /3\.2/);
  assert.doesNotMatch(result.text, /Оберіть свою чергу/);
  assert.equal(result.edit, true);
  assert.ok(datas(result).includes("qs:1"), "change-queue button");
  assert.match(result.text, /Напишу, щойно графік зміниться/);
  assert.ok(!datas(result).some((data) => /^q:1:/.test(data)), "no picker once chosen");
});

test("the chosen queue can be changed to the other one", () => {
  const { db, say, tap } = setup();
  say("Луцьк, Рівненська, 4");
  tap("q:1:0");
  const [picker] = tap("qs:1");
  assert.match(picker.text, /Оберіть свою чергу/);
  const pick = buttons(picker).filter((item) => /^q:1:\d$/.test(item.callback_data));
  assert.deepEqual(pick.map((item) => item.text), ["✅ 3.2", "⚡ 5.2"]);
  tap("q:1:1");
  const saved = db.getAddress(1);
  assert.deepEqual([saved.queue, saved.subqueue], [5, 2]);
});

test("the address list shows the live status of the chosen queue", () => {
  const { db, say, tap } = setup();
  say("Луцьк, Рівненська, 4");
  assert.match(addressList({ db, schedule: SCHEDULE, chatId: CHAT, now: NOW }).text, /черги 3\.2, 5\.2/);
  tap("q:1:0");
  const text = addressList({ db, schedule: SCHEDULE, chatId: CHAT, now: NOW }).text;
  assert.match(text, /⚡ 3\.2 · 🔴 зараз без світла до 18:00/);
});

test("a wrong index or a stranger cannot set the queue", () => {
  const { db, say, tap } = setup();
  say("Луцьк, Рівненська, 4");
  tap("q:1:7");
  tap("q:1:0", "999");
  tap("qs:1", "999");
  assert.equal(db.getAddress(1).queue, 0);
});

test("a single-queue house has neither the picker nor the change button", () => {
  const { say } = setup();
  const [result] = say("Луцьк, Волі, 44а");
  assert.ok(!datas(result).some((data) => /^qs?:/.test(data)));
  assert.doesNotMatch(result.text, /Оберіть свою чергу/);
});

test("editing the address forgets the chosen queue", () => {
  const { db, say, tap } = setup();
  say("Луцьк, Рівненська, 4");
  tap("q:1:1");
  db.updateAddress(1, "Луцьк", "Рівненська", "4");
  assert.equal(db.getAddress(1).queue, 0);
});
