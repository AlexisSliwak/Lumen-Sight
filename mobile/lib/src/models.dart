import "dart:convert";

typedef JsonMap = Map<String, Object?>;

enum HomeLifecycle { draft, shadow, active, degraded }

enum HouseholdRole { owner, manager, viewer }

enum CameraConnectionState {
  discovering,
  connecting,
  online,
  degraded,
  offline,
  authError,
}

enum ReportedLightState { on, off, unknown, unavailable }

enum AutomationMode { auto, forcedOn, forcedOff, externalOverride }

enum LightClassification { indoor, outdoorProperty }

enum CaptureDepthMode { metric, estimated, unavailable }

T _enumValue<T>(String? value, Map<String, T> values, T fallback) =>
    values[value] ?? fallback;

String _string(JsonMap json, String key, [String fallback = ""]) =>
    json[key] is String ? json[key]! as String : fallback;

int _integer(JsonMap json, String key, [int fallback = 0]) =>
    json[key] is num ? (json[key]! as num).toInt() : fallback;

bool _boolean(JsonMap json, String key, [bool fallback = false]) =>
    json[key] is bool ? json[key]! as bool : fallback;

List<String> _strings(JsonMap json, String key) =>
    (json[key] as List<Object?>? ?? const <Object?>[])
        .whereType<String>()
        .toList(growable: false);

JsonMap decodeObject(String body) {
  final value = jsonDecode(body);
  if (value is! Map<String, Object?>) {
    throw const FormatException("Expected a JSON object");
  }
  return value;
}

List<JsonMap> decodeObjectList(Object? value) {
  if (value is! List<Object?>) return const <JsonMap>[];
  return value.whereType<Map<String, Object?>>().toList(growable: false);
}

class AuthStep {
  const AuthStep.authenticated() : challengeId = null;
  const AuthStep.totpRequired(this.challengeId);

  final String? challengeId;
  bool get requiresTotp => challengeId != null;
}

class HomeSummary {
  const HomeSummary({
    required this.id,
    required this.name,
    required this.lifecycle,
    required this.role,
    required this.edgeOnline,
  });

  factory HomeSummary.fromJson(JsonMap json) => HomeSummary(
        id: _string(json, "home_id", _string(json, "id")),
        name: _string(json, "name", "Unnamed property"),
        lifecycle: _enumValue(
          _string(json, "lifecycle"),
          const {
            "draft": HomeLifecycle.draft,
            "shadow": HomeLifecycle.shadow,
            "active": HomeLifecycle.active,
            "degraded": HomeLifecycle.degraded,
          },
          HomeLifecycle.degraded,
        ),
        role: _enumValue(
          _string(json, "role"),
          const {
            "owner": HouseholdRole.owner,
            "manager": HouseholdRole.manager,
            "viewer": HouseholdRole.viewer,
          },
          HouseholdRole.viewer,
        ),
        edgeOnline: _boolean(json, "edge_online"),
      );

  final String id;
  final String name;
  final HomeLifecycle lifecycle;
  final HouseholdRole role;
  final bool edgeOnline;
}

class EdgeStatus {
  const EdgeStatus({
    required this.edgeId,
    required this.online,
    required this.state,
    this.lastSeen,
  });

  factory EdgeStatus.fromJson(JsonMap json) => EdgeStatus(
        edgeId: _string(json, "edge_id"),
        online: _boolean(json, "online", _boolean(json, "connected")),
        state: _string(json, "state", "unpaired"),
        lastSeen: _dateTime(
          json,
          isoKey: "last_seen",
          millisecondsKey: "observed_at_unix_ms",
        ),
      );

  final String edgeId;
  final bool online;
  final String state;
  final DateTime? lastSeen;
}

class CameraStatus {
  const CameraStatus({
    required this.id,
    required this.name,
    required this.state,
    required this.calibrated,
    required this.cloudFallbackEnabled,
    required this.cloudFallbackActive,
    this.detail,
  });

  factory CameraStatus.fromJson(JsonMap json) => CameraStatus(
        id: _string(json, "camera_id", _string(json, "id")),
        name: _string(json, "name", "Camera"),
        state: _enumValue(
          _string(json, "state", _string(json, "connection")),
          const {
            "discovering": CameraConnectionState.discovering,
            "connecting": CameraConnectionState.connecting,
            "online": CameraConnectionState.online,
            "degraded": CameraConnectionState.degraded,
            "offline": CameraConnectionState.offline,
            "auth_error": CameraConnectionState.authError,
          },
          CameraConnectionState.offline,
        ),
        calibrated: _boolean(json, "calibrated"),
        cloudFallbackEnabled: _boolean(
          json,
          "cloud_fallback_enabled",
          _boolean(json, "cloud_inference_enabled"),
        ),
        cloudFallbackActive: _boolean(
          json,
          "cloud_fallback_active",
          _boolean(json, "cloud_inference_active"),
        ),
        detail: _string(json, "detail", _string(json, "diagnostic")).isEmpty
            ? null
            : _string(json, "detail", _string(json, "diagnostic")),
      );

  final String id;
  final String name;
  final CameraConnectionState state;
  final bool calibrated;
  final bool cloudFallbackEnabled;
  final bool cloudFallbackActive;
  final String? detail;
}

class LightRuntimeState {
  const LightRuntimeState({
    required this.id,
    required this.displayName,
    required this.reported,
    required this.desiredOn,
    required this.connected,
    required this.mode,
    required this.classification,
    required this.inferredOccupancyEligible,
    required this.zoneNames,
    required this.lastReason,
    this.observedAt,
  });

  factory LightRuntimeState.fromJson(JsonMap json) => LightRuntimeState(
        id: _string(json, "light_id", _string(json, "fixture_id")),
        displayName: _string(
          json,
          "display_name",
          _string(json, "name", "Light"),
        ),
        reported: _enumValue(
          _string(json, "reported"),
          const {
            "on": ReportedLightState.on,
            "off": ReportedLightState.off,
            "unknown": ReportedLightState.unknown,
            "unavailable": ReportedLightState.unavailable,
          },
          ReportedLightState.unknown,
        ),
        desiredOn: _boolean(json, "desired_on"),
        connected: _boolean(json, "connected"),
        mode: _enumValue(
          _string(json, "mode", _string(json, "override_mode")),
          const {
            "auto": AutomationMode.auto,
            "forced_on": AutomationMode.forcedOn,
            "forced_off": AutomationMode.forcedOff,
            "external_override": AutomationMode.externalOverride,
          },
          AutomationMode.auto,
        ),
        classification: _boolean(json, "outside")
            ? LightClassification.outdoorProperty
            : _enumValue(
                _string(json, "classification"),
                const {
                  "indoor": LightClassification.indoor,
                  "outdoor_property": LightClassification.outdoorProperty,
                },
                LightClassification.indoor,
              ),
        inferredOccupancyEligible:
            _boolean(json, "inferred_occupancy_eligible"),
        zoneNames: _strings(json, "zone_names").isNotEmpty
            ? _strings(json, "zone_names")
            : _strings(json, "zone_ids"),
        lastReason: _string(json, "last_reason", "none"),
        observedAt: _dateTime(
          json,
          isoKey: "observed_at",
          millisecondsKey: "observed_at_unix_ms",
        ),
      );

  final String id;
  final String displayName;
  final ReportedLightState reported;
  final bool desiredOn;
  final bool connected;
  final AutomationMode mode;
  final LightClassification classification;
  final bool inferredOccupancyEligible;
  final List<String> zoneNames;
  final String lastReason;
  final DateTime? observedAt;
}

class SectionOccupancy {
  const SectionOccupancy({
    required this.sectionId,
    required this.name,
    required this.count,
    required this.uncertain,
    required this.outdoor,
    required this.inferredOccupancyEnabled,
  });

  factory SectionOccupancy.fromJson(JsonMap json) => SectionOccupancy(
        sectionId: _string(json, "section_id"),
        name: _string(json, "name", "Section"),
        count: _integer(json, "count"),
        uncertain: _boolean(json, "uncertain") ||
            _string(json, "confidence") == "uncertain",
        outdoor: _string(json, "classification") == "outdoor_property",
        inferredOccupancyEnabled: _boolean(json, "inferred_occupancy_enabled"),
      );

  final String sectionId;
  final String name;
  final int count;
  final bool uncertain;
  final bool outdoor;
  final bool inferredOccupancyEnabled;
}

class HomeRuntimeSnapshot {
  const HomeRuntimeSnapshot({
    required this.homeId,
    required this.lifecycle,
    required this.worldRevision,
    required this.configRevision,
    required this.eventSequence,
    required this.edge,
    required this.cameras,
    required this.lights,
    required this.sections,
  });

  factory HomeRuntimeSnapshot.fromJson(JsonMap json) => HomeRuntimeSnapshot(
        homeId: _string(json, "home_id"),
        lifecycle: _enumValue(
          _string(json, "lifecycle"),
          const {
            "draft": HomeLifecycle.draft,
            "shadow": HomeLifecycle.shadow,
            "active": HomeLifecycle.active,
            "degraded": HomeLifecycle.degraded,
          },
          HomeLifecycle.degraded,
        ),
        worldRevision: _integer(json, "world_revision"),
        configRevision: _integer(json, "config_revision"),
        eventSequence: _integer(json, "event_sequence"),
        edge: EdgeStatus.fromJson(
          json["edge"] is JsonMap
              ? json["edge"]! as JsonMap
              : <String, Object?>{},
        ),
        cameras: decodeObjectList(json["cameras"])
            .map(CameraStatus.fromJson)
            .toList(growable: false),
        lights: decodeObjectList(json["lights"])
            .map(LightRuntimeState.fromJson)
            .toList(growable: false),
        sections: decodeObjectList(json["occupancy"])
            .map(SectionOccupancy.fromJson)
            .toList(growable: false),
      );

  final String homeId;
  final HomeLifecycle lifecycle;
  final int worldRevision;
  final int configRevision;
  final int eventSequence;
  final EdgeStatus edge;
  final List<CameraStatus> cameras;
  final List<LightRuntimeState> lights;
  final List<SectionOccupancy> sections;
}

class CaptureCapabilities {
  const CaptureCapabilities({
    required this.cameraAvailable,
    required this.poseTrackingAvailable,
    required this.depthMode,
    required this.platform,
    this.reason,
  });

  factory CaptureCapabilities.fromJson(JsonMap json) => CaptureCapabilities(
        cameraAvailable: _boolean(json, "camera_available"),
        poseTrackingAvailable: _boolean(json, "pose_tracking_available"),
        depthMode: _enumValue(
          _string(json, "depth_mode"),
          const {
            "metric": CaptureDepthMode.metric,
            "estimated": CaptureDepthMode.estimated,
            "unavailable": CaptureDepthMode.unavailable,
          },
          CaptureDepthMode.unavailable,
        ),
        platform: _string(json, "platform", "unknown"),
        reason:
            _string(json, "reason").isEmpty ? null : _string(json, "reason"),
      );

  final bool cameraAvailable;
  final bool poseTrackingAvailable;
  final CaptureDepthMode depthMode;
  final String platform;
  final String? reason;

  bool get canCapture => cameraAvailable;
}

String automationModeWire(AutomationMode mode) => switch (mode) {
      AutomationMode.auto => "auto",
      AutomationMode.forcedOn => "forced_on",
      AutomationMode.forcedOff => "forced_off",
      AutomationMode.externalOverride => "external_override",
    };

String lightClassificationWire(LightClassification value) => switch (value) {
      LightClassification.indoor => "indoor",
      LightClassification.outdoorProperty => "outdoor_property",
    };

DateTime? _dateTime(
  JsonMap json, {
  required String isoKey,
  required String millisecondsKey,
}) {
  final iso = _string(json, isoKey);
  if (iso.isNotEmpty) return DateTime.tryParse(iso);
  final milliseconds = json[millisecondsKey];
  return milliseconds is num && milliseconds.toInt() > 0
      ? DateTime.fromMillisecondsSinceEpoch(
          milliseconds.toInt(),
          isUtc: true,
        )
      : null;
}
