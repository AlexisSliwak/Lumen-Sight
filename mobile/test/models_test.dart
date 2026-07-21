import "package:flutter_test/flutter_test.dart";
import "package:light_engine_capture/src/models.dart";

void main() {
  test("runtime models accept the protocol-v2 JSON field names", () {
    final snapshot = HomeRuntimeSnapshot.fromJson(
      <String, Object?>{
        "home_id": "home-1",
        "lifecycle": "shadow",
        "world_revision": 8,
        "config_revision": 5,
        "event_sequence": 91,
        "edge": <String, Object?>{
          "edge_id": "edge-1",
          "connected": true,
          "observed_at_unix_ms": 1000,
        },
        "cameras": <Object?>[
          <String, Object?>{
            "camera_id": "camera-1",
            "name": "Entry",
            "connection": "online",
            "calibrated": true,
            "cloud_inference_enabled": false,
            "cloud_inference_active": false,
          },
        ],
        "lights": <Object?>[
          <String, Object?>{
            "light_id": "light-1",
            "name": "Porch",
            "reported": "on",
            "desired_on": false,
            "connected": true,
            "override_mode": "external_override",
            "outside": true,
            "inferred_occupancy_eligible": false,
            "zone_ids": <Object?>["porch-zone"],
          },
        ],
        "occupancy": <Object?>[
          <String, Object?>{
            "section_id": "yard",
            "name": "Yard",
            "count": 2,
            "confidence": "uncertain",
            "classification": "outdoor_property",
            "inferred_occupancy_enabled": false,
          },
        ],
      },
    );

    expect(snapshot.lifecycle, HomeLifecycle.shadow);
    expect(snapshot.edge.online, isTrue);
    expect(snapshot.cameras.single.state, CameraConnectionState.online);
    expect(snapshot.lights.single.displayName, "Porch");
    expect(
      snapshot.lights.single.classification,
      LightClassification.outdoorProperty,
    );
    expect(snapshot.lights.single.mode, AutomationMode.externalOverride);
    expect(snapshot.sections.single.uncertain, isTrue);
    expect(snapshot.sections.single.outdoor, isTrue);
  });
}
