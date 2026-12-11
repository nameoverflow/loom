/* ==========================================================================
   Loom Homepage — Concept A Interactive Runtime
   Zero dependencies, deterministic SVG & DOM rendering, zero gradients/shadows
   ========================================================================== */
(function () {
  'use strict';

  var prefersReducedMotion =
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ------------------------------------------------------------------------
     1. Theme Toggle (Dark-First, Persisted, Syncs Product Screenshots)
     ------------------------------------------------------------------------ */
  var rootEl = document.documentElement;
  var themeToggleBtn = document.getElementById('theme-toggle');
  var themeLabel = document.getElementById('theme-label');
  var themeMetaTag = document.querySelector('meta[name="theme-color"]');
  var shotThemeManual = false;

  function applyShotTheme(theme) {
    var imgs = document.querySelectorAll('#surface-frame img[data-dark][data-light]');
    imgs.forEach(function (img) {
      var target = theme === 'light' ? img.getAttribute('data-light') : img.getAttribute('data-dark');
      if (target && img.getAttribute('src') !== target) {
        img.setAttribute('src', target);
      }
    });
    document.querySelectorAll('.st-btn').forEach(function (btn) {
      var active = btn.getAttribute('data-shot-theme') === theme;
      btn.classList.toggle('is-active', active);
    });
  }

  function applyTheme(theme, persist) {
    var resolved = theme === 'light' ? 'light' : 'dark';
    rootEl.setAttribute('data-theme', resolved);
    if (themeLabel) themeLabel.textContent = resolved === 'light' ? 'Light' : 'Dark';
    if (themeToggleBtn) themeToggleBtn.setAttribute('aria-pressed', resolved === 'light' ? 'true' : 'false');
    if (themeMetaTag) themeMetaTag.setAttribute('content', resolved === 'light' ? '#F7F8FA' : '#090A0C');
    if (!shotThemeManual) applyShotTheme(resolved);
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
     2. Interactive "Living Loom" Dispatch Stage (4 Synchronized Scenarios)
     ------------------------------------------------------------------------ */
  var svgHost = document.getElementById('living-svg-host');
  var streamHost = document.getElementById('living-stream-host');
  var consoleSeqEl = document.getElementById('console-seq');
  var graphCaptionEl = document.getElementById('graph-caption');
  var streamCaptionEl = document.getElementById('stream-caption');
  var autoBtn = document.getElementById('console-auto');
  var autoDot = document.getElementById('auto-dot');
  var autoLabel = document.getElementById('auto-label');

  var SCENARIO_ORDER = ['parallel', 'decision', 'guard', 'surface'];
  var state = {
    scenario: 'parallel',
    decisionChoice: null, // null | 'default' | 'flag'
    autoCycle: !prefersReducedMotion,
    timerId: null
  };

  function esc(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function svgBaseHeader() {
    return (
      '<svg viewBox="0 0 640 342" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Loom warp and weft execution graph">' +
      /* Subtle vertical architectural reference grid (1px solid, zero gradient) */
      '<line x1="72" y1="18" x2="72" y2="328" stroke="var(--spine)" stroke-width="1.5"/>' +
      '<text x="72" y="11" text-anchor="middle" fill="var(--ink-3)" font-family="JetBrains Mono, monospace" font-size="9.5" letter-spacing="0.06em">MAIN SPINE</text>'
    );
  }

  function svgSpineTick(y, seq, colorVar) {
    var col = colorVar || 'var(--ink)';
    return (
      '<text x="58" y="' + (y + 3.5) + '" text-anchor="end" fill="var(--ink-3)" font-family="JetBrains Mono, monospace" font-size="10.5">' + esc(seq) + '</text>' +
      '<rect x="68.5" y="' + (y - 3.5) + '" width="7" height="7" fill="' + col + '"/>'
    );
  }

  function svgNodeBox(x, y, w, h, title, sub, statusColor, statusLabel, fillVar) {
    var bg = fillVar || 'var(--bg)';
    return (
      '<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" fill="' + bg + '" stroke="' + statusColor + '" stroke-width="1"/>' +
      '<rect x="' + (x + 10) + '" y="' + (y + 12) + '" width="6" height="6" fill="' + statusColor + '"/>' +
      '<text x="' + (x + 23) + '" y="' + (y + 18.5) + '" fill="var(--ink)" font-family="JetBrains Mono, monospace" font-size="11.5" font-weight="500">' + esc(title) + '</text>' +
      '<text x="' + (x + w - 10) + '" y="' + (y + 18.5) + '" text-anchor="end" fill="' + statusColor + '" font-family="JetBrains Mono, monospace" font-size="10">' + esc(statusLabel) + '</text>' +
      '<text x="' + (x + 10) + '" y="' + (y + 38) + '" fill="var(--ink-2)" font-family="Inter, sans-serif" font-size="11.5">' + esc(sub) + '</text>'
    );
  }

  function renderParallelSvg() {
    var out = svgBaseHeader();
    /* Main Spine ticks */
    out += svgSpineTick(44, '#041', 'var(--ink)');
    out += svgSpineTick(196, '#042', 'var(--sig-run)');
    out += svgSpineTick(264, '#044', 'var(--sig-done)');
    out += svgSpineTick(312, '#045', 'var(--sig-done)');

    /* Fork #041 -> Worker 1 (cli:claude) */
    out += '<polyline points="76,44 150,44 150,58 178,58" fill="none" stroke="var(--sig-run)" stroke-width="1"/>';
    out += svgNodeBox(178, 32, 322, 52, 'cli:claude · fix-quic-retry', 'worktree: loom/fix-quic-retry · 14/14 tests', 'var(--sig-done)', 'DONE', 'var(--bg-elev)');
    /* Merge Worker 1 -> #044 */
    out += '<polyline points="500,58 548,58 548,264 76,264" fill="none" stroke="var(--sig-done)" stroke-width="1"/>';
    out += '<polygon points="78,264 85,260 85,268" fill="var(--sig-done)"/>';

    /* Fork #041 -> Worker 2 (cli:codex) */
    out += '<polyline points="150,44 150,126 178,126" fill="none" stroke="var(--sig-run)" stroke-width="1"/>';
    out += svgNodeBox(178, 100, 322, 52, 'cli:codex · bench-wal-append', 'worktree: loom/bench-wal-append · NVMe sweep', 'var(--sig-run)', 'RUNNING', 'var(--bg-elev)');
    /* Merge Worker 2 -> #045 */
    out += '<polyline points="500,126 582,126 582,312 76,312" fill="none" stroke="var(--sig-done)" stroke-width="1"/>';
    out += '<polygon points="78,312 85,308 85,316" fill="var(--sig-done)"/>';

    /* Main Spine stays immediately responsive at #042 (cleanly below Worker 2) */
    out += '<line x1="76" y1="196" x2="112" y2="196" stroke="var(--sig-run)" stroke-width="1"/>';
    out += '<rect x="112" y="180" width="318" height="32" fill="var(--sig-run-tint)" stroke="var(--sig-run)" stroke-width="1"/>';
    out += '<text x="124" y="200" fill="var(--ink)" font-family="Inter, sans-serif" font-size="11.5">Main stays responsive — quick Q&amp;A answered in 1.1s</text>';

    /* Merge labels */
    out += '<text x="542" y="256" text-anchor="end" fill="var(--sig-done)" font-family="JetBrains Mono, monospace" font-size="9.5">wake · diff ready</text>';
    out += '<text x="576" y="304" text-anchor="end" fill="var(--sig-done)" font-family="JetBrains Mono, monospace" font-size="9.5">wake · p99 -41%</text>';
    out += '</svg>';
    return out;
  }

  function renderDecisionSvg(choice) {
    var resolved = choice !== null;
    var out = svgBaseHeader();
    out += svgSpineTick(46, '#052', 'var(--ink)');
    out += svgSpineTick(160, '#054', resolved ? 'var(--sig-done)' : 'var(--sig-warn)');
    if (resolved) {
      out += svgSpineTick(228, '#055', 'var(--sig-run)');
      out += svgSpineTick(306, '#056', 'var(--sig-done)');
    }

    /* Fork #052 -> Worker */
    out += '<polyline points="76,46 150,46 150,66 178,66" fill="none" stroke="var(--sig-run)" stroke-width="1"/>';
    out += svgNodeBox(
      178, 40, 364, 52,
      'cli:codex · bench-wal-append',
      '24 recovery tests passed · architectural fork detected',
      resolved ? 'var(--sig-done)' : 'var(--sig-warn)',
      resolved ? 'RESUMED' : 'NEEDS_INPUT',
      'var(--bg-elev)'
    );

    /* Decision push onto Main Spine #054 */
    out += '<polyline points="360,92 360,160 76,160" fill="none" stroke="' + (resolved ? 'var(--sig-done)' : 'var(--sig-warn)') + '" stroke-width="1" stroke-dasharray="4 3"/>';
    out += '<polygon points="78,160 85,156 85,164" fill="' + (resolved ? 'var(--sig-done)' : 'var(--sig-warn)') + '"/>';
    out += '<rect x="122" y="142" width="224" height="34" fill="' + (resolved ? 'var(--sig-done-tint)' : 'var(--sig-warn-tint)') + '" stroke="' + (resolved ? 'var(--sig-done)' : 'var(--sig-warn)') + '" stroke-width="1"/>';
    out += '<text x="134" y="163" fill="var(--ink)" font-family="JetBrains Mono, monospace" font-size="11">' + (resolved ? 'DECISION COMMITTED' : 'DECISION CARD · CLICK RIGHT →') + '</text>';

    if (resolved) {
      var choiceSummary = choice === 'default'
        ? 'Applied adaptive default + rollback flag'
        : 'Kept behind --wal-sync=adaptive flag';
      /* Resume arrow #055 -> Worker resumed */
      out += '<polyline points="76,228 178,228" fill="none" stroke="var(--sig-run)" stroke-width="1"/>';
      out += '<polygon points="178,228 171,224 171,232" fill="var(--sig-run)"/>';
      out += svgNodeBox(178, 202, 364, 52, 'worker --resume · thread_09f4', choiceSummary, 'var(--sig-done)', 'DONE', 'var(--bg-elev)');
      /* Final merge -> #056 */
      out += '<polyline points="542,228 584,228 584,306 76,306" fill="none" stroke="var(--sig-done)" stroke-width="1"/>';
      out += '<polygon points="78,306 85,302 85,310" fill="var(--sig-done)"/>';
      out += '<text x="578" y="298" text-anchor="end" fill="var(--sig-done)" font-family="JetBrains Mono, monospace" font-size="10">merged onto main · #056</text>';
    } else {
      /* Waiting dashed lane */
      out += '<rect x="178" y="216" width="364" height="44" fill="var(--bg)" stroke="var(--line-strong)" stroke-width="1" stroke-dasharray="4 3"/>';
      out += '<text x="360" y="242" text-anchor="middle" fill="var(--ink-3)" font-family="JetBrains Mono, monospace" font-size="10.5">waiting for decision · 0 tokens burned while paused</text>';
    }

    out += '</svg>';
    return out;
  }

  function renderGuardSvg() {
    var out = svgBaseHeader();
    out += svgSpineTick(54, '#087', 'var(--ink)');
    out += svgSpineTick(258, '#088', 'var(--sig-run)');
    out += svgSpineTick(300, '#089', 'var(--sig-done)');

    /* Armed trigger fork */
    out += '<polyline points="76,54 166,54 166,74 196,74" fill="none" stroke="var(--sig-idle)" stroke-width="1"/>';
    out += svgNodeBox(196, 48, 392, 52, 'trigger · watch-release-ci (every 5m)', 'guard_cmd: gh run list --branch main -L 1 --json conclusion', 'var(--sig-idle)', '0 TOKENS', 'var(--bg-elev)');

    /* Quiet local check ruler */
    out += '<line x1="196" y1="158" x2="588" y2="158" stroke="var(--line-strong)" stroke-width="1"/>';
    out += '<text x="196" y="128" fill="var(--ink-3)" font-family="JetBrains Mono, monospace" font-size="10">LOCAL SHELL GUARD · 288 SILENT CHECKS (exit 0 · sha256 match)</text>';
    for (var i = 0; i < 34; i++) {
      var tx = 200 + i * 11;
      var isDelta = i === 33;
      var barH = isDelta ? 26 : 9;
      var barY = 158 - barH;
      var col = isDelta ? 'var(--sig-warn)' : 'var(--sig-idle)';
      out += '<rect x="' + tx + '" y="' + barY + '" width="4" height="' + barH + '" fill="' + col + '"/>';
    }
    out += '<text x="556" y="176" text-anchor="end" fill="var(--sig-warn)" font-family="JetBrains Mono, monospace" font-size="10">#289 · sha256 Δ detected</text>';

    /* Single wake arrow back to Main Spine #088 */
    out += '<polyline points="565,158 565,258 76,258" fill="none" stroke="var(--sig-run)" stroke-width="1.25"/>';
    out += '<polygon points="78,258 85,254 85,262" fill="var(--sig-run)"/>';
    out += '<rect x="130" y="241" width="276" height="32" fill="var(--sig-run-tint)" stroke="var(--sig-run)" stroke-width="1"/>';
    out += '<text x="142" y="261" fill="var(--ink)" font-family="JetBrains Mono, monospace" font-size="11">1 ROUTER WAKE · 0 WASTED TOKENS</text>';

    /* Quiet annotation on Main Spine */
    out += '<text x="84" y="152" fill="var(--ink-3)" font-family="JetBrains Mono, monospace" font-size="9.5">main quiet</text>';
    out += '<text x="84" y="166" fill="var(--ink-3)" font-family="JetBrains Mono, monospace" font-size="9.5">23h 55m</text>';
    out += '</svg>';
    return out;
  }

  function renderSurfaceSvg() {
    var out = svgBaseHeader();
    out += svgSpineTick(54, '#102', 'var(--ink)');
    out += svgSpineTick(138, '#104', 'var(--sig-warn)');
    out += svgSpineTick(218, '#105', 'var(--sig-run)');
    out += svgSpineTick(292, '#106', 'var(--sig-done)');

    /* Surface 1: Desktop WebUI -> #102 */
    out += '<line x1="218" y1="54" x2="76" y2="54" stroke="var(--ink-2)" stroke-width="1"/>';
    out += '<polygon points="78,54 85,50 85,58" fill="var(--ink-2)"/>';
    out += svgNodeBox(218, 28, 368, 52, 'Desktop WebUI · 127.0.0.1:7420', 'Dispatches task onto Main Spine (#102)', 'var(--ink-2)', 'INPUT', 'var(--bg-elev)');

    /* Surface 2: #104 -> WeChat Personal / iOS */
    out += '<line x1="76" y1="138" x2="218" y2="138" stroke="var(--sig-warn)" stroke-width="1"/>';
    out += '<polygon points="218,138 211,134 211,142" fill="var(--sig-warn)"/>';
    out += svgNodeBox(218, 112, 368, 52, 'WeChat Personal (iLink) · iOS', 'Proactive wake delivered while away from desk', 'var(--sig-warn)', 'EGRESS', 'var(--bg-elev)');

    /* Surface 3: Mobile Reply -> #105 */
    out += '<line x1="218" y1="218" x2="76" y2="218" stroke="var(--sig-run)" stroke-width="1"/>';
    out += '<polygon points="78,218 85,214 85,222" fill="var(--sig-run)"/>';
    out += svgNodeBox(218, 192, 368, 52, 'Mobile Reply · Same Thread', '"Ship option 1 and tag v0.4.2" lands on #105', 'var(--sig-run)', 'REPLY', 'var(--bg-elev)');

    /* Completion on Main Spine #106 */
    out += '<line x1="76" y1="292" x2="218" y2="292" stroke="var(--sig-done)" stroke-width="1"/>';
    out += '<rect x="218" y="275" width="368" height="32" fill="var(--sig-done-tint)" stroke="var(--sig-done)" stroke-width="1"/>';
    out += '<text x="230" y="295" fill="var(--ink)" font-family="JetBrains Mono, monospace" font-size="11">ALL SURFACES SYNCED · 1 MONOTONIC LOG</text>';

    out += '</svg>';
    return out;
  }

  function renderEventRow(seq, actor, sqClass, tagText, tagClass, bodyHtml) {
    return (
      '<div class="ev-row">' +
        '<div class="ev-seq">' + esc(seq) + '</div>' +
        '<div class="ev-content">' +
          '<div class="ev-head">' +
            '<span class="ev-actor"><i class="status-sq ' + sqClass + '"></i>' + esc(actor) + '</span>' +
            '<span class="ev-tag ' + (tagClass || '') + '">' + esc(tagText) + '</span>' +
          '</div>' +
          '<div class="ev-text">' + bodyHtml + '</div>' +
        '</div>' +
      '</div>'
    );
  }

  function renderScenarioStream(sc) {
    if (sc === 'parallel') {
      return (
        renderEventRow('#041', 'You', 'sq-run', 'WEBUI', '', 'Fix the QUIC retry storm and benchmark adaptive WAL <code>fdatasync</code> batching in parallel worktrees.') +
        renderEventRow('#042', 'Router', 'sq-run', '2 FORKS', 'ev-tag-run', 'Spawned <strong>fix-quic-retry</strong> (<code>cli:claude</code>) and <strong>bench-wal-append</strong> (<code>cli:codex</code>) in isolated git worktrees. Main thread remains unblocked.') +
        renderEventRow('#043', 'You → Router', 'sq-idle', 'INLINE · 1.1s', '', 'Quick check: what is the current <code>context_soft_cap</code>? — <strong>120,000 tokens</strong> in <code>loom.toml</code>.') +
        renderEventRow('#044', 'fix-quic-retry', 'sq-done', 'MERGED', 'ev-tag-done', 'Added capped jittered backoff on <code>loom/fix-quic-retry</code>. All 14 transport tests pass; diff ready.') +
        renderEventRow('#045', 'bench-wal-append', 'sq-done', 'MERGED', 'ev-tag-done', 'Adaptive 1.5ms batching cuts NVMe p99 from <strong>6.82ms → 4.01ms</strong> (+42% throughput).')
      );
    }

    if (sc === 'decision') {
      var c = state.decisionChoice;
      var cardHtml =
        '<div class="decision-box' + (c ? ' is-resolved' : '') + '">' +
          '<p class="decision-q">Ship adaptive WAL batching (1.5ms cap) as default in velox-kv?</p>' +
          '<div class="decision-options">' +
            '<button type="button" class="decision-btn is-primary' + (c === 'default' ? ' is-chosen' : '') + '" data-decision="default">' +
              '<span class="decision-btn-top"><span>Enable adaptive batching by default</span><span class="decision-rec">' + (c === 'default' ? 'Selected' : 'Recommended') + '</span></span>' +
              '<span class="decision-sub">Keep --wal-sync=fixed-2ms rollback flag and update recovery tests.</span>' +
            '</button>' +
            '<button type="button" class="decision-btn' + (c === 'flag' ? ' is-chosen' : '') + '" data-decision="flag">' +
              '<span class="decision-btn-top"><span>Keep behind --wal-sync=adaptive flag</span><span class="decision-rec">' + (c === 'flag' ? 'Selected' : 'Conservative') + '</span></span>' +
              '<span class="decision-sub">Preserve 2ms fixed window for now; gate rollout on canary nodes.</span>' +
            '</button>' +
          '</div>' +
          '<div class="decision-footer">' +
            '<span>' + (c ? 'Worker resumed via native --resume' : 'Click either option to resume the paused worker') + '</span>' +
            (c ? '<button type="button" class="btn-link-reset" data-decision-reset="true">Replay decision</button>' : '') +
          '</div>' +
        '</div>';

      var html =
        renderEventRow('#052', 'You', 'sq-run', 'DISPATCH', '', 'Benchmark adaptive WAL batching against 2ms fixed group-commit on NVMe.') +
        renderEventRow('#054', 'bench-wal-append', c ? 'sq-done' : 'sq-warn', c ? 'RESOLVED' : 'NEEDS_INPUT', c ? 'ev-tag-done' : 'ev-tag-warn', '24 recovery tests green. Paused for your architectural call:' + cardHtml);

      if (c) {
        var msg = c === 'default'
          ? 'Chose <strong>Enable adaptive batching by default</strong>. Dispatched to worker via <code>--resume</code>.'
          : 'Chose <strong>Keep behind --wal-sync=adaptive flag</strong>. Dispatched to worker via <code>--resume</code>.';
        var res = c === 'default'
          ? 'Updated default sync policy + rollback flag on <code>loom/bench-wal-append</code>. 24/24 tests green.'
          : 'Gated adaptive policy behind <code>--wal-sync=adaptive</code> for canary rollout. 24/24 tests green.';
        html += renderEventRow('#055', 'You', 'sq-run', 'DECISION', 'ev-tag-run', msg);
        html += renderEventRow('#056', 'bench-wal-append', 'sq-done', 'DONE · MERGED', 'ev-tag-done', res);
      }
      return html;
    }

    if (sc === 'guard') {
      return (
        renderEventRow('#087', 'Trigger Armed', 'sq-idle', 'EVERY 5M', 'ev-tag-idle', 'Registered <strong>watch-release-ci</strong> with deterministic shell <code>guard_cmd</code>.') +
        renderEventRow('—', 'Local Guard', 'sq-idle', '288 CHECKS · 0 TOKENS', 'ev-tag-idle', 'Ran <code>gh run list --branch main</code> 288 times locally over 23h 55m. Identical stdout hash — zero LLM calls.') +
        renderEventRow('#088', 'Trigger Wake', 'sq-warn', 'SHA256 Δ', 'ev-tag-warn', 'Run #1482 flipped from <code>success</code> to <code>failure</code> on <code>velox-transport</code>. Waking Router once.') +
        renderEventRow('#089', 'Router', 'sq-done', '1 WAKE · FORKED', 'ev-tag-done', 'Opened isolated worker <strong>fix-ci-rustls</strong> and posted concise alert to Main Spine &amp; WeChat.')
      );
    }

    return (
      renderEventRow('#102', 'You · WebUI', 'sq-run', 'DESKTOP', '', 'Kick off release audit for <code>velox-kv</code> v0.4.2 and notify me if anything blocks.') +
      renderEventRow('#104', 'Loom → WeChat', 'sq-warn', 'PROACTIVE WAKE', 'ev-tag-warn', 'iLink personal WeChat pinged on your phone: changelog ready, 1 benchmark decision pending.') +
      renderEventRow('#105', 'You · Phone', 'sq-run', 'MOBILE REPLY', 'ev-tag-run', 'Replied from WeChat: "Ship option 1 and tag v0.4.2." Landed directly on Main Spine <code>#105</code>.') +
      renderEventRow('#106', 'Router', 'sq-done', 'SYNCED', 'ev-tag-done', 'Worker resumed, tagged <code>v0.4.2</code>, and synced back to Desktop WebUI, CLI, and WeChat without duplicate sessions.')
    );
  }

  var SCENARIO_META = {
    parallel: {
      seq: 'MAIN · #041–#045',
      graphCap: '2 isolated worktrees · main thread unblocked',
      streamCap: 'sessions/router.jsonl'
    },
    decision: {
      seq: 'MAIN · #052–#056',
      graphCap: 'Interactive Decision Card · click an option →',
      streamCap: 'needs_input → --resume'
    },
    guard: {
      seq: 'MAIN · #087–#089',
      graphCap: '288 local checks · 0 idle tokens · 1 wake',
      streamCap: 'guard_cmd · sha256 diff'
    },
    surface: {
      seq: 'MAIN · #102–#106',
      graphCap: 'Desktop WebUI · WeChat · Mobile -> 1 spine',
      streamCap: 'explicit egress · same #seq'
    }
  };

  function renderLivingConsole() {
    var sc = state.scenario;
    var meta = SCENARIO_META[sc];
    if (consoleSeqEl) consoleSeqEl.textContent = meta.seq;
    if (graphCaptionEl) {
      graphCaptionEl.textContent =
        sc === 'decision' && state.decisionChoice
          ? 'Decision committed · worker resumed & merged'
          : meta.graphCap;
    }
    if (streamCaptionEl) streamCaptionEl.textContent = meta.streamCap;

    if (svgHost) {
      if (sc === 'parallel') svgHost.innerHTML = renderParallelSvg();
      else if (sc === 'decision') svgHost.innerHTML = renderDecisionSvg(state.decisionChoice);
      else if (sc === 'guard') svgHost.innerHTML = renderGuardSvg();
      else svgHost.innerHTML = renderSurfaceSvg();
    }

    if (streamHost) {
      streamHost.innerHTML = renderScenarioStream(sc);
    }

    document.querySelectorAll('.sc-tab').forEach(function (tab) {
      var active = tab.getAttribute('data-scenario') === sc;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });

    if (autoBtn && autoLabel && autoDot) {
      autoBtn.setAttribute('aria-pressed', state.autoCycle ? 'true' : 'false');
      autoLabel.textContent = state.autoCycle ? 'Auto' : 'Paused';
      autoDot.className = 'status-sq ' + (state.autoCycle ? 'sq-run' : 'sq-idle');
    }
  }

  function stopAutoCycle() {
    state.autoCycle = false;
    if (state.timerId) {
      clearInterval(state.timerId);
      state.timerId = null;
    }
  }

  function startAutoCycle() {
    if (state.timerId) clearInterval(state.timerId);
    state.autoCycle = true;
    state.timerId = setInterval(function () {
      var idx = SCENARIO_ORDER.indexOf(state.scenario);
      state.scenario = SCENARIO_ORDER[(idx + 1) % SCENARIO_ORDER.length];
      renderLivingConsole();
    }, 6500);
  }

  document.querySelectorAll('.sc-tab').forEach(function (tab) {
    tab.addEventListener('click', function () {
      stopAutoCycle();
      state.scenario = tab.getAttribute('data-scenario');
      renderLivingConsole();
    });
  });

  if (streamHost) {
    streamHost.addEventListener('click', function (ev) {
      var decBtn = ev.target.closest('[data-decision]');
      if (decBtn) {
        stopAutoCycle();
        state.decisionChoice = decBtn.getAttribute('data-decision');
        renderLivingConsole();
        return;
      }
      var resetBtn = ev.target.closest('[data-decision-reset]');
      if (resetBtn) {
        stopAutoCycle();
        state.decisionChoice = null;
        renderLivingConsole();
      }
    });
  }

  if (autoBtn) {
    autoBtn.addEventListener('click', function () {
      if (state.autoCycle) stopAutoCycle();
      else startAutoCycle();
      renderLivingConsole();
    });
  }

  renderLivingConsole();
  if (state.autoCycle) startAutoCycle();

  /* ------------------------------------------------------------------------
     3. Real Product Surface Switcher (Desktop / Worker / Mobile + Theme)
     ------------------------------------------------------------------------ */
  var SURFACE_CAPTIONS = {
    desktop: 'Embedded Carafe WasmGC WebUI · Spaces, Topics & inline Decision Card',
    task: 'Isolated CLI Worker view · git worktree branch, code summary & follow-up composer',
    mobile: 'Responsive 390px Mobile WebUI · same thread, same Decision Cards on the go'
  };
  var surfaceCaptionEl = document.getElementById('surface-caption');

  document.querySelectorAll('.sf-tab').forEach(function (tab) {
    tab.addEventListener('click', function () {
      var target = tab.getAttribute('data-surface');
      document.querySelectorAll('.sf-tab').forEach(function (t) {
        var active = t === tab;
        t.classList.toggle('is-active', active);
        t.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      document.querySelectorAll('[data-view-panel]').forEach(function (panel) {
        panel.classList.toggle('is-active', panel.getAttribute('data-view-panel') === target);
      });
      if (surfaceCaptionEl && SURFACE_CAPTIONS[target]) {
        surfaceCaptionEl.textContent = SURFACE_CAPTIONS[target];
      }
    });
  });

  document.querySelectorAll('.st-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      shotThemeManual = true;
      applyShotTheme(btn.getAttribute('data-shot-theme'));
    });
  });

  /* ------------------------------------------------------------------------
     4. Flat Discrete Pulse Ruler (Zero CSS Gradients)
     ------------------------------------------------------------------------ */
  function buildPulseRulers() {
    var noisy = document.querySelector('.pulse-noisy');
    var quiet = document.querySelector('.pulse-quiet');
    if (noisy) {
      var nHtml = '';
      for (var i = 0; i < 48; i++) {
        var h = 9 + ((i * 7) % 6);
        nHtml += '<span class="pulse-bar" style="height:' + h + 'px;background-color:var(--sig-warn);"></span>';
      }
      noisy.innerHTML = nHtml;
    }
    if (quiet) {
      var qHtml = '';
      for (var j = 0; j < 48; j++) {
        var isWake = j === 47;
        var qh = isWake ? 16 : 3;
        var col = isWake ? 'var(--sig-done)' : 'var(--line-strong)';
        qHtml += '<span class="pulse-bar" style="height:' + qh + 'px;background-color:' + col + ';"></span>';
      }
      quiet.innerHTML = qHtml;
    }
  }
  buildPulseRulers();

  /* ------------------------------------------------------------------------
     5. Interactive ~/.loom/ File X-Ray Inspector
     ------------------------------------------------------------------------ */
  var XRAY_FILES = {
    config: {
      path: '~/.loom/loom.toml',
      meta: 'TOML · single config file',
      rationale: 'Single TOML config · hot-reloaded without container restarts',
      body:
        'provider = "agy"                   # "agy" | "claude" | "codex" | "openai" | "anthropic"\n' +
        'default_worker_backend = "cli:codex"\n' +
        'cli_worker_timeout_ms = 1800000    # 30m sliding inactivity timeout\n' +
        'context_soft_cap = 120000          # triggers lossless handover\n' +
        'auth_token = ""                    # required for remote WebUI access\n\n' +
        '[[accounts]]\n' +
        'id = "claude_primary"\n' +
        'provider = "claude"\n\n' +
        '[[mcp_servers]]\n' +
        'name = "browser"\n' +
        'command = "npx"\n' +
        'args = ["-y", "@playwright/mcp@latest", "--headless"]'
    },
    router: {
      path: '~/.loom/sessions/router.jsonl',
      meta: 'O_APPEND JSONL · monotonic #seq',
      rationale: 'Append-only JSONL · grep-friendly, crash-safe, zero database lockups',
      body:
        '{"seq":41,"role":"user","source":"webui","topic":"storage-wal","text":"Benchmark adaptive WAL batching"}\n' +
        '{"seq":42,"role":"router","action":"task_create","tid":"bench-wal-append","worktree":true}\n' +
        '{"seq":43,"role":"worker_wake","tid":"bench-wal-append","status":"needs_input"}\n' +
        '{"seq":44,"role":"user","source":"wechat","reply_to":"bench-wal-append","text":"Enable adaptive default"}\n' +
        '{"seq":45,"role":"worker_wake","tid":"bench-wal-append","status":"done","summary":"24/24 tests green"}'
    },
    task: {
      path: '~/.loom/tasks/fix-quic-retry.json',
      meta: 'Atomic JSON · crash-recoverable',
      rationale: 'Atomic temp+rename snapshots · persists cliSessionId for native --resume',
      body:
        '{\n' +
        '  "id": "fix-quic-retry",\n' +
        '  "space": "main",\n' +
        '  "backend": "cli:claude",\n' +
        '  "status": "done",\n' +
        '  "branch": "loom/fix-quic-retry",\n' +
        '  "worktree": "/Users/you/.loom/worktrees/fix-quic-retry",\n' +
        '  "cli_session_id": "ses_0196e8c2a4f0",\n' +
        '  "last_result": "Capped retry backoff + jitter; 14/14 tests pass."\n' +
        '}'
    },
    topic: {
      path: '~/.loom/topics/storage-wal.json',
      meta: 'Lightweight JSON index',
      rationale: 'Filter related messages and tasks without splitting main-thread context',
      body:
        '{\n' +
        '  "id": "storage-wal",\n' +
        '  "title": "Storage & WAL",\n' +
        '  "space": "main",\n' +
        '  "seqs": [38, 41, 42, 43, 44, 45],\n' +
        '  "task_ids": ["bench-wal-append", "wal-crc-check"]\n' +
        '}'
    },
    memory: {
      path: '~/.loom/WORKSPACE_MEMORY.md',
      meta: 'Plain Markdown · <= 4 KB',
      rationale: 'Plain Markdown editable by you or CLI workers — no opaque vector store',
      body:
        '# Workspace Memory\n\n' +
        '- Prefer first-principles fixes over local workarounds.\n' +
        '- Always pass MACOSX_DEPLOYMENT_TARGET=14.0 on macOS builds.\n' +
        '- Keep UI strictly flat: zero gradients, zero drop shadows.\n' +
        '- Per-space memory lives separately at ~/.loom/spaces/<id>/MEMORY.md.'
    },
    skill: {
      path: '~/.loom/skills/office-docs/SKILL.md',
      meta: 'YAML frontmatter · hot-reloaded',
      rationale: 'Plain Markdown skills hot-reloaded every turn & projected into CLI workers',
      body:
        '---\n' +
        'name: office-docs\n' +
        'description: Inspect, edit, and verify docx/xlsx/pdf documents locally.\n' +
        '---\n\n' +
        '## Workflow\n' +
        '1. Parse document structure with scripts/office_doc.py.\n' +
        '2. Verify formulas and layout before returning results.\n' +
        '# External read-only skills can also be mounted via [[external_skills]].'
    },
    worktree: {
      path: '~/.loom/worktrees/fix-quic-retry/',
      meta: 'Isolated git worktree',
      rationale: 'Dedicated git branch per task · inspect diff in WebUI without touching main',
      body:
        '$ git -C ~/.loom/worktrees/fix-quic-retry status --short --branch\n' +
        '## loom/fix-quic-retry\n' +
        ' M src/transport/quic_retry.rs\n' +
        ' M tests/quic_backoff_test.rs\n\n' +
        '# Main checkout at ~/code/velox-kv stays untouched while workers run in parallel.'
    }
  };

  var xrayFilepathEl = document.getElementById('xray-filepath');
  var xrayMetaEl = document.getElementById('xray-meta');
  var xrayRationaleEl = document.getElementById('xray-rationale');
  var xrayContentEl = document.getElementById('xray-content');

  function renderXray(key) {
    var item = XRAY_FILES[key];
    if (!item) return;
    if (xrayFilepathEl) xrayFilepathEl.textContent = item.path;
    if (xrayMetaEl) xrayMetaEl.textContent = item.meta;
    if (xrayRationaleEl) xrayRationaleEl.textContent = item.rationale;
    if (xrayContentEl) xrayContentEl.textContent = item.body;
    document.querySelectorAll('.xray-node').forEach(function (btn) {
      var active = btn.getAttribute('data-xray') === key;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }

  document.querySelectorAll('.xray-node').forEach(function (btn) {
    btn.addEventListener('click', function () {
      renderXray(btn.getAttribute('data-xray'));
    });
  });
  renderXray('config');

  /* ------------------------------------------------------------------------
     6. Code Tabs (Triggers & Quick Start) + Clipboard Copy
     ------------------------------------------------------------------------ */
  var TRIGGER_LANGS = {
    guard: 'loom_trigger_create',
    job: 'loom job CLI'
  };
  var triggerLangEl = document.getElementById('trigger-code-lang');

  document.querySelectorAll('.cd-tab').forEach(function (tab) {
    tab.addEventListener('click', function () {
      var group = tab.getAttribute('data-code-group');
      var target = tab.getAttribute('data-code-tab');
      document.querySelectorAll('.cd-tab[data-code-group="' + group + '"]').forEach(function (t) {
        var active = t === tab;
        t.classList.toggle('is-active', active);
        t.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      document.querySelectorAll('[data-code-panel^="' + group + ':"]').forEach(function (panel) {
        panel.classList.toggle('is-active', panel.getAttribute('data-code-panel') === group + ':' + target);
      });
      if (group === 'trigger' && triggerLangEl && TRIGGER_LANGS[target]) {
        triggerLangEl.textContent = TRIGGER_LANGS[target];
      }
    });
  });

  var copyBtn = document.getElementById('qs-copy-btn');
  if (copyBtn) {
    copyBtn.addEventListener('click', function () {
      var activePre = document.querySelector('[data-code-panel^="qs:"].is-active code');
      if (!activePre) return;
      var text = activePre.textContent || '';
      function markCopied() {
        copyBtn.textContent = 'Copied';
        copyBtn.classList.add('is-copied');
        setTimeout(function () {
          copyBtn.textContent = 'Copy';
          copyBtn.classList.remove('is-copied');
        }, 1600);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(markCopied, function () {
          fallbackCopy(text, markCopied);
        });
      } else {
        fallbackCopy(text, markCopied);
      }
    });
  }

  function fallbackCopy(text, done) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(ta);
    done();
  }

  /* ------------------------------------------------------------------------
     7. Continuous Warp Spine Scroll Tracker & Active Node Snap
     ------------------------------------------------------------------------ */
  var spineRoot = document.getElementById('spine-root');
  var spineProgress = document.getElementById('spine-progress');
  var spineCursor = document.getElementById('spine-cursor');
  var branches = Array.prototype.slice.call(document.querySelectorAll('.branch'));
  var navLinks = Array.prototype.slice.call(document.querySelectorAll('.topnav a'));

  function updateSpine() {
    if (!spineRoot || !branches.length) return;
    var rootRect = spineRoot.getBoundingClientRect();
    var trackHeight = Math.max(1, spineRoot.offsetHeight - 72);
    var viewportFocus = window.innerHeight * 0.32;

    var activeBranch = branches[0];
    for (var i = 0; i < branches.length; i++) {
      var rect = branches[i].getBoundingClientRect();
      if (rect.top <= viewportFocus) {
        activeBranch = branches[i];
      }
    }

    var activeNode = activeBranch.querySelector('.spine-node');
    if (activeNode && spineCursor) {
      var nodeRect = activeNode.getBoundingClientRect();
      var relTop = Math.max(0, Math.min(trackHeight - 7, nodeRect.top - rootRect.top));
      spineCursor.style.top = Math.round(relTop) + 'px';
      if (spineProgress) {
        var pct = Math.max(0, Math.min(100, (relTop / trackHeight) * 100));
        spineProgress.style.height = pct.toFixed(2) + '%';
      }
    }

    branches.forEach(function (b) {
      b.classList.toggle('is-active-node', b === activeBranch);
    });

    var activeId = activeBranch.getAttribute('id');
    navLinks.forEach(function (a) {
      a.classList.toggle('is-current', a.getAttribute('href') === '#' + activeId);
    });
  }

  var ticking = false;
  function onScrollOrResize() {
    if (!ticking) {
      ticking = true;
      window.requestAnimationFrame(function () {
        updateSpine();
        ticking = false;
      });
    }
  }

  window.addEventListener('scroll', onScrollOrResize, { passive: true });
  window.addEventListener('resize', onScrollOrResize, { passive: true });
  updateSpine();
})();
