import "dart:async";

import "package:flutter/foundation.dart";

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
  String? _totpChallengeId;
  StreamSubscription<HomeRuntimeSnapshot>? _runtimeSubscription;
  bool _disposed = false;

  bool get canConfigure =>
      selectedHome?.role == HouseholdRole.owner ||
      selectedHome?.role == HouseholdRole.manager;
  bool get isOwner => selectedHome?.role == HouseholdRole.owner;

  Future<void> initialize() async {
    state = AppSessionState.loading;
    _notify();
    try {
      final restored = await _api.restoreSession();
      if (!restored) {
        state = AppSessionState.signedOut;
        return;
      }
      await _loadHomes();
      state = AppSessionState.ready;
    } catch (exception) {
      error = exception.toString();
      state = AppSessionState.signedOut;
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
        await _loadHomes();
        state = AppSessionState.ready;
      }
    });
  }

  Future<void> verifyTotp(String code) async {
    final challengeId = _totpChallengeId;
    if (challengeId == null) return;
    await _guard(() async {
      await _api.verifyTotp(challengeId, code.trim());
      _totpChallengeId = null;
      await _loadHomes();
      state = AppSessionState.ready;
    });
  }

  Future<void> logout() async {
    await _runtimeSubscription?.cancel();
    _runtimeSubscription = null;
    try {
      await _api.logout();
    } finally {
      await _credentials.delete("lumen_selected_home_id");
      homes = const <HomeSummary>[];
      selectedHome = null;
      runtime = null;
      state = AppSessionState.signedOut;
      error = null;
      _notify();
    }
  }

  Future<void> refreshHomes() => _guard(_loadHomes);

  Future<void> selectHome(HomeSummary home) async {
    selectedHome = home;
    runtime = null;
    await _credentials.write("lumen_selected_home_id", home.id);
    _notify();
    await refreshRuntime();
  }

  Future<void> clearSelection() async {
    await _runtimeSubscription?.cancel();
    _runtimeSubscription = null;
    selectedHome = null;
    runtime = null;
    await _credentials.delete("lumen_selected_home_id");
    _notify();
  }

  Future<void> refreshRuntime() async {
    final home = selectedHome;
    if (home == null) return;
    await _guard(() async {
      _applyRuntime(await _api.getHomeRuntime(home.id));
      _subscribeRuntime(home.id, runtime!.eventSequence);
    });
  }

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
    await _guard(() async {
      await _api.setHomeLifecycle(
        home.id,
        lifecycle,
        expectedConfigRevision: currentRuntime.configRevision,
      );
      await _loadHomes();
    });
  }

  Future<void> setCameraCloudInference(
    CameraStatus camera,
    bool enabled,
  ) async {
    final home = selectedHome;
    final currentRuntime = runtime;
    if (home == null || currentRuntime == null || !isOwner) return;
    await _guard(() async {
      await _api.setCameraCloudInference(
        home.id,
        camera.id,
        enabled,
        expectedConfigRevision: currentRuntime.configRevision,
      );
      _applyRuntime(await _api.getHomeRuntime(home.id));
    });
  }

  Future<void> setLightMode(
    LightRuntimeState light,
    AutomationMode mode,
  ) async {
    final home = selectedHome;
    if (home == null || !canConfigure) return;
    await _guard(() async {
      await _api.setLightMode(home.id, light.id, mode);
      _applyRuntime(await _api.getHomeRuntime(home.id));
    });
  }

  Future<void> classifyLight(
    LightRuntimeState light,
    LightClassification classification, {
    required bool inferredOccupancyEligible,
  }) async {
    final home = selectedHome;
    final currentRuntime = runtime;
    if (home == null || currentRuntime == null || !canConfigure) return;
    await _guard(() async {
      await _api.classifyLight(
        home.id,
        light.id,
        classification,
        inferredOccupancyEligible: inferredOccupancyEligible,
        expectedConfigRevision: currentRuntime.configRevision,
      );
      _applyRuntime(await _api.getHomeRuntime(home.id));
    });
  }

  Future<void> reconcileOccupancy(
    SectionOccupancy section,
    int count,
  ) async {
    final home = selectedHome;
    if (home == null || !canConfigure) return;
    await _guard(() async {
      await _api.reconcileOccupancy(home.id, section.sectionId, count);
      _applyRuntime(await _api.getHomeRuntime(home.id));
    });
  }

  Future<void> _loadHomes() async {
    homes = await _api.listHomes();
    final savedId = await _credentials.read("lumen_selected_home_id");
    if (savedId == null || homes.every((home) => home.id != savedId)) {
      selectedHome = null;
      runtime = null;
      return;
    }
    selectedHome = homes.firstWhere((home) => home.id == savedId);
    _applyRuntime(await _api.getHomeRuntime(savedId));
    _subscribeRuntime(savedId, runtime!.eventSequence);
  }

  void _subscribeRuntime(String homeId, int afterSequence) {
    unawaited(_runtimeSubscription?.cancel());
    _runtimeSubscription =
        _api.watchHomeRuntime(homeId, afterSequence: afterSequence).listen(
      (snapshot) {
        if (selectedHome?.id != homeId) return;
        _applyRuntime(snapshot);
        error = null;
        _notify();
      },
      onError: (Object exception) {
        if (selectedHome?.id != homeId) return;
        error = "Live updates paused: $exception";
        _notify();
      },
    );
  }

  void _applyRuntime(HomeRuntimeSnapshot snapshot) {
    runtime = snapshot;
    final home = selectedHome;
    if (home == null || home.id != snapshot.homeId) return;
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
      error = exception.toString();
    } finally {
      busy = false;
      _notify();
    }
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
    unawaited(_runtimeSubscription?.cancel());
    super.dispose();
  }
}
