(() => {
  "use strict";

  const state = {
    data: null,
    version: -1,
    activeView: "router",
    showAllHistory: false,
    showDoneTasks: true,
    selectedTaskId: null,
    selectedTaskDetail: null,
    selectedSkillId: null,
    creatingSkill: false,
    sendingChat: false,
    sendingTaskMsg: false,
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

    const views = ["router", "task", "skills", "memory", "notices"];
    views.forEach((v) => {
      const el = $(`#view-${v}`);
      if (el) el.classList.toggle("is-hidden", v !== viewName);
    });

    $("#nav-router").classList.toggle("is-active", viewName === "router");
    $$(".sb-nav").forEach((b) => b.classList.toggle("is-active", b.dataset.view === viewName));

    const titles = {
      router: "Router",
      task: state.selectedTaskId ? `Task ${state.selectedTaskId}` : "Task",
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
    if (t.kind === "loop" && t.status === "active") return { text: `loop·${t.runCount}`, cls: "tag-loop" };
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
        const dotCls = t.kind === "loop" && t.status === "active" ? "dot-loop" : `dot-${t.status}`;
        return `
          <button class="sb-task-row ${active ? "is-active" : ""} ${isDone ? "is-done" : ""}" data-open-task="${escHtml(t.id)}" type="button">
            <span class="status-dot ${escHtml(dotCls)}"></span>
            <span class="sb-task-title">${escHtml(t.title)}</span>
            <span class="sb-task-tag ${tag.cls}">${escHtml(tag.text)}</span>
          </button>`;
      })
      .join("");
  }

  // --- Structured Action Cards for Router Tool Calls ---

  function findTaskById(tid) {
    const tasks = (state.data && state.data.tasks) || [];
    return tasks.find((t) => t.id === tid) || null;
  }

  function renderStructuredToolPair(callEntry, resEntry) {
    const name = (callEntry && callEntry.toolName) || (resEntry && resEntry.toolName) || "";
    const resText = (resEntry && resEntry.content) || "";
    let args = {};
    try {
      args = callEntry && callEntry.content ? JSON.parse(callEntry.content) : {};
    } catch (_) {}

    if (name === "task_create" || name === "loop_create") {
      const idMatch = resText.match(/\b(t\d+)\b/);
      const tid = idMatch ? idMatch[1] : null;
      const live = tid ? findTaskById(tid) : null;
      if (live) {
        const dotCls = live.kind === "loop" && live.status === "active" ? "dot-loop" : `dot-${live.status}`;
        const pill = statusHumanBadge(live);
        const subText = live.status === "escalated" ? live.statusDetail : live.lastResult;
        return `
          <button class="action-card" data-open-task="${escHtml(live.id)}" type="button">
            <div class="action-card-left">
              <span class="status-dot ${escHtml(dotCls)}"></span>
              <span class="action-card-id">${escHtml(live.id)}</span>
              <div class="action-card-main">
                <span class="action-card-title">${escHtml(live.title)}</span>
                ${subText ? `<span class="action-card-sub">${escHtml(subText.slice(0, 120))}</span>` : ""}
              </div>
            </div>
            <div class="action-card-right">
              <span class="status-pill ${pill.cls}">${escHtml(pill.label)}</span>
              <span class="action-card-arrow">→</span>
            </div>
          </button>`;
      }
    }

    if (name === "skill_copy" || name === "skill_create" || name === "skill_delete") {
      const sid = args.skill_id || "";
      const src = args.source_skill_id || "";
      const title = name === "skill_copy" && src ? `${src} → ${sid}` : sid || resText;
      return `
        <button class="action-card" data-open-skill="${escHtml(sid)}" type="button">
          <div class="action-card-left">
            <span class="tag tag-skill">SKILL</span>
            <span class="action-card-title is-mono">${escHtml(title)}</span>
          </div>
          <div class="action-card-right">
            <span class="action-card-arrow">→</span>
          </div>
        </button>`;
    }

    if (name === "memory_update") {
      const verMatch = resText.match(/v(\d+)/);
      const ver = verMatch ? `v${verMatch[1]}` : "saved";
      return `
        <button class="action-card" data-open-view="memory" type="button">
          <div class="action-card-left">
            <span class="tag tag-memory">MEMORY</span>
            <span class="action-card-title">${escHtml(args.content || resText)}</span>
          </div>
          <div class="action-card-right">
            <span class="status-pill">${escHtml(ver)}</span>
            <span class="action-card-arrow">→</span>
          </div>
        </button>`;
    }

    return null;
  }

  // --- Transcript Rendering ---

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

        const cards = [];
        const fallbackTools = [];
        if (isRouter) {
          let g = 0;
          while (g < group.length) {
            const cur = group[g];
            const nxt = group[g + 1];
            if (cur.role === "tool_call" && nxt && nxt.role === "tool_result") {
              const cardHtml = renderStructuredToolPair(cur, nxt);
              if (cardHtml) cards.push(cardHtml);
              else fallbackTools.push(cur, nxt);
              g += 2;
            } else {
              fallbackTools.push(cur);
              g += 1;
            }
          }
        } else {
          fallbackTools.push(...group);
        }

        if (cards.length > 0) {
          blocks.push(`<div class="event-stack">${cards.join("")}</div>`);
        }

        if (fallbackTools.length > 0) {
          const names = Array.from(new Set(fallbackTools.map((g) => g.toolName).filter(Boolean)));
          const callCount = fallbackTools.filter((g) => g.role === "tool_call").length || fallbackTools.length;
          const summaryLabel = `${callCount} tool${callCount > 1 ? "s" : ""}${names.length ? " · " + names.join(", ") : ""}`;
          const inner = fallbackTools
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
        }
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
          const dot = t.status === "escalated" ? "dot-escalated" : "dot-ready_for_review";
          const label = t.status === "escalated" ? `${t.id} needs input` : `${t.id} review v${t.reviewVersion}`;
          return `<button class="attention-link" data-open-task="${escHtml(t.id)}" type="button"><span class="status-dot ${dot}"></span>${escHtml(label)}</button>`;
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

  function statusHumanBadge(t) {
    if (t.status === "ready_for_review") return { label: `Review v${t.reviewVersion}`, cls: "pill-ready_for_review" };
    if (t.status === "escalated") return { label: "Needs input", cls: "pill-escalated" };
    if (t.kind === "loop" && t.status === "active") return { label: `Loop · ${t.runCount}`, cls: "pill-loop" };
    if (t.status === "active") return { label: "Active", cls: "" };
    if (t.status === "completed") return { label: "Completed", cls: "" };
    if (t.status === "failed") return { label: "Failed", cls: "pill-failed" };
    return { label: "Cancelled", cls: "" };
  }

  function renderTaskView() {
    const det = state.selectedTaskDetail;
    if (!det) return;
    const t = det.task;
    const sess = det.session;

    const isOpen = t.status === "active" || t.status === "escalated" || t.status === "ready_for_review";
    const headActions = isOpen
      ? `<button class="ghost-btn ghost-danger" data-task-action="cancel" data-tid="${escHtml(t.id)}" type="button">Cancel</button>`
      : "";

    $("#task-head").innerHTML = `
      <div class="head-left">
        ${t.kind === "loop" ? `<span class="tag tag-loop">LOOP</span>` : ""}
        <span class="head-sub">${escHtml(t.id)}</span>
        <h1 class="head-title">${escHtml(t.title)}</h1>
      </div>
      <div class="head-actions">${headActions}</div>`;

    let actionBanner = "";
    if (t.status === "escalated") {
      actionBanner = `
        <div class="action-banner banner-escalated">
          <div><strong>Worker needs your input:</strong> ${escHtml(t.statusDetail)}</div>
        </div>`;
    } else if (t.status === "ready_for_review") {
      actionBanner = `
        <div class="action-banner banner-review">
          <div class="banner-row">
            <span><strong>Ready for review</strong> — Worker submitted version v${t.reviewVersion}.</span>
            <button class="btn btn-approve btn-sm" data-task-action="approve" data-tid="${escHtml(t.id)}" data-ver="${t.reviewVersion}" type="button">Approve v${t.reviewVersion}</button>
          </div>
        </div>`;
    } else if (t.status === "failed") {
      actionBanner = `
        <div class="action-banner banner-failed">
          <div><strong>Task failed:</strong> ${escHtml(t.statusDetail || "Unknown error")}</div>
        </div>`;
    }

    const composerWrap = $("#task-composer-wrap");
    const closedNote = $("#task-closed-note");
    const taskInp = $("#task-chat-input");
    const taskSendBtn = $("#btn-task-send");
    if (isOpen) {
      composerWrap.classList.remove("is-hidden");
      closedNote.classList.add("is-hidden");
      if (t.status === "escalated") {
        taskInp.placeholder = "Reply to this Worker's question to resume...";
        taskSendBtn.textContent = "Reply";
      } else if (t.status === "ready_for_review") {
        taskInp.placeholder = "Ask this Worker to revise, or click Approve above...";
        taskSendBtn.textContent = "Send";
      } else {
        taskInp.placeholder = "Send a follow-up or correction to this Worker...";
        taskSendBtn.textContent = "Send";
      }
    } else {
      composerWrap.classList.add("is-hidden");
      closedNote.classList.remove("is-hidden");
    }

    const badge = statusHumanBadge(t);
    const dotCls = t.kind === "loop" && t.status === "active" ? "dot-loop" : `dot-${t.status}`;
    const metaParts = [t.backend, `v${t.version}`];
    if (t.workdir) metaParts.push(t.workdir);
    if (t.updatedAtMs) metaParts.push(fmtTime(t.updatedAtMs));

    const transcriptHtml =
      (sess.entries || []).length === 0
        ? `<div class="muted-note">No isolated transcript entries yet.</div>`
        : `<div class="transcript-stack">${renderTranscriptItems(sess.entries, false)}</div>`;

    $("#task-body").innerHTML = `
      <div class="task-meta-strip">
        <span class="status-pill ${badge.cls}">
          <span class="status-dot ${escHtml(dotCls)}"></span>
          ${escHtml(badge.label)}
        </span>
        <span>${escHtml(metaParts.join(" · "))}</span>
      </div>

      ${actionBanner}

      ${
        t.kind === "loop" && t.checkCmd
          ? `<div>
               <div class="section-label">Zero-Token Sentinel</div>
               <div class="sentinel-cmd-box">${escHtml(t.checkCmd)}</div>
             </div>`
          : ""
      }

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
      .map((n) => {
        const cls = n.kind === "loop" ? "tag-loop" : n.kind === "error" ? "pill-failed" : "tag-neutral";
        return `
          <div class="notice-row">
            <span class="notice-time">${n.tsMs ? fmtTime(n.tsMs) : "--:--"}</span>
            <span class="tag ${cls}">${escHtml(n.kind)}</span>
            <span class="notice-msg">${escHtml(n.message)}</span>
          </div>`;
      })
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

    const onDelegatedNav = (e) => {
      const taskBtn = e.target.closest("[data-open-task]");
      if (taskBtn) return loadTaskDetail(taskBtn.dataset.openTask);
      const skillBtn = e.target.closest("[data-open-skill]");
      if (skillBtn) {
        state.creatingSkill = false;
        if (skillBtn.dataset.openSkill) state.selectedSkillId = skillBtn.dataset.openSkill;
        return setView("skills");
      }
      const viewBtn = e.target.closest("[data-open-view]");
      if (viewBtn) return setView(viewBtn.dataset.openView);
    };
    $("#sb-tasks").addEventListener("click", onDelegatedNav);
    $("#attention-bar").addEventListener("click", onDelegatedNav);
    $("#chat-stream").addEventListener("click", onDelegatedNav);

    // History scope, search, handover
    $("#btn-history-mode").addEventListener("click", () => {
      state.showAllHistory = !state.showAllHistory;
      renderRouterView();
    });
    $("#btn-search-toggle").addEventListener("click", () => {
      $("#handover-drawer").classList.add("is-hidden");
      const hidden = $("#search-drawer").classList.toggle("is-hidden");
      if (!hidden) $("#history-search-input").focus();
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

    // Clean natural-language composer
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

    // Task detail direct follow-up composer (open tasks only)
    const taskChatInput = $("#task-chat-input");
    const resizeTaskComposer = () => {
      taskChatInput.style.height = "auto";
      taskChatInput.style.height = Math.min(taskChatInput.scrollHeight, 180) + "px";
    };
    taskChatInput.addEventListener("input", resizeTaskComposer);

    const submitTaskMessage = async () => {
      if (state.sendingTaskMsg || !state.selectedTaskId) return;
      const msg = taskChatInput.value.trim();
      if (!msg) return;
      state.sendingTaskMsg = true;
      const btn = $("#btn-task-send");
      const prevLabel = btn.textContent;
      btn.disabled = true;
      btn.textContent = "...";
      try {
        await apiFetch(`/api/tasks/${encodeURIComponent(state.selectedTaskId)}/message`, {
          method: "POST",
          json: { message: msg },
        });
        taskChatInput.value = "";
        resizeTaskComposer();
        await loadState(true);
        const sc = $("#task-scroll");
        if (sc) sc.scrollTop = sc.scrollHeight;
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.sendingTaskMsg = false;
        btn.disabled = false;
        btn.textContent = prevLabel;
        taskChatInput.focus();
      }
    };
    $("#task-chat-form").addEventListener("submit", (e) => {
      e.preventDefault();
      submitTaskMessage();
    });
    taskChatInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        submitTaskMessage();
      }
    });

    // Task detail actions (approve / cancel)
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
