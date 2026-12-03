// 3D views. Everything shown is driven by real application state:
// the uploaded files, the server-reported pipeline stages, and the audited evidence graph.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

export function webglAvailable() {
  try { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); } catch { return false; }
}

const visible = (el) => el.isConnected && el.offsetWidth > 0 && el.offsetHeight > 0 && document.visibilityState === 'visible';

function label(text, cls) {
  const d = document.createElement('div');
  d.className = `l3d ${cls || ''}`;
  d.innerHTML = text;
  return d;
}

function baseRenderer(container) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.domElement.className = 'gl';
  container.appendChild(renderer.domElement);
  const css = new CSS2DRenderer();
  css.domElement.className = 'gl-labels';
  container.appendChild(css.domElement);
  return { renderer, css };
}

// ------------------------------------------------------------------ stage scene
// Shows ONE pipeline stage at a time (sources → analysis → audit → verdict).
// The app switches stages only when the server reports that the stage has started.
const IVORY = 0xece6da, STONE = 0x8f8a80, EMERALD = 0x5fa883, AMBER = 0xd1a24a, CORAL = 0xd9776b, GRAPHITE = 0x26272b;
const VERDICT_HEX = { Supported: EMERALD, Partially: AMBER, Contradicted: CORAL, Insufficient: STONE };

const AUDIT_PATH = 1.5; // half-width of the audit particle stream
const SHOCK_MAX = 1.55; // largest scale of the verdict pulse ring

export class StageScene {
  constructor(container) {
    this.el = container;
    const { renderer, css } = baseRenderer(container);
    this.renderer = renderer; this.css = css;
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(32, 1, 0.1, 100);
    // The camera keeps this viewing direction; its distance is fitted to the visible models every frame.
    this.viewDir = new THREE.Vector3(0, 0.9, 7.2).normalize();
    this.camDist = 7.2; this.camTarget = 7.2;
    this.camera.position.copy(this.viewDir).multiplyScalar(this.camDist); this.camera.lookAt(0, 0, 0);
    this.clock = new THREE.Clock();
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.75));
    const key = new THREE.DirectionalLight(0xfff4e0, 1.4); key.position.set(3, 5, 6); this.scene.add(key);
    const fill = new THREE.DirectionalLight(0x9fd4bb, 0.5); fill.position.set(-4, -1, 3); this.scene.add(fill);
    this.groups = { sources: this.buildSources([]), analysis: this.buildAnalysis(), audit: this.buildAudit(), verdict: this.buildVerdict() };
    Object.values(this.groups).forEach((g) => { g.visible = false; g.userData.k = 0; this.scene.add(g); });
    // Reach of each stage including its animation (rotations, scan line, particles, verdict pulse).
    this.reach = { sources: this.sourcesReach(), analysis: this.extent(this.groups.analysis, 1.6), audit: this.extent(this.groups.audit, Math.hypot(AUDIT_PATH, 0.45)), verdict: this.extent(this.groups.verdict, Math.hypot(SHOCK_MAX * 0.99, 1.15)) };
    this.current = null; this.failed = false; this.files = [];
    // particles (soft, not additive glow)
    this.N = 120;
    const g = new THREE.BufferGeometry();
    this.pPos = new Float32Array(this.N * 3); this.pCol = new Float32Array(this.N * 3);
    g.setAttribute('position', new THREE.BufferAttribute(this.pPos, 3)); g.setAttribute('color', new THREE.BufferAttribute(this.pCol, 3));
    this.points = new THREE.Points(g, new THREE.PointsMaterial({ size: 0.07, vertexColors: true, transparent: true, opacity: 0.85, depthWrite: false, map: dotTexture() }));
    this.scene.add(this.points);
    this.parts = Array.from({ length: this.N }, () => ({ alive: false }));
    this.ro = new ResizeObserver(() => this.resize()); this.ro.observe(container);
    this.resize();
    this.loop = this.loop.bind(this); requestAnimationFrame(this.loop);
  }

  resize() {
    const w = this.el.clientWidth, h = this.el.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false); this.css.setSize(w, h);
    this.renderer.domElement.style.width = w + 'px'; this.renderer.domElement.style.height = h + 'px';
    this.camera.aspect = w / h; this.camera.updateProjectionMatrix();
    this.camDist = this.fitDistance(); // no visible zoom jump after a resize
  }
  // Radius around the origin that a group can ever occupy: every mesh's bounding sphere, whatever its rotation.
  extent(group, extra = 0) {
    let r = extra;
    group.updateMatrixWorld(true);
    group.traverse((o) => {
      if (!o.geometry || o.userData.noFit) return; // noFit: animated parts accounted for separately
      o.geometry.computeBoundingSphere();
      const bs = o.geometry.boundingSphere, sc = new THREE.Vector3(); o.getWorldScale(sc);
      const c = bs.center.clone().applyMatrix4(o.matrixWorld);
      r = Math.max(r, c.length() + bs.radius * Math.max(sc.x, sc.y, sc.z));
    });
    return r;
  }
  sourcesReach() {
    let r = 0;
    for (const m of this.slabs || []) { const b = m.userData.base; r = Math.max(r, Math.hypot(b.x, b.y + 0.04, b.z) + Math.hypot(0.39, 0.51)); }
    return Math.max(r, 1.45); // particles rise to y = 1.4
  }
  // Distance at which a sphere of the needed radius fits both the vertical and horizontal field of view.
  fitDistance() {
    let need = 0;
    for (const [k, g] of Object.entries(this.groups)) {
      const w = k === this.current ? 1 : g.userData.k;
      if (w > 0.02 || k === this.current) need = Math.max(need, (this.reach[k] || 1.5) + 0.3 * (1 - w)); // 0.3: transition offset
    }
    need = Math.max(need, 1.2) * 1.08; // breathing room
    const v = THREE.MathUtils.degToRad(this.camera.fov) / 2;
    const hz = Math.atan(Math.tan(v) * this.camera.aspect);
    return need / Math.sin(Math.min(v, hz));
  }

  mat(color, o = {}) { return new THREE.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0.15, transparent: true, ...o }); }
  line(color, op = 1) { return new THREE.LineBasicMaterial({ color, transparent: true, opacity: op }); }

  buildSources(files) {
    const g = new THREE.Group();
    const list = files.length ? files.slice(0, 7) : [{ status: 'pending' }];
    this.slabs = list.map((f, i) => {
      const n = list.length, off = i - (n - 1) / 2;
      const col = f.status === 'failed' ? CORAL : f.status === 'pending' ? STONE : EMERALD;
      const m = new THREE.Mesh(new THREE.BoxGeometry(0.78, 1.02, 0.03), this.mat(0x1f2023));
      m.add(new THREE.LineSegments(new THREE.EdgesGeometry(m.geometry), this.line(IVORY, 0.55)));
      for (let k = 0; k < 6; k++) { const ln = new THREE.Mesh(new THREE.PlaneGeometry(k === 0 ? 0.38 : 0.56 - (k % 3) * 0.1, 0.028), new THREE.MeshBasicMaterial({ color: k === 0 ? IVORY : STONE, transparent: true, opacity: k === 0 ? 0.8 : 0.5 })); ln.position.set(-0.08 + (k === 0 ? -0.06 : 0) + ((k % 3) * -0.05), 0.36 - k * 0.13, 0.02); m.add(ln); }
      const tag = new THREE.Mesh(new THREE.PlaneGeometry(0.16, 0.05), new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.9 })); tag.position.set(0.24, -0.41, 0.02); m.add(tag);
      m.userData = { base: new THREE.Vector3(off * 0.62, -off * 0.04, -Math.abs(off) * 0.25), rot: off * 0.16, failed: f.status === 'failed', col: new THREE.Color(col) };
      g.add(m); return m;
    });
    return g;
  }
  buildAnalysis() {
    const g = new THREE.Group();
    this.aWire = new THREE.LineSegments(new THREE.WireframeGeometry(new THREE.IcosahedronGeometry(1.05, 1)), this.line(IVORY, 0.35)); g.add(this.aWire);
    this.aCore = new THREE.Mesh(new THREE.IcosahedronGeometry(0.62, 4), this.mat(GRAPHITE, { emissive: EMERALD, emissiveIntensity: 0.25, roughness: 0.3, metalness: 0.4 })); g.add(this.aCore);
    this.aRings = [0, 1, 2].map((i) => { const r = new THREE.Mesh(new THREE.TorusGeometry(1.35 + i * 0.16, 0.006, 6, 160), new THREE.MeshBasicMaterial({ color: i === 1 ? EMERALD : STONE, transparent: true, opacity: 0.55 })); r.rotation.set(Math.PI / 2 + (i - 1) * 0.5, i * 0.6, 0); g.add(r); return r; });
    return g;
  }
  buildAudit() {
    const g = new THREE.Group();
    this.uRings = [0, 1, 2].map((i) => { const m = new THREE.Mesh(new THREE.TorusGeometry(1.05 - i * 0.22, 0.022, 8, 6 + i * 2), this.mat(0x3a3b40, { emissive: EMERALD, emissiveIntensity: 0.12, metalness: 0.5, roughness: 0.35 })); g.add(m); return m; });
    this.uDoc = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.66, 0.02), this.mat(0x1f2023)); this.uDoc.add(new THREE.LineSegments(new THREE.EdgesGeometry(this.uDoc.geometry), this.line(IVORY, 0.6))); g.add(this.uDoc);
    this.uScan = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 0.012), new THREE.MeshBasicMaterial({ color: EMERALD, transparent: true, opacity: 0.85, side: THREE.DoubleSide })); g.add(this.uScan);
    return g;
  }
  buildVerdict() {
    const g = new THREE.Group();
    this.vMat = this.mat(STONE, { flatShading: true, emissive: STONE, emissiveIntensity: 0.1, roughness: 0.35, metalness: 0.25 });
    this.crystal = new THREE.Mesh(new THREE.OctahedronGeometry(0.8, 0), this.vMat); this.crystal.scale.y = 1.3; g.add(this.crystal);
    this.vWire = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.OctahedronGeometry(0.88, 0)), this.line(IVORY, 0.3)); this.vWire.scale.y = 1.3; g.add(this.vWire);
    this.shock = new THREE.Mesh(new THREE.RingGeometry(0.95, 0.99, 96), new THREE.MeshBasicMaterial({ color: IVORY, transparent: true, opacity: 0, side: THREE.DoubleSide })); this.shock.rotation.x = -Math.PI / 2; this.shock.position.y = -1.15; this.shock.userData.noFit = true; g.add(this.shock);
    return g;
  }

  setFiles(files) {
    const old = this.groups.sources, vis = old.visible, k = old.userData.k;
    this.scene.remove(old);
    this.groups.sources = this.buildSources(files); this.groups.sources.visible = vis; this.groups.sources.userData.k = k;
    this.scene.add(this.groups.sources);
    this.reach.sources = this.sourcesReach();
  }
  // stage: 'sources' | 'analysis' | 'audit' | 'verdict' | null
  show(stage, { failed = false, verdict = null } = {}) {
    this.failed = failed;
    if (stage === 'verdict') {
      const c = VERDICT_HEX[(verdict || '').split(' ')[0]] || STONE;
      this.vMat.color.setHex(c); this.vMat.emissive.setHex(c); this.vMat.emissiveIntensity = verdict ? 0.3 : 0.05;
      this.shock.material.color.setHex(c); this.pulse = verdict ? 1 : 0;
    }
    if (stage !== this.current) { this.current = stage; this.stageT = this.clock.elapsedTime; }
  }

  emit(from, to, color, speed, spread) {
    const p = this.parts.find((q) => !q.alive); if (!p) return;
    Object.assign(p, { alive: true, t: 0, from: from.clone(), to: to.clone(), color: new THREE.Color(color), speed, spread, a: Math.random() * 6.28, r: Math.random() });
  }

  loop() {
    requestAnimationFrame(this.loop);
    if (!visible(this.el)) return;
    const dt = Math.min(0.05, this.clock.getDelta()), t = this.clock.elapsedTime;
    const live = !this.failed;
    // crossfade: only the current stage is visible; others ease out
    for (const [k, g] of Object.entries(this.groups)) {
      const target = k === this.current ? 1 : 0;
      g.userData.k += (target - g.userData.k) * Math.min(1, dt * 6);
      const v = g.userData.k; g.visible = v > 0.01;
      g.scale.setScalar(0.85 + 0.15 * v); g.position.y = (1 - v) * (target ? -0.3 : 0.3);
      g.traverse((o) => { if (o.material) { o.material.opacity = (o.userData.op ??= o.material.opacity) * v; } });
    }
    if (this.failed && this.groups[this.current]) this.groups[this.current].traverse((o) => { if (o.material && o.material.emissive) o.material.emissive.setHex(CORAL); });
    const sp = live ? 1 : 0.1;
    this.camTarget = this.fitDistance();
    this.camDist += (this.camTarget - this.camDist) * Math.min(1, dt * 4);
    if (this.camDist < this.camTarget) this.camDist = Math.max(this.camDist, this.camTarget * 0.97); // never lag far enough to clip
    this.camera.position.copy(this.viewDir).multiplyScalar(this.camDist); this.camera.lookAt(0, 0, 0);
    // sources
    (this.slabs || []).forEach((m, i) => {
      const b = m.userData.base;
      m.position.set(b.x, b.y + Math.sin(t * 1.4 + i) * 0.04 * sp, b.z); m.rotation.y = m.userData.rot + Math.sin(t * 0.5 + i) * 0.05;
    });
    // analysis
    this.aWire.rotation.y += dt * 0.5 * sp; this.aWire.rotation.x += dt * 0.15 * sp;
    this.aRings.forEach((r, i) => { r.rotation.z += dt * (0.35 + i * 0.2) * (i % 2 ? -1 : 1) * sp; });
    this.aCore.material.emissiveIntensity = this.failed ? 0.4 : 0.2 + (Math.sin(t * 2.6) * 0.5 + 0.5) * 0.25;
    // audit
    this.uRings.forEach((r, i) => { r.rotation.z += dt * (0.8 - i * 0.2) * (i % 2 ? -1 : 1) * sp; r.rotation.x = Math.sin(t * 0.6 + i) * 0.35; });
    this.uScan.position.y = Math.sin(t * 2.2) * 0.33 * sp; this.uDoc.rotation.y = Math.sin(t * 0.7) * 0.25;
    // verdict
    this.crystal.rotation.y += dt * 0.4; this.vWire.rotation.y = this.crystal.rotation.y;
    if (this.pulse > 0) { this.pulse = Math.max(0, this.pulse - dt * 0.6); const k = 1 - this.pulse; this.shock.scale.setScalar(1 + k * (SHOCK_MAX - 1)); this.shock.material.opacity = this.pulse * 0.6 * this.groups.verdict.userData.k; }
    // particles tied to current stage
    const rate = !live ? 0 : this.current === 'sources' ? 26 : this.current === 'analysis' ? 30 : this.current === 'audit' ? 22 : 0;
    this.acc = (this.acc || 0) + rate * dt;
    while (this.acc >= 1) {
      this.acc -= 1;
      if (this.current === 'sources') { const m = this.slabs[Math.floor(Math.random() * this.slabs.length)]; if (m && !m.userData.failed) this.emit(m.position.clone().add(new THREE.Vector3((Math.random() - .5) * .5, (Math.random() - .5) * .7, .05)), new THREE.Vector3(0, 1.4, 0), m.userData.col.getHex(), 0.7, 0.4); }
      else if (this.current === 'analysis') this.emit(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, 0), Math.random() < 0.4 ? EMERALD : IVORY, 0.45, 1);
      else if (this.current === 'audit') this.emit(new THREE.Vector3(-AUDIT_PATH, (Math.random() - .5) * 0.8, 0), new THREE.Vector3(AUDIT_PATH, (Math.random() - .5) * 0.8, 0), Math.random() < 0.5 ? EMERALD : STONE, 0.6, 0.2);
    }
    const tmp = new THREE.Vector3();
    for (let i = 0; i < this.N; i++) {
      const p = this.parts[i];
      if (!p.alive) { this.pPos[i * 3 + 1] = -99; continue; }
      p.t += dt * p.speed;
      if (p.t >= 1) { p.alive = false; this.pPos[i * 3 + 1] = -99; continue; }
      if (p.from.equals(p.to)) { const a = p.a + p.t * 6, r = 1.25 + p.r * 0.3; tmp.set(Math.cos(a) * r, Math.sin(a * 1.3 + p.r * 5) * r * 0.45, Math.sin(a) * r); }
      else { tmp.lerpVectors(p.from, p.to, easeInOut(p.t)); tmp.x += Math.sin(p.t * 6 + p.a) * 0.06 * p.spread; }
      this.pPos[i * 3] = tmp.x; this.pPos[i * 3 + 1] = tmp.y; this.pPos[i * 3 + 2] = tmp.z;
      const f = Math.sin(p.t * Math.PI);
      this.pCol[i * 3] = p.color.r * f; this.pCol[i * 3 + 1] = p.color.g * f; this.pCol[i * 3 + 2] = p.color.b * f;
    }
    this.points.geometry.attributes.position.needsUpdate = true; this.points.geometry.attributes.color.needsUpdate = true;
    this.render();
  }
  render() { this.renderer.render(this.scene, this.camera); this.css.render(this.scene, this.camera); }
}

function easeInOut(x) { return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2; }
let _dot;
function dotTexture() {
  if (_dot) return _dot;
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const g = c.getContext('2d'); const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.35, 'rgba(255,255,255,0.7)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
  _dot = new THREE.CanvasTexture(c); return _dot;
}

// ------------------------------------------------------------------ evidence graph
const GEOM = {
  source: () => new THREE.BoxGeometry(0.5, 0.36, 0.36),
  location: () => new THREE.BoxGeometry(0.22, 0.22, 0.22),
  fact: () => new THREE.SphereGeometry(0.19, 24, 16),
  calculation: () => new THREE.OctahedronGeometry(0.25, 0),
  claim: () => new THREE.CylinderGeometry(0.2, 0.2, 0.16, 24),
  assumption: () => new THREE.DodecahedronGeometry(0.2, 0),
  constraint: () => new THREE.BoxGeometry(0.3, 0.3, 0.12),
  missing: () => new THREE.SphereGeometry(0.18, 16, 12),
  contradiction: () => new THREE.TetrahedronGeometry(0.3, 0),
  prediction: () => new THREE.ConeGeometry(0.22, 0.4, 6),
  outcome: () => new THREE.TorusKnotGeometry(0.14, 0.05, 64, 8),
  conclusion: () => new THREE.IcosahedronGeometry(0.42, 1),
};

export class Graph3D {
  constructor(container, { onSelect } = {}) {
    this.el = container; this.onSelect = onSelect;
    const { renderer, css } = baseRenderer(container);
    this.renderer = renderer; this.css = css;
    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.Fog(0x161719, 18, 46);
    this.camera = new THREE.PerspectiveCamera(42, 1, 0.1, 200);
    this.controls = new OrbitControls(this.camera, css.domElement);
    this.controls.enableDamping = true; this.controls.dampingFactor = 0.08; this.controls.autoRotate = true; this.controls.autoRotateSpeed = 0.5; this.controls.maxPolarAngle = Math.PI * 0.85;
    this.controls.addEventListener('start', () => { this.controls.autoRotate = false; });
    this.scene.add(new THREE.AmbientLight(0xfff4e0, 0.85));
    const d = new THREE.DirectionalLight(0xffffff, 1.8); d.position.set(5, 10, 8); this.scene.add(d);
    const p = new THREE.PointLight(0x9fd4bb, 25, 30); p.position.set(-6, 0, 6); this.scene.add(p);
    this.root = new THREE.Group(); this.scene.add(this.root);
    this.ray = new THREE.Raycaster(); this.mouse = new THREE.Vector2(); this.clock = new THREE.Clock();
    this.tip = document.createElement('div'); this.tip.className = 'g3-tip'; this.tip.hidden = true; container.appendChild(this.tip);
    let down = null;
    const dom = css.domElement;
    dom.addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY]; });
    dom.addEventListener('pointerup', (e) => { if (down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) < 5) { const hit = this.pick(e); if (hit) { this.select(hit); this.onSelect && this.onSelect(hit); } else this.select(null); } down = null; });
    dom.addEventListener('pointermove', (e) => { const hit = this.pick(e); dom.style.cursor = hit ? 'pointer' : 'grab'; if (hit) { const n = this.nodes.get(hit); const r = this.el.getBoundingClientRect(); this.tip.hidden = false; this.tip.textContent = n.label; this.tip.style.left = `${e.clientX - r.left + 12}px`; this.tip.style.top = `${e.clientY - r.top + 12}px`; } else this.tip.hidden = true; });
    dom.addEventListener('pointerleave', () => { this.tip.hidden = true; });
    this.ro = new ResizeObserver(() => this.resize()); this.ro.observe(container);
    this.nodes = new Map(); this.selected = null;
    this.loop = this.loop.bind(this); requestAnimationFrame(this.loop);
  }

  resize() {
    const w = this.el.clientWidth, h = this.el.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false); this.css.setSize(w, h);
    this.renderer.domElement.style.width = w + 'px'; this.renderer.domElement.style.height = h + 'px';
    this.camera.aspect = w / h; this.camera.updateProjectionMatrix();
  }

  // graph: {nodes:[{id,type,label,status}], edges:[{source,target,rel,status}]}
  // style: {fill(type)->hex, ring(node)->hex, edge(edge)->hex, layer(type)->number}
  // Remove every node, edge and label of the previous decision (labels are DOM elements and must be removed explicitly).
  clear() {
    this.root.traverse((o) => {
      if (o.isCSS2DObject && o.element && o.element.parentNode) o.element.parentNode.removeChild(o.element);
      if (o.geometry) o.geometry.dispose();
      if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => m.dispose());
    });
    this.root.clear(); this.nodes.clear(); this.selected = null;
    if (this.tip) this.tip.hidden = true;
  }
  setGraph(graph, style) {
    this.clear();
    const groups = {};
    graph.nodes.forEach((n) => { const L = style.layer(n.type); (groups[L] = groups[L] || []).push(n); });
    const layers = Object.keys(groups).map(Number).sort((a, b) => a - b);
    const total = layers.length;
    layers.forEach((L, li) => {
      const arr = groups[L];
      const y = ((total - 1) / 2 - li) * 1.55;
      const r = arr.length <= 1 ? 0 : Math.max(1.6, arr.length * 0.5);
      arr.forEach((n, i) => {
        const a = (i / arr.length) * Math.PI * 2 + li * 0.5;
        const pos = new THREE.Vector3(Math.cos(a) * r, y + (arr.length > 8 ? (i % 2 ? 0.25 : -0.25) : 0), Math.sin(a) * r);
        const fill = style.fill(n.type), ring = style.ring(n);
        const mat = new THREE.MeshStandardMaterial({ color: fill, emissive: ring || fill, emissiveIntensity: ring ? 0.35 : 0.15, roughness: 0.35, metalness: 0.35, transparent: true, opacity: n.type === 'missing' ? 0.45 : 1, flatShading: ['calculation', 'contradiction', 'assumption', 'conclusion'].includes(n.type) });
        const mesh = new THREE.Mesh((GEOM[n.type] || GEOM.fact)(), mat);
        mesh.position.copy(pos); mesh.userData.id = n.id;
        const halo = new THREE.Mesh(mesh.geometry, new THREE.MeshBasicMaterial({ color: ring || 0x475569, side: THREE.BackSide, transparent: true, opacity: 0.85 }));
        halo.scale.setScalar(1.28); mesh.add(halo);
        const lab = label(escapeHTML(n.label.length > 30 ? n.label.slice(0, 28) + '…' : n.label), `g3 t-${n.type}`);
        const lo = new CSS2DObject(lab); lo.position.set(0, -0.42, 0); mesh.add(lo);
        this.root.add(mesh);
        this.nodes.set(n.id, { ...n, mesh, mat, halo, lab, lo, pos, baseOpacity: mat.opacity });
      });
    });
    // edges + flow particles
    const ePos = [], eCol = [];
    this.flows = [];
    graph.edges.forEach((e) => {
      const a = this.nodes.get(e.source), b = this.nodes.get(e.target);
      if (!a || !b) return;
      const c = new THREE.Color(style.edge(e));
      ePos.push(a.pos.x, a.pos.y, a.pos.z, b.pos.x, b.pos.y, b.pos.z);
      eCol.push(c.r, c.g, c.b, c.r, c.g, c.b);
      this.flows.push({ a: a.pos, b: b.pos, c, s: e.source, t: e.target, off: Math.random() });
    });
    const eg = new THREE.BufferGeometry();
    eg.setAttribute('position', new THREE.Float32BufferAttribute(ePos, 3)); eg.setAttribute('color', new THREE.Float32BufferAttribute(eCol, 3));
    this.edgeBase = Float32Array.from(eCol);
    this.edges = new THREE.LineSegments(eg, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.55 }));
    this.root.add(this.edges);
    const fg = new THREE.BufferGeometry();
    this.fPos = new Float32Array(this.flows.length * 3); this.fCol = new Float32Array(this.flows.length * 3);
    fg.setAttribute('position', new THREE.BufferAttribute(this.fPos, 3)); fg.setAttribute('color', new THREE.BufferAttribute(this.fCol, 3));
    this.flowPts = new THREE.Points(fg, new THREE.PointsMaterial({ size: 0.11, vertexColors: true, transparent: true, depthWrite: false, map: dotTexture() }));
    this.root.add(this.flowPts);
    this.applyLabels();
    this.fit();
    this.controls.autoRotate = true;
  }

  applyLabels() {
    const nb = this.selected ? this.neighbours(this.selected) : null;
    for (const [id, n] of this.nodes) {
      const show = nb ? nb.has(id) : ['conclusion', 'source', 'contradiction'].includes(n.type);
      n.lo.visible = show;
      n.lab.classList.toggle('sel', id === this.selected);
      const dim = nb && !nb.has(id);
      n.mat.opacity = dim ? 0.12 : n.baseOpacity; n.halo.material.opacity = dim ? 0.05 : 0.85;
    }
    if (this.edges) {
      const col = this.edges.geometry.attributes.color;
      this.flows.forEach((f, i) => { const on = !nb || (f.s === this.selected || f.t === this.selected); const k = on ? (nb ? 1.6 : 1) : 0.08; for (let j = 0; j < 6; j++) col.array[i * 6 + j] = Math.min(1, this.edgeBase[i * 6 + j] * k); });
      col.needsUpdate = true;
    }
  }

  neighbours(id) {
    const s = new Set([id]);
    this.flows.forEach((f) => { if (f.s === id) s.add(f.t); if (f.t === id) s.add(f.s); });
    return s;
  }

  select(id) {
    this.selected = id && this.nodes.has(id) ? id : null;
    this.applyLabels();
    if (this.selected) { this.controls.autoRotate = false; this.focusTarget = this.nodes.get(this.selected).pos.clone(); }
  }

  fit() {
    const box = new THREE.Box3().setFromObject(this.root);
    if (box.isEmpty()) return;
    const sph = box.getBoundingSphere(new THREE.Sphere());
    const dist = sph.radius / Math.sin(THREE.MathUtils.degToRad(this.camera.fov / 2)) * (this.camera.aspect < 1 ? 1 / this.camera.aspect : 1.08);
    this.controls.target.copy(sph.center);
    this.camera.position.copy(sph.center).add(new THREE.Vector3(0.35, 0.75, 1).normalize().multiplyScalar(Math.max(6, dist)));
    this.camera.near = 0.1; this.camera.far = dist * 4 + 50; this.camera.updateProjectionMatrix();
    this.scene.fog.near = dist * 0.8; this.scene.fog.far = dist * 2.6;
    this.focusTarget = null;
    this.controls.update();
  }

  pick(e) {
    const r = this.el.getBoundingClientRect();
    this.mouse.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.ray.setFromCamera(this.mouse, this.camera);
    const meshes = [...this.nodes.values()].map((n) => n.mesh);
    const hit = this.ray.intersectObjects(meshes, false)[0];
    return hit ? hit.object.userData.id : null;
  }

  loop() {
    requestAnimationFrame(this.loop);
    if (!visible(this.el)) return;
    const dt = Math.min(0.05, this.clock.getDelta()), t = this.clock.elapsedTime;
    if (this.focusTarget) { this.controls.target.lerp(this.focusTarget, 0.08); if (this.controls.target.distanceTo(this.focusTarget) < 0.01) this.focusTarget = null; }
    this.controls.update();
    for (const [id, n] of this.nodes) {
      n.mesh.rotation.y += dt * (n.type === 'conclusion' ? 0.6 : 0.25);
      const s = id === this.selected ? 1.25 + Math.sin(t * 4) * 0.06 : 1;
      n.mesh.scale.setScalar(s);
    }
    if (this.flows && this.flows.length) {
      const nb = this.selected;
      this.flows.forEach((f, i) => {
        const k = (t * 0.35 + f.off) % 1;
        this.fPos[i * 3] = f.a.x + (f.b.x - f.a.x) * k; this.fPos[i * 3 + 1] = f.a.y + (f.b.y - f.a.y) * k; this.fPos[i * 3 + 2] = f.a.z + (f.b.z - f.a.z) * k;
        const on = !nb || f.s === nb || f.t === nb; const g = (on ? 1 : 0.06) * Math.sin(k * Math.PI);
        this.fCol[i * 3] = f.c.r * g; this.fCol[i * 3 + 1] = f.c.g * g; this.fCol[i * 3 + 2] = f.c.b * g;
      });
      this.flowPts.geometry.attributes.position.needsUpdate = true; this.flowPts.geometry.attributes.color.needsUpdate = true;
    }
    this.render();
  }
  render() { this.renderer.render(this.scene, this.camera); this.css.render(this.scene, this.camera); }
}

function escapeHTML(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
