import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

// Loom macOS Native Computer Use MCP Server (zero external dependencies)
// Speaks newline-delimited JSON-RPC 2.0 over stdio.

struct IndexedElement {
    let index: Int
    let element: AXUIElement
    let role: String
    let title: String
    let label: String
    let value: String
    let enabled: Bool
    let frame: [Int]
}

final class SnapshotStore {
    private var counter = 0
    private var snapshots: [String: [IndexedElement]] = [:]
    private var order: [String] = []

    func put(_ items: [IndexedElement]) -> String {
        counter += 1
        let id = "snap_\(counter)"
        snapshots[id] = items
        order.append(id)
        if order.count > 8 {
            let old = order.removeFirst()
            snapshots.removeValue(forKey: old)
        }
        return id
    }

    func get(snapshotId: String, index: Int) -> IndexedElement? {
        guard let list = snapshots[snapshotId], index >= 0, index < list.count else {
            return nil
        }
        return list[index]
    }
}

let snapshotStore = SnapshotStore()

// MARK: - AX & Window Helpers

func axCopyAttr(_ el: AXUIElement, _ attr: String) -> CFTypeRef? {
    var val: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(el, attr as CFString, &val)
    return err == .success ? val : nil
}

func axStringAttr(_ el: AXUIElement, _ attr: String) -> String {
    guard let ref = axCopyAttr(el, attr) else { return "" }
    if let s = ref as? String { return s }
    if let n = ref as? NSNumber { return n.stringValue }
    return ""
}

func axBoolAttr(_ el: AXUIElement, _ attr: String, fallback: Bool) -> Bool {
    guard let ref = axCopyAttr(el, attr) else { return fallback }
    if let b = ref as? Bool { return b }
    if let n = ref as? NSNumber { return n.boolValue }
    return fallback
}

func axFrame(_ el: AXUIElement) -> [Int] {
    var pt = CGPoint.zero
    var sz = CGSize.zero
    if let posRef = axCopyAttr(el, kAXPositionAttribute),
       CFGetTypeID(posRef) == AXValueGetTypeID() {
        AXValueGetValue(posRef as! AXValue, .cgPoint, &pt)
    }
    if let szRef = axCopyAttr(el, kAXSizeAttribute),
       CFGetTypeID(szRef) == AXValueGetTypeID() {
        AXValueGetValue(szRef as! AXValue, .cgSize, &sz)
    }
    return [Int(pt.x.rounded()), Int(pt.y.rounded()), Int(sz.width.rounded()), Int(sz.height.rounded())]
}

func isInterestingRole(_ role: String) -> Bool {
    let keep: Set<String> = [
        "AXButton", "AXLink", "AXTextField", "AXTextArea", "AXSearchField",
        "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXComboBox",
        "AXMenuItem", "AXMenuButton", "AXTab", "AXTabGroup", "AXSlider",
        "AXIncrementor", "AXStaticText", "AXHeading", "AXCell", "AXRow",
        "AXToolbar", "AXWindow", "AXWebArea", "AXImage", "AXDisclosureTriangle",
        "AXSwitch"
    ]
    return keep.contains(role)
}

func collectAxElements(root: AXUIElement, maxElements: Int) -> [IndexedElement] {
    var result: [IndexedElement] = []
    var visited = 0
    let maxVisited = maxElements * 12

    func walk(_ el: AXUIElement, depth: Int) {
        if result.count >= maxElements || visited >= maxVisited || depth > 10 {
            return
        }
        visited += 1
        let role = axStringAttr(el, kAXRoleAttribute)
        let title = axStringAttr(el, kAXTitleAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
        let desc = axStringAttr(el, kAXDescriptionAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
        let rawVal = axStringAttr(el, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
        let val = rawVal.count > 120 ? String(rawVal.prefix(120)) + "..." : rawVal
        let enabled = axBoolAttr(el, kAXEnabledAttribute, fallback: true)
        let frame = axFrame(el)
        let hasSize = frame[2] > 0 && frame[3] > 0
        let hasText = !title.isEmpty || !desc.isEmpty || !val.isEmpty

        if hasSize && (isInterestingRole(role) && (hasText || role == "AXTextField" || role == "AXTextArea" || role == "AXSearchField" || role == "AXButton" || role == "AXCheckBox")) {
            let idx = result.count
            result.append(IndexedElement(
                index: idx,
                element: el,
                role: role,
                title: title,
                label: desc,
                value: val,
                enabled: enabled,
                frame: frame
            ))
        }

        if let children = axCopyAttr(el, kAXChildrenAttribute) as? [AXUIElement] {
            for child in children {
                if result.count >= maxElements || visited >= maxVisited { break }
                walk(child, depth: depth + 1)
            }
        }
    }

    walk(root, depth: 0)
    return result
}

struct WindowSummary {
    let windowId: Int
    let pid: pid_t
    let title: String
    let frame: [Int]
}

func listOnScreenWindows() -> [WindowSummary] {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return []
    }
    var out: [WindowSummary] = []
    for info in list {
        let layer = (info[kCGWindowLayer as String] as? Int) ?? 0
        if layer != 0 { continue }
        guard let wid = info[kCGWindowNumber as String] as? Int,
              let pidNum = info[kCGWindowOwnerPID as String] as? Int else { continue }
        let title = (info[kCGWindowName as String] as? String) ?? ""
        var frame = [0, 0, 0, 0]
        if let b = info[kCGWindowBounds as String] as? [String: Any] {
            let x = Int(((b["X"] as? Double) ?? 0).rounded())
            let y = Int(((b["Y"] as? Double) ?? 0).rounded())
            let w = Int(((b["Width"] as? Double) ?? 0).rounded())
            let h = Int(((b["Height"] as? Double) ?? 0).rounded())
            frame = [x, y, w, h]
        }
        if frame[2] < 40 || frame[3] < 40 { continue }
        out.append(WindowSummary(windowId: wid, pid: pid_t(pidNum), title: title, frame: frame))
    }
    return out
}

func findRunningApp(query: String) -> NSRunningApplication? {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
    if let exact = apps.first(where: {
        ($0.localizedName?.lowercased() == q) || ($0.bundleIdentifier?.lowercased() == q)
    }) {
        return exact
    }
    return apps.first(where: {
        ($0.localizedName?.lowercased().contains(q) == true) ||
        ($0.bundleIdentifier?.lowercased().contains(q) == true)
    })
}

func captureWindowPngBase64(windowId: Int) -> String? {
    let tmpPath = NSTemporaryDirectory() + "loom_cu_\(UUID().uuidString).png"
    defer { try? FileManager.default.removeItem(atPath: tmpPath) }
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    proc.arguments = ["-x", "-o", "-l", String(windowId), tmpPath]
    proc.standardOutput = Pipe()
    proc.standardError = Pipe()
    do {
        try proc.run()
        proc.waitUntilExit()
        if proc.terminationStatus != 0 { return nil }
        let data = try Data(contentsOf: URL(fileURLWithPath: tmpPath))
        if data.isEmpty { return nil }
        return data.base64EncodedString()
    } catch {
        return nil
    }
}

// MARK: - Input Synthesis (CGEvent)

func postMouseClick(x: Double, y: Double, button: String, clicks: Int) -> Bool {
    let pt = CGPoint(x: x, y: y)
    let isRight = button.lowercased() == "right"
    let downType: CGEventType = isRight ? .rightMouseDown : .leftMouseDown
    let upType: CGEventType = isRight ? .rightMouseUp : .leftMouseUp
    let cgBtn: CGMouseButton = isRight ? .right : .left
    let count = max(1, min(clicks, 3))

    guard let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) else {
        return false
    }
    move.post(tap: .cghidEventTap)
    usleep(20_000)

    for c in 1...count {
        guard let down = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: pt, mouseButton: cgBtn),
              let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: pt, mouseButton: cgBtn) else {
            return false
        }
        down.setIntegerValueField(.mouseEventClickState, value: Int64(c))
        up.setIntegerValueField(.mouseEventClickState, value: Int64(c))
        down.post(tap: .cghidEventTap)
        usleep(30_000)
        up.post(tap: .cghidEventTap)
        usleep(30_000)
    }
    return true
}

func postUnicodeText(_ text: String) {
    let utf16 = Array(text.utf16)
    let chunkSize = 16
    var offset = 0
    while offset < utf16.count {
        let end = min(offset + chunkSize, utf16.count)
        var slice = Array(utf16[offset..<end])
        if let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
           let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) {
            down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
            up.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
            down.post(tap: .cghidEventTap)
            usleep(12_000)
            up.post(tap: .cghidEventTap)
            usleep(12_000)
        }
        offset = end
    }
}

func keyCodeForName(_ name: String) -> CGKeyCode? {
    let table: [String: CGKeyCode] = [
        "return": 36, "enter": 36, "tab": 48, "space": 49,
        "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
        "left": 123, "right": 124, "down": 125, "up": 126,
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
        "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
        "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
        "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47
    ]
    return table[name.lowercased()]
}

func postKeyPress(key: String, modifiers: [String]) -> Bool {
    guard let code = keyCodeForName(key) else { return false }
    var flags: CGEventFlags = []
    for mod in modifiers {
        switch mod.lowercased() {
        case "cmd", "command", "meta": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "alt", "option": flags.insert(.maskAlternate)
        case "ctrl", "control": flags.insert(.maskControl)
        default: break
        }
    }
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else {
        return false
    }
    down.flags = flags
    up.flags = flags
    down.post(tap: .cghidEventTap)
    usleep(20_000)
    up.post(tap: .cghidEventTap)
    return true
}

func postScroll(x: Double, y: Double, dy: Int, dx: Int) -> Bool {
    let pt = CGPoint(x: x, y: y)
    if let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        move.post(tap: .cghidEventTap)
        usleep(15_000)
    }
    guard let ev = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0) else {
        return false
    }
    ev.post(tap: .cghidEventTap)
    return true
}

// MARK: - MCP Tool Definitions & Dispatch

let toolSchemas: [[String: Any]] = [
    [
        "name": "permissions_status",
        "description": "Check macOS Accessibility and Screen Recording permissions for Computer Use.",
        "inputSchema": ["type": "object", "properties": [String: Any]()]
    ],
    [
        "name": "list_apps",
        "description": "List running macOS GUI applications and their visible window IDs, titles, and frames.",
        "inputSchema": ["type": "object", "properties": [String: Any]()]
    ],
    [
        "name": "get_app_state",
        "description": "Inspect a running macOS application's Accessibility Tree (with element indices) and capture its primary window PNG screenshot.",
        "inputSchema": [
            "type": "object",
            "properties": [
                "app": ["type": "string", "description": "App name or bundle ID (e.g. Finder, Safari, Google Chrome, WeChat)."],
                "max_elements": ["type": "integer", "description": "Max indexed AX elements to return (default 120)."],
                "include_screenshot": ["type": "boolean", "description": "Capture PNG window screenshot (default true)."]
            ],
            "required": ["app"]
        ]
    ],
    [
        "name": "click_element",
        "description": "Click an indexed AX element from a prior `get_app_state` snapshot (prefers native AXPress, falls back to mouse click).",
        "inputSchema": [
            "type": "object",
            "properties": [
                "snapshot_id": ["type": "string"],
                "index": ["type": "integer"],
                "fallback_mouse": ["type": "boolean"]
            ],
            "required": ["snapshot_id", "index"]
        ]
    ],
    [
        "name": "click_point",
        "description": "Click screen coordinates (x, y) using macOS CGEvent.",
        "inputSchema": [
            "type": "object",
            "properties": [
                "x": ["type": "number"],
                "y": ["type": "number"],
                "button": ["type": "string", "description": "left or right (default left)"],
                "clicks": ["type": "integer", "description": "1 for single click, 2 for double click"]
            ],
            "required": ["x", "y"]
        ]
    ],
    [
        "name": "type_text",
        "description": "Type Unicode/CJK text (optionally focusing an indexed AX element first) and optionally press Enter.",
        "inputSchema": [
            "type": "object",
            "properties": [
                "text": ["type": "string"],
                "snapshot_id": ["type": "string"],
                "index": ["type": "integer"],
                "press_enter": ["type": "boolean"]
            ],
            "required": ["text"]
        ]
    ],
    [
        "name": "press_key",
        "description": "Press a keyboard key with optional modifiers (cmd, shift, alt, ctrl).",
        "inputSchema": [
            "type": "object",
            "properties": [
                "key": ["type": "string"],
                "modifiers": ["type": "array", "items": ["type": "string"]]
            ],
            "required": ["key"]
        ]
    ],
    [
        "name": "scroll",
        "description": "Scroll at screen coordinates (x, y) by line delta dy (positive up, negative down).",
        "inputSchema": [
            "type": "object",
            "properties": [
                "x": ["type": "number"],
                "y": ["type": "number"],
                "dy": ["type": "integer"],
                "dx": ["type": "integer"]
            ],
            "required": ["x", "y", "dy"]
        ]
    ]
]

func toJsonString(_ obj: Any) -> String {
    guard JSONSerialization.isValidJSONObject(obj),
          let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]),
          let s = String(data: data, encoding: .utf8) else {
        return "{}"
    }
    return s
}

func makeTextResult(_ obj: Any, isError: Bool = false) -> [String: Any] {
    let text = (obj as? String) ?? toJsonString(obj)
    return [
        "content": [["type": "text", "text": text]],
        "isError": isError
    ]
}

func handleToolCall(name: String, args: [String: Any]) -> [String: Any] {
    switch name {
    case "permissions_status":
        let ax = AXIsProcessTrusted()
        let screen = CGPreflightScreenCaptureAccess()
        var notes: [String] = []
        if !ax { notes.append("Grant Accessibility permission in System Settings > Privacy & Security > Accessibility.") }
        if !screen { notes.append("Grant Screen Recording permission in System Settings > Privacy & Security > Screen & System Audio Recording.") }
        return makeTextResult([
            "accessibility": ax,
            "screen_recording": screen,
            "ready": ax && screen,
            "note": notes.isEmpty ? "All required macOS Computer Use permissions are granted." : notes.joined(separator: " ")
        ])

    case "list_apps":
        let wins = listOnScreenWindows()
        let apps = NSWorkspace.shared.runningApplications
            .filter { $0.activationPolicy == .regular }
            .map { app -> [String: Any] in
                let appWins = wins.filter { $0.pid == app.processIdentifier }.map { w -> [String: Any] in
                    ["window_id": w.windowId, "title": w.title, "frame": w.frame]
                }
                return [
                    "name": app.localizedName ?? "",
                    "bundle_id": app.bundleIdentifier ?? "",
                    "pid": Int(app.processIdentifier),
                    "is_active": app.isActive,
                    "windows": appWins
                ]
            }
        return makeTextResult(["apps": apps, "count": apps.count])

    case "get_app_state":
        let query = (args["app"] as? String) ?? ""
        if query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return makeTextResult("error: app is required", isError: true)
        }
        guard let app = findRunningApp(query: query) else {
            return makeTextResult("error: running app not found: \(query)", isError: true)
        }
        let maxElems = max(10, min((args["max_elements"] as? Int) ?? 120, 300))
        let wantShot = (args["include_screenshot"] as? Bool) ?? true
        let pid = app.processIdentifier
        let appEl = AXUIElementCreateApplication(pid)
        let axTrusted = AXIsProcessTrusted()
        let elements = axTrusted ? collectAxElements(root: appEl, maxElements: maxElems) : []
        let snapId = snapshotStore.put(elements)
        let appWins = listOnScreenWindows().filter { $0.pid == pid }
        let primaryWin = appWins.first

        let elemJson: [[String: Any]] = elements.map { e in
            var d: [String: Any] = [
                "index": e.index,
                "role": e.role,
                "enabled": e.enabled,
                "frame": e.frame
            ]
            if !e.title.isEmpty { d["title"] = e.title }
            if !e.label.isEmpty { d["label"] = e.label }
            if !e.value.isEmpty { d["value"] = e.value }
            return d
        }

        var meta: [String: Any] = [
            "snapshot_id": snapId,
            "app": app.localizedName ?? query,
            "bundle_id": app.bundleIdentifier ?? "",
            "pid": Int(pid),
            "accessibility_trusted": axTrusted,
            "element_count": elements.count,
            "elements": elemJson
        ]
        if let w = primaryWin {
            meta["window_id"] = w.windowId
            meta["window_title"] = w.title
            meta["window_frame"] = w.frame
        }

        var content: [[String: Any]] = [["type": "text", "text": toJsonString(meta)]]
        if wantShot, let w = primaryWin, let pngB64 = captureWindowPngBase64(windowId: w.windowId) {
            content.append([
                "type": "image",
                "mimeType": "image/png",
                "data": pngB64
            ])
        } else if wantShot && !CGPreflightScreenCaptureAccess() {
            content.append([
                "type": "text",
                "text": "[screenshot skipped: macOS Screen Recording permission not granted]"
            ])
        }
        return ["content": content, "isError": false]

    case "click_element":
        let snapId = (args["snapshot_id"] as? String) ?? ""
        guard let idx = args["index"] as? Int else {
            return makeTextResult("error: index is required", isError: true)
        }
        let fallbackMouse = (args["fallback_mouse"] as? Bool) ?? true
        guard let item = snapshotStore.get(snapshotId: snapId, index: idx) else {
            return makeTextResult("error: invalid snapshot_id/index (\(snapId), \(idx))", isError: true)
        }
        let pressErr = AXUIElementPerformAction(item.element, kAXPressAction as CFString)
        if pressErr == .success {
            return makeTextResult(["ok": true, "method": "AXPress", "index": idx, "role": item.role])
        }
        if fallbackMouse && item.frame[2] > 0 && item.frame[3] > 0 {
            let cx = Double(item.frame[0]) + Double(item.frame[2]) / 2.0
            let cy = Double(item.frame[1]) + Double(item.frame[3]) / 2.0
            let ok = postMouseClick(x: cx, y: cy, button: "left", clicks: 1)
            return makeTextResult(["ok": ok, "method": "CGEventClick", "x": cx, "y": cy, "index": idx], isError: !ok)
        }
        return makeTextResult("error: AXPress failed with code \(pressErr.rawValue)", isError: true)

    case "click_point":
        guard let x = (args["x"] as? Double) ?? (args["x"] as? Int).map(Double.init),
              let y = (args["y"] as? Double) ?? (args["y"] as? Int).map(Double.init) else {
            return makeTextResult("error: x and y are required", isError: true)
        }
        let btn = (args["button"] as? String) ?? "left"
        let clicks = (args["clicks"] as? Int) ?? 1
        let ok = postMouseClick(x: x, y: y, button: btn, clicks: clicks)
        return makeTextResult(["ok": ok, "x": x, "y": y, "button": btn, "clicks": clicks], isError: !ok)

    case "type_text":
        let text = (args["text"] as? String) ?? ""
        let pressEnter = (args["press_enter"] as? Bool) ?? false
        if let snapId = args["snapshot_id"] as? String, let idx = args["index"] as? Int,
           let item = snapshotStore.get(snapshotId: snapId, index: idx) {
            _ = AXUIElementSetAttributeValue(item.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            let setErr = AXUIElementSetAttributeValue(item.element, kAXValueAttribute as CFString, text as CFString)
            if setErr == .success {
                if pressEnter { _ = postKeyPress(key: "return", modifiers: []) }
                return makeTextResult(["ok": true, "method": "AXValue", "length": text.count])
            }
            if item.frame[2] > 0 && item.frame[3] > 0 {
                let cx = Double(item.frame[0]) + Double(item.frame[2]) / 2.0
                let cy = Double(item.frame[1]) + Double(item.frame[3]) / 2.0
                _ = postMouseClick(x: cx, y: cy, button: "left", clicks: 1)
            }
        }
        postUnicodeText(text)
        if pressEnter { _ = postKeyPress(key: "return", modifiers: []) }
        return makeTextResult(["ok": true, "method": "CGEventUnicode", "length": text.count, "press_enter": pressEnter])

    case "press_key":
        let key = (args["key"] as? String) ?? ""
        let mods = (args["modifiers"] as? [String]) ?? []
        let ok = postKeyPress(key: key, modifiers: mods)
        if !ok {
            return makeTextResult("error: unsupported key '\(key)'", isError: true)
        }
        return makeTextResult(["ok": true, "key": key, "modifiers": mods])

    case "scroll":
        guard let x = (args["x"] as? Double) ?? (args["x"] as? Int).map(Double.init),
              let y = (args["y"] as? Double) ?? (args["y"] as? Int).map(Double.init),
              let dy = args["dy"] as? Int else {
            return makeTextResult("error: x, y, and dy are required", isError: true)
        }
        let dx = (args["dx"] as? Int) ?? 0
        let ok = postScroll(x: x, y: y, dy: dy, dx: dx)
        return makeTextResult(["ok": ok, "x": x, "y": y, "dx": dx, "dy": dy], isError: !ok)

    default:
        return makeTextResult("error: unknown tool '\(name)'", isError: true)
    }
}

// MARK: - JSON-RPC 2.0 Stdio Loop

func writeResponse(_ obj: [String: Any]) {
    let line = toJsonString(obj) + "\n"
    if let data = line.data(using: .utf8) {
        FileHandle.standardOutput.write(data)
    }
}

while let line = readLine(strippingNewline: true) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    guard let data = trimmed.data(using: .utf8),
          let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
        continue
    }
    let method = (req["method"] as? String) ?? ""
    let id = req["id"]

    // Notifications (no id) require no response.
    if id == nil { continue }
    let reqId = id!

    switch method {
    case "initialize":
        writeResponse([
            "jsonrpc": "2.0",
            "id": reqId,
            "result": [
                "protocolVersion": "2024-11-05",
                "capabilities": ["tools": [String: Any]()],
                "serverInfo": ["name": "loom-macos-computer-use", "version": "0.1.0"]
            ]
        ])
    case "tools/list":
        writeResponse([
            "jsonrpc": "2.0",
            "id": reqId,
            "result": ["tools": toolSchemas]
        ])
    case "tools/call":
        let params = (req["params"] as? [String: Any]) ?? [:]
        let tName = (params["name"] as? String) ?? ""
        let tArgs = (params["arguments"] as? [String: Any]) ?? [:]
        let result = handleToolCall(name: tName, args: tArgs)
        writeResponse([
            "jsonrpc": "2.0",
            "id": reqId,
            "result": result
        ])
    case "ping":
        writeResponse(["jsonrpc": "2.0", "id": reqId, "result": [String: Any]()])
    default:
        writeResponse([
            "jsonrpc": "2.0",
            "id": reqId,
            "error": ["code": -32601, "message": "Method not found: \(method)"]
        ])
    }
}
