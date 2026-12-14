# Viewer projection coverage

The factory is the authority for the 13 coverage flags in a records boundary. V2 starts
at the verified seed of each epoch. The December 9 stream is a v1 compatibility fixture,
with no equivalent coverage guarantees. Backfilling a historical view requires the
original evidence at the relevant commit, plus a compatible watcher cut for runtime data.
A release needs all scopes complete until clients can consume an independently ordered
coverage update. The following fallback rules also apply in isolated rehearsals.

| Owner and projection | Source and stable identity | Refresh and completion | Display and recovery |
| --- | --- | --- | --- |
| Queue maintainer, current queue | Validated watcher sample, journal and member evidence. Queue key `queue`, case and family keys by name. | Recheck on watcher change, journal advance and full audit. Require complete queue, case and family coverage for counts and emptiness. | Show the observation time. Suppress disputed history and unsupported totals. Stale current claims expire after the existing 15-minute pause window even offline. Test unavailable, partial, empty and recovered through `tests/e2e/coverage.spec.ts`. |
| Factory publisher, brief | Explicit case name and path at a confirmed checkpoint. | Recheck a changed case reference and the next confirmed revision covering its path. | A missing or rebound document keeps the case without a link. Check both orders of a shared path in `packages/adapters/in-the-loop/test/verdicts.test.ts`. |
| Metrics renderer, usage | Coherent session ID, log hash and policy bound to metrics. Daily totals by date, model and effort. | Recompute on confirmed metrics publication or audit, replacing old contributions. Session and usage coverage must agree. | Show measured sessions and the eligible count when known. Hide incomplete trend charts and distinguish zero from missing metrics in `packages/client/test/coverage.test.ts`. |
| Editorial owner, copy | Factory copy slots keyed by page and slot. The versioned inventory is `src/copy-policy.json`. | Recheck on text, origin, policy or referenced evidence change. Production compilation requires every essential slot and validates JSON, references and drafts. | Optional issue commentary can be omitted. The next valid generation can recover. See `test/editorial.test.ts`. |

Trace links are resolved on demand. A live withdrawal takes precedence over the data
of any earlier generation, even on rollback. The route test in
`apps/site/test/trace-refresh.test.ts` reuses the handler across a changed decision.
