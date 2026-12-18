// Точка входу на сервері: node server/main.js (налаштування — у змінних середовища).
import { configFromEnv, createHost } from "./host.js";

const config = configFromEnv(process.env);
const host = await createHost({ env: config.env, dataDir: config.dataDir });
await host.listen(config.port, config.host);
host.start({ polling: config.polling, cron: config.cron });
console.info(`svitlo: ${config.mode} on http://${config.host}:${config.port}, polling=${config.polling}, cron=${config.cron}, data=${config.dataDir}`);

let closing = false;
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    console.info(`svitlo: ${signal}, stopping`);
    await host.stop();
    process.exit(0);
  });
}
