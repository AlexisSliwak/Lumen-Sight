import "package:fixnum/fixnum.dart";
import "package:flutter_test/flutter_test.dart";
import "package:light_engine_capture/src/generated/lumen_v2.pb.dart" as pb;
import "package:light_engine_capture/src/models.dart";
import "package:light_engine_capture/src/protocol_v2.dart";

pb.RuntimeSnapshot snapshot(int sequence) => pb.RuntimeSnapshot(
      homeId: "home-binary",
      worldRevision: Int64(17),
      configRevision: Int64(8),
      eventSequence: Int64(sequence),
      lifecycle: pb.HomeLifecycle.HOME_LIFECYCLE_SHADOW,
      edge: pb.EdgeStatus(
        homeId: "home-binary",
        edgeId: "edge-1",
        connected: true,
        activeLease: true,
        version: "0.9.0",
        observedAtUnixMs: Int64(1700000000000),
        diagnostic: "online",
      ),
      cameras: <pb.CameraStatus>[
        pb.CameraStatus(
          homeId: "home-binary",
          cameraId: "camera-entry",
          name: "Entry",
          connection: pb.CameraConnectionState.CAMERA_CONNECTION_STATE_DEGRADED,
          calibrated: true,
          cloudInferenceEnabled: true,
          cloudInferenceActive: true,
          observedAtUnixMs: Int64(1700000000100),
          diagnostic: "cloud fallback active",
        ),
      ],
      occupancy: <pb.SectionOccupancy>[
        pb.SectionOccupancy(
          homeId: "home-binary",
          sectionId: "section-backyard",
          name: "Backyard",
          count: 2,
          confidence: pb.SectionOccupancyConfidence
              .SECTION_OCCUPANCY_CONFIDENCE_UNCERTAIN,
          classification:
              pb.SectionClassification.SECTION_CLASSIFICATION_OUTDOOR_PROPERTY,
          inferredOccupancyEnabled: true,
        ),
      ],
      lights: <pb.LightRuntimeState>[
        pb.LightRuntimeState(
          homeId: "home-binary",
          lightId: "light-patio",
          name: "Patio",
          desiredOn: true,
          reported: pb.ReportedLightState.REPORTED_LIGHT_STATE_ON,
          overrideMode: pb.LightOverrideMode.LIGHT_OVERRIDE_MODE_AUTO,
          connected: true,
          lastReason: "blind_occupancy",
          observedAtUnixMs: Int64(1700000000200),
          zoneIds: <String>["zone-patio"],
          outside: true,
          inferredOccupancyEligible: true,
        ),
      ],
    );

List<int> snapshotFrame(int sequence) => pb.LiveEnvelope(
      homeId: "home-binary",
      sequence: Int64(sequence),
      runtimeSnapshot: snapshot(sequence),
    ).writeToBuffer();

List<int> eventFrame(int sequence) => pb.LiveEnvelope(
      homeId: "home-binary",
      sequence: Int64(sequence),
      runtimeEvent: pb.RuntimeEvent(
        homeId: "home-binary",
        sequence: Int64(sequence),
        worldRevision: Int64(17),
        configRevision: Int64(8),
        emittedAtUnixMs: Int64(1700000000300),
        kind: "camera.changed",
        snapshot: snapshot(sequence),
      ),
    ).writeToBuffer();

void main() {
  test("binary protobuf snapshots decode with exact scope and revisions", () {
    final state = ProtobufRuntimeStreamState(
      homeId: "home-binary",
      afterSequence: 40,
    );
    final bytes = snapshotFrame(41);
    expect(bytes.first, isNot("{".codeUnitAt(0)));
    final result = state.accept(bytes);
    final decoded = result.snapshot;
    expect(decoded, isNotNull);
    expect(decoded!.homeId, "home-binary");
    expect(decoded.lifecycle, HomeLifecycle.shadow);
    expect(decoded.worldRevision, 17);
    expect(decoded.configRevision, 8);
    expect(decoded.eventSequence, 41);
    expect(decoded.edge.edgeId, "edge-1");
    expect(decoded.cameras.single.id, "camera-entry");
    expect(decoded.cameras.single.state, CameraConnectionState.degraded);
    expect(decoded.cameras.single.cloudFallbackActive, isTrue);
    expect(decoded.sections.single.count, 2);
    expect(decoded.sections.single.uncertain, isTrue);
    expect(decoded.sections.single.outdoor, isTrue);
    expect(decoded.lights.single.reported, ReportedLightState.on);
    expect(decoded.lights.single.desiredOn, isTrue);
    expect(decoded.lights.single.classification,
        LightClassification.outdoorProperty);
  });

  test("runtime events apply exactly once and sequence gaps force resync", () {
    final state = ProtobufRuntimeStreamState(
      homeId: "home-binary",
      afterSequence: 41,
    );
    final applied = state.accept(eventFrame(42));
    expect(applied.requiresResync, isFalse);
    expect(applied.snapshot?.eventSequence, 42);
    expect(state.sequence, 42);

    final duplicate = state.accept(eventFrame(42));
    expect(duplicate.snapshot, isNull);
    expect(duplicate.requiresResync, isFalse);

    final gap = state.accept(eventFrame(44));
    expect(gap.requiresResync, isTrue);
    expect(gap.snapshot, isNull);
    expect(state.sequence, 42);

    state.replaceWith(HomeRuntimeSnapshot(
      homeId: "home-binary",
      lifecycle: HomeLifecycle.shadow,
      worldRevision: 18,
      configRevision: 9,
      eventSequence: 44,
      edge: const EdgeStatus(
        edgeId: "edge-1",
        online: true,
        state: "online",
      ),
      cameras: const <CameraStatus>[],
      lights: const <LightRuntimeState>[],
      sections: const <SectionOccupancy>[],
    ));
    expect(state.sequence, 44);
  });

  test("the negotiated runtime stream rejects JSON text frames", () {
    final state = ProtobufRuntimeStreamState(
      homeId: "home-binary",
      afterSequence: 0,
    );
    expect(
      () => state.accept('{"snapshot":{}}'),
      throwsA(isA<RuntimeProtocolException>()),
    );
  });
}
