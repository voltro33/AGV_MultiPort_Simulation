// Versioned semantic terminal package and its compiler.
//
// The package is the single declarative source for the yard: lanes, lay-bys
// (service pads, chargers, depots), storage blocks, cranes and the vehicle
// type. `compileTerminal` derives the planning topology (lane graph, junction
// conflict zones, pad stop points) and validates it before any run starts.
// The 3D viewer reads the same compiled model, so moving a mesh can never
// change operational capacity.
//
// Frame: SI units. x east along the quay, y south (inland), origin at the
// quay edge. The viewer maps (x, y) -> three.js (x, z).

export interface VehicleSpec {
  type: string;
  length: number;
  width: number;
  /** Half the distance between the two path-tracking points (all-wheel steer). */
  track: number;
  vEmpty: number;
  vLoaded: number;
  vLayby: number;
  vTurn: number;
  accel: number;
  decel: number;
  emergency: number;
  jerk: number;
  minGap: number;
  batteryKwh: number;
  /** State of charge consumed per metre (% of capacity). */
  consEmpty: number;
  consLoaded: number;
  /** Auxiliary draw, % per second. */
  idleDraw: number;
  /** Charge rate, % per second. */
  chargeRate: number;
  socLow: number;
  socTarget: number;
}

export interface HLane {
  id: string;
  y: number;
  dir: 1 | -1;
  x0: number;
  x1: number;
}
export interface VLane {
  id: string;
  x: number;
  dir: 1 | -1;
  y0: number;
  y1: number;
}
export type LayByKind = 'qc' | 'yard' | 'charger' | 'depot';
export interface LayByDef {
  name: string;
  lane: string;
  side: 1 | -1;
  u0: number;
  u1: number;
  kind: LayByKind;
  resource: string;
}
export interface BlockDef {
  id: string;
  x: number;
  y: number;
  bays: number;
  rows: number;
  maxTiers: number;
}
export interface QCDef {
  id: string;
  layby: string;
  vessel: string;
}
export interface VesselDef {
  id: string;
  name: string;
  x0: number;
  x1: number;
}

export interface TerminalPackage {
  schema: 'apys.terminal/1';
  id: string;
  name: string;
  version: string;
  units: { length: 'm'; time: 's'; angle: 'rad' };
  frame: string;
  land: { x0: number; x1: number; y0: number; y1: number };
  junctionClearance: number;
  laybyOffset: number;
  hLanes: HLane[];
  vLanes: VLane[];
  laybys: LayByDef[];
  blocks: BlockDef[];
  quayCranes: QCDef[];
  vessels: VesselDef[];
  vehicle: VehicleSpec;
}

// ---------------------------------------------------------------------------
// Compiled model

export type EdgeKind = 'main' | 'in' | 'pad' | 'out';

export interface YNode {
  id: number;
  x: number;
  y: number;
  inE: number[];
  outE: number[];
  /** Conflict zone: needs an exclusive reservation to traverse. */
  junction: boolean;
}
export interface YEdge {
  id: number;
  a: number;
  b: number;
  len: number;
  ux: number;
  uy: number;
  speed: number;
  kind: EdgeKind;
  lane: string;
  layby: number;
  /** Free-flow traversal time, s. */
  free: number;
}
export interface LayBy {
  id: number;
  name: string;
  kind: LayByKind;
  resource: string;
  /** Index of the owning crane (QC or yard crane); -1 for chargers/depots. */
  res: number;
  eIn: number;
  eMid: number;
  eOut: number;
  nodeD: number;
  nodeM: number;
  stopS: number;
  stopX: number;
  stopY: number;
  cap: number;
  side: 1 | -1;
}
export interface Block {
  idx: number;
  id: string;
  x: number;
  y: number;
  w: number;
  d: number;
  bays: number;
  rows: number;
  maxTiers: number;
  bayPitch: number;
  rowPitch: number;
  laybys: number[];
}
export interface QC {
  idx: number;
  id: string;
  x: number;
  layby: number;
  vessel: number;
}
export interface Issue {
  level: 'error' | 'warn';
  msg: string;
}
export interface Yard {
  pkg: TerminalPackage;
  nodes: YNode[];
  edges: YEdge[];
  laybys: LayBy[];
  blocks: Block[];
  qcs: QC[];
  issues: Issue[];
  checks: number;
  /** All-pairs free-flow time between nodes (row-major n x n). */
  staticTime: Float64Array;
  spawnSlots: { layby: number; s: number }[];
}

export const TURN_PENALTY = 4;
export const JUNCTION_PENALTY = 1.5;

// ---------------------------------------------------------------------------
// Default terminal package

export function buildTerminalPackage(): TerminalPackage {
  const vx = [20, 200, 380, 560];
  const hy = [20, 52, 92, 132, 172, 212];
  const hLanes: HLane[] = hy.map((y, i) => ({
    id: `H${i}`,
    y,
    dir: i % 2 === 0 ? 1 : -1,
    x0: vx[0],
    x1: vx[vx.length - 1],
  }));
  const vLanes: VLane[] = vx.map((x, i) => ({
    id: `V${i}`,
    x,
    dir: i % 2 === 0 ? -1 : 1,
    y0: hy[0],
    y1: hy[hy.length - 1],
  }));

  const laybys: LayByDef[] = [];
  const blocks: BlockDef[] = [];
  const quayCranes: QCDef[] = [];
  const rowNames = ['A', 'B', 'C', 'D'];
  const blockY = [57.5, 102.5, 137.5, 182.5];
  const padLane: { lane: string; side: 1 | -1 }[] = [
    { lane: 'H2', side: -1 },
    { lane: 'H2', side: 1 },
    { lane: 'H4', side: -1 },
    { lane: 'H4', side: 1 },
  ];

  let qcN = 0;
  let chN = 0;
  for (let c = 0; c < vx.length - 1; c++) {
    const s = vx[c];
    const slots: [number, number][] = [
      [s + 14, s + 80],
      [s + 100, s + 166],
    ];
    // Quay crane transfer pads under the cranes (north side of the quay lane).
    for (const [u0, u1] of slots) {
      qcN++;
      const id = `QC${qcN}`;
      laybys.push({ name: `${id}-pad`, lane: 'H0', side: -1, u0, u1, kind: 'qc', resource: id });
      quayCranes.push({ id, layby: `${id}-pad`, vessel: qcN <= 3 ? 'VSL-A' : 'VSL-B' });
    }
    // One FIFO holding/depot track per highway segment.
    laybys.push({
      name: `DEPOT-${c + 1}`,
      lane: 'H1',
      side: -1,
      u0: s + 14,
      u1: s + 166,
      kind: 'depot',
      resource: `DEPOT-${c + 1}`,
    });
    // Storage blocks and their transfer pads.
    for (let r = 0; r < 4; r++) {
      const id = `${rowNames[r]}${c + 1}`;
      blocks.push({ id, x: s + 18.1, y: blockY[r], bays: 23, rows: 9, maxTiers: 5 });
      slots.forEach(([u0, u1], k) => {
        laybys.push({
          name: `${id}-${k === 0 ? 'W' : 'E'}`,
          lane: padLane[r].lane,
          side: padLane[r].side,
          u0,
          u1,
          kind: 'yard',
          resource: id,
        });
      });
    }
    // Chargers along the southern road.
    for (const [u0, u1] of slots) {
      chN++;
      laybys.push({ name: `CH${chN}`, lane: 'H5', side: 1, u0, u1, kind: 'charger', resource: `CH${chN}` });
    }
  }

  return {
    schema: 'apys.terminal/1',
    id: 'synthetic-terminal-01',
    name: 'Synthetic Reference Terminal',
    version: '1.0.0',
    units: { length: 'm', time: 's', angle: 'rad' },
    frame: 'x east along quay, y south (inland), origin on quay edge; SI units',
    land: { x0: 0, x1: 580, y0: 0, y1: 232 },
    junctionClearance: 12,
    laybyOffset: 6,
    hLanes,
    vLanes,
    laybys,
    blocks,
    quayCranes,
    vessels: [
      { id: 'VSL-A', name: 'MV Northern Aurora', x0: 42, x1: 296 },
      { id: 'VSL-B', name: 'MV Pacific Meridian', x0: 310, x1: 566 },
    ],
    vehicle: {
      type: 'AGV-60 (all-wheel-steer, synthetic)',
      length: 14,
      width: 3,
      track: 5.5,
      vEmpty: 6,
      vLoaded: 5,
      vLayby: 3,
      vTurn: 3,
      accel: 0.7,
      decel: 1.0,
      emergency: 2.5,
      jerk: 1.2,
      minGap: 2.5,
      batteryKwh: 120,
      consEmpty: 0.0042,
      consLoaded: 0.0065,
      idleDraw: 0.0015,
      chargeRate: 0.28,
      socLow: 24,
      socTarget: 88,
    },
  };
}

// ---------------------------------------------------------------------------
// Compiler

export function compileTerminal(pkg: TerminalPackage): Yard {
  const nodes: YNode[] = [];
  const edges: YEdge[] = [];
  const index = new Map<string, number>();
  const issues: Issue[] = [];
  let checks = 0;
  const veh = pkg.vehicle;
  const CLEAR = pkg.junctionClearance;

  const nodeAt = (x: number, y: number): number => {
    const k = `${Math.round(x * 100)},${Math.round(y * 100)}`;
    let id = index.get(k);
    if (id === undefined) {
      id = nodes.length;
      nodes.push({ id, x, y, inE: [], outE: [], junction: false });
      index.set(k, id);
    }
    return id;
  };
  const addEdge = (a: number, b: number, kind: EdgeKind, lane: string, layby = -1): number => {
    const na = nodes[a];
    const nb = nodes[b];
    const dx = nb.x - na.x;
    const dy = nb.y - na.y;
    const len = Math.sqrt(dx * dx + dy * dy);
    const speed = kind === 'main' ? veh.vEmpty : veh.vLayby;
    const id = edges.length;
    edges.push({
      id,
      a,
      b,
      len,
      ux: dx / len,
      uy: dy / len,
      speed,
      kind,
      lane,
      layby,
      free: len / Math.min(speed, veh.vLoaded + 0.5),
    });
    na.outE.push(id);
    nb.inE.push(id);
    return id;
  };

  // Main lanes, split at every crossing and lay-by connection point.
  for (const h of pkg.hLanes) {
    const xs = new Set<number>([h.x0, h.x1]);
    for (const v of pkg.vLanes) if (v.x >= h.x0 && v.x <= h.x1 && h.y >= v.y0 && h.y <= v.y1) xs.add(v.x);
    for (const lb of pkg.laybys) if (lb.lane === h.id) (xs.add(lb.u0), xs.add(lb.u1));
    const pts = [...xs].sort((a, b) => (h.dir > 0 ? a - b : b - a));
    for (let i = 0; i + 1 < pts.length; i++) addEdge(nodeAt(pts[i], h.y), nodeAt(pts[i + 1], h.y), 'main', h.id);
  }
  for (const v of pkg.vLanes) {
    const ys = new Set<number>([v.y0, v.y1]);
    for (const h of pkg.hLanes) if (h.y >= v.y0 && h.y <= v.y1 && v.x >= h.x0 && v.x <= h.x1) ys.add(h.y);
    const pts = [...ys].sort((a, b) => (v.dir > 0 ? a - b : b - a));
    for (let i = 0; i + 1 < pts.length; i++) addEdge(nodeAt(v.x, pts[i]), nodeAt(v.x, pts[i + 1]), 'main', v.id);
  }

  // Lay-bys: diverge D -> A -> B -> merge M, offset to one side of the lane.
  const laybys: LayBy[] = [];
  const taper = 11;
  for (const def of pkg.laybys) {
    const lane = pkg.hLanes.find((h) => h.id === def.lane);
    checks++;
    if (!lane) {
      issues.push({ level: 'error', msg: `Lay-by ${def.name} references unknown lane ${def.lane}` });
      continue;
    }
    const up = lane.dir > 0 ? def.u0 : def.u1;
    const down = lane.dir > 0 ? def.u1 : def.u0;
    const yo = lane.y + def.side * pkg.laybyOffset;
    const D = nodeAt(up, lane.y);
    const M = nodeAt(down, lane.y);
    const A = nodeAt(up + lane.dir * taper, yo);
    const B = nodeAt(down - lane.dir * taper, yo);
    const id = laybys.length;
    const eIn = addEdge(D, A, 'in', def.lane, id);
    const eMid = addEdge(A, B, 'pad', def.lane, id);
    const eOut = addEdge(B, M, 'out', def.lane, id);
    const stopS = edges[eMid].len - 9;
    const cap = 1 + Math.floor((stopS - 5) / (veh.length + veh.minGap));
    laybys.push({
      id,
      name: def.name,
      kind: def.kind,
      resource: def.resource,
      res: -1,
      eIn,
      eMid,
      eOut,
      nodeD: D,
      nodeM: M,
      stopS,
      stopX: nodes[A].x + lane.dir * stopS,
      stopY: yo,
      cap: def.kind === 'depot' ? cap - 1 : cap,
      side: def.side,
    });
  }

  for (const n of nodes) n.junction = n.inE.length > 1 || n.outE.length > 1;

  // Storage blocks and cranes.
  const blocks: Block[] = pkg.blocks.map((b, idx) => {
    const bayPitch = 6.25;
    const rowPitch = 2.64;
    const lbs = laybys.filter((l) => l.kind === 'yard' && l.resource === b.id).sort((p, q) => p.stopX - q.stopX);
    for (const l of lbs) l.res = idx;
    checks++;
    if (lbs.length === 0) issues.push({ level: 'error', msg: `Block ${b.id} has no reachable transfer pad` });
    return {
      idx,
      id: b.id,
      x: b.x,
      y: b.y,
      w: b.bays * bayPitch,
      d: b.rows * rowPitch,
      bays: b.bays,
      rows: b.rows,
      maxTiers: b.maxTiers,
      bayPitch,
      rowPitch,
      laybys: lbs.map((l) => l.id),
    };
  });
  const qcs: QC[] = [];
  pkg.quayCranes.forEach((q, idx) => {
    const lb = laybys.find((l) => l.name === q.layby);
    checks++;
    if (!lb) {
      issues.push({ level: 'error', msg: `Quay crane ${q.id} references unknown pad ${q.layby}` });
      return;
    }
    lb.res = idx;
    qcs.push({ idx, id: q.id, x: lb.stopX, layby: lb.id, vessel: Math.max(0, pkg.vessels.findIndex((v) => v.id === q.vessel)) });
  });

  // ---- Validators -------------------------------------------------------
  for (const n of nodes) {
    checks++;
    if (n.inE.length === 0 || n.outE.length === 0)
      issues.push({ level: 'error', msg: `Dead-end node at (${n.x}, ${n.y})` });
  }
  for (const e of edges) {
    checks++;
    if (e.len < veh.track + 1)
      issues.push({ level: 'error', msg: `Edge ${e.id} on ${e.lane} is shorter than the vehicle tracking base` });
  }
  for (const lb of laybys) {
    const inLen = edges[lb.eIn].len;
    const midLen = edges[lb.eMid].len;
    const outLen = edges[lb.eOut].len;
    checks += 3;
    if (inLen + lb.stopS - veh.length / 2 < CLEAR)
      issues.push({ level: 'error', msg: `${lb.name}: stopped vehicle would overhang the diverge zone` });
    if (midLen - lb.stopS - veh.length / 2 + outLen < CLEAR)
      issues.push({ level: 'error', msg: `${lb.name}: stopped vehicle would overhang the merge zone` });
    if (lb.cap < 1) issues.push({ level: 'error', msg: `${lb.name}: no holding capacity` });
    checks++;
    if (lb.kind !== 'depot' && lb.cap < 2)
      issues.push({ level: 'warn', msg: `${lb.name}: no queue slot; waiting vehicles will hold the main lane` });
  }
  // Lay-by turn-in angle (turning envelope proxy).
  for (const lb of laybys) {
    const e = edges[lb.eIn];
    const m = edges[lb.eMid];
    checks++;
    if (e.ux * m.ux + e.uy * m.uy < 0.8)
      issues.push({ level: 'warn', msg: `${lb.name}: taper angle exceeds the comfortable turning envelope` });
  }
  // Blocks must not overlap drivable lanes.
  for (const b of blocks) {
    for (const e of edges) {
      const na = nodes[e.a];
      const nb = nodes[e.b];
      const minX = Math.min(na.x, nb.x) - 2;
      const maxX = Math.max(na.x, nb.x) + 2;
      const minY = Math.min(na.y, nb.y) - 2;
      const maxY = Math.max(na.y, nb.y) + 2;
      if (minX < b.x + b.w && maxX > b.x && minY < b.y + b.d && maxY > b.y) {
        issues.push({ level: 'error', msg: `Block ${b.id} overlaps lane edge ${e.id} (${e.lane})` });
        break;
      }
    }
    checks++;
  }
  // Strong connectivity of the through-traffic graph.
  checks++;
  const closed = new Uint8Array(edges.length);
  if (!isStronglyConnected({ nodes, edges }, closed))
    issues.push({ level: 'error', msg: 'Lane graph is not strongly connected' });

  // All-pairs free-flow times.
  const n = nodes.length;
  const staticTime = new Float64Array(n * n);
  const dist = new Float64Array(n);
  const prev = new Int32Array(n);
  const freeCost = new Float32Array(edges.length);
  for (const e of edges) freeCost[e.id] = e.free;
  const partial = { nodes, edges } as Pick<Yard, 'nodes' | 'edges'>;
  for (let s = 0; s < n; s++) {
    dijkstra(partial, s, freeCost, closed, dist, prev);
    staticTime.set(dist, s * n);
  }
  // Every pad must be reachable from every other pad.
  for (const a of laybys) {
    for (const b of laybys) {
      if (a === b) continue;
      checks++;
      if (!isFinite(staticTime[a.nodeM * n + b.nodeD]))
        issues.push({ level: 'error', msg: `${b.name} is unreachable from ${a.name}` });
    }
  }

  // Initial parking order: depot tracks first, then chargers, then yard pads.
  const spawnSlots: { layby: number; s: number }[] = [];
  const pitch = veh.length + veh.minGap;
  const depots = laybys.filter((l) => l.kind === 'depot');
  const maxCap = Math.max(...depots.map((d) => d.cap));
  for (let i = 0; i < maxCap; i++)
    for (const d of depots) if (i < d.cap) spawnSlots.push({ layby: d.id, s: d.stopS - i * pitch });
  for (const l of laybys) if (l.kind === 'charger') spawnSlots.push({ layby: l.id, s: l.stopS });
  for (const l of laybys) if (l.kind === 'yard') spawnSlots.push({ layby: l.id, s: l.stopS });

  return { pkg, nodes, edges, laybys, blocks, qcs, issues, checks, staticTime, spawnSlots };
}

// ---------------------------------------------------------------------------
// Graph utilities

type Graph = Pick<Yard, 'nodes' | 'edges'>;

/** Through-traffic connectivity (lay-by entries are not through routes). */
export function isStronglyConnected(g: Graph, closed: Uint8Array): boolean {
  const mainNodes = new Set<number>();
  for (const e of g.edges)
    if (e.kind === 'main') {
      mainNodes.add(e.a);
      mainNodes.add(e.b);
    }
  const start = g.edges.find((e) => e.kind === 'main' && !closed[e.id])?.a;
  if (start === undefined) return false;
  const reach = (forward: boolean): Set<number> => {
    const seen = new Set<number>([start]);
    const stack = [start];
    while (stack.length) {
      const u = stack.pop()!;
      const list = forward ? g.nodes[u].outE : g.nodes[u].inE;
      for (const id of list) {
        const e = g.edges[id];
        if (e.kind !== 'main' || closed[id]) continue;
        const w = forward ? e.b : e.a;
        if (!seen.has(w)) {
          seen.add(w);
          stack.push(w);
        }
      }
    }
    return seen;
  };
  const f = reach(true);
  const b = reach(false);
  for (const nd of mainNodes) if (!f.has(nd) || !b.has(nd)) return false;
  return true;
}

// Reusable binary heap for Dijkstra.
const heapNode: number[] = [];
const heapKey: number[] = [];
function heapPush(node: number, key: number): void {
  let i = heapNode.length;
  heapNode.push(node);
  heapKey.push(key);
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (heapKey[p] <= key) break;
    heapNode[i] = heapNode[p];
    heapKey[i] = heapKey[p];
    i = p;
  }
  heapNode[i] = node;
  heapKey[i] = key;
}
function heapPop(): number {
  const top = heapNode[0];
  const lastN = heapNode.pop()!;
  const lastK = heapKey.pop()!;
  const n = heapNode.length;
  if (n > 0) {
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= n) break;
      if (c + 1 < n && heapKey[c + 1] < heapKey[c]) c++;
      if (heapKey[c] >= lastK) break;
      heapNode[i] = heapNode[c];
      heapKey[i] = heapKey[c];
      i = c;
    }
    heapNode[i] = lastN;
    heapKey[i] = lastK;
  }
  return top;
}

/**
 * Shortest travel time from `from` to every node. Lay-by entry edges are
 * excluded: a pad lane is only entered by a vehicle whose destination it is.
 * `prev` receives the incoming edge id per node (-1 when unreached).
 */
export function dijkstra(
  g: Graph,
  from: number,
  cost: ArrayLike<number>,
  closed: Uint8Array,
  dist: Float64Array,
  prev: Int32Array,
  avoidEdge = -1,
): void {
  dist.fill(Infinity);
  prev.fill(-1);
  heapNode.length = 0;
  heapKey.length = 0;
  dist[from] = 0;
  heapPush(from, 0);
  while (heapNode.length) {
    const key = heapKey[0];
    const u = heapPop();
    if (key > dist[u]) continue;
    const node = g.nodes[u];
    const pe = prev[u] >= 0 ? g.edges[prev[u]] : null;
    for (const id of node.outE) {
      const e = g.edges[id];
      if (e.kind === 'in' || closed[id]) continue;
      let c = cost[id];
      if (id === avoidEdge) c += 600;
      if (node.junction) c += JUNCTION_PENALTY;
      if (pe && pe.ux * e.ux + pe.uy * e.uy < 0.9) c += TURN_PENALTY;
      const nd = key + c;
      if (nd < dist[e.b]) {
        dist[e.b] = nd;
        prev[e.b] = id;
        heapPush(e.b, nd);
      }
    }
  }
}

export function pathEdges(g: Graph, prev: Int32Array, from: number, to: number): number[] | null {
  const out: number[] = [];
  let u = to;
  let guard = 0;
  while (u !== from) {
    const e = prev[u];
    if (e < 0 || guard++ > 10000) return null;
    out.push(e);
    u = g.edges[e].a;
  }
  out.reverse();
  return out;
}
