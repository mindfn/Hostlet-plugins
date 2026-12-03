import AppKit
import ApplicationServices

typealias JSON = [String: Any]
struct DesktopError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

let recordingHelp = "请打开「系统设置 → 隐私与安全性 → 屏幕与系统音频录制（屏幕录制）」，给系统列出的承载进程授权后重试。"
let accessHelp = "请打开「系统设置 → 隐私与安全性 → 辅助功能」，给系统列出的承载进程授权后重试。"

extension CGRect {
    var fields: JSON { ["x": minX, "y": minY, "width": width, "height": height] }
    func matches(_ other: CGRect) -> Bool {
        abs(minX - other.minX) <= 1 && abs(minY - other.minY) <= 1 &&
        abs(width - other.width) <= 1 && abs(height - other.height) <= 1
    }
}

struct Window {
    let id: CGWindowID
    let pid: pid_t
    let app: String
    let title: String
    let frame: CGRect
    var fields: JSON { ["windowId": id, "pid": pid, "app": app, "title": title, "bounds": frame.fields] }
    func globalPoint(x: Int, y: Int) throws -> CGPoint {
        guard x >= 0, y >= 0, CGFloat(x) < frame.width, CGFloat(y) < frame.height else { throw DesktopError("坐标超出目标窗口") }
        return CGPoint(x: frame.minX + CGFloat(x), y: frame.minY + CGFloat(y))
    }
}

func visibleWindows() throws -> [Window] {
    guard let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [JSON] else {
        throw DesktopError("无法读取登录会话的窗口列表。")
    }
    return rows.compactMap { row in
        guard row[kCGWindowLayer as String] as? Int == 0,
              (row[kCGWindowAlpha as String] as? Double ?? 1) > 0,
              let id = row[kCGWindowNumber as String] as? CGWindowID,
              let pid = row[kCGWindowOwnerPID as String] as? pid_t,
              let bounds = row[kCGWindowBounds as String] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: bounds), !frame.isEmpty else { return nil }
        return Window(id: id, pid: pid, app: row[kCGWindowOwnerName as String] as? String ?? "",
                      title: row[kCGWindowName as String] as? String ?? "", frame: frame)
    }
}

func listWindows() throws -> JSON {
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &count) == .success else { throw DesktopError("无法列出显示器") }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    guard CGGetActiveDisplayList(count, &ids, &count) == .success else { throw DesktopError("无法列出显示器") }
    var result: JSON = ["windows": try visibleWindows().map(\.fields),
                        "displays": ids.prefix(Int(count)).map { ["displayId": $0, "main": $0 == CGMainDisplayID(), "bounds": CGDisplayBounds($0).fields] as JSON }]
    if !CGPreflightScreenCaptureAccess() { result["notice"] = "窗口列表或标题可能不完整。" + recordingHelp }
    return result
}

func attr(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var result: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, key as CFString, &result) == .success ? result : nil
}
func elementAttr(_ element: AXUIElement, _ key: String) -> AXUIElement? {
    guard let value = attr(element, key), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}
func frameOf(_ element: AXUIElement) -> CGRect? {
    guard let position = attr(element, kAXPositionAttribute), CFGetTypeID(position) == AXValueGetTypeID(),
          let size = attr(element, kAXSizeAttribute), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    var origin = CGPoint.zero, dimensions = CGSize.zero
    guard AXValueGetValue(position as! AXValue, .cgPoint, &origin), AXValueGetValue(size as! AXValue, .cgSize, &dimensions) else { return nil }
    return CGRect(origin: origin, size: dimensions)
}

// Public AX has no WindowServer window ID. Both sides of the geometry/title match must be unique.
func uniquelyMatches(_ window: Window, frame: CGRect, title: String, siblings: [Window]) -> Bool {
    let matches = siblings.filter { $0.pid == window.pid && $0.frame.matches(frame) }
    if matches.count == 1 { return matches[0].id == window.id }
    let titled = matches.filter { !$0.title.isEmpty && $0.title == title }
    return titled.count == 1 && titled[0].id == window.id
}
func resolveAX(_ window: Window, app: AXUIElement, siblings: [Window]) throws -> AXUIElement {
    let candidates = (attr(app, kAXWindowsAttribute) as? [AXUIElement] ?? []).filter { candidate in
        guard let frame = frameOf(candidate), window.frame.matches(frame) else { return false }
        return uniquelyMatches(window, frame: frame, title: attr(candidate, kAXTitleAttribute) as? String ?? "", siblings: siblings)
    }
    if candidates.count == 1 { return candidates[0] }
    let titled = candidates.filter { !window.title.isEmpty && attr($0, kAXTitleAttribute) as? String == window.title }
    guard titled.count == 1 else { throw DesktopError("无法唯一辨认目标辅助功能窗口，请重新查看窗口。") }
    return titled[0]
}

func treeOf(_ window: AXUIElement) -> JSON {
    var remaining = 80, truncated = false
    let deadline = ProcessInfo.processInfo.systemUptime + 2
    func visit(_ element: AXUIElement, _ depth: Int) -> JSON {
        remaining -= 1
        let role = attr(element, kAXRoleAttribute) as? String ?? "AXUnknown"
        if attr(element, kAXSubroleAttribute) as? String == kAXSecureTextFieldSubrole { return ["role": kAXSecureTextFieldSubrole] }
        var node: JSON = ["role": role]
        if let label = (attr(element, kAXTitleAttribute) as? String) ?? (attr(element, kAXDescriptionAttribute) as? String), !label.isEmpty {
            node["label"] = String(label.prefix(160))
        }
        var count: CFIndex = 0
        guard AXUIElementGetAttributeValueCount(element, kAXChildrenAttribute as CFString, &count) == .success, count > 0 else { return node }
        if remaining == 0 || depth >= 4 || ProcessInfo.processInfo.systemUptime > deadline { truncated = true; return node }
        var raw: CFArray?
        let take = min(count, remaining)
        guard AXUIElementCopyAttributeValues(element, kAXChildrenAttribute as CFString, 0, take, &raw) == .success,
              let children = raw as? [AXUIElement] else { truncated = true; return node }
        var result: [JSON] = []
        for child in children {
            if remaining == 0 || ProcessInfo.processInfo.systemUptime > deadline { break }
            result.append(visit(child, depth + 1))
        }
        if result.count < count { truncated = true }
        node["children"] = result
        return node
    }
    let root = visit(window, 0)
    return ["root": root, "truncated": truncated]
}

func inspect(tree: Bool) throws -> JSON {
    guard let front = NSWorkspace.shared.frontmostApplication else { throw DesktopError("当前登录会话没有前台应用") }
    let pid = front.processIdentifier
    var result: JSON = ["app": front.localizedName ?? "", "pid": pid]
    let siblings = try visibleWindows().filter { $0.pid == pid }
    guard AXIsProcessTrusted() else {
        if siblings.count == 1 { result["window"] = siblings[0].fields }
        result["notice"] = "读取聚焦窗口和辅助功能树需要辅助功能权限。" + accessHelp
        return result
    }
    let app = AXUIElementCreateApplication(pid)
    guard let focused = elementAttr(app, kAXFocusedWindowAttribute) else {
        result["notice"] = "应用未公开聚焦窗口。"; return result
    }
    if let frame = frameOf(focused) {
        let title = attr(focused, kAXTitleAttribute) as? String ?? ""
        if let match = siblings.first(where: { uniquelyMatches($0, frame: frame, title: title, siblings: siblings) }) {
            var fields = match.fields
            if match.title.isEmpty { fields["title"] = title }
            result["window"] = fields
        } else { result["notice"] = "无法将聚焦窗口唯一对应到可见窗口编号。" }
    }
    if tree { result["tree"] = treeOf(focused) }
    return result
}
