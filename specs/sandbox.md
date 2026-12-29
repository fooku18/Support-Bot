# Sandbox

Where code is changed and run. A thread that works on code gets a container of
its own, with the checkouts, a shell, Docker and a browser. The server holds
every credential and clones and publishes; the sandbox holds none, and it can be
thrown away at any time.

## Tools
- **SBX-1** A run that may change code gets the tools below. One that may only read, because no plan is confirmed yet or nobody mentioned the bot, gets those that read. A run that nobody asked for (PLN-30) and one in a channel without GitLab get none, and a call from it is refused.
- **SBX-2** `clone_repository` puts a project at `/workspace/<checkout>`: the real commits, the branch the change is based on, `origin/<branch>` next to it, and no credential. The base stays the same for the thread; another branch of a cloned project is refused, and so is a `ref` that is no branch, such as a tag or a commit. A clone that fails leaves the thread as it was.
- **SBX-36** A clone that GitLab refuses because the access token lacks a scope says so: `read_repository`, or `api`, beside `read_api`. The model reads that an administrator has to enter such a token, and not Git's own words.
- **SBX-3** The file tools read with line numbers, list, search by regular expression, write with the directories a new file needs, replace an exact text that occurs once, and delete. `.gitignore` counts for listing and searching.
- **SBX-43** A search does not read files over 4 MiB. It says how many it left out and names one, so that "no match" is not taken for "not there".
- **SBX-4** No path leaves its checkout, also not through a link, and `.git` is not for the file tools.
- **SBX-5** `exec` runs a command with bash in a checkout and returns its exit code and the end of its output. A failure is a result the model reads.
- **SBX-6** When a command ends, is stopped or runs out of time, every process it started ends too, however it was detached.
- **SBX-7** `verify` runs a check inside its checkout and records the result with the exact state of the files. A check that passed is not run again on the same files: the model gets the recorded result. One that changed files itself is recorded with that, and runs again.
- **SBX-8** `start_process` leaves a command running. `process_logs` returns what it printed since the last look, `wait_for_port` waits until it listens, `stop_process` ends it.
- **SBX-9** `find_references` lists the files of all checkouts that contain a text at their base commit, whatever was edited since.
- **SBX-10** `provide_git_dependency` places another project in the sandbox, so that the tooling of a checkout can clone it by its usual address. One that fails, also when a new sandbox needs it again, does not stop the work: the model is told.
- **SBX-11** `docker compose` works as the repository documents it, also from its own scripts, and so do `docker run` and `docker build`. All services share the network of the sandbox and find each other by name; the output says on which port each one listens and which ports clash. The addresses of the proxy, and `GOPRIVATE` when the operator set it for the sandbox, reach commands, services and builds.
- **SBX-45** Hosts that the operator set in `NO_PROXY` for the sandbox are reached without the proxy, by commands, containers, services and builds alike. For the services and builds of a stack they join what its Compose file sets and the names of its services, each host once, in `NO_PROXY` and `no_proxy`.
- **SBX-12** `screenshot` shows the model a page as Chromium draws it, with the errors of the browser's console. A script of the model can click and sign in with the same browser and film that.
- **SBX-37** What a command writes into `.acceptance/` of a checkout never belongs to the change. `publish` takes a recording (WebM or MP4) from there by its path and shows at most its first 120 seconds, as a video made anew from it. Every other file is refused, a picture too, because a file that only begins like one could carry a secret to GitLab; `screenshot` takes the pictures. So the merge request can show a flow with clicks before and after the change (PUB-9).
- **SBX-13** The rule files of a repository (`AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `.claude/rules`) reach the model by themselves: those at the top with the clone, those of a directory with the first file read or changed there, each once, and once more to a model that has not read them: after `!restart` (CMD-31), when the coding model starts afresh (PLN-18), and in a request from a merge request comment (MEN-4). `CONTRIBUTING.md` counts only at the top, and a file in `.claude/rules` whose `paths:` name files only for those. The text is that of the cloned commit, whichever branch it belongs to, and not of the working copy, so that a change cannot write its own rules. One file is shown up to 8,000 characters and one result up to 24,000; the model is told where to read the rest.

## Secrets
- **SBX-14** The sandbox holds no credential. It gets a hash of the key the server uses, and nobody without that key can use it, a command inside it included.
- **SBX-15** A secret in a file is shown to the model as `[secret-…]`, the same way each time. An edit of the text around it works, one that hits only a part of the marker does not, and a write that contains the marker puts the secret back once the model has read the file that holds it. That works only within the project the secret was read in; in another one the write is refused. The model never sees the secret, and `[redacted]` never gets into a file.
- **SBX-34** A sandbox that hostile code took over harms nobody else: the server follows no address it names, reads at most 32 MiB of an answer and does not wait for one without end.

## Keeping the work
- **SBX-16** After every run, and during a long one every five minutes, the changes of every checkout are stored in the database, with new files, deletions, and a file or link where a directory was.
- **SBX-17** When a sandbox is gone, whatever the reason, the next tool that needs one gets a new one with the checkouts and their changes as last stored. The model is told that it is new and what it lacks.
- **SBX-18** What a sandbox hands back is checked before it is stored or used. Anything but a change of files on the known base is refused: other refs, submodules, links out of the tree, names that are `.git` on any system, damaged data, and data that Git cannot read within 1 GiB of memory and 2 minutes.
- **SBX-19** A file over 16 MiB, or a repository inside a checkout, is left out, and the model is told. A change over 32 MiB or 10,000 files is not stored, and the model is told that too.
- **SBX-44** A file that grew over 16 MiB after it was stored is left out as well: the change holds no earlier state of it. If the project has the file, it stays as it is there.

## Restart and loss
- **SBX-20** A command goes on while the server restarts. The run gets its result afterwards; it is not run a second time. The same holds for a write to a file.
- **SBX-21** When a person cancels the run, its command ends. Processes in the background stay for the next run.
- **SBX-22** When a sandbox dies during a command, the run goes on: the model reads that the command was cut off.
- **SBX-23** After a crash, sandboxes nobody knows are removed, and only those of this installation.
- **SBX-35** When the server ends while it is making a sandbox, the one after it does not wait for a container that nobody will start. It removes it and makes a new one at once.
- **SBX-24** Before each run uses a checkout again, and before one that waited for a person goes on, the project must still be readable with the access of its channel. If it is not, the thread's sandbox is closed to the run.

## Limits
- **SBX-25** A sandbox that was not used for an hour is stored and deleted. When storing fails, it is tried again for a day before the sandbox goes. The stored changes are kept for 30 days after the last use.
- **SBX-26** At most 5 sandboxes exist (`SANDBOX_MAX`). A new one takes the place of the one that is idle for longest; one with a running request is never taken. When all of them work, the model reads "all 5 sandboxes are in use by other threads right now. Try again in a few minutes, or tell the user that the work has to wait".
- **SBX-41** A thread has at most 10 checkouts. A clone may take 10 minutes and 4 GiB; the model reads which of the two was too little.
- **SBX-27** A command of `exec` gets 10 minutes, one of `verify` the time the run has left, and none goes on for longer than its run. The last 16,000 characters of output reach the model, and endless output fills neither memory nor disk.
- **SBX-29** When the disk of a sandbox is full, the model reads so. The changes made until then are still stored.
- **SBX-30** Downloaded packages are kept for the next sandbox of the same project. A thread gets them only if its channel may read every project they were used for. One sandbox at a time uses such a cache; it goes after 7 days without use.

## Where it runs
- **SBX-31** With Docker, which is for development, a sandbox is a container that gets nothing of the host mounted, with limits for memory and processes, on the network the operator names. It is no wall against hostile code (D22).
- **SBX-32** With Kubernetes, a sandbox is a pod from the operator's template, reached through the API with the service account. A template that would give it host access, a privileged container, a service account token or the default runtime is refused at the start.
- **SBX-33** A sandbox that does not start within 5 minutes is removed, and the model reads the reason the runtime gives, such as an image that cannot be pulled. The next one does not get its package cache.
- **SBX-38** When the image of a sandbox and the server are of versions that do not understand each other, the first answer of the sandbox decides. It is removed at once, without the 5 minutes of SBX-33, and the thread and the log name both versions and say that both images need the same tag.
- **SBX-39** When a sandbox takes longer than 10 seconds to start, the status line says "Starting the sandbox…" until it is ready.
- **SBX-40** `lumi sandbox-check` proves after a deploy that sandboxes work and are shut in. It makes one, and it passes only if a host the operator names answers through the proxy, a host that is on no list is refused by the proxy, an image, if the operator names one, can be pulled, and nothing answers directly: neither that host, nor the metadata service of the cloud, the database, the API of the cluster, or any other address the operator names. It prints a line for each, removes the sandbox and ends with a status other than 0 when one failed.
- **SBX-42** A sandbox cannot look up a host outside, because a query for a name can carry data out. Only the proxy asks a name server (EGR-4). The template for Kubernetes gives a sandbox the address of the proxy and no name server. An operator may give it one that knows only names inside the cluster and never asks outside. Either way `lumi sandbox-check` passes only if the host the operator names cannot be looked up in a sandbox.

## Dropped
- Keeping the disk of an idle sandbox (D20). A message that comes more than an hour after the last use gets a new sandbox with the same files and the package cache (SBX-17, SBX-25). Lost are installed dependencies such as `node_modules`, `.env` and other files Git ignores, Docker's images, containers and volumes, and so every database a run filled. The model reads that and sets the project up again. A small project with Postgres, Redis, an image of its own and a table of 200,000 rows took 112 seconds for that, against 10 seconds in a sandbox that was still there; a large one takes minutes, out of the 60 of its run. In return an idle thread costs no memory and no disk, and nothing has to be repaired after a crash.
- Refusing the first write in a directory until its rules were shown. They come with the result of that write (SBX-13), and the model corrects it if they ask for something else.
- "Starting the sandbox…" in the status line from the first second. With Docker a sandbox is ready after 2 to 6 seconds; in a cluster it was measured at 21 to 38, and SBX-39 covers those.
- Running the jobs of `.gitlab-ci.yml` in the sandbox. Real pipelines include shared files and need their runners. The pipeline itself checks the change.
- The tools `mkdir` and `file_stat`. `write_file` creates the directories it needs, and Git keeps no empty one, so `mkdir` never changed a merge request. `read_file` names the size of a file, `list_files` shows what is a directory, and in a fresh clone the time of the last change is that of the clone.
- The tool `record_video`, which filmed a page for up to 30 seconds while nobody touched it. A reviewer wants to see what a click does, and a script of the model films that (SBX-37). A page that stands still is in a `screenshot`. An animation that runs by itself now needs a script of a few lines as well.
- The tools `compose_up` and `compose_down`. `docker compose` in the shell starts the same stack and reports the same ports and conflicts (SBX-11). The tools gave the stack a name of their own, so the scripts of the repository, which use the default name, did not find it. `exec` ends after 10 minutes, so the model starts a stack that builds for longer with `start_process`.
- The bytes of a binary file from `read_file`. The model never needed them, and a command shows them.
- The logins of a private registry inside the sandbox. The egress proxy signs in instead, so no command can read them.
- Trying with `sandbox-check` whether an admission policy of the cluster refuses a forbidden pod. That policy is the operator's own and optional, the server itself refuses a template that is not shut in (SBX-32), and one `kubectl create --dry-run=server` shows what the policy does.
- A command that tries whether the token of a connection reaches the Git side of a project. A plan whose merge request the token cannot open is refused with the reason (PLN-15), and a clone it cannot read names the missing scope (SBX-36).
