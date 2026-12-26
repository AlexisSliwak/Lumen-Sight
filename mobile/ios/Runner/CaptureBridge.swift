import ARKit
import AVFoundation
import CoreImage
import CryptoKit
import ImageIO
import Security
import UIKit

struct PlatformCall { let method: String; let arguments: Any? }
typealias PlatformResult = (Any?) -> Void
struct PlatformFailure { let code: String; let message: String?; let details: Any? }


final class DeviceVault {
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

/// One reserved payload spans encoding, main dispatch, and asynchronous JS delivery.
private final class CaptureFrameDelivery {
  private let lock = NSLock()
  private var captureID: String?
  private weak var source: AnyObject?
  private var frameID: String?

  func start(captureID: String, source: AnyObject) {
    lock.lock(); defer { lock.unlock() }
    self.captureID = captureID; self.source = source; frameID = nil
  }
  func stop() {
    lock.lock(); defer { lock.unlock() }
    captureID = nil; source = nil; frameID = nil
  }
  func reserve(source: AnyObject) -> String? {
    lock.lock(); defer { lock.unlock() }
    guard captureID != nil, self.source === source, frameID == nil else { return nil }
    let id = UUID().uuidString.lowercased(); frameID = id; return id
  }
  func release(frameID: String, captureID: String? = nil) {
    lock.lock(); defer { lock.unlock() }
    guard self.frameID == frameID,
      captureID == nil || self.captureID == captureID else { return }
    self.frameID = nil
  }
}

final class CaptureBridge: NSObject,
  ARSessionDelegate, AVCaptureVideoDataOutputSampleBufferDelegate
{
  private let queue = DispatchQueue(label: "dev.lumensight.capture")
  private let ciContext = CIContext(options: [.cacheIntermediates: false])
  var eventSink: (([String: Any]) -> Bool)?
  private var captureID: String?
  private var sequence: UInt64 = 0
  private let delivery = CaptureFrameDelivery()
  // Only the capture queue reads or writes the encoding throttle.
  private var lastFrameNanoseconds: UInt64 = 0
  private var lastFrameSource: AnyObject?
  private var arSession: ARSession?
  private var avSession: AVCaptureSession?
  private var avOutput: AVCaptureVideoDataOutput?

  func handle(_ call: PlatformCall, result: @escaping PlatformResult) {
    switch call.method {
    case "acknowledgeFrame":
      if let args = call.arguments as? [String: Any],
        let id = args["capture_id"] as? String, let frame = args["frame_id"] as? String {
        delivery.release(frameID: frame, captureID: id)
      }
      result(nil)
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
        result(PlatformFailure(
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
      result(PlatformFailure(code: "unsupported_operation", message: "Unsupported capture operation.", details: nil))
    }
  }

  func invalidate() {
    stop(state: "interrupted")
    eventSink = nil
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
      reason = "ARKit provides pose. Depth estimation requires a configured controller."
    } else {
      reason = "AVFoundation RGB capture is available without pose or metric depth."
    }
    return [
      "platform": "ios",
      "camera_available": camera,
      "pose_tracking_available": pose,
      "depth_mode": metricDepth ? "metric" : (camera && pose ? "pose_only" : "unavailable"),
      "reason": reason,
    ]
  }

  private func requestPermission(_ result: @escaping PlatformResult) {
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

  private func startPass(_ call: PlatformCall, result: @escaping PlatformResult) {
    guard captureID == nil else {
      result(PlatformFailure(
        code: "already_capturing",
        message: "A mapping pass is already active.",
        details: nil
      ))
      return
    }
    guard AVCaptureDevice.authorizationStatus(for: .video) == .authorized else {
      result(PlatformFailure(
        code: "permission_denied",
        message: "Camera permission has not been granted.",
        details: nil
      ))
      return
    }
    guard
      let arguments = call.arguments as? [String: Any],
      let requestedCaptureID = arguments["capture_id"] as? String,
      requestedCaptureID.range(of: #"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$"#, options: .regularExpression) != nil,
      let firstSequence = arguments["first_sequence"] as? NSNumber,
      firstSequence.doubleValue >= 0,
      firstSequence.doubleValue <= 9_007_199_254_740_990,
      firstSequence.doubleValue.rounded(.down) == firstSequence.doubleValue
    else {
      result(PlatformFailure(
        code: "invalid_capture",
        message: "Capture ID and first sequence are required.",
        details: nil
      ))
      return
    }
    captureID = requestedCaptureID
    sequence = firstSequence.uint64Value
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
      delivery.start(captureID: requestedCaptureID, source: session)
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
      result(PlatformFailure(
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
    avOutput = output
    avSession = session
    if let captureID { delivery.start(captureID: captureID, source: output) }
    NotificationCenter.default.addObserver(self, selector: #selector(avCaptureFailed(_:)),
      name: AVCaptureSession.runtimeErrorNotification, object: session)
    NotificationCenter.default.addObserver(self, selector: #selector(avCaptureFailed(_:)),
      name: AVCaptureSession.wasInterruptedNotification, object: session)
    queue.async { session.startRunning() }
  }

  func session(_ session: ARSession, didUpdate frame: ARFrame) {
    let nanoseconds = UInt64(frame.timestamp * 1_000_000_000)
    guard shouldAccept(timestamp: nanoseconds, source: session),
      let frameID = delivery.reserve(source: session) else { return }
    guard let rgb = jpeg(pixelBuffer: frame.capturedImage) else {
      delivery.release(frameID: frameID)
      emitStatus("degraded", detail: "An ARKit camera frame could not be encoded.", source: session)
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
      source: session,
      frameID: frameID,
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
    guard shouldAccept(timestamp: nanoseconds, source: output),
      let frameID = delivery.reserve(source: output) else { return }
    guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer),
      let rgb = jpeg(pixelBuffer: pixelBuffer)
    else {
      delivery.release(frameID: frameID)
      return
    }
    emitFrame(
      source: output,
      frameID: frameID,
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

  private func shouldAccept(timestamp: UInt64, source: AnyObject) -> Bool {
    if lastFrameSource !== source {
      lastFrameSource = source
      lastFrameNanoseconds = 0
    }
    guard lastFrameNanoseconds == 0 || timestamp >= lastFrameNanoseconds + 200_000_000
    else { return false }
    lastFrameNanoseconds = timestamp
    return true
  }

  private func jpeg(pixelBuffer: CVPixelBuffer) -> Data? {
    let image = CIImage(cvPixelBuffer: pixelBuffer)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    return ciContext.jpegRepresentation(
      of: image,
      colorSpace: colorSpace,
      options: [CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): 0.88]
    )
  }

  private func emitFrame(
    source: AnyObject,
    frameID: String,
    rgb: Data,
    depth: Data?,
    timestamp: UInt64,
    metadata: [String: Any]
  ) {
    DispatchQueue.main.async { [weak self] in
      guard let self, let captureID = self.captureID, let sink = self.eventSink,
        source === self.arSession || source === self.avOutput
      else { self?.delivery.release(frameID: frameID); return }
      let frameSequence = self.sequence
      var event: [String: Any] = [
        "type": "frame",
        "capture_id": captureID,
        "frame_id": frameID,
        "sequence": NSNumber(value: frameSequence),
        "timestamp_ns": NSNumber(value: timestamp),
        "rgb_bytes": rgb.base64EncodedString(),
        "metadata": metadata,
      ]
      if let depth { event["depth_bytes"] = depth.base64EncodedString() }
      if sink(event) { self.sequence += 1 }
      else { self.delivery.release(frameID: frameID) }
    }
  }

  func session(_ session: ARSession, didFailWithError error: Error) {
    fail(session, detail: "ARKit capture failed. Finish this pass and start again.")
  }

  func sessionWasInterrupted(_ session: ARSession) {
    fail(session, detail: "ARKit capture was interrupted. Start a new mapping pass.")
  }

  private func fail(_ session: ARSession, detail: String) {
    DispatchQueue.main.async { [weak self] in
      guard let self, self.arSession === session else { return }
      self.stop(state: "failed", detail: detail)
    }
  }

  @objc private func avCaptureFailed(_ notification: Notification) {
    guard let session = notification.object as? AVCaptureSession else { return }
    DispatchQueue.main.async { [weak self] in
      guard let self, self.avSession === session else { return }
      self.stop(state: "failed", detail: "Camera capture was interrupted. Start a new mapping pass.")
    }
  }

  deinit { NotificationCenter.default.removeObserver(self) }

  private func stop(state: String, detail: String? = nil) {
    let stoppedID = captureID
    delivery.stop()
    arSession?.pause()
    arSession = nil
    if let avSession {
      NotificationCenter.default.removeObserver(self,
        name: AVCaptureSession.runtimeErrorNotification, object: avSession)
      NotificationCenter.default.removeObserver(self,
        name: AVCaptureSession.wasInterruptedNotification, object: avSession)
      queue.async { avSession.stopRunning() }
    }
    avSession = nil
    avOutput = nil
    captureID = nil
    queue.async { [weak self] in self?.lastFrameSource = nil }
    emitStatus(state, detail: detail, capture: stoppedID)
  }

  private func emitStatus(_ state: String, detail: String?, capture: String? = nil,
                          source: ARSession? = nil) {
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      // Encoding can complete after the originating session has been replaced.
      if let source, self.arSession !== source { return }
      var event: [String: Any] = ["type": "status", "state": state]
      if let capture = capture ?? (source == nil ? nil : self.captureID) {
        event["capture_id"] = capture
      }
      if let detail { event["detail"] = detail }
      _ = self.eventSink?(event)
    }
  }


}

enum BridgeError: LocalizedError {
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
