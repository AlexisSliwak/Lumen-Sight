import "dart:async";
import "dart:io";

import "package:flutter/foundation.dart";

import "capture_platform.dart";
import "capture_spool.dart";
import "capture_transport.dart";
import "edge_pairing.dart";
import "models.dart";
import "payload_cipher.dart";

class MappingController extends ChangeNotifier {
  MappingController({
    required CapturePlatform platform,
    required PayloadCipher cipher,
    CaptureTransport? transport,
    LocalEdgePairingClient? edgePairing,
  })  : _platform = platform,
        _cipher = cipher,
        _transport = transport,
        _edgePairing = edgePairing;

  final CapturePlatform _platform;
  final PayloadCipher _cipher;
  final CaptureTransport? _transport;
  final LocalEdgePairingClient? _edgePairing;

  CaptureCapabilities? capabilities;
  CaptureSpool? spool;
  CapturePass? activePass;
  String? statusDetail;
  String? syncError;
  String? edgePairingIssue;
  String? pairedEdgeFingerprint;
  bool pairing = false;
  bool initializing = false;
  bool syncing = false;
  bool _disposed = false;
  StreamSubscription<NativeCaptureEvent>? _subscription;
  Future<void> _eventChain = Future<void>.value();

  int get pendingFrames => spool?.pendingFrameCount ?? 0;
  int get capturedFrames => activePass?.nextSequence ?? 0;
  bool get capturing => activePass != null;
  bool get canPairEdge => _edgePairing != null && _transport != null;

  Future<void> prepareHome(String homeId) async {
    edgePairingIssue = await _transport?.configurationIssue(homeId);
    _notify();
  }

  Future<LocalEdgePairingResult> pairEdge({
    required String homeId,
    required String endpoint,
    required String pairingCode,
  }) async {
    final pairingClient = _edgePairing;
    if (pairingClient == null || _transport == null) {
      throw const LocalEdgePairingException(
        "Local edge pairing is unavailable in this build.",
      );
    }
    if (pairing) {
      throw const LocalEdgePairingException(
        "A local edge pairing request is already in progress.",
      );
    }
    pairing = true;
    _notify();
    try {
      final result = await pairingClient.pair(
        homeId: homeId,
        endpoint: endpoint,
        pairingCode: pairingCode,
      );
      await prepareHome(homeId);
      if (edgePairingIssue != null) {
        throw LocalEdgePairingException(edgePairingIssue!);
      }
      pairedEdgeFingerprint = result.edgeFingerprint;
      return result;
    } finally {
      pairing = false;
      _notify();
    }
  }

  Future<void> initialize() async {
    if (initializing || spool != null) return;
    initializing = true;
    statusDetail = null;
    _notify();
    try {
      capabilities = await _platform.capabilities();
      final root = Directory(await _platform.durableStoragePath());
      spool = await CaptureSpool.open(
        root: Directory("${root.path}${Platform.pathSeparator}capture-spool"),
        cipher: _cipher,
      );
      _subscription ??= _platform.events.listen(
        (event) {
          _eventChain = _eventChain.then((_) => _handleEvent(event)).catchError(
            (Object error) {
              statusDetail = error.toString();
              _notify();
            },
          );
        },
        onError: (Object error) {
          statusDetail = error.toString();
          _notify();
        },
      );
      unawaited(sync());
    } catch (error) {
      statusDetail = error.toString();
    } finally {
      initializing = false;
      _notify();
    }
  }

  Future<void> start(String homeId) async {
    if (spool == null) await initialize();
    if (activePass != null) {
      throw const CapturePlatformException(
        "A mapping pass is already active.",
      );
    }
    await prepareHome(homeId);
    if (edgePairingIssue != null) {
      throw CapturePlatformException(edgePairingIssue!);
    }
    final available = capabilities;
    if (available == null || !available.canCapture) {
      throw CapturePlatformException(
        available?.reason ?? "This device cannot provide real camera frames.",
      );
    }
    if (!await _platform.requestCameraPermission()) {
      throw const CapturePlatformException(
        "Camera permission is required for a mapping pass.",
      );
    }
    final pass = await spool!.startPass(homeId);
    try {
      await _platform.startPass(
        homeId: homeId,
        captureId: pass.captureId,
        firstSequence: pass.nextSequence,
      );
    } catch (_) {
      await spool!.cancelPass(pass.captureId);
      rethrow;
    }
    activePass = pass;
    try {
      // ARCore verifies its install, device profile, and Depth API only while
      // starting a pass. Refresh the card after native startup without making
      // a capability-display failure cancel an already-running camera.
      capabilities = await _platform.capabilities();
    } catch (_) {
      // Retain the last honest capability result; capture itself is active.
    }
    statusDetail = "Capturing real device frames";
    _notify();
    unawaited(sync());
  }

  Future<void> finish() async {
    final pass = activePass;
    if (pass == null) return;
    await _platform.stopPass();
    await _eventChain;
    await spool!.finishPass(pass.captureId);
    activePass = null;
    statusDetail = "Pass saved; pending frames remain encrypted until accepted";
    _notify();
    await sync();
  }

  Future<void> cancel() async {
    final pass = activePass;
    if (pass == null) return;
    await _platform.cancelPass();
    await _eventChain;
    if (_transport != null) {
      try {
        await _transport.cancelPass(pass.homeId, pass.captureId);
      } catch (_) {
        // Cancellation is still authoritative locally; no image is retained.
      }
    }
    await spool!.cancelPass(pass.captureId);
    activePass = null;
    statusDetail = "Mapping pass cancelled and local frames deleted";
    _notify();
  }

  Future<void> sync() async {
    if (syncing || spool == null || _transport == null) return;
    syncing = true;
    syncError = null;
    _notify();
    try {
      for (final pass in List<CapturePass>.from(spool!.passes)) {
        await _transport.beginPass(pass);
        while (true) {
          final frames = spool!.pending(
            homeId: pass.homeId,
            captureId: pass.captureId,
            maximumFrames: 1,
          );
          if (frames.isEmpty) break;
          final frame = frames.single;
          final chunks = await spool!.readChunks(frame);
          final ack = await _transport.uploadFrame(frame, chunks);
          if (!await spool!.acknowledge(ack)) {
            throw const CaptureSpoolException(
              "The edge acknowledgement did not exactly match the frame.",
            );
          }
          _notify();
        }
        final current = spool!.passes
            .where((value) => value.captureId == pass.captureId)
            .firstOrNull;
        if (current != null && current.state != CapturePassState.active) {
          await _transport.finishPass(current);
          await spool!.completePass(current.captureId);
        }
      }
    } catch (error) {
      syncError = error.toString();
    } finally {
      syncing = false;
      _notify();
    }
  }

  Future<void> _handleEvent(NativeCaptureEvent event) async {
    if (event is NativeCaptureStatus) {
      statusDetail = event.detail ?? event.state;
      _notify();
      return;
    }
    final frame = event as NativeCaptureFrame;
    final pass = activePass;
    if (pass == null || frame.captureId != pass.captureId) return;
    final payload = _packFrame(frame.rgbBytes, frame.depthBytes);
    await spool!.appendFrame(
      captureId: pass.captureId,
      frameId: frame.frameId,
      sequence: frame.sequence,
      payload: payload,
      metadata: <String, Object?>{
        ...frame.metadata,
        "schema": 2,
        "timestamp_ns": frame.monotonicTimestampNanoseconds,
        "rgb_bytes": frame.rgbBytes.length,
        "depth_bytes": frame.depthBytes?.length ?? 0,
        "payload_format": "lumen.capture-frame.v2",
      },
    );
    activePass = spool!.passes.firstWhere(
      (value) => value.captureId == pass.captureId,
    );
    _notify();
    unawaited(sync());
  }

  Uint8List _packFrame(Uint8List rgb, Uint8List? depth) {
    final depthLength = depth?.length ?? 0;
    final output = Uint8List(8 + rgb.length + depthLength);
    ByteData.sublistView(output)
      ..setUint32(0, rgb.length)
      ..setUint32(4, depthLength);
    output.setRange(8, 8 + rgb.length, rgb);
    if (depth != null) {
      output.setRange(8 + rgb.length, output.length, depth);
    }
    return output;
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    unawaited(_subscription?.cancel());
    super.dispose();
  }
}

extension<T> on Iterable<T> {
  T? get firstOrNull {
    final iterator = this.iterator;
    return iterator.moveNext() ? iterator.current : null;
  }
}
