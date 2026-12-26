package sandbox

import "regexp"

var generated = regexp.MustCompile(`(^|/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|composer\.lock|Gemfile\.lock|Cargo\.lock|poetry\.lock|Pipfile\.lock|uv\.lock|go\.sum|packages\.lock\.json|[^/]+\.min\.(js|css)|[^/]+\.map)$`)

func Generated(file string) bool { return generated.MatchString(file) }
