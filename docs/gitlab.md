# Setting up GitLab access

Assign a GitLab instance to channels that should read GitLab. Plain answers
and other read tools still work without one.

## What the agent can do

The tool runtime sends typed operations to the GitLab REST API over HTTPS. The
model never supplies a URL, host, endpoint or credential. The token travels
only in the `PRIVATE-TOKEN` header. A read follows at most three redirects,
and only within the instance host's API (GitLab redirects reads of a renamed
project). A write follows none.

Answers and Code Mode scripts get the same bounded results: selected fields,
at most 100 items, long texts cut with a marker, at most 60 000 bytes per
result. `get_repository_file` returns the decoded
text of the file, cut at 12 000 characters. A binary file, or a file larger
than 60 000 bytes, comes back without content and with a `content_note`. The
tool runtime decodes the file before it redacts credentials from the result
([below](#redaction-and-sensitive-files)).

| Kind | Operations                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read | `get_project`, `list_projects`, `get_issue`, `list_issues`, `get_issue_notes`, `search`, `list_branches`, `list_tags`, `list_merge_requests`, `get_merge_request`, `get_merge_request_diffs`, `get_merge_request_commits`, `get_merge_request_notes`, `get_merge_request_pipelines`, `list_pipelines`, `get_pipeline`, `get_pipeline_jobs`, `get_job`, `get_job_trace`, `list_repository_tree`, `get_repository_file`, `get_commit`, `list_commits`, `list_deployments` |

### Redaction and sensitive files

Every GitLab answer goes through one redaction in the tool runtime before it
leaves it. A JSON answer is parsed, every string in it is redacted after
decoding (so an escaped newline or quote hides nothing), and the JSON is
written again with the same structure. An answer that should be JSON but
doesn't parse, or that the capture bound cut, is withheld with the reason.
So is a 2xx answer whose connection dropped mid-body. A failure body is
redacted as JSON when it parses; when it starts like JSON (`{` or `[`) but
was cut at its bound or is malformed, it is withheld with the reason,
because a JSON escape (`\u0041uthorization`) would hide a secret from the
text rules; any other failure body is redacted as text. A withheld answer
keeps its status, HTTP status and `truncated` flag, so a smaller-page retry
still works. A job trace stays text: the runtime cleans it as the agent
would (terminal escapes, control characters and carriage-return overwrites
go, section markers become `[section <name>]`) and then redacts it, so a
token right after a colour escape (`\x1b[31mghp_...`) has a word boundary
before it. The identity fields of an answer skip the pattern rules
([below](#identity-fields)).

The redaction replaces with `[redacted]`:

- the credentials the runtime holds;
- GitLab tokens (`glpat-`, `gldt-`, `glptt-`, `glrt-`, `gloas-`, `glcbt-`,
  `glimt-`), AWS access key IDs (`AKIA`, `ASIA`), GitHub tokens (`ghp_`,
  `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), Google API keys (`AIza`),
  Vault tokens (`hvs.`), Slack tokens (`xoxa-`, `xoxb-`, `xoxp-`, `xoxe-`,
  `xoxr-`, `xapp-`), and `sk-`, `ATP`, `ddpat_` and `ddsat_` keys;
- `Basic` and `Bearer` credentials, the rest of an `Authorization:` or
  `Proxy-Authorization:` line (or its quoted value, as in
  `{"Authorization": "..."}`, when the line ends after it or `,`, `;`, `)`,
  `}` or `]` follows; with other text after it, as in `"Token" x`, the rest
  of the line goes; a header with nothing after the colon on its line
  stays), `Private-Token`, `Job-Token` and `Deploy-Token` values after `:`
  or `=`, bare or quoted (also as a JSON key; in the quotes the whole
  header sits in, as in `-H "Private-Token: x"`, the value runs to the
  closing quote);
- the value of `token=` and of every `*_token=` name (`access_token=`,
  `private_token=`, `auth_token=`, `refresh_token=`, `job_token=`), in a
  form body (`-d "token=x"`) as in an assignment, and in a URL query (after
  `?` or `&`) up to the next `&`, `#`, quote or whitespace, so
  `?job_token=x&page=2` keeps `&page=2`;
- in a JSON answer, a string value whose key names a header or an
  assignment the text rules cover (`Authorization`, `Proxy-Authorization`,
  `Private-Token`, `Job-Token`, `Deploy-Token`, `*_token`, `*_secret`,
  `*_password`, any case, `APP__TOKEN` too), whole: the answer's parsed strings are redacted
  one at a time, so `{"DB_PASSWORD": "x"}` holds no `=` or `:` for the text
  rules to see;
- the user and password in a URL (`https://user:password@host`, also with
  an empty user name, `https://:password@host`);
- the value assigned to a name ending in `_SECRET`, `_PASSWORD` or `_TOKEN`
  (also after more than one underscore, `APP__TOKEN`) with `=` or `:=`, and
  with `:` when the value is quoted (YAML, JSON). When the whole assignment
  sits in quotes (`-e "NAME=a b"`, `'NAME=a b'`, `\"NAME=a b\"`), the value
  runs to the closing quote: inside `"` a backslash escapes the next
  character, inside `'` a doubled `''` is a quote. Otherwise the value after
  `=` is the whole shell word: quoted and unquoted parts next to each other
  are one value (`'a'b"c"`, `""x`, `\"a b\"`), a backslash escapes the
  next character (`one\ two`, `x\&y`), `${...}` and `$(...)` are one part,
  and the word ends at unquoted whitespace, `;`, `&`, `|`, `<`, `>` or `)`.
  After `:` the value is one quoted string (`"..."`, `'...'`, or
  `\"...\"`, JSON inside a JSON string). A quote that doesn't close on its
  line takes the rest of the line. A value that is one quoted part keeps
  its quotes around `[redacted]`. An empty value, `$NAME`, `${NAME}`
  (letters, digits, `_` and `.` only), `$(...)` and the masking markers
  `[redacted]` and `[MASKED]` stay, also in one pair of quotes, and so does
  a value after `==` or `===` (a comparison). A fallback expansion such as
  `${NAME:-x}`, `${NAME:=x}`, `${NAME-x}` or `${NAME=x}` holds a value and
  is redacted, as is a value that starts with `=` inside quotes (`"=x"`).

A private key block (`-----BEGIN ... PRIVATE KEY-----` through the next
`END` line) becomes `[private key withheld]`. A block without an `END` line
is withheld to the end of the text. Nothing in between ends a block. In a
merge request description, the agent's own marker lines inside a withheld
block come back right after `[private key withheld]`, each alone on its
line: only whole lines in their fixed format (`<!-- support-agent:start -->`,
`<!-- support-agent:publication:<uuid> -->`, `[task:<32 to 64 hex>]`,
`<!-- support-agent:end -->`), never the text between or after them. Where
other lines separated two marker lines, an empty line still does, and a
block's `END` line comes back as `[private key withheld]` once a marker line
came back, so markers adjacent in the redacted text were adjacent in the
original. So a person's key header without an `END` line above the agent's
section never hides its task ownership and publication footer, and a marker
a person writes into a key block brings back nothing but itself.
In a job trace the runtime follows the blocks over
the whole stream, so the retained head or tail never shows key material
from a block whose `BEGIN` or `END` line it cut off. It finds the markers
in the text the agent reads: terminal escapes, control characters and
carriage returns inside a marker (`-----BEGIN RSA \x1b[0mPRIVATE KEY-----`)
hide nothing. The trace's byte counts stay those of the raw log. The partial line at the retained part's cut edge
is dropped, so a value never appears without the name before it. A
retained part with no line break at all (one line longer than the bound) is
dropped whole: the trace comes back empty with `returned_bytes` 0 and a
warning that says so.

Sensitive files are decided by the file name at any depth, ignoring case:
`.env` and `.env.*`, `*.pem`, `*.key`, `*.p12`, `id_rsa*`, `.netrc` and
`.npmrc`. `.env.example`, `.env.sample` and `.env.template` are not
sensitive and read with the normal redaction. For a sensitive file:

- `get_repository_file` is refused before any request to GitLab;
- a `search` blob match keeps its project, path and ref and says it was
  withheld, without its content; the row stays, so the page's next-page
  notice is unchanged;
- a merge request diff whose old or new path is sensitive keeps its paths
  and flags, with `diff: null` and a note that it was withheld;
- `list_repository_tree` still lists its name.

The answer's warnings say how many rows were withheld.

This is defence in depth, not a boundary. It does not cover:

- a secret in a shape the patterns don't know, such as a bare random
  password, a key without a known prefix, or a value assigned to another
  name (`API_KEY=`, `--password x`, `ENV DB_PASSWORD x`);
- a secret split over lines, encoded (base64, URL encoding) or in a binary
  file;
- a secret in a file whose name isn't on the list, such as
  `config/secrets.yml`, or in a diff of such a file;
- a secret in a commit message or title: these are redacted by pattern
  too, never withheld;
- a secret in an identity field (a branch name, a project path or URL):
  only the runtime's own credentials and URL credentials are taken out of
  those ([below](#identity-fields));
- the agent's own checkouts in sandbox mode: those reads don't
  go through the tool runtime;
- custom MCP servers and the other tool services, which keep their own
  redaction of held credentials.

False positives are possible: the assignment rule also redacts code such as
`db_password = read_secret()` and prose such as `my-token=x`, a quote that
doesn't close takes the rest of its line, a quoted assignment takes
everything up to its closing quote (`"NAME=x; echo done"`), and text after
a private key header without an `END` line is withheld.

Every rule runs in time linear in the text: a URL scheme is matched up to
25 characters, and an unclosed quote, `${` or `$(` ends at its line, so
long adversarial input (a 200 KB run of `a-` or of unclosed `${`) costs
milliseconds.

The merge request update reads the description whole and unredacted inside
the runtime ([below](#publication-writes)), so a person's text reaches
GitLab as they wrote it; only what the runtime answers is redacted.

#### Identity fields

The structural identity fields of an answer skip the pattern rules: branch
and ref names (`source_branch`, `target_branch`, `ref`, `default_branch`,
and a branch's `name` in `list_branches`), project identity (`path`,
`path_with_namespace`, `name_with_namespace`, `full_path`,
`http_url_to_repo`, `ssh_url_to_repo`, `web_url`, `references`), IDs
and commit SHAs (`id`, `iid`, `sha`, `short_id`, `parent_ids`, `*_sha`),
and an upload's `url` and `markdown` in `upload_project_file` (they carry
the file name, and the normalizer accepts only `/uploads/<hex>/<file name>`
and the link to it, so `sk-checkout-flow.png` stays attachable), with
everything below such a key. The app needs them exact, and they carry
names, not file content. A valid branch name or project path that starts
like a token (`release/xapp-...`, `group/glrt-...`) would otherwise reach
the app redacted, and two names that redact to the same text would look
alike: publication would push, upload and reply to a merge request a person
retargeted, a mention run would check out against the old target, the
pipeline watch would compare with the wrong branch, and a clone or a
mention run's checkout would refuse the redacted project path. So
publication, the pipeline watch, a mention run's resume and the target
comparison compare these fields exactly with what the app recorded.

An identity field still loses every credential the runtime holds (its exact
value), and a URL field with `user:password@` in it loses those. The same
names in free text (a title, a description, a commit message) get every
rule.

"What changed" in a project and a time window takes three reads:
`list_commits` (`since`, `until`, optionally a `ref` and a `path`),
`list_merge_requests` with `merged_after` and `merged_before` (the state then
defaults to `merged`), and `list_deployments` (`environment`,
`updated_after`, `updated_before`, newest first, at most 20 per page because
each deployment carries its job). A reversed window is refused instead of
answering an empty list. A full page says which page to read next, so a busy
window is not taken as complete. GitLab has no group-wide commit or
deployment list, so these name one project. The tools refuse an argument
they do not know instead of dropping it, so a misspelled filter never widens
a read.

`list_tags` lists a project's tags, newest first, optionally by a name filter
(`^v7`, `.0$`), newest tag first by creation date (a lightweight tag sorts by
its commit's date). Each row keeps the tag's name, message and creation date
(annotated tags only; a lightweight tag has neither) and the tagged commit's
SHA, title and date; release notes, `protected` and commit e-mail addresses
stay out. In projects that release by tag it shows what was released and
when. Whether a merged change made it into a release is `list_commits` with
the tag as `ref`, from the earliest commit date of the merge request's commits
until just after its `merged_at` (a rebase can date them days before the
merge), matched by SHA. A title match is only a lead until `get_commit`'s
message and author confirm it. A squash, or a rebase at merge, can land a
commit with a new SHA and another title, so no match means inconclusive, not
unreleased.

The model's tools are these reads only. It cannot comment, open or change
issues or merge requests, merge, retry jobs, start pipelines, or change
branches, tags, CI variables or project settings. There are two exceptions,
both in sandbox mode with publication: the model may close and reopen the
thread's own task merge requests
([below](#closing-and-reopening-a-task-merge-request)), and it may comment on
the merge requests of a review that the requester started
([below](#review-comments)).

### Publication writes

The typed contract between the agent and the tool runtime is version 14. Deploy both from the same revision; the agent refuses a tool runtime with another
version. Besides the reads, it has nine writes. Only the agent's publication
step, its close and reopen tools, the pipeline watch, the
[mention pass](#gitlab-mentions) and the
[review comments](#review-comments) call them. None is a
model tool or in the read catalog above, so no answer, Code Mode script or
exploration can reach them; the model reaches `set_merge_request_state` only
through `close_merge_request` and `reopen_merge_request`, whose targets come
from the thread's publication records, and `create_merge_request_comment` only
through `comment_on_merge_request`, whose targets the requester confirmed.
They are tested against the behaviour of GitLab 19.6 (the oldest release
publication supports, a chosen floor) and of 19.7, which adds the version
check of an update (below). [The pipeline watch](sandbox.md#the-pipeline-watch)
(on with publication; `CI_FIX_MAX_ATTEMPTS` is its repair budget) uses reads
of the catalog above
(`get_merge_request`, `get_merge_request_pipelines`, `get_pipeline_jobs`,
`get_job` and `get_job_trace`), through the GitLab assignment the
publication recorded and never as a model tool; its fix runs publish
through the same update. For a failed pipeline, the controller also reads up to one failed trigger job from the [GitLab trigger jobs endpoint](https://docs.gitlab.com/api/jobs/#list-all-trigger-jobs-by-pipeline). A failed or unreadable trigger check prevents a target-blocked verdict. It sends `mark_merge_request_ready` once the pipeline
passes and all publication items clear, or after a person accepts every proven target failure in the selected pipeline and the other items clear ([below](#marking-a-draft-ready)). It also needs GitLab 19.6 or later.

| Write                               | Request                                                                                                                                                                                 | Accepts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `create_merge_request`              | `POST /projects/:id/merge_requests`                                                                                                                                                     | A source and a target branch that differ, a title (up to 255 characters), a description (up to 60 000) and `draft` (the runtime sends the title with GitLab's `Draft: ` prefix). A `support-agent/` branch is never a target. The source branch is kept on merge.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `update_merge_request`              | `PUT /projects/:id/merge_requests/:iid`                                                                                                                                                 | The agent's section of the description, and a new title with the one it replaces. Nothing else: no state change, no labels, no people, no branch.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `set_merge_request_state`           | `PUT /projects/:id/merge_requests/:iid` with only `state_event`                                                                                                                         | `close` or `reopen` of one merge request of a numeric project, for a task (its workspace ID) and the target branch the task merge request must still have. Nothing else.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `mark_merge_request_draft`          | `PUT /projects/:id/merge_requests/:iid` with the draft title and any `lock_version`                                                                                                     | The CLI runtime checks the task, numeric project, expected head and target branch. The publisher reads back the draft state before continuing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `mark_merge_request_ready`          | `PUT /projects/:id/merge_requests/:iid` with whichever of `title`, `reviewer_ids` and `description` change, and `lock_version` when GitLab answers one; no request when nothing changes | One merge request of a numeric project, for a task, the target branch it must still have, the expected head (`expected_sha`) and up to 5 reviewer usernames. An accepted target failure uses `accepted_failed_pipeline_id` for the description. A restoration after a refused push uses `restore: true`, the old head and no reviewers.                                                                                                                                                                                                                                                                                                                                              |
| `reply_to_merge_request_discussion` | `POST /projects/:id/merge_requests/:iid/discussions/:discussion_id/notes` with only `body`                                                                                              | A numeric project, an IID and a discussion ID, with either a run's text (up to 8 000 characters, no control characters, no line that starts with `/`, so no quick action; a word joiner follows every `@` and every HTML entity of it, since GitLab decodes entities before it reads a name, so no one is notified) or one of the fixed refusals by name (`scope`, `access`, `authority`, `unavailable`), whose text is the runtime's own. The runtime first reads the merge request, as for an update, and sends a run's text only to an open task merge request from a `support-agent/` branch of the project itself. A fixed refusal goes to any merge request the token reaches. |
| `create_merge_request_comment`      | `POST /projects/:id/merge_requests/:iid/discussions` with `body` and `position` for a code line, or `POST /projects/:id/merge_requests/:iid/notes` with only `body`                     | A numeric project, an IID, the three `diff_refs` commits of the reviewed version, a text under the rules of a mention reply but with at most 2 000 characters, and for a code line its paths and line numbers. The runtime first reads the merge request and refuses one that is not open, comes from a fork, or has another head commit or other `diff_refs` than the reviewed version, and a text that holds the instance's credential.                                                                                                                                                                                                                                            |
| `mark_todo_done`                    | `POST /todos/:id/mark_as_done`                                                                                                                                                          | One To-Do of the token's own user, by its ID.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `upload_project_file`               | `POST /projects/:id/uploads` (one `file` form part)                                                                                                                                     | A PNG or an MP4 of at most 32 MiB, by its first bytes (the PNG signature, or an MP4 `ftyp` box at offset 4), under a plain name whose extension matches the type.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

The agent never sends a whole description in an update, only its section
(from `<!-- support-agent:start -->` to `<!-- support-agent:end -->`, with
the `[task:<workspace>]` marker as its last line) and the target branch the task merge
request must still have. Right before the write, the tool runtime reads the
merge request itself, whole and unredacted, without following a redirect.
It sends the update only when that read is still the open task merge
request:

- the same IID, and the same project for a numeric project;
- source and target in that project (not a fork's merge request);
- a `lock_version` that is a number, when GitLab answers one;
- `opened`, with the expected target branch, and with the marker's task
  branch (`support-agent/<first 16 characters of the workspace>`) as its
  source branch;
- a description that holds the section markers exactly once each, in
  order, and whose section ends with the same task marker. A marker quoted
  elsewhere doesn't count, so a person's merge request on the task branch
  is never taken for the task's.

It then sends that description back with only the section replaced. A
person's text around it reaches GitLab as read, even text the runtime's
redaction would rewrite in an answer, or text longer than a read answers.
Otherwise the update is refused before it is sent, with the reason. Every
update carries the section, so the runtime always reads and checks first;
a title alone is refused. A new title comes with the one the agent last
set (`expected_title`) and goes with the update only while the merge
request's title is still that one, so a title a person changed stays
theirs. Both titles are compared without a draft mark as GitLab 19.6
reads one (`Draft:`, `[Draft]` or `(Draft)` at the start, after any
spaces GitLab strips, in any case;
`WIP:` and `Draft -` are part of the title), and a title with no other text
is refused. The new title keeps the merge request's
current draft state. A follow-up with open verification items first marks a ready MR draft in a separate guarded write. If the runtime finds the MR already draft at the guarded write, it refuses the transition. Publish again to continue on the draft. If the push is refused, the publisher can restore ready at the old head. That restoration changes only the title. An unconfirmed push leaves the MR in draft. A section a person saved with CRLF line endings keeps its footer. The agent's markers can appear in a created description only as
its one section.

The update carries the `lock_version` of that read. GitLab refuses it with
`409` when a person saved the merge request in between, so their edit is
never replaced. Nothing was written, and the runtime doesn't repeat the
request; the answer's category is `stale` (an update's or a state change's `409` only). The
publication step then has the runtime read and write once more; any other
refusal ends it.

GitLab before 19.7 has no such check: its read has no `lock_version` field
and its update ignores one. Only when the field is absent does the runtime
send the update without it, right after the read with nothing in between;
a field that is present but not a number means the update is not sent. A
person's description saved after GitLab read it for the runtime and before it
applies the update is replaced (GitLab Premium keeps the earlier
description in the merge request's description history); their title only
when the update sets one. Every other check above still
applies.

#### Marking a draft ready

GitLab 19.6 has no `draft` field in its API: a merge request is a draft
while its title starts with `Draft:`. With `CODING_MR_DRAFT=on` the agent
opens a task merge request that way, and once the pipeline of the commit it
published passed, the pipeline watch sends `mark_merge_request_ready`,
holding the thread's task lock so no run of the thread publishes meanwhile.
The tool runtime first looks up each reviewer with `find_user`
(`GET /users?username=`, a controller read that is no model tool): an exact
username of an `active` user, or the write is refused. Then it
reads the merge request as for a state change (the same IID in the same
numeric project, not a fork's, the task's branch, the expected target
branch, the task's section) and sends the write only while it is `opened`
and its head is `expected_sha`, so a push before that read refuses it; a
title that is only draft marks refuses it for good. It
sends one `PUT` right after the read, with the title without its draft
prefix, `reviewer_ids` as the current reviewers plus the requested ones
(GitLab replaces the set), the description with the section's "Pipeline:
running" line replaced by "Pipeline: passed on <commit>; marked ready.",
and the read's `lock_version` when GitLab answers one. For an accepted failed
pipeline, the controller supplies `accepted_failed_pipeline_id`. The bot section
names that failed pipeline, the commit, and the decision made in the task thread. When nothing of that
needs to change, it sends nothing and answers the read, so a repeat changes
nothing. GitLab 19.6 has no conditional update on the head: a push between
the read and the `PUT` is not refused, but the answer shows the new head
and the watch reports it for a person. GitLab drops a reviewer who has no
access to the project; the watch checks the answer and names such a
reviewer in its report.

The token's user needs the Developer role on the project to edit the title
and the reviewers. A current reviewer without a positive ID makes the read
unusable, and the write is tried again on a later pass.

#### GitLab mentions

With [`CODING_MR_MENTIONS=on`](sandbox.md#gitlab-mentions) the agent reads
the To-Dos of the token's own user (`list_todos`), the author's role in the
project and in every other project the thread's workspace holds
(`get_project_member`, at admission and again when the run starts) and the
comment's discussion
(`get_merge_request_discussions`). These three are controller reads, never
model tools. It answers in that discussion (`reply_to_merge_request_discussion`) and closes the To-Do
(`mark_todo_done`). Mentions reach the agent as To-Dos of the token's user,
so people mention that user (a group or project token's bot user, for
example `@<bot>`). The comment must name that user itself, in Markdown
prose (not in a code block or code span): a group's mention also gives the
bot user a To-Do, and such a To-Do is marked done without a reply. The pass reads the user's username with `get_current_user`.

With [`CODING_MR_DIGESTS=on`](sandbox.md#comment-digests) the agent reads a
watched task merge request's discussions with the same
`get_merge_request_discussions`, and the token's user with
`get_current_user`, to leave out its own comments. Digests write nothing to
GitLab.

The fixed refusals are:

- `scope`: "I only change merge requests I opened for a task. Ask in Slack
  to start a task for this change."
- `access`: "Only project members with the Developer role or higher can ask
  me for a change here."
- `workspace_access`: "I couldn't confirm that you have the Developer role or
  higher on every repository this thread works in. Ask in the Slack thread of
  the request that opened this merge request." The author has the role on
  the merge request's project, but not on another project the thread's
  workspace holds as a checkout or a git dependency. It names no repository.
- `authority`: "I can't take this change on with the access of the request
  that opened this merge request. Ask in its Slack thread."
- `budget`: "I can't take this change on: the monthly budget for this work
  is used up. An admin can raise it in the settings." The channel's or the
  workspace's [monthly budget](application-settings.md#monthly-budgets) is
  used up.
- `unavailable`: "I can't take this change on now. Ask in the Slack thread of
  the request that opened this merge request." Any other refused admission,
  for example while a publication in the thread is unconfirmed, or when the
  merge request's checkout holds changes no confirmed publication
  published, or when the thread's workspace records can't be checked (they
  can't be read, or name another GitLab host), or when GitLab didn't answer
  a membership read at the run's start.

A mention run that pushed to the merge request and then can't present its
answer sends the authority or unavailable text with its commit link, as a
run's reply to the open task merge request; the answer stays withheld.

**Rotate the group token, never re-create it.** A project or group access
token has its own bot user. Rotating it (GitLab's rotate action or API)
keeps that user; re-creating the token makes a new bot user with another
username and none of the old one's To-Dos, so mentions of the old username
are no longer read.

#### Review comments

With `GITLAB_REVIEW_COMMENTS=on` on the agent (off by default; needs
`CODING_PUBLISH=on` on the agent and the tool runtime) a person can ask in
Slack for a review of a merge request, and the points appear as comments in
GitLab:

1. The assistant shows a card with the merge requests and one button,
   **Start review** (`confirm_review`). Only the requester's own click starts
   the review. A typed reply or another person's click starts nothing. To
   review something else, or nothing, answer in the thread.
2. It reviews, then posts every verified point (`comment_on_merge_request`,
   up to 10 comments per call, any number of calls), on the code line where one
   fits, otherwise as a general note.
3. Slack gets a short summary with the number of comments and a link. If someone
   other than the requester posted the merge request in the thread, the summary
   starts with a mention of that person and what they need to answer first; the
   comments in GitLab name nobody from the thread. A point that was not posted
   is in that answer, with the reason. So is a point whose comment GitLab did
   not confirm, marked that it may already be on the merge request. When GitLab
   comments do not work at all, all points are there.

A comment on a code line opens a thread, which can block the merge until
someone resolves it. The card says so.

**Which runs have the tools.** A person's own request in a channel with a ready
GitLab instance, also in a thread that has planned or coded. Bots, webhooks,
schedules, follow-ups, read-only runs, Studio and Code Mode scripts never have
them, and neither does a run that starts from a **Create MR** click, a
confirmed plan's handoff or the early route to the planning model. A run whose
card waits keeps the card's tool when the setting is turned off; the click then
says that comments are off, and the points go to Slack.

**What limits a comment.** Only merge requests on the card of the same run get
comments, whatever the text of a merge request says. The tool finds each line
in the diff by its text, at most 20 lines from the number the model gave
(`locate_merge_request_lines`, a controller read, never a model tool). A text
without a letter or a digit, such as `}` or an empty line, counts only at
exactly that number. The tool checks all comments of a call first and posts
none if one is refused, for example because its line is not in the diff or
GitLab shows no diff for the file.

**One review per version.** The first run that starts to comment on a merge
request's head commit is the only one that can, even if its comments failed; a
second request, **Try again** or a continuation posts nothing to the same
commit. Two reviews that start in the same moment can both post: each looks for
an earlier one before either has recorded its own. After a new push a new
review can comment. A run never sends the same comment (the same text at the
same place) to a version twice: right before each write it records the comment,
and a repeated one is not written and comes back as `repeated`. A comment that
GitLab did not confirm is reported as uncertain. If the run can't be checked
between two comments, the rest is reported as not posted. No comment starts
when less than 15 seconds are left before the time the run keeps for its
answer.

**After a stop.** A run that was stopped, interrupted or ended at a limit after
its first comment says in its Slack notice that comments may already be on the
merge request, by project and number (`group/project!7`; at most five, then
`and N more`). The message of a run that continues after an agent update says
so too.

The agent logs one line per comment, without its text:
`review_comment outcome=<posted|failed|uncertain> run_id=… project_id=… iid=… kind=<line|note>`.

#### Closing and reopening a task merge request

A state change goes only to the task's own merge request. Right before the
write, the tool runtime reads it as for an update (whole, unredacted, no
redirect followed) and sends the change only when that read is:

- the same IID in the same numeric project, with source and target in that
  project (not a fork's merge request);
- into the expected target branch, from the task's branch
  (`support-agent/<first 16 characters of the workspace>`), with a
  description whose one section ends with the task's marker;
- `opened` for a close; for a reopen, `closed` by the token's own user
  (`closed_by` is the user `GET /user` answers), so a merge request a
  person closed stays closed until a person reopens it.

Otherwise it is refused before it is sent, with the reason. A merged merge
request is never changed. The change carries the read's `lock_version` (GitLab
19.7 and later), so GitLab refuses it with `409` when the merge request
changed in between, for example a person reopened and closed it again; an
earlier GitLab has the window described above for updates.

In `CODING_MODE=sandbox` with `CODING_PUBLISH=on` the model has two tools
for this, `close_merge_request` and `reopen_merge_request`, for a request in
the thread. They take the targets only from the workspace's publication
records (numeric project ID, merge request IID, target branch), all of the
thread's task merge requests or the one of a named project, never an ID the
model supplies. A fix run of the pipeline watch doesn't get them, so a job
log can't close a merge request. Each one reads the merge request first and
leaves an already closed, open or merged one as it is. A change without a
definite answer is read once more and never sent again; if that read doesn't
show the new state, the tool reports the outcome as unconfirmed.

Closing changes nothing else: the task branch stays, `publish` refuses the
closed merge request (it reads the state each time), the pipeline watch ends
at its next check with its report, and the
[task-completion sweep](sandbox.md#publication) closes the sandbox once none
of the thread's task merge requests is open. After a reopen `publish`
updates the merge request again; a new pipeline watch starts with the next
publication.

An upload answers GitLab's `markdown`, `url` and `full_path`; the
publication step puts the Markdown into the merge request description. An
answer in any other shape is an invalid response. Every other argument is
refused, not dropped. The publication step also reads `get_current_user`,
the token's own user, to author its commits; that read is not a model tool
either. Neither are the two reads of the mention pass: `list_todos`
(`GET /todos` with `action` `mentioned` or `directly_addressed`, type
`MergeRequest`, state `pending`; ID, action, target URL, author and target
IIDs only) and `get_project_member` (`GET /projects/:id/members/all/:user_id`;
ID, username, access level and state only).

The tool runtime reads its own `CODING_PUBLISH` (`off` or `on`, default
`off`; any other value stops it at startup and fails
`admin-cli config-check --role cli-runtime`). Unless it is `on`, the tool
runtime refuses all nine writes before it contacts GitLab, and reads work
as before. Set the same value on the agent and on the tool runtime. The
agent offers the `publish`, `close_merge_request` and `reopen_merge_request`
tools only in `CODING_MODE=sandbox` with `CODING_PUBLISH=on`.

A write is sent once. The agent never resends it after a lost connection.
A failed write is either refused (GitLab answered 3xx or 4xx: nothing
changed) or `uncertain` (no answer, a timeout, a 5xx, or a 2xx answer that
was cut off or malformed: GitLab may have done it), so the publication step
reads the state back before it tries again.

Publication needs a project or group access token with the scopes `api` and
`write_repository` and a fixed expiry, not a personal access token. Give it
the Developer role on the projects the bot may change.

**The token is the permission boundary.** An instance has no project
allowlist and no operation list. The agent can read every project the
token's user can reach. Scope the token to the projects the channel may use.

## Cloning repositories

With `CODING_MODE=sandbox` on the agent (see [Kubernetes runtime](kubernetes-runtime.md#coding-switches) and [the coding sandbox](sandbox.md)), a channel with a ready GitLab instance also gets `clone_repository` and the workspace read tools. The agent clones a project the token can read into the thread's workspace under `NATIVE_CODING_STORE` and reads, lists and searches its files. It finds related repositories itself by searching GitLab and following what a repository references.

- The clone uses the system `git` against the CLI runtime's [Git broker](kubernetes-runtime.md#git-broker), which adds the instance's credential on its way to GitLab. The agent holds no GitLab credential; its `git` carries only the runtime's bearer and the run's pins, in the Git process's environment: never in a URL, a file or a log. Hooks, credential helpers, URL rewrites and submodules are off. The project's identity and default branch come from `get_project`.
- Only the CLI runtime reads the credential from the settings service, which records each read in its audit log and releases it only with `ADMIN_SECRET_TOKEN`.
- The read tools load at most 2 MiB per file; larger files are refused and skipped by searches.
- Reads stay inside the thread's checkouts; a repository link that points elsewhere can't be read.

Cloning needs `read_api` and `read_repository` on the token. `admin-cli gitlab-probe` checks Git access from the agent container (see [Kubernetes runtime](kubernetes-runtime.md#gitlab-probe)).

## Checklist

| Setting        | Value                                                                                                                                                | Where                         |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| Host           | Bare hostname, e.g. `gitlab.example.com`, served on port 443                                                                                         | Your GitLab URL               |
| Token          | Group, project or personal access token: `read_api` (publication: a group or project access token with `api`, `write_repository` and a fixed expiry) | [Step 1](#1-create-the-token) |
| Role           | Reporter on the projects the bot may read                                                                                                            | [Step 1](#1-create-the-token) |
| `GITLAB_HOSTS` | The host, in the env file (egress allowlist)                                                                                                         | [Step 4](#4-admit-the-host)   |

## 1. Create the token

Prefer a **group access token** on a group that contains only the projects
the bot may use. A project access token limits the bot to one project. A
personal access token works too, but it inherits everything its user can
see and dies with the account.

1. Open the group (or project) → **Settings → Access tokens → Add new token**.
2. Name it, e.g. `support-agent-gitlab`, and set an expiry. Note the date for
   [rotation](#rotation-and-revocation).
3. Select the role **Reporter**. The agent only reads; do not select a
   higher role.
4. Select the scope `read_api`.
5. Create the token and copy it immediately; GitLab shows it once.

Never use a CI job token. The credential belongs only in the admin form.

The readiness probe calls `GET /user` only. **It does not check scopes or
expiry.** [GitLab access token scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/)

## 2. Check the token by hand

Check the token from your own shell before entering it. The token goes into
a private file, never onto the command line:

```sh
umask 077; T=$(mktemp -d); H=gitlab.example.com
read -rs -p 'GitLab token: ' TOK; echo
printf 'PRIVATE-TOKEN: %s\n' "$TOK" > "$T/h"; unset TOK
curl -sS -H @"$T/h" "https://$H/api/v4/user" | grep -o '"username":"[^"]*"'
curl -sS -H @"$T/h" "https://$H/api/v4/personal_access_tokens/self" | grep -o '"scopes":\[[^]]*\]'
rm -rf "$T"
```

Expected: a username and scopes that include `read_api`. `401` means the
token is wrong, expired or revoked.

## 3. Create the instance in the admin UI

On the workspace's **Connections** page, choose **GitLab** and press **Add connection**:

- a label (the model sees it, e.g. `GitLab (test group)`),
- the host, e.g. `gitlab.example.com`, without a scheme or port,
- the token. Paste it only into this form, never into chat, tickets or
  commits. The connection's page never shows a stored token; leave the field
  empty to keep it.

Then assign the instance on the page of each channel that should
use it. A channel has at most one GitLab instance; assigning another replaces
it. The compiled policy grants `tool.use` on `gitlab` in those channels only
(see [authorization.md](authorization.md)). Each environment has its own
admin service: production's instance points at the production host, the
live-test instance's at the test host.

## 4. Admit the host

The operator admits GitLab hosts in the env file; an instance on another host
stays `blocked: host not admitted`:

```dotenv
GITLAB_HOSTS=gitlab.example.com
```

`GITLAB_HOSTS` is a comma-separated list of bare hostnames. It is required in
every native env file. The [egress proxy](live-test-setup.md#the-egress-proxy)
admits each host from the tools network on port 443 only, so the admin form
refuses a host with a port. A test instance must not share a host with
production; the tooling does not check this. Apply allowlist changes by
recreating the stack and follow the
[deployment runbook](production-recovery.md) for application restarts.

## 5. Check readiness

Within seconds of saving, the workspace's Connections page shows the connection without a
problem, or **Not working** with a failure category. The runtime re-probes every `TOOL_INSTANCE_PROBE_MS`
(default 5 minutes) and after every change. Then ask the bot in an assigned
channel, e.g. "@bot list the open merge requests in group/project".

## Rotation and revocation

1. Create the replacement token (step 1) before the old one expires and check
   it (step 2).
   With `CODING_MR_MENTIONS=on`, rotate the existing token instead of
   creating another one ([why](#gitlab-mentions)). Rotation revokes the old
   token at once, so replace the credential (step 2) right after it.
2. Replace the credential on the connection's page in the admin UI. The
   credential version goes up; no restart is needed.
3. Check readiness on the workspace's Connections page, then revoke the old token in GitLab.

## Troubleshooting

| Symptom                                          | Cause                                                           | Fix                                                        |
| ------------------------------------------------ | --------------------------------------------------------------- | ---------------------------------------------------------- |
| `blocked: host not admitted`                     | The host is not in `GITLAB_HOSTS`                               | Admit it, recreate `egress` and `cli-runtime` (step 4)     |
| Form: "host must be a bare hostname … (no port)" | The host has a port or scheme                                   | Enter the bare hostname; GitLab must be served on port 443 |
| Not ready: `invalid_auth`                        | Token wrong, expired or revoked                                 | Check it by hand (step 2); create a new one                |
| Not ready: `forbidden`                           | The token's user is blocked or lacks API access                 | Check the user and token in GitLab                         |
| Not ready: `unreachable`                         | The egress proxy refuses the host, or GitLab is not on port 443 | Check the proxy's `denied` lines and the host              |

## Verification

Use the [designated test instance](live-test-setup.md) and the test GitLab
group named in the scenario fixtures. Run
[`gitlab-discovery.json`](../tests/live/scenarios/gitlab-discovery.json)
against the selected release revision before recording a live pass. It
covers the typed reads, a long job trace and the tag list. Without a model, the T3
[`tools` suite](testing.md#native-integration-suites-t3) runs reads through
the CLI runtime and the egress proxy against a synthetic
GitLab host, and the three publication writes: refused by a tool runtime with
`CODING_PUBLISH` off before any request to that host, sent by one with it on.
The T3 [`sandbox` suite](testing.md#native-integration-suites-t3) publishes
from the coding sandbox to a fake GitLab: the push, the task merge request,
a follow-up commit, a screenshot upload, the receipts, and the stops on a
merged, closed, retargeted or uncertain merge request. With a real model,
[`coding-publish.json`](../tests/live/scenarios/coding-publish.json) publishes
to the live-test project and reads the result back with reads only
([live-test setup](live-test-setup.md#coding-publish)).
Set the test project in `.env.e2e` (see
[the GitLab test project](live-test-setup.md#11-the-gitlab-test-project)).
