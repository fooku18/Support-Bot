# Optimizely

People ask whether a feature flag is on and for whom, how an A/B test goes, and
who changed a flag before an alert. The bot reads Optimizely Feature
Experimentation with a personal access token. It never writes.

## Connection
- **OPT-1** A connection needs only a token. It serves the active projects with feature flags the token can read, at most ten, by name.
- **OPT-2** The check says when the token is refused and when it can read no project with flags.
- **OPT-3** Every request is a read from `api.optimizely.com`, although the token itself could write.
- **OPT-4** The descriptions of the tools name the projects with ID, description and environments, as the last check found them. Before the first check the tools work without that.

## Reading
- **OPT-5** A project is named by its ID or its name; with one project it can be left out. When it is missing, unknown or shared by two, the answer lists the projects, and nothing is read.
- **OPT-6** `optimizely_search` finds flags by text in key, name or description, archived ones on request, with their state and rules in each environment, those with a running experiment first. Without a text it lists the projects.
- **OPT-7** When nothing matches, the answer says to look among the archived flags, which is why an SDK reports a flag as missing.
- **OPT-8** `optimizely_flag` returns one flag: its variables, its variations, and for one environment, production unless another is named, the rules in the order they apply, with audiences in words and traffic in percent, and of an experiment the metrics, the hypothesis, when it was made and changed, and the link to its results in Optimizely. The other environments take one line each. An unknown flag or environment is said to be that.
- **OPT-9** `optimizely_results` returns the results of an experiment rule as Optimizely last calculated them, and says whether they are stale: how many visitors it reached and with which variation, and for each metric, the primary one first, the value of every variation and its lift with confidence interval and significance. The link to the page with the results is there too. The rule can be left out when the flag has one; otherwise the answer names them.
- **OPT-10** `optimizely_changes` returns the latest changes of a flag and its rules, newest first, with who made them and what they changed.
- **OPT-11** Without a flag it returns the changes of the whole project since a time, and until one if that is given, each with its flag, which answers what changed before an alert.

## Privacy
- **OPT-12** Users on an allow list are counted, not named. The values an audience compares user IDs, e-mail addresses, phone numbers and IP addresses with are hidden.
- **OPT-13** A change shows values from before and after only for plain settings such as traffic and state. Of others it says only that they changed.

## Limits
- **OPT-14** A search returns 100 flags, a history 25 changes and a flag the conditions of 7 audiences. When there is more, the answer says so.
- **OPT-15** An answer that is too large loses its least important entries, and says that it was shortened.

## Dropped
- A limit of ten requests for one answer. Every tool makes a fixed number of requests, so nothing could reach it.
- Checking every address against a list of patterns before it is sent. Addresses are made from fixed paths, and SVC-1 and SVC-2 keep a value from leaving its place.
