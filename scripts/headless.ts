// Headless runner.
//
//   npm run headless                                 default scenario, all policies
//   npm run headless -- evidence.json                rerun a saved manifest / evidence bundle and verify its trace hash
//   npm run headless -- --policy optimized --fleet 30 --seed 7 --minutes 30
//   npm run headless -- --fault lane:120:300 --fault crane:2:240@600
//
// No rendering is involved: the same kernel that drives the 3D viewer runs
// here, and for a given manifest it must reproduce the same trace hash.

import { readFileSync } from 'node:fs';
import { POLICIES, defaultScenario, makeManifest, policyById, runHeadless, type EvidenceBundle, type RunResult } from '../src/sim/manifest';
import { buildTerminalPackage, compileTerminal } from '../src/sim/terminal';
import { SHARE_LABELS, TPS, type FaultKind, type Manifest } from '../src/sim/types';

const args = process.argv.slice(2);
const yard = compileTerminal(buildTerminalPackage());

const errors = yard.issues.filter((i) => i.level === 'error');
console.log(
  `Terminal ${yard.pkg.id} v${yard.pkg.version}: ${yard.nodes.length} nodes, ${yard.edges.length} edges, ${yard.laybys.length} lay-bys; ` +
    `${yard.checks} validation checks, ${errors.length} errors, ${yard.issues.length - errors.length} warnings`,
);
for (const i of yard.issues) console.log(`  [${i.level}] ${i.msg}`);
if (errors.length) process.exit(1);

function fmt(n: number, d = 1): string {
  return n.toFixed(d);
}

function report(r: RunResult): void {
  const k = r.kpis;
  const m = r.manifest;
  console.log(`\n=== ${m.policy.name} | seed ${m.scenario.seed} | fleet ${m.scenario.fleet} | ${fmt(k.simS / 60, 0)} min simulated ===`);
  console.log(`  moves completed      ${k.completed}  (${k.discharge} discharge, ${k.load} load)   throughput ${fmt(k.throughput)} moves/h   backlog ${k.backlog}`);
  console.log(`  QC delay             mean ${fmt(k.qcDelayMean)} s   p95 ${fmt(k.qcDelayP95)} s   late>60s ${fmt(k.latePct)}%   QC starvation ${fmt(k.qcStarvePct)}%`);
  console.log(`  job cycle            ${fmt(k.cycleMean)} s   crane wait ${fmt(k.craneWaitMean)} s`);
  console.log(`  distance             loaded ${fmt(k.distLoadedKm)} km   empty ${fmt(k.distEmptyKm)} km (${fmt(k.emptyPct)}%)   energy ${fmt(k.kwhPerMove, 2)} kWh/move`);
  console.log(`  fleet time           ${k.share.map((s, i) => `${SHARE_LABELS[i]} ${fmt(100 * s, 0)}%`).join(' · ')}`);
  console.log(`  safety               collisions ${k.collisions}   near misses ${k.nearMisses}   min separation ${fmt(k.minSep, 2)} m   invariant violations ${k.invariantViolations}`);
  console.log(`  traffic              reservation waits ${k.denials}   60s+ stops ${k.delays}   deadlocks ${k.deadlocks} (recovered ${k.recoveries}, interventions ${k.interventions})   reroutes ${k.reroutes}   charges ${k.charges}`);
  console.log(`  planner              ${k.plannerCalls} calls   p50 ${fmt(k.plannerP50, 3)} ms   p95 ${fmt(k.plannerP95, 3)} ms   p99 ${fmt(k.plannerP99, 3)} ms`);
  console.log(`  run                  ${r.ticks} ticks in ${fmt(r.wallMs, 0)} ms  (${fmt(r.ticks / TPS / (r.wallMs / 1000), 0)}x real time)   trace hash ${r.hash}`);
}

const file = args.find((a) => a.endsWith('.json'));
if (file) {
  const data = JSON.parse(readFileSync(file, 'utf8')) as EvidenceBundle | Manifest;
  const manifest = 'manifest' in data ? data.manifest : data;
  const expected = 'result' in data ? data.result.traceHash : undefined;
  if (manifest.terminal.id !== yard.pkg.id || manifest.terminal.version !== yard.pkg.version)
    console.log(`  warning: manifest was recorded on terminal ${manifest.terminal.id} v${manifest.terminal.version}`);
  const r = runHeadless(yard, manifest);
  report(r);
  if (expected) {
    const ok = expected === r.hash;
    console.log(`\n  recorded hash ${expected}\n  replayed hash ${r.hash}\n  ${ok ? 'REPLAY VERIFIED: identical authoritative trace' : 'REPLAY MISMATCH'}`);
    process.exit(ok ? 0 : 2);
  }
} else {
  const get = (name: string): string | undefined => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const scenario = defaultScenario();
  if (get('seed')) scenario.seed = Number(get('seed'));
  if (get('fleet')) scenario.fleet = Number(get('fleet'));
  if (get('minutes')) scenario.durationS = Number(get('minutes')) * 60;
  if (get('rate')) scenario.qcRate = Number(get('rate'));
  // --fault kind:target:durationS[@atS]
  args.forEach((a, i) => {
    if (a !== '--fault' || !args[i + 1]) return;
    const [spec, at] = args[i + 1].split('@');
    const [kind, target, dur] = spec.split(':');
    scenario.faults.push({ atTick: Math.round(Number(at ?? 300) * TPS), kind: kind as FaultKind, target: Number(target), durationS: Number(dur) });
  });
  const only = get('policy');
  const policies = only ? [policyById(only)] : POLICIES;
  const results = policies.map((p) => runHeadless(yard, makeManifest(yard, scenario, p, 'cli')));
  results.forEach(report);
  if (results.length > 1) {
    const base = results[0].kpis;
    console.log('\n=== Comparison against ' + results[0].manifest.policy.name + ' (same demand, same faults) ===');
    for (const r of results.slice(1)) {
      const k = r.kpis;
      const d = (a: number, b: number) => `${a >= b ? '+' : ''}${fmt(b ? (100 * (a - b)) / b : 0)}%`;
      console.log(
        `  ${r.manifest.policy.name.padEnd(10)} throughput ${d(k.throughput, base.throughput)}   QC delay ${d(k.qcDelayMean, base.qcDelayMean)}   ` +
          `QC starvation ${d(k.qcStarvePct, base.qcStarvePct)}   empty km ${d(k.distEmptyKm, base.distEmptyKm)}   kWh/move ${d(k.kwhPerMove, base.kwhPerMove)}`,
      );
    }
  }
}
