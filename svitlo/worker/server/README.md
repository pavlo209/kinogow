# Бот на власному сервері (Hostinger VPS)

З 19.12.2026 бот працює на VPS, а не в Cloudflare: безкоштовний ліміт записів
Durable Objects (100 тис. рядків на добу) вичерпувався, і бот переставав відповідати.

- Адреса: https://svitlo.prof-pv.online (nginx → 127.0.0.1:8097)
- Код: `/opt/svitlo-bot/app`, база SQLite: `/opt/svitlo-bot/data/bot.sqlite`
- Налаштування й секрети: `/opt/svitlo-bot/.env` (0600, у репозиторій не потрапляє)
- Служба: `systemctl status svitlo-bot`, журнал `/var/log/svitlo-bot.log`
- Той самий код, що й для Cloudflare: `server/runtime.js` імітує Durable Object
  (SQLite, будильник), `server/main.js` — HTTP і перевірка графіків кожні 5 хв.

Оновлення коду:

    COPYFILE_DISABLE=1 tar czf - package.json package-lock.json catalog.json src server public \
      | ssh root@187.77.108.10 'cd /opt/svitlo-bot/app && tar xzf - && chown -R svitlo:svitlo . && systemctl restart svitlo-bot'

Cloudflare Worker лишився запасним без розкладу (crons = []); вебхук Telegram
дивиться на VPS. Не вмикайте розклад у Cloudflare, поки працює VPS — буде подвійна розсилка.
