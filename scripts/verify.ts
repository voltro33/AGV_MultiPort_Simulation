// Verification suite (npm run verify).
//
// Checks that the implementation obeys the model:
//   - terminal package compiles with no validation errors
//   - deterministic replay: identical manifests give identical trace hashes
//   - common random numbers: every policy faces the same released demand
//   - container conservation and reservation ownership invariants hold
//   - the independent footprint monitor sees no collision in the nominal suite
//   - injected faults are applied, and illegal commands are rejected with a reason
//   - a fault injected interactively is reproduced by a headless rerun of the saved manifest

import { Kernel } from '../src/sim/kernel';
import { POLICIES, defaultScenario, makeEvidence, makeManifest, runHeadless } from '../src/sim/manifest';
import { buildTerminalPackage, compileTerminal } from '../src/sim/terminal';
import { TPS, type ScenarioConfig } from '../src/sim/types';

let failed = 0;
let passed = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

const yard = compileTerminal(buildTerminalPackage());
console.log('Model validation');
check('terminal package compiles without errors', yard.issues.filter((i) => i.level === 'error').length === 0, `${yard.checks} checks`);

const scenario = (over: Partial<ScenarioConfig>): ScenarioConfig => ({ ...defaultScenario(), durationS: 1800, ...over });

console.log('\nDeterministic replay');
for (const p of POLICIES) {
  const m = makeManifest(yard, scenario({}), p);
  const a = runHeadless(yard, m);
  const b = runHeadless(yard, m);
  check(`${p.name}: identical manifest reproduces the trace hash`, a.hash === b.hash, a.hash);
}
{
  const a = runHeadless(yard, makeManifest(yard, scenario({ seed: 1 }), POLICIES[0]));
  const b = runHeadless(yard, makeManifest(yard, scenario({ seed: 2 }), POLICIES[0]));
  check('different seeds give different traces', a.hash !== b.hash);
}

console.log('\nNominal suite: safety and conservation');
let worstSep = Infinity;
for (const seed of [11, 23, 37]) {
  for (const fleet of [8, 20, 34, 48]) {
    for (const p of POLICIES) {
      const r = runHeadless(yard, makeManifest(yard, scenario({ seed, fleet }), p));
      const k = r.kpis;
      worstSep = Math.min(worstSep, k.minSep);
      const ok = k.collisions === 0 && k.invariantViolations === 0 && k.interventions === 0 && k.completed > 0;
      check(
        `seed ${seed} fleet ${String(fleet).padStart(2)} ${p.name.padEnd(9)}`,
        ok,
        `${k.completed} moves, collisions ${k.collisions}, near ${k.nearMisses}, invariants ${k.invariantViolations}, deadlocks ${k.deadlocks}/${k.recoveries}`,
      );
    }
  }
}
check('minimum footprint separation stays positive', worstSep > 0, `${worstSep.toFixed(2)} m`);

console.log('\nPaired demand');
{
  const rs = POLICIES.map((p) => runHeadless(yard, makeManifest(yard, scenario({ seed: 5 }), p)));
  const k = new Kernel(yard, makeManifest(yard, scenario({ seed: 5 }), POLICIES[0]));
  const k2 = new Kernel(yard, makeManifest(yard, scenario({ seed: 5 }), POLICIES[2]));
  const same = k.jobs.length === k2.jobs.length && k.jobs.every((j, i) => j.type === k2.jobs[i].type && j.block === k2.jobs[i].block && j.pickup === k2.jobs[i].pickup && j.due === k2.jobs[i].due);
  check('every policy is given the identical job list', same, `${k.jobs.length} jobs`);
  check('policies produce distinct outcomes on that demand', new Set(rs.map((r) => r.hash)).size === rs.length);
}

console.log('\nFault injection');
{
  const edge = yard.edges.find((e) => e.lane === 'H3' && e.kind === 'main')!.id;
  const s = scenario({
    faults: [
      { atTick: 300 * TPS, kind: 'lane', target: edge, durationS: 400 },
      { atTick: 420 * TPS, kind: 'crane', target: 1, durationS: 300 },
      { atTick: 500 * TPS, kind: 'vehicle', target: 3, durationS: 180 },
    ],
  });
  for (const p of POLICIES) {
    const k = new Kernel(yard, makeManifest(yard, s, p));
    let enteredWhileClosed = 0;
    const prev = k.vehicles.map((v) => v.edge);
    while (!k.done) {
      k.step();
      for (const v of k.vehicles) {
        if (v.edge !== prev[v.id] && v.edge === edge && k.edgeClosed[edge] && k.tick > 300 * TPS + 400) enteredWhileClosed++;
        prev[v.id] = v.edge;
      }
    }
    const kp = k.kpis();
    const faults = k.log.filter((e) => e.type === 'fault').length;
    check(`${p.name}: 3 faults applied, no collision, conservation holds`, faults === 3 && kp.collisions === 0 && kp.invariantViolations === 0, `${kp.completed} moves, reroutes ${kp.reroutes}`);
    check(`${p.name}: no uncommitted vehicle enters the closed lane`, enteredWhileClosed === 0, `${enteredWhileClosed} entries`);
  }
}
{
  const k = new Kernel(yard, makeManifest(yard, scenario({}), POLICIES[0]));
  const pad = yard.laybys[0].eMid;
  const r1 = k.injectFault('lane', pad, 60);
  check('closing a service pad is rejected with a reason', !r1.ok && r1.reason.length > 0, r1.reason);
  const quay = yard.edges.find((e) => e.lane === 'H0' && e.kind === 'main')!.id;
  const r2 = k.injectFault('lane', quay, 60);
  check('closing a lane with no legal detour is rejected', !r2.ok, r2.reason);
}

console.log('\nInteractive run -> saved manifest -> headless rerun');
{
  const k = new Kernel(yard, makeManifest(yard, scenario({ seed: 99 }), POLICIES[2]));
  const edge = yard.edges.find((e) => e.lane === 'V1' && e.kind === 'main')!.id;
  while (k.tick < 250 * TPS) k.step();
  k.injectFault('lane', edge, 300);
  while (k.tick < 333 * TPS) k.step();
  k.injectFault('crane', 4, 200);
  k.injectFault('vehicle', 7, 120);
  while (k.tick < 1200 * TPS) k.step();
  const bundle = makeEvidence(k, 'verify');
  const r = runHeadless(yard, JSON.parse(JSON.stringify(bundle.manifest)));
  check('rerun from the evidence bundle reproduces the trace hash', r.hash === bundle.result.traceHash, `${bundle.result.traceHash} vs ${r.hash}`);
  check('rerun reproduces the KPIs', r.kpis.completed === bundle.result.kpis.completed && r.kpis.denials === bundle.result.kpis.denials);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
