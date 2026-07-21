import "package:flutter/services.dart";

abstract interface class PayloadCipher {
  String get version;
  Future<Uint8List> encrypt(Uint8List plaintext, Uint8List associatedData);
  Future<Uint8List> decrypt(Uint8List ciphertext, Uint8List associatedData);
}

class PlatformPayloadCipher implements PayloadCipher {
  PlatformPayloadCipher({
    MethodChannel channel =
        const MethodChannel("dev.lumensight/capture_crypto"),
  }) : _channel = channel;

  final MethodChannel _channel;

  @override
  String get version => "device-aes-gcm-v1";

  @override
  Future<Uint8List> encrypt(
    Uint8List plaintext,
    Uint8List associatedData,
  ) =>
      _crypt("encrypt", plaintext, associatedData);

  @override
  Future<Uint8List> decrypt(
    Uint8List ciphertext,
    Uint8List associatedData,
  ) =>
      _crypt("decrypt", ciphertext, associatedData);

  Future<Uint8List> _crypt(
    String method,
    Uint8List input,
    Uint8List associatedData,
  ) async {
    try {
      final result = await _channel.invokeMethod<Uint8List>(
        method,
        <String, Object?>{
          "input": input,
          "associated_data": associatedData,
        },
      );
      if (result == null) {
        throw const CaptureEncryptionException(
          "The device encryption service returned no data.",
        );
      }
      return result;
    } on MissingPluginException {
      throw const CaptureEncryptionException(
        "Device-backed capture encryption is unavailable.",
      );
    } on PlatformException catch (error) {
      throw CaptureEncryptionException(
        error.message ?? "Device-backed capture encryption failed.",
      );
    }
  }
}

class CaptureEncryptionException implements Exception {
  const CaptureEncryptionException(this.message);
  final String message;

  @override
  String toString() => message;
}
