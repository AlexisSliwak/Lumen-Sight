import "generated/lumen_v2.pb.dart" as pb;
import "models.dart";

const lumenLiveProtobufSubprotocol = "lumen.v2.protobuf";

class RuntimeProtocolException implements Exception {
  const RuntimeProtocolException(this.message);

  final String message;

  @override
  String toString() => message;
}

class RuntimeStreamFrame {
  const RuntimeStreamFrame._({
    this.snapshot,
    this.requiresResync = false,
  });

  const RuntimeStreamFrame.snapshot(HomeRuntimeSnapshot value)
      : this._(snapshot: value);

  const RuntimeStreamFrame.resync() : this._(requiresResync: true);

  const RuntimeStreamFrame.ignored() : this._();

  final HomeRuntimeSnapshot? snapshot;
  final bool requiresResync;
}

class ProtobufRuntimeStreamState {
  ProtobufRuntimeStreamState({
    required this.homeId,
    required int afterSequence,
  }) : _sequence = afterSequence;

  final String homeId;
  int _sequence;

  int get sequence => _sequence;

  void replaceWith(HomeRuntimeSnapshot snapshot) {
    if (snapshot.homeId != homeId) {
      throw const RuntimeProtocolException(
        "A runtime snapshot was scoped to the wrong home.",
      );
    }
    _sequence = snapshot.eventSequence;
  }

  RuntimeStreamFrame accept(Object? frame) {
    if (frame is! List<int>) {
      throw const RuntimeProtocolException(
        "The protocol-v2 runtime stream requires binary protobuf frames.",
      );
    }
    final pb.LiveEnvelope envelope;
    try {
      envelope = pb.LiveEnvelope.fromBuffer(frame);
    } catch (_) {
      throw const RuntimeProtocolException(
        "The runtime stream returned an invalid protobuf envelope.",
      );
    }
    if (envelope.homeId != homeId) {
      throw const RuntimeProtocolException(
        "A runtime event was scoped to the wrong home.",
      );
    }
    switch (envelope.whichPayload()) {
      case pb.LiveEnvelope_Payload.ready:
        if (envelope.ready.homeId != homeId) {
          throw const RuntimeProtocolException(
            "The runtime ready frame was scoped to the wrong home.",
          );
        }
        return const RuntimeStreamFrame.ignored();
      case pb.LiveEnvelope_Payload.resyncRequired:
        return const RuntimeStreamFrame.resync();
      case pb.LiveEnvelope_Payload.runtimeSnapshot:
        final snapshot = _snapshot(envelope.runtimeSnapshot);
        if (envelope.sequence.toInt() != snapshot.eventSequence) {
          throw const RuntimeProtocolException(
            "The runtime snapshot sequence is inconsistent.",
          );
        }
        if (snapshot.eventSequence <= _sequence) {
          return const RuntimeStreamFrame.ignored();
        }
        _sequence = snapshot.eventSequence;
        return RuntimeStreamFrame.snapshot(snapshot);
      case pb.LiveEnvelope_Payload.runtimeEvent:
        final event = envelope.runtimeEvent;
        final eventSequence = event.sequence.toInt();
        if (event.homeId != homeId ||
            envelope.sequence.toInt() != eventSequence) {
          throw const RuntimeProtocolException(
            "The runtime event metadata is inconsistent.",
          );
        }
        if (eventSequence <= _sequence) {
          return const RuntimeStreamFrame.ignored();
        }
        if (eventSequence != _sequence + 1) {
          return const RuntimeStreamFrame.resync();
        }
        if (event.whichPayload() != pb.RuntimeEvent_Payload.snapshot) {
          return const RuntimeStreamFrame.resync();
        }
        final snapshot = _snapshot(event.snapshot);
        if (snapshot.eventSequence != eventSequence ||
            snapshot.worldRevision != event.worldRevision.toInt() ||
            snapshot.configRevision != event.configRevision.toInt()) {
          throw const RuntimeProtocolException(
            "The runtime event revision metadata is inconsistent.",
          );
        }
        _sequence = eventSequence;
        return RuntimeStreamFrame.snapshot(snapshot);
      case pb.LiveEnvelope_Payload.notSet:
        throw const RuntimeProtocolException(
          "The runtime protobuf envelope has no payload.",
        );
    }
  }

  HomeRuntimeSnapshot _snapshot(pb.RuntimeSnapshot value) {
    if (value.homeId != homeId) {
      throw const RuntimeProtocolException(
        "A runtime snapshot was scoped to the wrong home.",
      );
    }
    return HomeRuntimeSnapshot(
      homeId: value.homeId,
      lifecycle: switch (value.lifecycle) {
        pb.HomeLifecycle.HOME_LIFECYCLE_DRAFT => HomeLifecycle.draft,
        pb.HomeLifecycle.HOME_LIFECYCLE_SHADOW => HomeLifecycle.shadow,
        pb.HomeLifecycle.HOME_LIFECYCLE_ACTIVE => HomeLifecycle.active,
        _ => HomeLifecycle.degraded,
      },
      worldRevision: value.worldRevision.toInt(),
      configRevision: value.configRevision.toInt(),
      eventSequence: value.eventSequence.toInt(),
      edge: _edge(value.edge),
      cameras: value.cameras.map(_camera).toList(growable: false),
      lights: value.lights.map(_light).toList(growable: false),
      sections: value.occupancy.map(_occupancy).toList(growable: false),
    );
  }

  EdgeStatus _edge(pb.EdgeStatus value) => EdgeStatus(
        edgeId: value.edgeId,
        online: value.connected,
        state: value.diagnostic.isEmpty
            ? (value.connected ? "online" : "offline")
            : value.diagnostic,
        lastSeen: value.observedAtUnixMs.toInt() > 0
            ? DateTime.fromMillisecondsSinceEpoch(
                value.observedAtUnixMs.toInt(),
                isUtc: true,
              )
            : null,
      );

  CameraStatus _camera(pb.CameraStatus value) => CameraStatus(
        id: value.cameraId,
        name: value.name,
        state: switch (value.connection) {
          pb.CameraConnectionState.CAMERA_CONNECTION_STATE_DISCOVERING =>
            CameraConnectionState.discovering,
          pb.CameraConnectionState.CAMERA_CONNECTION_STATE_CONNECTING =>
            CameraConnectionState.connecting,
          pb.CameraConnectionState.CAMERA_CONNECTION_STATE_ONLINE =>
            CameraConnectionState.online,
          pb.CameraConnectionState.CAMERA_CONNECTION_STATE_DEGRADED =>
            CameraConnectionState.degraded,
          pb.CameraConnectionState.CAMERA_CONNECTION_STATE_AUTH_ERROR =>
            CameraConnectionState.authError,
          _ => CameraConnectionState.offline,
        },
        calibrated: value.calibrated,
        cloudFallbackEnabled: value.cloudInferenceEnabled,
        cloudFallbackActive: value.cloudInferenceActive,
        detail: value.diagnostic.isEmpty ? null : value.diagnostic,
      );

  LightRuntimeState _light(pb.LightRuntimeState value) => LightRuntimeState(
        id: value.lightId,
        displayName: value.name,
        reported: switch (value.reported) {
          pb.ReportedLightState.REPORTED_LIGHT_STATE_ON =>
            ReportedLightState.on,
          pb.ReportedLightState.REPORTED_LIGHT_STATE_OFF =>
            ReportedLightState.off,
          pb.ReportedLightState.REPORTED_LIGHT_STATE_UNAVAILABLE =>
            ReportedLightState.unavailable,
          _ => ReportedLightState.unknown,
        },
        desiredOn: value.desiredOn,
        connected: value.connected,
        mode: switch (value.overrideMode) {
          pb.LightOverrideMode.LIGHT_OVERRIDE_MODE_FORCED_ON =>
            AutomationMode.forcedOn,
          pb.LightOverrideMode.LIGHT_OVERRIDE_MODE_FORCED_OFF =>
            AutomationMode.forcedOff,
          pb.LightOverrideMode.LIGHT_OVERRIDE_MODE_EXTERNAL =>
            AutomationMode.externalOverride,
          _ => AutomationMode.auto,
        },
        classification: value.outside
            ? LightClassification.outdoorProperty
            : LightClassification.indoor,
        inferredOccupancyEligible: value.inferredOccupancyEligible,
        zoneNames: List<String>.unmodifiable(value.zoneIds),
        lastReason: value.lastReason.isEmpty ? "none" : value.lastReason,
        observedAt: value.observedAtUnixMs.toInt() > 0
            ? DateTime.fromMillisecondsSinceEpoch(
                value.observedAtUnixMs.toInt(),
                isUtc: true,
              )
            : null,
      );

  SectionOccupancy _occupancy(pb.SectionOccupancy value) => SectionOccupancy(
        sectionId: value.sectionId,
        name: value.name,
        count: value.count,
        uncertain: value.confidence ==
            pb.SectionOccupancyConfidence
                .SECTION_OCCUPANCY_CONFIDENCE_UNCERTAIN,
        outdoor: value.classification ==
            pb.SectionClassification.SECTION_CLASSIFICATION_OUTDOOR_PROPERTY,
        inferredOccupancyEnabled: value.inferredOccupancyEnabled,
      );
}
