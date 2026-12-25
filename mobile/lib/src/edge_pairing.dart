import "dart:convert";
import "dart:io";
import "dart:typed_data";

import "package:cryptography/cryptography.dart";

import "capture_transport.dart";
import "models.dart";
import "secure_store.dart";
import "sha256.dart";

abstract interface class LocalEdgePairingClient {
  Future<LocalEdgePairingResult> pair({
    required String homeId,
    required String endpoint,
    required String pairingCode,
  });
}

class LocalEdgePairingResult {
  const LocalEdgePairingResult({
    required this.endpoint,
    required this.edgeFingerprint,
  });

  final Uri endpoint;
  final String edgeFingerprint;
}

class LocalEdgePairingException implements Exception {
  const LocalEdgePairingException(this.message);
  final String message;

  @override
  String toString() => message;
}

abstract interface class PairingWireClient {
  Future<JsonMap> post(Uri endpoint, String path, JsonMap body);
}

class HttpPairingWireClient implements PairingWireClient {
  HttpPairingWireClient({HttpClient? httpClient})
      : _http = httpClient ??
            (HttpClient()..connectionTimeout = const Duration(seconds: 10));

  final HttpClient _http;

  @override
  Future<JsonMap> post(Uri endpoint, String path, JsonMap body) async {
    final request = await _http.postUrl(
      endpoint.replace(path: path, query: null, fragment: null),
    );
    request.headers.contentType = ContentType.json;
    request.followRedirects = false;
    request.headers.set("accept", "application/json");
    request.headers.set("x-lumen-api-version", "2");
    request.write(jsonEncode(body));
    final response = await request.close().timeout(const Duration(seconds: 30),
        onTimeout: () {
      request.abort();
      throw const HttpException("Local edge is offline");
    });
    const maximumResponseBytes = 64 * 1024;
    final bytes = BytesBuilder(copy: false);
    await for (final chunk in response.timeout(const Duration(seconds: 15))) {
      bytes.add(chunk);
      if (bytes.length > maximumResponseBytes) {
        throw const LocalEdgePairingException(
          "The local edge pairing response was too large.",
        );
      }
    }
    JsonMap decoded = <String, Object?>{};
    if (bytes.length > 0) {
      try {
        decoded = decodeObject(utf8.decode(bytes.takeBytes()));
      } catch (_) {
        throw LocalEdgePairingException(
          "The local edge returned an invalid pairing response "
          "(${response.statusCode}).",
        );
      }
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      final detail = decoded["message"] ?? decoded["error"];
      throw LocalEdgePairingException(
        detail is String && detail.isNotEmpty
            ? detail
            : "Local edge pairing failed (${response.statusCode}).",
      );
    }
    return decoded;
  }
}

class Ed25519LocalEdgePairingClient implements LocalEdgePairingClient {
  Ed25519LocalEdgePairingClient({
    required SecureCredentialStore credentials,
    PairingWireClient? wireClient,
    Ed25519? algorithm,
    DateTime Function()? now,
  })  : _credentials = credentials,
        _wire = wireClient ?? HttpPairingWireClient(),
        _algorithm = algorithm ?? Ed25519(),
        _now = now ?? _utcNow;

  static const _privateKeyStorageKey = "lumen_mobile_ed25519_private_seed_v1";
  static const _publicKeyStorageKey = "lumen_mobile_ed25519_public_v1";

  final SecureCredentialStore _credentials;
  final PairingWireClient _wire;
  final Ed25519 _algorithm;
  final DateTime Function() _now;

  @override
  Future<LocalEdgePairingResult> pair({
    required String homeId,
    required String endpoint,
    required String pairingCode,
  }) async {
    if (homeId.isEmpty) {
      throw const LocalEdgePairingException("A home ID is required.");
    }
    final edgeEndpoint = _parseEndpoint(endpoint);
    final normalizedCode = pairingCode.trim().toUpperCase();
    if (!RegExp(r"^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$")
        .hasMatch(normalizedCode)) {
      throw const LocalEdgePairingException(
        "Enter the one-time pairing code from Pair a phone in the desktop editor.",
      );
    }
    final identity = await _identity();
    final publicKeyWire = _base64Url(identity.publicKey.bytes);
    final challenge = await _wire.post(
      edgeEndpoint,
      "/api/v2/mobile-pairings/challenge",
      <String, Object?>{
        "home_id": homeId,
        "pairing_code": normalizedCode,
        "device_public_key": publicKeyWire,
      },
    );
    final pairingId = _requiredString(challenge, "pairing_id");
    final challengeValue = _requiredString(challenge, "challenge");
    final edgePublicKey = _requiredString(challenge, "edge_public_key");
    final edgeFingerprint = _requiredString(challenge, "edge_fingerprint");
    final expiresAt = DateTime.tryParse(
      _requiredString(challenge, "expires_at"),
    )?.toUtc();
    if (expiresAt == null || !expiresAt.isAfter(_now().toUtc())) {
      throw const LocalEdgePairingException(
        "The local edge pairing challenge has expired.",
      );
    }
    _decodeWireBytes(challengeValue, 32, "pairing challenge");
    final edgePublicKeyBytes =
        _decodeWireBytes(edgePublicKey, 32, "edge public key");
    if (!RegExp(r"^[a-f0-9]{64}$").hasMatch(edgeFingerprint) ||
        sha256Hex(edgePublicKeyBytes) != edgeFingerprint) {
      throw const LocalEdgePairingException(
        "The local edge identity fingerprint is invalid.",
      );
    }

    final proof = utf8.encode(
      "lumensight-mobile-pair-v2\u0000$pairingId\u0000"
      "$homeId\u0000$challengeValue",
    );
    final signature = await _algorithm.sign(
      proof,
      keyPair: identity.keyPair,
    );
    if (signature.bytes.length != 64) {
      throw const LocalEdgePairingException(
        "The device produced an invalid Ed25519 signature.",
      );
    }
    final claim = await _wire.post(
      edgeEndpoint,
      "/api/v2/mobile-pairings/claim",
      <String, Object?>{
        "pairing_id": pairingId,
        "home_id": homeId,
        "device_public_key": publicKeyWire,
        "signature": _base64Url(signature.bytes),
      },
    );
    final claimedEndpoint = _parseEndpoint(
      _requiredString(claim, "endpoint"),
    );
    final accessToken = _requiredString(claim, "access_token");
    final claimedFingerprint = _requiredString(claim, "edge_fingerprint");
    if (claimedFingerprint != edgeFingerprint) {
      throw const LocalEdgePairingException(
        "The edge identity changed during pairing. No credentials were saved.",
      );
    }
    if (claimedEndpoint.host != edgeEndpoint.host ||
        claimedEndpoint.port != edgeEndpoint.port) {
      throw const LocalEdgePairingException(
        "The edge returned credentials for a different endpoint.",
      );
    }

    try {
      await _credentials.write(
        localEdgeEndpointKey(homeId),
        claimedEndpoint.toString(),
      );
      await _credentials.write(localEdgeTokenKey(homeId), accessToken);
    } catch (_) {
      await _credentials.delete(localEdgeEndpointKey(homeId));
      await _credentials.delete(localEdgeTokenKey(homeId));
      rethrow;
    }
    return LocalEdgePairingResult(
      endpoint: claimedEndpoint,
      edgeFingerprint: claimedFingerprint,
    );
  }

  Future<_DeviceIdentity> _identity() async {
    final privateValue = await _credentials.read(_privateKeyStorageKey);
    final publicValue = await _credentials.read(_publicKeyStorageKey);
    if (privateValue != null && publicValue != null) {
      try {
        final privateBytes = _decodeBase64Url(privateValue);
        final publicBytes = _decodeBase64Url(publicValue);
        if (privateBytes.length != 32 || publicBytes.length != 32) {
          throw const FormatException();
        }
        final publicKey = SimplePublicKey(
          publicBytes,
          type: KeyPairType.ed25519,
        );
        return _DeviceIdentity(
          keyPair: SimpleKeyPairData(
            privateBytes,
            publicKey: publicKey,
            type: KeyPairType.ed25519,
          ),
          publicKey: publicKey,
        );
      } catch (_) {
        throw const LocalEdgePairingException(
          "The device pairing identity is corrupt. Reset secure app data "
          "before pairing again.",
        );
      }
    }
    if (privateValue != null || publicValue != null) {
      throw const LocalEdgePairingException(
        "The device pairing identity is incomplete. Reset secure app data "
        "before pairing again.",
      );
    }

    final keyPair = await _algorithm.newKeyPair();
    final keyData = await keyPair.extract();
    final publicKey = await keyPair.extractPublicKey();
    if (keyData.bytes.length != 32 || publicKey.bytes.length != 32) {
      throw const LocalEdgePairingException(
        "The device could not create a valid Ed25519 identity.",
      );
    }
    try {
      await _credentials.write(
        _privateKeyStorageKey,
        _base64Url(keyData.bytes),
      );
      await _credentials.write(
        _publicKeyStorageKey,
        _base64Url(publicKey.bytes),
      );
    } catch (_) {
      await _credentials.delete(_privateKeyStorageKey);
      await _credentials.delete(_publicKeyStorageKey);
      rethrow;
    }
    return _DeviceIdentity(
      keyPair: SimpleKeyPairData(
        keyData.bytes,
        publicKey: publicKey,
        type: KeyPairType.ed25519,
      ),
      publicKey: publicKey,
    );
  }
}

class _DeviceIdentity {
  const _DeviceIdentity({
    required this.keyPair,
    required this.publicKey,
  });

  final SimpleKeyPair keyPair;
  final SimplePublicKey publicKey;
}

Uri _parseEndpoint(String value) {
  final endpoint = Uri.tryParse(value.trim());
  if (endpoint == null ||
      endpoint.scheme != "https" ||
      endpoint.host.isEmpty ||
      endpoint.userInfo.isNotEmpty ||
      endpoint.query.isNotEmpty ||
      endpoint.fragment.isNotEmpty ||
      (endpoint.path.isNotEmpty && endpoint.path != "/")) {
    throw const LocalEdgePairingException(
      "Enter the local edge HTTPS address, including its port when needed.",
    );
  }
  return endpoint.replace(path: "", query: null, fragment: null);
}

String _requiredString(JsonMap json, String key) {
  final value = json[key];
  if (value is! String || value.isEmpty) {
    throw LocalEdgePairingException(
      "The local edge pairing response is missing $key.",
    );
  }
  return value;
}

String _base64Url(List<int> bytes) =>
    base64Url.encode(bytes).replaceAll("=", "");

Uint8List _decodeBase64Url(String value) {
  if (!RegExp(r"^[A-Za-z0-9_-]+$").hasMatch(value)) {
    throw const FormatException();
  }
  final padding = "=" * ((4 - value.length % 4) % 4);
  return base64Url.decode("$value$padding");
}

Uint8List _decodeWireBytes(String value, int length, String label) {
  try {
    final bytes = _decodeBase64Url(value);
    if (bytes.length != length || _base64Url(bytes) != value) {
      throw const FormatException();
    }
    return bytes;
  } catch (_) {
    throw LocalEdgePairingException(
      "The local edge returned an invalid $label.",
    );
  }
}

DateTime _utcNow() => DateTime.now().toUtc();
