import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { noticeText } from "../src/format.js";
import { Store } from "../src/store.js";
import { buttonAction, handleText } from "../src/talk.js";
import { BOT_DESCRIPTION, COMMANDS, DEVELOPER, HELP, mainKeyboard } from "../src/texts.js";
import { memorySql } from "./helpers.js";

const NOW = new Date("2026-12-01T10:00:00Z");
const SCHEDULE = { today: { label: "01.12.2026", iso: "2026-12-01", image: "", ranges: () => [["14:00", "16:00"]] }, tomorrow: null };

function say(text, options = {}) {
  const db = new Store(memorySql());
  db.migrate();
  return [].concat(handleText(db, SCHEDULE, "10", text, { now: NOW, ...options }));
}

const urls = (result) => (result.markup?.inline_keyboard ?? []).flat().map((button) => button.url).filter(Boolean);

test("the developer is Павло, reachable at @shopoboom", () => {
  assert.equal(DEVELOPER.name, "Павло");
  assert.equal(DEVELOPER.username, "shopoboom");
  assert.equal(DEVELOPER.url, "https://t.me/shopoboom");
});

test("the menu has a developer button and /dev opens the same card", () => {
  const labels = mainKeyboard(false).keyboard.flat().map((button) => button.text);
  assert.ok(labels.includes("👨‍💻 Розробник"));
  assert.equal(buttonAction("👨‍💻 Розробник"), "dev");
  assert.ok(COMMANDS.some((item) => item.command === "dev"));
  for (const input of ["👨‍💻 Розробник", "/dev"]) {
    const [card] = say(input);
    assert.match(card.text, /Павло/);
    assert.match(card.text, /@shopoboom/);
    assert.ok(urls(card).includes("https://t.me/shopoboom"), "button to write to the developer");
    assert.ok(urls(card).some((url) => url.startsWith("https://t.me/share/url?")), "button to share the bot");
  }
});

test("welcome and help mention the developer once, softly", () => {
  const [welcome] = say("/start", { user: { first_name: "Оля" } });
  assert.match(welcome.text, /@shopoboom/);
  assert.match(HELP, /@shopoboom/);
  assert.match(BOT_DESCRIPTION, /@shopoboom/);
  assert.ok(BOT_DESCRIPTION.length <= 512, "Telegram limit for the bot description");
});

test("schedule notices stay free of advertising", () => {
  const address = { city: "Луцьк", street: "Волі", house: "1", queue: 2, subqueue: 2, label: "" };
  const text = noticeText({ address, part: "today", chart: SCHEDULE.today, kind: "changed", now: NOW });
  assert.equal(text.includes("shopoboom"), false);
  assert.equal(text.includes("Розробник"), false);
});

test("the landing page links to the developer", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /https:\/\/t\.me\/shopoboom/);
  assert.match(html, /Павло/);
});
