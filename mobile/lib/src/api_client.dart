import "dart:async";
import "dart:convert";
import "dart:io";
import "dart:math";

import "models.dart";
import "protocol_v2.dart";
import "secure_store.dart";

abstract interface class LumenApiClient {
  Future<bool> restoreSession();
  Future<AuthStep> login(String email, String password);
  Future<void> verifyTotp(String challengeId, String code);
  Future<void> logout();
  Future<List<HomeSummary>> listHomes();
  Future<HomeRuntimeSnapshot> getHomeRuntime(String homeId);
  Stream<HomeRuntimeSnapshot> watchHomeRuntime(
    String homeId, {
    required int afterSequence,
  });
  Future<void> setLightMode(
    String homeId,
    String lightId,
    AutomationMode mode,
  );
  Future<void> setHomeLifecycle(
    String homeId,
    HomeLifecycle lifecycle, {
    required int expectedConfigRevision,
  });
  Future<void> setCameraCloudInference(
    String homeId,
    String cameraId,
    bool enabled, {
    required int expectedConfigRevision,
  });
  Future<void> classifyLight(
    String homeId,
    String lightId,
    LightClassification classification, {
    required bool inferredOccupancyEligible,
    required int expectedConfigRevision,
  });
  Future<void> reconcileOccupancy(
    String homeId,
    String sectionId,
    int count,
  );
}

class LumenApiException implements Exception {
  const LumenApiException(this.message, {this.statusCode});

  final String message;
  final int? statusCode;

  @override
  String toString() => message;
}

class HttpLumenApiClient implements LumenApiClient {
  HttpLumenApiClient({
    required this.endpoint,
    required this.credentials,
    HttpClient? httpClient,
  }) : _http = httpClient ?? HttpClient();

  final Uri endpoint;
  final SecureCredentialStore credentials;
  final HttpClient _http;
  final Random _random = Random.secure();
  Future<bool>? _refreshInFlight;

  static const _accessTokenKey = "lumen_access_token";
  static const _refreshTokenKey = "lumen_refresh_token";

  @override
  Future<bool> restoreSession() async {
    final accessToken = await credentials.read(_accessTokenKey);
    final refreshToken = await credentials.read(_refreshTokenKey);
    return (accessToken?.isNotEmpty ?? false) ||
        (refreshToken?.isNotEmpty ?? false);
  }

  @override
  Future<AuthStep> login(String email, String password) async {
    final response = await _request(
      "POST",
      "/api/v2/auth/login",
      body: <String, Object?>{"email": email, "password": password},
      authenticated: false,
    );
    final challengeId = response["totp_challenge_id"];
    if (challengeId is String && challengeId.isNotEmpty) {
      return AuthStep.totpRequired(challengeId);
    }
    await _storeTokens(response);
    return const AuthStep.authenticated();
  }

  @override
  Future<void> verifyTotp(String challengeId, String code) async {
    final response = await _request(
      "POST",
      "/api/v2/auth/totp",
      body: <String, Object?>{
        "challenge_id": challengeId,
        "code": code,
      },
      authenticated: false,
    );
    await _storeTokens(response);
  }

  @override
  Future<void> logout() async {
    try {
      await _request("POST", "/api/v2/auth/logout");
    } finally {
      await credentials.delete(_accessTokenKey);
      await credentials.delete(_refreshTokenKey);
    }
  }

  @override
  Future<List<HomeSummary>> listHomes() async {
    final response = await _request("GET", "/api/v2/homes");
    final values = response["homes"] ?? response["items"];
    return decodeObjectList(values)
        .map(HomeSummary.fromJson)
        .toList(growable: false);
  }

  @override
  Future<HomeRuntimeSnapshot> getHomeRuntime(String homeId) async {
    final response = await _request(
      "GET",
      "/api/v2/homes/${Uri.encodeComponent(homeId)}/runtime",
      homeId: homeId,
    );
    return HomeRuntimeSnapshot.fromJson(response);
  }

  @override
  Future<void> setLightMode(
    String homeId,
    String lightId,
    AutomationMode mode,
  ) async {
    await _request(
      "PATCH",
      "/api/v2/homes/${Uri.encodeComponent(homeId)}"
          "/lights/${Uri.encodeComponent(lightId)}/mode",
      homeId: homeId,
      mutation: true,
      body: <String, Object?>{"mode": automationModeWire(mode)},
    );
  }

  @override
  Future<void> setHomeLifecycle(
    String homeId,
    HomeLifecycle lifecycle, {
    required int expectedConfigRevision,
  }) async {
    await _request(
      "POST",
      "/api/v2/homes/${Uri.encodeComponent(homeId)}/lifecycle",
      homeId: homeId,
      mutation: true,
      body: <String, Object?>{
        "lifecycle": homeLifecycleWire(lifecycle),
        "expected_config_revision": expectedConfigRevision,
      },
    );
  }

  @override
  Future<void> setCameraCloudInference(
    String homeId,
    String cameraId,
    bool enabled, {
    required int expectedConfigRevision,
  }) async {
    await _request(
      "POST",
      "/api/v2/homes/${Uri.encodeComponent(homeId)}"
          "/cameras/${Uri.encodeComponent(cameraId)}/cloud-inference",
      homeId: homeId,
      mutation: true,
      body: <String, Object?>{
        "enabled": enabled,
        "expected_config_revision": expectedConfigRevision,
      },
    );
  }

  @override
  Future<void> classifyLight(
    String homeId,
    String lightId,
    LightClassification classification, {
    required bool inferredOccupancyEligible,
    required int expectedConfigRevision,
  }) async {
    await _request(
      "PATCH",
      "/api/v2/homes/${Uri.encodeComponent(homeId)}"
          "/lights/${Uri.encodeComponent(lightId)}/classification",
      homeId: homeId,
      mutation: true,
      body: <String, Object?>{
        "classification": lightClassificationWire(classification),
        "inferred_occupancy_eligible": inferredOccupancyEligible,
        "expected_config_revision": expectedConfigRevision,
      },
    );
  }

  @override
  Future<void> reconcileOccupancy(
    String homeId,
    String sectionId,
    int count,
  ) {
    if (count < 0) {
      throw const LumenApiException("Occupancy cannot be negative.");
    }
    return _request(
      "POST",
      "/api/v2/homes/${Uri.encodeComponent(homeId)}"
          "/occupancy/${Uri.encodeComponent(sectionId)}/reconcile",
      homeId: homeId,
      mutation: true,
      body: <String, Object?>{"count": count},
    ).then<void>((_) {});
  }

  @override
  Stream<HomeRuntimeSnapshot> watchHomeRuntime(
    String homeId, {
    required int afterSequence,
  }) async* {
    final streamState = ProtobufRuntimeStreamState(
      homeId: homeId,
      afterSequence: afterSequence,
    );
    while (true) {
      final token = await credentials.read(_accessTokenKey);
      if (token == null || token.isEmpty) {
        throw const LumenApiException("Sign in is required.", statusCode: 401);
      }
      final scheme = endpoint.scheme == "https" ? "wss" : "ws";
      final uri = endpoint.replace(
        scheme: scheme,
        path: "/api/v2/homes/${Uri.encodeComponent(homeId)}/events",
        queryParameters: <String, String>{
          "after_sequence": streamState.sequence.toString(),
        },
        fragment: null,
      );
      WebSocket? socket;
      Timer? reconnectTimer;
      try {
        socket = await WebSocket.connect(
          uri.toString(),
          protocols: const <String>[lumenLiveProtobufSubprotocol],
          headers: <String, Object>{
            "authorization": "Bearer $token",
            "x-lumen-api-version": "2",
            "x-lumen-home-id": homeId,
          },
        );
        if (socket.protocol != lumenLiveProtobufSubprotocol) {
          throw const LumenApiException(
            "The server did not negotiate the protocol-v2 runtime stream.",
          );
        }
        reconnectTimer = Timer(
          const Duration(minutes: 11, seconds: 45),
          () => socket?.close(1000, "scheduled reconnect"),
        );
        await for (final message in socket) {
          final frame = streamState.accept(message);
          if (frame.requiresResync) {
            final snapshot = await getHomeRuntime(homeId);
            streamState.replaceWith(snapshot);
            yield snapshot;
            continue;
          }
          final snapshot = frame.snapshot;
          if (snapshot != null) {
            yield snapshot;
          }
        }
        if (socket.closeCode == 4401 || socket.closeCode == 4403) {
          final recovered = await _recoverLiveAuthentication(homeId, token);
          if (recovered != null) {
            streamState.replaceWith(recovered);
            yield recovered;
            continue;
          }
          throw LumenApiException(
            socket.closeCode == 4403
                ? "Live access to this property was revoked."
                : "The live session expired. Sign in again.",
            statusCode: socket.closeCode == 4403 ? 403 : 401,
          );
        }
      } on WebSocketException {
        final recovered = await _recoverLiveAuthentication(homeId, token);
        if (recovered != null) {
          streamState.replaceWith(recovered);
          yield recovered;
          continue;
        }
        await Future<void>.delayed(const Duration(seconds: 2));
      } on HttpException {
        final recovered = await _recoverLiveAuthentication(homeId, token);
        if (recovered != null) {
          streamState.replaceWith(recovered);
          yield recovered;
          continue;
        }
        await Future<void>.delayed(const Duration(seconds: 2));
      } on SocketException {
        await Future<void>.delayed(const Duration(seconds: 2));
      } finally {
        reconnectTimer?.cancel();
        await socket?.close();
      }
    }
  }

  Future<HomeRuntimeSnapshot?> _recoverLiveAuthentication(
    String homeId,
    String failedAccessToken,
  ) async {
    try {
      final snapshot = await getHomeRuntime(homeId);
      final currentAccessToken = await credentials.read(_accessTokenKey);
      return currentAccessToken != null &&
              currentAccessToken.isNotEmpty &&
              currentAccessToken != failedAccessToken
          ? snapshot
          : null;
    } on LumenApiException catch (error) {
      if (error.statusCode == 401 || error.statusCode == 403) rethrow;
      return null;
    } on SocketException {
      return null;
    } on HttpException {
      return null;
    }
  }

  Future<void> _storeTokens(JsonMap response) async {
    final access = response["access_token"];
    final refresh = response["refresh_token"];
    if (access is! String || access.isEmpty) {
      throw const LumenApiException(
        "The server did not return an access token.",
      );
    }
    await credentials.write(_accessTokenKey, access);
    if (refresh is String && refresh.isNotEmpty) {
      await credentials.write(_refreshTokenKey, refresh);
    }
  }

  Future<JsonMap> _request(
    String method,
    String path, {
    JsonMap? body,
    String? homeId,
    bool authenticated = true,
    bool mutation = false,
    bool retryAfterRefresh = true,
  }) async {
    final request = await _http.openUrl(method, _uri(path));
    request.headers.contentType = ContentType.json;
    request.headers.set("accept", "application/json");
    request.headers.set("x-lumen-api-version", "2");
    if (homeId != null) request.headers.set("x-lumen-home-id", homeId);
    if (mutation) {
      request.headers.set("idempotency-key", _idempotencyKey());
    }
    if (authenticated) {
      final token = await credentials.read(_accessTokenKey);
      if (token == null || token.isEmpty) {
        throw const LumenApiException("Sign in is required.", statusCode: 401);
      }
      request.headers.set("authorization", "Bearer $token");
    }
    if (body != null) request.write(jsonEncode(body));
    final response = await request.close();
    final responseBody = await utf8.decoder.bind(response).join();
    if (response.statusCode == 401 &&
        authenticated &&
        retryAfterRefresh &&
        await _refresh()) {
      return _request(
        method,
        path,
        body: body,
        homeId: homeId,
        authenticated: authenticated,
        mutation: mutation,
        retryAfterRefresh: false,
      );
    }
    JsonMap decoded = <String, Object?>{};
    if (responseBody.isNotEmpty) {
      try {
        decoded = decodeObject(responseBody);
      } on FormatException {
        if (response.statusCode >= 200 && response.statusCode < 300) {
          throw const LumenApiException(
            "The server returned an invalid response.",
          );
        }
      }
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      final serverMessage = decoded["message"] ?? decoded["error"];
      throw LumenApiException(
        serverMessage is String && serverMessage.isNotEmpty
            ? serverMessage
            : "Request failed (${response.statusCode}).",
        statusCode: response.statusCode,
      );
    }
    return decoded;
  }

  Future<bool> _refresh() {
    final inFlight = _refreshInFlight;
    if (inFlight != null) return inFlight;
    final refresh = _performRefresh();
    _refreshInFlight = refresh;
    return refresh.whenComplete(() {
      if (identical(_refreshInFlight, refresh)) _refreshInFlight = null;
    });
  }

  Future<bool> _performRefresh() async {
    final refresh = await credentials.read(_refreshTokenKey);
    if (refresh == null || refresh.isEmpty) return false;
    try {
      final response = await _request(
        "POST",
        "/api/v2/auth/refresh",
        body: <String, Object?>{"refresh_token": refresh},
        authenticated: false,
      );
      await _storeTokens(response);
      return true;
    } on LumenApiException catch (error) {
      if (error.statusCode == 401 || error.statusCode == 403) {
        await credentials.delete(_accessTokenKey);
        await credentials.delete(_refreshTokenKey);
      }
      return false;
    } on SocketException {
      return false;
    } on HttpException {
      return false;
    }
  }

  Uri _uri(String path) => endpoint.replace(
        path: path,
        query: null,
        fragment: null,
      );

  String _idempotencyKey() {
    final bytes = List<int>.generate(16, (_) => _random.nextInt(256));
    return bytes.map((byte) => byte.toRadixString(16).padLeft(2, "0")).join();
  }
}

String homeLifecycleWire(HomeLifecycle lifecycle) => switch (lifecycle) {
      HomeLifecycle.draft => "draft",
      HomeLifecycle.shadow => "shadow",
      HomeLifecycle.active => "active",
      HomeLifecycle.degraded => "degraded",
    };
