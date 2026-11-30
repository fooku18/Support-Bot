# Web fetch through a Gemini page reader

Status: Human review

## Summary

`web_fetch` needed a separate isolated web service that this repository does
not ship. Claude on Vertex offers no fetch tool, so the answering model cannot
fetch either. Gemini's URL context tool retrieves the page at Google.

## Decisions and approach

- `web_fetch(url, question)` asks a Gemini Flash model one question about one
  page. Word-for-word transcription was tried first and rejected: about 50 s per
  page, recitation stops, cut output.
- A result counts only when the API's retrieval metadata reports success for
  the requested host and for every retrieved URL. The model's text alone is
  never enough. The result names the retrieved URLs and says that only quoted
  passages are the page's own words.
- The process refuses non-HTTP(S) URLs, credentials, other ports, IP literals,
  undotted names and private suffixes before any request.
- Fixed instructions treat the page as untrusted data. Error messages are fixed
  and carry no upstream text.
- The answering model stays unchanged. The reader has its own key and endpoint,
  which only the agent receives; the tool runtime refuses to start with the key.
- The isolated web runtime stays as the alternative for exact page content.
- Tradeoffs: the URL and question go to Google. A prompt-injected answer could
  put conversation data into a URL, as with any fetch tool; the tool
  description forbids it, nothing enforces it. Reader cost is not in the ledger.

## Work

- [x] Reader, configuration, binding, tool contract
- [x] Tests and documentation
- [x] Compose test stack: `deploy/compose.web-reader.yaml` gives the agent
      `NATIVE_WEB_FETCH_MODEL`, `NATIVE_WEB_FETCH_BASE_URL` and the key as the
      Compose secret `native_web_fetch_api_key` from the host path
      `NATIVE_WEB_FETCH_API_KEY_FILE`. `deploy/lib/native-deployment.mjs` adds
      it in gateway mode when the reader is configured. It refuses a missing
      model or key file, a plain `NATIVE_WEB_FETCH_API_KEY`, placeholders, a
      combination with the web runtime and a key file the agent image user
      (UID/GID 1000, no capabilities) cannot read. Stub mode leaves the reader
      off. The secret readability check now uses that user for the telemetry
      secret too; it assumed root before.
- [x] Egress (subnet mode): with `NATIVE_WEB_FETCH_MODEL` set, the proxy
      admits the reader's host (`generativelanguage.googleapis.com` or the
      base URL's host) on 443 as a model host. Like the answering model's
      hosts it is on the tools network's list, because the agent tunnels
      through `egress-tools`; the frontend network never gets it.
      `EGRESS_MODE=sandbox` is unchanged.
- [x] The live driver accepts the reader as a `web_fetch` transport
      (`direct_fetch_transport_required`); the evidence checks are unchanged.

## Verification

- Deterministic: see the pull request.
- Compose stack, 2026-11-30: T0 to T2 green. `native-deployment.test.ts`
  covers the overlay selection, the refusals and the secret wiring;
  `apps/egress/test` the reader host on the tools network only, a custom base
  URL, stub mode and the unchanged sandbox allowlist; `native-live.test.ts`
  the driver precondition. `docker compose config` merges the overlay.
- Reader against a LiteLLM gateway with `gemini-3.5-flash`, 2026-11-25: 8 of 8
  reachable public pages answered in 2.5 to 3.5 s (RFC, Wikipedia, Node.js docs,
  GitHub, a shop page, a redirect, an absent fact reported as NOT_ON_PAGE, and a
  page with an injected instruction, which was reported and not followed). A 404
  page, a metadata address and an internal service name were refused.
- Live: **Blocked**. T4 and T5 need the designated test instance.

## Rollout

Set `NATIVE_WEB_FETCH_MODEL`, `NATIVE_WEB_FETCH_API_KEY` (or `_FILE`) and,
for a gateway, `NATIVE_WEB_FETCH_BASE_URL` on the agent. Remove them to turn
it off. On the Compose stack, set the model and `NATIVE_WEB_FETCH_API_KEY_FILE`
in the env file and enable a `webFetch` instance
([setup step 6](../docs/live-test-setup.md#6-fill-envtesting)). Existing
`.env.testing` files need the three new names for `env:parity`.

## Open items

- [ ] Reader requests in the cost ledger
- [ ] T3 `application` on a Linux Docker host, T5 on the test instance
