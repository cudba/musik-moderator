#!/bin/zsh
# Builds "Radio Widget.app" into ~/Applications
set -e
cd "$(dirname "$0")"
work_directory="$(mktemp -d)"
app="$work_directory/Radio Widget.app"
mkdir -p "$app/Contents/MacOS"
swiftc -O main.swift Player.swift WidgetView.swift InfoView.swift -o "$app/Contents/MacOS/RadioWidget"
plutil -create xml1 "$app/Contents/Info.plist"
for entry in "CFBundleName=Radio Widget" CFBundleExecutable=RadioWidget CFBundleIdentifier=local.musik-moderator.widget CFBundlePackageType=APPL \
  CFBundleShortVersionString=1.0 LSMinimumSystemVersion=14.0; do
  plutil -insert "${entry%%=*}" -string "${entry#*=}" "$app/Contents/Info.plist"
done
plutil -insert LSUIElement -bool true "$app/Contents/Info.plist"
plutil -insert NSAppTransportSecurity -json '{"NSAllowsLocalNetworking":true}' "$app/Contents/Info.plist"
codesign --force --sign - "$app"
mkdir -p "$HOME/Applications"
rm -rf "$HOME/Applications/Radio Widget.app"
ditto "$app" "$HOME/Applications/Radio Widget.app"
echo "Built: $HOME/Applications/Radio Widget.app"
