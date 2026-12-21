import "dart:async";
import "dart:convert";

import "package:flutter/foundation.dart";

import "mobile_releases.dart";
import "models.dart";
import "secure_store.dart";

class Preferences {
  const Preferences({
    this.channel = ReleaseChannel.stable,
    this.automatic = false,
    this.updates = true,
    this.connections = true,
    this.automation = true,
  });

  static const format = "lumensight-preferences-v1";
  final ReleaseChannel channel;
  final bool automatic;
  final bool updates;
  final bool connections;
  final bool automation;

  Preferences copy(
          {ReleaseChannel? channel,
          bool? automatic,
          bool? updates,
          bool? connections,
          bool? automation}) =>
      Preferences(
          channel: channel ?? this.channel,
          automatic: automatic ?? this.automatic,
          updates: updates ?? this.updates,
          connections: connections ?? this.connections,
          automation: automation ?? this.automation);

  String export() => const JsonEncoder.withIndent("  ").convert({
        "format": format,
        "preferences": {
          "channel": channel.name,
          "automaticChecks": automatic,
          "updateNotifications": updates,
          "connectionNotifications": connections,
          "automationNotifications": automation,
        }
      });

  factory Preferences.fromExport(String source) {
    if (source.length <= 8192) {
      try {
        final data = decodeObject(source);
        final p = data["preferences"];
        if (data.length == 2 &&
            data["format"] == format &&
            p is JsonMap &&
            p.length == 5 &&
            p["channel"] is String &&
            p["automaticChecks"] is bool &&
            p["updateNotifications"] is bool &&
            p["connectionNotifications"] is bool &&
            p["automationNotifications"] is bool) {
          return Preferences(
              channel: ReleaseChannel.values.byName(p["channel"]! as String),
              automatic: p["automaticChecks"]! as bool,
              updates: p["updateNotifications"]! as bool,
              connections: p["connectionNotifications"]! as bool,
              automation: p["automationNotifications"]! as bool);
        }
      } on Object {
        // A parser error can echo personal content pasted by mistake.
      }
    }
    throw const FormatException(
        "Choose a complete LumenSight preferences export.");
  }
}

class AppSettings extends ChangeNotifier {
  AppSettings(this._storage, this._source, this.actions);

  static const storageKey = "lumen_preferences_v1";
  static const interval = Duration(hours: 24);
  final SecureCredentialStore _storage;
  final ReleaseSource _source;
  final PhoneActions actions;
  Preferences value = const Preferences();
  bool loaded = false;
  bool readFailed = false;
  Future<void> Function()? _retry;
  Future<void> retry() => _retry?.call() ?? Future<void>.value();
  bool needsChoice = false;
  bool saving = false;
  String? saveError;
  String? report;
  MobileRelease? release;
  String? _dismissed;
  Timer? _timer;
  int _request = 0;
  bool _automaticCheck = false;
  bool _active = true;
  bool _disposed = false;
  DateTime? _lastCheck;
  bool checking = false;

  MobileRelease? get notice => value.updates &&
          release?.offered == true &&
          release?.version != _dismissed
      ? release
      : null;

  Future<void> load() async {
    try {
      final stored = await _storage.read(storageKey);
      if (stored == null) {
        needsChoice = true;
      } else {
        final saved = decodeObject(stored);
        value = Preferences.fromExport(jsonEncode(saved["settings"]));
        _dismissed = saved["dismissed"] as String?;
      }
      readFailed = false;
      _retry = null;
      saveError = null;
    } on Object {
      value = const Preferences();
      readFailed = true;
      _retry = load;
      saveError =
          "Settings could not be read. Unlock your phone and retry. Automatic checks are off.";
    }
    if (_disposed) return;
    loaded = true;
    _resume();
    notifyListeners();
  }

  Future<bool> save(Preferences next,
      {bool dismiss = false, bool reset = false}) async {
    if (saving || !loaded || _disposed || (readFailed && !reset)) return false;
    saving = true;
    final old = value;
    final switched = next.channel != old.channel;
    final dismissed =
        dismiss ? release?.version : (switched || reset ? null : _dismissed);
    if (switched || reset || (!next.automatic && old.automatic)) {
      _timer?.cancel();
      _lastCheck = null;
      if (switched || reset || _automaticCheck) _stop();
    }
    notifyListeners();
    try {
      await _storage.write(
          storageKey,
          jsonEncode({
            "settings": decodeObject(next.export()),
            "dismissed": dismissed,
          }));
      if (_disposed) return false;
      value = next;
      readFailed = false;
      _retry = null;
      saveError = null;
      needsChoice = false;
      _dismissed = dismissed;
      if (switched || reset) {
        release = null;
        report = null;
      }
      return true;
    } on Object {
      _retry = () async {
        await save(next, dismiss: dismiss, reset: reset);
      };
      saveError =
          "Changes could not be saved. Check device storage and try again.";
      if (!next.automatic && old.automatic) {
        value = old.copy(automatic: false);
        saveError =
            "Automatic checks stopped for this session. Unlock your phone and save again before closing.";
      }
      return false;
    } finally {
      saving = false;
      if (!_disposed) {
        _resume();
        notifyListeners();
      }
    }
  }

  Future<bool> import(String source) {
    // A file copied from another device cannot grant permission on this one.
    final p = Preferences.fromExport(source);
    return save(p.copy(automatic: value.automatic));
  }

  void continueOffline() {
    if (saving) return;
    needsChoice = false;
    value = value.copy(automatic: false);
    notifyListeners();
  }

  void foreground(bool active) {
    _active = active;
    _timer?.cancel();
    if (!active && _automaticCheck) {
      _stop();
      _lastCheck = null;
      notifyListeners();
    }
    if (active) _resume();
  }

  void _resume() {
    _timer?.cancel();
    if (_disposed ||
        !_active ||
        !loaded ||
        saving ||
        needsChoice ||
        !value.automatic ||
        checking) {
      return;
    }
    final last = _lastCheck;
    final delta = last == null
        ? Duration.zero
        : last.add(interval).difference(DateTime.now());
    if (delta > Duration.zero && delta <= interval) {
      _timer = Timer(delta, () => check(automatic: true));
    } else {
      unawaited(check(automatic: true));
    }
  }

  void _stop() {
    _request++;
    checking = false;
    _automaticCheck = false;
    _source.cancel();
  }

  void cancelCheck() {
    _stop();
    report = "Check cancelled. You can check again at any time.";
    _resume();
    notifyListeners();
  }

  Future<void> check({bool automatic = false}) async {
    if (checking ||
        saving ||
        !loaded ||
        _disposed ||
        (automatic && (!value.automatic || !_active || needsChoice))) {
      return;
    }
    _timer?.cancel();
    final id = ++_request;
    checking = true;
    _automaticCheck = automatic;
    report = null;
    final channel = value.channel;
    _lastCheck = DateTime.now();
    notifyListeners();
    try {
      final result = await _source.check(channel);
      if (id != _request) return;
      release = result;
      if (result == null) {
        report =
            "No ${channel.label} build for this phone is listed yet. Try again later.";
      } else if (!result.offered) {
        report = "You’re up to date on ${channel.label}.";
      }
    } on Object {
      if (id == _request) {
        report =
            "Couldn’t reach GitHub Releases. Check your connection and try again.";
      }
    } finally {
      if (id == _request && !_disposed) {
        checking = false;
        _automaticCheck = false;
        _resume();
        notifyListeners();
      }
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _timer?.cancel();
    _stop();
    super.dispose();
  }
}
