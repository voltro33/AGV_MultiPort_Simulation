// Human-readable explanations for stopped vehicles.
//
// Works on recorded frames, so the same explanation is available live and in
// replay: every frame stores, per vehicle, why it is not moving and which
// vehicle or resource it is waiting for.

import type { Yard } from './terminal';
import { CP, F, FS, VS, VS_LABEL, WK, type Frame } from './types';

export function vehicleName(id: number): string {
  return `AGV-${String(id + 1).padStart(2, '0')}`;
}

export function nodeName(yard: Yard, id: number): string {
  for (const lb of yard.laybys) {
    if (lb.nodeD === id) return `${lb.name} entry`;
    if (lb.nodeM === id) return `${lb.name} exit`;
  }
  const n = yard.nodes[id];
  if (!n) return `node ${id}`;
  const lanes = new Set<string>();
  for (const e of [...n.inE, ...n.outE]) if (yard.edges[e].kind === 'main') lanes.add(yard.edges[e].lane);
  return `junction ${[...lanes].sort().join('×')}`;
}

export function edgeName(yard: Yard, id: number): string {
  const e = yard.edges[id];
  if (!e) return `edge ${id}`;
  if (e.layby >= 0) return yard.laybys[e.layby].name;
  const a = yard.nodes[e.a];
  return `${e.lane} @ ${e.ux !== 0 ? 'x' : 'y'}=${Math.round(e.ux !== 0 ? a.x + (e.ux * e.len) / 2 : a.y + (e.uy * e.len) / 2)} m`;
}

export function craneNameForLayby(yard: Yard, laybyId: number): string {
  const lb = yard.laybys[laybyId];
  if (!lb) return 'crane';
  return lb.kind === 'qc' ? lb.resource : lb.kind === 'yard' ? `yard crane ${lb.resource}` : lb.name;
}

/** Short reason used in event messages. */
export function waitText(yard: Yard, kind: number, blocker: number, ref: number): string {
  switch (kind) {
    case WK.leader:
      return `queued behind ${vehicleName(blocker)}`;
    case WK.junction:
      return `${nodeName(yard, ref)} is reserved by ${vehicleName(blocker)}`;
    case WK.yield:
      return `yielding ${nodeName(yard, ref)} to ${vehicleName(blocker)} (priority aging)`;
    case WK.space:
      return `no clear space beyond ${nodeName(yard, ref)} (occupied by ${vehicleName(blocker)})`;
    case WK.closed:
      return `lane ${edgeName(yard, ref)} is closed`;
    case WK.craneWait:
      return `waiting for ${craneNameForLayby(yard, ref)}`;
    case WK.service:
      return `in service at ${craneNameForLayby(yard, ref)}`;
    case WK.charging:
      return 'charging';
    case WK.stalled:
      return 'stalled (injected fault)';
    case WK.noRoute:
      return 'no legal route to destination';
    case WK.parked:
      return 'parked, no task';
    default:
      return 'moving';
  }
}

export interface ExplainStep {
  vehicle: number;
  kind: number;
  title: string;
  detail: string;
  /** True for the last link: the root cause of the chain. */
  root: boolean;
}

function craneDetail(yard: Yard, frame: Frame, laybyId: number): string {
  const lb = yard.laybys[laybyId];
  if (!lb) return '';
  const nq = yard.qcs.length;
  if (lb.kind === 'qc') {
    const phase = frame.cranes[lb.res * 3];
    const prog = frame.cranes[lb.res * 3 + 1];
    if (phase === CP.down) return `${lb.resource} is out of service (injected outage)`;
    if (phase === CP.handling) return `${lb.resource} is handing over another container (${Math.round(prog * 100)}%)`;
    if (phase === CP.cycle) return `${lb.resource} is in its vessel-side cycle (${Math.round(prog * 100)}%)`;
    return `${lb.resource} is about to start`;
  }
  if (lb.kind === 'yard') {
    const base = (nq + lb.res) * 3;
    const phase = frame.cranes[base + 1];
    const prog = frame.cranes[base + 2];
    if (phase === CP.cycle) return `Yard crane ${lb.resource} is travelling along the block (${Math.round(prog * 100)}%)`;
    if (phase === CP.handling) return `Yard crane ${lb.resource} is handling a container (${Math.round(prog * 100)}%)`;
    return `Yard crane ${lb.resource} is about to start`;
  }
  return '';
}

/**
 * Follow the wait-for chain from a vehicle to its root cause.
 * Returns one step per vehicle in the chain; a cycle is reported explicitly.
 */
export function explain(yard: Yard, frame: Frame, vid: number): ExplainStep[] {
  const steps: ExplainStep[] = [];
  const seen = new Set<number>();
  let cur = vid;
  const n = frame.veh.length / FS;
  while (cur >= 0 && cur < n && steps.length < 12) {
    const o = cur * FS;
    const kind = frame.veh[o + F.waitKind];
    const blocker = frame.veh[o + F.blocker];
    const ref = frame.veh[o + F.waitRef];
    const state = frame.veh[o + F.state];
    const speed = frame.veh[o + F.v];
    if (seen.has(cur)) {
      steps.push({
        vehicle: cur,
        kind,
        title: `Cycle closes at ${vehicleName(cur)}`,
        detail: 'The wait-for chain loops back on itself. If it persists, the deadlock monitor intervenes.',
        root: true,
      });
      break;
    }
    seen.add(cur);
    let title = '';
    let detail = '';
    let next = -1;
    switch (kind) {
      case WK.leader:
        title = `Queued behind ${vehicleName(blocker)}`;
        detail = 'Safe-following rule: keeps a stopping-distance gap to the vehicle ahead.';
        next = blocker;
        break;
      case WK.junction:
        title = `Waiting for ${nodeName(yard, ref)}`;
        detail = `The conflict zone is reserved by ${vehicleName(blocker)} until its rear has cleared.`;
        next = blocker;
        break;
      case WK.yield:
        title = `Yielding ${nodeName(yard, ref)}`;
        detail = `${vehicleName(blocker)} has waited longer and holds priority (priority aging).`;
        next = blocker;
        break;
      case WK.space:
        title = `Held before ${nodeName(yard, ref)}`;
        detail = `Downstream-space check failed: ${vehicleName(blocker)} occupies the space needed to clear the zone.`;
        next = blocker;
        break;
      case WK.closed:
        title = `Lane closed: ${edgeName(yard, ref)}`;
        detail = 'Entry is blocked by an injected closure; the vehicle is waiting for a legal alternative.';
        break;
      case WK.craneWait:
        title = `Waiting for ${craneNameForLayby(yard, ref)}`;
        detail = craneDetail(yard, frame, ref);
        break;
      case WK.service:
        title = `In service at ${craneNameForLayby(yard, ref)}`;
        detail = craneDetail(yard, frame, ref) || 'Container handover in progress.';
        break;
      case WK.charging:
        title = 'Charging';
        detail = `Battery at ${Math.round(frame.veh[o + F.soc])}%.`;
        break;
      case WK.stalled:
        title = 'Stalled (injected fault)';
        detail = 'The vehicle is immobilised and blocks its lane until the fault clears.';
        break;
      case WK.noRoute:
        title = 'No legal route';
        detail = 'Every route to the destination crosses a closed lane.';
        break;
      case WK.parked:
        title = state === VS.parked ? 'Parked' : 'Idle';
        detail = 'No task assigned.';
        break;
      default:
        title = speed > 0.05 ? `Moving at ${speed.toFixed(1)} m/s` : 'About to move';
        detail = VS_LABEL[state] ?? '';
    }
    steps.push({ vehicle: cur, kind, title, detail, root: next < 0 });
    cur = next;
  }
  return steps;
}
