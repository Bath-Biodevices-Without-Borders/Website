// Team dashboard: signs in to Supabase, reads rig data and draws charts.
// The only thing this page ever writes is a Start/Stop request into rig_commands
// (section 4). The database only accepts those from hub editors (team leads).
// It must never insert, update or delete any other rows.
import '@fontsource-variable/archivo/wdth.css';
import './styles/base.css';
import './styles/legal.css';
import './styles/dashboard.css';

import { createClient } from '@supabase/supabase-js';
import Chart from 'chart.js/auto';
import { initNav } from './scripts/nav.js';
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from './scripts/supabase-config.js';

document.querySelectorAll('[data-year]').forEach((el) => (el.textContent = new Date().getFullYear()));
initNav();

const db = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);

// ---------- Helpers ----------
const $ = (sel) => document.querySelector(sel);
const statusEl = $('[data-status]');
const setStatus = (msg = '', isError = false) => {
  statusEl.textContent = msg;
  statusEl.classList.toggle('is-error', isError);
};
const fail = (context, error) => {
  console.error(context, error);
  setStatus(`${context}: ${error?.message || error}`, true);
};
// Show any unexpected error on the page rather than failing silently.
// (Chart.js resizing can trigger a harmless ResizeObserver warning; ignore it.)
window.addEventListener('error', (e) => {
  if (/ResizeObserver loop/i.test(e.message || '')) return;
  fail('Page error', e.error || e.message);
});
window.addEventListener('unhandledrejection', (e) => fail('Page error', e.reason));

// Timestamps arrive as ISO from the REST API ("2026-11-21T14:04:02.123+00:00") but can
// arrive Postgres-style from Realtime ("2026-11-21 14:04:02.123456+00"), which browsers
// don't all parse. Normalise to milliseconds; NaN if it really can't be read.
function toMs(t) {
  if (t == null || t === '') return NaN;
  if (typeof t === 'number') return t;
  if (t instanceof Date) return t.getTime();
  const m = String(t).trim().match(
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)(?:\.(\d+))?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i
  );
  if (!m) return Date.parse(t);
  const [, date, time, frac = '', zone = 'Z'] = m;
  let tz = zone.toUpperCase();
  if (tz !== 'Z') tz = tz.length === 3 ? `${tz}:00` : tz.replace(/^([+-]\d{2}):?(\d{2})$/, '$1:$2');
  const ms = frac ? `.${(frac + '000').slice(0, 3)}` : '';
  return Date.parse(`${date}T${time.length === 5 ? `${time}:00` : time}${ms}${tz}`);
}
const toNum = (v) => (v == null || v === '' ? NaN : Number(v));

function fmtTime(t, withDate = true) {
  const ms = toMs(t);
  if (!Number.isFinite(ms)) return '–';
  return new Date(ms).toLocaleString('en-GB', {
    ...(withDate ? { day: 'numeric', month: 'short' } : {}),
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}
// 3 significant figures; scientific notation for very small/large values (e.g. currents in A).
function fmtNum(v, digits = 3) {
  const x = toNum(v);
  if (!Number.isFinite(x)) return '–';
  const a = Math.abs(x);
  if (a !== 0 && (a < 1e-3 || a >= 1e6)) return x.toExponential(digits - 1).replace(/\.?0+e/, 'e');
  return String(Number(x.toPrecision(digits)));
}

function fillSelect(select, items, { keep = true, placeholder } = {}) {
  const previous = select.value;
  select.replaceChildren();
  if (placeholder && !items.length) {
    select.append(new Option(placeholder, ''));
    select.disabled = true;
    return;
  }
  select.disabled = false;
  items.forEach(({ value, label }) => select.append(new Option(label, String(value))));
  if (keep && items.some((i) => String(i.value) === previous)) select.value = previous;
}
const unique = (arr) => [...new Set(arr.filter((v) => v != null && v !== ''))].sort();
const hasOption = (select, value) => [...select.options].some((o) => o.value === String(value));

// Supabase's API returns at most 1000 rows per request (its "Max rows" setting),
// whatever .limit() asks for. Page through with .range() to read up to `max` rows.
// `build` must return a fresh, ordered query each time.
const PAGE = 1000;
async function fetchRows(build, max) {
  const rows = [];
  while (rows.length < max) {
    const from = rows.length;
    const to = Math.min(from + PAGE, max) - 1;
    const { data, error } = await build().range(from, to);
    if (error) return { data: null, error, capped: false };
    rows.push(...data);
    if (data.length < to - from + 1) return { data: rows, error: null, capped: false };
  }
  return { data: rows, error: null, capped: true };
}

// Live events can arrive faster than we can query. Run refreshes one at a time,
// and collapse repeated requests for the same refresh into one.
let queue = Promise.resolve();
const pending = new Set();
// Jobs queued before a sign-out are skipped.
function enqueue(key, fn) {
  if (pending.has(key)) return;
  pending.add(key);
  const gen = session;
  queue = queue
    .then(() => { pending.delete(key); if (isCurrent(gen)) return fn(); })
    .catch((e) => fail('Live update failed', e));
}

// ---------- Chart styling (site tokens) ----------
const css = getComputedStyle(document.documentElement);
const token = (name) => css.getPropertyValue(name).trim();
const SERIES = token('--silt') || '#1f51ff';
const INK_SOFT = token('--ink-soft') || '#3a5565';
const GRID = 'rgb(11 34 51 / 0.08)';
Chart.defaults.font.family = token('--font');
Chart.defaults.color = INK_SOFT;
Chart.defaults.borderColor = GRID;
Chart.defaults.plugins.legend.display = false; // every chart is one series; the heading names it
// No animation: charts update many times a second during a test, and re-animating
// each time leaves them looking blank.
Chart.defaults.animation = false;

// Each chart is created once and then updated in place.
const charts = {};
function upsertChart(key, canvas, makeConfig, apply) {
  if (!charts[key]) charts[key] = new Chart(canvas, makeConfig());
  apply(charts[key]);
  charts[key].update('none');
}
function clearChart(key) { charts[key]?.destroy(); delete charts[key]; }
function destroyCharts() { Object.keys(charts).forEach(clearChart); }
const axisTitle = (text) => ({ display: true, text, color: INK_SOFT });
const lineDataset = () => ({
  data: [], borderColor: SERIES, backgroundColor: SERIES, borderWidth: 2,
  pointRadius: 0, pointHoverRadius: 5, tension: 0, spanGaps: true,
});

// ---------- State ----------
let samples = [];             // newest first
let channel = null;
let started = false;
let session = 0;              // bumped on every start/stop; async work checks it is still current
const isCurrent = (gen) => started && gen === session;
const NO_LABEL = '__none__';  // select value for samples with no run_label

// =====================================================================
// 1. Voltammetry curve
// =====================================================================
const curveSample = $('[data-curve-sample]');
const curveMeasurement = $('[data-curve-measurement]');
const curveMeta = $('[data-curve-meta]');
const follow = $('[data-follow]');

const sampleLabel = (s) =>
  `#${s.id} · ${s.run_label || 'no label'} · pot ${s.pot ?? '?'} · ${fmtTime(s.created_at)}`;

async function loadSamples() {
  const { data, error } = await db
    .from('samples')
    .select('id, created_at, pot, run_label')
    .order('created_at', { ascending: false })
    .limit(500);
  if (error) return fail('Could not load samples', error);
  samples = data;
  fillSelect(curveSample, samples.map((s) => ({ value: s.id, label: sampleLabel(s) })), { placeholder: 'No samples yet' });
  const runs = unique(samples.map((s) => s.run_label)).map((r) => ({ value: r, label: r }));
  if (samples.some((s) => !s.run_label)) runs.push({ value: NO_LABEL, label: '(no run label)' });
  fillSelect(potsRun, runs, { placeholder: 'No runs yet' });
}

async function loadMeasurementList(sampleId, selectId) {
  if (!sampleId) {
    fillSelect(curveMeasurement, [], { placeholder: 'No measurements' });
    return;
  }
  const { data, error } = await db
    .from('measurements')
    .select('id, created_at, electrode, analyte, technique')
    .eq('sample_id', sampleId)
    .order('created_at', { ascending: false });
  if (error) return fail('Could not load measurements', error);
  fillSelect(
    curveMeasurement,
    data.map((m) => ({ value: m.id, label: `Electrode ${m.electrode ?? '?'} · ${m.analyte ?? '?'} · ${m.technique ?? '?'} · ${fmtTime(m.created_at, false)}` })),
    { placeholder: 'No measurements for this sample' }
  );
  if (selectId && hasOption(curveMeasurement, selectId)) curveMeasurement.value = String(selectId);
}

// The curve should be {"v":[...], "i":[...]}. Also cope with it being stored as a
// JSON string, or as a list of [v, i] pairs / {v, i} points.
function curvePoints(curve) {
  let c = curve;
  if (typeof c === 'string') { try { c = JSON.parse(c); } catch { return []; } }
  if (!c) return [];
  let pts = [];
  if (Array.isArray(c)) {
    pts = c.map((p) => (Array.isArray(p) ? { x: toNum(p[0]), y: toNum(p[1]) } : { x: toNum(p?.v), y: toNum(p?.i) }));
  } else {
    const v = c.v ?? c.V ?? [];
    const i = c.i ?? c.I ?? [];
    pts = (Array.isArray(v) ? v : []).map((x, k) => ({ x: toNum(x), y: toNum(i[k]) }));
  }
  return pts.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
}

let shownMeasurementId = null;
async function loadCurve(measurementId) {
  shownMeasurementId = measurementId ? String(measurementId) : null;
  if (!measurementId) {
    clearChart('curve');
    curveMeta.textContent = 'No measurements yet.';
    return;
  }
  const { data, error } = await db
    .from('measurements')
    .select('id, created_at, sample_id, electrode, analyte, technique, result, unit, temperature_c, curve')
    .eq('id', measurementId)
    .single();
  if (error) return fail('Could not load curve', error);
  if (String(data.id) !== shownMeasurementId) return; // a newer request has taken over
  const m = data;
  const pts = curvePoints(m.curve);
  curveMeta.textContent =
    `${m.analyte ?? '?'} · ${m.technique ?? '?'} · electrode ${m.electrode ?? '?'} · result ${fmtNum(m.result)} ${m.unit ?? ''} · ` +
    `${fmtNum(m.temperature_c)} °C · ${fmtTime(m.created_at)}` +
    (pts.length ? ` · ${pts.length} points` : ' · no curve data yet');
  upsertChart('curve', $('[data-curve-chart]'), () => ({
    type: 'line',
    data: { datasets: [{ ...lineDataset(), label: 'Current (A)' }] },
    options: {
      maintainAspectRatio: false,
      parsing: false,
      interaction: { mode: 'nearest', axis: 'x', intersect: false },
      plugins: { tooltip: { callbacks: { label: (c) => `${fmtNum(c.parsed.y)} A at ${fmtNum(c.parsed.x)} V` } } },
      scales: {
        x: { type: 'linear', title: axisTitle('Potential (V)'), grid: { display: false }, ticks: { callback: (v) => fmtNum(v) } },
        y: { type: 'linear', title: axisTitle('Current (A)'), ticks: { callback: (v) => fmtNum(v, 2) } },
      },
    },
  }), (chart) => { chart.data.datasets[0].data = pts; });
}

// Show a particular measurement (or the newest one if no id is given).
async function showMeasurement(measurementId) {
  const query = db.from('measurements').select('id, sample_id');
  const { data, error } = measurementId
    ? await query.eq('id', measurementId).limit(1)
    : await query.order('created_at', { ascending: false }).limit(1);
  if (error) return fail('Could not load measurements', error);
  const [m] = data;
  if (!m) { await loadCurve(null); return; }
  if (m.sample_id != null && !hasOption(curveSample, m.sample_id)) await loadSamples();
  if (m.sample_id != null && !hasOption(curveSample, m.sample_id)) {
    // Older than the newest 500 samples: add it so the dropdown isn't blank.
    curveSample.disabled = false;
    curveSample.append(new Option(`#${m.sample_id} (older sample)`, String(m.sample_id)));
  }
  if (m.sample_id != null) curveSample.value = String(m.sample_id);
  await loadMeasurementList(m.sample_id, m.id);
  await loadCurve(m.id);
}

// User changes go through the same queue as live updates, so they can't race them.
// Each job reads the dropdowns when it runs, so the latest choice always wins.
curveSample.addEventListener('change', () => enqueue('user-sample', async () => {
  await loadMeasurementList(curveSample.value);
  await loadCurve(curveMeasurement.value);
}));
curveMeasurement.addEventListener('change', () => enqueue('user-measurement', () => loadCurve(curveMeasurement.value)));

// =====================================================================
// 2. Results across pots 1-4
// =====================================================================
const potsRun = $('[data-pots-run]');
const potsAnalyte = $('[data-pots-analyte]');
const potsTechnique = $('[data-pots-technique]');
const potsTableBody = $('[data-pots-table] tbody');
const potsNote = $('[data-pots-note]');
const MAX_POT_ROWS = 20000;
let potsRows = [];

async function loadPotsData() {
  const run = potsRun.value;
  if (!run) { potsRows = []; renderPots(); return; }
  const build = () => {
    const q = db
      .from('measurements')
      .select('id, result, unit, analyte, technique, samples!inner(pot, run_label)')
      .not('result', 'is', null)
      .order('id', { ascending: true }); // stable order so pages don't overlap
    return run === NO_LABEL ? q.is('samples.run_label', null) : q.eq('samples.run_label', run);
  };
  const { data, error, capped } = await fetchRows(build, MAX_POT_ROWS);
  if (error) return fail('Could not load pot results', error);
  if (run !== potsRun.value) return; // selection changed while loading
  potsRows = data;
  potsNote.textContent = capped ? `Only the first ${MAX_POT_ROWS} results for this run are included.` : '';
  fillSelect(potsAnalyte, unique(data.map((r) => r.analyte)).map((a) => ({ value: a, label: a })), { placeholder: 'No results' });
  fillSelect(potsTechnique, unique(data.map((r) => r.technique)).map((t) => ({ value: t, label: t })), { placeholder: 'No results' });
  renderPots();
}

function renderPots() {
  const rows = potsRows.filter((r) => r.analyte === potsAnalyte.value && r.technique === potsTechnique.value);
  const unit = unique(rows.map((r) => r.unit)).join(' / ');
  const pots = [1, 2, 3, 4].map((pot) => {
    const vals = rows.filter((r) => Number(r.samples?.pot) === pot).map((r) => toNum(r.result)).filter(Number.isFinite);
    return { pot, n: vals.length, mean: vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null };
  });

  potsTableBody.replaceChildren(...pots.map(({ pot, n, mean }) => {
    const tr = document.createElement('tr');
    [`Pot ${pot}`, mean == null ? '–' : `${fmtNum(mean)} ${unit}`, String(n)].forEach((text) => {
      const td = document.createElement('td'); td.textContent = text; tr.append(td);
    });
    return tr;
  }));

  upsertChart('pots', $('[data-pots-chart]'), () => ({
    type: 'bar',
    data: {
      labels: ['Pot 1', 'Pot 2', 'Pot 3', 'Pot 4'],
      datasets: [{
        data: [], backgroundColor: SERIES,
        borderRadius: { topLeft: 4, topRight: 4 }, borderSkipped: 'bottom', maxBarThickness: 64,
      }],
    },
    options: {
      maintainAspectRatio: false,
      plugins: {
        tooltip: { callbacks: { label: (c) => `${fmtNum(c.parsed.y)} ${charts.pots.$unit} (mean of ${charts.pots.$n[c.dataIndex]})` } },
      },
      scales: {
        x: { grid: { display: false } },
        y: { beginAtZero: true, title: axisTitle('Result'), ticks: { callback: (v) => fmtNum(v) } },
      },
    },
  }), (chart) => {
    chart.data.datasets[0].data = pots.map((p) => p.mean);
    chart.data.datasets[0].label = potsAnalyte.value;
    chart.options.scales.y.title.text = unit ? `Result (${unit})` : 'Result';
    chart.$unit = unit;
    chart.$n = pots.map((p) => p.n);
  });
}

potsRun.addEventListener('change', () => enqueue('pots', loadPotsData));
potsAnalyte.addEventListener('change', renderPots);
potsTechnique.addEventListener('change', renderPots);

// =====================================================================
// 3. Sensor trends
// =====================================================================
const sensorSelect = $('[data-sensor]');
const sensorRange = $('[data-sensor-range]');
const sensorMeta = $('[data-sensor-meta]');
const MAX_SENSOR_POINTS = 20000;
let sensorPoints = [];   // [{x: ms, y: value}], oldest first
let sensorUnit = '';
let sensorCapped = false;

async function loadSensorList() {
  // No DISTINCT in the REST API: read recent rows and de-duplicate here.
  const { data, error } = await db
    .from('sensor_readings')
    .select('sensor')
    .order('created_at', { ascending: false })
    .limit(2000);
  if (error) return fail('Could not load sensors', error);
  fillSelect(sensorSelect, unique(data.map((r) => r.sensor)).map((s) => ({ value: s, label: s })), { placeholder: 'No sensor readings yet' });
}

async function loadSensorData() {
  const sensor = sensorSelect.value;
  if (!sensor) { sensorPoints = []; renderSensor(); return; }
  const range = sensorRange.value;
  const hours = Number(range);
  const since = hours ? new Date(Date.now() - hours * 3600e3).toISOString() : null;
  // Newest rows, flipped to time order for the chart. id breaks ties so pages don't overlap.
  const build = () => {
    let q = db.from('sensor_readings').select('id, created_at, value, unit').eq('sensor', sensor);
    if (since) q = q.gte('created_at', since);
    return q.order('created_at', { ascending: false }).order('id', { ascending: false });
  };
  const { data, error, capped } = await fetchRows(build, MAX_SENSOR_POINTS);
  if (error) return fail('Could not load sensor readings', error);
  if (sensor !== sensorSelect.value || range !== sensorRange.value) return; // selection changed while loading
  sensorCapped = capped;
  data.reverse();
  sensorUnit = unique(data.map((r) => r.unit)).join(' / ');
  sensorPoints = data.map((r) => ({ x: toMs(r.created_at), y: toNum(r.value) }))
    .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  renderSensor();
}

function addSensorPoint(row) {
  const p = { x: toMs(row.created_at), y: toNum(row.value) };
  if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
    console.warn('Skipped sensor reading that could not be read', row);
    return;
  }
  if (!sensorUnit && row.unit) sensorUnit = row.unit;
  // Keep time order even if rows arrive slightly out of order.
  let k = sensorPoints.length;
  while (k > 0 && sensorPoints[k - 1].x > p.x) k--;
  sensorPoints.splice(k, 0, p);
  // Slide the window for the chosen period, and cap the number of points.
  const hours = Number(sensorRange.value);
  if (hours) {
    const cutoff = sensorPoints.at(-1).x - hours * 3600e3;
    while (sensorPoints.length && sensorPoints[0].x < cutoff) sensorPoints.shift();
  }
  if (sensorPoints.length > MAX_SENSOR_POINTS) sensorPoints.splice(0, sensorPoints.length - MAX_SENSOR_POINTS);
  renderSensor();
}

function renderSensor() {
  const last = sensorPoints.at(-1);
  sensorMeta.textContent = last
    ? `Latest: ${fmtNum(last.y)} ${sensorUnit} at ${fmtTime(last.x)} · ${sensorPoints.length} readings` +
      (sensorCapped ? ` (newest ${MAX_SENSOR_POINTS} only)` : '')
    : (sensorSelect.value ? 'No readings in this period yet.' : '');
  const showDate = Number(sensorRange.value) !== 1;
  upsertChart('sensor', $('[data-sensor-chart]'), () => ({
    type: 'line',
    data: { datasets: [{ ...lineDataset() }] },
    options: {
      maintainAspectRatio: false,
      parsing: false,
      interaction: { mode: 'nearest', axis: 'x', intersect: false },
      plugins: {
        tooltip: {
          callbacks: {
            title: (items) => fmtTime(items[0].parsed.x),
            label: (c) => `${fmtNum(c.parsed.y)} ${sensorUnit}`,
          },
        },
      },
      scales: {
        x: { type: 'linear', grid: { display: false }, ticks: { maxTicksLimit: 6, callback: (v) => fmtTime(v, charts.sensor?.$showDate ?? true) } },
        y: { type: 'linear', title: axisTitle(''), ticks: { callback: (v) => fmtNum(v) } },
      },
    },
  }), (chart) => {
    const ds = chart.data.datasets[0];
    ds.data = sensorPoints;
    ds.label = sensorSelect.value;
    ds.pointRadius = sensorPoints.length > 60 ? 0 : 3;
    chart.$showDate = showDate;
    chart.options.scales.y.title.text = sensorUnit ? `${sensorSelect.value} (${sensorUnit})` : sensorSelect.value;
  });
}

sensorSelect.addEventListener('change', () => enqueue('sensor', loadSensorData));
sensorRange.addEventListener('change', () => enqueue('sensor', loadSensorData));

// =====================================================================
// 4. Test rig control. The rig reports its state to rig_status every
// ~2 s and collects Start/Stop requests from rig_commands. Requests
// older than 30 s are ignored by the rig, so a missed one can't fire later.
// =====================================================================
const RIG_DEVICE = 'test-rig';
const RIG_OFFLINE_MS = 10000;   // no report for this long = rig offline
const rigEl = {
  flow: $('[data-rig-flow]'), total: $('[data-rig-total]'), state: $('[data-rig-state]'),
  fault: $('[data-rig-fault]'), seen: $('[data-rig-seen]'),
  controls: $('[data-rig-controls]'), viewOnly: $('[data-rig-viewonly]'),
  cmdStatus: $('[data-rig-cmd-status]'),
  start: $('[data-rig-cmd="start"]'), stop: $('[data-rig-cmd="stop"]'),
  parts: document.querySelectorAll('[data-rig-part]'),
};
const RIG_STATES = { stopped: 'Stopped', priming: 'Priming (waiting for flow)', running: 'Running' };
let rigStatus = null;
let rigTicker = null;
let rigSending = false;
let lastCommandId = null;

const rigOnline = () => rigStatus && Date.now() - toMs(rigStatus.updated_at) < RIG_OFFLINE_MS;

function renderRig() {
  const s = rigStatus;
  const online = rigOnline();
  rigEl.flow.textContent = s && online ? fmtNum(s.flow_lpm) : '–';
  rigEl.total.textContent = s ? fmtNum(s.total_litres) : '–';
  rigEl.state.textContent = !s ? 'Rig has not reported yet' : online ? (RIG_STATES[s.state] || s.state) : 'Offline';
  rigEl.parts.forEach((li) => (li.dataset.on = String(Boolean(s && online && s[li.dataset.rigPart]))));
  rigEl.fault.textContent = s?.fault ? `Stopped automatically: ${s.fault}` : '';
  rigEl.seen.textContent = s ? `Last report from the rig: ${fmtTime(s.updated_at)}` : '';
  rigEl.start.disabled = rigSending || !online || s.state !== 'stopped';
  rigEl.stop.disabled = rigSending || !online;
}

async function loadRigStatus() {
  const { data, error } = await db.from('rig_status').select('*').eq('device', RIG_DEVICE).maybeSingle();
  if (error) return fail('Could not load rig status', error);
  rigStatus = data;
  renderRig();
}

async function checkRigControl() {
  const { data, error } = await db.rpc('rig_can_control');
  if (error) return fail('Could not check rig permissions', error);
  rigEl.controls.hidden = !data;
  rigEl.viewOnly.hidden = Boolean(data);
}

async function sendRigCommand(command) {
  if (command === 'start' && !window.confirm('Start the test rig? Make sure someone is with it.')) return;
  rigSending = true;
  renderRig();
  rigEl.cmdStatus.textContent = `Sending ${command}…`;
  const { data, error } = await db.from('rig_commands').insert({ device: RIG_DEVICE, command }).select('id').single();
  rigSending = false;
  renderRig();
  if (error) {
    rigEl.cmdStatus.textContent = '';
    return fail(`Could not send ${command}`, error);
  }
  lastCommandId = data.id;
  rigEl.cmdStatus.textContent = `${command === 'start' ? 'Start' : 'Stop'} sent at ${fmtTime(new Date(), false)}. Waiting for the rig…`;
}
rigEl.start.addEventListener('click', () => sendRigCommand('start'));
rigEl.stop.addEventListener('click', () => sendRigCommand('stop'));

function onRigStatus({ new: s }) {
  if (s?.device !== RIG_DEVICE) return;
  rigStatus = s;
  renderRig();
}
const RIG_RESULTS = {
  delivered: 'The rig received it.',
  expired: 'The rig did not collect it within 30 s, so it was dropped. Is the rig online?',
  superseded: 'A newer request replaced it.',
};
function onRigCommand({ new: c }) {
  if (c?.id !== lastCommandId || !c.result) return;
  rigEl.cmdStatus.textContent = `${c.command === 'start' ? 'Start' : 'Stop'}: ${RIG_RESULTS[c.result] || c.result}`;
}

// =====================================================================
// Live updates (Supabase Realtime). Needs the tables in the
// supabase_realtime publication on the database side.
// =====================================================================
const liveEl = $('[data-live]');
function setLive(on) {
  liveEl.dataset.state = on ? 'on' : 'off';
  liveEl.textContent = on ? 'Live' : 'Not live';
}
// Log the first live row from each table, to help check its format.
const logged = new Set();
const logFirst = (table, row) => {
  if (logged.has(table)) return;
  logged.add(table);
  console.info(`First live row from ${table}:`, row);
};

let latestMeasurementId = null;
function onMeasurement({ eventType, new: m }) {
  logFirst('measurements', m);
  if (eventType === 'INSERT') {
    setStatus(`New measurement: ${m.analyte ?? '?'} ${m.technique ?? ''}, electrode ${m.electrode ?? '?'}.`);
    // Several rows can arrive together (one per electrode). Requests are merged, so
    // remember the newest id and read it when the job runs.
    latestMeasurementId = m.id;
    if (follow.checked) enqueue('show', () => showMeasurement(latestMeasurementId));
    else if (String(m.sample_id) === curveSample.value) {
      enqueue('list', () => loadMeasurementList(m.sample_id, curveMeasurement.value));
    }
  } else if (eventType === 'UPDATE' && String(m.id) === shownMeasurementId) {
    // e.g. the rig adds the curve or result after creating the row
    enqueue('curve', () => loadCurve(m.id));
  }
  enqueue('pots', loadPotsData);
}

function onSensorReading({ new: r }) {
  logFirst('sensor_readings', r);
  if (!hasOption(sensorSelect, r.sensor)) {
    // First reading from a new sensor: refresh the list (and the chart if it was empty).
    enqueue('sensors', async () => {
      const before = sensorSelect.value;
      await loadSensorList();
      if (sensorSelect.value !== before) await loadSensorData();
    });
    return;
  }
  // Queued (not merged: each reading gets its own key) so a reading can't be lost
  // under a reload that is already running.
  if (r.sensor === sensorSelect.value) enqueue(Symbol('point'), () => {
    if (r.sensor === sensorSelect.value) addSensorPoint(r);
  });
}

function subscribeLive() {
  channel = db
    .channel('dashboard-live')
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'samples' }, ({ new: s }) => {
      logFirst('samples', s);
      enqueue('samples', loadSamples);
    })
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'measurements' }, onMeasurement)
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'measurements' }, onMeasurement)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'sensor_readings' }, onSensorReading)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'rig_status' }, onRigStatus)
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'rig_commands' }, onRigCommand)
    .subscribe((status, err) => {
      setLive(status === 'SUBSCRIBED');
      if (err) fail('Live updates', err);
    });
}

// =====================================================================
// Sign-in / sign-out
// =====================================================================
const showSignedIn = (on) => {
  document.querySelectorAll('[data-signed-in]').forEach((el) => (el.hidden = !on));
  document.querySelectorAll('[data-signed-out]').forEach((el) => (el.hidden = on));
};

async function start(authSession) {
  if (started) return;
  started = true;
  const gen = ++session;
  $('[data-user]').textContent = authSession.user.email;
  showSignedIn(true); // show the cards before drawing, so charts get their real size
  setStatus('Loading…');
  await loadSamples();
  if (!isCurrent(gen)) return; // signed out while loading
  await Promise.all([showMeasurement(), loadPotsData(), loadSensorList().then(loadSensorData), loadRigStatus(), checkRigControl()]);
  if (!isCurrent(gen)) return;
  if (!statusEl.classList.contains('is-error')) setStatus('');
  subscribeLive();
  // Re-check every few seconds so the card shows "Offline" when reports stop.
  rigTicker = setInterval(renderRig, 2000);
}

function stop() {
  started = false;
  session++;
  if (channel) { db.removeChannel(channel); channel = null; }
  clearInterval(rigTicker); rigTicker = null;
  rigStatus = null; lastCommandId = null; rigSending = false;
  rigEl.controls.hidden = true; rigEl.viewOnly.hidden = true;
  rigEl.cmdStatus.textContent = '';
  renderRig();
  setLive(false);
  destroyCharts();
  samples = []; potsRows = []; sensorPoints = []; sensorUnit = ''; sensorCapped = false;
  shownMeasurementId = null; latestMeasurementId = null;
  [curveSample, curveMeasurement, potsRun, potsAnalyte, potsTechnique, sensorSelect].forEach((s) => s.replaceChildren());
  [curveMeta, sensorMeta, potsNote, $('[data-user]')].forEach((el) => (el.textContent = ''));
  potsTableBody.replaceChildren();
  showSignedIn(false);
}

$('[data-login]').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  if (!form.reportValidity()) return;
  const button = form.querySelector('button');
  button.disabled = true;
  setStatus('Signing in…');
  const { error } = await db.auth.signInWithPassword({ email: form.email.value.trim(), password: form.password.value });
  button.disabled = false;
  if (error) return setStatus(error.message, true);
  form.reset();
  setStatus('');
});

$('[data-signout]').addEventListener('click', async () => {
  const { error } = await db.auth.signOut();
  if (error) fail('Sign-out failed', error);
});

// Fires on page load (INITIAL_SESSION) and on every sign-in / sign-out.
// Supabase advises not awaiting its calls inside this callback, hence setTimeout.
db.auth.onAuthStateChange((_event, session) => {
  setTimeout(() => (session ? start(session) : stop()), 0);
});
