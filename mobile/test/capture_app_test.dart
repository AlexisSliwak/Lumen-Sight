import "dart:async";
import "dart:typed_data";
import "dart:io";

import "package:flutter_test/flutter_test.dart";
import "package:light_engine_capture/src/api_client.dart";
import "package:light_engine_capture/src/account.dart";
import "package:light_engine_capture/src/app_controller.dart";
import "package:light_engine_capture/src/app.dart";
import "package:light_engine_capture/src/app_settings.dart";
import "package:light_engine_capture/src/mobile_releases.dart";
import "package:light_engine_capture/src/capture_platform.dart";
import "package:light_engine_capture/src/capture_spool.dart";
import "package:light_engine_capture/src/capture_transport.dart";
import "package:light_engine_capture/src/edge_pairing.dart";
import "package:light_engine_capture/src/models.dart";
import "package:light_engine_capture/src/mapping_controller.dart";
import "package:light_engine_capture/src/payload_cipher.dart";
import "package:light_engine_capture/src/secure_store.dart";
import "package:material_ui/material_ui.dart";

part "phone_flows.dart";

void main() {
  _phoneFlows();
  testWidgets("uses password and TOTP boundaries before listing homes",
      (tester) async {
    final api = _FakeApi(authenticated: false, requireTotp: true);

    await tester.pumpWidget(
      _testApp(api: api),
    );
    await _pumpAsync(tester);
    expect(find.text("SIGN IN"), findsOneWidget);

    await tester.enterText(find.byKey(const Key("email")), "owner@example.com");
    await tester.enterText(find.byKey(const Key("password")), "correct horse");
    await tester.tap(find.byKey(const Key("sign-in")));
    await _pumpAsync(tester);

    expect(find.text("Two-factor verification"), findsOneWidget);
    final verify = find.byKey(const Key("verify-totp"));
    expect(tester.widget<FilledButton>(verify).onPressed, isNull);
    await tester.enterText(find.byKey(const Key("totp-code")), "123456");
    await tester.pump();
    expect(tester.widget<FilledButton>(verify).onPressed, isNotNull);
    await tester.tap(find.byKey(const Key("verify-totp")));
    await _pumpAsync(tester);

    expect(find.text("Your properties"), findsOneWidget);
    expect(find.text("Cedar House"), findsOneWidget);
    expect(api.totpCode, "123456");
  });

  testWidgets("shows actual and desired light state without conflating them",
      (tester) async {
    final api = _FakeApi(authenticated: true);
    final credentials = MemorySecureCredentialStore(
      <String, String>{"lumen_selected_home_id": "home-1"},
    );

    await tester.pumpWidget(
      _testApp(
        api: api,
        credentials: credentials,
      ),
    );
    await _pumpAsync(tester);
    await tester.tap(find.text("Lights"));
    await _pumpAsync(tester);

    expect(find.text("Kitchen pendants"), findsOneWidget);
    expect(find.text("Actual: OFF"), findsOneWidget);
    expect(find.text("Desired: ON"), findsOneWidget);
    expect(find.textContaining("Outside"), findsOneWidget);

    await tester.tap(find.byKey(const Key("light-actions-light-1")));
    await tester.pumpAndSettle();
    await tester.tap(find.text("Classify as outside"));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key("save-outside-classification")));
    await _pumpAsync(tester);
    expect(api.classificationExpectedRevision, 7);
  });

  testWidgets("exposes camera, occupancy, and honest mapping status",
      (tester) async {
    final api = _FakeApi(authenticated: true);
    final credentials = MemorySecureCredentialStore(
      <String, String>{"lumen_selected_home_id": "home-1"},
    );

    await tester.pumpWidget(
      _testApp(
        api: api,
        credentials: credentials,
      ),
    );
    await _pumpAsync(tester);

    await tester.tap(find.text("Cameras"));
    await _pumpAsync(tester);
    expect(find.text("Back patio"), findsOneWidget);
    expect(find.textContaining("Degraded"), findsOneWidget);
    expect(find.byIcon(Icons.cloud), findsOneWidget);
    await tester.tap(find.byKey(const Key("cloud-inference-camera-1")));
    await _pumpAsync(tester);
    expect(api.cloudInferenceEnabled, isFalse);
    expect(api.cloudInferenceExpectedRevision, 7);
    await tester.tap(find.byKey(const Key("cloud-inference-camera-1")));
    await tester.pumpAndSettle();
    expect(find.text("Enable encrypted cloud inference?"), findsOneWidget);
    await tester.tap(find.byKey(const Key("confirm-cloud-inference")));
    await _pumpAsync(tester);
    expect(api.cloudInferenceEnabled, isTrue);
    expect(api.cloudInferenceExpectedRevision, 7);

    await tester.tap(find.text("People"));
    await _pumpAsync(tester);
    expect(find.text("Backyard"), findsOneWidget);
    expect(find.textContaining("requires reconciliation"), findsOneWidget);

    await tester.tap(find.text("Map"));
    await _pumpAsync(tester);
    expect(find.text("Mapping unavailable"), findsOneWidget);
    expect(find.textContaining("No depth-capable camera"), findsOneWidget);
    expect(
      tester
          .widget<FilledButton>(find.byKey(const Key("start-mapping")))
          .onPressed,
      isNull,
    );
    expect(find.text("OVERLAP"), findsNothing);
  });

  testWidgets("Owner can activate automation and immediately return to shadow",
      (tester) async {
    final api = _FakeApi(authenticated: true);
    final credentials = MemorySecureCredentialStore(
      <String, String>{"lumen_selected_home_id": "home-1"},
    );

    await tester.pumpWidget(
      _testApp(api: api, credentials: credentials),
    );
    await _pumpAsync(tester);

    await tester.tap(find.byKey(const Key("activate-home")));
    await tester.pumpAndSettle();
    expect(find.text("Enable physical automation?"), findsOneWidget);
    await tester.tap(find.byKey(const Key("confirm-activate-home")));
    await _pumpAsync(tester);
    expect(api.requestedLifecycle, HomeLifecycle.active);
    expect(api.lifecycleExpectedRevision, 7);

    await tester.tap(find.byKey(const Key("rollback-shadow")));
    await _pumpAsync(tester);
    expect(api.requestedLifecycle, HomeLifecycle.shadow);
    expect(api.lifecycleExpectedRevision, 7);
  });

  testWidgets("pairs a selected home with its local edge", (tester) async {
    final api = _FakeApi(authenticated: true);
    final credentials = MemorySecureCredentialStore(
      <String, String>{"lumen_selected_home_id": "home-1"},
    );
    final transport = _FakeCaptureTransport();
    final pairing = _FakeEdgePairing(transport);

    await tester.pumpWidget(
      _testApp(
        api: api,
        credentials: credentials,
        captureTransport: transport,
        edgePairing: pairing,
      ),
    );
    await _pumpAsync(tester);
    await tester.tap(find.text("Map"));
    await _pumpAsync(tester);

    expect(find.text("Local edge pairing required"), findsOneWidget);
    await tester.tap(find.byKey(const Key("pair-edge")));
    await tester.pump();
    await tester.enterText(
      find.byKey(const Key("edge-endpoint")),
      "https://edge.example:7341",
    );
    await tester.enterText(
      find.byKey(const Key("edge-pairing-code")),
      "AB23-CD45",
    );
    await tester.tap(find.byKey(const Key("claim-edge")));
    await _pumpAsync(tester);

    expect(pairing.homeId, "home-1");
    expect(pairing.endpoint, "https://edge.example:7341");
    expect(pairing.code, "AB23-CD45");
    expect(find.textContaining("Paired edge fingerprint"), findsOneWidget);
    expect(find.text("Local edge pairing required"), findsNothing);
  });
  testWidgets("home warnings open the related device or section",
      (tester) async {
    final api = _FakeApi(authenticated: true);
    await _openHome(tester, api);
    expect(find.text("Needs attention"), findsOneWidget);
    for (final (name, expected) in [
      ("Kitchen pendants", "State mismatch"),
      ("Back patio", "Camera health"),
      ("Backyard", "Count requires reconciliation"),
    ]) {
      final issue = find.text(name);
      await tester.ensureVisible(issue);
      await tester.pumpAndSettle();
      await tester.tap(issue);
      await tester.pumpAndSettle();
      expect(find.text(expected), findsOneWidget);
      await tester.tap(find.text("Home"));
      await tester.pumpAndSettle();
    }
  });

  testWidgets("a viewer sees mode and readings without mutation controls",
      (tester) async {
    final api = _FakeApi(authenticated: true, role: HouseholdRole.viewer);
    await _openHome(tester, api);
    expect(find.text("Shadow mode"), findsOneWidget);
    expect(find.byKey(const Key("activate-home")), findsNothing);
    for (final (page, key) in [
      ("Lights", "light-actions-light-1"),
      ("Cameras", "cloud-inference-camera-1"),
      ("People", "reconcile-section-1"),
      ("Map", "start-mapping"),
    ]) {
      await tester.tap(find.text(page));
      await tester.pumpAndSettle();
      expect(find.byKey(Key(key)), findsNothing);
    }
  });

  testWidgets("a newer home revision cancels a pending activation",
      (tester) async {
    final api = _FakeApi(authenticated: true);
    await _openHome(tester, api);
    await tester.tap(find.byKey(const Key("activate-home")));
    await tester.pumpAndSettle();
    api.configRevision++;
    api.runtimeEvents.add(api.snapshot);
    await _pumpAsync(tester);
    await tester.tap(find.byKey(const Key("confirm-activate-home")));
    await _pumpAsync(tester);
    expect(api.requestedLifecycle, isNull);
    expect(find.textContaining("Property changed"), findsOneWidget);
  });

  testWidgets("occupancy validates and rejects a stale count before writing",
      (tester) async {
    final api = _FakeApi(authenticated: true);
    await _openHome(tester, api);
    await tester.tap(find.descendant(
        of: find.byType(NavigationRail), matching: find.text("People")));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key("reconcile-section-1")));
    await tester.pumpAndSettle();
    final field = find.byKey(const Key("occupancy-count"));
    final save = find.byKey(const Key("save-occupancy"));
    await tester.enterText(field, "-1");
    await tester.tap(save);
    await tester.pumpAndSettle();
    expect(find.textContaining("positive whole number"), findsOneWidget);
    await tester.enterText(field, "0");
    api.people++;
    api.runtimeEvents.add(api.snapshot);
    await _pumpAsync(tester);
    await tester.tap(save);
    await _pumpAsync(tester);
    expect(api.reconciled, isNull);
    expect(find.textContaining("Count changed"), findsOneWidget);
  });

  testWidgets(
      "mapping stays visible and property switching returns to the active pass",
      (tester) async {
    final root = Directory.systemTemp.createTempSync("lumensight-ui-pass-");
    addTearDown(() => root.deleteSync(recursive: true));
    await tester.pumpWidget(_testApp(
      api: _FakeApi(authenticated: true),
      capturePlatform: _ReadyCamera(root.path),
      captureTransport: _FakeCaptureTransport()..paired = true,
      credentials: MemorySecureCredentialStore(
        <String, String>{"lumen_selected_home_id": "home-1"},
      ),
    ));
    await tester.pumpAndSettle();
    final mapping = tester
        .widgetList<ListenableBuilder>(find.byType(ListenableBuilder))
        .map((widget) => widget.listenable)
        .whereType<MappingController>()
        .single;
    await tester.runAsync(() async {
      await mapping.initialize();
      await mapping.start("home-1");
    });
    await tester.pumpAndSettle();
    expect(find.textContaining("View pass"), findsOneWidget);
    await tester.tap(find.byTooltip("Switch property"));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key("finish-mapping")), findsOneWidget);
    expect(find.text("Your properties"), findsNothing);
    await tester.tap(find.text("Cancel and delete pass"));
    await tester.pumpAndSettle();
    await tester.tap(find.text("Keep mapping"));
    await tester.pumpAndSettle();
    expect(mapping.capturing, isTrue);
    // The capture controller tests exercise finish and cancellation with real file I/O.
  });

  testWidgets(
      "manager can classify a fixture without enabling inferred occupancy",
      (tester) async {
    await _openHome(
        tester, _FakeApi(authenticated: true, role: HouseholdRole.manager));
    await tester.tap(find.text("Lights"));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key("light-actions-light-1")));
    await tester.pumpAndSettle();
    await tester.tap(find.text("Classify as outside"));
    await tester.pumpAndSettle();
    final toggle = tester.widget<SwitchListTile>(
        find.byKey(const Key("outside-inferred-toggle")));
    expect(toggle.value, isFalse);
    expect(toggle.onChanged, isNull);
  });

  testWidgets("compact phone supports larger text across all five tabs",
      (tester) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(320, 620);
    tester.platformDispatcher.textScaleFactorTestValue = 1.65;
    addTearDown(tester.view.resetDevicePixelRatio);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    await _openHome(tester, _FakeApi(authenticated: true));
    for (final label in ["Lights", "Cameras", "People", "Map", "Home"]) {
      await tester.tap(find.text(label).last);
      await tester.pumpAndSettle();
      expect(find.byType(NavigationBar), findsOneWidget);
    }
  });
}

Future<void> _openHome(WidgetTester tester, _FakeApi api) async {
  await tester.pumpWidget(_testApp(
    api: api,
    credentials: MemorySecureCredentialStore(
      <String, String>{"lumen_selected_home_id": "home-1"},
    ),
  ));
  await tester.pumpAndSettle();
}

Future<void> _pumpAsync(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 100));
  await tester.pump();
}

Widget _testApp({
  required _FakeApi api,
  MemorySecureCredentialStore? credentials,
  CapturePlatform? capturePlatform,
  CaptureTransport? captureTransport,
  LocalEdgePairingClient? edgePairing,
  ReleaseSource? releases,
  PhoneActions? actions,
  bool fresh = false,
}) {
  final store = credentials ?? MemorySecureCredentialStore();
  if (!fresh) {
    unawaited(store.write(AppSettings.storageKey,
        '{"settings":${const Preferences().export()}}'));
  }
  return LumenApp(
    releases: releases,
    actions: actions,
    api: api,
    credentials: store,
    capturePlatform: capturePlatform ?? _FakeCapturePlatform(),
    captureTransport: captureTransport,
    edgePairing: edgePairing,
    payloadCipher: _TestCipher(),
  );
}

class _FakeApi implements LumenApiClient {
  _FakeApi(
      {required this.authenticated,
      this.requireTotp = false,
      this.role = HouseholdRole.owner});
  final HouseholdRole role;
  int configRevision = 7;
  int people = 1;
  int? reconciled;

  bool authenticated;
  final bool requireTotp;
  String? totpCode;
  int? classificationExpectedRevision;
  int? lifecycleExpectedRevision;
  int? cloudInferenceExpectedRevision;
  HomeLifecycle currentLifecycle = HomeLifecycle.shadow;
  HomeLifecycle? requestedLifecycle;
  bool cloudInferenceEnabled = true;
  final StreamController<HomeRuntimeSnapshot> runtimeEvents =
      StreamController<HomeRuntimeSnapshot>.broadcast();

  HomeSummary get home => HomeSummary(
        id: "home-1",
        name: "Cedar House",
        lifecycle: HomeLifecycle.shadow,
        role: role,
        edgeOnline: true,
      );

  HomeRuntimeSnapshot get snapshot => HomeRuntimeSnapshot(
        homeId: "home-1",
        lifecycle: currentLifecycle,
        worldRevision: 4,
        configRevision: configRevision,
        eventSequence: 12,
        edge: const EdgeStatus(
          edgeId: "edge-1",
          online: true,
          state: "active",
        ),
        cameras: [
          CameraStatus(
            id: "camera-1",
            name: "Back patio",
            state: CameraConnectionState.degraded,
            calibrated: true,
            cloudFallbackEnabled: cloudInferenceEnabled,
            cloudFallbackActive: cloudInferenceEnabled,
            detail: "Local stream unavailable",
          ),
        ],
        lights: const [
          LightRuntimeState(
            id: "light-1",
            displayName: "Kitchen pendants",
            reported: ReportedLightState.off,
            desiredOn: true,
            connected: true,
            mode: AutomationMode.auto,
            classification: LightClassification.outdoorProperty,
            inferredOccupancyEligible: false,
            zoneNames: ["Kitchen"],
            lastReason: "blind_occupancy",
          ),
        ],
        sections: [
          SectionOccupancy(
            sectionId: "section-1",
            name: "Backyard",
            count: people,
            uncertain: true,
            outdoor: true,
            inferredOccupancyEnabled: false,
          ),
        ],
      );

  @override
  Future<bool> restoreSession() async => authenticated;

  @override
  Future<AuthStep> login(String email, String password) async {
    if (requireTotp) return const AuthStep.totpRequired("challenge-1");
    authenticated = true;
    return const AuthStep.authenticated();
  }

  @override
  Future<void> verifyTotp(String challengeId, String code) async {
    totpCode = code;
    authenticated = true;
  }

  @override
  Future<void> logout() async => authenticated = false;

  @override
  Future<List<HomeSummary>> listHomes() async => [home];

  @override
  Future<HomeRuntimeSnapshot> getHomeRuntime(String homeId) async => snapshot;

  @override
  Stream<HomeRuntimeSnapshot> watchHomeRuntime(
    String homeId, {
    required int afterSequence,
    void Function(bool live)? onConnection,
  }) =>
      runtimeEvents.stream;

  @override
  Future<void> classifyLight(
    String homeId,
    String lightId,
    LightClassification classification, {
    required bool inferredOccupancyEligible,
    required int expectedConfigRevision,
  }) async {
    classificationExpectedRevision = expectedConfigRevision;
  }

  @override
  Future<void> reconcileOccupancy(
    String homeId,
    String sectionId,
    int count,
  ) async {
    reconciled = count;
  }

  @override
  Future<void> setHomeLifecycle(
    String homeId,
    HomeLifecycle lifecycle, {
    required int expectedConfigRevision,
  }) async {
    requestedLifecycle = lifecycle;
    currentLifecycle = lifecycle;
    lifecycleExpectedRevision = expectedConfigRevision;
  }

  @override
  Future<void> setCameraCloudInference(
    String homeId,
    String cameraId,
    bool enabled, {
    required int expectedConfigRevision,
  }) async {
    cloudInferenceEnabled = enabled;
    cloudInferenceExpectedRevision = expectedConfigRevision;
  }

  @override
  Future<void> setLightMode(
    String homeId,
    String lightId,
    AutomationMode mode,
  ) async {}
}

class _ReadyCamera extends _FakeCapturePlatform {
  _ReadyCamera(this.path);
  final String path;

  @override
  Future<String> durableStoragePath() async => path;

  @override
  Future<bool> requestCameraPermission() async => true;

  @override
  Future<CaptureCapabilities> capabilities() async => const CaptureCapabilities(
        cameraAvailable: true,
        poseTrackingAvailable: true,
        depthMode: CaptureDepthMode.metric,
        platform: "test",
      );
}

class _FakeCapturePlatform implements CapturePlatform {
  @override
  Future<CaptureCapabilities> capabilities() async => const CaptureCapabilities(
        cameraAvailable: false,
        poseTrackingAvailable: false,
        depthMode: CaptureDepthMode.unavailable,
        platform: "test",
        reason: "No depth-capable camera is attached.",
      );

  @override
  Future<String> durableStoragePath() async {
    throw const CapturePlatformException(
      "No durable capture storage is needed without a camera.",
    );
  }

  @override
  Stream<NativeCaptureEvent> get events =>
      const Stream<NativeCaptureEvent>.empty();

  @override
  Future<bool> requestCameraPermission() async => false;

  @override
  Future<void> cancelPass() async {}

  @override
  Future<void> startPass({
    required String homeId,
    required String captureId,
    required int firstSequence,
  }) async {}

  @override
  Future<void> stopPass() async {}
}

class _TestCipher implements PayloadCipher {
  @override
  String get version => "test-only-v1";

  @override
  Future<Uint8List> decrypt(
    Uint8List ciphertext,
    Uint8List associatedData,
  ) async =>
      _apply(ciphertext, associatedData);

  @override
  Future<Uint8List> encrypt(
    Uint8List plaintext,
    Uint8List associatedData,
  ) async =>
      _apply(plaintext, associatedData);

  Uint8List _apply(Uint8List input, Uint8List associatedData) {
    final key = associatedData.fold<int>(0, (sum, value) => sum ^ value);
    return Uint8List.fromList(input.map((value) => value ^ key).toList());
  }
}

class _FakeCaptureTransport implements CaptureTransport {
  bool paired = false;

  @override
  Future<String?> configurationIssue(String homeId) async =>
      paired ? null : "This phone is not paired directly with the local edge.";

  @override
  Future<void> beginPass(CapturePass pass) async {}

  @override
  Future<void> cancelPass(String homeId, String captureId) async {}

  @override
  Future<void> finishPass(CapturePass pass) async {}

  @override
  Future<CaptureFrameAck> uploadFrame(
    PendingCaptureFrame frame,
    List<Uint8List> chunks,
  ) {
    throw UnimplementedError();
  }
}

class _FakeEdgePairing implements LocalEdgePairingClient {
  _FakeEdgePairing(this.transport);
  final _FakeCaptureTransport transport;
  String? homeId;
  String? endpoint;
  String? code;

  @override
  Future<LocalEdgePairingResult> pair({
    required String homeId,
    required String endpoint,
    required String pairingCode,
  }) async {
    this.homeId = homeId;
    this.endpoint = endpoint;
    code = pairingCode;
    transport.paired = true;
    return LocalEdgePairingResult(
      endpoint: Uri.parse(endpoint),
      edgeFingerprint: List<String>.filled(64, "a").join(),
    );
  }
}
