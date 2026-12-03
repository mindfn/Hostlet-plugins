import AppKit
import ApplicationServices
import Darwin

struct Action: Decodable {
    let kind: String
    var x: Int?, y: Int?, dx: Int32?, dy: Int32?, text: String?, key: String?, modifiers: [String]?
}

func withDesktopLock<T>(_ body: () throws -> T) throws -> T {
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
    return try body()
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
        guard focused else { throw DesktopError("目标已失焦，请重新查看并在需要时显式加入 focus_window。") }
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

func performApproved(_ action: Action, pid: pid_t, windowID: CGWindowID,
                     accessibility: SystemPermission = .accessibility, posting: SystemPermission = .postEvents) throws {
    guard accessibility.available(requestIfMissing: true),
          posting.available(requestIfMissing: true) else { throw DesktopError(accessRequested) }
    let target = try Target(pid: pid, id: windowID)
    if action.kind == "focus_window" { try target.focus(); return }
    try target.requireFocus()
    switch action.kind {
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
        guard let x = action.x, let y = action.y else { throw DesktopError("缺少窗口坐标") }
        let point = try target.point(x: x, y: y)
        if action.kind == "move" { try mouse(.mouseMoved, at: point); return }
        if action.kind == "scroll" {
            guard let dx = action.dx, let dy = action.dy,
                  let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) else { throw DesktopError("滚动参数无效") }
            try mouse(.mouseMoved, at: point)
            try target.requireFocus()
            _ = try target.point(x: x, y: y)
            event.location = point
            event.post(tap: .cghidEventTap)
            return
        }
        for count in 1...(action.kind == "double_click" ? 2 : 1) {
            if count == 2 {
                usleep(35_000)
                try target.requireFocus()
                _ = try target.point(x: x, y: y)
            }
            try mouse(.leftMouseDown, at: point, count: Int64(count))
            try mouse(.leftMouseUp, at: point, count: Int64(count))
        }
    default: throw DesktopError("未知桌面动作")
    }
}

func runBatch(_ actions: [Action], progress: (Int) -> Void = { _ in }, execute: (Action) throws -> Void) throws -> JSON {
    var done = 0
    do {
        guard (1...8).contains(actions.count) else { throw DesktopError("一批需要 1–8 步动作") }
        try withDesktopLock {
            for action in actions {
                try execute(action)
                done += 1
                progress(done)
            }
        }
        return ["completed": done]
    } catch {
        throw DesktopError("已完成 \(done)/\(actions.count) 步，第 \(done + 1) 步未完成：\(error.localizedDescription)")
    }
}
