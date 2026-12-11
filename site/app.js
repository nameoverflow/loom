/* ==========================================================================
   Loom Homepage — Kinetic Living Loom Canvas + Minimal Runtime
   Strictly flat: ZERO gradients, ZERO shadows, ZERO blur/glow
   ========================================================================== */
(function () {
  'use strict';

  var prefersReducedMotion =
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ------------------------------------------------------------------------
     1. Theme Toggle (Dark-First, Persisted, Syncs Screenshots + Canvas)
     ------------------------------------------------------------------------ */
  var rootEl = document.documentElement;
  var themeToggleBtn = document.getElementById('theme-toggle');
  var themeLabel = document.getElementById('theme-label');
  var themeMetaTag = document.querySelector('meta[name="theme-color"]');
  var shotThemeManual = false;
  var palette = {};

  function readPalette() {
    var cs = getComputedStyle(rootEl);
    palette = {
      bg: cs.getPropertyValue('--bg').trim() || '#090A0C',
      line: cs.getPropertyValue('--line').trim() || '#1C2029',
      lineStrong: cs.getPropertyValue('--line-strong').trim() || '#2B313F',
      spine: cs.getPropertyValue('--spine').trim() || '#32394A',
      ink: cs.getPropertyValue('--ink').trim() || '#F2F4F7',
      ink2: cs.getPropertyValue('--ink-2').trim() || '#9AA2B1',
      ink3: cs.getPropertyValue('--ink-3').trim() || '#636B7B',
      run: cs.getPropertyValue('--sig-run').trim() || '#38BDF8',
      done: cs.getPropertyValue('--sig-done').trim() || '#22C55E',
      warn: cs.getPropertyValue('--sig-warn').trim() || '#F59E0B',
      idle: cs.getPropertyValue('--sig-idle').trim() || '#64748B'
    };
  }

  function applyShotTheme(theme) {
    document.querySelectorAll('#surface-frame img[data-dark][data-light]').forEach(function (img) {
      var target = theme === 'light' ? img.getAttribute('data-light') : img.getAttribute('data-dark');
      if (target && img.getAttribute('src') !== target) img.setAttribute('src', target);
    });
    document.querySelectorAll('[data-shot-theme]').forEach(function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-shot-theme') === theme);
    });
  }

  function applyTheme(theme, persist) {
    var resolved = theme === 'light' ? 'light' : 'dark';
    rootEl.setAttribute('data-theme', resolved);
    if (themeLabel) themeLabel.textContent = resolved === 'light' ? 'Light' : 'Dark';
    if (themeToggleBtn) themeToggleBtn.setAttribute('aria-pressed', resolved === 'light' ? 'true' : 'false');
    if (themeMetaTag) themeMetaTag.setAttribute('content', resolved === 'light' ? '#F7F8FA' : '#090A0C');
    if (!shotThemeManual) applyShotTheme(resolved);
    readPalette();
    if (persist) {
      try { localStorage.setItem('loom-theme', resolved); } catch (e) {}
    }
  }

  applyTheme(rootEl.getAttribute('data-theme') || 'dark', false);

  if (themeToggleBtn) {
    themeToggleBtn.addEventListener('click', function () {
      var next = rootEl.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      shotThemeManual = false;
      applyTheme(next, true);
    });
  }

  /* ------------------------------------------------------------------------
     2. HERO KINETIC "LIVING LOOM" CANVAS (60fps, Zero Gradients / Shadows)
     ------------------------------------------------------------------------ */
  var stageEl = document.getElementById('loom-stage');
  var canvas = document.getElementById('loom-canvas');
  var hintEl = document.getElementById('loom-hint');

  var LANES = [
    { frac: 0.16, name: 'claude' },
    { frac: 0.32, name: 'codex' },
    { frac: 0.68, name: 'worktree' },
    { frac: 0.81, name: 'agy' }
  ];
  var MAIN_FRAC = 0.50;
  var GUARD_FRAC = 0.93;

  var sim = {
    w: 1176,
    h: 480,
    dpr: 1,
    t: 0,
    scrollOffset: 0,
    seqBase: 40,
    forks: [],
    mainPulses: [],
    rings: [],
    guardTicks: [],
    guardWake: null,
    nextSpawnAt: 0.9,
    nextGuardWakeAt: 1.5,
    userForkCount: 0,
    gatesReleased: 0,
    laneCursor: 0
  };

  function px(v) {
    return Math.round(v) + 0.5;
  }

  function resizeCanvas() {
    if (!stageEl || !canvas) return;
    var rect = stageEl.getBoundingClientRect();
    sim.w = Math.max(300, Math.round(rect.width));
    sim.h = Math.max(280, Math.round(rect.height));
    sim.dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(sim.w * sim.dpr);
    canvas.height = Math.round(sim.h * sim.dpr);
  }

  function createFork(opts) {
    var laneIdx = typeof opts.lane === 'number' ? opts.lane : (sim.laneCursor++ % LANES.length);
    var span = opts.span || (190 + (laneIdx % 2) * 55 + Math.random() * 85);
    var startX = typeof opts.startX === 'number' ? opts.startX : Math.max(96, sim.w * 0.14 + Math.random() * (sim.w * 0.44));
    var hasDecision = Boolean(opts.hasDecision);
    return {
      lane: laneIdx,
      label: LANES[laneIdx].name,
      startX: startX,
      span: span,
      progress: typeof opts.progress === 'number' ? opts.progress : 0, // 0..1 along lane
      speed: opts.speed || (0.20 + Math.random() * 0.08),
      hasDecision: hasDecision,
      decisionAt: opts.decisionAt || 0.54,
      decisionPaused: Boolean(opts.decisionPaused),
      decisionTimer: opts.decisionTimer || 0,
      decisionDuration: 5.5,
      decisionResolved: Boolean(opts.decisionResolved),
      mergeProgress: typeof opts.mergeProgress === 'number' ? opts.mergeProgress : 0, // 0..1 return to main
      state: opts.state || 'running', // 'running' | 'decision' | 'merging' | 'merged'
      ageAfterMerge: opts.ageAfterMerge || 0,
      driftSpeed: 28
    };
  }

  function seedSimulation() {
    sim.forks = [];
    sim.mainPulses = [];
    sim.rings = [];
    sim.guardTicks = [];
    sim.guardWake = null;

    var w = sim.w;
    /* Seed rich, balanced initial weave so hero is instantly compelling */
    sim.forks.push(createFork({
      lane: 0,
      startX: w * 0.10,
      span: Math.min(260, w * 0.24),
      progress: 1,
      mergeProgress: 1,
      state: 'merged',
      ageAfterMerge: 0.4
    }));

    sim.forks.push(createFork({
      lane: 2,
      startX: w * 0.20,
      span: Math.min(290, w * 0.26),
      progress: 0.62,
      state: 'running'
    }));

    sim.forks.push(createFork({
      lane: 1,
      startX: w * 0.36,
      span: Math.min(310, w * 0.26),
      progress: 0.54,
      hasDecision: true,
      decisionAt: 0.54,
      decisionPaused: true,
      decisionTimer: 0,
      state: 'decision'
    }));

    sim.forks.push(createFork({
      lane: 3,
      startX: w * 0.54,
      span: Math.min(240, w * 0.22),
      progress: 0.42,
      state: 'running'
    }));

    if (w >= 640) {
      sim.forks.push(createFork({
        lane: 0,
        startX: w * 0.69,
        span: Math.min(230, w * 0.20),
        progress: 0.26,
        state: 'running'
      }));
    }

    /* Continuous Main Warp pulses */
    for (var i = 0; i < 5; i++) {
      sim.mainPulses.push({
        x: (w / 5) * i + 40,
        speed: 96 + (i % 2) * 18
      });
    }

    /* Calm 0-token guard ticks */
    var spacing = w < 520 ? 22 : 28;
    for (var gx = 72; gx < w + spacing; gx += spacing) {
      sim.guardTicks.push({ x: gx, delta: false });
    }
  }

  function spawnRing(x, y, color) {
    sim.rings.push({ x: x, y: y, r: 4, maxR: 22, color: color, alpha: 1 });
  }

  function stepSim(dt) {
    var w = sim.w;
    var mainY = sim.h * MAIN_FRAC;
    var guardY = sim.h * GUARD_FRAC;

    sim.t += dt;
    sim.scrollOffset += 34 * dt;

    /* Main thread pulses glide continuously */
    for (var i = 0; i < sim.mainPulses.length; i++) {
      var p = sim.mainPulses[i];
      p.x += p.speed * dt;
      if (p.x > w + 32) p.x = -24;
    }

    /* Update forks */
    for (var j = sim.forks.length - 1; j >= 0; j--) {
      var f = sim.forks[j];
      f.startX -= f.driftSpeed * dt;

      if (f.state === 'running') {
        f.progress += f.speed * dt;
        if (f.hasDecision && !f.decisionResolved && f.progress >= f.decisionAt) {
          f.progress = f.decisionAt;
          f.state = 'decision';
          f.decisionPaused = true;
          f.decisionTimer = 0;
        } else if (f.progress >= 1) {
          f.progress = 1;
          f.state = 'merging';
        }
      } else if (f.state === 'decision') {
        f.decisionTimer += dt;
        if (f.decisionTimer >= f.decisionDuration) {
          f.decisionResolved = true;
          f.decisionPaused = false;
          f.state = 'running';
          f.speed = 0.42;
        }
      } else if (f.state === 'merging') {
        f.mergeProgress += 2.6 * dt;
        if (f.mergeProgress >= 1) {
          f.mergeProgress = 1;
          f.state = 'merged';
          spawnRing(f.startX + f.span, mainY, palette.done);
        }
      } else if (f.state === 'merged') {
        f.ageAfterMerge += dt;
      }

      if (f.startX + f.span < -40 || f.ageAfterMerge > 7.5) {
        sim.forks.splice(j, 1);
      }
    }

    /* Keep loom continuously weaving organically */
    sim.nextSpawnAt -= dt;
    if (sim.nextSpawnAt <= 0 && sim.forks.length < 7) {
      var hasActiveDecision = sim.forks.some(function (fk) {
        return fk.state === 'decision' || (fk.hasDecision && !fk.decisionResolved);
      });
      var spawnLane = sim.laneCursor++ % LANES.length;
      var sx = w * (0.48 + Math.random() * 0.25);
      var sp = Math.min(w * 0.26, 175 + Math.random() * 110);
      sim.forks.push(createFork({
        lane: spawnLane,
        startX: sx,
        span: sp,
        hasDecision: !hasActiveDecision && Math.random() < 0.65
      }));
      sim.nextSpawnAt = 1.65 + Math.random() * 0.9;
    }

    /* Quiet 0-token guard ticks */
    var spacing = w < 520 ? 22 : 28;
    for (var g = 0; g < sim.guardTicks.length; g++) {
      sim.guardTicks[g].x -= 30 * dt;
    }
    if (sim.guardTicks.length && sim.guardTicks[0].x < 56) {
      sim.guardTicks.shift();
    }
    var lastTick = sim.guardTicks[sim.guardTicks.length - 1];
    if (!lastTick || lastTick.x < w - spacing) {
      sim.guardTicks.push({ x: (lastTick ? lastTick.x : w) + spacing, delta: false });
    }

    /* Periodic single wake pulse from 0-token guard */
    sim.nextGuardWakeAt -= dt;
    if (sim.nextGuardWakeAt <= 0 && !sim.guardWake) {
      var targetX = w * 0.72;
      var best = null;
      var bestDist = 9999;
      for (var k = 0; k < sim.guardTicks.length; k++) {
        var d = Math.abs(sim.guardTicks[k].x - targetX);
        if (d < bestDist) {
          bestDist = d;
          best = sim.guardTicks[k];
        }
      }
      if (best) {
        best.delta = true;
        sim.guardWake = {
          x: best.x,
          progress: 0,
          hold: 0,
          arrived: false
        };
      }
      sim.nextGuardWakeAt = 5.2;
    }

    if (sim.guardWake) {
      sim.guardWake.x -= 30 * dt;
      if (sim.guardWake.progress < 1) {
        sim.guardWake.progress += 2.2 * dt;
        if (sim.guardWake.progress >= 1) {
          sim.guardWake.progress = 1;
          if (!sim.guardWake.arrived) {
            sim.guardWake.arrived = true;
            spawnRing(sim.guardWake.x, mainY, palette.run);
          }
        }
      } else {
        sim.guardWake.hold += dt;
        if (sim.guardWake.hold > 1.35) {
          sim.guardWake = null;
        }
      }
    }

    /* Expanding crisp 1px arrival rings (zero blur) */
    for (var r = sim.rings.length - 1; r >= 0; r--) {
      var rg = sim.rings[r];
      rg.r += 34 * dt;
      rg.alpha = Math.max(0, 1 - (rg.r - 4) / (rg.maxR - 4));
      if (rg.alpha <= 0.02) sim.rings.splice(r, 1);
    }

    void guardY;
  }

  function drawSim() {
    if (!canvas) return;
    var ctx = canvas.getContext('2d');
    if (!ctx) return;

    var w = sim.w;
    var h = sim.h;
    var mainY = Math.round(h * MAIN_FRAC);
    var guardY = Math.round(h * GUARD_FRAC);
    var compact = w < 520;
    var leftMargin = compact ? 64 : 74;
    var labelPad = compact ? 9 : 12;

    ctx.save();
    ctx.scale(sim.dpr, sim.dpr);

    /* Solid flat obsidian/light background (ZERO gradient) */
    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, w, h);

    /* 1. Whisper-subtle scrolling #seq coordinate ruler along top */
    var tickStep = compact ? 84 : 124;
    var offset = sim.scrollOffset % tickStep;
    var firstSeq = sim.seqBase + Math.floor(sim.scrollOffset / tickStep);
    ctx.font = '10px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    for (var tx = leftMargin - offset, idx = 0; tx < w - 12; tx += tickStep, idx++) {
      if (tx < leftMargin - 4) continue;
      var rx = px(tx);
      ctx.strokeStyle = palette.line;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(rx, 0);
      ctx.lineTo(rx, 9);
      ctx.stroke();

      /* Ultra-subtle vertical guide */
      ctx.globalAlpha = 0.35;
      ctx.beginPath();
      ctx.moveTo(rx, 24);
      ctx.lineTo(rx, guardY - 14);
      ctx.stroke();
      ctx.globalAlpha = 1;

      var seqNum = firstSeq + idx;
      ctx.fillStyle = palette.ink3;
      ctx.fillText('#' + String(seqNum).padStart(3, '0'), Math.round(tx) + 5, 6);
    }

    /* 2. Quiet parallel worker rails + single-word left rail labels */
    ctx.font = (compact ? '9.5px' : '10px') + ' "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (var l = 0; l < LANES.length; l++) {
      var ly = Math.round(h * LANES[l].frac);
      ctx.strokeStyle = palette.line;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(leftMargin, px(ly));
      ctx.lineTo(w, px(ly));
      ctx.stroke();

      ctx.fillStyle = palette.ink3;
      ctx.fillText(LANES[l].name, leftMargin - labelPad, ly);
    }

    /* 3. Quiet bottom 0-token Guard rail */
    ctx.strokeStyle = palette.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(leftMargin, px(guardY));
    ctx.lineTo(w, px(guardY));
    ctx.stroke();

    ctx.fillStyle = palette.ink3;
    ctx.textAlign = 'right';
    ctx.fillText('0-token', leftMargin - labelPad, guardY);

    for (var gt = 0; gt < sim.guardTicks.length; gt++) {
      var tk = sim.guardTicks[gt];
      if (tk.x < leftMargin + 2 || tk.x > w - 4) continue;
      ctx.fillStyle = tk.delta ? palette.warn : palette.idle;
      var th = tk.delta ? 11 : 5;
      ctx.fillRect(Math.round(tk.x) - 1, guardY - th, 3, th);
    }

    /* Guard single wake line up to Main Thread */
    if (sim.guardWake) {
      var gw = sim.guardWake;
      if (gw.x >= leftMargin) {
        var curY = guardY - (guardY - mainY) * gw.progress;
        var fadeAlpha = gw.hold > 0.7 ? Math.max(0, 1 - (gw.hold - 0.7) / 0.65) : 1;
        ctx.save();
        ctx.globalAlpha = fadeAlpha;
        ctx.strokeStyle = palette.run;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(px(gw.x), guardY);
        ctx.lineTo(px(gw.x), curY);
        ctx.stroke();

        ctx.fillStyle = palette.warn;
        ctx.fillRect(Math.round(gw.x) - 3, guardY - 12, 6, 12);

        if (!gw.arrived) {
          ctx.fillStyle = palette.run;
          ctx.fillRect(Math.round(gw.x) - 3, Math.round(curY) - 3, 6, 6);
        } else {
          ctx.fillStyle = palette.run;
          ctx.font = '10px "JetBrains Mono", ui-monospace, monospace';
          ctx.textAlign = 'left';
          ctx.fillText('wake', Math.round(gw.x) + 8, Math.round((guardY + mainY) * 0.52));
        }
        ctx.restore();
      }
    }

    /* 4. Orthogonal Parallel Weft Forks */
    for (var fi = 0; fi < sim.forks.length; fi++) {
      var fk = sim.forks[fi];
      var laneY = Math.round(h * LANES[fk.lane].frac);
      var isAbove = laneY < mainY;
      var x0 = fk.startX;
      var xEnd = x0 + fk.span;
      var xHead = x0 + fk.span * fk.progress;

      if (xEnd < leftMargin - 10) continue;

      var alpha = fk.state === 'merged' ? Math.max(0.18, 1 - fk.ageAfterMerge / 7.2) : 1;
      var col =
        fk.state === 'merged' || fk.state === 'merging' || fk.decisionResolved
          ? palette.done
          : fk.state === 'decision'
            ? palette.warn
            : palette.run;

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.5;

      /* Fork elbow + horizontal worker lane */
      ctx.beginPath();
      ctx.moveTo(px(Math.max(leftMargin, x0)), mainY);
      if (x0 >= leftMargin) {
        ctx.lineTo(px(x0), px(laneY));
      } else {
        ctx.moveTo(leftMargin, px(laneY));
      }
      ctx.lineTo(Math.max(leftMargin, xHead), px(laneY));

      /* Return merge vertical leg */
      if (fk.state === 'merging' || fk.state === 'merged') {
        var retY = laneY + (mainY - laneY) * fk.mergeProgress;
        ctx.lineTo(px(xEnd), retY);
      }
      ctx.stroke();

      /* Fork origin square on Main Thread */
      if (x0 >= leftMargin && x0 <= w) {
        ctx.fillStyle = col;
        ctx.fillRect(Math.round(x0) - 2.5, mainY - 2.5, 5, 5);
      }

      /* Active shuttle head or Decision Gate */
      if (fk.state === 'running' && xHead >= leftMargin) {
        ctx.fillStyle = col;
        ctx.fillRect(Math.round(xHead) - 4, laneY - 4, 8, 8);
      } else if (fk.state === 'decision' && xHead >= leftMargin) {
        /* Vertical dashed amber line back to Main Thread */
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = palette.warn;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(px(xHead), laneY + (isAbove ? 7 : -7));
        ctx.lineTo(px(xHead), mainY);
        ctx.stroke();
        ctx.restore();

        /* Crisp hollow amber square gate + solid core */
        ctx.fillStyle = palette.bg;
        ctx.fillRect(Math.round(xHead) - 7, laneY - 7, 14, 14);
        ctx.strokeStyle = palette.warn;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(px(xHead - 7), px(laneY - 7), 14, 14);
        ctx.fillStyle = palette.warn;
        ctx.fillRect(Math.round(xHead) - 2.5, laneY - 2.5, 5, 5);

        /* Micro 1-word label */
        ctx.font = '10px "JetBrains Mono", ui-monospace, monospace';
        ctx.textAlign = 'center';
        ctx.fillStyle = palette.warn;
        ctx.fillText('decision', Math.round(xHead), laneY + (isAbove ? -16 : 16));

        /* Amber anchor square on Main Thread */
        ctx.fillRect(Math.round(xHead) - 3, mainY - 3, 6, 6);
      } else if (fk.state === 'merging' && xEnd >= leftMargin) {
        var my = laneY + (mainY - laneY) * fk.mergeProgress;
        ctx.fillStyle = palette.done;
        ctx.fillRect(Math.round(xEnd) - 3.5, Math.round(my) - 3.5, 7, 7);
      } else if (fk.state === 'merged' && xEnd >= leftMargin) {
        ctx.fillStyle = palette.done;
        ctx.fillRect(Math.round(xEnd) - 3, mainY - 3, 6, 6);
      }

      ctx.restore();
    }

    /* 5. Continuous Bold Main Warp Thread (drawn crisp on top) */
    ctx.fillStyle = palette.ink;
    ctx.fillRect(leftMargin, mainY - 1, w - leftMargin, 2);

    ctx.font = '600 10.5px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = palette.ink;
    ctx.fillText('main', leftMargin - labelPad, mainY);

    /* Gliding flat signal pulses along Main Warp */
    for (var pi = 0; pi < sim.mainPulses.length; pi++) {
      var mp = sim.mainPulses[pi];
      if (mp.x < leftMargin || mp.x > w) continue;
      ctx.fillStyle = palette.ink;
      ctx.fillRect(Math.round(mp.x) - 3, mainY - 3, 6, 6);
    }

    /* 6. Expanding 1px crisp arrival square rings (zero blur) */
    for (var ri = 0; ri < sim.rings.length; ri++) {
      var rg = sim.rings[ri];
      ctx.save();
      ctx.globalAlpha = rg.alpha;
      ctx.strokeStyle = rg.color;
      ctx.lineWidth = 1;
      var s = Math.round(rg.r * 2);
      ctx.strokeRect(px(rg.x - rg.r), px(rg.y - rg.r), s, s);
      ctx.restore();
    }

    ctx.restore();
  }

  /* Click Canvas: Release amber Decision Gate OR spawn fresh parallel fork */
  if (canvas) {
    canvas.addEventListener('click', function (ev) {
      var rect = canvas.getBoundingClientRect();
      var cx = ev.clientX - rect.left;
      var cy = ev.clientY - rect.top;

      /* First check if user clicked near an active amber Decision Gate */
      for (var i = 0; i < sim.forks.length; i++) {
        var f = sim.forks[i];
        if (f.state === 'decision') {
          var gx = f.startX + f.span * f.progress;
          var gy = sim.h * LANES[f.lane].frac;
          if (Math.hypot(cx - gx, cy - gy) <= 44) {
            f.decisionResolved = true;
            f.decisionPaused = false;
            f.state = 'running';
            f.speed = 0.55;
            sim.gatesReleased++;
            spawnRing(gx, gy, palette.done);
            if (hintEl) hintEl.textContent = 'Decision released · resuming worker on ' + f.label;
            return;
          }
        }
      }

      /* Otherwise spawn a new orthogonal fork at clicked X on nearest worker lane */
      var bestLane = 0;
      var bestDist = 9999;
      for (var l = 0; l < LANES.length; l++) {
        var d = Math.abs(cy - sim.h * LANES[l].frac);
        if (d < bestDist) {
          bestDist = d;
          bestLane = l;
        }
      }
      var leftBound = sim.w < 520 ? 64 : 88;
      var clampedX = Math.max(leftBound, Math.min(sim.w - 150, cx));
      var newFork = createFork({
        lane: bestLane,
        startX: clampedX,
        span: Math.min(250, Math.max(130, sim.w - clampedX - 36)),
        speed: 0.30,
        hasDecision: false
      });
      sim.forks.push(newFork);
      sim.userForkCount++;
      spawnRing(clampedX, sim.h * MAIN_FRAC, palette.run);
      if (hintEl) hintEl.textContent = 'Forked on ' + newFork.label + ' · click anywhere to fork more';
    });
  }

  /* Expose lightweight read-only state hook for automated verification */
  window.__loomCanvasState = function () {
    return {
      activeForks: sim.forks.length,
      userForkCount: sim.userForkCount,
      gatesReleased: sim.gatesReleased,
      hasDecisionGate: sim.forks.some(function (f) { return f.state === 'decision'; })
    };
  };

  resizeCanvas();
  seedSimulation();
  drawSim();

  window.addEventListener('resize', function () {
    resizeCanvas();
    if (prefersReducedMotion) drawSim();
  });

  if (!prefersReducedMotion) {
    var lastTs = performance.now();
    function frame(ts) {
      var dt = Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000));
      lastTs = ts;
      stepSim(dt);
      drawSim();
      window.requestAnimationFrame(frame);
    }
    window.requestAnimationFrame(frame);
  }

  /* ------------------------------------------------------------------------
     3. Real Product Surface Switcher (Desktop / Mobile + Dark / Light)
     ------------------------------------------------------------------------ */
  document.querySelectorAll('[data-surface]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var target = btn.getAttribute('data-surface');
      document.querySelectorAll('[data-surface]').forEach(function (b) {
        var active = b === btn;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      document.querySelectorAll('[data-view-panel]').forEach(function (p) {
        p.classList.toggle('is-active', p.getAttribute('data-view-panel') === target);
      });
    });
  });

  document.querySelectorAll('[data-shot-theme]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      shotThemeManual = true;
      applyShotTheme(btn.getAttribute('data-shot-theme'));
    });
  });

  /* ------------------------------------------------------------------------
     4. Flat Discrete Pulse Rulers (Zero CSS Gradients)
     ------------------------------------------------------------------------ */
  function buildRulers() {
    var noisy = document.querySelector('.pulse-noisy');
    var quiet = document.querySelector('.pulse-quiet');
    var count = window.innerWidth <= 640 ? 32 : 64;
    if (noisy) {
      var n = '';
      for (var i = 0; i < count; i++) {
        var h = 11 + ((i * 5) % 8);
        n += '<span class="pulse-bar" style="height:' + h + 'px;background-color:var(--sig-warn);"></span>';
      }
      noisy.innerHTML = n;
    }
    if (quiet) {
      var q = '';
      for (var j = 0; j < count; j++) {
        var wake = j === count - 1;
        q += '<span class="pulse-bar" style="height:' + (wake ? 20 : 3) + 'px;background-color:' + (wake ? 'var(--sig-done)' : 'var(--line-strong)') + ';"></span>';
      }
      quiet.innerHTML = q;
    }
  }
  buildRulers();

  /* ------------------------------------------------------------------------
     5. Compact ~/.loom/ File X-Ray Inspector
     ------------------------------------------------------------------------ */
  var XRAY_DATA = {
    config: {
      path: '~/.loom/loom.toml',
      body:
        'provider = "agy"\n' +
        'default_worker_backend = "cli:codex"\n' +
        'context_soft_cap = 120000\n' +
        'auth_token = ""'
    },
    router: {
      path: '~/.loom/sessions/router.jsonl',
      body:
        '{"seq":41,"role":"user","text":"Benchmark adaptive WAL batching"}\n' +
        '{"seq":42,"role":"router","action":"task_create","tid":"wal-bench"}\n' +
        '{"seq":43,"role":"worker_wake","tid":"wal-bench","status":"needs_input"}\n' +
        '{"seq":44,"role":"worker_wake","tid":"wal-bench","status":"done"}'
    },
    task: {
      path: '~/.loom/tasks/fix-quic.json',
      body:
        '{\n' +
        '  "id": "fix-quic",\n' +
        '  "backend": "cli:claude",\n' +
        '  "branch": "loom/fix-quic",\n' +
        '  "cli_session_id": "ses_0196e8c2a4f0"\n' +
        '}'
    },
    memory: {
      path: '~/.loom/WORKSPACE_MEMORY.md',
      body:
        '# Workspace Memory\n' +
        '- Pure flat UI: zero gradients, zero shadows.\n' +
        '- Pass MACOSX_DEPLOYMENT_TARGET=14.0 on macOS.\n' +
        '- Space memory lives at spaces/<id>/MEMORY.md.'
    },
    worktree: {
      path: '~/.loom/worktrees/fix-quic/',
      body:
        '## loom/fix-quic\n' +
        ' M src/transport/quic_retry.rs\n' +
        ' M tests/quic_backoff_test.rs\n' +
        '# Isolated git checkout — main stays untouched.'
    }
  };

  var xrayPath = document.getElementById('xray-filepath');
  var xrayCode = document.getElementById('xray-content');

  function renderXray(key) {
    var d = XRAY_DATA[key];
    if (!d) return;
    if (xrayPath) xrayPath.textContent = d.path;
    if (xrayCode) xrayCode.textContent = d.body;
    document.querySelectorAll('.xray-btn').forEach(function (btn) {
      var active = btn.getAttribute('data-xray') === key;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }

  document.querySelectorAll('.xray-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      renderXray(btn.getAttribute('data-xray'));
    });
  });
  renderXray('config');

  /* ------------------------------------------------------------------------
     6. Quick Start Copy Button
     ------------------------------------------------------------------------ */
  var copyBtn = document.getElementById('qs-copy-btn');
  var qsSnippet = document.getElementById('qs-snippet');
  if (copyBtn && qsSnippet) {
    copyBtn.addEventListener('click', function () {
      var text = qsSnippet.textContent || '';
      function done() {
        copyBtn.textContent = 'Copied';
        copyBtn.classList.add('is-copied');
        setTimeout(function () {
          copyBtn.textContent = 'Copy';
          copyBtn.classList.remove('is-copied');
        }, 1600);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text, done); });
      } else {
        fallbackCopy(text, done);
      }
    });
  }

  function fallbackCopy(text, cb) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(ta);
    cb();
  }

  /* ------------------------------------------------------------------------
     7. Continuous Warp Spine Scroll Tracker
     ------------------------------------------------------------------------ */
  var spineRoot = document.getElementById('spine-root');
  var spineProgress = document.getElementById('spine-progress');
  var spineCursor = document.getElementById('spine-cursor');
  var branches = Array.prototype.slice.call(document.querySelectorAll('.branch'));
  var navLinks = Array.prototype.slice.call(document.querySelectorAll('.topnav a'));

  function updateSpine() {
    if (!spineRoot || !branches.length) return;
    var rootRect = spineRoot.getBoundingClientRect();
    var trackHeight = Math.max(1, spineRoot.offsetHeight - 96);
    var focusY = window.innerHeight * 0.35;

    var active = branches[0];
    for (var i = 0; i < branches.length; i++) {
      if (branches[i].getBoundingClientRect().top <= focusY) active = branches[i];
    }

    var node = active.querySelector('.spine-node');
    if (node && spineCursor) {
      var relTop = Math.max(0, Math.min(trackHeight - 7, node.getBoundingClientRect().top - rootRect.top));
      spineCursor.style.top = Math.round(relTop) + 'px';
      if (spineProgress) {
        spineProgress.style.height = Math.max(0, Math.min(100, (relTop / trackHeight) * 100)).toFixed(2) + '%';
      }
    }

    branches.forEach(function (b) { b.classList.toggle('is-active-node', b === active); });
    var inSpine = window.scrollY > 240;
    var activeId = inSpine ? active.getAttribute('id') : '';
    navLinks.forEach(function (a) { a.classList.toggle('is-current', Boolean(activeId) && a.getAttribute('href') === '#' + activeId); });
  }

  var ticking = false;
  function onScroll() {
    if (!ticking) {
      ticking = true;
      window.requestAnimationFrame(function () {
        updateSpine();
        ticking = false;
      });
    }
  }

  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll, { passive: true });
  updateSpine();
})();
