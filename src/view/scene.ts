// 3D inspection view. Reads the compiled yard and recorded frames only; it
// never feeds anything back into the kernel, so rendering cannot change results.

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { Sim } from '../app/sim';
import { hash32 } from '../sim/rng';
import { CP, F, FS, VS, WK } from '../sim/types';

const PALETTE = ['#b5392d', '#1f6391', '#2f7d52', '#d98b1e', '#7d8894', '#cfd3d8', '#8b3d6d', '#1c3d5f'].map((c) => new THREE.Color(c));
const COL = {
  moving: new THREE.Color('#34d399'),
  traffic: new THREE.Color('#fbbf24'),
  crane: new THREE.Color('#60a5fa'),
  charge: new THREE.Color('#2dd4bf'),
  parked: new THREE.Color('#64748b'),
  stalled: new THREE.Color('#f43f5e'),
};

function label(text: string, color = '#e2e8f0', bg = 'rgba(15,23,42,0.78)'): THREE.Sprite {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 72;
  const g = c.getContext('2d')!;
  g.fillStyle = bg;
  g.beginPath();
  g.roundRect(4, 8, 248, 56, 14);
  g.fill();
  g.fillStyle = color;
  g.font = '600 34px system-ui, -apple-system, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(text, 128, 38);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
  s.scale.set(22, 6.2, 1);
  s.renderOrder = 10;
  return s;
}

export class YardScene {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private raf = 0;
  private fitted: 'overview' | 'quay' | 'yard' | 'top' | null = null;
  private last = performance.now();
  private dummy = new THREE.Object3D();
  private tmpColor = new THREE.Color();

  private chassis!: THREE.InstancedMesh;
  private cargo!: THREE.InstancedMesh;
  private lamps!: THREE.InstancedMesh;
  private containers!: THREE.InstancedMesh;
  private ycGroups: THREE.Group[] = [];
  private qcParts: { trolley: THREE.Mesh; load: THREE.Mesh; cable: THREE.Mesh; lastType: number }[] = [];
  private ring!: THREE.Mesh;
  private routeLine!: THREE.Line;
  private disks!: THREE.InstancedMesh;
  private junctions: number[] = [];
  private waitLines!: THREE.LineSegments;
  private closedGroup = new THREE.Group();
  private labels = new THREE.Group();
  private runGroup = new THREE.Group();
  private pos = new Float32Array(0);
  private version = -1;
  private stackKey = '';
  private closedKey = '';
  private frameNo = 0;
  private down = { x: 0, y: 0 };
  private ro: ResizeObserver;

  constructor(private host: HTMLElement, private sim: Sim) {
    const r = (this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' }));
    r.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFSoftShadowMap;
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1.05;
    host.appendChild(r.domElement);

    this.scene.background = new THREE.Color('#b9cadb');
    this.scene.fog = new THREE.Fog('#b9cadb', 1300, 3800);
    this.camera = new THREE.PerspectiveCamera(38, 1, 2, 4000);
    this.controls = new OrbitControls(this.camera, r.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = Math.PI * 0.47;
    this.controls.minDistance = 30;
    this.controls.maxDistance = 2600;
    this.scene.add(new THREE.HemisphereLight('#dbe9ff', '#4a4f57', 1.05));
    const sun = new THREE.DirectionalLight('#fff3dd', 2.6);
    sun.position.set(120, 330, 380);
    sun.target.position.set(290, 0, 90);
    sun.castShadow = true;
    sun.shadow.mapSize.set(4096, 4096);
    const sc = sun.shadow.camera;
    sc.left = -380;
    sc.right = 380;
    sc.top = 260;
    sc.bottom = -260;
    sc.near = 50;
    sc.far = 1000;
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.6;
    this.scene.add(sun, sun.target);

    this.buildStatic();
    this.scene.add(this.runGroup, this.closedGroup, this.labels);

    r.domElement.addEventListener('pointerdown', (e) => {
      this.down = { x: e.clientX, y: e.clientY };
      this.fitted = null;
    });
    r.domElement.addEventListener('wheel', () => (this.fitted = null), { passive: true });
    r.domElement.addEventListener('pointerup', (e) => {
      if (Math.hypot(e.clientX - this.down.x, e.clientY - this.down.y) < 5) this.click(e);
    });
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(host);
    this.resize();
    this.setView('overview', true);
    this.loop();
  }

  dispose(): void {
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    this.controls.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  setView(name: 'overview' | 'quay' | 'yard' | 'top', instant = false): void {
    const views = {
      overview: [[290, 330, 470], [290, 0, 108]],
      quay: [[300, 120, 160], [300, 0, 24]],
      yard: [[560, 120, 330], [330, 0, 130]],
      top: [[290, 640, 121], [290, 0, 120]],
    } as const;
    const t = views[name][1];
    // Pull the wide views back on narrow viewports so the whole terminal stays in frame.
    const aspect = (this.host.clientWidth || 16) / (this.host.clientHeight || 9);
    const need = name === 'overview' ? 1.68 : name === 'top' ? 1.55 : 0;
    const k = Math.max(1, need / aspect);
    let p: number[] = views[name][0].map((c, i) => t[i] + (c - t[i]) * k);
    if (name === 'overview') {
      // Squarer viewports get a steeper look-down so the yard fills the height too.
      const th = ((42 + 20 * Math.min(1, Math.max(0, 2 - aspect))) * Math.PI) / 180;
      const d = 540 * k;
      p = [t[0], d * Math.sin(th), t[2] + d * Math.cos(th)];
    }
    this.sim.follow = false;
    this.fitted = name;
    if (instant) {
      this.camera.position.set(p[0], p[1], p[2]);
      this.controls.target.set(t[0], t[1], t[2]);
      return;
    }
    const p0 = this.camera.position.clone();
    const t0 = this.controls.target.clone();
    const p1 = new THREE.Vector3(p[0], p[1], p[2]);
    const t1 = new THREE.Vector3(t[0], t[1], t[2]);
    const start = performance.now();
    const anim = () => {
      const k = Math.min(1, (performance.now() - start) / 700);
      const e = k * k * (3 - 2 * k);
      this.camera.position.lerpVectors(p0, p1, e);
      this.controls.target.lerpVectors(t0, t1, e);
      if (k < 1) requestAnimationFrame(anim);
    };
    anim();
  }

  private resize(): void {
    const w = this.host.clientWidth || 1;
    const h = this.host.clientHeight || 1;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    if (this.fitted) this.setView(this.fitted, true);
  }

  // -----------------------------------------------------------------------
  // Static world

  private buildStatic(): void {
    const { yard } = this.sim;
    const land = yard.pkg.land;
    const std = (color: string, rough = 0.9, metal = 0) => new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: metal });
    const box = (w: number, h: number, d: number, mat: THREE.Material, x: number, y: number, z: number, shadow = true) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
      m.position.set(x, y, z);
      m.castShadow = shadow;
      m.receiveShadow = true;
      return m;
    };

    const water = new THREE.Mesh(new THREE.PlaneGeometry(5000, 5000), new THREE.MeshStandardMaterial({ color: '#1f5674', roughness: 0.25, metalness: 0.35 }));
    water.rotation.x = -Math.PI / 2;
    water.position.set(290, -2.4, 0);
    this.scene.add(water);
    const w = land.x1 - land.x0 + 24;
    const d = land.y1 - land.y0 + 12;
    this.scene.add(box(w, 4, d, std('#30353d'), land.x0 + (land.x1 - land.x0) / 2, -2, d / 2, false));
    const apron = new THREE.Mesh(new THREE.PlaneGeometry(w, 38), std('#444b56'));
    apron.rotation.x = -Math.PI / 2;
    apron.position.set(290, 0.01, 19);
    apron.receiveShadow = true;
    this.scene.add(apron, box(w, 0.25, 0.9, std('#eab308', 0.6), 290, 0.1, 0.8, false));

    // Lanes, pads and direction arrows as one vertex-coloured mesh.
    const P: number[] = [];
    const C: number[] = [];
    const quad = (ax: number, ay: number, bx: number, by: number, half: number, col: THREE.Color, y: number) => {
      const dx = bx - ax;
      const dy = by - ay;
      const l = Math.hypot(dx, dy) || 1;
      const nx = (-dy / l) * half;
      const ny = (dx / l) * half;
      P.push(ax + nx, y, ay + ny, bx + nx, y, by + ny, bx - nx, y, by - ny, ax + nx, y, ay + ny, bx - nx, y, by - ny, ax - nx, y, ay - ny);
      for (let i = 0; i < 6; i++) C.push(col.r, col.g, col.b);
    };
    const kindCol: Record<string, THREE.Color> = {
      main: new THREE.Color('#535c6b'),
      qc: new THREE.Color('#2d6f8c'),
      yard: new THREE.Color('#84692f'),
      charger: new THREE.Color('#2f7350'),
      depot: new THREE.Color('#515c86'),
    };
    const arrow = new THREE.Color('#a3adbd');
    for (const e of yard.edges) {
      const a = yard.nodes[e.a];
      const b = yard.nodes[e.b];
      const col = e.layby >= 0 ? kindCol[yard.laybys[e.layby].kind] : kindCol.main;
      quad(a.x, a.y, b.x, b.y, e.kind === 'main' ? 2.0 : 1.9, col, e.kind === 'main' ? 0.04 : 0.05);
      if (e.kind === 'main' && e.len > 24) {
        const n = Math.max(1, Math.floor(e.len / 45));
        for (let i = 0; i < n; i++) {
          const s = (e.len * (i + 0.5)) / n;
          const cx = a.x + e.ux * s;
          const cy = a.y + e.uy * s;
          const px = -e.uy;
          const py = e.ux;
          P.push(cx + e.ux * 2.2, 0.07, cy + e.uy * 2.2, cx - e.ux * 1.4 + px * 1.1, 0.07, cy - e.uy * 1.4 + py * 1.1, cx - e.ux * 1.4 - px * 1.1, 0.07, cy - e.uy * 1.4 - py * 1.1);
          for (let k = 0; k < 3; k++) C.push(arrow.r, arrow.g, arrow.b);
        }
      }
    }
    // Stop boxes at every service position.
    for (const lb of yard.laybys) {
      const col = kindCol[lb.kind].clone().lerp(new THREE.Color('#ffffff'), 0.55);
      const x0 = lb.stopX - 7.6;
      const x1 = lb.stopX + 7.6;
      const y0 = lb.stopY - 1.8;
      const y1 = lb.stopY + 1.8;
      quad(x0, y0, x1, y0, 0.14, col, 0.08);
      quad(x0, y1, x1, y1, 0.14, col, 0.08);
      quad(x0, y0, x0, y1, 0.14, col, 0.08);
      quad(x1, y0, x1, y1, 0.14, col, 0.08);
    }
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
    lg.setAttribute('color', new THREE.Float32BufferAttribute(C, 3));
    lg.computeVertexNormals();
    const lanes = new THREE.Mesh(lg, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, side: THREE.DoubleSide }));
    lanes.receiveShadow = true;
    this.scene.add(lanes);

    // Storage blocks: instanced containers, one yard crane each.
    let cap = 0;
    const craneMat = std('#e9a21b', 0.55, 0.2);
    for (const b of yard.blocks) {
      cap += b.bays * b.rows * b.maxTiers;
      const base = new THREE.Mesh(new THREE.PlaneGeometry(b.w + 2, b.d + 2), std('#262a31'));
      base.rotation.x = -Math.PI / 2;
      base.position.set(b.x + b.w / 2, 0.03, b.y + b.d / 2);
      base.receiveShadow = true;
      this.scene.add(base);
      const padY = yard.laybys[b.laybys[0]].stopY;
      const z0 = Math.min(b.y - 1.6, padY - 3.2);
      const z1 = Math.max(b.y + b.d + 1.6, padY + 3.2);
      const g = new THREE.Group();
      for (const sx of [-5.5, 5.5]) {
        g.add(box(0.9, 19, 0.9, craneMat, sx, 9.5, z0), box(0.9, 19, 0.9, craneMat, sx, 9.5, z1), box(1.3, 1.5, z1 - z0 + 1, craneMat, sx, 19.4, (z0 + z1) / 2));
      }
      g.add(box(12, 0.9, 0.9, craneMat, 0, 4.5, z0), box(12, 0.9, 0.9, craneMat, 0, 4.5, z1), box(9, 2.2, 4, std('#3b4350', 0.6), 0, 18.6, padY));
      this.ycGroups.push(g);
      this.scene.add(g);
      const l = label(b.id, '#fde68a');
      l.position.set(b.x + b.w / 2, 26, b.y + b.d / 2);
      this.labels.add(l);
    }
    const cg = new THREE.BoxGeometry(5.95, 2.5, 2.42);
    this.containers = new THREE.InstancedMesh(cg, new THREE.MeshStandardMaterial({ roughness: 0.72, metalness: 0.15 }), cap);
    this.containers.castShadow = true;
    this.containers.receiveShadow = true;
    this.containers.setColorAt(0, PALETTE[0]);
    this.scene.add(this.containers);

    // Quay cranes.
    const qcMat = std('#d4472f', 0.5, 0.25);
    const padZ = yard.laybys[yard.qcs[0].layby].stopY;
    for (const q of yard.qcs) {
      const g = new THREE.Group();
      g.position.x = q.x;
      for (const sx of [-12.5, 12.5]) {
        g.add(box(1.7, 37, 1.7, qcMat, sx, 18.5, 3), box(1.7, 37, 1.7, qcMat, sx, 18.5, 31), box(1.5, 1.8, 29.7, qcMat, sx, 36, 17), box(1.2, 1.2, 29.7, qcMat, sx, 12, 17));
      }
      g.add(box(26.7, 1.8, 1.7, qcMat, 0, 36, 3), box(26.7, 1.8, 1.7, qcMat, 0, 36, 31));
      g.add(box(3.4, 2.4, 92, qcMat, 0, 39, -10), box(2, 17, 2, qcMat, 0, 48, 5), box(9, 5.5, 11, std('#e7eaee', 0.6), 0, 43, 25));
      const tie = box(0.5, 0.5, 47, qcMat, 0, 49, -18);
      tie.rotation.x = -0.34;
      g.add(tie);
      const trolley = box(4.5, 1.6, 4.5, std('#2b313a', 0.6), 0, 37, padZ);
      const load = box(12.1, 2.6, 2.44, new THREE.MeshStandardMaterial({ color: PALETTE[1], roughness: 0.7 }), 0, 30, padZ);
      const cable = box(0.18, 1, 0.18, std('#111827'), 0, 33, padZ, false);
      g.add(trolley, load, cable);
      this.qcParts.push({ trolley, load, cable, lastType: 1 });
      this.scene.add(g);
      const l = label(q.id, '#bae6fd');
      l.position.set(q.x, 62, 8);
      this.labels.add(l);
    }

    // Vessels with deck cargo.
    const hull = std('#1d2b3c', 0.6, 0.3);
    const deck: THREE.Matrix4[] = [];
    const deckCol: THREE.Color[] = [];
    for (const v of yard.pkg.vessels) {
      const len = v.x1 - v.x0;
      const cx = (v.x0 + v.x1) / 2;
      this.scene.add(box(len, 15, 40, hull, cx, 4.5, -27), box(len + 0.4, 2.2, 40.4, std('#8f2d25', 0.7), cx, -2, -27, false), box(13, 24, 34, std('#e6e9ee', 0.7), v.x0 + 14, 24, -27));
      const l = label(v.name, '#e2e8f0');
      l.scale.set(52, 6.2, 1);
      l.position.set(cx, 34, -60);
      this.labels.add(l);
      for (let x = v.x0 + 30; x < v.x1 - 8; x += 13) {
        for (let z = -44; z <= -10; z += 2.62) {
          const tiers = 1 + (hash32(`${v.id}:${x}:${Math.round(z * 10)}`) % 5);
          for (let t = 0; t < tiers; t++) {
            deck.push(new THREE.Matrix4().makeTranslation(x, 13.3 + t * 2.6, z));
            deckCol.push(PALETTE[hash32(`${v.id}${x}${z}${t}`) % 8]);
          }
        }
      }
    }
    const deckMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(12.1, 2.5, 2.42), new THREE.MeshStandardMaterial({ roughness: 0.72, metalness: 0.15 }), deck.length);
    deck.forEach((m, i) => (deckMesh.setMatrixAt(i, m), deckMesh.setColorAt(i, deckCol[i])));
    deckMesh.castShadow = true;
    this.scene.add(deckMesh);

    // Chargers and depot labels.
    const chMat = std('#1f2937', 0.5);
    const glow = new THREE.MeshBasicMaterial({ color: '#34d399' });
    for (const lb of yard.laybys) {
      if (lb.kind === 'charger') {
        this.scene.add(box(2.2, 3, 1.4, chMat, lb.stopX, 1.5, lb.stopY + 4));
        this.scene.add(new THREE.Mesh(new THREE.BoxGeometry(2.3, 0.35, 1.5), glow).translateX(lb.stopX).translateY(2.5).translateZ(lb.stopY + 4));
      }
      if (lb.kind === 'depot' || lb.kind === 'charger') {
        const l = label(lb.name, lb.kind === 'depot' ? '#c7d2fe' : '#a7f3d0');
        l.scale.set(15, 4.2, 1);
        l.position.set(lb.stopX + (lb.kind === 'depot' ? 55 : 0), 9, lb.stopY + (lb.kind === 'charger' ? 6 : -5));
        this.labels.add(l);
      }
    }

    // Overlays.
    this.junctions = yard.nodes.filter((n) => n.junction).map((n) => n.id);
    const disk = new THREE.CircleGeometry(4.2, 24).rotateX(-Math.PI / 2);
    this.disks = new THREE.InstancedMesh(disk, new THREE.MeshBasicMaterial({ color: '#fbbf24', transparent: true, opacity: 0.5, depthWrite: false }), this.junctions.length);
    this.disks.frustumCulled = false;
    this.scene.add(this.disks);
    this.ring = new THREE.Mesh(new THREE.RingGeometry(9.2, 10.2, 48).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: '#22d3ee', transparent: true, opacity: 0.9, depthWrite: false }));
    this.ring.visible = false;
    this.scene.add(this.ring);
    const rg = new THREE.BufferGeometry();
    rg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3 * 400), 3));
    this.routeLine = new THREE.Line(rg, new THREE.LineBasicMaterial({ color: '#22d3ee' }));
    this.routeLine.frustumCulled = false;
    this.scene.add(this.routeLine);
    const wg = new THREE.BufferGeometry();
    wg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3 * 2 * 64), 3));
    this.waitLines = new THREE.LineSegments(wg, new THREE.LineBasicMaterial({ color: '#fb7185' }));
    this.waitLines.frustumCulled = false;
    this.scene.add(this.waitLines);
  }

  private buildRun(): void {
    const n = this.sim.kernel.vehicles.length;
    const spec = this.sim.yard.pkg.vehicle;
    this.runGroup.clear();
    const body = new THREE.BoxGeometry(spec.length, 0.9, spec.width).translate(0, 0.85, 0);
    this.chassis = new THREE.InstancedMesh(body, new THREE.MeshStandardMaterial({ color: '#eef0f3', roughness: 0.5, metalness: 0.3 }), n);
    this.cargo = new THREE.InstancedMesh(new THREE.BoxGeometry(12.1, 2.6, 2.44).translate(0, 2.6, 0), new THREE.MeshStandardMaterial({ roughness: 0.7, metalness: 0.15 }), n);
    this.lamps = new THREE.InstancedMesh(new THREE.BoxGeometry(1.1, 0.5, spec.width + 0.1).translate(spec.length / 2 - 0.6, 1.05, 0), new THREE.MeshBasicMaterial(), n);
    for (const m of [this.chassis, this.cargo, this.lamps]) {
      m.frustumCulled = false;
      m.castShadow = m !== this.lamps;
      this.runGroup.add(m);
    }
    for (let i = 0; i < n; i++) {
      this.cargo.setColorAt(i, PALETTE[0]);
      this.lamps.setColorAt(i, COL.parked);
    }
    this.pos = new Float32Array(n * 2);
    this.stackKey = '';
    this.closedKey = '';
  }

  // -----------------------------------------------------------------------
  // Interaction

  private click(e: PointerEvent): void {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, this.camera);
    const { sim } = this;
    if (sim.pickLane) {
      const p = new THREE.Vector3();
      if (!ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), p)) return;
      let best = -1;
      let bd = 5;
      for (const ed of sim.yard.edges) {
        if (ed.kind !== 'main') continue;
        const a = sim.yard.nodes[ed.a];
        const t = Math.max(0, Math.min(ed.len, (p.x - a.x) * ed.ux + (p.z - a.y) * ed.uy));
        const dd = Math.hypot(p.x - a.x - ed.ux * t, p.z - a.y - ed.uy * t);
        if (dd < bd) {
          bd = dd;
          best = ed.id;
        }
      }
      if (best >= 0) {
        sim.inject('lane', best);
        sim.pickLane = false;
      } else sim.notify('Click directly on a through lane to close it.');
      return;
    }
    const hit = ray.intersectObjects([this.chassis, this.cargo], false)[0];
    sim.selected = hit && hit.instanceId !== undefined ? hit.instanceId : -1;
    if (sim.selected < 0) sim.follow = false;
  }

  // -----------------------------------------------------------------------
  // Per-frame sync

  private loop = (): void => {
    this.raf = requestAnimationFrame(this.loop);
    const now = performance.now();
    const dt = (now - this.last) / 1000;
    this.last = now;
    this.sim.update(dt);
    this.sync();
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  private sync(): void {
    const { sim, dummy } = this;
    if (sim.version !== this.version) {
      this.version = sim.version;
      this.buildRun();
    }
    const { a, b, alpha } = sim.view();
    const n = a.veh.length / FS;
    for (let i = 0; i < n; i++) {
      const o = i * FS;
      const x = a.veh[o + F.x] + (b.veh[o + F.x] - a.veh[o + F.x]) * alpha;
      const z = a.veh[o + F.y] + (b.veh[o + F.y] - a.veh[o + F.y]) * alpha;
      let dh = b.veh[o + F.h] - a.veh[o + F.h];
      if (dh > Math.PI) dh -= 2 * Math.PI;
      else if (dh < -Math.PI) dh += 2 * Math.PI;
      const h = a.veh[o + F.h] + dh * alpha;
      this.pos[i * 2] = x;
      this.pos[i * 2 + 1] = z;
      dummy.position.set(x, 0, z);
      dummy.rotation.set(0, -h, 0);
      dummy.scale.setScalar(1);
      dummy.updateMatrix();
      this.chassis.setMatrixAt(i, dummy.matrix);
      this.lamps.setMatrixAt(i, dummy.matrix);
      const cargo = a.veh[o + F.cargo];
      if (cargo < 0) dummy.scale.setScalar(0);
      else this.cargo.setColorAt(i, PALETTE[cargo]);
      dummy.updateMatrix();
      this.cargo.setMatrixAt(i, dummy.matrix);
      const wk = a.veh[o + F.waitKind];
      const st = a.veh[o + F.state];
      const c =
        wk === WK.stalled
          ? COL.stalled
          : wk === WK.craneWait || wk === WK.service
            ? COL.crane
            : wk === WK.charging
              ? COL.charge
              : st === VS.idle || st === VS.parked || wk === WK.parked
                ? COL.parked
                : wk !== WK.none
                  ? COL.traffic
                  : COL.moving;
      this.lamps.setColorAt(i, c);
    }
    this.chassis.instanceMatrix.needsUpdate = true;
    this.lamps.instanceMatrix.needsUpdate = true;
    this.cargo.instanceMatrix.needsUpdate = true;
    if (this.lamps.instanceColor) this.lamps.instanceColor.needsUpdate = true;
    if (this.cargo.instanceColor) this.cargo.instanceColor.needsUpdate = true;

    // Cranes.
    const nq = sim.yard.qcs.length;
    const padZ = sim.yard.laybys[sim.yard.qcs[0].layby].stopY;
    for (let q = 0; q < nq; q++) {
      const part = this.qcParts[q];
      const phase = a.cranes[q * 3];
      const prog = a.cranes[q * 3 + 1] + (b.cranes[q * 3] === phase ? (b.cranes[q * 3 + 1] - a.cranes[q * 3 + 1]) * alpha : 0);
      const type = a.cranes[q * 3 + 2];
      let z = padZ;
      let y = 30;
      let show = phase === CP.starved;
      if (phase === CP.handling) {
        part.lastType = type || part.lastType;
        y = type === 2 ? 4 + 26 * prog : 30 - 26 * prog;
        show = true;
      } else if (phase === CP.cycle) {
        z = padZ + (-30 - padZ) * Math.sin(Math.PI * Math.min(1, prog));
        show = part.lastType === 2 ? prog < 0.5 : prog > 0.5;
      }
      part.trolley.position.z = z;
      part.load.position.set(0, y, z);
      part.load.visible = show;
      part.cable.position.set(0, (37 + y) / 2, z);
      part.cable.scale.y = Math.max(0.1, 37 - y);
    }
    for (let i = 0; i < this.ycGroups.length; i++) {
      const o = (nq + i) * 3;
      this.ycGroups[i].position.x = a.cranes[o] + (b.cranes[o] - a.cranes[o]) * alpha;
    }

    // Reservations.
    this.disks.visible = sim.layers.reservations;
    if (sim.layers.reservations) {
      for (let i = 0; i < this.junctions.length; i++) {
        const nd = sim.yard.nodes[this.junctions[i]];
        dummy.position.set(nd.x, 0.12, nd.y);
        dummy.rotation.set(0, 0, 0);
        dummy.scale.setScalar(a.owners[nd.id] >= 0 ? 1 : 0);
        dummy.updateMatrix();
        this.disks.setMatrixAt(i, dummy.matrix);
      }
      this.disks.instanceMatrix.needsUpdate = true;
    }

    // Wait-for links.
    this.waitLines.visible = sim.layers.waits;
    if (sim.layers.waits) {
      const arr = (this.waitLines.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;
      let k = 0;
      for (let i = 0; i < n && k < 64; i++) {
        const bl = a.veh[i * FS + F.blocker];
        if (bl < 0 || bl >= n) continue;
        arr.set([this.pos[i * 2], 3.4, this.pos[i * 2 + 1], this.pos[bl * 2], 3.4, this.pos[bl * 2 + 1]], k * 6);
        k++;
      }
      this.waitLines.geometry.setDrawRange(0, k * 2);
      this.waitLines.geometry.getAttribute('position').needsUpdate = true;
    }

    // Selection, route and follow camera.
    const sel = sim.selected;
    this.ring.visible = sel >= 0 && sel < n;
    this.routeLine.visible = false;
    if (this.ring.visible) {
      const x = this.pos[sel * 2];
      const z = this.pos[sel * 2 + 1];
      this.ring.position.set(x, 0.2, z);
      if (sim.follow) {
        const d = new THREE.Vector3(x, 0, z).sub(this.controls.target).multiplyScalar(0.12);
        this.controls.target.add(d);
        this.camera.position.add(d);
      }
      if (sim.layers.route) {
        let route: number[] | null = null;
        const log = sim.kernel.routeLog;
        for (let i = log.length - 1; i >= 0; i--) {
          if (log[i].v === sel && log[i].tick <= a.tick) {
            route = log[i].route;
            break;
          }
        }
        if (route) {
          const arr = (this.routeLine.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;
          let k = 0;
          arr.set([x, 0.5, z], 0);
          k++;
          for (let i = Math.min(route.length - 1, a.veh[sel * FS + F.ri]); i < route.length && k < 399; i++) {
            const nd = sim.yard.nodes[sim.yard.edges[route[i]].b];
            const lb = i === route.length - 1 ? sim.yard.laybys[sim.yard.edges[route[i]].layby] : null;
            arr.set(lb ? [lb.stopX, 0.5, lb.stopY] : [nd.x, 0.5, nd.y], k * 3);
            k++;
          }
          this.routeLine.geometry.setDrawRange(0, k);
          this.routeLine.geometry.getAttribute('position').needsUpdate = true;
          this.routeLine.visible = true;
        }
      }
    }
    this.labels.visible = sim.layers.labels;

    if (this.frameNo++ % 15 === 0) {
      this.syncStacks(a.tick);
      this.syncClosed(a.tick);
    }
  }

  /** Yard stacks at the viewed time: initial inventory plus recorded moves. */
  private syncStacks(tick: number): void {
    const k = this.sim.kernel;
    const log = k.stackLog;
    let count = 0;
    while (count < log.length && log[count] <= tick) count += 4;
    const key = `${this.version}:${count}`;
    if (key === this.stackKey) return;
    this.stackKey = key;
    const heights = k.initialHeights.map((h) => h.slice());
    for (let i = 0; i < count; i += 4) heights[log[i + 1]][log[i + 2]] += log[i + 3];
    const m = new THREE.Matrix4();
    let idx = 0;
    for (const b of this.sim.yard.blocks) {
      const h = heights[b.idx];
      for (let s = 0; s < h.length; s++) {
        const bay = Math.floor(s / b.rows);
        const row = s % b.rows;
        for (let t = 0; t < h[s]; t++) {
          m.makeTranslation(b.x + (bay + 0.5) * b.bayPitch, 1.3 + t * 2.6, b.y + (row + 0.5) * b.rowPitch);
          this.containers.setMatrixAt(idx, m);
          this.containers.setColorAt(idx, PALETTE[hash32(`${b.idx}:${s}:${t}`) % 8]);
          idx++;
        }
      }
    }
    this.containers.count = idx;
    this.containers.instanceMatrix.needsUpdate = true;
    if (this.containers.instanceColor) this.containers.instanceColor.needsUpdate = true;
  }

  private syncClosed(tick: number): void {
    const closed = new Set<number>();
    for (const e of this.sim.kernel.log) {
      if (e.tick > tick) break;
      if (e.type === 'fault' && e.msg.startsWith('Lane')) closed.add(e.ref);
      else if (e.type === 'faultEnd' && e.msg.startsWith('Lane')) closed.delete(e.ref);
    }
    const key = [...closed].join(',');
    if (key === this.closedKey) return;
    this.closedKey = key;
    this.closedGroup.clear();
    const mat = new THREE.MeshBasicMaterial({ color: '#f43f5e', transparent: true, opacity: 0.6, depthWrite: false });
    for (const id of closed) {
      const e = this.sim.yard.edges[id];
      const a = this.sim.yard.nodes[e.a];
      const m = new THREE.Mesh(new THREE.BoxGeometry(e.len, 0.5, 4.4), mat);
      m.position.set(a.x + (e.ux * e.len) / 2, 0.3, a.y + (e.uy * e.len) / 2);
      m.rotation.y = -Math.atan2(e.uy, e.ux);
      this.closedGroup.add(m);
    }
  }
}
