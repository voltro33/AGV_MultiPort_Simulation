// Session controller: owns the kernel, records frames for replay, and exposes
// playback state to the viewer and the UI. The kernel never depends on it.

import { Kernel } from '../sim/kernel';
import { defaultScenario, makeEvidence, makeManifest, policyById, type EvidenceBundle } from '../sim/manifest';
import { buildTerminalPackage, compileTerminal, type Yard } from '../sim/terminal';
import { TPS, type FaultKind, type Frame, type Manifest, type PolicyConfig, type ScenarioConfig } from '../sim/types';

export const REC = 5; // ticks between recorded frames (0.5 s)

export class Sim {
  readonly yard: Yard = compileTerminal(buildTerminalPackage());
  kernel!: Kernel;
  frames: Frame[] = [];
  scenario: ScenarioConfig = defaultScenario();
  policy: PolicyConfig = policyById('optimized');

  playing = true;
  speed = 10;
  live = true;
  viewTick = 0;
  selected = -1;
  follow = false;
  pickLane = false;
  faultDurationS = 300;
  layers = { reservations: true, waits: true, route: true, labels: true };
  /** Bumped on every reset so the viewer rebuilds run-specific objects. */
  version = 0;
  simRate = 0;
  toast = '';
  toastAt = 0;
  private acc = 0;

  constructor() {
    this.reset();
  }

  reset(manifest?: Manifest): void {
    if (manifest) {
      this.scenario = JSON.parse(JSON.stringify(manifest.scenario)) as ScenarioConfig;
      this.policy = { ...manifest.policy };
    } else {
      this.scenario.faults = [];
    }
    this.kernel = new Kernel(this.yard, makeManifest(this.yard, this.scenario, this.policy, 'interactive'));
    this.frames = [this.kernel.capture()];
    this.live = true;
    this.viewTick = 0;
    this.acc = 0;
    this.selected = -1;
    this.playing = true;
    this.version++;
  }

  get lastTick(): number {
    return this.frames[this.frames.length - 1].tick;
  }

  notify(msg: string): void {
    this.toast = msg;
    this.toastAt = performance.now();
  }

  update(dtWall: number): void {
    if (!this.playing) return;
    const k = this.kernel;
    if (this.live) {
      if (k.done) {
        this.playing = false;
        this.notify('Shift complete. Scrub the timeline to replay, or export the evidence bundle.');
        return;
      }
      this.acc += Math.min(dtWall, 0.1) * this.speed * TPS;
      const t0 = performance.now();
      const start = k.tick;
      while (this.acc >= 1 && !k.done) {
        k.step();
        this.acc -= 1;
        if (k.tick % REC === 0) this.frames.push(k.capture());
        if (performance.now() - t0 > 12) {
          this.acc = 0;
          break;
        }
      }
      if (dtWall > 0) this.simRate += 0.1 * ((k.tick - start) / TPS / dtWall - this.simRate);
      this.viewTick = Math.max(0, Math.min(this.lastTick, k.tick - REC + this.acc));
    } else {
      this.viewTick += dtWall * this.speed * TPS;
      if (this.viewTick >= this.lastTick) {
        this.viewTick = this.lastTick;
        this.playing = false;
      }
    }
  }

  stepOnce(): void {
    if (!this.live) return;
    this.playing = false;
    for (let i = 0; i < TPS && !this.kernel.done; i++) {
      this.kernel.step();
      if (this.kernel.tick % REC === 0) this.frames.push(this.kernel.capture());
    }
    this.viewTick = this.lastTick;
  }

  /** The two recorded frames around the view time and the blend factor. */
  view(): { a: Frame; b: Frame; alpha: number } {
    const n = this.frames.length;
    const i = Math.min(n - 1, Math.floor(this.viewTick / REC));
    const a = this.frames[i];
    const b = this.frames[Math.min(n - 1, i + 1)];
    return { a, b, alpha: Math.min(1, Math.max(0, (this.viewTick - a.tick) / REC)) };
  }

  seek(tick: number): void {
    this.live = false;
    this.playing = false;
    this.viewTick = Math.max(0, Math.min(this.lastTick, tick));
  }

  goLive(): void {
    this.live = true;
    this.viewTick = this.lastTick;
    this.acc = 0;
    this.playing = !this.kernel.done;
  }

  inject(kind: FaultKind, target: number): boolean {
    if (!this.live) this.goLive();
    const r = this.kernel.injectFault(kind, target, this.faultDurationS);
    this.notify(r.ok ? 'Fault injected and recorded in the run manifest.' : `Rejected: ${r.reason}`);
    return r.ok;
  }

  evidence(): EvidenceBundle {
    return makeEvidence(this.kernel, typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown');
  }
}
