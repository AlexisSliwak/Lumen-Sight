#include "lumen/engine.hpp"

#include <cmath>
#include <exception>
#include <functional>
#include <iostream>
#include <limits>
#include <map>
#include <memory>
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
    require(lumen::segmentAabbHit({2.0, 0.0, 1.0}, {2.0, -0.0, 1.0}, box) == 0.0,
            "a stationary point on a corner should hit immediately");
    require(!lumen::segmentAabbHit({1.0, 0.5, 0.5}, {1.0, 0.5, 0.5}, box),
            "a stationary point outside the box should miss");
    require(lumen::segmentAabbHit({4.0, 1.0, 0.5}, {0.0, 1.0, 0.5}, box) == 0.25,
            "travel along the high face should enter at the nearest reverse hit");

    for (const double step : {-1e-12, 1e-12}) {
        const double plane = step * 0.5;
        const lumen::Aabb sheet{{plane, -1.0, -1.0}, {plane, 1.0, 1.0}};
        require(lumen::segmentAabbHit({}, {step, 0, 0}, sheet) == 0.5,
                "an axis exactly at the tolerance should clip in either direction");
        require(!lumen::segmentAabbHit({}, {std::nextafter(step, 0.0), 0, 0}, sheet),
                "the next smaller step should use the parallel slab rule");
    }
}

void testDeadlineNumericBounds() {
    const auto maximum = std::numeric_limits<lumen::Millis>::max();
    lumen::Zone zone;
    zone.id = "zone";
    zone.onDelayMs = maximum;
    lumen::StateController delayed({{"zone", zone}});
    require(delayed.observe(1, {"zone"}, {}).empty(), "large on delay must not wrap");
    require(delayed.advanceBefore(maximum).empty(), "saturated deadline remains pending");
    require(delayed.settleAt(maximum).size() == 1, "saturated deadline settles at maximum");
    zone.onDelayMs = 0;
    zone.offDelayMs = maximum;
    for (double multiplier : {0.0, 1.0, 10.0, std::numeric_limits<double>::max()}) {
        lumen::StateController controller({{"zone", zone}});
        static_cast<void>(controller.observe(0, {"zone"}, {}));
        const auto commands = controller.observe(1, {}, {{"zone", multiplier}});
        require(commands.size() == (multiplier == 0.0 ? 1U : 0U),
                "scaled off delay must remain representable");
        if (multiplier > 0.0) {
            require(controller.observe(maximum, {"zone"}, {}).empty()
                        && controller.state("zone") == lumen::LightState::On,
                    "visibility at saturated off deadline still cancels transition");
        }
    }
    for (double invalid : {-1.0, std::numeric_limits<double>::infinity(),
                            std::numeric_limits<double>::quiet_NaN()}) {
        lumen::StateController controller({{"zone", zone}});
        static_cast<void>(controller.observe(0, {"zone"}, {}));
        bool rejected = false;
        try { static_cast<void>(controller.observe(1, {}, {{"zone", invalid}})); }
        catch (const std::invalid_argument&) { rejected = true; }
        require(rejected && controller.state("zone") == lumen::LightState::On,
                "invalid multiplier must reject before state mutation");
    }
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

void testFramesSettleEarlierDeadlines() {
    lumen::World world;
    world.cameras.emplace("cam", lumen::Camera{"cam", {0.0, 2.0, 0.0}});
    world.zones.emplace("zone", lumen::Zone{
        "zone", {{4.0, 0.0, 0.0}, {5.0, 2.0, 1.0}},
        lumen::ZoneCategory::Task, 0, 1000,
        {}, {}, false,
    });
    const std::vector<lumen::Observation> observations{
        {"cam", "person", {2.0, 1.0, 0.5}, {1.0, 0.0, 0.0}, 0.9,
         lumen::Posture::Standing},
    };
    lumen::SpatialEngine engine(world);
    static_cast<void>(engine.processFrame(0, observations));
    static_cast<void>(engine.processFrame(100, {}));
    const auto boundary = engine.processFrame(1100, observations);
    require(boundary.commands.empty()
                && engine.lightState("zone") == lumen::LightState::On,
            "a frame at the exact off deadline must cancel the transition");
    static_cast<void>(engine.processFrame(1200, {}));
    const auto late = engine.processFrame(1100, observations);
    require(late.commands.empty() && late.rejected.size() == 1,
            "late frames must not settle or cancel pending deadlines");
    const auto overdue = engine.processFrame(2201, observations);
    require(overdue.commands.size() == 2
                && !overdue.commands[0].on
                && overdue.commands[0].atMs == 2200
                && overdue.commands[1].on
                && overdue.commands[1].atMs == 2201,
            "direct frame callers must receive the elapsed off command "
            "before demand can turn the light back on");

    world.obstacles.emplace("wall", lumen::Obstacle{
        "wall", {{3.0, 0.0, 0.0}, {3.1, 3.0, 2.0}},
        lumen::Material::Solid, false, false,
    });
    lumen::SpatialEngine reevaluated(world);
    static_cast<void>(reevaluated.processFrame(0, observations));
    reevaluated.setObstacleActive("wall", true);
    static_cast<void>(reevaluated.reevaluate(100));
    reevaluated.setObstacleActive("wall", false);
    const auto reopened = reevaluated.reevaluate(1101);
    require(reopened.commands.size() == 2
                && !reopened.commands[0].on
                && reopened.commands[0].atMs == 1100
                && reopened.commands[1].on,
            "reevaluation must settle strictly earlier deadlines too");

    world.zones.at("zone").onDelayMs = 100;
    lumen::SpatialEngine delayed(world);
    static_cast<void>(delayed.processFrame(0, observations));
    const auto absent = delayed.processFrame(200, {});
    require(absent.commands.size() == 1
                && absent.commands.front().on
                && absent.commands.front().atMs == 100
                && delayed.lightState("zone")
                    == lumen::LightState::PendingOff,
            "an elapsed on deadline must settle before later loss of demand");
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

void testMirrorActivationAfterEngineCopy() {
    lumen::World world;
    world.bounds = {{0, 0, 0}, {12, 3, 10}};
    world.cameras.emplace("cam", lumen::Camera{"cam", {5, 2, 0}});
    world.zones.emplace("behind", lumen::Zone{
        "behind", {{3, 0, 2}, {4, 2.5, 4}}, lumen::ZoneCategory::Rest,
        0, 2000, {}, {}, false,
    });
    world.obstacles.emplace("mirror", lumen::Obstacle{
        "mirror", {{7.98, 0, 2}, {8.02, 3, 4}},
        lumen::Material::Mirror, false, false,
    });
    lumen::SpatialEngine original(std::move(world));
    const auto frame = original.processFrame(0, {
        {"cam", "person", {5, 1.5, 3}, {1, 0, 0}, 0.9,
         lumen::Posture::Standing},
    });
    require(frame.tracks.size() == 1 && frame.visibleZones.empty(),
            "inactive mirror must not expose a zone outside direct gaze");
    lumen::SpatialEngine copy = original;
    copy.setObstacleActive("mirror", true);
    require(copy.reevaluate(1).visibleZones == std::vector<std::string>{"behind"}
                && original.reevaluate(1).visibleZones.empty(),
            "each engine copy must use its own current mirror state");
    require(copy.sight("behind").reflection.has_value()
                && !original.sight("behind").reflection,
            "the legacy reflected path must have its own provenance");
    lumen::SpatialEngine direct = copy;
    const auto lookingAway = direct.processFrame(2, {
        {"cam", "person", {5, 0, 3}, {1, 0, 0}, 0.9, lumen::Posture::Standing,
            {lumen::SightPolicy::InView, {5, 1.5, 3}, 0.01}},
    });
    require(lookingAway.visibleZones.empty() && !direct.sight("behind").reflection,
            "a legacy mirror path cannot substitute for direct eye evidence");
    copy.setObstacleActive("mirror", false);
    require(copy.reevaluate(2).visibleZones.empty(),
            "deactivated mirror must stop providing reflected visibility");
}

lumen::World eyeWorld() {
    lumen::World world;
    world.bounds = {{0, -1, 0}, {10, 3, 10}};
    world.cameras.emplace("cam", lumen::Camera{"cam", {0.5, 2, 2}});
    world.zones.emplace("desk", lumen::Zone{
        "desk", {{5, 1.2, 1.5}, {6, 1.7, 2.5}}, lumen::ZoneCategory::Task,
        0, 250, {}, {}, true,
    });
    return world;
}

lumen::Observation eyeObservation(double height = 1.6, double error = 0.01) {
    return {"cam", "person", {2, 0, 2}, {}, 0.9, lumen::Posture::Standing,
            {lumen::SightPolicy::Reachable, {2, height, 2}, error}};
}

void testEyeCalibrationAndSupport() {
    auto world = eyeWorld();
    world.obstacles.emplace("floor", lumen::Obstacle{
        "floor", {{0, -0.1, 0}, {8, 0, 5}},
    });
    lumen::SpatialEngine engine(world);
    auto person = eyeObservation();
    const auto frame = engine.processFrame(0, {person});
    const auto& sight = engine.sight("desk");
    require(frame.tracks.size() == 1 && frame.tracks.front().position.y == 0
                && sight.origin && sight.origin->y == 1.6 && sight.target
                && sight.state == lumen::SightState::Clear
                && world.zones.at("desk").bounds.contains(*sight.target)
                && engine.directVisibleZoneTargets(frame.tracks.front()).contains("desk"),
            "tracking must retain a legal floor anchor and sight must use a real eye");
    person.position.y = -0.01;
    auto rejected = engine.processFrame(1, {person});
    require(rejected.tracks.empty() && rejected.rejected.at(0).reason == "inside_solid",
            "the floor exception cannot admit a contact inside a slab");
    person.position.y = -0.1;
    rejected = engine.processFrame(2, {person});
    require(rejected.tracks.empty() && rejected.rejected.at(0).reason == "inside_solid",
            "the underside of a slab cannot support a ground contact");
    world.obstacles.at("floor").material = lumen::Material::Mirror;
    require(lumen::SpatialEngine(world).processFrame(0, {eyeObservation()})
                .rejected.at(0).reason == "reflection_inside_mirror",
            "a mirror is not a support");
    world.obstacles.clear();
    world.obstacles.emplace("eye-mirror", lumen::Obstacle{
        "eye-mirror", {{1.1, 1.7, 1.9}, {1.2, 1.95, 2.1}},
        lumen::Material::Mirror, true,
    });
    const auto ghost = lumen::SpatialEngine(world).processFrame(0, {eyeObservation()});
    require(ghost.tracks.empty() && ghost.rejected.at(0).reason == "camera_ray_hits_mirror",
            "a valid floor ray cannot hide a reflected eye, including a dynamic mirror");
    world.obstacles.clear();
    lumen::CameraDefinition camera;
    camera.id = "cam";
    camera.position = world.cameras.at(camera.id).position;
    camera.focalX = camera.focalY = 300;
    camera.imageWidth = camera.imageHeight = 640;
    camera.calibration = lumen::CameraCalibrationState::Calibrated;
    camera.frustumBounds = {{0, 0, 0}, {5, 1.5, 5}};
    world.cameraDefinitions.emplace(camera.id, camera);
    const auto outside = lumen::SpatialEngine(world).processFrame(0, {eyeObservation()});
    require(outside.tracks.empty() && outside.rejected.at(0).reason == "outside_camera_frustum",
            "an eye outside an authored camera frustum cannot enter fusion");
}

void testEyeEvidenceValidation() {
    lumen::SpatialEngine engine(eyeWorld());
    const double nan = std::numeric_limits<double>::quiet_NaN();
    auto invalidOffset = eyeObservation();
    invalidOffset.eye.origin.x = 4.001;
    for (const auto& invalid : {eyeObservation(0.099), eyeObservation(2.501),
             eyeObservation(nan), eyeObservation(1.6, -0.01), eyeObservation(1.6, 0.251),
             eyeObservation(1.6, nan), invalidOffset}) {
        const auto frame = engine.processFrame(0, {invalid});
        require(frame.tracks.empty() && frame.rejected.at(0).reason == "invalid_eye_evidence"
                    && frame.commands.empty()
                    && engine.sight("desk").state == lumen::SightState::Uncertain,
                "invalid eye evidence must be rejected before it creates demand");
    }
    auto person = eyeObservation();
    person.eye.policy = lumen::SightPolicy::InView;
    require(engine.processFrame(1, {person}).rejected.at(0).reason == "non_finite_or_zero_vector",
            "the directional policy needs an explicit nonzero direction");
    person.eye = {lumen::SightPolicy::Unknown};
    person.gaze = {1, 0, 0};
    const auto unknown = engine.processFrame(2, {person});
    require(unknown.tracks.size() == 1 && unknown.visibleZones.empty()
                && !engine.sight("desk").origin
                && engine.directVisibleZoneTargets(unknown.tracks.front()).empty(),
            "a high body confidence and camera-like direction cannot substitute for eyes");
    const auto agreement = engine.processFrame(3, {person, eyeObservation(0.1, 0.0)});
    require(agreement.tracks.size() == 1 && agreement.visibleZones.size() == 1,
            "a lower eye boundary remains valid in the absence of a conflicting measurement");
    const auto upper = engine.processFrame(4, {eyeObservation(2.5, 0.25)});
    require(upper.tracks.size() == 1 && upper.visibleZones.size() == 1,
            "the declared upper height and error boundaries are inclusive");
    const auto late = engine.processFrame(3, {}, lumen::FrameCoverage::Incomplete);
    require(late.commands.empty() && engine.sight("desk").state == lumen::SightState::Clear,
            "a late loss marker must not overwrite an accepted witness");

    const auto conflicting = engine.processFrame(5, {
        eyeObservation(1.50, 0.10), eyeObservation(1.35, 0.10), eyeObservation(1.65, 0.10),
    });
    require(conflicting.tracks.size() == 1 && conflicting.visibleZones.empty()
                && engine.sight("desk").state == lumen::SightState::Uncertain,
            "matching the middle estimate is insufficient if the group has no common eye region");
}

void testEyesAcrossFloorsAndDynamicDoors() {
    auto world = eyeWorld();
    world.bounds.max.y = 6;
    world.cameras.emplace("upper", lumen::Camera{"upper", {0.5, 5, 2}});
    world.obstacles.emplace("upper-slab", lumen::Obstacle{
        "upper-slab", {{0, 2.8, 0}, {10, 3, 10}},
    });
    auto upper = world.zones.at("desk");
    upper.id = "upper-desk";
    upper.bounds.min.y += 3;
    upper.bounds.max.y += 3;
    world.zones.emplace(upper.id, upper);
    lumen::SpatialEngine engine(world);
    auto upstairs = eyeObservation(4.6);
    upstairs.position.y = 3;
    const auto below = engine.processFrame(0, {upstairs});
    require(below.tracks.empty() && below.rejected.at(0).reason == "inside_solid",
            "a lower camera cannot use support contact to see through the floor above it");
    upstairs.cameraId = "upper";
    const auto above = engine.processFrame(1, {upstairs});
    require(above.visibleZones == std::vector<std::string>{"upper-desk"}
                && engine.sight("desk").state == lumen::SightState::Blocked
                && engine.sight("desk").blockerId == "upper-slab",
            "a floor may support a local contact while blocking the lower room");

    world = eyeWorld();
    world.zones.at("desk").bounds = {{0.7, 1.8, 1.95}, {1, 2, 2.05}};
    world.obstacles.emplace("door", lumen::Obstacle{
        "door", {{1.5, 0, 0}, {1.55, 3, 4}}, lumen::Material::Solid, true,
    });
    lumen::SpatialEngine door(world);
    const auto transient = door.processFrame(0, {eyeObservation()});
    require(transient.visibleZones.size() == 1 && door.corridors().size() == 2,
            "camera-to-ground and camera-to-eye paths may independently carve a dynamic door");
    const auto reevaluated = door.reevaluate(100);
    require(door.corridors().empty() && reevaluated.visibleZones.empty()
                && door.sight("desk").blockerId == "door",
            "a scene-only reevaluation cannot reuse either observation corridor");
    const auto returned = door.processFrame(350, {eyeObservation()});
    require(returned.commands.empty() && door.lightState("desk") == lumen::LightState::On,
            "fresh eye evidence at the exact off deadline still cancels the transition");
    world.obstacles.at("door").dynamic = false;
    const auto staticWall = lumen::SpatialEngine(world).processFrame(0, {eyeObservation()});
    require(staticWall.rejected.at(0).reason == "camera_ray_occluded",
            "the same geometry as a static wall must never be carved");
    world.obstacles.at("door").bounds = {{2, 0, 0}, {2.1, 3, 4}};
    const auto boundary = lumen::SpatialEngine(world).processFrame(0, {eyeObservation()});
    require(boundary.rejected.at(0).reason == "inside_solid",
            "the vertical edge of a wall must not receive the floor exception");

    // Both rays first hit the cabinet inside the observed corridor. Only
    // the one aimed back at the camera also leaves inside that corridor.
    world = eyeWorld();
    world.obstacles.emplace("cabinet", lumen::Obstacle{
        "cabinet", {{0.7, 0, 0}, {1.9, 3, 4}}, lumen::Material::Solid, true,
    });
    world.zones.at("desk").bounds = {{0.4, 1.95, 1.95}, {0.6, 2.05, 2.05}};
    auto offset = world.zones.at("desk");
    offset.id = "offset";
    offset.bounds = {{0.4, 1.95, 3.05}, {0.6, 2.05, 3.15}};
    world.zones.emplace(offset.id, offset);
    lumen::SpatialEngine cabinet(std::move(world));
    for (const double error : {0.0, 0.02}) {
        const auto result = cabinet.processFrame(error == 0.0 ? 0 : 100, {eyeObservation(1.6, error)});
        require(result.visibleZones == std::vector<std::string>{"desk"}
                    && cabinet.sight("offset").state == lumen::SightState::Uncertain
                    && cabinet.sight("offset").blockerId == "cabinet",
                "a camera corridor cannot erase the far face of a dynamic solid");
    }
}

void testNarrowDirectionalWitness() {
    auto world = eyeWorld();
    lumen::EngineConfig config;
    config.standingFovDeg = 0.5;
    world.obstacles.emplace("left", lumen::Obstacle{
        "left", {{3, 0, 0}, {3.05, 3, 2.05}},
    });
    world.obstacles.emplace("right", lumen::Obstacle{
        "right", {{3, 0, 2.1}, {3.05, 3, 5}},
    });
    lumen::SpatialEngine engine(world, config);
    auto directed = eyeObservation(1.6, 0.0);
    directed.eye.policy = lumen::SightPolicy::InView;
    directed.gaze = {3, 0, 0.225};
    const auto seen = engine.processFrame(0, {directed});
    const auto& sight = engine.sight("desk");
    require(seen.visibleZones.size() == 1 && sight.target
                && lumen::distance(*sight.target, {5, 1.6, 2.225}) <= 1e-9,
            "a narrow gaze ray must test the actual volume entry point through the aperture");
    directed.gaze = {1, 0, 0};
    require(engine.processFrame(1, {directed}).visibleZones.empty(),
            "a clear path outside the accepted direction is not a directional witness");
    directed.eye.policy = lumen::SightPolicy::Reachable;
    const auto reachable = engine.processFrame(2, {directed});
    const auto& ray = engine.sight("desk");
    require(reachable.visibleZones.size() == 1 && ray.target && ray.origin
                && !lumen::segmentAabbHit(*ray.origin, *ray.target, world.obstacles.at("left").bounds)
                && !lumen::segmentAabbHit(*ray.origin, *ray.target, world.obstacles.at("right").bounds),
            "the aperture search must supply a real witness, not just a success flag");
}

void testCounterClearanceEnvelope() {
    auto world = eyeWorld();
    const lumen::Aabb counter{{3, 0, 0}, {3.2, 0.95, 5}};
    world.obstacles.emplace("counter", lumen::Obstacle{"counter", counter});
    lumen::SpatialEngine engine(world);
    // At the highest near edge (5, 1.7, z), x=3 is the limiting plane.
    // In millimetres the zero-error threshold is 575. Applying an error e
    // on all axes moves the horizon by exactly (1 + 750/2000) * e.
    lumen::Millis time{};
    for (const int error : {0, 10, 100, 250}) {
        for (int height = 100; height <= 1600; ++height) {
            const auto frame = engine.processFrame(
                ++time, {eyeObservation(height / 1000.0, error / 1000.0)});
            const int margin = 8 * (height - 575);
            const auto expected = margin > 11 * error ? lumen::SightState::Clear
                : (margin <= -11 * error ? lumen::SightState::Blocked
                                         : lumen::SightState::Uncertain);
            const auto& sight = engine.sight("desk");
            require(sight.state == expected && frame.tracks.size() == 1
                        && (!frame.visibleZones.empty()) == (expected == lumen::SightState::Clear),
                    "counter envelope disagreement at " + std::to_string(height)
                        + " mm, error " + std::to_string(error) + " mm");
            if (expected == lumen::SightState::Clear) {
                require(sight.origin && sight.target && sight.blockerId.empty()
                            && !lumen::segmentAabbHit(*sight.origin, *sight.target, counter),
                        "a clear decision requires a real unobstructed segment");
            } else if (expected == lumen::SightState::Blocked) {
                require(sight.origin && sight.target && sight.blockerId == "counter"
                            && lumen::segmentAabbHit(*sight.origin, *sight.target, counter),
                        "a blockage needs a representative segment through its named blocker");
            }
        }
    }
}

void testIndexedSightNearestHitParity() {
    for (const bool reverse : {false, true}) {
        auto world = eyeWorld();
        if (reverse) world.cameras.at("cam").position.x = 9.5;
        const double targetX = reverse ? 1.0 : 9.0;
        world.zones.at("desk").bounds = {{targetX, 1.6, 4.9}, {targetX + 0.1, 1.7, 5.1}};
        const double wallX = reverse ? 2.0 : 7.8;
        world.obstacles.emplace("wall", lumen::Obstacle{
            "wall", {{wallX, 0, 0}, {wallX + 0.01, 3, 10}},
        });
        for (int i = 0; i < 800; ++i) {
            const double x = 2.5 + (i * 13 % 100) * 0.05;
            const double z = (i * 37 % 113) * 0.08;
            const std::string id = "box-" + std::to_string(i);
            world.obstacles.emplace(id, lumen::Obstacle{
                id, {{x, 0, z}, {x + 0.025, 2, z + 0.07}},
                lumen::Material::Solid, i % 3 == 0, i % 5 != 0,
            });
        }
        // Identical bounds must honor the same ID order as a map scan.
        for (const std::string& id : {std::string{"first"}, std::string{"second"}}) {
            const double x = reverse ? 7.7 : 2.2;
            world.obstacles.emplace(id, lumen::Obstacle{
                id, {{x, 0, 4.8}, {x + 0.01, 2, 5.2}},
            });
        }
        lumen::SpatialEngine engine(std::move(world));
        for (int i = 0; i < 101; ++i) {
            auto person = eyeObservation(1.6, i % 2 ? 0.05 : 0.0);
            person.position.x = person.eye.origin.x = reverse ? 8.0 : 2.0;
            person.position.z = person.eye.origin.z = 0.5 + i * 0.09;
            if (i == 51) engine.setObstacleActive("first", false);
            const auto frame = engine.processFrame(i, {person});
            const auto& sight = engine.sight("desk");
            require(frame.rejected.empty() && frame.visibleZones.empty()
                        && sight.state == lumen::SightState::Blocked && sight.target,
                    "a complete partition behind partial blockers must certify blockage");
            double earliest = 2.0;
            std::string expected;
            for (const auto& [id, obstacle] : engine.world().obstacles) {
                if (!obstacle.active) continue;
                const auto t = lumen::segmentAabbHit(
                    person.eye.origin, *sight.target, obstacle.bounds);
                if (t && *t < earliest) {
                    earliest = *t;
                    expected = id;
                }
            }
            require(sight.blockerId == expected,
                    "indexed nearest hit differs from an independent ordered map scan");
            if (i == 50 || i == 51) {
                require(expected == (i == 50 ? "first" : "second"),
                        "tied nearest blockers must respond to activation changes");
            }
        }
    }
}

void testSightDoesNotDependOnIndexing() {
    std::uint32_t randomState = 0x51C3U;
    const auto random = [&](double low, double high) {
        randomState = randomState * 1664525U + 1013904223U;
        return low + (high - low) * (randomState >> 8U) / 16777216.0;
    };
    const auto same = [](const lumen::ZoneSight& a, const lumen::ZoneSight& b) {
        return a.state == b.state && a.policy == b.policy && a.origin == b.origin
            && a.target == b.target && a.reflection == b.reflection && a.blockerId == b.blockerId;
    };
    std::map<lumen::SightState, int> states;
    int reflections{};
    int openings{};
    for (int trial = 0; trial < 250; ++trial) {
        auto world = eyeWorld();
        world.zones.at("desk").bounds = {{6, 0.8, 4}, {7, 1.8, 6}};
        const auto wall = [&](std::string id, const lumen::Aabb& bounds,
                              lumen::Material material = lumen::Material::Solid) {
            world.obstacles.emplace(id, lumen::Obstacle{
                id, bounds, material, random(0, 1) < 0.2, random(0, 1) < 0.9});
        };
        // Walls with a narrow doorway between the person and the zone.
        const double door = random(3.5, 6);
        const double width = random(0.02, 0.8);
        wall("wall-left", {{4, 0, 0}, {4.1, 3, door}});
        wall("wall-right", {{4, 0, door + width}, {4.1, 3, 10}});
        for (int i = 0; i < 6; ++i) {
            const lumen::Vec3 low{random(2.5, 5.5), random(0, 1.6), random(2.5, 7)};
            wall("part-" + std::to_string(i),
                 {low, low + lumen::Vec3{random(0.01, 0.3), random(0.1, 1.5), random(0.05, 1.5)}});
        }
        if (trial % 2 == 0) {
            wall("mirror", {{2, 0, 8}, {8, 3, 8.05}}, lumen::Material::Mirror);
        }
        // Extra obstacles that no ray can reach change every key, the shape of
        // the search tree and the order in which it is visited.
        auto padded = world;
        for (int i = 0; i < 120; ++i) {
            const std::string id = (i % 3 == 0 ? "a-" : i % 3 == 1 ? "part-0-" : "z-") + std::to_string(i);
            const bool inside = i % 2 == 0;
            const lumen::Vec3 low = inside
                ? lumen::Vec3{random(2.5, 5.5), 0, random(2, 7)}
                : lumen::Vec3{random(20, 90), random(-9, 9), random(-90, 90)};
            padded.obstacles.emplace(id, lumen::Obstacle{
                id, {low, low + lumen::Vec3{0.5, 2.5, 0.5}}, lumen::Material::Solid, false, !inside});
        }

        lumen::SpatialEngine engine(world);
        auto source = std::make_unique<lumen::SpatialEngine>(std::move(padded));
        lumen::SpatialEngine copied(*source);
        lumen::SpatialEngine assigned(world);
        assigned = *source;
        source.reset();
        const lumen::SpatialEngine* const variants[]{&copied, &assigned};
        for (int frame = 0; frame < 6; ++frame) {
            const lumen::Vec3 position{2, 0, random(3, 7)};
            lumen::Observation person{"cam", "person", position, {}, 0.9, lumen::Posture::Standing,
                {lumen::SightPolicy::Reachable, position + lumen::Vec3{0, 1.6, 0},
                 frame == 1 ? 0.0 : frame == 2 ? 0.05 : 0.01}};
            if (frame >= 3) {
                person.position.y = 1.2;
                person.eye = {};
                person.gaze = frame == 5 ? lumen::Vec3{0.3, 0, 1} : lumen::Vec3{1, 0, 0};
            }
            if (frame == 4) {
                // Deactivating an obstacle must reach every copy's own index.
                for (auto* const target : {&engine, &copied, &assigned}) {
                    target->setObstacleActive("wall-left", false);
                }
            }
            const auto expected = engine.processFrame(frame, {person});
            const auto& sight = engine.sight("desk");
            for (auto* const target : {&copied, &assigned}) {
                const auto actual = target->processFrame(frame, {person});
                require(actual.visibleZones == expected.visibleZones
                            && actual.rejected.size() == expected.rejected.size(),
                        "unreachable obstacles must not change a frame");
            }
            for (const auto* const target : variants) {
                require(same(target->sight("desk"), sight),
                        "sight must not depend on the obstacle index or on a copied engine's source");
            }
            if (!expected.rejected.empty()) continue;
            ++states[sight.state];
            if (sight.reflection) ++reflections;
            // Judge the reported ray with an independent scan in ID order.
            if (sight.reflection || !sight.origin || !sight.target) continue;
            double earliest = 2.0;
            std::string first;
            for (const auto& [id, obstacle] : engine.world().obstacles) {
                if (!obstacle.active || obstacle.dynamic) continue;
                const auto hit = lumen::segmentAabbHit(*sight.origin, *sight.target, obstacle.bounds);
                if (hit && *hit < earliest) {
                    earliest = *hit;
                    first = id;
                }
            }
            if (sight.state == lumen::SightState::Clear) {
                require(first.empty(), "a clear ray must not cross an active obstacle: " + first);
                if (engine.world().obstacles.at("wall-left").active && width < 0.4) ++openings;
            }
        }
    }
    require(states[lumen::SightState::Clear] > 50 && states[lumen::SightState::Blocked] > 50
                && states[lumen::SightState::Uncertain] > 50 && reflections > 10 && openings > 10,
            "the random rooms must cover clear, blocked, uncertain, mirrored and doorway sight");
}

void testLegacyRejectionKeepsOffDeadline() {
    lumen::SpatialEngine engine(eyeWorld());
    lumen::Observation legacy{"cam", "old", {2, 1.6, 2}, {1, 0, 0}, 0.8};
    static_cast<void>(engine.processFrame(0, {legacy}));
    legacy.gaze = {};
    const auto invalid = engine.processFrame(100, {legacy});
    require(invalid.rejected.size() == 1 && engine.settleAt(350).size() == 1
                && engine.lightState("desk") == lumen::LightState::Off,
            "invalid legacy samples must retain their existing off-delay behavior");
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

void testTimelineReset() {
    auto world = blindSectionWorld();
    world.obstacles.emplace("door", lumen::Obstacle{
        "door", {{5.4, 0, 0}, {5.6, 3, 4}}, lumen::Material::Solid, false, true,
    });
    lumen::SpatialEngine engine(world);
    engine.setObstacleActive("door", false);
    const std::vector<lumen::Observation> person{{
        "cam-a", "walker", {5, 1.6, 2}, {1, 0, 0}, 0.9, lumen::Posture::Standing,
    }};
    const auto first = engine.processFrame(500, person);
    require(first.tracks.size() == 1 && !first.visibleZones.empty(),
            "the open door must allow the initial sighting");
    engine.reconcileOccupancy("room", 1, 500);
    engine.setFixtureReportedState("fixture", lumen::ReportedLightState::On, 500, false);
    static_cast<void>(engine.processFrame(600, {}, lumen::FrameCoverage::Incomplete));

    engine.resetTimeline();
    const auto& light = engine.fixtureStates().at("fixture");
    require(!light.desiredOn && !light.connected && light.observedAtMs == 0
                && light.reported == lumen::ReportedLightState::Unknown
                && light.automationMode == lumen::AutomationMode::Auto
                && engine.tracks().empty() && engine.corridors().empty()
                && engine.visibleZones().empty() && engine.occupiedZones().empty()
                && engine.occupancyTokens().empty()
                && engine.sight("blind-zone").state == lumen::SightState::Empty
                && engine.lightState("blind-zone") == lumen::LightState::Off,
            "a new timeline must not inherit reports, overrides, sight or demand");
    require(engine.processFrame(0, {}).commands.empty(),
            "a rewind must discard future occupancy and deadlines");
    const auto replay = engine.processFrame(1, person);
    require(replay.tracks.size() == 1 && replay.tracks[0].id == first.tracks[0].id
                && replay.visibleZones == first.visibleZones
                && replay.commands.size() == 1 && replay.commands[0].on
                && replay.commands[0].atMs == 1,
            "replay must start with fresh IDs and the current obstacle activation");
}

void testRestoreAcrossMonotonicOrigins() {
    const lumen::OccupancyCheckpoint checkpoint{
        9000, {{"before-reboot", "room", "old-person", 8000, 8200, 0, false}},
    };
    lumen::SpatialEngine engine(blindSectionWorld());
    engine.restoreOccupancy(checkpoint, 250, 100);
    const auto& restored = engine.occupancyTokens().at("before-reboot");
    require(restored.enteredAtMs == -1150 && restored.lastObservedAtMs == 0
                && restored.trackId.empty() && restored.uncertain,
            "a lower clock origin must not turn restored evidence into a new sighting");
    const auto observe = [&](lumen::Millis time, double x, double z) {
        auto person = eyeObservation();
        person.cameraId = "cam-a";
        person.position = {x, 0, z};
        person.eye = {lumen::SightPolicy::Unknown};
        return engine.processFrame(time, {person});
    };
    static_cast<void>(observe(110, 3.4, 1));
    const auto entered = observe(210, 4.4, 1);
    require(entered.sectionOccupancy.at("room").count == 2
                && entered.visibleZones.empty()
                && entered.activationReasons.at("blind-zone")
                    == lumen::ActivationReason::BlindOccupancy,
            "a ground crossing after reboot adds separate, explicit blind-occupancy demand");
    static_cast<void>(observe(310, 4.4, 3));
    const auto exited = observe(410, 3.4, 3);
    require(exited.sectionOccupancy.at("room").count == 1
                && exited.sectionOccupancy.at("room").uncertain
                && !engine.occupancyTokens().contains("before-reboot")
                && engine.occupancyTokens().begin()->second.enteredAtMs == 210,
            "the pre-reboot token must be consumed before a fresh arrival on anonymous exit");

    engine.restoreOccupancy(checkpoint, 250, 20'000);
    const auto& later = engine.occupancyTokens().at("before-reboot");
    require(later.enteredAtMs == 18'750 && later.lastObservedAtMs == 18'950,
            "a higher clock origin must retain elapsed age");
    lumen::SpatialEngine outdoor(blindSectionWorld(true, true));
    auto saved = checkpoint;
    saved.tokens.front().expiresAtMs = 10'000;
    outdoor.restoreOccupancy(saved, 250, 100);
    require(outdoor.occupancyTokens().at("before-reboot").expiresAtMs == 850
                && outdoor.sectionOccupancy().at("room").expiresAtMs == 850
                && outdoor.reevaluate(849).sectionOccupancy.at("room").count == 1
                && outdoor.reevaluate(850).sectionOccupancy.at("room").count == 0,
            "restoring a clock domain cannot refresh the outdoor lifetime");
    saved.tokens.front().enteredAtMs = std::numeric_limits<lumen::Millis>::min();
    engine.restoreOccupancy(saved, std::numeric_limits<lumen::Millis>::max(), 0);
    require(engine.occupancyTokens().at("before-reboot").enteredAtMs
                == std::numeric_limits<lumen::Millis>::min(),
            "a pre-boot entry cannot wrap into the future at the numeric boundary");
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

void testRestoredOccupancyDoesNotReuseTrackIdentity() {
    lumen::SpatialEngine engine(blindSectionWorld());
    lumen::OccupancyCheckpoint checkpoint;
    checkpoint.capturedAtMs = 200;
    checkpoint.tokens = {
        {"oldest", "room", "target-2", 100, 100, 0, true},
        {"newer", "room", "target-1", 200, 200, 0, true},
    };
    engine.restoreOccupancy(checkpoint, 100, 0);
    const auto seen = engine.processFrame(0, {
        {"cam-a", "new-person", {4.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    });
    require(seen.sectionOccupancy.at("room").uncertainCount == 2,
            "a fresh track must not confirm an unrelated restored token");
    const auto exited = engine.processFrame(100, {
        {"cam-a", "new-person", {3.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    });
    require(exited.sectionOccupancy.at("room").count == 1
                && engine.occupancyTokens().contains("newer")
                && !engine.occupancyTokens().contains("oldest"),
            "a restored anonymous exit must consume the oldest compatible token");
    engine.restoreOccupancy(checkpoint, 100, 200);
    const auto restoredAgain = engine.processFrame(200, {
        {"cam-a", "new-person", {4.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    });
    require(restoredAgain.sectionOccupancy.at("room").uncertainCount == 2,
            "restoring on a running engine must not resurrect token identities");
}

void testZeroOutdoorExpiryAtEpochOrigin() {
    for (const lumen::Millis now : {0, 100}) {
        lumen::SpatialEngine engine(blindSectionWorld(true, true, 0));
        engine.reconcileOccupancy("room", 1, now);
        const auto expired = engine.reevaluate(now);
        require(expired.sectionOccupancy.at("room").count == 0
                    && !expired.fixtureStates.at("fixture").desiredOn,
                "zero-duration outdoor reconciliation must expire immediately");
        require(engine.processFrame(now + 1000, {}).sectionOccupancy.at("room").count == 0,
                "expired occupancy must remain absent");
    }
    lumen::SpatialEngine engine(blindSectionWorld(true, true, 0));
    static_cast<void>(engine.processFrame(0, {
        {"cam-a", "person", {3.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    }));
    const auto entered = engine.processFrame(0, {
        {"cam-a", "person", {4.4, 1.6, 2.0},
         {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    });
    require(entered.sectionOccupancy.at("room").count == 0,
            "zero-duration portal occupancy must expire at time zero too");
}

void testOutdoorDeadlineNumericBounds() {
    const auto maximum = std::numeric_limits<lumen::Millis>::max();
    lumen::SpatialEngine engine(blindSectionWorld(true, true, maximum));
    engine.reconcileOccupancy("room", 1, 1);
    require(engine.reevaluate(2).sectionOccupancy.at("room").count == 1,
            "large outdoor expiry must not remove freshly reconciled occupancy");
    auto checkpoint = engine.occupancyCheckpoint(2);
    engine.restoreOccupancy(checkpoint, 0, maximum - 1);
    require(engine.occupancyTokens().begin()->second.expiresAtMs == maximum,
            "restore rebasing must saturate expiry");
    require(engine.reevaluate(maximum).sectionOccupancy.at("room").count == 0,
            "saturated outdoor expiry must settle at maximum");
    checkpoint.capturedAtMs = maximum;
    checkpoint.tokens.front().expiresAtMs = 0;
    engine.restoreOccupancy(checkpoint, maximum, 0);
    require(engine.occupancyTokens().empty(), "expired restore must not underflow into lifetime");
    engine.reconcileOccupancy("room", 1, maximum);
    checkpoint.capturedAtMs = -1;
    bool rejected = false;
    try { engine.restoreOccupancy(checkpoint, 0, 0); }
    catch (const std::invalid_argument&) { rejected = true; }
    require(rejected && engine.occupancyTokens().size() == 1,
            "invalid restore time must preserve occupancy");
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

void testOutdoorOccupancyRespectsEachFixtureLocation() {
    lumen::World world = blindSectionWorld(true, true);
    lumen::LightFixture indoor = world.fixtures.at("fixture");
    indoor.id = "indoor";
    indoor.location = lumen::FixtureLocation::Indoor;
    world.fixtures.emplace(indoor.id, indoor);
    lumen::LightFixture disabled = world.fixtures.at("fixture");
    disabled.id = "disabled";
    disabled.inferredOccupancyEligible = false;
    world.fixtures.emplace(disabled.id, disabled);
    world.zones.at("blind-zone").fixtureIds = {
        "fixture", "indoor", "disabled",
    };
    lumen::SpatialEngine engine(world);
    engine.reconcileOccupancy("room", 1, 0);
    const auto occupied = engine.reevaluate(0);
    require(occupied.fixtureStates.at("fixture").desiredOn
                && !occupied.fixtureStates.at("indoor").desiredOn
                && !occupied.fixtureStates.at("disabled").desiredOn,
            "outdoor occupancy must activate only eligible outdoor fixtures "
            "even when an indoor fixture shares the zone");
    const auto visible = engine.processFrame(100, {
        {"cam-a", "visible", {5.0, 1.6, 2.0},
         {1.0, 0.0, 0.0}, 0.9, lumen::Posture::Standing},
    });
    require(visible.fixtureStates.at("indoor").desiredOn
                && visible.fixtureStates.at("disabled").desiredOn,
            "direct visibility should still activate every mapped fixture");
    const auto hidden = engine.processFrame(200, {});
    require(!hidden.fixtureStates.at("indoor").desiredOn
                && !hidden.fixtureStates.at("disabled").desiredOn,
            "outdoor occupancy alone must not retain direct fixture demand");
    engine.setFixtureAutomationMode("indoor", lumen::AutomationMode::ForcedOn);
    require(engine.fixtureStates().at("indoor").desiredOn,
            "explicit manual control must remain available");
    engine.setFixtureAutomationMode("indoor", lumen::AutomationMode::Auto);
    engine.clearOccupancy("room");
    const auto pending = engine.reevaluate(300);
    require(pending.fixtureStates.at("fixture").desiredOn
                && !pending.fixtureStates.at("indoor").desiredOn,
            "the outdoor off delay must retain its fixture eligibility");
}

void testFixtureMappingUnionAndModes() {
    for (const bool outdoor : {false, true}) {
        for (const int mapping : {0, 1, 2}) {
            lumen::World world = blindSectionWorld(outdoor, true);
            auto& fixture = world.fixtures.at("fixture");
            auto& zone = world.zones.at("blind-zone");
            fixture.zoneIds = mapping == 0
                ? std::vector<std::string>{}
                : std::vector<std::string>{zone.id, zone.id};
            zone.fixtureIds = mapping == 1
                ? std::vector<std::string>{}
                : std::vector<std::string>{fixture.id, fixture.id};
            lumen::LightFixture unmapped = fixture;
            unmapped.id = "unmapped";
            unmapped.zoneIds.clear();
            world.fixtures.emplace(unmapped.id, unmapped);
            lumen::SpatialEngine engine(std::move(world));
            engine.reconcileOccupancy("room", 1, 0);
            const auto occupied = engine.reevaluate(0);
            require(occupied.fixtureStates.at("fixture").desiredOn
                        && !occupied.fixtureStates.at("unmapped").desiredOn,
                    "either mapping direction and duplicate links preserve demand");
            engine.setFixtureAutomationMode("fixture", lumen::AutomationMode::ForcedOff);
            require(!engine.fixtureStates().at("fixture").desiredOn,
                    "compiled mappings must respect a later forced-off override");
            engine.setFixtureAutomationMode("fixture", lumen::AutomationMode::Auto);
            require(engine.fixtureStates().at("fixture").desiredOn,
                    "Resume Auto must reuse the current mapped demand");
            engine.clearOccupancy("room");
            static_cast<void>(engine.reevaluate(100));
            require(engine.fixtureStates().at("fixture").desiredOn,
                    "mapped fixture retains pending-off demand");
            static_cast<void>(engine.settleAt(1100));
            require(!engine.fixtureStates().at("fixture").desiredOn,
                    "mapped fixture clears at the off deadline");
        }
    }
}

void testFixtureMappingOrAndReasonPriority() {
    lumen::World world = blindSectionWorld();
    lumen::Zone direct = world.zones.at("blind-zone");
    direct.id = "direct-zone";
    direct.sectionId.clear();
    direct.fixtureIds = {"fixture"};
    world.zones.at("blind-zone").bounds = {{-8, 0, 0}, {-7, 2, 1}};
    world.zones.at("blind-zone").fixtureIds.clear();
    world.zones.emplace(direct.id, direct);
    lumen::SpatialEngine engine(std::move(world));
    engine.reconcileOccupancy("room", 1, 0);
    const auto visible = engine.processFrame(0, {
        {"cam-a", "visible", {5.0, 1.6, 2.0},
         {1.0, 0.0, 0.0}, 0.9, lumen::Posture::Standing},
    });
    require(visible.fixtureStates.at("fixture").desiredOn
                && visible.fixtureStates.at("fixture").lastReason
                    == lumen::ActivationReason::DirectVisibility,
            "mapping union preserves OR demand and direct-visibility priority");
    static_cast<void>(engine.processFrame(100, {}));
    static_cast<void>(engine.processFrame(1100, {}));
    require(engine.fixtureStates().at("fixture").desiredOn
                && engine.fixtureStates().at("fixture").lastReason
                    == lumen::ActivationReason::BlindOccupancy,
            "one mapped zone stays active after the other zone turns off");
}

void testFixtureReportIsolation() {
    lumen::World world = blindSectionWorld();
    auto sibling = world.fixtures.at("fixture");
    sibling.id = "sibling";
    sibling.entityBindingId = "light.sibling";
    sibling.automationMode = lumen::AutomationMode::ForcedOn;
    world.fixtures.emplace(sibling.id, sibling);
    world.zones.at("blind-zone").fixtureIds.push_back(sibling.id);
    for (bool startWithMode : {false, true}) {
        lumen::SpatialEngine engine(world);
        const auto& states = engine.fixtureStates();
        engine.setFixtureReportedState("fixture", lumen::ReportedLightState::On, -1, false);
        bool unknown = false;
        try { engine.setFixtureAutomationMode("missing", lumen::AutomationMode::ForcedOn); }
        catch (const std::out_of_range&) { unknown = true; }
        require(unknown && !states.at("sibling").desiredOn
                    && states.at("fixture").reported == lumen::ReportedLightState::Unknown,
                "rejected and stale reports must not initialize other fixtures");
        if (startWithMode) engine.setFixtureAutomationMode("fixture", lumen::AutomationMode::Auto);
        else engine.setFixtureReportedState("fixture", lumen::ReportedLightState::Off, 10, true);
        require(states.at("sibling").desiredOn && !states.at("fixture").desiredOn,
                "the first successful update must honor every fixture's initial mode");
        engine.setFixtureReportedState("fixture", lumen::ReportedLightState::On, 10, false);
        engine.setFixtureReportedState("fixture", lumen::ReportedLightState::Off, 9, true);
        engine.setFixtureAutomationMode("sibling", lumen::AutomationMode::Auto);
        require(!states.at("sibling").desiredOn && states.at("fixture").desiredOn
                    && states.at("fixture").lastReason == lumen::ActivationReason::ManualOverride
                    && states.at("fixture").observedAtMs == 10,
                "an accepted equal timestamp supersedes old telemetry without changing siblings");
        engine.reconcileOccupancy("room", 1, 20);
        static_cast<void>(engine.reevaluate(20));
        require(states.at("sibling").desiredOn
                    && states.at("sibling").lastReason == lumen::ActivationReason::BlindOccupancy,
                "frame evaluation must still update all automatic fixtures");
        engine.setFixtureAutomationMode("fixture", lumen::AutomationMode::Auto);
        require(states.at("fixture").lastReason == lumen::ActivationReason::BlindOccupancy,
                "resuming automatic control restores the current mapping's reason");
    }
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

void testZoneSightAndTimersStayWithTheirIds() {
    lumen::World world;
    world.cameras.emplace("cam", lumen::Camera{"cam", {5.0, 2.5, 3.0}});
    // Numeric insertion, lexical map order and deadline order all differ.
    for (int i = 32; i >= 0; --i) {
        const std::string id = "zone-" + std::to_string(i);
        const double x = i % 2 == 0 ? 7.0 : 2.0;
        world.zones.emplace(id, lumen::Zone{
            id, {{x, 1.0, 4.8}, {x + 0.5, 2.0, 5.2}},
            lumen::ZoneCategory::Task, 0, 10 + i, {}, {}, false,
        });
    }
    const auto check = [](lumen::SpatialEngine& engine, bool forward) {
        const std::vector<lumen::Observation> person{{
            "cam", "actor", {5.0, 1.6, 5.0}, {forward ? 1.0 : -1.0, 0.0, 0.0},
            0.9, lumen::Posture::Standing,
        }};
        static_cast<void>(engine.processFrameInPlace(0, person));
        for (int i = 0; i <= 32; ++i) {
            const std::string id = "zone-" + std::to_string(i);
            const bool visible = (i % 2 == 0) == forward;
            require((engine.sight(id).state == lumen::SightState::Clear) == visible
                        && (engine.lightState(id) == lumen::LightState::On) == visible,
                    "each zone must receive its own sight and demand");
        }
        static_cast<void>(engine.processFrameInPlace(1, {}));
        static_cast<void>(engine.settleAt(27));
        for (int i = 0; i <= 32; ++i) {
            const bool pending = ((i % 2 == 0) == forward) && i > 16;
            require(engine.lightState("zone-" + std::to_string(i))
                        == (pending ? lumen::LightState::PendingOff : lumen::LightState::Off),
                    "each zone must keep its own off deadline");
        }
    };
    lumen::SpatialEngine engine(world);
    check(engine, true);
    auto copy = engine;
    copy.resetTimeline();
    check(copy, false);
    require(engine.lightState("zone-32") == lumen::LightState::PendingOff,
            "resetting the copy must leave the original timer intact");
}

void testSpatialEngineCacheCandidatesDeadlineAndTrackIndex() {
    // 1. Multi-blocker world exercising per-(eye, zone) candidate pre-filter,
    //    move-to-front clearCache, and setObstacleActive invalidation.
    lumen::World world;
    world.cameras.emplace("cam-a", lumen::Camera{"cam-a", {0.0, 2.5, 0.0}});
    for (int i = 0; i < 45; ++i) {
        const double z = -8.0 + static_cast<double>(i) * 0.35;
        world.obstacles.emplace("pillar-" + std::to_string(i), lumen::Obstacle{
            "pillar-" + std::to_string(i),
            {{6.0, 0.0, z}, {6.2, 3.0, z + 0.15}},
            lumen::Material::Solid,
            false,
            true,
        });
    }
    world.obstacles.emplace("door", lumen::Obstacle{
        "door",
        {{2.0, 0.0, -2.0}, {2.2, 3.0, 2.0}},
        lumen::Material::Solid,
        true,
        true,
    });
    world.zones.emplace("z-behind-door", lumen::Zone{
        "z-behind-door", {{3.5, 0.5, -0.5}, {4.5, 2.5, 0.5}},
        lumen::ZoneCategory::Task, 0, 500, {}, {}, false,
    });
    world.zones.emplace("z-clear", lumen::Zone{
        "z-clear", {{-2.0, 0.5, -0.5}, {-1.0, 2.5, 0.5}},
        lumen::ZoneCategory::Task, 0, 500, {}, {}, false,
    });

    const auto hasZone = [](const std::vector<std::string>& zones, const std::string& id) {
        return std::find(zones.begin(), zones.end(), id) != zones.end();
    };
    lumen::SpatialEngine engine(world);
    const std::vector<lumen::Observation> lookAtDoor{
        {"cam-a", "p1", {0.0, 1.6, 0.0}, {1.0, 0.0, 0.0}, 0.95, lumen::Posture::Standing},
    };
    const auto blocked = engine.processFrame(0, lookAtDoor);
    require(!hasZone(blocked.visibleZones, "z-behind-door"),
            "active door obstacle must block z-behind-door");

    // Open the dynamic door: clearCache + packed obstacle sync must reveal the zone.
    engine.setObstacleActive("door", false);
    const auto opened = engine.processFrame(100, lookAtDoor);
    require(hasZone(opened.visibleZones, "z-behind-door")
                && engine.lightState("z-behind-door") == lumen::LightState::On,
            "deactivating a blocking obstacle must invalidate visibility and light the zone");

    // Close the door again: clearCache must not leave stale open state.
    engine.setObstacleActive("door", true);
    const auto reclosed = engine.processFrame(200, lookAtDoor);
    require(!hasZone(reclosed.visibleZones, "z-behind-door")
                && engine.lightState("z-behind-door") == lumen::LightState::PendingOff,
            "reactivating a blocking obstacle must schedule PendingOff");

    // 2. StateController fast-path deadline skipping & exact-deadline cancellation/settlement.
    require(engine.advanceBefore(700).empty(),
            "advancing before the exact off deadline must not turn off the zone");
    engine.setObstacleActive("door", false);
    const auto cancelled = engine.processFrame(700, lookAtDoor);
    require(cancelled.commands.empty()
                && engine.lightState("z-behind-door") == lumen::LightState::On,
            "visibility arriving at the exact off deadline must cancel PendingOff");

    // Lose visibility again, settle past deadline, then verify steady-state idle advance.
    engine.setObstacleActive("door", true);
    static_cast<void>(engine.processFrame(800, lookAtDoor));
    require(engine.lightState("z-behind-door") == lumen::LightState::PendingOff,
            "losing visibility a second time must re-arm the off deadline");
    const auto settled = engine.settleAt(1300);
    require(settled.size() == 1 && !settled.front().on
                && engine.lightState("z-behind-door") == lumen::LightState::Off,
            "settling at the off deadline must emit the Off command");
    require(engine.settleAt(10000).empty(),
            "steady-state advance with no pending deadlines must emit no commands");

    // 3. Track-to-token index consistency across entry, temporal re-observation, exit,
    //    clearOccupancy, and resetTimeline.
    lumen::SpatialEngine blind(blindSectionWorld());
    static_cast<void>(blind.processFrame(0, {
        {"cam-a", "alice", {3.4, 1.6, 2.0}, {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    }));
    const auto entered = blind.processFrame(100, {
        {"cam-a", "alice", {4.4, 1.6, 2.0}, {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    });
    require(entered.sectionOccupancy.at("room").count == 1,
            "portal entry should index track token");
    const auto exited = blind.processFrame(200, {
        {"cam-a", "alice", {3.4, 1.6, 2.0}, {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    });
    require(exited.sectionOccupancy.at("room").count == 0
                && !exited.sectionOccupancy.at("room").uncertain,
            "same track exiting should match its indexed token cleanly without uncertainty");
    static_cast<void>(blind.processFrame(300, {
        {"cam-a", "alice", {4.4, 1.6, 2.0}, {-1.0, 0.0, 0.0}, 0.9, lumen::Posture::Walking},
    }));
    blind.clearOccupancy("room");
    require(blind.sectionOccupancy().at("room").count == 0,
            "clearOccupancy must remove indexed track tokens");
    blind.resetTimeline();
    require(blind.occupancyTokens().empty(),
            "resetTimeline must clear all occupancy tokens and indexes");
}

} // namespace

int main() {
    const std::vector<std::pair<std::string, std::function<void()>>> tests{
        {"segment_aabb", testSegmentAabb},
        {"deadline_numeric_bounds", testDeadlineNumericBounds},
        {"outdoor_deadline_numeric_bounds", testOutdoorDeadlineNumericBounds},
        {"hysteresis_deadline_cancellation", testHysteresisDeadlineCancellation},
        {"highest_confidence_camera_wins", testHighestConfidenceCameraWins},
        {"frames_settle_earlier_deadlines", testFramesSettleEarlierDeadlines},
        {"transitive_camera_fusion_preserves_election_order",
         testTransitiveCameraFusionPreservesElectionOrder},
        {"mirror_activation_after_engine_copy", testMirrorActivationAfterEngineCopy},
        {"mirror_ghost_rejected", testMirrorGhostRejected},
        {"eye_calibration_and_support", testEyeCalibrationAndSupport},
        {"eye_evidence_validation", testEyeEvidenceValidation},
        {"eyes_across_floors_and_dynamic_doors", testEyesAcrossFloorsAndDynamicDoors},
        {"narrow_directional_witness", testNarrowDirectionalWitness},
        {"counter_clearance_envelope", testCounterClearanceEnvelope},
        {"indexed_sight_nearest_hit_parity", testIndexedSightNearestHitParity},
        {"sight_does_not_depend_on_indexing", testSightDoesNotDependOnIndexing},
        {"legacy_rejection_keeps_off_deadline", testLegacyRejectionKeepsOffDeadline},
        {"restore_across_monotonic_origins", testRestoreAcrossMonotonicOrigins},
        {"partially_visible_zone_uses_volume_samples",
         testPartiallyVisibleZoneUsesVolumeSamples},
        {"reevaluation_clears_frame_local_carving",
         testReevaluationClearsFrameLocalCarving},
        {"blind_occupancy_counts_and_duplicate_evidence",
         testBlindOccupancyCountsAndDuplicateEvidence},
        {"indoor_uncertainty_persists_and_restores",
         testIndoorUncertaintyPersistsAndRestores},
        {"restored_occupancy_does_not_reuse_track_identity",
         testRestoredOccupancyDoesNotReuseTrackIdentity},
        {"zero_outdoor_expiry_at_epoch_origin", testZeroOutdoorExpiryAtEpochOrigin},
        {"outdoor_opt_in_exit_and_expiry",
         testOutdoorOptInExitAndExpiry},
        {"outdoor_occupancy_respects_each_fixture_location",
         testOutdoorOccupancyRespectsEachFixtureLocation},
        {"occupancy_cancels_off_deadline_and_fixture_telemetry",
         testOccupancyCancelsOffDeadlineAndFixtureTelemetry},
        {"fixture_report_isolation", testFixtureReportIsolation},
        {"timeline_reset", testTimelineReset},
        {"fixture_mapping_union_and_modes", testFixtureMappingUnionAndModes},
        {"fixture_mapping_or_and_reason_priority", testFixtureMappingOrAndReasonPriority},
        {"rejected_ghost_cannot_increment_occupancy",
         testRejectedGhostCannotIncrementOccupancy},
        {"uncalibrated_managed_camera_rejected",
         testUncalibratedManagedCameraRejected},
        {"zone_sight_and_timers_stay_with_their_ids", testZoneSightAndTimersStayWithTheirIds},
        {"spatial_engine_cache_candidates_deadline_and_track_index",
         testSpatialEngineCacheCandidatesDeadlineAndTrackIndex},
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
