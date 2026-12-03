(() => {
  "use strict";

  const state = {
    data: null,
    version: -1,
    activeView: "router",
    detailsShowAll: true,
    showDoneTasks: true,
    selectedTaskId: null,
    selectedTaskDetail: null,
    selectedTaskDiff: null,
    showTaskDiff: false,
    mcpServers: null,
    probingMcp: false,
    imChannels: null,
    wechatLogin: null,
    wechatPollTimer: null,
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

    const views = ["router", "router-details", "task", "skills", "mcp", "im", "memory", "notices"];
    views.forEach((v) => {
      const el = $(`#view-${v}`);
      if (el) el.classList.toggle("is-hidden", v !== viewName);
    });

    $("#nav-router").classList.toggle("is-active", viewName === "router" || viewName === "router-details");
    $$(".sb-nav").forEach((b) => b.classList.toggle("is-active", b.dataset.view === viewName));

    const titles = {
      router: "Router",
      "router-details": "Router Details",
      task: state.selectedTaskId ? `Task ${state.selectedTaskId}` : "Task",
      skills: "Skills",
      mcp: "MCP Servers",
      im: "IM Channels",
      memory: "Memory",
      notices: "Notices",
    };
    $("#mobile-title").textContent = titles[viewName] || "Loom";
    if (viewName === "mcp" && state.mcpServers === null) {
      loadMcp(false);
    }
    if (viewName === "im") {
      loadIm();
    }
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

    $("#sb-skills-cnt").textContent = String(d.skills.length);
    $("#sb-mcp-cnt").textContent = String(d.config.mcpServerCount || 0);
    $("#sb-im-cnt").textContent = String(d.config.imChannelCount || 0);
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
        const st = inlineTaskState(live);
        return `
          <button class="event-row" data-open-task="${escHtml(live.id)}" type="button">
            <span class="status-dot ${escHtml(dotCls)}"></span>
            <span class="event-id">${escHtml(live.id)}</span>
            <span class="event-title">${escHtml(live.title)}</span>
            <span class="event-state ${st.cls}">${escHtml(st.label)} ↗</span>
          </button>`;
      }
    }

    if (name === "skill_copy" || name === "skill_create" || name === "skill_delete") {
      const sid = args.skill_id || "";
      const src = args.source_skill_id || "";
      const title = name === "skill_copy" && src ? `${src} → ${sid}` : sid || resText;
      return `
        <button class="event-row" data-open-skill="${escHtml(sid)}" type="button">
          <span class="event-id">skill</span>
          <span class="event-title is-mono">${escHtml(title)}</span>
          <span class="event-state">↗</span>
        </button>`;
    }

    if (name === "memory_update") {
      const verMatch = resText.match(/v(\d+)/);
      const ver = verMatch ? `v${verMatch[1]}` : "saved";
      return `
        <button class="event-row" data-open-view="memory" type="button">
          <span class="event-id">memory</span>
          <span class="event-title">${escHtml(args.content || resText)}</span>
          <span class="event-state">${escHtml(ver)} ↗</span>
        </button>`;
    }

    return null;
  }

  function inlineTaskState(t) {
    if (t.status === "ready_for_review") return { label: `review v${t.reviewVersion}`, cls: "st-review" };
    if (t.status === "escalated") return { label: "needs input", cls: "st-escalated" };
    if (t.kind === "loop" && t.status === "active") return { label: `loop · ${t.runCount}`, cls: "st-loop" };
    if (t.status === "active") return { label: "active", cls: "" };
    if (t.status === "failed") return { label: "failed", cls: "st-failed" };
    return { label: t.status, cls: "" };
  }

  function renderAttachments(atts) {
    if (!Array.isArray(atts) || atts.length === 0) return "";
    const items = atts
      .map((a) => {
        const isImg = typeof a.mimeType === "string" && a.mimeType.startsWith("image/");
        if (isImg) {
          return `
            <figure class="att-figure">
              <a href="${escHtml(a.url)}" target="_blank" rel="noopener">
                <img class="att-img" src="${escHtml(a.url)}" alt="${escHtml(a.name)}" loading="lazy" />
              </a>
              <figcaption class="att-cap">${escHtml(a.name)} · ${Math.max(1, Math.round((a.sizeBytes || 0) / 1024))} KB</figcaption>
            </figure>`;
        }
        return `<a class="att-link" href="${escHtml(a.url)}" target="_blank" rel="noopener">${escHtml(a.name)}</a>`;
      })
      .join("");
    return `<div class="att-strip">${items}</div>`;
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
          if (entries[i].toolName !== "send_message") {
            group.push(entries[i]);
          }
          i++;
        }
        if (group.length === 0) continue;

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
          const groupAtts = [];
          const inner = fallbackTools
            .map((g) => {
              if (Array.isArray(g.attachments) && g.attachments.length > 0) {
                groupAtts.push(...g.attachments);
              }
              return `
              <div>
                <div class="tool-entry-head">${g.role === "tool_call" ? "call" : "result"} · ${escHtml(g.toolName || "tool")} · #${g.seq}</div>
                <pre class="tool-entry-pre">${escHtml(g.content)}</pre>
                ${renderAttachments(g.attachments)}
              </div>`;
            })
            .join("");
          blocks.push(`
            <details class="tool-group">
              <summary>${escHtml(summaryLabel)}</summary>
              <div class="tool-group-body">${inner}</div>
            </details>${renderAttachments(groupAtts)}`);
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
      } else if (e.role === "assistant" && e.toolName === "thought") {
        if (!isRouter && e.content) {
          blocks.push(`
            <details class="tool-group">
              <summary>Internal thought</summary>
              <div class="tool-group-body"><pre class="tool-entry-pre">${escHtml(e.content)}</pre></div>
            </details>`);
        }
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

    const scrollEl = $("#chat-scroll");
    const wasAtBottom = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 80;

    const entries = d.router.entries || [];
    const visible = entries.filter((e) => e.role !== "handover");

    const stream = $("#chat-stream");
    if (visible.length === 0) {
      stream.innerHTML = `
        <div class="empty-quiet">
          <strong>Loom</strong><br />
          Ask anything directly here. Multi-step work delegates to isolated Tasks.
        </div>`;
    } else {
      stream.innerHTML = renderTranscriptItems(visible, true);
    }

    if (wasAtBottom) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
    }
  }

  // --- Router Details View ---

  function renderRouterDetailsView() {
    const d = state.data;
    if (!d) return;

    const r = d.router;
    const cfg = d.config;
    const entries = r.entries || [];
    const compacted = r.compactedThrough || 0;
    const activeCount = entries.filter((e) => e.seq > compacted).length;
    const handovers = entries.filter((e) => e.role === "handover").slice().reverse();

    const isMeasured = r.lastPromptTokens > 0;
    const liveTok = isMeasured ? r.lastPromptTokens : r.estPromptTokens;
    const cap = cfg.contextSoftCap || 0;
    const pct = cap > 0 ? Math.min(100, Math.round((liveTok / cap) * 100)) : 0;
    const tokSummary = cap > 0
      ? `${fmtTokens(liveTok)} / ${fmtTokens(cap)} (${pct}%) · ${isMeasured ? "measured" : "estimated"}`
      : `${fmtTokens(liveTok)} tok · ${isMeasured ? "measured" : "estimated"}`;

    const modelSummary = [
      cfg.provider,
      cfg.model ? cfg.model : null,
      cfg.decideModel ? `decide: ${cfg.decideModel}` : null,
    ].filter(Boolean).join(" · ");

    const workerSummary = [
      cfg.defaultWorkerBackend,
      cfg.mcpServerCount > 0 ? `${cfg.mcpServerCount} MCP server${cfg.mcpServerCount > 1 ? "s" : ""}` : "no MCP",
    ].join(" · ");

    const windowSummary = `${activeCount} active · ${r.totalEntries} total${compacted > 0 ? ` · archived ≤ #${compacted}` : ""}`;

    const notifySummary = [
      cfg.notifyMacOs ? "macOS" : null,
      cfg.notifyWebhookConfigured ? "webhook" : null,
    ].filter(Boolean).join(" + ") || "off";

    const rows = [
      ["Generation", `GEN ${r.generation}`],
      ["Context tokens", tokSummary],
      ["Transcript window", windowSummary],
      ["Handovers", String(handovers.length)],
      ["Provider / Model", modelSummary],
      ["Default Worker", workerSummary],
      ["Web Search CLI", cfg.searchCli || "auto"],
      ["Notifications", notifySummary],
      ["Data directory", cfg.dataDir || "—"],
    ];

    $("#router-details-kv").innerHTML = rows
      .map(
        ([k, v]) => `
        <div class="kv-row">
          <dt class="kv-key">${escHtml(k)}</dt>
          <dd class="kv-val mono">${escHtml(v)}</dd>
        </div>`
      )
      .join("");

    const hoEl = $("#router-details-handovers");
    if (handovers.length === 0) {
      hoEl.innerHTML = `<div class="muted-note">No handovers yet — currently in Generation ${r.generation}.</div>`;
    } else {
      hoEl.innerHTML = handovers
        .map(
          (e) => `
          <details class="handover-rule">
            <summary>GEN ${e.generation} · archived ≤ #${escHtml(e.toolCallId)}${e.tsMs ? ` · ${fmtTime(e.tsMs)}` : ""}</summary>
            <pre>${escHtml(e.content)}</pre>
          </details>`
        )
        .join("");
    }

    $("#btn-details-scope").textContent = state.detailsShowAll ? "All generations" : "Active window";
    const logEntries = (state.detailsShowAll ? entries : entries.filter((e) => e.seq > compacted || e.role === "handover"))
      .slice()
      .reverse();

    const logEl = $("#router-details-log");
    if (logEntries.length === 0) {
      logEl.innerHTML = `<div class="muted-note">No transcript entries yet.</div>`;
    } else {
      logEl.innerHTML = logEntries
        .map((e) => {
          const archived = compacted > 0 && e.seq <= compacted && e.role !== "handover";
          const roleTag = e.toolName ? `${e.role}:${e.toolName}` : e.role;
          const preview = String(e.content || "").replace(/\s+/g, " ").trim();
          const shortPreview = preview.length > 140 ? preview.slice(0, 140) + "…" : preview;
          return `
            <details class="raw-log-row ${archived ? "is-archived" : ""}">
              <summary>
                <span class="raw-log-meta">G${e.generation} · #${e.seq}</span>
                <span class="raw-log-role">${escHtml(roleTag)}</span>
                <span class="raw-log-preview">${escHtml(shortPreview || "(empty)")}</span>
                <span class="raw-log-time">${archived ? "archived" : (e.tsMs ? fmtTime(e.tsMs) : "")}</span>
              </summary>
              <pre class="raw-log-pre">${escHtml(e.content)}</pre>
            </details>`;
        })
        .join("");
    }
  }

  // --- Task Detail View ---

  async function loadTaskDetail(tid, silent = false) {
    try {
      const switched = state.selectedTaskId !== tid;
      const det = await apiFetch(`/api/tasks/${encodeURIComponent(tid)}`);
      state.selectedTaskId = tid;
      state.selectedTaskDetail = det;
      if (switched) {
        state.showTaskDiff = false;
        state.selectedTaskDiff = null;
      }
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
    const dotCls = t.kind === "loop" && t.status === "active" ? "dot-loop" : `dot-${t.status}`;
    const metaBits = [t.backend, `v${t.version}`];
    if (t.worktreeBranch) metaBits.push(`branch ${t.worktreeBranch}`);
    if (t.cliSessionId) metaBits.push(`session ${t.cliSessionId.slice(0, 12)}`);
    if (t.updatedAtMs) metaBits.push(fmtTime(t.updatedAtMs));

    const headBtns = [];
    if (t.workdir || t.worktreeBranch) {
      headBtns.push(
        `<button class="ghost-btn ${state.showTaskDiff ? "is-active-btn" : ""}" data-task-action="diff" data-tid="${escHtml(t.id)}" type="button">${state.showTaskDiff ? "Hide Diff" : "Diff"}</button>`
      );
    }
    if (t.status === "ready_for_review") {
      headBtns.push(
        `<button class="btn btn-approve btn-sm" data-task-action="approve" data-tid="${escHtml(t.id)}" data-ver="${t.reviewVersion}" type="button">Approve v${t.reviewVersion}</button>`
      );
    }
    if (isOpen) {
      headBtns.push(
        `<button class="ghost-btn ghost-danger" data-task-action="cancel" data-tid="${escHtml(t.id)}" type="button">Cancel</button>`
      );
    }

    $("#task-head").innerHTML = `
      <div class="head-left">
        <span class="status-dot ${escHtml(dotCls)}"></span>
        <span class="head-sub">${escHtml(t.id)}</span>
        <h1 class="head-title">${escHtml(t.title)}</h1>
        <span class="head-sub">${escHtml(metaBits.join(" · "))}</span>
      </div>
      <div class="head-actions">${headBtns.join("")}</div>`;

    let callout = "";
    if (t.status === "active" && t.liveProgress) {
      callout = `
        <div class="task-callout is-live">
          <div class="task-callout-label">Running</div>
          <div class="is-mono">${escHtml(t.liveProgress)}</div>
        </div>`;
    } else if (t.status === "escalated") {
      callout = `
        <div class="task-callout is-escalated">
          <div class="task-callout-label">Needs input</div>
          <div>${escHtml(t.statusDetail)}</div>
        </div>`;
    } else if (t.status === "failed") {
      callout = `
        <div class="task-callout is-failed">
          <div class="task-callout-label">Failed</div>
          <div>${escHtml(t.statusDetail || "Unknown error")}</div>
        </div>`;
    }

    const sentinelLine =
      t.kind === "loop" && t.checkCmd
        ? `<div class="sentinel-line">sentinel · <code>${escHtml(t.checkCmd)}</code>${t.until ? ` · until ${escHtml(t.until)}` : ""}</div>`
        : "";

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

    const entries = sess.entries || [];
    const mainBody =
      entries.length > 0
        ? `<div class="transcript-stack">${renderTranscriptItems(entries, false)}</div>`
        : `<div>
             <div class="section-label">Brief</div>
             <div class="prose-block">${renderRichText(t.content)}</div>
           </div>
           ${
             t.lastResult
               ? `<div>
                    <div class="section-label">Result</div>
                    <div class="prose-block">${renderRichText(t.lastResult)}</div>
                  </div>`
               : ""
           }`;

    const diffBlock =
      state.showTaskDiff && state.selectedTaskDiff && state.selectedTaskDiff.taskId === t.id
        ? renderTaskDiffPanel(state.selectedTaskDiff)
        : "";

    $("#task-body").innerHTML = `
      ${sentinelLine}
      ${callout}
      ${diffBlock}
      ${mainBody}`;
  }

  function renderDiffLines(diffText) {
    if (!diffText) return `<div class="muted-note">Working tree clean (no diff).</div>`;
    return `<pre class="diff-pre">${diffText
      .split("\n")
      .map((line) => {
        const cls = line.startsWith("+++") || line.startsWith("---")
          ? "diff-line-meta"
          : line.startsWith("+")
          ? "diff-line-add"
          : line.startsWith("-")
          ? "diff-line-del"
          : line.startsWith("@@")
          ? "diff-line-hunk"
          : "";
        return `<span class="diff-line ${cls}">${escHtml(line)}</span>`;
      })
      .join("\n")}</pre>`;
  }

  function renderTaskDiffPanel(diff) {
    if (!diff.isGit) {
      return `
        <section class="diff-panel">
          <div class="diff-panel-head">
            <span class="section-label">Git Diff</span>
            <span class="head-sub mono">${escHtml(diff.workdir || "(no workdir)")}</span>
          </div>
          <div class="muted-note">Not a git repository or workdir not set.</div>
        </section>`;
    }
    return `
      <section class="diff-panel">
        <div class="diff-panel-head">
          <span class="section-label">Git Diff · ${escHtml(diff.branch || "HEAD")}</span>
          <span class="head-sub mono">${escHtml(diff.workdir)}</span>
        </div>
        ${diff.status ? `<pre class="diff-stat-pre">${escHtml(diff.status)}</pre>` : ""}
        ${diff.stat ? `<pre class="diff-stat-pre">${escHtml(diff.stat)}</pre>` : ""}
        ${renderDiffLines(diff.diff)}
      </section>`;
  }

  async function loadTaskDiff(tid) {
    try {
      const diff = await apiFetch(`/api/tasks/${encodeURIComponent(tid)}/diff`);
      state.selectedTaskDiff = diff;
      state.showTaskDiff = true;
      renderTaskView();
    } catch (err) {
      showToast(`Diff failed: ${err.message}`, true);
    }
  }

  async function loadMcp(probe = false) {
    state.probingMcp = true;
    const btn = $("#btn-mcp-probe");
    if (btn) {
      btn.disabled = true;
      btn.textContent = probe ? "Probing..." : "Loading...";
    }
    try {
      const res = await apiFetch(`/api/mcp?probe=${probe ? "true" : "false"}`);
      state.mcpServers = res.servers || [];
      if (state.activeView === "mcp") renderMcpView();
    } catch (err) {
      showToast(`MCP load failed: ${err.message}`, true);
    } finally {
      state.probingMcp = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Probe Tools";
      }
    }
  }

  function stopWeChatPoll() {
    if (state.wechatPollTimer) {
      clearInterval(state.wechatPollTimer);
      state.wechatPollTimer = null;
    }
  }

  function renderWeChatQrCard() {
    const box = $("#im-wechat-qr");
    if (!box) return;
    const wl = state.wechatLogin;
    if (!wl) {
      box.classList.add("is-hidden");
      box.innerHTML = "";
      return;
    }
    box.classList.remove("is-hidden");
    const stText =
      wl.status === "confirmed"
        ? `Connected (${wl.wechatId || wl.channelName})`
        : wl.status === "scaned"
        ? "QR scanned — tap Confirm in WeChat..."
        : wl.status === "expired"
        ? "QR expired — click Connect WeChat to retry"
        : "Waiting for WeChat scan...";
    const dotCls =
      wl.status === "confirmed" ? "dot-ok" : wl.status === "expired" ? "dot-failed" : "dot-active";
    box.innerHTML = `
      <section class="mcp-card">
        <div class="mcp-card-head">
          <div class="head-left">
            <span class="status-dot ${dotCls}"></span>
            <strong class="mcp-srv-name">WeChat Personal iLink Login (${escHtml(wl.channelName)})</strong>
          </div>
          <button id="btn-wechat-qr-close" class="ghost-btn" type="button">Close</button>
        </div>
        <div class="muted-note">${escHtml(stText)}</div>
        ${
          wl.status !== "confirmed" && wl.qrcodeUrl
            ? `<div class="mcp-cmd mono" style="margin-top:8px;">
                 <a href="${escHtml(wl.qrcodeUrl)}" target="_blank" rel="noopener noreferrer">${escHtml(wl.qrcodeUrl)}</a>
               </div>`
            : ""
        }
      </section>`;
  }

  async function startWeChatConnect() {
    stopWeChatPoll();
    const btn = $("#btn-wechat-connect");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Starting...";
    }
    try {
      const res = await apiFetch("/api/im/wechat/login/start", { method: "POST", json: { channel_name: "wechat" } });
      state.wechatLogin = {
        channelName: res.channelName || "wechat",
        qrcode: res.qrcode,
        qrcodeUrl: res.qrcodeUrl,
        loginBaseUrl: res.loginBaseUrl,
        status: "wait",
        wechatId: "",
      };
      renderWeChatQrCard();
      state.wechatPollTimer = setInterval(async () => {
        const cur = state.wechatLogin;
        if (!cur) return stopWeChatPoll();
        try {
          const p = await apiFetch("/api/im/wechat/login/poll", {
            method: "POST",
            json: {
              channel_name: cur.channelName,
              qrcode: cur.qrcode,
              login_base_url: cur.loginBaseUrl,
            },
          });
          cur.status = p.status || "wait";
          if (p.loginBaseUrl) cur.loginBaseUrl = p.loginBaseUrl;
          if (p.wechatId) cur.wechatId = p.wechatId;
          renderWeChatQrCard();
          if (cur.status === "confirmed") {
            stopWeChatPoll();
            showToast("WeChat connected!");
            await loadState(true);
            await loadIm();
          } else if (cur.status === "expired" || cur.status === "verify_code_blocked") {
            stopWeChatPoll();
          }
        } catch (err) {
          stopWeChatPoll();
          showToast(`WeChat poll failed: ${err.message}`, true);
        }
      }, 2200);
    } catch (err) {
      showToast(`WeChat login start failed: ${err.message}`, true);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Connect WeChat";
      }
    }
  }

  async function loadIm() {
    try {
      const res = await apiFetch("/api/im");
      state.imChannels = res.channels || [];
      if (state.activeView === "im") renderImView();
    } catch (err) {
      showToast(`IM load failed: ${err.message}`, true);
    }
  }

  function renderImView() {
    const el = $("#im-list");
    if (!el) return;
    const list = state.imChannels;
    if (list === null) {
      el.innerHTML = `<div class="empty-quiet">Loading IM channels...</div>`;
      return;
    }
    if (list.length === 0) {
      el.innerHTML = `
        <div class="empty-quiet">
          No <code>[[im_channels]]</code> configured in <code>loom.toml</code> yet.<br />
          Add a Telegram, Slack Socket Mode, WeCom WS, Feishu, or Webhook block to talk to Loom from any IM.
        </div>`;
      return;
    }
    el.innerHTML = list
      .map((ch) => {
        const isLive = ch.status === "polling" || ch.status === "connected" || ch.status === "webhook_ready";
        const dotCls = !ch.enabled ? "dot-cancelled" : isLive ? "dot-ok" : ch.status === "error" ? "dot-failed" : "dot-active";
        const accessLabel = ch.allowAll ? "allow_all" : `${ch.allowedCount} allowed chat${ch.allowedCount === 1 ? "" : "s"}`;
        const meta = `${ch.platform} · ${ch.mode} · ${ch.status} · rx ${ch.rxCount} / tx ${ch.txCount} · ${accessLabel}`;
        const endpointHint =
          ch.platform === "feishu"
            ? `POST /api/im/feishu/${ch.name}`
            : ch.platform === "webhook"
            ? `POST /api/im/webhook/${ch.name}`
            : `outbound (${ch.mode}, zero public IP)`;
        const errHtml = ch.lastError ? `<div class="mcp-err">${escHtml(ch.lastError)}</div>` : "";
        return `
          <section class="mcp-card">
            <div class="mcp-card-head">
              <div class="head-left">
                <span class="status-dot ${dotCls}"></span>
                <strong class="mcp-srv-name">${escHtml(ch.name)}</strong>
              </div>
              <span class="sb-meta">${escHtml(meta)}</span>
            </div>
            <div class="mcp-cmd mono">${escHtml(endpointHint)}</div>
            ${errHtml}
          </section>`;
      })
      .join("");
  }

  function renderMcpView() {
    const el = $("#mcp-list");
    if (!el) return;
    const list = state.mcpServers;
    if (list === null) {
      el.innerHTML = `<div class="empty-quiet">Loading MCP server status...</div>`;
      return;
    }
    if (list.length === 0) {
      el.innerHTML = `<div class="empty-quiet">No <code>[[mcp_servers]]</code> configured in <code>loom.toml</code> yet.</div>`;
      return;
    }
    el.innerHTML = list
      .map((srv) => {
        const cmdLine = [srv.command, ...(srv.args || [])].join(" ");
        const dotCls = srv.running ? "dot-ok" : srv.error ? "dot-failed" : "dot-cancelled";
        const badge = srv.running ? `running · ${srv.toolCount} tools` : srv.error ? "error" : "idle (click Probe Tools)";
        const toolsHtml =
          (srv.tools || []).length > 0
            ? `<div class="mcp-tool-list">${srv.tools
                .map(
                  (t) => `
                  <div class="mcp-tool-row">
                    <code class="mcp-tool-name">${escHtml(t.qualifiedName)}</code>
                    <span class="mcp-tool-desc">${escHtml(t.description)}</span>
                  </div>`
                )
                .join("")}</div>`
            : "";
        const errHtml = srv.error ? `<div class="mcp-err">${escHtml(srv.error)}</div>` : "";
        return `
          <section class="mcp-card">
            <div class="mcp-card-head">
              <div class="head-left">
                <span class="status-dot ${dotCls}"></span>
                <strong class="mcp-srv-name">${escHtml(srv.name)}</strong>
              </div>
              <span class="sb-meta">${escHtml(badge)}</span>
            </div>
            <div class="mcp-cmd mono">${escHtml(cmdLine)}</div>
            ${errHtml}
            ${toolsHtml}
          </section>`;
      })
      .join("");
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
    else if (state.activeView === "router-details") renderRouterDetailsView();
    else if (state.activeView === "task") renderTaskView();
    else if (state.activeView === "skills") renderSkillsView();
    else if (state.activeView === "mcp") renderMcpView();
    else if (state.activeView === "im") renderImView();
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
    $("#chat-stream").addEventListener("click", onDelegatedNav);

    // Router details & search
    $("#btn-router-details").addEventListener("click", () => setView("router-details"));
    $("#btn-router-back").addEventListener("click", () => setView("router"));

    $("#btn-search-toggle").addEventListener("click", () => {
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
        const hits = (res.entries || []).filter((h) => h.role !== "handover");
        box.classList.remove("is-hidden");
        box.innerHTML =
          hits.length === 0
            ? `<div class="muted-note">No matches for "${escHtml(q)}".</div>`
            : hits
                .map((h) => {
                  const who = h.role === "user" ? "You" : h.role === "assistant" ? "Loom" : h.toolName || h.role;
                  const meta = [h.tsMs ? fmtTime(h.tsMs) : null, who].filter(Boolean).join(" · ");
                  return `
                <div class="search-hit">
                  <div class="search-hit-meta">${escHtml(meta)}</div>
                  <div>${escHtml(h.content.slice(0, 240))}</div>
                </div>`;
                })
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

    $("#detail-handover-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const inp = $("#detail-handover-note");
      const note = inp.value.trim();
      try {
        const rec = await apiFetch("/api/handover", { method: "POST", json: { note: note || null } });
        inp.value = "";
        showToast(`Started Generation ${rec.generation}`);
        await loadState(true);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $("#btn-details-scope").addEventListener("click", () => {
      state.detailsShowAll = !state.detailsShowAll;
      renderRouterDetailsView();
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
      if (action === "diff") {
        if (state.showTaskDiff && state.selectedTaskDiff && state.selectedTaskDiff.taskId === tid) {
          state.showTaskDiff = false;
          renderTaskView();
        } else {
          await loadTaskDiff(tid);
        }
      } else if (action === "approve") {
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

    // MCP Probe & IM Refresh / WeChat QR Connect
    $("#btn-mcp-probe").addEventListener("click", () => loadMcp(true));
    $("#btn-im-refresh").addEventListener("click", () => loadIm());
    $("#btn-wechat-connect").addEventListener("click", () => startWeChatConnect());
    $("#im-wechat-qr").addEventListener("click", (e) => {
      if (e.target.id === "btn-wechat-qr-close") {
        stopWeChatPoll();
        state.wechatLogin = null;
        renderWeChatQrCard();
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
