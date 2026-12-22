import AppKit
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

enum ImageFormat: String {
    case jpeg
    case png
}

func opaqueRGBImage(_ image: CGImage) -> CGImage? {
    let alpha = image.alphaInfo
    if alpha == .none || alpha == .noneSkipFirst || alpha == .noneSkipLast { return image }
    let width = image.width, height = image.height
    guard width > 0, height > 0 else { return nil }
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let context = CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
        space: colorSpace, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
    ) else { return nil }
    context.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    return context.makeImage()
}

func encodeImage(_ image: CGImage, format: ImageFormat, quality: Int = 80) throws -> Data {
    guard (40...95).contains(quality) else { throw DesktopError("JPEG 质量须在 40–95 之间") }
    let data = NSMutableData()
    let uti: CFString = (format == .jpeg ? UTType.jpeg.identifier : UTType.png.identifier) as CFString
    guard let dest = CGImageDestinationCreateWithData(data, uti, 1, nil) else {
        throw DesktopError("无法创建 \(format.rawValue.uppercased())")
    }
    if format == .jpeg {
        guard let rgb = opaqueRGBImage(image) else { throw DesktopError("无法转换 JPEG 色彩空间") }
        let props = [kCGImageDestinationLossyCompressionQuality: Double(quality) / 100.0] as CFDictionary
        CGImageDestinationAddImage(dest, rgb, props)
    } else {
        CGImageDestinationAddImage(dest, image, nil)
    }
    guard CGImageDestinationFinalize(dest) else {
        throw DesktopError("无法编码 \(format.rawValue.uppercased())")
    }
    return data as Data
}

func screenshot(
    displayID: CGDirectDisplayID?,
    windowID: CGWindowID?,
    output: String,
    format: ImageFormat = .jpeg,
    quality: Int = 80,
    access: SystemPermission = .screenRecording
) async throws -> JSON {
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
    let encoded = try encodeImage(image, format: format, quality: quality)
    try encoded.write(to: URL(fileURLWithPath: output), options: .withoutOverwriting)
    return [
        "origin": ["x": frame.minX, "y": frame.minY],
        "width": image.width,
        "height": image.height,
        "format": format.rawValue,
        "bytes": encoded.count,
    ]
}
