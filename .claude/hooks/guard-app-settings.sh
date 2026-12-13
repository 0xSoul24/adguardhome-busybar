#!/usr/bin/env bash
# PreToolUse hook for Bash: stops a command from printing the BUSY Bar's app settings, which hold
# the AdGuard Home password in plain text. A request to /api/apps/settings is let through only
# when its answer is piped into jq with a filter that names the fields to keep.
#
# Only the part of the command that makes the request is checked: the command is split into
# separate commands (on newlines, ;, && and ||, not on pipes), and a part counts as a request when
# it runs curl, wget, xh or httpie, or holds a full http(s) URL ending in apps/settings. Source
# searches (grep apps/settings ...), test scripts that only mention the endpoint, and other
# requests in the same command are not checked.

cmd=$(jq -r '.tool_input.command // ""')

deny() {
  jq -n --arg reason "$1" '{hookSpecificOutput: {hookEventName: "PreToolUse",
    permissionDecision: "deny", permissionDecisionReason: $reason}}'
  exit 0
}

how="Pipe the answer into jq and name only the fields you need, e.g. jq '.values | {poll, rotate, default_pause}', or jq '.values | keys' to see what is stored."

# One command per line: line continuations joined, then split on ; && || (a pipe stays in its line).
parts=$(sed -e ':a' -e '/\\$/{N;s/\\\n//;ba' -e '}' <<<"$cmd" | sed -E 's/&&|\|\||;/\n/g')

while IFS= read -r part; do
  grep -qi 'apps/settings' <<<"$part" || continue
  grep -qiE '(^|[[:space:]|(`$])(curl|wget|xh|http|https)[[:space:]]|https?://[^[:space:]"'\'']*apps/settings' <<<"$part" || continue

  # Saving the answer to a file only moves the leak to the next command.
  sed -E 's#[0-9]*>[[:space:]]*/dev/null##g' <<<"$part" | grep -qE '(^|[[:space:]])(-o|--output|-O)([[:space:]]|$)|>[[:space:]]*[^&|[:space:]]' &&
    deny "The app settings hold the AdGuard Home password: do not save them to a file. $how"

  grep -qE '\|[[:space:]]*jq\b' <<<"$part" ||
    deny "The app settings hold the AdGuard Home password: never print the whole answer. $how"

  # A filter that keeps the whole object, or the password itself.
  grep -qiE 'password|username|tostring|tojson|to_entries|\[\]|\.\.|jq[[:space:]]+(-[a-zA-Z]+[[:space:]]+)*(['\''"][[:space:]]*\.(values)?[[:space:]]*['\''"]|\.(values)?([[:space:]]|$))' <<<"$part" &&
    deny "That jq filter can print the AdGuard Home password. $how"
done <<<"$parts"

exit 0
