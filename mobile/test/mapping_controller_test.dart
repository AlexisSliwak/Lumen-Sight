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
  Future<MappingController> queuedMapping(_RecoverTransport transport) async {
    final root = await Directory.systemTemp.createTemp("mapping-retry-");
    addTearDown(() => root.delete(recursive: true));
    final mapping = MappingController(
        platform: _PermissionAwareCapturePlatform(root.path),
        cipher: const _IdentityCipher(),
        transport: transport);
    addTearDown(mapping.dispose);
    await mapping.initialize();
    await mapping.prepareHome("one");
    transport.resume.complete();
    return mapping;
  }

  Future<void> queue(CaptureSpool spool, String id) async {
    await spool.startPass("one", captureId: id);
    await spool.appendFrame(
        captureId: id,
        sequence: 0,
        frameId: "frame-$id",
        payload: Uint8List.fromList([42]),
        metadata: const {});
    await spool.finishPass(id);
  }

  test("a lost finish reply retries only finish and keeps later passes moving",
      () async {
    final transport = _RecoverTransport()..loseFirstReply = true;
    final mapping = await queuedMapping(transport);
    final spool = mapping.spool!;
    await queue(spool, "first");
    await mapping.sync();
    expect(mapping.syncError, isNotNull);
    expect(spool.passes.single.pendingFrames, 0);
    await queue(spool, "second");
    await mapping.sync();
    expect(mapping.syncError, isNull);
    expect(transport.started, ["first", "second"]);
    expect(transport.finished, ["first", "first", "second"]);
    expect(transport.sent, ["frame-first", "frame-second"]);
    expect(spool.passes, isEmpty);
  });

  test("rejecting one pass leaves its frames encrypted and sends the next",
      () async {
    final transport = _RecoverTransport()..reject = "first";
    final mapping = await queuedMapping(transport);
    final spool = mapping.spool!;
    await queue(spool, "first");
    await queue(spool, "second");
    await mapping.sync();
    expect(transport.finished, ["second"]);
    expect(spool.passes.single.captureId, "first");
    expect(spool.passes.single.pendingFrames, 1);
    expect(mapping.syncError, contains("rejected"));
    expect(mapping.canRetry, isTrue);
  });

  test("a revoked pairing stops all uploads and keeps queued frames", () async {
    final transport = _RecoverTransport()..revoked = true;
    final mapping = await queuedMapping(transport);
    final spool = mapping.spool!;
    await queue(spool, "first");
    await queue(spool, "second");
    await mapping.sync();
    expect(transport.started, ["first"]);
    expect(transport.finished, isEmpty);
    expect(spool.pendingFrameCount, 2);
    expect(mapping.syncError, contains("revoked"));
  });

  test(
      "cold storage review needs no camera or pairing and only removes the confirmed copy",
      () async {
    final root = await Directory.systemTemp.createTemp("mapping-saved-");
    addTearDown(() => root.delete(recursive: true));
    final folder = Directory("${root.path}/capture-spool");
    final spool =
        await CaptureSpool.open(root: folder, cipher: const _IdentityCipher());
    await queue(spool, "finished");
    await spool.startPass("two", captureId: "interrupted");
    final platform = _PermissionAwareCapturePlatform(root.path);
    final transport = _RecoverTransport();
    final mapping = MappingController(
        platform: platform,
        cipher: const _IdentityCipher(),
        transport: transport);
    addTearDown(mapping.dispose);
    await Future.wait([mapping.loadSavedPasses(), mapping.loadSavedPasses()]);
    expect(mapping.savedPasses, hasLength(2));
    final pass = mapping.savedPasses.first;
    await mapping.discardLocalPass(pass);
    await expectLater(
        mapping.discardLocalPass(pass), throwsA(isA<CaptureSpoolException>()));
    expect(platform.capabilityRequests, 0);
    expect(platform.permissionGranted, isFalse);
    expect(transport.started, isEmpty);
    expect(transport.cancelled, isEmpty);
    final reopened =
        await CaptureSpool.open(root: folder, cipher: const _IdentityCipher());
    expect(reopened.passes.single.captureId, "interrupted");
    expect(reopened.pendingByteCount, 0);
    expect(
        await folder.list().where((f) => f.path.endsWith(".sealed")).length, 0);
    await mapping.start("one");
    expect(mapping.capturing, isTrue);
    await expectLater(mapping.discardLocalPass(mapping.savedPasses.single),
        throwsA(isA<CaptureSpoolException>()));
    await mapping.cancel();
  });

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
  bool revoked = false;
  bool loseFirstReply = false;
  String? reject;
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
    if (revoked) throw const CapturePairingException("Pairing revoked.");
    if (pass.captureId == reject || finished.contains(pass.captureId)) {
      throw const CaptureSpoolException("Pass rejected.");
    }
  }

  @override
  Future<void> finishPass(CapturePass pass) async {
    finished.add(pass.captureId);
    if (loseFirstReply && finished.length == 1) {
      throw const SocketException("reply lost");
    }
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
