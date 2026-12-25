import "dart:async";
import "dart:convert";
import "dart:io";
import "dart:math";

import "account.dart";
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
    void Function(bool live)? onConnection,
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

String userMessage(Object exception) {
  if (exception is LumenApiException) return exception.message;
  if (exception is SecureStoreUnavailable) {
    return "Unlock this phone and try again. Protected storage is unavailable.";
  }
  if (exception is FormatException) {
    return "The response was incomplete. Refresh and try again.";
  }
  return "Can’t reach LumenSight. Check your connection and try again.";
}

class HttpLumenApiClient implements LumenApiClient, AccountClient {
  HttpLumenApiClient({
    required this.endpoint,
    required this.credentials,
    HttpClient? httpClient,
  }) : _http = httpClient ??
            (HttpClient()..connectionTimeout = const Duration(seconds: 10));

  final Uri endpoint;
  final SecureCredentialStore credentials;
  final HttpClient _http;
  final Random _random = Random.secure();
  Future<bool>? _refreshInFlight;
  int _session = 0;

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
      body: <String, Object?>{
        "email": email,
        "password": password,
        "client": "mobile"
      },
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
        "client": "mobile",
        "code": code,
      },
      authenticated: false,
    );
    await _storeTokens(response);
  }

  Future<void> _clearSession() async {
    _session++;
    final refresh = _refreshInFlight;
    if (refresh != null) {
      try {
        await refresh;
      } on Object {/* Sign out even when offline. */}
    }
    await Future.wait([
      credentials.delete(_accessTokenKey),
      credentials.delete(_refreshTokenKey)
    ]);
  }

  @override
  Future<void> logout() async {
    try {
      await _request("POST", "/api/v2/auth/logout");
    } finally {
      await _clearSession();
    }
  }

  @override
  Future<Account> account() async =>
      Account.parse(await _request("GET", "/api/v2/auth/account"));

  @override
  Future<JsonMap> activity(String? before) =>
      _request("GET", "/api/v2/auth/export",
          query: before == null ? null : {"before": before});

  @override
  Future<void> revoke(String id) async {
    final result = await _request("POST", "/api/v2/auth/sessions/revoke",
        body: {"session_id": id}, mutation: true);
    if (result["revoked"] != true) throw const FormatException();
  }

  @override
  Future<void> deleteAccount(
      Account current, String password, String code) async {
    if (current.blocked) {
      throw const LumenApiException("Review household ownership first.");
    }
    final result = await _request("POST", "/api/v2/auth/account/delete",
        body: {
          "review": current.review,
          "email": current.email,
          "password": password,
          "code": code
        },
        mutation: true);
    if (result["deleted"] != true) throw const FormatException();
    await _clearSession();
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
    void Function(bool live)? onConnection,
  }) {
    // Cancelling an async generator can hang until the next frame. Close a
    // quiet socket immediately when switching homes or signing out.
    final output = StreamController<HomeRuntimeSnapshot>();
    final state = ProtobufRuntimeStreamState(
        homeId: homeId, afterSequence: afterSequence);
    final session = _session;
    final stopped = Completer<void>();
    WebSocket? active;
    bool getActive() => !stopped.isCompleted && session == _session;
    void status(bool connected) {
      if (getActive()) onConnection?.call(connected);
    }

    Future<void> run() async {
      try {
        while (getActive()) {
          final token = await credentials.read(_accessTokenKey);
          if (token == null || token.isEmpty) {
            throw const LumenApiException(
                "Sign in again to resume live updates.",
                statusCode: 401);
          }
          final uri = endpoint.replace(
            scheme: endpoint.scheme == "https" ? "wss" : "ws",
            path: "/api/v2/homes/${Uri.encodeComponent(homeId)}/events",
            queryParameters: {"after_sequence": state.sequence.toString()},
            fragment: null,
          );
          Timer? reconnect;
          try {
            final socket = await WebSocket.connect(uri.toString(),
                protocols: const [lumenLiveProtobufSubprotocol],
                headers: {
                  "authorization": "Bearer $token",
                  "x-lumen-api-version": "2",
                  "x-lumen-home-id": homeId
                },
                customClient: _http);
            active = socket;
            if (!getActive()) return;
            if (socket.protocol != lumenLiveProtobufSubprotocol) {
              throw const LumenApiException(
                  "Live readings are unavailable. Refresh this property or update the server.");
            }
            socket.pingInterval = const Duration(seconds: 30);
            reconnect = Timer(const Duration(minutes: 11, seconds: 45),
                () => socket.close(1000, "scheduled reconnect"));
            status(true);
            await for (final message in socket) {
              if (!getActive()) return;
              final frame = state.accept(message);
              if (frame.requiresResync) {
                final snapshot = await getHomeRuntime(homeId);
                state.replaceWith(snapshot);
                if (getActive()) output.add(snapshot);
              } else if (frame.snapshot case final snapshot?) {
                output.add(snapshot);
              }
            }
            if (socket.closeCode == 4401 || socket.closeCode == 4403) {
              throw const WebSocketException("Recheck session");
            }
          } on IOException catch (error) {
            status(false);
            if (!getActive()) return;
            if (error is WebSocketException || error is HttpException) {
              final recovered = await _recoverLiveAuthentication(homeId, token);
              if (getActive() && recovered != null) {
                state.replaceWith(recovered);
                output.add(recovered);
                continue;
              }
            }
          } on TimeoutException {
            status(false);
          } finally {
            reconnect?.cancel();
            unawaited(active?.close());
            active = null;
          }
          if (!getActive()) return;
          status(false);
          await Future.any([
            stopped.future,
            Future<void>.delayed(const Duration(seconds: 2))
          ]);
        }
      } on Object catch (exception) {
        if (getActive()) output.addError(exception);
      } finally {
        await output.close();
      }
    }

    output.onListen = () => unawaited(run());
    output.onCancel = () {
      if (!stopped.isCompleted) stopped.complete();
      unawaited(active?.close());
    };
    return output.stream;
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
    Map<String, String>? query,
    String? idempotencyKey,
    bool authenticated = true,
    bool mutation = false,
    bool retryAfterRefresh = true,
  }) async {
    final session = _session;
    const timeout = Duration(seconds: 15);
    String? token;
    if (authenticated) {
      token = await credentials.read(_accessTokenKey);
      if ((token == null || token.isEmpty) &&
          retryAfterRefresh &&
          await _refresh()) {
        token = await credentials.read(_accessTokenKey);
      }
      if (token == null || token.isEmpty || session != _session) {
        throw const LumenApiException("Your session has ended. Sign in again.",
            statusCode: 401);
      }
    }
    final request = await _http
        .openUrl(method,
            endpoint.replace(path: path, queryParameters: query, fragment: ""))
        .timeout(timeout);
    request.followRedirects = false;
    request.headers.contentType = ContentType.json;
    request.headers.set("accept", "application/json");
    request.headers.set("x-lumen-api-version", "2");
    if (homeId != null) request.headers.set("x-lumen-home-id", homeId);
    if (mutation) {
      idempotencyKey ??= _idempotencyKey();
      request.headers.set("idempotency-key", idempotencyKey);
    }
    if (token != null) request.headers.set("authorization", "Bearer $token");
    if (body != null) request.write(jsonEncode(body));
    final response = await request.close().timeout(timeout, onTimeout: () {
      request.abort();
      throw TimeoutException("No response");
    });
    final responseBody =
        await utf8.decoder.bind(response.timeout(timeout)).join();
    if (session != _session) {
      throw const LumenApiException(
          "The session changed. Refresh and try again.");
    }
    if (response.statusCode == 401 &&
        authenticated &&
        retryAfterRefresh &&
        (await credentials.read(_accessTokenKey) != token ||
            await _refresh())) {
      return _request(
        method,
        path,
        body: body,
        homeId: homeId,
        query: query,
        idempotencyKey: idempotencyKey,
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
      final error = decoded["error"];
      final serverMessage =
          error is JsonMap ? error["message"] : decoded["message"] ?? error;
      throw LumenApiException(
        serverMessage is String &&
                serverMessage.isNotEmpty &&
                serverMessage.length <= 360
            ? serverMessage
            : "LumenSight could not complete this request. Refresh and try again (${response.statusCode}).",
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
    final session = _session;
    final refresh = await credentials.read(_refreshTokenKey);
    if (refresh == null || refresh.isEmpty) return false;
    try {
      final response = await _request(
        "POST",
        "/api/v2/auth/refresh",
        body: <String, Object?>{"refresh_token": refresh},
        authenticated: false,
      );
      if (session != _session) return false;
      await _storeTokens(response);
      return true;
    } on LumenApiException catch (error) {
      if (error.statusCode == 401 || error.statusCode == 403) {
        await credentials.delete(_accessTokenKey);
        await credentials.delete(_refreshTokenKey);
      }
      if (error.statusCode != 401 && error.statusCode != 403) rethrow;
      return false;
    }
  }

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
