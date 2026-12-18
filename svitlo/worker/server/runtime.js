// Замінник середовища Cloudflare для одного Durable Object у звичайному процесі Node.
// Будильник (setAlarm) поводиться як у Cloudflare: один на об'єкт, новий виклик замінює
// попередній, і alarm() ніколи не виконується двічі одночасно.
export function createDurable(BotClass, env, sql, log = console) {
  let timer = null;
  let alarmAt = null;
  let running = false;
  let instance = null;

  const schedule = () => {
    clearTimeout(timer);
    timer = null;
    if (alarmAt == null || running) return;
    timer = setTimeout(fire, Math.max(0, alarmAt - Date.now()));
  };

  const fire = async () => {
    timer = null;
    alarmAt = null;
    running = true;
    try {
      await instance.alarm();
    } catch (error) {
      log.error("alarm:", error);
    } finally {
      running = false;
      schedule();
    }
  };

  const ctx = {
    storage: {
      sql,
      setAlarm: async (time) => {
        alarmAt = Number(time instanceof Date ? time.getTime() : time);
        schedule();
      },
      getAlarm: async () => alarmAt,
      deleteAlarm: async () => {
        alarmAt = null;
        schedule();
      },
    },
    blockConcurrencyWhile: async (fn) => fn(),
    waitUntil: (promise) => Promise.resolve(promise).catch((error) => log.error("waitUntil:", error)),
  };

  instance = new BotClass(ctx, env);
  const stub = { fetch: (input, init) => instance.fetch(input instanceof Request ? input : new Request(input, init)) };
  return {
    instance,
    ctx,
    namespace: { idFromName: (name) => name, get: () => stub },
    stop: () => {
      clearTimeout(timer);
      alarmAt = null;
    },
  };
}
