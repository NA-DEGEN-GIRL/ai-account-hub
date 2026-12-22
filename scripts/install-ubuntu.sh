#!/usr/bin/env bash
set -euo pipefail
umask 077
root="$(cd -- "$(dirname -- "$0")/.." && pwd -P)"
port="${AI_HUB_PORT:-4766}"
if [[ ! "$port" =~ ^[0-9]{4,5}$ ]] || (( 10#$port < 1024 || 10#$port > 65535 )); then
  printf '%s\n' 'Choose an unprivileged port' >&2
  exit 2
fi
node_bin="$(command -v node)"
home="${AI_HUB_HOME:-$HOME/.local/state/ai-account-hub}"
user_units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
unit="$user_units/ai-account-hub.service"
if [[ "$home" != /* || "$root$node_bin$home" == *[\\\"%\$]* || "$root$node_bin$home" == *$'\n'* ]]; then
  printf '%s\n' 'Use absolute paths without systemd metacharacters' >&2
  exit 2
fi
if [[ -e "$unit" ]] && ! grep -Fxq '# Managed by AI Account Hub' "$unit"; then
  printf 'An unrelated user unit exists at %s\n' "$unit" >&2
  exit 1
fi
cd "$root"
if [[ ! -d node_modules/@modelcontextprotocol/sdk ]]; then npm ci --omit=dev --ignore-scripts --no-fund; fi
AI_HUB_HOME="$home" "$node_bin" bin/ai-account-hub.js init >/dev/null
mkdir -p -- "$user_units"
tmp="$(mktemp "$user_units/.ai-account-hub.XXXXXX")"
trap 'rm -f -- "$tmp"' EXIT
cat >"$tmp" <<UNIT
# Managed by AI Account Hub
[Unit]
Description=AI Account Hub (local MCP and account manager)
After=network.target

[Service]
Type=simple
WorkingDirectory="$root"
Environment="AI_HUB_HOME=$home"
Environment="PATH=$(dirname "$node_bin"):$HOME/.local/bin:$HOME/.grok/bin:$HOME/.npm-global/bin:/usr/local/bin:/usr/bin:/bin"
EnvironmentFile=-$home/service.env
ExecStart="$node_bin" "$root/bin/ai-account-hub.js" serve --port $port
UMask=0077
KillMode=control-group
TimeoutStopSec=60
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
UNIT
mv -- "$tmp" "$unit"
systemctl --user daemon-reload
if [[ "${1:-}" == "--start" ]]; then
  systemctl --user restart ai-account-hub.service
  for _ in {1..40}; do
    if curl --noproxy '*' --fail --silent "http://127.0.0.1:$port/" | grep -q 'AI Account Hub'; then
      printf 'AI Account Hub http://127.0.0.1:%s\n' "$port"
      exit 0
    fi
    sleep 0.5
  done
  systemctl --user status ai-account-hub.service --no-pager
  exit 1
fi
printf '%s\n' 'Run systemctl --user start ai-account-hub.service to start.'
