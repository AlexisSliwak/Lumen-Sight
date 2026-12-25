import "dart:convert";
import "dart:io";
import "dart:typed_data";

import "capture_spool.dart";
import "models.dart";
import "secure_store.dart";
import "sha256.dart";

abstract interface class CaptureTransport {
  Future<String?> configurationIssue(String homeId);
  Future<void> beginPass(CapturePass pass);
  Future<CaptureFrameAck> uploadFrame(
    PendingCaptureFrame frame,
    List<Uint8List> chunks,
  );
  Future<void> finishPass(CapturePass pass);
  Future<void> cancelPass(String homeId, String captureId);
}

class CapturePairingException extends CaptureSpoolException {
  const CapturePairingException(super.message);
}

void verifyCaptureCompletion(CapturePass pass, JsonMap receipt) {
  // Older edges return the ordered frame acknowledgements without a count.
  final frames = receipt["acknowledged"];
  final sequence = receipt["final_sequence"];
  final matched = receipt.containsKey("final_sequence")
      ? sequence is int && sequence == pass.nextSequence
      : frames is List<Object?> &&
          frames.length == pass.nextSequence &&
          frames.indexed.every((entry) =>
              entry.$2 is JsonMap &&
              (entry.$2 as JsonMap)["frame_sequence"] == entry.$1);
  if (!matched ||
      receipt["state"] != "complete" ||
      receipt["home_id"] != pass.homeId ||
      receipt["capture_id"] != pass.captureId) {
    throw const CaptureSpoolException(
        "The edge did not confirm this pass. Check the property and retry.");
  }
}

class HttpCaptureTransport implements CaptureTransport {
  HttpCaptureTransport({
    required this.credentials,
    HttpClient? httpClient,
  }) : _http = httpClient ??
            (HttpClient()..connectionTimeout = const Duration(seconds: 10));

  final SecureCredentialStore credentials;
  final HttpClient _http;

  @override
  Future<String?> configurationIssue(String homeId) async {
    final access = await _edgeAccess(homeId);
    return access.issue;
  }

  @override
  Future<void> beginPass(CapturePass pass) => _jsonRequest(
        "POST",
        _capturePath(pass.homeId, pass.captureId, "start"),
        homeId: pass.homeId,
        body: <String, Object?>{
          "capture_id": pass.captureId,
          "first_sequence": 0,
        },
      );

  @override
  Future<CaptureFrameAck> uploadFrame(
    PendingCaptureFrame frame,
    List<Uint8List> chunks,
  ) async {
    if (chunks.length != frame.chunkHashes.length) {
      throw const CaptureSpoolException(
        "The upload chunk count does not match the capture journal.",
      );
    }
    for (var index = 0; index < chunks.length; index++) {
      await _binaryRequest(
        "PUT",
        _capturePath(
          frame.homeId,
          frame.captureId,
          "frames/${Uri.encodeComponent(frame.frameId)}/chunks/$index",
        ),
        chunks[index],
        homeId: frame.homeId,
        headers: <String, String>{
          "x-lumen-frame-sequence": frame.sequence.toString(),
          "x-lumen-chunk-sha256": frame.chunkHashes[index],
        },
      );
    }
    final response = await _jsonRequest(
      "POST",
      _capturePath(
        frame.homeId,
        frame.captureId,
        "frames/${Uri.encodeComponent(frame.frameId)}/complete",
      ),
      homeId: frame.homeId,
      body: <String, Object?>{
        "capture_id": frame.captureId,
        "frame_id": frame.frameId,
        "sequence": frame.sequence,
        "chunk_hashes": frame.chunkHashes,
        "metadata": frame.metadata,
      },
    );
    if (response.containsKey("home_id") &&
        response["home_id"] != frame.homeId) {
      throw const CaptureSpoolException(
          "The receipt is for a different property.");
    }
    return CaptureFrameAck.fromJson(response);
  }

  @override
  Future<void> finishPass(CapturePass pass) async {
    final receipt = await _jsonRequest(
      "POST",
      _capturePath(pass.homeId, pass.captureId, "finish"),
      homeId: pass.homeId,
      body: <String, Object?>{
        "capture_id": pass.captureId,
        "final_sequence": pass.nextSequence,
      },
    );
    verifyCaptureCompletion(pass, receipt);
  }

  @override
  Future<void> cancelPass(String homeId, String captureId) => _jsonRequest(
        "POST",
        _capturePath(homeId, captureId, "cancel"),
        homeId: homeId,
        body: <String, Object?>{"capture_id": captureId},
      );

  String _capturePath(String homeId, String captureId, String suffix) =>
      "/api/v2/homes/${Uri.encodeComponent(homeId)}/captures/"
      "${Uri.encodeComponent(captureId)}/$suffix";

  Future<JsonMap> _jsonRequest(
    String method,
    String path, {
    required String homeId,
    JsonMap? body,
  }) async {
    final request = await _authorizedRequest(method, path, homeId);
    request.headers.contentType = ContentType.json;
    if (body != null) request.write(jsonEncode(body));
    return _readResponse(await request
        .close()
        .timeout(const Duration(seconds: 30), onTimeout: () {
      request.abort();
      throw const HttpException("Local edge is offline");
    }));
  }

  Future<void> _binaryRequest(
    String method,
    String path,
    Uint8List bytes, {
    required String homeId,
    required Map<String, String> headers,
  }) async {
    final request = await _authorizedRequest(method, path, homeId);
    request.headers.contentType = ContentType.binary;
    headers.forEach((name, value) => request.headers.set(name, value));
    request.add(bytes);
    await _readResponse(await request
        .close()
        .timeout(const Duration(seconds: 30), onTimeout: () {
      request.abort();
      throw const HttpException("Local edge is offline");
    }));
  }

  Future<HttpClientRequest> _authorizedRequest(
    String method,
    String path,
    String homeId,
  ) async {
    final access = await _edgeAccess(homeId);
    if (access.issue != null) throw CapturePairingException(access.issue!);
    final request = await _http.openUrl(
      method,
      access.endpoint!.replace(path: path, query: null, fragment: null),
    );
    request.headers.set("authorization", "Bearer ${access.token}");
    request.headers.set("x-lumen-api-version", "2");
    request.headers.set("x-lumen-home-id", homeId);
    request.followRedirects = false;
    request.headers.set("accept", "application/json");
    return request;
  }

  Future<_LocalEdgeAccess> _edgeAccess(String homeId) async {
    final endpoint = await credentials.read(localEdgeEndpointKey(homeId));
    final token = await credentials.read(localEdgeTokenKey(homeId));
    if (endpoint == null ||
        endpoint.isEmpty ||
        token == null ||
        token.isEmpty) {
      return const _LocalEdgeAccess.issue(
        "This phone is not paired directly with the selected property's edge. "
        "Mapping cannot start until a local edge endpoint and token have been "
        "stored in device-secure storage.",
      );
    }
    final parsedEndpoint = Uri.tryParse(endpoint);
    if (parsedEndpoint == null ||
        parsedEndpoint.scheme != "https" ||
        parsedEndpoint.host.isEmpty ||
        parsedEndpoint.userInfo.isNotEmpty ||
        parsedEndpoint.query.isNotEmpty ||
        parsedEndpoint.fragment.isNotEmpty) {
      return const _LocalEdgeAccess.issue(
        "The paired local edge endpoint is invalid or is not HTTPS.",
      );
    }
    return _LocalEdgeAccess(endpoint: parsedEndpoint, token: token);
  }

  Future<JsonMap> _readResponse(HttpClientResponse response) async {
    final body = await utf8.decoder
        .bind(response.timeout(const Duration(seconds: 15)))
        .join();
    JsonMap decoded = <String, Object?>{};
    if (body.isNotEmpty) {
      try {
        decoded = decodeObject(body);
      } catch (_) {
        throw CaptureSpoolException(
          "The capture endpoint returned an invalid response "
          "(${response.statusCode}).",
        );
      }
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      if (response.statusCode == 401 || response.statusCode == 403) {
        throw const CapturePairingException(
            "This pairing expired or was revoked. Pair this phone again before retrying.");
      }
      final failure = decoded["error"];
      final detail = failure is JsonMap
          ? failure["message"]
          : decoded["message"] ?? failure;
      throw CaptureSpoolException(
        detail is String
            ? detail
            : "Capture upload failed (${response.statusCode}).",
      );
    }
    return decoded;
  }
}

String localEdgeEndpointKey(String homeId) =>
    "lumen_edge_${_homeKey(homeId)}_endpoint";

String localEdgeTokenKey(String homeId) =>
    "lumen_edge_${_homeKey(homeId)}_token";

String _homeKey(String homeId) =>
    sha256Hex(Uint8List.fromList(utf8.encode(homeId))).substring(0, 32);

class _LocalEdgeAccess {
  const _LocalEdgeAccess({this.endpoint, this.token}) : issue = null;
  const _LocalEdgeAccess.issue(this.issue)
      : endpoint = null,
        token = null;

  final Uri? endpoint;
  final String? token;
  final String? issue;
}
