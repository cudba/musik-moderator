#!/bin/zsh
# Keeps the panel available at http://127.0.0.1:26540, also after a restart of the Mac. Remove with: ./install-service.sh uninstall
set -e
label="local.musik-moderator.launcher"
plist="$HOME/Library/LaunchAgents/$label.plist"
launchctl bootout "gui/$UID/$label" 2>/dev/null || true
if [[ "$1" == "uninstall" ]]; then
  rm -f "$plist"
  echo "Removed"
  exit
fi
# fnm puts a temporary path into the shell, so its default version is used directly
node_path="$HOME/.local/share/fnm/aliases/default/bin/node"
[[ -x "$node_path" ]] || node_path="$(command -v node || true)"
[[ -x "$node_path" ]] || { echo "Node not found"; exit 1; }
"$node_path" -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 18) ? 0 : 1)' \
  || { echo "Node 22.18 or newer is needed, found $("$node_path" --version)"; exit 1; }
mkdir -p "$HOME/Library/LaunchAgents"
rm -f "$plist"
plutil -create xml1 "$plist"
plutil -insert Label -string "$label" "$plist"
plutil -insert ProgramArguments -json "[\"$node_path\", \"launcher.ts\"]" "$plist"
plutil -insert WorkingDirectory -string "$(cd "$(dirname "$0")" && pwd)" "$plist"
plutil -insert RunAtLoad -bool true "$plist"
plutil -insert KeepAlive -bool true "$plist"
plutil -insert ProcessType -string Interactive "$plist"
plutil -insert StandardOutPath -string "$HOME/Library/Logs/Radio.log" "$plist"
plutil -insert StandardErrorPath -string "$HOME/Library/Logs/Radio.log" "$plist"
sleep 1
launchctl bootstrap "gui/$UID" "$plist"
echo "Installed: http://127.0.0.1:26540"
