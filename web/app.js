(() => {
  "use strict";

  const state = {
    data: null,
    version: -1,
    activeView: "workspace",
    chatScope: "live",
    taskFilter: "all",
    selectedTaskId: null,
    selectedTaskDetail: null,
    selectedSkillId: null,
    creatingSkill: false,
    sendingChat: false,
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
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    return `${hh}:${mm}:${ss}`;
  }

  function fmtTokens(n) {
    const v = Number(n || 0);
    if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
    return String(v);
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
        const safe = escHtml(parts[i]).replace(/`([^`\n]+)`/g, "<code>$1</code>");
        out += safe;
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
    state.toastTimer = setTimeout(() => {
      el.classList.add("is-hidden");
    }, 3400);
  }

  async function apiFetch(path, opts = {}) {
    const headers = Object.assign({}, opts.headers || {});
    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json";
    }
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
      const errMsg = (payload && (payload.error || payload.message)) || `HTTP ${resp.status}`;
      throw new Error(errMsg);
    }
    return payload;
  }

  function setConnBadge(label, isErr = false) {
    const pill = $("#conn-badge");
    $("#conn-label").textContent = label;
    pill.classList.toggle("is-error", isErr);
  }

  // --- Data Sync ---

  async function loadState(force = false) {
    try {
      const data = await apiFetch("/api/state");
      const changed = force || data.version !== state.version;
      state.data = data;
      state.version = data.version;
      if (changed) {
        renderAll();
      }
      if (state.selectedTaskId) {
        await loadTaskDetail(state.selectedTaskId, true);
      }
    } catch (err) {
      setConnBadge("OFFLINE", true);
      if (force) showToast(`Sync failed: ${err.message}`, true);
    }
  }

  async function pollVersion() {
    try {
      const v = await apiFetch("/api/version");
      if (v && typeof v.version === "number" && v.version !== state.version) {
        await loadState(true);
      }
    } catch (_) {
      // transient poll error ignored until next tick
    }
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
        es.onopen = () => setConnBadge("SSE", false);
        es.addEventListener("state", (ev) => {
          try {
            const payload = JSON.parse(ev.data);
            if (payload && payload.version !== state.version) {
              loadState(true);
            }
          } catch (_) {
            loadState(true);
          }
        });
        es.onerror = () => {
          es.close();
          state.sse = null;
          setConnBadge("POLL", false);
          setTimeout(connectSse, 4000);
        };
      };
      connectSse();
    } else {
      setConnBadge("POLL", false);
    }

    setInterval(pollVersion, 2200);
  }

  // --- Topbar & View Switching ---

  function switchView(viewName) {
    state.activeView = viewName;
    $$(".nav-tab").forEach((btn) => {
      const active = btn.dataset.view === viewName;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    $("#view-workspace").classList.toggle("is-hidden", viewName !== "workspace");
    $("#view-skills").classList.toggle("is-hidden", viewName !== "skills");
    $("#view-memory").classList.toggle("is-hidden", viewName !== "memory");
    $("#view-notices").classList.toggle("is-hidden", viewName !== "notices");
    renderAll();
  }

  function renderTopbar() {
    const d = state.data;
    if (!d) return;
    const modelLabel = d.config.model ? `${d.config.provider} · ${d.config.model}` : d.config.provider;
    $("#cfg-badge").textContent = modelLabel;

    const liveTokens = d.router.lastPromptTokens > 0 ? d.router.lastPromptTokens : d.router.estPromptTokens;
    const cap = d.config.contextSoftCap || 120000;
    const pct = Math.min(100, Math.round((liveTokens / cap) * 100));
    $("#gen-badge").textContent = `GEN ${d.router.generation}`;
    $("#token-label").textContent = `${fmtTokens(liveTokens)} / ${fmtTokens(cap)}`;
    const bar = $("#token-bar");
    bar.style.width = `${pct}%`;
    bar.classList.toggle("is-warn", pct >= 75);

    const needsAction = d.tasks.filter(
      (t) => t.status === "escalated" || t.status === "ready_for_review"
    ).length;
    const actBadge = $("#tab-action-count");
    actBadge.textContent = String(needsAction);
    actBadge.classList.toggle("is-hidden", needsAction === 0);
    actBadge.classList.toggle("is-alert", needsAction > 0);

    $("#tab-skills-count").textContent = String(d.skills.length);
    $("#tab-mem-ver").textContent = `v${d.memory.version}`;
    $("#tab-notices-count").textContent = String(d.notices.length);
  }

  // --- Router Chat Rendering ---

  function renderChat() {
    const d = state.data;
    if (!d) return;
    const el = $("#chat-stream");
    const wasAtBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;

    const entries = d.router.entries || [];
    const compactedThrough = d.router.compactedThrough || 0;
    const visible =
      state.chatScope === "live"
        ? entries.filter((e) => e.seq > compactedThrough || e.role === "handover")
        : entries;

    if (visible.length === 0) {
      el.innerHTML = `
        <div class="empty-state">
          <strong>Sessionless Router is ready (GEN ${d.router.generation}).</strong><br />
          Ask a quick question directly, or delegate multi-step work into isolated Worker Tasks.<br />
          Worker tool logs stay inside each Task transcript and never clutter this stream.
        </div>`;
      return;
    }

    const html = visible
      .map((e) => {
        if (e.role === "handover") {
          return `
            <details class="handover-divider">
              <summary>
                <span>GENERATION ${e.generation} · ZERO-LLM HANDOVER (${escHtml(e.toolName || "afresh")})</span>
                <span>ARCHIVED ≤ #${escHtml(e.toolCallId)}</span>
              </summary>
              <pre>${escHtml(e.content)}</pre>
            </details>`;
        }
        if (e.role === "tool_call" || e.role === "tool_result") {
          const tag = e.role === "tool_call" ? "TOOL CALL" : "TOOL RESULT";
          const preview = String(e.content || "").replace(/\s+/g, " ").slice(0, 72);
          return `
            <details class="tool-strip">
              <summary>
                <span>${tag} · <strong>${escHtml(e.toolName || "tool")}</strong> · ${escHtml(preview)}</span>
                <span>#${e.seq}</span>
              </summary>
              <pre>${escHtml(e.content)}</pre>
            </details>`;
        }
        const roleLabel = e.role === "user" ? "USER" : e.role === "assistant" ? "ROUTER" : "SYSTEM";
        const cls = e.role === "user" ? "msg-user" : e.role === "assistant" ? "msg-assistant" : "msg-system";
        return `
          <article class="msg-card ${cls}">
            <div class="msg-meta">
              <span class="msg-role">${roleLabel}</span>
              <span>GEN ${e.generation} · #${e.seq}${e.tsMs ? " · " + fmtTime(e.tsMs) : ""}</span>
            </div>
            <div class="msg-body">${renderRichText(e.content)}</div>
          </article>`;
      })
      .join("");

    el.innerHTML = html;
    if (wasAtBottom) {
      el.scrollTop = el.scrollHeight;
    }
  }

  // --- Task Kanban & Inspector ---

  function taskSortScore(t) {
    if (t.status === "escalated") return 0;
    if (t.status === "ready_for_review") return 1;
    if (t.status === "active") return 2;
    if (t.status === "failed") return 3;
    if (t.status === "completed") return 4;
    return 5;
  }

  function statusBadgeText(t) {
    if (t.status === "ready_for_review") return `REVIEW v${t.reviewVersion}`;
    if (t.status === "escalated") return "NEEDS INPUT";
    if (t.status === "active") return "ACTIVE";
    if (t.status === "completed") return "COMPLETED";
    if (t.status === "failed") return "FAILED";
    return "CANCELLED";
  }

  function renderTasks() {
    const d = state.data;
    if (!d) return;
    const tasks = d.tasks || [];

    const counts = {
      all: tasks.length,
      needs_action: tasks.filter((t) => t.status === "escalated" || t.status === "ready_for_review").length,
      active: tasks.filter((t) => t.status === "active").length,
      review: tasks.filter((t) => t.status === "ready_for_review").length,
      done: tasks.filter((t) => t.status === "completed" || t.status === "failed" || t.status === "cancelled").length,
      loops: tasks.filter((t) => t.kind === "loop").length,
    };

    Object.entries(counts).forEach(([k, v]) => {
      const span = document.querySelector(`[data-fc="${k}"]`);
      if (span) span.textContent = String(v);
    });

    const listEl = $("#task-list");
    const detailEl = $("#task-detail");

    if (state.selectedTaskId && state.selectedTaskDetail) {
      listEl.classList.add("is-hidden");
      detailEl.classList.remove("is-hidden");
      renderTaskDetail();
      return;
    }

    detailEl.classList.add("is-hidden");
    listEl.classList.remove("is-hidden");

    const filtered = tasks
      .filter((t) => {
        if (state.taskFilter === "needs_action") return t.status === "escalated" || t.status === "ready_for_review";
        if (state.taskFilter === "active") return t.status === "active";
        if (state.taskFilter === "review") return t.status === "ready_for_review";
        if (state.taskFilter === "done") return t.status === "completed" || t.status === "failed" || t.status === "cancelled";
        if (state.taskFilter === "loops") return t.kind === "loop";
        return true;
      })
      .sort((a, b) => {
        const diff = taskSortScore(a) - taskSortScore(b);
        if (diff !== 0) return diff;
        return Number(b.updatedAtMs || 0) - Number(a.updatedAtMs || 0);
      });

    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="empty-state">No tasks in this view. Send <code>task: ...</code> in Router or click <strong>+ New Task</strong>.</div>`;
      return;
    }

    listEl.innerHTML = filtered
      .map((t) => {
        const loopBadge =
          t.kind === "loop"
            ? `<span class="badge badge-loop">LOOP · ${t.runCount}${t.maxRuns > 0 ? "/" + t.maxRuns : ""}</span>`
            : "";

        const escalationBlock =
          t.status === "escalated"
            ? `
            <div class="task-escalation">
              <div class="escalation-q">Worker needs input: ${escHtml(t.statusDetail || "Please respond to resume.")}</div>
              <div class="escalation-reply-row">
                <input type="text" class="input input-sm flex-1" data-reply-input="${escHtml(t.id)}" placeholder="Type your answer to resume this Worker..." />
                <button class="btn btn-escalate btn-sm" data-action="reply" data-tid="${escHtml(t.id)}">Reply &amp; Resume</button>
              </div>
            </div>`
            : "";

        const failBlock =
          t.status === "failed" && t.statusDetail
            ? `<div class="task-result"><strong>Failure:</strong> ${escHtml(t.statusDetail)}</div>`
            : "";

        const resultBlock = t.lastResult
          ? `<div class="task-result"><strong>Latest Result:</strong> ${escHtml(t.lastResult.slice(0, 320))}${t.lastResult.length > 320 ? "…" : ""}</div>`
          : "";

        const loopCmd =
          t.kind === "loop" && t.checkCmd
            ? `<div class="mono-muted">sentinel: <code>${escHtml(t.checkCmd)}</code></div>`
            : "";

        const approveBtn =
          t.status === "ready_for_review"
            ? `<button class="btn btn-approve btn-sm" data-action="approve" data-tid="${escHtml(t.id)}" data-ver="${t.reviewVersion}">Approve v${t.reviewVersion}</button>`
            : "";

        const cancelBtn =
          t.status === "active" || t.status === "escalated" || t.status === "ready_for_review"
            ? `<button class="btn btn-danger btn-sm" data-action="cancel" data-tid="${escHtml(t.id)}">Cancel</button>`
            : "";

        return `
          <article class="task-card st-${escHtml(t.status)}">
            <div class="task-card-top">
              <div class="task-title-line">
                <span class="task-id">${escHtml(t.id)}</span>
                <span class="task-title">${escHtml(t.title)}</span>
              </div>
              <div class="task-badges">
                ${loopBadge}
                <span class="badge badge-${escHtml(t.status)}">${statusBadgeText(t)}</span>
              </div>
            </div>
            <div class="task-brief">${escHtml(t.content.slice(0, 220))}${t.content.length > 220 ? "…" : ""}</div>
            ${loopCmd}
            ${escalationBlock}
            ${failBlock}
            ${resultBlock}
            <div class="task-meta-line">
              <span class="mono-muted">${escHtml(t.backend)}${t.workdir ? " · " + escHtml(t.workdir) : ""} · v${t.version}${t.updatedAtMs ? " · " + fmtTime(t.updatedAtMs) : ""}</span>
              <div class="task-actions">
                ${approveBtn}
                ${cancelBtn}
                <button class="btn btn-sm" data-action="inspect" data-tid="${escHtml(t.id)}">Transcript</button>
              </div>
            </div>
          </article>`;
      })
      .join("");
  }

  async function loadTaskDetail(tid, silent = false) {
    try {
      const detail = await apiFetch(`/api/tasks/${encodeURIComponent(tid)}`);
      state.selectedTaskId = tid;
      state.selectedTaskDetail = detail;
      renderTasks();
    } catch (err) {
      if (!silent) showToast(`Failed to load task ${tid}: ${err.message}`, true);
    }
  }

  function renderTaskDetail() {
    const det = state.selectedTaskDetail;
    if (!det) return;
    const t = det.task;
    const sess = det.session;
    const el = $("#task-detail");

    const approveBtn =
      t.status === "ready_for_review"
        ? `<button class="btn btn-approve btn-sm" data-action="approve" data-tid="${escHtml(t.id)}" data-ver="${t.reviewVersion}">Approve v${t.reviewVersion}</button>`
        : "";

    const escalationBlock =
      t.status === "escalated"
        ? `
        <div class="task-escalation">
          <div class="escalation-q">Worker needs input: ${escHtml(t.statusDetail)}</div>
          <div class="escalation-reply-row">
            <input type="text" class="input input-sm flex-1" data-reply-input="${escHtml(t.id)}" placeholder="Type your answer to resume this Worker..." />
            <button class="btn btn-escalate btn-sm" data-action="reply" data-tid="${escHtml(t.id)}">Reply &amp; Resume</button>
          </div>
        </div>`
        : "";

    const entriesHtml =
      (sess.entries || []).length === 0
        ? `<div class="empty-state">No isolated transcript entries recorded yet for <code>${escHtml(sess.sessionId)}</code>.</div>`
        : sess.entries
            .map((e) => {
              if (e.role === "tool_call" || e.role === "tool_result") {
                return `
                  <details class="tool-strip">
                    <summary>
                      <span>${e.role === "tool_call" ? "TOOL CALL" : "TOOL RESULT"} · <strong>${escHtml(e.toolName)}</strong></span>
                      <span>#${e.seq}</span>
                    </summary>
                    <pre>${escHtml(e.content)}</pre>
                  </details>`;
              }
              return `
                <article class="msg-card ${e.role === "user" ? "msg-user" : "msg-assistant"}">
                  <div class="msg-meta">
                    <span class="msg-role">${escHtml(e.role)}</span>
                    <span>#${e.seq}${e.tsMs ? " · " + fmtTime(e.tsMs) : ""}</span>
                  </div>
                  <div class="msg-body">${renderRichText(e.content)}</div>
                </article>`;
            })
            .join("");

    el.innerHTML = `
      <div class="detail-topbar">
        <button class="btn btn-sm" data-action="back-to-board">← Back to Board</button>
        <div class="task-badges">
          <span class="task-id">${escHtml(t.id)}</span>
          <span class="badge badge-${escHtml(t.status)}">${statusBadgeText(t)}</span>
          ${approveBtn}
        </div>
      </div>

      <div class="detail-box">
        <div class="task-title">${escHtml(t.title)}</div>
        <div class="detail-kv">
          <span class="detail-k">Kind</span><span>${escHtml(t.kind)}${t.kind === "loop" ? ` (runs=${t.runCount}, max=${t.maxRuns})` : ""}</span>
          <span class="detail-k">Backend</span><span class="mono">${escHtml(t.backend)}</span>
          <span class="detail-k">Version</span><span class="mono">v${t.version}</span>
          ${t.workdir ? `<span class="detail-k">Workdir</span><span class="mono">${escHtml(t.workdir)}</span>` : ""}
          ${t.checkCmd ? `<span class="detail-k">Sentinel</span><span class="mono">${escHtml(t.checkCmd)}</span>` : ""}
          ${t.until ? `<span class="detail-k">Until</span><span>${escHtml(t.until)}</span>` : ""}
        </div>
        <div class="task-brief"><strong>Brief:</strong>\n${escHtml(t.content)}</div>
        ${t.lastResult ? `<div class="task-result"><strong>Latest Result:</strong>\n${escHtml(t.lastResult)}</div>` : ""}
        ${escalationBlock}
      </div>

      <div class="pane-title-row">
        <h3 class="pane-title">Isolated Worker Transcript (<code>${escHtml(sess.sessionId)}</code> · GEN ${sess.generation})</h3>
        <span class="mono-muted">${(sess.entries || []).length} entries</span>
      </div>
      <div class="transcript-list">${entriesHtml}</div>
    `;
  }

  // --- Skills View ---

  function formatSkillFrontmatter(sk) {
    return `---\nname: ${sk.name}\ndescription: ${sk.description}\nactivation: ${sk.activation}\n---\n${sk.body}\n`;
  }

  function renderSkills() {
    const d = state.data;
    if (!d) return;
    const skills = d.skills || [];
    const listEl = $("#skill-list");

    if (!state.creatingSkill && (!state.selectedSkillId || !skills.some((s) => s.id === state.selectedSkillId))) {
      state.selectedSkillId = skills.length > 0 ? skills[0].id : null;
    }

    listEl.innerHTML = skills
      .map((sk) => {
        const selected = !state.creatingSkill && state.selectedSkillId === sk.id;
        return `
          <button class="skill-item ${selected ? "is-selected" : ""}" data-skill-id="${escHtml(sk.id)}">
            <div class="skill-item-top">
              <span class="skill-item-id">${escHtml(sk.id)}</span>
              <span class="mono-pill">${sk.editable ? "USER·RW" : "BUILTIN·RO"}</span>
            </div>
            <div class="skill-item-top">
              <span class="skill-item-desc">${escHtml(sk.description || "(no description)")}</span>
              <span class="badge ${sk.activation === "per-message" ? "badge-loop" : "badge-completed"}">${escHtml(sk.activation)}</span>
            </div>
          </button>`;
      })
      .join("");

    const pane = $("#skill-editor-pane");
    if (state.creatingSkill) {
      pane.innerHTML = `
        <div class="pane-title-row">
          <h3 class="pane-title">Create New Editable User Skill</h3>
          <button class="btn btn-sm" id="btn-cancel-new-skill">Cancel</button>
        </div>
        <form id="create-skill-form" class="form-grid">
          <div class="form-row-2">
            <label class="field">
              <span class="field-label">Skill ID ([a-z0-9_-])</span>
              <input id="sk-new-id" type="text" class="input mono-input" required placeholder="e.g. code-review" />
            </label>
            <label class="field">
              <span class="field-label">Activation Mode</span>
              <select id="sk-new-act" class="select">
                <option value="regular">regular (always in prompt)</option>
                <option value="per-message">per-message (miniskill)</option>
              </select>
            </label>
          </div>
          <label class="field">
            <span class="field-label">Display Name</span>
            <input id="sk-new-name" type="text" class="input" required placeholder="Code Review Checklist" />
          </label>
          <label class="field">
            <span class="field-label">Description (required for per-message keyword matching)</span>
            <input id="sk-new-desc" type="text" class="input" placeholder="PR review, 代码审查, diff, refactor" />
          </label>
          <label class="field">
            <span class="field-label">Body (Markdown instructions)</span>
            <textarea id="sk-new-body" class="code-editor" placeholder="Write concise operational rules..."></textarea>
          </label>
          <div class="form-footer">
            <button type="submit" class="btn btn-primary">Create Skill</button>
          </div>
        </form>`;
      return;
    }

    const sk = skills.find((s) => s.id === state.selectedSkillId);
    if (!sk) {
      pane.innerHTML = `<div class="empty-state">Select a skill or click <strong>+ New Skill</strong>.</div>`;
      return;
    }

    if (!sk.editable) {
      pane.innerHTML = `
        <div class="pane-title-row">
          <div>
            <h3 class="pane-title">${escHtml(sk.name)} <span class="mono-pill">BUILTIN · READ-ONLY</span></h3>
            <div class="mono-muted">${escHtml(sk.path)}</div>
          </div>
          <span class="badge badge-completed">${escHtml(sk.activation)}</span>
        </div>
        <textarea class="code-editor" readonly>${escHtml(formatSkillFrontmatter(sk))}</textarea>
        <div class="detail-box">
          <div class="mono-strong">COPY-ON-WRITE CUSTOMIZATION</div>
          <div class="pane-sub">Built-in skills are read-only. Copy into your editable user layer to customize.</div>
          <form id="cow-skill-form" class="search-row" data-src="${escHtml(sk.id)}">
            <input id="cow-new-id" type="text" class="input input-sm mono-input" required value="my-${escHtml(sk.id)}" placeholder="new-skill-id" />
            <input id="cow-new-name" type="text" class="input input-sm" value="${escHtml(sk.name)} (custom)" placeholder="Display name" />
            <button type="submit" class="btn btn-primary btn-sm">Copy to User Layer</button>
          </form>
        </div>`;
    } else {
      pane.innerHTML = `
        <div class="pane-title-row">
          <div>
            <h3 class="pane-title">${escHtml(sk.name)} <span class="mono-pill">USER · WRITABLE</span></h3>
            <div class="mono-muted">${escHtml(sk.path)}</div>
          </div>
          <button class="btn btn-danger btn-sm" id="btn-delete-skill" data-sid="${escHtml(sk.id)}">Delete Skill</button>
        </div>
        <textarea id="sk-edit-raw" class="code-editor">${escHtml(formatSkillFrontmatter(sk))}</textarea>
        <div class="editor-footer">
          <span class="mono-muted">Frontmatter validated on save; hot-reloaded on next Router/Worker turn.</span>
          <button class="btn btn-primary" id="btn-save-skill" data-sid="${escHtml(sk.id)}">Save SKILL.md</button>
        </div>`;
    }
  }

  // --- Memory & Notices Views ---

  function renderMemory() {
    const d = state.data;
    if (!d) return;
    $("#memory-meta").textContent = `v${d.memory.version}${d.memory.updatedAtMs ? " · updated " + fmtTime(d.memory.updatedAtMs) : ""}`;
    const ta = $("#memory-textarea");
    if (document.activeElement !== ta) {
      ta.value = d.memory.content || "";
    }
  }

  function renderNotices() {
    const d = state.data;
    if (!d) return;
    const el = $("#notice-list");
    const notices = d.notices || [];
    if (notices.length === 0) {
      el.innerHTML = `<div class="empty-state">No background daemon notifications recorded yet.</div>`;
      return;
    }
    el.innerHTML = notices
      .slice()
      .reverse()
      .map((n) => {
        const badgeCls =
          n.kind === "error"
            ? "badge-failed"
            : n.kind === "watchdog"
            ? "badge-escalated"
            : n.kind === "loop"
            ? "badge-loop"
            : "badge-ready_for_review";
        return `
          <div class="notice-row">
            <span class="notice-time">${n.tsMs ? fmtTime(n.tsMs) : "--:--:--"}</span>
            <span class="badge ${badgeCls}">${escHtml(n.kind)}</span>
            <span class="notice-msg">${escHtml(n.message)}</span>
          </div>`;
      })
      .join("");
  }

  function renderAll() {
    renderTopbar();
    if (state.activeView === "workspace") {
      renderChat();
      renderTasks();
    } else if (state.activeView === "skills") {
      renderSkills();
    } else if (state.activeView === "memory") {
      renderMemory();
    } else if (state.activeView === "notices") {
      renderNotices();
    }
  }

  // --- Event Handlers ---

  function bindEvents() {
    // Theme toggle
    const savedTheme = localStorage.getItem("loom_theme");
    if (savedTheme === "dark" || savedTheme === "light") {
      document.documentElement.setAttribute("data-theme", savedTheme);
    }
    $("#btn-theme").addEventListener("click", () => {
      const cur = document.documentElement.getAttribute("data-theme") || "light";
      const next = cur === "light" ? "dark" : "light";
      document.documentElement.setAttribute("data-theme", next);
      localStorage.setItem("loom_theme", next);
    });

    // View tabs
    $$(".nav-tab").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });

    // Chat scope
    $$(".seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.chatScope = btn.dataset.scope;
        $$(".seg-btn").forEach((b) => b.classList.toggle("is-active", b === btn));
        renderChat();
      });
    });

    // History search
    const runHistorySearch = async () => {
      const q = $("#history-search-input").value.trim();
      const box = $("#history-results");
      if (!q) {
        box.classList.add("is-hidden");
        $("#btn-history-clear").classList.add("is-hidden");
        return;
      }
      try {
        const res = await apiFetch(`/api/history/search?q=${encodeURIComponent(q)}`);
        $("#btn-history-clear").classList.remove("is-hidden");
        box.classList.remove("is-hidden");
        const hits = res.entries || [];
        if (hits.length === 0) {
          box.innerHTML = `<div class="mono-muted">No matches across archived &amp; live history for "${escHtml(q)}".</div>`;
        } else {
          box.innerHTML =
            `<div class="mono-strong">${hits.length} MATCH(ES) FOR "${escHtml(q)}"</div>` +
            hits
              .map(
                (h) => `
              <div class="history-hit">
                <div class="history-hit-meta">GEN ${h.generation} · #${h.seq} · ${escHtml(h.role)}</div>
                <div>${escHtml(h.content.slice(0, 260))}</div>
              </div>`
              )
              .join("");
        }
      } catch (err) {
        showToast(`History search failed: ${err.message}`, true);
      }
    };
    $("#btn-history-search").addEventListener("click", runHistorySearch);
    $("#history-search-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        runHistorySearch();
      }
    });
    $("#btn-history-clear").addEventListener("click", () => {
      $("#history-search-input").value = "";
      $("#history-results").classList.add("is-hidden");
      $("#btn-history-clear").classList.add("is-hidden");
    });

    // Composer shortcuts
    $$(".chip").forEach((ch) => {
      ch.addEventListener("click", () => {
        const ta = $("#chat-input");
        ta.value = ch.dataset.prefix + ta.value;
        ta.focus();
      });
    });

    // Send chat message
    const submitChat = async () => {
      if (state.sendingChat) return;
      const ta = $("#chat-input");
      const msg = ta.value.trim();
      if (!msg) return;
      state.sendingChat = true;
      const btn = $("#btn-chat-send");
      btn.disabled = true;
      btn.textContent = "Routing...";
      try {
        await apiFetch("/api/chat", { method: "POST", json: { message: msg } });
        ta.value = "";
        await loadState(true);
      } catch (err) {
        showToast(`Router error: ${err.message}`, true);
      } finally {
        state.sendingChat = false;
        btn.disabled = false;
        btn.textContent = "Send";
        ta.focus();
      }
    };

    $("#chat-form").addEventListener("submit", (e) => {
      e.preventDefault();
      submitChat();
    });
    $("#chat-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        submitChat();
      }
    });

    // Handover bar
    $("#btn-handover-open").addEventListener("click", () => {
      $("#handover-bar").classList.toggle("is-hidden");
      $("#handover-note").focus();
    });
    $("#btn-handover-cancel").addEventListener("click", () => {
      $("#handover-bar").classList.add("is-hidden");
    });
    $("#btn-handover-confirm").addEventListener("click", async () => {
      const note = $("#handover-note").value.trim();
      try {
        const rec = await apiFetch("/api/handover", {
          method: "POST",
          json: { note: note || null },
        });
        $("#handover-note").value = "";
        $("#handover-bar").classList.add("is-hidden");
        showToast(`Handover complete -> Generation ${rec.generation} (archived <= #${rec.compactedThrough})`);
        await loadState(true);
      } catch (err) {
        showToast(`Handover failed: ${err.message}`, true);
      }
    });

    // Tick loops
    const runLoopTick = async () => {
      try {
        const res = await apiFetch("/api/loops/tick", { method: "POST", json: {} });
        showToast(`Loop & watchdog tick complete (${res.count} event(s))`);
        await loadState(true);
      } catch (err) {
        showToast(`Loop tick failed: ${err.message}`, true);
      }
    };
    $("#btn-tick-loops").addEventListener("click", runLoopTick);
    $("#btn-notices-tick").addEventListener("click", runLoopTick);

    // Task filters
    $$(".filter-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.taskFilter = btn.dataset.filter;
        state.selectedTaskId = null;
        state.selectedTaskDetail = null;
        $$(".filter-tab").forEach((b) => b.classList.toggle("is-active", b === btn));
        renderTasks();
      });
    });

    // New Task form toggle & kind switch
    $("#btn-new-task-toggle").addEventListener("click", () => {
      $("#new-task-form").classList.toggle("is-hidden");
      $("#nt-title").focus();
    });
    $("#btn-new-task-cancel").addEventListener("click", () => {
      $("#new-task-form").classList.add("is-hidden");
    });
    $("#nt-kind").addEventListener("change", (e) => {
      const isLoop = e.target.value === "loop";
      $("#nt-loop-fields").classList.toggle("is-hidden", !isLoop);
      $("#nt-backend-wrap").classList.toggle("is-hidden", isLoop);
      $("#nt-workdir-wrap").classList.toggle("is-hidden", isLoop);
    });
    $("#new-task-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const kind = $("#nt-kind").value;
      const body = {
        title: $("#nt-title").value.trim(),
        content: $("#nt-content").value.trim(),
        kind,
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
        $("#new-task-form").classList.add("is-hidden");
        showToast(`Created Task ${created.id} (${created.status})`);
        await loadState(true);
      } catch (err) {
        showToast(`Create task failed: ${err.message}`, true);
      }
    });

    // Delegated task actions (approve / reply / cancel / inspect / back)
    const handleTaskPaneClick = async (e) => {
      const btn = e.target.closest("[data-action]");
      if (!btn) return;
      const action = btn.dataset.action;
      const tid = btn.dataset.tid;

      if (action === "back-to-board") {
        state.selectedTaskId = null;
        state.selectedTaskDetail = null;
        renderTasks();
        return;
      }
      if (action === "inspect") {
        await loadTaskDetail(tid);
        return;
      }
      if (action === "approve") {
        const ver = Number(btn.dataset.ver);
        try {
          await apiFetch(`/api/tasks/${encodeURIComponent(tid)}/approve`, {
            method: "POST",
            json: { version: ver },
          });
          showToast(`Approved ${tid} at exact version v${ver}`);
          await loadState(true);
        } catch (err) {
          showToast(`Approve failed: ${err.message}`, true);
        }
        return;
      }
      if (action === "reply") {
        const input = document.querySelector(`[data-reply-input="${CSS.escape(tid)}"]`);
        const answer = input ? input.value.trim() : "";
        if (!answer) {
          showToast("Please type a reply first.", true);
          return;
        }
        try {
          await apiFetch(`/api/tasks/${encodeURIComponent(tid)}/reply`, {
            method: "POST",
            json: { answer },
          });
          showToast(`Resumed ${tid} with your reply`);
          await loadState(true);
        } catch (err) {
          showToast(`Reply failed: ${err.message}`, true);
        }
        return;
      }
      if (action === "cancel") {
        try {
          await apiFetch(`/api/tasks/${encodeURIComponent(tid)}/cancel`, {
            method: "POST",
            json: {},
          });
          showToast(`Cancelled ${tid}`);
          await loadState(true);
        } catch (err) {
          showToast(`Cancel failed: ${err.message}`, true);
        }
      }
    };
    $("#task-list").addEventListener("click", handleTaskPaneClick);
    $("#task-detail").addEventListener("click", handleTaskPaneClick);

    // Skills interactions
    $("#btn-new-skill-open").addEventListener("click", () => {
      state.creatingSkill = true;
      renderSkills();
    });
    $("#skill-list").addEventListener("click", (e) => {
      const item = e.target.closest("[data-skill-id]");
      if (!item) return;
      state.creatingSkill = false;
      state.selectedSkillId = item.dataset.skillId;
      renderSkills();
    });
    $("#skill-editor-pane").addEventListener("click", async (e) => {
      if (e.target.id === "btn-cancel-new-skill") {
        state.creatingSkill = false;
        renderSkills();
        return;
      }
      if (e.target.id === "btn-save-skill") {
        const sid = e.target.dataset.sid;
        const raw = $("#sk-edit-raw").value;
        try {
          await apiFetch(`/api/skills/${encodeURIComponent(sid)}`, {
            method: "PUT",
            json: { raw },
          });
          showToast(`Saved skill ${sid} (hot-reloaded)`);
          await loadState(true);
        } catch (err) {
          showToast(`Save failed: ${err.message}`, true);
        }
        return;
      }
      if (e.target.id === "btn-delete-skill") {
        const sid = e.target.dataset.sid;
        try {
          await apiFetch(`/api/skills/${encodeURIComponent(sid)}`, { method: "DELETE" });
          state.selectedSkillId = null;
          showToast(`Deleted user skill ${sid}`);
          await loadState(true);
        } catch (err) {
          showToast(`Delete failed: ${err.message}`, true);
        }
      }
    });
    $("#skill-editor-pane").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (e.target.id === "create-skill-form") {
        const body = {
          skill_id: $("#sk-new-id").value.trim(),
          name: $("#sk-new-name").value.trim(),
          description: $("#sk-new-desc").value.trim(),
          activation: $("#sk-new-act").value,
          body: $("#sk-new-body").value,
        };
        try {
          const sk = await apiFetch("/api/skills", { method: "POST", json: body });
          state.creatingSkill = false;
          state.selectedSkillId = sk.id;
          showToast(`Created skill ${sk.id}`);
          await loadState(true);
        } catch (err) {
          showToast(`Create skill failed: ${err.message}`, true);
        }
        return;
      }
      if (e.target.id === "cow-skill-form") {
        const srcId = e.target.dataset.src;
        const body = {
          skill_id: $("#cow-new-id").value.trim(),
          name: $("#cow-new-name").value.trim(),
        };
        try {
          const sk = await apiFetch(`/api/skills/${encodeURIComponent(srcId)}/copy`, {
            method: "POST",
            json: body,
          });
          state.selectedSkillId = sk.id;
          showToast(`Copied ${srcId} -> editable user skill ${sk.id}`);
          await loadState(true);
        } catch (err) {
          showToast(`Copy failed: ${err.message}`, true);
        }
      }
    });

    // Save Workspace Memory
    $("#btn-memory-save").addEventListener("click", async () => {
      const content = $("#memory-textarea").value;
      try {
        const m = await apiFetch("/api/memory", { method: "PUT", json: { content } });
        $("#memory-status").textContent = `Saved v${m.version} at ${fmtTime(m.updatedAtMs)}`;
        showToast(`Workspace Memory saved -> v${m.version}`);
        await loadState(true);
      } catch (err) {
        showToast(`Save memory failed: ${err.message}`, true);
      }
    });
  }

  bindEvents();
  loadState(true);
  setupRealtime();
})();
