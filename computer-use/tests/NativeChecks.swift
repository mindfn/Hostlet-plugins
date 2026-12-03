import AppKit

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
        case "hold":
            try withDesktopLock {
                FileHandle.standardOutput.write(Data("locked\n".utf8))
                _ = FileHandle.standardInput.readDataToEndOfFile()
            }
        case "batch", "partial":
            let partial = CommandLine.arguments[1] == "partial"
            let actions = [Action(kind: "focus_window"), Action(kind: "click")]
            do {
                let result = try runBatch(actions) { if partial && $0.kind == "click" { throw DesktopError("目标已失焦") } }
                print(result["completed"]!)
            } catch { print(error.localizedDescription) }
        default: exit(2)
        }
    }
}
