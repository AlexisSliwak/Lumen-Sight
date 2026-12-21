import "dart:async";

import "package:flutter/foundation.dart";

import "account.dart";
import "api_client.dart";
import "models.dart";
import "secure_store.dart";

enum AppSessionState { loading, signedOut, totpRequired, ready }

class AppController extends ChangeNotifier {
  AppController({
    required LumenApiClient api,
    required SecureCredentialStore credentials,
  })  : _api = api,
        _credentials = credentials;

  final LumenApiClient _api;
  final SecureCredentialStore _credentials;

  AppSessionState state = AppSessionState.loading;
  List<HomeSummary> homes = const <HomeSummary>[];
  HomeSummary? selectedHome;
  HomeRuntimeSnapshot? runtime;
  String? error;
  bool busy = false;
  bool offline = false;
  bool needsRefresh = false;
  int _subscriptionId = 0;

  AccountClient? get accountClient =>
      _api is AccountClient ? _api as AccountClient : null;
  bool get writable => !offline && !needsRefresh;
  String? _totpChallengeId;
  StreamSubscription<HomeRuntimeSnapshot>? _runtimeSubscription;
  bool _disposed = false;

  bool get canConfigure =>
      writable &&
      (selectedHome?.role == HouseholdRole.owner ||
          selectedHome?.role == HouseholdRole.manager);
  bool get isOwner => writable && selectedHome?.role == HouseholdRole.owner;

  Future<void> initialize() async {
    state = AppSessionState.loading;
    _notify();
    try {
      final restored = await _api.restoreSession();
      if (!restored) {
        state = AppSessionState.signedOut;
        return;
      }
      state = AppSessionState.ready;
      await _loadHomes();
    } catch (exception) {
      if (state == AppSessionState.loading) state = AppSessionState.signedOut;
      await _failure(exception);
    } finally {
      _notify();
    }
  }

  Future<void> login(String email, String password) async {
    await _guard(() async {
      final step = await _api.login(email.trim(), password);
      if (step.requiresTotp) {
        _totpChallengeId = step.challengeId;
        state = AppSessionState.totpRequired;
      } else {
        state = AppSessionState.ready;
        await _loadHomes();
      }
    });
  }

  Future<void> verifyTotp(String code) async {
    final challengeId = _totpChallengeId;
    if (challengeId == null) return;
    await _guard(() async {
      await _api.verifyTotp(challengeId, code.trim());
      _totpChallengeId = null;
      state = AppSessionState.ready;
      await _loadHomes();
    });
  }

  void restartLogin() {
    if (busy || state != AppSessionState.totpRequired) return;
    _totpChallengeId = null;
    error = null;
    state = AppSessionState.signedOut;
    _notify();
  }

  void _stopStream() {
    _subscriptionId++;
    unawaited(_runtimeSubscription?.cancel());
    _runtimeSubscription = null;
  }

  Future<void> sessionEnded([String? reason]) async {
    _stopStream();
    homes = const [];
    selectedHome = null;
    runtime = null;
    state = AppSessionState.signedOut;
    _totpChallengeId = null;
    offline = false;
    needsRefresh = false;
    error = reason;
    try {
      await _credentials.delete("lumen_selected_home_id");
    } on Object {
      error =
          "Unlock your phone and check protected storage before signing in again.";
    }
    _notify();
  }

  Future<void> logout() async {
    if (busy) return;
    busy = true;
    _stopStream();
    _notify();
    String? reason;
    try {
      await _api.logout();
    } on Object {
      reason =
          "Couldn’t confirm sign-out. Check active sessions on another device and sign this phone out.";
    } finally {
      busy = false;
      await sessionEnded(reason);
    }
  }

  Future<void> refreshHomes() => _guard(_loadHomes);

  Future<void> selectHome(HomeSummary home) => _guard(() async {
        await _credentials.write("lumen_selected_home_id", home.id);
        _stopStream();
        selectedHome = home;
        runtime = null;
        _notify();
        await _loadRuntime(home.id);
      });

  Future<void> clearSelection() => _guard(() async {
        await _credentials.delete("lumen_selected_home_id");
        _stopStream();
        selectedHome = null;
        runtime = null;
        needsRefresh = false;
      });

  Future<void> refreshRuntime() async {
    final home = selectedHome;
    if (home == null) return;
    await _guard(() => _loadRuntime(home.id));
  }

  Future<void> _loadRuntime(String id) async {
    final snapshot = await _api.getHomeRuntime(id);
    if (_disposed || selectedHome?.id != id) return;
    if (snapshot.homeId != id) throw const FormatException();
    _applyRuntime(snapshot);
    offline = false;
    needsRefresh = false;
    _subscribeRuntime(id, runtime!.eventSequence);
  }

  // A lost reply is not proof that a write failed. Read back the property
  // before enabling another command, without ever replaying a physical action.
  Future<void> _change(String id, Future<void> Function() send,
          bool Function(HomeRuntimeSnapshot) matches) =>
      _guard(() async {
        if (!writable || selectedHome?.id != id) return;
        Object? failure;
        try {
          await send();
        } on LumenApiException catch (exception) {
          if (exception.statusCode == 401 || exception.statusCode == 403) {
            rethrow;
          }
          failure = exception;
        } on Object catch (exception) {
          failure = exception;
        }
        if (selectedHome?.id != id || _disposed) return;
        needsRefresh = true;
        try {
          final snapshot = await _api.getHomeRuntime(id);
          if (_disposed || selectedHome?.id != id) return;
          if (snapshot.homeId != id) throw const FormatException();
          _applyRuntime(snapshot);
          needsRefresh = false;
          if (failure != null && !matches(runtime!)) {
            error =
                "The latest reading doesn’t show this change. Review it before trying again. ${userMessage(failure)}";
          }
        } on LumenApiException catch (exception) {
          if (exception.statusCode == 401 || exception.statusCode == 403) {
            rethrow;
          }
          error =
              "The change may have been applied. Refresh to check before trying again.";
        } on Object {
          error =
              "The change may have been applied. Refresh to check before trying again.";
        }
      });

  Future<void> setHomeLifecycle(HomeLifecycle lifecycle) async {
    final home = selectedHome;
    final currentRuntime = runtime;
    if (home == null ||
        currentRuntime == null ||
        !isOwner ||
        (lifecycle != HomeLifecycle.active &&
            lifecycle != HomeLifecycle.shadow)) {
      return;
    }
    await _change(
        home.id,
        () => _api.setHomeLifecycle(home.id, lifecycle,
            expectedConfigRevision: currentRuntime.configRevision),
        (snapshot) => snapshot.lifecycle == lifecycle);
  }

  Future<void> setCameraCloudInference(
    CameraStatus camera,
    bool enabled,
  ) async {
    final home = selectedHome;
    final currentRuntime = runtime;
    if (home == null || currentRuntime == null || !isOwner) return;
    await _change(
        home.id,
        () => _api.setCameraCloudInference(home.id, camera.id, enabled,
            expectedConfigRevision: currentRuntime.configRevision),
        (snapshot) => snapshot.cameras.any(
            (c) => c.id == camera.id && c.cloudFallbackEnabled == enabled));
  }

  Future<void> setLightMode(
    LightRuntimeState light,
    AutomationMode mode,
  ) async {
    final home = selectedHome;
    if (home == null || !canConfigure) return;
    await _change(
        home.id,
        () => _api.setLightMode(home.id, light.id, mode),
        (snapshot) =>
            snapshot.lights.any((l) => l.id == light.id && l.mode == mode));
  }

  Future<void> classifyLight(
    LightRuntimeState light,
    LightClassification classification, {
    required bool inferredOccupancyEligible,
  }) async {
    final home = selectedHome;
    final currentRuntime = runtime;
    if (home == null || currentRuntime == null || !canConfigure) return;
    await _change(
        home.id,
        () => _api.classifyLight(home.id, light.id, classification,
            inferredOccupancyEligible: inferredOccupancyEligible,
            expectedConfigRevision: currentRuntime.configRevision),
        (snapshot) => snapshot.lights.any((l) =>
            l.id == light.id &&
            l.classification == classification &&
            l.inferredOccupancyEligible == inferredOccupancyEligible));
  }

  Future<void> reconcileOccupancy(
    SectionOccupancy section,
    int count,
  ) async {
    final home = selectedHome;
    if (home == null || !canConfigure) return;
    await _change(
        home.id,
        () => _api.reconcileOccupancy(home.id, section.sectionId, count),
        (snapshot) => snapshot.sections
            .any((s) => s.sectionId == section.sectionId && s.count == count));
  }

  Future<void> _loadHomes() async {
    final fetched = await _api.listHomes();
    if (_disposed || state != AppSessionState.ready) return;
    homes = fetched;
    offline = false;
    needsRefresh = false;
    final savedId = await _credentials.read("lumen_selected_home_id");
    if (_disposed || state != AppSessionState.ready) return;
    if (savedId == null || homes.every((home) => home.id != savedId)) {
      _stopStream();
      selectedHome = null;
      runtime = null;
      return;
    }
    if (selectedHome?.id != savedId) {
      _stopStream();
      runtime = null;
    }
    selectedHome = homes.firstWhere((home) => home.id == savedId);
    await _loadRuntime(savedId);
  }

  void _subscribeRuntime(String homeId, int afterSequence) {
    _stopStream();
    final generation = _subscriptionId;
    bool current() =>
        !_disposed &&
        selectedHome?.id == homeId &&
        generation == _subscriptionId;
    _runtimeSubscription = _api.watchHomeRuntime(homeId,
        afterSequence: afterSequence, onConnection: (connected) {
      if (!current() || offline == !connected) return;
      offline = !connected;
      _notify();
    }).listen((snapshot) {
      if (!current() || snapshot.homeId != homeId) return;
      offline = false;
      _applyRuntime(snapshot);
      _notify();
    }, onError: (Object exception) async {
      if (!current()) return;
      offline = true;
      await _failure(exception);
      _notify();
    }, onDone: () {
      if (!current()) return;
      offline = true;
      _notify();
    });
  }

  void _applyRuntime(HomeRuntimeSnapshot snapshot) {
    final home = selectedHome;
    if (home == null ||
        home.id != snapshot.homeId ||
        (runtime != null && snapshot.eventSequence < runtime!.eventSequence)) {
      return;
    }
    runtime = snapshot;
    final updated = HomeSummary(
      id: home.id,
      name: home.name,
      lifecycle: snapshot.lifecycle,
      role: home.role,
      edgeOnline: snapshot.edge.online,
    );
    selectedHome = updated;
    homes = homes
        .map((candidate) => candidate.id == updated.id ? updated : candidate)
        .toList(growable: false);
  }

  Future<void> _guard(Future<void> Function() operation) async {
    if (busy) return;
    busy = true;
    error = null;
    _notify();
    try {
      await operation();
    } catch (exception) {
      await _failure(exception);
    } finally {
      busy = false;
      _notify();
    }
  }

  Future<void> _failure(Object exception) async {
    if (_disposed) return;
    if (state == AppSessionState.ready) {
      if (exception is LumenApiException && exception.statusCode == 401) {
        await sessionEnded("This session ended. Sign in again.");
        return;
      }
      if (exception is LumenApiException &&
          exception.statusCode == 403 &&
          selectedHome != null) {
        // Access may have changed. Discard the old role and require a fresh property list.
        _stopStream();
        homes = const [];
        selectedHome = null;
        runtime = null;
        error =
            "Check access to this property. Refresh the list to see your current role.";
        return;
      }
      if (exception is! SecureStoreUnavailable) offline = true;
    }
    error = userMessage(exception);
  }

  void clearError() {
    error = null;
    _notify();
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _stopStream();
    super.dispose();
  }
}
