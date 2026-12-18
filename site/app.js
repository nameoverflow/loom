/* ==========================================================================
   Loom Homepage — Kinetic Living Loom Canvas + Warp Spine Runtime
   Strictly flat: zero gradients, zero shadows, zero blur.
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
  var palette = {};

  function readPalette() {
    var cs = getComputedStyle(rootEl);
    palette = {
      bg: cs.getPropertyValue('--bg').trim() || '#0A0A0C',
      line: cs.getPropertyValue('--line').trim() || 'rgba(255, 255, 255, 0.08)',
      lineStrong: cs.getPropertyValue('--line-strong').trim() || 'rgba(255, 255, 255, 0.14)',
      spine: cs.getPropertyValue('--spine').trim() || 'rgba(255, 255, 255, 0.11)',
      ink: cs.getPropertyValue('--ink').trim() || '#F5F5F7',
      ink2: cs.getPropertyValue('--ink-2').trim() || '#A1A1AA',
      ink3: cs.getPropertyValue('--ink-3').trim() || '#71717A',
      run: cs.getPropertyValue('--sig-run').trim() || '#38BDF8',
      done: cs.getPropertyValue('--sig-done').trim() || '#22C55E',
      warn: cs.getPropertyValue('--sig-warn').trim() || '#F59E0B'
    };
  }

  function applyShotTheme(theme) {
    document.querySelectorAll('.shot img').forEach(function (img) {
      var src = img.dataset[theme];
      if (!src) return;
      if (img.getAttribute('src') !== src) img.setAttribute('src', src);
      if (img.parentElement && img.parentElement.tagName === 'A') {
        img.parentElement.setAttribute('href', src);
      }
    });
  }

  function applyTheme(theme, persist) {
    var resolved = theme === 'light' ? 'light' : 'dark';
    rootEl.setAttribute('data-theme', resolved);
    if (themeLabel) themeLabel.textContent = resolved === 'light' ? 'Light' : 'Dark';
    if (themeToggleBtn) {
      themeToggleBtn.setAttribute('aria-pressed', resolved === 'light' ? 'true' : 'false');
      themeToggleBtn.setAttribute(
        'aria-label',
        resolved === 'light' ? 'Switch to dark theme' : 'Switch to light theme'
      );
    }
    if (themeMetaTag) {
      themeMetaTag.setAttribute('content', resolved === 'light' ? '#FFFFFF' : '#0A0A0C');
    }
    applyShotTheme(resolved);
    readPalette();
    if (persist) {
      try { localStorage.setItem('loom-theme', resolved); } catch (e) {}
    }
  }

  applyTheme(rootEl.getAttribute('data-theme') || 'dark', false);

  if (themeToggleBtn) {
    themeToggleBtn.addEventListener('click', function () {
      var next = rootEl.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      applyTheme(next, true);
      drawSim();
    });
  }

  document.querySelectorAll('[data-copy-target]').forEach(function (btn) {
    var resetTimer = null;
    btn.addEventListener('click', function () {
      var target = document.getElementById(btn.getAttribute('data-copy-target'));
      var text = target ? (target.textContent || '').trim() : '';
      if (!text) return;
      function markCopied() {
        clearTimeout(resetTimer);
        btn.textContent = 'Copied';
        btn.setAttribute('data-copied', '1');
        resetTimer = setTimeout(function () {
          btn.textContent = 'Copy';
          btn.removeAttribute('data-copied');
        }, 1600);
      }
      function fallbackCopy() {
        try {
          var ta = document.createElement('textarea');
          ta.value = text;
          ta.setAttribute('readonly', '');
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          var ok = document.execCommand('copy');
          document.body.removeChild(ta);
          if (ok) markCopied();
        } catch (e) {}
      }
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(text).then(markCopied, fallbackCopy);
      } else {
        fallbackCopy();
      }
    });
  });

  /* ------------------------------------------------------------------------
     2. HERO KINETIC "LIVING LOOM" CANVAS (1:1 Isotropic, 60fps, Strictly Flat)
     ------------------------------------------------------------------------ */
  var stageEl = document.getElementById('loom-stage');
  var canvas = document.getElementById('loom-canvas');
  var hintEl = document.getElementById('loom-hint');

  var LANES = [
    { frac: 0.16, name: 'claude' },
    { frac: 0.33, name: 'codex' },
    { frac: 0.67, name: 'gemini' },
    { frac: 0.84, name: 'pi' }
  ];
  var TASK_TAGS = ['trace', 'patch', 'tests', 'review', 'bench', 'canary'];
  var MAIN_FRAC = 0.50;

  var sim = {
    w: 0,
    h: 0,
    dpr: 1,
    scaleX: 1,
    scaleY: 1,
    seeded: false,
    scrollOffset: 0,
    clock: 0,
    forks: [],
    mainPulses: [],
    rings: [],
    nextSpawnAt: 1.1,
    userForkCount: 0,
    gatesReleased: 0,
    laneCursor: 0,
    tagCursor: 0,
    hoverGate: null,
    hintTouched: false
  };

  function px(v) {
    return Math.round(v) + 0.5;
  }

  function isCompact(w) {
    return w < 560;
  }

  function getLeftMargin(w) {
    return isCompact(w) ? 62 : 82;
  }

  function updateDefaultHint() {
    if (!hintEl || sim.hintTouched) return;
    hintEl.textContent = isCompact(sim.w || window.innerWidth)
      ? 'Tap to fork a task · tap amber to approve'
      : 'Click to fork a task · click amber to approve';
  }

  /**
   * Synchronize canvas backing store to exact CSS bounding rect * DPR.
   * Safe to invoke from ResizeObserver, window events, and every draw frame.
   */
  function syncCanvasSize() {
    if (!stageEl || !canvas) return false;
    var rect = canvas.getBoundingClientRect();
    var cssW = rect.width;
    var cssH = rect.height;
    if (cssW < 10 || cssH < 10) return false;

    var dpr = Math.min(window.devicePixelRatio || 1, 3);
    var backingW = Math.max(1, Math.round(cssW * dpr));
    var backingH = Math.max(1, Math.round(cssH * dpr));

    var changed =
      canvas.width !== backingW ||
      canvas.height !== backingH ||
      Math.abs(sim.w - cssW) > 0.5 ||
      Math.abs(sim.h - cssH) > 0.5;

    if (!changed) return false;

    var prevW = sim.w;
    var prevLeft = prevW > 0 ? getLeftMargin(prevW) : getLeftMargin(cssW);
    var nextLeft = getLeftMargin(cssW);

    canvas.width = backingW;
    canvas.height = backingH;

    sim.w = cssW;
    sim.h = cssH;
    sim.dpr = dpr;
    sim.scaleX = backingW / cssW;
    sim.scaleY = backingH / cssH;

    if (sim.seeded && prevW > prevLeft + 20 && cssW > nextLeft + 20) {
      var prevPlot = prevW - prevLeft;
      var nextPlot = cssW - nextLeft;
      var ratio = nextPlot / prevPlot;
      for (var i = 0; i < sim.forks.length; i++) {
        var f = sim.forks[i];
        f.startX = nextLeft + (f.startX - prevLeft) * ratio;
        f.span = f.span * ratio;
      }
      for (var j = 0; j < sim.mainPulses.length; j++) {
        var p = sim.mainPulses[j];
        p.x = nextLeft + (p.x - prevLeft) * ratio;
      }
    }

    updateDefaultHint();
    return true;
  }

  function createFork(opts) {
    var w = sim.w || 1140;
    var left = getLeftMargin(w);
    var plotW = Math.max(160, w - left);
    var laneIdx = typeof opts.lane === 'number' ? opts.lane : (sim.laneCursor++ % LANES.length);
    var tag = opts.tag || TASK_TAGS[sim.tagCursor++ % TASK_TAGS.length];
    var defaultSpan = isCompact(w)
      ? Math.min(130, plotW * (0.34 + Math.random() * 0.14))
      : Math.min(280, plotW * (0.20 + Math.random() * 0.08));
    var span = typeof opts.span === 'number' ? opts.span : defaultSpan;
    var startX =
      typeof opts.startX === 'number'
        ? opts.startX
        : left + plotW * (0.16 + Math.random() * 0.48);

    return {
      lane: laneIdx,
      label: LANES[laneIdx].name,
      tag: tag,
      startX: startX,
      span: span,
      progress: typeof opts.progress === 'number' ? opts.progress : 0,
      speed: opts.speed || (0.21 + Math.random() * 0.07),
      hasDecision: Boolean(opts.hasDecision),
      decisionAt: opts.decisionAt || 0.54,
      decisionTimer: opts.decisionTimer || 0,
      decisionDuration: 6.2,
      decisionResolved: Boolean(opts.decisionResolved),
      mergeProgress: typeof opts.mergeProgress === 'number' ? opts.mergeProgress : 0,
      state: opts.state || 'running',
      ageAfterMerge: opts.ageAfterMerge || 0
    };
  }

  function seedSimulation() {
    var w = sim.w || 1140;
    var left = getLeftMargin(w);
    var plotW = Math.max(180, w - left);
    var compact = isCompact(w);

    sim.forks = [];
    sim.mainPulses = [];
    sim.rings = [];
    sim.seeded = true;

    if (compact) {
      /* Curated compact weave for 390px phones — balanced, readable, zero overlap */
      sim.forks.push(createFork({
        lane: 0,
        tag: 'trace',
        startX: left + plotW * 0.10,
        span: plotW * 0.27,
        progress: 1,
        mergeProgress: 1,
        state: 'merged',
        ageAfterMerge: 0.5
      }));
      sim.forks.push(createFork({
        lane: 1,
        tag: 'canary',
        startX: left + plotW * 0.25,
        span: plotW * 0.44,
        progress: 0.56,
        hasDecision: true,
        decisionAt: 0.56,
        state: 'decision'
      }));
      sim.forks.push(createFork({
        lane: 2,
        tag: 'patch',
        startX: left + plotW * 0.14,
        span: plotW * 0.42,
        progress: 0.68,
        state: 'running'
      }));
      sim.forks.push(createFork({
        lane: 3,
        tag: 'tests',
        startX: left + plotW * 0.48,
        span: plotW * 0.38,
        progress: 0.46,
        state: 'running'
      }));
    } else {
      /* Rich multi-lane weave for desktop viewports */
      sim.forks.push(createFork({
        lane: 0,
        tag: 'trace',
        startX: left + plotW * 0.04,
        span: plotW * 0.22,
        progress: 1,
        mergeProgress: 1,
        state: 'merged',
        ageAfterMerge: 0.4
      }));
      sim.forks.push(createFork({
        lane: 2,
        tag: 'patch',
        startX: left + plotW * 0.15,
        span: plotW * 0.25,
        progress: 0.66,
        state: 'running'
      }));
      sim.forks.push(createFork({
        lane: 1,
        tag: 'canary',
        startX: left + plotW * 0.32,
        span: plotW * 0.26,
        progress: 0.54,
        hasDecision: true,
        decisionAt: 0.54,
        state: 'decision'
      }));
      sim.forks.push(createFork({
        lane: 3,
        tag: 'tests',
        startX: left + plotW * 0.52,
        span: plotW * 0.22,
        progress: 0.44,
        state: 'running'
      }));
      sim.forks.push(createFork({
        lane: 0,
        tag: 'review',
        startX: left + plotW * 0.68,
        span: plotW * 0.20,
        progress: 0.28,
        state: 'running'
      }));
    }

    var pulseCount = compact ? 3 : 5;
    for (var i = 0; i < pulseCount; i++) {
      sim.mainPulses.push({
        x: left + (plotW / pulseCount) * i + 24,
        speed: (compact ? 62 : 94) + (i % 2) * 16
      });
    }
  }

  function spawnRing(x, y, color) {
    sim.rings.push({ x: x, y: y, r: 4, maxR: 22, color: color, alpha: 1 });
  }

  function stepSim(dt) {
    var w = sim.w;
    if (w < 10) return;

    var left = getLeftMargin(w);
    var plotW = Math.max(160, w - left);
    var compact = isCompact(w);
    var mainY = sim.h * MAIN_FRAC;
    var driftSpeed = compact ? 15 : 26;

    sim.clock += dt;
    sim.scrollOffset += (compact ? 22 : 34) * dt;

    for (var i = 0; i < sim.mainPulses.length; i++) {
      var p = sim.mainPulses[i];
      p.x += p.speed * dt;
      if (p.x > w + 24) p.x = left - 12;
    }

    for (var j = sim.forks.length - 1; j >= 0; j--) {
      var f = sim.forks[j];
      f.startX -= driftSpeed * dt;

      if (f.state === 'running') {
        f.progress += f.speed * dt;
        if (f.hasDecision && !f.decisionResolved && f.progress >= f.decisionAt) {
          f.progress = f.decisionAt;
          f.state = 'decision';
          f.decisionTimer = 0;
        } else if (f.progress >= 1) {
          f.progress = 1;
          f.state = 'merging';
        }
      } else if (f.state === 'decision') {
        f.decisionTimer += dt;
        if (f.decisionTimer >= f.decisionDuration) {
          f.decisionResolved = true;
          f.state = 'running';
          f.speed = 0.44;
        }
      } else if (f.state === 'merging') {
        f.mergeProgress += 2.8 * dt;
        if (f.mergeProgress >= 1) {
          f.mergeProgress = 1;
          f.state = 'merged';
          spawnRing(f.startX + f.span, mainY, palette.done);
        }
      } else if (f.state === 'merged') {
        f.ageAfterMerge += dt;
      }

      if (f.startX + f.span < left - 32 || f.ageAfterMerge > 6.8) {
        sim.forks.splice(j, 1);
      }
    }

    var maxForks = compact ? 5 : 7;
    sim.nextSpawnAt -= dt;
    if (sim.nextSpawnAt <= 0 && sim.forks.length < maxForks) {
      var hasActiveDecision = sim.forks.some(function (fk) {
        return fk.state === 'decision' || (fk.hasDecision && !fk.decisionResolved);
      });
      var spawnLane = sim.laneCursor++ % LANES.length;
      var sx = left + plotW * (compact ? 0.36 + Math.random() * 0.24 : 0.48 + Math.random() * 0.24);
      var sp = compact
        ? plotW * (0.32 + Math.random() * 0.14)
        : plotW * (0.18 + Math.random() * 0.08);
      sim.forks.push(createFork({
        lane: spawnLane,
        startX: sx,
        span: sp,
        hasDecision: !hasActiveDecision && Math.random() < 0.65
      }));
      sim.nextSpawnAt = (compact ? 1.9 : 1.55) + Math.random() * 0.85;
    }

    for (var r = sim.rings.length - 1; r >= 0; r--) {
      var rg = sim.rings[r];
      rg.r += 34 * dt;
      rg.alpha = Math.max(0, 1 - (rg.r - 4) / (rg.maxR - 4));
      if (rg.alpha <= 0.02) sim.rings.splice(r, 1);
    }
  }

  function findDecisionGateAt(cx, cy, radius) {
    for (var i = 0; i < sim.forks.length; i++) {
      var f = sim.forks[i];
      if (f.state === 'decision') {
        var gx = f.startX + f.span * f.progress;
        var gy = sim.h * LANES[f.lane].frac;
        if (Math.hypot(cx - gx, cy - gy) <= radius) {
          return f;
        }
      }
    }
    return null;
  }

  function drawSim() {
    if (!canvas) return;
    /* Guard every single frame against any CSS/viewport/bfcache size drift */
    syncCanvasSize();
    if (sim.w < 10 || sim.h < 10) return;

    var ctx = canvas.getContext('2d');
    if (!ctx) return;

    var w = sim.w;
    var h = sim.h;
    var compact = isCompact(w);
    var leftMargin = getLeftMargin(w);
    var labelPad = compact ? 10 : 14;
    var mainY = Math.round(h * MAIN_FRAC);

    ctx.save();
    /* Exact 1:1 isotropic CSS pixel transform — never stretches on any DPR */
    ctx.setTransform(sim.scaleX, 0, 0, sim.scaleY, 0, 0);

    /* 0. Flat solid background (zero gradient) */
    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, w, h);

    /* 1. Scrolling precision vertical warp markers + edge calibration ticks */
    var spacing = compact ? 74 : 120;
    ctx.lineWidth = 1;
    for (var x = w - (sim.scrollOffset % spacing); x >= leftMargin; x -= spacing) {
      var sx = px(x);
      ctx.strokeStyle = palette.line;
      ctx.globalAlpha = 0.42;
      ctx.beginPath();
      ctx.moveTo(sx, 0);
      ctx.lineTo(sx, h);
      ctx.stroke();

      /* Subtle 5px precision ruler ticks at top and bottom */
      ctx.strokeStyle = palette.lineStrong;
      ctx.globalAlpha = 0.7;
      ctx.beginPath();
      ctx.moveTo(sx, 0);
      ctx.lineTo(sx, 5);
      ctx.moveTo(sx, h - 5);
      ctx.lineTo(sx, h);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    /* Subtle left margin rail separator */
    ctx.strokeStyle = palette.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px(leftMargin), 0);
    ctx.lineTo(px(leftMargin), h);
    ctx.stroke();

    /* 2. Quiet parallel agent rails + crisp mono labels */
    ctx.font = '11px "JetBrains Mono", ui-monospace, monospace';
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

      /* Micro tick on the left rail */
      ctx.fillStyle = palette.lineStrong;
      ctx.fillRect(Math.round(leftMargin) - 1, ly - 1, 3, 3);

      ctx.fillStyle = palette.ink3;
      ctx.fillText(LANES[l].name, leftMargin - labelPad, ly);
    }

    /* 3. Orthogonal parallel task forks */
    for (var fi = 0; fi < sim.forks.length; fi++) {
      var fk = sim.forks[fi];
      var laneY = Math.round(h * LANES[fk.lane].frac);
      var isAbove = laneY < mainY;
      var x0 = fk.startX;
      var xEnd = x0 + fk.span;
      var xHead = x0 + fk.span * fk.progress;

      if (xEnd < leftMargin - 8) continue;

      var alpha = fk.state === 'merged' ? Math.max(0.18, 1 - fk.ageAfterMerge / 6.5) : 1;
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

      /* Fork elbow + horizontal worker run */
      ctx.beginPath();
      if (x0 >= leftMargin) {
        ctx.moveTo(px(x0), mainY);
        ctx.lineTo(px(x0), px(laneY));
      } else {
        ctx.moveTo(leftMargin, px(laneY));
      }
      ctx.lineTo(Math.max(leftMargin, xHead), px(laneY));

      /* Return vertical merge leg */
      if ((fk.state === 'merging' || fk.state === 'merged') && xEnd >= leftMargin) {
        var retY = laneY + (mainY - laneY) * fk.mergeProgress;
        ctx.lineTo(px(xEnd), retY);
      }
      ctx.stroke();

      /* Fork origin square on main thread */
      if (x0 >= leftMargin && x0 <= w) {
        ctx.fillStyle = col;
        ctx.fillRect(Math.round(x0) - 2.5, mainY - 2.5, 5, 5);
      }

      /* Active shuttle head, Decision Gate, or Merge node */
      if (fk.state === 'running' && xHead >= leftMargin && xHead <= w + 4) {
        ctx.fillStyle = col;
        ctx.fillRect(Math.round(xHead) - 4, laneY - 4, 8, 8);

        /* Subtle task tag on desktop when unobstructed */
        if (!compact && xHead > leftMargin + 36 && xHead < w - 36) {
          ctx.font = '10px "JetBrains Mono", ui-monospace, monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = palette.ink3;
          ctx.fillText(fk.tag, Math.round(xHead), laneY + (isAbove ? -14 : 14));
        }
      } else if (fk.state === 'decision' && xHead >= leftMargin && xHead <= w - 8) {
        /* Vertical dashed tether back to main thread */
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = palette.warn;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(px(xHead), laneY + (isAbove ? 8 : -8));
        ctx.lineTo(px(xHead), mainY);
        ctx.stroke();
        ctx.restore();

        /* Crisp 1px expanding square beacon (zero blur) */
        if (!prefersReducedMotion) {
          var beat = (sim.clock * 0.75) % 1;
          var br = 8 + beat * 10;
          ctx.save();
          ctx.globalAlpha = (1 - beat) * 0.55;
          ctx.strokeStyle = palette.warn;
          ctx.lineWidth = 1;
          ctx.strokeRect(px(xHead - br), px(laneY - br), Math.round(br * 2), Math.round(br * 2));
          ctx.restore();
        }

        /* Hover bracket when pointer is over gate */
        if (sim.hoverGate === fk) {
          ctx.strokeStyle = palette.ink;
          ctx.lineWidth = 1;
          ctx.strokeRect(px(xHead - 11), px(laneY - 11), 22, 22);
        }

        /* Hollow amber gate square + solid center core */
        ctx.fillStyle = palette.bg;
        ctx.fillRect(Math.round(xHead) - 7, laneY - 7, 14, 14);
        ctx.strokeStyle = palette.warn;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(px(xHead - 7), px(laneY - 7), 14, 14);
        ctx.fillStyle = palette.warn;
        ctx.fillRect(Math.round(xHead) - 2.5, laneY - 2.5, 5, 5);

        /* Clamped crisp 1-word callout so it never clips near edges */
        var labelX = Math.max(leftMargin + 30, Math.min(w - 30, Math.round(xHead)));
        ctx.font = '500 10.5px "JetBrains Mono", ui-monospace, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = palette.warn;
        ctx.fillText('approve', labelX, laneY + (isAbove ? -17 : 17));

        /* Amber anchor square on main thread */
        ctx.fillRect(Math.round(xHead) - 3, mainY - 3, 6, 6);
      } else if (fk.state === 'merging' && xEnd >= leftMargin && xEnd <= w + 4) {
        var my = laneY + (mainY - laneY) * fk.mergeProgress;
        ctx.fillStyle = palette.done;
        ctx.fillRect(Math.round(xEnd) - 3.5, Math.round(my) - 3.5, 7, 7);
      } else if (fk.state === 'merged' && xEnd >= leftMargin && xEnd <= w + 4) {
        ctx.fillStyle = palette.done;
        ctx.fillRect(Math.round(xEnd) - 3, mainY - 3, 6, 6);
      }

      ctx.restore();
    }

    /* 4. Continuous main warp thread (crisp 2px solid ink line) */
    ctx.fillStyle = palette.ink;
    ctx.fillRect(leftMargin, mainY - 1, w - leftMargin, 2);

    /* Origin anchor square at main rail junction */
    ctx.fillRect(Math.round(leftMargin) - 2, mainY - 3, 6, 6);

    ctx.font = (compact ? '600 11px' : '600 11.5px') + ' "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = palette.ink;
    ctx.fillText('thread', leftMargin - labelPad, mainY);

    /* Gliding signal pulses along main warp */
    for (var pi = 0; pi < sim.mainPulses.length; pi++) {
      var mp = sim.mainPulses[pi];
      if (mp.x < leftMargin + 4 || mp.x > w) continue;
      ctx.fillStyle = palette.ink;
      ctx.fillRect(Math.round(mp.x) - 3, mainY - 3, 6, 6);
    }

    /* 5. Crisp 1px expanding arrival squares (zero blur) */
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

  /* Pointer interaction: hover highlight + click to approve gate or fork task */
  if (canvas) {
    canvas.addEventListener('pointermove', function (ev) {
      if (ev.pointerType !== 'mouse') return;
      var rect = canvas.getBoundingClientRect();
      var cx = ev.clientX - rect.left;
      var cy = ev.clientY - rect.top;
      var hit = findDecisionGateAt(cx, cy, 34);
      sim.hoverGate = hit;
      if (stageEl) stageEl.classList.toggle('is-gate-hover', Boolean(hit));
    });

    canvas.addEventListener('pointerleave', function () {
      sim.hoverGate = null;
      if (stageEl) stageEl.classList.remove('is-gate-hover');
    });

    canvas.addEventListener('click', function (ev) {
      var rect = canvas.getBoundingClientRect();
      var cx = ev.clientX - rect.left;
      var cy = ev.clientY - rect.top;

      /* First check if user clicked an active amber Decision Gate */
      var gate = findDecisionGateAt(cx, cy, 44);
      if (gate) {
        gate.decisionResolved = true;
        gate.state = 'running';
        gate.speed = 0.56;
        sim.gatesReleased++;
        sim.hoverGate = null;
        if (stageEl) stageEl.classList.remove('is-gate-hover');
        var gx = gate.startX + gate.span * gate.progress;
        var gy = sim.h * LANES[gate.lane].frac;
        spawnRing(gx, gy, palette.done);
        sim.hintTouched = true;
        if (hintEl) hintEl.textContent = 'Approved · ' + gate.label + ' resumed';
        drawSim();
        return;
      }

      /* Otherwise fork a fresh task on the nearest agent rail */
      var bestLane = 0;
      var bestDist = Infinity;
      for (var l = 0; l < LANES.length; l++) {
        var d = Math.abs(cy - sim.h * LANES[l].frac);
        if (d < bestDist) {
          bestDist = d;
          bestLane = l;
        }
      }
      var left = getLeftMargin(sim.w);
      var minSpan = isCompact(sim.w) ? 90 : 140;
      var clampedX = Math.max(left + 8, Math.min(sim.w - minSpan - 16, cx));
      var newFork = createFork({
        lane: bestLane,
        startX: clampedX,
        span: Math.min(isCompact(sim.w) ? 140 : 250, Math.max(minSpan, sim.w - clampedX - 28)),
        speed: 0.30,
        hasDecision: false
      });
      sim.forks.push(newFork);
      sim.userForkCount++;
      spawnRing(clampedX, sim.h * MAIN_FRAC, palette.run);
      sim.hintTouched = true;
      if (hintEl) hintEl.textContent = 'Forked · ' + newFork.label + ' running';
      drawSim();
    });
  }

  /* Read-only diagnostic hook for automated verification */
  window.__loomCanvasState = function () {
    var rect = canvas ? canvas.getBoundingClientRect() : { width: 0, height: 0 };
    var cssRatio = rect.height > 0 ? rect.width / rect.height : 0;
    var backingRatio = canvas && canvas.height > 0 ? canvas.width / canvas.height : 0;
    return {
      w: sim.w,
      h: sim.h,
      dpr: sim.dpr,
      backingW: canvas ? canvas.width : 0,
      backingH: canvas ? canvas.height : 0,
      aspectDelta: Math.abs(cssRatio - backingRatio),
      activeForks: sim.forks.length,
      userForkCount: sim.userForkCount,
      gatesReleased: sim.gatesReleased,
      hasDecisionGate: sim.forks.some(function (f) { return f.state === 'decision'; })
    };
  };

  syncCanvasSize();
  seedSimulation();
  drawSim();

  /* Observe container box changes directly (catches CSS load, font metrics, iOS toolbar, rotation) */
  if (typeof ResizeObserver !== 'undefined' && stageEl) {
    var ro = new ResizeObserver(function () {
      if (syncCanvasSize()) drawSim();
    });
    ro.observe(stageEl);
  }

  function handleViewportChange() {
    if (syncCanvasSize()) drawSim();
  }

  window.addEventListener('resize', handleViewportChange, { passive: true });
  window.addEventListener('orientationchange', handleViewportChange, { passive: true });
  window.addEventListener('pageshow', handleViewportChange, { passive: true });

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(function () {
      syncCanvasSize();
      drawSim();
    });
  }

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
     3. Continuous Warp Spine Scroll Tracker
     ------------------------------------------------------------------------ */
  var spineRoot = document.getElementById('spine-root');
  var spineProgress = document.getElementById('spine-progress');
  var spineCursor = document.getElementById('spine-cursor');
  var branches = Array.prototype.slice.call(document.querySelectorAll('.branch'));
  var navLinks = Array.prototype.slice.call(document.querySelectorAll('.topnav a'));

  function updateSpine() {
    if (!spineRoot || !branches.length || !spineProgress) return;
    var rootRect = spineRoot.getBoundingClientRect();
    var trackHeight = spineProgress.parentElement.offsetHeight;
    if (trackHeight <= 0) return;

    var focusY = window.innerHeight * 0.36;
    var active = branches[0];
    for (var i = 0; i < branches.length; i++) {
      if (branches[i].getBoundingClientRect().top <= focusY) active = branches[i];
    }

    var node = active.querySelector('.spine-node');
    if (node && spineCursor) {
      var relTop = Math.max(0, Math.min(trackHeight - 7, node.getBoundingClientRect().top - rootRect.top));
      spineCursor.style.top = Math.round(relTop) + 'px';
      spineProgress.style.height = Math.max(0, Math.min(100, (relTop / trackHeight) * 100)).toFixed(2) + '%';
    }

    branches.forEach(function (b) {
      b.classList.toggle('is-active-node', b === active);
    });
    var inSpine = rootRect.top <= focusY;
    var activeId = inSpine ? active.getAttribute('id') : '';
    navLinks.forEach(function (a) {
      a.classList.toggle('is-current', Boolean(activeId) && a.getAttribute('href') === '#' + activeId);
    });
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
  window.addEventListener('load', updateSpine, { passive: true });
  updateSpine();
})();
