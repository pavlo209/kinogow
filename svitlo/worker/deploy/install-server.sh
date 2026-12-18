#!/usr/bin/env bash
# Запускається НА СЕРВЕРІ від root: bash install-server.sh /шлях/до/коду
# Ставить власний Node.js 22 у /opt/svitlo-bot/node (системний Node і інші проєкти не чіпає),
# копіює код у /opt/svitlo-bot/app, налаштовує службу systemd svitlo-bot і перевіряє /health.
set -euo pipefail

SRC="${1:?Вкажіть теку з кодом бота}"
BASE=/opt/svitlo-bot
NODE_DIR="$BASE/node"
APP="$BASE/app"
ENV_FILE=/etc/svitlo-bot.env
UNIT=/etc/systemd/system/svitlo-bot.service
NODE_MIN=22.13.0

[ "$(id -u)" -eq 0 ] || { echo "Потрібен root" >&2; exit 1; }
[ -f "$SRC/server/main.js" ] || { echo "У $SRC немає server/main.js" >&2; exit 1; }
[ -f "$ENV_FILE" ] || { echo "Немає $ENV_FILE (його створює migrate.sh prepare)" >&2; exit 1; }

version_ok() { # $1 >= $2
  [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" = "$2" ]
}

install_node() {
  local arch
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) echo "Невідома архітектура $(uname -m)" >&2; exit 1 ;;
  esac
  local tmp
  tmp="$(mktemp -d)"
  curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt -o "$tmp/SHASUMS256.txt"
  local line file sum
  line="$(grep -E " node-v22\.[0-9]+\.[0-9]+-linux-${arch}\.tar\.xz$" "$tmp/SHASUMS256.txt" | head -1)"
  [ -n "$line" ] || { echo "Не знайшов Node 22 для linux-${arch}" >&2; exit 1; }
  sum="${line%% *}"
  file="${line##* }"
  curl -fsSL "https://nodejs.org/dist/latest-v22.x/$file" -o "$tmp/$file"
  echo "$sum  $tmp/$file" | sha256sum -c - >/dev/null
  rm -rf "$NODE_DIR.new"
  mkdir -p "$NODE_DIR.new"
  tar -xJf "$tmp/$file" -C "$NODE_DIR.new" --strip-components=1
  rm -rf "$NODE_DIR"
  mv "$NODE_DIR.new" "$NODE_DIR"
  rm -rf "$tmp"
}

mkdir -p "$BASE"
current="$("$NODE_DIR/bin/node" -p process.versions.node 2>/dev/null || echo 0)"
if ! version_ok "$current" "$NODE_MIN"; then
  echo "Ставлю Node.js 22 у $NODE_DIR"
  install_node
fi
echo "Node $("$NODE_DIR/bin/node" -v)"

id svitlo >/dev/null 2>&1 || useradd --system --home-dir /var/lib/svitlo-bot --no-create-home --shell /usr/sbin/nologin svitlo

rm -rf "$APP.new"
cp -a "$SRC" "$APP.new"
rm -rf "$APP.new/node_modules" "$APP.new/data" "$APP.new/.wrangler"
(cd "$APP.new" && PATH="$NODE_DIR/bin:$PATH" npm ci --omit=dev --no-audit --no-fund --loglevel=error)
PATH="$NODE_DIR/bin:$PATH" node --input-type=module -e "await import('$APP.new/server/host.js')" \
  || { echo "Код не завантажується на цьому Node" >&2; exit 1; }
chown -R root:root "$APP.new"
chmod -R a+rX "$APP.new"

rm -rf "$APP.old"
[ -d "$APP" ] && mv "$APP" "$APP.old"
mv "$APP.new" "$APP"

install -m 0644 "$SRC/deploy/svitlo-bot.service" "$UNIT"
chmod 600 "$ENV_FILE"
systemctl daemon-reload
systemctl enable svitlo-bot >/dev/null 2>&1
systemctl restart svitlo-bot

port="$(sed -n 's/^PORT=//p' "$ENV_FILE" | tail -1)"
port="${port:-8787}"
for _ in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:$port/health" >/dev/null 2>&1; then
    echo "OK: служба svitlo-bot працює на 127.0.0.1:$port"
    curl -fsS "http://127.0.0.1:$port/host/status"; echo
    exit 0
  fi
  sleep 1
done

echo "Служба не відповіла. Повертаю попередню версію коду." >&2
journalctl -u svitlo-bot -n 40 --no-pager >&2 || true
if [ -d "$APP.old" ]; then
  rm -rf "$APP.failed"
  mv "$APP" "$APP.failed"
  mv "$APP.old" "$APP"
  systemctl restart svitlo-bot || true
fi
exit 1
