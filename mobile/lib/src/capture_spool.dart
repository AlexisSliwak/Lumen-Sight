import "dart:convert";
import "dart:io";
import "dart:math";
import "dart:typed_data";

import "models.dart";
import "payload_cipher.dart";
import "sha256.dart";

enum CapturePassState { active, finished, interrupted }

class CaptureSpoolException implements Exception {
  const CaptureSpoolException(this.message);
  final String message;

  @override
  String toString() => message;
}

class CaptureBackpressureException extends CaptureSpoolException {
  const CaptureBackpressureException(super.message);
}

class CapturePass {
  const CapturePass({
    required this.captureId,
    required this.homeId,
    required this.state,
    required this.nextSequence,
    required this.createdAt,
    required this.pendingFrames,
  });

  final String captureId;
  final String homeId;
  final CapturePassState state;
  final int nextSequence;
  final DateTime createdAt;
  final int pendingFrames;
}

class PendingCaptureFrame {
  const PendingCaptureFrame({
    required this.captureId,
    required this.homeId,
    required this.frameId,
    required this.sequence,
    required this.chunkHashes,
    required this.byteCount,
    required this.metadata,
  });

  final String captureId;
  final String homeId;
  final String frameId;
  final int sequence;
  final List<String> chunkHashes;
  final int byteCount;
  final JsonMap metadata;
}

class CaptureFrameAck {
  const CaptureFrameAck({
    required this.captureId,
    required this.frameId,
    required this.sequence,
    required this.chunkHashes,
  });

  factory CaptureFrameAck.fromJson(JsonMap json) {
    final sequence = json["sequence"] ?? json["frame_sequence"];
    if (json["accepted"] != true ||
        sequence is! int ||
        sequence < 0 ||
        (json.containsKey("frame_sequence") &&
            json["frame_sequence"] != sequence)) {
      throw const CaptureSpoolException(
          "The edge did not confirm the exact capture frame.");
    }
    return CaptureFrameAck(
      captureId: json["capture_id"]! as String,
      frameId: json["frame_id"]! as String,
      sequence: sequence,
      chunkHashes:
          ((json["chunk_hashes"] ?? json["chunk_sha256"])! as List<Object?>)
              .cast<String>()
              .toList(growable: false),
    );
  }

  final String captureId;
  final String frameId;
  final int sequence;
  final List<String> chunkHashes;
}

class CaptureSpool {
  CaptureSpool._({
    required Directory root,
    required PayloadCipher cipher,
    required int chunkSize,
    required int maxPendingBytes,
    required Map<String, _PassRecord> records,
  })  : _root = root,
        _cipher = cipher,
        _chunkSize = chunkSize,
        _maxPendingBytes = maxPendingBytes,
        _records = records;

  static const manifestVersion = 2;
  static const defaultChunkSize = 512 * 1024;
  static const defaultMaxPendingBytes = 512 * 1024 * 1024;

  final Directory _root;
  final PayloadCipher _cipher;
  final int _chunkSize;
  final int _maxPendingBytes;
  final Map<String, _PassRecord> _records;
  final Random _random = Random.secure();

  File get _manifest =>
      File("${_root.path}${Platform.pathSeparator}spool.json");

  static Future<CaptureSpool> open({
    required Directory root,
    required PayloadCipher cipher,
    int chunkSize = defaultChunkSize,
    int maxPendingBytes = defaultMaxPendingBytes,
  }) async {
    if (chunkSize <= 0 || maxPendingBytes <= 0) {
      throw const CaptureSpoolException("Spool limits must be positive.");
    }
    await root.create(recursive: true);
    final manifest = File("${root.path}${Platform.pathSeparator}spool.json");
    final backup = File("${manifest.path}.bak");
    if (!await manifest.exists() && await backup.exists()) {
      await backup.rename(manifest.path);
    }
    final records = <String, _PassRecord>{};
    if (await manifest.exists()) {
      final Object? parsed;
      try {
        parsed = jsonDecode(await manifest.readAsString());
      } catch (_) {
        throw const CaptureSpoolException(
          "The capture spool journal is not valid JSON.",
        );
      }
      if (parsed is! JsonMap ||
          parsed["schema"] != manifestVersion ||
          parsed["passes"] is! List<Object?>) {
        throw const CaptureSpoolException(
          "The capture spool journal version is unsupported.",
        );
      }
      for (final passJson in parsed["passes"]! as List<Object?>) {
        if (passJson is! JsonMap) {
          throw const CaptureSpoolException(
              "The journal contains an invalid pass. Keep this device and contact support.");
        }
        final record = _PassRecord.fromJson(passJson);
        if (records.containsKey(record.captureId)) {
          throw const CaptureSpoolException(
              "Duplicate pass in capture journal. Keep this device and contact support.");
        }
        if (record.state == CapturePassState.active) {
          record.state = CapturePassState.interrupted;
        }
        records[record.captureId] = record;
      }
    }
    final spool = CaptureSpool._(
      root: root,
      cipher: cipher,
      chunkSize: chunkSize,
      maxPendingBytes: maxPendingBytes,
      records: records,
    );
    await spool._verifyAndClean();
    await spool._persist();
    return spool;
  }

  List<CapturePass> get passes => _records.values
      .map(
        (record) => CapturePass(
          captureId: record.captureId,
          homeId: record.homeId,
          state: record.state,
          nextSequence: record.nextSequence,
          createdAt: record.createdAt,
          pendingFrames: record.frames.length,
        ),
      )
      .toList(growable: false);

  int get pendingFrameCount =>
      _records.values.fold<int>(0, (total, pass) => total + pass.frames.length);

  int get pendingByteCount => _records.values.fold<int>(
        0,
        (total, pass) =>
            total +
            pass.frames.fold<int>(
              0,
              (frameTotal, frame) => frameTotal + frame.byteCount,
            ),
      );

  // Camera events and edge acknowledgements can overlap. Serialize journal
  // mutations so a crash never restores a half-committed frame or removal.
  Future<void> _tail = Future<void>.value();
  Future<T> _transaction<T>(Future<T> Function() action) {
    final result = _tail.then((_) => action());
    _tail = result.then<void>((_) {}, onError: (Object _) {});
    return result;
  }

  Future<CapturePass> startPass(String homeId, {String? captureId}) =>
      _transaction(() async {
        if (homeId.isEmpty) {
          throw const CaptureSpoolException("A home ID is required.");
        }
        final id = captureId ?? _newId();
        if (_records.containsKey(id)) {
          throw CaptureSpoolException("Capture pass $id already exists.");
        }
        final record = _PassRecord(
          captureId: id,
          homeId: homeId,
          state: CapturePassState.active,
          nextSequence: 0,
          createdAt: DateTime.now().toUtc(),
          frames: <_FrameRecord>[],
          acknowledged: <String>[],
        );
        _records[id] = record;
        try {
          await _persist();
        } catch (_) {
          _records.remove(id);
          rethrow;
        }
        return passes.firstWhere((pass) => pass.captureId == id);
      });

  Future<PendingCaptureFrame> appendFrame({
    required String captureId,
    required int sequence,
    required Uint8List payload,
    required JsonMap metadata,
    String? frameId,
  }) =>
      _transaction(() async {
        final pass = _records[captureId];
        if (pass == null) {
          throw CaptureSpoolException("Capture pass $captureId was not found.");
        }
        if (pass.state != CapturePassState.active) {
          throw const CaptureSpoolException(
            "Frames can only be appended to an active pass.",
          );
        }
        if (sequence != pass.nextSequence) {
          throw CaptureSpoolException(
            "Expected frame sequence ${pass.nextSequence}, received $sequence.",
          );
        }
        if (pendingByteCount + payload.length > _maxPendingBytes) {
          throw const CaptureBackpressureException(
            "The encrypted capture spool is full. Reconnect and upload before "
            "capturing more frames.",
          );
        }
        final id = frameId ?? _newId();
        if (pass.frames.any((frame) => frame.frameId == id)) {
          throw CaptureSpoolException("Frame $id already exists.");
        }
        final chunks = <_ChunkRecord>[];
        _FrameRecord? addedFrame;
        try {
          var chunkIndex = 0;
          for (var offset = 0; offset < payload.length; offset += _chunkSize) {
            final end = min(offset + _chunkSize, payload.length);
            final plaintext = Uint8List.sublistView(payload, offset, end);
            final associatedData = _associatedData(
              captureId,
              id,
              sequence,
              chunkIndex,
            );
            final sealed = await _cipher.encrypt(plaintext, associatedData);
            final fileName = "$captureId-$id-$chunkIndex.sealed";
            final file =
                File("${_root.path}${Platform.pathSeparator}$fileName");
            await _writeDurably(file, sealed);
            chunks.add(
              _ChunkRecord(
                file: fileName,
                sealedHash: sha256Hex(sealed),
                plainHash: sha256Hex(plaintext),
                plainBytes: plaintext.length,
              ),
            );
            chunkIndex++;
          }
          if (chunks.isEmpty) {
            final associatedData = _associatedData(captureId, id, sequence, 0);
            final sealed = await _cipher.encrypt(Uint8List(0), associatedData);
            final fileName = "$captureId-$id-0.sealed";
            await _writeDurably(
              File("${_root.path}${Platform.pathSeparator}$fileName"),
              sealed,
            );
            chunks.add(
              _ChunkRecord(
                file: fileName,
                sealedHash: sha256Hex(sealed),
                plainHash: sha256Hex(Uint8List(0)),
                plainBytes: 0,
              ),
            );
          }
          final frame = _FrameRecord(
            frameId: id,
            sequence: sequence,
            byteCount: payload.length,
            cipherVersion: _cipher.version,
            metadata: Map<String, Object?>.unmodifiable(metadata),
            chunks: chunks,
          );
          pass.frames.add(frame);
          pass.nextSequence++;
          addedFrame = frame;
          await _persist();
          return _pending(pass, frame);
        } catch (_) {
          if (addedFrame != null) {
            pass.frames.remove(addedFrame);
            pass.nextSequence--;
          }
          for (final chunk in chunks) {
            final file =
                File("${_root.path}${Platform.pathSeparator}${chunk.file}");
            if (await file.exists()) await file.delete();
          }
          rethrow;
        }
      });

  List<PendingCaptureFrame> pending({
    String? homeId,
    String? captureId,
    int maximumFrames = 8,
  }) {
    if (maximumFrames <= 0) return const <PendingCaptureFrame>[];
    final output = <PendingCaptureFrame>[];
    for (final pass in _records.values) {
      if (homeId != null && pass.homeId != homeId) continue;
      if (captureId != null && pass.captureId != captureId) continue;
      for (final frame in pass.frames) {
        output.add(_pending(pass, frame));
        if (output.length == maximumFrames) return output;
      }
    }
    return output;
  }

  Future<List<Uint8List>> readChunks(PendingCaptureFrame pending) =>
      _transaction(() async {
        final pass = _records[pending.captureId];
        final frame = pass?.frames
            .where((value) =>
                value.frameId == pending.frameId &&
                value.sequence == pending.sequence)
            .firstOrNull;
        if (pass == null || frame == null) {
          throw const CaptureSpoolException(
              "The pending frame no longer exists.");
        }
        if (frame.cipherVersion != _cipher.version) {
          throw CaptureSpoolException(
            "Capture frame ${frame.frameId} uses unsupported encryption "
            "${frame.cipherVersion}.",
          );
        }
        final plaintextChunks = <Uint8List>[];
        for (var index = 0; index < frame.chunks.length; index++) {
          final chunk = frame.chunks[index];
          final file =
              File("${_root.path}${Platform.pathSeparator}${chunk.file}");
          final sealed = await file.readAsBytes();
          if (sha256Hex(sealed) != chunk.sealedHash) {
            throw CaptureSpoolException(
              "Encrypted chunk ${chunk.file} failed its integrity check.",
            );
          }
          final plaintext = await _cipher.decrypt(
            sealed,
            _associatedData(
              pass.captureId,
              frame.frameId,
              frame.sequence,
              index,
            ),
          );
          if (plaintext.length != chunk.plainBytes ||
              sha256Hex(plaintext) != chunk.plainHash) {
            throw CaptureSpoolException(
              "Decrypted chunk ${chunk.file} failed its integrity check.",
            );
          }
          plaintextChunks.add(plaintext);
        }
        return plaintextChunks;
      });

  Future<bool> acknowledge(CaptureFrameAck ack) => _transaction(() async {
        final pass = _records[ack.captureId];
        if (pass == null) return false;
        final key = _ackKey(ack.frameId, ack.sequence);
        if (pass.acknowledged.contains(key)) return true;
        final index = pass.frames.indexWhere(
          (frame) =>
              frame.frameId == ack.frameId && frame.sequence == ack.sequence,
        );
        if (index < 0) return false;
        final frame = pass.frames[index];
        final expected = frame.chunks.map((chunk) => chunk.plainHash).toList();
        if (!_sameStrings(expected, ack.chunkHashes)) return false;
        pass.frames.removeAt(index);
        pass.acknowledged.add(key);
        if (pass.acknowledged.length > 256) {
          pass.acknowledged.removeRange(0, pass.acknowledged.length - 256);
        }
        try {
          await _persist();
        } catch (_) {
          pass.acknowledged.remove(key);
          pass.frames.insert(index, frame);
          rethrow;
        }
        for (final chunk in frame.chunks) {
          final file =
              File("${_root.path}${Platform.pathSeparator}${chunk.file}");
          if (await file.exists()) await file.delete();
        }
        return true;
      });

  Future<void> interrupt(String captureId) => _transaction(() async {
        final pass = _records[captureId];
        if (pass == null || pass.state != CapturePassState.active) return;
        pass.state = CapturePassState.interrupted;
        try {
          await _persist();
        } catch (_) {
          pass.state = CapturePassState.active;
          rethrow;
        }
      });

  Future<void> finishPass(String captureId) => _transaction(() async {
        final pass = _records[captureId];
        if (pass == null) {
          throw CaptureSpoolException("Capture pass $captureId was not found.");
        }
        if (pass.state != CapturePassState.finished) {
          final previous = pass.state;
          pass.state = CapturePassState.finished;
          try {
            await _persist();
          } catch (_) {
            pass.state = previous;
            rethrow;
          }
        }
      });

  Future<void> cancelPass(String captureId) => _transaction(() async {
        final pass = _records.remove(captureId);
        if (pass == null) return;
        try {
          await _persist();
        } catch (_) {
          _records[captureId] = pass;
          rethrow;
        }
        for (final frame in pass.frames) {
          for (final chunk in frame.chunks) {
            final file =
                File("${_root.path}${Platform.pathSeparator}${chunk.file}");
            if (await file.exists()) await file.delete();
          }
        }
      });

  Future<void> completePass(String captureId) => _transaction(() async {
        final pass = _records[captureId];
        if (pass == null) return;
        if (pass.frames.isNotEmpty || pass.state == CapturePassState.active) {
          throw const CaptureSpoolException(
            "Only a drained, closed capture pass can be completed.",
          );
        }
        _records.remove(captureId);
        try {
          await _persist();
        } catch (_) {
          _records[captureId] = pass;
          rethrow;
        }
      });

  Future<void> _verifyAndClean() async {
    final referenced = <String>{};
    for (final pass in _records.values) {
      for (final frame in pass.frames) {
        for (final chunk in frame.chunks) {
          referenced.add(chunk.file);
          final file =
              File("${_root.path}${Platform.pathSeparator}${chunk.file}");
          if (!await file.exists()) {
            throw CaptureSpoolException(
              "Capture spool chunk ${chunk.file} is missing.",
            );
          }
          if (sha256Hex(await file.readAsBytes()) != chunk.sealedHash) {
            throw CaptureSpoolException(
              "Capture spool chunk ${chunk.file} is corrupt.",
            );
          }
        }
      }
    }
    await for (final entity in _root.list()) {
      if (entity is File &&
          ((entity.path.endsWith(".sealed") &&
                  !referenced.contains(entity.uri.pathSegments.last)) ||
              entity.path.endsWith(".tmp"))) {
        await entity.delete();
      }
    }
  }

  Future<void> _persist() async {
    final contents = jsonEncode(<String, Object?>{
      "schema": manifestVersion,
      "passes": _records.values.map((pass) => pass.toJson()).toList(),
    });
    final temporary = File("${_manifest.path}.tmp");
    final backup = File("${_manifest.path}.bak");
    await temporary.writeAsString(contents, flush: true);
    if (await backup.exists()) await backup.delete();
    if (await _manifest.exists()) await _manifest.rename(backup.path);
    try {
      await temporary.rename(_manifest.path);
    } catch (_) {
      if (await backup.exists() && !await _manifest.exists()) {
        await backup.rename(_manifest.path);
      }
      rethrow;
    }
    // The rename committed the new state. A leftover backup can be cleaned
    // next time, but rolling back here would delete already recorded chunks.
    try {
      if (await backup.exists()) await backup.delete();
    } on FileSystemException {
      // Retain both journal generations.
    }
  }

  Future<void> _writeDurably(File destination, Uint8List bytes) async {
    final temporary = File("${destination.path}.tmp");
    await temporary.writeAsBytes(bytes, flush: true);
    if (await destination.exists()) await destination.delete();
    await temporary.rename(destination.path);
  }

  PendingCaptureFrame _pending(_PassRecord pass, _FrameRecord frame) =>
      PendingCaptureFrame(
        captureId: pass.captureId,
        homeId: pass.homeId,
        frameId: frame.frameId,
        sequence: frame.sequence,
        chunkHashes: frame.chunks
            .map((chunk) => chunk.plainHash)
            .toList(growable: false),
        byteCount: frame.byteCount,
        metadata: frame.metadata,
      );

  Uint8List _associatedData(
    String captureId,
    String frameId,
    int sequence,
    int chunk,
  ) =>
      Uint8List.fromList(
        utf8.encode("lumen-spool-v2|$captureId|$frameId|$sequence|$chunk"),
      );

  String _newId() {
    final bytes = List<int>.generate(16, (_) => _random.nextInt(256));
    return bytes.map((byte) => byte.toRadixString(16).padLeft(2, "0")).join();
  }
}

class _PassRecord {
  _PassRecord({
    required this.captureId,
    required this.homeId,
    required this.state,
    required this.nextSequence,
    required this.createdAt,
    required this.frames,
    required this.acknowledged,
  });

  factory _PassRecord.fromJson(JsonMap json) => _PassRecord(
        captureId: json["capture_id"]! as String,
        homeId: json["home_id"]! as String,
        state: CapturePassState.values.byName(json["state"]! as String),
        nextSequence: (json["next_sequence"]! as num).toInt(),
        createdAt: DateTime.parse(json["created_at"]! as String).toUtc(),
        frames: decodeObjectList(json["frames"])
            .map(_FrameRecord.fromJson)
            .toList(),
        acknowledged:
            (json["acknowledged"] as List<Object?>? ?? const <Object?>[])
                .cast<String>()
                .toList(),
      );

  final String captureId;
  final String homeId;
  CapturePassState state;
  int nextSequence;
  final DateTime createdAt;
  final List<_FrameRecord> frames;
  final List<String> acknowledged;

  JsonMap toJson() => <String, Object?>{
        "capture_id": captureId,
        "home_id": homeId,
        "state": state.name,
        "next_sequence": nextSequence,
        "created_at": createdAt.toIso8601String(),
        "frames": frames.map((frame) => frame.toJson()).toList(),
        "acknowledged": acknowledged,
      };
}

class _FrameRecord {
  const _FrameRecord({
    required this.frameId,
    required this.sequence,
    required this.byteCount,
    required this.cipherVersion,
    required this.metadata,
    required this.chunks,
  });

  factory _FrameRecord.fromJson(JsonMap json) => _FrameRecord(
        frameId: json["frame_id"]! as String,
        sequence: (json["sequence"]! as num).toInt(),
        byteCount: (json["byte_count"]! as num).toInt(),
        cipherVersion: json["cipher_version"]! as String,
        metadata: Map<String, Object?>.unmodifiable(
          json["metadata"]! as JsonMap,
        ),
        chunks: decodeObjectList(json["chunks"])
            .map(_ChunkRecord.fromJson)
            .toList(),
      );

  final String frameId;
  final int sequence;
  final int byteCount;
  final String cipherVersion;
  final JsonMap metadata;
  final List<_ChunkRecord> chunks;

  JsonMap toJson() => <String, Object?>{
        "frame_id": frameId,
        "sequence": sequence,
        "byte_count": byteCount,
        "cipher_version": cipherVersion,
        "metadata": metadata,
        "chunks": chunks.map((chunk) => chunk.toJson()).toList(),
      };
}

class _ChunkRecord {
  const _ChunkRecord({
    required this.file,
    required this.sealedHash,
    required this.plainHash,
    required this.plainBytes,
  });

  factory _ChunkRecord.fromJson(JsonMap json) => _ChunkRecord(
        file: json["file"]! as String,
        sealedHash: json["sealed_sha256"]! as String,
        plainHash: json["plain_sha256"]! as String,
        plainBytes: (json["plain_bytes"]! as num).toInt(),
      );

  final String file;
  final String sealedHash;
  final String plainHash;
  final int plainBytes;

  JsonMap toJson() => <String, Object?>{
        "file": file,
        "sealed_sha256": sealedHash,
        "plain_sha256": plainHash,
        "plain_bytes": plainBytes,
      };
}

String _ackKey(String frameId, int sequence) => "$sequence:$frameId";

bool _sameStrings(List<String> left, List<String> right) {
  if (left.length != right.length) return false;
  for (var index = 0; index < left.length; index++) {
    if (left[index] != right[index]) return false;
  }
  return true;
}

extension<T> on Iterable<T> {
  T? get firstOrNull {
    final iterator = this.iterator;
    return iterator.moveNext() ? iterator.current : null;
  }
}
