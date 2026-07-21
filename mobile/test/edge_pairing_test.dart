import "dart:convert";
import "dart:typed_data";

import "package:cryptography/cryptography.dart";
import "package:flutter_test/flutter_test.dart";
import "package:light_engine_capture/src/capture_transport.dart";
import "package:light_engine_capture/src/edge_pairing.dart";
import "package:light_engine_capture/src/models.dart";
import "package:light_engine_capture/src/secure_store.dart";
import "package:light_engine_capture/src/sha256.dart";

void main() {
  test("pairs with a durable Ed25519 identity and stores only edge access",
      () async {
    final credentials = MemorySecureCredentialStore();
    final wire = _VerifyingPairingWire();
    final client = Ed25519LocalEdgePairingClient(
      credentials: credentials,
      wireClient: wire,
      now: () => DateTime.utc(2026, 7, 20),
    );

    final first = await client.pair(
      homeId: "home-1",
      endpoint: "https://edge.example:7341",
      pairingCode: "ab23-cd45",
    );
    final second = await Ed25519LocalEdgePairingClient(
      credentials: credentials,
      wireClient: wire,
      now: () => DateTime.utc(2026, 7, 20),
    ).pair(
      homeId: "home-2",
      endpoint: "https://edge.example:7341",
      pairingCode: "EF56-GH78",
    );

    expect(first.edgeFingerprint, wire.edgeFingerprint);
    expect(second.edgeFingerprint, wire.edgeFingerprint);
    expect(wire.devicePublicKeys, hasLength(2));
    expect(wire.devicePublicKeys.toSet(), hasLength(1));
    expect(wire.receivedCodes, ["AB23-CD45", "EF56-GH78"]);
    expect(
      await credentials.read(localEdgeEndpointKey("home-1")),
      "https://edge.example:7341",
    );
    expect(
      await credentials.read(localEdgeTokenKey("home-1")),
      "edge-access-token",
    );
    expect(
      await credentials.read("lumen_mobile_ed25519_private_seed_v1"),
      isNotNull,
    );
    expect(
      await credentials.read("lumen_mobile_ed25519_public_v1"),
      wire.devicePublicKeys.first,
    );
  });

  test("rejects an edge identity change without storing access", () async {
    final credentials = MemorySecureCredentialStore();
    final client = Ed25519LocalEdgePairingClient(
      credentials: credentials,
      wireClient: _VerifyingPairingWire(changeFingerprintOnClaim: true),
      now: () => DateTime.utc(2026, 7, 20),
    );

    await expectLater(
      client.pair(
        homeId: "home-1",
        endpoint: "https://edge.example:7341",
        pairingCode: "AB23-CD45",
      ),
      throwsA(
        isA<LocalEdgePairingException>().having(
          (error) => error.message,
          "message",
          contains("identity changed"),
        ),
      ),
    );
    expect(
      await credentials.read(localEdgeEndpointKey("home-1")),
      isNull,
    );
    expect(await credentials.read(localEdgeTokenKey("home-1")), isNull);
  });

  test("rejects plaintext edge endpoints before sending a pairing code",
      () async {
    final wire = _VerifyingPairingWire();
    final client = Ed25519LocalEdgePairingClient(
      credentials: MemorySecureCredentialStore(),
      wireClient: wire,
    );

    await expectLater(
      client.pair(
        homeId: "home-1",
        endpoint: "http://edge.example:7341",
        pairingCode: "AB23-CD45",
      ),
      throwsA(isA<LocalEdgePairingException>()),
    );
    expect(wire.calls, 0);
  });

  test("rejects endpoint substitution without storing access", () async {
    final credentials = MemorySecureCredentialStore();
    final client = Ed25519LocalEdgePairingClient(
      credentials: credentials,
      wireClient: _VerifyingPairingWire(substituteEndpointOnClaim: true),
      now: () => DateTime.utc(2026, 7, 20),
    );

    await expectLater(
      client.pair(
        homeId: "home-1",
        endpoint: "https://edge.example:7341",
        pairingCode: "AB23-CD45",
      ),
      throwsA(
        isA<LocalEdgePairingException>().having(
          (error) => error.message,
          "message",
          contains("different endpoint"),
        ),
      ),
    );
    expect(
      await credentials.read(localEdgeEndpointKey("home-1")),
      isNull,
    );
    expect(await credentials.read(localEdgeTokenKey("home-1")), isNull);
  });
}

class _VerifyingPairingWire implements PairingWireClient {
  _VerifyingPairingWire({
    this.changeFingerprintOnClaim = false,
    this.substituteEndpointOnClaim = false,
  });

  final bool changeFingerprintOnClaim;
  final bool substituteEndpointOnClaim;
  final edgePublicKey = Uint8List.fromList(
    List<int>.generate(32, (index) => index + 1),
  );
  final List<String> devicePublicKeys = <String>[];
  final List<String> receivedCodes = <String>[];
  int calls = 0;
  String? _currentDevicePublicKey;

  String get edgeFingerprint => sha256Hex(edgePublicKey);

  @override
  Future<JsonMap> post(Uri endpoint, String path, JsonMap body) async {
    calls++;
    if (path.endsWith("/challenge")) {
      final publicKey = body["device_public_key"]! as String;
      devicePublicKeys.add(publicKey);
      receivedCodes.add(body["pairing_code"]! as String);
      _currentDevicePublicKey = publicKey;
      return <String, Object?>{
        "pairing_id": "pairing-$calls",
        "challenge": _base64Url(List<int>.generate(32, (index) => 200 - index)),
        "edge_public_key": _base64Url(edgePublicKey),
        "edge_fingerprint": edgeFingerprint,
        "expires_at": "2026-07-20T00:10:00.000Z",
      };
    }
    if (path.endsWith("/claim")) {
      final pairingId = body["pairing_id"]! as String;
      final homeId = body["home_id"]! as String;
      final publicKeyWire = body["device_public_key"]! as String;
      if (publicKeyWire != _currentDevicePublicKey) {
        throw StateError("The device public key changed during pairing.");
      }
      final challengeCall = calls - 1;
      final challenge = _base64Url(
        List<int>.generate(32, (index) => 200 - index),
      );
      final message = utf8.encode(
        "lumensight-mobile-pair-v2\u0000$pairingId\u0000"
        "$homeId\u0000$challenge",
      );
      final publicKey = SimplePublicKey(
        _decodeBase64Url(publicKeyWire),
        type: KeyPairType.ed25519,
      );
      final signature = Signature(
        _decodeBase64Url(body["signature"]! as String),
        publicKey: publicKey,
      );
      if (!await Ed25519().verify(message, signature: signature)) {
        throw StateError(
          "Ed25519 proof was invalid for challenge call $challengeCall.",
        );
      }
      return <String, Object?>{
        "endpoint": substituteEndpointOnClaim
            ? "https://other-edge.example:7341"
            : endpoint.toString(),
        "access_token": "edge-access-token",
        "edge_fingerprint": changeFingerprintOnClaim
            ? List<String>.filled(64, "f").join()
            : edgeFingerprint,
      };
    }
    throw StateError("Unexpected pairing route $path");
  }
}

String _base64Url(List<int> bytes) =>
    base64Url.encode(bytes).replaceAll("=", "");

Uint8List _decodeBase64Url(String value) {
  final padding = "=" * ((4 - value.length % 4) % 4);
  return base64Url.decode("$value$padding");
}
