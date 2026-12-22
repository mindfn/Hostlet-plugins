import AppKit
import ApplicationServices

typealias JSON = [String: Any]
struct DesktopError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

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

struct AxSelector: Decodable {
    var role: String?
    var label: String?
    var identifier: String?
    var match: String?
    var index: Int?
}

struct CollectedElement {
    let element: AXUIElement?
    let role: String
    let subrole: String?
    let label: String
    let identifier: String
    let value: String
    let states: [String]
    let actions: [String]
    let frame: CGRect
    let bounds: CGRect
    let enabled: Bool?
    let secure: Bool

    func json(id: Int) -> JSON {
        var node: JSON = [
            "id": id,
            "role": secure ? kAXSecureTextFieldSubrole : role,
            "bounds": [
                "x": Int(bounds.minX.rounded()),
                "y": Int(bounds.minY.rounded()),
                "width": Int(bounds.width.rounded()),
                "height": Int(bounds.height.rounded()),
            ],
        ]
        if !secure {
            if let subrole, !subrole.isEmpty { node["subrole"] = subrole }
            if !label.isEmpty { node["label"] = label }
            if !identifier.isEmpty { node["identifier"] = identifier }
            if !value.isEmpty { node["value"] = value }
            if !actions.isEmpty { node["actions"] = actions }
        }
        if !states.isEmpty { node["states"] = states }
        return node
    }
}

struct WalkResult {
    let elements: [CollectedElement]
    let traversalTruncated: Bool
    let outputTruncated: Bool
}

let interactiveRoles: Set<String> = [
    "AXButton", "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox", "AXCheckBox", "AXRadioButton",
    "AXPopUpButton", "AXMenuButton", "AXTab", "AXLink", "AXMenuItem", "AXSlider", "AXDisclosureTriangle",
    "AXIncrementor", "AXSegmentedControl", "AXSwitch", "AXToggleButton", "AXColorWell", "AXDateField",
]
let skipSubroles: Set<String> = [
    "AXIncrementPage", "AXDecrementPage", "AXIncrementArrow", "AXDecrementArrow",
]
let standardAxActions: Set<String> = [
    "AXPress", "AXShowMenu", "AXConfirm", "AXIncrement", "AXDecrement", "AXPick", "AXRaise", "AXCancel",
]
let valueRoles: Set<String> = [
    "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox", "AXCheckBox", "AXRadioButton",
    "AXSwitch", "AXToggleButton", "AXPopUpButton", "AXSlider", "AXIncrementor", "AXTab",
]
let editableRoles: Set<String> = [
    "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox",
]
let checkedRoles: Set<String> = [
    "AXCheckBox", "AXSwitch", "AXToggleButton",
]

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
func trimmedText(_ raw: Any?, limit: Int = 160) -> String {
    guard let str = raw as? String else { return "" }
    let cleaned = str.trimmingCharacters(in: .whitespacesAndNewlines)
    return cleaned.isEmpty ? "" : String(cleaned.prefix(limit))
}
func valueText(_ raw: CFTypeRef?, limit: Int = 160) -> String {
    if let s = raw as? String { return trimmedText(s, limit: limit) }
    if let n = raw as? NSNumber { return String(n.stringValue.prefix(limit)) }
    return ""
}
func standardActionsOf(_ element: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(element, &names) == .success, let list = names as? [String] else { return [] }
    return list.filter { standardAxActions.contains($0) }
}
func isAttributeSettable(_ element: AXUIElement, _ key: String) -> Bool {
    var settable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(element, key as CFString, &settable) == .success && settable.boolValue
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

func matchesSelector(_ candidate: CollectedElement, _ selector: AxSelector) -> Bool {
    if let role = selector.role?.trimmingCharacters(in: .whitespacesAndNewlines), !role.isEmpty {
        let candidateRole = candidate.secure ? kAXSecureTextFieldSubrole : candidate.role
        if candidateRole != role && candidate.subrole != role { return false }
    }
    if let identifier = selector.identifier?.trimmingCharacters(in: .whitespacesAndNewlines), !identifier.isEmpty {
        if candidate.secure || candidate.identifier != identifier { return false }
    }
    if let rawLabel = selector.label {
        let needle = rawLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        if !needle.isEmpty {
            if candidate.secure { return false }
            let candidateLabel = candidate.label.trimmingCharacters(in: .whitespacesAndNewlines)
            if (selector.match ?? "exact") == "contains" {
                if !candidateLabel.localizedCaseInsensitiveContains(needle) { return false }
            } else {
                if candidateLabel != needle { return false }
            }
        }
    }
    return true
}

func matchesQuery(_ candidate: CollectedElement, _ query: String) -> Bool {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    if needle.isEmpty { return true }
    let roleText = candidate.secure ? kAXSecureTextFieldSubrole : candidate.role
    if roleText.localizedCaseInsensitiveContains(needle) { return true }
    if candidate.secure { return false }
    if let sub = candidate.subrole, sub.localizedCaseInsensitiveContains(needle) { return true }
    if candidate.label.localizedCaseInsensitiveContains(needle) { return true }
    if candidate.identifier.localizedCaseInsensitiveContains(needle) { return true }
    if candidate.value.localizedCaseInsensitiveContains(needle) { return true }
    return false
}

func selectTarget(from matches: [CollectedElement], selector: AxSelector, traversalTruncated: Bool) throws -> CollectedElement {
    if let index = selector.index {
        guard index >= 0 else { throw DesktopError("控件索引无效。") }
        if index < matches.count { return matches[index] }
        if traversalTruncated { throw DesktopError("控件树被截断，无法确认是否存在第 \(index + 1) 个匹配控件。") }
        if matches.isEmpty { throw DesktopError("未找到匹配的控件，请重新 inspect 确认。") }
        throw DesktopError("匹配到 \(matches.count) 个控件，但 index=\(index) 越界。")
    }
    if matches.count > 1 {
        throw DesktopError("匹配到多个控件，请补充 role / identifier / label 或指定 index。")
    }
    if matches.count == 1 {
        if traversalTruncated {
            throw DesktopError("控件树被截断，无法确认目标控件唯一，请补充条件或指定 index。")
        }
        return matches[0]
    }
    if traversalTruncated {
        throw DesktopError("控件树被截断，无法确认目标控件是否存在。")
    }
    throw DesktopError("未找到匹配的控件，请重新 inspect 确认。")
}

private func childrenOf(_ element: AXUIElement, role: String, cap: Int) -> (children: [AXUIElement], truncated: Bool) {
    if role == "AXTable" || role == "AXOutline" {
        if let rows = attr(element, kAXVisibleRowsAttribute) as? [AXUIElement], !rows.isEmpty {
            return (Array(rows.prefix(cap)), rows.count > cap)
        }
    }
    if let visible = attr(element, kAXVisibleChildrenAttribute) as? [AXUIElement], !visible.isEmpty {
        return (Array(visible.prefix(cap)), visible.count > cap)
    }
    var count: CFIndex = 0
    guard AXUIElementGetAttributeValueCount(element, kAXChildrenAttribute as CFString, &count) == .success, count > 0 else {
        return ([], false)
    }
    let take = min(count, cap)
    var raw: CFArray?
    guard AXUIElementCopyAttributeValues(element, kAXChildrenAttribute as CFString, 0, take, &raw) == .success,
          let children = raw as? [AXUIElement] else {
        return ([], true)
    }
    return (children, count > cap)
}

func collectWindowElements(
    _ window: AXUIElement,
    winFrame: CGRect,
    query: String? = nil,
    selector: AxSelector? = nil,
    stopAfter: Int? = nil,
    maxResults: Int = 80,
    maxDepth: Int = 16,
    maxVisited: Int = 1500,
    perNodeChildren: Int = 80,
    deadlineSeconds: Double = 2.0
) -> WalkResult {
    let deadline = ProcessInfo.processInfo.systemUptime + max(0.05, deadlineSeconds)
    let visibleArea = winFrame.insetBy(dx: -4, dy: -4)
    var queue: [(AXUIElement, Int)] = [(window, 0)]
    var head = 0
    var visited = 0
    var traversalTruncated = false
    var outputTruncated = false
    var matched: [CollectedElement] = []

    while head < queue.count {
        if visited >= maxVisited || ProcessInfo.processInfo.systemUptime >= deadline {
            traversalTruncated = true
            break
        }
        let (element, depth) = queue[head]
        head += 1
        visited += 1

        let role = attr(element, kAXRoleAttribute) as? String ?? "AXUnknown"
        let subrole = attr(element, kAXSubroleAttribute) as? String
        if let subrole, skipSubroles.contains(subrole) { continue }

        let elementFrame = frameOf(element)
        if depth > 1, let f = elementFrame, !f.isEmpty, !visibleArea.intersects(f) { continue }

        let isSecure = subrole == kAXSecureTextFieldSubrole
        if isSecure {
            if let f = elementFrame, !f.isEmpty, winFrame.intersects(f) {
                var states: [String] = []
                let enabled = attr(element, kAXEnabledAttribute) as? Bool
                if enabled == false { states.append("disabled") }
                if attr(element, kAXFocusedAttribute) as? Bool == true { states.append("focused") }
                let rel = CGRect(x: f.minX - winFrame.minX, y: f.minY - winFrame.minY, width: f.width, height: f.height)
                let candidate = CollectedElement(
                    element: element, role: kAXSecureTextFieldSubrole, subrole: kAXSecureTextFieldSubrole,
                    label: "", identifier: "", value: "", states: states, actions: [],
                    frame: f, bounds: rel, enabled: enabled, secure: true
                )
                let keep = (selector == nil || matchesSelector(candidate, selector!))
                    && (query == nil || matchesQuery(candidate, query!))
                if keep {
                    if let limit = stopAfter {
                        matched.append(candidate)
                        if matched.count >= limit { break }
                    } else if matched.count < maxResults {
                        matched.append(candidate)
                    } else {
                        outputTruncated = true
                        break
                    }
                }
            }
            continue
        }

        let isInteractive = interactiveRoles.contains(role)
        let isTextRole = role == "AXStaticText" || role == "AXHeading"
        if (isInteractive || isTextRole), let f = elementFrame, !f.isEmpty, winFrame.intersects(f) {
            let title = trimmedText(attr(element, kAXTitleAttribute))
            let desc = trimmedText(attr(element, kAXDescriptionAttribute))
            let placeholder = trimmedText(attr(element, kAXPlaceholderValueAttribute))
            let help = trimmedText(attr(element, kAXHelpAttribute))
            let rawVal = (isTextRole || valueRoles.contains(role)) ? attr(element, kAXValueAttribute) : nil
            let strVal = trimmedText(rawVal)
            let label = [title, desc, placeholder, (isTextRole || role == "AXTextField") ? strVal : "", help].first { !$0.isEmpty } ?? ""
            let rawIdent = trimmedText(attr(element, kAXIdentifierAttribute))
            let identifier = rawIdent.hasPrefix("_NS:") ? "" : rawIdent

            if !label.isEmpty || isInteractive {
                var states: [String] = []
                let enabled = attr(element, kAXEnabledAttribute) as? Bool
                if enabled == false { states.append("disabled") }
                if attr(element, kAXFocusedAttribute) as? Bool == true { states.append("focused") }
                if attr(element, kAXSelectedAttribute) as? Bool == true { states.append("selected") }
                if attr(element, kAXExpandedAttribute) as? Bool == true { states.append("expanded") }
                if checkedRoles.contains(role), (rawVal as? NSNumber)?.intValue == 1 { states.append("checked") }
                if editableRoles.contains(role), isAttributeSettable(element, kAXValueAttribute) { states.append("editable") }

                let val: String
                if valueRoles.contains(role) {
                    let v = valueText(rawVal)
                    val = (v == label) ? "" : v
                } else {
                    val = ""
                }
                let actions = isInteractive ? standardActionsOf(element) : []
                let rel = CGRect(x: f.minX - winFrame.minX, y: f.minY - winFrame.minY, width: f.width, height: f.height)
                let candidate = CollectedElement(
                    element: element, role: role, subrole: subrole, label: label,
                    identifier: identifier, value: val, states: states, actions: actions,
                    frame: f, bounds: rel, enabled: enabled, secure: false
                )
                let keep = (selector == nil || matchesSelector(candidate, selector!))
                    && (query == nil || matchesQuery(candidate, query!))
                if keep {
                    if let limit = stopAfter {
                        matched.append(candidate)
                        if matched.count >= limit { break }
                    } else if matched.count < maxResults {
                        matched.append(candidate)
                    } else {
                        outputTruncated = true
                        break
                    }
                }
            }
        }

        let next = childrenOf(element, role: role, cap: perNodeChildren)
        if next.truncated { traversalTruncated = true }
        if !next.children.isEmpty {
            if depth >= maxDepth {
                traversalTruncated = true
            } else {
                for child in next.children {
                    queue.append((child, depth + 1))
                }
            }
        }
    }

    return WalkResult(elements: matched, traversalTruncated: traversalTruncated, outputTruncated: outputTruncated)
}

func focusedElementSummary(in app: AXUIElement, window axWindow: AXUIElement, winFrame: CGRect) -> JSON? {
    guard let focused = elementAttr(app, kAXFocusedUIElementAttribute) else { return nil }
    let belongsToWindow = CFEqual(focused, axWindow)
        || elementAttr(focused, kAXWindowAttribute).map({ CFEqual($0, axWindow) }) == true
    guard belongsToWindow else { return nil }

    let subrole = attr(focused, kAXSubroleAttribute) as? String
    let isSecure = subrole == kAXSecureTextFieldSubrole
    let role = isSecure ? kAXSecureTextFieldSubrole : (attr(focused, kAXRoleAttribute) as? String ?? "AXUnknown")
    var out: JSON = ["role": role]
    if let f = frameOf(focused), !f.isEmpty {
        out["bounds"] = [
            "x": Int((f.minX - winFrame.minX).rounded()),
            "y": Int((f.minY - winFrame.minY).rounded()),
            "width": Int(f.width.rounded()),
            "height": Int(f.height.rounded()),
        ]
    }
    if !isSecure {
        if let subrole, !subrole.isEmpty { out["subrole"] = subrole }
        let label = [
            trimmedText(attr(focused, kAXTitleAttribute)),
            trimmedText(attr(focused, kAXDescriptionAttribute)),
            trimmedText(attr(focused, kAXPlaceholderValueAttribute)),
            trimmedText(attr(focused, kAXHelpAttribute)),
        ].first { !$0.isEmpty } ?? ""
        if !label.isEmpty { out["label"] = label }
        let rawIdent = trimmedText(attr(focused, kAXIdentifierAttribute))
        if !rawIdent.isEmpty && !rawIdent.hasPrefix("_NS:") { out["identifier"] = rawIdent }
        if editableRoles.contains(role), isAttributeSettable(focused, kAXValueAttribute) { out["editable"] = true }
    }
    return out
}

func treeJSON(_ window: AXUIElement, winFrame: CGRect, query: String? = nil) -> JSON {
    let trimmedQuery = query?.trimmingCharacters(in: .whitespacesAndNewlines)
    let activeQuery = (trimmedQuery?.isEmpty == false) ? trimmedQuery : nil
    let walk = collectWindowElements(window, winFrame: winFrame, query: activeQuery)
    var out: JSON = [
        "elements": walk.elements.enumerated().map { $1.json(id: $0 + 1) },
        "truncated": walk.traversalTruncated || walk.outputTruncated,
    ]
    if let activeQuery { out["query"] = activeQuery }
    return out
}

func inspect(
    pid: pid_t? = nil,
    windowId: CGWindowID? = nil,
    tree: Bool = false,
    query: String? = nil,
    access: SystemPermission = .accessibility
) throws -> JSON {
    let trimmedQuery = query?.trimmingCharacters(in: .whitespacesAndNewlines)
    let activeQuery = (trimmedQuery?.isEmpty == false) ? trimmedQuery : nil
    let wantTree = tree || activeQuery != nil

    if (pid != nil) != (windowId != nil) {
        throw DesktopError("指定目标窗口时必须同时提供 pid 和 windowId。")
    }

    let allWindows = try visibleWindows()
    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier

    if let targetPid = pid, let targetWindowId = windowId {
        guard let target = allWindows.first(where: { $0.pid == targetPid && $0.id == targetWindowId }) else {
            throw DesktopError("目标窗口已消失、隐藏或不可见，请重新列出窗口。")
        }
        var result: JSON = ["app": target.app, "pid": target.pid, "frontmost": frontPid == target.pid, "window": target.fields]
        guard access.available(requestIfMissing: wantTree) else {
            result["notice"] = wantTree ? accessRequested : "读取窗口控件树和焦点控件需要辅助功能权限。" + accessHelp
            return result
        }
        let app = AXUIElementCreateApplication(target.pid)
        let axWindow = try resolveAX(target, app: app, siblings: allWindows)
        let axTitle = trimmedText(attr(axWindow, kAXTitleAttribute))
        if target.title.isEmpty && !axTitle.isEmpty {
            var fields = target.fields
            fields["title"] = axTitle
            result["window"] = fields
        }
        let isFocusedWin = frontPid == target.pid
            && elementAttr(app, kAXFocusedWindowAttribute).map({ CFEqual($0, axWindow) }) == true
        result["frontmost"] = isFocusedWin
        if let focused = focusedElementSummary(in: app, window: axWindow, winFrame: target.frame) {
            result["focused"] = focused
        }
        if wantTree {
            result["tree"] = treeJSON(axWindow, winFrame: target.frame, query: activeQuery)
        }
        return result
    }

    guard let front = NSWorkspace.shared.frontmostApplication else { throw DesktopError("当前登录会话没有前台应用") }
    let frontAppPid = front.processIdentifier
    var result: JSON = ["app": front.localizedName ?? "", "pid": frontAppPid, "frontmost": true]
    let siblings = allWindows.filter { $0.pid == frontAppPid }
    guard access.available(requestIfMissing: wantTree) else {
        if siblings.count == 1 { result["window"] = siblings[0].fields }
        result["notice"] = wantTree ? accessRequested : "读取聚焦窗口和辅助功能树需要辅助功能权限。" + accessHelp
        return result
    }
    let app = AXUIElementCreateApplication(frontAppPid)
    guard let focused = elementAttr(app, kAXFocusedWindowAttribute) else {
        result["notice"] = "应用未公开聚焦窗口。"
        return result
    }
    guard let frame = frameOf(focused) else {
        result["notice"] = "无法读取聚焦窗口的逻辑边界。"
        return result
    }
    let title = trimmedText(attr(focused, kAXTitleAttribute))
    if let match = siblings.first(where: { uniquelyMatches($0, frame: frame, title: title, siblings: siblings) }) {
        var fields = match.fields
        if match.title.isEmpty && !title.isEmpty { fields["title"] = title }
        result["window"] = fields
    } else {
        result["notice"] = "无法将聚焦窗口唯一对应到可见窗口编号。"
    }
    if let focusedEl = focusedElementSummary(in: app, window: focused, winFrame: frame) {
        result["focused"] = focusedEl
    }
    if wantTree {
        result["tree"] = treeJSON(focused, winFrame: frame, query: activeQuery)
    }
    return result
}
