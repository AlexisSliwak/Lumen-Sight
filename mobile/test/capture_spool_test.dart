import "dart:io";
import "dart:typed_data";

import "package:flutter_test/flutter_test.dart";
import "package:light_engine_capture/src/capture_spool.dart";
import "package:light_engine_capture/src/payload_cipher.dart";
import "package:light_engine_capture/src/sha256.dart";

void main() {
  test("a frame receipt must explicitly accept the exact integer sequence", () {
    const receipt = {
      "capture_id": "pass",
      "frame_id": "frame",
      "sequence": 0,
      "chunk_hashes": ["hash"],
    };
    for (final invalid in [
      receipt,
      {...receipt, "accepted": true, "sequence": 0.5},
      {...receipt, "accepted": true, "frame_sequence": 1},
    ]) {
      expect(() => CaptureFrameAck.fromJson(invalid),
          throwsA(isA<CaptureSpoolException>()));
    }
    expect(
        CaptureFrameAck.fromJson({...receipt, "accepted": true}).sequence, 0);
  });

  test("SHA-256 matches its standard abc vector", () {
    expect(
      sha256Hex(Uint8List.fromList("abc".codeUnits)),
      "ba7816bf8f01cfea414140de5dae2223"
      "b00361a396177a9cb410ff61f20015ad",
    );
  });

  test("encrypted spool recovers and requires an exact acknowledgement",
      () async {
    final directory = await Directory.systemTemp.createTemp("lumen-spool-");
    addTearDown(() => directory.delete(recursive: true));
    final cipher = _TestCipher();
    var spool = await CaptureSpool.open(
      root: directory,
      cipher: cipher,
      chunkSize: 4,
      maxPendingBytes: 64,
    );
    final pass = await spool.startPass("home-1", captureId: "capture-1");
    final payload = Uint8List.fromList([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    final pending = await spool.appendFrame(
      captureId: pass.captureId,
      frameId: "frame-1",
      sequence: 0,
      payload: payload,
      metadata: const <String, Object?>{"metric_depth": true},
    );
    expect(pending.chunkHashes, hasLength(3));
    expect(spool.pendingFrameCount, 1);
    expect(
      await directory
          .list()
          .where((file) => file.path.endsWith(".sealed"))
          .length,
      3,
    );

    spool = await CaptureSpool.open(
      root: directory,
      cipher: cipher,
      chunkSize: 4,
      maxPendingBytes: 64,
    );
    expect(spool.passes.single.state, CapturePassState.interrupted);
    final recovered = spool.pending(maximumFrames: 1).single;
    final chunks = await spool.readChunks(recovered);
    expect(
      Uint8List.fromList(chunks.expand((chunk) => chunk).toList()),
      payload,
    );

    expect(
      await spool.acknowledge(
        const CaptureFrameAck(
          captureId: "capture-1",
          frameId: "frame-1",
          sequence: 0,
          chunkHashes: ["wrong"],
        ),
      ),
      isFalse,
    );
    final exactAck = CaptureFrameAck(
      captureId: recovered.captureId,
      frameId: recovered.frameId,
      sequence: recovered.sequence,
      chunkHashes: recovered.chunkHashes,
    );
    expect(await spool.acknowledge(exactAck), isTrue);
    expect(await spool.acknowledge(exactAck), isTrue);
    expect(spool.pendingFrameCount, 0);
    await spool.completePass("capture-1");
    expect(spool.passes, isEmpty);
  });

  test("spool enforces sequence and byte backpressure", () async {
    final directory = await Directory.systemTemp.createTemp("lumen-spool-");
    addTearDown(() => directory.delete(recursive: true));
    final spool = await CaptureSpool.open(
      root: directory,
      cipher: _TestCipher(),
      chunkSize: 4,
      maxPendingBytes: 5,
    );
    await spool.startPass("home-1", captureId: "capture-1");
    expect(
      () => spool.appendFrame(
        captureId: "capture-1",
        sequence: 1,
        payload: Uint8List(1),
        metadata: const <String, Object?>{},
      ),
      throwsA(isA<CaptureSpoolException>()),
    );
    expect(
      () => spool.appendFrame(
        captureId: "capture-1",
        sequence: 0,
        payload: Uint8List(6),
        metadata: const <String, Object?>{},
      ),
      throwsA(isA<CaptureBackpressureException>()),
    );
  });
}

class _TestCipher implements PayloadCipher {
  @override
  String get version => "test-v1";

  @override
  Future<Uint8List> decrypt(
    Uint8List ciphertext,
    Uint8List associatedData,
  ) async =>
      _transform(ciphertext, associatedData);

  @override
  Future<Uint8List> encrypt(
    Uint8List plaintext,
    Uint8List associatedData,
  ) async =>
      _transform(plaintext, associatedData);

  Uint8List _transform(Uint8List input, Uint8List aad) {
    final mask = aad.fold<int>(0x5a, (value, byte) => value ^ byte);
    return Uint8List.fromList(input.map((byte) => byte ^ mask).toList());
  }
}
