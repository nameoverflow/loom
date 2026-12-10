#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const indexHtmlPath = path.resolve(__dirname, "../ui/web/index.html");
const indexHtml = fs.readFileSync(indexHtmlPath, "utf8");

const match = indexHtml.match(/<script id="loom-notifier-script">([\s\S]*?)<\/script>/);
assert.ok(match && match[1], "Missing <script id=\"loom-notifier-script\"> block in ui/web/index.html");
const notifierScript = match[1];

function loadFactory() {
  const sandbox = { window: {} };
  vm.runInNewContext(notifierScript, sandbox, { filename: "loom-notifier-script.js" });
  assert.equal(typeof sandbox.window.__loomCreateNotifier, "function");
  return sandbox.window.__loomCreateNotifier;
}

function createMemoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(String(k), String(v)); },
    removeItem: (k) => { m.delete(String(k)); },
    _map: m,
  };
}

function createMockNotification(initialPerm = "default", nextPerm = "granted") {
  const created = [];
  let requestCalls = 0;
  function MockNotification(title, options = {}) {
    this.title = title;
    this.options = options;
    this.closed = false;
    this.onclick = null;
    this.onclose = null;
    this.close = () => {
      this.closed = true;
      if (typeof this.onclose === "function") this.onclose();
    };
    created.push(this);
  }
  MockNotification.permission = initialPerm;
  MockNotification.requestPermission = async () => {
    requestCalls++;
    MockNotification.permission = nextPerm;
    return nextPerm;
  };
  MockNotification._created = created;
  MockNotification._requestCalls = () => requestCalls;
  return MockNotification;
}

const plain = (v) => JSON.parse(JSON.stringify(v));

const createLoomNotifier = loadFactory();

// 1. Unsupported environments (missing Notification OR insecure context) degrade silently
{
  const nMissing = createLoomNotifier({
    win: { isSecureContext: true },
    doc: { visibilityState: "hidden", hasFocus: () => false },
    storage: createMemoryStorage(),
    NotificationCtor: undefined,
  });
  assert.deepEqual(plain(nMissing.getState()), { supported: false, permission: "unsupported", enabled: false });
  assert.deepEqual(plain(nMissing.notify({ id: "n1", title: "Hello", body: "World" })), { shown: false, reason: "unsupported" });

  const MockN = createMockNotification("granted");
  const nInsecure = createLoomNotifier({
    win: { isSecureContext: false },
    doc: { visibilityState: "hidden", hasFocus: () => false },
    storage: createMemoryStorage(),
    NotificationCtor: MockN,
  });
  assert.deepEqual(plain(nInsecure.getState()), { supported: false, permission: "unsupported", enabled: false });
  assert.deepEqual(plain(nInsecure.notify({ id: "n2", title: "Hello", body: "World" })), { shown: false, reason: "unsupported" });
  assert.equal(MockN._created.length, 0);
}

// 2. Permission authorization flow + localStorage persistence + toggle without re-prompting
{
  const storage = createMemoryStorage();
  const MockN = createMockNotification("default", "granted");
  const states = [];
  const notifier = createLoomNotifier({
    win: { isSecureContext: true },
    doc: { visibilityState: "hidden", hasFocus: () => false },
    storage,
    NotificationCtor: MockN,
    onStateChange: (st) => states.push(st),
  });

  assert.deepEqual(plain(notifier.getState()), { supported: true, permission: "default", enabled: false });
  assert.deepEqual(plain(notifier.notify({ id: "n-pre", title: "Hi" })), { shown: false, reason: "default" });

  const afterGrant = await notifier.setEnabled(true);
  assert.deepEqual(plain(afterGrant), { supported: true, permission: "granted", enabled: true });
  assert.equal(MockN._requestCalls(), 1);
  assert.equal(storage.getItem("loom.browserNotif"), "1");
  assert.equal(states.at(-1).enabled, true);

  // Turning off persists "0" and suppresses notifications even though browser permission stays granted
  const afterOff = await notifier.setEnabled(false);
  assert.deepEqual(plain(afterOff), { supported: true, permission: "granted", enabled: false });
  assert.equal(storage.getItem("loom.browserNotif"), "0");
  assert.deepEqual(plain(notifier.notify({ id: "n-off", title: "Hi" })), { shown: false, reason: "disabled" });

  // Turning back on does NOT re-call requestPermission()
  const afterOn = await notifier.setEnabled(true);
  assert.deepEqual(plain(afterOn), { supported: true, permission: "granted", enabled: true });
  assert.equal(MockN._requestCalls(), 1);
}

// 3. Denied permission stays disabled & never pops
{
  const storage = createMemoryStorage();
  const MockN = createMockNotification("default", "denied");
  const notifier = createLoomNotifier({
    win: { isSecureContext: true },
    doc: { visibilityState: "hidden", hasFocus: () => false },
    storage,
    NotificationCtor: MockN,
  });
  const res = await notifier.setEnabled(true);
  assert.deepEqual(plain(res), { supported: true, permission: "denied", enabled: false });
  assert.deepEqual(plain(notifier.notify({ id: "n-den", title: "Hi" })), { shown: false, reason: "denied" });
  assert.equal(MockN._created.length, 0);
}

// 4. Visibility & Focus gating + cross-tab focus suppression
{
  const storage = createMemoryStorage();
  storage.setItem("loom.browserNotif", "1");
  const MockN = createMockNotification("granted");
  const doc = { visibilityState: "visible", hasFocus: () => true };
  let now = 100000;
  const notifier = createLoomNotifier({
    win: { isSecureContext: true },
    doc,
    storage,
    NotificationCtor: MockN,
    now: () => now,
    tabId: "tab-a",
  });

  // Active & focused -> suppressed
  assert.deepEqual(plain(notifier.notify({ id: "fg-1", title: "Foreground" })), { shown: false, reason: "foreground" });
  assert.equal(MockN._created.length, 0);

  // Visible but unfocused (e.g., user working in another window) -> fires!
  doc.hasFocus = () => false;
  const rUnfocused = notifier.notify({ id: "bg-1", title: "Task Done", body: "Ready to review", taskId: "t1", spaceId: "main" });
  assert.equal(rUnfocused.shown, true);
  assert.equal(rUnfocused.tag, "loom:bg-1");
  assert.equal(MockN._created.length, 1);
  assert.equal(MockN._created[0].options.icon, "/icon-192.png");
  assert.equal(MockN._created[0].options.badge, "/icon-192.png");
  assert.equal(MockN._created[0].options.tag, "loom:bg-1");

  // Another Loom tab is focused -> suppressed even when this tab is hidden
  doc.visibilityState = "hidden";
  notifier.handleBroadcastMessage({ id: "tab-b", type: "tab-focus", focused: true, ts: now });
  assert.deepEqual(plain(notifier.notify({ id: "bg-2", title: "Suppressed by sibling" })), { shown: false, reason: "foreground" });
  assert.equal(MockN._created.length, 1);

  // Sibling tab blurs -> fires cleanly
  notifier.handleBroadcastMessage({ id: "tab-b", type: "tab-focus", focused: false, ts: now + 100 });
  const rHidden = notifier.notify({ id: "bg-2", title: "Now background", body: "Wake up" });
  assert.equal(rHidden.shown, true);
  assert.equal(MockN._created.length, 2);
}

// 5. Deduplication: same tab, across reload (localStorage), and across tabs (BroadcastChannel)
{
  const storage = createMemoryStorage();
  storage.setItem("loom.browserNotif", "1");
  const MockN = createMockNotification("granted");
  const bcMessages = [];
  const bc = { postMessage: (m) => bcMessages.push(m) };
  let now = 200000;

  const tab1 = createLoomNotifier({
    win: { isSecureContext: true },
    doc: { visibilityState: "hidden", hasFocus: () => false },
    storage,
    NotificationCtor: MockN,
    broadcastChannel: bc,
    tabId: "tab-1",
    now: () => now,
  });

  const first = tab1.notify({ id: "loom-123-7", title: "Deploy finished", body: "OK" });
  assert.equal(first.shown, true);
  // Same tab repeat
  assert.deepEqual(plain(tab1.notify({ id: "loom-123-7", title: "Deploy finished", body: "OK" })), { shown: false, reason: "duplicate" });
  assert.ok(bcMessages.some((m) => m.type === "notif-shown" && m.notifId === "loom-123-7"));

  // Simulated reload/reconnect sharing localStorage
  const tabReloaded = createLoomNotifier({
    win: { isSecureContext: true },
    doc: { visibilityState: "hidden", hasFocus: () => false },
    storage,
    NotificationCtor: MockN,
    now: () => now + 5000,
  });
  assert.deepEqual(plain(tabReloaded.notify({ id: "loom-123-7", title: "Deploy finished", body: "OK" })), { shown: false, reason: "duplicate" });

  // Sibling tab receiving BroadcastChannel notif-shown (even with separate storage)
  const tab2 = createLoomNotifier({
    win: { isSecureContext: true },
    doc: { visibilityState: "hidden", hasFocus: () => false },
    storage: createMemoryStorage(),
    NotificationCtor: MockN,
    tabId: "tab-2",
    now: () => now + 1000,
  });
  tab2.handleBroadcastMessage({ id: "tab-1", type: "notif-shown", notifId: "loom-123-7", ts: now });
  assert.deepEqual(plain(tab2.notify({ id: "loom-123-7", title: "Deploy finished", body: "OK" })), { shown: false, reason: "duplicate" });
  assert.equal(MockN._created.length, 1);
}

// 6. Click-to-focus & click-to-navigate (`window.focus()`, `n.close()`, `onNavigate`)
{
  const storage = createMemoryStorage();
  storage.setItem("loom.browserNotif", "1");
  const MockN = createMockNotification("granted");
  let focusCalls = 0;
  const navTargets = [];
  const notifier = createLoomNotifier({
    win: { isSecureContext: true, focus: () => { focusCalls++; } },
    doc: { visibilityState: "hidden", hasFocus: () => false },
    storage,
    NotificationCtor: MockN,
    onNavigate: (target) => navTargets.push(target),
  });

  const shown = notifier.notify({
    id: "loom-click-1",
    kind: "task_needs_input",
    title: "Needs your reply · Ship notifications",
    body: "Approve rollout?",
    taskId: "ship-notifications",
    spaceId: "work",
  });
  assert.equal(shown.shown, true);
  assert.equal(notifier.activeCount(), 1);
  assert.equal(typeof shown.notification.onclick, "function");

  shown.notification.onclick();
  assert.equal(focusCalls, 1);
  assert.equal(shown.notification.closed, true);
  assert.equal(notifier.activeCount(), 0);
  assert.deepEqual(plain(navTargets), [{
    spaceId: "work",
    taskId: "ship-notifications",
    kind: "task_needs_input",
    id: "loom-click-1",
  }]);
}

// 7. Ensure legacy `tag: "loom-alert"` duplicate path is completely removed from index.html
assert.ok(!indexHtml.includes("loom-alert"), "Legacy loom-alert notification path must be removed");

console.log("[PASS] Browser Notification controller spec (all 7 groups passed)");
