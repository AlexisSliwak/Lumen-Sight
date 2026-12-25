#include "lumen/engine.hpp"
#include "lumen/world.hpp"

#include <algorithm>
#include <filesystem>
#include <iomanip>
#include <iostream>
#include <limits>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

namespace {

using lumen::Aabb;
using lumen::ActivationReason;
using lumen::AutomationMode;
using lumen::Camera;
using lumen::EntityKind;
using lumen::FixtureRuntimeState;
using lumen::Material;
using lumen::Observation;
using lumen::OccupancyCheckpoint;
using lumen::OccupancyToken;
using lumen::Posture;
using lumen::ReportedLightState;
using lumen::SpatialEngine;
using lumen::SpatialWorld;
using lumen::Vec3;
using lumen::World;

std::string jsonString(const std::string& value) {
    std::ostringstream output;
    output << '"';
    for (const char byte : value) {
        const auto character = static_cast<unsigned char>(byte);
        switch (character) {
        case '"': output << "\\\""; break;
        case '\\': output << "\\\\"; break;
        case '\b': output << "\\b"; break;
        case '\f': output << "\\f"; break;
        case '\n': output << "\\n"; break;
        case '\r': output << "\\r"; break;
        case '\t': output << "\\t"; break;
        default:
            if (character < 0x20U) {
                output << "\\u"
                       << std::hex << std::setw(4) << std::setfill('0')
                       << static_cast<unsigned int>(character)
                       << std::dec << std::setfill(' ');
            } else {
                output << byte;
            }
        }
    }
    output << '"';
    return output.str();
}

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

Aabb nonZeroBounds(Aabb bounds) {
    constexpr double thickness = 0.02;
    if (bounds.max.x - bounds.min.x < thickness) {
        bounds.min.x -= thickness / 2.0;
        bounds.max.x += thickness / 2.0;
    }
    if (bounds.max.y - bounds.min.y < thickness) {
        bounds.min.y -= thickness / 2.0;
        bounds.max.y += thickness / 2.0;
    }
    if (bounds.max.z - bounds.min.z < thickness) {
        bounds.min.z -= thickness / 2.0;
        bounds.max.z += thickness / 2.0;
    }
    return bounds;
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
        Aabb obstacleBounds{};
        bool initialized = false;
        for (const Vec3& point : surface.vertices) {
            includePoint(obstacleBounds, initialized, point);
            includePoint(bounds, hasBounds, point);
        }
        world.obstacles.emplace(id, lumen::Obstacle{
            id,
            nonZeroBounds(obstacleBounds),
            surface.material,
            surface.dynamic,
            surface.active,
        });
    }
    for (const auto& [id, entity] : spatial.entities) {
        if (!entity.active
            || entity.kind == EntityKind::Person
            || entity.kind == EntityKind::Camera
            || entity.kind == EntityKind::LightZone) {
            continue;
        }
        const Aabb entityBounds = nonZeroBounds(entity.currentBounds());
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
        world.bounds = nonZeroBounds(bounds);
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
        output << "{\"id\":" << jsonString(token.id)
               << ",\"section_id\":" << jsonString(token.sectionId)
               << ",\"track_id\":" << jsonString(token.trackId)
               << ",\"entered_at_ms\":" << token.enteredAtMs
               << ",\"last_observed_at_ms\":" << token.lastObservedAtMs
               << ",\"expires_at_ms\":" << token.expiresAtMs
               << ",\"uncertain\":"
               << (token.uncertain ? "true" : "false")
               << '}';
    }
    output << "]}";
}

void writeFrame(
    const SpatialEngine& engine,
    const lumen::FrameResult& frame) {
    std::cout << "{\"type\":\"runtime\",\"at_ms\":" << frame.atMs;
    std::cout << ",\"tracks\":[";
    bool first = true;
    for (const lumen::Track& track : frame.tracks) {
        if (!first) std::cout << ',';
        first = false;
        std::cout << "{\"id\":" << jsonString(track.id)
                  << ",\"camera_id\":" << jsonString(track.sourceCamera)
                  << ",\"x\":" << track.position.x
                  << ",\"y\":" << track.position.y
                  << ",\"z\":" << track.position.z
                  << ",\"gaze_x\":" << track.gaze.x
                  << ",\"gaze_y\":" << track.gaze.y
                  << ",\"gaze_z\":" << track.gaze.z
                  << ",\"confidence\":" << track.confidence
                  << ",\"posture\":"
                  << jsonString(lumen::toString(track.posture))
                  << '}';
    }
    std::cout << "],\"rejected\":[";
    first = true;
    for (const lumen::RejectedObservation& rejected : frame.rejected) {
        if (!first) std::cout << ',';
        first = false;
        std::cout << "{\"camera_id\":" << jsonString(rejected.cameraId)
                  << ",\"actor_hint\":" << jsonString(rejected.actorHint)
                  << ",\"reason\":" << jsonString(rejected.reason)
                  << '}';
    }
    std::cout << "],\"occupancy\":[";
    first = true;
    for (const auto& [sectionId, occupancy] : frame.sectionOccupancy) {
        if (!first) std::cout << ',';
        first = false;
        const auto section = engine.world().sections.find(sectionId);
        lumen::Millis expiresAtMs{};
        for (const auto& [tokenId, token] : engine.occupancyTokens()) {
            static_cast<void>(tokenId);
            if (token.sectionId == sectionId) {
                expiresAtMs = std::max(expiresAtMs, token.expiresAtMs);
            }
        }
        std::cout << "{\"section_id\":" << jsonString(sectionId)
                  << ",\"name\":"
                  << jsonString(
                      section == engine.world().sections.end()
                          ? sectionId : section->second.name)
                  << ",\"count\":" << occupancy.count
                  << ",\"uncertain_count\":" << occupancy.uncertainCount
                  << ",\"uncertain\":"
                  << (occupancy.uncertain ? "true" : "false")
                  << ",\"outdoor\":"
                  << (
                      section != engine.world().sections.end()
                      && section->second.kind
                          == lumen::SectionKind::OutdoorProperty
                      ? "true" : "false")
                  << ",\"expires_at_ms\":" << expiresAtMs
                  << '}';
    }
    std::cout << "],\"zones\":[";
    first = true;
    for (const auto& [zoneId, reason] : frame.activationReasons) {
        if (!first) std::cout << ',';
        first = false;
        std::cout << "{\"zone_id\":" << jsonString(zoneId)
                  << ",\"active\":"
                  << (reason == ActivationReason::None ? "false" : "true")
                  << ",\"reason\":" << jsonString(lumen::toString(reason))
                  << ",\"transition\":"
                  << jsonString(lumen::toString(engine.lightState(zoneId)))
                  << '}';
    }
    std::cout << "],\"fixtures\":[";
    first = true;
    for (const auto& [fixtureId, fixture] : frame.fixtureStates) {
        if (!first) std::cout << ',';
        first = false;
        std::cout << "{\"fixture_id\":" << jsonString(fixtureId)
                  << ",\"desired_on\":"
                  << (fixture.desiredOn ? "true" : "false")
                  << ",\"reported\":"
                  << jsonString(lumen::toString(fixture.reported))
                  << ",\"connected\":"
                  << (fixture.connected ? "true" : "false")
                  << ",\"override_mode\":"
                  << jsonString(lumen::toString(fixture.automationMode))
                  << ",\"last_reason\":"
                  << jsonString(lumen::toString(fixture.lastReason))
                  << ",\"observed_at_ms\":" << fixture.observedAtMs
                  << '}';
    }
    std::cout << "],\"commands\":[";
    first = true;
    for (const lumen::LightCommand& command : frame.commands) {
        if (!first) std::cout << ',';
        first = false;
        std::cout << "{\"at_ms\":" << command.atMs
                  << ",\"zone_id\":" << jsonString(command.zoneId)
                  << ",\"on\":" << (command.on ? "true" : "false")
                  << ",\"reason\":" << jsonString(lumen::toString(command.reason))
                  << '}';
    }
    std::cout << "],\"checkpoint\":";
    writeCheckpoint(
        std::cout, engine.occupancyCheckpoint(frame.atMs));
    std::cout << "}\n" << std::flush;
}

ReportedLightState reportedState(const std::string& value) {
    return lumen::parseReportedLightState(value);
}

AutomationMode automationMode(const std::string& value) {
    return lumen::parseAutomationMode(value);
}

int run(const std::filesystem::path& project) {
    const SpatialWorld spatial = lumen::WorldProjectStore::load(project);
    SpatialEngine engine(engineWorld(spatial));
    std::string command;
    while (std::cin >> command) {
        try {
            if (command == "FRAME") {
                lumen::Millis timeMs{};
                std::size_t count{};
                if (!(std::cin >> timeMs >> count)) {
                    throw std::runtime_error("Malformed FRAME header");
                }
                std::vector<Observation> observations;
                observations.reserve(count);
                for (std::size_t index = 0; index < count; ++index) {
                    std::string marker;
                    Observation observation;
                    std::string posture;
                    if (!(std::cin >> marker
                          >> std::quoted(observation.cameraId)
                          >> std::quoted(observation.actorHint)
                          >> observation.position.x
                          >> observation.position.y
                          >> observation.position.z
                          >> observation.gaze.x
                          >> observation.gaze.y
                          >> observation.gaze.z
                          >> observation.confidence
                          >> posture)
                        || marker != "OBS") {
                        throw std::runtime_error(
                            "Malformed observation in FRAME");
                    }
                    observation.posture = lumen::parsePosture(posture);
                    observations.push_back(std::move(observation));
                }
                writeFrame(engine, engine.processFrame(timeMs, observations));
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
                writeFrame(engine, engine.reevaluate(observedAtMs));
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
                      << jsonString(error.what()) << "}\n"
                      << std::flush;
            std::string remainder;
            std::getline(std::cin, remainder);
        }
    }
    return 0;
}

} // namespace

int main(int argc, char** argv) {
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
