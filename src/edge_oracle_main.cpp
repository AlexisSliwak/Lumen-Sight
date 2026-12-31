#include "lumen/engine.hpp"
#include "lumen/world.hpp"
#include "detail/sight_json.hpp"

#include <algorithm>
#include <cctype>
#include <charconv>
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
#include <string_view>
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
using lumen::detail::appendJsonDouble;
using lumen::detail::appendQuotedJsonString;
using lumen::detail::appendSight;
using lumen::detail::quoteJsonString;

template <typename Int>
void appendJsonInt(std::string& out, Int value) {
    char text[32];
    const auto res = std::to_chars(text, text + sizeof(text), value);
    out.append(text, res.ptr);
}

template <typename T>
concept HasDoubleFromChars = requires(const char* first, const char* last, T& out) {
    std::from_chars(first, last, out);
};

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

void appendCheckpoint(
    std::string& out,
    const OccupancyCheckpoint& checkpoint) {
    out += "{\"captured_at_ms\":";
    appendJsonInt(out, checkpoint.capturedAtMs);
    out += ",\"tokens\":[";
    bool first = true;
    for (const OccupancyToken& token : checkpoint.tokens) {
        if (!first) out.push_back(',');
        first = false;
        out += "{\"id\":";
        appendQuotedJsonString(out, token.id);
        out += ",\"section_id\":";
        appendQuotedJsonString(out, token.sectionId);
        out += ",\"track_id\":";
        appendQuotedJsonString(out, token.trackId);
        out += ",\"entered_at_ms\":";
        appendJsonInt(out, token.enteredAtMs);
        out += ",\"last_observed_at_ms\":";
        appendJsonInt(out, token.lastObservedAtMs);
        out += ",\"expires_at_ms\":";
        appendJsonInt(out, token.expiresAtMs);
        out += ",\"uncertain\":";
        out += token.uncertain ? "true}" : "false}";
    }
    out += "]}";
}

void appendObservations(std::string& out, const lumen::FrameResult& frame) {
    out += ",\"tracks\":[";
    bool first = true;
    for (const lumen::Track& track : frame.tracks) {
        if (!first) out.push_back(',');
        first = false;
        out += "{\"id\":";
        appendQuotedJsonString(out, track.id);
        out += ",\"camera_id\":";
        appendQuotedJsonString(out, track.sourceCamera);
        out += ",\"x\":";
        appendJsonDouble(out, track.position.x);
        out += ",\"y\":";
        appendJsonDouble(out, track.position.y);
        out += ",\"z\":";
        appendJsonDouble(out, track.position.z);
        out += ",\"gaze_x\":";
        appendJsonDouble(out, track.gaze.x);
        out += ",\"gaze_y\":";
        appendJsonDouble(out, track.gaze.y);
        out += ",\"gaze_z\":";
        appendJsonDouble(out, track.gaze.z);
        out += ",\"confidence\":";
        appendJsonDouble(out, track.confidence);
        out += ",\"posture\":";
        appendQuotedJsonString(out, lumen::toString(track.posture));
        out.push_back('}');
    }
    out += "],\"rejected\":[";
    first = true;
    for (const lumen::RejectedObservation& rejected : frame.rejected) {
        if (!first) out.push_back(',');
        first = false;
        out += "{\"camera_id\":";
        appendQuotedJsonString(out, rejected.cameraId);
        out += ",\"actor_hint\":";
        appendQuotedJsonString(out, rejected.actorHint);
        out += ",\"reason\":";
        appendQuotedJsonString(out, rejected.reason);
        out.push_back('}');
    }
    out.push_back(']');
}

void appendOccupancy(
    std::string& out,
    const SpatialEngine& engine,
    const std::map<std::string, lumen::SectionOccupancy>& sections) {
    out += ",\"occupancy\":[";
    bool first = true;
    for (const auto& [sectionId, occupancy] : sections) {
        if (!first) out.push_back(',');
        first = false;
        const auto section = engine.world().sections.find(sectionId);
        out += "{\"section_id\":";
        appendQuotedJsonString(out, sectionId);
        out += ",\"name\":";
        appendQuotedJsonString(
            out, section == engine.world().sections.end()
                     ? sectionId : section->second.name);
        out += ",\"count\":";
        appendJsonInt(out, occupancy.count);
        out += ",\"uncertain_count\":";
        appendJsonInt(out, occupancy.uncertainCount);
        out += ",\"coverage_uncertain\":";
        out += occupancy.coverageUncertain ? "true" : "false";
        out += ",\"coverage\":";
        appendQuotedJsonString(
            out, section == engine.world().sections.end()
                     ? "" : lumen::toString(section->second.coverage));
        out += ",\"inferred_occupancy_enabled\":";
        out += (section != engine.world().sections.end()
                && section->second.occupancyPolicy
                    == lumen::OccupancyPolicy::InferFromPortals)
            ? "true" : "false";
        out += ",\"uncertain\":";
        out += occupancy.uncertain ? "true" : "false";
        out += ",\"outdoor\":";
        out += (section != engine.world().sections.end()
                && section->second.kind
                    == lumen::SectionKind::OutdoorProperty)
            ? "true" : "false";
        out += ",\"expires_at_ms\":";
        appendJsonInt(out, occupancy.expiresAtMs);
        out.push_back('}');
    }
    out.push_back(']');
}

void appendZones(std::string& out, const SpatialEngine& engine) {
    out += ",\"zones\":[";
    bool first = true;
    for (const auto& [zoneId, zone] : engine.world().zones) {
        if (!first) out.push_back(',');
        first = false;
        const lumen::LightState state = engine.lightState(zoneId);
        const bool active = state == lumen::LightState::On
            || state == lumen::LightState::PendingOff;
        const auto reason = engine.activationReason(zoneId);
        const auto section = engine.world().sections.find(zone.sectionId);
        const bool outdoorOccupancy = reason == lumen::ActivationReason::BlindOccupancy
            && section != engine.world().sections.end()
            && section->second.kind == lumen::SectionKind::OutdoorProperty;
        out += "{\"zone_id\":";
        appendQuotedJsonString(out, zoneId);
        out += ",\"active\":";
        out += active ? "true" : "false";
        out += ",\"outdoor_occupancy\":";
        out += outdoorOccupancy ? "true" : "false";
        out += ",\"reason\":";
        appendQuotedJsonString(out, lumen::toString(reason));
        out += ",\"transition\":";
        appendQuotedJsonString(out, lumen::toString(state));
        out += ",\"sight\":";
        appendSight(out, engine.sight(zoneId));
        out.push_back('}');
    }
    out.push_back(']');
}

void appendFixturesAndCommands(std::string& out, const lumen::FrameResult& frame) {
    out += ",\"fixtures\":[";
    bool first = true;
    for (const auto& [fixtureId, fixture] : frame.fixtureStates) {
        if (!first) out.push_back(',');
        first = false;
        out += "{\"fixture_id\":";
        appendQuotedJsonString(out, fixtureId);
        out += ",\"desired_on\":";
        out += fixture.desiredOn ? "true" : "false";
        out += ",\"reported\":";
        appendQuotedJsonString(out, lumen::toString(fixture.reported));
        out += ",\"connected\":";
        out += fixture.connected ? "true" : "false";
        out += ",\"override_mode\":";
        appendQuotedJsonString(out, lumen::toString(fixture.automationMode));
        out += ",\"last_reason\":";
        appendQuotedJsonString(out, lumen::toString(fixture.lastReason));
        out += ",\"observed_at_ms\":";
        appendJsonInt(out, fixture.observedAtMs);
        out.push_back('}');
    }
    out += "],\"commands\":[";
    first = true;
    for (const lumen::LightCommand& command : frame.commands) {
        if (!first) out.push_back(',');
        first = false;
        out += "{\"at_ms\":";
        appendJsonInt(out, command.atMs);
        out += ",\"zone_id\":";
        appendQuotedJsonString(out, command.zoneId);
        out += ",\"on\":";
        out += command.on ? "true" : "false";
        out += ",\"reason\":";
        appendQuotedJsonString(out, lumen::toString(command.reason));
        out.push_back('}');
    }
    out.push_back(']');
}

void writeFrame(
    std::string& out,
    const SpatialEngine& engine, lumen::Millis timeMs,
    const std::map<std::string, lumen::SectionOccupancy>& occupancy,
    const lumen::FrameResult* details = nullptr) {
    out.clear();
    out += "{\"type\":\"runtime\",\"at_ms\":";
    appendJsonInt(out, timeMs);
    if (details) appendObservations(out, *details);
    appendOccupancy(out, engine, occupancy);
    appendZones(out, engine);
    if (details) appendFixturesAndCommands(out, *details);
    out += ",\"checkpoint\":";
    appendCheckpoint(out, engine.occupancyCheckpoint(timeMs));
    out += "}\n";
    std::cout.write(out.data(), static_cast<std::streamsize>(out.size()));
    std::cout.flush();
}

// Fast zero-allocation parser for canonical single-line OBS2 records.
// Falls back to std::istringstream for legacy multi-line OBS or unusual formatting.
struct LineCursor {
    const char* cur{};
    const char* end{};

    static bool isWs(char c) {
        return std::isspace(static_cast<unsigned char>(c)) != 0;
    }

    void skipWs() {
        while (cur < end && isWs(*cur)) ++cur;
    }

    [[nodiscard]] bool eof() {
        skipWs();
        return cur == end;
    }

    [[nodiscard]] std::string_view token() {
        skipWs();
        const char* start = cur;
        while (cur < end && !isWs(*cur)) ++cur;
        return {start, static_cast<std::size_t>(cur - start)};
    }

    [[nodiscard]] bool quoted(std::string& out) {
        skipWs();
        if (cur == end) return false;
        if (*cur != '"') {
            const auto t = token();
            out.assign(t.data(), t.size());
            return !out.empty();
        }
        ++cur;
        out.clear();
        while (cur < end) {
            const char ch = *cur++;
            if (ch == '"') return true;
            if (ch == '\\') {
                if (cur == end) return false;
                out.push_back(*cur++);
            } else {
                out.push_back(ch);
            }
        }
        return false;
    }

    // Keep the call dependent so libraries without floating-point from_chars
    // can compile the stream fallback.
    template <typename Number>
    [[nodiscard]] bool readDouble(Number& value) {
        const auto t = token();
        if (t.empty()) return false;
        if constexpr (HasDoubleFromChars<Number>) {
            const auto res = std::from_chars(t.data(), t.data() + t.size(), value);
            return res.ec == std::errc{} && res.ptr == t.data() + t.size();
        } else {
            return false;
        }
    }
};

bool tryParseObs2Line(std::string_view line, Observation& observation) {
    if constexpr (!HasDoubleFromChars<double>) {
        static_cast<void>(line);
        static_cast<void>(observation);
        return false;
    } else {
        LineCursor cursor{line.data(), line.data() + line.size()};
        if (!cursor.quoted(observation.cameraId)
            || !cursor.quoted(observation.actorHint)
            || !cursor.readDouble(observation.position.x)
            || !cursor.readDouble(observation.position.y)
            || !cursor.readDouble(observation.position.z)
            || !cursor.readDouble(observation.gaze.x)
            || !cursor.readDouble(observation.gaze.y)
            || !cursor.readDouble(observation.gaze.z)
            || !cursor.readDouble(observation.confidence)) {
            return false;
        }
        const auto postureTok = cursor.token();
        if (postureTok.empty()) return false;
        observation.posture = lumen::parsePosture(std::string(postureTok));
        const auto policyTok = cursor.token();
        if (policyTok.empty() || policyTok == "legacy") return false;
        auto& eye = observation.eye;
        eye.policy = lumen::parseSightPolicy(std::string(policyTok));
        if (eye.policy != lumen::SightPolicy::Unknown) {
            if (!cursor.readDouble(eye.origin.x)
                || !cursor.readDouble(eye.origin.y)
                || !cursor.readDouble(eye.origin.z)
                || !cursor.readDouble(eye.errorM)) {
                return false;
            }
        }
        return cursor.eof();
    }
}

ReportedLightState reportedState(const std::string& value) {
    return lumen::parseReportedLightState(value);
}

AutomationMode automationMode(const std::string& value) {
    return lumen::parseAutomationMode(value);
}

Observation readObservation(std::istream& input, std::string& payload) {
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
    std::getline(input, payload);
    if (marker == "OBS2") {
        // Fast path for standard finite decimal OBS2 lines; fall back to
        // stream parsing so edge cases (e.g. non-standard numeric spellings or
        // exact error messages) match identically.
        try {
            if (tryParseObs2Line(payload, observation)) return observation;
        } catch (...) {
            // Fall through to stream path for canonical error reporting.
        }
        observation = {};
    }
    std::istringstream record(payload);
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
    // Visibility never uses reconstruction cells. Release the rest of the
    // source snapshot once its immutable topology has been compiled.
    SpatialEngine engine(engineWorld(lumen::WorldProjectStore::loadWithoutVoxels(project)));
    std::cout << std::setprecision(std::numeric_limits<double>::max_digits10);
    std::string outBuffer;
    outBuffer.reserve(4096);
    std::string obsPayload;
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
                        observations.push_back(readObservation(std::cin, obsPayload));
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
                    writeFrame(outBuffer, engine, timeMs, occupancy);
                } else {
                    const auto frame = engine.processFrame(timeMs, observations, coverage);
                    writeFrame(outBuffer, engine, frame.atMs, frame.sectionOccupancy, &frame);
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
                writeFrame(outBuffer, engine, frame.atMs, frame.sectionOccupancy, &frame);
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
