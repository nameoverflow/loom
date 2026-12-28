/* ==========================================================================
   Loom — loomd.dev interactive runtime
   Zero dependencies. Pointer-tracking Shuttle mascots, live cubic-bezier
   weave threads, 30s film player, autonomous ping-pong loop, clickable
   Ship-to-TestFlight control plane, and cross-week memory recall.
   ========================================================================== */
(function () {
  'use strict';

  var root = document.documentElement;
  var reduceMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  var reduced = !!(reduceMQ && reduceMQ.matches);

  function $(sel, ctx) { return (ctx || document).querySelector(sel); }
  function $$(sel, ctx) { return Array.prototype.slice.call((ctx || document).querySelectorAll(sel)); }
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function lerp(a, b, k) { return a + (b - a) * k; }
  function easeInOutCubic(t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }
  function easeOutBack(t) {
    var c1 = 1.45, c3 = c1 + 1;
    return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
  }

  /* ---------------------------------------------------------------- Theme */
  var themeBtn = $('#theme-toggle');
  var themeMeta = $('meta[name="theme-color"]');
  var onThemeCallbacks = [];

  function applyTheme(theme, persist) {
    var t = theme === 'dark' ? 'dark' : 'light';
    root.setAttribute('data-theme', t);
    if (themeMeta) themeMeta.setAttribute('content', t === 'dark' ? '#0B0B0C' : '#FAFAF9');
    if (themeBtn) themeBtn.setAttribute('aria-label', t === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
    if (persist) {
      try { localStorage.setItem('loom-theme', t); } catch (e) {}
    }
    onThemeCallbacks.forEach(function (fn) { fn(t); });
  }

  applyTheme(root.getAttribute('data-theme'), false);

  if (themeBtn) {
    themeBtn.addEventListener('click', function () {
      applyTheme(root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark', true);
    });
  }

  /* ---------------------------------------------------------------- Topbar */
  var topbar = $('#topbar');
  var sentinel = $('.top-sentinel');
  if (topbar && sentinel && 'IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      topbar.classList.toggle('is-scrolled', !entries[0].isIntersecting);
    }).observe(sentinel);
  }

  /* ---------------------------------------------------------------- Reveal */
  var revealEls = $$('[data-reveal]');
  if (reduced || !('IntersectionObserver' in window)) {
    revealEls.forEach(function (el) { el.classList.add('is-in'); });
  } else {
    var revealIO = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('is-in');
        revealIO.unobserve(entry.target);
      });
    }, { rootMargin: '0px 0px -6% 0px', threshold: 0.06 });
    revealEls.forEach(function (el) { revealIO.observe(el); });
  }

  /* ------------------------------------------------------------------ Copy */
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy') ? resolve() : reject(); } catch (e) { reject(e); }
      document.body.removeChild(ta);
    });
  }

  $$('[data-copy]').forEach(function (btn) {
    var timer = 0;
    btn.addEventListener('click', function () {
      var src = document.getElementById(btn.getAttribute('data-copy'));
      if (!src) return;
      copyText(src.textContent.trim()).then(function () {
        btn.classList.add('is-copied');
        btn.setAttribute('aria-label', 'Copied to clipboard');
        clearTimeout(timer);
        timer = setTimeout(function () {
          btn.classList.remove('is-copied');
          btn.setAttribute('aria-label', 'Copy install command');
        }, 1800);
      }, function () {});
    });
  });

  /* -------------------------------------------------------- 30s Film Player */
  (function initFilmPlayer() {
    var video = $('#hero-video');
    if (!video) return;
    var playBtn = $('#video-play-btn');
    var muteBtn = $('#video-mute-btn');
    var progressBtn = $('#video-progress');
    var progressFill = $('#video-progress-fill');
    var timeLabel = $('#video-time');
    var chapters = $$('.film-ch');
    var chapterStarts = [0, 6.0, 13.0, 19.0, 24.5];

    function fmt(sec) {
      var s = Math.max(0, Math.floor(sec || 0));
      var m = Math.floor(s / 60);
      var r = s % 60;
      return m + ':' + (r < 10 ? '0' + r : r);
    }

    function syncUI() {
      var dur = (video.duration && isFinite(video.duration)) ? video.duration : 30;
      var cur = video.currentTime || 0;
      var pct = clamp((cur / dur) * 100, 0, 100);
      if (progressFill) progressFill.style.width = pct.toFixed(2) + '%';
      if (timeLabel) timeLabel.textContent = fmt(cur) + ' / ' + fmt(dur);
      if (playBtn) {
        var paused = video.paused;
        playBtn.classList.toggle('is-paused', paused);
        playBtn.setAttribute('aria-label', paused ? 'Play video' : 'Pause video');
      }
      if (muteBtn) {
        var unmuted = !video.muted;
        muteBtn.classList.toggle('is-unmuted', unmuted);
        muteBtn.setAttribute('aria-pressed', unmuted ? 'true' : 'false');
        muteBtn.setAttribute('aria-label', unmuted ? 'Mute video' : 'Unmute video');
      }
      var activeIdx = 0;
      for (var i = chapterStarts.length - 1; i >= 0; i--) {
        if (cur >= chapterStarts[i] - 0.1) { activeIdx = i; break; }
      }
      chapters.forEach(function (btn, idx) {
        btn.classList.toggle('is-active', idx === activeIdx);
      });
    }

    if (playBtn) {
      playBtn.addEventListener('click', function () {
        if (video.paused) {
          video.play().catch(function () {});
        } else {
          video.pause();
        }
        syncUI();
      });
    }

    if (muteBtn) {
      muteBtn.addEventListener('click', function () {
        video.muted = !video.muted;
        if (!video.muted && video.paused) video.play().catch(function () {});
        syncUI();
      });
    }

    if (progressBtn) {
      progressBtn.addEventListener('click', function (e) {
        var rect = progressBtn.getBoundingClientRect();
        var ratio = clamp((e.clientX - rect.left) / rect.width, 0, 1);
        var dur = (video.duration && isFinite(video.duration)) ? video.duration : 30;
        video.currentTime = ratio * dur;
        syncUI();
      });
    }

    chapters.forEach(function (btn) {
      btn.addEventListener('click', function () {
        var seek = parseFloat(btn.getAttribute('data-seek')) || 0;
        video.currentTime = seek;
        video.play().catch(function () {});
        syncUI();
      });
    });

    video.addEventListener('timeupdate', syncUI);
    video.addEventListener('play', syncUI);
    video.addEventListener('pause', syncUI);
    video.addEventListener('loadedmetadata', syncUI);

    if (reduced) {
      video.pause();
    } else {
      video.play().catch(function () {});
    }
    syncUI();
  })();

  /* ----------------------------------------- Shuttle Eye-Tracking & Blink */
  var pointer = { x: window.innerWidth * 0.5, y: window.innerHeight * 0.35, active: false, lastMove: 0 };
  window.addEventListener('pointermove', function (e) {
    if (e.pointerType === 'touch') return;
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    pointer.active = true;
    pointer.lastMove = performance.now();
  }, { passive: true });

  var shuttles = $$('[data-shuttle]').map(function (el, idx) {
    return {
      el: el,
      mode: el.getAttribute('data-shuttle-mode') || 'idle',
      body: $('.shuttle-body-group', el),
      eyes: $('.shuttle-eyes', el),
      ex: 0,
      ey: 0,
      hop: 0,
      blinkSeed: (idx * 1733 + 900) % 4100,
      nextBlink: performance.now() + 1400 + ((idx * 971) % 2800),
      blinkStart: 0,
      doubleBlink: false
    };
  });

  // Delightful playful bounce when clicking Hero Shuttle
  var heroShuttle = $('.hero-shuttle');
  if (heroShuttle) {
    heroShuttle.addEventListener('click', function () {
      var s = shuttles.find(function (item) { return item.el === heroShuttle; });
      if (s) s.hop = 1.0;
    });
  }

  function updateShuttles(now) {
    if (reduced) return;
    var pointerFresh = pointer.active && (now - pointer.lastMove < 4200);
    var vh = window.innerHeight || 900;

    for (var i = 0; i < shuttles.length; i++) {
      var s = shuttles[i];
      if (!s.eyes || !s.body) continue;
      var rect = s.el.getBoundingClientRect();
      if (rect.width === 0 || rect.bottom < -40 || rect.top > vh + 40) continue;

      var cx = rect.left + rect.width * 0.5;
      var cy = rect.top + rect.height * 0.5;

      // Gaze vector: track pointer when active, else gentle autonomous patrol
      var tx = 0, ty = 0;
      var maxX = s.mode === 'hero' ? 5.2 : 2.8;
      var maxY = s.mode === 'hero' ? 2.4 : 1.3;

      if (pointerFresh) {
        var dx = pointer.x - cx;
        var dy = pointer.y - cy;
        var dist = Math.hypot(dx, dy) || 1;
        var mag = clamp(dist / 240, 0, 1);
        tx = (dx / dist) * maxX * mag;
        ty = (dy / dist) * maxY * mag;
      } else {
        var scanT = (now + s.blinkSeed * 2.1) * 0.0012;
        tx = Math.sin(scanT) * maxX * 0.62;
        ty = Math.cos(scanT * 0.7) * maxY * 0.32;
      }

      s.ex = lerp(s.ex, tx, 0.14);
      s.ey = lerp(s.ey, ty, 0.14);

      // Irregular natural blink + occasional double blink
      var lidScale = 1;
      if (now >= s.nextBlink && s.blinkStart === 0) {
        s.blinkStart = now;
        s.doubleBlink = Math.random() < 0.24;
      }
      if (s.blinkStart > 0) {
        var elapsed = now - s.blinkStart;
        var single = 135;
        if (elapsed < single) {
          lidScale = 1 - Math.sin((elapsed / single) * Math.PI) * 0.88;
        } else if (s.doubleBlink && elapsed >= 210 && elapsed < 210 + single) {
          lidScale = 1 - Math.sin(((elapsed - 210) / single) * Math.PI) * 0.88;
        } else if (elapsed > (s.doubleBlink ? 360 : 160)) {
          s.blinkStart = 0;
          s.nextBlink = now + 2400 + Math.random() * 2800;
        }
      }

      // Subtle breathing + click hop squash-and-stretch
      var breath = Math.sin((now + s.blinkSeed) * 0.0024);
      var sx = 1 + breath * 0.018;
      var sy = 1 - breath * 0.022;
      var by = -breath * 0.55;

      if (s.hop > 0.005) {
        s.hop *= 0.88;
        var h = Math.sin(s.hop * Math.PI);
        by -= h * 7.5;
        sx += h * 0.12 - (1 - h) * s.hop * 0.06;
        sy -= h * 0.09 - (1 - h) * s.hop * 0.06;
      }

      s.body.style.transform = 'translateY(' + by.toFixed(2) + 'px) scale(' + sx.toFixed(3) + ',' + sy.toFixed(3) + ')';
      s.eyes.style.transform = 'translate(' + s.ex.toFixed(2) + 'px,' + s.ey.toFixed(2) + 'px) scaleY(' + lidScale.toFixed(3) + ')';
    }
  }

  /* ------------------------------------- ACT 1: Live Bezier Weave Threads */
  var streamCtrl = (function initStreamTheater() {
    var split = $('#stream-split');
    var svg = $('#stream-svg');
    var shuttleEl = $('#stream-shuttle');
    if (!split || !svg) return null;

    var fromEls = $$('[data-from]', split);
    var toEls = $$('[data-to]', split);
    var turns = $$('.lui-turn', split);
    var rows = $$('.lui-live-row', split);
    var previewSlug = $('#stream-preview-slug');
    var previewMeta = $('#stream-preview-meta');
    var previewCmd = $('#stream-preview-cmd');
    var previewOut = $('#stream-preview-out');

    var taskDetails = [
      {
        slug: 'ios-oauth',
        meta: 'Claude · worktree/ios-oauth',
        cmd: 'Edit ios/Auth/OAuthSession.swift (+14 -3)',
        out: 'Guarding nil refreshToken on cold wake; preparing swift test…'
      },
      {
        slug: 'pr-review',
        meta: 'GPT · reviewing ios-oauth',
        cmd: 'Inspect diff ios/Auth/OAuthSession.swift:72–96',
        out: 'Checking cold-wake token expiry and keychain retry backoff…'
      },
      {
        slug: 'game-engine-survey',
        meta: 'Gemini · #game-engine',
        cmd: 'Read benchmarks/webgpu_frame_pacing.md',
        out: 'Comparing Bevy, Fyrox & pure-Sidra wgpu binary size and 120Hz latency…'
      }
    ];

    var paths = [];
    var activeThread = 0;
    var hoverLocked = false;
    var patrolT = 0.28;
    var patrolDir = 1;
    var threadColors = ['--lui-dot-active', '--lui-dot-active', '--lui-dot-loop'];

    function readColor(varName) {
      return getComputedStyle(root).getPropertyValue(varName).trim() || '#2563EB';
    }

    function layoutThreads() {
      if (window.innerWidth <= 860) {
        svg.innerHTML = '';
        paths = [];
        return;
      }
      var box = split.getBoundingClientRect();
      if (box.width < 100) return;

      svg.setAttribute('viewBox', '0 0 ' + box.width.toFixed(1) + ' ' + box.height.toFixed(1));
      var ns = 'http://www.w3.org/2000/svg';
      svg.innerHTML = '';
      paths = [];

      var gutterEl = $('.stream-gutter', split);
      var gRect = gutterEl ? gutterEl.getBoundingClientRect() : null;
      var gLeft = gRect ? (gRect.left - box.left) : (box.width * 0.56);
      var gRight = gRect ? (gRect.right - box.left) : (gLeft + 68);

      for (var i = 0; i < Math.min(fromEls.length, toEls.length); i++) {
        var r1 = fromEls[i].getBoundingClientRect();
        var r2 = toEls[i].getBoundingClientRect();
        var x1 = r1.right - box.left + 2;
        var y1 = r1.top + r1.height * 0.5 - box.top;
        var x2 = r2.left - box.left + 6;
        var y2 = r2.top + 16 - box.top;
        // Lead straight horizontally out of the task pill to the weave gutter, then curve cleanly
        // inside the gutter so threads NEVER cross over user bubbles or chat text.
        var leadX = Math.max(x1 + 10, gLeft - 2);
        var bend = Math.max(24, (gRight - leadX) * 0.52);
        var d = 'M ' + x1.toFixed(1) + ' ' + y1.toFixed(1) +
          ' L ' + leadX.toFixed(1) + ' ' + y1.toFixed(1) +
          ' C ' + (leadX + bend).toFixed(1) + ' ' + y1.toFixed(1) + ', ' +
          (x2 - bend).toFixed(1) + ' ' + y2.toFixed(1) + ', ' +
          x2.toFixed(1) + ' ' + y2.toFixed(1);

        var col = readColor(threadColors[i] || '--lui-dot-active');
        var p = document.createElementNS(ns, 'path');
        p.setAttribute('d', d);
        p.setAttribute('class', 'weave-path');
        p.setAttribute('stroke', col);
        p.style.opacity = (i === activeThread) ? '0.92' : '0.32';
        p.style.strokeWidth = (i === activeThread) ? '2.1' : '1.4';

        var dash = document.createElementNS(ns, 'path');
        dash.setAttribute('d', d);
        dash.setAttribute('class', 'weave-path-dash');
        dash.style.opacity = (i === activeThread) ? '0.76' : '0.24';

        var portA = document.createElementNS(ns, 'circle');
        portA.setAttribute('cx', x1.toFixed(1));
        portA.setAttribute('cy', y1.toFixed(1));
        portA.setAttribute('r', '2.5');
        portA.setAttribute('fill', readColor('--lui-canvas'));
        portA.setAttribute('stroke', col);
        portA.setAttribute('stroke-width', '1.6');

        var portB = document.createElementNS(ns, 'circle');
        portB.setAttribute('cx', x2.toFixed(1));
        portB.setAttribute('cy', y2.toFixed(1));
        portB.setAttribute('r', '2.5');
        portB.setAttribute('fill', readColor('--lui-canvas'));
        portB.setAttribute('stroke', col);
        portB.setAttribute('stroke-width', '1.6');

        svg.appendChild(p);
        svg.appendChild(dash);
        svg.appendChild(portA);
        svg.appendChild(portB);
        paths.push({ main: p, dash: dash });
      }
      positionShuttle(patrolT);
    }

    function setActiveThread(idx, lock) {
      activeThread = clamp(idx, 0, Math.max(0, fromEls.length - 1));
      hoverLocked = !!lock;
      turns.forEach(function (el, i) { el.classList.toggle('is-active', i === activeThread); });
      fromEls.forEach(function (el, i) { el.classList.toggle('is-active', i === activeThread); });
      rows.forEach(function (el, i) { el.classList.toggle('is-active', i === activeThread); });
      paths.forEach(function (entry, i) {
        entry.main.style.opacity = (i === activeThread) ? '0.92' : '0.3';
        entry.main.style.strokeWidth = (i === activeThread) ? '2.1' : '1.4';
        entry.dash.style.opacity = (i === activeThread) ? '0.76' : '0.22';
      });
      var info = taskDetails[activeThread];
      if (info) {
        if (previewSlug) previewSlug.textContent = info.slug;
        if (previewMeta) previewMeta.textContent = info.meta;
        if (previewCmd) previewCmd.textContent = info.cmd;
        if (previewOut) previewOut.textContent = info.out;
      }
    }

    function positionShuttle(t) {
      if (!shuttleEl || !paths[activeThread]) return;
      var p = paths[activeThread].main;
      var len = p.getTotalLength();
      if (!len) return;
      var pt = p.getPointAtLength(len * clamp(t, 0.14, 0.86));
      var ptAhead = p.getPointAtLength(len * clamp(t + 0.025, 0.14, 0.92));
      var angle = Math.atan2(ptAhead.y - pt.y, ptAhead.x - pt.x) * (180 / Math.PI);
      angle = clamp(angle, -20, 20);
      shuttleEl.style.transform =
        'translate(' + (pt.x - 19).toFixed(1) + 'px,' + (pt.y - 19).toFixed(1) + 'px) rotate(' + angle.toFixed(1) + 'deg)';
    }

    turns.forEach(function (el, i) {
      el.addEventListener('mouseenter', function () { setActiveThread(i, true); });
    });
    fromEls.forEach(function (el, i) {
      el.addEventListener('click', function () { setActiveThread(i, true); });
      el.addEventListener('focus', function () { setActiveThread(i, true); });
    });
    rows.forEach(function (el, i) {
      el.addEventListener('mouseenter', function () { setActiveThread(i, true); });
      el.addEventListener('click', function () { setActiveThread(i, true); });
      el.addEventListener('focus', function () { setActiveThread(i, true); });
    });
    split.addEventListener('mouseleave', function () { hoverLocked = false; });

    if ('ResizeObserver' in window) {
      new ResizeObserver(layoutThreads).observe(split);
    } else {
      window.addEventListener('resize', layoutThreads);
    }
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(layoutThreads);
    }
    onThemeCallbacks.push(layoutThreads);
    setActiveThread(0, false);
    setTimeout(layoutThreads, 40);

    return {
      tick: function (dt) {
        if (reduced || !paths.length || window.innerWidth <= 860) return;
        var rect = split.getBoundingClientRect();
        if (rect.bottom < 0 || rect.top > window.innerHeight) return;
        patrolT += patrolDir * dt * 0.34;
        if (patrolT >= 0.84) {
          patrolT = 0.84;
          patrolDir = -1;
        } else if (patrolT <= 0.18) {
          patrolT = 0.18;
          patrolDir = 1;
          if (!hoverLocked) {
            setActiveThread((activeThread + 1) % paths.length, false);
          }
        }
        positionShuttle(easeInOutCubic(patrolT));
      }
    };
  })();

  /* ------------------------------------ ACT 2: Autonomous Review Loop */
  var pingPongCtrl = (function initPingPong() {
    var stage = $('#pingpong-stage');
    var shuttle = $('#pp-shuttle');
    var trackWrap = shuttle ? shuttle.parentElement : null;
    var stepBtn = $('#pingpong-step');
    if (!stage || !shuttle || !trackWrap) return null;

    var topDot = $('#pp-top-dot');
    var topLabel = $('#pp-top-label');
    var cCard = $('#pp-claude');
    var cDot = $('#pp-claude-dot');
    var cDesc = $('#pp-claude-desc');
    var gCard = $('#pp-gpt');
    var gDot = $('#pp-gpt-dot');
    var gDesc = $('#pp-gpt-desc');
    var handoffLabel = $('#pp-handoff-label');

    var senderAv = $('#pp-sender-av');
    var senderName = $('#pp-sender-name');
    var senderDir = $('#pp-sender-dir');
    var senderTime = $('#pp-sender-time');
    var traceMsg = $('#pp-trace-msg');
    var diffBox = $('#pp-diff');
    var toolKind = $('#pp-tool-kind');
    var toolCmd = $('#pp-tool-cmd');
    var toolDur = $('#pp-tool-dur');
    var phaseDots = $$('[data-pp-dot]');

    var phases = [
      {
        pos: 0.84,
        topDot: 'lui-dot lui-dot-warn', topLabel: 'P1 found',
        cActive: false, cDot: 'lui-dot lui-dot-done', cDesc: 'Awaiting review feedback',
        gActive: true, gDot: 'lui-dot lui-dot-warn', gDesc: 'Flagged P1 on line 84',
        handoff: 'pr-review → ios-oauth',
        av: 'G', from: 'pr-review', dir: '↳ sent to ios-oauth', time: '14:04',
        msgHtml: '<strong>P1:</strong> <code>OAuthSession.swift:84</code> force-unwraps <code>refreshToken</code> on cold wake. Add a nil-guard and fallback to re-auth.',
        showDiff: false,
        kind: 'Inspect', cmd: 'ios/Auth/OAuthSession.swift:72–96', dur: '0.6s'
      },
      {
        pos: 0.14,
        topDot: 'lui-dot lui-dot-active is-pulse', topLabel: 'Patching…',
        cActive: true, cDot: 'lui-dot lui-dot-active is-pulse', cDesc: 'Adding nil-guard + unit test',
        gActive: false, gDot: 'lui-dot lui-dot-done', gDesc: 'Waiting for updated diff',
        handoff: 'ios-oauth patching',
        av: 'C', from: 'ios-oauth', dir: '↳ editing worktree', time: '14:05',
        msgHtml: 'Guarded nil <code>refreshToken</code> and added <code>testColdWakeNilRefresh</code> regression test.',
        showDiff: true,
        kind: 'Test', cmd: 'swift test --filter OAuthRefreshTests · 12/12 passed', dur: '1.8s'
      },
      {
        pos: 0.84,
        topDot: 'lui-dot lui-dot-active is-pulse', topLabel: 'Re-checking…',
        cActive: false, cDot: 'lui-dot lui-dot-review', cDesc: '12/12 auth tests passing',
        gActive: true, gDot: 'lui-dot lui-dot-active is-pulse', gDesc: 'Verifying nil-guard patch',
        handoff: 'ios-oauth → pr-review',
        av: 'C', from: 'ios-oauth', dir: '↳ sent to pr-review', time: '14:05',
        msgHtml: 'Patch landed with nil-guard and cold-wake regression test. Ready for re-verification.',
        showDiff: true,
        kind: 'Diff', cmd: 'git diff HEAD~1 ios/Auth/OAuthSession.swift (+6 -2)', dur: '0.9s'
      },
      {
        pos: 0.50,
        topDot: 'lui-dot lui-dot-review', topLabel: 'Approved ✓',
        cActive: false, cDot: 'lui-dot lui-dot-review', cDesc: 'Clean diff · ready to ship',
        gActive: false, gDot: 'lui-dot lui-dot-review', gDesc: 'APPROVE · zero issues',
        handoff: 'Loop settled · ready to ship',
        av: 'G', from: 'pr-review', dir: '↳ approved ios-oauth', time: '14:06',
        msgHtml: '<strong>APPROVE:</strong> Cold-wake refresh path is nil-safe and covered by unit tests. Cleared for TestFlight.',
        showDiff: false,
        kind: 'Verify', cmd: 'Review gate passed · 0 blocking findings', dur: '0.4s'
      }
    ];

    var phaseIdx = 0;
    var curPos = 0.84;
    var elapsed = 0;

    function placeShuttle(u) {
      var usableW = Math.max(60, trackWrap.clientWidth - 28);
      var padX = usableW * 0.067;
      var x = padX + (usableW - padX * 2) * clamp(u, 0, 1);
      shuttle.style.transform = 'translate(' + (x - 17).toFixed(1) + 'px, 2px)';
    }

    function applyPhase(idx) {
      phaseIdx = ((idx % phases.length) + phases.length) % phases.length;
      var p = phases[phaseIdx];
      stage.setAttribute('data-phase', String(phaseIdx));

      if (topDot) topDot.className = p.topDot;
      if (topLabel) topLabel.textContent = p.topLabel;
      if (cCard) cCard.classList.toggle('is-active', p.cActive);
      if (cDot) cDot.className = p.cDot;
      if (cDesc) cDesc.textContent = p.cDesc;
      if (gCard) gCard.classList.toggle('is-active', p.gActive);
      if (gDot) gDot.className = p.gDot;
      if (gDesc) gDesc.textContent = p.gDesc;
      if (handoffLabel) handoffLabel.textContent = p.handoff;

      if (senderAv) senderAv.textContent = p.av;
      if (senderName) senderName.textContent = p.from;
      if (senderDir) senderDir.textContent = p.dir;
      if (senderTime) senderTime.textContent = p.time;
      if (traceMsg) traceMsg.innerHTML = p.msgHtml;
      if (diffBox) diffBox.hidden = !p.showDiff;
      if (toolKind) toolKind.textContent = p.kind;
      if (toolCmd) toolCmd.textContent = p.cmd;
      if (toolDur) toolDur.textContent = p.dur;

      phaseDots.forEach(function (el, i) { el.classList.toggle('is-active', i === phaseIdx); });
    }

    if (stepBtn) {
      stepBtn.addEventListener('click', function () {
        elapsed = 0;
        applyPhase(phaseIdx + 1);
      });
    }
    phaseDots.forEach(function (btn, idx) {
      btn.addEventListener('click', function () {
        elapsed = 0;
        applyPhase(idx);
      });
    });

    if ('ResizeObserver' in window) {
      new ResizeObserver(function () { placeShuttle(curPos); }).observe(trackWrap);
    }

    applyPhase(0);
    placeShuttle(curPos);

    return {
      tick: function (dt) {
        var rect = stage.getBoundingClientRect();
        if (rect.bottom < 0 || rect.top > window.innerHeight) return;
        if (!reduced) {
          elapsed += dt;
          if (elapsed > 3.2) {
            elapsed = 0;
            applyPhase(phaseIdx + 1);
          }
        }
        var target = phases[phaseIdx].pos;
        curPos = reduced ? target : lerp(curPos, target, Math.min(1, dt * 4.8));
        placeShuttle(curPos);
      }
    };
  })();

  /* ------------------------------- ACT 3: Real Clickable Decision Card */
  var decideCtrl = (function initDecisionTheater() {
    var stage = $('#decide-stage');
    var path = $('#decide-path');
    var shuttle = $('#decide-shuttle');
    var optionBtns = $$('.lui-dc-opt', stage || document);
    var btnResetTop = $('#decision-reset');
    var btnResetInline = $('#decision-reset-inline');
    if (!stage || !path || !shuttle) return null;

    var topDot = $('#decide-top-dot');
    var topLabel = $('#decide-top-label');
    var chipDot = $('#decide-chip-dot');
    var chipState = $('#decide-chip-state');
    var footBox = $('#decision-foot');
    var resultBox = $('#decision-result');
    var userReceipt = $('#decision-user-receipt');
    var settledDot = $('#decision-settled-dot');
    var resultText = $('#decision-result-text');

    var state = 'pending';
    var animT = 0.22;
    var targetT = 0.22;
    var dashStart = 0;
    var dashing = false;

    var outcomes = {
      ship: {
        stateAttr: 'shipped',
        topDot: 'lui-dot lui-dot-review',
        topLabel: 'Build 44 live',
        chipDot: 'lui-dot lui-dot-review',
        chipState: '· Done',
        receipt: 'Ship Build 44 to TestFlight',
        settledDot: 'lui-dot lui-dot-review',
        result: 'Signed & uploaded · Build 44 live on TestFlight',
        dash: true
      },
      archive: {
        stateAttr: 'archive',
        topDot: 'lui-dot lui-dot-review',
        topLabel: 'Archive ready',
        chipDot: 'lui-dot lui-dot-review',
        chipState: '· Done',
        receipt: 'Archive signed .ipa locally',
        settledDot: 'lui-dot lui-dot-review',
        result: 'Exported signed build/Loom-44.ipa locally',
        dash: true
      },
      later: {
        stateAttr: 'later',
        topDot: 'lui-dot lui-dot-done',
        topLabel: '1 snoozed',
        chipDot: 'lui-dot lui-dot-done',
        chipState: '· Paused',
        receipt: 'Hold for later',
        settledDot: 'lui-dot lui-dot-done',
        result: 'Held in Needs You — ready whenever you say go',
        dash: false
      }
    };

    function placeShuttle(t) {
      var len = path.getTotalLength();
      if (!len) return;
      var pt = path.getPointAtLength(len * clamp(t, 0.08, 0.92));
      shuttle.style.transform = 'translate(' + (pt.x - 17).toFixed(1) + 'px,' + (pt.y - 10).toFixed(1) + 'px)';
    }

    function setPending() {
      state = 'pending';
      dashing = false;
      targetT = 0.22;
      stage.setAttribute('data-state', 'pending');

      if (topDot) topDot.className = 'lui-dot lui-dot-warn';
      if (topLabel) topLabel.textContent = '1 needs you';
      if (chipDot) chipDot.className = 'lui-dot lui-dot-warn';
      if (chipState) chipState.textContent = '· Needs input';

      optionBtns.forEach(function (btn) {
        btn.disabled = false;
        btn.classList.remove('is-chosen', 'is-dimmed');
      });
      if (footBox) footBox.hidden = false;
      if (resultBox) resultBox.hidden = true;
      if (btnResetTop) btnResetTop.hidden = true;
    }

    function selectChoice(choiceKey) {
      var cfg = outcomes[choiceKey];
      if (!cfg) return;
      state = cfg.stateAttr;
      dashing = cfg.dash && !reduced;
      dashStart = performance.now();
      targetT = cfg.dash ? 0.88 : 0.14;
      stage.setAttribute('data-state', cfg.stateAttr);

      if (topDot) topDot.className = cfg.topDot;
      if (topLabel) topLabel.textContent = cfg.topLabel;
      if (chipDot) chipDot.className = cfg.chipDot;
      if (chipState) chipState.textContent = cfg.chipState;

      optionBtns.forEach(function (btn) {
        var isMatch = btn.getAttribute('data-choice') === choiceKey;
        btn.disabled = true;
        btn.classList.toggle('is-chosen', isMatch);
        btn.classList.toggle('is-dimmed', !isMatch);
      });
      if (footBox) footBox.hidden = true;
      if (userReceipt) userReceipt.textContent = cfg.receipt;
      if (settledDot) settledDot.className = cfg.settledDot;
      if (resultText) resultText.textContent = cfg.result;
      if (resultBox) resultBox.hidden = false;
      if (btnResetTop) btnResetTop.hidden = false;
    }

    optionBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        selectChoice(btn.getAttribute('data-choice'));
      });
    });
    if (btnResetTop) btnResetTop.addEventListener('click', setPending);
    if (btnResetInline) btnResetInline.addEventListener('click', setPending);

    setPending();
    placeShuttle(animT);

    return {
      tick: function (dt, now) {
        if (dashing) {
          var u = clamp((now - dashStart) / 600, 0, 1);
          animT = lerp(0.22, 0.88, easeOutBack(u));
          if (u >= 1) dashing = false;
        } else {
          var hoverBob = (state === 'pending' && !reduced) ? Math.sin(now * 0.003) * 0.055 : 0;
          animT = reduced ? targetT : lerp(animT, targetT + hoverBob, Math.min(1, dt * 6));
        }
        placeShuttle(animT);
      }
    };
  })();

  /* ------------------------------------ ACT 4: Cross-Week Memory Recall */
  var recallCtrl = (function initRecallTheater() {
    var stage = $('#recall-stage');
    var path = $('#recall-path');
    var shuttle = $('#recall-shuttle');
    var badge = $('#recall-badge');
    var triggerBtn = $('#recall-trigger');
    if (!stage || !path || !shuttle) return null;

    var topDot = $('#recall-top-dot');
    var topLabel = $('#recall-top-label');
    var oldDot = $('#recall-old-dot');
    var oldState = $('#recall-old-state');
    var replyEl = $('#recall-reply');
    var taskDot = $('#recall-task-dot');
    var taskPill = $('#recall-pill');
    var taskStep = $('#recall-task-step');

    var phase = 2; // 0: searching (?), 1: located #184 (!), 2: resumed (✓)
    var curT = 0.88;
    var elapsed = 0;

    function applyPhase(p) {
      phase = p % 3;
      stage.setAttribute('data-phase', String(phase));
      if (phase === 0) {
        if (badge) badge.textContent = '?';
        if (topDot) topDot.className = 'lui-dot lui-dot-warn is-pulse';
        if (topLabel) topLabel.textContent = 'Searching Main…';
        if (oldDot) oldDot.className = 'lui-dot lui-dot-done';
        if (oldState) oldState.textContent = '· Paused Dec 19';
        if (replyEl) replyEl.innerHTML = 'Searching <code>Main</code> timeline &amp; Topic summaries for last week&rsquo;s idea…';
        if (taskDot) taskDot.className = 'lui-dot lui-dot-done';
        if (taskPill) taskPill.textContent = 'Paused';
        if (taskStep) taskStep.textContent = 'Last updated Dec 19 · 21:14';
      } else if (phase === 1) {
        if (badge) badge.textContent = '!';
        if (topDot) topDot.className = 'lui-dot lui-dot-active is-pulse';
        if (topLabel) topLabel.textContent = 'Matched #184 · Dec 19';
        if (oldDot) oldDot.className = 'lui-dot lui-dot-active';
        if (oldState) oldState.textContent = '· Located';
        if (replyEl) replyEl.innerHTML = 'Located <span class="lui-msg-chip">#184 · Dec 19</span> in Voice Notes &mdash; loading saved Whisper notes…';
        if (taskDot) taskDot.className = 'lui-dot lui-dot-active';
        if (taskPill) taskPill.textContent = 'Waking…';
        if (taskStep) taskStep.textContent = 'Restoring Dec 19 PCM chunking context';
      } else {
        if (badge) badge.textContent = '✓';
        if (topDot) topDot.className = 'lui-dot lui-dot-review';
        if (topLabel) topLabel.textContent = 'Anchored #184 · Live';
        if (oldDot) oldDot.className = 'lui-dot lui-dot-active is-pulse';
        if (oldState) oldState.textContent = '· Resumed';
        if (replyEl) replyEl.innerHTML = 'Located <span class="lui-msg-chip">#184 · Dec 19</span> and resumed <span class="lui-inline-chip"><i class="lui-dot lui-dot-active is-pulse" aria-hidden="true"></i><span>voice-notes</span></span> with full chunking context.';
        if (taskDot) taskDot.className = 'lui-dot lui-dot-active is-pulse';
        if (taskPill) taskPill.textContent = 'Running';
        if (taskStep) taskStep.textContent = 'Resuming Whisper digest from Dec 19';
      }
    }

    function placeShuttle(t) {
      var svgEl = path.ownerSVGElement;
      if (!svgEl) return;
      var h = svgEl.getBoundingClientRect().height || 260;
      var w = svgEl.getBoundingClientRect().width || 56;
      var y = lerp(h * 0.91, h * 0.12, clamp(t, 0, 1));
      var x = w * 0.5;
      shuttle.style.transform = 'translate(' + (x - 17).toFixed(1) + 'px,' + (y - 10).toFixed(1) + 'px)';
    }

    if (triggerBtn) {
      triggerBtn.addEventListener('click', function () {
        elapsed = 0;
        curT = 0.08;
        applyPhase(0);
      });
    }

    if ('ResizeObserver' in window && path.ownerSVGElement) {
      new ResizeObserver(function () { placeShuttle(curT); }).observe(path.ownerSVGElement);
    }

    applyPhase(2);
    curT = 0.88;
    placeShuttle(curT);

    return {
      tick: function (dt) {
        var rect = stage.getBoundingClientRect();
        if (rect.bottom < 0 || rect.top > window.innerHeight) return;
        if (!reduced) {
          elapsed += dt;
          if (phase === 0 && elapsed > 1.8) { elapsed = 0; applyPhase(1); }
          else if (phase === 1 && elapsed > 1.5) { elapsed = 0; applyPhase(2); }
          else if (phase === 2 && elapsed > 3.8) { elapsed = 0; applyPhase(0); }
        }
        var target = phase === 0 ? 0.22 : phase === 1 ? 0.72 : 0.88;
        curT = reduced ? 0.88 : lerp(curT, target, Math.min(1, dt * 3.8));
        placeShuttle(curT);
      }
    };
  })();

  /* ------------------------------- ACT 5: Mac <-> iPhone Sync Selection */
  (function initSyncTheater() {
    var stage = $('#sync-stage');
    var bridge = $('#sync-bridge');
    if (!stage) return;
    var syncRows = $$('[data-sync-id]', stage);
    var pulseTimer = 0;

    function selectSync(id) {
      syncRows.forEach(function (el) {
        el.classList.toggle('is-active', el.getAttribute('data-sync-id') === id);
      });
      if (bridge && !reduced) {
        bridge.classList.add('is-pulse');
        clearTimeout(pulseTimer);
        pulseTimer = setTimeout(function () { bridge.classList.remove('is-pulse'); }, 320);
      }
    }

    syncRows.forEach(function (el) {
      var id = el.getAttribute('data-sync-id');
      el.addEventListener('click', function () { selectSync(id); });
      el.addEventListener('mouseenter', function () { selectSync(id); });
    });
  })();

  /* --------------------------------------------------- Main Animation Loop */
  var lastTime = performance.now();
  function frame(now) {
    if (!document.hidden) {
      var dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
      updateShuttles(now);
      if (streamCtrl) streamCtrl.tick(dt);
      if (pingPongCtrl) pingPongCtrl.tick(dt);
      if (decideCtrl) decideCtrl.tick(dt, now);
      if (recallCtrl) recallCtrl.tick(dt);
    }
    lastTime = now;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
