import "dart:convert";
import "models.dart";

abstract interface class AccountClient {
  Future<Account> account();
  Future<JsonMap> activity(String? before);
  Future<void> revoke(String id);
  Future<void> deleteAccount(Account current, String password, String code);
}

Never _invalid() => throw const FormatException(
    "Account details were incomplete. Refresh your account and try again.");

String _text(Object? field) =>
    field is String && field.trim().isNotEmpty ? field : _invalid();
String _instant(Object? field) {
  final value = _text(field);
  return DateTime.tryParse(value) == null ? _invalid() : value;
}

List<JsonMap> _rows(Object? list) {
  if (list is! List<Object?> || list.any((row) => row is! JsonMap)) _invalid();
  return list.cast<JsonMap>();
}

enum Impact { leave, transfer, release, remove }

class Membership {
  const Membership(this.id, this.name, this.role, this.impact, this.properties);

  factory Membership.parse(JsonMap row) {
    final role = _text(row["role"]);
    if (!{"owner", "manager", "viewer"}.contains(role)) _invalid();
    final impact =
        Impact.values.where((v) => v.name == row["outcome"]).firstOrNull;
    if (impact == null || (role != "owner" && impact != Impact.leave)) {
      _invalid();
    }
    final properties = _rows(row["properties"]).map((p) {
      final paired = p["paired"];
      if (paired is! bool || (paired && impact == Impact.remove)) _invalid();
      return (id: _text(p["id"]), name: _text(p["name"]), paired: paired);
    }).toList();
    return Membership(
        _text(row["id"]), _text(row["name"]), role, impact, properties);
  }
  final String id, name, role;
  final Impact impact;
  final List<({String id, String name, bool paired})> properties;
  String get description => switch (impact) {
        Impact.remove =>
          "This household and its properties will be permanently deleted.",
        Impact.leave =>
          "You will leave this household. Other members keep their properties.",
        Impact.release =>
          "Release the paired edge in the desktop editor or add another Owner first.",
        Impact.transfer =>
          "Invite another Owner in the desktop editor and wait for them to accept.",
      };
}

class ActiveSession {
  const ActiveSession(
      this.id, this.client, this.current, this.created, this.expires);
  factory ActiveSession.parse(JsonMap s) {
    final client = _text(s["client"]);
    final current = s["current"];
    if (current is! bool) _invalid();
    return ActiveSession(
        _text(s["id"]),
        {"mobile", "browser", "desktop"}.contains(client) ? client : "unknown",
        current,
        _instant(s["created_at"]),
        _instant(s["expires_at"]));
  }
  final String id, client, created, expires;
  final bool current;
}

class Account {
  const Account(this.id, this.email, this.created, this.review,
      this.memberships, this.sessions);

  factory Account.parse(JsonMap data) {
    final sessions = _rows(data["sessions"]).map(ActiveSession.parse).toList();
    if (sessions.where((s) => s.current).length != 1 ||
        sessions.map((s) => s.id).toSet().length != sessions.length) {
      _invalid();
    }
    return Account(
        _text(data["id"]),
        _text(data["email"]),
        _instant(data["created_at"]),
        _text(data["review"]),
        _rows(data["households"]).map(Membership.parse).toList(),
        sessions);
  }
  final String id, email, created, review;
  final List<Membership> memberships;
  final List<ActiveSession> sessions;
  bool get blocked => memberships
      .any((m) => m.impact == Impact.release || m.impact == Impact.transfer);

  // Export the same allowlist as the desktop app. Never serialize session IDs,
  // confirmation material or arbitrary fields returned by a self-hosted server.
  Future<String?> export(
      AccountClient api, bool Function(int) keepGoing) async {
    String? before;
    final seen = <String>{};
    final activity = <JsonMap>[];
    do {
      if (!keepGoing(activity.length)) return null;
      final page = await api.activity(before);
      if (!keepGoing(activity.length)) return null;
      if (page["id"] != id ||
          page["review"] != review ||
          !page.containsKey("before")) {
        _invalid();
      }
      final rows = _rows(page["activity"]);
      if (rows.length > 500 || rows.length + activity.length > 100000) {
        _invalid();
      }
      for (final row in rows) {
        activity.add({
          "action": _text(row["action"]),
          "occurredAt": _instant(row["occurred_at"]),
          "homeId": row["home_id"] == null ? null : _text(row["home_id"]),
        });
      }
      before = page["before"] == null ? null : _text(page["before"]);
      if (before != null && (!seen.add(before) || rows.isEmpty)) _invalid();
    } while (before != null);
    return const JsonEncoder.withIndent("  ").convert({
      "format": "lumensight-account-v1",
      "id": id,
      "email": email,
      "createdAt": created,
      "households": [
        for (final m in memberships)
          {
            "id": m.id,
            "name": m.name,
            "role": m.role,
            "properties": [
              for (final p in m.properties)
                {"id": p.id, "name": p.name, "paired": p.paired}
            ]
          }
      ],
      "sessions": [
        for (final s in sessions)
          {
            "client": s.client,
            "createdAt": s.created,
            "expiresAt": s.expires,
            "current": s.current,
          }
      ],
      "activity": activity,
    });
  }
}
