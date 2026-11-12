// Run manifests, policy presets, headless execution and evidence bundles.

import { Kernel } from './kernel';
import type { Yard } from './terminal';
import { KERNEL_VERSION, TPS, type Kpis, type Manifest, type PolicyConfig, type ScenarioConfig, type SeriesPoint, type SimEvent } from './types';

export const POLICIES: PolicyConfig[] = [
  { id: 'baseline', name: 'Baseline', dispatch: 'fifo', routing: 'static' },
  { id: 'matching', name: 'Matching', dispatch: 'matching', routing: 'static' },
  { id: 'optimized', name: 'Optimized', dispatch: 'matching', routing: 'congestion' },
];

export const POLICY_DESC: Record<string, string> = {
  baseline: 'FIFO job order · nearest available vehicle · static shortest path',
  matching: 'Min-cost matching with pre-assignment · static shortest path',
  optimized: 'Min-cost matching with pre-assignment · congestion-aware routing with rolling replans',
};

export function policyById(id: string): PolicyConfig {
  return POLICIES.find((p) => p.id === id) ?? POLICIES[0];
}

export function defaultScenario(): ScenarioConfig {
  return {
    seed: 2026,
    durationS: 3600,
    fleet: 24,
    qcRate: 34,
    lookahead: 3,
    loadShare: 0.45,
    vesselBDelayS: 420,
    faults: [],
  };
}

export function makeManifest(yard: Yard, scenario: ScenarioConfig, policy: PolicyConfig, label = 'run'): Manifest {
  return {
    schema: 'apys.manifest/1',
    label,
    terminal: { id: yard.pkg.id, version: yard.pkg.version },
    kernel: { version: KERNEL_VERSION, dtMs: 1000 / TPS },
    ownership: {
      assignment: `simulator reference dispatcher (${policy.dispatch})`,
      routing: `simulator reference router (${policy.routing})`,
      motion: 'simulator kinematic controller with timed zone reservations',
      emergency: 'simulator controlled stop',
    },
    scenario: JSON.parse(JSON.stringify(scenario)) as ScenarioConfig,
    policy: { ...policy },
  };
}

export interface RunResult {
  manifest: Manifest;
  kpis: Kpis;
  series: SeriesPoint[];
  hash: string;
  ticks: number;
  wallMs: number;
}

/** Runs a manifest to completion without any rendering. */
export function runHeadless(yard: Yard, manifest: Manifest, onProgress?: (fraction: number) => void): RunResult {
  const k = new Kernel(yard, manifest);
  const total = Math.round(manifest.scenario.durationS * TPS);
  const t0 = performance.now();
  const chunk = Math.max(1, Math.floor(total / 50));
  while (k.tick < total) {
    k.step();
    if (onProgress && k.tick % chunk === 0) onProgress(k.tick / total);
  }
  const kpis = k.kpis();
  return { manifest: k.manifest, kpis, series: k.series, hash: kpis.hash, ticks: k.tick, wallMs: performance.now() - t0 };
}

export interface EvidenceBundle {
  schema: 'apys.evidence/1';
  createdAt: string;
  note: string;
  manifest: Manifest;
  result: { ticks: number; traceHash: string; kpis: Kpis };
  environment: { runtime: string; kernel: string };
  notableEvents: SimEvent[];
}

export function makeEvidence(k: Kernel, runtime: string): EvidenceBundle {
  const kpis = k.kpis();
  const manifest = JSON.parse(JSON.stringify(k.manifest)) as Manifest;
  // The bundle describes the run up to the captured tick.
  manifest.scenario.durationS = k.tick / TPS;
  return {
    schema: 'apys.evidence/1',
    createdAt: new Date().toISOString(),
    note: 'Synthetic benchmark terminal. Rerun headlessly with: npm run headless -- <this file>',
    manifest,
    result: { ticks: k.tick, traceHash: kpis.hash, kpis },
    environment: { runtime, kernel: KERNEL_VERSION },
    notableEvents: k.log.filter((e) => e.sev >= 1).slice(-400),
  };
}
