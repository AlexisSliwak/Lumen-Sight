#include "lumen/engine.hpp"
#include "lumen/world.hpp"
#include "detail/sight_json.hpp"

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <exception>
#include <filesystem>
#include <iomanip>
#include <iostream>
#include <limits>
#include <map>
#include <sstream>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace {

using lumen::Aabb;
using lumen::AutomationMode;
using lumen::Camera;
using lumen::EntityKind;
using lumen::Material;
using lumen::Observation;
using lumen::OccupancyCheckpoint;
using lumen::OccupancyToken;
using lumen::ReportedLightState;
using lumen::SpatialEngine;
using lumen::SpatialWorld;
using lumen::Vec3;
using lumen::World;
using lumen::detail::quoteJsonString;

void includePoint(
    Aabb& bounds, bool& initialized, const Vec3& point) {
    if (!initialized) {
        bounds = {point, point};
        initialized = true;
        return;
    }
    bounds.min.x = std::min(bounds.min.x, point.x);
    bounds.min.y = std::min(bounds.min.y, point.y);
    bounds.min.z = std::min(bounds.min.z, point.z);
    bounds.max.x = std::max(bounds.max.x, point.x);
    bounds.max.y = std::max(bounds.max.y, point.y);
    bounds.max.z = std::max(bounds.max.z, point.z);
}

World engineWorld(const SpatialWorld& spatial) {
    std::string validationReason;
    if (!lumen::validateManagedConfiguration(
            spatial, validationReason)) {
        throw std::invalid_argument(
            "Invalid managed-home configuration: "
            + validationReason);
    }
    World world;
    world.propertyBoundary = spatial.propertyBoundary;
    world.sections = spatial.sections;
    world.portals = spatial.portals;
    world.cameraDefinitions = spatial.cameraDefinitions;
    world.zones = spatial.lightZones;
    world.fixtures = spatial.lightFixtures;

    bool hasBounds = false;
    Aabb bounds{};
    if (spatial.propertyBoundary) {
        for (const Vec3& point : spatial.propertyBoundary->polygon) {
            includePoint(bounds, hasBounds, {
                point.x, spatial.propertyBoundary->minY, point.z});
            includePoint(bounds, hasBounds, {
                point.x, spatial.propertyBoundary->maxY, point.z});
        }
    }
    for (const auto& [id, definition] : spatial.cameraDefinitions) {
        world.cameras.emplace(id, Camera{id, definition.position});
        includePoint(bounds, hasBounds, definition.position);
    }
    for (const auto& [id, zone] : spatial.lightZones) {
        static_cast<void>(id);
        includePoint(bounds, hasBounds, zone.bounds.min);
        includePoint(bounds, hasBounds, zone.bounds.max);
    }
    for (const auto& [id, section] : spatial.sections) {
        static_cast<void>(id);
        for (const Vec3& point : section.polygon) {
            includePoint(bounds, hasBounds, {point.x, section.minY, point.z});
            includePoint(bounds, hasBounds, {point.x, section.maxY, point.z});
        }
    }

    for (const auto& [id, surface] : spatial.surfaces) {
        if (!surface.active || surface.vertices.empty()) continue;
        auto obstacle = lumen::obstacleForSurface(surface);
        includePoint(bounds, hasBounds, obstacle.bounds.min);
        includePoint(bounds, hasBounds, obstacle.bounds.max);
        world.obstacles.emplace(id, std::move(obstacle));
    }
    for (const auto& [id, entity] : spatial.entities) {
        if (!entity.active
            || entity.kind == EntityKind::Person
            || entity.kind == EntityKind::Camera
            || entity.kind == EntityKind::LightZone) {
            continue;
        }
        const Aabb entityBounds = entity.currentBounds();
        includePoint(bounds, hasBounds, entityBounds.min);
        includePoint(bounds, hasBounds, entityBounds.max);
        world.obstacles.emplace(id, lumen::Obstacle{
            id,
            entityBounds,
            entity.kind == EntityKind::Mirror
                ? Material::Mirror : Material::Solid,
            entity.dynamic,
            entity.active,
        });
    }
    if (hasBounds) {
        const double margin = std::max(
            0.5,
            spatial.propertyBoundary
                ? spatial.propertyBoundary->offPropertyBufferM
                : 0.0);
        bounds.min = bounds.min - Vec3{margin, margin, margin};
        bounds.max = bounds.max + Vec3{margin, margin, margin};
        world.bounds = bounds;
    }
    return world;
}

void writeCheckpoint(
    std::ostream& output,
    const OccupancyCheckpoint& checkpoint) {
    output << "{\"captured_at_ms\":" << checkpoint.capturedAtMs
           << ",\"tokens\":[";
    bool first = true;
    for (const OccupancyToken& token : checkpoint.tokens) {
        if (!first) output << ',';
        first = false;
        output << "{\"id\":" << quoteJsonString(token.id)
               << ",\"section_id\":" << quoteJsonString(token.sectionId)
               << ",\"track_id\":" << quoteJsonString(token.trackId)
               << ",\"entered_at_ms\":" << token.enteredAtMs
               << ",\"last_observed_at_ms\":" << token.lastObservedAtMs
               << ",\"expires_at_ms\":" << token.expiresAtMs
               << ",\"uncertain\":"
               << (token.uncertain ? "true" : "false")
               << '}';
    }
    output << "]}";
}

void writeObservations(const lumen::FrameResult& frame) {
    std::cout << ",\"tracks\":[";
    bool first = true;
    for (const lumen::Track& track : frame.tracks) {
        if (!first) std::cout << ',';
        first = false;
        std::cout << "{\"id\":" << quoteJsonString(track.id)
                  << ",\"camera_id\":" << quoteJsonString(track.sourceCamera)
                  << ",\"x\":" << track.position.x
                  << ",\"y\":" << track.position.y
                  << ",\"z\":" << track.position.z
                  << ",\"gaze_x\":" << track.gaze.x
                  << ",\"gaze_y\":" << track.gaze.y
                  << ",\"gaze_z\":" << track.gaze.z
                  << ",\"confidence\":" << track.confidence
                  << ",\"posture\":"
                  << quoteJsonString(lumen::toString(track.posture))
                  << '}';
    }
    std::cout << "],\"rejected\":[";
    first = true;
    for (const lumen::RejectedObservation& rejected : frame.rejected) {
        if (!first) std::cout << ',';
        first = false;
        std::cout << "{\"camera_id\":" << quoteJsonString(rejected.cameraId)
                  << ",\"actor_hint\":" << quoteJsonString(rejected.actorHint)
                  << ",\"reason\":" << quoteJsonString(rejected.reason)
                  << '}';
    }
    std::cout << ']';
}

void writeOccupancy(
    const SpatialEngine& engine,
    const std::map<std::string, lumen::SectionOccupancy>& sections) {
    std::cout << ",\"occupancy\":[";
    bool first = true;
    for (const auto& [sectionId, occupancy] : sections) {
        if (!first) std::cout << ',';
        first = false;
        const auto section = engine.world().sections.find(sectionId);
        std::cout << "{\"section_id\":" << quoteJsonString(sectionId)
                  << ",\"name\":"
                  << quoteJsonString(
                      section == engine.world().sections.end()
                          ? sectionId : section->second.name)
                  << ",\"count\":" << occupancy.count
                  << ",\"uncertain_count\":" << occupancy.uncertainCount
                  << ",\"coverage_uncertain\":"
                  << (occupancy.coverageUncertain ? "true" : "false")
                  << ",\"coverage\":"
                  << quoteJsonString(section == engine.world().sections.end()
                      ? "" : lumen::toString(section->second.coverage))
                  << ",\"inferred_occupancy_enabled\":"
                  << (section != engine.world().sections.end()
                       && section->second.occupancyPolicy
                           == lumen::OccupancyPolicy::InferFromPortals
                       ? "true" : "false")
                  << ",\"uncertain\":"
                  << (occupancy.uncertain ? "true" : "false")
                  << ",\"outdoor\":"
                  << (
                      section != engine.world().sections.end()
                      && section->second.kind
                          == lumen::SectionKind::OutdoorProperty
                      ? "true" : "false")
                  << ",\"expires_at_ms\":" << occupancy.expiresAtMs
                  << '}';
    }
    std::cout << ']';
}

void writeZones(const SpatialEngine& engine) {
    std::cout << ",\"zones\":[";
    bool first = true;
    for (const auto& [zoneId, zone] : engine.world().zones) {
        if (!first) std::cout << ',';
        first = false;
        const lumen::LightState state = engine.lightState(zoneId);
        const bool active = state == lumen::LightState::On
            || state == lumen::LightState::PendingOff;
        const auto reason = engine.activationReason(zoneId);
        const auto section = engine.world().sections.find(zone.sectionId);
        const bool outdoorOccupancy = reason == lumen::ActivationReason::BlindOccupancy
            && section != engine.world().sections.end()
            && section->second.kind == lumen::SectionKind::OutdoorProperty;
        std::cout << "{\"zone_id\":" << quoteJsonString(zoneId)
                  << ",\"active\":"
                  << (active ? "true" : "false")
                  << ",\"outdoor_occupancy\":"
                  << (outdoorOccupancy ? "true" : "false")
                  << ",\"reason\":" << quoteJsonString(lumen::toString(reason))
                  << ",\"transition\":"
                  << quoteJsonString(lumen::toString(state))
                  << ",\"sight\":";
        lumen::detail::writeSight(std::cout, engine.sight(zoneId));
        std::cout << '}';
    }
    std::cout << ']';
}

void writeFixturesAndCommands(const lumen::FrameResult& frame) {
    std::cout << ",\"fixtures\":[";
    bool first = true;
    for (const auto& [fixtureId, fixture] : frame.fixtureStates) {
        if (!first) std::cout << ',';
        first = false;
        std::cout << "{\"fixture_id\":" << quoteJsonString(fixtureId)
                  << ",\"desired_on\":"
                  << (fixture.desiredOn ? "true" : "false")
                  << ",\"reported\":"
                  << quoteJsonString(lumen::toString(fixture.reported))
                  << ",\"connected\":"
                  << (fixture.connected ? "true" : "false")
                  << ",\"override_mode\":"
                  << quoteJsonString(lumen::toString(fixture.automationMode))
                  << ",\"last_reason\":"
                  << quoteJsonString(lumen::toString(fixture.lastReason))
                  << ",\"observed_at_ms\":" << fixture.observedAtMs
                  << '}';
    }
    std::cout << "],\"commands\":[";
    first = true;
    for (const lumen::LightCommand& command : frame.commands) {
        if (!first) std::cout << ',';
        first = false;
        std::cout << "{\"at_ms\":" << command.atMs
                  << ",\"zone_id\":" << quoteJsonString(command.zoneId)
                  << ",\"on\":" << (command.on ? "true" : "false")
                  << ",\"reason\":" << quoteJsonString(lumen::toString(command.reason))
                  << '}';
    }
    std::cout << ']';
}

void writeFrame(
    const SpatialEngine& engine, lumen::Millis timeMs,
    const std::map<std::string, lumen::SectionOccupancy>& occupancy,
    const lumen::FrameResult* details = nullptr) {
    std::cout << "{\"type\":\"runtime\",\"at_ms\":" << timeMs;
    if (details) writeObservations(*details);
    writeOccupancy(engine, occupancy);
    writeZones(engine);
    if (details) writeFixturesAndCommands(*details);
    std::cout << ",\"checkpoint\":";
    writeCheckpoint(std::cout, engine.occupancyCheckpoint(timeMs));
    std::cout << "}\n" << std::flush;
}

ReportedLightState reportedState(const std::string& value) {
    return lumen::parseReportedLightState(value);
}

AutomationMode automationMode(const std::string& value) {
    return lumen::parseAutomationMode(value);
}

Observation readObservation(std::istream& input) {
    std::string marker;
    Observation observation;
    if (!(input >> marker)) throw std::runtime_error("Missing observation");
    const auto identifiers = [&](std::istream& stream) {
        return static_cast<bool>(stream >> std::quoted(observation.cameraId)
                                        >> std::quoted(observation.actorHint));
    };
    // Legacy IDs may span lines. New observations occupy exactly one record,
    // so a truncated ID or missing eye cannot consume the next command.
    if (marker == "OBS" && !identifiers(input)) {
        throw std::runtime_error("Malformed observation header");
    }
    std::string payload;
    std::getline(input, payload);
    std::istringstream record(std::move(payload));
    std::string posture;
    if ((marker != "OBS" && (marker != "OBS2" || !identifiers(record)))
        || !(record >> observation.position.x >> observation.position.y
                    >> observation.position.z >> observation.gaze.x
                    >> observation.gaze.y >> observation.gaze.z
                    >> observation.confidence >> posture)) {
        throw std::runtime_error("Malformed observation in FRAME");
    }
    observation.posture = lumen::parsePosture(posture);
    if (marker == "OBS2") {
        std::string policy;
        if (!(record >> policy) || policy == "legacy") {
            throw std::runtime_error("OBS2 requires explicit eye evidence or unknown");
        }
        auto& eye = observation.eye;
        eye.policy = lumen::parseSightPolicy(policy);
        if (eye.policy != lumen::SightPolicy::Unknown
            && !(record >> eye.origin.x >> eye.origin.y >> eye.origin.z >> eye.errorM)) {
            throw std::runtime_error("Malformed eye evidence in OBS2");
        }
    }
    std::string extra;
    if (record >> extra) throw std::runtime_error("Unexpected observation fields");
    return observation;
}

int run(const std::filesystem::path& project) {
    // Release the source snapshot (including reconstruction cells) as soon
    // as the immutable visibility topology has been compiled.
    SpatialEngine engine(engineWorld(lumen::WorldProjectStore::load(project)));
    std::cout << std::setprecision(std::numeric_limits<double>::max_digits10);
    std::string command;
    while (std::cin >> command) {
        bool consumed = false;
        try {
            if (command == "PING") {
                std::cout << R"({"type":"ok","eye_observation_version":1,"partial_frames":true,"compact_frames":true})"
                          << '\n' << std::flush;
            } else if (command == "FRAME" || command == "FRAME_UNKNOWN"
                       || command == "FRAME_PARTIAL") {
                lumen::Millis timeMs{};
                std::int64_t size{};
                std::string line;
                std::getline(std::cin, line);
                consumed = true;
                std::istringstream header(std::move(line));
                std::string option;
                std::string extra;
                // Numeric extraction stops at the first non-digit. Require a
                // separator so a suffix such as "0COMPACT" cannot opt in.
                if (!(header >> timeMs) || !std::isspace(header.peek())
                    || !(header >> size) || !std::in_range<std::size_t>(size)
                    || (!header.eof() && !std::isspace(header.peek()))
                    || ((header >> option) && (option != "COMPACT" || (header >> extra)))) {
                    throw std::runtime_error("Malformed FRAME header");
                }
                const auto count = static_cast<std::size_t>(size);
                std::vector<Observation> observations;
                // Do not allocate an entire batch on the strength of a header.
                observations.reserve(std::min<std::size_t>(count, 256));
                std::exception_ptr failure;
                for (std::size_t index = 0; index < count; ++index) {
                    try {
                        observations.push_back(readObservation(std::cin));
                    } catch (const std::exception&) {
                        // One reply per frame, including a failed batch.
                        if (!failure) failure = std::current_exception();
                        if (!std::cin) break;
                    }
                }
                if (failure) std::rethrow_exception(failure);
                if (command == "FRAME_UNKNOWN" && count != 0) {
                    throw std::runtime_error("A missing frame cannot contain observations");
                }
                if (command == "FRAME_PARTIAL" && count == 0) {
                    throw std::runtime_error("A partial frame requires observations");
                }
                const auto coverage = command == "FRAME"
                    ? lumen::FrameCoverage::Complete : lumen::FrameCoverage::Incomplete;
                if (option == "COMPACT") {
                    const auto occupancy = engine.processFrameInPlace(timeMs, observations, coverage);
                    writeFrame(engine, timeMs, occupancy);
                } else {
                    const auto frame = engine.processFrame(timeMs, observations, coverage);
                    writeFrame(engine, frame.atMs, frame.sectionOccupancy, &frame);
                }
            } else if (command == "REPORTED") {
                std::string fixtureId;
                std::string state;
                lumen::Millis observedAtMs{};
                bool causedByLumen{};
                if (!(std::cin >> std::quoted(fixtureId) >> state
                      >> observedAtMs >> causedByLumen)) {
                    throw std::runtime_error("Malformed REPORTED command");
                }
                engine.setFixtureReportedState(
                    fixtureId, reportedState(state),
                    observedAtMs, causedByLumen);
                std::cout << "{\"type\":\"ok\"}\n" << std::flush;
            } else if (command == "MODE") {
                std::string fixtureId;
                std::string mode;
                if (!(std::cin >> std::quoted(fixtureId) >> mode)) {
                    throw std::runtime_error("Malformed MODE command");
                }
                engine.setFixtureAutomationMode(
                    fixtureId, automationMode(mode));
                std::cout << "{\"type\":\"ok\"}\n" << std::flush;
            } else if (command == "CLEAR") {
                std::string sectionId;
                if (!(std::cin >> std::quoted(sectionId))) {
                    throw std::runtime_error("Malformed CLEAR command");
                }
                engine.clearOccupancy(sectionId);
                std::cout << "{\"type\":\"ok\"}\n" << std::flush;
            } else if (command == "RECONCILE") {
                std::string sectionId;
                std::size_t count{};
                lumen::Millis observedAtMs{};
                if (!(std::cin >> std::quoted(sectionId)
                      >> count >> observedAtMs)) {
                    throw std::runtime_error(
                        "Malformed RECONCILE command");
                }
                engine.reconcileOccupancy(
                    sectionId, count, observedAtMs);
                const auto frame = engine.reevaluate(observedAtMs);
                writeFrame(engine, frame.atMs, frame.sectionOccupancy, &frame);
            } else if (command == "RESTORE") {
                OccupancyCheckpoint checkpoint;
                lumen::Millis elapsedMs{};
                lumen::Millis nowMs{};
                std::size_t count{};
                if (!(std::cin >> checkpoint.capturedAtMs
                      >> elapsedMs >> nowMs >> count)) {
                    throw std::runtime_error("Malformed RESTORE header");
                }
                checkpoint.tokens.reserve(count);
                for (std::size_t index = 0; index < count; ++index) {
                    std::string marker;
                    OccupancyToken token;
                    if (!(std::cin >> marker
                          >> std::quoted(token.id)
                          >> std::quoted(token.sectionId)
                          >> std::quoted(token.trackId)
                          >> token.enteredAtMs
                          >> token.lastObservedAtMs
                          >> token.expiresAtMs
                          >> token.uncertain)
                        || marker != "TOKEN") {
                        throw std::runtime_error(
                            "Malformed occupancy token");
                    }
                    checkpoint.tokens.push_back(std::move(token));
                }
                engine.restoreOccupancy(checkpoint, elapsedMs, nowMs);
                std::cout << "{\"type\":\"ok\"}\n" << std::flush;
            } else {
                throw std::runtime_error("Unknown edge oracle command");
            }
        } catch (const std::exception& error) {
            std::cout << "{\"type\":\"error\",\"message\":"
                      << quoteJsonString(error.what()) << "}\n"
                      << std::flush;
            std::string remainder;
            if (!consumed) std::getline(std::cin, remainder);
        }
    }
    return 0;
}

} // namespace

int main(int argc, char** argv) {
    std::ios_base::sync_with_stdio(false);
    std::cin.tie(nullptr);
    try {
        if (argc != 3 || std::string(argv[1]) != "--world") {
            std::cerr << "usage: lumen_edge_oracle --world <project-directory>\n";
            return 2;
        }
        return run(argv[2]);
    } catch (const std::exception& error) {
        std::cerr << "lumen_edge_oracle: " << error.what() << '\n';
        return 1;
    }
}
