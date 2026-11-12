// Batch experiment worker: runs policies headlessly on identical demand
// (same seed, same faults) so comparisons are paired.

import { makeManifest, policyById, runHeadless } from './sim/manifest';
import { buildTerminalPackage, compileTerminal } from './sim/terminal';
import type { Kpis, ScenarioConfig, SeriesPoint } from './sim/types';

export interface CompareRequest {
  scenario: ScenarioConfig;
  policies: string[];
  seeds: number[];
}
export interface CompareRun {
  policy: string;
  seed: number;
  kpis: Kpis;
  series: SeriesPoint[];
  wallMs: number;
}
export type CompareMessage = { type: 'progress'; done: number; total: number } | { type: 'done'; runs: CompareRun[] };

const yard = compileTerminal(buildTerminalPackage());

self.onmessage = (ev: MessageEvent<CompareRequest>) => {
  const { scenario, policies, seeds } = ev.data;
  const runs: CompareRun[] = [];
  const total = policies.length * seeds.length;
  for (const seed of seeds) {
    for (const id of policies) {
      const r = runHeadless(yard, makeManifest(yard, { ...scenario, seed }, policyById(id), 'compare'));
      runs.push({ policy: id, seed, kpis: r.kpis, series: r.series, wallMs: r.wallMs });
      (self as unknown as Worker).postMessage({ type: 'progress', done: runs.length, total } satisfies CompareMessage);
    }
  }
  (self as unknown as Worker).postMessage({ type: 'done', runs } satisfies CompareMessage);
};
