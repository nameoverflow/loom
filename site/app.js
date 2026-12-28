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
    var stage = $('#stream-stage');
    var svg = $('#stream-svg');
    var shuttleEl = $('#stream-shuttle');
    if (!stage || !svg) return null;

    var fromEls = $$('[data-from]', stage);
    var toEls = $$('[data-to]', stage);
    var pairs = $$('.chat-pair', stage);
    var cards = $$('.task-card', stage);
    var paths = [];
    var activeThread = 0;
    var hoverLocked = false;
    var patrolT = 0.25;
    var patrolDir = 1;
    var threadColors = ['--blue', '--blue', '--indigo'];

    function readColor(varName) {
      return getComputedStyle(root).getPropertyValue(varName).trim() || '#2563EB';
    }

    function layoutThreads() {
      if (window.innerWidth <= 860) {
        svg.innerHTML = '';
        paths = [];
        return;
      }
      var box = stage.getBoundingClientRect();
      if (box.width < 100) return;

      svg.setAttribute('viewBox', '0 0 ' + box.width.toFixed(1) + ' ' + box.height.toFixed(1));
      var ns = 'http://www.w3.org/2000/svg';
      svg.innerHTML = '';
      paths = [];

      for (var i = 0; i < Math.min(fromEls.length, toEls.length); i++) {
        var r1 = fromEls[i].getBoundingClientRect();
        var r2 = toEls[i].getBoundingClientRect();
        var x1 = r1.right - box.left;
        var y1 = r1.top + r1.height * 0.5 - box.top;
        var x2 = r2.left - box.left;
        var y2 = r2.top + r2.height * 0.5 - box.top;
        var dx = Math.max(42, (x2 - x1) * 0.48);
        var d = 'M ' + x1.toFixed(1) + ' ' + y1.toFixed(1) +
          ' C ' + (x1 + dx).toFixed(1) + ' ' + y1.toFixed(1) + ', ' +
          (x2 - dx).toFixed(1) + ' ' + y2.toFixed(1) + ', ' +
          x2.toFixed(1) + ' ' + y2.toFixed(1);

        var col = readColor(threadColors[i] || '--blue');
        var p = document.createElementNS(ns, 'path');
        p.setAttribute('d', d);
        p.setAttribute('class', 'weave-path');
        p.setAttribute('stroke', col);
        p.style.opacity = (i === activeThread) ? '1' : '0.68';
        p.style.strokeWidth = (i === activeThread) ? '3' : '2.3';

        var dash = document.createElementNS(ns, 'path');
        dash.setAttribute('d', d);
        dash.setAttribute('class', 'weave-path-dash');

        svg.appendChild(p);
        svg.appendChild(dash);
        paths.push(p);
      }
      positionShuttle(patrolT);
    }

    function setActiveThread(idx, lock) {
      activeThread = clamp(idx, 0, Math.max(0, fromEls.length - 1));
      hoverLocked = !!lock;
      pairs.forEach(function (el, i) { el.classList.toggle('is-active', i === activeThread); });
      cards.forEach(function (el, i) { el.classList.toggle('is-active', i === activeThread); });
      paths.forEach(function (p, i) {
        p.style.opacity = (i === activeThread) ? '1' : '0.52';
        p.style.strokeWidth = (i === activeThread) ? '3.2' : '2.2';
      });
    }

    function positionShuttle(t) {
      if (!shuttleEl || !paths[activeThread]) return;
      var p = paths[activeThread];
      var len = p.getTotalLength();
      if (!len) return;
      var pt = p.getPointAtLength(len * clamp(t, 0.08, 0.92));
      var ptAhead = p.getPointAtLength(len * clamp(t + 0.02, 0.08, 0.96));
      var angle = Math.atan2(ptAhead.y - pt.y, ptAhead.x - pt.x) * (180 / Math.PI);
      angle = clamp(angle, -24, 24);
      shuttleEl.style.transform =
        'translate(' + (pt.x - 22).toFixed(1) + 'px,' + (pt.y - 24).toFixed(1) + 'px) rotate(' + angle.toFixed(1) + 'deg)';
    }

    pairs.forEach(function (el, i) {
      el.addEventListener('mouseenter', function () { setActiveThread(i, true); });
      el.addEventListener('click', function () { setActiveThread(i, true); });
    });
    cards.forEach(function (el, i) {
      el.addEventListener('mouseenter', function () { setActiveThread(i, true); });
      el.addEventListener('click', function () { setActiveThread(i, true); });
    });
    stage.addEventListener('mouseleave', function () { hoverLocked = false; });

    if ('ResizeObserver' in window) {
      new ResizeObserver(layoutThreads).observe(stage);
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
        var rect = stage.getBoundingClientRect();
        if (rect.bottom < 0 || rect.top > window.innerHeight) return;
        patrolT += patrolDir * dt * 0.34;
        if (patrolT >= 0.88) {
          patrolT = 0.88;
          patrolDir = -1;
        } else if (patrolT <= 0.14) {
          patrolT = 0.14;
          patrolDir = 1;
          if (!hoverLocked) {
            setActiveThread((activeThread + 1) % paths.length, false);
          }
        }
        positionShuttle(easeInOutCubic(patrolT));
      }
    };
  })();

  /* ------------------------------------ ACT 2: Autonomous Ping-Pong Loop */
  var pingPongCtrl = (function initPingPong() {
    var stage = $('#pingpong-stage');
    var path = $('#pp-path');
    var shuttle = $('#pp-shuttle');
    var stepBtn = $('#pingpong-step');
    if (!stage || !path || !shuttle) return null;

    var cCard = $('#pp-claude');
    var cRing = $('#pp-claude-ring');
    var cPill = $('#pp-claude-pill');
    var cDesc = $('#pp-claude-desc');
    var cBar = $('#pp-claude-bar');

    var gCard = $('#pp-gpt');
    var gRing = $('#pp-gpt-ring');
    var gPill = $('#pp-gpt-pill');
    var gDesc = $('#pp-gpt-desc');
    var gBar = $('#pp-gpt-bar');
    var phaseDots = $$('[data-pp-dot]');

    var phases = [
      {
        tTarget: 0.18,
        cTone: 'tone-blue', cRing: 'ring-blue', cPill: 'pill-blue', cText: 'weaving', cDesc: 'Patching OAuth callback', cBar: 'bar-blue', cW: '68%',
        gTone: 'tone-amber', gRing: 'ring-amber', gPill: 'pill-amber', gText: '1 issue', gDesc: 'Null check in OAuth refresh', gBar: 'bar-amber', gW: '64%'
      },
      {
        tTarget: 0.86,
        cTone: 'tone-blue', cRing: 'ring-blue', cPill: 'pill-blue', cText: 'Fixing…', cDesc: 'Adding nil-guard on refresh token', cBar: 'bar-blue', cW: '86%',
        gTone: 'tone-blue', gRing: 'ring-blue', gPill: 'pill-muted', gText: 'waiting', gDesc: 'Awaiting Claude patch', gBar: 'bar-blue', gW: '64%'
      },
      {
        tTarget: 0.22,
        cTone: 'tone-blue', cRing: 'ring-blue', cPill: 'pill-blue', cText: 'patched', cDesc: 'Unit & edge tests passing', cBar: 'bar-blue', cW: '96%',
        gTone: 'tone-blue', gRing: 'ring-blue', gPill: 'pill-blue', gText: 'Re-checking', gDesc: 'Verifying OAuth nil-guard diff', gBar: 'bar-blue', gW: '88%'
      },
      {
        tTarget: 0.52,
        cTone: 'tone-green', cRing: 'ring-green', cPill: 'pill-green', cText: 'Ready ✓', cDesc: 'Clean diff · ready to ship', cBar: 'bar-green', cW: '100%',
        gTone: 'tone-green', gRing: 'ring-green', gPill: 'pill-green', gText: 'Approved ✓', gDesc: 'LGTM · zero issues', gBar: 'bar-green', gW: '100%'
      }
    ];

    var phaseIdx = 0;
    var curT = 0.18;
    var elapsed = 0;

    function applyPhase(idx) {
      phaseIdx = idx % phases.length;
      var p = phases[phaseIdx];
      stage.setAttribute('data-phase', String(phaseIdx));

      cCard.className = 'task-card ' + p.cTone;
      cRing.className = 'status-ring ' + p.cRing;
      cPill.className = 'state-pill ' + p.cPill;
      cPill.textContent = p.cText;
      cDesc.textContent = p.cDesc;
      cBar.className = 'stitch-bar ' + p.cBar;
      cBar.firstElementChild.style.width = p.cW;

      gCard.className = 'task-card ' + p.gTone;
      gRing.className = 'status-ring ' + p.gRing;
      gPill.className = 'state-pill ' + p.gPill;
      gPill.textContent = p.gText;
      gDesc.textContent = p.gDesc;
      gBar.className = 'stitch-bar ' + p.gBar;
      gBar.firstElementChild.style.width = p.gW;

      phaseDots.forEach(function (el, i) { el.classList.toggle('is-active', i === phaseIdx); });
    }

    function placeShuttle(t) {
      var len = path.getTotalLength();
      if (!len) return;
      var pt = path.getPointAtLength(len * clamp(t, 0.06, 0.94));
      shuttle.style.transform = 'translate(' + (pt.x - 19).toFixed(1) + 'px,' + (pt.y - 12).toFixed(1) + 'px)';
    }

    if (stepBtn) {
      stepBtn.addEventListener('click', function () {
        elapsed = 0;
        applyPhase(phaseIdx + 1);
      });
    }

    applyPhase(0);
    placeShuttle(curT);

    return {
      tick: function (dt) {
        var rect = stage.getBoundingClientRect();
        if (rect.bottom < 0 || rect.top > window.innerHeight) return;
        if (!reduced) {
          elapsed += dt;
          if (elapsed > 2.6) {
            elapsed = 0;
            applyPhase(phaseIdx + 1);
          }
        }
        var target = phases[phaseIdx].tTarget;
        curT = reduced ? target : lerp(curT, target, Math.min(1, dt * 4.5));
        placeShuttle(curT);
      }
    };
  })();

  /* ------------------------------- ACT 3: Real Clickable Decision Card */
  var decideCtrl = (function initDecisionTheater() {
    var stage = $('#decide-stage');
    var path = $('#decide-path');
    var shuttle = $('#decide-shuttle');
    var btnShip = $('#btn-ship');
    var btnLater = $('#btn-later');
    var btnResetTop = $('#decision-reset');
    var btnResetInline = $('#decision-reset-inline');
    if (!stage || !path || !shuttle) return null;

    var taskCard = $('#decide-task');
    var taskRing = $('#decide-task-ring');
    var taskPill = $('#decide-task-pill');
    var taskDesc = $('#decide-task-desc');
    var taskBar = $('#decide-task-bar');

    var badge = $('#decision-badge');
    var actions = $('#decision-actions');
    var resultBox = $('#decision-result');
    var resultText = $('#decision-result-text');

    var state = 'pending';
    var animT = 0.22;
    var targetT = 0.22;
    var dashStart = 0;
    var dashing = false;

    function placeShuttle(t) {
      var len = path.getTotalLength();
      if (!len) return;
      var pt = path.getPointAtLength(len * clamp(t, 0.08, 0.92));
      shuttle.style.transform = 'translate(' + (pt.x - 20).toFixed(1) + 'px,' + (pt.y - 12).toFixed(1) + 'px)';
    }

    function setPending() {
      state = 'pending';
      dashing = false;
      targetT = 0.22;
      stage.setAttribute('data-state', 'pending');

      taskCard.className = 'task-card tone-amber';
      taskRing.className = 'status-ring ring-amber';
      taskPill.className = 'state-pill pill-amber';
      taskPill.textContent = 'Needs you';
      taskDesc.textContent = 'Ready for TestFlight build';
      taskBar.className = 'stitch-bar bar-amber';
      taskBar.firstElementChild.style.width = '92%';

      badge.className = 'state-pill pill-amber';
      badge.textContent = 'Needs you';
      actions.hidden = false;
      resultBox.hidden = true;
      if (btnResetTop) btnResetTop.hidden = true;
    }

    function setShipped() {
      state = 'shipped';
      dashing = !reduced;
      dashStart = performance.now();
      targetT = 0.88;
      stage.setAttribute('data-state', 'shipped');

      taskCard.className = 'task-card tone-green';
      taskRing.className = 'status-ring ring-green';
      taskPill.className = 'state-pill pill-green';
      taskPill.textContent = 'TestFlight ✓';
      taskDesc.textContent = 'Build 44 live on TestFlight';
      taskBar.className = 'stitch-bar bar-green';
      taskBar.firstElementChild.style.width = '100%';

      badge.className = 'state-pill pill-green';
      badge.textContent = 'Shipped ✓';
      actions.hidden = true;
      resultBox.hidden = false;
      resultText.textContent = '✓ Shipped · Build 44 live on TestFlight';
      if (btnResetTop) btnResetTop.hidden = false;
    }

    function setLater() {
      state = 'later';
      dashing = false;
      targetT = 0.14;
      stage.setAttribute('data-state', 'later');

      taskCard.className = 'task-card';
      taskRing.className = 'status-ring ring-blue';
      taskPill.className = 'state-pill pill-muted';
      taskPill.textContent = 'Snoozed';
      taskDesc.textContent = 'Held in Inbox until you say go';
      taskBar.className = 'stitch-bar bar-blue';
      taskBar.firstElementChild.style.width = '92%';

      badge.className = 'state-pill pill-muted';
      badge.textContent = 'Snoozed';
      actions.hidden = true;
      resultBox.hidden = false;
      resultText.textContent = 'Held in Inbox — ready whenever you are';
      if (btnResetTop) btnResetTop.hidden = false;
    }

    if (btnShip) btnShip.addEventListener('click', setShipped);
    if (btnLater) btnLater.addEventListener('click', setLater);
    if (btnResetTop) btnResetTop.addEventListener('click', setPending);
    if (btnResetInline) btnResetInline.addEventListener('click', setPending);

    setPending();
    placeShuttle(animT);

    return {
      tick: function (dt, now) {
        if (dashing) {
          var u = clamp((now - dashStart) / 620, 0, 1);
          animT = lerp(0.22, 0.88, easeOutBack(u));
          if (u >= 1) dashing = false;
        } else {
          var hoverBob = (state === 'pending' && !reduced) ? Math.sin(now * 0.003) * 0.06 : 0;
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

    var phase = 0; // 0: searching (?), 1: spotted (!), 2: hooked & live
    var curT = 0.14;
    var elapsed = 0;

    function applyPhase(p) {
      phase = p % 3;
      stage.setAttribute('data-phase', String(phase));
      if (badge) {
        badge.textContent = phase === 0 ? '?' : '!';
      }
    }

    function placeShuttle(t) {
      var len = path.getTotalLength();
      if (!len) return;
      var pt = path.getPointAtLength(len * clamp(t, 0.08, 0.92));
      shuttle.style.transform = 'translate(' + (pt.x - 20).toFixed(1) + 'px,' + (pt.y - 12).toFixed(1) + 'px)';
    }

    if (triggerBtn) {
      triggerBtn.addEventListener('click', function () {
        elapsed = 0;
        curT = 0.10;
        applyPhase(0);
      });
    }

    applyPhase(2);
    curT = 0.82;
    placeShuttle(curT);

    return {
      tick: function (dt) {
        var rect = stage.getBoundingClientRect();
        if (rect.bottom < 0 || rect.top > window.innerHeight) return;
        if (!reduced) {
          elapsed += dt;
          if (phase === 0 && elapsed > 1.7) { elapsed = 0; applyPhase(1); }
          else if (phase === 1 && elapsed > 1.2) { elapsed = 0; applyPhase(2); }
          else if (phase === 2 && elapsed > 3.2) { elapsed = 0; applyPhase(0); }
        }
        var target = phase === 0 ? 0.26 : phase === 1 ? 0.72 : 0.86;
        curT = reduced ? 0.82 : lerp(curT, target, Math.min(1, dt * 3.8));
        placeShuttle(curT);
      }
    };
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
