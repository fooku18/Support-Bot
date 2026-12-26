# Web

Somebody posts a link and asks what it says, or asks something only the web
knows. The bot can read one public page, and the model can search. Both send words
out of the company: the address, the question and the search words go to a provider.
So most of this spec is about what may leave.

## Reading a link
- **WEB-1** `web_fetch` answers one question from one public page. Google's Gemini API retrieves the page and a small model there reads it, so nothing in the operator's network downloads it. The model gets that answer with the passages it quotes, marked as untrusted, never the page itself.
- **WEB-2** A page counts as read only if the API itself reports that it retrieved the address asked for. Otherwise the model is told that the page could not be retrieved, whatever the reader claims to know about it.
- **WEB-19** A link whose host has letters outside ASCII, such as `https://bücher.example/`, is read under the ASCII form of that host, `https://xn--bcher-kva.example/`. Both are the same link, whichever of them the person sent.
- **WEB-3** When the page does not answer the question, the model is told that this is no evidence: a page can show only part of a list, or load its content by script.

## Searching
- **WEB-4** In a channel with web search the model can search the web itself, once in each step, if it is a model that can. The answer links the pages it cites (MDL-12).
- **WEB-20** The instructions of a model that can search tell it to call the search alone in a step, and to write down what it needs from the results, with their addresses, before it calls the next tool: after private data (WEB-11) it has neither the search nor the pages, only a short record of them (MDL-36). The instructions stay the same after that.

## Who has it
- **WEB-5** Web fetch and web search are connections without a credential. A channel has them like any other tool. A connection says that it does not work, and why, while the page reader is not configured or no model of the deployment can search.
- **WEB-6** Scripts cannot read pages. The run of a schedule or a webhook neither reads pages nor searches (SCH-2): nobody sends it a link, and its text can come from another system. A follow-up and the answer to an alert have what the channel has.
- **WEB-17** A request that may change code (PLN-1, PLN-3) can search in a channel without web search too, because a plan often needs what a library or an error message means. WEB-11 holds there as well, so this ends with the first look into a repository. What GitLab starts, the repair of a pipeline (WCH-16) and a request from a comment (MEN-3), neither searches nor reads pages.

## What may leave
- **WEB-7** `web_fetch` reads a link only as a person sent it in this conversation: in a request, an earlier message of the thread, a correction or a typed answer to a question. A longer, shorter or otherwise changed address is refused before anything is sent, because a changed address can carry data out. The model is told to ask for the link.
- **WEB-8** A link that Slack marked counts as it stands. A plain one ends before the punctuation behind it and before a closing bracket it did not open, so `(see https://example.com/a_(b)).` means `https://example.com/a_(b)`. The part behind `#` is not sent and makes no difference.
- **WEB-9** These are nobody's links: what a bot or the bot itself wrote, an option a person pressed, a request the model or another system wrote, the details of a vote, the topic of the channel. Of a trusted bot, only the message that starts its run counts, not its other messages, corrections or answers.
- **WEB-10** Before a tool brought private data into the conversation, `web_fetch` also reads a link from the web search of the same run.
- **WEB-11** After that (TOL-11) the model can no longer search in this conversation, and links from searches no longer count. The answer still comes, without the web. This lasts for the whole thread, also after `!restart`, with another model and in a fork.
- **WEB-12** A thread that holds a post of the bot which this database does not know, such as an answer from before the bot got a new database, counts as private from the first request on. So does one with a post from a private conversation, such as a cross-post or the answer of a schedule. A thread below the bot's greeting in a channel does not.
- **WEB-13** An address that is not public is refused without telling the provider: one with a login in it, an IP address, another port than 80 and 443, a name that exists only inside networks, and a host in `REFUSED_DESTINATIONS`.
- **WEB-14** A question with a link in it is refused, because the reader could open that one too. An address without `https://` counts as well when it has a path or a query; a bare name such as `example.com` does not.

## Failures
- **WEB-15** When the reader is busy or failed (429, or a status from 500 on), the bot tries again after 1 and 3 seconds, or when the reader says. Then, and after any other failure, the model reads what went wrong and is told not to try again. The words are the bot's own; an answer of the API with an error can hold the address or its settings.
- **WEB-18** When the model calls the web search although it has none, after private data (WEB-11) or in a channel without it, nothing is searched. The model reads that there is no web search in this conversation, that it shall not try again, and that it shall say so and answer the rest. The answer comes, and the thread goes on. A later request that can search does not see that call (MDL-32).
- **WEB-21** Claude runs a search that it calls together with another tool only in the next request. When that tool brings private data, the next request has no search any more, so this one never runs. The model reads the same about it as in WEB-18, and so about any other search that was still waiting when the web search was gone.

## Limits
- **WEB-16** A page takes at most 45 seconds, tries and waits included. A question has 3 to 500 characters, an address 2,048, an answer 2,048 tokens and 12,000 characters; a cut answer says so.

## Dropped
- A switch that turns the rule about private data (WEB-11) off. Who does not want web lookups does not assign them.
- Throwing away the result of a search that comes after private data was read. None can come: a search that was still waiting is not in the next request (WEB-21), and a provider runs none that a request does not offer.
