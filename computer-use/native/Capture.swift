import AppKit
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

func screenshot(displayID: CGDirectDisplayID?, windowID: CGWindowID?, output: String,
                access: SystemPermission = .screenRecording) async throws -> JSON {
    guard access.available(requestIfMissing: true) else { throw DesktopError(recordingRequested) }
    let content: SCShareableContent
    do { content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) }
    catch { throw DesktopError("无法读取可截取内容。\(error.localizedDescription) \(recordingHelp)") }
    let filter: SCContentFilter, frame: CGRect
    if let id = windowID {
        guard let window = content.windows.first(where: { $0.windowID == id && $0.isOnScreen && $0.windowLayer == 0 }) else {
            throw DesktopError("窗口已关闭、隐藏或不可截取，请重新列出窗口。")
        }
        filter = SCContentFilter(desktopIndependentWindow: window)
        frame = window.frame
    } else {
        let id = displayID ?? CGMainDisplayID()
        guard let display = content.displays.first(where: { $0.displayID == id }) else { throw DesktopError("显示器已断开，请重新列出窗口。") }
        filter = SCContentFilter(display: display, excludingWindows: [])
        frame = CGDisplayBounds(id)
    }
    let config = SCStreamConfiguration()
    config.ignoreShadowsSingleWindow = true
    config.ignoreGlobalClipSingleWindow = true
    config.showsCursor = false
    config.width = Int(frame.width.rounded())
    config.height = Int(frame.height.rounded())
    guard config.width > 0, config.height > 0 else { throw DesktopError("截图区域为空") }
    let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    guard image.width == config.width, image.height == config.height else { throw DesktopError("截图与逻辑尺寸不符，请重新观察。") }
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else { throw DesktopError("无法创建 PNG") }
    CGImageDestinationAddImage(dest, image, nil)
    guard CGImageDestinationFinalize(dest) else { throw DesktopError("无法编码 PNG") }
    try (data as Data).write(to: URL(fileURLWithPath: output), options: .withoutOverwriting)
    return ["origin": ["x": frame.minX, "y": frame.minY], "width": image.width, "height": image.height]
}
