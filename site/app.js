(function () {
  'use strict';

  var STORAGE_KEY = 'loom.site.theme';
  var root = document.documentElement;

  /* ------------------------------------------------------------------------
     Theme toggle (Light default unless user saved dark or prefers dark)
     ------------------------------------------------------------------------ */
  function getTheme() {
    return root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  }

  function applyTheme(next, persist) {
    root.setAttribute('data-theme', next);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', next === 'dark' ? '#0D0E11' : '#FAFAFB');
    var btn = document.getElementById('theme-toggle');
    if (btn) {
      btn.setAttribute('aria-label', next === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
      btn.setAttribute('title', next === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
    }
    if (persist) {
      try { localStorage.setItem(STORAGE_KEY, next); } catch (_) {}
    }
    if (!surfaceThemeLocked) {
      setSurfaceAppearance(next, false);
    }
  }

  var surfaceThemeLocked = false;
  var activeSurface = 'router';
  var activeAppearance = getTheme();

  var themeBtn = document.getElementById('theme-toggle');
  if (themeBtn) {
    themeBtn.addEventListener('click', function () {
      applyTheme(getTheme() === 'dark' ? 'light' : 'dark', true);
    });
  }

  /* ------------------------------------------------------------------------
     01 / Interactive Warp & Weft Thread Schematic
     ------------------------------------------------------------------------ */
  var MODES = {
    parallel: {
      tag: 'PARALLEL WORKERS',
      text: 'Main Thread stays interruptible while isolated CLI workers execute in parallel Git worktrees.',
      metric: '2 ACTIVE BRANCHES · 0 BLOCKED TURNS'
    },
    wake: {
      tag: 'PROACTIVE WAKE',
      text: 'Workers surface crisp decision cards on Needs Input and wake the Main Thread the moment work completes.',
      metric: 'NEEDS_INPUT → HUMAN CALL → DONE'
    },
    topic: {
      tag: 'TOPIC THREADING',
      text: 'Related turns and spawned tasks weave into lightweight Topic views without splitting your timeline into silos.',
      metric: '1 CONTINUOUS STREAM · N TOPICS'
    },
    guard: {
      tag: 'ZERO-TOKEN GUARD',
      text: 'Scheduled shell guards run locally at 0 tokens and wake the agent only when output digests change.',
      metric: '*/15 * * * * · 0 TOKENS WHEN UNCHANGED'
    }
  };

  var schematic = document.getElementById('thread-schematic');
  var modeTabs = document.querySelectorAll('[data-mode-btn]');
  var readoutTag = document.getElementById('readout-tag');
  var readoutText = document.getElementById('readout-text');
  var readoutMetric = document.getElementById('readout-metric');

  function setMode(mode) {
    if (!schematic || !MODES[mode]) return;
    schematic.setAttribute('data-mode', mode);
    modeTabs.forEach(function (btn) {
      btn.setAttribute('aria-pressed', btn.getAttribute('data-mode-btn') === mode ? 'true' : 'false');
    });
    if (readoutTag) readoutTag.textContent = MODES[mode].tag;
    if (readoutText) readoutText.textContent = MODES[mode].text;
    if (readoutMetric) readoutMetric.textContent = MODES[mode].metric;
  }

  modeTabs.forEach(function (btn) {
    btn.addEventListener('click', function () {
      setMode(btn.getAttribute('data-mode-btn'));
    });
  });

  /* ------------------------------------------------------------------------
     02 / Real Product Surfaces Switcher
     ------------------------------------------------------------------------ */
  var SURFACE_META = {
    router: {
      route: 'loom serve · 127.0.0.1:7420 · Main Space',
      spec: '1280 × 800 @2x · REAL WEBUI'
    },
    task: {
      route: 'loom serve · Task bench-wal-append · loom/bench-wal-append',
      spec: '1280 × 800 @2x · ISOLATED WORKER'
    },
    mobile: {
      route: 'loom · Responsive Mobile & iOS Surface · Main Space',
      spec: '390 × 844 @2x · LIGHT & DARK'
    }
  };

  var surfaceTabs = document.querySelectorAll('[data-surface-btn]');
  var appearanceBtns = document.querySelectorAll('[data-appearance-btn]');
  var surfacePanels = document.querySelectorAll('[data-surface-panel]');
  var surfaceRoute = document.getElementById('surface-route');
  var surfaceSpec = document.getElementById('surface-spec');
  var appearanceWrap = document.getElementById('surface-appearance-wrap');

  function renderSurface() {
    var key = activeSurface === 'mobile' ? 'mobile' : activeSurface + '-' + activeAppearance;
    surfacePanels.forEach(function (panel) {
      panel.classList.toggle('is-active', panel.getAttribute('data-surface-panel') === key);
    });
    surfaceTabs.forEach(function (btn) {
      btn.setAttribute('aria-pressed', btn.getAttribute('data-surface-btn') === activeSurface ? 'true' : 'false');
    });
    appearanceBtns.forEach(function (btn) {
      btn.setAttribute('aria-pressed', btn.getAttribute('data-appearance-btn') === activeAppearance ? 'true' : 'false');
    });
    if (appearanceWrap) {
      appearanceWrap.style.visibility = activeSurface === 'mobile' ? 'hidden' : 'visible';
    }
    var meta = SURFACE_META[activeSurface];
    if (meta) {
      if (surfaceRoute) surfaceRoute.textContent = meta.route;
      if (surfaceSpec) surfaceSpec.textContent = meta.spec;
    }
  }

  function setSurfaceAppearance(next, lock) {
    activeAppearance = next === 'dark' ? 'dark' : 'light';
    if (lock) surfaceThemeLocked = true;
    renderSurface();
  }

  surfaceTabs.forEach(function (btn) {
    btn.addEventListener('click', function () {
      activeSurface = btn.getAttribute('data-surface-btn') || 'router';
      renderSurface();
    });
  });

  appearanceBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      setSurfaceAppearance(btn.getAttribute('data-appearance-btn'), true);
    });
  });

  renderSurface();

  /* ------------------------------------------------------------------------
     05 / Quick Start Tabs & Copy Button
     ------------------------------------------------------------------------ */
  var qsTabs = document.querySelectorAll('[data-qs-btn]');
  var qsPanels = document.querySelectorAll('[data-qs-panel]');
  var copyBtn = document.getElementById('qs-copy');

  qsTabs.forEach(function (btn) {
    btn.addEventListener('click', function () {
      var id = btn.getAttribute('data-qs-btn');
      qsTabs.forEach(function (b) {
        b.setAttribute('aria-pressed', b.getAttribute('data-qs-btn') === id ? 'true' : 'false');
      });
      qsPanels.forEach(function (p) {
        p.classList.toggle('is-active', p.getAttribute('data-qs-panel') === id);
      });
    });
  });

  if (copyBtn) {
    copyBtn.addEventListener('click', function () {
      var activePre = document.querySelector('.qs-pre.is-active');
      if (!activePre) return;
      var text = activePre.getAttribute('data-copy') || activePre.textContent || '';
      var finish = function () {
        copyBtn.textContent = 'Copied';
        setTimeout(function () { copyBtn.textContent = 'Copy'; }, 1600);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(finish).catch(finish);
      } else {
        finish();
      }
    });
  }
})();
