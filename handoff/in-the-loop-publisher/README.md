# in-the-loop publisher (handoff draft)

This is a **draft for in-the-loop to adopt**. It is not wired into anything here: nothing in the
viewer imports it, runs it, or depends on it. It lives in the viewer repository only until in-the-loop
takes it (STRATEGY.md §4.5: "in-the-loop holds only its publisher").

It writes the stream the viewer reads to a **local outbox** and does nothing else: no network, no
credentials, no dependencies beyond Node 24. The viewer's collector ships the outbox.

## Where it goes

Suggested home: `llm-dlc/tools/publish-stream/` in in-the-loop, copied as is. It reads the repository
it runs in (git objects at a revision, plus `queue.json`, `landings.jsonl` and the running sessions'
transcripts on disk).

## Modes

```sh
node publish.ts snapshot [--outbox ~/.local/share/in-the-loop/outbox] [--rev HEAD]   # every element
node publish.ts change   [--outbox …] [--rev HEAD]                                    # what changed since the last run
node publish.ts live     [--outbox …] [--every 10]                                    # live state and log events
```

- **snapshot**: every element as a full-state upsert, plus tombstones for keys that went away since
  the last run. The first run, and an occasional fresh start to keep the stream bounded.
- **change**: only elements whose data differs from the last run (`state.json` keeps a hash per
  key), plus tombstones. Run it after each commit (a post-commit hook, or the dispatcher's landing step).
- **live**: the queue's live state and the running sessions' log tails, every few seconds. The live
  state's `asOf` moves every tick, which is the heartbeat the viewer's stale rules watch.

## The outbox

```
<outbox>/segments/<lane>/<type>/<from>-<to>.ndjson   immutable; written to .tmp, then renamed
<outbox>/schema/                                     the stream schema, shipped with the data
<outbox>/manifest.json                               every segment, high-water marks, per-element hashes
<outbox>/state.json                                  the publisher's memory: last hash per key
```

Every line is one envelope: `{v, stream, seq, type, key, at, source: {sha}, data}` or, for a key
that went away, `{…, deleted: true}`. Sequence numbers continue across runs, per lane. Segments hold at
most 2,000 events and about 512 KB, as snapshot 0 does.

## Acceptance test (STRATEGY.md §4.6)

Its snapshot mode must reproduce snapshot 0 at the same SHA. Checked when this draft was written:

```sh
cd ~/code/in-the-loop
node …/publish.ts snapshot --outbox /tmp/outbox --rev 4e07bdb48ec36416bc41059f9f892f837b4b41a0
# manifest.recordsSha256 equal to raw/in-the-loop/manifest.json in the viewer (or only `brief` differs: see below)
```

`recordsSha256` covers the elements read from git (and the stand-in page copy). Elements read from
disk (queue, families, cases, landings, live state, log events) depend on the moment they are read.
Briefs are read from git but carry their cases' status from `queue.json`, so a change run at the same
SHA can still write a few brief events when the queue has moved.

Once in-the-loop runs this, freeze snapshot 0 as the viewer's first fixture and delete the viewer's
`tools/ad-hoc-pull/`.

## What in-the-loop still owns

- **Page copy**: write `llm-dlc/site/copy.json` (`{"copy": [{page, slot, format, text}]}`). Until it
  exists the publisher uses `src/stand-in-copy.json`, the copy extracted from the designs, so snapshot 0
  stays reproducible. Every `[bracketed placeholder]` in it must be written before a release: the
  viewer's release compile fails while any remains.
- **Redaction**: home paths become `~` and key-shaped strings are redacted (`src/vendor/scan.ts`). The
  traces' own `redaction_policy` should be applied here too before anything is written.
- **Schema changes**: additive within a version; a breaking change is a new version. `schema/` is a
  copy of the viewer's `packages/contract/schemas/streams/in-the-loop/v1/`; keep them in step.

## Provenance

`src/extract/*.ts` is the viewer's one-off pull (`tools/ad-hoc-pull/`) with imports made local;
`src/vendor/` holds copies of the contract pieces it needs (raw element types, the envelope helpers,
the secret scanner). Known limits of this draft: live mode re-reads every input each tick (a few
seconds); transcripts are tailed by re-reading the newest file rather than by offset.
