// Відновлює базу бота з копії /export: node server/restore.js копія.json [шлях до бази]
import { readFileSync } from "node:fs";
import { Store } from "../src/store.js";
import { fileSql } from "./sqlite.js";

const [file, dbPath = "data/bot.sqlite"] = process.argv.slice(2);
if (!file) throw new Error("Вкажіть файл копії");
const dump = JSON.parse(readFileSync(file, "utf8"));
const sql = fileSql(dbPath);
const store = new Store(sql);
store.migrate();
sql.exec("BEGIN");
try {
  const counts = store.restoreAll(dump);
  sql.exec("COMMIT");
  console.log(JSON.stringify(counts));
} catch (error) {
  sql.exec("ROLLBACK");
  throw error;
} finally {
  sql.close();
}
