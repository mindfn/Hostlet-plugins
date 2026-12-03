import ApplicationServices

struct SystemPermission {
    let check: () -> Bool
    let request: () -> Bool

    func available(requestIfMissing: Bool) -> Bool {
        check() || (requestIfMissing && request())
    }

    static let screenRecording = SystemPermission(check: CGPreflightScreenCaptureAccess, request: CGRequestScreenCaptureAccess)
    static let accessibility = SystemPermission(check: AXIsProcessTrusted, request: {
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        return AXIsProcessTrustedWithOptions(options)
    })
    static let postEvents = SystemPermission(check: CGPreflightPostEventAccess, request: CGRequestPostEventAccess)
}

let recordingHelp = "请打开「系统设置 → 隐私与安全性 → 屏幕与系统音频录制（屏幕录制）」，给系统列出的承载进程授权后重试。"
let accessHelp = "请打开「系统设置 → 隐私与安全性 → 辅助功能」，给系统列出的承载进程授权后重试。"
let recordingRequested = "已向 macOS 请求屏幕录制权限。请在系统提示中确认；如果没有出现提示，" + recordingHelp
let accessRequested = "已向 macOS 请求辅助功能权限。请在系统提示中确认；如果没有出现提示，" + accessHelp
