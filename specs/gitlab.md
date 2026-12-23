# GitLab

People ask what changed, why a pipeline failed or how something works, and the
bot looks it up in GitLab. An administrator connects one GitLab host with an
access token. The rights of that token decide what the bot can read there:
every project the token's user can reach, nothing else.

This spec holds the reads of an answer. Changing something in GitLab belongs to
[publish](publish.md), [review](review.md) and [gitlab-mentions](gitlab-mentions.md),
cloning to [sandbox](sandbox.md).

## Connection
- **GLB-1** A connection has a host and an access token. The host is a bare host name such as `gitlab.example.com`, served on port 443. A scheme, port or path is refused with a message that shows an example.
- **GLB-2** The check of a connection makes the same kind of read as the tools. A token that is wrong, expired, revoked, blocked or without the scope `read_api` shows as refused with the reason, and so does a host that does not answer like GitLab. When GitLab does not answer or has a problem of its own, nothing changes.
- **GLB-3** The token goes to the API of the connection's host over HTTPS and nowhere else. A redirect is followed only there and at most three times, which is how GitLab answers for a renamed project. Any other redirect is a failure.
- **GLB-24** Changing the host needs the access token again, on the settings pages and for a script. The stored one is never sent to another host, so nobody who may only change settings learns it that way.
- **GLB-4** What the model passes reaches GitLab as one literal value, also with spaces, slashes, `%`, `#`, `?` or umlauts. It never changes the host or the kind of read. A project given as a URL is refused with a message that says what to pass.

## Reads
- **GLB-5** An answer can read projects, issues, merge requests with their patches, commits, comments and pipelines, pipelines, jobs and their logs, branches, tags, commits, files, directories and deployments, and search. No tool changes anything in GitLab.
- **GLB-6** A result holds the data and, next to it, warnings that say what is missing from it. Rows hold the fields that answer a question and leave out the rest, such as the e-mail addresses in a list of commits. A search in the files of a project that finds nothing says that not every file is indexed.
- **GLB-7** Merge requests and issues are listed for a project, a group with its subgroups, or the whole host. For the whole host at least one filter is needed: a person, a search, labels or a milestone, and a blank one does not count. People are named by their user name.
- **GLB-8** What changed in a time window is a list of commits, merged merge requests, deployments or tags. A merge window lists merged ones without saying so. A window that ends before it starts is refused instead of being empty.
- **GLB-9** Projects are listed with the most recently active first, 50 at a time, so that the model picks from the list instead of guessing a path.
- **GLB-10** A file is returned as text from any line. When it is longer than one result, the result says which lines it holds and where to read on. Of a single line that is longer than that, only the start is returned. A binary file, and a file that is only a pointer to Git LFS, are reported as such.
- **GLB-11** Of a job's log the end is returned, or its beginning, or a part from any byte. The result says which bytes of how many it holds and how to read the rest. It holds whole lines, so no value appears without the name before it.
- **GLB-12** A log reads like text: no colours and control characters, of a progress line only its last state, sections by name, and the time of each line without its date and fractions.
- **GLB-13** The content of files that usually hold secrets is never returned: `.env` and its variants, private keys, `.netrc`, `.npmrc`. Such a file is refused before GitLab is asked, and a search match or a patch in one keeps its path without content. Templates such as `.env.example` are read normally.
- **GLB-14** When a list has more rows than the result, the result says which page to read next. Following it reaches every row, whether the page was full or its rows were too long to fit.
- **GLB-15** A long description, comment or patch is cut, with the number of bytes that are missing. Lists of merge requests and issues hold only the start of each description. A patch that GitLab itself leaves out because it is too large is reported, so that nobody takes the file as unchanged.
- **GLB-22** A question in a channel with a GitLab connection is answered from GitLab: the model finds a read by searching for it, calls it, and gets the result without the secrets in it.
- **GLB-23** A secret that a cut (GLB-15) goes through is hidden like any other (TOL-12, TOL-13): its beginning is not shown either.

## Failures
- **GLB-16** GitLab answers "not found" also for what the token may not see, and the model reads both possibilities. When a project path is not found, it also reads which projects of that name the token can reach.
- **GLB-17** A refused token, a missing scope, a forbidden or rejected read and a problem of GitLab are told apart, with the reason GitLab gives and what to do.
- **GLB-18** When GitLab asks to slow down, the bot waits and tries again (SVC-3). If that takes too long (SVC-5) or does not help, the model reads how long it would have to wait.
- **GLB-19** An answer that breaks off, is not JSON, has another shape or does not name what it holds is a failure, also when GitLab, or a proxy in front of it, calls it a success. So is a web page in place of a log, and an answer of more than 16 MB. It never looks like an empty or a shorter result.

## Limits
- **GLB-20** The rows of a list have at most 40,000 bytes together, a file 30,000, a log 45,000, a patch 20,000, a search match in a file 3,000, other texts 12,000 and a description in a list 240. So a result is whole when it reaches the model (TOL-18).
- **GLB-21** A page has at most 100 rows, of deployments 20, because each carries its job.

## Dropped
- The list of admitted hosts in the environment. The administrator who enters a host decides about it, and a second place to enter it only made new connections fail.
- `page_offset` and `page_token` for merge requests, and the limit of 12,000 bytes they were made for. A page of the usual size now fits into one result, and a longer one goes on like every other list. As with every list of GitLab, a merge request that is updated between two pages can appear twice or move past the reader.
- Reading a search again with a smaller page when its answer was large. The answer is read whole, and what does not fit is on the next page.
- A project as a JSON number. Its numeric ID is accepted as text.
- Leaving out a file of more than 60,000 bytes and everything after its first 12,000 characters. Such files can be read in parts.
- Following private keys through a whole log. A key whose beginning was cut off is still withheld, because its end marks it.
- Asking GitLab only when its last check succeeded. A connection that GitLab refused is left out (TOL-16); after a mere outage the next question simply tries.
