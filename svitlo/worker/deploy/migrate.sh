#!/usr/bin/env bash
# Перенесення @volunsvitlo_bot з Cloudflare на сервер Hostinger. Запускати на Mac.
#
#   bash deploy/migrate.sh prepare    # тести, код на сервер, копія даних; бот на сервері мовчить
#   bash deploy/migrate.sh status     # стан Cloudflare, сервера і Telegram
#   bash deploy/migrate.sh switch     # ПЕРЕМИКАННЯ: Telegram і розсилка переходять на сервер
#   bash deploy/migrate.sh rollback   # повернути бота на Cloudflare з даними з сервера
#   bash deploy/migrate.sh logs       # останні записи журналу служби на сервері
#
# Доступи читаються з svitlo/ДОСТУПИ.env (у чат і в git їх не передаємо).
# Змінні: VPS_SSH (типово root@187.77.108.10), SVITLO_PORT (8787), SVITLO_PUBLIC_URL (порожньо).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
WORKER="$(cd "$HERE/.." && pwd)"
ENV_FILE="${SVITLO_ENV:-$WORKER/../ДОСТУПИ.env}"
VPS="${VPS_SSH:-root@187.77.108.10}"
PORT="${SVITLO_PORT:-8787}"
PUBLIC_URL_SERVER="${SVITLO_PUBLIC_URL:-}"
SCRIPT_NAME="${CLOUDFLARE_SCRIPT:-pavlo-telegram-bot}"
CRON='*/5 * * * *'
TG_API="${TELEGRAM_API:-https://api.telegram.org}"
CF_API="${CLOUDFLARE_API:-https://api.cloudflare.com}"

say() { printf '\n== %s\n' "$*"; }
die() { printf 'ПОМИЛКА: %s\n' "$*" >&2; exit 1; }

[ -f "$ENV_FILE" ] || die "Не знайшов $ENV_FILE"
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
for name in TELEGRAM_BOT_TOKEN IMPORT_SECRET CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_WORKER_URL; do
  [ -n "${!name:-}" ] || die "У $ENV_FILE немає $name"
done
ADMIN_ID="${TELEGRAM_ADMIN_CHAT_ID:-505113365}"
CF_URL="${CLOUDFLARE_WORKER_URL%/}"

SSH_OPTS=(-o ControlMaster=auto -o "ControlPath=$HOME/.ssh/svitlo-%r@%h:%p" -o ControlPersist=10m -o ServerAliveInterval=20)
vps() { ssh "${SSH_OPTS[@]}" "$VPS" "$@"; }

tg() { # tg method [json]
  local body="${2:-}"
  [ -n "$body" ] || body='{}'
  # тіло йде через stdin, щоб секрет webhook не з'являвся в рядку команди
  printf '%s' "$body" | curl -fsS -X POST "$TG_API/bot${TELEGRAM_BOT_TOKEN}/$1" -H "Content-Type: application/json" --data-binary @-
}

json_get() { # json_get 'expr' < json   (expr бачить змінну d)
  python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"
}

cf_secret_post() { # cf_secret_post path [data-file]
  local data="${2:-/dev/null}"
  curl -fsS -X POST "$CF_URL$1" -H @<(printf 'X-Import-Secret: %s\n' "$IMPORT_SECRET") --data-binary "@$data"
}

cf_schedules() { # cf_schedules '[]' | '[{"cron":"*/5 * * * *"}]'
  curl -fsS -X PUT "$CF_API/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${SCRIPT_NAME}/schedules" \
    -H @<(printf 'Authorization: Bearer %s\n' "$CLOUDFLARE_API_TOKEN") -H "Content-Type: application/json" -d "$1" \
    | json_get "'ok' if d.get('success') else d"
}

server_post() { # server_post path < body   (секрет іде через файл 600, не через рядок команди)
  vps "set -a; . /etc/svitlo-bot.env; set +a; h=\$(mktemp); printf 'X-Import-Secret: %s\\n' \"\$IMPORT_SECRET\" > \$h; curl -fsS -X POST http://127.0.0.1:\${PORT:-8787}$1 -H @\$h --data-binary @-; r=\$?; rm -f \$h; exit \$r"
}

server_get() { vps "curl -fsS http://127.0.0.1:$PORT$1"; }

write_server_env() { # write_server_env standby|live
  vps 'umask 077; cat > /etc/svitlo-bot.env.new && mv /etc/svitlo-bot.env.new /etc/svitlo-bot.env' <<EOF
SVITLO_MODE=$1
TELEGRAM_UPDATES=polling
TELEGRAM_TOKEN=$TELEGRAM_BOT_TOKEN
IMPORT_SECRET=$IMPORT_SECRET
ADMIN_CHAT_ID=$ADMIN_ID
PUBLIC_URL=$PUBLIC_URL_SERVER
PORT=$PORT
HOST=127.0.0.1
${TELEGRAM_API:+TELEGRAM_API=$TELEGRAM_API}
EOF
}

set_server_mode() { # set_server_mode standby|live — чекає, доки сервер справді перейде в цей режим
  vps "sed -i 's/^SVITLO_MODE=.*/SVITLO_MODE=$1/' /etc/svitlo-bot.env && systemctl restart svitlo-bot"
  local mode=""
  for _ in $(seq 1 30); do
    sleep 1
    mode="$(server_get /host/status 2>/dev/null | json_get "d['mode']" 2>/dev/null || true)"
    [ "$mode" = "$1" ] && return 0
  done
  die "Сервер не перейшов у режим $1 за 30 секунд (зараз: ${mode:-не відповідає}). Журнал: bash deploy/migrate.sh logs"
}

wait_cf_idle() {
  for _ in $(seq 1 36); do
    local busy
    busy="$(curl -fsS "$CF_URL/health" | json_get "'busy' if d.get('parsing') or d.get('syncing') else 'idle'")"
    [ "$busy" = idle ] && return 0
    echo "Cloudflare ще розсилає, чекаю…"
    sleep 5
  done
  die "Cloudflare не завершив розсилку за 3 хвилини. Нічого не перемкнуто наполовину: запустіть switch ще раз."
}

copy_cf_to_server() {
  local dump
  dump="$(mktemp)"
  cf_secret_post /export > "$dump"
  python3 -c "import json,sys; d=json.load(open(sys.argv[1])); assert d.get('version')==2, 'Cloudflare ще без /export: спершу prepare'; print('Cloudflare:', len(d['users']), 'користувачів,', len(d['addresses']), 'адрес')" "$dump"
  server_post /import < "$dump"; echo
  rm -f "$dump"
}

compare_counts() {
  local cf server
  cf="$(curl -fsS "$CF_URL/health" | json_get "f\"{d['users']}/{d['addresses']}\"")"
  server="$(server_get /health | json_get "f\"{d['users']}/{d['addresses']}\"")"
  echo "Користувачі/адреси: Cloudflare $cf, сервер $server"
  [ "$cf" = "$server" ] || die "Кількість не збігається"
}

cmd_prepare() {
  node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)' \
    || die "На цьому комп'ютері Node.js $(node -v 2>/dev/null || echo 'не встановлено'). Потрібен 22.13 або новіший: brew install node@22"
  say "Тести й лінтер"
  [ -d "$WORKER/node_modules" ] || (cd "$WORKER" && npm ci --no-audit --no-fund >/dev/null)
  (cd "$WORKER" && npm test >/dev/null && npm run lint >/dev/null) || die "Тести або лінтер не пройшли"
  echo "OK"

  mode=standby
  vps 'test -f /etc/svitlo-bot.env' 2>/dev/null && mode="$(vps "sed -n 's/^SVITLO_MODE=//p' /etc/svitlo-bot.env")"
  mode="${mode:-standby}"

  if [ "$mode" = live ]; then
    say "Сервер уже в режимі live: Cloudflare не чіпаю (деплой повернув би його розклад)"
  else
    say "Cloudflare: та сама версія бота + маршрут /export для перенесення даних"
    (cd "$WORKER" && npx wrangler deploy 2>&1 | grep -viE "token|secret" | tail -4)
    sleep 5
    cf_secret_post /export | json_get "f\"export OK: {len(d['users'])} користувачів\""
  fi

  say "Сервер $VPS: код і служба (режим $mode)"
  write_server_env "$mode"
  if vps "pid=\$(systemctl show -p MainPID --value svitlo-bot 2>/dev/null || echo 0); ss -ltnpH 'sport = :$PORT' | grep -v \"pid=\$pid,\" | grep -q ."; then
    die "Порт $PORT на сервері зайнятий іншою програмою. Задайте SVITLO_PORT."
  fi
  COPYFILE_DISABLE=1 tar -C "$WORKER" --exclude=node_modules --exclude=.wrangler --exclude=data -czf - . \
    | vps 'rm -rf /opt/svitlo-bot/incoming && mkdir -p /opt/svitlo-bot/incoming && tar -xzf - -C /opt/svitlo-bot/incoming 2>/dev/null'
  vps 'bash /opt/svitlo-bot/incoming/deploy/install-server.sh /opt/svitlo-bot/incoming'

  if [ "$mode" != live ]; then
    say "Пробна копія даних Cloudflare → сервер"
    copy_cf_to_server
    compare_counts
    say "Готово. Бот і далі працює з Cloudflare. Для перемикання: bash deploy/migrate.sh switch"
  else
    say "Готово. Сервер оновлено, бот і далі працює з сервера."
  fi
}

cmd_switch() {
  if [ "${1:-}" != "--yes" ]; then
    printf 'Бот перейде з Cloudflare на сервер %s. Введіть ТАК: ' "$VPS"
    read -r answer
    [ "$answer" = "ТАК" ] || die "Скасовано"
  fi
  server_get /host/status >/dev/null || die "Сервер не відповідає. Спершу prepare."

  trap 'printf "\nПеремикання зупинилось на півдорозі. Повторіть switch або виконайте rollback.\n" >&2' ERR
  say "1/5 Telegram: прибираю webhook (оновлення не губляться, Telegram їх притримає)"
  tg deleteWebhook '{"drop_pending_updates":false}' | json_get "d['ok']"

  say "2/5 Cloudflare: вимикаю cron (воркер і його дані лишаються для відкату)"
  cf_schedules '[]'
  wait_cf_idle

  say "3/5 Остання копія даних Cloudflare → сервер"
  copy_cf_to_server
  compare_counts

  say "4/5 Сервер: режим live (polling + перевірка графіка кожні 5 хвилин)"
  set_server_mode live

  say "5/5 Перевірка"
  local hook status ok=1
  hook="$(tg getWebhookInfo | json_get "d['result']['url']")"
  if [ -z "$hook" ]; then echo "webhook порожній: OK"; else echo "УВАГА: webhook знову встановлено: $hook"; ok=0; fi
  for _ in $(seq 1 15); do
    status="$(server_get /host/status)"
    [ -n "$(echo "$status" | json_get "d['lastPollAt']")" ] && break
    sleep 1
  done
  if echo "$status" | json_get "'yes' if d['polling'] and d['lastPollAt'] and not d['pollError'] else ''" | grep -q yes; then
    echo "polling OK: сервер отримує повідомлення з Telegram"
  else
    echo "УВАГА: сервер не отримує повідомлень: $(echo "$status" | json_get "d['pollError'] or 'ще жодного запиту'")"; ok=0
  fi
  server_get /health; echo
  trap - ERR
  [ "$ok" = 1 ] || die "Перевірка не пройшла. Щоб повернути все на Cloudflare: bash deploy/migrate.sh rollback"
  say "Бот працює з сервера. Відкат: bash deploy/migrate.sh rollback"
}

cmd_rollback() {
  say "Сервер → standby"
  set_server_mode standby
  say "Дані сервера → Cloudflare (щоб не загубити нових користувачів)"
  local dump
  dump="$(mktemp)"
  server_post /export < /dev/null > "$dump"
  cf_secret_post /import "$dump" | json_get "'Перенесено: користувачів %s, адрес %s' % (d.get('users'), d.get('addresses'))"
  rm -f "$dump"
  say "Cloudflare: cron і webhook назад"
  cf_schedules "[{\"cron\":\"$CRON\"}]"
  [ -n "${WEBHOOK_SECRET:-}" ] || die "У ДОСТУПИ.env немає WEBHOOK_SECRET, не можу повернути webhook."
  local hook_body
  hook_body="$(HOOK_URL="$CF_URL/telegram" python3 -c 'import json,os; print(json.dumps({"url": os.environ["HOOK_URL"], "secret_token": os.environ["WEBHOOK_SECRET"].strip(), "allowed_updates": ["message","callback_query","my_chat_member"]}))')"
  tg setWebhook "$hook_body" | json_get "'webhook: OK' if d.get('ok') else d"
  local hook
  hook="$(tg getWebhookInfo | json_get "d['result']['url']")"
  [ "$hook" = "$CF_URL/telegram" ] || die "Telegram показує webhook «$hook», а мав би $CF_URL/telegram"
  say "Бот знову працює з Cloudflare"
}

cmd_status() {
  say "Telegram"
  tg getWebhookInfo | json_get "{'url': d['result']['url'] or '(polling)', 'pending': d['result'].get('pending_update_count'), 'error': d['result'].get('last_error_message', '')}"
  say "Cloudflare"
  curl -fsS "$CF_URL/health"; echo
  say "Сервер"
  server_get /host/status || true; echo
  server_get /health || true; echo
  vps 'systemctl is-active svitlo-bot; systemctl is-enabled svitlo-bot' || true
}

case "${1:-}" in
  prepare) cmd_prepare ;;
  switch) cmd_switch "${2:-}" ;;
  rollback) cmd_rollback ;;
  status) cmd_status ;;
  logs) vps 'journalctl -u svitlo-bot -n 80 --no-pager' ;;
  *) sed -n '2,12p' "$0"; exit 1 ;;
esac
