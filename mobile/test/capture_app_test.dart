import "dart:async";
import "dart:typed_data";

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:light_engine_capture/src/api_client.dart";
import "package:light_engine_capture/src/app.dart";
import "package:light_engine_capture/src/capture_platform.dart";
import "package:light_engine_capture/src/capture_spool.dart";
import "package:light_engine_capture/src/capture_transport.dart";
import "package:light_engine_capture/src/edge_pairing.dart";
import "package:light_engine_capture/src/models.dart";
import "package:light_engine_capture/src/payload_cipher.dart";
import "package:light_engine_capture/src/secure_store.dart";

void main() {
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
    await tester.enterText(find.byKey(const Key("totp-code")), "123456");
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
}

Future<void> _pumpAsync(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 100));
  await tester.pump();
}

Widget _testApp({
  required _FakeApi api,
  MemorySecureCredentialStore? credentials,
  CaptureTransport? captureTransport,
  LocalEdgePairingClient? edgePairing,
}) {
  final store = credentials ?? MemorySecureCredentialStore();
  return LumenApp(
    api: api,
    credentials: store,
    capturePlatform: _FakeCapturePlatform(),
    captureTransport: captureTransport,
    edgePairing: edgePairing,
    payloadCipher: _TestCipher(),
  );
}

class _FakeApi implements LumenApiClient {
  _FakeApi({required this.authenticated, this.requireTotp = false});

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

  static const home = HomeSummary(
    id: "home-1",
    name: "Cedar House",
    lifecycle: HomeLifecycle.shadow,
    role: HouseholdRole.owner,
    edgeOnline: true,
  );

  HomeRuntimeSnapshot get snapshot => HomeRuntimeSnapshot(
        homeId: "home-1",
        lifecycle: currentLifecycle,
        worldRevision: 4,
        configRevision: 7,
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
        sections: const [
          SectionOccupancy(
            sectionId: "section-1",
            name: "Backyard",
            count: 1,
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
  Future<List<HomeSummary>> listHomes() async => const [home];

  @override
  Future<HomeRuntimeSnapshot> getHomeRuntime(String homeId) async => snapshot;

  @override
  Stream<HomeRuntimeSnapshot> watchHomeRuntime(
    String homeId, {
    required int afterSequence,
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
  ) async {}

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
