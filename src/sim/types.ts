// Shared kernel types, state codes and run contracts.

export const DT = 0.1; // traffic integration step, s (10 Hz)
export const TPS = 10; // ticks per simulated second
export const KERNEL_VERSION = '0.1.0';

/** Vehicle activity states. */
export const VS = {
  idle: 0,
  toPickup: 1,
  waitPickup: 2,
  loading: 3,
  toDropoff: 4,
  waitDropoff: 5,
  unloading: 6,
  toPark: 7,
  parked: 8,
  toCharge: 9,
  charging: 10,
} as const;
export const VS_LABEL = [
  'Idle',
  'Approaching pickup',
  'Waiting at pickup',
  'Loading',
  'Loaded travel',
  'Waiting at destination',
  'Unloading',
  'Heading to depot',
  'Parked',
  'Heading to charger',
  'Charging',
];

/** Why a vehicle is not moving. */
export const WK = {
  none: 0,
  leader: 1,
  junction: 2,
  space: 3,
  closed: 4,
  craneWait: 5,
  service: 6,
  charging: 7,
  stalled: 8,
  noRoute: 9,
  parked: 10,
  yield: 11,
} as const;

/** Job lifecycle (explicit state machine). */
export const JS = {
  planned: 0,
  released: 1,
  eligible: 2,
  assigned: 3,
  toPickup: 4,
  waitPickup: 5,
  loading: 6,
  loadedTravel: 7,
  waitDropoff: 8,
  unloading: 9,
  complete: 10,
} as const;
export const JS_LABEL = [
  'Planned',
  'Released',
  'Eligible',
  'Assigned',
  'Approaching pickup',
  'Waiting at pickup',
  'Loading',
  'Loaded travel',
  'Waiting at destination',
  'Unloading',
  'Complete',
];

/** Container custody locations (exactly one at any time). */
export const LOC = { origin: 0, vehicle: 1, destination: 2 } as const;

/** Crane phases recorded for the resource timeline. */
export const CP = { idle: 0, handling: 1, cycle: 2, starved: 3, down: 4 } as const;

export type FaultKind = 'lane' | 'crane' | 'vehicle';
export interface FaultSpec {
  atTick: number;
  kind: FaultKind;
  /** Edge id, quay-crane index, or vehicle id. */
  target: number;
  durationS: number;
}

export interface ScenarioConfig {
  seed: number;
  durationS: number;
  fleet: number;
  /** Quay crane target rate, moves per hour per crane. */
  qcRate: number;
  /** Jobs each quay crane exposes to the dispatcher ahead of time. */
  lookahead: number;
  /** Share of vessel-loading (yard -> quay) jobs. */
  loadShare: number;
  /** Arrival time of the second vessel (activates QC4-6), s. */
  vesselBDelayS: number;
  faults: FaultSpec[];
}

export type DispatchMode = 'fifo' | 'matching';
export type RoutingMode = 'static' | 'congestion';
export interface PolicyConfig {
  id: string;
  name: string;
  dispatch: DispatchMode;
  routing: RoutingMode;
}

export interface Manifest {
  schema: 'apys.manifest/1';
  label: string;
  terminal: { id: string; version: string };
  kernel: { version: string; dtMs: number };
  /** Which component owns each decision in this run. */
  ownership: { assignment: string; routing: string; motion: string; emergency: string };
  scenario: ScenarioConfig;
  policy: PolicyConfig;
}

export interface Job {
  id: number;
  qc: number;
  seq: number;
  /** 0 = discharge (vessel -> yard), 1 = load (yard -> vessel). */
  type: 0 | 1;
  block: number;
  bay: number;
  row: number;
  pickup: number;
  drop: number;
  state: number;
  vehicle: number;
  loc: number;
  color: number;
  due: number;
  tRelease: number;
  tAssign: number;
  tStart: number;
  tPickArr: number;
  tLoaded: number;
  tDropArr: number;
  tDone: number;
  tQc: number;
}

export interface Vehicle {
  id: number;
  name: string;
  edge: number;
  s: number;
  v: number;
  a: number;
  prevEdge: number;
  route: number[];
  ri: number;
  /** Remaining centre-line distance to the final stop of the route. */
  dFinal: number;
  atStop: boolean;
  target: number;
  held: number[];
  heldRem: number[];
  state: number;
  job: number;
  nextJob: number;
  cargo: number;
  soc: number;
  stalledUntil: number;
  idleSince: number;
  wantPark: boolean;
  noRoute: boolean;
  // per-tick scan results
  leader: number;
  gap: number;
  dJ: number;
  iJ: number;
  denyKind: number;
  denyBlocker: number;
  denyRef: number;
  waitSince: number;
  // explanation
  waitKind: number;
  blocker: number;
  waitRef: number;
  stopTicks: number;
  // pose (centre, heading, unit direction)
  x: number;
  y: number;
  h: number;
  dirX: number;
  dirY: number;
  // statistics
  odoLoaded: number;
  odoEmpty: number;
  jobsDone: number;
  energy: number;
}

export interface QCState {
  idx: number;
  startTick: number;
  jobs: number[];
  next: number;
  open: number[];
  queue: number[];
  busyJob: number;
  busyVeh: number;
  t0: number;
  t1: number;
  cyc0: number;
  readyTick: number;
  downUntil: number;
  phase: number;
  moves: number;
}
export interface YCState {
  idx: number;
  x: number;
  fromX: number;
  toX: number;
  queue: number[];
  busyJob: number;
  busyVeh: number;
  t0: number;
  tg: number;
  t1: number;
  phase: number;
  moves: number;
}

export type EvType =
  | 'info'
  | 'release'
  | 'assign'
  | 'pickup'
  | 'loaded'
  | 'drop'
  | 'complete'
  | 'fault'
  | 'faultEnd'
  | 'delay'
  | 'deadlock'
  | 'recovery'
  | 'intervention'
  | 'reroute'
  | 'charge'
  | 'collision'
  | 'nearMiss'
  | 'invariant'
  | 'reject';

export interface SimEvent {
  tick: number;
  type: EvType;
  /** 0 routine, 1 notable, 2 critical. */
  sev: 0 | 1 | 2;
  v: number;
  job: number;
  ref: number;
  msg: string;
}

/** Frame stride and field offsets for recorded vehicle state. */
export const FS = 12;
export const F = {
  x: 0,
  y: 1,
  h: 2,
  v: 3,
  soc: 4,
  state: 5,
  cargo: 6,
  job: 7,
  waitKind: 8,
  blocker: 9,
  waitRef: 10,
  ri: 11,
} as const;

export interface Frame {
  tick: number;
  veh: Float32Array;
  /** Per quay crane: phase, progress, job type. Per yard crane: x, phase, progress. */
  cranes: Float32Array;
  owners: Int16Array;
}

export interface SeriesPoint {
  t: number;
  done: number;
  backlog: number;
  rate: number;
  waiting: number;
  starved: number;
  soc: number;
  speed: number;
}

export interface Kpis {
  simS: number;
  released: number;
  completed: number;
  discharge: number;
  load: number;
  backlog: number;
  throughput: number;
  qcDelayMean: number;
  qcDelayP95: number;
  latePct: number;
  qcStarvePct: number;
  qcUtilPct: number;
  cycleMean: number;
  craneWaitMean: number;
  distLoadedKm: number;
  distEmptyKm: number;
  emptyPct: number;
  energyKwh: number;
  kwhPerMove: number;
  /** Fleet time shares: loaded travel, empty travel, traffic wait, crane wait, service, idle, charging, stalled. */
  share: number[];
  collisions: number;
  nearMisses: number;
  minSep: number;
  denials: number;
  delays: number;
  deadlocks: number;
  recoveries: number;
  interventions: number;
  reroutes: number;
  charges: number;
  invariantViolations: number;
  plannerCalls: number;
  plannerP50: number;
  plannerP95: number;
  plannerP99: number;
  jobsPerVehicleMin: number;
  jobsPerVehicleMax: number;
  hash: string;
}

export const SHARE_LABELS = [
  'Loaded travel',
  'Empty travel',
  'Traffic wait',
  'Crane wait',
  'In service',
  'Idle / parked',
  'Charging',
  'Stalled',
];
