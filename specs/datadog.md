# Datadog

The bot reads logs, metrics, monitors, traces and the rest of what a team sees in
Datadog, to find out what a system did. It uses the MCP server that Datadog runs
for each of its sites, and it never changes anything there. Its credential, waits
and errors follow the rules for every [service](services.md).

## Connection
- **DDG-1** An administrator gives the site, such as `datadoghq.eu`, and an access token. The toolsets are all of Datadog's unless some are named, and single tools can be denied. An address of a page, a government site or a wrong name is refused with a message that says what to enter.
- **DDG-2** The token goes only to `https://mcp.<site>/v1/mcp`. A redirect is not followed.
- **DDG-3** The check of a connection reports a token that Datadog does not accept, a token without the scope `mcp_read`, and toolsets without anything to read, each with what to do about it. When Datadog only fails to answer, or reports an error of its own, nothing changes.

## Finding and calling its tools
- **DDG-4** The model gets two tools instead of Datadog's 250, whose inputs alone would fill half a megabyte of every request: `datadog_describe_tools` finds them and shows their full description and inputs, and `datadog_call` runs one.
- **DDG-5** A search returns the best 20 matches with the start of their descriptions. A keyword in the name counts more than one in the description.
- **DDG-6** The bot only reads, also with a token that could do more. A tool that Datadog marks as one that changes something is neither found nor called. Without a mark the name decides: one that begins like a change, such as `create_`, `add_`, `move_` or `execute_`, is left out. A name that Datadog lists twice is offered once, and only if every entry reads.
- **DDG-7** A tool the administrator denied is neither found nor called.
- **DDG-8** When Datadog adds, changes or removes tools, the bot follows at the next check of the connection, at most 5 minutes later and without a restart. A run in progress goes on.
- **DDG-9** The model reads Datadog's text as it is, also when Datadog streams it, or asks in the middle of the stream whether the bot is still there. Content other than text is named but not shown.

## Logs that have expired
- **DDG-10** A log query for a time that no index keeps any more is not sent, because Datadog would answer that it found nothing. The model reads that the logs have expired, how long each index keeps them, and where else to look.
- **DDG-11** When only the start of the time has expired, or only in some indexes, the query runs and its result begins with a note that names them.
- **DDG-12** When the bot cannot tell, the query runs as it is: for Flex Logs and archives, a time it cannot read, and indexes it may not list.

## Failures
- **DDG-13** Datadog's reason for a failed call reaches the model, at most 4,000 characters of an error of the protocol. For a missing permission it also reads which read scopes the token needs. When Datadog asks for a write permission, it reads that the bot is read-only, and no scope is suggested.
- **DDG-14** When Datadog has ended the session, the bot opens a new one and makes the call again. Nobody notices.
- **DDG-15** When Datadog limits the calls, which it does above 50 in 10 seconds, the bot waits up to 15 seconds and tries again, twice at most. After that the model reads when it may ask again.
- **DDG-19** The bot speaks the versions of MCP from 2024-11-05 to 2025-11-25. A server that speaks only others answers the greeting in one of them, or refuses it, as those of 2026-07-28 do. Then the check and every call say so, with the versions the server names, and no tool is called.
- **DDG-20** An answer without a result or an error in it is reported as one that cannot be read. It does not pass for a search that found nothing.

## Limits
- **DDG-16** One answer of Datadog has at most 4 MB, and so has the list of all its tools, which are at most 1,000. A larger answer is refused with the advice to ask for less.
- **DDG-17** One call describes at most 10 tools and 48,000 bytes. Beyond that the model is told to ask for fewer, because half a description of the inputs misleads.
- **DDG-18** How long the indexes keep logs is read once an hour, and after a failure again after 10 minutes, so that it does not slow down every query.
- **DDG-21** A call has a minute and a check 20 seconds, whatever Datadog does meanwhile: a stream that never ends is left then.

## Dropped
- Checking the inputs of a call before it is sent. Datadog checks them itself and says what is wrong, and a call no longer fails because the bot knew an older version of the tool.
- Tying a run to the exact list of Datadog's tools. A change at Datadog used to end the run with "ask again".
- The list of admitted sites in the environment. Only sites of Datadog can be entered, by an administrator.
- Replacing Datadog's error texts by fixed sentences. Secrets are removed from them like from any result, and the real reason helps more.
- The version of Datadog's server, the number of its tools, the names of those left out and a fingerprint of the token. A connection says whether it works and what to do if not.
- The number of tools and a few names to start with in the instructions. The two tools name an example themselves, and a search finds the rest.
