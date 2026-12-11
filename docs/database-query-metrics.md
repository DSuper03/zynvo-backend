# Database query metrics

This instrumentation observes Prisma SQL query events. It does not change SQL,
query results, transactions, schema, or stored rows, and issues no extra queries.
These events are diagnostic measurements, not an exact Prisma billing counter:
driver/proxy setup statements and some failed statements may not be emitted.

`DB_QUERY_METRICS_ENABLED=false` disables event listeners and metric output.
Metrics are enabled by default. `DB_QUERY_SAMPLE_RATE` controls ordinary HTTP
request logging (0 through 1, default 0.1). Requests with at least 20 observed
statements are always logged; cron job summaries are logged at rate 1. Set the
enabled flag to false to disable all logs, including high-volume requests.
Sampling controls output volume; enabled requests still count all emitted events
to detect expensive requests. Counting adds a small per-statement CPU/memory cost.

Cloudflare Workers Logs receives a structured object with `event=db.queries`,
`unit=sql_statements_observed`, matched `route`, HTTP `method`/`status` when
available, `total`, `statements`, `sampleRate`, and `samplingReason`.
No SQL text, parameters, user IDs, connection strings or returned data are logged.
Background work registered with waitUntil is included before emitting the summary.

Group by route and compare **sum(total / sampleRate)** over the same time window
to estimate observed statement volume. Do not simply sum sampled totals or sort
individual requests: frequency matters as well as cost per request. Requests with
zero observed statements produce no metric, so these records cannot measure cache
hit ratios. Cloudflare's own ingestion sampling or retention can further reduce
coverage. For a short diagnostic window, sample rate 1 simplifies aggregation;
it does not remove the limitations of SQL event coverage.

The real-Prisma integration test uses disposable in-memory PGlite tables. It
verifies that one relation read emitting multiple SQL statements is counted by
actual Prisma events. No test connects to production.
