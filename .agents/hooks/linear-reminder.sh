#!/bin/sh
case $(tr -d '[:space:]') in *'"stop_hook_active":true'*) exit 0 ;; esac
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0

branch=$(git branch --show-current) || exit 0
issue=$(printf '%s\n' "$branch" | grep -oiE '(^|[^a-z0-9_])kau-[0-9]+' | head -n 1 | tr -dc '0-9')
[ -n "$issue" ] || exit 0

status=$(git status --porcelain --untracked-files=all) || exit 0
ahead=$(git rev-list --count refs/remotes/origin/main..HEAD 2>/dev/null)
[ -n "$status" ] || [ "${ahead:-0}" -gt 0 ] || exit 0

work=$( (
  git rev-parse HEAD
  printf '%s\n' "$status"
  git diff --no-ext-diff --no-color HEAD
) 2>/dev/null | git hash-object --stdin) || exit 0
reminded=$(git rev-parse --absolute-git-dir)/linear-reminder || exit 0
grep -qsxF "$branch $work" "$reminded" && exit 0
printf '%s\n' "$branch $work" >>"$reminded" || exit 0

printf '{"decision":"block","reason":"%s"}\n' "Before you finish: update Linear issue KAU-$issue. \
Set the status (In Progress while implementing; Agent Review is set automatically when the PR opens; \
Human Review only when a person must decide or act, assigned to that person, saying exactly what is needed). \
Bring the description up to date (what landed, verification, open items), \
and add a comment with what you did, starting with your signature line. \
If the Linear MCP is unavailable, say so in your final message instead."
