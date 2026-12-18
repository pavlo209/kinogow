import { DatabaseSync } from "node:sqlite";

// Те саме API, що й ctx.storage.sql у Durable Object (exec → toArray/one), але над файлом SQLite.
export function fileSql(path) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA busy_timeout = 5000");
  const statements = new Map();
  const sql = {
    exec(query, ...bindings) {
      let statement = statements.get(query);
      if (!statement) {
        statement = db.prepare(query);
        statements.set(query, statement);
      }
      const rows = statement.all(...bindings).map((row) => ({ ...row }));
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`Expected one row, got ${rows.length}`);
          return rows[0];
        },
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
    },
    close: () => db.close(),
  };
  return sql;
}
