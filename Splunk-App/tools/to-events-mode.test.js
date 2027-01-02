// Offline contract tests for the emitted SPL. These do not run Splunk.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const source = 'dashboards/spark-dashboard.json';
const twin = 'dashboards/spark-dashboard-events.json';
const custom = 'dashboards/spark-dashboard-metrics.generated.json';
const views = 'app/spark_dashboard/default/data/ui/views';
const generator = 'tools/to-events-mode.js';

// Exercise the real CLI without writing over the checked-in definitions.
function generate(env = {}, modifySource) {
  const dir = fs.mkdtempSync(path.join(__dirname, '.dashboard-test-'));
  try {
    for (const file of [source, generator]) {
      const dest = path.join(dir, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(root, file), dest);
    }
    if (modifySource) {
      const file = path.join(dir, source);
      const def = JSON.parse(fs.readFileSync(file, 'utf8'));
      modifySource(def.dataSources);
      fs.writeFileSync(file, JSON.stringify(def));
    }
    execFileSync(process.execPath, [generator], { cwd: dir, env, stdio: 'pipe' });
    const files = [source, twin, `${views}/spark_dashboard.xml`, `${views}/spark_dashboard_events.xml`];
    if (fs.existsSync(path.join(dir, custom))) files.push(custom);
    return Object.fromEntries(files.map(file => [file, fs.readFileSync(path.join(dir, file), 'utf8')]));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const built = generate();
const query = (file, id) => JSON.parse(built[file]).dataSources[`ds_${id}`].options.query;

test('counter maxima precede reset detection for each series and second in both modes', () => {
  const metrics = query(source, 'eRZ5qtxj');
  const events = query(twin, 'eRZ5qtxj');
  assert.match(metrics, /max\(_value\) AS total_generation_tokens .*metric_name=total_generation_tokens .*BY host inference_engine model span=1s/);
  assert.match(events, /bin _time span=1s \| stats max\(total_generation_tokens\) AS total_generation_tokens BY _time host inference_engine model/);
  for (const q of [metrics, events]) {
    assert.ok(q.includes('| where isnum(total_generation_tokens) AND total_generation_tokens>=0 | sort'));
  }
  const tail = q => q.slice(q.indexOf('| sort'));
  assert.equal(tail(events), tail(metrics));
  assert.match(tail(events), /^\| sort 0 host inference_engine model _time \| streamstats window=1 current=f last\(total_generation_tokens\) AS prior BY host inference_engine model \| eval added=if\(isnull\(prior\) OR total_generation_tokens<prior,total_generation_tokens,total_generation_tokens-prior\) \| stats sum\(added\) AS observed_tokens$/);

  // Independent examples of the selected max/reset policy, not an SPL interpreter.
  function total(rows) {
    const buckets = new Map();
    for (const [second, n] of rows) buckets.set(second, Math.max(n, buckets.get(second) ?? 0));
    let sum = 0, prior = 0;
    for (const [, n] of [...buckets].sort(([a], [b]) => a - b)) {
      sum += n >= prior ? n - prior : n;
      prior = n;
    }
    return sum;
  }
  for (const tied of [[100, 110], [110, 100], [110, 110, 100]]) {
    assert.equal(total([[2, 120], ...tied.map(n => [1, n])]), 120);
  }
  assert.equal(total([100, 150, 150, 3, 8].map((n, t) => [t, n])), 158);
  assert.equal(total([[1, 100], [2, 150], [2, 3], [3, 8]]), 158);
});

test('latest engine counts must belong to the newest bucket, including real zero', () => {
  const instant = ['active', 'queued', 'swapped'];
  const counters = ['prompt_total', 'decode_total', 'total', 'preempt', 'prefix_q', 'accepted', 'draft'];
  for (const file of [source, twin]) {
    const q = query(file, 'sv_engine');
    assert.ok(q.includes('latest(_time) AS last_seen'));
    for (const f of [...instant, ...counters]) {
      assert.ok(q.includes(`latest(${f}) AS ${f}, latest_time(${f}) AS ${f}_seen`), `${f}: missing observation time`);
      const guard = instant.includes(f) ? `case(stale=1, 0, ${f}_seen=last_seen, ${f})` : `if(${f}_seen=last_seen, ${f}, null())`;
      assert.ok(q.includes(`${f}=${guard}`), `${f}: missing bucket check`);
      assert.ok(q.split('| fields - ')[1].split(', ').includes(`${f}_seen`));

      // Replay the field selected by latest_time on ascending fresh buckets.
      const timeField = [...q.matchAll(/latest_time\((\w+)\) AS (\w+)/g)]
        .find(([, , name]) => name === `${f}_seen`)[1];
      const rows = [{ _time: 5, [f]: 7 }, { _time: 10 }];
      const read = () => {
        const last = rows.filter(row => row[timeField] != null).at(-1);
        return last?._time === rows.at(-1)._time ? last[f] : null;
      };
      assert.equal(read(), null);
      rows.push({ _time: 15, [f]: 0 });
      assert.equal(read(), 0);
    }
  }
});

test('All selects named and unresolved engines but not host-only rows; a specific model is literal', () => {
  const guard = '| where $model|s$="*" OR model=$model|s$';
  for (const id of ['base_engine', 'sv_feed', 'eRZ5qtxj']) {
    for (const file of [source, twin]) {
      const q = query(file, id);
      const before = q.split(guard)[0];
      assert.ok(before.includes('inference_engine=$engine|s$'), `${id} requires engine dimension`);
      assert.doesNotMatch(before, /\bmodel=(?:\$|\*)/);
      assert.ok(q.includes(guard), `${id} needs exact escaped post-filter`);
      if (file === source) {
        assert.match(before, /mstats fillnull_value="__spark_missing__" .* BY (?:host inference_engine )?model\b/);
      } else if (id === 'eRZ5qtxj') {
        assert.ok(q.includes('eval host=coalesce(host,"__spark_missing__"), model=coalesce(model,"__spark_missing__") | bin'));
      }
    }
  }
  const feed = query(source, 'sv_feed');
  assert.match(feed, /count\(cpu.utilization_pct\).*earliest=-3m.*\| stats sum\(c\) AS c \| eval status=if\(coalesce\(c,0\)>0,"live","down"\)/);
  const samples = [{ inference_engine: 'vllm', model: 'alpha*' }, { inference_engine: 'vllm' }, {},
    { inference_engine: 'other', model: 'alpha2' }];
  const selected = (engine, model) => samples.filter(row => row.inference_engine &&
    (engine === '*' || engine === row.inference_engine) && (model === '*' || row.model === model));
  assert.deepEqual(selected('*', '*'), [samples[0], samples[1], samples[3]]);
  assert.deepEqual(selected('vllm', '*'), [samples[0], samples[1]]);
  assert.deepEqual(selected('*', 'alpha*'), [samples[0]]);
  assert.deepEqual(selected('vllm', 'alpha2'), []);
});

test('dropdowns enumerate engine samples natively and scope named models to the selected engine', () => {
  for (const [id, field] of [['input_engines', 'inference_engine'], ['input_models', 'model']]) {
    const metrics = query(source, id);
    const events = query(twin, id);
    assert.match(metrics, /^\| mstats count\(cpu\.utilization_pct\) AS c WHERE index=\S+ AND inference_engine=/);
    assert.match(events, /^\| search index=\S+ sourcetype=spark_dashboard /);
    for (const q of [metrics, events]) {
      assert.ok(q.includes('earliest=-7d'));
      assert.ok(q.includes(`by ${field} | fields ${field} | sort ${field}`));
      if (field === 'model') assert.ok(q.includes('inference_engine=$engine|s$'));
      assert.doesNotMatch(q, /fillnull_value|\$(?:engine|model)\$/);
    }
  }
});

test('heartbeat freshness uses actual seconds and distinguishes an empty hour', () => {
  const metrics = query(source, 'sv_hec');
  const events = query(twin, 'sv_hec');
  const span = Number(metrics.match(/span=(\d+)s/)[1]);
  const bucket = t => Math.floor(t / span) * span;
  const now = 1259;
  for (const age of [179, 180, 181]) assert.equal(now - bucket(now - age) > 180, age > 180);
  assert.match(metrics, /count\(spark_dashboard\.connectivity\.test\) AS c .*earliest=-1h span=1s \| where c>0/);
  assert.match(events, /spark_dashboard_connectivity_test=\* earliest=-1h/);
  for (const q of [metrics, events]) {
    assert.ok(q.endsWith('| stats latest(_time) AS last_seen | eval status=if(isnull(last_seen),"unconfigured",if(now()-last_seen>180,"down","live"))'));
  }
});

function assertIndexes(def, sampleIndex, eventIndex) {
  for (const [id, ds] of Object.entries(def.dataSources)) {
    if (ds.type !== 'ds.search') continue;
    const indexes = [...ds.options.query.matchAll(/\bindex=(\S+)/g)].map(m => m[1]);
    assert.deepEqual(indexes, [id === 'ds_events' ? eventIndex : sampleIndex], id);
  }
}

test('checked-in definitions use the exporter defaults and reproduce both packaged views', () => {
  assertIndexes(JSON.parse(built[source]), 'metrics', 'main');
  assertIndexes(JSON.parse(built[twin]), 'main', 'main');
  for (const [file, bytes] of Object.entries(built)) {
    assert.equal(bytes, fs.readFileSync(path.join(root, file), 'utf8'), `${file} needs regeneration`);
  }
  assertViews(built, source);
  const metrics = JSON.parse(built[source]);
  const events = JSON.parse(built[twin]);
  for (const key of ['layout', 'inputs', 'visualizations']) assert.deepEqual(events[key], metrics[key]);
  for (const [id, ds] of Object.entries(metrics.dataSources)) {
    if (ds.type === 'ds.chain') assert.deepEqual(events.dataSources[id], ds);
    assert.doesNotMatch(ds.options.query + events.dataSources[id].options.query, /\$(?:engine|model)\$/);
  }
});

function assertViews(files, metricsFile) {
  for (const [name, file] of [['spark_dashboard', metricsFile], ['spark_dashboard_events', twin]]) {
    const xml = files[`${views}/${name}.xml`];
    const json = xml.match(/<definition><!\[CDATA\[(.*?)\]\]><\/definition>/s)[1];
    assert.ok(!json.includes(']]>'));
    assert.deepEqual(JSON.parse(json), JSON.parse(files[file]));
  }
}

test('custom indices include the GPU table in both modes without changing the canonical source', () => {
  for (const env of [{ EVENTS_INDEX: 'ai-perf-events', METRICS_INDEX: 'ai-perf' },
    { EVENTS_INDEX: 'main-secondary' }, { METRICS_INDEX: 'metrics_2' }, { EVENTS_INDEX: 'mstats' }]) {
    const files = generate(env);
    const e = env.EVENTS_INDEX ?? 'main';
    assert.equal(files[source], built[source]);
    assertIndexes(JSON.parse(files[twin]), e, e);
    assert.ok(files[custom], 'missing configured Metrics definition');
    assertIndexes(JSON.parse(files[custom]), env.METRICS_INDEX ?? 'metrics', e);
    assertViews(files, custom);
  }
});

test('index overrides must be single index names, never search text', () => {
  for (const key of ['METRICS_INDEX', 'EVENTS_INDEX']) {
    for (const value of ['', '*', 'main | stats count', 'main\n', '$index$']) {
      assert.throws(() => generate({ [key]: value }), new RegExp(`Invalid ${key}`));
    }
  }
});

test('Metrics recombines each sparse field by its own sample count; Events keeps per-row fallback', () => {
  const base = query(source, 'base_engine');
  const events = query(twin, 'base_engine');
  const pairs = [...base.matchAll(/sum\((\w+)\) AS s_(\w+)/g)];
  assert.equal(pairs.length, 26);
  assert.ok(base.includes('count(cpu.utilization_pct) AS engine_samples'));
  assert.ok(base.includes('sum(n_*) AS n_* BY _time'));
  for (const [, metric, alias] of pairs) {
    assert.ok(base.includes(`count(${metric}) AS n_${alias}`));
    assert.ok(base.includes(`sum(s_${alias}) AS ${alias}`));
    assert.ok(base.includes(`${alias}=if(n_${alias}>0,${alias}/n_${alias},null())`));
    if (!metric.startsWith('window_') && !alias.endsWith('_live')) {
      assert.ok(events.includes(`avg(${metric}) AS ${alias}`));
    }
  }
  for (const [name, metric] of [['decode', 'tokens_per_sec'], ['prompt', 'prompt_tokens_per_sec']]) {
    assert.ok(base.includes(`${name}_live=coalesce(${name}_window,${name}_live)`));
    assert.ok(events.includes(`avg(eval(coalesce(window_${metric},${metric}))) AS ${name}_live`));
  }
  // A mismatched denominator must not silently turn a missing reading into zero.
  assert.throws(() => generate({}, ds => {
    const opts = ds.ds_base_engine.options;
    opts.query = opts.query.replace('count(req_waiting) AS n_queued', 'count(req_running) AS n_queued');
  }), /missing count for queued/);
});

test('a changed heartbeat pipeline must not produce a truncated Events query', () => {
  assert.throws(() => generate({}, ds => {
    const opts = ds.ds_sv_hec.options;
    opts.query = opts.query.replace('latest(_time)', 'max(_time)');
  }), /missing heartbeat pipeline/);
});
