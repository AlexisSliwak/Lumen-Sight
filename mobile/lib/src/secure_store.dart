import "package:flutter/services.dart";

abstract interface class SecureCredentialStore {
  Future<String?> read(String key);
  Future<void> write(String key, String value);
  Future<void> delete(String key);
  Future<void> clear();
}

class SecureStoreUnavailable implements Exception {
  const SecureStoreUnavailable(this.message);
  final String message;

  @override
  String toString() => message;
}

class PlatformSecureCredentialStore implements SecureCredentialStore {
  PlatformSecureCredentialStore({
    MethodChannel channel =
        const MethodChannel("dev.lumensight/secure_credentials"),
  }) : _channel = channel;

  final MethodChannel _channel;

  @override
  Future<String?> read(String key) =>
      _invoke<String>("read", <String, Object?>{"key": key});

  @override
  Future<void> write(String key, String value) => _invoke<void>(
        "write",
        <String, Object?>{"key": key, "value": value},
      );

  @override
  Future<void> delete(String key) =>
      _invoke<void>("delete", <String, Object?>{"key": key});

  @override
  Future<void> clear() => _invoke<void>("clear");

  Future<T?> _invoke<T>(
    String method, [
    Map<String, Object?>? arguments,
  ]) async {
    try {
      return await _channel.invokeMethod<T>(method, arguments);
    } on MissingPluginException {
      throw const SecureStoreUnavailable(
        "Secure credential storage is unavailable on this platform.",
      );
    } on PlatformException catch (error) {
      throw SecureStoreUnavailable(
        error.message ?? "Secure credential storage failed.",
      );
    }
  }
}

class MemorySecureCredentialStore implements SecureCredentialStore {
  MemorySecureCredentialStore([Map<String, String>? initial])
      : _values = <String, String>{...?initial};

  final Map<String, String> _values;

  @override
  Future<void> clear() async => _values.clear();

  @override
  Future<void> delete(String key) async => _values.remove(key);

  @override
  Future<String?> read(String key) async => _values[key];

  @override
  Future<void> write(String key, String value) async => _values[key] = value;
}
