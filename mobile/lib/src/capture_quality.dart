import "dart:ffi";
import "dart:io";

enum CaptureQuality {
  good,
  blurry,
  dark,
  motionTooFast,
  lowOverlap,
  unavailable,
}

class CaptureQualityResult {
  const CaptureQualityResult({
    required this.quality,
    required this.blurScore,
    required this.exposure,
    required this.angularSpeedDegreesPerSecond,
    required this.overlap,
  });

  final CaptureQuality quality;
  final double blurScore;
  final double exposure;
  final double angularSpeedDegreesPerSecond;
  final double overlap;
}

final class _NativeCaptureQuality extends Struct {
  @Int32()
  external int quality;

  @Double()
  external double blurScore;

  @Double()
  external double exposure;

  @Double()
  external double angularSpeedDegreesPerSecond;

  @Double()
  external double overlap;
}

typedef _NativeAssess = _NativeCaptureQuality Function(
  Double,
  Double,
  Double,
  Double,
);
typedef _DartAssess = _NativeCaptureQuality Function(
  double,
  double,
  double,
  double,
);

class NativeCaptureQualityBridge {
  NativeCaptureQualityBridge._(this._assess);
  final _DartAssess _assess;

  static NativeCaptureQualityBridge? tryLoad() {
    try {
      final DynamicLibrary library;
      if (Platform.isAndroid || Platform.isLinux) {
        library = DynamicLibrary.open("liblight_engine_capture.so");
      } else if (Platform.isWindows) {
        library = DynamicLibrary.open("light_engine_capture.dll");
      } else {
        library = DynamicLibrary.process();
      }
      return NativeCaptureQualityBridge._(
        library.lookupFunction<_NativeAssess, _DartAssess>(
          "lumen_assess_capture_quality",
        ),
      );
    } catch (_) {
      return null;
    }
  }

  CaptureQualityResult assess({
    required double blurScore,
    required double exposure,
    required double angularSpeedDegreesPerSecond,
    required double overlap,
  }) {
    final result = _assess(
      blurScore,
      exposure,
      angularSpeedDegreesPerSecond,
      overlap,
    );
    final quality = switch (result.quality) {
      0 => CaptureQuality.good,
      1 => CaptureQuality.blurry,
      2 => CaptureQuality.dark,
      3 => CaptureQuality.motionTooFast,
      4 => CaptureQuality.lowOverlap,
      _ => CaptureQuality.unavailable,
    };
    return CaptureQualityResult(
      quality: quality,
      blurScore: result.blurScore,
      exposure: result.exposure,
      angularSpeedDegreesPerSecond: result.angularSpeedDegreesPerSecond,
      overlap: result.overlap,
    );
  }
}
