#!/usr/bin/env bash
# Create the GitHub release for the plugin version on HEAD. Needs `gh` authenticated from the environment.
# Usage: scripts/release.sh [--dry-run]
set -euo pipefail

dry_run=0
case "${1:-}" in
  "") ;;
  --dry-run) dry_run=1 ;;
  *) echo "usage: scripts/release.sh [--dry-run]" >&2; exit 2 ;;
esac

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
plugin_version=$(jq -r .version "$root/wingman/.claude-plugin/plugin.json")
package_version=$(jq -r .version "$root/wingman/server/package.json")

if [ -z "$plugin_version" ] || [ "$plugin_version" = "null" ]; then
  echo "release: no version in wingman/.claude-plugin/plugin.json" >&2
  exit 1
fi
if [ "$plugin_version" != "$package_version" ]; then
  echo "release: plugin.json ($plugin_version) and server/package.json ($package_version) versions differ" >&2
  exit 1
fi

tag="v$plugin_version"
if gh release view "$tag" >/dev/null 2>&1; then
  echo "release: $tag already exists, nothing to do"
  exit 0
fi

notes=$(mktemp)
trap 'rm -f "$notes"' EXIT

# Lines after the "## <version>" heading up to the next "## " heading.
awk -v heading="## $plugin_version" '
  /^## / { if (on) exit; on = ($0 == heading); next }
  on { print }
' "$root/CHANGELOG.md" >"$notes"

if ! grep -q '[^[:space:]]' "$notes"; then
  echo "release: CHANGELOG.md has no notes under '## $plugin_version'" >&2
  exit 1
fi

sha=$(git -C "$root" rev-parse HEAD)

if [ "$dry_run" -eq 1 ]; then
  echo "release: dry run, would create $tag at $sha with these notes:"
  cat "$notes"
  exit 0
fi

gh release create "$tag" --target "$sha" --title "$tag" --notes-file "$notes"
echo "release: created $tag"
