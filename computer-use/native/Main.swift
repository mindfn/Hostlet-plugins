import AppKit
import ApplicationServices

struct Request: Decodable {
    var pid: pid_t?, windowId: CGWindowID?, displayId: CGDirectDisplayID?
    var output: String?, format: String?, quality: Int?
    var tree: Bool?, query: String?
    var actions: [Action]?, after: AfterOptions?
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
            case "inspect":
                result = try inspect(pid: request.pid, windowId: request.windowId, tree: request.tree == true, query: request.query)
            case "screenshot":
                guard let output = request.output else { throw DesktopError("缺少主题输出文件") }
                let formatName = request.format ?? "jpeg"
                guard let format = ImageFormat(rawValue: formatName) else { throw DesktopError("不支持的截图格式") }
                let quality = request.quality ?? 80
                result = try await screenshot(displayID: request.displayId, windowID: request.windowId, output: output, format: format, quality: quality)
            case "act":
                guard let pid = request.pid, let id = request.windowId, let actions = request.actions else { throw DesktopError("缺少目标或动作") }
                result = try await runBatch(
                    actions,
                    after: request.after,
                    pid: pid,
                    windowID: id,
                    progress: { count in
                        FileHandle.standardError.write(Data("completed=\(count)\n".utf8))
                    }
                ) { action in
                    try performApproved(action, pid: pid, windowID: id)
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
