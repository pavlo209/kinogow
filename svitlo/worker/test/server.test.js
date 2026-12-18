import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.js";
import { createDurable } from "../server/runtime.js";
import { fileSql } from "../server/sqlite.js";

const dir = mkdtempSync(join(tmpdir(), "svitlo-"));

test("export → restore переносить усі таблиці рядок у рядок", () => {
  const source = new Store(fileSql(join(dir, "a.sqlite")));
  source.migrate();
  source.sql.exec("INSERT INTO addresses (city, street, house, queue, subqueue, chat_id, created_at, label, muted) VALUES ('Луцьк','Шевченка','1',3,2,'77','2026-12-01','дім',1)");
  source.sql.exec("INSERT INTO states VALUES (1,'today','2026-12-14|x','14.12','[]','u')");
  source.sql.exec("INSERT INTO dialogs VALUES ('77','street','Луцьк','',0)");
  source.metaSet("today_image", "img");
  const dump = JSON.parse(JSON.stringify(source.exportAll()));

  const target = new Store(fileSql(join(dir, "b.sqlite")));
  target.migrate();
  const counts = target.restoreAll(dump);
  assert.equal(counts.addresses, 1);
  for (const table of ["users", "addresses", "dialogs", "states", "meta"]) {
    assert.deepEqual(target.sql.exec(`SELECT * FROM ${table}`).toArray(), dump.tables[table], table);
  }
  // Наступна адреса отримує новий id, а не перезаписує старий.
  target.sql.exec("INSERT INTO addresses (city, chat_id) VALUES ('Ковель','78')");
  assert.equal(target.sql.exec("SELECT MAX(id) AS id FROM addresses").one().id, 2);
});

test("будильник замінює попередній і не запускає alarm() двічі одночасно", async () => {
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  class Fake {
    constructor(ctx) {
      this.ctx = ctx;
    }
    async alarm() {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (calls < 3) await this.ctx.storage.setAlarm(Date.now());
      await new Promise((r) => setTimeout(r, 30));
      active -= 1;
    }
  }
  const durable = createDurable(Fake, {}, null);
  await durable.ctx.storage.setAlarm(Date.now() + 1000);
  await durable.ctx.storage.setAlarm(Date.now() + 5);
  await new Promise((r) => setTimeout(r, 250));
  durable.stop();
  assert.equal(calls, 3);
  assert.equal(maxActive, 1);
});

test("сервер відповідає на /health і віддає сторінку", async () => {
  writeFileSync(join(dir, "dummy"), "");
  const port = 18000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, ["server/main.js"], {
    env: { ...process.env, PORT: String(port), DB_PATH: join(dir, "srv.sqlite"), DISABLE_CRON: "1", TELEGRAM_TOKEN: "T" },
    stdio: "pipe",
  });
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on("data", (d) => String(d).includes("svitlo bot on") && resolve());
      child.on("exit", (code) => reject(new Error(`exit ${code}`)));
    });
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.ok, true);
    const page = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
    const forbidden = await fetch(`http://127.0.0.1:${port}/export`, { method: "POST" });
    assert.equal(forbidden.status, 403);
    const hook = await fetch(`http://127.0.0.1:${port}/telegram`, { method: "POST", body: "{}" });
    assert.equal(hook.status, 403);
  } finally {
    child.kill("SIGTERM");
  }
});
