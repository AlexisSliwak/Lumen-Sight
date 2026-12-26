import CryptoKit
import Darwin
import Foundation
import Security
import UIKit

/// Swift owns device APIs; the Objective-C++ adapter implements the generated TurboModule.
@objc(LumenPlatform) final class LumenPlatform: NSObject {
  @objc var eventHandler: ((String) -> Void)?
  private let vault = DeviceVault()
  private let capture = CaptureBridge()
  private var requests: [String: BoundedHTTPRequest] = [:]
  private var networkClosed = false
  private let networkQueue = DispatchQueue(label: "dev.lumensight.platform-network")
  private let ioQueue = DispatchQueue(label: "dev.lumensight.platform-io")

  override init() {
    super.init()
    capture.eventSink = { [weak self] event in
      guard let handler = self?.eventHandler,
        let data = try? JSONSerialization.data(withJSONObject: event),
        let text = String(data: data, encoding: .utf8) else { return false }
      handler(text)
      return true
    }
    NotificationCenter.default.addObserver(self, selector: #selector(background),
      name: UIApplication.didEnterBackgroundNotification, object: nil)
  }

  @objc private func background() {
    capture.handle(PlatformCall(method: "stopPass", arguments: nil)) { _ in }
  }

  @objc func invalidate() {
    networkQueue.async { [self] in
      networkClosed = true
      requests.values.forEach { $0.cancel() }
      requests.removeAll()
    }
    NotificationCenter.default.removeObserver(self)
    DispatchQueue.main.async { [self] in capture.invalidate(); eventHandler = nil }
  }

  @objc(invoke:argumentsJson:resolve:reject:)
  func invoke(_ operation: String, argumentsJson: String,
    resolve: @escaping (String) -> Void, reject: @escaping (String, String) -> Void) {
    let arguments: [String: Any]
    do {
      guard let data = argumentsJson.data(using: .utf8),
        let decoded = try JSONSerialization.jsonObject(with: data) as? [String: Any]
      else { throw BridgeError.invalidArgument("Arguments must be a JSON object.") }
      arguments = decoded
    } catch { reject("invalid_arguments", error.localizedDescription); return }
    let complete: PlatformResult = { value in
      if let failure = value as? PlatformFailure {
        reject(failure.code, failure.message ?? "Native operation failed."); return
      }
      do {
        let data = try JSONSerialization.data(withJSONObject: value ?? NSNull(), options: [.fragmentsAllowed])
        guard let text = String(data: data, encoding: .utf8) else {
          throw BridgeError.storage("Unable to encode native result.")
        }
        resolve(text)
      } catch { reject("encoding_failed", error.localizedDescription) }
    }
    if operation == "http.request" || operation == "http.cancel" {
      // Serial admission keeps cancellation behind its own start but clear of disk operations.
      networkQueue.async { [self] in
        let id: String
        if let raw = arguments["request_id"] {
          guard let handle = raw as? String, (1...16).contains(handle.utf8.count),
            handle.first != "0", handle.utf8.allSatisfy({ (48...57).contains($0) })
          else { reject("invalid_request_id", "Invalid HTTPS request handle."); return }
          id = handle
        } else if operation == "http.request" {
          id = UUID().uuidString
        } else { reject("invalid_request_id", "Missing HTTPS request handle."); return }
        if operation == "http.cancel" {
          requests[id]?.cancel()
          complete(nil)
          return
        }
        guard !networkClosed, requests[id] == nil else {
          reject("http_unavailable", "The HTTPS request cannot start.")
          return
        }
        guard requests.count < 4 else {
          reject("http_busy", "Four HTTPS requests are already active. Retry when one completes.")
          return
        }
        do {
          let request = try BoundedHTTPRequest(arguments: arguments) { [weak self] value in
            self?.networkQueue.async { [weak self] in self?.requests.removeValue(forKey: id) }
            complete(value)
          }
          requests[id] = request
          request.start()
        } catch { reject("invalid_http_request", error.localizedDescription) }
      }
    } else if operation.hasPrefix("capture.") {
      DispatchQueue.main.async { [self] in
        capture.handle(PlatformCall(method: String(operation.dropFirst(8)), arguments: arguments), result: complete)
      }
    } else {
      ioQueue.async { [self] in
        do { complete(try perform(operation, arguments)) }
        catch { reject("platform_operation_failed", error.localizedDescription) }
      }
    }
  }

  private func perform(_ operation: String, _ args: [String: Any]) throws -> Any? {
    func string(_ key: String) throws -> String {
      guard let value = args[key] as? String else { throw BridgeError.invalidArgument("Missing \(key).") }
      return value
    }
    func bytes(_ key: String) throws -> Data {
      guard let value = Data(base64Encoded: try string(key)) else { throw BridgeError.invalidArgument("Invalid base64 \(key).") }
      return value
    }
    func credentialKey() throws -> String {
      let key = try string("key")
      guard key.range(of: #"^[a-z0-9_]{1,80}$"#, options: .regularExpression) != nil else {
        throw BridgeError.invalidArgument("Invalid credential key.")
      }
      return key
    }
    switch operation {
    case "credentials.read": return try vault.readString(key: credentialKey())
    case "credentials.write": try vault.writeString(key: credentialKey(), value: string("value")); return nil
    case "credentials.delete": try vault.delete(key: credentialKey()); return nil
    case "credentials.clear": try vault.clearCredentials(); return nil
    case "crypto.encrypt": return try vault.encrypt(bytes("input"), authenticatedBy: bytes("associated_data")).base64EncodedString()
    case "crypto.decrypt": return try vault.decrypt(bytes("input"), authenticatedBy: bytes("associated_data")).base64EncodedString()
    case "crypto.sha256": return SHA256.hash(data: try bytes("input")).map { String(format: "%02x", $0) }.joined()
    case "crypto.randomBytes":
      guard let size = args["length"] as? Int, size > 0, size <= 65536 else { throw BridgeError.invalidArgument("Invalid random byte count.") }
      var data = Data(count: size)
      let status = data.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, size, $0.baseAddress!) }
      guard status == errSecSuccess else { throw BridgeError.keychain(status) }
      return data.base64EncodedString()
    case "crypto.generateEd25519":
      let key = Curve25519.Signing.PrivateKey()
      return ["private_key": key.rawRepresentation.base64EncodedString(), "public_key": key.publicKey.rawRepresentation.base64EncodedString()]
    case "crypto.signEd25519":
      let key = try Curve25519.Signing.PrivateKey(rawRepresentation: bytes("private_key"))
      return try key.signature(for: bytes("input")).base64EncodedString()
    case "filesystem.sealedDigest", "filesystem.read":
      let url = try fileURL(string("path"))
      do {
        if operation == "filesystem.sealedDigest" { return try sealedDigest(url) }
        return try Data(contentsOf: url).base64EncodedString()
      } catch let error as CocoaError where error.code == .fileNoSuchFile || error.code == .fileReadNoSuchFile {
        // FileHandle and Data can report different codes for an absent file.
        return nil
      } catch let error as POSIXError where error.code == .ENOENT {
        return nil
      }
    case "filesystem.exists": return FileManager.default.fileExists(atPath: try fileURL(string("path")).path)
    case "filesystem.mkdir": try FileManager.default.createDirectory(at: fileURL(string("path")), withIntermediateDirectories: true); return nil
    case "filesystem.write":
      let url = try fileURL(string("path"))
      let data = try bytes("data")
      try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      let temporary = url.deletingLastPathComponent().appendingPathComponent(".rn-pending-" + UUID().uuidString)
      defer { try? FileManager.default.removeItem(at: temporary) }
      try data.write(to: temporary, options: [.completeFileProtectionUntilFirstUserAuthentication])
      let file = try FileHandle(forWritingTo: temporary)
      do { try file.synchronize(); try file.close() }
      catch { try? file.close(); throw error }
      // Rename is the commit point. Never report a post-commit cleanup failure as
      // an aborted write: callers would otherwise discard journal-owned chunks.
      guard Darwin.rename(temporary.path, url.path) == 0 else {
        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
      }
      synchronizeDirectory(url.deletingLastPathComponent())
      return nil
    case "filesystem.delete":
      let url = try fileURL(string("path"))
      if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
      return nil
    case "filesystem.rename":
      let source = try fileURL(string("path")), destination = try fileURL(string("destination"))
      guard Darwin.rename(source.path, destination.path) == 0 else {
        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
      }
      synchronizeDirectory(destination.deletingLastPathComponent())
      return nil
    case "filesystem.list":
      return try FileManager.default.contentsOfDirectory(at: fileURL(string("path")), includingPropertiesForKeys: nil).map(\.path)
    default: throw BridgeError.invalidArgument("Unsupported native operation.")
    }
  }

  private func synchronizeDirectory(_ directory: URL) {
    let descriptor = Darwin.open(directory.path, O_RDONLY)
    if descriptor >= 0 { _ = Darwin.fsync(descriptor); _ = Darwin.close(descriptor) }
  }

  private func sealedDigest(_ url: URL) throws -> String? {
    let file = try FileHandle(forReadingFrom: url)
    defer { try? file.close() }
    var digest = SHA256()
    var total = 0
    while let block = try file.read(upToCount: 64 * 1024), !block.isEmpty {
      total += block.count
      guard total <= 32 * 1024 * 1024 else { throw BridgeError.storage("Capture chunk too large.") }
      digest.update(data: block)
    }
    guard total > 0 else { return nil }
    return digest.finalize().map { String(format: "%02x", $0) }.joined()
  }

  private func fileURL(_ path: String) throws -> URL {
    let root = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
      appropriateFor: nil, create: true).appendingPathComponent("LumenSight", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    var values = URLResourceValues(); values.isExcludedFromBackup = true
    var excludedRoot = root; try excludedRoot.setResourceValues(values)
    let candidate = (path.hasPrefix("/") ? URL(fileURLWithPath: path) : root.appendingPathComponent(path))
      .standardizedFileURL.resolvingSymlinksInPath()
    let resolvedRoot = root.resolvingSymlinksInPath().path
    guard candidate.path == resolvedRoot || candidate.path.hasPrefix(resolvedRoot + "/") else {
      throw BridgeError.invalidArgument("Storage path escapes the durable app directory.")
    }
    return candidate
  }
}
