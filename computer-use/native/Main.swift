import AppKit
import ApplicationServices

struct Request: Decodable {
    var pid: pid_t?, windowId: CGWindowID?, displayId: CGDirectDisplayID?, output: String?, tree: Bool?, actions: [Action]?
}

@main
struct Desktop {
    static func main() async {
        umask(0o077)
        AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 0.4)
        let result: JSON
        do {
            let request = try JSONDecoder().decode(Request.self, from: FileHandle.standardInput.readDataToEndOfFile())
            switch CommandLine.arguments.dropFirst().first {
            case "windows": result = try listWindows()
            case "inspect": result = try inspect(tree: request.tree == true)
            case "screenshot":
                guard let output = request.output else { throw DesktopError("缺少主题输出文件") }
                result = try await screenshot(displayID: request.displayId, windowID: request.windowId, output: output)
            case "act":
                guard let pid = request.pid, let id = request.windowId, let actions = request.actions else { throw DesktopError("缺少目标或动作") }
                result = try runBatch(actions, progress: { count in
                    FileHandle.standardError.write(Data("completed=\(count)\n".utf8))
                }) { action in
                    guard AXIsProcessTrusted(), CGPreflightPostEventAccess() else { throw DesktopError(accessHelp) }
                    try perform(action, on: Target(pid: pid, id: id))
                }
            default: throw DesktopError("未知桌面操作")
            }
        } catch { result = ["error": error.localizedDescription] }
        do {
            let data = try JSONSerialization.data(withJSONObject: result)
            FileHandle.standardOutput.write(data)
        } catch { exit(1) }
    }
}
