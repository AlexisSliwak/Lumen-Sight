#include "lumen/world.hpp"

#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

namespace {

void require(bool condition, const std::string& message) {
    if (!condition) throw std::runtime_error(message);
}

std::string shellQuote(const std::filesystem::path& path) {
    const std::string value = path.string();
#ifdef _WIN32
    require(value.find('"') == std::string::npos, "Unsupported quote in test path");
    return '"' + value + '"';
#else
    std::string quoted{"'"};
    for (const char character : value) {
        if (character == '\'') quoted += "'\\''";
        else quoted += character;
    }
    return quoted + '\'';
#endif
}

struct TemporaryDirectory {
    std::filesystem::path path = std::filesystem::temp_directory_path()
        / ("lumen-edge-oracle-smoke-" + std::to_string(
            std::chrono::steady_clock::now().time_since_epoch().count()));
    TemporaryDirectory() { std::filesystem::create_directories(path); }
    ~TemporaryDirectory() {
        std::error_code ignored;
        std::filesystem::remove_all(path, ignored);
    }
};

int runOracle(
    const std::filesystem::path& executable,
    const std::filesystem::path& world,
    const std::filesystem::path& commands,
    const std::filesystem::path& output,
    const std::filesystem::path& errors) {
    std::string command = shellQuote(executable) + " --world " + shellQuote(world)
        + " < " + shellQuote(commands) + " > " + shellQuote(output)
        + " 2> " + shellQuote(errors);
#ifdef _WIN32
    command = '"' + command + '"';
#endif
    return std::system(command.c_str());
}

void verifyAuthoredSurfaces(
    const std::filesystem::path& executable,
    const std::filesystem::path& directory,
    lumen::SpatialWorld world) {
    const auto commands = directory / "geometry.txt";
    const auto output = directory / "geometry.jsonl";
    const auto errors = directory / "geometry-errors.txt";
    {
        std::ofstream request(commands);
        request << "FRAME 0 1\nOBS2 cam body 2 0 0.5 0 0 0 0.9 standing reachable 2 1.5 0.5 0.01\n";
    }
    // Exercise the geometry and its immediate fixture projection separately
    // from the delayed activation checked in the timing fixture.
    auto& zone = world.lightZones.at("zone");
    zone.onDelayMs = 0;
    zone.bounds = {{4, 1.45, 0.45}, {5, 1.55, 0.55}};
    for (const bool notch : {true, false}) {
        for (const bool reverse : {false, true}) {
            lumen::SurfacePrimitive surface;
            surface.id = "partition";
            if (notch) {
                surface.normal = {1, 0, 0};
                surface.vertices = {{3, 0, 0}, {3, 0, 0.25}, {3, 1.8, 0.25},
                    {3, 1.8, 0.75}, {3, 0, 0.75}, {3, 0, 2}, {3, 3, 2}, {3, 3, 0}};
            } else {
                // Both landmarks are inside the broad-phase box but in
                // front of the actual diagonal sheet.
                surface.normal = {1, 0, -1};
                surface.vertices = {{2, 0, 0}, {4, 0, 2}, {4, 3, 2}, {2, 3, 0}};
            }
            if (reverse) std::reverse(surface.vertices.begin(), surface.vertices.end());
            world.surfaces[surface.id] = surface;
            const lumen::InMemoryWorldStore store(world);
            const auto snapshot = store.snapshot();
            const lumen::SpatialQuery query(snapshot);
            const auto hit = query.firstHit({2, 1.5, 0.5}, {4, 1.5, 0.5});
            require(hit.has_value() == !notch && (!hit || hit->objectId == surface.id),
                "authored surface reference hit disagrees with known geometry");
            const auto project = directory / "geometry.lumenworld";
            lumen::WorldProjectStore::save(project, snapshot);
            require(runOracle(executable, project, commands, output, errors) == 0,
                "failed to query the authored geometry through the native process");
            std::ifstream response(output);
            std::string frame;
            std::getline(response, frame);
            require(frame.find(R"("rejected":[])") != std::string::npos
                        && frame.find(notch ? R"("state":"clear")" : R"("state":"blocked")")
                            != std::string::npos
                        && frame.find(notch ? R"("desired_on":true)" : R"("desired_on":false)")
                            != std::string::npos
                        && (frame.find(R"("blocker_id":"partition")") != std::string::npos) == !notch,
                "edge and world queries must agree on authored outlines and either winding: "
                    + frame);
        }
    }
    world.surfaces.erase("partition");
    lumen::SpatialEntity pane;
    pane.id = "pane";
    pane.kind = lumen::EntityKind::Window;
    pane.dynamic = false;
    pane.closedBounds = {{2.95, 0, 0}, {3.05, 2, 1}};
    pane.openOffset = {0, 0, 1.5};
    const auto queryPane = [&] {
        world.entities[pane.id] = pane;
        const auto project = directory / "pane.lumenworld";
        lumen::WorldProjectStore::save(project, lumen::InMemoryWorldStore(world).snapshot());
        require(runOracle(executable, project, commands, output, errors) == 0,
            "failed to query authored components");
        std::ifstream response(output);
        std::string frame;
        std::getline(response, frame);
        return frame;
    };
    const auto expectClear = [&] {
        const auto result = queryPane();
        require(result.find(R"("rejected":[])") != std::string::npos
                && result.find(R"("state":"clear")") != std::string::npos
                && result.find(R"("desired_on":true)") != std::string::npos,
            "an authored window must transmit eye and camera rays: " + result);
    };
    expectClear();
    pane.parameter = 1;
    expectClear();
    pane.parameter = 0;
    pane.active = false;
    expectClear();
    pane.active = true;
    auto wall = pane;
    wall.id = "wall";
    wall.kind = lumen::EntityKind::Furniture;
    wall.closedBounds = {{3.15, 0, 0}, {3.25, 2, 1}};
    world.entities.emplace(wall.id, wall);
    const auto blocked = queryPane();
    require(blocked.find(R"("blocker_id":"wall")") != std::string::npos
            && blocked.find(R"("desired_on":false)") != std::string::npos,
        "a pane cannot cut an opening in an authored wall: " + blocked);
    world.entities.clear();
    pane.closedBounds = {{0.95, 0, 0}, {1.05, 2, 1}};
    expectClear();
    pane.kind = lumen::EntityKind::Mirror;
    const auto mirror = queryPane();
    require(mirror.find("camera_ray_hits_mirror") != std::string::npos
            && mirror.find(R"("desired_on":false)") != std::string::npos,
        "mirrors must continue to reject camera rays: " + mirror);
    world.entities.clear();

    const lumen::InMemoryWorldStore store(world);
    const auto alongFloor = lumen::SpatialQuery(store.snapshot()).firstHit(
        {-2, 0, 0}, {0, 0, 0});
    require(alongFloor && alongFloor->objectId == "ground" && alongFloor->segmentT == 0.5,
        "a ray along an opaque plane must intersect its near edge");
}

} // namespace

int main(int argc, char** argv) {
    try {
        require(argc == 2, "Expected the lumen_edge_oracle executable path");
        TemporaryDirectory temporary;
        const auto worldPath = temporary.path / "home.lumenworld";
        const auto commandsPath = temporary.path / "commands.txt";
        const auto outputPath = temporary.path / "output.jsonl";
        const auto errorsPath = temporary.path / "errors.txt";
        lumen::SpatialWorld world;
        lumen::CameraDefinition camera;
        camera.id = "cam";
        camera.position = {0.0, 2.0, 0.0};
        camera.imageWidth = 640;
        camera.imageHeight = 360;
        camera.focalX = camera.focalY = 300.0;
        camera.calibration = lumen::CameraCalibrationState::Calibrated;
        world.cameraDefinitions.emplace(camera.id, camera);
        lumen::SurfacePrimitive floor;
        floor.id = "ground";
        floor.vertices = {{-1, 0, -1}, {6, 0, -1}, {6, 0, 2}, {-1, 0, 2}};
        floor.normal = {0, 1, 0};
        world.surfaces.emplace(floor.id, floor);
        lumen::Zone zone;
        zone.id = "zone";
        zone.bounds = {{4.0, 0.0, 0.0}, {5.0, 2.0, 1.0}};
        zone.onDelayMs = 100;
        zone.offDelayMs = 1000;
        zone.fixtureIds = {"lamp"};
        world.lightZones.emplace(zone.id, zone);
        lumen::LightFixture fixture;
        fixture.id = "lamp";
        fixture.zoneIds = {zone.id};
        fixture.managed = true;
        world.lightFixtures.emplace(fixture.id, fixture);
        lumen::InMemoryWorldStore store(world);
        lumen::WorldProjectStore::save(worldPath, store.snapshot());
        {
            std::ofstream commands(commandsPath);
            commands << "PING\n";
            for (const int timeMs : {0, 99, 100}) {
                commands << "FRAME " << timeMs << " 1\n"
                    << "OBS \"cam\" \"person\" 2 1 0.5 1 0 0 0.9 standing\n";
            }
            commands << "FRAME 200 0\nFRAME 1201 1\n"
                << "OBS \"cam\" \"person\" 2 1 0.5 1 0 0 0.9 standing\n";
            const std::string unusualId = std::string{"sensor"} + '\0' + "\b\f\n\t\r\\\"";
            commands << "FRAME 1300 1\nOBS " << std::quoted(unusualId)
                << " \"person\" 2 1 0.5 1 0 0 0.9 standing\n";
            const std::string eye =
                "OBS2 \"cam\" \"body\" 2 0 0.5 0 0 0 0.9 standing reachable 2 1.5 0.5 0.05\n";
            const std::string unknown =
                "OBS2 \"cam\" \"body\" 2 0 0.5 0 0 0 0.9 standing unknown\n";
            commands << "FRAME 1400 1\n" << eye << "FRAME 1500 1\n" << eye
                     << "FRAME_UNKNOWN 1600 0\nFRAME 2600 1\n" << unknown
                     << "FRAME 7600 1\n" << eye
                     << "FRAME 7700 1\n"
                     << "OBS2 cam body 2 0 0.5 -1 0 0 0.9 standing in_view 2 1.5 0.5 0.05\n"
                     << "FRAME 8700 0\n"
                     << "FRAME 8800 2\nOBS2 cam body 2 0 0.5 0 0 0 0.9 standing reachable 2\n"
                     << eye << "PING\n"
                     << "FRAME 8900 1\nOBS2 cam body 2 0 0.5 0 0 0 0.9 standing unknown 2\n"
                     << "FRAME 9000 1\nOBS2 cam body 2 0 0.5 1 0 0 0.9 standing legacy\n"
                     << "FRAME 9100 1\n" << unknown
                     << "FRAME 9200 1\nOBS2 cam\nPING\n"
                     << "FRAME_UNKNOWN 9300 1\n" << eye << "PING\n"
                     << "FRAME 9400 -1\nPING\n"
                     << "FRAME_PARTIAL 9500 0\nPING\n"
                     << "FRAME_PARTIAL 9600 1\n" << eye
                     << "FRAME_PARTIAL 9700 1\n" << eye
                     << "FRAME_PARTIAL 9800 1\n"
                     << "OBS2 cam body 2 0 0.5 -1 0 0 0.9 standing in_view 2 1.5 0.5 0.05\n"
                     << "FRAME_UNKNOWN 10800 0\nFRAME_UNKNOWN 15800 0\n"
                     << "FRAME 15900 1 COMPACT\n" << eye
                     << "FRAME_PARTIAL 16000 1 COMPACT\n" << eye
                     << "FRAME_UNKNOWN 16100 0 COMPACT\n"
                     << "FRAME_UNKNOWN 16100 0\n"
                     << "FRAME 16101 0 COMPACT extra\nFRAME 16102 0 compact\n"
                     << "FRAME 16103 0COMPACT\nFRAME 16104+0 COMPACT\n"
                     << "FRAME_UNKNOWN 16100\t0\tCOMPACT  \nPING\n";
            commands.close();
            require(static_cast<bool>(commands), "Could not write oracle commands");
        }
        require(runOracle(argv[1], worldPath, commandsPath, outputPath, errorsPath) == 0,
            "The real native oracle failed to load a valid managed world");
        std::ifstream output(outputPath);
        std::vector<std::string> replies;
        for (std::string line; std::getline(output, line);) replies.push_back(line);
        require(replies.size() == 42
                && replies[0] == R"({"type":"ok","eye_observation_version":1,"partial_frames":true,"compact_frames":true})",
            "PING must advertise eye observations, partial and compact frames");
        for (const std::size_t index : {1U, 2U, 5U}) {
            require(replies[index].find(
                "\"zone_id\":\"zone\",\"active\":false,\"outdoor_occupancy\":false,\"reason\":\"direct_visibility\",\"transition\":\"pending_on\"")
                    != std::string::npos
                && replies[index].find("\"fixture_id\":\"lamp\",\"desired_on\":false")
                    != std::string::npos,
                "Pending-on native zones and fixtures must remain off until their delay elapses");
        }
        require(replies[3].find("\"active\":true") != std::string::npos
                && replies[3].find("\"transition\":\"on\"") != std::string::npos
                && replies[4].find("\"active\":true") != std::string::npos
                && replies[4].find("\"transition\":\"pending_off\"") != std::string::npos,
            "Only on and pending-off transitions should drive fixture demand");
        require(replies[5].find("\"at_ms\":1200,\"zone_id\":\"zone\",\"on\":false")
                    != std::string::npos,
            "A late observation must emit its overdue off transition first");
        require(replies[6].find(R"("camera_id":"sensor\u0000\b\f\n\t\r\\\"")") != std::string::npos,
            "oracle must keep escaped IDs in one JSON line with the original escape spelling");
        for (const auto index : {1U, 9U, 10U, 13U}) {
            require(replies[index].find(R"("error_m":)") == std::string::npos,
                "Legacy points, missing observations and empty frames have no eye error bound");
        }
        require(replies[7].find(R"("error_m":0.05)") != std::string::npos
                && replies[12].find(R"("error_m":0.05)") != std::string::npos,
            "Both reachable and out-of-view eyes retain their measured error bound");
        require(replies[7].find(R"("sight":{"state":"clear","policy":"reachable")")
                    != std::string::npos
                && replies[7].find(R"("x":2,"y":0,"z":0.5)") != std::string::npos
                && replies[7].find(R"("origin":[2,1.5,0.5],"target":[4,1.5,0.5])")
                    != std::string::npos
                && replies[8].find(R"("desired_on":true)") != std::string::npos,
            "support contact must track separately from a directly visible eye");
        for (const auto index : {9U, 10U}) {
            require(replies[index].find(R"("sight":{"state":"uncertain")") != std::string::npos
                    && replies[index].find(R"("transition":"pending_off")") != std::string::npos
                    && replies[index].find(R"("origin":)") == std::string::npos,
                "source loss and missing eyes hold an existing light without fabricating a ray");
        }
        require(replies[11].find(R"("commands":[])") != std::string::npos
                && replies[11].find(R"("transition":"on")") != std::string::npos
                && replies[12].find(R"("sight":{"state":"out_of_view")") != std::string::npos
                && replies[13].find(R"("sight":{"state":"empty")") != std::string::npos
                && replies[13].find(R"("desired_on":false)") != std::string::npos,
            "recovery at a deadline must cancel off while confirmed absence uses the ordinary delay");
        for (const auto index : {14U, 16U, 17U}) {
            require(replies[index].find(R"("type":"error")") != std::string::npos,
                "malformed, extra or legacy OBS2 input must be rejected as a whole frame");
        }
        require(replies[15] == replies[0]
                && replies[18].find(R"("sight":{"state":"uncertain")") != std::string::npos
                && replies[18].find(R"("desired_on":false)") != std::string::npos,
            "invalid observations must not desynchronize subsequent requests or change demand");
        for (const auto index : {19U, 21U, 23U, 25U}) {
            require(replies[index].find(R"("type":"error")") != std::string::npos
                    && replies[index + 1] == replies[0],
                "incomplete IDs, negative counts and contradictory loss records need one error each");
        }
        require(replies[27].find(R"("sight":{"state":"clear")") != std::string::npos
                && replies[28].find(R"("desired_on":true)") != std::string::npos
                && replies[29].find(R"("sight":{"state":"uncertain")") != std::string::npos
                && replies[30].find(R"("transition":"pending_off")") != std::string::npos
                && replies[31].find(R"("desired_on":false)") != std::string::npos,
            "partial coverage admits a clear ray but cannot end or renew the uncertainty hold");
        for (const auto index : {32U, 33U, 34U}) {
            const auto& compact = replies[index];
            require(compact.find(R"("occupancy":[)") != std::string::npos
                        && compact.find(R"("zones":[)") != std::string::npos
                        && compact.find(R"("sight":{)") != std::string::npos
                        && compact.find(R"("checkpoint":{)") != std::string::npos
                        && compact.find(R"("tracks":)") == std::string::npos
                        && compact.find(R"("rejected":)") == std::string::npos
                        && compact.find(R"("commands":)") == std::string::npos
                        && compact.find(R"("fixtures":)") == std::string::npos,
                    "compact frames must retain every controller input and omit diagnostic arrays");
        }
        require(replies[32].find(R"("transition":"pending_on")") != std::string::npos
                    && replies[33].find(R"("transition":"on")") != std::string::npos
                    && replies[34].find(R"("transition":"pending_off")") != std::string::npos
                    && replies[35].find(R"("desired_on":true)") != std::string::npos,
                "compact frames must drive the same timers and fixture state as full frames");
        auto projected = replies[35];
        projected.erase(projected.find(R"(,"tracks":)"),
                        projected.find(R"(,"occupancy":)") - projected.find(R"(,"tracks":)"));
        projected.erase(projected.find(R"(,"fixtures":)"),
                        projected.find(R"(,"checkpoint":)") - projected.find(R"(,"fixtures":)"));
        require(projected == replies[34], "a repeated loss frame must have the same controller data");
        for (const std::size_t index : {36U, 37U, 38U, 39U}) {
            require(replies[index].find(R"("type":"error")") != std::string::npos,
                    "frame options must be supported, separate fields");
        }
        require(replies[40] == replies[34] && replies[41] == replies[0],
                "malformed frames must not affect later requests or advance the timeline");
        output.close();
        // Reconstruction cells do not affect the oracle, even across its rays,
        // but a damaged record must still refuse the project.
        auto scanned = world;
        lumen::VoxelCell cell;
        cell.occupancy = 1.0F;
        for (int y = 0; y < 60; ++y) {
            scanned.voxels.emplace(lumen::addressFor({3.0, y * 0.05 + 0.01, 0.5}).key, cell);
        }
        lumen::WorldProjectStore::save(worldPath, lumen::InMemoryWorldStore(scanned).snapshot());
        require(runOracle(argv[1], worldPath, commandsPath, outputPath, errorsPath) == 0,
            "The oracle must load a scanned home");
        output.open(outputPath);
        std::size_t repeated{};
        for (std::string line; std::getline(output, line); ++repeated) {
            require(repeated < replies.size() && line == replies[repeated],
                "Reconstruction cells must not change oracle replies");
        }
        require(repeated == replies.size(), "The oracle must answer every request for a scanned home");
        output.close();
        std::ofstream(worldPath / "chunks" / "voxels.lvx", std::ios::app) << "0 0 0 base 1\n";
        require(runOracle(argv[1], worldPath, commandsPath, outputPath, errorsPath) != 0
                && std::filesystem::file_size(outputPath) == 0,
            "The oracle must refuse a project with damaged voxel records");
        verifyAuthoredSurfaces(argv[1], temporary.path, world);
        require(runOracle(argv[1], temporary.path / "missing-world", commandsPath,
                    outputPath, errorsPath) != 0,
            "A missing world must fail startup before readiness can be acknowledged");
        require(std::filesystem::file_size(outputPath) == 0,
            "A failed world load must never emit a successful readiness response");
        std::cout << "Native edge oracle startup and timing smoke test passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
