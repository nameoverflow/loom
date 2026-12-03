(() => {
  "use strict";

  const state = {
    data: null,
    version: -1,
    activeView: "router", // "router" | "task" | "new-task" | "skills" | "memory" | "notices"
    showAllHistory: false,
    showDoneTasks: true,
    selectedTaskId: null,
    selectedTaskDetail: null,
    selectedSkillId: null,
    creatingSkill: false,
    sendingChat: false,
    connMode: "SYNC",
    connErr: false,
    toastTimer: null,
    sse: null,
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function escHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtTime(ms) {
    if (!ms || ms <= 0) return "";
    const d = new Date(Number(ms));
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  function fmtTokens(n) {
    const v = Number(n || 0);
    return v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v);
  }

  function renderRichText(text) {
    const raw = String(text ?? "");
    const parts = raw.split(/```/);
    let out = "";
    for (let i = 0; i < parts.length; i++) {
      if (i % 2 === 1) {
        const block = parts[i].replace(/^[a-zA-Z0-9_-]*\n/, "");
        out += `<pre><code>${escHtml(block)}</code></pre>`;
      } else {
        out += escHtml(parts[i]).replace(/`([^`\n]+)`/g, "<code>$1</code>");
      }
    }
    return out;
  }

  function showToast(msg, isError = false) {
    const el = $("#toast");
    el.textContent = msg;
    el.classList.remove("is-hidden", "is-error");
    if (isError) el.classList.add("is-error");
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.add("is-hidden"), 3200);
  }

  async function apiFetch(path, opts = {}) {
    const headers = Object.assign({}, opts.headers || {});
    if (opts.json !== undefined) headers["Content-Type"] = "application/json";
    const resp = await fetch(path, {
      method: opts.method || "GET",
      headers,
      body: opts.json !== undefined ? JSON.stringify(opts.json) : undefined,
      cache: "no-store",
    });
    const text = await resp.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch (_) {
      payload = { error: text };
    }
    if (!resp.ok) {
      throw new Error((payload && (payload.error || payload.message)) || `HTTP ${resp.status}`);
    }
    return payload;
  }

  function setConn(label, isErr = false) {
    state.connMode = label;
    state.connErr = isErr;
    renderStatus();
  }

  // --- Data Sync ---

  async function loadState(force = false) {
    try {
      const data = await apiFetch("/api/state");
      const changed = force || data.version !== state.version;
      state.data = data;
      state.version = data.version;
      if (changed) renderAll();
      if (state.activeView === "task" && state.selectedTaskId) {
        await loadTaskDetail(state.selectedTaskId, true);
      }
    } catch (err) {
      setConn("OFFLINE", true);
      if (force) showToast(`Sync failed: ${err.message}`, true);
    }
  }

  async function pollVersion() {
    try {
      const v = await apiFetch("/api/version");
      if (v && typeof v.version === "number" && v.version !== state.version) {
        await loadState(true);
      }
    } catch (_) {}
  }

  function setupRealtime() {
    const isLocal =
      window.location.hostname === "127.0.0.1" ||
      window.location.hostname === "localhost";

    if (isLocal && typeof EventSource !== "undefined") {
      const connectSse = () => {
        if (state.sse) {
          state.sse.close();
          state.sse = null;
        }
        const es = new EventSource("/api/events");
        state.sse = es;
        es.onopen = () => setConn("SSE", false);
        es.addEventListener("state", (ev) => {
          try {
            const p = JSON.parse(ev.data);
            if (p && p.version !== state.version) loadState(true);
          } catch (_) {
            loadState(true);
          }
        });
        es.onerror = () => {
          es.close();
          state.sse = null;
          setConn("POLL", false);
          setTimeout(connectSse, 4000);
        };
      };
      connectSse();
    } else {
      setConn("POLL", false);
    }
    setInterval(pollVersion, 2200);
  }

  // --- Navigation ---

  function setView(viewName) {
    state.activeView = viewName;
    $("#sidebar").classList.remove("is-open");

    const views = ["router", "task", "new-task", "skills", "memory", "notices"];
    views.forEach((v) => {
      const el = $(`#view-${v}`);
      if (el) el.classList.toggle("is-hidden", v !== viewName);
    });

    $("#nav-router").classList.toggle("is-active", viewName === "router");
    $$(".sb-nav").forEach((b) => b.classList.toggle("is-active", b.dataset.view === viewName));

    const titles = {
      router: "Router",
      task: state.selectedTaskId ? `Task ${state.selectedTaskId}` : "Task",
      "new-task": "New Task",
      skills: "Skills",
      memory: "Memory",
      notices: "Notices",
    };
    $("#mobile-title").textContent = titles[viewName] || "Loom";
    renderAll();
  }

  function renderStatus() {
    const dot = $("#conn-dot");
    dot.className = `status-dot ${state.connErr ? "dot-err" : "dot-ok"}`;
    const d = state.data;
    const model = d ? (d.config.model || d.config.provider) : "connecting";
    $("#sb-provider").textContent = `${model} · ${state.connMode}`;
  }

  // --- Sidebar ---

  function taskSortScore(t) {
    if (t.status === "escalated") return 0;
    if (t.status === "ready_for_review") return 1;
    if (t.status === "active") return 2;
    if (t.status === "failed") return 3;
    return 4;
  }

  function shortTaskTag(t) {
    if (t.status === "escalated") return { text: "input", cls: "tag-escalated" };
    if (t.status === "ready_for_review") return { text: `v${t.reviewVersion}`, cls: "tag-review" };
    if (t.kind === "loop" && t.status === "active") return { text: `loop·${t.runCount}`, cls: "" };
    if (t.status === "active") return { text: "run", cls: "" };
    if (t.status === "failed") return { text: "err", cls: "" };
    return { text: "done", cls: "" };
  }

  function renderSidebar() {
    const d = state.data;
    if (!d) return;

    $("#sb-gen").textContent = `GEN ${d.router.generation}`;
    $("#sb-skills-cnt").textContent = String(d.skills.length);
    $("#sb-mem-ver").textContent = `v${d.memory.version}`;
    $("#sb-notices-cnt").textContent = String(d.notices.length);
    $("#btn-task-scope").textContent = state.showDoneTasks ? "All" : "Open";
    renderStatus();

    const tasks = (d.tasks || [])
      .filter((t) =>
        state.showDoneTasks
          ? true
          : t.status === "active" || t.status === "escalated" || t.status === "ready_for_review"
      )
      .slice()
      .sort((a, b) => {
        const s = taskSortScore(a) - taskSortScore(b);
        return s !== 0 ? s : Number(b.updatedAtMs || 0) - Number(a.updatedAtMs || 0);
      });

    const el = $("#sb-tasks");
    if (tasks.length === 0) {
      el.innerHTML = `<div class="sb-empty">No tasks yet</div>`;
      return;
    }

    el.innerHTML = tasks
      .map((t) => {
        const active = state.activeView === "task" && state.selectedTaskId === t.id;
        const isDone = t.status === "completed" || t.status === "cancelled";
        const tag = shortTaskTag(t);
        return `
          <button class="sb-task-row ${active ? "is-active" : ""} ${isDone ? "is-done" : ""}" data-open-task="${escHtml(t.id)}" type="button">
            <span class="status-dot dot-${escHtml(t.status)}"></span>
            <span class="sb-task-title">${escHtml(t.title)}</span>
            <span class="sb-task-tag ${tag.cls}">${escHtml(tag.text)}</span>
          </button>`;
      })
      .join("");
  }

  // --- Transcript Rendering (Groups adjacent tool calls into 1 quiet line) ---

  function renderTranscriptItems(entries, isRouter) {
    const blocks = [];
    let i = 0;
    while (i < entries.length) {
      const e = entries[i];
      if (e.role === "tool_call" || e.role === "tool_result") {
        const group = [];
        while (i < entries.length && (entries[i].role === "tool_call" || entries[i].role === "tool_result")) {
          group.push(entries[i]);
          i++;
        }
        const names = Array.from(new Set(group.map((g) => g.toolName).filter(Boolean)));
        const callCount = group.filter((g) => g.role === "tool_call").length || group.length;
        const summaryLabel = `${callCount} tool${callCount > 1 ? "s" : ""}${names.length ? " · " + names.join(", ") : ""}`;
        const inner = group
          .map(
            (g) => `
            <div>
              <div class="tool-entry-head">${g.role === "tool_call" ? "call" : "result"} · ${escHtml(g.toolName || "tool")} · #${g.seq}</div>
              <pre class="tool-entry-pre">${escHtml(g.content)}</pre>
            </div>`
          )
          .join("");
        blocks.push(`
          <details class="tool-group">
            <summary>${escHtml(summaryLabel)}</summary>
            <div class="tool-group-body">${inner}</div>
          </details>`);
        continue;
      }

      if (e.role === "handover") {
        blocks.push(`
          <details class="handover-rule">
            <summary>Generation ${e.generation} · Handover (archived ≤ #${escHtml(e.toolCallId)})</summary>
            <pre>${escHtml(e.content)}</pre>
          </details>`);
      } else if (e.role === "user") {
        blocks.push(`
          <div class="msg-user-wrap">
            <div class="msg-user-bubble">${escHtml(e.content)}</div>
          </div>`);
      } else {
        const speaker = e.role === "assistant" ? (isRouter ? "Loom" : "Worker") : "System";
        blocks.push(`
          <div class="msg-asst-wrap">
            <div class="msg-asst-head">
              <span class="msg-asst-name">${speaker}</span>
              ${e.tsMs ? `<span>${fmtTime(e.tsMs)}</span>` : ""}
            </div>
            <div class="msg-asst-body">${renderRichText(e.content)}</div>
          </div>`);
      }
      i++;
    }
    return blocks.join("");
  }

  // --- Router View ---

  function renderRouterView() {
    const d = state.data;
    if (!d) return;

    const liveTok = d.router.lastPromptTokens > 0 ? d.router.lastPromptTokens : d.router.estPromptTokens;
    $("#head-gen-info").textContent = `GEN ${d.router.generation} · ${fmtTokens(liveTok)} tok`;
    $("#btn-history-mode").classList.toggle("is-on", state.showAllHistory);
    $("#btn-history-mode").textContent = state.showAllHistory ? "Showing all" : "All history";

    // Calm attention bar only if tasks need input/review
    const waiting = (d.tasks || []).filter(
      (t) => t.status === "escalated" || t.status === "ready_for_review"
    );
    const bar = $("#attention-bar");
    if (waiting.length === 0) {
      bar.classList.add("is-hidden");
    } else {
      bar.classList.remove("is-hidden");
      const links = waiting
        .map((t) => {
          const label = t.status === "escalated" ? `${t.id} needs input` : `${t.id} review v${t.reviewVersion}`;
          return `<button class="attention-link" data-open-task="${escHtml(t.id)}" type="button">${escHtml(label)}</button>`;
        })
        .join("");
      bar.innerHTML = `<div class="attention-inner"><span>Needs attention:</span>${links}</div>`;
    }

    const scrollEl = $("#chat-scroll");
    const wasAtBottom = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 80;

    const entries = d.router.entries || [];
    const compacted = d.router.compactedThrough || 0;
    const visible = state.showAllHistory
      ? entries
      : entries.filter((e) => e.seq > compacted || e.role === "handover");

    const stream = $("#chat-stream");
    if (visible.length === 0) {
      stream.innerHTML = `
        <div class="empty-quiet">
          <strong>Sessionless Router · Generation ${d.router.generation}</strong><br />
          Ask quick questions directly here. Multi-step work delegates to isolated Tasks in the sidebar.
        </div>`;
    } else {
      stream.innerHTML = renderTranscriptItems(visible, true);
    }

    if (wasAtBottom) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
    }
  }

  // --- Task Detail View ---

  async function loadTaskDetail(tid, silent = false) {
    try {
      const det = await apiFetch(`/api/tasks/${encodeURIComponent(tid)}`);
      state.selectedTaskId = tid;
      state.selectedTaskDetail = det;
      if (state.activeView !== "task") {
        setView("task");
      } else {
        renderSidebar();
        renderTaskView();
      }
    } catch (err) {
      if (!silent) showToast(`Failed to load ${tid}: ${err.message}`, true);
    }
  }

  function statusHumanLabel(t) {
    if (t.status === "ready_for_review") return `Ready for review · v${t.reviewVersion}`;
    if (t.status === "escalated") return "Needs input";
    if (t.status === "active") return t.kind === "loop" ? `Loop active · ${t.runCount} run(s)` : "Active";
    if (t.status === "completed") return "Completed";
    if (t.status === "failed") return "Failed";
    return "Cancelled";
  }

  function renderTaskView() {
    const det = state.selectedTaskDetail;
    if (!det) return;
    const t = det.task;
    const sess = det.session;

    const isOpen = t.status === "active" || t.status === "escalated" || t.status === "ready_for_review";
    const headActions = [];
    if (isOpen) {
      headActions.push(
        `<button class="ghost-btn ghost-danger" data-task-action="cancel" data-tid="${escHtml(t.id)}" type="button">Cancel</button>`
      );
    }

    $("#task-head").innerHTML = `
      <div class="head-left">
        <span class="head-sub">${escHtml(t.id)}</span>
        <h1 class="head-title">${escHtml(t.title)}</h1>
      </div>
      <div class="head-actions">${headActions.join("")}</div>`;

    let actionBanner = "";
    if (t.status === "escalated") {
      actionBanner = `
        <div class="action-banner banner-escalated">
          <div><strong>Worker is waiting for your input:</strong> ${escHtml(t.statusDetail)}</div>
          <div class="banner-row">
            <input id="task-reply-input" type="text" class="input flex-1" placeholder="Write your answer to resume this Worker..." />
            <button class="btn btn-escalate btn-sm" data-task-action="reply" data-tid="${escHtml(t.id)}" type="button">Reply &amp; Resume</button>
          </div>
        </div>`;
    } else if (t.status === "ready_for_review") {
      actionBanner = `
        <div class="action-banner banner-review">
          <div class="banner-row">
            <span><strong>Ready for human review</strong> — Worker finished version v${t.reviewVersion} and cannot self-complete.</span>
            <button class="btn btn-approve btn-sm" data-task-action="approve" data-tid="${escHtml(t.id)}" data-ver="${t.reviewVersion}" type="button">Approve v${t.reviewVersion}</button>
          </div>
        </div>`;
    } else if (t.status === "failed") {
      actionBanner = `
        <div class="action-banner banner-failed">
          <div><strong>Task failed:</strong> ${escHtml(t.statusDetail || "Unknown error")}</div>
        </div>`;
    }

    const metaParts = [t.backend, `v${t.version}`];
    if (t.workdir) metaParts.push(t.workdir);
    if (t.checkCmd) metaParts.push(`sentinel: ${t.checkCmd}`);
    if (t.updatedAtMs) metaParts.push(fmtTime(t.updatedAtMs));

    const transcriptHtml =
      (sess.entries || []).length === 0
        ? `<div class="muted-note">No isolated transcript entries yet.</div>`
        : `<div class="transcript-stack">${renderTranscriptItems(sess.entries, false)}</div>`;

    $("#task-body").innerHTML = `
      <div class="task-meta-strip">
        <span class="status-pill pill-${escHtml(t.status)}">
          <span class="status-dot dot-${escHtml(t.status)}"></span>
          ${escHtml(statusHumanLabel(t))}
        </span>
        <span>${escHtml(metaParts.join(" · "))}</span>
      </div>

      ${actionBanner}

      <div>
        <div class="section-label">Brief</div>
        <div class="prose-block">${renderRichText(t.content)}</div>
      </div>

      ${
        t.lastResult
          ? `<div>
               <div class="section-label">Latest Result</div>
               <div class="prose-block">${renderRichText(t.lastResult)}</div>
             </div>`
          : ""
      }

      <div class="section-divider"></div>

      <div>
        <div class="section-label">Isolated Worker Transcript · ${escHtml(sess.sessionId)}</div>
        ${transcriptHtml}
      </div>`;
  }

  // --- Skills / Memory / Notices ---

  function formatSkillFrontmatter(sk) {
    return `---\nname: ${sk.name}\ndescription: ${sk.description}\nactivation: ${sk.activation}\n---\n${sk.body}\n`;
  }

  function renderSkillsView() {
    const d = state.data;
    if (!d) return;
    const skills = d.skills || [];
    if (!state.creatingSkill && (!state.selectedSkillId || !skills.some((s) => s.id === state.selectedSkillId))) {
      state.selectedSkillId = skills.length > 0 ? skills[0].id : null;
    }

    $("#skill-list").innerHTML = skills
      .map((sk) => {
        const active = !state.creatingSkill && state.selectedSkillId === sk.id;
        return `
          <button class="skill-row ${active ? "is-active" : ""}" data-skill-id="${escHtml(sk.id)}" type="button">
            <div class="skill-row-top">
              <span class="skill-row-id">${escHtml(sk.id)}</span>
              <span class="sb-meta">${sk.editable ? "user" : "ro"} · ${sk.activation === "per-message" ? "mini" : "reg"}</span>
            </div>
            <div class="skill-row-desc">${escHtml(sk.description || "(no description)")}</div>
          </button>`;
      })
      .join("");

    const pane = $("#skill-editor-pane");
    if (state.creatingSkill) {
      pane.innerHTML = `
        <form id="create-skill-form" class="form-stack">
          <div class="form-row-2">
            <label class="field">
              <span class="field-label">Skill ID</span>
              <input id="sk-new-id" type="text" class="input mono" required placeholder="code-review" />
            </label>
            <label class="field">
              <span class="field-label">Activation</span>
              <select id="sk-new-act" class="select">
                <option value="regular">regular</option>
                <option value="per-message">per-message (miniskill)</option>
              </select>
            </label>
          </div>
          <label class="field">
            <span class="field-label">Name</span>
            <input id="sk-new-name" type="text" class="input" required placeholder="Code Review" />
          </label>
          <label class="field">
            <span class="field-label">Description (keywords for per-message activation)</span>
            <input id="sk-new-desc" type="text" class="input" placeholder="PR, 代码审查, refactor" />
          </label>
          <label class="field">
            <span class="field-label">Instructions</span>
            <textarea id="sk-new-body" class="code-editor" placeholder="Write concise rules..."></textarea>
          </label>
          <div class="form-actions">
            <button type="submit" class="btn btn-primary btn-sm">Create</button>
            <button type="button" id="btn-cancel-new-skill" class="ghost-btn">Cancel</button>
          </div>
        </form>`;
      return;
    }

    const sk = skills.find((s) => s.id === state.selectedSkillId);
    if (!sk) {
      pane.innerHTML = `<div class="empty-quiet">Select a skill to inspect or edit.</div>`;
      return;
    }

    if (!sk.editable) {
      pane.innerHTML = `
        <div class="banner-row">
          <div>
            <strong>${escHtml(sk.name)}</strong>
            <div class="muted-note mono">${escHtml(sk.path)} · read-only</div>
          </div>
        </div>
        <textarea class="code-editor" readonly>${escHtml(formatSkillFrontmatter(sk))}</textarea>
        <div class="cow-box">
          <div class="muted-note">Copy-on-Write into your editable user layer to customize:</div>
          <form id="cow-skill-form" class="cow-row" data-src="${escHtml(sk.id)}">
            <input id="cow-new-id" type="text" class="input mono flex-1" required value="my-${escHtml(sk.id)}" />
            <input id="cow-new-name" type="text" class="input flex-1" value="${escHtml(sk.name)} (custom)" />
            <button type="submit" class="btn btn-primary btn-sm">Copy</button>
          </form>
        </div>`;
    } else {
      pane.innerHTML = `
        <div class="banner-row">
          <div>
            <strong>${escHtml(sk.name)}</strong>
            <div class="muted-note mono">${escHtml(sk.path)}</div>
          </div>
          <div class="head-actions">
            <button class="ghost-btn ghost-danger" id="btn-delete-skill" data-sid="${escHtml(sk.id)}" type="button">Delete</button>
            <button class="btn btn-primary btn-sm" id="btn-save-skill" data-sid="${escHtml(sk.id)}" type="button">Save</button>
          </div>
        </div>
        <textarea id="sk-edit-raw" class="code-editor">${escHtml(formatSkillFrontmatter(sk))}</textarea>
        <div class="muted-note">Frontmatter is validated on save and hot-reloaded on the next turn.</div>`;
    }
  }

  function renderMemoryView() {
    const d = state.data;
    if (!d) return;
    $("#memory-meta").textContent = `v${d.memory.version}${d.memory.updatedAtMs ? " · " + fmtTime(d.memory.updatedAtMs) : ""}`;
    const ta = $("#memory-textarea");
    if (document.activeElement !== ta) ta.value = d.memory.content || "";
  }

  function renderNoticesView() {
    const d = state.data;
    if (!d) return;
    const notices = d.notices || [];
    const el = $("#notice-list");
    if (notices.length === 0) {
      el.innerHTML = `<div class="empty-quiet">No daemon notifications yet.</div>`;
      return;
    }
    el.innerHTML = notices
      .slice()
      .reverse()
      .map(
        (n) => `
        <div class="notice-row">
          <span class="notice-time">${n.tsMs ? fmtTime(n.tsMs) : "--:--"}</span>
          <span class="notice-kind">${escHtml(n.kind)}</span>
          <span class="notice-msg">${escHtml(n.message)}</span>
        </div>`
      )
      .join("");
  }

  function renderAll() {
    renderSidebar();
    if (state.activeView === "router") renderRouterView();
    else if (state.activeView === "task") renderTaskView();
    else if (state.activeView === "skills") renderSkillsView();
    else if (state.activeView === "memory") renderMemoryView();
    else if (state.activeView === "notices") renderNoticesView();
  }

  // --- Events ---

  function bindEvents() {
    const savedTheme = localStorage.getItem("loom_theme");
    if (savedTheme === "dark" || savedTheme === "light") {
      document.documentElement.setAttribute("data-theme", savedTheme);
    }
    $("#btn-theme").addEventListener("click", () => {
      const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      localStorage.setItem("loom_theme", next);
    });

    $("#btn-mobile-menu").addEventListener("click", () => {
      $("#sidebar").classList.toggle("is-open");
    });

    $("#btn-home").addEventListener("click", () => setView("router"));
    $("#nav-router").addEventListener("click", () => setView("router"));
    $$(".sb-nav").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));

    $("#btn-task-scope").addEventListener("click", () => {
      state.showDoneTasks = !state.showDoneTasks;
      renderSidebar();
    });

    $("#btn-new-task").addEventListener("click", () => setView("new-task"));
    $("#btn-new-task-close").addEventListener("click", () => setView("router"));

    // Open task from sidebar or attention bar
    const onOpenTaskClick = (e) => {
      const btn = e.target.closest("[data-open-task]");
      if (btn) loadTaskDetail(btn.dataset.openTask);
    };
    $("#sb-tasks").addEventListener("click", onOpenTaskClick);
    $("#attention-bar").addEventListener("click", onOpenTaskClick);

    // History scope & search & handover drawers
    $("#btn-history-mode").addEventListener("click", () => {
      state.showAllHistory = !state.showAllHistory;
      renderRouterView();
    });
    $("#btn-search-toggle").addEventListener("click", () => {
      $("#handover-drawer").classList.add("is-hidden");
      const open = $("#search-drawer").classList.toggle("is-hidden");
      if (!open) $("#history-search-input").focus();
    });
    $("#btn-history-clear").addEventListener("click", () => {
      $("#history-search-input").value = "";
      $("#history-results").classList.add("is-hidden");
      $("#search-drawer").classList.add("is-hidden");
    });
    const runSearch = async () => {
      const q = $("#history-search-input").value.trim();
      const box = $("#history-results");
      if (!q) {
        box.classList.add("is-hidden");
        return;
      }
      try {
        const res = await apiFetch(`/api/history/search?q=${encodeURIComponent(q)}`);
        const hits = res.entries || [];
        box.classList.remove("is-hidden");
        box.innerHTML =
          hits.length === 0
            ? `<div class="muted-note">No matches for "${escHtml(q)}".</div>`
            : hits
                .map(
                  (h) => `
                <div class="search-hit">
                  <div class="search-hit-meta">GEN ${h.generation} · #${h.seq} · ${escHtml(h.role)}</div>
                  <div>${escHtml(h.content.slice(0, 240))}</div>
                </div>`
                )
                .join("");
      } catch (err) {
        showToast(err.message, true);
      }
    };
    $("#btn-history-search").addEventListener("click", runSearch);
    $("#history-search-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        runSearch();
      }
    });

    $("#btn-handover-toggle").addEventListener("click", () => {
      $("#search-drawer").classList.add("is-hidden");
      const hidden = $("#handover-drawer").classList.toggle("is-hidden");
      if (!hidden) $("#handover-note").focus();
    });
    $("#btn-handover-cancel").addEventListener("click", () => $("#handover-drawer").classList.add("is-hidden"));
    $("#btn-handover-confirm").addEventListener("click", async () => {
      const note = $("#handover-note").value.trim();
      try {
        const rec = await apiFetch("/api/handover", { method: "POST", json: { note: note || null } });
        $("#handover-note").value = "";
        $("#handover-drawer").classList.add("is-hidden");
        showToast(`Handover -> Generation ${rec.generation}`);
        await loadState(true);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    // Chat composer (auto-resize + Enter to send, Shift+Enter newline)
    const chatInput = $("#chat-input");
    const resizeComposer = () => {
      chatInput.style.height = "auto";
      chatInput.style.height = Math.min(chatInput.scrollHeight, 180) + "px";
    };
    chatInput.addEventListener("input", resizeComposer);

    const submitChat = async () => {
      if (state.sendingChat) return;
      const msg = chatInput.value.trim();
      if (!msg) return;
      state.sendingChat = true;
      const btn = $("#btn-chat-send");
      btn.disabled = true;
      btn.textContent = "...";
      try {
        await apiFetch("/api/chat", { method: "POST", json: { message: msg } });
        chatInput.value = "";
        resizeComposer();
        await loadState(true);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.sendingChat = false;
        btn.disabled = false;
        btn.textContent = "Send";
        chatInput.focus();
      }
    };
    $("#chat-form").addEventListener("submit", (e) => {
      e.preventDefault();
      submitChat();
    });
    chatInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        submitChat();
      }
    });

    // Task detail actions
    const onTaskAction = async (e) => {
      const btn = e.target.closest("[data-task-action]");
      if (!btn) return;
      const action = btn.dataset.taskAction;
      const tid = btn.dataset.tid;
      if (action === "approve") {
        const ver = Number(btn.dataset.ver);
        try {
          await apiFetch(`/api/tasks/${encodeURIComponent(tid)}/approve`, {
            method: "POST",
            json: { version: ver },
          });
          showToast(`Approved ${tid} (v${ver})`);
          await loadState(true);
        } catch (err) {
          showToast(err.message, true);
        }
      } else if (action === "reply") {
        const inp = $("#task-reply-input");
        const answer = inp ? inp.value.trim() : "";
        if (!answer) return showToast("Please type a reply first.", true);
        try {
          await apiFetch(`/api/tasks/${encodeURIComponent(tid)}/reply`, {
            method: "POST",
            json: { answer },
          });
          showToast(`Resumed ${tid}`);
          await loadState(true);
        } catch (err) {
          showToast(err.message, true);
        }
      } else if (action === "cancel") {
        try {
          await apiFetch(`/api/tasks/${encodeURIComponent(tid)}/cancel`, { method: "POST", json: {} });
          showToast(`Cancelled ${tid}`);
          await loadState(true);
        } catch (err) {
          showToast(err.message, true);
        }
      }
    };
    $("#task-head").addEventListener("click", onTaskAction);
    $("#task-body").addEventListener("click", onTaskAction);

    // New task form
    $("#nt-kind").addEventListener("change", (e) => {
      const isLoop = e.target.value === "loop";
      $("#nt-loop-fields").classList.toggle("is-hidden", !isLoop);
      $("#nt-backend-wrap").classList.toggle("is-hidden", isLoop);
      $("#nt-workdir-wrap").classList.toggle("is-hidden", isLoop);
    });
    $("#new-task-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const body = {
        title: $("#nt-title").value.trim(),
        content: $("#nt-content").value.trim(),
        kind: $("#nt-kind").value,
        backend: $("#nt-backend").value,
        workdir: $("#nt-workdir").value.trim() || null,
        check_cmd: $("#nt-check-cmd").value.trim() || null,
        until: $("#nt-until").value.trim() || null,
        max_runs: Number($("#nt-max-runs").value || 0),
      };
      try {
        const created = await apiFetch("/api/tasks", { method: "POST", json: body });
        $("#new-task-form").reset();
        $("#nt-loop-fields").classList.add("is-hidden");
        $("#nt-backend-wrap").classList.remove("is-hidden");
        $("#nt-workdir-wrap").classList.remove("is-hidden");
        showToast(`Created ${created.id}`);
        await loadState(true);
        await loadTaskDetail(created.id);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    // Skills
    $("#btn-new-skill-open").addEventListener("click", () => {
      state.creatingSkill = true;
      renderSkillsView();
    });
    $("#skill-list").addEventListener("click", (e) => {
      const row = e.target.closest("[data-skill-id]");
      if (!row) return;
      state.creatingSkill = false;
      state.selectedSkillId = row.dataset.skillId;
      renderSkillsView();
    });
    $("#skill-editor-pane").addEventListener("click", async (e) => {
      if (e.target.id === "btn-cancel-new-skill") {
        state.creatingSkill = false;
        renderSkillsView();
      } else if (e.target.id === "btn-save-skill") {
        const sid = e.target.dataset.sid;
        try {
          await apiFetch(`/api/skills/${encodeURIComponent(sid)}`, {
            method: "PUT",
            json: { raw: $("#sk-edit-raw").value },
          });
          showToast(`Saved ${sid}`);
          await loadState(true);
        } catch (err) {
          showToast(err.message, true);
        }
      } else if (e.target.id === "btn-delete-skill") {
        const sid = e.target.dataset.sid;
        try {
          await apiFetch(`/api/skills/${encodeURIComponent(sid)}`, { method: "DELETE" });
          state.selectedSkillId = null;
          showToast(`Deleted ${sid}`);
          await loadState(true);
        } catch (err) {
          showToast(err.message, true);
        }
      }
    });
    $("#skill-editor-pane").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (e.target.id === "create-skill-form") {
        try {
          const sk = await apiFetch("/api/skills", {
            method: "POST",
            json: {
              skill_id: $("#sk-new-id").value.trim(),
              name: $("#sk-new-name").value.trim(),
              description: $("#sk-new-desc").value.trim(),
              activation: $("#sk-new-act").value,
              body: $("#sk-new-body").value,
            },
          });
          state.creatingSkill = false;
          state.selectedSkillId = sk.id;
          showToast(`Created ${sk.id}`);
          await loadState(true);
        } catch (err) {
          showToast(err.message, true);
        }
      } else if (e.target.id === "cow-skill-form") {
        try {
          const sk = await apiFetch(`/api/skills/${encodeURIComponent(e.target.dataset.src)}/copy`, {
            method: "POST",
            json: {
              skill_id: $("#cow-new-id").value.trim(),
              name: $("#cow-new-name").value.trim(),
            },
          });
          state.selectedSkillId = sk.id;
          showToast(`Copied -> ${sk.id}`);
          await loadState(true);
        } catch (err) {
          showToast(err.message, true);
        }
      }
    });

    // Memory
    $("#btn-memory-save").addEventListener("click", async () => {
      try {
        const m = await apiFetch("/api/memory", {
          method: "PUT",
          json: { content: $("#memory-textarea").value },
        });
        $("#memory-status").textContent = `Saved v${m.version} at ${fmtTime(m.updatedAtMs)}`;
        showToast(`Memory saved (v${m.version})`);
        await loadState(true);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    // Notices tick
    $("#btn-notices-tick").addEventListener("click", async () => {
      try {
        const res = await apiFetch("/api/loops/tick", { method: "POST", json: {} });
        showToast(`Tick complete (${res.count} event(s))`);
        await loadState(true);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }

  bindEvents();
  loadState(true);
  setupRealtime();
})();
