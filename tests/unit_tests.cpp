#include "lumen/engine.hpp"

#include <cmath>
#include <exception>
#include <functional>
#include <iostream>
#include <map>
#include <stdexcept>
#include <string>
#include <vector>

namespace {

void require(bool condition, const std::string& message) {
    if (!condition) {
        throw std::runtime_error(message);
    }
}

void testSegmentAabb() {
    const lumen::Aabb box{{2.0, 0.0, 0.0}, {3.0, 1.0, 1.0}};
    const auto hit = lumen::segmentAabbHit({0.0, 0.5, 0.5}, {4.0, 0.5, 0.5}, box);
    require(hit.has_value(), "segment should intersect box");
    require(std::abs(*hit - 0.5) < 1e-9, "intersection should occur at t=0.5");
    require(!lumen::segmentAabbHit({0.0, 2.0, 0.5}, {4.0, 2.0, 0.5}, box),
            "parallel segment should miss box");
}

void testHysteresisDeadlineCancellation() {
    std::map<std::string, lumen::Zone> zones;
    zones.emplace("desk", lumen::Zone{
        "desk", {{4.0, 0.0, 0.0}, {5.0, 2.0, 1.0}},
        lumen::ZoneCategory::Task, 0, 3000,
        {}, {}, false,
    });
    lumen::StateController controller(zones);
    const std::map<std::string, double> multiplier{{"desk", 1.0}};

    auto commands = controller.observe(0, {"desk"}, multiplier);
    require(commands.size() == 1 && commands[0].on, "visible zone should turn on immediately");
    static_cast<void>(controller.observe(100, {}, multiplier));
    require(controller.state("desk") == lumen::LightState::PendingOff,
            "hidden zone should enter pending-off");
    require(controller.advanceBefore(3100).empty(), "deadline must not fire early");
    commands = controller.observe(3100, {"desk"}, multiplier);
    require(commands.empty(), "visibility at exact deadline should cancel turn-off");
    require(controller.state("desk") == lumen::LightState::On,
            "light should remain on at boundary");
}

void testHighestConfidenceCameraWins() {
    lumen::World world;
    world.cameras.emplace("a", lumen::Camera{"a", {0.0, 2.0, 0.0}});
    world.cameras.emplace("b", lumen::Camera{"b", {0.0, 2.0, 1.0}});
    world.zones.emplace("zone", lumen::Zone{
        "zone", {{4.0, 0.0, 0.0}, {5.0, 2.0, 1.0}},
        lumen::ZoneCategory::Task, 0, 1000,
        {}, {}, false,
    });
    lumen::SpatialEngine engine(world);
    const auto result = engine.processFrame(0, {
        {"a", "person", {2.0, 1.0, 0.5}, {1.0, 0.0, 0.0}, 0.4,
         lumen::Posture::Standing},
        {"b", "person", {2.1, 1.0, 0.5}, {1.0, 0.0, 0.0}, 0.9,
         lumen::Posture::Standing},
    });
    require(result.tracks.size() == 1, "nearby observations should deduplicate");
    require(result.tracks[0].sourceCamera == "b", "highest-confidence camera should win");
}

void testTransitiveCameraFusionPreservesElectionOrder() {
    lumen::World world;
    world.bounds = {{-2.0, 0.0, -2.0}, {8.0, 4.0, 8.0}};
    world.cameras.emplace("a", lumen::Camera{"a", {0.0, 2.0, 0.0}});
    world.cameras.emplace("b", lumen::Camera{"b", {0.0, 2.0, 0.2}});
    world.cameras.emplace("c", lumen::Camera{"c", {0.0, 2.0, 0.4}});
    lumen::SpatialEngine engine(world);

    const auto result = engine.processFrame(0, {
        {"a", "first", {2.0, 1.6, 2.0}, {1.0, 0.0, 0.0}, 0.8,
         lumen::Posture::Standing},
        {"b", "middle", {2.35, 1.6, 2.0}, {0.0, 0.0, 1.0}, 0.9,
         lumen::Posture::Standing},
        {"c", "last", {2.7, 1.6, 2.0}, {-1.0, 0.0, 0.0}, 0.9,
         lumen::Posture::Standing},
    });

    require(result.tracks.size() == 1,
            "transitively nearby observations should form one group");
    require(result.tracks.front().sourceCamera == "b"
                && result.tracks.front().actorHint == "middle",
            "the first highest-confidence observation should win a tie");
}

void testMirrorGhostRejected() {
    lumen::World world;
    world.cameras.emplace("cam", lumen::Camera{"cam", {1.0, 1.5, 1.0}});
    world.zones.emplace("zone", lumen::Zone{
        "zone", {{1.0, 0.0, 4.0}, {2.0, 2.0, 5.0}},
        lumen::ZoneCategory::Task, 0, 1000,
        {}, {}, false,
    });
    world.obstacles.emplace("mirror", lumen::Obstacle{
        "mirror", {{0.0, 0.0, 3.0}, {4.0, 3.0, 3.05}},
        lumen::Material::Mirror, false, true,
    });
    lumen::SpatialEngine engine(world);
    const auto result = engine.processFrame(0, {
        {"cam", "ghost", {1.0, 1.0, 5.0}, {0.0, 0.0, 1.0}, 0.99,
         lumen::Posture::Standing},
    });
    require(result.tracks.empty(), "observation behind mirror should be rejected");
    require(result.rejected.size() == 1
            && result.rejected[0].reason == "camera_ray_hits_mirror",
            "mirror rejection should be explained");
}

void testPartiallyVisibleZoneUsesVolumeSamples() {
    lumen::World world;
    world.bounds = {{-1.0, 0.0, 0.0}, {10.0, 3.0, 10.0}};
    world.cameras.emplace(
        "camera", lumen::Camera{"camera", {2.0, 2.0, 0.0}});
    world.zones.emplace("zone", lumen::Zone{
        "zone", {{6.0, 0.0, 4.0}, {8.0, 2.0, 6.0}},
        lumen::ZoneCategory::Task, 0, 1000,
        {}, {}, false,
    });
    world.obstacles.emplace("column", lumen::Obstacle{
        "column", {{4.0, 0.0, 4.8}, {5.0, 2.5, 5.2}},
        lumen::Material::Solid, false, true,
    });
    lumen::SpatialEngine engine(world);
    const auto result = engine.processFrame(0, {
        {"camera", "person", {2.0, 1.6, 5.0},
         {1.0, 0.0, 0.0}, 0.95,
         lumen::Posture::Standing},
    });
    require(
        result.visibleZones
            == std::vector<std::string>{"zone"},
        "visible zone corners should prevent center-only false negatives");
}

void testReevaluationClearsFrameLocalCarving() {
    lumen::World world;
    world.cameras.emplace(
        "camera", lumen::Camera{"camera", {1.0, 1.8, 5.0}});
    world.zones.emplace("zone", lumen::Zone{
        "zone", {{1.0, 0.0, 4.0}, {2.0, 2.5, 6.0}},
        lumen::ZoneCategory::Transit, 0, 1000,
        {}, {}, false,
    });
    world.obstacles.emplace("door", lumen::Obstacle{
        "door", {{4.0, 0.0, 4.4}, {4.2, 2.6, 5.6}},
        lumen::Material::Solid, true, true,
    });
    lumen::SpatialEngine engine(world);

    const auto observed = engine.processFrame(0, {
        {"camera", "person", {6.0, 1.5, 5.0}, {-1.0, 0.0, 0.0}, 0.9,
         lumen::Posture::Walking},
    });
    require(observed.visibleZones == std::vector<std::string>{"zone"}
                && engine.corridors().size() == 1,
            "dynamic occlusion proof should carve only its observation frame");

    const auto reevaluated = engine.reevaluate(100);
    require(reevaluated.visibleZones.empty() && engine.corridors().empty(),
            "reevaluation without new observations must discard stale carving");
}

lumen::World blindSectionWorld(
    bool outdoor = false,
    bool inferredOutdoorFixture = false,
    lumen::Millis outdoorExpiryMs = 600'000) {
    lumen::World world;
    world.bounds = {{-1.0, 0.0, -1.0}, {10.0, 3.0, 5.0}};
    world.cameras.emplace(
        "cam-a", lumen::Camera{"cam-a", {0.0, 2.0, 2.0}});
    world.cameras.emplace(
        "cam-b", lumen::Camera{"cam-b", {0.0, 2.5, 2.0}});

    lumen::Section hall;
    hall.id = "hall";
    hall.name = "Hall";
    hall.polygon = {
        {0.0, 0.0, 0.0},
        {4.0, 0.0, 0.0},
        {4.0, 0.0, 4.0},
        {0.0, 0.0, 4.0},
    };
    hall.minY = 0.0;
    hall.maxY = 3.0;
    hall.confirmed = true;
    world.sections.emplace(hall.id, hall);

    lumen::Section blind;
    blind.id = "room";
    blind.name = outdoor ? "Backyard" : "Blind room";
    blind.polygon = {
        {4.0, 0.0, 0.0},
        {8.0, 0.0, 0.0},
        {8.0, 0.0, 4.0},
        {4.0, 0.0, 4.0},
    };
    blind.minY = 0.0;
    blind.maxY = 3.0;
    blind.kind = outdoor
        ? lumen::SectionKind::OutdoorProperty
        : lumen::SectionKind::Indoor;
    blind.coverage = lumen::SectionCoverage::Blind;
    blind.occupancyPolicy =
        lumen::OccupancyPolicy::InferFromPortals;
    blind.confirmed = true;
    blind.outdoorExpiryMs = outdoorExpiryMs;
    world.sections.emplace(blind.id, blind);

    world.portals.emplace("enter", lumen::Portal{
        "enter",
        "hall",
        "room",
        {{3.9, 0.0, 0.0}, {4.1, 3.0, 4.0}},
        {},
        true,
    });
    world.portals.emplace("leave", lumen::Portal{
        "leave",
        "room",
        "hall",
        {{3.9, 0.0, 0.0}, {4.1, 3.0, 4.0}},
        {},
        true,
    });
    world.portals.emplace("property-exit", lumen::Portal{
        "property-exit",
        "room",
        "",
        {{7.9, 0.0, 0.0}, {8.1, 3.0, 4.0}},
        {},
        true,
    });

    lumen::Zone zone;
    zone.id = "blind-zone";
    zone.bounds = {{6.0, 0.0, 1.0}, {7.0, 2.0, 3.0}};
    zone.offDelayMs = 1000;
    zone.sectionId = "room";
    zone.fixtureIds = {"fixture"};
    zone.confirmed = true;
    world.zones.emplace(zone.id, zone);

    lumen::LightFixture fixture;
    fixture.id = "fixture";
    fixture.displayName = outdoor ? "Backyard light" : "Room light";
    fixture.entityBindingId = "light.fixture";
    fixture.location = outdoor
        ? lumen::FixtureLocation::Outdoor
        : lumen::FixtureLocation::Indoor;
    fixture.zoneIds = {"blind-zone"};
    fixture.inferredOccupancyEligible =
        !outdoor || inferredOutdoorFixture;
    fixture.managed = true;
    world.fixtures.emplace(fixture.id, fixture);
    return world;
}

void testBlindOccupancyCountsAndDuplicateEvidence() {
    lumen::SpatialEngine engine(blindSectionWorld());
    static_cast<void>(engine.processFrame(0, {
        {"cam-a", "first", {3.4, 1.6, 1.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
        {"cam-a", "second", {3.4, 1.6, 3.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    }));
    const auto entered = engine.processFrame(100, {
        {"cam-a", "first-a", {4.4, 1.6, 1.0},
         {-1.0, 0.0, 0.0}, 0.8, lumen::Posture::Walking},
        {"cam-b", "first-b", {4.45, 1.6, 1.0},
         {-1.0, 0.0, 0.0}, 0.99, lumen::Posture::Walking},
        {"cam-a", "second", {4.4, 1.6, 3.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    });
    require(entered.tracks.size() == 2,
            "multi-camera observations should fuse before occupancy");
    require(entered.sectionOccupancy.at("room").count == 2,
            "two directed portal crossings should create two tokens");
    require(entered.occupiedZones
                == std::vector<std::string>{"blind-zone"},
            "blind occupancy should demand its section zones");
    require(engine.lightState("blind-zone") == lumen::LightState::On,
            "blind occupancy should turn the zone on");
    require(entered.commands.size() == 1
                && entered.commands.front().reason
                    == lumen::ActivationReason::BlindOccupancy,
            "blind occupancy commands should carry their reason");
    require(entered.fixtureStates.at("fixture").desiredOn,
            "an indoor managed fixture should follow blind occupancy");

    const auto oneLeft = engine.processFrame(300, {
        {"cam-a", "first", {3.4, 1.6, 1.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
        {"cam-a", "second", {4.4, 1.6, 3.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    });
    require(oneLeft.sectionOccupancy.at("room").count == 1,
            "one reverse crossing should consume one token");
    const auto allLeft = engine.processFrame(500, {
        {"cam-a", "second", {3.4, 1.6, 3.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    });
    require(allLeft.sectionOccupancy.at("room").count == 0,
            "the final reverse crossing should clear the blind section");
    require(engine.lightState("blind-zone")
                == lumen::LightState::PendingOff,
            "the final exit should enter the existing off delay");
    const auto late = engine.processFrame(400, {
        {"cam-a", "late", {4.4, 1.6, 1.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    });
    require(late.rejected.size() == 1
                && late.rejected.front().reason == "late_frame"
                && late.sectionOccupancy.at("room").count == 0,
            "late frames should be diagnosed without mutating occupancy");
}

void testIndoorUncertaintyPersistsAndRestores() {
    lumen::SpatialEngine engine(blindSectionWorld());
    static_cast<void>(engine.processFrame(0, {
        {"cam-a", "person", {3.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    }));
    static_cast<void>(engine.processFrame(100, {
        {"cam-a", "person", {4.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    }));
    const auto uncertain = engine.processFrame(2100, {});
    require(uncertain.sectionOccupancy.at("room").count == 1
                && uncertain.sectionOccupancy.at("room").uncertainCount == 1,
            "lost indoor occupancy should become uncertain and remain counted");
    require(engine.lightState("blind-zone") == lumen::LightState::On,
            "uncertain indoor occupancy should retain its light demand");

    const lumen::OccupancyCheckpoint checkpoint =
        engine.occupancyCheckpoint(2200);
    lumen::SpatialEngine restored(blindSectionWorld());
    restored.restoreOccupancy(checkpoint, 5000, 0);
    const auto restoredFrame = restored.reevaluate(0);
    require(restoredFrame.sectionOccupancy.at("room").count == 1
                && restoredFrame.sectionOccupancy.at("room").uncertainCount == 1,
            "restart should restore indoor tokens as uncertain");
    restored.clearOccupancy("room");
    require(restored.sectionOccupancy().at("room").count == 0,
            "operator reconciliation should clear section occupancy");

    static_cast<void>(engine.processFrame(2200, {
        {"cam-a", "reacquired", {4.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    }));
    const auto ambiguousExit = engine.processFrame(2300, {
        {"cam-a", "reacquired", {3.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    });
    require(ambiguousExit.sectionOccupancy.at("room").count == 0
                && ambiguousExit.sectionOccupancy.at("room").uncertain,
            "reacquisition should consume the oldest compatible token "
            "and mark an ambiguous section uncertain");
    engine.clearOccupancy("room");
    require(!engine.sectionOccupancy().at("room").uncertain,
            "operator reconciliation should clear section uncertainty");
}

void testOutdoorOptInExitAndExpiry() {
    lumen::SpatialEngine disabled(
        blindSectionWorld(true, false, 1000));
    static_cast<void>(disabled.processFrame(0, {
        {"cam-a", "person", {3.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    }));
    const auto disabledEntry = disabled.processFrame(100, {
        {"cam-a", "person", {4.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    });
    require(disabledEntry.sectionOccupancy.at("room").count == 1,
            "backyard entry should still be counted");
    require(disabledEntry.occupiedZones.empty()
                && !disabledEntry.fixtureStates.at("fixture").desiredOn,
            "outdoor fixtures should require explicit inferred occupancy opt-in");

    lumen::SpatialEngine enabled(
        blindSectionWorld(true, true, 1000));
    static_cast<void>(enabled.processFrame(0, {
        {"cam-a", "person", {3.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    }));
    const auto enabledEntry = enabled.processFrame(100, {
        {"cam-a", "person", {4.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    });
    require(enabledEntry.fixtureStates.at("fixture").desiredOn,
            "opted-in outdoor fixtures should follow backyard occupancy");
    const auto expired = enabled.reevaluate(1100);
    require(expired.sectionOccupancy.at("room").count == 0,
            "a missed outdoor exit should expire at its explicit deadline");
    require(enabled.lightState("blind-zone")
                == lumen::LightState::PendingOff,
            "outdoor expiry should use the zone off delay");

    lumen::SpatialEngine exited(
        blindSectionWorld(true, true, 10'000));
    static_cast<void>(exited.processFrame(0, {
        {"cam-a", "person", {3.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    }));
    static_cast<void>(exited.processFrame(100, {
        {"cam-a", "person", {4.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    }));
    static_cast<void>(exited.processFrame(300, {
        {"cam-a", "person", {5.6, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    }));
    static_cast<void>(exited.processFrame(500, {
        {"cam-a", "person", {6.8, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    }));
    static_cast<void>(exited.processFrame(700, {
        {"cam-a", "person", {7.6, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    }));
    const auto propertyExit = exited.processFrame(900, {
        {"cam-a", "person", {8.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    });
    require(propertyExit.sectionOccupancy.at("room").count == 0,
            "a confirmed property-exit crossing should clear immediately");
}

void testOccupancyCancelsOffDeadlineAndFixtureTelemetry() {
    lumen::World world = blindSectionWorld();
    lumen::SpatialEngine engine(world);
    const auto initial = engine.processFrame(0, {
        {"cam-a", "visible", {5.0, 1.6, 2.0},
         {1.0, 0.0, 0.0}, 0.9, lumen::Posture::Standing},
    });
    require(initial.fixtureStates.at("fixture").desiredOn
                && initial.fixtureStates.at("fixture").reported
                    == lumen::ReportedLightState::Unknown
                && !initial.fixtureStates.at("fixture").connected,
            "desired and reported fixture state must remain independent");
    static_cast<void>(engine.processFrame(100, {}));
    require(engine.lightState("blind-zone")
                == lumen::LightState::PendingOff,
            "lost direct visibility should schedule off");
    static_cast<void>(engine.processFrame(1000, {
        {"cam-a", "entering", {3.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    }));
    require(engine.advanceBefore(1100).empty(),
            "an exact off deadline must not advance early");
    const auto boundary = engine.processFrame(1100, {
        {"cam-a", "entering", {4.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    });
    require(boundary.commands.empty()
                && engine.lightState("blind-zone")
                    == lumen::LightState::On,
            "occupancy at the exact deadline should cancel off");

    engine.setFixtureReportedState(
        "fixture", lumen::ReportedLightState::On, 1200);
    require(engine.fixtureStates().at("fixture").connected,
            "acknowledged telemetry should mark a fixture connected");
    engine.setFixtureReportedState(
        "fixture", lumen::ReportedLightState::Off, 1300, false);
    const auto overridden = engine.reevaluate(1300);
    require(overridden.fixtureStates.at("fixture").automationMode
                == lumen::AutomationMode::ExternalOverride
                && !overridden.fixtureStates.at("fixture").desiredOn,
            "external Home Assistant changes should suspend automatic demand");
    engine.setFixtureAutomationMode(
        "fixture", lumen::AutomationMode::Auto);
    require(engine.reevaluate(1400)
                .fixtureStates.at("fixture").desiredOn,
            "Resume Auto should restore zone-derived desired state");
}

void testRejectedGhostCannotIncrementOccupancy() {
    lumen::World world = blindSectionWorld();
    world.obstacles.emplace("mirror", lumen::Obstacle{
        "mirror",
        {{3.8, 0.0, 0.0}, {3.85, 3.0, 4.0}},
        lumen::Material::Mirror,
        false,
        true,
    });
    lumen::SpatialEngine engine(world);
    static_cast<void>(engine.processFrame(0, {
        {"cam-a", "person", {3.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    }));
    const auto ghost = engine.processFrame(100, {
        {"cam-a", "ghost", {4.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.99, lumen::Posture::Walking},
    });
    require(ghost.rejected.size() == 1
                && ghost.sectionOccupancy.at("room").count == 0,
            "mirror ghosts must be rejected before portal counting");
}

void testUncalibratedManagedCameraRejected() {
    lumen::World world = blindSectionWorld();
    lumen::CameraDefinition camera;
    camera.id = "cam-a";
    camera.position = world.cameras.at("cam-a").position;
    world.cameraDefinitions.emplace(camera.id, camera);
    lumen::SpatialEngine engine(world);
    const auto result = engine.processFrame(0, {
        {"cam-a", "person", {3.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    });
    require(result.tracks.empty()
                && result.rejected.size() == 1
                && result.rejected.front().reason
                    == "uncalibrated_camera",
            "managed camera observations must wait for calibration");
}

} // namespace

int main() {
    const std::vector<std::pair<std::string, std::function<void()>>> tests{
        {"segment_aabb", testSegmentAabb},
        {"hysteresis_deadline_cancellation", testHysteresisDeadlineCancellation},
        {"highest_confidence_camera_wins", testHighestConfidenceCameraWins},
        {"transitive_camera_fusion_preserves_election_order",
         testTransitiveCameraFusionPreservesElectionOrder},
        {"mirror_ghost_rejected", testMirrorGhostRejected},
        {"partially_visible_zone_uses_volume_samples",
         testPartiallyVisibleZoneUsesVolumeSamples},
        {"reevaluation_clears_frame_local_carving",
         testReevaluationClearsFrameLocalCarving},
        {"blind_occupancy_counts_and_duplicate_evidence",
         testBlindOccupancyCountsAndDuplicateEvidence},
        {"indoor_uncertainty_persists_and_restores",
         testIndoorUncertaintyPersistsAndRestores},
        {"outdoor_opt_in_exit_and_expiry",
         testOutdoorOptInExitAndExpiry},
        {"occupancy_cancels_off_deadline_and_fixture_telemetry",
         testOccupancyCancelsOffDeadlineAndFixtureTelemetry},
        {"rejected_ghost_cannot_increment_occupancy",
         testRejectedGhostCannotIncrementOccupancy},
        {"uncalibrated_managed_camera_rejected",
         testUncalibratedManagedCameraRejected},
    };

    int failures{};
    for (const auto& [name, test] : tests) {
        try {
            test();
            std::cout << "[PASS] " << name << '\n';
        } catch (const std::exception& error) {
            ++failures;
            std::cerr << "[FAIL] " << name << ": " << error.what() << '\n';
        }
    }
    std::cout << tests.size() - static_cast<std::size_t>(failures)
              << '/' << tests.size() << " tests passed\n";
    return failures == 0 ? 0 : 1;
}
