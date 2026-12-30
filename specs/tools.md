# Tools

A run looks things up with tools. They come from the connections an
administrator gave its channel, such as GitLab or Datadog, and from the bot
itself. This spec holds for every tool, whatever it reads.

## Which tools a run has
- **TOL-1** A run has the tools of the connections assigned to its channel and the bot's own tools, no others.
- **TOL-2** That is worked out again before every model step and every call, from the settings of that moment: a connection assigned during a run is there from the next step.
- **TOL-3** After a connection is turned off, taken from the channel, replaced by another one or given other settings, such as another host, during a run, the next call of its tools is refused and the run goes on without them. The replacement and the new settings serve later runs. A renewed credential serves the run at once.
- **TOL-4** The administrator's note on a connection stands in the description of each of its tools. That of an MCP server stands in the list of servers (MCP-20).

## Finding tools
- **TOL-5** The model sees the name and the start of the description, at most 150 characters, of every tool it can find, but not its inputs. It gets those by searching with `search_tools`.
- **TOL-6** A search loads the best matches for its keywords. A tool the query names comes first. When nothing matches, the answer says so and suggests other keywords.
- **TOL-7** A tool that was found or called stays loaded for the rest of the conversation, also for its later requests and after a restart.
- **TOL-8** A tool can say that it is always offered. The model has it from the first step, and no search returns it.

## Calling tools
- **TOL-24** No two tools a run can have share a name, because a provider refuses every request that declares both, also when nobody asked for either.
- **TOL-25** The name of every tool and the description of its inputs have the form that every provider takes, for the same reason.
- **TOL-9** The calls of one step run one after another, in the order the model wrote them.
- **TOL-10** A call whose input does not fit, or names a field that the tool does not have, is not made. The model reads what is wrong with it.
- **TOL-11** Before a tool that can return private data runs, the conversation is stored as private. If that cannot be stored, the tool does not run.
- **TOL-23** Every call is made and gets its own result, also when a provider uses the ID of an earlier call of the run again.

## Secrets
- **TOL-12** Secrets in what a tool returns never reach the model: tokens of known services, private keys, authorization headers, values assigned to names such as `DB_PASSWORD`, and passwords in URLs, also inside JSON in JSON, behind an escaped line break and in the name and value pairs of a deployment. The name and the quotes stay, so the text remains readable.
- **TOL-13** A credential the program itself holds is removed from everything a tool returns, whatever it looks like, also in its base64, URL and JSON form. That holds for every stored credential from the start of the program, used or not.
- **TOL-14** Text that only resembles a secret stays as it is: placeholders such as `${API_TOKEN}`, code that reads a secret from somewhere such as `token = getToken()`, branch and project names, page tokens, ordinary prose.
- **TOL-22** No log line and no message on the terminal contains a secret either: what TOL-12 and TOL-13 hide from the model is hidden there too.

## Failures
- **TOL-15** A tool that fails, or crashes, tells the model why. The run goes on.
- **TOL-21** A write that was started and whose end is not recorded is reported to the model as unknown, also when its connection is gone by then, its inputs have changed with a new version, or the database failed right after it. It is never reported as not made.
- **TOL-16** A connection that cannot work, because its credential is missing, cannot be decrypted or was refused by the service, is left out. The model is told which one is missing, an MCP server by its label, so that it can say so.
- **TOL-17** Every connection is checked against its service when the program starts and every 5 minutes. A service that only fails to answer changes nothing; one that refuses the credential does.

## Limits
- **TOL-18** A result has at most 48,000 bytes. The rest is cut, and the model reads that it was. Bytes that are no text are replaced.
- **TOL-19** A read gets 60 seconds and a write two minutes, unless the tool sets its own limit. The model reads that a read was stopped.
- **TOL-20** One search loads at most three tools, so that the inputs of the others do not fill the context.

## Dropped
- Refusing a tool because its credential was renewed during the run. The run goes on with the new one, and nobody has to ask again.
- Exempting branch and project names from the rules for secrets. The rules match whole tokens of their real length and leave names made of plain words alone, so such names pass by themselves.
- Withholding a whole answer that is no valid JSON. It is searched for secrets as text, so people see what the service said.
