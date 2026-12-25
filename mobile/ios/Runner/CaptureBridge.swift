import ARKit
import AVFoundation
import CryptoKit
import Flutter
import ImageIO
import Security
import UIKit

final class MobilePlatformBridge {
  static func register(with messenger: FlutterBinaryMessenger) {
    let vault = DeviceVault()
    SecureCredentialBridge(messenger: messenger, vault: vault)
    CaptureCryptoBridge(messenger: messenger, vault: vault)
    CaptureBridge(messenger: messenger)
  }
}

final class PhoneActions: NSObject, UIDocumentPickerDelegate {
  private weak var host: UIViewController?
  private var pending: FlutterResult?
  private let file = FileManager.default.temporaryDirectory.appendingPathComponent("LumenSight-account.json")

  static func register(_ controller: FlutterViewController) {
    let bridge = PhoneActions()
    bridge.host = controller
    try? FileManager.default.removeItem(at: bridge.file)
    FlutterMethodChannel(name: "dev.lumensight/application", binaryMessenger: controller.binaryMessenger)
      .setMethodCallHandler(bridge.handle)
  }

  private func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    let failure = FlutterError(code: "unavailable", message: "Check storage or open a browser.", details: nil)
    guard let value = call.arguments as? String else { return result(failure) }
    switch call.method {
    case "open":
      guard let link = URL(string: value), link.scheme == "https", link.user == nil,
            link.port == nil, let domain = link.host,
            ["github.com", "apps.apple.com", "testflight.apple.com"].contains(domain)
      else { return result(failure) }
      UIApplication.shared.open(link, options: [:]) { opened in result(opened) }
    case "save":
      guard let host = host, host.presentedViewController == nil, pending == nil else { return result(failure) }
      pending = result
      let target = file
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          try Data(value.utf8).write(to: target, options: [.atomic, .completeFileProtection])
          DispatchQueue.main.async {
            guard host.view.window != nil, host.presentedViewController == nil else { return self.finish(failure) }
            let picker = UIDocumentPickerViewController(forExporting: [target], asCopy: true)
            picker.delegate = self
            host.present(picker, animated: true)
          }
        } catch {
          DispatchQueue.main.async { self.finish(failure) }
        }
      }
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  private func finish(_ response: Any) {
    try? FileManager.default.removeItem(at: file)
    let result = pending
    pending = nil
    result?(response)
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    finish(false)
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    finish(!urls.isEmpty)
  }
}

private final class SecureCredentialBridge {
  private let vault: DeviceVault

  init(messenger: FlutterBinaryMessenger, vault: DeviceVault) {
    self.vault = vault
    FlutterMethodChannel(
      name: "dev.lumensight/secure_credentials",
      binaryMessenger: messenger
    ).setMethodCallHandler(handle)
  }

  private func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    do {
      switch call.method {
      case "read":
        result(try vault.readString(key: try key(call)))
      case "write":
        guard
          let arguments = call.arguments as? [String: Any],
          let value = arguments["value"] as? String
        else {
          throw BridgeError.invalidArgument("Credential value is required.")
        }
        try vault.writeString(key: try key(call), value: value)
        result(nil)
      case "delete":
        try vault.delete(key: try key(call))
        result(nil)
      case "clear":
        try vault.clearCredentials()
        result(nil)
      default:
        result(FlutterMethodNotImplemented)
      }
    } catch {
      result(FlutterError(
        code: "secure_store_failed",
        message: error.localizedDescription,
        details: nil
      ))
    }
  }

  private func key(_ call: FlutterMethodCall) throws -> String {
    guard
      let arguments = call.arguments as? [String: Any],
      let key = arguments["key"] as? String,
      key.range(of: #"^[a-z0-9_]{1,80}$"#, options: .regularExpression) != nil
    else {
      throw BridgeError.invalidArgument("Credential key is invalid.")
    }
    return key
  }
}

private final class CaptureCryptoBridge {
  private let vault: DeviceVault

  init(messenger: FlutterBinaryMessenger, vault: DeviceVault) {
    self.vault = vault
    FlutterMethodChannel(
      name: "dev.lumensight/capture_crypto",
      binaryMessenger: messenger
    ).setMethodCallHandler(handle)
  }

  private func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    do {
      guard
        let arguments = call.arguments as? [String: Any],
        let input = (arguments["input"] as? FlutterStandardTypedData)?.data,
        let associatedData =
          (arguments["associated_data"] as? FlutterStandardTypedData)?.data
      else {
        throw BridgeError.invalidArgument("Crypto input is required.")
      }
      let output: Data
      switch call.method {
      case "encrypt":
        output = try vault.encrypt(input, authenticatedBy: associatedData)
      case "decrypt":
        output = try vault.decrypt(input, authenticatedBy: associatedData)
      default:
        result(FlutterMethodNotImplemented)
        return
      }
      result(FlutterStandardTypedData(bytes: output))
    } catch {
      result(FlutterError(
        code: "capture_crypto_failed",
        message: error.localizedDescription,
        details: nil
      ))
    }
  }
}

private final class DeviceVault {
  private let credentialService = "dev.lumensight.mobile.credentials"
  private let keyService = "dev.lumensight.mobile.capture-key"
  private let keyAccount = "aes-gcm-v1"

  func readString(key: String) throws -> String? {
    guard let data = try read(service: credentialService, account: key) else {
      return nil
    }
    guard let value = String(data: data, encoding: .utf8) else {
      throw BridgeError.storage("Stored credential text is invalid.")
    }
    return value
  }

  func writeString(key: String, value: String) throws {
    try write(
      service: credentialService,
      account: key,
      data: Data(value.utf8)
    )
  }

  func delete(key: String) throws {
    let status = SecItemDelete([
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: credentialService,
      kSecAttrAccount: key,
    ] as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw BridgeError.keychain(status)
    }
  }

  func clearCredentials() throws {
    let status = SecItemDelete([
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: credentialService,
    ] as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw BridgeError.keychain(status)
    }
  }

  func encrypt(_ input: Data, authenticatedBy aad: Data) throws -> Data {
    let box = try AES.GCM.seal(input, using: try encryptionKey(), authenticating: aad)
    guard let combined = box.combined else {
      throw BridgeError.storage("AES-GCM did not return a combined payload.")
    }
    return combined
  }

  func decrypt(_ input: Data, authenticatedBy aad: Data) throws -> Data {
    let box = try AES.GCM.SealedBox(combined: input)
    return try AES.GCM.open(box, using: try encryptionKey(), authenticating: aad)
  }

  private func encryptionKey() throws -> SymmetricKey {
    if let existing = try read(service: keyService, account: keyAccount) {
      return SymmetricKey(data: existing)
    }
    let key = SymmetricKey(size: .bits256)
    try write(
      service: keyService,
      account: keyAccount,
      data: key.withUnsafeBytes { Data($0) }
    )
    return key
  }

  private func read(service: String, account: String) throws -> Data? {
    var output: CFTypeRef?
    let status = SecItemCopyMatching([
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: service,
      kSecAttrAccount: account,
      kSecReturnData: true,
      kSecMatchLimit: kSecMatchLimitOne,
    ] as CFDictionary, &output)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = output as? Data else {
      throw BridgeError.keychain(status)
    }
    return data
  }

  private func write(service: String, account: String, data: Data) throws {
    let query = [
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: service,
      kSecAttrAccount: account,
    ] as CFDictionary
    let attributes = [
      kSecValueData: data,
      kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ] as CFDictionary
    let updateStatus = SecItemUpdate(query, attributes)
    if updateStatus == errSecSuccess { return }
    guard updateStatus == errSecItemNotFound else {
      throw BridgeError.keychain(updateStatus)
    }
    let insertion: [CFString: Any] = [
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: service,
      kSecAttrAccount: account,
      kSecValueData: data,
      kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    let addStatus = SecItemAdd(insertion as CFDictionary, nil)
    guard addStatus == errSecSuccess else {
      throw BridgeError.keychain(addStatus)
    }
  }
}

private final class CaptureBridge: NSObject, FlutterStreamHandler,
  ARSessionDelegate, AVCaptureVideoDataOutputSampleBufferDelegate
{
  private let methodChannel: FlutterMethodChannel
  private let eventChannel: FlutterEventChannel
  private let queue = DispatchQueue(label: "dev.lumensight.capture")
  private let ciContext = CIContext(options: [.cacheIntermediates: false])
  private var eventSink: FlutterEventSink?
  private var captureID: String?
  private var sequence: UInt64 = 0
  private var lastFrameNanoseconds: UInt64 = 0
  private var arSession: ARSession?
  private var avSession: AVCaptureSession?

  init(messenger: FlutterBinaryMessenger) {
    methodChannel = FlutterMethodChannel(
      name: "dev.lumensight/capture",
      binaryMessenger: messenger
    )
    eventChannel = FlutterEventChannel(
      name: "dev.lumensight/capture_events",
      binaryMessenger: messenger
    )
    super.init()
    methodChannel.setMethodCallHandler(handle)
    eventChannel.setStreamHandler(self)
  }

  private func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    switch call.method {
    case "capabilities":
      result(capabilities())
    case "durableStoragePath":
      do {
        let base = try FileManager.default.url(
          for: .applicationSupportDirectory,
          in: .userDomainMask,
          appropriateFor: nil,
          create: true
        ).appendingPathComponent("LumenSight", isDirectory: true)
        try FileManager.default.createDirectory(
          at: base,
          withIntermediateDirectories: true
        )
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var mutableBase = base
        try mutableBase.setResourceValues(values)
        result(base.path)
      } catch {
        result(FlutterError(
          code: "storage_unavailable",
          message: error.localizedDescription,
          details: nil
        ))
      }
    case "requestCameraPermission":
      requestPermission(result)
    case "startPass":
      startPass(call, result: result)
    case "stopPass":
      stop(state: "stopped")
      result(nil)
    case "cancelPass":
      stop(state: "cancelled")
      result(nil)
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  private func capabilities() -> [String: Any] {
    let camera = AVCaptureDevice.default(for: .video) != nil
    let pose = ARWorldTrackingConfiguration.isSupported
    let metricDepth: Bool
    if #available(iOS 14.0, *) {
      metricDepth = pose &&
        ARWorldTrackingConfiguration.supportsFrameSemantics(.sceneDepth)
    } else {
      metricDepth = false
    }
    let reason: String
    if !camera {
      reason = "No physical camera is available."
    } else if metricDepth {
      reason = "ARKit pose and metric scene depth are available."
    } else if pose {
      reason = "ARKit pose is available; RGB frames use edge depth estimation."
    } else {
      reason = "AVFoundation RGB capture is available without pose or metric depth."
    }
    return [
      "platform": "ios",
      "camera_available": camera,
      "pose_tracking_available": pose,
      "depth_mode": metricDepth ? "metric" : (camera ? "estimated" : "unavailable"),
      "reason": reason,
    ]
  }

  private func requestPermission(_ result: @escaping FlutterResult) {
    switch AVCaptureDevice.authorizationStatus(for: .video) {
    case .authorized:
      result(true)
    case .notDetermined:
      AVCaptureDevice.requestAccess(for: .video) { granted in
        DispatchQueue.main.async { result(granted) }
      }
    default:
      result(false)
    }
  }

  private func startPass(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    guard captureID == nil else {
      result(FlutterError(
        code: "already_capturing",
        message: "A mapping pass is already active.",
        details: nil
      ))
      return
    }
    guard AVCaptureDevice.authorizationStatus(for: .video) == .authorized else {
      result(FlutterError(
        code: "permission_denied",
        message: "Camera permission has not been granted.",
        details: nil
      ))
      return
    }
    guard
      let arguments = call.arguments as? [String: Any],
      let requestedCaptureID = arguments["capture_id"] as? String,
      !requestedCaptureID.isEmpty,
      let firstSequence = arguments["first_sequence"] as? NSNumber
    else {
      result(FlutterError(
        code: "invalid_capture",
        message: "Capture ID and first sequence are required.",
        details: nil
      ))
      return
    }
    captureID = requestedCaptureID
    sequence = firstSequence.uint64Value
    lastFrameNanoseconds = 0
    if ARWorldTrackingConfiguration.isSupported {
      let configuration = ARWorldTrackingConfiguration()
      if #available(iOS 14.0, *),
        ARWorldTrackingConfiguration.supportsFrameSemantics(.sceneDepth)
      {
        configuration.frameSemantics.insert(.sceneDepth)
      }
      let session = ARSession()
      session.delegate = self
      session.delegateQueue = queue
      session.run(configuration, options: [.resetTracking, .removeExistingAnchors])
      arSession = session
      emitStatus(
        "capturing",
        detail: "ARKit is supplying real camera, pose, and supported depth frames."
      )
      result(nil)
      return
    }
    do {
      try startAVFoundation()
      emitStatus(
        "capturing",
        detail: "AVFoundation is supplying real RGB frames without pose or depth."
      )
      result(nil)
    } catch {
      captureID = nil
      result(FlutterError(
        code: "camera_start_failed",
        message: error.localizedDescription,
        details: nil
      ))
    }
  }

  private func startAVFoundation() throws {
    guard let device = AVCaptureDevice.default(for: .video) else {
      throw BridgeError.capture("No physical camera is available.")
    }
    let session = AVCaptureSession()
    session.beginConfiguration()
    session.sessionPreset = .hd1280x720
    let input = try AVCaptureDeviceInput(device: device)
    guard session.canAddInput(input) else {
      throw BridgeError.capture("The camera input cannot be attached.")
    }
    session.addInput(input)
    let output = AVCaptureVideoDataOutput()
    output.alwaysDiscardsLateVideoFrames = true
    output.videoSettings = [
      kCVPixelBufferPixelFormatTypeKey as String:
        kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
    ]
    output.setSampleBufferDelegate(self, queue: queue)
    guard session.canAddOutput(output) else {
      throw BridgeError.capture("The camera output cannot be attached.")
    }
    session.addOutput(output)
    session.commitConfiguration()
    avSession = session
    queue.async { session.startRunning() }
  }

  func session(_ session: ARSession, didUpdate frame: ARFrame) {
    let nanoseconds = UInt64(frame.timestamp * 1_000_000_000)
    guard shouldAccept(timestamp: nanoseconds) else { return }
    guard let rgb = jpeg(pixelBuffer: frame.capturedImage) else {
      emitStatus("degraded", detail: "An ARKit camera frame could not be encoded.")
      return
    }
    var depthData: Data?
    var depthWidth = 0
    var depthHeight = 0
    var depthStride = 0
    if #available(iOS 14.0, *), let depth = frame.sceneDepth?.depthMap {
      CVPixelBufferLockBaseAddress(depth, .readOnly)
      defer { CVPixelBufferUnlockBaseAddress(depth, .readOnly) }
      if let address = CVPixelBufferGetBaseAddress(depth) {
        depthWidth = CVPixelBufferGetWidth(depth)
        depthHeight = CVPixelBufferGetHeight(depth)
        depthStride = CVPixelBufferGetBytesPerRow(depth)
        depthData = Data(bytes: address, count: depthStride * depthHeight)
      }
    }
    let transform = frame.camera.transform
    let intrinsics = frame.camera.intrinsics
    emitFrame(
      rgb: rgb,
      depth: depthData,
      timestamp: nanoseconds,
      metadata: [
        "rgb_format": "jpeg",
        "width": CVPixelBufferGetWidth(frame.capturedImage),
        "height": CVPixelBufferGetHeight(frame.capturedImage),
        "metric_depth": depthData != nil,
        "depth_format": depthData == nil ? "none" : "float32_meters",
        "depth_width": depthWidth,
        "depth_height": depthHeight,
        "depth_bytes_per_row": depthStride,
        "pose_transform_column_major": matrixValues(transform),
        "intrinsics_column_major": matrixValues(intrinsics),
        "pose_confidence": frame.camera.trackingState.isNormal ? 1.0 : 0.0,
        "source": "ios_arkit",
      ]
    )
  }

  func captureOutput(
    _ output: AVCaptureOutput,
    didOutput sampleBuffer: CMSampleBuffer,
    from connection: AVCaptureConnection
  ) {
    let timestamp = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
    let nanoseconds = UInt64(CMTimeGetSeconds(timestamp) * 1_000_000_000)
    guard shouldAccept(timestamp: nanoseconds),
      let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer),
      let rgb = jpeg(pixelBuffer: pixelBuffer)
    else {
      return
    }
    emitFrame(
      rgb: rgb,
      depth: nil,
      timestamp: nanoseconds,
      metadata: [
        "rgb_format": "jpeg",
        "width": CVPixelBufferGetWidth(pixelBuffer),
        "height": CVPixelBufferGetHeight(pixelBuffer),
        "metric_depth": false,
        "pose_confidence": 0.0,
        "source": "ios_avfoundation",
      ]
    )
  }

  private func shouldAccept(timestamp: UInt64) -> Bool {
    guard lastFrameNanoseconds == 0 ||
      timestamp >= lastFrameNanoseconds + 200_000_000
    else {
      return false
    }
    lastFrameNanoseconds = timestamp
    return true
  }

  private func jpeg(pixelBuffer: CVPixelBuffer) -> Data? {
    let image = CIImage(cvPixelBuffer: pixelBuffer)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    return ciContext.jpegRepresentation(
      of: image,
      colorSpace: colorSpace,
      options: [
        CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): 0.88
      ]
    )
  }

  private func emitFrame(
    rgb: Data,
    depth: Data?,
    timestamp: UInt64,
    metadata: [String: Any]
  ) {
    guard let captureID else { return }
    let frameSequence = sequence
    sequence += 1
    var event: [String: Any] = [
      "type": "frame",
      "capture_id": captureID,
      "frame_id": UUID().uuidString.lowercased(),
      "sequence": NSNumber(value: frameSequence),
      "timestamp_ns": NSNumber(value: timestamp),
      "rgb_bytes": FlutterStandardTypedData(bytes: rgb),
      "metadata": metadata,
    ]
    if let depth {
      event["depth_bytes"] = FlutterStandardTypedData(bytes: depth)
    }
    DispatchQueue.main.async { [weak self] in self?.eventSink?(event) }
  }

  private func stop(state: String) {
    arSession?.pause()
    arSession = nil
    if let avSession {
      queue.async { avSession.stopRunning() }
    }
    avSession = nil
    captureID = nil
    emitStatus(state, detail: nil)
  }

  private func emitStatus(_ state: String, detail: String?) {
    var event: [String: Any] = ["type": "status", "state": state]
    if let detail { event["detail"] = detail }
    DispatchQueue.main.async { [weak self] in self?.eventSink?(event) }
  }

  func onListen(
    withArguments arguments: Any?,
    eventSink events: @escaping FlutterEventSink
  ) -> FlutterError? {
    eventSink = events
    return nil
  }

  func onCancel(withArguments arguments: Any?) -> FlutterError? {
    eventSink = nil
    return nil
  }
}

private enum BridgeError: LocalizedError {
  case invalidArgument(String)
  case storage(String)
  case capture(String)
  case keychain(OSStatus)

  var errorDescription: String? {
    switch self {
    case .invalidArgument(let message), .storage(let message),
      .capture(let message):
      return message
    case .keychain(let status):
      return "Keychain operation failed (\(status))."
    }
  }
}

private extension ARCamera.TrackingState {
  var isNormal: Bool {
    if case .normal = self { return true }
    return false
  }
}

private func matrixValues(_ matrix: simd_float4x4) -> [NSNumber] {
  [
    matrix.columns.0.x, matrix.columns.0.y, matrix.columns.0.z, matrix.columns.0.w,
    matrix.columns.1.x, matrix.columns.1.y, matrix.columns.1.z, matrix.columns.1.w,
    matrix.columns.2.x, matrix.columns.2.y, matrix.columns.2.z, matrix.columns.2.w,
    matrix.columns.3.x, matrix.columns.3.y, matrix.columns.3.z, matrix.columns.3.w,
  ].map { NSNumber(value: $0) }
}

private func matrixValues(_ matrix: simd_float3x3) -> [NSNumber] {
  [
    matrix.columns.0.x, matrix.columns.0.y, matrix.columns.0.z,
    matrix.columns.1.x, matrix.columns.1.y, matrix.columns.1.z,
    matrix.columns.2.x, matrix.columns.2.y, matrix.columns.2.z,
  ].map { NSNumber(value: $0) }
}
