/* =============================================================
   AuraCanvas — app.js  v3.0
   Uses: @mediapipe/hands@0.4.1675469240  (global: Hands)
   Key improvements vs v2:
     • MediaPipe Hands standalone — no TF.js dependency,
       most accurate real-time hand detection available
     • Floating Gesture HUD follows index finger in real time,
       showing current gesture + active tool + colour
     • Toolbar buttons pulse with gesture-active class,
       synced to detected hand gesture every frame
     • Erase gesture → toolbar eraser button highlights red
     • Draw gesture → active brush button pulses indigo
     • White-theme default colour palette
     • One Euro Filter (adaptive smoothing) retained
     • Decoupled 30fps detection / 60fps render loops retained
   No ES modules — runs after <script> tags load.
   ============================================================= */

// ── 1. Debug helper ──────────────────────────────────────────────
var dbg    = document.getElementById('dbg');
var dbgLog = document.getElementById('dbgLog');

function log(msg, type) {
  type = type || 'ok';
  console[type === 'err' ? 'error' : 'log']('[Aura] ' + msg);
  if (!dbg || !dbgLog) return;
  dbg.style.display = 'block';
  var line = document.createElement('div');
  line.className   = 'dbg-line ' + type;
  line.textContent = '[' + new Date().toLocaleTimeString() + '] ' + msg;
  dbgLog.appendChild(line);
  if (dbgLog.children.length > 80) dbgLog.removeChild(dbgLog.firstChild);
  dbg.scrollTop = dbg.scrollHeight;
}

window.onerror = function(msg, src, lineNo) {
  log('JS ERROR: ' + msg + ' (' + src + ':' + lineNo + ')', 'err');
};

// ── 2. DOM refs ───────────────────────────────────────────────────
var paintEl    = document.getElementById('paint');
var pCtx       = paintEl.getContext('2d');
var camEl      = document.getElementById('camCanvas');
var cCtx       = camEl.getContext('2d');
var videoEl    = document.getElementById('video');
var statusDot  = document.querySelector('.dot');
var statusTxt  = document.getElementById('statusText');
var handBadge  = document.getElementById('handBadge');
var cursorEl   = document.getElementById('cursor');
var ringEl     = document.getElementById('ringCircle');
var toastIcon  = document.getElementById('toastIcon');
var toastMsg   = document.getElementById('toastMsg');
var CIRC       = 131.9; // 2π × 21 (ring circumference)

// Gesture HUD refs
var gestureHudEl  = document.getElementById('gestureHud');
var hudIconEl     = document.getElementById('hudIcon');
var hudGestureEl  = document.getElementById('hudGesture');
var hudToolEl     = document.getElementById('hudTool');
var hudColorEl    = document.getElementById('hudColor');

// ── 3. One Euro Filter (adaptive smoothing) ───────────────────────
// Smooth at rest, snappy when moving — ideal for finger tracking.
function OneEuroFilter(freq, minCutoff, beta, dCutoff) {
  this.freq      = freq      !== undefined ? freq      : 30;
  this.minCutoff = minCutoff !== undefined ? minCutoff : 1.0;
  this.beta      = beta      !== undefined ? beta      : 0.05;
  this.dCutoff   = dCutoff   !== undefined ? dCutoff   : 1.0;
  this._x  = null;
  this._dx = 0;
}
OneEuroFilter.prototype._alpha = function(cutoff) {
  var te  = 1.0 / this.freq;
  var tau = 1.0 / (2.0 * Math.PI * cutoff);
  return 1.0 / (1.0 + tau / te);
};
OneEuroFilter.prototype.filter = function(x) {
  if (this._x === null) { this._x = x; return x; }
  var dxRaw = (x - this._x) * this.freq;
  var aDx   = this._alpha(this.dCutoff);
  this._dx  = aDx * dxRaw + (1 - aDx) * this._dx;
  var cutoff = this.minCutoff + this.beta * Math.abs(this._dx);
  var aX     = this._alpha(cutoff);
  this._x    = aX * x + (1 - aX) * this._x;
  return this._x;
};
OneEuroFilter.prototype.reset = function() { this._x = null; this._dx = 0; };

// Two filters: X and Y of the index fingertip
var filterX = new OneEuroFilter(30, 1.0, 0.05, 1.0);
var filterY = new OneEuroFilter(30, 1.0, 0.05, 1.0);

// ── 4. App state ──────────────────────────────────────────────────
var brushColor  = '#6366f1';   // indigo — visible on white canvas
var brushSize   = 16;
var brushTool   = 'solid';
var rainbowHue  = 0;
var particles   = [];

// Tracking
var lastX = 0, lastY = 0;
var isFirst = true;
var activeGesture = '';

// Hover-to-click
var hoveredBtn = null;
var hoverStart = 0;
var HOVER_MS   = 1100;
var CROP_X     = 0.10;   // crop 10% outer edges (active zone)
var CROP_Y     = 0.08;

// MediaPipe detection state
var handsModel      = null;
var latestLandmarks = null;   // Array[21] of {x:0-1, y:0-1, z:float}
var noHandFrames    = 0;
var NO_HAND_THRESH  = 10;     // frames before declaring no-hand
var isDetecting     = false;
var firstResult     = false;  // flip status green on first detection

// Gesture HUD data
var HUD_DATA = {
  draw:  { icon: '✍️',  name: 'Draw'   },
  hover: { icon: '✌️', name: 'Select' },
  erase: { icon: '🖐️', name: 'Erase'  },
  pause: { icon: '✊',  name: 'Pause'  }
};

// ── 5. Canvas resize (preserves content) ─────────────────────────
function resizePaint() {
  var dpr = window.devicePixelRatio || 1;
  var tmp = document.createElement('canvas');
  tmp.width  = paintEl.width;
  tmp.height = paintEl.height;
  tmp.getContext('2d').drawImage(paintEl, 0, 0);
  paintEl.width  = Math.round(window.innerWidth  * dpr);
  paintEl.height = Math.round(window.innerHeight * dpr);
  paintEl.style.width  = window.innerWidth  + 'px';
  paintEl.style.height = window.innerHeight + 'px';
  pCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (tmp.width > 0 && tmp.height > 0) {
    pCtx.drawImage(tmp, 0, 0, tmp.width / dpr, tmp.height / dpr);
  }
}
resizePaint();
window.addEventListener('resize', resizePaint);

// ── 6. Mouse / touch fallback drawing ─────────────────────────────
var mouseDown = false, mX = 0, mY = 0;
paintEl.addEventListener('pointerdown', function(e) {
  mouseDown = true;
  var r = paintEl.getBoundingClientRect();
  mX = e.clientX - r.left;
  mY = e.clientY - r.top;
});
paintEl.addEventListener('pointermove', function(e) {
  if (!mouseDown) return;
  var r  = paintEl.getBoundingClientRect();
  var nx = e.clientX - r.left;
  var ny = e.clientY - r.top;
  paint(mX, mY, nx, ny);
  mX = nx; mY = ny;
});
window.addEventListener('pointerup', function() { mouseDown = false; });

// ── 7. UI wiring ─────────────────────────────────────────────────
document.getElementById('sizeSlider').addEventListener('input', function(e) {
  brushSize = parseInt(e.target.value);
  document.getElementById('sizeLabel').textContent = brushSize;
});

document.querySelectorAll('.tool').forEach(function(btn) {
  btn.addEventListener('click', function() {
    document.querySelectorAll('.tool').forEach(function(b) { b.classList.remove('active'); });
    btn.classList.add('active');
    brushTool = btn.dataset.tool;
    showToast(brushTool[0].toUpperCase() + brushTool.slice(1) + ' brush', '🖌️');
    log('Tool: ' + brushTool, 'inf');
  });
});

document.getElementById('swatches').addEventListener('click', function(e) {
  var sw = e.target.closest('.sw');
  if (!sw) return;
  document.querySelectorAll('.sw').forEach(function(b) { b.classList.remove('active'); });
  sw.classList.add('active');
  var c = sw.dataset.c || document.getElementById('colorPicker').value;
  brushColor = c;
  log('Color: ' + brushColor, 'inf');
});

document.getElementById('colorPicker').addEventListener('input', function(e) {
  brushColor = e.target.value;
  document.querySelectorAll('.sw').forEach(function(b) { b.classList.remove('active'); });
  e.target.closest('.sw, label').classList.add('active');
});

document.getElementById('btnClear').addEventListener('click', function() {
  pCtx.clearRect(0, 0, window.innerWidth, window.innerHeight);
  particles = [];
  showToast('Canvas cleared', '🧹');
});

document.getElementById('btnSave').addEventListener('click', function() {
  var tmp = document.createElement('canvas');
  tmp.width  = paintEl.width;
  tmp.height = paintEl.height;
  var tc = tmp.getContext('2d');
  tc.fillStyle = '#ffffff';              // white bg for export
  tc.fillRect(0, 0, tmp.width, tmp.height);
  tc.drawImage(paintEl, 0, 0);
  var a    = document.createElement('a');
  a.download = 'AuraCanvas_' + Date.now() + '.png';
  a.href   = tmp.toDataURL('image/png');
  a.click();
  showToast('Saved!', '💾');
});

// ── 8. Toast + status helpers ─────────────────────────────────────
function showToast(msg, icon) {
  if (toastIcon) toastIcon.textContent = icon || '✨';
  if (toastMsg)  toastMsg.textContent  = msg;
}
function setStatus(col, text) {
  statusDot.className   = 'dot ' + col;
  statusTxt.textContent = text;
}

// ── 9. Drawing engine ─────────────────────────────────────────────
function paint(x1, y1, x2, y2) {
  pCtx.save();
  pCtx.lineCap  = 'round';
  pCtx.lineJoin = 'round';
  pCtx.globalCompositeOperation = 'source-over';
  pCtx.globalAlpha = 1;

  if (brushTool === 'eraser') {
    pCtx.globalCompositeOperation = 'destination-out';
    pCtx.lineWidth   = brushSize * 2.5;
    pCtx.strokeStyle = 'rgba(0,0,0,1)';
    pCtx.beginPath(); pCtx.moveTo(x1, y1); pCtx.lineTo(x2, y2); pCtx.stroke();

  } else if (brushTool === 'particle') {
    var dist  = Math.hypot(x2 - x1, y2 - y1);
    var steps = Math.max(1, Math.floor(dist / 5));
    for (var i = 0; i < steps; i++) {
      var t = i / steps;
      spawnParticle(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t);
    }

  } else {
    var col = brushColor;
    if (brushTool === 'rainbow') {
      col = 'hsl(' + rainbowHue + ',80%,48%)';
      rainbowHue = (rainbowHue + 2) % 360;
    }
    pCtx.strokeStyle = col;
    pCtx.lineWidth   = brushSize;
    if (brushTool === 'neon') {
      pCtx.shadowBlur  = brushSize * 2.2;
      pCtx.shadowColor = col;
    }
    pCtx.beginPath(); pCtx.moveTo(x1, y1); pCtx.lineTo(x2, y2); pCtx.stroke();
  }
  pCtx.restore();
}

// ── 10. Particle system ───────────────────────────────────────────
function spawnParticle(x, y) {
  var ang = Math.random() * Math.PI * 2;
  var spd = Math.random() * 4 + 1;
  particles.push({
    x: x, y: y,
    vx: Math.cos(ang) * spd,
    vy: Math.sin(ang) * spd - 1.5,
    r:  Math.random() * (brushSize / 4) + 2,
    col: brushTool === 'rainbow' ? ('hsl(' + rainbowHue + ',80%,48%)') : brushColor,
    life: 1,
    decay: Math.random() * 0.018 + 0.007
  });
}

function tickParticles() {
  for (var i = particles.length - 1; i >= 0; i--) {
    var p = particles[i];
    p.x  += p.vx; p.y  += p.vy;
    p.vy += 0.06; p.vx *= 0.97;
    p.life -= p.decay;
    if (p.life <= 0) { particles.splice(i, 1); continue; }
    pCtx.save();
    pCtx.globalAlpha  = p.life;
    pCtx.shadowBlur   = p.r * 3;
    pCtx.shadowColor  = p.col;
    pCtx.fillStyle    = p.col;
    pCtx.beginPath();
    pCtx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
    pCtx.fill();
    pCtx.restore();
  }
}

// ── 11. Hand skeleton overlay ─────────────────────────────────────
// MediaPipe lm[i] = {x:0-1, y:0-1, z:float}  (normalised fractions)
// Scale x→camEl.width, y→camEl.height for drawing.
// CSS scaleX(-1) on camCanvas already mirrors, so draw at raw coords.
var BONES = [
  [0,1],[1,2],[2,3],[3,4],          // thumb
  [0,5],[5,6],[6,7],[7,8],          // index
  [5,9],[9,10],[10,11],[11,12],     // middle
  [9,13],[13,14],[14,15],[15,16],   // ring
  [13,17],[17,18],[18,19],[19,20],  // pinky
  [0,17]                            // palm base
];

function drawSkeleton(lm) {
  var w = camEl.width;
  var h = camEl.height;

  // Bones
  cCtx.lineWidth   = 2;
  cCtx.strokeStyle = 'rgba(99,102,241,0.45)';
  for (var i = 0; i < BONES.length; i++) {
    var a = BONES[i][0], b = BONES[i][1];
    cCtx.beginPath();
    cCtx.moveTo(lm[a].x * w, lm[a].y * h);
    cCtx.lineTo(lm[b].x * w, lm[b].y * h);
    cCtx.stroke();
  }

  // Joints
  for (var j = 0; j < lm.length; j++) {
    var isIndexTip  = (j === 8);
    var isMiddleTip = (j === 12);
    cCtx.beginPath();
    cCtx.arc(lm[j].x * w, lm[j].y * h, isIndexTip ? 7 : 3, 0, Math.PI * 2);
    cCtx.fillStyle   = isIndexTip ? '#ec4899' : isMiddleTip ? '#6366f1' : 'rgba(80,80,100,0.65)';
    cCtx.shadowBlur  = isIndexTip ? 14 : 0;
    cCtx.shadowColor = '#ec4899';
    cCtx.fill();
  }
  cCtx.shadowBlur = 0;
}

// ── 12. Gesture classification ────────────────────────────────────
// lm coords normalised 0-1. Hand-size-normalised threshold means the
// classifier works reliably at any distance from the camera.

function getHandSize(lm) {
  // Wrist (0) → middle-MCP (9): stable ruler independent of rotation
  var dx = lm[9].x - lm[0].x;
  var dy = lm[9].y - lm[0].y;
  return Math.sqrt(dx * dx + dy * dy) || 0.15;
}

function fingerUp(tipIdx, pipIdx, lm) {
  // Tip must be higher than PIP by ≥5% of hand size
  var threshold = getHandSize(lm) * 0.05;
  return (lm[pipIdx].y - lm[tipIdx].y) > threshold;
}

function classify(lm) {
  var idx   = fingerUp(8,  6,  lm);
  var mid   = fingerUp(12, 10, lm);
  var ring  = fingerUp(16, 14, lm);
  var pinky = fingerUp(20, 18, lm);

  if ( idx && !mid && !ring && !pinky) return 'draw';
  if ( idx &&  mid && !ring && !pinky) return 'hover';
  if ( idx &&  mid &&  ring &&  pinky) return 'erase';
  if (!idx && !mid && !ring && !pinky) return 'pause';
  return 'pause'; // ambiguous — safe default
}

// ── 13. Gesture guide (reference panel) sync ─────────────────────
var guideEls = {
  draw:  document.getElementById('g-draw'),
  hover: document.getElementById('g-hover'),
  erase: document.getElementById('g-erase'),
  pause: document.getElementById('g-pause')
};
var gestureToasts = {
  draw:  ['Draw mode — move index finger to paint ✍️',       '✍️'],
  hover: ['Select mode — hover over a button 1s to click',   '✌️'],
  erase: ['Erase mode — open hand sweeps canvas',            '🖐️'],
  pause: ['Paused — make a fist to hold',                    '✊']
};

function syncGuide(g) {
  if (g === activeGesture) return;
  activeGesture = g;
  Object.keys(guideEls).forEach(function(k) {
    guideEls[k].classList.toggle('active', k === g);
  });
  var t = gestureToasts[g] || gestureToasts.pause;
  showToast(t[0], t[1]);
}

// ── 14. Gesture HUD — floating indicator near fingertip ───────────
// Shows current gesture + active tool + colour dot.
// Follows the filtered screen position every render frame.
function updateGestureHud(g, sx, sy) {
  if (g === 'pause' || g === 'hover') {
    gestureHudEl.style.display = 'none';
    return;
  }

  var data     = HUD_DATA[g] || HUD_DATA.pause;
  var toolName = g === 'erase'
    ? 'Eraser'
    : (brushTool.charAt(0).toUpperCase() + brushTool.slice(1));
  var dotColor = g === 'erase' ? '#ef4444' : brushColor;

  hudIconEl.textContent    = data.icon;
  hudGestureEl.textContent = data.name;
  hudToolEl.textContent    = toolName;
  hudColorEl.style.background = dotColor;

  gestureHudEl.style.display = 'flex';
  gestureHudEl.style.left    = sx + 'px';
  gestureHudEl.style.top     = sy + 'px';
}

// ── 15. Gesture → toolbar sync ────────────────────────────────────
// Pulses the matching button in the sidebar so the user can
// visually confirm which tool the hand gesture is controlling.
function syncGestureToToolbar(g) {
  // Remove gesture-active from all tools first
  document.querySelectorAll('.tool').forEach(function(btn) {
    btn.classList.remove('gesture-active');
  });

  if (g === 'draw') {
    // Highlight whichever brush is currently selected
    var activeBtn = document.querySelector('.tool.active');
    if (activeBtn) activeBtn.classList.add('gesture-active');

  } else if (g === 'erase') {
    // Highlight the eraser button (red via CSS)
    var eraserBtn = document.getElementById('t-eraser');
    if (eraserBtn) eraserBtn.classList.add('gesture-active');
  }
  // 'hover' and 'pause' → no highlight needed
}

// ── 16. Hover-to-click engine ─────────────────────────────────────
function doHoverClick(sx, sy) {
  var hit    = document.elementFromPoint(sx, sy);
  var target = hit && hit.closest('button, input[type="range"]');
  if (!target) { resetHover(); return; }

  var now = performance.now();
  if (target === hoveredBtn) {
    var pct = Math.min((now - hoverStart) / HOVER_MS, 1);
    if (ringEl) ringEl.style.strokeDashoffset = CIRC - pct * CIRC;
    if (pct >= 1) { fireClick(target); resetHover(); }
  } else {
    hoveredBtn = target;
    hoverStart = now;
    if (ringEl) ringEl.style.strokeDashoffset = CIRC;
  }
}
function resetHover() {
  hoveredBtn = null;
  hoverStart = 0;
  if (ringEl) ringEl.style.strokeDashoffset = CIRC;
}
function fireClick(el) {
  log('Virtual click: ' + (el.id || el.dataset.tool || el.className), 'inf');
  el.style.transform = 'scale(0.88)';
  setTimeout(function() { el.style.transform = ''; }, 140);
  if (el.type === 'range') {
    var v = parseInt(el.value) + 20;
    if (v > parseInt(el.max)) v = parseInt(el.min);
    el.value = v;
    el.dispatchEvent(new Event('input'));
  } else {
    el.click();
  }
}

// ── 17. Map hand → screen coords ─────────────────────────────────
// MediaPipe landmarks are already normalised 0-1 fractions of the
// video frame — no need to divide by video dimensions.
function handToScreen(lm) {
  var rawNormX = lm[8].x;  // index fingertip (landmark 8), x: 0-1
  var rawNormY = lm[8].y;  // y: 0-1

  // Mirror X: selfie camera shows flipped image — uninvert so
  // hand moving right maps to drawing on the right of the canvas.
  var normX = 1 - rawNormX;
  var normY = rawNormY;

  // Crop outer edges → comfortable active painting zone
  var ax = (normX - CROP_X) / (1 - 2 * CROP_X);
  var ay = (normY - CROP_Y) / (1 - 2 * CROP_Y);
  ax = Math.max(0, Math.min(1, ax));
  ay = Math.max(0, Math.min(1, ay));

  return [ax * window.innerWidth, ay * window.innerHeight];
}

// ── 18. Per-gesture drawing action ───────────────────────────────
function applyGesture(g, sx, sy) {
  if (g === 'draw') {
    cursorEl.style.display = 'none';
    resetHover();
    if (!lastX && !lastY) { lastX = sx; lastY = sy; return; }
    paint(lastX, lastY, sx, sy);
    lastX = sx; lastY = sy;

  } else if (g === 'erase') {
    cursorEl.style.display = 'none';
    resetHover();
    if (!lastX && !lastY) { lastX = sx; lastY = sy; return; }
    // Force eraser mode regardless of selected tool
    var saved = brushTool;
    brushTool = 'eraser';
    paint(lastX, lastY, sx, sy);
    brushTool = saved;
    lastX = sx; lastY = sy;

  } else if (g === 'hover') {
    cursorEl.style.display = 'flex';
    cursorEl.style.left = sx + 'px';
    cursorEl.style.top  = sy + 'px';
    doHoverClick(sx, sy);
    lastX = 0; lastY = 0;

  } else {
    // pause / fist
    cursorEl.style.display = 'none';
    resetHover();
    lastX = 0; lastY = 0;
  }
}

// ── 19. MediaPipe Hands results callback ──────────────────────────
function onHandResults(results) {
  // Flip status green on first ever detection
  if (!firstResult) {
    firstResult = true;
    setStatus('green', 'AI Tracker Online');
    showToast('Ready! Show your index finger to paint 👆', '🟢');
    log('First detection — tracker online ✓', 'ok');
  }

  if (results.multiHandLandmarks && results.multiHandLandmarks.length > 0) {
    latestLandmarks = results.multiHandLandmarks[0]; // Array[21] {x,y,z}
    noHandFrames    = 0;
  } else {
    noHandFrames++;
    if (noHandFrames > NO_HAND_THRESH) {
      latestLandmarks = null;
    }
  }
}

// ── 20. Async detection loop — ≈30 fps ───────────────────────────
// Decoupled from the render loop: inference never blocks painting.
function scheduleDetection() {
  if (!handsModel || videoEl.readyState < 2) {
    setTimeout(scheduleDetection, 33);
    return;
  }
  if (isDetecting) {
    setTimeout(scheduleDetection, 10);
    return;
  }

  isDetecting = true;
  handsModel.send({ image: videoEl })
    .then(function() {
      isDetecting = false;
      setTimeout(scheduleDetection, 33);
    })
    .catch(function(err) {
      isDetecting = false;
      log('MediaPipe send error: ' + err.message, 'err');
      setTimeout(scheduleDetection, 33);
    });
}

// ── 21. Render loop — 60 fps ─────────────────────────────────────
function loop() {
  // Draw mirrored camera feed to the cam overlay canvas
  if (videoEl.readyState >= 2) {
    cCtx.drawImage(videoEl, 0, 0, camEl.width, camEl.height);
  }

  if (latestLandmarks) {
    var lm = latestLandmarks;

    handBadge.textContent = '1 Hand ✋';
    handBadge.classList.add('on');

    // Draw skeleton on cam preview
    drawSkeleton(lm);

    // Map fingertip → screen coordinates
    var pos = handToScreen(lm);
    var tx  = pos[0], ty = pos[1];

    // One Euro Filter (adaptive smoothing)
    if (isFirst) { filterX.reset(); filterY.reset(); isFirst = false; }
    var sx = filterX.filter(tx);
    var sy = filterY.filter(ty);

    // Classify gesture
    var g = classify(lm);

    // ── Sync all gesture-dependent UI ──
    syncGuide(g);            // gesture reference panel highlight
    syncGestureToToolbar(g); // toolbar button pulse
    updateGestureHud(g, sx, sy); // floating HUD near fingertip

    // Act on gesture
    applyGesture(g, sx, sy);

  } else {
    // No hand in scene
    handBadge.textContent = 'No hands';
    handBadge.classList.remove('on');
    cursorEl.style.display = 'none';
    gestureHudEl.style.display = 'none';
    document.querySelectorAll('.tool').forEach(function(b) { b.classList.remove('gesture-active'); });
    resetHover();
    lastX = 0; lastY = 0;
    isFirst = true;
    syncGuide('pause');
  }

  tickParticles();
  requestAnimationFrame(loop);
}

// ── 22. Boot sequence ─────────────────────────────────────────────
async function boot() {
  log('=== AuraCanvas v3.0 boot ===', 'inf');

  // Guard: MediaPipe Hands CDN script loaded?
  if (typeof Hands === 'undefined') {
    log('MediaPipe Hands script did not load from CDN!', 'err');
    setStatus('red', 'Model missing');
    showToast('MediaPipe CDN failed — check internet', '❌');
    return;
  }
  log('MediaPipe Hands script loaded ✓', 'ok');

  // Step 1 — Camera (1280×720 for sharp landmark data)
  setStatus('yellow', 'Requesting camera…');
  showToast('Requesting camera access…', '📷');
  try {
    var stream = await navigator.mediaDevices.getUserMedia({
      video: {
        width:     { ideal: 1280 },
        height:    { ideal: 720  },
        frameRate: { ideal: 30   },
        facingMode: 'user'
      }
    });
    videoEl.srcObject = stream;
    await new Promise(function(resolve, reject) {
      videoEl.onloadedmetadata = resolve;
      videoEl.onerror = reject;
    });
    await videoEl.play();
    log('Camera: ' + videoEl.videoWidth + 'x' + videoEl.videoHeight + ' ✓', 'ok');

    // Size the cam overlay canvas to its rendered CSS size
    camEl.width  = camEl.clientWidth  || 216;
    camEl.height = camEl.clientHeight || 162;

  } catch (e) {
    log('Camera error: ' + e.message, 'err');
    setStatus('red', 'Camera denied');
    showToast('Camera access denied — please allow it', '❌');
    return;
  }

  // Step 2 — Initialise MediaPipe Hands
  setStatus('yellow', 'Loading hand model…');
  showToast('Loading MediaPipe Hands…', '⏳');
  try {
    log('Creating MediaPipe Hands instance…', 'inf');
    handsModel = new Hands({
      // Tell MediaPipe where to find its WASM + model files on the CDN
      locateFile: function(file) {
        return 'https://cdn.jsdelivr.net/npm/@mediapipe/hands@0.4.1675469240/' + file;
      }
    });
    handsModel.setOptions({
      maxNumHands:            1,
      modelComplexity:        1,    // 0=lite, 1=full — full is far more accurate
      minDetectionConfidence: 0.65, // low enough to detect consistently
      minTrackingConfidence:   0.50
    });
    handsModel.onResults(onHandResults);

    log('MediaPipe Hands configured ✓ (model loads on first frame)', 'ok');
    // Status will flip to green on first detection (see onHandResults)
    setStatus('yellow', 'Waiting for hand…');
    showToast('Model ready — show your hand! 🖐️', '🟡');

  } catch (e) {
    log('MediaPipe init error: ' + e.message, 'err');
    setStatus('red', 'Model error');
    showToast('Model failed: ' + e.message, '❌');
    return;
  }

  // Step 3 — Start decoupled loops
  log('Starting detection loop (30 fps) + render loop (60 fps)…', 'inf');
  scheduleDetection();         // async inference at ≈30 fps
  requestAnimationFrame(loop); // render at 60 fps
}

// Run after all <script> tags and DOM are ready
window.addEventListener('load', boot);
