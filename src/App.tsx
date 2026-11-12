import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Sim } from './app/sim';
import { explain, vehicleName } from './sim/explain';
import { POLICIES, POLICY_DESC, policyById } from './sim/manifest';
import { F, FS, JS_LABEL, SHARE_LABELS, TPS, VS, VS_LABEL, type Kpis, type Manifest } from './sim/types';
import { YardScene } from './view/scene';
import type { CompareMessage, CompareRequest, CompareRun } from './worker';

const sim = new Sim();
const SPEEDS = [1, 5, 10, 30, 100];
const SHARE_COLORS = ['#38bdf8', '#818cf8', '#fbbf24', '#60a5fa', '#34d399', '#64748b', '#2dd4bf', '#f43f5e'];

function clock(s: number): string {
  const t = Math.max(0, Math.floor(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const ss = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
const f1 = (n: number) => n.toFixed(1);

export default function App() {
  const [, force] = useReducer((x: number) => x + 1, 0);
  const [tab, setTab] = useState<'kpi' | 'inspect' | 'events' | 'compare' | 'evidence'>('kpi');
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<YardScene | null>(null);
  const lastSel = useRef(-1);

  useEffect(() => {
    const id = setInterval(force, 200);
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).tagName === 'INPUT') return;
      if (e.code === 'Space') {
        e.preventDefault();
        sim.playing = !sim.playing;
      } else if (e.code === 'Escape') sim.pickLane = false;
    };
    window.addEventListener('keydown', onKey);
    return () => {
      clearInterval(id);
      window.removeEventListener('keydown', onKey);
    };
  }, []);
  useEffect(() => {
    scene.current = new YardScene(host.current!, sim);
    return () => scene.current?.dispose();
  }, []);
  if (sim.selected !== lastSel.current) {
    lastSel.current = sim.selected;
    if (sim.selected >= 0 && tab !== 'inspect') setTab('inspect');
  }

  const k = sim.kernel;
  const kp = k.kpis();
  const toast = performance.now() - sim.toastAt < 6000 ? sim.toast : '';

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <span className="logo" />
          <div>
            <b>Autonomous Port Yard Simulator</b>
            <small>{sim.yard.pkg.name} · v{sim.yard.pkg.version}</small>
          </div>
        </div>
        <div className="transport">
          <button className="btn icon primary" title="Play / pause (Space)" onClick={() => (sim.playing = !sim.playing)}>
            {sim.playing ? '❚❚' : '▶'}
          </button>
          <button className="btn icon" title="Advance 1 s" disabled={!sim.live} onClick={() => sim.stepOnce()}>
            ⏭
          </button>
          <div className="seg">
            {SPEEDS.map((s) => (
              <button key={s} className={sim.speed === s ? 'on' : ''} onClick={() => (sim.speed = s)}>
                {s}×
              </button>
            ))}
          </div>
          <div className="clock">
            {clock(sim.viewTick / TPS)} <span>/ {clock(sim.scenario.durationS)}</span>
          </div>
          <button className={`badge ${sim.live ? 'live' : 'replay'}`} onClick={() => sim.goLive()} title="Return to live">
            {sim.live ? '● LIVE' : '◀ REPLAY · back to live'}
          </button>
        </div>
        <div className="meta">
          <span className="chip">policy <b>{sim.policy.name}</b></span>
          <span className="chip">seed <b>{sim.scenario.seed}</b></span>
          <span className="chip mono" title="Authoritative trace hash">#{k.traceHash}</span>
          <span className="chip">{sim.live && sim.playing ? `${Math.round(sim.simRate)}× real time` : 'paused'}</span>
        </div>
      </header>

      <aside className="left">
        <ScenarioPanel />
        <FaultPanel />
        <ViewPanel scene={scene} />
      </aside>

      <main className="viewport">
        <div ref={host} className="canvas" />
        {sim.pickLane && <div className="banner">Click a through lane to close it for {sim.faultDurationS / 60} min · Esc to cancel</div>}
        {toast && <div className="toast">{toast}</div>}
        <div className="legend">
          {[
            ['#34d399', 'Moving'],
            ['#fbbf24', 'Traffic wait'],
            ['#60a5fa', 'Crane wait / service'],
            ['#2dd4bf', 'Charging'],
            ['#64748b', 'Parked'],
            ['#f43f5e', 'Stalled'],
          ].map(([c, l]) => (
            <span key={l}>
              <i style={{ background: c }} />
              {l}
            </span>
          ))}
        </div>
      </main>

      <aside className="right">
        <nav className="tabs">
          {(
            [
              ['kpi', 'KPIs'],
              ['inspect', 'Inspector'],
              ['events', 'Events'],
              ['compare', 'Compare'],
              ['evidence', 'Evidence'],
            ] as const
          ).map(([id, name]) => (
            <button key={id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>
              {name}
            </button>
          ))}
        </nav>
        <div className="tabBody">
          {tab === 'kpi' && <KpiPanel kp={kp} />}
          {tab === 'inspect' && <Inspector />}
          {tab === 'events' && <Events />}
          <div style={{ display: tab === 'compare' ? 'block' : 'none' }}>
            <Compare />
          </div>
          {tab === 'evidence' && <Evidence kp={kp} />}
        </div>
      </aside>

      <Timeline />
    </div>
  );
}

// ---------------------------------------------------------------------------

function ScenarioPanel() {
  const [d, setD] = useState({ policy: sim.policy.id, fleet: sim.scenario.fleet, rate: sim.scenario.qcRate, seed: sim.scenario.seed, minutes: sim.scenario.durationS / 60 });
  const errors = sim.yard.issues.filter((i) => i.level === 'error').length;
  const apply = () => {
    sim.policy = policyById(d.policy);
    Object.assign(sim.scenario, { fleet: d.fleet, qcRate: d.rate, seed: d.seed, durationS: d.minutes * 60 });
    sim.reset();
  };
  return (
    <section className="card">
      <h3>Scenario</h3>
      <label>
        Dispatch & routing policy
        <select value={d.policy} onChange={(e) => setD({ ...d, policy: e.target.value })}>
          {POLICIES.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <p className="hint">{POLICY_DESC[d.policy]}</p>
      <label>
        Fleet size <b>{d.fleet} vehicles</b>
        <input type="range" min={6} max={48} value={d.fleet} onChange={(e) => setD({ ...d, fleet: +e.target.value })} />
      </label>
      <label>
        Quay crane rate <b>{d.rate} moves/h each</b>
        <input type="range" min={20} max={45} value={d.rate} onChange={(e) => setD({ ...d, rate: +e.target.value })} />
      </label>
      <div className="row">
        <label>
          Seed
          <input type="number" value={d.seed} onChange={(e) => setD({ ...d, seed: +e.target.value || 0 })} />
        </label>
        <label>
          Shift
          <select value={d.minutes} onChange={(e) => setD({ ...d, minutes: +e.target.value })}>
            {[30, 60, 120].map((m) => (
              <option key={m} value={m}>
                {m} min
              </option>
            ))}
          </select>
        </label>
      </div>
      <button className="btn wide primary" onClick={apply}>
        Restart with these settings
      </button>
      <p className={`hint ${errors ? 'bad' : 'ok'}`}>
        {errors ? '✕' : '✓'} Yard model compiled: {sim.yard.checks.toLocaleString()} validation checks, {errors} errors
      </p>
    </section>
  );
}

function FaultPanel() {
  const [qc, setQc] = useState(2);
  const stall = () => {
    let id = sim.selected;
    if (id < 0) id = sim.kernel.vehicles.find((v) => v.state === VS.toDropoff && sim.yard.edges[v.edge].kind === 'main' && v.v > 2)?.id ?? -1;
    if (id < 0) return sim.notify('No moving loaded vehicle to stall right now. Select one in the 3D view.');
    if (sim.inject('vehicle', id)) sim.selected = id;
  };
  return (
    <section className="card">
      <h3>Fault injection</h3>
      <label>
        Duration
        <select value={sim.faultDurationS} onChange={(e) => (sim.faultDurationS = +e.target.value)}>
          {[120, 300, 600].map((s) => (
            <option key={s} value={s}>
              {s / 60} min
            </option>
          ))}
        </select>
      </label>
      <button className={`btn wide ${sim.pickLane ? 'armed' : ''}`} onClick={() => (sim.pickLane = !sim.pickLane)}>
        {sim.pickLane ? 'Click a lane in the 3D view…' : 'Close a lane'}
      </button>
      <div className="row">
        <select value={qc} onChange={(e) => setQc(+e.target.value)}>
          {sim.yard.qcs.map((q) => (
            <option key={q.idx} value={q.idx}>
              {q.id}
            </option>
          ))}
        </select>
        <button className="btn grow" onClick={() => sim.inject('crane', qc)}>
          Crane outage
        </button>
      </div>
      <button className="btn wide" onClick={stall}>
        Stall {sim.selected >= 0 ? vehicleName(sim.selected) : 'a loaded vehicle'}
      </button>
      <p className="hint">Faults are written into the run manifest, so a headless rerun reproduces them exactly.</p>
    </section>
  );
}

function ViewPanel({ scene }: { scene: React.RefObject<YardScene | null> }) {
  const L = sim.layers;
  return (
    <section className="card">
      <h3>View</h3>
      <div className="seg full">
        {(['overview', 'quay', 'yard', 'top'] as const).map((v) => (
          <button key={v} onClick={() => scene.current?.setView(v)}>
            {v === 'top' ? '2D top' : v[0].toUpperCase() + v.slice(1)}
          </button>
        ))}
      </div>
      {(
        [
          ['reservations', 'Reserved conflict zones'],
          ['waits', 'Wait-for links'],
          ['route', 'Selected route'],
          ['labels', 'Labels'],
        ] as const
      ).map(([key, name]) => (
        <label key={key} className="check">
          <input type="checkbox" checked={L[key]} onChange={(e) => (L[key] = e.target.checked)} />
          {name}
        </label>
      ))}
    </section>
  );
}

// ---------------------------------------------------------------------------

function Stat({ label, value, unit, tone }: { label: string; value: string; unit?: string; tone?: 'good' | 'warn' | 'bad' }) {
  return (
    <div className={`stat ${tone ?? ''}`}>
      <span>{label}</span>
      <b>
        {value}
        {unit && <em>{unit}</em>}
      </b>
    </div>
  );
}

function KpiPanel({ kp }: { kp: Kpis }) {
  return (
    <>
      {!sim.live && <p className="hint">Values are for the live run, not the replay position.</p>}
      <h4>Operations</h4>
      <div className="stats">
        <Stat label="Moves completed" value={String(kp.completed)} unit={` ${kp.discharge}↓ ${kp.load}↑`} />
        <Stat label="Throughput" value={f1(kp.throughput)} unit=" moves/h" />
        <Stat label="Mean QC delay" value={f1(kp.qcDelayMean)} unit=" s" tone={kp.qcDelayMean > 120 ? 'warn' : undefined} />
        <Stat label="QC starvation" value={f1(kp.qcStarvePct)} unit=" %" tone={kp.qcStarvePct > 25 ? 'warn' : undefined} />
        <Stat label="Open backlog" value={String(kp.backlog)} unit=" jobs" />
        <Stat label="Job cycle" value={f1(kp.cycleMean)} unit=" s" />
      </div>
      <h4>Safety & integrity (independent monitors)</h4>
      <div className="stats">
        <Stat label="Collisions" value={String(kp.collisions)} tone={kp.collisions ? 'bad' : 'good'} />
        <Stat label="Near misses < 0.5 m" value={String(kp.nearMisses)} tone={kp.nearMisses ? 'warn' : 'good'} />
        <Stat label="Min separation" value={kp.minSep.toFixed(2)} unit=" m" />
        <Stat label="Invariant violations" value={String(kp.invariantViolations)} tone={kp.invariantViolations ? 'bad' : 'good'} />
        <Stat label="Deadlocks / recovered" value={`${kp.deadlocks} / ${kp.recoveries}`} tone={kp.interventions ? 'bad' : undefined} />
        <Stat label="Stops over 60 s" value={String(kp.delays)} />
      </div>
      <h4>Efficiency</h4>
      <div className="stats">
        <Stat label="Empty travel" value={f1(kp.emptyPct)} unit=" %" />
        <Stat label="Energy" value={kp.kwhPerMove.toFixed(2)} unit=" kWh/move" />
        <Stat label="Reservation waits" value={String(kp.denials)} />
        <Stat label="Reroutes" value={String(kp.reroutes)} />
      </div>
      <h4>Fleet time</h4>
      <div className="bar">
        {kp.share.map((s, i) => (
          <i key={i} style={{ width: `${s * 100}%`, background: SHARE_COLORS[i] }} title={`${SHARE_LABELS[i]} ${f1(s * 100)}%`} />
        ))}
      </div>
      <div className="barLegend">
        {kp.share.map((s, i) => (
          <span key={i}>
            <i style={{ background: SHARE_COLORS[i] }} />
            {SHARE_LABELS[i]} {Math.round(s * 100)}%
          </span>
        ))}
      </div>
      <h4>Planner (wall clock, this machine)</h4>
      <div className="stats">
        <Stat label="Dispatch p50 / p99" value={`${kp.plannerP50.toFixed(2)} / ${kp.plannerP99.toFixed(2)}`} unit=" ms" />
        <Stat label="Planning calls" value={String(kp.plannerCalls)} />
      </div>
    </>
  );
}

function Inspector() {
  const { a } = sim.view();
  const id = sim.selected;
  if (id < 0 || id * FS >= a.veh.length) return <p className="empty">Click a vehicle in the 3D view to inspect it and see why it is moving or stopped.</p>;
  const o = id * FS;
  const jobId = a.veh[o + F.job];
  const job = jobId >= 0 ? sim.kernel.jobs[jobId] : null;
  const steps = explain(sim.yard, a, id);
  return (
    <>
      <div className="inspHead">
        <b>{vehicleName(id)}</b>
        <span>{VS_LABEL[a.veh[o + F.state]]}</span>
        <button className={`btn small ${sim.follow ? 'on' : ''}`} onClick={() => (sim.follow = !sim.follow)}>
          {sim.follow ? 'Following' : 'Follow'}
        </button>
      </div>
      <div className="stats">
        <Stat label="Speed" value={a.veh[o + F.v].toFixed(1)} unit=" m/s" />
        <Stat label="Battery" value={String(Math.round(a.veh[o + F.soc]))} unit=" %" tone={a.veh[o + F.soc] < 25 ? 'warn' : undefined} />
      </div>
      {job && (
        <div className="jobBox">
          <b>
            Job {job.id} · {job.type === 0 ? 'Discharge' : 'Load'}
          </b>
          <span>
            {sim.yard.laybys[job.pickup].name} → {sim.yard.laybys[job.drop].name}
          </span>
          {sim.live && <span className="muted">{JS_LABEL[job.state]}</span>}
        </div>
      )}
      <h4>Why is it {a.veh[o + F.v] > 0.05 ? 'moving' : 'stopped'}?</h4>
      <ol className="chain">
        {steps.map((s, i) => (
          <li key={i} className={s.root ? 'root' : ''} onClick={() => (sim.selected = s.vehicle)}>
            <b>
              {i > 0 && <em>{vehicleName(s.vehicle)}: </em>}
              {s.title}
            </b>
            <span>{s.detail}</span>
          </li>
        ))}
      </ol>
      {steps.length > 1 && <p className="hint">Each line is the blocker of the one above it; the last line is the root cause. Click a line to jump to that vehicle.</p>}
    </>
  );
}

function Events() {
  const [all, setAll] = useState(false);
  const log = sim.kernel.log;
  const rows = [];
  for (let i = log.length - 1; i >= 0 && rows.length < 150; i--) if (all || log[i].sev >= 1) rows.push(log[i]);
  return (
    <>
      <label className="check">
        <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
        Include routine job events ({log.length.toLocaleString()} total)
      </label>
      <ul className="events">
        {rows.map((e, i) => (
          <li
            key={i}
            className={`sev${e.sev}`}
            title="Jump to this moment in the replay"
            onClick={() => {
              sim.seek(e.tick - 20);
              if (e.v >= 0) sim.selected = e.v;
            }}
          >
            <time>{clock(e.tick / TPS)}</time>
            <span>{e.msg}</span>
          </li>
        ))}
        {rows.length === 0 && <p className="empty">No notable events yet.</p>}
      </ul>
    </>
  );
}

const CMP_ROWS: { label: string; get: (k: Kpis) => number; digits: number; better: 1 | -1 | 0 }[] = [
  { label: 'Throughput (moves/h)', get: (k) => k.throughput, digits: 1, better: 1 },
  { label: 'Mean QC delay (s)', get: (k) => k.qcDelayMean, digits: 1, better: -1 },
  { label: 'QC starvation (%)', get: (k) => k.qcStarvePct, digits: 1, better: -1 },
  { label: 'Job cycle (s)', get: (k) => k.cycleMean, digits: 0, better: -1 },
  { label: 'Empty travel (%)', get: (k) => k.emptyPct, digits: 1, better: -1 },
  { label: 'Energy (kWh/move)', get: (k) => k.kwhPerMove, digits: 2, better: -1 },
  { label: 'Stops over 60 s', get: (k) => k.delays, digits: 0, better: -1 },
  { label: 'Open backlog at end', get: (k) => k.backlog, digits: 0, better: -1 },
  { label: 'Collisions', get: (k) => k.collisions, digits: 0, better: 0 },
];

function Compare() {
  const [ids, setIds] = useState<string[]>(POLICIES.map((p) => p.id));
  const [reps, setReps] = useState(3);
  const [prog, setProg] = useState<number | null>(null);
  const [runs, setRuns] = useState<CompareRun[]>([]);
  const worker = useRef<Worker | null>(null);
  useEffect(() => () => worker.current?.terminate(), []);

  const start = () => {
    worker.current?.terminate();
    const w = (worker.current = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' }));
    w.onmessage = (ev: MessageEvent<CompareMessage>) => {
      if (ev.data.type === 'progress') setProg(ev.data.done / ev.data.total);
      else {
        setRuns(ev.data.runs);
        setProg(null);
      }
    };
    const scenario = JSON.parse(JSON.stringify(sim.kernel.manifest.scenario));
    const seeds = Array.from({ length: reps }, (_, i) => scenario.seed + i);
    setProg(0);
    w.postMessage({ scenario, policies: POLICIES.map((p) => p.id).filter((id) => ids.includes(id)), seeds } satisfies CompareRequest);
  };

  const table = useMemo(() => {
    const pol = [...new Set(runs.map((r) => r.policy))];
    const mean = (id: string, get: (k: Kpis) => number) => {
      const xs = runs.filter((r) => r.policy === id).map((r) => get(r.kpis));
      return xs.reduce((s, x) => s + x, 0) / (xs.length || 1);
    };
    return { pol, mean, seeds: new Set(runs.map((r) => r.seed)).size };
  }, [runs]);
  const faults = sim.kernel.manifest.scenario.faults.length;

  return (
    <>
      <p className="hint">
        Runs each policy headlessly in a worker on identical demand: same seeds, same {faults} injected fault{faults === 1 ? '' : 's'}, full{' '}
        {sim.scenario.durationS / 60}-minute shift.
      </p>
      <div className="row wrap">
        {POLICIES.map((p) => (
          <label key={p.id} className="check" title={POLICY_DESC[p.id]}>
            <input type="checkbox" checked={ids.includes(p.id)} onChange={(e) => setIds(e.target.checked ? [...ids, p.id] : ids.filter((x) => x !== p.id))} />
            {p.name}
          </label>
        ))}
      </div>
      <div className="row">
        <label>
          Replications
          <select value={reps} onChange={(e) => setReps(+e.target.value)}>
            {[1, 3, 5].map((n) => (
              <option key={n} value={n}>
                {n} seed{n > 1 ? 's' : ''}
              </option>
            ))}
          </select>
        </label>
        <button className="btn primary grow end" disabled={prog !== null || ids.length === 0} onClick={start}>
          {prog !== null ? `Running… ${Math.round(prog * 100)}%` : 'Run comparison'}
        </button>
      </div>
      {prog !== null && (
        <div className="progress">
          <i style={{ width: `${prog * 100}%` }} />
        </div>
      )}
      {table.pol.length > 0 && (
        <>
          <table className="cmp">
            <thead>
              <tr>
                <th>Mean of {table.seeds} seed{table.seeds > 1 ? 's' : ''}</th>
                {table.pol.map((id) => (
                  <th key={id}>{policyById(id).name}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {CMP_ROWS.map((row) => {
                const base = table.mean(table.pol[0], row.get);
                return (
                  <tr key={row.label}>
                    <td>{row.label}</td>
                    {table.pol.map((id, i) => {
                      const v = table.mean(id, row.get);
                      const pct = base ? (100 * (v - base)) / base : 0;
                      const good = row.better !== 0 && Math.abs(pct) >= 0.5 ? (pct > 0 ? 1 : -1) === row.better : null;
                      return (
                        <td key={id}>
                          {v.toFixed(row.digits)}
                          {i > 0 && row.better !== 0 && (
                            <em className={good === null ? '' : good ? 'up' : 'dn'}>
                              {pct >= 0 ? '+' : ''}
                              {pct.toFixed(1)}%
                            </em>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="hint">
            Percentages are relative to {policyById(table.pol[0]).name}. Results are for this synthetic terminal and these seeds only; {runs.length} runs took{' '}
            {(runs.reduce((s, r) => s + r.wallMs, 0) / 1000).toFixed(1)} s of compute.
          </p>
        </>
      )}
    </>
  );
}

function Evidence({ kp }: { kp: Kpis }) {
  const k = sim.kernel;
  const download = () => {
    const blob = new Blob([JSON.stringify(sim.evidence(), null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `evidence-${sim.policy.id}-seed${sim.scenario.seed}-${k.traceHash}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const load = async (file?: File) => {
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const m: Manifest = data.manifest ?? data;
      if (m.schema !== 'apys.manifest/1') throw new Error('not a run manifest');
      sim.reset(m);
      sim.notify(`Loaded manifest "${m.label}" with ${m.scenario.faults.length} scheduled fault(s).`);
    } catch (err) {
      sim.notify(`Could not load file: ${(err as Error).message}`);
    }
  };
  const m = k.manifest;
  return (
    <>
      <div className="stats">
        <Stat label="Trace hash" value={kp.hash} />
        <Stat label="Ticks executed" value={k.tick.toLocaleString()} unit={` @ ${TPS} Hz`} />
      </div>
      <button className="btn wide primary" onClick={download}>
        Download evidence bundle (.json)
      </button>
      <label className="btn wide file">
        Load a manifest or bundle…
        <input type="file" accept=".json" onChange={(e) => load(e.target.files?.[0])} />
      </label>
      <p className="hint">Rerun the downloaded bundle without any rendering; it must reproduce the same hash:</p>
      <pre className="code">npm run headless -- evidence.json</pre>
      <h4>Decision ownership in this run</h4>
      <ul className="plain">
        {Object.entries(m.ownership).map(([key, v]) => (
          <li key={key}>
            <b>{key}</b> {v}
          </li>
        ))}
      </ul>
      <h4>Manifest</h4>
      <pre className="code tall">{JSON.stringify({ ...m, ownership: undefined }, null, 1)}</pre>
    </>
  );
}

// ---------------------------------------------------------------------------

function Timeline() {
  const k = sim.kernel;
  const total = sim.scenario.durationS * TPS;
  const W = 1000;
  const H = 54;
  const series = k.series;
  const max = Math.max(60, ...series.map((p) => p.rate)) * 1.1;
  let path = `M0,${H}`;
  for (const p of series) path += ` L${((p.t * TPS) / total) * W},${H - (p.rate / max) * H}`;
  if (series.length) path += ` L${((series[series.length - 1].t * TPS) / total) * W},${H} Z`;
  const marks = k.log.filter((e) => e.sev === 2 || e.type === 'delay' || e.type === 'recovery');
  const x = (sim.viewTick / total) * W;
  return (
    <footer className="timeline">
      <div className="tlHead">
        <b>Timeline</b>
        <span>throughput (moves/h, 5-min window)</span>
        <span className="key">
          <i className="m fault" /> fault <i className="m delay" /> stop over 60 s <i className="m dead" /> deadlock / recovery
        </span>
        <span className="grow" />
        <span>drag to replay any recorded moment</span>
      </div>
      <div className="tlBody">
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
          <rect x={0} y={0} width={(sim.lastTick / total) * W} height={H} className="rec" />
          <path d={path} className="area" />
          {marks.map((e, i) => (
            <line
              key={i}
              x1={(e.tick / total) * W}
              x2={(e.tick / total) * W}
              y1={e.type === 'delay' ? H * 0.55 : 0}
              y2={H}
              className={e.type === 'delay' ? 'delay' : e.type === 'deadlock' || e.type === 'recovery' ? 'dead' : 'fault'}
            />
          ))}
          <line x1={x} x2={x} y1={0} y2={H} className="cursor" />
        </svg>
        <input type="range" min={0} max={total} value={Math.round(sim.viewTick)} onChange={(e) => sim.seek(+e.target.value)} />
      </div>
    </footer>
  );
}
