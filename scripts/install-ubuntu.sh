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
unit_state="$(systemctl --user show ai-account-hub.service --property=ActiveState --value)"
if [[ "$unit_state" =~ ^(activating|deactivating|reloading|refreshing)$ ]]; then
  printf '%s\n' 'The current service is transitioning. Wait until the operation completes before installing.' >&2
  exit 1
fi
if [[ "$unit_state" == active ]]; then
  live_home="$(systemctl --user show ai-account-hub.service --property=WorkingDirectory --value)"
  if [[ "$live_home" == "$root" && -e node_modules/.hub-lock.sha256 ]] && ! sha256sum --status -c node_modules/.hub-lock.sha256; then
    printf '%s\n' 'Use a new release directory for dependency updates while the service is running.' >&2
    exit 1
  fi
  if ! grep -Fxq "Environment=\"AI_HUB_HOME=$home\"" "$unit"; then
    printf '%s\n' 'A service using a different data directory is running. Stop it before switching.' >&2
    exit 1
  fi
fi
if [[ ! -e node_modules/.hub-lock.sha256 ]] || ! sha256sum --status -c node_modules/.hub-lock.sha256 || ! npm ls --omit=dev --depth=0 >/dev/null 2>&1; then
  if [[ "${live_home:-}" == "$root" ]]; then
    printf '%s\n' 'Install dependencies in a new release directory or stop this instance first.' >&2
    exit 1
  fi
  npm ci --omit=dev --ignore-scripts --no-fund
  sha256sum package-lock.json >node_modules/.hub-lock.sha256
fi
AI_HUB_HOME="$home" "$node_bin" bin/ai-account-hub.js init >/dev/null
mkdir -p -- "$user_units"
stage="$(mktemp -d "$user_units/.ai-account-hub.XXXXXX")"
tmp="$stage/ai-account-hub.service"
trap 'rm -f -- "$tmp"; rmdir -- "$stage"' EXIT
cat >"$tmp" <<UNIT
# Managed by AI Account Hub
[Unit]
Description=AI Account Hub (local MCP and account manager)
After=network.target

[Service]
Type=simple
Environment=AI_HUB_SYSTEMD_SCOPE=1
WorkingDirectory=$root
Environment="AI_HUB_HOME=$home"
Environment="PATH=$(dirname "$node_bin"):$HOME/.local/bin:$HOME/.grok/bin:$HOME/.npm-global/bin:/usr/local/bin:/usr/bin:/bin"
EnvironmentFile=-$home/service.env
ExecStart="$node_bin" "$root/bin/ai-account-hub.js" serve --port $port
UMask=0077
KillMode=mixed
TimeoutStopSec=2h
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
UNIT
systemd-analyze --user verify "$tmp"
if [[ "${1:-}" == "--start" ]]; then
  AI_HUB_HOME="$home" "$node_bin" bin/ai-account-hub.js status | "$node_bin" --input-type=commonjs -e '
    const s = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
    if (s.running !== 0) { console.error("Jobs are active. Finish them before a restart."); process.exit(1) }
  '
fi
mv -- "$tmp" "$unit"
systemctl --user daemon-reload
if [[ "${1:-}" == "--start" ]]; then
  systemctl --user restart ai-account-hub.service
  for _ in {1..40}; do
    if systemctl --user is-active --quiet ai-account-hub.service && curl --noproxy '*' --fail --silent "http://127.0.0.1:$port/" | grep -F 'AI Account Hub' >/dev/null; then
      pid="$(systemctl --user show ai-account-hub.service --property=MainPID --value)"
      if ! ss -Hltnp "sport = :$port" | grep -F "pid=$pid," >/dev/null; then sleep 0.5; continue; fi
      printf 'AI Account Hub http://127.0.0.1:%s\n' "$port"
      if ! systemctl --user is-enabled --quiet ai-account-hub.service; then
        printf '%s\n' 'Automatic startup is off. To opt in: systemctl --user enable ai-account-hub.service'
      fi
      if [[ "$(loginctl show-user "$(id -u)" -p Linger --value 2>/dev/null || :)" != yes ]]; then
        printf '%s\n' 'User lingering is off. Logout can stop this service. See the server guide.'
      fi
      exit 0
    fi
    sleep 0.5
  done
  systemctl --user status ai-account-hub.service --no-pager
  exit 1
fi
printf '%s\n' 'Run systemctl --user start ai-account-hub.service to start.'
