import Foundation

@main
struct Checks {
    static func main() throws {
        switch CommandLine.arguments[1] {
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
