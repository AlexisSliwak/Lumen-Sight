import "dart:io";
import "dart:typed_data";

import "package:flutter_test/flutter_test.dart";
import "package:light_engine_capture/src/capture_platform.dart";
import "package:light_engine_capture/src/mapping_controller.dart";
import "package:light_engine_capture/src/models.dart";
import "package:light_engine_capture/src/payload_cipher.dart";

void main() {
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
