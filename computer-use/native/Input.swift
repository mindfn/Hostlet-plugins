import AppKit
import ApplicationServices
import Darwin

struct AfterOptions: Decodable {
    var tree: Bool?
    var query: String?
    var screenshot: Bool?
    var output: String?
}

struct Action: Decodable {
    let kind: String
    var x: Int?, y: Int?, dx: Int32?, dy: Int32?
    var text: String?, key: String?, modifiers: [String]?
    var target: AxSelector?
    var ms: Int?
    var title: String?, state: String?, timeoutMs: Int?
}

func withDesktopLock<T>(_ body: () async throws -> T) async throws -> T {
    var directory = [CChar](repeating: 0, count: Int(PATH_MAX))
    let count = confstr(_CS_DARWIN_USER_TEMP_DIR, &directory, directory.count)
    guard count > 0, count <= directory.count else { throw DesktopError("无法定位当前登录用户的私有临时目录") }
    let path = URL(fileURLWithPath: String(cString: directory)).appendingPathComponent("hostlet-computer-use.lock").path
    let descriptor = open(path, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard descriptor >= 0 else { throw DesktopError("无法打开桌面互斥锁") }
    defer { close(descriptor) }
    guard flock(descriptor, LOCK_EX | LOCK_NB) == 0 else {
        throw DesktopError(errno == EWOULDBLOCK ? "桌面正由另一个动作批使用，请稍后重新观察。" : "无法取得桌面互斥锁")
    }
    return try await body()
}

func isSameOrDescendant<Node>(
    _ hit: Node,
    of ancestor: Node,
    maxDepth: Int = 24,
    parentOf: (Node) -> Node?,
    equals: (Node, Node) -> Bool
) -> Bool {
    var current: Node? = hit
    for _ in 0...maxDepth {
        guard let node = current else { return false }
        if equals(node, ancestor) { return true }
        current = parentOf(node)
    }
    return false
}

struct Target {
    let window: Window
    let ax: AXUIElement
    let app: AXUIElement

    init(pid: pid_t, id: CGWindowID) throws {
        let windows = try visibleWindows()
        guard let target = windows.first(where: { $0.id == id && $0.pid == pid }) else { throw DesktopError("目标窗口已消失或归属已变。") }
        window = target
        app = AXUIElementCreateApplication(pid)
        ax = try resolveAX(target, app: app, siblings: windows)
    }
    var focused: Bool {
        NSWorkspace.shared.frontmostApplication?.processIdentifier == window.pid &&
        elementAttr(app, kAXFocusedWindowAttribute).map { CFEqual($0, ax) } == true
    }
    var liveTitle: String {
        let axTitle = trimmedText(attr(ax, kAXTitleAttribute))
        return axTitle.isEmpty ? window.title : axTitle
    }
    func focus() throws {
        AXUIElementSetAttributeValue(app, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        AXUIElementSetAttributeValue(ax, kAXMainAttribute as CFString, kCFBooleanTrue)
        AXUIElementPerformAction(ax, kAXRaiseAction as CFString)
        let deadline = ProcessInfo.processInfo.systemUptime + 0.9
        repeat {
            if focused { return }
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.03))
        } while ProcessInfo.processInfo.systemUptime < deadline
        throw DesktopError("聚焦未获确认，请查看目标窗口是否可激活。")
    }
    func requireFocus() throws {
        guard focused else {
            throw DesktopError("目标已失焦（可能已被机主手动切换或打断），已礼貌停手；请勿自动重试，待确认后再观察目标。")
        }
    }
    func point(x: Int, y: Int) throws -> CGPoint {
        let point = try window.globalPoint(x: x, y: y)
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success,
              let element = hit, CFEqual(element, ax) || elementAttr(element, kAXWindowAttribute).map({ CFEqual($0, ax) }) == true else {
            throw DesktopError("目标坐标被遮挡，或无法确认接收输入的窗口。")
        }
        return point
    }
    func point(for targetElement: AXUIElement) throws -> CGPoint {
        guard let elemFrame = frameOf(targetElement), !elemFrame.isEmpty else {
            throw DesktopError("无法读取目标控件的逻辑边界。")
        }
        let visible = elemFrame.intersection(window.frame)
        guard !visible.isNull, !visible.isEmpty, window.frame.width >= 1, window.frame.height >= 1 else {
            throw DesktopError("目标控件当前不在窗口可见区域内。")
        }
        let maxX = max(0, Int(window.frame.width.rounded(.down)) - 1)
        let maxY = max(0, Int(window.frame.height.rounded(.down)) - 1)
        let rx = max(0, min(maxX, Int((visible.midX - window.frame.minX).rounded(.down))))
        let ry = max(0, min(maxY, Int((visible.midY - window.frame.minY).rounded(.down))))
        let point = try window.globalPoint(x: rx, y: ry)
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success,
              let hitElement = hit, CFEqual(hitElement, ax) || elementAttr(hitElement, kAXWindowAttribute).map({ CFEqual($0, ax) }) == true else {
            throw DesktopError("目标控件被遮挡，或无法确认接收输入的窗口。")
        }
        let onTarget = isSameOrDescendant(
            hitElement, of: targetElement, maxDepth: 24,
            parentOf: { elementAttr($0, kAXParentAttribute) },
            equals: { CFEqual($0, $1) }
        )
        guard onTarget else {
            throw DesktopError("目标控件被同窗口浮层遮挡或已移位，命中了其他元素，已停止。")
        }
        return point
    }
}

// Hardware codes for named keys and US letter/digit shortcuts. Literal text uses Unicode events.
let keyCodes: [String: CGKeyCode] = [
    "a":0,"s":1,"d":2,"f":3,"h":4,"g":5,"z":6,"x":7,"c":8,"v":9,"b":11,"q":12,"w":13,"e":14,
    "r":15,"y":16,"t":17,"1":18,"2":19,"3":20,"4":21,"6":22,"5":23,"9":25,"7":26,"8":28,"0":29,
    "o":31,"u":32,"i":34,"p":35,"return":36,"l":37,"j":38,"k":40,"n":45,"m":46,"tab":48,"space":49,
    "backspace":51,"escape":53,"delete":117,"left":123,"right":124,"down":125,"up":126,
]
let flags: [String: CGEventFlags] = ["cmd": .maskCommand, "shift": .maskShift, "ctrl": .maskControl, "option": .maskAlternate]

func keyboard(_ code: CGKeyCode, flags: CGEventFlags, units: [UInt16] = [], pid: pid_t) throws {
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { throw DesktopError("无法创建键盘事件") }
    for event in [down, up] {
        event.flags = flags
        if !units.isEmpty { event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units) }
        event.postToPid(pid)
    }
}

func mouse(_ type: CGEventType, at point: CGPoint, count: Int64 = 0) throws {
    guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left) else { throw DesktopError("无法创建鼠标事件") }
    event.setIntegerValueField(.mouseEventClickState, value: count)
    event.post(tap: .cghidEventTap)
}

func waitForCondition(_ action: Action, pid: pid_t, windowID: CGWindowID) throws {
    let wantState = action.state ?? "present"
    guard wantState == "present" || wantState == "absent" else { throw DesktopError("wait_for 的 state 仅支持 present 或 absent") }
    let wantPresent = wantState == "present"
    let titleNeedle = action.title?.trimmingCharacters(in: .whitespacesAndNewlines)
    let hasTitle = titleNeedle != nil && !titleNeedle!.isEmpty
    guard action.target != nil || hasTitle else { throw DesktopError("wait_for 至少需要提供 target 或 title") }
    let timeoutMs = action.timeoutMs ?? 3000
    guard (100...5000).contains(timeoutMs) else { throw DesktopError("wait_for 的 timeoutMs 须在 100–5000 之间") }

    let deadline = ProcessInfo.processInfo.systemUptime + Double(timeoutMs) / 1000.0
    var sawTruncated = false

    while true {
        let fresh = try Target(pid: pid, id: windowID)
        try fresh.requireFocus()

        var titleMatched: Bool? = nil
        if let needle = titleNeedle, !needle.isEmpty {
            titleMatched = fresh.liveTitle.localizedCaseInsensitiveContains(needle)
        }

        var targetSatisfied: Bool? = nil
        if let selector = action.target {
            let remaining = max(0.05, deadline - ProcessInfo.processInfo.systemUptime)
            let stopAfter = wantPresent ? ((selector.index ?? 0) + 1) : 1
            let walk = collectWindowElements(
                fresh.ax, winFrame: fresh.window.frame, selector: selector,
                stopAfter: stopAfter, deadlineSeconds: min(remaining, 1.5)
            )
            sawTruncated = walk.traversalTruncated
            if wantPresent {
                targetSatisfied = walk.elements.count >= ((selector.index ?? 0) + 1)
            } else {
                // Never treat a truncated 0-match scan as confirmed absence.
                targetSatisfied = walk.elements.isEmpty && !walk.traversalTruncated
            }
        }

        let satisfied: Bool
        if wantPresent {
            satisfied = (titleMatched ?? true) && (targetSatisfied ?? true)
        } else {
            satisfied = !(titleMatched ?? false) && (targetSatisfied ?? true)
        }
        if satisfied { return }

        let remaining = deadline - ProcessInfo.processInfo.systemUptime
        if remaining <= 0 {
            if sawTruncated {
                throw DesktopError(wantPresent
                    ? "等待超时（\(timeoutMs)ms）：控件树被截断，无法确认目标控件是否出现。"
                    : "等待超时（\(timeoutMs)ms）：控件树被截断，无法确认目标控件是否已消失。")
            }
            throw DesktopError("等待超时（\(timeoutMs)ms），目标条件未满足。")
        }
        RunLoop.current.run(until: Date(timeIntervalSinceNow: min(0.1, remaining)))
    }
}

func resolvePointerLocation(_ action: Action, target: Target) throws -> (point: CGPoint, element: AXUIElement?) {
    if let selector = action.target {
        let stopAfter = selector.index.map { $0 + 1 } ?? 2
        let walk = collectWindowElements(target.ax, winFrame: target.window.frame, selector: selector, stopAfter: stopAfter)
        let matched = try selectTarget(from: walk.elements, selector: selector, traversalTruncated: walk.traversalTruncated)
        if (action.kind == "click" || action.kind == "double_click") && matched.enabled == false {
            throw DesktopError("目标控件当前处于禁用状态，无法点击。")
        }
        guard let axEl = matched.element else { throw DesktopError("无法定位目标控件。") }
        let pt = try target.point(for: axEl)
        return (pt, axEl)
    }
    guard let x = action.x, let y = action.y else { throw DesktopError("缺少窗口坐标或语义 target") }
    return (try target.point(x: x, y: y), nil)
}

func performApproved(_ action: Action, pid: pid_t, windowID: CGWindowID,
                     accessibility: SystemPermission = .accessibility, posting: SystemPermission = .postEvents) throws {
    guard accessibility.available(requestIfMissing: true),
          posting.available(requestIfMissing: true) else { throw DesktopError(accessRequested) }
    if action.kind == "wait_for" {
        try waitForCondition(action, pid: pid, windowID: windowID)
        return
    }
    let target = try Target(pid: pid, id: windowID)
    if action.kind == "focus_window" { try target.focus(); return }
    try target.requireFocus()
    switch action.kind {
    case "wait":
        guard let ms = action.ms, (50...5000).contains(ms) else { throw DesktopError("wait 的 ms 须在 50–5000 之间") }
        let deadline = ProcessInfo.processInfo.systemUptime + Double(ms) / 1000.0
        while true {
            try target.requireFocus()
            let remaining = deadline - ProcessInfo.processInfo.systemUptime
            if remaining <= 0 { return }
            RunLoop.current.run(until: Date(timeIntervalSinceNow: min(0.05, remaining)))
        }
    case "type":
        guard let text = action.text, !text.isEmpty, text.utf16.count <= 512 else { throw DesktopError("文本长度无效") }
        var chunk: [UInt16] = []
        for scalar in text.unicodeScalars {
            let next = String(scalar).utf16
            if chunk.count + next.count > 20 {
                try target.requireFocus()
                try keyboard(0, flags: [], units: chunk, pid: target.window.pid)
                chunk.removeAll(keepingCapacity: true)
            }
            chunk.append(contentsOf: next)
        }
        try target.requireFocus()
        try keyboard(0, flags: [], units: chunk, pid: target.window.pid)
    case "key":
        guard let code = keyCodes[action.key ?? ""] else { throw DesktopError("不支持这个键") }
        var mask: CGEventFlags = []
        for name in action.modifiers ?? [] {
            guard let flag = flags[name] else { throw DesktopError("不支持这个修饰键") }
            mask.insert(flag)
        }
        try keyboard(code, flags: mask, pid: target.window.pid)
    case "move", "click", "double_click", "scroll":
        let resolved = try resolvePointerLocation(action, target: target)
        let point = resolved.point
        if action.kind == "move" { try mouse(.mouseMoved, at: point); return }
        if action.kind == "scroll" {
            guard let dx = action.dx, let dy = action.dy,
                  let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) else { throw DesktopError("滚动参数无效") }
            try mouse(.mouseMoved, at: point)
            try target.requireFocus()
            let verifyPoint = try resolved.element.map { try target.point(for: $0) } ?? target.point(x: action.x!, y: action.y!)
            event.location = verifyPoint
            event.post(tap: .cghidEventTap)
            return
        }
        for count in 1...(action.kind == "double_click" ? 2 : 1) {
            var clickPoint = point
            if count == 2 {
                usleep(35_000)
                try target.requireFocus()
                clickPoint = try resolved.element.map { try target.point(for: $0) } ?? target.point(x: action.x!, y: action.y!)
            }
            try mouse(.leftMouseDown, at: clickPoint, count: Int64(count))
            try mouse(.leftMouseUp, at: clickPoint, count: Int64(count))
        }
    default: throw DesktopError("未知桌面动作")
    }
}

func captureAfterState(_ after: AfterOptions, pid: pid_t, windowID: CGWindowID, lastActionKind: String?) async -> JSON {
    if lastActionKind != "wait" && lastActionKind != "wait_for" {
        try? await Task.sleep(nanoseconds: 180_000_000)
    }
    var result: JSON
    do {
        result = try inspect(pid: pid, windowId: windowID, tree: after.tree == true, query: after.query)
        result["ok"] = true
    } catch {
        var fallback: JSON = ["ok": false, "notice": error.localizedDescription]
        if let front = try? inspect(pid: nil, windowId: nil, tree: false, query: nil) {
            fallback["currentFrontmost"] = front
        }
        return fallback
    }
    if after.screenshot == true, let output = after.output {
        do {
            result["screenshot"] = try await screenshot(displayID: nil, windowID: windowID, output: output, format: .jpeg, quality: 80)
        } catch {
            result["screenshotNotice"] = error.localizedDescription
        }
    }
    return result
}

func runBatch(
    _ actions: [Action],
    after: AfterOptions? = nil,
    pid: pid_t? = nil,
    windowID: CGWindowID? = nil,
    progress: (Int) -> Void = { _ in },
    captureAfter: ((AfterOptions, String?) async -> JSON)? = nil,
    execute: (Action) throws -> Void
) async throws -> JSON {
    var done = 0
    do {
        guard (1...8).contains(actions.count) else { throw DesktopError("一批需要 1–8 步动作") }
        return try await withDesktopLock {
            for action in actions {
                try execute(action)
                done += 1
                progress(done)
            }
            var out: JSON = ["completed": done]
            if let after {
                let lastKind = actions.last?.kind
                if let captureAfter {
                    out["after"] = await captureAfter(after, lastKind)
                } else if let pid, let windowID {
                    out["after"] = await captureAfterState(after, pid: pid, windowID: windowID, lastActionKind: lastKind)
                }
            }
            return out
        }
    } catch {
        throw DesktopError("已完成 \(done)/\(actions.count) 步，第 \(done + 1) 步未完成：\(error.localizedDescription)")
    }
}
