/* ==========================================================================
   Loom — loomd.dev runtime
   Theme, copy, reveal and the paradigm walkthrough. No dependencies.
   Every animated property is transform / opacity; the walkthrough's clock
   only advances while it is on screen and the tab is visible.
   ========================================================================== */
(function () {
  'use strict';

  var root = document.documentElement;
  var reduceMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  var reduced = !!(reduceMQ && reduceMQ.matches);

  function $(sel, ctx) { return (ctx || document).querySelector(sel); }
  function $$(sel, ctx) { return Array.prototype.slice.call((ctx || document).querySelectorAll(sel)); }

  /* ---------------------------------------------------------------- Theme */

  var themeBtn = $('#theme-toggle');
  var themeMeta = $('meta[name="theme-color"]');

  function storedTheme() {
    try {
      var t = localStorage.getItem('loom-theme');
      return t === 'light' || t === 'dark' ? t : null;
    } catch (e) { return null; }
  }

  function applyTheme(theme, persist) {
    var t = theme === 'light' ? 'light' : 'dark';
    root.setAttribute('data-theme', t);
    if (themeMeta) themeMeta.setAttribute('content', t === 'light' ? '#FAFAF9' : '#0B0B0C');
    if (themeBtn) themeBtn.setAttribute('aria-label', t === 'light' ? 'Switch to dark theme' : 'Switch to light theme');
    $$('.shot img').forEach(function (img) {
      var src = img.getAttribute('data-' + t);
      if (!src) return;
      if (img.getAttribute('src') !== src) img.setAttribute('src', src);
      if (img.parentElement && img.parentElement.tagName === 'A') img.parentElement.setAttribute('href', src);
    });
    if (persist) { try { localStorage.setItem('loom-theme', t); } catch (e) {} }
  }

  applyTheme(root.getAttribute('data-theme'), false);

  if (themeBtn) {
    themeBtn.addEventListener('click', function () {
      applyTheme(root.getAttribute('data-theme') === 'light' ? 'dark' : 'light', true);
    });
  }
  if (window.matchMedia) {
    var schemeMQ = window.matchMedia('(prefers-color-scheme: light)');
    var onScheme = function (e) { if (!storedTheme()) applyTheme(e.matches ? 'light' : 'dark', false); };
    if (schemeMQ.addEventListener) schemeMQ.addEventListener('change', onScheme);
  }

  /* ---------------------------------------------------------------- Copy */

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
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
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });
    revealEls.forEach(function (el) { revealIO.observe(el); });
  }

  /* ==================================================================
     Paradigm walkthrough
     One chat stream that is never cleared (the point), a fleet of
     isolated workers, Topics that keep counting, and a blind-fill Vault.
     ================================================================== */

  var stage = $('#stage');
  if (!stage) return;

  var chatList = $('#chat-list', stage);
  var inputBox = $('.chat-input', stage);
  var inputText = $('#chat-input-text', stage);
  var msgCountEl = $('#msg-count', stage);
  var workerCountEl = $('#worker-count', stage);
  var captionEl = $('#stage-caption', stage);
  var playBtn = $('#stage-play', stage);
  var panel = $('#stage-body', stage);
  var tabs = $$('.stage-tab', stage);
  var bars = tabs.map(function (t) { return $('.tab-bar i', t); });
  var vaultBlock = $('.block-vault', stage);
  var vaultField = $('#vault-field', stage);
  var vaultNote = $('#vault-note', stage);
  var vaultDest = $('.vault-dest', stage);

  var lanes = $$('.lane', stage).map(function (el) {
    return {
      el: el,
      dot: $('.lane-dot', el),
      engine: $('.lane-engine', el),
      title: $('.lane-title', el),
      path: $('.lane-path', el),
      status: $('.lane-status', el),
      fill: $('.lane-fill', el),
      topic: null
    };
  });
  var topics = {};
  $$('.topic', stage).forEach(function (el) {
    topics[el.getAttribute('data-topic')] = { el: el, n: $('.topic-n b', el), count: parseInt($('.topic-n b', el).textContent, 10) || 0 };
  });

  var LOCK_SVG = '<svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><rect x="2.2" y="5.2" width="7.6" height="5.3" rx="1.3" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M4 5.2V3.9a2 2 0 0 1 4 0v1.3" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>';

  var msgCount = 18402;
  var clockMin = 9 * 60 + 14;
  var cycle = 0;

  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function nextTime() {
    clockMin += 1 + ((msgCount * 7) % 3);
    var h = Math.floor(clockMin / 60) % 24;
    var m = clockMin % 60;
    return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
  }
  function ref(state, label) {
    return '<span class="ref"><i class="dot dot-' + state + '"></i>' + esc(label) + '</span>';
  }

  /* ---- chat stream: append with a FLIP slide so only transforms animate */

  function pushNode(li) {
    chatList.appendChild(li);
    msgCount += 1;
    msgCountEl.textContent = msgCount.toLocaleString('en-US');
    if (!reduced) {
      var h = li.offsetHeight + 16;
      li.classList.add('is-entering');
      chatList.style.transition = 'none';
      chatList.style.transform = 'translate3d(0,' + h + 'px,0)';
      void chatList.offsetHeight;
      chatList.style.transition = '';
      chatList.style.transform = '';
      requestAnimationFrame(function () { li.classList.remove('is-entering'); });
    }
    while (chatList.children.length > 14) chatList.removeChild(chatList.firstElementChild);
    return li;
  }

  function userMsg(text) {
    var li = document.createElement('li');
    li.className = 'msg msg-user';
    li.innerHTML = '<p>' + esc(text) + '</p>';
    return pushNode(li);
  }

  function loomMsg(html, topic, extra) {
    var li = document.createElement('li');
    li.className = 'msg msg-loom';
    li.innerHTML =
      '<div class="msg-meta"><span class="msg-name">Loom</span><span class="msg-time">' + nextTime() + '</span>' +
      (topic ? '<span class="msg-topic">↳ ' + esc(topic) + '</span>' : '') + '</div>' +
      '<p>' + html + '</p>' + (extra || '');
    return pushNode(li);
  }

  function setInput(text) {
    inputText.textContent = text || 'Message Loom…';
    inputText.setAttribute('data-empty', text ? 'false' : 'true');
    inputText.setAttribute('data-typing', text ? 'true' : 'false');
    inputBox.classList.toggle('has-text', !!text);
  }

  /* ---- fleet */

  function runningCount() {
    var n = 0;
    lanes.forEach(function (l) { if (l.el.getAttribute('data-state') === 'run') n += 1; });
    workerCountEl.textContent = String(n);
  }

  function setLane(i, o) {
    var l = lanes[i];
    if (o.engine != null) l.engine.textContent = o.engine;
    if (o.title != null) l.title.textContent = o.title;
    if (o.path != null) l.path.textContent = o.path;
    if (o.topic != null) l.topic = o.topic;
    if (o.state) {
      l.el.setAttribute('data-state', o.state);
      if (o.status == null) {
        o.status = { run: 'running', done: 'done', warn: 'needs you', idle: '' }[o.state];
      }
    }
    if (o.status != null) l.status.textContent = o.status;
    if (o.progress != null) {
      if (o.instant) l.fill.style.transition = 'none';
      l.fill.style.transform = 'scaleX(' + o.progress + ')';
      if (o.instant) { void l.fill.offsetWidth; l.fill.style.transition = ''; }
    }
    runningCount();
  }

  function clearLanes(instant) {
    lanes.forEach(function (l, i) { setLane(i, { state: 'idle', progress: 0, instant: instant }); });
  }

  function bumpTopic(name) {
    var t = topics[name];
    if (!t) return;
    t.count += 1;
    t.n.textContent = String(t.count);
    t.el.classList.remove('is-hit');
    void t.el.offsetWidth;
    t.el.classList.add('is-hit');
  }

  function fly(fromEl, toEl, done) {
    if (reduced || !fromEl || !toEl || !fromEl.animate) { done(); return; }
    var s = stage.getBoundingClientRect();
    var a = fromEl.getBoundingClientRect();
    var b = toEl.getBoundingClientRect();
    var x0 = a.left - s.left + a.width / 2 - 3.5;
    var y0 = a.top - s.top + a.height / 2 - 3.5;
    var x1 = b.left - s.left + b.width / 2 - 3.5;
    var y1 = b.top - s.top + b.height / 2 - 3.5;
    var mx = x0 + (x1 - x0) * 0.5;
    var my = Math.min(y0, y1) + (Math.max(y0, y1) - Math.min(y0, y1)) * 0.35;
    var dot = document.createElement('i');
    dot.className = 'fly-dot';
    stage.appendChild(dot);
    var anim = dot.animate([
      { transform: 'translate3d(' + x0 + 'px,' + y0 + 'px,0) scale(0.6)', opacity: 0 },
      { transform: 'translate3d(' + mx + 'px,' + my + 'px,0) scale(1)', opacity: 1, offset: 0.45 },
      { transform: 'translate3d(' + x1 + 'px,' + y1 + 'px,0) scale(0.7)', opacity: 1 }
    ], { duration: 760, easing: 'cubic-bezier(0.55, 0, 0.25, 1)', fill: 'forwards' });
    anim.onfinish = function () { dot.remove(); done(); };
    anim.oncancel = function () { dot.remove(); };
  }

  function finishLane(i) {
    var l = lanes[i];
    setLane(i, { state: 'done', progress: 1 });
    var t = topics[l.topic];
    fly(l.dot, t && $('.topic-n', t.el), function () { bumpTopic(l.topic); });
  }

  function setVault(state, field, note) {
    vaultBlock.setAttribute('data-vault', state);
    if (field != null) vaultField.textContent = field;
    if (note != null && vaultNote.textContent !== note) {
      if (reduced) { vaultNote.textContent = note; return; }
      vaultNote.classList.add('is-swap');
      setTimeout(function () { vaultNote.textContent = note; vaultNote.classList.remove('is-swap'); }, 220);
    }
  }
  var VAULT_IDLE_NOTE = 'Secrets are injected host-side. Agents only ever see a reference.';

  /* ---- script builder: absolute-time steps on a pausable clock */

  var CHAR_MS = 26;

  function laneDef(base) {
    return function (extra) {
      var o = {};
      var k;
      for (k in base) o[k] = base[k];
      for (k in extra) o[k] = extra[k];
      return o;
    };
  }
  var LANE_CLAUDE = laneDef({ engine: 'claude', title: 'Fix iOS scroll jump', path: '~/.loom/workspaces/t-1182', topic: 'ios-scroll' });
  var LANE_CODEX = laneDef({ engine: 'codex', title: 'Batch API queries', path: '~/.loom/workspaces/t-1183', topic: 'api-latency' });
  var LANE_GEMINI = laneDef({ engine: 'gemini', title: 'Review codex’s PR #412', path: '~/.loom/workspaces/t-1184', topic: 'api-latency' });

  function Script() { this.t = 0; this.steps = []; }
  Script.prototype.wait = function (ms) { this.t += ms; return this; };
  Script.prototype.run = function (fn) { this.steps.push({ at: this.t, fn: fn }); return this; };
  Script.prototype.say = function (text) {
    var self = this;
    if (!reduced) {
      for (var i = 1; i <= text.length; i += 1) {
        (function (n) { self.steps.push({ at: self.t + n * CHAR_MS, fn: function () { setInput(text.slice(0, n)); } }); })(i);
      }
      this.t += text.length * CHAR_MS + 260;
    }
    return this.run(function () { setInput(''); userMsg(text); });
  };

  var VARIANTS = [
    {
      ask1: 'Fix the scroll jump on iOS.',
      ask2: 'And get API p95 under 200 ms.',
      ask3: 'What did we pick for rollouts back in March?',
      recall: '5% canary, auto-rollback above 200 ms. <span class="sub">Same thread — that was 3 months ago.</span>'
    },
    {
      ask1: 'The iOS list still jumps on load — again?',
      ask2: 'Also shave the API p95 a bit more.',
      ask3: 'Remind me why we dropped the Redis cache?',
      recall: 'Cold-start misses doubled p99 in October. <span class="sub">Still right here in the thread.</span>'
    }
  ];

  var SCENES = [
    {
      duration: 9200,
      caption: 'Every idea lands in the same endless thread — a bug, a hunch, a question from three months ago. Loom answers at once, forks the work, and never blocks you.',
      snapshot: function () { clearLanes(true); setVault('idle', 'empty', VAULT_IDLE_NOTE); },
      build: function (s, v) {
        s.wait(400).say(v.ask1)
          .wait(420).run(function () { setLane(0, LANE_CLAUDE({ state: 'run', progress: 0.08 })); })
          .wait(260).run(function () { loomMsg('On it — forked ' + ref('run', 'claude') + ' in its own workspace. Keep going.', 'ios-scroll'); })
          .wait(640).say(v.ask2)
          .wait(380).run(function () { setLane(1, LANE_CODEX({ state: 'run', progress: 0.06 })); setLane(0, { progress: 0.22 }); })
          .wait(260).run(function () { loomMsg('Second worker started. Nothing waits on anything.', 'api-latency'); })
          .wait(640).say(v.ask3)
          .wait(300).run(function () { setLane(0, { progress: 0.34 }); setLane(1, { progress: 0.2 }); })
          .wait(260).run(function () { loomMsg(v.recall); });
      }
    },
    {
      duration: 8200,
      caption: 'Each request becomes an isolated CLI worker in its own workspace — Claude Code, Codex and Gemini side by side, one even reviewing another’s pull request.',
      snapshot: function () {
        setVault('idle', 'empty', VAULT_IDLE_NOTE);
        var instant = lanes[0].el.getAttribute('data-state') !== 'run';
        setLane(0, LANE_CLAUDE({ state: 'run', progress: 0.36, instant: instant }));
        setLane(1, LANE_CODEX({ state: 'run', progress: 0.22, instant: instant }));
        setLane(2, { state: 'idle', progress: 0, instant: true });
      },
      build: function (s) {
        s.wait(500).run(function () { setLane(2, LANE_GEMINI({ state: 'run', progress: 0.12 })); })
          .wait(500).run(function () {
            loomMsg(ref('run', 'gemini') + ' is reviewing codex’s patch while both keep working.', 'api-latency');
          })
          .wait(600).run(function () { setLane(0, { progress: 0.52 }); setLane(1, { progress: 0.4 }); setLane(2, { progress: 0.36 }); })
          .wait(1700).run(function () { setLane(0, { progress: 0.7 }); setLane(1, { progress: 0.6 }); setLane(2, { progress: 0.62 }); })
          .wait(1700).run(function () { setLane(0, { progress: 0.86 }); setLane(1, { progress: 0.78 }); setLane(2, { progress: 0.9 }); });
      }
    },
    {
      duration: 9400,
      caption: 'Finished runs file themselves into lightweight Topics and hand their context forward. A decision card appears only when your judgment actually matters.',
      snapshot: function () {
        setVault('idle', 'empty', VAULT_IDLE_NOTE);
        var instant = lanes[2].el.getAttribute('data-state') !== 'run';
        setLane(0, LANE_CLAUDE({ state: 'run', progress: 0.86, instant: instant }));
        setLane(1, LANE_CODEX({ state: 'run', progress: 0.78, instant: instant }));
        setLane(2, LANE_GEMINI({ state: 'run', progress: 0.9, instant: instant }));
      },
      build: function (s) {
        var card = null;
        s.wait(500).run(function () { finishLane(0); })
          .wait(500).run(function () { loomMsg(ref('done', 'Scroll fix') + ' passed on iPhone. New rows keep your place.', 'ios-scroll'); })
          .wait(900).run(function () { finishLane(2); })
          .wait(700).run(function () { setLane(1, { state: 'warn', progress: 1 }); })
          .wait(300).run(function () {
            card = loomMsg(
              ref('done', 'API batch') + ' cut p95 from 480 to 160 ms. Roll out?',
              'api-latency',
              '<div class="decide"><div class="opt"><i class="radio"></i><span>Start with 5% of traffic</span><em>Recommended</em></div>' +
              '<div class="opt"><i class="radio"></i><span>Hold for review</span></div></div>'
            );
          })
          .wait(1700).run(function () {
            if (!card) return;
            var d = $('.decide', card);
            $('.opt', d).classList.add('is-chosen');
            d.classList.add('is-settled');
          })
          .wait(500).run(function () { finishLane(1); })
          .wait(500).run(function () { loomMsg('5% canary is live. Auto-rollback armed above 200 ms.', 'api-latency'); })
          .wait(1400).run(function () { clearLanes(false); });
      }
    },
    {
      duration: 9600,
      caption: 'When an agent needs a credential, the local encrypted Vault blind-fills it host-side. The secret never appears in plaintext — not in the chat, not in the agent’s context.',
      snapshot: function () {
        clearLanes(false);
        setVault('idle', 'empty', VAULT_IDLE_NOTE);
      },
      build: function (s) {
        var card = null;
        var secret = '••••••••••••••••••••••••';
        s.wait(450).run(function () { setLane(0, { engine: 'codex', title: 'Publish release v0.9', path: '~/.loom/workspaces/t-1185', topic: 'release', state: 'warn', status: 'needs secret', progress: 0.42, instant: true }); })
          .wait(450).run(function () {
            card = loomMsg(
              ref('warn', 'Release') + ' needs a GitHub token to publish.',
              'release',
              '<div class="secret"><span class="secret-label">GITHUB_TOKEN</span>' +
              '<div class="secret-field"><span class="secret-val">Paste secret…</span><span class="secret-lock">' + LOCK_SVG + 'Encrypted locally</span></div></div>'
            );
          })
          .wait(700);
        var steps = 12;
        for (var i = 1; i <= steps; i += 1) {
          (function (n) {
            s.wait(reduced ? 0 : 55).run(function () {
              var dots = secret.slice(0, Math.round(secret.length * n / steps));
              if (card) {
                var f = $('.secret-field', card);
                f.classList.add('is-filled');
                $('.secret-val', f).textContent = dots;
              }
              setVault('filling', dots);
            });
          })(i);
        }
        s.wait(400).run(function () {
          if (card) {
            $('.secret', card).classList.add('is-sealed');
            $('.secret-lock', card).innerHTML = LOCK_SVG + 'Saved to Vault';
          }
          setVault('sealed', secret, 'Sealed in the local Vault. The agent receives only vault:github/token.');
        })
          .wait(900).run(function () {
            setVault('injected', null, 'Injected host-side into codex’s request. Plaintext never entered its context.');
            setLane(0, { state: 'run', progress: 0.72 });
          })
          .wait(1500).run(function () { finishLane(0); })
          .wait(500).run(function () { loomMsg(ref('done', 'Release') + ' v0.9 published. Token never left the Vault.', 'release'); })
          .wait(1500).run(function () { clearLanes(false); setVault('idle', 'empty', VAULT_IDLE_NOTE); });
      }
    }
  ];

  /* ---- clock */

  var scene = 0;
  var steps = [];
  var stepIdx = 0;
  var elapsed = 0;
  var duration = 1;
  var visible = false;
  var userPaused = reduced;
  var rafId = 0;
  var lastTs = 0;
  var captionTimer = 0;

  function setCaption(text) {
    if (reduced) { captionEl.textContent = text; return; }
    captionEl.classList.add('is-swap');
    clearTimeout(captionTimer);
    captionTimer = setTimeout(function () {
      captionEl.textContent = text;
      captionEl.classList.remove('is-swap');
    }, 200);
  }

  function setBars() {
    bars.forEach(function (b, i) {
      var p = i < scene ? 1 : i === scene ? Math.min(1, elapsed / duration) : 0;
      b.style.transform = 'scaleX(' + p.toFixed(4) + ')';
    });
  }

  function goScene(i, fromUser) {
    // Jumping mid-scene: land the rest of the current beat first so the
    // conversation stays coherent (the thread never loses a message).
    while (stepIdx < steps.length) steps[stepIdx++].fn();
    $$('.fly-dot', stage).forEach(function (d) { d.remove(); });
    if (i === 0 && scene === SCENES.length - 1 && !fromUser) cycle += 1;
    scene = i;
    stage.setAttribute('data-scene', String(i));
    panel.setAttribute('aria-labelledby', 'tab-' + i);
    tabs.forEach(function (t, k) {
      t.setAttribute('aria-selected', k === i ? 'true' : 'false');
      t.setAttribute('tabindex', k === i ? '0' : '-1');
    });
    setInput('');
    var def = SCENES[i];
    setCaption(def.caption);
    def.snapshot();
    var s = new Script();
    def.build(s, VARIANTS[cycle % VARIANTS.length]);
    steps = s.steps.sort(function (a, b) { return a.at - b.at; });
    stepIdx = 0;
    elapsed = 0;
    duration = def.duration;
    if (reduced) {
      // Static, complete states: apply the whole scene at once.
      while (stepIdx < steps.length) steps[stepIdx++].fn();
    }
    setBars();
  }

  function tick(ts) {
    rafId = 0;
    if (!visible || userPaused) return;
    var dt = lastTs ? Math.min(200, ts - lastTs) : 16;
    lastTs = ts;
    elapsed += dt;
    while (stepIdx < steps.length && steps[stepIdx].at <= elapsed) steps[stepIdx++].fn();
    if (elapsed >= duration) {
      goScene((scene + 1) % SCENES.length, false);
    } else {
      setBars();
    }
    rafId = requestAnimationFrame(tick);
  }

  function syncClock() {
    var shouldRun = visible && !userPaused && !document.hidden;
    if (shouldRun && !rafId) {
      lastTs = 0;
      rafId = requestAnimationFrame(tick);
    } else if (!shouldRun && rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  function setPaused(p) {
    userPaused = p;
    playBtn.setAttribute('aria-pressed', p ? 'true' : 'false');
    playBtn.setAttribute('aria-label', p ? 'Play walkthrough' : 'Pause walkthrough');
    syncClock();
  }

  tabs.forEach(function (t, i) {
    t.addEventListener('click', function () {
      goScene(i, true);
      syncClock();
    });
    t.addEventListener('keydown', function (e) {
      var k = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (!k) return;
      e.preventDefault();
      var n = (i + k + tabs.length) % tabs.length;
      tabs[n].focus();
      goScene(n, true);
      syncClock();
    });
  });

  playBtn.addEventListener('click', function () { setPaused(!userPaused); });

  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      visible = entries[0].isIntersecting;
      syncClock();
    }, { threshold: 0.25 }).observe(stage);
  } else {
    visible = true;
  }
  document.addEventListener('visibilitychange', syncClock);

  setPaused(userPaused);
  goScene(0, true);
  syncClock();
})();
