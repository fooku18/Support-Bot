# Jira and Confluence

People ask about tickets and wiki pages. The bot searches and reads them with
the account whose tokens an administrator entered, and sees what that account
sees. It never writes.

## Connection
- **ATL-1** A connection names an Atlassian Cloud site, its cloud ID, the e-mail address of the account, and an API token with scopes for Jira, for Confluence or for both. Without any token it is refused.
- **ATL-2** A connection offers the tools of each product it has a token for. An administrator can allow only some of them.
- **ATL-3** The check says which product does not work and why: the token is refused, it lacks a scope, and which ones are needed, or the cloud ID belongs to another site.
- **ATL-4** When one product is refused, the tools of the other one stay in use, and the connection shows a warning.
- **ATL-5** Every request is a read from `api.atlassian.com`, and each token goes only to its own product on its own site.

## Searching
- **ATL-6** `searchJiraIssues` and `searchConfluencePages` search for words, in one project or space if the model names it. Whatever stands in the query are words: it cannot add a condition to the search.
- **ATL-7** `searchJiraIssuesUsingJql` runs a JQL query of the model. When Jira refuses it, the model reads Jira's reason.
- **ATL-8** A search returns what tells hits apart: key, summary, type, status, assignee and time of an issue; title, space, excerpt and time of a page.
- **ATL-9** A list that goes on says how to get the next part, and passing that back returns it. The token of a search is passed back as it came.
- **ATL-10** Every issue and page comes with the link a person opens in the browser.

## Reading
- **ATL-11** `getJiraIssue` returns an issue with its description, `listJiraIssueComments` its comments from the oldest on with author and time, `listJiraProjects` the projects the account sees, `getConfluencePage` a page with its text.
- **ATL-12** Descriptions, comments and pages arrive as text that keeps what their form says: headings, lists, tasks and whether they are done, tables, code with its language, quotes, struck-out text, links with their address, people, dates and states.
- **ATL-13** An image, an attachment and a macro without text are named in the text. The bot loads nothing a document refers to.
- **ATL-14** Text that looks like markup stays as it was written, also in code.

## Limits
- **ATL-15** A page that is too long for one result comes in parts, cut between lines or words. Each part says where the next one starts.
- **ATL-16** Comments are never shortened to save room. Those that do not fit are left out, and the answer says where to go on. Only a comment or a description that is too long for a result of its own is cut, and that is marked.
- **ATL-17** A search returns 10 hits unless the model asks for up to 20, comments and projects 20 or up to 50.
- **ATL-18** A document is read to a depth of 60 nested parts. What lies deeper is left out and marked.
- **ATL-19** No document holds the bot up. Its text has at most 4 MB, twice what the service may send; the rest is left out and marked. The time to read it grows with its size and not faster, whatever it holds.

## Dropped
- The list of admitted sites in the environment. The site is a name of an Atlassian Cloud site, and requests go only to `api.atlassian.com`, so there is nothing left to admit.
- Cutting a comment after 2,000 characters. The end of a comment often holds the answer, and there was no way to read on.
- Repeating a search with fewer results when a page of hits was too large. Twenty hits always fit.
- The name of the operation in front of each result. The model knows which tool it called.
