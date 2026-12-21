import "dart:async";
import "dart:io";
import "package:light_engine_capture/src/capture_spool.dart";
import "package:light_engine_capture/src/capture_transport.dart";
import "dart:typed_data";

import "package:flutter_test/flutter_test.dart";
import "package:light_engine_capture/src/capture_platform.dart";
import "package:light_engine_capture/src/mapping_controller.dart";
import "package:light_engine_capture/src/models.dart";
import "package:light_engine_capture/src/payload_cipher.dart";

void main() {
  test(
      "recover interrupted passes only for this property, pause and replay with original frame IDs",
      () async {
    final root = await Directory.systemTemp.createTemp("mapping-recovery-");
    addTearDown(() => root.delete(recursive: true));
    final spool = await CaptureSpool.open(
        root: Directory("${root.path}/capture-spool"),
        cipher: const _IdentityCipher());
    for (final home in ["one", "two"]) {
      await spool.startPass(home, captureId: "draft-$home");
      await Future.wait([
        for (var i = 0; i < 3; i++)
          spool.appendFrame(
              captureId: "draft-$home",
              sequence: i,
              frameId: "$home-$i",
              payload: Uint8List.fromList([i]),
              metadata: const {}),
      ]);
    }
    final transport = _RecoverTransport();
    final mapping = MappingController(
        platform: _PermissionAwareCapturePlatform(root.path),
        cipher: const _IdentityCipher(),
        transport: transport);
    addTearDown(mapping.dispose);
    await mapping.prepareHome("one");
    await mapping.initialize();
    await Future<void>.delayed(Duration.zero);
    expect(mapping.interrupted.single.captureId, "draft-one");
    expect(mapping.pendingFrames, 3);
    expect(transport.started, isEmpty);
    final upload = mapping.recover(mapping.interrupted.single, discard: false);
    await transport.sending.future;
    mapping.pauseUploads();
    transport.resume.complete();
    await upload;
    expect(mapping.paused, isTrue);
    expect(mapping.pendingFrames, 3);
    expect(transport.finished, isEmpty);
    await mapping.resumeUploads();
    expect(mapping.syncError, isNull);
    expect(transport.sent, ["one-0", "one-0", "one-1", "one-2"]);
    expect(transport.finished, ["draft-one"]);
    expect(mapping.pendingFrames, 0);
    await mapping.prepareHome("two");
    expect(mapping.interrupted.single.nextSequence, 3);
    await mapping.recover(mapping.interrupted.single, discard: true);
    expect(transport.cancelled, ["draft-two"]);
    expect(transport.started.toSet(), {"draft-one"});
    expect(mapping.spool!.passes, isEmpty);
  });

  test("a property change stops capture and preserves the incomplete journal",
      () async {
    final root = await Directory.systemTemp.createTemp("mapping-home-");
    addTearDown(() => root.delete(recursive: true));
    final mapping = MappingController(
        platform: _PermissionAwareCapturePlatform(root.path),
        cipher: const _IdentityCipher());
    addTearDown(mapping.dispose);
    await mapping.start("one");
    final id = mapping.activePass!.captureId;
    await mapping.leaveHome();
    expect(mapping.capturing, isFalse);
    expect(mapping.interrupted, isEmpty);
    await mapping.prepareHome("one");
    expect(mapping.interrupted.single.captureId, id);
  });

  test("refreshes depth capabilities after camera permission", () async {
    final root = await Directory.systemTemp.createTemp(
      "lumensight-mapping-controller-",
    );
    final platform = _PermissionAwareCapturePlatform(root.path);
    final controller = MappingController(
      platform: platform,
      cipher: const _IdentityCipher(),
    );
    try {
      await controller.initialize();
      expect(controller.capabilities?.depthMode, CaptureDepthMode.estimated);

      await controller.start("home-1");

      expect(platform.capabilityRequests, 2);
      expect(controller.capabilities?.poseTrackingAvailable, isTrue);
      expect(controller.capabilities?.depthMode, CaptureDepthMode.metric);
      expect(platform.started, isTrue);
      await controller.cancel();
    } finally {
      controller.dispose();
      await root.delete(recursive: true);
    }
  });
}

class _PermissionAwareCapturePlatform implements CapturePlatform {
  _PermissionAwareCapturePlatform(this.storagePath);

  final String storagePath;
  bool permissionGranted = false;
  bool started = false;
  int capabilityRequests = 0;

  @override
  Future<CaptureCapabilities> capabilities() async {
    capabilityRequests += 1;
    return CaptureCapabilities(
      cameraAvailable: true,
      poseTrackingAvailable: permissionGranted,
      depthMode: permissionGranted
          ? CaptureDepthMode.metric
          : CaptureDepthMode.estimated,
      platform: "android",
    );
  }

  @override
  Future<bool> requestCameraPermission() async {
    permissionGranted = true;
    return true;
  }

  @override
  Future<String> durableStoragePath() async => storagePath;

  @override
  Stream<NativeCaptureEvent> get events =>
      const Stream<NativeCaptureEvent>.empty();

  @override
  Future<void> startPass({
    required String homeId,
    required String captureId,
    required int firstSequence,
  }) async {
    started = true;
  }

  @override
  Future<void> stopPass() async {}

  @override
  Future<void> cancelPass() async {}
}

class _IdentityCipher implements PayloadCipher {
  const _IdentityCipher();

  @override
  String get version => "test-identity-v1";

  @override
  Future<Uint8List> encrypt(
    Uint8List plaintext,
    Uint8List associatedData,
  ) async =>
      Uint8List.fromList(plaintext);

  @override
  Future<Uint8List> decrypt(
    Uint8List ciphertext,
    Uint8List associatedData,
  ) async =>
      Uint8List.fromList(ciphertext);
}

class _RecoverTransport implements CaptureTransport {
  final started = <String>[];
  final sent = <String>[];
  final finished = <String>[];
  final cancelled = <String>[];
  final sending = Completer<void>();
  final resume = Completer<void>();
  @override
  Future<String?> configurationIssue(String homeId) async => null;
  @override
  Future<void> beginPass(CapturePass pass) async {
    started.add(pass.captureId);
  }

  @override
  Future<void> finishPass(CapturePass pass) async {
    finished.add(pass.captureId);
  }

  @override
  Future<void> cancelPass(String homeId, String captureId) async {
    cancelled.add(captureId);
  }

  @override
  Future<CaptureFrameAck> uploadFrame(
      PendingCaptureFrame frame, List<Uint8List> chunks) async {
    sent.add(frame.frameId);
    if (!sending.isCompleted) sending.complete();
    await resume.future;
    return CaptureFrameAck(
        captureId: frame.captureId,
        frameId: frame.frameId,
        sequence: frame.sequence,
        chunkHashes: frame.chunkHashes);
  }
}
