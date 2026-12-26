// Run the production storage bridge against disposable files on a fresh simulator.
import CryptoKit
import Foundation

let platform = LumenPlatform()
let directory = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
  appropriateFor: nil, create: true).appendingPathComponent("LumenSight", isDirectory: true)
let file = directory.appendingPathComponent(UUID().uuidString)
defer { try? FileManager.default.removeItem(at: file) }

func check(_ path: String, operation: String = "filesystem.sealedDigest", expected: String) {
  let done = DispatchSemaphore(value: 0)
  var response: String?
  platform.invoke(operation, argumentsJson: #"{"path":"\#(path)"}"#,
    resolve: { response = $0; done.signal() },
    reject: { response = "\($0): \($1)"; done.signal() })
  precondition(done.wait(timeout: .now() + 15) == .success, "Storage bridge timed out.")
  precondition(response == expected, "Expected \(expected), received \(response ?? "no result").")
}

check(file.lastPathComponent, expected: "null")
check(file.lastPathComponent, operation: "filesystem.read", expected: "null")
try Data().write(to: file)
check(file.lastPathComponent, operation: "filesystem.read", expected: "\"\"")
check(file.lastPathComponent, expected: "null")
let maximum = 32 * 1024 * 1024
for size in [1, 64 * 1024 + 1, maximum] {
  let bytes = Data(repeating: 0x5a, count: size)
  try bytes.write(to: file)
  let expected = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
  check(file.lastPathComponent, expected: "\"\(expected)\"")
}
try Data(repeating: 0, count: maximum + 1).write(to: file)
check(file.lastPathComponent, expected: "platform_operation_failed: Capture chunk too large.")
for operation in ["filesystem.read", "filesystem.sealedDigest"] {
  check("../outside", operation: operation,
    expected: "platform_operation_failed: Storage path escapes the durable app directory.")
}
print("iOS sealed capture recovery passed for missing, empty, multi-block, limit and invalid files.")
