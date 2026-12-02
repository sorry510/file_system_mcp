import AppKit
import ApplicationServices
import Foundation
import ScreenCaptureKit

private enum DesktopError: String, Error {
    case invalidArguments = "INVALID_ARGUMENTS"
    case inactiveSession = "DESKTOP_SESSION_INACTIVE"
    case screenPermission = "SCREEN_PERMISSION_DENIED"
    case accessibilityPermission = "ACCESSIBILITY_PERMISSION_DENIED"
    case windowUnavailable = "WINDOW_UNAVAILABLE"
    case windowChanged = "WINDOW_CHANGED"
    case captureFailed = "SCREEN_CAPTURE_FAILED"
    case invalidSnapshot = "INVALID_SNAPSHOT"
    case controlUnavailable = "CONTROL_UNAVAILABLE"
    case outcomeUnknown = "OUTCOME_UNKNOWN"
}

private struct Request: Decodable {
    let tool: String
    let args: [String: String]
}

private struct Control: Encodable {
    let id: String
    let label: String
    let role: String
    let x: Int
    let y: Int
    let width: Int
    let height: Int
}

private struct Snapshot: Encodable {
    let snapshotId: String
    let expiresAt: Int64
    let width: Int
    let height: Int
    let controls: [Control]
    let image: Data
}

private struct Click: Encodable {
    let status = "ok"
}

private struct Response<Value: Encodable>: Encodable {
    var result: Value? = nil
    var error: String? = nil
}

private struct TargetWindow {
    let capture: SCWindow
    let application: AXUIElement
    let element: AXUIElement
    let pid: pid_t

    func matches(_ other: TargetWindow) -> Bool {
        capture.windowID == other.capture.windowID && pid == other.pid &&
            CFEqual(element, other.element) && sameFrame(capture.frame, other.capture.frame)
    }
}

private struct TargetControl {
    let element: AXUIElement
    let frame: CGRect
    let label: String
    let role: String
}

private struct SnapshotGrant {
    let id: String
    let expiresAt: TimeInterval
    let window: TargetWindow
    let controls: [String: TargetControl]
}

@MainActor
private final class DesktopSession {
    private let bundleId: String
    private let title: String
    private var generation = 0
    private var grant: SnapshotGrant?
    private var focusObserver: AXObserver?

    init(bundleId: String, title: String) {
        self.bundleId = bundleId
        self.title = title
        AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 0.25)

        let workspace = NSWorkspace.shared.notificationCenter
        for event in [
            NSWorkspace.didActivateApplicationNotification,
            NSWorkspace.activeSpaceDidChangeNotification,
            NSWorkspace.sessionDidResignActiveNotification,
            NSWorkspace.screensDidSleepNotification,
            NSWorkspace.willSleepNotification
        ] {
            _ = workspace.addObserver(forName: event, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.invalidate() }
            }
        }
        let lockCenter = DistributedNotificationCenter.default()
        for event in ["com.apple.screenIsLocked", "com.apple.screenIsUnlocked"] {
            _ = lockCenter.addObserver(forName: Notification.Name(event), object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.invalidate() }
            }
        }
    }

    private func invalidate() {
        generation += 1
        grant = nil
    }

    func stopWatchingFocus() {
        if let previous = focusObserver {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(previous), .commonModes)
        }
        focusObserver = nil
    }

    private func watchFocus(of window: TargetWindow) {
        stopWatchingFocus()
        var observer: AXObserver?
        let callback: AXObserverCallback = { _, _, _, context in
            guard let context else { return }
            let session = Unmanaged<DesktopSession>.fromOpaque(context).takeUnretainedValue()
            MainActor.assumeIsolated { session.invalidate() }
        }
        if AXObserverCreate(window.pid, callback, &observer) == .success, let observer,
           AXObserverAddNotification(observer, window.application, kAXFocusedWindowChangedNotification as CFString,
                                     Unmanaged.passUnretained(self).toOpaque()) == .success {
            CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
            focusObserver = observer
        }
    }

    func snapshot() async throws -> Snapshot {
        invalidate()
        let currentGeneration = generation
        let window = try await targetWindow()
        watchFocus(of: window)
        let filter = SCContentFilter(desktopIndependentWindow: window.capture)
        let configuration = SCStreamConfiguration()
        let frame = window.capture.frame
        let scale = min(2, 1280 / frame.width, 960 / frame.height)
        configuration.width = max(1, Int(frame.width * scale))
        configuration.height = max(1, Int(frame.height * scale))
        configuration.showsCursor = false
        configuration.ignoreShadowsSingleWindow = true

        let image: CGImage
        do {
            image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
        } catch {
            try requireDesktop()
            throw DesktopError.captureFailed
        }
        guard image.width <= 1280, image.height <= 960 else { throw DesktopError.captureFailed }
        let jpeg = try encodeJPEG(image)
        let current = try await targetWindow()
        guard currentGeneration == generation, window.matches(current) else { throw DesktopError.windowChanged }

        var descriptions: [Control] = []
        var controls: [String: TargetControl] = [:]
        for control in availableControls(in: current) {
            let id = UUID().uuidString.lowercased()
            let bounds = control.frame.intersection(frame)
            let x = Int((bounds.minX - frame.minX) * Double(image.width) / frame.width)
            let y = Int((bounds.minY - frame.minY) * Double(image.height) / frame.height)
            let right = Int(ceil((bounds.maxX - frame.minX) * Double(image.width) / frame.width))
            let bottom = Int(ceil((bounds.maxY - frame.minY) * Double(image.height) / frame.height))
            let width = min(image.width, right) - x
            let height = min(image.height, bottom) - y
            guard width > 0, height > 0 else { continue }
            descriptions.append(Control(id: id, label: control.label, role: control.role,
                                        x: x, y: y, width: width, height: height))
            controls[id] = control
        }
        try requireDesktop()
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == current.pid,
              let focused = axElement(current.application, kAXFocusedWindowAttribute),
              CFEqual(focused, current.element) else { throw DesktopError.windowChanged }
        let id = UUID().uuidString.lowercased()
        let lifetime: TimeInterval = 30
        grant = SnapshotGrant(id: id, expiresAt: ProcessInfo.processInfo.systemUptime + lifetime,
                              window: current, controls: controls)
        let expiry = Int64((Date().timeIntervalSince1970 + lifetime) * 1000)
        return Snapshot(snapshotId: id, expiresAt: expiry, width: image.width, height: image.height,
                        controls: descriptions, image: jpeg)
    }

    func click(snapshotId: String, controlId: String) async throws -> Click {
        let currentGeneration = generation
        guard let issued = grant, issued.id == snapshotId else { throw DesktopError.invalidSnapshot }
        grant = nil
        guard issued.expiresAt > ProcessInfo.processInfo.systemUptime else { throw DesktopError.invalidSnapshot }
        guard let target = issued.controls[controlId] else { throw DesktopError.controlUnavailable }
        let window = try await targetWindow()
        guard generation == currentGeneration, issued.window.matches(window) else { throw DesktopError.windowChanged }
        guard let control = describeControl(target.element, in: window), control.label == target.label,
              control.role == target.role, sameFrame(control.frame, target.frame) else {
            throw DesktopError.controlUnavailable
        }
        try requireDesktop()
        guard issued.expiresAt > ProcessInfo.processInfo.systemUptime else { throw DesktopError.invalidSnapshot }
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == window.pid,
              let focused = axElement(window.application, kAXFocusedWindowAttribute),
              CFEqual(focused, window.element) else { throw DesktopError.windowChanged }
        switch AXUIElementPerformAction(control.element, kAXPressAction as CFString) {
        case .success: return Click()
        case .apiDisabled: throw DesktopError.accessibilityPermission
        case .actionUnsupported, .invalidUIElement: throw DesktopError.controlUnavailable
        default: throw DesktopError.outcomeUnknown
        }
    }

    private func targetWindow() async throws -> TargetWindow {
        try requireDesktop()
        guard let front = NSWorkspace.shared.frontmostApplication, front.bundleIdentifier == bundleId else {
            throw DesktopError.windowUnavailable
        }
        let pid = front.processIdentifier
        let content: SCShareableContent
        do {
            content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        } catch {
            try requireDesktop()
            throw DesktopError.windowUnavailable
        }
        let matches = content.windows.filter {
            $0.isOnScreen && $0.windowLayer == 0 && $0.title == title &&
                $0.owningApplication?.processID == pid && $0.owningApplication?.bundleIdentifier == bundleId
        }
        let application = AXUIElementCreateApplication(pid)
        guard matches.count == 1, let capture = matches.first, isUsableFrame(capture.frame),
              let focused = axElement(application, kAXFocusedWindowAttribute),
              axValue(focused, kAXTitleAttribute) as? String == title,
              let bounds = axFrame(focused), sameFrame(bounds, capture.frame) else {
            throw DesktopError.windowUnavailable
        }
        return TargetWindow(capture: capture, application: application, element: focused, pid: pid)
    }
}

private func requireDesktop() throws {
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any],
          session["kCGSSessionOnConsoleKey"] as? Bool == true,
          session["kCGSessionLoginDoneKey"] as? Bool == true,
          session["CGSSessionScreenIsLocked"] as? Bool != true else {
        throw DesktopError.inactiveSession
    }
    guard CGPreflightScreenCaptureAccess() else { throw DesktopError.screenPermission }
    guard AXIsProcessTrusted() else { throw DesktopError.accessibilityPermission }
}

private func encodeJPEG(_ image: CGImage) throws -> Data {
    let bitmap = NSBitmapImageRep(cgImage: image)
    for quality in [0.8, 0.55, 0.35] {
        if let jpeg = bitmap.representation(using: .jpeg, properties: [.compressionFactor: quality]),
           jpeg.count <= 192 * 1024 {
            return jpeg
        }
    }
    throw DesktopError.captureFailed
}

private func availableControls(in window: TargetWindow) -> [TargetControl] {
    var elements = [window.element]
    var controls: [TargetControl] = []
    for index in 0..<256 {
        guard index < elements.count, controls.count < 32 else { break }
        let element = elements[index]
        if let control = describeControl(element, in: window) { controls.append(control) }
        let remaining = min(64, 256 - elements.count)
        if remaining > 0 {
            var children: CFArray?
            if AXUIElementCopyAttributeValues(element, kAXChildrenAttribute as CFString, 0, remaining, &children) == .success,
               let children = children as? [AXUIElement] {
                elements.append(contentsOf: children)
            }
        }
    }
    return controls
}

private func describeControl(_ element: AXUIElement, in window: TargetWindow) -> TargetControl? {
    guard let role = axValue(element, kAXRoleAttribute) as? String,
          [kAXButtonRole, kAXCheckBoxRole, kAXRadioButtonRole].contains(role),
          axValue(element, kAXEnabledAttribute) as? Bool == true,
          let owner = axElement(element, kAXWindowAttribute), CFEqual(owner, window.element),
          let frame = axFrame(element), isUsableFrame(frame), window.capture.frame.contains(frame) else {
        return nil
    }
    var actions: CFArray?
    guard AXUIElementCopyActionNames(element, &actions) == .success,
          (actions as? [String])?.contains(kAXPressAction) == true else { return nil }
    let title = axValue(element, kAXTitleAttribute) as? String
    let description = axValue(element, kAXDescriptionAttribute) as? String
    let label = [title, description].compactMap { $0 }.first { !$0.isEmpty } ?? role
    return TargetControl(element: element, frame: frame, label: String(label.unicodeScalars.prefix(80)), role: role)
}

private func axValue(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

private func axElement(_ element: AXUIElement, _ name: String) -> AXUIElement? {
    guard let value = axValue(element, name), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}

private func axFrame(_ element: AXUIElement) -> CGRect? {
    guard let position = axValue(element, kAXPositionAttribute), CFGetTypeID(position) == AXValueGetTypeID(),
          let size = axValue(element, kAXSizeAttribute), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    var origin = CGPoint.zero
    var dimensions = CGSize.zero
    guard AXValueGetValue(position as! AXValue, .cgPoint, &origin),
          AXValueGetValue(size as! AXValue, .cgSize, &dimensions) else { return nil }
    return CGRect(origin: origin, size: dimensions)
}

private func sameFrame(_ a: CGRect, _ b: CGRect) -> Bool {
    abs(a.minX - b.minX) <= 2 && abs(a.minY - b.minY) <= 2 &&
        abs(a.width - b.width) <= 2 && abs(a.height - b.height) <= 2
}

private func isUsableFrame(_ frame: CGRect) -> Bool {
    frame.minX.isFinite && frame.minY.isFinite && frame.maxX.isFinite && frame.maxY.isFinite &&
        frame.width > 0 && frame.height > 0
}

@main
struct DesktopHelper {
    @MainActor
    static func main() async throws {
        let args = Array(CommandLine.arguments.dropFirst())
        if args == ["--request-permissions"] {
            let screen = CGRequestScreenCaptureAccess()
            let trusted = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
            print("Screen recording: \(screen ? "granted" : "needs approval")")
            print("Accessibility: \(trusted ? "granted" : "needs approval")")
            return
        }
        if args == ["--check-permissions"] {
            do {
                try requireDesktop()
                print("READY")
            } catch let error as DesktopError {
                print(error.rawValue)
            }
            return
        }
        guard args.count == 2 else { throw DesktopError.invalidArguments }
        let desktop = DesktopSession(bundleId: args[0], title: args[1])
        defer { desktop.stopWatchingFocus() }
        let decoder = JSONDecoder()
        let encoder = JSONEncoder()
        encoder.keyEncodingStrategy = .convertToSnakeCase

        for try await line in FileHandle.standardInput.bytes.lines {
            let response: Data
            do {
                let request = try decoder.decode(Request.self, from: Data(line.utf8))
                switch request.tool {
                case "desktop_snapshot" where request.args.isEmpty:
                    response = try await encoder.encode(Response(result: desktop.snapshot()))
                case "desktop_click":
                    guard request.args.count == 2, let snapshot = request.args["snapshot_id"],
                          let control = request.args["control_id"] else { throw DesktopError.invalidArguments }
                    response = try await encoder.encode(Response(result: desktop.click(snapshotId: snapshot, controlId: control)))
                default:
                    throw DesktopError.invalidArguments
                }
            } catch {
                let code = (error as? DesktopError)?.rawValue ?? DesktopError.invalidArguments.rawValue
                response = try encoder.encode(Response<String>(error: code))
            }
            FileHandle.standardOutput.write(response)
            FileHandle.standardOutput.write(Data([10]))
        }
    }
}
