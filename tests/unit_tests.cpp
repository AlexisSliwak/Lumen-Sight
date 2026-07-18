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
