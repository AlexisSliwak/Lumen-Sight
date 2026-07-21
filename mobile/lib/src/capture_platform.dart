import "dart:async";

import "package:flutter/services.dart";

import "models.dart";

sealed class NativeCaptureEvent {
  const NativeCaptureEvent();
}

class NativeCaptureFrame extends NativeCaptureEvent {
  const NativeCaptureFrame({
    required this.captureId,
    required this.frameId,
    required this.sequence,
    required this.monotonicTimestampNanoseconds,
    required this.rgbBytes,
    required this.depthBytes,
    required this.metadata,
  });

  final String captureId;
  final String frameId;
  final int sequence;
  final int monotonicTimestampNanoseconds;
  final Uint8List rgbBytes;
  final Uint8List? depthBytes;
  final JsonMap metadata;
}

class NativeCaptureStatus extends NativeCaptureEvent {
  const NativeCaptureStatus(this.state, {this.detail});
  final String state;
  final String? detail;
}

abstract interface class CapturePlatform {
  Future<CaptureCapabilities> capabilities();
  Future<bool> requestCameraPermission();
  Future<String> durableStoragePath();
  Stream<NativeCaptureEvent> get events;
  Future<void> startPass({
    required String homeId,
    required String captureId,
    required int firstSequence,
  });
  Future<void> stopPass();
  Future<void> cancelPass();
}

class CapturePlatformException implements Exception {
  const CapturePlatformException(this.message);
  final String message;

  @override
  String toString() => message;
}

class MethodChannelCapturePlatform implements CapturePlatform {
  MethodChannelCapturePlatform({
    MethodChannel channel = const MethodChannel("dev.lumensight/capture"),
    EventChannel eventChannel =
        const EventChannel("dev.lumensight/capture_events"),
  })  : _channel = channel,
        _eventChannel = eventChannel;

  final MethodChannel _channel;
  final EventChannel _eventChannel;
  Stream<NativeCaptureEvent>? _events;

  @override
  Future<CaptureCapabilities> capabilities() async {
    final value = await _invokeMap("capabilities");
    return CaptureCapabilities.fromJson(value);
  }

  @override
  Future<bool> requestCameraPermission() async =>
      await _invoke<bool>("requestCameraPermission") ?? false;

  @override
  Future<String> durableStoragePath() async {
    final path = await _invoke<String>("durableStoragePath");
    if (path == null || path.isEmpty) {
      throw const CapturePlatformException(
        "The platform did not provide durable capture storage.",
      );
    }
    return path;
  }

  @override
  Stream<NativeCaptureEvent> get events =>
      _events ??= _eventChannel.receiveBroadcastStream().map(_decodeEvent);

  @override
  Future<void> startPass({
    required String homeId,
    required String captureId,
    required int firstSequence,
  }) =>
      _invoke<void>(
        "startPass",
        <String, Object?>{
          "home_id": homeId,
          "capture_id": captureId,
          "first_sequence": firstSequence,
        },
      );

  @override
  Future<void> stopPass() => _invoke<void>("stopPass");

  @override
  Future<void> cancelPass() => _invoke<void>("cancelPass");

  Future<JsonMap> _invokeMap(String method) async {
    final raw = await _invoke<Object?>(method);
    if (raw is! Map<Object?, Object?>) {
      throw CapturePlatformException(
        "The native $method response was invalid.",
      );
    }
    return _normalizeMap(raw);
  }

  Future<T?> _invoke<T>(
    String method, [
    Map<String, Object?>? arguments,
  ]) async {
    try {
      return await _channel.invokeMethod<T>(method, arguments);
    } on MissingPluginException {
      throw const CapturePlatformException(
        "Native mapping capture is unavailable on this platform.",
      );
    } on PlatformException catch (error) {
      throw CapturePlatformException(
        error.message ?? "Native mapping capture failed.",
      );
    }
  }

  NativeCaptureEvent _decodeEvent(Object? raw) {
    if (raw is! Map<Object?, Object?>) {
      throw const CapturePlatformException(
        "The native capture event was invalid.",
      );
    }
    final event = _normalizeMap(raw);
    if (event["type"] == "frame") {
      final rgb = event["rgb_bytes"];
      final depth = event["depth_bytes"];
      if (rgb is! Uint8List) {
        throw const CapturePlatformException(
          "A native frame did not include RGB data.",
        );
      }
      return NativeCaptureFrame(
        captureId: event["capture_id"]! as String,
        frameId: event["frame_id"]! as String,
        sequence: (event["sequence"]! as num).toInt(),
        monotonicTimestampNanoseconds: (event["timestamp_ns"]! as num).toInt(),
        rgbBytes: rgb,
        depthBytes: depth is Uint8List ? depth : null,
        metadata: event["metadata"] is JsonMap
            ? event["metadata"]! as JsonMap
            : <String, Object?>{},
      );
    }
    return NativeCaptureStatus(
      event["state"] is String ? event["state"]! as String : "unknown",
      detail: event["detail"] is String ? event["detail"]! as String : null,
    );
  }
}

JsonMap _normalizeMap(Map<Object?, Object?> value) => value.map(
      (key, item) => MapEntry(
        key.toString(),
        item is Map<Object?, Object?> ? _normalizeMap(item) : item,
      ),
    );
