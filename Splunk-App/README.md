# spark-dashboard → Splunk App

Rebuild of the spark-dashboard web UI as a **Splunk Dashboard Studio 3.0**
dashboard ("Spark Dashboard") with the **Absolute — full layout control**
layout mode, reproducing the original one-screen live monitor as closely as
possible: NVIDIA dark theme (`#08080a` page, `#76B900` accent, `#111115`
cards), engine tiles (PREFILL / DECODE / LATENCY / REQUESTS / CACHE & SPEC
DECODE), six 10-minute trend charts, GPU/CPU/memory/disk/network hardware
cards with gauges, and a one-hour GPU-events table.

`ui-map.md` is the panel-by-panel structural map of the original React UI
(class names, hex values, thresholds, data flow); `ui-screenshot-ds3.png` is
the resulting Splunk dashboard; `ui-screenshot-2026-08-19.png` is the
original web UI for comparison.

## Two dashboards, two exporter modes

The **default view** is labeled **Spark Dashboard** and uses plain events.
**Spark Dashboard (Metrics)** uses the metrics index. The **exporter default**
when `export.hec.metrics_mode` is omitted is **Metrics**. Open the view that
matches the configured mode. The packaged searches use the exporter defaults
in `src/hec.rs`:

| `metrics_mode` | Sample format | Index setting | Default | Generator override |
|---|---|---|---|---|
| `metrics` | Multi-metric, `mstats` | `export.hec.index` | `metrics` | `METRICS_INDEX` |
| `events` | Plain JSON, `stats` | `export.hec.events_index` | `main` | `EVENTS_INDEX` |

GPU events use the conventional events index in **both** views. Existing
installations using `ai-perf` and `ai-perf-events` can keep those indexes.
From `Splunk-App/`, run the appropriate command **before packaging**:

```bash
node tools/to-events-mode.js  # defaults
# Or match a site-specific exporter (either override can be used alone):
METRICS_INDEX=ai-perf EVENTS_INDEX=ai-perf-events node tools/to-events-mode.js
```

Use one literal index name per override (letters, digits, underscores and
non-leading hyphens). This changes searches, not the exporter or index setup.
The generator never rewrites `dashboards/spark-dashboard.json`, the canonical
Metrics definition. It generates `dashboards/spark-dashboard-events.json` and
both XML views in `app/spark_dashboard/default/data/ui/views/`. With overrides,
use `dashboards/spark-dashboard-metrics.generated.json` for the corresponding
Metrics JSON. A default run refreshes this extra file if present. Keep site
outputs local; a package archive must be rebuilt separately.

Run `node --test tools/to-events-mode.test.js` on the **default** tree. The
offline suite runs the generator in isolated directories, checks the packaged
JSON/XML, custom indexes and emitted SPL, and exercises arithmetic examples.
It does not execute SPL. On a populated instance verify both dropdowns,
missing and zero readings, the 180-second heartbeat boundary and the retained
counter estimate before deploying.

The Events generator rewrites the seven `mstats` sources, retaining the 16
chains, 84 visualizations and layout. The flattened field names follow
`src/hec.rs::event_field_name`. Unknown `mstats` sources fail generation.

Before rewriting anything it asserts that every field named in a chain's leading
`| fields` list is an `AS` alias its base actually emits. That guard exists
because four chains (`ds_ch_mem`, `ds_ch_disk`, `ds_ch_gpu_mem`, `ds_ch_cache`)
had been carrying the pre-`optimize-data-sources.js` names — `used`/`avail`,
`r`/`w`, `mem`, `prefix` instead of `mem_used`/`mem_avail`, `disk_r`/`disk_w`,
`gpu_mem_used`, `prefix_hit` — and those four panels had been rendering empty in
**both** dashboards since the 2026-08-22 perf rewrite. Fixed 2026-10-30; re-run
the tool after editing any chain.

## Contents

```
Splunk-App/
├── app/spark_dashboard/          # the installable Splunk app (standard local-app layout)
│   ├── app.conf
│   ├── default/data/ui/nav/default.xml
│   ├── default/data/ui/views/spark_dashboard.xml   # the dashboard (definition JSON in CDATA)
│   └── default/data/ui/views/spark_dashboard_events.xml  # plain-events twin (stats, not mstats)
├── dashboards/spark-dashboard.json                 # same definition, canonical JSON (source of truth — kept OUTSIDE the app; a non-standard folder inside the app would not bootstrap)
├── dashboards/spark-dashboard-events.json          # plain-events twin, generated — do not hand-edit
├── spark_dashboard.tgz           # app package for Settings → Manage Apps → Install from file
├── tools/
│   ├── generate-dashboard.js     # PRE-optimization scaffold (27 sources, 1560×1000); refuses to clobber the canonical JSON unless FORCE=1
│   ├── optimize-data-sources.js  # one-shot: rewrites the data layer into base+chain (run on the baseline JSON)
│   ├── to-events-mode.js         # generate both installable views and Events twin
│   ├── to-events-mode.test.js    # offline Node generator and query regression tests
│   ├── apply-dashboard.js        # re-apply the JSON to a live instance via the web UI (Playwright; VIEW_NAME/DISPLAY_NAME/FORCE_EXISTS env)
│   ├── render-check.js           # headless render check: no-results scan + pill values + screenshot
│   ├── verify-dashboard.js       # headless render check: error scan + screenshot
│   ├── dump-dashboard-text.js    # headless render check: dump visible canvas text
│   └── promote.sh                # copy the optimized definition to production (UI save + app tree + tgz + admin copy)
├── perf/
│   ├── REPORT.md                 # SPL/DS3 performance tuning report (2026-08-22)
│   ├── test-results.md           # per-iteration perf numbers
│   ├── measure.js                # synthetic per-query harness (mgmt job stats)
│   ├── live-capture.js           # live job-list polling during a render (short TTL work-around)
│   ├── capture-jobs.js           # after-the-fact job list snapshot (only works <2 min after)
│   ├── queries-baseline.json     # the 27 original queries
│   ├── queries-optimized.json    # 2 bases + 16 chain emulations + 3 standalones
│   ├── spark-dashboard.baseline.json  # pre-optimization snapshot (rollback)
│   └── results/                  # per-run JSON artifacts
├── ui-map.md                     # original UI structural map
├── ui-screenshot-2026-08-19.png  # original web UI
└── ui-screenshot-ds3.png         # Splunk Dashboard Studio rebuild
```

## Data requirements

The live HEC exporter (`src/hec.rs` in the main project) must be running.
Events samples have `sourcetype=spark_dashboard`. Metrics samples use
`event:"metric"` and `metric_name:*` fields. GPU events have
`sourcetype=spark_dashboard_gpu_event`.

### Engine and model selection

Both dropdowns default to **All** (`*`). Over the last seven days, Events
uses `stats count by` and Metrics uses `mstats count(cpu.utilization_pct)`
by engine or model. The exporter includes CPU utilization on every engine
sample, even during warmup. The model list shows resolved names for the
selected engine. Engine panels require `inference_engine`, excluding host-only
samples and connectivity checks. **All models includes unresolved samples**;
a named selection compares the model literally using Studio's `|s` quoted
token, not a wildcard search. Hardware remains independent of both inputs.

Metrics groups by model with `fillnull_value` before applying that selection;
Events can filter individual rows. The reserved grouping value `__spark_missing__`
represents an absent model or host in the relevant series key. Do not use it
as an actual host or model name. No collector change or reindex is needed.

### Reading throughput and counters

PREFILL and DECODE use `window_prompt_tokens_per_sec` and `window_tokens_per_sec`.
These rates cover the time between engine samples at successive exports, not
just the last poll. A 96-token burst in a five-second window reads 19.2 tok/s,
not the model's active decoding speed. Zero is a valid reading.

If a window rate is missing, Events falls back to the original poll rate per
sample, before averaging. Metrics uses the poll average only when the bucket
has no window rate. In a mixed-version Metrics selection, window readings
therefore take priority over legacy readings. Both modes work with older
collectors without reindexing.

A missing LIVE rate or count in the newest five-second engine bucket stays
blank rather than carrying an older reading forward. A measured zero remains
zero. After two minutes without data the stale guard zeros instantaneous tiles,
not lifetime totals. Buckets average selected samples, not engines or models:
Metrics recombines sums and counts separately for each field, so sparse fields
do not inherit another field's denominator. Latency and AVG tiles retain their
ten-minute averages.

**Generated tokens** estimates the total across retained runs. Every five
minutes it reads retained samples for the selected engines and models. For
each host/engine/model, it counts the first counter once, adds increases and
uses the new reading after a decrease. For example, 100 → 150 → 150 → 3 → 8
contributes 158, not 150 or 411. Both modes first take one maximum per
host/engine/model per second. Duplicates and ties are order-independent:
100 and 110 in the same second followed by 120 contribute 120 in either order.
A real reset within a second cannot be ordered and may be missed.

This is not a billing total. The first reading can include earlier work, old
runs can age out, and missed resets or partial scrapes can skew the estimate.
If a model name arrives after its first samples, the newly named series starts
with its full counter. All models can therefore count early work twice.
Avoid duplicate collectors and test hosts in the same index: different hosts
are summed, and processes sharing the same series cannot be distinguished.

Metrics used:

| Group | Metrics |
|---|---|
| GPU `i` | `gpu{i}.utilization_pct`, `gpu{i}.temperature_celsius`, `gpu{i}.power_watts`, `gpu{i}.memory_used_bytes`, `gpu{i}.memory_total_bytes` |
| System | `cpu.utilization_pct`, `memory.used_bytes`, `memory.available_bytes`, `memory.swap_total_bytes`, `memory.swap_used_bytes`, `memory.pressure_some_avg10_percent`, `disk.read_bytes_per_sec`, `disk.write_bytes_per_sec`, `network.rx_bytes_per_sec`, `network.tx_bytes_per_sec` |
| Engine (any detected engine: vllm, sglang, ollama, llamacpp, strata, infernix, basalt) | `inference_engine`/`model` identity fields, bare names: `{window_prompt_tokens_per_sec, window_tokens_per_sec, prompt_tokens_per_sec, avg_prompt_tokens_per_sec, per_request_prompt_tps, total_prompt_tokens, tokens_per_sec, avg_tokens_per_sec, per_request_tps, total_generation_tokens, ttft_ms, e2e_latency_ms, queue_time_ms, inter_token_latency_ms, avg_batch_size, req_running, req_waiting, total_requests, swapped_requests, preemptions_total, kv_cache_percent, prefix_cache_hit_rate, prefix_cache_queries_total, spec_decode_acceptance_rate, spec_decode_accepted_tokens_total, spec_decode_draft_tokens_total}`, plus the `model` field (the served model; the launch alias when the operator set one). The inter-token tile reads `inter_token_latency_ms`, **not** `tpot_ms` — only vLLM's adapter ever fills `tpot_ms`, while every engine fills `inter_token_latency_ms` |
| Liveness | Feed: selected engine samples over 3 m, even during warmup. Events counts matching rows; Metrics counts `cpu.utilization_pct`, included on every engine sample, with the same engine/model filters. HEC: latest connectivity heartbeat in the last hour (Metrics uses one-second buckets). Live through 180 s, down at 181 s, unconfigured if none. |

Host swap and pressure are independent of engine `swapped_requests`. In Events
mode, `memory_swap_used_bytes` and `memory_swap_total_bytes` are byte counts;
a host with swap disabled reports zero for both. `memory_pressure_some_avg10_percent`
is Linux memory PSI `some avg10`: the percentage of time at least one task was
stalled for memory over the kernel's 10-second moving average. It is already a
percentage (0.04 means 0.04%). Unavailable readings are omitted, not zero-filled.
These fields are available to custom searches in either mode.

## Install

Standard local-app layout: `app.conf` at the app root, views bundled in the
app's **default** context (`default/data/ui/views/`).

1. Copy the app into place (or upload `Splunk-App/spark_dashboard.tgz` via
   Settings → Manage Apps → Install app from file — required on
   supervisor-managed / node-arch builds, where apps dropped into
   `$SPLUNK/etc/apps/` do not self-register even after a restart):

   ```sh
   cp -r Splunk-App/app/spark_dashboard $SPLUNK/etc/apps/
   ```

2. Reload so splunkd registers the app + its view:

   ```sh
   $SPLUNK/bin/splunk restart   # conf reload is not sufficient on this 10.4 node-arch build
   ```

3. Open the app in the web UI: **spark_dashboard** app in the app switcher →
   **Spark Dashboard** (default view). Direct URL:
   `/en-US/app/spark_dashboard/spark_dashboard_events`. The Metrics view is
   `/en-US/app/spark_dashboard/spark_dashboard`.

> On this host the dashboard was also saved in the `claude` user context
> (`/opt/splunk/etc/users/claude/search/local/data/ui/views/spark_dashboard.xml`)
> via the web UI, which is the copy that renders today:
> `/en-US/app/search/spark_dashboard`.

## Definition

- 84 visualizations: 35 single-value, 3 radial gauges, 14 line charts,
  16 markdown labels, 15 rectangles, 1 table.
- **24 data sources in the base+chain layout** (perf-tuned 2026-08-22, see
  `perf/REPORT.md`): 2 `ds.search` bases — `ds_base_engine` (24 engine readings, filtered by the dropdowns) and `ds_base_hw` (12 hardware columns). Both refresh every
  5 s over 10 m, with 5 s engine buckets and 10 s hardware buckets. They feed
  **16 `ds.chain` sources** (`options.extend` → a base; 14 chart chains
  `| fields _time, <cols>` + the chart's original eval/fields tail, 2 single-value
  chains). There are also 2 dropdown sources (`ds_input_engines`,
  `ds_input_models`) and 4 standalone searches (events, feed, HEC and generated
  tokens). Chains inherit the base refresh and add no search jobs.
- Layout: absolute, 2500×1400 canvas, `backgroundColor #08080a` (the user's
  2026-08-22 cosmetic revision; `perf/spark-dashboard.baseline.json` holds the
  pre-perf-tuning copy).
- Global time input defaults to **Last 15 minutes** — a superset of the
  per-panel rolling windows (10 m bases for single-values and charts) embedded
  in each base query.
- Two `input.dropdown` inputs (`input_engine` → token `engine`, `input_model`
  → token `model`) sit in `layout.globalInputs`; both default to *All* (`*`,
  a static entry). Studio quotes both dropdown tokens with `|s`.

### Query patterns

```spl
# One example field from the Metrics engine base, before any window fallback
| mstats fillnull_value="__spark_missing__" sum(req_running) AS s_active, count(req_running) AS n_active, count(cpu.utilization_pct) AS engine_samples WHERE index=metrics AND inference_engine=$engine|s$ earliest=-10m BY model span=5s
| where $model|s$="*" OR model=$model|s$
| stats sum(s_active) AS active, sum(n_active) AS n_active BY _time
| eval active=if(n_active>0,active/n_active,null()), ref_time=now()

# CHAIN (ds.chain, options.extend = the base; NO refresh of its own)
| fields _time, prompt_live, prompt_avg, prompt_perreq

# single-value chain (one row, 10 m averages; round() decimals must be an INTEGER)
# + stale-feed gate: base appends | eval ref_time=now(); the chain zeroes
# instantaneous fields when data is >120 s old (counters keep last value)
| stats avg(util) AS util, ..., latest(_time) AS last_seen, max(ref_time) AS ref_time
| eval mem_used_gb=round(mem_used/1073741824,1), ...
       stale=if(isnull(last_seen) OR ref_time-last_seen>120, 1, 0), util=if(stale=1, 0, util), ...
| fields - last_seen, stale, ref_time

# events console (standalone, other index)
| search index=main sourcetype=spark_dashboard_gpu_event earliest=-1h | head 15 | appendpipe [ stats count | where count=0 | eval detail="No GPU events reported in the last hour. Only NVIDIA (NVML) reports throttle events." ] | table _time host gpu_index event_type detail
```

Gotchas that were hit and fixed (do not regress):

1. **mstats names the metric directly** — `avg(gpu0.utilization_pct)`, not
   `avg(metric_name:...)` and not `avg(value)`.
2. **The time window goes in the `where` search string**
   (`where index=metrics earliest=-5m`). Inline `earliest=` in the mstats
   option slot fails with `Option 'earliest=-5m' is invalid`.
3. **Single-value field selection**: a literal `majorValueField` does not
   override the default first-numeric-field pick. Use the dynamic form (same
   as the shipped example dashboards):
   `majorValue: "> primary | seriesByName('field') | lastPoint()"`.
4. **`round(field, 0.01)` returns null** (2nd arg is integer decimals) →
   charts render NaN.
5. **Panel titles**: the current base uses parentheses in titles (e.g.
   `Prefill Throughput (tok/s)`) and they render fine in DS3 — earlier UI
   surfaces rejected them, so if a surface errors on `(`, switch to `·`.
   Field/column names may always keep parentheses.
6. **View changes must go through the web UI save path** (source editor →
   Apply → Save, i.e. `tools/apply-dashboard.js`) — on this 10.4 node-arch
   build the file watcher does not pick up directly-written view files, so
   the served definition stays stale until a conf reload/restart.
7. **DS3 10.4 chaining is `type: "ds.chain"` + `options.extend`** — there is no
   `inputSet`/`inputMapping`; chains must not set `refresh`/`queryParameters`;
   max 10 chains per base, 2 levels. Full mechanics: `perf/REPORT.md` +
   `~/.pi/agent/skills/splunk-viz/references/dashboard-studio-3-dashboards.md`.
8. **Freshness gotchas**: fields cannot be assigned boolean results (`stale=true`
   fails — use 0/1); `if()` needs expression conditions (`if(stale=1, 0, x)`, not
   `if(stale, ...)`); `mstats` rejects `_time` aggregations (use `latest(_time)`
   in the following `stats`); and `now()` in an in-process chain is NOT the base
   fetch time — carry `ref_time=now()` from the base (see `perf/REPORT.md`).

## Performance

SPL/DS3 tuning run of 2026-08-22 (base search + chained searches):
`perf/REPORT.md` (findings + DS3 mechanics) and `perf/test-results.md`
(per-iteration numbers, live A/B capture: 27 → 5 jobs per 5 s refresh cycle).
Tools: `perf/measure.js` (synthetic), `perf/live-capture.js` (live job polling —
required, because job listings expire in <2 min on this build),
`tools/promote.sh` (ship a tested definition to production).

## Maintenance

```sh
# source of truth is the on-disk Splunk-App/dashboards/spark-dashboard.json
# (user layout + optimized base+chain data layer). The generator is the
# pre-optimization scaffold and refuses to overwrite it without FORCE=1.
node Splunk-App/tools/generate-dashboard.js

# one-shot perf tuning: rewrite the data layer into base+chain (restore
# perf/spark-dashboard.baseline.json first if the JSON is already optimized)
node Splunk-App/tools/optimize-data-sources.js

# re-apply the JSON to the live instance (VIEW_NAME + DISPLAY_NAME env for other
# views, FORCE_EXISTS=1 to skip the hub check, DEF_PATH for the events twin)
SPLUNK_PASSWORD='…' node Splunk-App/tools/apply-dashboard.js

# ship a tested definition to production (UI save + app tree + tgz + admin copy)
bash Splunk-App/tools/promote.sh

# the four headless tools (apply-dashboard, render-check, verify-dashboard,
# dump-dashboard-text) log in as SPLUNK_USER (default claude) and now take the
# password from SPLUNK_PASSWORD — it used to be hardcoded in each of them, which
# is why they refuse to start without it.

# render checks
node Splunk-App/tools/render-check.js [view=spark_dashboard] [waitMs=45000]  # no-results + pills + screenshot
node Splunk-App/tools/verify-dashboard.js        # screenshots → tools/out/
node Splunk-App/tools/dump-dashboard-text.js     # canvas text → tools/out/view-text.txt

# perf
node Splunk-App/perf/measure.js <queries.json> <label>
node Splunk-App/perf/live-capture.js <label> [seconds=90]   # run while a dashboard renders
```

## Fidelity notes (Splunk vs original)

- 5 s poll instead of 1 s push; per-panel rolling windows (10 m bases)
  instead of the original 300 s chart window at 1 Hz (3× the points).
- LIVE tiles show the latest bucket, not the last individual engine poll.
- Hardware cards: the original renders 4 GPU cards; this instance exports 1
  GPU, so the dashboard shows GPU 0 (the generator is trivially extendable to
  `gpu1`–`gpu3`).
- The GPU-events table lists the latest 15 events in the last hour. The collector
  reports changes in NVIDIA NVML throttle reasons, not routine GPU readings.
  AMD and Intel can show utilization without emitting these events. The empty
  message is a search result, not an indexed event or a hardware health check.
- Dark theme via the view's `theme="dark"` + explicit hex colors matching the
  React theme; the Splunk chrome (header/nav) stays light.
