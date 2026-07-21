import "dart:async";
import "dart:convert";
import "dart:io";

import "package:fixnum/fixnum.dart";
import "package:flutter_test/flutter_test.dart";
import "package:light_engine_capture/src/api_client.dart";
import "package:light_engine_capture/src/generated/lumen_v2.pb.dart" as pb;
import "package:light_engine_capture/src/models.dart";
import "package:light_engine_capture/src/protocol_v2.dart";
import "package:light_engine_capture/src/secure_store.dart";

void main() {
  test("configuration actions send the selected runtime revision", () async {
    final requests = <_RecordedRequest>[];
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((request) async {
      requests.add(_RecordedRequest(
        method: request.method,
        path: request.uri.path,
        homeId: request.headers.value("x-lumen-home-id"),
        idempotencyKey: request.headers.value("idempotency-key"),
        body: jsonDecode(await utf8.decoder.bind(request).join())
            as Map<String, Object?>,
      ));
      request.response
        ..headers.contentType = ContentType.json
        ..write("{}");
      await request.response.close();
    });
    final client = HttpLumenApiClient(
      endpoint: _endpoint(server),
      credentials: MemorySecureCredentialStore(
        <String, String>{"lumen_access_token": "access-token"},
      ),
    );
    try {
      await client.setHomeLifecycle(
        "home-1",
        HomeLifecycle.active,
        expectedConfigRevision: 7,
      );
      await client.setCameraCloudInference(
        "home-1",
        "camera-1",
        true,
        expectedConfigRevision: 8,
      );

      expect(requests.map((value) => value.path), <String>[
        "/api/v2/homes/home-1/lifecycle",
        "/api/v2/homes/home-1/cameras/camera-1/cloud-inference",
      ]);
      expect(requests[0].body, <String, Object?>{
        "lifecycle": "active",
        "expected_config_revision": 7,
      });
      expect(requests[1].body, <String, Object?>{
        "enabled": true,
        "expected_config_revision": 8,
      });
      expect(requests.every((value) => value.method == "POST"), isTrue);
      expect(requests.every((value) => value.homeId == "home-1"), isTrue);
      expect(
        requests.every((value) => value.idempotencyKey?.isNotEmpty ?? false),
        isTrue,
      );
    } finally {
      await server.close(force: true);
    }
  });

  test("live stream refreshes an expired token, resyncs, and resubscribes",
      () async {
    final upgradeTokens = <String?>[];
    var refreshCount = 0;
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((request) async {
      final path = request.uri.path;
      final authorization =
          request.headers.value(HttpHeaders.authorizationHeader);
      if (path == "/api/v2/homes/home-1/events") {
        upgradeTokens.add(authorization);
        if (authorization != "Bearer fresh-access") {
          request.response.statusCode = HttpStatus.unauthorized;
          await request.response.close();
          return;
        }
        final socket = await WebSocketTransformer.upgrade(
          request,
          protocolSelector: (protocols) =>
              protocols.contains(lumenLiveProtobufSubprotocol)
                  ? lumenLiveProtobufSubprotocol
                  : null,
        );
        socket.add(_snapshotEnvelope(2));
        unawaited(socket.close(WebSocketStatus.normalClosure));
        return;
      }
      if (path == "/api/v2/auth/refresh") {
        refreshCount += 1;
        expect(
          jsonDecode(await utf8.decoder.bind(request).join()),
          <String, Object?>{"refresh_token": "refresh-token"},
        );
        await _json(request.response, <String, Object?>{
          "access_token": "fresh-access",
          "refresh_token": "rotated-refresh",
        });
        return;
      }
      if (path == "/api/v2/homes/home-1/runtime") {
        if (authorization != "Bearer fresh-access") {
          request.response.statusCode = HttpStatus.unauthorized;
          await _json(request.response, <String, Object?>{
            "error": <String, Object?>{"code": "access_expired"},
          });
          return;
        }
        await _json(request.response, _runtimeJson(1));
        return;
      }
      request.response.statusCode = HttpStatus.notFound;
      await request.response.close();
    });
    final credentials = MemorySecureCredentialStore(<String, String>{
      "lumen_access_token": "expired-access",
      "lumen_refresh_token": "refresh-token",
    });
    final client = HttpLumenApiClient(
      endpoint: _endpoint(server),
      credentials: credentials,
    );
    try {
      final snapshots = await client
          .watchHomeRuntime("home-1", afterSequence: 0)
          .take(2)
          .toList()
          .timeout(const Duration(seconds: 10));
      expect(snapshots.map((value) => value.eventSequence), <int>[1, 2]);
      expect(upgradeTokens, <String?>[
        "Bearer expired-access",
        "Bearer fresh-access",
      ]);
      expect(refreshCount, 1);
      expect(await credentials.read("lumen_access_token"), "fresh-access");
      expect(await credentials.read("lumen_refresh_token"), "rotated-refresh");
    } finally {
      await server.close(force: true);
    }
  });
}

Uri _endpoint(HttpServer server) => Uri(
      scheme: "http",
      host: InternetAddress.loopbackIPv4.address,
      port: server.port,
    );

Future<void> _json(
  HttpResponse response,
  Map<String, Object?> body,
) async {
  response.headers.contentType = ContentType.json;
  response.write(jsonEncode(body));
  await response.close();
}

Map<String, Object?> _runtimeJson(int sequence) => <String, Object?>{
      "home_id": "home-1",
      "lifecycle": "shadow",
      "world_revision": 3,
      "config_revision": 7,
      "event_sequence": sequence,
      "edge": <String, Object?>{
        "edge_id": "edge-1",
        "connected": true,
        "state": "online",
      },
      "cameras": <Object?>[],
      "lights": <Object?>[],
      "occupancy": <Object?>[],
    };

List<int> _snapshotEnvelope(int sequence) => pb.LiveEnvelope(
      homeId: "home-1",
      sequence: Int64(sequence),
      runtimeSnapshot: pb.RuntimeSnapshot(
        homeId: "home-1",
        lifecycle: pb.HomeLifecycle.HOME_LIFECYCLE_SHADOW,
        worldRevision: Int64(3),
        configRevision: Int64(7),
        eventSequence: Int64(sequence),
        edge: pb.EdgeStatus(
          homeId: "home-1",
          edgeId: "edge-1",
          connected: true,
          activeLease: true,
          diagnostic: "online",
        ),
      ),
    ).writeToBuffer();

class _RecordedRequest {
  const _RecordedRequest({
    required this.method,
    required this.path,
    required this.homeId,
    required this.idempotencyKey,
    required this.body,
  });

  final String method;
  final String path;
  final String? homeId;
  final String? idempotencyKey;
  final Map<String, Object?> body;
}
