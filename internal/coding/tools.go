package coding

import (
	"context"
	_ "embed"
	"fmt"
	"strings"
	"time"

	"lumi/internal/run"
	"lumi/internal/schema"
	"lumi/internal/tool"
)

var (
	//go:embed prompts/repositories.md
	repositories string
	//go:embed prompts/checkouts.md
	checkouts string
	//go:embed prompts/plan.md
	planFirst string
	//go:embed prompts/sandbox.md
	work string
	//go:embed prompts/publish.md
	thenPublish string
	//go:embed prompts/comment.md
	forComment string
)

const longestOpen = 20 * time.Minute

func prompt(r run.Run, stage stage, mayChange bool) string {
	var parts []string
	if !r.Narrow() {
		parts = append(parts, repositories)
	}
	parts = append(parts, checkouts)
	if mayChange && !r.Apart() {
		parts = append(parts, planFirst)
	}
	if mayChange && stage == changing {
		parts = append(parts, work, thenPublish)
	}
	if r.Apart() {
		parts = append(parts, forComment)
	}
	for i := range parts {
		parts[i] = strings.TrimSpace(parts[i])
	}
	return strings.Join(parts, "\n\n")
}

type action[In, Out any] func(ctx context.Context, r tool.Request, one *session, in In) (Out, error)

func result[In any](do action[In, string]) action[In, tool.Result] {
	return func(ctx context.Context, r tool.Request, one *session, in In) (tool.Result, error) {
		text, err := do(ctx, r, one, in)
		return tool.Result{Text: text}, err
	}
}

func inside[In any](s *Service, t tool.Spec, do action[In, tool.Result]) tool.Tool {
	return with(s, t, func(ctx context.Context, r tool.Request, in In) (tool.Result, error) {
		one, err := s.open(ctx, r, "")
		if err != nil {
			return tool.Result{}, err
		}
		return do(ctx, r, one, in)
	})
}

func with[In any](s *Service, t tool.Spec, do func(ctx context.Context, r tool.Request, in In) (tool.Result, error)) tool.Tool {
	t.Always = true
	t.Longest = max(t.Longest, longestOpen)
	return tool.New(t, func(ctx context.Context, r tool.Request, in In) (tool.Result, error) {
		out, err := do(ctx, r, in)
		if ctx.Err() != nil {
			return out, ctx.Err()
		}
		if r.Nested {
			return out, err
		}
		news, failed := s.news(ctx, r)
		switch {
		case failed != nil || news == "":
			return out, err
		case err != nil:
			return out, fmt.Errorf("%s\n\n%w", news, err)
		}
		out.Text = news + "\n\n" + out.Text
		return out, nil
	})
}

func (s *Service) allTools() []tool.Tool {
	project := schema.May("project", schema.String("The cloned project (path, ID or checkout name); optional with one checkout."))
	command := schema.Need("command", schema.String("").Between(1, 8000))
	cwd := schema.May("cwd", schema.String("Relative to the checkout."))
	size := func(name string) schema.Field { return schema.May(name, schema.Int("").Between(64, 4096)) }
	gitlab := schema.String("GitLab project: full path from the top-level group (group/subgroup/name) or numeric project ID").Between(1, 255)
	process := schema.Need("id", schema.String("").Between(1, 100))
	compose := []schema.Field{
		project,
		schema.May("files", schema.List("Compose files relative to the checkout, in -f order; default: the directory's compose file and its override file.", schema.String("").Between(1, 500)).Between(0, 10)),
		schema.May("directory", schema.String("Where to look for the default compose file.")),
		schema.May("profiles", schema.List("", schema.String("").Between(1, 63)).Between(0, 16)),
	}
	return []tool.Tool{
		with(s, tool.Spec{
			Name:        "clone_repository",
			Description: "Clone a GitLab project the channel's GitLab instance can read into this thread's sandbox (/workspace/<checkout>).",
			Input: schema.Object(
				schema.Need("project", gitlab),
				schema.May("ref", schema.String("An existing branch to base the change on; the merge request targets it. Omit it for the default branch. A ref in a linked file URL only shows where the user looked: name a branch only when the user asks for one.")),
			),
		}, func(ctx context.Context, r tool.Request, in cloneInput) (tool.Result, error) {
			text, err := s.clone(ctx, r, in)
			return tool.Result{Text: text}, err
		}),
		inside(s, tool.Spec{
			Name:        "find_references",
			Description: "List the files of every cloned checkout that contain a fixed string at the commit it was cloned at, as <checkout>/<path> (lockfiles and minified files left out). Use it for each symbol, endpoint path, route, event or config key the plan changes, and list the matches as callers.",
			Input:       schema.Object(schema.Need("search", schema.String("The fixed string as callers write it, such as a qualified name.").Between(1, 500))),
		}, result(s.findReferences)),
		inside(s, tool.Spec{
			Name:        "read_file",
			Description: "Read a file from a checkout in the sandbox. Text files come back as text \u2014 use offset/limit to read a line range from large files. Pictures come back as a picture you can view directly. Other binary files return only their metadata (path, size, mime type) since their raw contents are not useful to read.",
			Input: schema.Object(
				schema.Need("path", schema.String("The path to the file to read, starting with the checkout (e.g., \"app/data/config.json\")")),
				schema.May("offset", schema.Int("Line number to start reading from (1-indexed). Defaults to line 1 if omitted.").Between(1, 1e9)),
				schema.May("limit", schema.Int("Maximum number of lines to read. Defaults to the end of the file if omitted.").Between(1, 1e9)),
				schema.May("showLineNumbers", schema.Bool("Prefix each line with its line number. Defaults to true if omitted.")),
			),
		}, s.readFile),
		inside(s, tool.Spec{
			Name:        "list_files",
			Description: listAbout,
			Input: schema.Object(
				schema.May("path", schema.String("Directory path to list")),
				schema.May("maxDepth", schema.Int("Maximum depth to descend (default: 2). Similar to tree -L flag.").Between(1, 100)),
				schema.May("showHidden", schema.Bool("Show hidden files starting with \".\" (default: false). Similar to tree -a flag.")),
				schema.May("dirsOnly", schema.Bool("List directories only, no files (default: false). Similar to tree -d flag.")),
				schema.May("exclude", schema.String("Pattern to exclude (e.g., \"node_modules\"). Similar to tree -I flag.")),
				schema.May("extension", schema.String("Filter by file extension (e.g., \".ts\"). Similar to tree -P flag.")),
				schema.May("pattern", schema.List("Glob pattern(s) to filter files. Omit this parameter to list all files (do NOT pass \"*\"). Use \"**/*.ext\" to match files recursively across directories. \"*\" only matches within a single directory level (standard glob). Glob patterns only filter files \u2014 directories are always shown to preserve tree structure. Examples: \"**/*.ts\", \"src/**/*.test.ts\", \"*.config.{js,ts}\".", schema.String(""))),
				schema.May("respectGitignore", schema.Bool("Leave out what .gitignore names (default: true).")),
			),
		}, result(s.listFiles)),
		inside(s, tool.Spec{
			Name:        "grep",
			Description: grepAbout,
			Input: schema.Object(
				schema.Need("pattern", schema.String("Regex pattern to search for").Between(1, 1000)),
				schema.May("path", schema.String("File, directory, or glob pattern to search within (default: \".\"). A plain path searches that file or directory. A glob pattern (e.g., \"**/*.ts\", \"app/src/**/*.test.ts\") filters which files to search.")),
				schema.May("contextLines", schema.Int("Number of lines of context to include before and after each match (default: 0)").Between(0, 50)),
				schema.May("maxCount", schema.Int("Maximum matches per file. Moves on to the next file after this many matches. Similar to grep -m flag.").Between(1, 1000)),
				schema.May("caseSensitive", schema.Bool("Whether the search is case-sensitive (default: true)")),
				schema.May("includeHidden", schema.Bool("Include hidden files and directories (names starting with \".\") in the search (default: false)")),
			),
		}, result(s.grep)),
		inside(s, tool.Spec{
			Name:        "file_stat",
			Description: "Get file or directory metadata from a checkout in the sandbox. Returns type, size, and modification time.",
			Input:       schema.Object(schema.Need("path", schema.String("The path to check"))),
		}, result(s.fileStat)),
		inside(s, tool.Spec{
			Name:        "write_file",
			Description: "Write content to a file in a checkout in the sandbox. Creates parent directories if needed.",
			Changes:     true,
			Input: schema.Object(
				schema.Need("path", schema.String("The path where to write the file (e.g., \"app/data/output.txt\")")),
				schema.Need("content", schema.String("The content to write to the file")),
				schema.May("overwrite", schema.Bool("Whether to overwrite the file if it already exists (default: true)")),
			),
		}, result(s.writeFile)),
		inside(s, tool.Spec{
			Name:        "edit_file",
			Description: editAbout,
			Changes:     true,
			Input: schema.Object(
				schema.Need("path", schema.String("The path to the file to edit")),
				schema.Need("old_string", schema.String("The exact text to find and replace. Must be unique in the file.")),
				schema.Need("new_string", schema.String("The text to replace old_string with")),
				schema.May("replace_all", schema.Bool("If true, replace all occurrences. If false (default), old_string must be unique.")),
			),
		}, result(s.editFile)),
		inside(s, tool.Spec{
			Name:        "mkdir",
			Description: "Create a directory in a checkout in the sandbox",
			Changes:     true,
			Input: schema.Object(
				schema.Need("path", schema.String("The path of the directory to create")),
				schema.May("recursive", schema.Bool("Whether to create parent directories if they do not exist (default: true)")),
			),
		}, result(s.mkdir)),
		inside(s, tool.Spec{
			Name:        "delete",
			Description: "Delete a file or directory from a checkout in the sandbox",
			Changes:     true,
			Input: schema.Object(
				schema.Need("path", schema.String("The path to the file or directory to delete")),
				schema.May("recursive", schema.Bool("If true, delete directories and their contents recursively. Required for non-empty directories.")),
			),
		}, result(s.delete)),
		inside(s, tool.Spec{
			Name:        "exec",
			Description: fmt.Sprintf("Run a shell command (bash -c) in a checkout in the sandbox and return its output. For setup, exploration and one-off checks; at most %d s. Run checks and test suites with verify, and long or background work (installs, dev servers, task up) with start_process.", int(longestExec.Seconds())),
			Changes:     true,
			Longest:     longestTool,
			Input:       schema.Object(project, command, cwd, schema.May("timeoutSeconds", schema.Int("").Between(1, 3600))),
		}, result(s.exec)),
		inside(s, tool.Spec{
			Name:        "verify",
			Description: "Run one of the repository's checks or test suites (lint, typecheck, tests, its full check) in the sandbox and record the result against the current files. It may run as long as the run's remaining budget. Run the command unpiped (no | head or | tail): its output is already shortened, and a failure anywhere in a pipe fails the check.",
			Changes:     true,
			Longest:     longestTool,
			Input:       schema.Object(project, command, cwd),
		}, result(s.verify)),
		inside(s, tool.Spec{
			Name:        "start_process",
			Description: "Start a long-running command in a checkout in the background (an install, task up, a dev server) and return its process ID at once. Follow it with process_logs and wait_for_port; end it with stop_process.",
			Changes:     true,
			Input:       schema.Object(project, command, cwd),
		}, result(s.startProcess)),
		inside(s, tool.Spec{
			Name:        "process_logs",
			Description: "A background process's new output since the last process_logs call, and whether it still runs or how it ended.",
			Changes:     true,
			Input:       schema.Object(process),
		}, result(s.processLogs)),
		inside(s, tool.Spec{
			Name:        "stop_process",
			Description: "Stop a background process (with every process it started) and return how it ended.",
			Changes:     true,
			Input:       schema.Object(process),
		}, result(s.stopProcess)),
		inside(s, tool.Spec{
			Name:        "wait_for_port",
			Description: "Wait until something accepts TCP connections on a port in the sandbox (localhost), up to timeoutSeconds. Name the process that should listen to stop waiting when it ends.",
			Changes:     true,
			Longest:     longestTool,
			Input: schema.Object(
				schema.Need("port", schema.Int("").Between(1, 65535)),
				schema.May("timeoutSeconds", schema.Int("Default: 120").Between(1, 1800)),
				schema.May("process", schema.String("").Between(1, 100)),
			),
		}, result(s.waitForPort)),
		inside(s, tool.Spec{
			Name:        "compose_up",
			Description: "Start a repository's Docker Compose stack in the sandbox (docker compose up -d --build) and report each service's port and port conflicts. All services use the network of the sandbox and find each other by name; then wait_for_port.",
			Changes:     true,
			Longest:     longestTool,
			Input:       schema.Object(compose...),
		}, result(s.composeUp)),
		inside(s, tool.Spec{
			Name:        "compose_down",
			Description: "Stop a repository's Compose stack (docker compose down --remove-orphans; named volumes are kept). Pass the same files, directory and profiles as compose_up.",
			Changes:     true,
			Longest:     longestTool,
			Input:       schema.Object(compose...),
		}, result(s.composeDown)),
		inside(s, tool.Spec{
			Name:        "screenshot",
			Description: "Open a URL in headless Chromium in the sandbox and return a PNG of the page plus the browser console's errors. The PNG is also kept in the sandbox's media directory.",
			Changes:     true,
			Input:       schema.Object(schema.Need("url", schema.String("").Between(1, 2000)), size("width"), size("height")),
		}, s.screenshot),
		inside(s, tool.Spec{
			Name:        "record_video",
			Description: fmt.Sprintf("Record a page in headless Chromium as an MP4 video of up to %d s (after it loaded). The video stays in the sandbox's media directory; the result names it and the console errors.", longestVideo),
			Changes:     true,
			Input:       schema.Object(schema.Need("url", schema.String("").Between(1, 2000)), schema.Need("seconds", schema.Int("").Between(1, longestVideo)), size("width"), size("height")),
		}, result(s.recordVideo)),
		inside(s, tool.Spec{
			Name:        "provide_git_dependency",
			Description: "Provide another GitLab repository the task's tooling clones by itself (e.g. an API repository a build task clones over SSH): it is cloned with the channel's GitLab access and placed in the sandbox, where its git@…, ssh:// and https:// URLs ending in .git resolve to that copy. Other repositories are not affected.",
			Changes:     true,
			Input:       schema.Object(schema.Need("project", gitlab)),
		}, result(s.provide)),
	}
}

const (
	listAbout = `List files and directories of the checkouts in the sandbox.
Returns a compact tab-indented listing for efficient token usage.
Options mirror common tree command flags for familiarity.

Examples:
- List the checkouts: { path: "." }
- Deep listing: { path: "app/src", maxDepth: 5 }
- Directories only: { path: "app", dirsOnly: true }
- Exclude node_modules: { path: "app", exclude: "node_modules" }
- Find TypeScript files: { path: "app/src", pattern: ["**/*.ts"] }
- Find config files: { path: "app", pattern: ["*.config.{js,ts}"] }
- Multiple patterns: { path: "app", pattern: ["**/*.ts", "**/*.tsx"] }

To list ALL files, omit the pattern parameter — do NOT pass pattern: ["*"].`
	grepAbout = `Search file contents using a regex pattern. Walks the checkouts and returns matching lines with file paths and line numbers.

Usage:
- Basic search: { pattern: "TODO" }
- Regex: { pattern: "function\\s+\\w+\\(" }
- Multiple terms: { pattern: "TODO|FIXME|HACK" }
- Case-insensitive: { pattern: "error", caseSensitive: false }
- Search in directory: { pattern: "import", path: "app/src" }
- Filter by glob: { pattern: "import", path: "**/*.ts" }
- Combined path + glob: { pattern: "import", path: "app/src/**/*.ts" }
- Multiple file types: { pattern: "import", path: "**/*.{ts,tsx,js}" }
- Multiple directories: { pattern: "TODO", path: "app/{src,lib}/**/*.ts" }
- With context: { pattern: "function", contextLines: 2 }`
	editAbout = `Edit a file by replacing specific text. The old_string must match exactly and be unique in the file.

Usage:
- Read the file first to get the exact text to replace.
- By default, read file output includes line number prefixes (e.g., "     1→"). Ensure you preserve the exact indentation as it appears AFTER the arrow. Never include any part of the line number prefix in old_string or new_string.
- Include enough surrounding context (multiple lines) to make old_string unique. If it still isn't unique, include more lines.
- Use replace_all only when intentionally replacing all occurrences.`
)
