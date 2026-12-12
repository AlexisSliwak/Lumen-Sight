import Foundation

/// One ephemeral HTTPS request. A serial delegate queue owns all response state.
final class BoundedHTTPRequest: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  private let request: URLRequest
  private let maximumBytes: Int
  private let timeout: TimeInterval
  private let completion: PlatformResult
  private var session: URLSession?
  private var bytes = Data()
  private var status = 0
  private var completed = false

  init(arguments: [String: Any], completion: @escaping PlatformResult) throws {
    guard let text = arguments["url"] as? String,
      let components = URLComponents(string: text), components.scheme?.lowercased() == "https",
      let host = components.host, !host.isEmpty, components.user == nil, components.password == nil,
      components.fragment == nil, let url = components.url,
      let method = arguments["method"] as? String,
      ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].contains(method),
      let headers = arguments["headers"] as? [String: String],
      let timeoutMilliseconds = arguments["timeout_ms"] as? Int,
      timeoutMilliseconds > 0, timeoutMilliseconds <= 30_000,
      let maximumBytes = arguments["maximum_response_bytes"] as? Int,
      maximumBytes > 0, maximumBytes <= 64 * 1024 * 1024
    else { throw BridgeError.invalidArgument("Invalid bounded HTTPS request.") }
    var request = URLRequest(url: url)
    request.httpMethod = method
    request.timeoutInterval = Double(timeoutMilliseconds) / 1000
    request.cachePolicy = .reloadIgnoringLocalCacheData
    request.httpShouldHandleCookies = false
    for (name, value) in headers {
      guard name.range(of: #"^[!#$%&'*+.^_`|~0-9A-Za-z-]+$"#, options: .regularExpression) != nil,
        !value.contains("\r"), !value.contains("\n") else {
        throw BridgeError.invalidArgument("Invalid HTTP header.")
      }
      request.setValue(value, forHTTPHeaderField: name)
    }
    if let body = arguments["body"] as? String {
      guard let decoded = Data(base64Encoded: body) else { throw BridgeError.invalidArgument("Invalid HTTP request body.") }
      request.httpBody = decoded
    } else if let body = arguments["body"], !(body is NSNull) {
      throw BridgeError.invalidArgument("Invalid HTTP request body.")
    }
    self.request = request
    self.maximumBytes = maximumBytes
    self.timeout = Double(timeoutMilliseconds) / 1000
    self.completion = completion
    super.init()
  }

  func start() {
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForResource = timeout
    config.timeoutIntervalForRequest = timeout
    config.waitsForConnectivity = false
    config.urlCache = nil
    config.urlCredentialStorage = nil
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    let queue = OperationQueue()
    queue.maxConcurrentOperationCount = 1
    let session = URLSession(configuration: config, delegate: self, delegateQueue: queue)
    self.session = session
    session.dataTask(with: request).resume()
  }

  func cancel() { session?.invalidateAndCancel() }

  func urlSession(_ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
    // Never forward bearer credentials, pairing proofs, or mapping payloads.
    completionHandler(nil)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask,
    didReceive response: URLResponse, completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
    guard let response = response as? HTTPURLResponse else {
      completionHandler(.cancel)
      finish(PlatformFailure(code: "http_failed", message: "The server returned an invalid response.", details: nil))
      return
    }
    guard response.expectedContentLength <= Int64(maximumBytes) else {
      completionHandler(.cancel)
      finish(PlatformFailure(code: "response_too_large", message: "The response exceeded its byte limit.", details: nil))
      return
    }
    status = response.statusCode
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard !completed else { return }
    guard data.count <= maximumBytes - bytes.count else {
      dataTask.cancel()
      finish(PlatformFailure(code: "response_too_large", message: "The response exceeded its byte limit.", details: nil))
      return
    }
    bytes.append(data)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    if let error = error as? URLError {
      finish(PlatformFailure(code: error.code == .timedOut ? "http_timeout" : "http_failed",
        message: error.code == .timedOut ? "The HTTPS request timed out." : "The HTTPS request failed.", details: nil))
    } else if error != nil || status == 0 {
      finish(PlatformFailure(code: "http_failed", message: "The HTTPS request failed.", details: nil))
    } else { finish(["status": status, "body": bytes.base64EncodedString()]) }
  }

  private func finish(_ result: Any) {
    guard !completed else { return }
    completed = true
    bytes.removeAll(keepingCapacity: false)
    session?.finishTasksAndInvalidate()
    completion(result)
  }
}
