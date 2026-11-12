// Simulation kernel: master clock and physical truth.
//
// Hybrid design. Job releases, service completions and faults are discrete
// events on an integer tick clock; vehicles advance with a fixed 10 Hz motion
// integrator. The kernel owns every state variable, runs without any
// rendering, and is deterministic for a given manifest: the same manifest
// reproduces the same authoritative trace hash in the browser and headlessly.
//
// Step order (documented simultaneous-action semantics):
//   1. scheduled faults   2. discrete events   3. crane service starts
//   4. dispatch / replanning   5. reservations, motion, arrivals
//   6. independent monitors   7. sampling and trace hash

import { edgeName, nodeName, vehicleName, waitText } from './explain';
import { hungarian } from './hungarian';
import { Rng, TraceHash, keyedTri } from './rng';
import {
  JUNCTION_PENALTY,
  TURN_PENALTY,
  dijkstra,
  isStronglyConnected,
  pathEdges,
  type LayBy,
  type Yard,
} from './terminal';
import {
  CP,
  DT,
  F,
  FS,
  JS,
  LOC,
  TPS,
  VS,
  WK,
  type EvType,
  type FaultKind,
  type FaultSpec,
  type Frame,
  type Job,
  type Kpis,
  type Manifest,
  type PolicyConfig,
  type QCState,
  type ScenarioConfig,
  type SeriesPoint,
  type SimEvent,
  type Vehicle,
  type YCState,
} from './types';

const EV_CODE: Record<EvType, number> = {
  info: 1,
  release: 2,
  assign: 3,
  pickup: 4,
  loaded: 5,
  drop: 6,
  complete: 7,
  fault: 8,
  faultEnd: 9,
  delay: 10,
  deadlock: 11,
  recovery: 12,
  intervention: 13,
  reroute: 14,
  charge: 15,
  collision: 16,
  nearMiss: 17,
  invariant: 18,
  reject: 19,
};

interface QEv {
  k: number;
  a: number;
}
const Q_QC_START = 1;
const Q_SVC_QC = 2;
const Q_SVC_YC = 3;
const Q_LANE_OPEN = 4;
const Q_CRANE_UP = 5;
const Q_VEH_UP = 6;

interface Tree {
  stamp: number;
  dist: Float64Array;
  prev: Int32Array;
}

const now = (): number => performance.now();

export class Kernel {
  readonly yard: Yard;
  readonly manifest: Manifest;
  readonly cfg: ScenarioConfig;
  readonly policy: PolicyConfig;

  tick = 0;
  vehicles: Vehicle[] = [];
  jobs: Job[] = [];
  qcs: QCState[] = [];
  ycs: YCState[] = [];

  nodeOwner: Int16Array;
  edgeClosed: Uint8Array;
  /** Smoothed traversal time per edge (congestion estimate). */
  ema: Float32Array;
  heights: Uint8Array[] = [];
  readonly initialHeights: Uint8Array[] = [];

  log: SimEvent[] = [];
  /** Flat [tick, block, slot, delta] records of stack changes. */
  stackLog: number[] = [];
  routeLog: { tick: number; v: number; route: number[] }[] = [];
  /** Per crane (QCs first, then yard cranes): flat [tick, phase] transitions. */
  craneLog: number[][] = [];
  congLog: { tick: number; data: Uint8Array }[] = [];
  series: SeriesPoint[] = [];

  // --- private state -----------------------------------------------------
  private queue = new Map<number, QEv[]>();
  private faultQ = new Map<number, FaultSpec[]>();
  private closedUntil: Int32Array;
  private nodePending: Int16Array;
  private freeCost: Float32Array;
  private edgeCost: Float32Array;
  private cost: Float32Array;
  private costStamp = 1;
  private trees: (Tree | undefined)[] = [];
  private lists: Vehicle[][] = [];
  private usedEdges: number[] = [];
  private pre: number[] = [];
  private needDispatch = true;
  private hash = new TraceHash();
  private readonly L: number;
  private readonly HALF: number;
  private readonly CLEAR: number;
  private readonly mainEdges: number[] = [];

  // metrics
  private released = 0;
  private completed = 0;
  private completedByType = [0, 0];
  private doneTicks: number[] = [];
  private qcLate: number[] = [];
  private cycleSum = 0;
  private craneWaitSum = 0;
  private craneWaitN = 0;
  private cat = new Float64Array(8);
  private qcPhaseTicks: Float64Array[] = [];
  private collisions = 0;
  private nearMisses = 0;
  private minSep = Infinity;
  private contact = new Set<number>();
  private near = new Set<number>();
  private denials = 0;
  private delays = 0;
  private deadlocks = 0;
  private recoveries = 0;
  private interventions = 0;
  private reroutes = 0;
  private charges = 0;
  private invariantViolations = 0;
  private deadlockSeen = new Map<string, number>();
  private plannerSamples: number[] = [];
  private plannerCalls = 0;
  private onVehicle = 0;
  private stackDelta = 0;
  private initialStackSum = 0;

  constructor(yard: Yard, manifest: Manifest) {
    this.yard = yard;
    this.manifest = JSON.parse(JSON.stringify(manifest)) as Manifest;
    this.cfg = this.manifest.scenario;
    this.policy = this.manifest.policy;
    const veh = yard.pkg.vehicle;
    this.L = veh.length;
    this.HALF = veh.length / 2;
    this.CLEAR = yard.pkg.junctionClearance;

    const nE = yard.edges.length;
    const nN = yard.nodes.length;
    this.nodeOwner = new Int16Array(nN).fill(-1);
    this.nodePending = new Int16Array(nN).fill(-1);
    this.edgeClosed = new Uint8Array(nE);
    this.closedUntil = new Int32Array(nE);
    this.freeCost = new Float32Array(nE);
    this.edgeCost = new Float32Array(nE);
    this.ema = new Float32Array(nE);
    for (const e of yard.edges) {
      this.freeCost[e.id] = e.free;
      this.edgeCost[e.id] = e.free;
      this.ema[e.id] = e.free;
      this.lists.push([]);
      if (e.kind === 'main') this.mainEdges.push(e.id);
    }
    this.cost = this.policy.routing === 'congestion' ? this.edgeCost : this.freeCost;

    this.initStacks();
    this.initCranes();
    this.initJobs();
    this.initVehicles();
    for (const f of this.cfg.faults) this.queueFault(f);

    this.buildLists();
    this.findLeaders();
    this.updatePoses();
    this.info(0, `Run initialised: ${this.cfg.fleet} vehicles, policy "${this.policy.name}", seed ${this.cfg.seed}`);
  }

  get timeS(): number {
    return this.tick / TPS;
  }
  get traceHash(): string {
    return this.hash.hex();
  }
  get done(): boolean {
    return this.tick >= this.cfg.durationS * TPS;
  }

  // =======================================================================
  // Initialisation

  private initStacks(): void {
    const rng = new Rng(this.cfg.seed, 'stacks');
    for (const b of this.yard.blocks) {
      const h = new Uint8Array(b.bays * b.rows);
      for (let i = 0; i < h.length; i++) {
        // Leave at least one free tier per stack so discharges always fit.
        h[i] = Math.min(b.maxTiers - 1, Math.floor(rng.tri(0, 2.4, b.maxTiers - 0.01)));
        this.initialStackSum += h[i];
      }
      this.heights.push(h);
      this.initialHeights.push(h.slice());
    }
  }

  private initCranes(): void {
    for (const q of this.yard.qcs) {
      const startTick = q.vessel === 0 ? 10 * TPS : Math.round(this.cfg.vesselBDelayS * TPS);
      this.qcs.push({
        idx: q.idx,
        startTick,
        jobs: [],
        next: 0,
        open: [],
        queue: [],
        busyJob: -1,
        busyVeh: -1,
        t0: 0,
        t1: 0,
        cyc0: 0,
        readyTick: startTick,
        downUntil: 0,
        phase: CP.idle,
        moves: 0,
      });
      this.qcPhaseTicks.push(new Float64Array(5));
      this.craneLog.push([0, CP.idle]);
      this.schedule(startTick, Q_QC_START, q.idx);
    }
    for (const b of this.yard.blocks) {
      const x = b.x + b.w / 2;
      this.ycs.push({ idx: b.idx, x, fromX: x, toX: x, queue: [], busyJob: -1, busyVeh: -1, t0: 0, tg: 0, t1: 0, phase: CP.idle, moves: 0 });
      this.craneLog.push([0, CP.idle]);
    }
  }

  /** Pre-generates the whole demand from the seed so that it is identical for every policy. */
  private initJobs(): void {
    const { cfg, yard } = this;
    const cycleTicks = (3600 / cfg.qcRate) * TPS;
    // Fixed work-list length and one stream per crane: the demand never
    // depends on the run duration, so a shortened rerun sees the same jobs.
    const perQc = 280;
    const vAdd = yard.blocks.map((b) => new Uint8Array(b.bays * b.rows));
    const vRem = yard.blocks.map((b) => new Uint8Array(b.bays * b.rows));
    const nCols = 3;

    for (const qc of this.qcs) {
      const def = yard.qcs[qc.idx];
      const qcCol = Math.min(nCols - 1, Math.floor((def.x - 20) / 180));
      const rng = new Rng(cfg.seed, `demand:${qc.idx}`);
      let type: 0 | 1 = rng.next() < cfg.loadShare ? 1 : 0;
      for (let seq = 0; seq < perQc; seq++) {
        // Runs of the same move type, as when working through a vessel bay.
        if (rng.next() > 0.62) type = rng.next() < cfg.loadShare ? 1 : 0;
        // Storage location: weighted towards blocks behind the crane.
        let block = 0;
        let slot = -1;
        for (let attempt = 0; attempt < 40 && slot < 0; attempt++) {
          let pick = rng.next() * yard.blocks.reduce((s, _b, i) => s + this.blockWeight(i, qcCol), 0);
          for (let i = 0; i < yard.blocks.length; i++) {
            pick -= this.blockWeight(i, qcCol);
            if (pick <= 0) {
              block = i;
              break;
            }
          }
          const b = yard.blocks[block];
          const cand = rng.int(b.bays * b.rows);
          const h0 = this.initialHeights[block][cand];
          if (type === 0 && h0 + vAdd[block][cand] < b.maxTiers) {
            vAdd[block][cand]++;
            slot = cand;
          } else if (type === 1 && h0 - vRem[block][cand] > 0) {
            vRem[block][cand]++;
            slot = cand;
          }
        }
        if (slot < 0) continue;
        const b = yard.blocks[block];
        const bay = Math.floor(slot / b.rows);
        const row = slot % b.rows;
        const bayX = b.x + (bay + 0.5) * b.bayPitch;
        let pad = b.laybys[0];
        for (const id of b.laybys) if (Math.abs(yard.laybys[id].stopX - bayX) < Math.abs(yard.laybys[pad].stopX - bayX)) pad = id;
        const id = this.jobs.length;
        this.jobs.push({
          id,
          qc: qc.idx,
          seq: qc.jobs.length,
          type,
          block,
          bay,
          row,
          pickup: type === 0 ? def.layby : pad,
          drop: type === 0 ? pad : def.layby,
          state: JS.planned,
          vehicle: -1,
          loc: LOC.origin,
          color: rng.int(8),
          due: Math.round(qc.startTick + (qc.jobs.length + 1) * cycleTicks * 1.15),
          tRelease: -1,
          tAssign: -1,
          tStart: -1,
          tPickArr: -1,
          tLoaded: -1,
          tDropArr: -1,
          tDone: -1,
          tQc: -1,
        });
        qc.jobs.push(id);
      }
    }
  }

  private blockWeight(block: number, qcCol: number): number {
    const col = Math.floor(block / 4);
    const d = Math.abs(col - qcCol);
    return d === 0 ? 3 : d === 1 ? 1.6 : 1;
  }

  private initVehicles(): void {
    const { yard, cfg } = this;
    const rng = new Rng(cfg.seed, 'fleet');
    const n = Math.min(cfg.fleet, yard.spawnSlots.length);
    for (let id = 0; id < n; id++) {
      const slot = yard.spawnSlots[id];
      const lb = yard.laybys[slot.layby];
      this.vehicles.push({
        id,
        name: vehicleName(id),
        edge: lb.eMid,
        s: slot.s,
        v: 0,
        a: 0,
        prevEdge: lb.eIn,
        route: [lb.eMid],
        ri: 0,
        dFinal: lb.stopS - slot.s,
        atStop: true,
        target: lb.id,
        held: [],
        heldRem: [],
        state: VS.parked,
        job: -1,
        nextJob: -1,
        cargo: -1,
        soc: rng.range(30, 100),
        stalledUntil: 0,
        idleSince: 0,
        wantPark: false,
        noRoute: false,
        leader: -1,
        gap: Infinity,
        dJ: Infinity,
        iJ: -1,
        denyKind: 0,
        denyBlocker: -1,
        denyRef: -1,
        waitSince: -1,
        waitKind: WK.parked,
        blocker: -1,
        waitRef: -1,
        stopTicks: 0,
        x: 0,
        y: 0,
        h: 0,
        dirX: 1,
        dirY: 0,
        odoLoaded: 0,
        odoEmpty: 0,
        jobsDone: 0,
        energy: 0,
      });
    }
  }

  // =======================================================================
  // Event plumbing

  private schedule(tick: number, k: number, a: number): void {
    const t = Math.max(tick, this.tick);
    let list = this.queue.get(t);
    if (!list) this.queue.set(t, (list = []));
    list.push({ k, a });
  }

  private queueFault(f: FaultSpec): void {
    let list = this.faultQ.get(f.atTick);
    if (!list) this.faultQ.set(f.atTick, (list = []));
    list.push(f);
  }

  private emit(type: EvType, sev: 0 | 1 | 2, msg: string, v = -1, job = -1, ref = -1): void {
    this.log.push({ tick: this.tick, type, sev, v, job, ref, msg });
    this.hash.add4(this.tick, EV_CODE[type], v, job);
  }
  private info(sev: 0 | 1 | 2, msg: string): void {
    this.emit('info', sev, msg);
  }

  // =======================================================================
  // Public control surface

  /**
   * Validates and schedules a fault at the next tick. The fault is appended to
   * the run manifest, so a headless rerun reproduces this exact run.
   */
  injectFault(kind: FaultKind, target: number, durationS: number): { ok: boolean; reason: string } {
    const reject = (reason: string) => {
      this.emit('reject', 1, `Command rejected: ${reason}`);
      return { ok: false, reason };
    };
    if (kind === 'lane') {
      const e = this.yard.edges[target];
      if (!e) return reject('unknown lane segment');
      if (e.kind !== 'main') return reject(`${edgeName(this.yard, target)} is a service pad, not a through lane`);
      if (this.edgeClosed[target]) return reject(`${edgeName(this.yard, target)} is already closed`);
      const trial = this.edgeClosed.slice();
      trial[target] = 1;
      if (!isStronglyConnected(this.yard, trial))
        return reject(`closing ${edgeName(this.yard, target)} would isolate part of the yard (no legal detour)`);
    } else if (kind === 'crane') {
      if (!this.qcs[target]) return reject('unknown quay crane');
    } else if (kind === 'vehicle') {
      const v = this.vehicles[target];
      if (!v) return reject('unknown vehicle');
      if (this.tick < v.stalledUntil) return reject(`${v.name} is already stalled`);
    }
    const spec: FaultSpec = { atTick: this.tick, kind, target, durationS };
    this.cfg.faults.push(spec);
    this.queueFault(spec);
    return { ok: true, reason: '' };
  }

  step(): void {
    const tick = this.tick;

    // 1. faults
    const faults = this.faultQ.get(tick);
    if (faults) {
      this.faultQ.delete(tick);
      for (const f of faults) this.applyFault(f);
    }

    // 2. discrete events
    const evs = this.queue.get(tick);
    if (evs) {
      this.queue.delete(tick);
      for (let i = 0; i < evs.length; i++) this.handle(evs[i]);
    }

    // 3. cranes
    this.startServices();

    // 4. planning
    if (tick % TPS === 0) this.updateCosts();
    if (this.needDispatch || tick % TPS === 0) {
      this.needDispatch = false;
      this.dispatch();
    }
    this.housekeeping();
    if (this.policy.routing === 'congestion') this.periodicReplan();

    // 5. traffic
    this.traffic();

    // 6. monitors
    this.updatePoses();
    this.monitorSeparation();
    if (tick % 20 === 0) this.detectDeadlock();
    if (tick % TPS === 0) this.checkInvariants();
    this.cranePhases();

    // 7. sampling
    if (tick % TPS === 0) {
      for (const v of this.vehicles) {
        this.hash.add(v.edge);
        this.hash.add(Math.round(v.s * 100));
        this.hash.add(Math.round(v.v * 100));
      }
    }
    if (tick % (10 * TPS) === 0) this.sample();
    if (tick % (5 * TPS) === 0) this.sampleCongestion();

    this.tick++;
  }

  // =======================================================================
  // Faults and discrete events

  private applyFault(f: FaultSpec): void {
    const dur = Math.max(1, Math.round(f.durationS * TPS));
    const until = this.tick + dur;
    if (f.kind === 'lane') {
      this.edgeClosed[f.target] = 1;
      this.closedUntil[f.target] = until;
      this.costStamp++;
      this.schedule(until, Q_LANE_OPEN, f.target);
      this.emit('fault', 2, `Lane closed: ${edgeName(this.yard, f.target)} for ${f.durationS} s`, -1, -1, f.target);
      for (const v of this.vehicles) {
        if (v.target < 0) continue;
        let hit = false;
        for (let i = v.ri + 1; i < v.route.length; i++) if (v.route[i] === f.target) hit = true;
        if (hit && this.planRoute(v, v.target)) {
          this.reroutes++;
          this.emit('reroute', 0, `${v.name} rerouted around closed lane`, v.id);
        }
      }
    } else if (f.kind === 'crane') {
      const qc = this.qcs[f.target];
      qc.downUntil = Math.max(qc.downUntil, until);
      this.schedule(until, Q_CRANE_UP, f.target);
      this.emit('fault', 2, `${this.yard.qcs[f.target].id} outage for ${f.durationS} s`, -1, -1, f.target);
    } else {
      const v = this.vehicles[f.target];
      if (!v) return;
      v.stalledUntil = Math.max(v.stalledUntil, until);
      this.schedule(until, Q_VEH_UP, f.target);
      this.emit('fault', 2, `${v.name} stalled for ${f.durationS} s on ${edgeName(this.yard, v.edge)}`, v.id);
    }
  }

  private handle(ev: QEv): void {
    switch (ev.k) {
      case Q_QC_START: {
        const qc = this.qcs[ev.a];
        this.info(1, `${this.yard.qcs[ev.a].id} starts working ${this.yard.pkg.vessels[this.yard.qcs[ev.a].vessel].name}`);
        this.releaseJobs(qc);
        break;
      }
      case Q_SVC_QC:
        this.finishQc(this.qcs[ev.a]);
        break;
      case Q_SVC_YC:
        this.finishYc(this.ycs[ev.a]);
        break;
      case Q_LANE_OPEN:
        if (this.edgeClosed[ev.a] && this.closedUntil[ev.a] <= this.tick) {
          this.edgeClosed[ev.a] = 0;
          this.costStamp++;
          this.emit('faultEnd', 1, `Lane reopened: ${edgeName(this.yard, ev.a)}`, -1, -1, ev.a);
        }
        break;
      case Q_CRANE_UP:
        if (this.qcs[ev.a].downUntil <= this.tick) {
          this.emit('faultEnd', 1, `${this.yard.qcs[ev.a].id} back in service`, -1, -1, ev.a);
          this.needDispatch = true;
        }
        break;
      case Q_VEH_UP:
        if (this.vehicles[ev.a].stalledUntil <= this.tick) this.emit('faultEnd', 1, `${this.vehicles[ev.a].name} recovered`, ev.a);
        break;
    }
  }

  private releaseJobs(qc: QCState): void {
    if (this.tick < qc.startTick) return;
    while (qc.open.length < this.cfg.lookahead && qc.next < qc.jobs.length) {
      const job = this.jobs[qc.jobs[qc.next++]];
      job.state = JS.released;
      job.tRelease = this.tick;
      qc.open.push(job.id);
      this.released++;
      this.emit('release', 0, `Job ${job.id} released (${job.type === 0 ? 'discharge' : 'load'}, ${this.yard.qcs[qc.idx].id} ↔ ${this.yard.blocks[job.block].id})`, -1, job.id);
      this.needDispatch = true;
    }
  }

  // =======================================================================
  // Cranes and custody transfer

  private startServices(): void {
    const tick = this.tick;
    const seed = this.cfg.seed;
    for (const qc of this.qcs) {
      if (qc.busyJob >= 0 || qc.queue.length === 0 || tick < qc.readyTick || tick < qc.downUntil) continue;
      const v = this.vehicles[qc.queue.shift()!];
      const job = this.jobs[v.job];
      const dur = Math.round(keyedTri(seed, `qc:${job.id}`, 14, 20, 30) * TPS);
      qc.busyJob = job.id;
      qc.busyVeh = v.id;
      qc.t0 = tick;
      qc.t1 = tick + dur;
      this.beginHandover(v, job);
      this.schedule(qc.t1, Q_SVC_QC, qc.idx);
    }
    for (const yc of this.ycs) {
      if (yc.busyJob >= 0 || yc.queue.length === 0) continue;
      const v = this.vehicles[yc.queue.shift()!];
      const job = this.jobs[v.job];
      const lb = this.yard.laybys[v.target];
      const travel = Math.round((Math.abs(yc.x - lb.stopX) / 2.5) * TPS);
      const handle = Math.round(keyedTri(seed, `yc:${job.id}`, 22, 30, 44) * TPS);
      yc.busyJob = job.id;
      yc.busyVeh = v.id;
      yc.fromX = yc.x;
      yc.toX = lb.stopX;
      yc.t0 = tick;
      yc.tg = tick + travel;
      yc.t1 = yc.tg + handle;
      this.beginHandover(v, job);
      this.schedule(yc.t1, Q_SVC_YC, yc.idx);
    }
  }

  private beginHandover(v: Vehicle, job: Job): void {
    const pickup = v.state === VS.waitPickup;
    const arrived = pickup ? job.tPickArr : job.tDropArr;
    this.craneWaitSum += (this.tick - arrived) / TPS;
    this.craneWaitN++;
    v.state = pickup ? VS.loading : VS.unloading;
    job.state = pickup ? JS.loading : JS.unloading;
  }

  private finishQc(qc: QCState): void {
    const job = this.jobs[qc.busyJob];
    const v = this.vehicles[qc.busyVeh];
    qc.busyJob = -1;
    qc.busyVeh = -1;
    qc.moves++;
    job.tQc = this.tick;
    this.qcLate.push((this.tick - job.due) / TPS);
    const k = qc.open.indexOf(job.id);
    if (k >= 0) qc.open.splice(k, 1);
    const cycle = Math.max(8, 3600 / this.cfg.qcRate - 20) * keyedTri(this.cfg.seed, `cyc:${job.id}`, 0.8, 1, 1.3);
    qc.cyc0 = this.tick;
    qc.readyTick = this.tick + Math.round(cycle * TPS);
    this.releaseJobs(qc);
    if (job.type === 0) this.onLoaded(v, job);
    else this.onDelivered(v, job);
  }

  private finishYc(yc: YCState): void {
    const job = this.jobs[yc.busyJob];
    const v = this.vehicles[yc.busyVeh];
    yc.busyJob = -1;
    yc.busyVeh = -1;
    yc.moves++;
    yc.x = yc.toX;
    const slot = job.bay * this.yard.blocks[job.block].rows + job.row;
    if (job.type === 0) {
      this.heights[job.block][slot]++;
      this.stackDelta++;
      this.stackLog.push(this.tick, job.block, slot, 1);
      this.onDelivered(v, job);
    } else {
      this.heights[job.block][slot]--;
      this.stackDelta--;
      this.stackLog.push(this.tick, job.block, slot, -1);
      this.onLoaded(v, job);
    }
  }

  private onLoaded(v: Vehicle, job: Job): void {
    job.state = JS.loadedTravel;
    job.tLoaded = this.tick;
    job.loc = LOC.vehicle;
    v.cargo = job.id;
    this.onVehicle++;
    v.state = VS.toDropoff;
    this.emit('loaded', 0, `${v.name} loaded job ${job.id}, heading to ${this.yard.laybys[job.drop].name}`, v.id, job.id);
    if (!this.planRoute(v, job.drop)) {
      v.noRoute = true;
      v.target = job.drop;
    }
    this.evict(job.drop, v.id);
  }

  private onDelivered(v: Vehicle, job: Job): void {
    job.state = JS.complete;
    job.tDone = this.tick;
    job.loc = LOC.destination;
    v.cargo = -1;
    this.onVehicle--;
    v.jobsDone++;
    this.completed++;
    this.completedByType[job.type]++;
    this.doneTicks.push(this.tick);
    this.cycleSum += (this.tick - job.tStart) / TPS;
    this.emit('complete', 0, `Job ${job.id} complete (${v.name})`, v.id, job.id);
    v.job = -1;
    if (v.nextJob >= 0) {
      this.startJob(v, this.jobs[v.nextJob]);
    } else if (v.soc < this.yard.pkg.vehicle.socLow) {
      this.goCharge(v);
    } else {
      v.state = VS.idle;
      v.idleSince = this.tick;
      v.wantPark = true;
      this.needDispatch = true;
    }
  }

  private cranePhases(): void {
    const tick = this.tick;
    for (const qc of this.qcs) {
      let phase: number = CP.idle;
      if (tick < qc.downUntil) phase = CP.down;
      else if (qc.busyJob >= 0) phase = CP.handling;
      else if (tick < qc.readyTick && tick >= qc.startTick && qc.moves > 0) phase = CP.cycle;
      else if (tick >= qc.startTick && qc.open.length > 0 && qc.queue.length === 0) phase = CP.starved;
      this.qcPhaseTicks[qc.idx][phase]++;
      if (phase !== qc.phase) {
        qc.phase = phase;
        this.craneLog[qc.idx].push(tick, phase);
      }
    }
    const nq = this.qcs.length;
    for (const yc of this.ycs) {
      const phase = yc.busyJob < 0 ? CP.idle : tick < yc.tg ? CP.cycle : CP.handling;
      if (phase !== yc.phase) {
        yc.phase = phase;
        this.craneLog[nq + yc.idx].push(tick, phase);
      }
    }
  }

  // =======================================================================
  // Routing

  private tree(origin: number): Tree {
    let t = this.trees[origin];
    if (!t) {
      const n = this.yard.nodes.length;
      t = this.trees[origin] = { stamp: -1, dist: new Float64Array(n), prev: new Int32Array(n) };
    }
    if (t.stamp !== this.costStamp) {
      dijkstra(this.yard, origin, this.cost, this.edgeClosed, t.dist, t.prev);
      t.stamp = this.costStamp;
    }
    return t;
  }

  /**
   * Fills `this.pre` with the committed motion prefix of a vehicle: its current
   * edge, everything up to the exit of any conflict zone it already holds, and
   * the remainder of a lay-by it has entered. Returns the node from which a new
   * plan may start, or -1 when the vehicle is already inside the target lay-by.
   */
  private commit(v: Vehicle, forLb: number): number {
    const E = this.yard.edges;
    const pre = this.pre;
    pre.length = 0;
    let idx = v.ri;
    for (let i = v.ri; i < v.route.length - 1; i++) if (this.nodeOwner[E[v.route[i]].b] === v.id) idx = i + 1;
    for (let i = v.ri; i <= idx; i++) pre.push(v.route[i]);
    if (forLb >= 0) {
      const lb = this.yard.laybys[forLb];
      const k = pre.indexOf(lb.eMid);
      if (k >= 0 || pre.indexOf(lb.eIn) >= 0) {
        const passed = v.edge === lb.eMid && v.s > lb.stopS + 0.5;
        if (!passed) {
          if (k < 0) pre.push(lb.eMid);
          else pre.length = k + 1;
          return -1;
        }
      }
    }
    let last = E[pre[pre.length - 1]];
    while (last.kind === 'in' || last.kind === 'pad') {
      const nx = this.yard.nodes[last.b].outE[0];
      pre.push(nx);
      last = E[nx];
    }
    return last.b;
  }

  private planRoute(v: Vehicle, lbId: number, avoid = -1): boolean {
    const E = this.yard.edges;
    const lb = this.yard.laybys[lbId];
    const origin = this.commit(v, lbId);
    let route: number[];
    if (origin < 0) {
      route = this.pre.slice();
    } else {
      let prev: Int32Array;
      if (avoid >= 0) {
        const n = this.yard.nodes.length;
        const dist = new Float64Array(n);
        prev = new Int32Array(n);
        dijkstra(this.yard, origin, this.cost, this.edgeClosed, dist, prev, avoid);
      } else {
        prev = this.tree(origin).prev;
      }
      const path = pathEdges(this.yard, prev, origin, lb.nodeD);
      if (!path) return false;
      route = this.pre.concat(path, [lb.eIn, lb.eMid]);
    }
    let d = -v.s;
    for (let i = 0; i < route.length; i++) d += E[route[i]].len;
    d -= E[lb.eMid].len - lb.stopS;
    v.route = route;
    v.ri = 0;
    v.target = lbId;
    v.atStop = false;
    v.noRoute = false;
    v.dFinal = Math.max(0, d);
    this.routeLog.push({ tick: this.tick, v: v.id, route });
    return true;
  }

  /** Estimated travel time to a lay-by under the active routing cost model. */
  private eta(v: Vehicle, lbId: number): number {
    const E = this.yard.edges;
    const origin = this.commit(v, lbId);
    let d = -v.s;
    for (let i = 0; i < this.pre.length; i++) d += E[this.pre[i]].len;
    if (origin < 0) return Math.max(0, d) / 3;
    return d / 4.5 + this.tree(origin).dist[this.yard.laybys[lbId].nodeD] + 14;
  }

  private routeCost(route: number[], from: number): number {
    const E = this.yard.edges;
    const N = this.yard.nodes;
    let c = 0;
    for (let i = from; i < route.length; i++) {
      const e = E[route[i]];
      if (this.edgeClosed[e.id]) return Infinity;
      c += this.cost[e.id];
      if (N[e.a].junction) c += JUNCTION_PENALTY;
      if (i > 0) {
        const p = E[route[i - 1]];
        if (p.ux * e.ux + p.uy * e.uy < 0.9) c += TURN_PENALTY;
      }
    }
    return c;
  }

  private updateCosts(): void {
    const E = this.yard.edges;
    const n = E.length;
    const cnt = new Uint8Array(n);
    const sum = new Float32Array(n);
    const stopped = new Uint8Array(n);
    const stalled = new Uint8Array(n);
    for (const v of this.vehicles) {
      cnt[v.edge]++;
      sum[v.edge] += v.v;
      if (v.v < 0.3) stopped[v.edge]++;
      if (this.tick < v.stalledUntil) stalled[v.edge] = 1;
    }
    for (const id of this.mainEdges) {
      const e = E[id];
      const est = cnt[id] ? e.len / Math.max(0.7, sum[id] / cnt[id]) : e.free;
      this.ema[id] += 0.3 * (est - this.ema[id]);
      this.edgeCost[id] = this.ema[id] + 7 * stopped[id] + (stalled[id] ? 240 : 0);
    }
    if (this.policy.routing === 'congestion') this.costStamp++;
  }

  /** Congestion-aware policies re-evaluate routes on a rolling basis. */
  private periodicReplan(): void {
    const E = this.yard.edges;
    for (const v of this.vehicles) {
      if ((this.tick + v.id * 7) % 80 !== 0) continue;
      if (v.target < 0 || v.atStop || this.tick < v.stalledUntil) continue;
      if (v.state !== VS.toPickup && v.state !== VS.toDropoff && v.state !== VS.toCharge && v.state !== VS.toPark) continue;
      if (E[v.edge].kind !== 'main') continue;
      const cur = this.routeCost(v.route, v.ri + 1);
      const origin = this.commit(v, v.target);
      if (origin < 0) continue;
      const lb = this.yard.laybys[v.target];
      const alt = this.routeCost(this.pre, 1) + this.tree(origin).dist[lb.nodeD] + this.cost[lb.eIn] + this.cost[lb.eMid];
      if (alt < cur * 0.7 - 15 && this.planRoute(v, v.target)) {
        this.reroutes++;
        this.emit('reroute', 0, `${v.name} rerouted: estimated ${Math.round(cur - alt)} s faster`, v.id);
      }
    }
  }

  // =======================================================================
  // Dispatch

  private dispatchable(v: Vehicle): boolean {
    if (this.tick < v.stalledUntil || v.noRoute || v.nextJob >= 0) return false;
    if (v.state !== VS.idle && v.state !== VS.toPark && v.state !== VS.parked) return false;
    if (v.soc < this.yard.pkg.vehicle.socLow) return false;
    return !this.depotBlocked(v);
  }

  /** FIFO depot tracks: only the head of a track can leave. */
  private depotBlocked(v: Vehicle): boolean {
    const E = this.yard.edges;
    const lbId = E[v.edge].layby;
    if (lbId < 0 || this.yard.laybys[lbId].kind !== 'depot' || v.leader < 0) return false;
    return E[this.vehicles[v.leader].edge].layby === lbId;
  }

  private dispatch(): void {
    const tick = this.tick;
    const jobs: Job[] = [];
    for (const qc of this.qcs) {
      const down = tick < qc.downUntil;
      for (const id of qc.open) {
        const j = this.jobs[id];
        if (j.state === JS.released && !down) j.state = JS.eligible;
        else if (j.state === JS.eligible && down) j.state = JS.released;
        if (j.state === JS.eligible) jobs.push(j);
      }
    }
    if (jobs.length === 0) return;
    const t0 = now();
    if (this.policy.dispatch === 'fifo') this.dispatchFifo(jobs);
    else this.dispatchMatching(jobs);
    this.plannerCalls++;
    if (this.plannerSamples.length < 20000) this.plannerSamples.push(now() - t0);
  }

  /** Baseline: jobs in release order, each to the nearest available vehicle. */
  private dispatchFifo(jobs: Job[]): void {
    jobs.sort((a, b) => a.tRelease - b.tRelease || a.id - b.id);
    const cands = this.vehicles.filter((v) => this.dispatchable(v));
    for (const job of jobs) {
      let best = -1;
      let bt = Infinity;
      for (let i = 0; i < cands.length; i++) {
        const c = cands[i];
        if (!c) continue;
        const t = this.eta(c, job.pickup);
        if (t < bt) {
          bt = t;
          best = i;
        }
      }
      if (best < 0) continue;
      this.startJob(cands[best], job);
      (cands as (Vehicle | undefined)[])[best] = undefined;
    }
  }

  /**
   * Rolling min-cost matching. Considers idle vehicles and vehicles about to
   * finish unloading (pre-assignment), weighs congestion-aware travel time
   * against job urgency and pad occupancy, and solves the assignment exactly.
   */
  private dispatchMatching(jobs: Job[]): void {
    const tick = this.tick;
    const spec = this.yard.pkg.vehicle;
    const cands: Vehicle[] = [];
    const avail: number[] = [];
    for (const v of this.vehicles) {
      if (this.dispatchable(v)) {
        cands.push(v);
        avail.push(0);
      } else if (v.state === VS.unloading && v.nextJob < 0 && v.soc >= spec.socLow + 6 && tick >= v.stalledUntil) {
        const lb = this.yard.laybys[v.target];
        const end = lb.kind === 'qc' ? this.qcs[lb.res].t1 : this.ycs[lb.res].t1;
        cands.push(v);
        avail.push(Math.max(0, end - tick) / TPS);
      }
    }
    if (cands.length === 0) return;

    const claims = new Uint8Array(this.yard.laybys.length);
    for (const v of this.vehicles) if (v.target >= 0 && v.state >= VS.toPickup && v.state <= VS.unloading) claims[v.target]++;

    const urgency = jobs.map((j) => {
      const overdue = Math.max(0, tick - j.due) / TPS;
      const age = (tick - j.tRelease) / TPS;
      const starving = this.qcs[j.qc].phase === CP.starved ? 30 : 0;
      return Math.min(240, 0.5 * overdue) + 0.2 * age + starving;
    });
    const cost: number[][] = [];
    for (let i = 0; i < cands.length; i++) {
      const row = new Array<number>(jobs.length);
      for (let k = 0; k < jobs.length; k++) {
        const lbId = jobs[k].pickup;
        const over = claims[lbId] - this.yard.laybys[lbId].cap + 1;
        const c = avail[i] + this.eta(cands[i], lbId) + (over > 0 ? 25 * over : 0) - urgency[k];
        row[k] = isFinite(c) ? c : 1e6;
      }
      cost.push(row);
    }
    const res = hungarian(cost);
    for (let i = 0; i < cands.length; i++) {
      const k = res[i];
      if (k < 0) continue;
      const v = cands[i];
      const job = jobs[k];
      if (v.state === VS.unloading) {
        job.state = JS.assigned;
        job.vehicle = v.id;
        job.tAssign = tick;
        v.nextJob = job.id;
        this.emit('assign', 0, `Job ${job.id} pre-assigned to ${v.name} (finishing at ${this.yard.laybys[v.target].name})`, v.id, job.id);
      } else {
        this.startJob(v, job);
      }
    }
  }

  private startJob(v: Vehicle, job: Job): void {
    job.vehicle = v.id;
    if (job.tAssign < 0) job.tAssign = this.tick;
    job.tStart = this.tick;
    job.state = JS.toPickup;
    v.job = job.id;
    v.nextJob = -1;
    v.state = VS.toPickup;
    v.wantPark = false;
    this.emit('assign', 0, `Job ${job.id} assigned to ${v.name} → ${this.yard.laybys[job.pickup].name}`, v.id, job.id);
    if (!this.planRoute(v, job.pickup)) {
      v.noRoute = true;
      v.target = job.pickup;
    }
    this.evict(job.pickup, v.id);
  }

  private goPark(v: Vehicle): boolean {
    let best = -1;
    let bt = Infinity;
    for (const lb of this.yard.laybys) {
      if (lb.kind !== 'depot') continue;
      let claims = 0;
      for (const u of this.vehicles) if (u.target === lb.id && u !== v && (u.state === VS.toPark || u.state === VS.parked)) claims++;
      if (claims >= lb.cap) continue;
      const t = this.eta(v, lb.id);
      if (t < bt) {
        bt = t;
        best = lb.id;
      }
    }
    if (best < 0) return false;
    const prevState = v.state;
    v.state = VS.toPark;
    if (!this.planRoute(v, best)) {
      v.state = prevState;
      return false;
    }
    return true;
  }

  private goFreePad(v: Vehicle): boolean {
    const E = this.yard.edges;
    const busy = new Uint8Array(this.yard.laybys.length);
    for (const u of this.vehicles) {
      if (u.target >= 0) busy[u.target] = 1;
      const l = E[u.edge].layby;
      if (l >= 0) busy[l] = 1;
    }
    let best = -1;
    let bt = Infinity;
    for (const lb of this.yard.laybys) {
      if (busy[lb.id] || (lb.kind !== 'yard' && lb.kind !== 'charger')) continue;
      const t = this.eta(v, lb.id);
      if (t < bt) {
        bt = t;
        best = lb.id;
      }
    }
    if (best < 0) return false;
    const prevState = v.state;
    v.state = VS.toPark;
    if (!this.planRoute(v, best)) {
      v.state = prevState;
      return false;
    }
    return true;
  }

  /** Idle vehicles must not block a pad another vehicle needs. */
  private evict(lbId: number, except: number): void {
    const lb = this.yard.laybys[lbId];
    if (lb.kind === 'depot') return;
    const E = this.yard.edges;
    for (const u of this.vehicles) {
      if (u.id === except || (u.state !== VS.idle && u.state !== VS.parked)) continue;
      if (E[u.edge].layby !== lbId) continue;
      u.wantPark = false;
      if (!this.goPark(u)) this.goFreePad(u);
    }
  }

  private goCharge(v: Vehicle): void {
    let best: LayBy | null = null;
    let bt = Infinity;
    for (const lb of this.yard.laybys) {
      if (lb.kind !== 'charger') continue;
      let claims = 0;
      for (const u of this.vehicles) if (u.target === lb.id && u !== v && (u.state === VS.toCharge || u.state === VS.charging)) claims++;
      const t = this.eta(v, lb.id) + 100 * claims;
      if (t < bt) {
        bt = t;
        best = lb;
      }
    }
    if (!best) return;
    const prevState = v.state;
    v.state = VS.toCharge;
    v.wantPark = false;
    if (!this.planRoute(v, best.id)) {
      v.state = prevState;
      return;
    }
    this.charges++;
    this.emit('charge', 0, `${v.name} heading to ${best.name} (battery ${Math.round(v.soc)}%)`, v.id);
    this.evict(best.id, v.id);
  }

  /** Parking, charging and retry bookkeeping for vehicles without a job. */
  private housekeeping(): void {
    const tick = this.tick;
    const E = this.yard.edges;
    const spec = this.yard.pkg.vehicle;
    const slow = tick % 50 === 0;
    for (const v of this.vehicles) {
      if (v.noRoute && (tick + v.id) % 20 === 0 && v.target >= 0) this.planRoute(v, v.target);
      if (tick < v.stalledUntil) continue;
      if (v.state === VS.idle) {
        if (v.soc < spec.socLow) {
          this.goCharge(v);
        } else if (v.wantPark) {
          // Brief grace period: a job often appears before a depot trip pays off.
          if (tick - v.idleSince >= 12 * TPS) {
            v.wantPark = false;
            this.goPark(v);
          }
        } else if (slow) {
          const lb = E[v.edge].layby;
          if (lb < 0 || this.yard.laybys[lb].kind !== 'depot') v.wantPark = true;
        }
      } else if (slow && v.state === VS.parked && v.soc < spec.socLow && !this.depotBlocked(v)) {
        this.goCharge(v);
      }
    }
  }

  // =======================================================================
  // Traffic: leaders, reservations, motion

  private buildLists(): void {
    for (const e of this.usedEdges) this.lists[e].length = 0;
    this.usedEdges.length = 0;
    for (const v of this.vehicles) {
      const l = this.lists[v.edge];
      if (l.length === 0) this.usedEdges.push(v.edge);
      // insertion sort by position along the edge
      let i = l.length;
      l.push(v);
      while (i > 0 && l[i - 1].s > v.s) {
        l[i] = l[i - 1];
        i--;
      }
      l[i] = v;
    }
  }

  private findLeaders(): void {
    const E = this.yard.edges;
    const N = this.yard.nodes;
    const L = this.L;
    const decel = this.yard.pkg.vehicle.decel;
    for (const v of this.vehicles) {
      const list = this.lists[v.edge];
      let leader = -1;
      let gap = Infinity;
      const i = list.indexOf(v);
      if (i + 1 < list.length) {
        const u = list[i + 1];
        leader = u.id;
        gap = u.s - v.s - L;
      } else {
        let off = E[v.edge].len - v.s;
        const horizon = (v.v * v.v) / (2 * decel) + 60;
        for (let j = v.ri + 1; j < v.route.length && off < horizon; j++) {
          const l = this.lists[v.route[j]];
          if (l.length && l[0] !== v) {
            leader = l[0].id;
            gap = off + l[0].s - L;
            break;
          }
          off += E[v.route[j]].len;
        }
      }
      v.leader = leader;
      v.gap = gap;

      // first conflict zone ahead that this vehicle does not hold yet
      let d = E[v.edge].len - v.s;
      let iJ = -1;
      for (let k = v.ri; k < v.route.length - 1; k++) {
        const nb = E[v.route[k]].b;
        if (N[nb].junction && this.nodeOwner[nb] !== v.id) {
          iJ = k;
          break;
        }
        d += E[v.route[k + 1]].len;
        if (d > 300) break;
      }
      v.iJ = iJ;
      v.dJ = iJ >= 0 ? d : Infinity;
    }
  }

  private deny(v: Vehicle, kind: number, blocker: number, ref: number): void {
    v.denyKind = kind;
    v.denyBlocker = blocker;
    v.denyRef = ref;
    if (v.waitSince < 0) {
      v.waitSince = this.tick;
      this.denials++;
    }
  }

  /**
   * Atomic reservation of the next conflict zone(s). Zones closer together than
   * a vehicle length are acquired as one chain, and the grant requires clear
   * space beyond the last zone so that a vehicle never stops inside one
   * (downstream-space admission check).
   */
  private tryGrant(v: Vehicle, chain: number[], chainDist: number[]): void {
    const E = this.yard.edges;
    const N = this.yard.nodes;
    const L = this.L;
    const CLEAR = this.CLEAR;
    const route = v.route;
    const minGap = this.yard.pkg.vehicle.minGap;
    chain.length = 0;
    chainDist.length = 0;
    let k = v.iJ;
    let dk = v.dJ;
    chain.push(E[route[k]].b);
    chainDist.push(dk);

    for (;;) {
      let seg = 0;
      let extended = false;
      for (let j = k + 1; j < route.length; j++) {
        const e = E[route[j]];
        if (this.edgeClosed[e.id]) {
          this.deny(v, WK.closed, -1, e.id);
          return;
        }
        if (j === route.length - 1) break;
        seg += e.len;
        if (N[e.b].junction) {
          if (seg < L + 2 * CLEAR) {
            dk += seg;
            k = j;
            chain.push(e.b);
            chainDist.push(dk);
            extended = true;
          }
          break;
        }
        if (seg >= L + 2 * CLEAR) break;
      }
      if (!extended) break;
    }

    const aged = v.waitSince >= 0 && this.tick - v.waitSince > 150;
    for (let c = 0; c < chain.length; c++) {
      const node = chain[c];
      const owner = this.nodeOwner[node];
      if (owner !== -1) {
        this.deny(v, WK.junction, owner, node);
        if (aged) for (const nd of chain) if (this.nodePending[nd] === -1) this.nodePending[nd] = v.id;
        return;
      }
      const pend = this.nodePending[node];
      if (pend !== -1 && pend !== v.id) {
        this.deny(v, WK.yield, pend, node);
        return;
      }
    }
    // no vehicle between chained zones
    for (let idx = v.iJ + 1; idx <= k; idx++) {
      const l = this.lists[route[idx]];
      if (l.length && l[0] !== v) {
        this.deny(v, WK.space, l[0].id, chain[chain.length - 1]);
        return;
      }
    }
    // clear pocket beyond the last zone
    const need = CLEAR + L + minGap;
    let off = 0;
    for (let j = k + 1; j < route.length && off < need + this.HALF; j++) {
      const l = this.lists[route[j]];
      if (l.length && l[0] !== v) {
        const rear = off + l[0].s - this.HALF;
        if (rear < need) {
          this.deny(v, WK.space, l[0].id, chain[chain.length - 1]);
          return;
        }
        break;
      }
      off += E[route[j]].len;
    }

    for (let c = 0; c < chain.length; c++) {
      this.nodeOwner[chain[c]] = v.id;
      v.held.push(chain[c]);
      v.heldRem.push(chainDist[c] + CLEAR + this.HALF);
    }
    v.waitSince = -1;
    v.iJ = -1;
    v.dJ = Infinity;
  }

  private traffic(): void {
    const E = this.yard.edges;
    const V = this.vehicles;
    const spec = this.yard.pkg.vehicle;
    const L = this.L;
    const HALF = this.HALF;
    const CLEAR = this.CLEAR;
    const tick = this.tick;
    const DECEL = spec.decel;
    const BDT = DECEL * DT;
    const vsafe = (d: number): number => (d <= 0 ? 0 : -BDT + Math.sqrt(BDT * BDT + 2 * DECEL * d));

    this.buildLists();
    this.findLeaders();

    // ---- reservation requests, oldest waiter first (priority aging) -----
    const reqs: Vehicle[] = [];
    for (const v of V) {
      v.denyKind = 0;
      if (v.iJ < 0) {
        v.waitSince = -1;
        continue;
      }
      const dStop = v.dJ - CLEAR - HALF;
      if (dStop > (v.v * v.v) / (2 * DECEL) + 14) {
        v.waitSince = -1;
        continue;
      }
      // Only the first vehicle in line may request the zone.
      if (v.leader >= 0 && v.gap + L < v.dJ - 0.01) continue;
      reqs.push(v);
    }
    reqs.sort((a, b) => (a.waitSince < 0 ? tick : a.waitSince) - (b.waitSince < 0 ? tick : b.waitSince) || a.id - b.id);
    this.nodePending.fill(-1);
    const chain: number[] = [];
    const chainDist: number[] = [];
    for (const v of reqs) this.tryGrant(v, chain, chainDist);

    // ---- longitudinal control and integration ---------------------------
    const arrivals: Vehicle[] = [];
    for (const v of V) {
      const e = E[v.edge];
      const stalled = tick < v.stalledUntil;
      const vmax = v.cargo >= 0 ? spec.vLoaded : spec.vEmpty;
      let lim = Math.min(vmax, e.speed);
      if (v.prevEdge >= 0 && v.s < 6) {
        const p = E[v.prevEdge];
        if (p.ux * e.ux + p.uy * e.uy < 0.95) lim = Math.min(lim, spec.vTurn);
      }
      // upcoming speed limits and turns
      let dAcc = e.len - v.s;
      let pe = e;
      const brake = (v.v * v.v) / (2 * DECEL) + 8;
      for (let j = v.ri + 1; j < v.route.length && dAcc < brake; j++) {
        const ne = E[v.route[j]];
        let l2 = Math.min(vmax, ne.speed);
        if (pe.ux * ne.ux + pe.uy * ne.uy < 0.95) l2 = Math.min(l2, spec.vTurn);
        if (l2 < lim) {
          const allowed = Math.sqrt(l2 * l2 + 2 * DECEL * Math.max(0, dAcc - 3));
          if (allowed < lim) lim = allowed;
        }
        dAcc += ne.len;
        pe = ne;
      }

      const dL = v.leader >= 0 ? v.gap - spec.minGap : Infinity;
      const dS = v.iJ >= 0 ? v.dJ - CLEAR - HALF : Infinity;
      let vt = lim;
      if (dL < Infinity) vt = Math.min(vt, vsafe(dL));
      if (dS < Infinity) vt = Math.min(vt, vsafe(dS));
      vt = Math.min(vt, vsafe(v.dFinal));
      if (stalled) vt = 0;

      let a = (vt - v.v) / DT;
      if (a > 0) a = Math.min(a, spec.accel, Math.max(v.a, 0) + spec.jerk * DT);
      if (a < -spec.emergency) a = -spec.emergency;
      let vn = v.v + a * DT;
      if (vn < 0) vn = 0;
      let ds = vn * DT;
      const cap = Math.min(v.dFinal, dL, dS);
      if (ds > cap) {
        ds = Math.max(0, cap);
        vn = ds / DT;
      }
      let arrive = false;
      if (!stalled && (v.dFinal > 0 || !v.atStop) && v.dFinal - ds < 0.12 && vn < 0.7) {
        // snap onto the stop point; only a newly reached stop is an arrival
        ds = v.dFinal;
        vn = 0;
        arrive = !v.atStop;
      }
      v.a = (vn - v.v) / DT;
      v.v = vn;

      if (ds > 0) {
        v.s += ds;
        v.dFinal -= ds;
        if (v.cargo >= 0) v.odoLoaded += ds;
        else v.odoEmpty += ds;
        const used = ds * (v.cargo >= 0 ? spec.consLoaded : spec.consEmpty);
        v.soc -= used;
        v.energy += used;
        while (v.s >= E[v.edge].len && v.ri < v.route.length - 1) {
          v.s -= E[v.edge].len;
          v.prevEdge = v.edge;
          v.ri++;
          v.edge = v.route[v.ri];
        }
        for (let i = v.held.length - 1; i >= 0; i--) {
          v.heldRem[i] -= ds;
          if (v.heldRem[i] <= 0) {
            this.nodeOwner[v.held[i]] = -1;
            v.held.splice(i, 1);
            v.heldRem.splice(i, 1);
          }
        }
      }
      if (v.state === VS.charging) {
        v.soc += spec.chargeRate * DT;
        if (v.soc >= spec.socTarget) {
          v.state = VS.idle;
          v.idleSince = tick;
          v.wantPark = true;
          this.needDispatch = true;
        }
      } else {
        v.soc -= spec.idleDraw * DT;
        v.energy += spec.idleDraw * DT;
        if (v.soc < 0) v.soc = 0;
      }
      if (arrive) {
        v.dFinal = 0;
        v.atStop = true;
        if (v.target >= 0 && v.edge === this.yard.laybys[v.target].eMid) v.s = this.yard.laybys[v.target].stopS;
        arrivals.push(v);
      }

      // ---- classify why the vehicle is (not) moving ----------------------
      let wk: number = WK.none;
      let blocker = -1;
      let ref = -1;
      let cat = v.cargo >= 0 ? 0 : 1;
      const st = v.state;
      const travelling = st === VS.toPickup || st === VS.toDropoff || st === VS.toPark || st === VS.toCharge;
      if (stalled) {
        wk = WK.stalled;
        cat = 7;
      } else if (st === VS.loading || st === VS.unloading) {
        wk = WK.service;
        ref = v.target;
        cat = 4;
      } else if (st === VS.waitPickup || st === VS.waitDropoff) {
        wk = WK.craneWait;
        ref = v.target;
        cat = 3;
      } else if (st === VS.charging) {
        wk = WK.charging;
        cat = 6;
      } else if (st === VS.idle || st === VS.parked) {
        wk = WK.parked;
        cat = 5;
      } else if (v.noRoute) {
        wk = WK.noRoute;
        cat = 2;
      } else if (vn < 0.05) {
        if (dL <= 0.4 && dL <= dS) {
          wk = WK.leader;
          blocker = v.leader;
        } else if (dS <= 0.4 && v.denyKind) {
          wk = v.denyKind;
          blocker = v.denyBlocker;
          ref = v.denyRef;
        }
        cat = 2;
        // queueing inside the destination lay-by
        if (wk === WK.leader && v.target >= 0 && e.layby === v.target) {
          if (st === VS.toPark) {
            wk = WK.parked;
            blocker = -1;
            cat = 5;
          } else if (st === VS.toPickup || st === VS.toDropoff) {
            cat = 3;
          }
        }
      }
      v.waitKind = wk;
      v.blocker = blocker;
      v.waitRef = ref;
      this.cat[cat]++;

      if (travelling && vn < 0.05 && wk !== WK.none && wk !== WK.parked) {
        v.stopTicks++;
        if (v.stopTicks === 60 * TPS) {
          this.delays++;
          this.emit('delay', 1, `${v.name} stopped 60 s: ${waitText(this.yard, wk, blocker, ref)}`, v.id, v.job, ref);
        }
      } else if (vn > 0.3 || !travelling) {
        v.stopTicks = 0;
      }
    }

    for (const v of arrivals) this.onArrive(v);
  }

  private onArrive(v: Vehicle): void {
    const lb = this.yard.laybys[v.target];
    const job = v.job >= 0 ? this.jobs[v.job] : null;
    switch (v.state) {
      case VS.toPickup:
        if (!job) break;
        v.state = VS.waitPickup;
        job.state = JS.waitPickup;
        job.tPickArr = this.tick;
        this.craneQueue(lb).push(v.id);
        this.emit('pickup', 0, `${v.name} at ${lb.name} for pickup (job ${job.id})`, v.id, job.id);
        break;
      case VS.toDropoff:
        if (!job) break;
        v.state = VS.waitDropoff;
        job.state = JS.waitDropoff;
        job.tDropArr = this.tick;
        this.craneQueue(lb).push(v.id);
        this.emit('drop', 0, `${v.name} at ${lb.name} for delivery (job ${job.id})`, v.id, job.id);
        break;
      case VS.toCharge:
        v.state = VS.charging;
        break;
      case VS.toPark:
        v.state = VS.parked;
        break;
    }
  }

  private craneQueue(lb: LayBy): number[] {
    return lb.kind === 'qc' ? this.qcs[lb.res].queue : this.ycs[lb.res].queue;
  }

  // =======================================================================
  // Poses and independent monitors

  private updatePoses(): void {
    const E = this.yard.edges;
    const N = this.yard.nodes;
    const T = this.yard.pkg.vehicle.track;
    for (const v of this.vehicles) {
      // front and rear tracking points both follow the lane centre line
      let e = E[v.edge];
      let s = v.s + T;
      if (s > e.len && v.ri + 1 < v.route.length) {
        s -= e.len;
        e = E[v.route[v.ri + 1]];
      }
      let a = N[e.a];
      const fx = a.x + e.ux * s;
      const fy = a.y + e.uy * s;
      e = E[v.edge];
      s = v.s - T;
      if (s < 0 && v.prevEdge >= 0) {
        e = E[v.prevEdge];
        s += e.len;
      }
      a = N[e.a];
      const rx = a.x + e.ux * s;
      const ry = a.y + e.uy * s;
      const dx = fx - rx;
      const dy = fy - ry;
      const len = Math.sqrt(dx * dx + dy * dy) || 1;
      v.x = (fx + rx) / 2;
      v.y = (fy + ry) / 2;
      v.dirX = dx / len;
      v.dirY = dy / len;
      v.h = Math.atan2(dy, dx);
    }
  }

  /**
   * Independent footprint monitor. It does not trust the reservation logic:
   * every tick it tests the actual oriented vehicle rectangles against each
   * other (separating-axis test) and records collisions and near misses.
   */
  private monitorSeparation(): void {
    const V = this.vehicles;
    const HL = this.HALF;
    const HW = this.yard.pkg.vehicle.width / 2;
    const reach = (this.L + 3) * (this.L + 3);
    for (let i = 0; i < V.length; i++) {
      const a = V[i];
      for (let j = i + 1; j < V.length; j++) {
        const b = V[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        if (dx * dx + dy * dy > reach) continue;
        const cross = Math.abs(a.dirX * b.dirX + a.dirY * b.dirY);
        const sin = Math.abs(a.dirX * b.dirY - a.dirY * b.dirX);
        // axes of a
        const g1 = Math.abs(dx * a.dirX + dy * a.dirY) - HL - (HL * cross + HW * sin);
        const g2 = Math.abs(-dx * a.dirY + dy * a.dirX) - HW - (HL * sin + HW * cross);
        // axes of b
        const g3 = Math.abs(dx * b.dirX + dy * b.dirY) - HL - (HL * cross + HW * sin);
        const g4 = Math.abs(-dx * b.dirY + dy * b.dirX) - HW - (HL * sin + HW * cross);
        const sep = Math.max(g1, g2, g3, g4);
        const key = i * 1024 + j;
        if (sep < 0) {
          if (!this.contact.has(key)) {
            this.contact.add(key);
            this.collisions++;
            this.emit('collision', 2, `Footprint overlap between ${a.name} and ${b.name}`, a.id, -1, b.id);
          }
        } else {
          if (this.contact.size) this.contact.delete(key);
          if (sep < this.minSep) this.minSep = sep;
          if (sep < 0.5) {
            if (!this.near.has(key)) {
              this.near.add(key);
              this.nearMisses++;
              this.emit('nearMiss', 1, `Near miss (${sep.toFixed(2)} m) between ${a.name} and ${b.name}`, a.id, -1, b.id);
            }
          } else if (this.near.size && sep > 1) {
            this.near.delete(key);
          }
        }
      }
    }
  }

  /** Wait-for graph cycle detection with explicit recovery. */
  private detectDeadlock(): void {
    const V = this.vehicles;
    const mark = new Int32Array(V.length);
    const waiting = (u: Vehicle): boolean =>
      u.v < 0.05 && u.blocker >= 0 && (u.waitKind === WK.leader || u.waitKind === WK.junction || u.waitKind === WK.space || u.waitKind === WK.yield);
    for (const v of V) {
      if (mark[v.id] || !waiting(v)) continue;
      const path: number[] = [];
      let u: Vehicle | undefined = v;
      while (u && waiting(u) && !mark[u.id]) {
        mark[u.id] = v.id + 1;
        path.push(u.id);
        u = V[u.blocker];
      }
      if (!u || mark[u.id] !== v.id + 1 || !waiting(u)) continue;
      const cyc = path.slice(path.indexOf(u.id));
      if (!cyc.every((id) => V[id].stopTicks > 20 * TPS)) continue;
      const sig = cyc.slice().sort((a, b) => a - b).join(',');
      const last = this.deadlockSeen.get(sig);
      if (last !== undefined && this.tick - last < 60 * TPS) continue;
      this.deadlockSeen.set(sig, this.tick);
      this.deadlocks++;
      this.emit('deadlock', 2, `Deadlock detected: ${cyc.map((id) => V[id].name).join(' → ')} → ${V[cyc[0]].name}`, cyc[0]);
      let recovered = false;
      for (const id of cyc.slice().sort((a, b) => a - b)) {
        const c = V[id];
        if (c.iJ < 0 || c.target < 0 || c.iJ + 1 >= c.route.length) continue;
        const avoid = c.route[c.iJ + 1];
        if (this.planRoute(c, c.target, avoid) && !c.route.includes(avoid)) {
          this.recoveries++;
          this.reroutes++;
          this.emit('recovery', 1, `Recovery: ${c.name} yields and replans around ${edgeName(this.yard, avoid)}`, c.id);
          recovered = true;
          break;
        }
      }
      if (!recovered) {
        this.interventions++;
        this.emit('intervention', 2, 'No autonomous recovery is feasible: operator intervention required', cyc[0]);
      }
    }
  }

  private checkInvariants(): void {
    let carrying = 0;
    let bad = '';
    for (const v of this.vehicles) {
      if (v.cargo >= 0) {
        carrying++;
        const j = this.jobs[v.cargo];
        if (j.loc !== LOC.vehicle || j.vehicle !== v.id) bad = `container of job ${j.id} has inconsistent custody`;
      }
      for (const nd of v.held) if (this.nodeOwner[nd] !== v.id) bad = `${v.name} holds ${nodeName(this.yard, nd)} without owning it`;
    }
    if (carrying !== this.onVehicle) bad = 'container count on vehicles does not match custody records';
    let sum = 0;
    for (const h of this.heights) for (let i = 0; i < h.length; i++) sum += h[i];
    if (sum !== this.initialStackSum + this.stackDelta) bad = 'yard inventory does not match recorded stack moves';
    if (bad) {
      this.invariantViolations++;
      if (this.invariantViolations <= 20) this.emit('invariant', 2, `Invariant violated: ${bad}`);
    }
  }

  // =======================================================================
  // Sampling, frames, KPIs

  private sample(): void {
    const tick = this.tick;
    let waiting = 0;
    let soc = 0;
    let speed = 0;
    let moving = 0;
    for (const v of this.vehicles) {
      if (v.waitKind === WK.leader || v.waitKind === WK.junction || v.waitKind === WK.space || v.waitKind === WK.yield || v.waitKind === WK.closed)
        waiting++;
      soc += v.soc;
      if (v.state === VS.toPickup || v.state === VS.toDropoff) {
        speed += v.v;
        moving++;
      }
    }
    const window = Math.min(tick, 300 * TPS);
    let recent = 0;
    for (let i = this.doneTicks.length - 1; i >= 0 && this.doneTicks[i] > tick - window; i--) recent++;
    let starved = 0;
    for (const qc of this.qcs) if (qc.phase === CP.starved) starved++;
    const n = Math.max(1, this.vehicles.length);
    this.series.push({
      t: tick / TPS,
      done: this.completed,
      backlog: this.released - this.completed,
      rate: window > 0 ? (recent * 3600 * TPS) / window : 0,
      waiting,
      starved,
      soc: soc / n,
      speed: moving ? speed / moving : 0,
    });
  }

  private sampleCongestion(): void {
    const data = new Uint8Array(this.mainEdges.length);
    const E = this.yard.edges;
    for (let i = 0; i < this.mainEdges.length; i++) {
      const id = this.mainEdges[i];
      const ratio = E[id].free / Math.max(E[id].free, this.edgeCost[id]);
      data[i] = Math.round(255 * ratio);
    }
    this.congLog.push({ tick: this.tick, data });
  }

  get mainEdgeIds(): readonly number[] {
    return this.mainEdges;
  }

  /** Snapshot of everything the viewer needs for one instant. */
  capture(): Frame {
    const V = this.vehicles;
    const veh = new Float32Array(V.length * FS);
    for (const v of V) {
      const o = v.id * FS;
      veh[o + F.x] = v.x;
      veh[o + F.y] = v.y;
      veh[o + F.h] = v.h;
      veh[o + F.v] = v.v;
      veh[o + F.soc] = v.soc;
      veh[o + F.state] = v.state;
      veh[o + F.cargo] = v.cargo >= 0 ? this.jobs[v.cargo].color : -1;
      veh[o + F.job] = v.job;
      veh[o + F.waitKind] = v.waitKind;
      veh[o + F.blocker] = v.blocker;
      veh[o + F.waitRef] = v.waitRef;
      veh[o + F.ri] = v.ri;
    }
    const nq = this.qcs.length;
    const cranes = new Float32Array((nq + this.ycs.length) * 3);
    const tick = this.tick;
    for (const qc of this.qcs) {
      const o = qc.idx * 3;
      cranes[o] = qc.phase;
      if (qc.phase === CP.handling) {
        cranes[o + 1] = (tick - qc.t0) / Math.max(1, qc.t1 - qc.t0);
        cranes[o + 2] = qc.busyJob >= 0 ? this.jobs[qc.busyJob].type + 1 : 0;
      } else if (qc.phase === CP.cycle) {
        cranes[o + 1] = (tick - qc.cyc0) / Math.max(1, qc.readyTick - qc.cyc0);
      }
    }
    for (const yc of this.ycs) {
      const o = (nq + yc.idx) * 3;
      if (yc.busyJob >= 0 && tick < yc.tg) {
        const p = (tick - yc.t0) / Math.max(1, yc.tg - yc.t0);
        cranes[o] = yc.fromX + (yc.toX - yc.fromX) * p;
        cranes[o + 2] = p;
      } else {
        cranes[o] = yc.busyJob >= 0 ? yc.toX : yc.x;
        cranes[o + 2] = yc.busyJob >= 0 ? (tick - yc.tg) / Math.max(1, yc.t1 - yc.tg) : 0;
      }
      cranes[o + 1] = yc.phase;
    }
    return { tick, veh, cranes, owners: this.nodeOwner.slice() };
  }

  kpis(): Kpis {
    const hours = Math.max(1e-6, this.tick / TPS / 3600);
    const late = this.qcLate.slice().sort((a, b) => a - b);
    const pct = (arr: number[], p: number): number => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(p * arr.length))] : 0);
    let lateSum = 0;
    let lateN = 0;
    for (const x of late) {
      lateSum += Math.max(0, x);
      if (x > 60) lateN++;
    }
    let starve = 0;
    let active = 0;
    let busy = 0;
    for (const p of this.qcPhaseTicks) {
      const a = p[CP.handling] + p[CP.cycle] + p[CP.starved];
      starve += p[CP.starved];
      busy += p[CP.handling] + p[CP.cycle];
      active += a;
    }
    let loaded = 0;
    let empty = 0;
    let energy = 0;
    let jmin = Infinity;
    let jmax = 0;
    for (const v of this.vehicles) {
      loaded += v.odoLoaded;
      empty += v.odoEmpty;
      energy += v.energy;
      jmin = Math.min(jmin, v.jobsDone);
      jmax = Math.max(jmax, v.jobsDone);
    }
    const catSum = this.cat.reduce((s, x) => s + x, 0) || 1;
    const ps = this.plannerSamples.slice().sort((a, b) => a - b);
    const kwh = (energy / 100) * this.yard.pkg.vehicle.batteryKwh;
    return {
      simS: this.tick / TPS,
      released: this.released,
      completed: this.completed,
      discharge: this.completedByType[0],
      load: this.completedByType[1],
      backlog: this.released - this.completed,
      throughput: this.completed / hours,
      qcDelayMean: late.length ? lateSum / late.length : 0,
      qcDelayP95: Math.max(0, pct(late, 0.95)),
      latePct: late.length ? (100 * lateN) / late.length : 0,
      qcStarvePct: active ? (100 * starve) / active : 0,
      qcUtilPct: active ? (100 * busy) / active : 0,
      cycleMean: this.completed ? this.cycleSum / this.completed : 0,
      craneWaitMean: this.craneWaitN ? this.craneWaitSum / this.craneWaitN : 0,
      distLoadedKm: loaded / 1000,
      distEmptyKm: empty / 1000,
      emptyPct: loaded + empty > 0 ? (100 * empty) / (loaded + empty) : 0,
      energyKwh: kwh,
      kwhPerMove: this.completed ? kwh / this.completed : 0,
      share: Array.from(this.cat, (x) => x / catSum),
      collisions: this.collisions,
      nearMisses: this.nearMisses,
      minSep: isFinite(this.minSep) ? this.minSep : 0,
      denials: this.denials,
      delays: this.delays,
      deadlocks: this.deadlocks,
      recoveries: this.recoveries,
      interventions: this.interventions,
      reroutes: this.reroutes,
      charges: this.charges,
      invariantViolations: this.invariantViolations,
      plannerCalls: this.plannerCalls,
      plannerP50: pct(ps, 0.5),
      plannerP95: pct(ps, 0.95),
      plannerP99: pct(ps, 0.99),
      jobsPerVehicleMin: isFinite(jmin) ? jmin : 0,
      jobsPerVehicleMax: jmax,
      hash: this.hash.hex(),
    };
  }
}
