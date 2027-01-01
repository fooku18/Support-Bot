# Models

Every answer comes from a model of one of three providers. The operator lists
the models, people choose one per channel, and the bot keeps the conversation
valid, affordable and counted whichever model reads it.

## Catalog
- **MDL-1** `MODEL_CATALOG` lists 1 to 16 models: a key, a route, the provider's model ID, and if wanted a label, `webSearch`, `contextTokens` and `maxOutputTokens`. `MODEL_DEFAULT_KEY` names the one a channel gets that chose none, or whose choice is gone.
- **MDL-2** Four routes: `anthropic`, `openai`, `vertex-claude` and `vertex-gemini`. Each reaches its provider directly, or an HTTPS gateway in front of it with the key in the header that gateway expects.
- **MDL-3** Vertex AI without a gateway is used with a service account, in the location `global`, `us`, `eu` or a region. Its access token is renewed before it expires; a sign-in that does not answer within 10 seconds counts as failed, and a token that is still valid stays in use.

## Conversation
- **MDL-4** A model on any route gets everything a conversation holds: text, tool calls and their results, images, PDF and text documents.
- **MDL-5** What a provider wrote for itself (thinking, reasoning, signatures, search results) goes back to its route exactly as it came, and is left out for another route. So a conversation goes on when its model changes.
- **MDL-6** Claude's thinking goes back only as long as everything in front of it is what Claude saw. After a change (instructions, tools, a shortened history) the thinking up to that change is left out, all newer thinking stays, and the request is accepted.
- **MDL-7** The effort of a channel sets how much the model thinks. A level the model does not have becomes the highest one it has; a model without levels gets none.
- **MDL-8** Consecutive requests of a conversation begin with the same content, and Claude's instructions and history are marked for caching, so a long conversation is read from the provider's cache.
- **MDL-38** On both routes to Claude every tool that `search_tools` can find is declared from the first request on, as deferred, which Claude neither reads nor counts until a search returns it. So a search changes neither the instructions nor the declared tools of the next request, not by one byte, and the thinking in front of it stays.
- **MDL-39** To Claude the result of a search is the references to the tools it loaded that the request still declares as deferred, and nothing beside them, because Claude refuses a reference to anything else and any text next to one. Each reference brings the whole description, so the words of the result are not missed.
- **MDL-43** The result of a search without such a tool goes to Claude as its text: nothing found, a failure, or tools that are all gone.
- **MDL-45** A search whose result was shortened to save room keeps its references, so shortening takes no tool away and changes no declaration.
- **MDL-40** A loaded tool that no result in the request refers to, because the model called it without a search or the search was left out of a shortened conversation, is declared to Claude in full. So it stays usable (TOL-7), and only such a request costs the cache.
- **MDL-46** Claude models before 4.5 do not know deferred tools and get the tools that are loaded. A name without a version that the bot can read counts as a newer one.
- **MDL-42** The other routes, and a request in which nothing can be found, declare no deferred tool: they have the tools that are loaded.
- **MDL-9** A tool call is run only when the model ended its reply to make it. A reply that was refused, cut off or broken off runs nothing, and a call whose input is not valid JSON is answered with an error.
- **MDL-10** When a provider pauses a long reply, the bot lets it continue.
- **MDL-11** In the last step the model is told that no more tool calls are possible and that it has to answer.

## Web search
- **MDL-12** A request can allow a number of searches with the provider's own web search. Only models with `webSearch` get it. The reply names the queries and the pages found, and the answer links the pages it cites.
- **MDL-13** Once a request no longer allows searches, it holds nothing of the provider's own search: no search, no result and no encrypted data, also not where a later reply cites a page. The text written from a search stays, with its links; what stands in place of the search is MDL-36. A request that allows searches leaves out one that Claude started and that never ran, because the conversation went on without it.
- **MDL-36** In a request without searches an ordinary call `earlier_search` with its result stands where a search ran, whichever provider ran it, so the model knows of it and does not deny it. The call holds the words searched for; a page that OpenAI opened has none. The result says that the model itself ran the search and that it finished, also when it found nothing, or that it failed, and that there is no web search now. If there were pages, it also says that they are no longer here, and that a detail missing from the record is neither made up nor confirmed. If it lists pages, it says that each passage is only an extract of its page. What the model wrote from the search comes after it. Later requests repeat the record unchanged.
- **MDL-34** The record lists up to ten of the pages as untrusted web data, those first which the same reply cites: title, age and address, and up to eight passages for the whole search which that reply quotes. Every text is on one line and cut: the words searched for and a passage after 200 characters, a title after 120, an age after 40. An address is left out when it has more than 300 characters, holds a login or is no web address, because a cut one names another page. OpenAI reports addresses only.
- **MDL-35** Shortening never cuts a record, because the model could not ask for it again: it stays whole, or is left out together with its reply.
- **MDL-33** A search that Claude began in one reply and that ends in the next, after a pause or beside a tool call, counts like any other: the next reply has the pages found, and they go back to Claude with it. The same holds for every other part of a reply that comes whole with its first event.
- **MDL-32** A request that allows searches holds no search which the model called earlier while it had none (WEB-18), because "there is no web search here" is no longer true. The words and the other calls of that reply stay.

## Context budget
- **MDL-14** The instructions and messages of a request hold about `contextTokens` tokens at most; the descriptions of the tools and the reply come on top. A longer conversation is shortened: first tool results of earlier requests, then earlier requests, then results of earlier steps, or those steps as a whole when their results are not enough, each time the oldest first, and the request that opened the thread last. A note says what was left out.
- **MDL-15** The current request, corrections to it and the results of the newest step stay whole. When they alone are too much, the largest of those results are left out with a note, and when that is not enough the bot says that this is more than it can read at once.
- **MDL-16** Shortening frees a third of the budget at a time, so the following steps begin with the same content and are read from the cache.

## Short answers
- **MDL-17** Other parts of the bot can ask a model for one short answer in a given JSON shape. It takes at most 5 seconds and, 2 seconds later, one more try, and anything but a complete object is an error.

## Usage
- **MDL-18** Every request to a provider, except those of the page reader (MDL-37), leaves one row: when, for what, run, channel, person, model, route, effort, tokens read, written and cached, searches, duration and outcome. Failed and interrupted requests, repeated ones and those outside a run are rows too. A row is written only when its request ends, so one that was cut off because the process was killed has none.
- **MDL-37** The requests of the page reader, which reads web pages and describes videos, leave no row.
- **MDL-19** A row holds the price in US dollars. It comes from the price list that the gateway of the request shows to the key of the request, else from the provider's list prices, including the higher price of long requests and of Vertex AI outside its global location. An unknown price stays empty; it is never zero.
- **MDL-20** A row that cannot be stored is logged and never stops an answer.

## Failures
- **MDL-21** A request is sent again up to three times, after 2, 5 and 15 seconds, when it found no connection, when its answer broke off, or when the provider is busy or failed: HTTP 429, every status from 500 on, or a 404 that is no JSON. A provider that asks for more time gets it, up to 30 seconds; when it asks for more, or still refuses two minutes after the first try, the bot gives up.
- **MDL-22** Any other refusal by a provider ends the run at once (RUN-13). The log has the status and a short reason without secrets, also when there was no connection.
- **MDL-23** A provider that refuses a request because of the reasoning in it gets it once more without any.
- **MDL-41** A request with deferred tools that a provider refuses with HTTP 400 is sent once more without them, with the loaded tools in full. So a gateway that does not know deferred tools, or a description it does not take, costs the cache and not the answer.
- **MDL-44** When a refused request holds both reasoning and deferred tools, the reasoning is left out first (MDL-23). When the refusal speaks of tools, the deferred tools go first and the reasoning stays.
- **MDL-24** When a model declines to answer, nothing of its reply is shown and the person is told. That request is left out from then on, so the thread stays usable. When it declines the second try of an answer that missed its form, the first answer is posted instead and stays (REP-50).
- **MDL-25** A reply that hits the output limit is discarded. The model is told so and tries again in smaller steps, twice at most; then the person is told (RUN-14). Nothing of it is in later requests. The second try of an answer that missed its form has no such repetition (REP-49).
- **MDL-26** A conversation in which a tool call never got its result goes on. The model is told that the result is unknown.
- **MDL-27** A connection that stays silent for five minutes counts as broken off.
- **MDL-29** A key goes only to the configured host. Redirects are not followed.

## Limits
- **MDL-30** A reply has at most `maxOutputTokens` tokens, 32,000 if the entry does not say. `contextTokens` is 64,000 if not set, and between 8,000 and 1,000,000.
- **MDL-31** A request holds at most 20 images and PDF documents with 20 MB together, which every provider accepts. In a conversation with more, the oldest files are left out with a note, and so are the oldest pictures its tools returned. When the current request alone has more, the bot says that this is more than it can read at once.

## Dropped
- Starting a new conversation when the model or its connection changes. The conversation goes on (MDL-5), so nobody has to repeat what they said.
- An effort of its own for work on code. The channel's effort covers it as well.
- Web search with Gemini on Vertex AI. Google does not allow its search together with tools.
- Refusing gateways by name patterns such as `localhost`. The operator sets the address, and HTTPS is required anyway.
