# Independent news monitoring

Enable Google News RSS queries in Sources (including the two optional starter
searches) and set `WORKER_SCHEDULER_ENABLED=true` and `WORKER_NEWS_ENABLED=true`.
Restart the worker after changing its environment. A maintained market calendar
is required; its sessions define the five-minute scan, with hourly scans otherwise.
Broad searches are discovery feeds, not exhaustive Nifty 500 news coverage.

`news.pipeline` has its own persisted schedule, deduplication keys, queue job and
source checkpoints. It does not wait for an NSE filing or successful NSE request.
`announcements.pipeline` now collects official sources only. A source failure
retains other successful collections and retries through the durable job queue.
Google article IDs use one namespace across queries to prevent repeated storage.

Collection stores evidence, matches a unique active constituent and screens for
potential events. Automatic AI requires a recognized event (`keep`), a publication
time within the last 48 hours (at most five minutes in the future), and an active
stock in the imported universe. Unknown subjects remain available for manual
review. Manually requested research can include review items. Automatic AI is
separately enabled with `WORKER_SCHEDULER_AI_ENABLED=true`; official and news
pipelines share the same daily allowance. Alerts use the stored assessment and
saved frontend preferences. No Telegram delivery is configured.

News remains unverified third-party evidence. RSS snippets do not establish full
article or PDF analysis. Deal and financing headlines with unresolved counterparties, multiple-company headlines and sector-wide policy stories
are retained in Unmatched; automatic many-company impact mapping is not implemented.
The pipeline does not fetch full NSE PDFs/XML filings or generate buy orders.

Use Job controls to queue a news pipeline manually, with optional AI. Sources shows
individual collection results; System status shows news scheduling and its last
successful pipeline. Readiness alone does not prove live provider access.
