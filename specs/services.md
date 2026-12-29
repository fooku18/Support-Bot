# Services

A tool asks a service such as Jira or GitLab over its web API. This spec holds
for every such request, whatever the service.

## Behaviour
- **SVC-1** A credential goes only to the API of its connection, and only over HTTPS. A read follows at most three redirects inside that API, which is how GitLab answers for a renamed project; any other redirect is an error, and a write follows none.
- **SVC-2** A name or an ID in the path of a request stays one name: it cannot reach another part of the API.
- **SVC-3** A request the service turned down because it is asked too often is made again after the time the service names, or two seconds, and at most twice.

## Failures
- **SVC-4** The error of a request names the service, says what its status means and quotes in at most 300 characters what the service itself says about it. The text of an answer that is no JSON is left out.
- **SVC-5** When a service names a wait of more than 15 seconds, or more than the call has left, the request is not made again, and the error says when to try.
- **SVC-7** An answer that breaks off, is no JSON, is `null`, or lacks what was asked for although the service, or a proxy in front of it, reports success, is an error, and so is a status such as 202 or 204 for a read. It is never read as "nothing found".

## Limits
- **SVC-6** A request gets 30 seconds. An answer has at most 2 MB, one of GitLab 16 MB; a larger one is an error, never a silently shortened answer.
- **SVC-8** An answer that can be of any size, such as the log of a job, is read as a stream, within the same 30 seconds. One that stalls or breaks off is an error like any other.
