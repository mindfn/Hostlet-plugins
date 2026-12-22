import AppKit

func syntheticRGBAImage(width: Int, height: Int) -> CGImage {
    let cs = CGColorSpaceCreateDeviceRGB()
    let ctx = CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
        space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!
    ctx.clear(CGRect(x: 0, y: 0, width: width, height: height))
    for y in 0..<height {
        for x in 0..<width {
            let r = CGFloat((x * 7 + y * 3) % 256) / 255.0
            let g = CGFloat((x * 5 ^ y * 11) % 256) / 255.0
            let b = CGFloat((x * 13 + y * 17) % 256) / 255.0
            let a: CGFloat = (x < 8 && y < 8) ? 0.0 : 1.0
            ctx.setFillColor(red: r, green: g, blue: b, alpha: a)
            ctx.fill(CGRect(x: x, y: y, width: 1, height: 1))
        }
    }
    return ctx.makeImage()!
}

func makeCandidate(
    role: String,
    subrole: String? = nil,
    label: String = "",
    identifier: String = "",
    value: String = "",
    secure: Bool = false
) -> CollectedElement {
    let rect = CGRect(x: 10, y: 20, width: 80, height: 28)
    return CollectedElement(
        element: nil, role: role, subrole: subrole,
        label: secure ? "" : label,
        identifier: secure ? "" : identifier,
        value: secure ? "" : value,
        states: [], actions: [], frame: rect, bounds: rect, enabled: true, secure: secure
    )
}

@main
struct Checks {
    static func main() async throws {
        switch CommandLine.arguments[1] {
        case "permissions":
            var requests = 0
            var granted = false
            let access = SystemPermission(check: { granted }, request: { requests += 1; return false })
            precondition(!access.available(requestIfMissing: false) && requests == 0)
            do {
                _ = try await screenshot(displayID: nil, windowID: nil, output: "", access: access)
                preconditionFailure("a denied screen request must stop before capture")
            } catch {
                precondition(error.localizedDescription == recordingRequested && requests == 1)
            }
            if NSWorkspace.shared.frontmostApplication != nil {
                _ = try inspect(tree: false, access: access)
                precondition(requests == 1)
                let read = try inspect(tree: true, access: access)
                precondition(read["notice"] as? String == accessRequested && requests == 2)
                let readQuery = try inspect(tree: false, query: "发送", access: access)
                precondition(readQuery["notice"] as? String == accessRequested && requests == 3)
            }
            let previous = requests
            granted = true
            precondition(access.available(requestIfMissing: true) && requests == previous)
            let allowedImmediately = SystemPermission(check: { false }, request: { true })
            precondition(allowedImmediately.available(requestIfMissing: true))
            let denied = SystemPermission(check: { false }, request: { requests += 1; return false })
            let unexpected = SystemPermission(check: { preconditionFailure("AX denial must stop before event posting") },
                                              request: { preconditionFailure("unexpected event request") })
            for (ax, posting) in [(denied, unexpected), (access, denied)] {
                let before = requests
                do {
                    try performApproved(Action(kind: "focus_window"), pid: -1, windowID: 0, accessibility: ax, posting: posting)
                    preconditionFailure("ungranted input must stop before resolving the target")
                } catch {
                    precondition(error.localizedDescription == accessRequested && requests == before + 1)
                }
            }
        case "geometry":
            let frame = CGRect(x: -1200, y: -40, width: 800, height: 600)
            let a = Window(id: 10, pid: 18, app: "Fixture", title: "First", frame: frame)
            let b = Window(id: 11, pid: 18, app: "Fixture", title: "Second", frame: frame)
            let point = try a.globalPoint(x: 96, y: 80)
            precondition(point == CGPoint(x: -1104, y: 40))
            precondition((try? a.globalPoint(x: 800, y: 0)) == nil)
            precondition(uniquelyMatches(a, frame: frame, title: "First", siblings: [a, b]))
            precondition(!uniquelyMatches(a, frame: frame, title: "", siblings: [a, b]))
            precondition(!uniquelyMatches(a, frame: frame, title: "Second", siblings: [a, b]))
        case "image":
            let img = syntheticRGBAImage(width: 96, height: 96)
            let jpg80 = try encodeImage(img, format: .jpeg, quality: 80)
            let jpg45 = try encodeImage(img, format: .jpeg, quality: 45)
            let jpg95 = try encodeImage(img, format: .jpeg, quality: 95)
            let png = try encodeImage(img, format: .png, quality: 80)
            precondition(jpg80.count > 4 && jpg80[0] == 0xFF && jpg80[1] == 0xD8 && jpg80[jpg80.count - 2] == 0xFF && jpg80[jpg80.count - 1] == 0xD9)
            precondition(png.count > 8 && png[0] == 0x89 && png[1] == 0x50 && png[2] == 0x4E && png[3] == 0x47)
            precondition(jpg80.count < png.count, "JPEG should be smaller than PNG")
            precondition(jpg45.count < jpg95.count, "Lower JPEG quality should be smaller")
            precondition((try? encodeImage(img, format: .jpeg, quality: 39)) == nil)
            precondition((try? encodeImage(img, format: .jpeg, quality: 96)) == nil)
        case "selector":
            let btnSend = makeCandidate(role: "AXButton", label: "发送消息", identifier: "send-btn")
            let btnDelete1 = makeCandidate(role: "AXButton", label: "删除草稿", identifier: "del-1")
            let btnDelete2 = makeCandidate(role: "AXButton", label: "删除项目", identifier: "del-2")
            let search = makeCandidate(role: "AXTextField", subrole: "AXSearchField", label: "搜索", value: "abc")
            let secret = makeCandidate(role: "AXTextField", subrole: kAXSecureTextFieldSubrole, label: "密码", value: "s3cr3t", secure: true)

            precondition(matchesSelector(btnSend, AxSelector(role: "AXButton", label: " 发送消息 ", match: "exact")))
            precondition(!matchesSelector(btnSend, AxSelector(role: "AXButton", label: "发送", match: "exact")))
            precondition(matchesSelector(btnSend, AxSelector(role: "AXButton", label: "发送", match: "contains")))
            precondition(matchesSelector(btnSend, AxSelector(identifier: "send-btn")))
            precondition(matchesSelector(search, AxSelector(role: "AXSearchField")))
            precondition(matchesQuery(search, "abc"))
            precondition(!matchesSelector(secret, AxSelector(label: "密码", match: "contains")))
            precondition(!matchesQuery(secret, "s3cr3t"))
            precondition(matchesSelector(secret, AxSelector(role: kAXSecureTextFieldSubrole)))

            // Unique match succeeds when not truncated
            let picked = try selectTarget(from: [btnSend], selector: AxSelector(role: "AXButton", label: "发送消息"), traversalTruncated: false)
            precondition(picked.identifier == "send-btn")

            // Single match MUST FAIL CLOSED when truncated and index is omitted
            do {
                _ = try selectTarget(from: [btnSend], selector: AxSelector(role: "AXButton", label: "发送消息"), traversalTruncated: true)
                preconditionFailure("truncated single match without index must fail")
            } catch {
                precondition(error.localizedDescription.contains("控件树被截断"))
            }

            // Multiple matches without index fails; with index succeeds
            do {
                _ = try selectTarget(from: [btnDelete1, btnDelete2], selector: AxSelector(role: "AXButton", label: "删除", match: "contains"), traversalTruncated: false)
                preconditionFailure("ambiguous matches without index must fail")
            } catch {
                precondition(error.localizedDescription.contains("匹配到多个控件"))
            }
            let second = try selectTarget(from: [btnDelete1, btnDelete2], selector: AxSelector(role: "AXButton", label: "删除", match: "contains", index: 1), traversalTruncated: true)
            precondition(second.identifier == "del-2")

            // Missing index when truncated reports truncation
            do {
                _ = try selectTarget(from: [btnDelete1], selector: AxSelector(role: "AXButton", label: "删除", match: "contains", index: 1), traversalTruncated: true)
                preconditionFailure("missing indexed match when truncated must fail")
            } catch {
                precondition(error.localizedDescription.contains("控件树被截断"))
            }
        case "hitcheck":
            // Tree: window(0) -> panel(1) -> button(2) -> label(3); window(0) -> overlay(4) -> badge(5)
            let parents: [Int: Int] = [1: 0, 2: 1, 3: 2, 4: 0, 5: 4]
            let check = { (hit: Int, target: Int) in
                isSameOrDescendant(hit, of: target, maxDepth: 24, parentOf: { parents[$0] }, equals: ==)
            }
            precondition(check(2, 2))
            precondition(check(3, 2))
            precondition(!check(5, 2))
            precondition(!check(1, 2))
            precondition(!check(0, 2))
            // Cycle guard must terminate and return false
            let cycle: [Int: Int] = [10: 11, 11: 10]
            precondition(!isSameOrDescendant(10, of: 99, maxDepth: 8, parentOf: { cycle[$0] }, equals: ==))
        case "after":
            var afterCalled = 0
            let res = try await runBatch(
                [Action(kind: "focus_window"), Action(kind: "wait", ms: 50)],
                after: AfterOptions(tree: true),
                captureAfter: { _, lastKind in
                    afterCalled += 1
                    precondition(lastKind == "wait")
                    return ["ok": false, "notice": "目标窗口已关闭"]
                }
            ) { _ in }
            precondition(afterCalled == 1)
            precondition(res["completed"] as? Int == 2)
            precondition((res["after"] as? JSON)?["ok"] as? Bool == false)
            do {
                _ = try await runBatch(
                    [Action(kind: "focus_window")],
                    after: AfterOptions(tree: true),
                    captureAfter: { _, _ in preconditionFailure("after must not run on failed batch") }
                ) { _ in throw DesktopError("目标已失焦") }
                preconditionFailure("failed batch must throw")
            } catch {
                precondition(error.localizedDescription.contains("已完成 0/1 步"))
            }
        case "hold":
            try await withDesktopLock {
                FileHandle.standardOutput.write(Data("locked\n".utf8))
                _ = FileHandle.standardInput.readDataToEndOfFile()
            }
        case "batch", "partial":
            let partial = CommandLine.arguments[1] == "partial"
            let actions = [Action(kind: "focus_window"), Action(kind: "click")]
            do {
                let result = try await runBatch(actions) { if partial && $0.kind == "click" { throw DesktopError("目标已失焦") } }
                print(result["completed"]!)
            } catch { print(error.localizedDescription) }
        default: exit(2)
        }
    }
}
