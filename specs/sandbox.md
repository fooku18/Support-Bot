# Sandbox

Where code is changed and run. A thread that works on code gets a container of
its own, with the checkouts, a shell, Docker and a browser. The server holds
every credential and clones and publishes; the sandbox holds none, and it can be
thrown away at any time.

## Tools
- **SBX-1** A run that may change code gets the tools below. One that may only read, because no plan is confirmed yet or nobody mentioned the bot, gets those that read. A run that nobody asked for (PLN-30) and one in a channel without GitLab get none, and a call from it is refused.
- **SBX-2** `clone_repository` puts a project at `/workspace/<checkout>`: the real commits, the branch the change is based on, `origin/<branch>` next to it, and no credential. The base stays the same for the thread; another branch of a cloned project is refused. A clone that fails leaves the thread as it was.
- **SBX-3** The file tools read with line numbers, list, search by regular expression, write, replace an exact text that occurs once, create directories and delete. `.gitignore` counts for listing and searching.
- **SBX-4** No path leaves its checkout, also not through a link, and `.git` is not for the file tools.
- **SBX-5** `exec` runs a command with bash in a checkout and returns its exit code and the end of its output. A failure is a result the model reads.
- **SBX-6** When a command ends, is stopped or runs out of time, every process it started ends too, however it was detached.
- **SBX-7** `verify` runs a check inside its checkout and records the result with the exact state of the files. A check that passed is not run again on the same files: the model gets the recorded result. One that changed files itself is recorded with that, and runs again.
- **SBX-8** `start_process` leaves a command running. `process_logs` returns what it printed since the last look, `wait_for_port` waits until it listens, `stop_process` ends it.
- **SBX-9** `find_references` lists the files of all checkouts that contain a text at their base commit, whatever was edited since.
- **SBX-10** `provide_git_dependency` places another project in the sandbox, so that the tooling of a checkout can clone it by its usual address. One that fails, also when a new sandbox needs it again, does not stop the work: the model is told.
- **SBX-11** `docker compose` works as the repository documents it, also from its own scripts, and so do `docker run` and `docker build`. All services share the network of the sandbox and find each other by name; the output says on which port each one listens and which ports clash.
- **SBX-12** `screenshot` shows the model a page as Chromium draws it, with the errors of the browser's console. `record_video` keeps a video of a page for the merge request.
- **SBX-13** The rule files of a repository (`AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `.claude/rules`) reach the model by themselves: those at the top with the clone, those of a directory with the first file read or changed there, each once, and once more to a model that has not read them: after `!restart` (CMD-31), when the coding model starts afresh (PLN-18), and in a request from a merge request comment (MEN-4).

## Secrets
- **SBX-14** The sandbox holds no credential. It gets a hash of the key the server uses, and nobody without that key can use it, a command inside it included.
- **SBX-15** A secret in a file is shown to the model as `[secret-…]`, the same way each time. An edit of the text around it works, one that hits only a part of the marker does not, and a write that contains the marker puts the secret back once the model has read the file that holds it. That works only within the project the secret was read in; in another one the write is refused. The model never sees the secret, and `[redacted]` never gets into a file.
- **SBX-34** A sandbox that hostile code took over harms nobody else: the server follows no address it names, reads at most 32 MiB of an answer and does not wait for one without end.

## Keeping the work
- **SBX-16** After every run, and during a long one every five minutes, the changes of every checkout are stored in the database, with new files and deletions.
- **SBX-17** When a sandbox is gone, whatever the reason, the next tool that needs one gets a new one with the checkouts and their changes as last stored. The model is told that it is new and what it lacks.
- **SBX-18** What a sandbox hands back is checked before it is stored or used. Anything but a change of files on the known base is refused: other refs, submodules, links out of the tree, names that are `.git` on any system, damaged data, and data that Git cannot read within 1 GiB of memory and 2 minutes.
- **SBX-19** A file over 16 MiB, or a repository inside a checkout, is left out, and the model is told. A change over 32 MiB or 10,000 files is not stored, and the model is told that too.

## Restart and loss
- **SBX-20** A command goes on while the server restarts. The run gets its result afterwards; it is not run a second time. The same holds for a write to a file.
- **SBX-21** When a person cancels the run, its command ends. Processes in the background stay for the next run.
- **SBX-22** When a sandbox dies during a command, the run goes on: the model reads that the command was cut off.
- **SBX-23** After a crash, sandboxes nobody knows are removed, and only those of this installation.
- **SBX-35** When the server ends while it is making a sandbox, the one after it does not wait for a container that nobody will start. It removes it and makes a new one at once.
- **SBX-24** Before each run uses a checkout again, and before one that waited for a person goes on, the project must still be readable with the access of its channel. If it is not, the thread's sandbox is closed to the run.

## Limits
- **SBX-25** A sandbox that was not used for an hour is stored and deleted. When storing fails, it is tried again for a day before the sandbox goes. The stored changes are kept for 30 days after the last use.
- **SBX-26** At most 5 sandboxes exist (`SANDBOX_MAX`). A new one takes the place of the one that is idle for longest; one with a running request is never taken.
- **SBX-27** A command of `exec` gets 10 minutes, one of `verify` the time the run has left, and none goes on for longer than its run. The last 16,000 characters of output reach the model, and endless output fills neither memory nor disk.
- **SBX-28** A run that works on code has 150 steps and 60 minutes.
- **SBX-29** When the disk of a sandbox is full, the model reads so. The changes made until then are still stored.
- **SBX-30** Downloaded packages are kept for the next sandbox of the same project. A thread gets them only if its channel may read every project they were used for. One sandbox at a time uses such a cache; it goes after 7 days without use.

## Where it runs
- **SBX-31** With Docker, which is for development, a sandbox is a container that gets nothing of the host mounted, with limits for memory and processes, on the network the operator names. It is no wall against hostile code (D22).
- **SBX-32** With Kubernetes, a sandbox is a pod from the operator's template, reached through the API with the service account. A template that would give it host access, a privileged container, a service account token or the default runtime is refused at the start.
- **SBX-33** A sandbox that does not start within 5 minutes is removed, and the model reads the reason the runtime gives, such as an image that cannot be pulled. The next one does not get its package cache.

## Dropped
- Keeping the disk of an idle sandbox for two days. A later message gets a new sandbox with the same files in about the time the old one took to wake up; packages come from the cache.
- Suspending, adopting, reaping by record files, and repairing Docker's store. They served disks that outlived their container; now nothing does.
- The second copy of every checkout on the server, compared and synchronized after every command. On a repository of 40,000 files it cost 20 seconds for each command and four minutes for the first one.
- Refusing the first write in a directory until its rules were shown. They come with the result of that write, and the model corrects it if they ask for something else.
- "Starting the sandbox (up to 2 min)…" in the status line. A new sandbox is ready after about 6 seconds.
- `ci_job`, which was to run the jobs of `.gitlab-ci.yml` in the sandbox. In two weeks of use it never ran one, because real pipelines include shared files and need their runners. The pipeline itself checks the change.
- `replaces` of `verify`. It asked for a check to be run again only to retire an older record, up to five minutes each time.
- `preexisting` of `verify`, which marked a failure as older than the change. Only the check before a merge request read it, so it belongs there.
- `encoding` of `read_file`. The model never needed the bytes of a binary file, and a command shows them.
- The logins of a private registry inside the sandbox. The egress proxy signs in instead, so no command can read them.
- One fixed sandbox that all threads of a test instance share. Docker gives each its own.
- `sandbox-check`, a command that tried the template, the rights and the network of a cluster. A sandbox that does not start now says why in the thread and in the log (SBX-33).
