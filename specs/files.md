# Files

Somebody attaches a screenshot, a log, a PDF or a screen recording to the
request or to an earlier message of the thread, and asks about it.

## Behaviour
- **FIL-1** The model gets the files of the request and of the thread's messages that come with it: UTF-8 text (every `text/*` type, JSON, XML, YAML), PDF, PNG, JPEG and WebP, as uploads and as snippets.
- **FIL-2** Each file comes with its name, type, size, author and message, marked as untrusted, and a text file also with its ID, so that it can be put into the sandbox (SBX-46).
- **FIL-3** A video (MP4, QuickTime, WebM) is watched once by the Gemini model of the page reader. The model gets that description, marked as untrusted and as a model's words, never the video.
- **FIL-4** A file is loaded once and kept with the conversation. Later requests and a restart need no copy from Slack.
- **FIL-5** The files of the request go first, then those of the thread's first message, then the newest. The bot's own files are left out.
- **FIL-6** A file that was deleted in Slack is taken out of the conversation before the next request. The model finds a note in its place, also in place of each part it has read (FIL-26) and of a part that an interrupted run had read but not yet passed on; the call and its result stay a pair. The note says that the contents stood there, or that the read succeeded, and were taken out only after the file was deleted. So the model says that the file is deleted and guesses nothing about it, but does not take back or doubt what it answered from it before. The note does not claim that the model used a part, because an interrupted run may not have passed it on. Claude's thinking after that place is no longer sent, because Claude refuses thinking whose earlier messages have changed (MDL-6).
- **FIL-23** In a channel shared with another organization Slack gives only the ID of some files with a message. The bot asks for the rest and treats such a file like any other.
- **FIL-26** A text file that was not loaded can be read in parts with `read_attachment`, before any plan is in force. A part has at most 40,000 bytes and ends at the end of a line, or inside a longer line between two characters, so the parts together are the file. Each begins with a line that names the file, its version, which bytes of how many it holds, and the next offset or the end of the file. Secrets are hidden in the whole text before it is cut, and offsets count the bytes of that text, so a secret across the border of two parts is hidden in both. The version is the start of the file's SHA-256: after an edit it differs, and the model starts again. From the first call on the conversation counts as private (WEB-11).
- **FIL-27** `read_attachment` reads only the text files of its own conversation: those of its requests and of the messages of the thread that came with them, loaded or not, also after `!restart`. Without an ID, or with one of another conversation, it lists them with ID, name and size. It is offered once there is one, and never to what GitLab starts: the repair of a pipeline and a request from a comment. A fork has the files of its own thread, not those of the earlier one.
- **FIL-28** When a part (FIL-26) does not start at the beginning of a line, its first line says "starts inside a line", so that the model does not take the rest of a line for a whole one. It does not matter whether the model chose the offset or the part before ended inside a longer line.
- **FIL-7** No request is refused because of a file. The model gets the ID, name, type, size and reason of each file it cannot see, and says so when it matters.

## Failures
- **FIL-8** Left out, with the reason: other types, files stored outside Slack, empty files, text that is not UTF-8, and images whose content is not of their type.
- **FIL-24** The log has one line for each file that is left out, with its type, size and reason, and never with its name.
- **FIL-9** Files come from `files.slack.com` only. A redirect elsewhere is not followed, so the bot token goes nowhere else, and a download ends at the size Slack named.
- **FIL-10** An encrypted PDF and one whose pages cannot be read are left out, because the model provider would refuse the whole request, and every later one of the thread.
- **FIL-11** A video is left out when the page reader is not configured, fails, says nothing or takes more than 90 seconds.
- **FIL-18** When the model provider refuses a request whose conversation holds images or documents, the bot asks once more with a note in place of the newest request's files, then of all of them. The note stays if that was the reason, so one bad file never ends a thread; otherwise the files stay and the run fails. They also stay when the bot cannot find out because the provider fails for another reason.
- **FIL-21** A file that makes its reader crash is left out as unreadable. The bot goes on; otherwise it would crash again at every start, because the request is still waiting.
- **FIL-12** When Slack does not say whether a kept file still exists, it stays, and the next request asks again.

## Limits
- **FIL-13** The files of one request take at most a third of the context of the channel's model, so that the conversation still fits: a token for 3 bytes of text or description, 3,000 for a page of a PDF, and for an image one per 28 × 28 pixels, at most 4,784. A video needs 4,000 free tokens before it is watched.
- **FIL-25** A text file that would not fit into a request of its own is named as too long to attach, and one that found no room as such. Both reasons tell the model to read the file in parts (FIL-26), so it does not ask people to send the file again. What repairs a pipeline cannot read parts and keeps the older reasons: too long for any request, or no room in this one.
- **FIL-14** A conversation holds at most 20 files and 20 MB. Above 20 images and documents Claude takes only smaller pictures, and 20 MB become 27 MB in a request, of which Vertex AI takes 30. A text file past that can be read in parts (FIL-26), another one needs a new thread. In parts a conversation reads at most 20 different files, each as often as needed, because Slack is asked about each of them before every request (FIL-6). A video counts as a file but with no bytes, because only its description is kept.
- **FIL-15** One image has at most 8,000 pixels a side and one PDF at most 100 pages; Claude refuses more. One image has at most 3.5 MB, which every platform of Claude takes. One video has at most 15 MB, which the reader gets in one request.
- **FIL-16** Reading a PDF unpacks at most 64 MB, whatever the file claims and also when what it unpacks is damaged, and never its pictures or metadata.
- **FIL-17** The description of a video has at most 12,000 characters.
- **FIL-19** Loading the files of one request ends after 4 minutes. What is missing by then is left out.
- **FIL-20** Reading a PDF ends after 5 seconds or 500,000 objects. A file that needs more is left out as unreadable, so a small file made to be slow holds up nobody.
- **FIL-22** At most 20 files are downloaded to load one request, also when they turn out to be unusable. The rest is left out. What `read_attachment` downloads (FIL-26) does not count.

## Dropped
- Downloading a loaded file again while a run works. The conversation holds its own copy. Only a file that is read in parts is downloaded for each part, and nothing of it is stored but the parts.
- Naming a file that was deleted before the request as "attachment, unsupported type". It has no name and no type any more, and people read in Slack that it was deleted.
- Refusing the whole conversation once a file was deleted or changed. Only a deleted file goes; of an edited snippet the conversation keeps the version it was asked about.
- Leaving out files of people and bots who may not use the bot themselves. Everybody in the channel can open the file, and the text of the same message is read anyway.
- Counting files over the whole thread, also after a new conversation started in it. The limit protects one model request, and that holds one conversation.
