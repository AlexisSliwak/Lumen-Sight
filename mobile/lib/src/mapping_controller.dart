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
  bool starting = false;
  bool stopping = false;
  bool paused = false;
  bool _syncRequested = false;
  String? _home;
  int _generation = 0;
  bool _disposed = false;
  Future<void>? _openingJournal;
  StreamSubscription<NativeCaptureEvent>? _subscription;
  Future<void> _eventChain = Future<void>.value();

  Iterable<CapturePass> get _allPasses =>
      spool?.passes ?? const <CapturePass>[];
  Iterable<CapturePass> get _passes =>
      _allPasses.where((p) => p.homeId == _home);
  Iterable<CapturePass> get savedPasses =>
      _allPasses.where((p) => p.state != CapturePassState.active);
  bool get busy =>
      capturing || starting || stopping || syncing || pairing || initializing;
  Iterable<CapturePass> get interrupted =>
      _passes.where((p) => p.state == CapturePassState.interrupted);
  bool get canRetry => _passes.any((p) =>
      p.state == CapturePassState.finished ||
      (p.state == CapturePassState.active && p.pendingFrames > 0));
  int get pendingFrames =>
      _passes.fold(0, (total, p) => total + p.pendingFrames);
  int get capturedFrames => activePass?.nextSequence ?? 0;
  bool get capturing => activePass != null;
  bool get canPairEdge => _edgePairing != null && _transport != null;

  Future<void> leaveHome() async {
    if (_home == null) return;
    _home = null;
    _generation++;
    _syncRequested = false;
    paused = false;
    syncError = null;
    edgePairingIssue = null;
    pairedEdgeFingerprint = null;
    statusDetail = null;
    final pass = activePass;
    if (pass == null || stopping) return;
    stopping = true;
    try {
      await _platform.stopPass();
      await _eventChain;
      await spool!.interrupt(pass.captureId);
    } on Object {
      // Never delete an unconfirmed pass. Opening the journal again recovers it.
      statusDetail =
          "Capture was interrupted. Reopen Map to check the saved frames.";
    } finally {
      activePass = null;
      stopping = false;
      _notify();
    }
  }

  void checkSelection(HomeSummary? home) {
    if (_home != null &&
        (_home != home?.id || home?.role == HouseholdRole.viewer)) {
      unawaited(leaveHome());
    }
  }

  Future<void> prepareHome(String homeId) async {
    if (_home != homeId) {
      if (_home != null) await leaveHome();
      _home = homeId;
      _generation++;
    }
    final generation = _generation;
    try {
      final issue = await _transport?.configurationIssue(homeId);
      if (generation != _generation || _disposed) return;
      edgePairingIssue = issue;
    } on Object {
      if (generation != _generation) return;
      edgePairingIssue =
          "Unlock your phone and retry to check the local pairing.";
    }
    _notify();
    if (edgePairingIssue == null && canRetry && !paused) unawaited(sync());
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
      final generation = _generation;
      final result = await pairingClient.pair(
        homeId: homeId,
        endpoint: endpoint,
        pairingCode: pairingCode,
      );
      if (generation != _generation || _home != homeId) {
        throw const LocalEdgePairingException(
            "Property changed. Reopen Map to check pairing.");
      }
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

  // Settings and account deletion need the journal without initializing the
  // camera, selecting a property or starting uploads.
  Future<void> loadSavedPasses() async {
    if (spool != null) return;
    await (_openingJournal ??= _openJournal());
  }

  Future<void> _openJournal() async {
    try {
      final root = Directory(await _platform.durableStoragePath());
      spool = await CaptureSpool.open(
        root: Directory("${root.path}${Platform.pathSeparator}capture-spool"),
        cipher: _cipher,
      );
    } finally {
      _openingJournal = null;
    }
  }

  Future<void> discardLocalPass(CapturePass pass) async {
    if (_disposed ||
        busy ||
        !savedPasses.any((current) =>
            current.captureId == pass.captureId &&
            current.homeId == pass.homeId &&
            current.createdAt == pass.createdAt &&
            current.state == pass.state &&
            current.pendingFrames == pass.pendingFrames)) {
      throw const CaptureSpoolException(
          "Review the saved passes and try again.");
    }
    stopping = true;
    _notify();
    try {
      await spool!.cancelPass(pass.captureId);
      if (pass.homeId == _home) {
        if (!canRetry) syncError = null;
        statusDetail = "Saved pass removed from this phone.";
      }
    } finally {
      stopping = false;
      _notify();
    }
  }

  Future<void> initialize() async {
    if (initializing || _subscription != null) return;
    initializing = true;
    statusDetail = null;
    _notify();
    try {
      capabilities = await _platform.capabilities();
      await loadSavedPasses();
      if (_disposed) return;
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
    if (starting || stopping || capturing) return;
    starting = true;
    _notify();
    try {
      await _start(homeId);
    } finally {
      starting = false;
      _notify();
    }
  }

  Future<void> _start(String homeId) async {
    if (_subscription == null) await initialize();
    if (spool == null || _subscription == null) {
      throw const CapturePlatformException(
          "Check device storage and reopen Map before starting.");
    }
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
    final generation = _generation;
    if (!await _platform.requestCameraPermission()) {
      throw const CapturePlatformException(
        "Camera permission is required for a mapping pass.",
      );
    }
    if (generation != _generation || _home != homeId || _disposed) return;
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
    if (generation != _generation || _disposed) {
      await _platform.stopPass();
      await spool!.interrupt(pass.captureId);
      activePass = null;
      return;
    }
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

  Future<void> finish() => _stop(false);
  Future<void> cancel() => _stop(true);

  Future<void> _stop(bool discard) async {
    final pass = activePass;
    if (pass == null || stopping || starting) return;
    stopping = true;
    _notify();
    try {
      if (discard) {
        _generation++;
        await _platform.cancelPass();
      } else {
        await _platform.stopPass();
      }
      await _eventChain;
      if (discard) {
        await _discard(pass);
      } else {
        await spool!.finishPass(pass.captureId);
        statusDetail =
            "Pass saved. Pending frames stay encrypted until accepted.";
      }
      activePass = null;
    } finally {
      stopping = false;
      _notify();
    }
    if (!discard && !paused) await sync();
  }

  Future<void> _discard(CapturePass pass) async {
    await spool!.cancelPass(pass.captureId);
    statusDetail = "Pass cancelled and local frames deleted.";
    try {
      await _transport?.cancelPass(pass.homeId, pass.captureId);
    } on Object {
      statusDetail =
          "Local frames deleted. The edge did not confirm cancellation. Check the pass in the editor.";
    }
  }

  Future<void> recover(CapturePass pass, {required bool discard}) async {
    if (busy || !interrupted.any((p) => p.captureId == pass.captureId)) {
      return;
    }
    stopping = true;
    _notify();
    try {
      // An interrupted AR tracking session cannot reuse its old coordinate
      // origin. Finish its recorded frames before beginning another pass.
      if (discard) {
        await _discard(pass);
      } else {
        await spool!.finishPass(pass.captureId);
        paused = false;
      }
    } finally {
      stopping = false;
      _notify();
    }
    if (!discard) await sync();
  }

  void pauseUploads() {
    paused = true;
    _generation++;
    _syncRequested = false;
    _notify();
  }

  Future<void> resumeUploads() async {
    paused = false;
    await sync();
  }

  Future<void> sync() async {
    if (spool == null ||
        _transport == null ||
        _home == null ||
        stopping ||
        paused ||
        _disposed) {
      return;
    }
    if (syncing) {
      _syncRequested = true;
      return;
    }
    final generation = _generation;
    bool stopped() => _disposed || paused || generation != _generation;
    syncing = true;
    syncError = null;
    _notify();
    try {
      for (final pass in _passes
          .where((p) => p.state != CapturePassState.interrupted)
          .toList()) {
        if (stopped()) return;
        try {
          await _syncPass(pass, stopped);
        } catch (error) {
          if (stopped()) return;
          syncError ??= error is CaptureSpoolException
              ? error.message
              : "Check the local edge connection and retry the upload.";
          // A rejected pass should not block unrelated passes. A broken
          // connection or revoked pairing affects the whole queue.
          if (error is CapturePairingException ||
              error is IOException ||
              error is TimeoutException) {
            break;
          }
        }
      }
    } finally {
      syncing = false;
      final again = _syncRequested && syncError == null && canRetry;
      _syncRequested = false;
      _notify();
      if (again) unawaited(sync());
    }
  }

  Future<void> _syncPass(CapturePass pass, bool Function() stopped) async {
    final journal = spool!;
    final transport = _transport!;
    // A nonempty, drained pass was already started and acknowledged. Its
    // finish reply may have been lost after the edge removed the payload.
    if (pass.pendingFrames > 0 || pass.nextSequence == 0) {
      await transport.beginPass(pass);
    }
    while (!stopped()) {
      final frames = journal.pending(
          homeId: pass.homeId, captureId: pass.captureId, maximumFrames: 1);
      if (frames.isEmpty) break;
      final frame = frames.single;
      final chunks = await journal.readChunks(frame);
      if (stopped()) return;
      final ack = await transport.uploadFrame(frame, chunks);
      if (stopped()) return;
      if (ack.frameId != frame.frameId ||
          ack.captureId != frame.captureId ||
          ack.sequence != frame.sequence ||
          !await journal.acknowledge(ack)) {
        throw const CaptureSpoolException(
            "The edge did not confirm this frame. Check the pairing before retrying.");
      }
      _notify();
    }
    if (stopped()) return;
    final current =
        _passes.where((p) => p.captureId == pass.captureId).firstOrNull;
    if (current != null &&
        current.state == CapturePassState.finished &&
        current.pendingFrames == 0) {
      await transport.finishPass(current);
      if (stopped()) return;
      await journal.completePass(current.captureId);
      if (!stopped()) {
        statusDetail = "Pass uploaded. The edge confirmed every frame.";
      }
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
