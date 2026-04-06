/* ═══════════════════════════════════════════════════════════════════
   NEURO-NERF 3D EXPLAINER — scene3d.js  v5  (restored + polished)

   3-Phase sequence (≈28 s) — isometric follow camera:
     Phase 1 — NeRF scanning: drone flies, voxels build     (8 s)
     Phase 2 — Map-guided navigation: path + drone flies    (8 s)
     Phase 3 — BCI command → labeled intent → target        (9 s)
     Hold     — end card                                    (3 s)

   Camera: smooth isometric follow that stays behind-above the drone,
   always 8–10 units back so the environment context is always visible.
   The drone is always in the lower-centre of frame.

   PUBLIC API:
     window.NeuroScene.initNeuroScene(canvasEl, hudContainer)
     window.NeuroScene.playNeuroNerfSequence()
     window.NeuroScene.pauseNeuroSequence()
     window.NeuroScene.disposeNeuroScene()
   ═══════════════════════════════════════════════════════════════════ */

'use strict';

/* ── TIMING ──────────────────────────────────────────────────────── */
const DUR = {
  SCAN:  8.0,
  NAV:   8.0,
  BCI:   9.0,
  HOLD:  3.0,
};

/* ── COLORS ──────────────────────────────────────────────────────── */
const C = {
  BG:       0x060a10,
  CYAN:     0x00D0DC,
  CYAN_DIM: 0x005060,
  GREEN:    0x22C47B,
  ORANGE:   0xFF6B35,
  WALL:     0x1e3050,
  WALL_E:   0x3a5580,
  DEBRIS:   0x1a2a40,
  DEBRIS_E: 0x2e4560,
  FLOOR:    0x0d1828,
};

const FH = 1.5; // drone flight height

/* ── STATE ───────────────────────────────────────────────────────── */
let _rdr, _scene, _cam, _clock, _raf = null, _disposed = false;
let _drone, _rotors = [], _glowRing, _droneGlow, _cyanLight;
let _frustumCone, _frustumEdge;
let _voxGrp, _voxQueue = [], _voxBatch = 0;
let _pathLine, _ptSpheres = [], _bciPathLine;
let _targetHalo, _targetBeacon;
let _bciBeamMat, _bciBeam, _bciPulseMat, _bciPulse;
let _eegHudEl, _cmdHudEl, _alertHudEl, _waveHudEl;
let _operatorEl, _intentEl, _bciLabelEl;
let _seqT = 0, _playing = false, _phase = 0, _waveOff = 0;

/* Paths — all waypoints verified in open corridor space */
const SCAN_WPS = [];
const NAV_WPS  = [];
const BCI_WPS  = [];

/* ═══════════════════════════════════════════════════════════════════
   PUBLIC API
   ═══════════════════════════════════════════════════════════════════ */
function initNeuroScene(canvasEl, hudContainer) {
  if (_rdr) disposeNeuroScene();
  _disposed = false;

  _eegHudEl   = hudContainer?.querySelector('#nn-eeg-status');
  _cmdHudEl   = hudContainer?.querySelector('#nn-cmd-value');
  _alertHudEl = hudContainer?.querySelector('#nn-alert');
  _waveHudEl  = hudContainer?.querySelector('#nn-wave');

  _buildOperatorPanel(hudContainer);
  _buildWaypoints();
  _buildScene(canvasEl);
  _buildEnvironment();
  _buildVoxels();
  _buildDrone();
  _buildFrustum();
  _buildPaths();
  _buildTarget();
  _buildBCIBeam();

  _rdr.render(_scene, _cam);
  _renderLoop();
}

function playNeuroNerfSequence() {
  _seqT  = 0;
  _phase = 0;
  _voxBatch = 0;
  _waveOff  = 0;
  _playing  = true;

  /* Reset voxels */
  _voxGrp.children.forEach(v => { v.visible = false; v.material.opacity = 0; });

  /* Reset path */
  _pathLine.visible    = false;
  _bciPathLine.visible = false;
  _ptSpheres.forEach(s => { s.visible = false; s.material.opacity = 0; });

  /* Reset target */
  _targetHalo.visible    = false;
  _targetBeacon.visible  = false;
  _targetHalo.material.opacity    = 0;
  _targetBeacon.material.opacity  = 0;

  /* Reset BCI */
  _bciBeam.visible  = false;
  _bciPulse.visible = false;
  _bciBeamMat.opacity  = 0;
  _bciPulseMat.opacity = 0;

  /* Reset frustum */
  _frustumCone.visible = false;
  _frustumEdge.visible = false;

  /* Reset drone */
  const sp = SCAN_WPS[0];
  _drone.position.set(sp.x, FH, sp.z);
  _drone.rotation.set(0, 0, 0);

  /* Reset operator panel */
  if (_operatorEl) _operatorEl.style.opacity = '0';
  if (_intentEl)   { _intentEl.textContent = 'EEG intent: STANDBY'; _intentEl.style.color = '#c8d8ee'; }
  if (_bciLabelEl) _bciLabelEl.textContent = 'BCI READY';

  /* Reset HUD */
  _hud('standby', 'STANDBY', '—');

  /* Set initial camera behind-above start position */
  _cam.position.set(sp.x + 2, sp.y + 10, sp.z + 12);
  _cam.lookAt(sp.x, FH, sp.z - 2);

  _clock.start();
}

function pauseNeuroSequence() { _playing = !_playing; }

function disposeNeuroScene() {
  _disposed = true;
  if (_raf) { cancelAnimationFrame(_raf); _raf = null; }
  if (_rdr) { _rdr.dispose(); _rdr = null; }
  _scene = null;
}

/* ═══════════════════════════════════════════════════════════════════
   WAYPOINTS
   Layout: X∈[-8,8], Z∈[-8,7], corridors left(X≈-5), centre(X≈0), right(X≈5)
   ═══════════════════════════════════════════════════════════════════ */
function _buildWaypoints() {
  const h = FH;

  /* Phase 1: scanning loop through open areas */
  [
    [-5, h,  6],
    [-5, h,  2],
    [-5, h, -3],
    [-1, h, -4],
    [ 1, h, -1],
    [ 1, h,  3],
  ].forEach(([x,y,z]) => SCAN_WPS.push(new THREE.Vector3(x,y,z)));

  /* Phase 2: nav deeper using the built map */
  [
    [ 1, h,  3],
    [ 1, h, -1],
    [ 4, h, -3],
    [ 4, h, -6],
  ].forEach(([x,y,z]) => NAV_WPS.push(new THREE.Vector3(x,y,z)));

  /* Phase 3: BCI-guided extension to target */
  [
    [ 4, h, -6],
    [ 5, h, -7],
  ].forEach(([x,y,z]) => BCI_WPS.push(new THREE.Vector3(x,y,z)));
}

/* ═══════════════════════════════════════════════════════════════════
   SCENE
   ═══════════════════════════════════════════════════════════════════ */
function _buildScene(canvas) {
  const W = Math.max(canvas.offsetWidth,  800);
  const H = Math.max(canvas.offsetHeight, 480);

  _rdr = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, premultipliedAlpha: false });
  _rdr.setPixelRatio(Math.min(devicePixelRatio, 1.5));
  _rdr.setSize(W, H, false);
  _rdr.setClearColor(C.BG, 1.0);

  _scene = new THREE.Scene();
  _scene.fog = new THREE.FogExp2(C.BG, 0.018); // gentle fog — doesn't hide nearby geometry

  _cam = new THREE.PerspectiveCamera(55, W / H, 0.1, 100);
  const sp = SCAN_WPS[0];
  _cam.position.set(sp.x + 2, 10, sp.z + 12);
  _cam.lookAt(sp.x, FH, sp.z - 2);

  /* Bright lighting so environment is visible from frame 1 */
  _scene.add(new THREE.AmbientLight(0x445577, 1.8));
  const sun = new THREE.DirectionalLight(0x7799cc, 1.2);
  sun.position.set(5, 12, 8);
  _scene.add(sun);
  const fill = new THREE.DirectionalLight(0x334466, 0.5);
  fill.position.set(-5, 6, -4);
  _scene.add(fill);

  /* Cyan point light tracks drone */
  _cyanLight = new THREE.PointLight(C.CYAN, 1.5, 9);
  _scene.add(_cyanLight);

  _clock = new THREE.Clock(false);

  new ResizeObserver(() => {
    if (!_rdr || !canvas) return;
    const w = Math.max(canvas.offsetWidth, 200);
    const h = Math.max(canvas.offsetHeight, 100);
    _rdr.setSize(w, h, false);
    _cam.aspect = w / h;
    _cam.updateProjectionMatrix();
  }).observe(canvas);
}

/* ═══════════════════════════════════════════════════════════════════
   ENVIRONMENT
   ═══════════════════════════════════════════════════════════════════ */
function _buildEnvironment() {
  const wM = new THREE.MeshLambertMaterial({ color: C.WALL });
  const dM = new THREE.MeshLambertMaterial({ color: C.DEBRIS });

  function solid(x, y, z, w, h, d, ry = 0, mat = wM, ec = C.WALL_E) {
    const g = new THREE.BoxGeometry(w, h, d);
    const m = new THREE.Mesh(g, mat);
    m.position.set(x, y, z);
    m.rotation.y = ry;
    _scene.add(m);
    const el = new THREE.LineSegments(
      new THREE.EdgesGeometry(g),
      new THREE.LineBasicMaterial({ color: ec })
    );
    el.position.copy(m.position);
    el.rotation.y = ry;
    _scene.add(el);
  }

  /* Floor */
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(24, 20),
    new THREE.MeshLambertMaterial({ color: C.FLOOR })
  );
  floor.rotation.x = -Math.PI / 2;
  _scene.add(floor);

  const grid = new THREE.GridHelper(24, 24, 0x2a4060, 0x1a2840);
  grid.position.y = 0.01;
  _scene.add(grid);

  /* Outer walls */
  solid(-8.85, 2.5,  0,   0.3, 5, 18);
  solid( 8.85, 2.5,  0,   0.3, 5, 18);
  solid(  0,   2.5, -8,  18,   5, 0.3);
  solid( -5,   2.5,  7,   6,   5, 0.3);
  solid(  5,   2.5,  7,   6,   5, 0.3);

  /* Interior dividers — create 3 clear corridors */
  solid(-3.0, 2.0,  0,   0.3, 4, 10);   // left-centre divider
  solid( 2.8, 2.0, -3,   0.3, 4,  8);   // centre-right divider

  /* Pillars */
  solid(-6.5, 2.0,  4,  0.65, 4, 0.65);
  solid(-6.5, 2.0, -3,  0.65, 4, 0.65);
  solid( 6.0, 2.0,  3,  0.65, 4, 0.65);
  solid( 6.0, 2.0, -5,  0.65, 4, 0.65);
  solid(  0,  2.0,  4,  0.65, 4, 0.65);

  /* Fallen beams (above FH, never block path) */
  const bM = new THREE.MeshLambertMaterial({ color: 0x1e3048 });
  solid( 1,  3.7,  5,  7,  0.22, 0.35,  0.2,  bM, 0x2e4560);
  solid(-4,  3.5, -3,  5,  0.22, 0.35, -0.12, bM, 0x2e4560);
  solid( 5,  3.3, -6,  4,  0.22, 0.35,  0.25, bM, 0x2e4560);

  /* Debris */
  const deb = [
    [-7.2,  3.5], [-7.0, -2.0], [-1.5, 3.0],
    [ 0.5,  5.0], [ 3.0,  1.0], [ 6.5,  0.5],
    [ 6.5, -6.0], [-5.0, -6.5], [ 0.5, -7.0],
  ];
  deb.forEach(([dx, dz], i) => {
    const sx = 0.6 + (i % 3) * 0.25, sy = 0.35 + (i % 4) * 0.18, sz = 0.5 + (i % 2) * 0.3;
    solid(dx, sy/2, dz, sx, sy, sz, i * 0.38, dM, C.DEBRIS_E);
  });
}

/* ═══════════════════════════════════════════════════════════════════
   VOXEL FIELD
   ═══════════════════════════════════════════════════════════════════ */
function _buildVoxels() {
  _voxGrp  = new THREE.Group();
  _voxQueue = [];
  _scene.add(_voxGrp);

  const S   = 0.3;
  const geo = new THREE.BoxGeometry(S, S, S);
  const pos = [];

  function wallStrip(axis, fixed, a0, a1, y0, y1) {
    for (let a = a0; a <= a1; a += S * 2.8) {
      for (let y = y0; y <= y1; y += S * 2.8) {
        if (_det(a, y + fixed) < 0.5) continue;
        pos.push(axis === 'x'
          ? { x: fixed, y, z: a, t: 'wall' }
          : { x: a, y, z: fixed, t: 'wall' });
      }
    }
  }

  wallStrip('x', -8.7, -7, 7, 0.15, 4.5);
  wallStrip('x',  8.7, -7, 7, 0.15, 4.5);
  wallStrip('z', -7.7, -8, 8, 0.15, 4.5);
  wallStrip('x', -3.0, -4.5, 4.5, 0.15, 3.8);
  wallStrip('x',  2.8, -6.5, 3.5, 0.15, 3.8);

  /* Floor */
  for (let x = -8; x <= 8; x += S * 3.0) {
    for (let z = -7; z <= 7; z += S * 3.0) {
      if (_det(x, z) > 0.55) pos.push({ x, y: 0.14, z, t: 'floor' });
    }
  }

  const sp = SCAN_WPS[0];
  pos.sort((a, b) =>
    Math.hypot(a.x - sp.x, a.z - sp.z) -
    Math.hypot(b.x - sp.x, b.z - sp.z)
  );

  pos.forEach(p => {
    const t   = _det(p.x, p.z);
    const col = p.t === 'wall'
      ? _lerpc(C.CYAN_DIM, C.CYAN, t * 0.6)
      : _lerpc(C.CYAN_DIM, C.CYAN, t * 0.9);
    const mat = new THREE.MeshBasicMaterial({
      color: col, transparent: true, opacity: 0,
      wireframe: t < 0.3,
    });
    const v = new THREE.Mesh(geo.clone(), mat);
    v.position.set(p.x, p.y, p.z);
    v.visible = false;
    _voxGrp.add(v);
    _voxQueue.push(v);
  });
}

/* ═══════════════════════════════════════════════════════════════════
   DRONE
   ═══════════════════════════════════════════════════════════════════ */
function _buildDrone() {
  _drone  = new THREE.Group();
  _rotors = [];

  const bM = new THREE.MeshLambertMaterial({ color: 0x2a4060 });
  const aM = new THREE.MeshLambertMaterial({ color: 0x1e3050 });
  const cM = new THREE.MeshBasicMaterial({ color: C.CYAN });
  const rM = new THREE.MeshBasicMaterial({ color: C.CYAN, transparent: true, opacity: 0.28, side: THREE.DoubleSide });

  /* Body */
  _drone.add(_mk(new THREE.BoxGeometry(0.55, 0.14, 0.55), bM));
  const hub = _mk(new THREE.SphereGeometry(0.1, 10, 8), cM);
  hub.position.y = 0.1;
  _drone.add(hub);

  /* Camera pod */
  const pod = _mk(new THREE.BoxGeometry(0.13, 0.09, 0.09), cM);
  pod.position.set(0, -0.04, 0.32);
  _drone.add(pod);

  /* Drone glow sphere (BCI receive) */
  _droneGlow = _mk(
    new THREE.SphereGeometry(0.65, 12, 10),
    new THREE.MeshBasicMaterial({ color: C.CYAN, transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false })
  );
  _drone.add(_droneGlow);

  /* Arms + rotors */
  [
    new THREE.Vector3( 0.62, 0,  0.62),
    new THREE.Vector3(-0.62, 0,  0.62),
    new THREE.Vector3( 0.62, 0, -0.62),
    new THREE.Vector3(-0.62, 0, -0.62),
  ].forEach((dir, i) => {
    const arm = _mk(new THREE.CylinderGeometry(0.022, 0.022, dir.length(), 4), aM);
    arm.position.copy(dir.clone().multiplyScalar(0.5));
    arm.lookAt(dir); arm.rotateX(Math.PI / 2);
    _drone.add(arm);
    const motor = _mk(new THREE.CylinderGeometry(0.066, 0.066, 0.066, 8), bM);
    motor.position.copy(dir);
    _drone.add(motor);
    const rotor = _mk(new THREE.CircleGeometry(0.24, 14), rM);
    rotor.rotation.x = -Math.PI / 2;
    rotor.position.copy(dir).setY(dir.y + 0.045);
    _drone.add(rotor);
    _rotors.push(rotor);
  });

  /* Glow ring */
  _glowRing = _mk(
    new THREE.RingGeometry(0.32, 0.42, 28),
    new THREE.MeshBasicMaterial({ color: C.CYAN, transparent: true, opacity: 0.55, side: THREE.DoubleSide })
  );
  _glowRing.rotation.x = -Math.PI / 2;
  _glowRing.position.y = -0.18;
  _drone.add(_glowRing);

  _drone.position.set(SCAN_WPS[0].x, FH, SCAN_WPS[0].z);
  _scene.add(_drone);
}

/* ═══════════════════════════════════════════════════════════════════
   FRUSTUM CONE (scanning phase)
   ═══════════════════════════════════════════════════════════════════ */
function _buildFrustum() {
  const g = new THREE.ConeGeometry(1.4, 2.8, 8, 1, true);

  _frustumCone = _mk(g, new THREE.MeshBasicMaterial({
    color: C.CYAN, transparent: true, opacity: 0.07,
    side: THREE.DoubleSide, depthWrite: false
  }));
  _frustumCone.rotation.x = Math.PI;
  _frustumCone.position.y = -1.4;
  _drone.add(_frustumCone);

  _frustumEdge = new THREE.LineSegments(
    new THREE.EdgesGeometry(g),
    new THREE.LineBasicMaterial({ color: C.CYAN, transparent: true, opacity: 0.4 })
  );
  _frustumEdge.rotation.x = Math.PI;
  _frustumEdge.position.y = -1.4;
  _drone.add(_frustumEdge);

  _frustumCone.visible = false;
  _frustumEdge.visible = false;
}

/* ═══════════════════════════════════════════════════════════════════
   PATH VISUALS
   ═══════════════════════════════════════════════════════════════════ */
function _buildPaths() {
  const pM = new THREE.LineBasicMaterial({ color: C.CYAN, transparent: true, opacity: 0 });
  _pathLine = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints(NAV_WPS.map(v => v.clone())),
    pM
  );
  _pathLine.visible = false;
  _scene.add(_pathLine);

  NAV_WPS.forEach((pt, i) => {
    const sm = new THREE.MeshBasicMaterial({
      color: i === NAV_WPS.length - 1 ? C.GREEN : C.CYAN,
      transparent: true, opacity: 0
    });
    const s = _mk(new THREE.SphereGeometry(0.14, 8, 6), sm);
    s.position.copy(pt);
    s.visible = false;
    _scene.add(s);
    _ptSpheres.push(s);
  });

  const bM = new THREE.LineBasicMaterial({ color: C.CYAN, transparent: true, opacity: 0 });
  _bciPathLine = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints(BCI_WPS.map(v => v.clone())),
    bM
  );
  _bciPathLine.visible = false;
  _scene.add(_bciPathLine);
}

/* ═══════════════════════════════════════════════════════════════════
   TARGET ZONE
   ═══════════════════════════════════════════════════════════════════ */
function _buildTarget() {
  const tgt = BCI_WPS[BCI_WPS.length - 1];

  _targetHalo = _mk(
    new THREE.RingGeometry(0.55, 0.82, 32),
    new THREE.MeshBasicMaterial({ color: C.CYAN, transparent: true, opacity: 0, side: THREE.DoubleSide })
  );
  _targetHalo.rotation.x = -Math.PI / 2;
  _targetHalo.position.set(tgt.x, 0.06, tgt.z);
  _targetHalo.visible = false;
  _scene.add(_targetHalo);

  _targetBeacon = _mk(
    new THREE.CylinderGeometry(0.045, 0.045, 3.5, 8),
    new THREE.MeshBasicMaterial({ color: C.CYAN, transparent: true, opacity: 0 })
  );
  _targetBeacon.position.set(tgt.x, 1.75, tgt.z);
  _targetBeacon.visible = false;
  _scene.add(_targetBeacon);
}

/* ═══════════════════════════════════════════════════════════════════
   BCI BEAM
   ═══════════════════════════════════════════════════════════════════ */
function _buildBCIBeam() {
  _bciBeamMat  = new THREE.LineBasicMaterial({ color: C.CYAN, transparent: true, opacity: 0 });
  _bciBeam = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(1,0,0)]),
    _bciBeamMat
  );
  _bciBeam.visible = false;
  _scene.add(_bciBeam);

  _bciPulseMat = new THREE.MeshBasicMaterial({ color: C.CYAN, transparent: true, opacity: 0 });
  _bciPulse = _mk(new THREE.SphereGeometry(0.22, 10, 8), _bciPulseMat);
  _bciPulse.visible = false;
  _scene.add(_bciPulse);
}

/* ═══════════════════════════════════════════════════════════════════
   OPERATOR PANEL (DOM)
   ═══════════════════════════════════════════════════════════════════ */
function _buildOperatorPanel(hudContainer) {
  if (!hudContainer) return;
  const root = hudContainer.parentElement || hudContainer;

  /* Clean up any previously injected panel */
  root.querySelector('#nn-operator')?.remove();
  root.querySelector('#nn-target-label')?.remove();

  const op = document.createElement('div');
  op.id = 'nn-operator';
  op.style.cssText = `
    position:absolute; top:10px; right:10px; z-index:20;
    background:rgba(6,10,16,0.88);
    backdrop-filter:blur(8px); -webkit-backdrop-filter:blur(8px);
    border:1px solid rgba(0,208,220,0.3); border-radius:8px;
    padding:10px 14px; min-width:195px;
    font-family:'DM Sans',sans-serif;
    opacity:0; transition:opacity 0.5s ease; pointer-events:none;
    display:flex; flex-direction:column; gap:7px;
  `;
  op.innerHTML = `
    <div style="display:flex;align-items:center;gap:9px;">
      <svg width="32" height="32" viewBox="0 0 32 32" fill="none">
        <circle cx="16" cy="13" r="7.5" stroke="#00D0DC" stroke-width="1.3" fill="rgba(0,208,220,0.07)"/>
        <path d="M8.5 13 Q7.5 7.5 16 6.5 Q24.5 7.5 23.5 13" stroke="#00D0DC" stroke-width="1.3" fill="none"/>
        <circle cx="8.5"  cy="13" r="2" fill="#00D0DC"/>
        <circle cx="23.5" cy="13" r="2" fill="#00D0DC"/>
        <circle cx="16"   cy="6"  r="2" fill="#00D0DC"/>
        <path d="M12 21 Q16 24 20 21" stroke="#405070" stroke-width="1" fill="none"/>
        <line x1="16" y1="21" x2="16" y2="31" stroke="#405070" stroke-width="1"/>
      </svg>
      <div>
        <div style="color:#6b7a96;font-size:9px;letter-spacing:.12em;text-transform:uppercase;margin-bottom:2px;">Operator / BCI</div>
        <div id="nn-bci-label" style="color:#00D0DC;font-weight:700;font-size:11px;letter-spacing:.04em;">BCI READY</div>
      </div>
    </div>
    <div id="nn-intent-box" style="
      background:rgba(0,208,220,0.07); border:1px solid rgba(0,208,220,0.22);
      border-radius:5px; padding:6px 9px;
      color:#c8d8ee; font-size:10px; font-weight:600; letter-spacing:.03em; line-height:1.45;
      transition:all 0.3s ease;
    ">EEG intent: STANDBY</div>
  `;
  root.appendChild(op);
  _operatorEl = op;
  _intentEl   = op.querySelector('#nn-intent-box');
  _bciLabelEl = op.querySelector('#nn-bci-label');
}

/* ═══════════════════════════════════════════════════════════════════
   RENDER LOOP
   ═══════════════════════════════════════════════════════════════════ */
function _renderLoop() {
  let lastNow = performance.now();
  function frame(now) {
    if (_disposed) return;
    _raf = requestAnimationFrame(frame);
    const wdt = (now - lastNow) / 1000;
    lastNow   = now;
    const dt  = Math.min(wdt, 0.05);

    /* Rotors */
    _rotors.forEach((r, i) => {
      r.rotation.z += THREE.MathUtils.degToRad(240) * dt * (i % 2 ? -1 : 1);
    });

    /* Glow ring */
    if (_glowRing) _glowRing.material.opacity = 0.3 + Math.sin(now * 0.004) * 0.18;

    /* Cyan light tracks drone */
    if (_cyanLight && _drone) {
      _cyanLight.position.set(_drone.position.x, _drone.position.y + 1.2, _drone.position.z);
    }

    /* EEG waveform */
    if (_playing && _waveHudEl) _tickWave(dt);

    /* Sequence */
    if (_playing) { _seqT += dt; _tick(dt); }

    /* Camera */
    _followCam(dt);

    _rdr.render(_scene, _cam);
  }
  _raf = requestAnimationFrame(frame);
}

/* ═══════════════════════════════════════════════════════════════════
   ISOMETRIC FOLLOW CAMERA
   Stays 8–11 units behind-above drone, so environment is always visible.
   Never gets inside geometry because it follows at a fixed world-space
   offset (not relative to drone yaw), only softly tracking position.
   ═══════════════════════════════════════════════════════════════════ */
function _followCam(dt) {
  if (!_drone || !_cam) return;

  const dp   = _drone.position;
  const yaw  = _drone.rotation.y;

  /* Blend between isometric (phase 1) and follow (phase 2+) */
  const followStrength = _phase >= 2 ? 0.55 : 0.25;

  /* Camera leans slightly behind drone's heading but stays mostly isometric */
  const sinY = Math.sin(yaw);
  const cosY = Math.cos(yaw);

  /* Base offset: high above and behind-right for context */
  const baseOff = new THREE.Vector3(3, 9, 11);
  /* Follow nudge: 2 units behind drone in its travel direction */
  const nudge   = new THREE.Vector3(sinY * 2, 0, cosY * 2);

  const ideal = new THREE.Vector3(
    dp.x + baseOff.x + nudge.x * followStrength,
    dp.y + baseOff.y,
    dp.z + baseOff.z + nudge.z * followStrength,
  );

  /* Hard clamp — keep camera outside the building walls */
  ideal.x = Math.max(-7.5, Math.min(11, ideal.x));
  ideal.z = Math.max(-6,   Math.min(13, ideal.z));
  ideal.y = Math.max(dp.y + 6, ideal.y);

  _cam.position.lerp(ideal, dt * 1.8);

  /* Look at drone + small forward bias */
  const lookAt = new THREE.Vector3(
    dp.x - sinY * 1.0,
    dp.y + 0.3,
    dp.z - cosY * 1.0,
  );
  _cam.lookAt(lookAt);
}

/* ═══════════════════════════════════════════════════════════════════
   SEQUENCE
   ═══════════════════════════════════════════════════════════════════ */
function _tick(dt) {
  const t  = _seqT;
  const P1 = DUR.SCAN;
  const P2 = P1 + DUR.NAV;
  const P3 = P2 + DUR.BCI;

  /* ── PHASE 1: SCANNING ──────────────────────────────────────── */
  if (t < P1) {
    const p = t / P1;

    if (_phase < 1) {
      _phase = 1;
      _frustumCone.visible = true;
      _frustumEdge.visible = true;
      _hud('scanning', 'SCANNING', 'Building 3D map…');
    }

    _flyPath(SCAN_WPS, p, dt);

    /* Frustum flicker */
    _frustumCone.material.opacity = 0.06 + Math.abs(Math.sin(t * 3.5)) * 0.05;
    _frustumEdge.material.opacity = 0.3  + Math.abs(Math.sin(t * 3.5)) * 0.2;

    /* Voxels appear as drone moves */
    const tgtV = Math.floor(p * _voxQueue.length);
    while (_voxBatch < tgtV && _voxBatch < _voxQueue.length) {
      _voxQueue[_voxBatch].visible = true;
      _voxQueue[_voxBatch].material.opacity = 0;
      _voxBatch++;
    }
    const fw = 55;
    for (let i = Math.max(0, _voxBatch - fw); i < _voxBatch; i++) {
      const v = _voxQueue[i];
      if (v.material.opacity < 0.65) v.material.opacity += dt * 1.6;
    }

    if (_cmdHudEl) _cmdHudEl.textContent = `MAP ${Math.round(p * 100)}%`;
    return;
  }

  /* ── PHASE 2: NAVIGATION ────────────────────────────────────── */
  if (t < P2) {
    const loc = t - P1;
    const p   = loc / DUR.NAV;

    if (_phase < 2) {
      _phase = 2;
      _frustumCone.visible = false;
      _frustumEdge.visible = false;
      _drone.position.copy(NAV_WPS[0]);

      _pathLine.visible = true;
      _pathLine.material.opacity = 0;
      _drawPath(NAV_WPS, 0, _pathLine);
      _hud('active', 'NAVIGATE', 'Collision-aware routing…');
    }

    /* Draw path in first 35% */
    if (p < 0.38) {
      _drawPath(NAV_WPS, p / 0.38, _pathLine);
      _pathLine.material.opacity = Math.min(p / 0.2, 0.9);
    }

    /* Waypoint spheres */
    _ptSpheres.forEach((s, i) => {
      if (p > (i / _ptSpheres.length) * 0.35) {
        s.visible = true;
        s.material.opacity = Math.min(s.material.opacity + dt * 2.5, 0.9);
      }
    });

    /* Drone follows path */
    if (p >= 0.3) _flyPath(NAV_WPS, (p - 0.3) / 0.7, dt);
    else _drone.position.y = FH + Math.sin(_seqT * 2) * 0.06;

    return;
  }

  /* ── PHASE 3: BCI → TARGET ──────────────────────────────────── */
  if (t < P3) {
    const loc = t - P2;
    const p   = loc / DUR.BCI;

    if (_phase < 3) {
      _phase = 3;
      _drone.position.copy(NAV_WPS[NAV_WPS.length - 1]);
      if (_operatorEl) _operatorEl.style.opacity = '1';
      _targetHalo.visible   = true;
      _targetBeacon.visible = true;
    }

    /* Pulse target */
    _targetHalo.material.opacity   = 0.45 + Math.sin(_seqT * 5.5) * 0.22;
    _targetHalo.rotation.z        += dt * 0.38;
    _targetBeacon.material.opacity  = 0.3 + Math.sin(_seqT * 3.2) * 0.12;

    /* 0–2s: BCI ready */
    if (loc < 2.0) {
      _hud('scanning', 'BCI READY', 'Awaiting command…');
      _setIntent('EEG intent: STANDBY', false);
      if (_bciLabelEl) _bciLabelEl.textContent = 'BCI READY';
    }

    /* 2–4s: Command fires */
    if (loc >= 2.0 && loc < 4.0) {
      _hud('veto', 'COMMAND SENT', 'TARGET ACQUIRED');
      _setIntent('EEG intent: MOVE TO TARGET AREA', true);
      if (_bciLabelEl) _bciLabelEl.textContent = 'COMMAND SENT';

      _bciBeam.visible  = true;
      _bciPulse.visible = true;
      const src = new THREE.Vector3(
        _drone.position.x + 5,
        _drone.position.y + 4.5,
        _drone.position.z + 5
      );
      const dst = _drone.position.clone();
      _bciBeam.geometry.setFromPoints([src, dst]);
      _bciBeamMat.opacity = 0.65;

      const pt = ((loc - 2.0) / 2.0) % 1.0;
      _bciPulse.position.lerpVectors(src, dst, pt);
      _bciPulseMat.opacity = 0.9 - pt * 0.5;
    }

    /* 4–5s: Drone glows */
    if (loc >= 4.0 && loc < 5.0) {
      const gp = loc - 4.0;
      _droneGlow.material.opacity = Math.sin(gp * Math.PI) * 0.5;
      _bciBeamMat.opacity  = Math.max(0, 0.65 - gp * 0.65);
      _bciPulseMat.opacity = Math.max(0, 0.5  - gp * 0.5);
      if (gp > 0.95) { _bciBeam.visible = false; _bciPulse.visible = false; }
      _setIntent('EEG intent: MOVE TO TARGET AREA', true);
    }

    /* 5–9s: BCI path draws + drone flies */
    if (loc >= 5.0) {
      _droneGlow.material.opacity = Math.max(0, _droneGlow.material.opacity - dt * 1.5);
      _setIntent('EEG intent: MOVE TO TARGET AREA', true);

      _bciPathLine.visible = true;
      const dp2 = Math.min((loc - 5.0) / 1.5, 1.0);
      _drawPath(BCI_WPS, dp2, _bciPathLine);
      _bciPathLine.material.opacity = Math.min(_bciPathLine.material.opacity + dt * 3, 0.9);

      if (loc > 6.5) {
        const flyP = Math.min((loc - 6.5) / (DUR.BCI - 6.5), 1.0);
        _flyPath(BCI_WPS, flyP, dt);
      }

      if (_bciLabelEl && loc > 6) _bciLabelEl.textContent = 'EN ROUTE';
      _hud('active', 'EN ROUTE', 'Flying to target…');
    }

    return;
  }

  /* ── END CARD ───────────────────────────────────────────────── */
  if (_phase < 4) {
    _phase = 4;
    _setIntent('EEG intent executed: TARGET REACHED ✓', false);
    if (_intentEl) _intentEl.style.color = '#22C47B';
    if (_bciLabelEl) _bciLabelEl.textContent = 'MISSION COMPLETE';
    _hud('active', 'TARGET REACHED', '');
  }

  const tgt = BCI_WPS[BCI_WPS.length - 1];
  _drone.position.lerp(new THREE.Vector3(tgt.x, FH, tgt.z), dt * 1.5);
  _drone.position.y = FH + Math.sin(_seqT * 1.5) * 0.08;

  _targetHalo.material.opacity   = 0.3 + Math.sin(_seqT * 2.2) * 0.1;
  _targetBeacon.material.opacity  = 0.25 + Math.sin(_seqT * 2.8) * 0.08;

  if (_seqT > P3 + DUR.HOLD) _playing = false;
}

/* ═══════════════════════════════════════════════════════════════════
   HELPERS
   ═══════════════════════════════════════════════════════════════════ */
function _flyPath(wps, progress, dt) {
  if (!wps || wps.length < 2) return;
  const n    = wps.length - 1;
  const tsc  = Math.min(Math.max(progress, 0), 1) * n;
  const idx  = Math.min(Math.floor(tsc), n - 1);
  const next = Math.min(idx + 1, n);
  if (!wps[idx] || !wps[next]) return;
  const tgt = new THREE.Vector3().lerpVectors(wps[idx], wps[next], tsc - idx);
  tgt.y = FH + Math.sin(performance.now() * 0.002) * 0.09;
  _drone.position.lerp(tgt, dt * 5.5);

  const dir = new THREE.Vector3().subVectors(wps[next], wps[idx]);
  if (dir.length() > 0.01) {
    _drone.rotation.y = THREE.MathUtils.lerp(
      _drone.rotation.y, Math.atan2(dir.x, dir.z), dt * 4
    );
  }
}

function _drawPath(pts, progress, line) {
  const n   = pts.length - 1;
  const drn = Math.min(progress, 1) * n;
  const cnt = Math.floor(drn) + 1;
  const frc = drn - Math.floor(drn);
  const vis = [];
  for (let i = 0; i < Math.min(cnt, pts.length); i++) vis.push(pts[i].clone());
  if (cnt < pts.length) vis.push(new THREE.Vector3().lerpVectors(pts[cnt-1], pts[cnt], frc));
  if (vis.length >= 2) line.geometry.setFromPoints(vis);
}

function _hud(state, cmd, alert) {
  if (_cmdHudEl)   _cmdHudEl.textContent  = cmd;
  if (_alertHudEl) _alertHudEl.textContent = alert || '—';
  if (_eegHudEl) {
    _eegHudEl.className = 'nn-eeg-dot';
    if (state === 'active')   _eegHudEl.classList.add('active');
    if (state === 'veto')     _eegHudEl.classList.add('veto');
    if (state === 'scanning') _eegHudEl.classList.add('active');
  }
}

function _setIntent(text, highlight) {
  if (!_intentEl) return;
  _intentEl.textContent  = text;
  _intentEl.style.color  = highlight ? '#00D0DC' : '#c8d8ee';
  _intentEl.style.fontWeight  = highlight ? '800' : '600';
  _intentEl.style.borderColor = highlight
    ? 'rgba(0,208,220,0.55)'
    : 'rgba(0,208,220,0.22)';
}

function _tickWave(dt) {
  const cv = _waveHudEl;
  if (!cv || !(cv instanceof HTMLCanvasElement)) return;
  const ctx = cv.getContext('2d');
  const W = cv.width  = cv.clientWidth  || 200;
  const H = cv.height = cv.clientHeight || 28;
  ctx.clearRect(0, 0, W, H);
  _waveOff += dt * 60;
  const mid = H / 2;
  const bci = _phase >= 3;
  const col = bci ? '#FF6B35' : '#00D0DC';
  ctx.strokeStyle = col;
  ctx.lineWidth   = 1.3;
  ctx.shadowBlur  = 5;
  ctx.shadowColor = col;
  ctx.beginPath();
  for (let x = 0; x < W; x++) {
    const xT = (x + _waveOff) / 17;
    let y = mid;
    y += Math.sin(xT * 2.1) * 4;
    y += Math.sin(xT * 5.6) * 2;
    y += Math.sin(xT * 11)  * 1;
    const sp = Math.sin(xT * 0.75);
    if (sp > 0.87) y -= sp * (bci ? 28 : 16);
    x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  }
  ctx.stroke();
  ctx.shadowBlur = 0;
}

function _mk(geo, mat) { return new THREE.Mesh(geo, mat); }
function _det(x, z) { return Math.abs(Math.sin(x * 127.1 + z * 311.7) * 43758.5 % 1); }
function _lerpc(a, b, t) {
  const ar=(a>>16)&0xff, ag=(a>>8)&0xff, ab=a&0xff;
  const br=(b>>16)&0xff, bg=(b>>8)&0xff, bb=b&0xff;
  return ((Math.round(ar+(br-ar)*t)<<16)|(Math.round(ag+(bg-ag)*t)<<8)|Math.round(ab+(bb-ab)*t));
}

/* ── PUBLIC API ───────────────────────────────────────────────────── */
window.NeuroScene = {
  initNeuroScene,
  playNeuroNerfSequence,
  pauseNeuroSequence,
  disposeNeuroScene,
};
