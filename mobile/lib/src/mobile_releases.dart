import "dart:async";
import "dart:convert";
import "dart:io";
import "dart:typed_data";

import "package:flutter/services.dart";

import "capture_spool.dart";
import "models.dart";

const runningVersion = String.fromEnvironment(
  "LUMEN_RELEASE_VERSION",
  defaultValue: "0.9.0",
);
const project = "https://github.com/AlexisSliwak/Lumen-Sight";
const currentChanges =
    "Home controls now live in the desktop editor. On this phone you can review active sessions, export your account and see when live readings have paused. Settings keeps your update and alert choices together.";

enum ReleaseChannel {
  stable("Stable"),
  nightly("Nightly");

  const ReleaseChannel(this.label);
  final String label;
}

final _versionPattern = RegExp(
  r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-nightly\.(\d{12})\.([1-9]\d*))?$",
);

ReleaseChannel channelOf(String version) {
  final match = _versionPattern.firstMatch(version);
  if (match == null ||
      version.length > 80 ||
      match
          .groups([1, 2, 3, 4, 5])
          .nonNulls
          .any((part) => int.tryParse(part) == null)) {
    throw const FormatException("Invalid build number.");
  }
  return match[4] == null ? ReleaseChannel.stable : ReleaseChannel.nightly;
}

int _compare(String a, String b) {
  final l = _versionPattern.firstMatch(a)!;
  final r = _versionPattern.firstMatch(b)!;
  for (var i = 1; i <= 5; ++i) {
    final order = int.parse(l[i] ?? "0").compareTo(int.parse(r[i] ?? "0"));
    if (order != 0) return order;
  }
  return 0;
}

class MobileRelease {
  const MobileRelease(
      {required this.version,
      required this.notes,
      required this.store,
      required this.compatible});
  final String version;
  final String notes;
  final Uri store;
  final bool compatible;
  bool get offered =>
      channelOf(version) != channelOf(runningVersion) ||
      _compare(version, runningVersion) > 0;
}

abstract interface class ReleaseSource {
  Future<MobileRelease?> check(ReleaseChannel channel);
  void cancel();
}

class StoreReleases implements ReleaseSource {
  StoreReleases({bool? android}) : _android = android ?? Platform.isAndroid;
  final bool _android;
  HttpClient? _active;

  @override
  void cancel() {
    _active?.close(force: true);
    _active = null;
  }

  // A desktop release alone is never evidence of a build in a mobile store.
  static MobileRelease? fromRelease(Object? data, ReleaseChannel channel,
      {required bool android}) {
    if (data is! JsonMap ||
        data["draft"] != false ||
        data["prerelease"] != (channel == ReleaseChannel.nightly)) {
      return null;
    }
    final tag = data["tag_name"];
    final body = data["body"];
    if (tag is! String || !tag.startsWith("v") || body is! String) return null;
    final version = tag.substring(1);
    final marker =
        RegExp(r"^<!-- lumensight-mobile-v1 (.+) -->\r?$", multiLine: true)
            .firstMatch(body);
    if (marker == null) return null;
    try {
      if (channelOf(version) != channel) return null;
      final meta = decodeObject(marker[1]!);
      final target = meta[android ? "android" : "ios"];
      if (target is! String || meta["version"] != version) return null;
      final nightly = channel == ReleaseChannel.nightly;
      final allowed = android
          ? target ==
              (nightly
                  ? "https://play.google.com/apps/testing/dev.lumensight.mobile"
                  : "https://play.google.com/store/apps/details?id=dev.lumensight.mobile")
          : (nightly
                  ? RegExp(
                      r"^https://testflight\.apple\.com/join/[A-Za-z0-9]{8}$")
                  : RegExp(r"^https://apps\.apple\.com/app/id[1-9]\d{5,14}$"))
              .hasMatch(target);
      if (!allowed) return null;
      final notes = body.split(RegExp(r"\r?\n## Changes\r?\n"));
      if (notes.length != 2 || notes.last.trim().isEmpty) return null;
      return MobileRelease(
          version: version,
          store: Uri.parse(target),
          notes: notes.last.trim(),
          compatible: meta["preferences"] == 1 &&
              meta["spool"] == CaptureSpool.manifestVersion);
    } on FormatException {
      return null;
    }
  }

  @override
  Future<MobileRelease?> check(ReleaseChannel channel) async {
    cancel();
    final client = HttpClient()..connectionTimeout = const Duration(seconds: 8);
    _active = client;
    try {
      return await _latest(client, channel)
          .timeout(const Duration(seconds: 25));
    } finally {
      client.close(force: true);
      if (identical(_active, client)) _active = null;
    }
  }

  Future<MobileRelease?> _latest(
      HttpClient client, ReleaseChannel channel) async {
    const pageSize = 30;
    for (var page = 1; page <= 10; page++) {
      final uri = Uri.https(
          "api.github.com",
          "/repos/AlexisSliwak/Lumen-Sight/releases",
          {"per_page": "$pageSize", "page": "$page"});
      final request = await client.getUrl(uri);
      request.followRedirects = false;
      request.headers.set(HttpHeaders.userAgentHeader, "LumenSight-Updates");
      request.headers
          .set(HttpHeaders.acceptHeader, "application/vnd.github+json");
      final response = await request.close();
      if (response.statusCode != 200) {
        throw const HttpException("Release service unavailable");
      }
      final bytes = BytesBuilder(copy: false);
      await for (final part in response) {
        if (bytes.length + part.length > 4 * 1024 * 1024) {
          throw const FormatException();
        }
        bytes.add(part);
      }
      final rows = jsonDecode(utf8.decode(bytes.takeBytes()));
      if (rows is! List<Object?>) throw const FormatException();
      MobileRelease? newest;
      for (final row in rows) {
        final item = fromRelease(row, channel, android: _android);
        if (item != null &&
            (newest == null || _compare(item.version, newest.version) > 0)) {
          newest = item;
        }
      }
      if (newest != null || rows.length < pageSize) return newest;
    }
    return null;
  }
}

class PhoneActions {
  static const _channel = MethodChannel("dev.lumensight/application");
  Future<void> open(Uri uri) async {
    if (await _channel.invokeMethod<bool>("open", uri.toString()) != true) {
      throw const FormatException("Unable to open link.");
    }
  }

  Future<bool> exportAccount(String json) async =>
      await _channel.invokeMethod<bool>("save", json) ?? false;
}
