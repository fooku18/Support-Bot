# Code Mode

The model writes one TypeScript program that combines many reads, instead of
calling the tools one at a time and carrying every result through the
conversation. People get answers over more data, such as "which of these fifty
merge requests touch a service with an open incident?", in fewer steps.

## Behaviour
- **JSM-1** A channel with the tool Code Mode assigned gets `execute_typescript`, as long as it has a tool that a script may call. The model finds it with a search like any other tool.
- **JSM-2** A script can call the reads of the channel's connections, each as `external_<name>`, and nothing else: no tool that writes, none that reads the public web such as `web_fetch`, and none of the bot's own.
- **JSM-3** The description of `execute_typescript` holds the typed signature and the description of every function a script can call. The list of tools and the search know only its purpose, so that it is not found, and its signatures do not fill the context, whenever a word matches one of the reads.
- **JSM-4** A read in a script is checked like a direct call, at the moment it is made: access of the requester, assignment of the connection, input, the mark that the conversation is private, and secrets in its result. A connection taken away while the script runs is refused at the next call, and the script goes on.
- **JSM-5** A result that is JSON reaches the script as a value, `{ ok: true, data }`, any other as `{ ok: true, output }`. A read that failed is `{ ok: false, output }` with the reason. A read that was refused, because its input does not fit or its tool is gone, rejects with the reason.
- **JSM-6** Reads that a script starts together run at the same time. The script goes on with each result as soon as it is there, and with its other work while a slow read is on its way.
- **JSM-7** The model gets the value the script returns, or the name and message of the error that ended it, and in both cases what it wrote with `console`, also when it was stopped for its time or memory. For a program that is no valid TypeScript the message names the line and column.
- **JSM-8** A script sees the current date, in UTC.
- **JSM-9** A script has no files, network, processes, environment, modules or timers, not even through the modules of the interpreter itself, and finds nothing that another script left.
- **JSM-10** A tool can tell that a script calls it, so that one which must not run there can refuse and ask for a direct call.
- **JSM-22** A read that has a question for a person, such as an approval, is refused in a script. Nobody is asked, and the script reads that the tool must be called directly.
- **JSM-21** The log has one line per script: whether it succeeded or which kind of error ended it, such as `TimeoutError`, which tools it read, how many calls it made and how long it took. It never holds the program, the inputs, the results or a name the script chose for its error.

## Failures
- **JSM-11** A run that is cancelled stops its script and the reads the script waits for at once, whatever the script is doing.
- **JSM-12** When the requester loses access while a script runs, its next read is refused, the script is stopped and the run ends without a post.
- **JSM-23** A server that stops ends its scripts at once. After the start such a script runs again from its beginning; it only reads, so nothing happens twice.
- **JSM-13** A script that waits for something other than a read, which can never happen, ends at once, and the model reads that only reads can be waited for.
- **JSM-14** No script harms the process or other requests: endless loops and regular expressions, unbounded memory and recursion, programs that keep the parser busy or grow without bound when their types are removed, floods of output, and scripts that tamper with their environment or forge calls. Each ends within its limits and the next one works.

## Limits
- **JSM-15** A script has 15 seconds, its reads included. The model reads that it was stopped.
- **JSM-16** A script has 64 MiB of memory. The model reads that it needs more, and to keep only what it needs.
- **JSM-17** A script can make 50 reads, 16 of them at the same time. One whose result the script has not taken yet counts as running, so results do not pile up. A read beyond the 50 is refused and the script goes on.
- **JSM-18** What a script returns and logs has at most 48,000 bytes, as any result in a conversation. Of more, the model gets nothing but the request to return only the data needed; half a value would mislead it.
- **JSM-19** The result of one read in a script has at most 512 KiB. That is more than in a direct call, because it does not enter the conversation. A larger one is refused with the request to read less, never cut.
- **JSM-20** At most 4 scripts run at the same time, so that they never hold more than about 300 MiB together: 64 MiB for each, first to remove its types and then to run it, and the results it has not taken yet. One more waits for its turn; most scripts only wait for reads and take a few seconds.

## Dropped
- The separate worker with its protocol, port, slots, health page, probe command, the check that its environment holds no credential, and the setting `CODE_MODE_URL`. Scripts run inside the server, so Code Mode is there whenever it is assigned and is never "unavailable". A script beyond the limit waits instead of being refused.
- `warnings` next to `data`. A direct call and a script get the same result, so whatever a tool says about missing pages is in `data`.
- The limits on calls waiting in the worker (64 calls, 4 MiB) and on nesting (64 levels). With 50 calls of at most 100,000 characters each there is nothing left to bound.
- The receipt of completed reads in the run's inspection. The conversation holds the script and its result, and the log names the tools it read.
