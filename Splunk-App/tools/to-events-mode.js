#!/usr/bin/env node
/**
 * tools/to-events-mode.js
 *
 * Derives the **plain-events** twin of the canonical dashboard from
 * `dashboards/spark-dashboard.json`. The canonical definition queries a
 * metrics index with `mstats`; that is the right thing for metric events, but
 * an operator who chooses `metrics_mode: "events"` in the Export settings
 * dialog has one plain JSON event per sample in an ordinary index, where
 * `mstats` answers nothing at all.
 *
 * The hardware base uses avg; the engine base groups sums and counts by
 * model to keep unresolved engine samples under All. Events can filter the
 * original rows and average directly. Both modes use their native commands
 * for dropdown discovery, liveness and the retained counter estimate.
 *
 * The alias after `AS` is preserved verbatim, so the 16 `ds.chain` sources
 * (`| fields _time, util`), the 84 visualizations and the whole absolute layout
 * carry over untouched. Field names flatten exactly the way the exporter does
 * (`metric_name:gpu0.utilization_pct` → `gpu0_utilization_pct` — see
 * `src/hec.rs::event_field_name`), which is the contract between the two.
 *
 * Env: METRICS_INDEX (default "metrics"), EVENTS_INDEX (default "main").
 * The GPU table uses EVENTS_INDEX in either mode. Write both XML views and
 * their JSON definitions; when customized, emit a separate Metrics JSON
 * rather than modifying the canonical definition.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'dashboards/spark-dashboard.json');
const OUT = path.join(ROOT, 'dashboards/spark-dashboard-events.json');
const VIEW = path.join(ROOT, 'app/spark_dashboard/default/data/ui/views/spark_dashboard_events.xml');
const METRICS_OUT = path.join(ROOT, 'dashboards/spark-dashboard-metrics.generated.json');
function indexName(key, fallback) {
  const value = process.env[key] ?? fallback;
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(value)) throw new Error(`Invalid ${key}: expected a single index name`);
  return value;
}
const METRICS_INDEX = indexName('METRICS_INDEX', 'metrics');
const EVENTS_INDEX = indexName('EVENTS_INDEX', 'main');
const SOURCETYPE = 'spark_dashboard';

/** `gpu0.utilization_pct` → `gpu0_utilization_pct` (the exporter's flatten). */
const flat = (metric) => metric.replace(/\./g, '_');

// A wildcard search on model would discard samples with no model yet. Require
// an engine, then compare a quoted dropdown value as a literal in eval syntax.
const ENGINE = 'inference_engine=$engine|s$';
const MODEL = '| where $model|s$="*" OR model=$model|s$';

/**
 * A wide `mstats avg(m) AS a, …` aggregate becomes a bucketed `stats` over the
 * flattened names. `by _time` is what keeps the chain sources' `_time` column.
 */
function wideAggregate({ span, earliest, pairs, tail, engine }) {
  const terms = engine ? `${ENGINE} earliest=${earliest} ${MODEL}` : `earliest=${earliest}`;
  const source = `| search index=${EVENTS_INDEX} sourcetype=${SOURCETYPE} ${terms}`;
  // Events have both readings on the same row. Choose the window before
  // averaging so old collectors still contribute in a mixed bucket. Zero
  // is a real reading. The Metrics twin must coalesce after mstats instead.
  const windows = new Set(pairs.map(([metric]) => metric).filter((m) =>
    m === 'window_tokens_per_sec' || m === 'window_prompt_tokens_per_sec'));
  const stats = pairs
    .filter(([metric]) => !windows.has(metric))
    .map(([metric, alias]) => windows.has(`window_${metric}`)
      ? `avg(eval(coalesce(window_${metric},${metric}))) AS ${alias}`
      : `avg(${flat(metric)}) AS ${alias}`)
    .join(', ');
  return `${source} | bin _time span=${span} | stats ${stats} by _time${tail ? ' ' + tail : ''}`;
}

const AVG_PAIRS = /avg\(([^)]+)\)\s+AS\s+(\w+)/g;

// Metrics aggregates by model before filtering, then recombines sums and
// per-field counts. Events can average the matching samples directly.
const SUM_PAIRS = /sum\(([^)]+)\)\s+AS\s+s_(\w+)/g;

function parsePairs(query, engine) {
  const pairs = [];
  for (const [, metric, alias] of query.matchAll(engine ? SUM_PAIRS : AVG_PAIRS)) {
    if (engine && !query.includes(`count(${metric}) AS n_${alias}`)) {
      throw new Error(`ds_base_engine: missing count for ${alias}`);
    }
    pairs.push([metric.trim(), alias]);
  }
  if (!pairs.length) throw new Error('No metrics found in base query');
  return pairs;
}

// GPU events already use the configured events index in both modes.
function rewrite(id, source) {
  const query = source.options.query;
  if (!/(?:^|\|)\s*mstats\b/i.test(query)) return query;

  const span = query.match(/span=(\w+)/)?.[1] ?? '10s';
  const earliest = query.match(/earliest=(-?\w+)/)?.[1] ?? '-10m';

  switch (id) {
    case 'ds_base_engine':
    case 'ds_base_hw':
      return wideAggregate({
        span,
        earliest,
        pairs: parsePairs(query, id === 'ds_base_engine'),
        engine: id === 'ds_base_engine',
        tail: '| eval ref_time=now()',
      });

    case 'ds_input_engines':
      return (
        `| search index=${EVENTS_INDEX} sourcetype=${SOURCETYPE} earliest=-7d` +
        ' | stats count by inference_engine | fields inference_engine | sort inference_engine'
      );

    case 'ds_input_models':
      return (
        `| search index=${EVENTS_INDEX} sourcetype=${SOURCETYPE} ${ENGINE} earliest=-7d` +
        ' | stats count by model | fields model | sort model'
      );

    case 'ds_sv_feed':
      // A selected engine can be reporting during warmup without a decode rate.
      // The filters exclude host-only samples and connectivity heartbeats.
      return (
        `| search index=${EVENTS_INDEX} sourcetype=${SOURCETYPE} ${ENGINE} earliest=-3m ${MODEL}` +
        ' | stats count AS c' +
        ' | eval status=if(c>0,"live","down")'
      );

    case 'ds_sv_hec': {
      const start = query.indexOf(' | stats latest(_time)');
      if (start < 0) throw new Error(`${id}: missing heartbeat pipeline`);
      // The connectivity heartbeat is an event carrying
      // spark_dashboard_connectivity_test in this mode (src/hec.rs).
      return (
        `| search index=${EVENTS_INDEX} sourcetype=${SOURCETYPE} spark_dashboard_connectivity_test=* earliest=-1h` +
        query.slice(start)
      );
    }

    case 'ds_eRZ5qtxj': {
      // Keep the canonical per-series reset logic; only the input differs.
      const tail = query.slice(query.indexOf('\n'));
      if (!tail.startsWith('\n| where ')) throw new Error(`${id}: missing counter pipeline`);
      return (
        `| search index=${EVENTS_INDEX} sourcetype=${SOURCETYPE} ${ENGINE} total_generation_tokens=* ${MODEL}` +
        ' | eval host=coalesce(host,"__spark_missing__"), model=coalesce(model,"__spark_missing__")' +
        ' | bin _time span=1s | stats max(total_generation_tokens) AS total_generation_tokens BY _time host inference_engine model' + tail
      );
    }

    default:
      throw new Error(`${id}: an mstats source this tool does not know — refusing to emit a panel that silently returns nothing`);
  }
}

/**
 * Guard: every field a `ds.chain` selects must be an alias its base actually
 * emits. Four chains here once named the pre-`optimize-data-sources.js` aliases
 * (`used`, `avail`, `r`, `w`, `mem`, `prefix`) and rendered as silently empty
 * panels in both dashboards; this check is what catches that class of breakage.
 */
function assertChainFieldsResolve(def) {
  for (const [id, src] of Object.entries(def.dataSources)) {
    if (src.type !== 'ds.chain') continue;
    const base = def.dataSources[src.options.extend];
    if (!base) throw new Error(`${id}: unknown base "${src.options.extend}"`);
    const aliases = new Set([...base.options.query.matchAll(/AS\s+(\w+)/g)].map((m) => m[1]));
    const wanted = src.options.query.match(/\|\s*fields\s+(?!-)([^|]+)/);
    if (!wanted) continue;
    const fields = wanted[1].split(',').map((s) => s.trim()).filter((s) => s && s !== '_time');
    for (const f of fields) {
      if (!aliases.has(f)) {
        throw new Error(
          `${id}: selects "${f}", which base ${src.options.extend} never emits ` +
          `(it emits: ${[...aliases].join(', ')}) — the panel renders empty`
        );
      }
    }
  }
}

function viewXml(def, name) {
  return `<?xml version="1.0" encoding="utf-8"?>
<dashboard version="2" theme="dark">
  <label>${name}</label>
  <definition><![CDATA[${JSON.stringify(def)}]]></definition>
</dashboard>
`;
}

const metrics = JSON.parse(fs.readFileSync(SRC, 'utf8'));
for (const [id, source] of Object.entries(metrics.dataSources)) {
  if (source.type !== 'ds.search') continue;
  const index = id === 'ds_events' ? EVENTS_INDEX : METRICS_INDEX;
  source.options.query = source.options.query.replace(/\bindex=\S+/, () => `index=${index}`);
}
const dash = JSON.parse(JSON.stringify(metrics));
// shortcut: only the leading "| fields" list of each chain is checked; a chain
// that names fields only inside stats/eval is not validated here.
assertChainFieldsResolve(dash);
let rewritten = 0;
for (const [id, source] of Object.entries(dash.dataSources)) {
  const next = rewrite(id, source);
  if (next !== source.options.query) {
    source.options.query = next;
    rewritten += 1;
  }
}

dash.title = 'Spark Dashboard (Events)';
dash.description =
  'spark-dashboard live monitor over plain JSON events (Export settings → Metric samples → Plain events). ' +
  'Searches with stats, not mstats. The metrics-mode twin is "Spark Dashboard (Metrics)".';

fs.writeFileSync(OUT, JSON.stringify(dash, null, 2) + '\n');
fs.mkdirSync(path.dirname(VIEW), { recursive: true });
fs.writeFileSync(VIEW, viewXml(dash, 'Spark Dashboard')); // nav default
const CANON_VIEW = path.join(ROOT, 'app/spark_dashboard/default/data/ui/views/spark_dashboard.xml');
fs.writeFileSync(CANON_VIEW, viewXml(metrics, 'Spark Dashboard (Metrics)'));
// Never write site settings into the source. Keep an existing generated copy
// in sync when reverting to the defaults, too.
if (METRICS_INDEX !== 'metrics' || EVENTS_INDEX !== 'main' || fs.existsSync(METRICS_OUT)) {
  fs.writeFileSync(METRICS_OUT, JSON.stringify(metrics, null, 2) + '\n');
  console.log(`wrote ${path.relative(ROOT, METRICS_OUT)}`);
}

console.log(`metrics: ${METRICS_INDEX}  events: ${EVENTS_INDEX}  sourcetype: ${SOURCETYPE}`);
console.log(`data sources: ${Object.keys(dash.dataSources).length} (${rewritten} rewritten to stats, ${Object.keys(dash.dataSources).length - rewritten} copied)`);
console.log(`visualizations + layout copied verbatim: ${Object.keys(dash.visualizations).length} viz`);
console.log(`wrote ${path.relative(ROOT, OUT)}`);
console.log(`wrote ${path.relative(ROOT, VIEW)}`);
console.log(`wrote ${path.relative(ROOT, CANON_VIEW)}`);
