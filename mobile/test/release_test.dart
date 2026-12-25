import "dart:async";
import "dart:convert";

import "package:flutter_test/flutter_test.dart";
import "package:light_engine_capture/src/app_settings.dart";
import "package:light_engine_capture/src/mobile_releases.dart";
import "package:light_engine_capture/src/secure_store.dart";

class _Source implements ReleaseSource {
  int calls = 0;
  int cancelled = 0;
  final result = Completer<MobileRelease?>();
  @override
  Future<MobileRelease?> check(ReleaseChannel channel) {
    calls++;
    return result.future;
  }

  @override
  void cancel() {
    cancelled++;
  }
}

class _Storage extends MemorySecureCredentialStore {
  bool fail = true;
  @override
  Future<void> write(String key, String value) async {
    if (fail) throw const SecureStoreUnavailable("locked");
    return super.write(key, value);
  }
}

void main() {
  test("only verified store destinations can be opened on either track", () {
    for (final channel in ReleaseChannel.values) {
      final nightly = channel == ReleaseChannel.nightly;
      final version = nightly ? "0.9.0-nightly.202612220800.1" : "0.9.0";
      final stores = {
        "android": nightly
            ? "https://play.google.com/apps/testing/dev.lumensight.mobile"
            : "https://play.google.com/store/apps/details?id=dev.lumensight.mobile",
        "ios": nightly
            ? "https://testflight.apple.com/join/ABcd1234"
            : "https://apps.apple.com/app/id1000000000"
      };
      final data = {
        "version": version,
        ...stores,
        "spool": 2,
        "preferences": 1
      };
      Map<String, Object?> github(Map<String, Object?> meta) => {
            "tag_name": "v$version",
            "prerelease": nightly,
            "draft": false,
            "body":
                "# Download\n<!-- lumensight-mobile-v1 ${jsonEncode(meta)} -->\n\n## Changes\n\nUpdated controls"
          };
      for (final entry in stores.entries) {
        MobileRelease? parse(Map<String, Object?> row) =>
            StoreReleases.fromRelease(row, channel,
                android: entry.key == "android");
        final release = parse(github(data))!;
        expect(release.version, version);
        expect(release.store.toString(), entry.value);
        expect(release.compatible, isTrue);
        expect(release.notes, "Updated controls");
        expect(parse(github({...data, "spool": 3}))!.compatible, isFalse);
        expect(parse(github({...data, "preferences": 2}))!.compatible, isFalse);
        expect(parse(github({...data, "version": "9.9.9"})), isNull);
        expect(parse(github({...data, entry.key: "${entry.value}#malformed"})),
            isNull);
        expect(parse({...github(data), "draft": true}), isNull);
        expect(parse({...github(data), "prerelease": !nightly}), isNull);
        expect(parse({...github(data), "body": "Desktop only"}), isNull);
      }
    }
    expect(channelOf(runningVersion), isIn(ReleaseChannel.values));
    expect(() => channelOf("v0.9.0"), throwsFormatException);
  });

  test("preferences round-trip exactly, imports cannot grant network consent",
      () async {
    final store = MemorySecureCredentialStore();
    final source = _Source();
    final settings = AppSettings(store, source, PhoneActions());
    addTearDown(settings.dispose);
    await settings.load();
    await settings.save(const Preferences());
    const other = Preferences(
        channel: ReleaseChannel.nightly,
        automatic: true,
        connections: false,
        updates: false,
        automation: false);
    expect(Preferences.fromExport(other.export()).export(), other.export());
    await settings.import(other.export());
    expect(settings.value.export(), other.copy(automatic: false).export());
    expect(source.calls, 0);
    expect(() => settings.import('{"preferences":{"automaticChecks":true}}'),
        throwsFormatException);
  });

  test("withdrawal cancels outstanding requests and late results are ignored",
      () async {
    final source = _Source();
    final settings =
        AppSettings(MemorySecureCredentialStore(), source, PhoneActions());
    addTearDown(settings.dispose);
    await settings.load();
    await settings.save(const Preferences(automatic: true));
    expect(source.calls, 1);
    expect(settings.checking, isTrue);
    await settings.save(const Preferences());
    expect(source.cancelled, 1);
    source.result.complete(MobileRelease(
        version: "2.0.0",
        store: Uri.https("play.google.com"),
        notes: "New",
        compatible: true));
    await Future<void>.delayed(Duration.zero);
    expect(settings.notice, isNull);
    expect(settings.checking, isFalse);
    await settings.check();
    expect(settings.notice?.version, "2.0.0");
    expect(source.calls, 2);
  });

  test(
      "an interrupted save cannot grant permission and retry preserves the choice",
      () async {
    final store = _Storage();
    final source = _Source();
    final settings = AppSettings(store, source, PhoneActions());
    addTearDown(settings.dispose);
    await settings.load();
    expect(await settings.save(const Preferences(automatic: true)), isFalse);
    expect(settings.saveError, isNotNull);
    expect(source.calls, 0);
    store.fail = false;
    await settings.retry();
    expect(settings.value.automatic, isTrue);
    expect(source.calls, 1);
    settings.foreground(false);
    expect(source.cancelled, 1);
    settings.foreground(true);
    expect(source.calls, 2);
    store.fail = true;
    expect(await settings.save(const Preferences()), isFalse);
    expect(settings.value.automatic, isFalse);
    expect(settings.saveError, contains("session"));
  });

  test("unknown preference data is preserved until an explicit reset",
      () async {
    final store =
        MemorySecureCredentialStore({AppSettings.storageKey: "newer format"});
    final source = _Source();
    final settings = AppSettings(store, source, PhoneActions());
    addTearDown(settings.dispose);
    await settings.load();
    expect(settings.readFailed, isTrue);
    expect(await settings.save(const Preferences(automatic: true)), isFalse);
    expect(source.calls, 0);
    expect(await store.read(AppSettings.storageKey), "newer format");
    expect(await settings.save(const Preferences(), reset: true), isTrue);
    expect(settings.readFailed, isFalse);
  });
}
