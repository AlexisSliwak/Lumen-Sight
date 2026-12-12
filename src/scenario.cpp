#include "lumen/scenario.hpp"
#include "lumen/editor_app.hpp"
#include "lumen/editor_graphics.hpp"
#include "lumen/reconstruction.hpp"
#include "detail/sight_json.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <cmath>
#include <fstream>
#include <iomanip>
#include <limits>
#include <map>
#include <set>
#include <sstream>
#include <stdexcept>
#include <utility>

namespace lumen {
namespace {

using Fields = std::map<std::string, std::string>;

struct Event {
    Millis timeMs{};
    std::string action;
    Fields fields;
    std::size_t line{};
};

struct ParsedScenario {
    World world;
    EngineConfig config;
    SpatialWorld pathWorld;
    std::map<std::string, Posture> personPostures;
    std::vector<Event> events;
};

[[nodiscard]] std::string trim(std::string value) {
    const auto notSpace = [](unsigned char character) {
        return !std::isspace(character);
    };
    value.erase(value.begin(), std::find_if(value.begin(), value.end(), notSpace));
    value.erase(std::find_if(value.rbegin(), value.rend(), notSpace).base(), value.end());
    return value;
}

[[nodiscard]] std::string stripComment(const std::string& line) {
    bool quoted = false;
    for (std::size_t index = 0; index < line.size(); ++index) {
        if (line[index] == '"' && (index == 0 || line[index - 1] != '\\')) {
            quoted = !quoted;
        } else if (line[index] == '#' && !quoted) {
            return line.substr(0, index);
        }
    }
    return line;
}

[[nodiscard]] std::vector<std::string> tokenize(const std::string& line) {
    std::vector<std::string> tokens;
    std::string current;
    bool quoted = false;
    bool escaped = false;
    for (char character : line) {
        if (escaped) {
            current.push_back(character);
            escaped = false;
        } else if (character == '\\' && quoted) {
            escaped = true;
        } else if (character == '"') {
            quoted = !quoted;
        } else if (std::isspace(static_cast<unsigned char>(character)) && !quoted) {
            if (!current.empty()) {
                tokens.push_back(current);
                current.clear();
            }
        } else {
            current.push_back(character);
        }
    }
    if (quoted) {
        throw std::runtime_error("Unterminated quote");
    }
    if (!current.empty()) {
        tokens.push_back(current);
    }
    return tokens;
}

[[nodiscard]] Fields parseFields(
    const std::vector<std::string>& tokens, std::size_t start) {
    Fields result;
    for (std::size_t index = start; index < tokens.size(); ++index) {
        const std::size_t equals = tokens[index].find('=');
        if (equals == std::string::npos || equals == 0) {
            throw std::runtime_error("Expected key=value, got '" + tokens[index] + "'");
        }
        result[tokens[index].substr(0, equals)] = tokens[index].substr(equals + 1);
    }
    return result;
}

[[nodiscard]] const std::string& required(const Fields& fields, const std::string& key) {
    const auto found = fields.find(key);
    if (found == fields.end()) {
        throw std::runtime_error("Missing required field '" + key + "'");
    }
    return found->second;
}

[[nodiscard]] std::string optional(
    const Fields& fields, const std::string& key, std::string fallback) {
    const auto found = fields.find(key);
    return found == fields.end() ? std::move(fallback) : found->second;
}

[[nodiscard]] double parseDouble(const std::string& value) {
    std::size_t consumed{};
    const double result = std::stod(value, &consumed);
    if (consumed != value.size()) {
        throw std::runtime_error("Invalid number '" + value + "'");
    }
    return result;
}

[[nodiscard]] int parseInt(const std::string& value) {
    std::size_t consumed{};
    const int result = std::stoi(value, &consumed);
    if (consumed != value.size()) {
        throw std::runtime_error("Invalid integer '" + value + "'");
    }
    return result;
}

[[nodiscard]] Millis parseDuration(const std::string& value) {
    const std::size_t suffix = value.ends_with("ms") ? 2U
        : value.ends_with('s') ? 1U : 0U;
    std::size_t consumed{};
    if (suffix == 0) {
        const Millis result = std::stoll(value, &consumed);
        if (consumed != value.size() || result < 0) {
            throw std::runtime_error("Invalid duration '" + value + "'");
        }
        return result;
    }
    const std::string number = value.substr(0, value.size() - suffix);
    const long double milliseconds = std::stold(number, &consumed)
        * (suffix == 1 ? 1000.0L : 1.0L);
    const long double rounded = std::round(milliseconds);
    // The exclusive 2^63 bound is exactly representable even on platforms
    // where long double has only double precision.
    const long double upper = -static_cast<long double>(
        std::numeric_limits<Millis>::min());
    if (consumed != number.size() || !std::isfinite(milliseconds)
        || milliseconds < 0 || rounded >= upper) {
        throw std::runtime_error("Duration is out of range: '" + value + "'");
    }
    return static_cast<Millis>(rounded);
}

[[nodiscard]] bool parseBool(const std::string& value) {
    if (value == "true" || value == "1" || value == "on" || value == "open") return true;
    if (value == "false" || value == "0" || value == "off" || value == "closed") return false;
    throw std::runtime_error("Invalid boolean '" + value + "'");
}

[[nodiscard]] Vec3 parseVec3(const std::string& value) {
    std::istringstream input(value);
    std::string part;
    std::vector<double> components;
    while (std::getline(input, part, ',')) {
        components.push_back(parseDouble(trim(part)));
    }
    if (components.size() != 3) {
        throw std::runtime_error("Expected x,y,z vector, got '" + value + "'");
    }
    return {components[0], components[1], components[2]};
}

[[nodiscard]] std::vector<Vec3> parsePolygon(
    const std::string& value) {
    std::vector<Vec3> result;
    std::istringstream input(value);
    std::string point;
    while (std::getline(input, point, ';')) {
        result.push_back(parseVec3(trim(point)));
    }
    if (result.size() < 3U) {
        throw std::runtime_error(
            "A polygon requires at least three points");
    }
    return result;
}

[[nodiscard]] std::set<std::string> parseSet(const std::string& value) {
    std::set<std::string> result;
    if (value == "-" || value.empty()) {
        return result;
    }
    std::istringstream input(value);
    std::string part;
    while (std::getline(input, part, ',')) {
        result.insert(trim(part));
    }
    return result;
}

[[nodiscard]] std::vector<std::string> split(
    const std::string& value,
    char delimiter) {
    std::vector<std::string> result;
    std::istringstream input(value);
    std::string part;
    while (std::getline(input, part, delimiter)) {
        result.push_back(trim(part));
    }
    return result;
}

struct NamedCount {
    std::string id;
    int count{};
};

[[nodiscard]] NamedCount parseNamedCount(const std::string& value) {
    const std::size_t colon = value.rfind(':');
    if (colon == std::string::npos || colon == 0 || colon + 1 >= value.size()) {
        throw std::runtime_error(
            "Expected entity:count, got '" + value + "'");
    }
    return {value.substr(0, colon), parseInt(value.substr(colon + 1))};
}

struct VoxelExpectation {
    Vec3 point;
    std::string semantic;
};

[[nodiscard]] VoxelExpectation parseVoxelExpectation(const std::string& value) {
    const std::size_t colon = value.rfind(':');
    if (colon == std::string::npos || colon == 0 || colon + 1 >= value.size()) {
        throw std::runtime_error(
            "Expected x,y,z:semantic|absent, got '" + value + "'");
    }
    return {parseVec3(value.substr(0, colon)), value.substr(colon + 1)};
}

[[nodiscard]] SpatialEntity parseEditorEntity(const Fields& fields) {
    SpatialEntity entity;
    entity.id = required(fields, "id");
    entity.kind = parseEntityKind(optional(fields, "kind", "furniture"));
    entity.closedBounds = {
        parseVec3(required(fields, "min")),
        parseVec3(required(fields, "max")),
    };
    if (!finite(entity.closedBounds.min)
        || !finite(entity.closedBounds.max)
        || entity.closedBounds.min.x >= entity.closedBounds.max.x
        || entity.closedBounds.min.y >= entity.closedBounds.max.y
        || entity.closedBounds.min.z >= entity.closedBounds.max.z) {
        throw std::runtime_error("Editor entity bounds must have positive volume");
    }
    entity.dynamic = parseBool(optional(
        fields, "dynamic",
        entity.kind == EntityKind::LightZone ? "false" : "true"));
    entity.locked = parseBool(optional(fields, "locked", "false"));
    entity.openOffset =
        parseVec3(optional(fields, "open_offset", "0,0,0"));
    entity.openRotationDegrees =
        parseVec3(optional(fields, "open_rotation", "0,0,0"));
    entity.parameter =
        parseDouble(optional(fields, "parameter", "0"));
    entity.editorType = optional(
        fields, "type",
        entity.kind == EntityKind::LightZone ? "zone" : "box");
    if (parseBool(optional(fields, "topology", "true"))) {
        const EditorMesh mesh = boxMesh(entity.closedBounds);
        entity.controlVertices = mesh.vertices;
        entity.controlEdges = mesh.edges;
        entity.controlFaces = mesh.faces;
    }
    return entity;
}

[[nodiscard]] EditorSelectionMode parseEditorSelectionMode(
    const std::string& value) {
    if (value == "object") return EditorSelectionMode::Object;
    if (value == "vertex") return EditorSelectionMode::Vertex;
    if (value == "edge") return EditorSelectionMode::Edge;
    if (value == "face") return EditorSelectionMode::Face;
    throw std::runtime_error("Unknown editor selection mode '" + value + "'");
}

[[nodiscard]] GraphicsBackend parseGraphicsBackend(
    const std::string& value) {
    if (value == "auto") return GraphicsBackend::Auto;
    if (value == "vulkan") return GraphicsBackend::Vulkan;
    if (value == "portable") return GraphicsBackend::Portable;
    throw std::runtime_error("Unknown graphics backend '" + value + "'");
}

[[nodiscard]] GraphicsPresentation parseGraphicsPresentation(
    const std::string& value) {
    if (value == "vsync") return GraphicsPresentation::VSync;
    if (value == "low-latency" || value == "low_latency") {
        return GraphicsPresentation::LowLatency;
    }
    if (value == "uncapped") return GraphicsPresentation::Uncapped;
    throw std::runtime_error(
        "Unknown graphics presentation mode '" + value + "'");
}

[[nodiscard]] GraphicsAdapterType parseGraphicsAdapterType(
    const std::string& value) {
    if (value == "discrete") return GraphicsAdapterType::Discrete;
    if (value == "integrated") return GraphicsAdapterType::Integrated;
    if (value == "virtual") return GraphicsAdapterType::Virtual;
    if (value == "cpu") return GraphicsAdapterType::Cpu;
    if (value == "other") return GraphicsAdapterType::Other;
    throw std::runtime_error("Unknown graphics adapter type '" + value + "'");
}

[[nodiscard]] GraphicsPreset parseGraphicsPreset(
    const std::string& value) {
    if (value == "custom") return GraphicsPreset::Custom;
    if (value == "performance") return GraphicsPreset::Performance;
    if (value == "balanced") return GraphicsPreset::Balanced;
    if (value == "quality") return GraphicsPreset::Quality;
    throw std::runtime_error("Unknown graphics preset '" + value + "'");
}

[[nodiscard]] std::vector<std::uint32_t> parseUnsignedList(
    const std::string& value) {
    std::vector<std::uint32_t> result;
    std::istringstream input(value);
    std::string part;
    while (std::getline(input, part, ',')) {
        const int parsed = parseInt(trim(part));
        if (parsed <= 0) {
            throw std::runtime_error(
                "Graphics capability values must be positive");
        }
        result.push_back(static_cast<std::uint32_t>(parsed));
    }
    if (result.empty()) {
        throw std::runtime_error(
            "Graphics capability list may not be empty");
    }
    return result;
}

[[nodiscard]] std::string joinVertexIndices(
    const std::vector<std::uint16_t>& indices) {
    if (indices.empty()) return "-";
    std::ostringstream output;
    for (std::size_t index = 0; index < indices.size(); ++index) {
        if (index != 0) output << ',';
        output << indices[index];
    }
    return output.str();
}

[[nodiscard]] std::string joinElementIndices(
    const std::vector<std::size_t>& indices) {
    if (indices.empty()) return "-";
    std::ostringstream output;
    for (std::size_t index = 0; index < indices.size(); ++index) {
        if (index != 0) output << ',';
        output << indices[index];
    }
    return output.str();
}

[[nodiscard]] std::string joinVertexReferences(
    const std::set<EditorVertexRef>& references) {
    if (references.empty()) return "-";
    std::ostringstream output;
    std::size_t index{};
    for (const EditorVertexRef& reference : references) {
        if (index++ != 0) output << ',';
        output << reference.entityId << ':' << reference.vertexIndex;
    }
    return output.str();
}

struct VertexExpectation {
    std::string entityId;
    std::size_t vertexIndex{};
    Vec3 point;
};

struct NamedVector {
    std::string id;
    Vec3 value;
};

[[nodiscard]] NamedVector parseNamedVector(const std::string& value) {
    const std::size_t colon = value.find(':');
    if (colon == std::string::npos || colon == 0 || colon + 1 >= value.size()) {
        throw std::runtime_error(
            "Expected person:x,y,z, got '" + value + "'");
    }
    return {value.substr(0, colon), parseVec3(value.substr(colon + 1))};
}

[[nodiscard]] TimelineRate parseTimelineRate(const std::string& value) {
    if (value == "0.25" || value == "0.25x" || value == "quarter") {
        return TimelineRate::Quarter;
    }
    if (value == "0.5" || value == "0.5x" || value == "half") {
        return TimelineRate::Half;
    }
    if (value == "1" || value == "1x" || value == "normal") {
        return TimelineRate::Normal;
    }
    if (value == "2" || value == "2x" || value == "double") {
        return TimelineRate::Double;
    }
    if (value == "4" || value == "4x" || value == "quadruple") {
        return TimelineRate::Quadruple;
    }
    throw std::runtime_error("Unknown playback rate '" + value + "'");
}

[[nodiscard]] std::string timelineRateText(TimelineRate rate) {
    switch (rate) {
    case TimelineRate::Quarter: return "0.25x";
    case TimelineRate::Half: return "0.5x";
    case TimelineRate::Normal: return "1x";
    case TimelineRate::Double: return "2x";
    case TimelineRate::Quadruple: return "4x";
    }
    return "unknown";
}

[[nodiscard]] std::string playbackStateText(TimelinePlaybackState state) {
    switch (state) {
    case TimelinePlaybackState::Paused: return "paused";
    case TimelinePlaybackState::Playing: return "playing";
    case TimelinePlaybackState::Completed: return "completed";
    }
    return "unknown";
}

[[nodiscard]] std::int64_t durationNs(const std::string& value) {
    constexpr std::int64_t nanosPerMilli = 1'000'000LL;
    const Millis milliseconds = parseDuration(value);
    if (milliseconds < 0
        || milliseconds > std::numeric_limits<std::int64_t>::max()
            / nanosPerMilli) {
        throw std::runtime_error("Timeline duration is out of range");
    }
    return milliseconds * nanosPerMilli;
}

[[nodiscard]] bool nearVector(
    const Vec3& lhs, const Vec3& rhs, double epsilon = 1e-6) {
    return std::abs(lhs.x - rhs.x) <= epsilon
        && std::abs(lhs.y - rhs.y) <= epsilon
        && std::abs(lhs.z - rhs.z) <= epsilon;
}

[[nodiscard]] VertexExpectation parseVertexExpectation(
    const std::string& value) {
    const std::size_t firstColon = value.find(':');
    const std::size_t secondColon = value.find(':', firstColon + 1);
    if (firstColon == std::string::npos
        || secondColon == std::string::npos
        || firstColon == 0
        || secondColon + 1 >= value.size()) {
        throw std::runtime_error(
            "Expected entity:index:x,y,z, got '" + value + "'");
    }
    return {
        value.substr(0, firstColon),
        static_cast<std::size_t>(parseInt(
            value.substr(firstColon + 1, secondColon - firstColon - 1))),
        parseVec3(value.substr(secondColon + 1)),
    };
}

void applyConfig(EngineConfig& config, const Fields& fields) {
    for (const auto& [key, value] : fields) {
        if (key == "association_gap") {
            config.temporalAssociationGapMs = parseDuration(value);
        } else if (key == "portal_window") {
            config.portalCrossingWindowMs = parseDuration(value);
        } else if (key == "uncertain_after") {
            config.indoorUncertainAfterMs = parseDuration(value);
        } else if (key == "sight_hold") {
            config.uncertainSightHoldMs = parseDuration(value);
        } else if (key == "dedup_m") {
            config.dedupRadiusM = parseDouble(value);
        } else if (key == "carve_m") {
            config.carveRadiusM = parseDouble(value);
        } else if (key == "min_depth_m") {
            config.minDepthM = parseDouble(value);
        } else if (key == "max_view_m") {
            config.maxViewDistanceM = parseDouble(value);
        } else if (key == "walking_fov") {
            config.walkingFovDeg = parseDouble(value);
        } else if (key == "standing_fov") {
            config.standingFovDeg = parseDouble(value);
        } else if (key == "sitting_fov") {
            config.sittingFovDeg = parseDouble(value);
        } else if (key == "lying_fov") {
            config.lyingFovDeg = parseDouble(value);
        } else if (key == "association_m") {
            config.temporalAssociationRadiusM = parseDouble(value);
        }
        else throw std::runtime_error("Unknown config field '" + key + "'");
    }
}

[[nodiscard]] ParsedScenario parseScenario(const std::filesystem::path& path) {
    std::ifstream input(path);
    if (!input) {
        throw std::runtime_error("Could not open scenario: " + path.string());
    }

    ParsedScenario scenario;
    std::string rawLine;
    std::size_t lineNumber{};
    std::size_t statementLine{};
    std::string continuation;
    Millis lastEventTime{};
    bool sawEvent = false;
    while (std::getline(input, rawLine)) {
        ++lineNumber;
        std::string line = trim(stripComment(rawLine));
        if (line.empty()) continue;
        if (continuation.empty()) {
            statementLine = lineNumber;
        }
        const bool continues = line.ends_with('\\');
        if (continues) {
            line.pop_back();
            line = trim(line);
        }
        if (!continuation.empty()) {
            continuation.push_back(' ');
        }
        continuation += line;
        if (continues) {
            continue;
        }
        line = std::move(continuation);
        continuation.clear();

        try {
            const std::vector<std::string> tokens = tokenize(line);
            if (tokens.empty()) continue;

            if (tokens[0] == "at") {
                if (tokens.size() < 3) {
                    throw std::runtime_error("Expected: at <time> <action> [key=value...]");
                }
                const bool relative = tokens[1].starts_with('+');
                const std::string durationText = relative ? tokens[1].substr(1) : tokens[1];
                const Millis parsedTime = parseDuration(durationText);
                if (relative && parsedTime > std::numeric_limits<Millis>::max() - lastEventTime) {
                    throw std::runtime_error("Relative event time is out of range");
                }
                const Millis timeMs = relative ? lastEventTime + parsedTime : parsedTime;
                if (!scenario.pathWorld.entities.empty()
                    && timeMs > std::numeric_limits<std::int64_t>::max() / 1'000'000LL) {
                    throw std::runtime_error("Timeline event time is out of range");
                }
                if (timeMs < lastEventTime) {
                    throw std::runtime_error("Event times must be non-decreasing");
                }
                scenario.events.push_back({
                    timeMs, tokens[2], parseFields(tokens, 3), statementLine,
                });
                lastEventTime = timeMs;
                sawEvent = true;
                continue;
            }

            if (sawEvent) {
                throw std::runtime_error("World declarations must appear before the first event");
            }
            const Fields fields = parseFields(tokens, 1);
            if (tokens[0] == "world") {
                scenario.world.bounds = {
                    parseVec3(required(fields, "min")),
                    parseVec3(required(fields, "max")),
                };
            } else if (tokens[0] == "property") {
                PropertyBoundary boundary;
                boundary.polygon =
                    parsePolygon(required(fields, "polygon"));
                boundary.minY = parseDouble(
                    optional(fields, "min_y", "0"));
                boundary.maxY = parseDouble(
                    required(fields, "max_y"));
                boundary.offPropertyBufferM = parseDouble(
                    optional(fields, "buffer_m", "2"));
                boundary.confirmed = parseBool(
                    optional(fields, "confirmed", "true"));
                scenario.world.propertyBoundary =
                    std::move(boundary);
            } else if (tokens[0] == "config") {
                applyConfig(scenario.config, fields);
            } else if (tokens[0] == "camera") {
                Camera camera{required(fields, "id"), parseVec3(required(fields, "pos"))};
                scenario.world.cameras[camera.id] = camera;
            } else if (tokens[0] == "section") {
                Section section;
                section.id = required(fields, "id");
                section.name =
                    optional(fields, "name", section.id);
                section.polygon =
                    parsePolygon(required(fields, "polygon"));
                section.minY = parseDouble(
                    optional(fields, "min_y", "0"));
                section.maxY = parseDouble(
                    required(fields, "max_y"));
                section.kind = parseSectionKind(
                    optional(fields, "kind", "indoor"));
                section.coverage = parseSectionCoverage(
                    optional(fields, "coverage", "covered"));
                section.occupancyPolicy = parseOccupancyPolicy(
                    optional(
                        fields, "occupancy",
                        "direct_visibility_only"));
                section.floorId =
                    optional(fields, "floor", "");
                section.confirmed = parseBool(
                    optional(fields, "confirmed", "true"));
                section.outdoorExpiryMs = parseDuration(
                    optional(fields, "outdoor_expiry", "600s"));
                scenario.world.sections[section.id] =
                    std::move(section);
            } else if (tokens[0] == "portal") {
                Portal portal;
                portal.id = required(fields, "id");
                portal.fromSectionId =
                    required(fields, "from");
                portal.toSectionId =
                    optional(fields, "to", "");
                portal.bounds = {
                    parseVec3(required(fields, "min")),
                    parseVec3(required(fields, "max")),
                };
                const std::set<std::string> cameras =
                    parseSet(optional(fields, "cameras", "-"));
                portal.expectedCameraIds.assign(
                    cameras.begin(), cameras.end());
                portal.confirmed = parseBool(
                    optional(fields, "confirmed", "true"));
                scenario.world.portals[portal.id] =
                    std::move(portal);
            } else if (tokens[0] == "zone") {
                Zone zone;
                zone.id = required(fields, "id");
                zone.bounds = {
                    parseVec3(required(fields, "min")),
                    parseVec3(required(fields, "max")),
                };
                zone.category = parseZoneCategory(optional(fields, "category", "task"));
                zone.onDelayMs = parseDuration(optional(fields, "on_ms", "0"));
                zone.offDelayMs = parseDuration(optional(fields, "off_ms", "3000"));
                zone.sectionId =
                    optional(fields, "section", "");
                const std::set<std::string> fixtures =
                    parseSet(optional(fields, "fixtures", "-"));
                zone.fixtureIds.assign(
                    fixtures.begin(), fixtures.end());
                zone.confirmed = parseBool(
                    optional(fields, "confirmed", "false"));
                scenario.world.zones[zone.id] = zone;
            } else if (tokens[0] == "fixture") {
                LightFixture fixture;
                fixture.id = required(fields, "id");
                fixture.displayName =
                    optional(fields, "name", fixture.id);
                fixture.entityBindingId =
                    optional(fields, "entity", "");
                fixture.location = parseFixtureLocation(
                    optional(fields, "location", "indoor"));
                const std::set<std::string> zones =
                    parseSet(optional(fields, "zones", "-"));
                fixture.zoneIds.assign(
                    zones.begin(), zones.end());
                fixture.inferredOccupancyEligible = parseBool(
                    optional(
                        fields, "inferred_occupancy", "false"));
                fixture.managed = parseBool(
                    optional(fields, "managed", "true"));
                fixture.automationMode = parseAutomationMode(
                    optional(fields, "mode", "auto"));
                scenario.world.fixtures[fixture.id] =
                    std::move(fixture);
            } else if (tokens[0] == "surface") {
                SurfacePrimitive surface;
                surface.id = required(fields, "id");
                surface.vertices = parsePolygon(required(fields, "polygon"));
                surface.normal = parseVec3(required(fields, "normal"));
                surface.material = parseMaterial(optional(fields, "material", "solid"));
                surface.dynamic = parseBool(optional(fields, "dynamic", "false"));
                surface.active = parseBool(optional(fields, "active", "true"));
                scenario.world.obstacles[surface.id] = obstacleForSurface(surface);
            } else if (tokens[0] == "obstacle") {
                Obstacle obstacle;
                obstacle.id = required(fields, "id");
                obstacle.bounds = {
                    parseVec3(required(fields, "min")),
                    parseVec3(required(fields, "max")),
                };
                obstacle.material = parseMaterial(optional(fields, "material", "solid"));
                obstacle.dynamic = parseBool(optional(fields, "dynamic", "false"));
                obstacle.active = parseBool(optional(fields, "active", "true"));
                scenario.world.obstacles[obstacle.id] = obstacle;
            } else if (tokens[0] == "person_path") {
                const std::string id = required(fields, "id");
                if (scenario.pathWorld.entities.contains(id)) {
                    throw std::runtime_error(
                        "Duplicate person path id '" + id + "'");
                }
                const Vec3 anchor = parseVec3(required(fields, "anchor"));
                const Vec3 size = parseVec3(optional(
                    fields, "size", "0.6,1.8,0.6"));
                if (!finite(anchor) || !finite(size)
                    || size.x <= 0.0 || size.y <= 0.0 || size.z <= 0.0) {
                    throw std::runtime_error(
                        "Person path anchor must be finite and size must be positive");
                }
                SpatialEntity entity;
                entity.id = id;
                entity.kind = EntityKind::Person;
                entity.closedBounds = {
                    {
                        anchor.x - size.x * 0.5,
                        anchor.y,
                        anchor.z - size.z * 0.5,
                    },
                    {
                        anchor.x + size.x * 0.5,
                        anchor.y + size.y,
                        anchor.z + size.z * 0.5,
                    },
                };
                entity.confidence = parseDouble(optional(
                    fields, "confidence", "1"));
                if (!std::isfinite(entity.confidence)
                    || entity.confidence < 0.0
                    || entity.confidence > 1.0) {
                    throw std::runtime_error(
                        "Person path confidence must be between zero and one");
                }
                entity.dynamic = true;
                entity.editorType = "person";
                entity.personPath = PersonPath{
                    {},
                    parseBool(optional(fields, "loop", "false")),
                };
                scenario.pathWorld.entities.emplace(id, std::move(entity));
                scenario.personPostures.emplace(
                    id,
                    parsePosture(optional(fields, "posture", "standing")));
            } else if (tokens[0] == "waypoint") {
                const std::string person = optional(
                    fields, "person", optional(fields, "path", ""));
                if (person.empty()) {
                    throw std::runtime_error(
                        "Missing required field 'person'");
                }
                auto found = scenario.pathWorld.entities.find(person);
                if (found == scenario.pathWorld.entities.end()
                    || !found->second.personPath) {
                    throw std::runtime_error(
                        "Waypoint names unknown person path '" + person + "'");
                }
                Vec3 gaze = parseVec3(required(fields, "gaze"));
                if (!finite(gaze) || lengthSquared(gaze) <= 1e-12) {
                    throw std::runtime_error(
                        "Waypoint gaze must be finite and non-zero");
                }
                gaze = normalized(gaze);
                const Vec3 worldPosition =
                    parseVec3(required(fields, "position"));
                const Vec3 anchor{
                    found->second.closedBounds.center().x,
                    found->second.closedBounds.min.y,
                    found->second.closedBounds.center().z,
                };
                found->second.personPath->keyframes.push_back({
                    durationNs(required(fields, "time")),
                    worldPosition - anchor,
                    gaze,
                });
            } else {
                throw std::runtime_error("Unknown declaration '" + tokens[0] + "'");
            }
        } catch (const std::exception& error) {
            throw std::runtime_error(
                path.string() + ':' + std::to_string(statementLine) + ": " + error.what());
        }
    }
    if (!continuation.empty()) {
        throw std::runtime_error(
            path.string() + ':' + std::to_string(statementLine)
            + ": file ends during a line continuation");
    }
    if (scenario.world.zones.empty()) {
        throw std::runtime_error(path.string() + ": scenario declares no light zones");
    }
    for (const auto& [id, entity] : scenario.pathWorld.entities) {
        std::string reason;
        if (!entity.personPath
            || !validatePersonPath(*entity.personPath, reason)) {
            throw std::runtime_error(
                path.string() + ": invalid person path '" + id + "': " + reason);
        }
    }
    return scenario;
}

void writeTrace(
    std::ostream& trace,
    Millis timeMs,
    const SpatialEngine& engine,
    const FrameResult& result,
    const std::vector<LightCommand>& commands) {
    using detail::quoteJsonString;
    trace << std::setprecision(std::numeric_limits<double>::max_digits10)
          << "{\"time_ms\":" << timeMs << ",\"tracks\":[";
    for (std::size_t index = 0; index < engine.tracks().size(); ++index) {
        if (index != 0) trace << ',';
        const Track& track = engine.tracks()[index];
        trace << "{\"id\":" << quoteJsonString(track.id)
              << ",\"source\":" << quoteJsonString(track.sourceCamera)
              << ",\"actor\":" << quoteJsonString(track.actorHint)
              << ",\"position\":[" << track.position << ']'
              << ",\"confidence\":" << track.confidence << '}';
    }
    trace << "],\"rejected\":[";
    for (std::size_t index = 0; index < result.rejected.size(); ++index) {
        if (index != 0) trace << ',';
        trace << "{\"camera\":" << quoteJsonString(result.rejected[index].cameraId)
              << ",\"reason\":" << quoteJsonString(result.rejected[index].reason) << '}';
    }
    trace << "],\"visible\":[";
    std::size_t visibleIndex{};
    for (const std::string& zone : engine.visibleZones()) {
        if (visibleIndex++ != 0) trace << ',';
        trace << quoteJsonString(zone);
    }
    trace << "],\"lights\":{";
    std::size_t stateIndex{};
    for (const auto& [id, state] : engine.lightStates()) {
        if (stateIndex++ != 0) trace << ',';
        trace << quoteJsonString(id) << ':' << quoteJsonString(toString(state));
    }
    trace << "},\"sight\":{";
    bool first = true;
    for (const auto& [id, zone] : engine.world().zones) {
        static_cast<void>(zone);
        if (!first) trace << ',';
        first = false;
        trace << quoteJsonString(id) << ':';
        detail::writeSight(trace, engine.sight(id));
    }
    trace << "},\"commands\":[";
    for (std::size_t index = 0; index < commands.size(); ++index) {
        if (index != 0) trace << ',';
        trace << "{\"at_ms\":" << commands[index].atMs
              << ",\"zone\":" << quoteJsonString(commands[index].zoneId)
              << ",\"on\":" << (commands[index].on ? "true" : "false") << '}';
    }
    trace << "]}\n";
}

[[nodiscard]] Observation parseObservation(const Fields& fields) {
    Observation observation;
    observation.cameraId = required(fields, "camera");
    observation.actorHint = optional(fields, "actor", "");
    observation.position = parseVec3(required(fields, "pos"));
    auto& eye = observation.eye;
    eye.policy = parseSightPolicy(optional(fields, "sight", "legacy"));
    const bool requiresGaze = eye.policy == SightPolicy::Legacy
        || eye.policy == SightPolicy::InView;
    observation.gaze = parseVec3(requiresGaze
        ? required(fields, "gaze") : optional(fields, "gaze", "0,0,0"));
    if (eye.policy == SightPolicy::InView || eye.policy == SightPolicy::Reachable) {
        eye.origin = parseVec3(required(fields, "eye"));
        eye.errorM = parseDouble(required(fields, "error_m"));
    } else if (fields.contains("eye") || fields.contains("error_m")) {
        throw std::runtime_error("Only reachable or in_view may specify an eye estimate");
    }
    observation.confidence = parseDouble(optional(fields, "confidence", "1.0"));
    observation.posture = parsePosture(optional(fields, "posture", "standing"));
    return observation;
}

[[nodiscard]] WorldPatchPacket parsePatch(
    const Fields& fields, std::uint64_t baseRevision) {
    const auto count = [](const std::string& value) {
        const int parsed = parseInt(value);
        if (parsed < 0) {
            throw std::runtime_error("Patch counts must be non-negative");
        }
        return static_cast<std::uint32_t>(parsed);
    };
    WorldPatchPacket patch;
    patch.transactionId = required(fields, "id");
    patch.baseRevision = baseRevision;
    patch.confidence = parseDouble(required(fields, "confidence"));
    patch.qualifiedFrames = count(required(fields, "frames"));
    patch.evidenceSpanNs = durationNs(required(fields, "span"));
    patch.distinctViewpoints = count(optional(fields, "viewpoints", "1"));
    patch.metricDepth = parseBool(optional(fields, "metric_depth", "false"));
    patch.poseStable = parseBool(optional(fields, "pose_stable", "true"));
    const int editCount = parseInt(optional(fields, "edits", "1"));
    const std::string editKind =
        optional(fields, "edit_kind", "voxel");
    if (editKind == "voxel") {
        for (int index = 0; index < editCount; ++index) {
            VoxelCell cell;
            cell.occupancy = 0.98F;
            cell.confidence = static_cast<float>(patch.confidence);
            cell.semantic = SemanticClass::Structure;
            cell.lastObservedRevision = baseRevision;
            patch.edits.emplace_back(SetVoxelEdit{
                addressFor({
                    static_cast<double>(index) * kBaseVoxelSizeM,
                    0.0, 0.0,
                }).key,
                cell,
            });
        }
    } else if (editKind == "surface") {
        SurfacePrimitive surface;
        surface.id = patch.transactionId;
        surface.vertices = parsePolygon(required(fields, "polygon"));
        surface.normal = parseVec3(required(fields, "normal"));
        surface.provenance = Provenance::Reconstructed;
        patch.edits.emplace_back(SetSurfaceEdit{surface.id, surface});
    } else if (editKind == "camera") {
        CameraDefinition camera;
        camera.id = "protected-camera";
        patch.edits.emplace_back(
            SetCameraDefinitionEdit{camera.id, camera});
    } else if (editKind == "section") {
        Section section;
        section.id = "protected-section";
        patch.edits.emplace_back(
            SetSectionEdit{section.id, section});
    } else if (editKind == "portal") {
        Portal portal;
        portal.id = "protected-portal";
        patch.edits.emplace_back(
            SetPortalEdit{portal.id, portal});
    } else if (editKind == "zone") {
        Zone zone;
        zone.id = "protected-zone";
        patch.edits.emplace_back(
            SetLightZoneEdit{zone.id, zone});
    } else if (editKind == "fixture") {
        LightFixture fixture;
        fixture.id = "protected-fixture";
        patch.edits.emplace_back(
            SetLightFixtureEdit{fixture.id, fixture});
    } else if (editKind == "entity") {
        SpatialEntity entity;
        entity.id = "protected-entity";
        entity.kind = EntityKind::Camera;
        entity.closedBounds =
            {{0.0, 0.0, 0.0}, {1.0, 1.0, 1.0}};
        patch.edits.emplace_back(
            SetEntityEdit{entity.id, entity});
    } else if (editKind == "label") {
        patch.edits.emplace_back(
            SetLabelEdit{"protected-policy", "changed"});
    } else {
        throw std::runtime_error(
            "Unknown patch edit_kind '" + editKind + "'");
    }
    return patch;
}

[[nodiscard]] std::string joinSet(const std::set<std::string>& values) {
    if (values.empty()) return "-";
    std::ostringstream output;
    std::size_t index{};
    for (const std::string& value : values) {
        if (index++ != 0) output << ',';
        output << value;
    }
    return output.str();
}

} // namespace

ScenarioRunResult runScenario(
    const std::filesystem::path& path,
    const ScenarioRunOptions& options,
    std::ostream& output,
    std::ostream& errors) {
    const ParsedScenario scenario = parseScenario(path);
    SpatialEngine engine(scenario.world, scenario.config);
    EditorApplication application(SpatialWorld{});
    InMemoryWorldStore& patchStore = application.store();
    ReconstructionCoordinator reconstruction(patchStore);
    EditorSession& editor = application.session();
    GraphicsCapabilities graphicsCapabilities;
    graphicsCapabilities.portableAvailable = true;
    GraphicsPreferences graphicsRequested = defaultGraphicsPreferences();
    GraphicsNormalization graphicsState = normalizeGraphicsPreferences(
        graphicsRequested, graphicsCapabilities);
    std::string lastPatchDecision{"-"};
    std::string lastEditorDecision{"-"};
    std::string lastEditorFrontmost{"-"};
    TimelineTransport transport;
    const bool hasPersonPaths = !scenario.pathWorld.entities.empty();
    const bool hasLoopingPaths = std::any_of(
        scenario.pathWorld.entities.begin(),
        scenario.pathWorld.entities.end(),
        [](const auto& entry) {
            return entry.second.personPath
                && entry.second.personPath->loop;
        });
    std::int64_t timelineDurationNs{};
    for (const auto& [id, entity] : scenario.pathWorld.entities) {
        static_cast<void>(id);
        timelineDurationNs = std::max(
            timelineDurationNs,
            personPathDuration(*entity.personPath));
    }
    std::int64_t nextPathTickNs = TimelineTransport::kStepNs;
    Millis previousScenarioTimeMs{};

    const auto processPathFrame = [&](
        std::int64_t sampleAtNs,
        std::vector<LightCommand>& commands,
        FrameResult& frame) {
        std::vector<Observation> observations =
            detectedPersonObservations(
                scenario.pathWorld,
                scenario.world,
                sampleAtNs);
        for (Observation& observation : observations) {
            const auto found =
                scenario.personPostures.find(observation.actorHint);
            if (found != scenario.personPostures.end()) {
                observation.posture = found->second;
            }
        }
        const Millis engineTimeMs =
            static_cast<Millis>(sampleAtNs / 1'000'000LL);
        std::vector<LightCommand> advanced =
            engine.advanceBefore(engineTimeMs);
        commands.insert(
            commands.end(), advanced.begin(), advanced.end());
        frame = engine.processFrame(engineTimeMs, observations);
        commands.insert(
            commands.end(), frame.commands.begin(), frame.commands.end());
    };

    const auto processPathRange = [&](
        std::int64_t fromNs,
        std::int64_t toNs,
        std::vector<LightCommand>& commands,
        FrameResult& frame,
        bool& hasFrame) {
        while (nextPathTickNs <= toNs) {
            if (nextPathTickNs > fromNs) {
                processPathFrame(nextPathTickNs, commands, frame);
                hasFrame = true;
            }
            nextPathTickNs += TimelineTransport::kStepNs;
        }
        if (toNs > fromNs
            && (!hasFrame || frame.atMs
                != static_cast<Millis>(toNs / 1'000'000LL))) {
            processPathFrame(toNs, commands, frame);
            hasFrame = true;
        }
    };

    const auto rebuildPathState = [&](
        std::int64_t toNs,
        FrameResult& frame,
        bool& hasFrame) {
        engine = SpatialEngine(scenario.world, scenario.config);
        nextPathTickNs = TimelineTransport::kStepNs;
        std::vector<LightCommand> ignoredCommands;
        processPathFrame(0, ignoredCommands, frame);
        hasFrame = true;
        processPathRange(
            0, toNs, ignoredCommands, frame, hasFrame);
    };

    std::ofstream traceFile;
    if (options.tracePath) {
        traceFile.open(*options.tracePath);
        if (!traceFile) {
            throw std::runtime_error("Could not create trace: " + options.tracePath->string());
        }
    }

    ScenarioRunResult summary;
    std::size_t eventIndex{};
    while (eventIndex < scenario.events.size()) {
        const Millis timeMs = scenario.events[eventIndex].timeMs;
        summary.finalTimeMs = timeMs;
        std::size_t groupEnd = eventIndex;
        while (groupEnd < scenario.events.size()
               && scenario.events[groupEnd].timeMs == timeMs) {
            ++groupEnd;
        }

        std::vector<LightCommand> commands;
        FrameResult frame;
        frame.atMs = hasPersonPaths
            ? static_cast<Millis>(
                transport.playheadNs() / 1'000'000LL)
            : timeMs;
        bool hasPlaybackFrame = false;
        if (hasPersonPaths) {
            const std::int64_t oldPlayheadNs =
                transport.playheadNs();
            transport.advance(
                (timeMs - previousScenarioTimeMs) * 1'000'000LL,
                timelineDurationNs,
                hasLoopingPaths);
            processPathRange(
                oldPlayheadNs,
                transport.playheadNs(),
                commands,
                frame,
                hasPlaybackFrame);
        } else {
            commands = engine.advanceBefore(timeMs);
        }
        std::vector<Observation> observations;
        std::vector<const Event*> expectations;
        bool hasFrame = false;
        auto coverage = FrameCoverage::Complete;
        bool worldChanged = false;
        for (std::size_t index = eventIndex; index < groupEnd; ++index) {
            const Event& event = scenario.events[index];
            try {
                if (event.action == "playback") {
                    if (!hasPersonPaths) {
                        throw std::runtime_error(
                            "Playback requires at least one person_path declaration");
                    }
                    const std::string action =
                        required(event.fields, "action");
                    if (action == "play") {
                        transport.play();
                    } else if (action == "pause") {
                        transport.pause();
                    } else if (action == "resume") {
                        transport.resume();
                    } else if (action == "seek") {
                        transport.seek(
                            durationNs(required(event.fields, "time")),
                            timelineDurationNs,
                            hasLoopingPaths);
                        rebuildPathState(
                            transport.playheadNs(),
                            frame,
                            hasPlaybackFrame);
                    } else if (action == "rate") {
                        transport.setRate(parseTimelineRate(
                            required(event.fields, "rate")));
                    } else if (action == "reset") {
                        transport.reset();
                        rebuildPathState(
                            0, frame, hasPlaybackFrame);
                    } else if (action == "step") {
                        const std::int64_t oldPlayheadNs =
                            transport.playheadNs();
                        transport.step(
                            timelineDurationNs,
                            hasLoopingPaths);
                        processPathRange(
                            oldPlayheadNs,
                            transport.playheadNs(),
                            commands,
                            frame,
                            hasPlaybackFrame);
                    } else {
                        throw std::runtime_error(
                            "Unknown playback action '" + action + "'");
                    }
                    if (!hasPlaybackFrame) {
                        processPathFrame(
                            transport.playheadNs(),
                            commands,
                            frame);
                        hasPlaybackFrame = true;
                    }
                } else if (event.action == "observe") {
                    observations.push_back(parseObservation(event.fields));
                    hasFrame = true;
                } else if (event.action == "frame") {
                    hasFrame = true;
                    if (parseBool(optional(event.fields, "missing", "false"))) {
                        coverage = FrameCoverage::Incomplete;
                    }
                } else if (event.action == "obstacle") {
                    engine.setObstacleActive(
                        required(event.fields, "id"),
                        parseBool(required(event.fields, "active")));
                    worldChanged = true;
                } else if (event.action == "fixture_state") {
                    engine.setFixtureReportedState(
                        required(event.fields, "id"),
                        parseReportedLightState(
                            required(event.fields, "reported")),
                        timeMs,
                        parseBool(optional(
                            event.fields,
                            "caused_by_lumen",
                            "true")));
                    worldChanged = true;
                } else if (event.action == "fixture_mode") {
                    engine.setFixtureAutomationMode(
                        required(event.fields, "id"),
                        parseAutomationMode(
                            required(event.fields, "mode")));
                    worldChanged = true;
                } else if (event.action == "restore_occupancy") {
                    const Millis elapsed = parseDuration(optional(event.fields, "elapsed", "0"));
                    engine.restoreOccupancy(engine.occupancyCheckpoint(timeMs), elapsed, timeMs);
                    worldChanged = true;
                } else if (event.action == "clear_occupancy") {
                    engine.clearOccupancy(
                        required(event.fields, "section"));
                    worldChanged = true;
                } else if (event.action == "reconcile_occupancy") {
                    const int count =
                        parseInt(required(event.fields, "count"));
                    if (count < 0) {
                        throw std::runtime_error(
                            "Occupancy reconciliation count may not be negative");
                    }
                    engine.reconcileOccupancy(
                        required(event.fields, "section"),
                        static_cast<std::size_t>(count),
                        timeMs);
                    worldChanged = true;
                } else if (event.action == "patch") {
                    const WorldPatchPacket patch =
                        parsePatch(event.fields, patchStore.snapshot().revision);
                    const PatchAssessment assessment = reconstruction.submit(patch);
                    if (assessment.decision == PatchDecision::Commit) {
                        lastPatchDecision = "committed";
                    } else if (assessment.decision == PatchDecision::Pending) {
                        lastPatchDecision = "pending";
                    } else {
                        lastPatchDecision = "rejected";
                    }
                } else if (event.action == "undo_patch") {
                    lastPatchDecision = reconstruction.undoAutomaticPatch()
                        ? "undone" : "nothing_to_undo";
                } else if (event.action == "editor_accept_save") {
                    application.attachManagedHome({"scenario", "https://scenario.test"}, 0);
                    application.acceptManagedSave("scenario.lumenworld", application.snapshot(), 1);
                } else if (event.action == "editor_graphics_adapter") {
                    GraphicsAdapterCapabilities adapter;
                    adapter.uuid = required(event.fields, "uuid");
                    adapter.name = optional(
                        event.fields, "name", adapter.uuid);
                    adapter.type = parseGraphicsAdapterType(optional(
                        event.fields, "type", "other"));
                    const int videoMemoryMb = parseInt(optional(
                        event.fields, "vram_mb", "0"));
                    if (videoMemoryMb < 0) {
                        throw std::runtime_error(
                            "Graphics adapter VRAM may not be negative");
                    }
                    adapter.dedicatedVideoMemoryBytes =
                        static_cast<std::uint64_t>(videoMemoryMb)
                        * 1024ULL * 1024ULL;
                    adapter.supportsVulkan = parseBool(optional(
                        event.fields, "vulkan", "true"));
                    adapter.supportsPresentation = parseBool(optional(
                        event.fields, "present", "true"));
                    adapter.portabilitySubset = parseBool(optional(
                        event.fields, "portability", "false"));
                    adapter.maxFramesInFlight =
                        static_cast<std::uint32_t>(parseInt(optional(
                            event.fields, "max_frames", "2")));
                    adapter.msaaSampleCounts = parseUnsignedList(optional(
                        event.fields, "msaa", "1"));
                    adapter.presentationModes.clear();
                    std::istringstream modes(optional(
                        event.fields, "presentation", "vsync"));
                    std::string mode;
                    while (std::getline(modes, mode, ',')) {
                        adapter.presentationModes.push_back(
                            parseGraphicsPresentation(trim(mode)));
                    }
                    graphicsCapabilities.vulkanLoaderAvailable =
                        parseBool(optional(
                            event.fields, "loader", "true"));
                    graphicsCapabilities.adapters.push_back(
                        std::move(adapter));
                    graphicsState = normalizeGraphicsPreferences(
                        graphicsRequested, graphicsCapabilities);
                } else if (event.action == "editor_graphics") {
                    GraphicsPreferences staged = graphicsRequested;
                    if (event.fields.contains("preset")) {
                        staged = preferencesForPreset(
                            parseGraphicsPreset(required(
                                event.fields, "preset")),
                            staged);
                    }
                    if (event.fields.contains("backend")) {
                        staged.backend = parseGraphicsBackend(required(
                            event.fields, "backend"));
                    }
                    if (event.fields.contains("gpu")) {
                        staged.gpuUuid = required(event.fields, "gpu");
                        if (staged.gpuUuid == "auto"
                            || staged.gpuUuid == "-") {
                            staged.gpuUuid.clear();
                        }
                    }
                    if (event.fields.contains("presentation")) {
                        staged.presentation = parseGraphicsPresentation(
                            required(event.fields, "presentation"));
                    }
                    if (event.fields.contains("frames")) {
                        staged.framesInFlight =
                            static_cast<std::uint32_t>(parseInt(
                                required(event.fields, "frames")));
                    }
                    if (event.fields.contains("render_scale")) {
                        staged.renderScalePercent =
                            static_cast<std::uint32_t>(parseInt(
                                required(event.fields, "render_scale")));
                    }
                    if (event.fields.contains("msaa")) {
                        staged.msaaSamples =
                            static_cast<std::uint32_t>(parseInt(
                                required(event.fields, "msaa")));
                    }
                    if (event.fields.contains("ui_scale")) {
                        staged.uiScalePercent =
                            static_cast<std::uint32_t>(parseInt(
                                required(event.fields, "ui_scale")));
                    }
                    graphicsRequested = staged;
                    graphicsState = normalizeGraphicsPreferences(
                        graphicsRequested,
                        graphicsCapabilities,
                        parseBool(optional(
                            event.fields, "force_portable", "false")));
                } else if (event.action == "editor_entity") {
                    const bool expectRejected = parseBool(optional(
                        event.fields, "expect_rejected", "false"));
                    try {
                        editor.placeComponent(parseEditorEntity(event.fields));
                        if (expectRejected) throw std::runtime_error(
                            "Editor entity edit unexpectedly succeeded");
                    } catch (const std::invalid_argument&) {
                        if (!expectRejected) throw;
                        lastEditorDecision = "rejected";
                    }
                } else if (event.action == "editor_camera_edit") {
                    auto camera = patchStore.snapshot().world->cameraDefinitions.at(
                        required(event.fields, "id"));
                    camera.principalX = parseDouble(required(event.fields, "principal_x"));
                    const bool expectRejected = parseBool(optional(
                        event.fields, "expect_rejected", "false"));
                    try {
                        editor.setCameraDefinition(camera);
                        if (expectRejected) throw std::runtime_error(
                            "Editor camera edit unexpectedly succeeded");
                        lastEditorDecision = "camera_edited";
                    } catch (const std::invalid_argument&) {
                        if (!expectRejected) throw;
                        lastEditorDecision = "rejected";
                    }
                } else if (
                    event.action == "editor_managed_seed") {
                    PropertyBoundary boundary;
                    boundary.polygon = {
                        {-5.0, 0.0, -5.0},
                        {5.0, 0.0, -5.0},
                        {5.0, 0.0, 5.0},
                        {-5.0, 0.0, 5.0},
                    };
                    boundary.minY = 0.0;
                    boundary.maxY = 4.0;
                    boundary.offPropertyBufferM = 2.0;
                    editor.setPropertyBoundary(boundary);

                    Section section;
                    section.id = optional(
                        event.fields, "section", "house");
                    section.name = "House";
                    section.polygon = {
                        {-4.0, 0.0, -4.0},
                        {4.0, 0.0, -4.0},
                        {4.0, 0.0, 4.0},
                        {-4.0, 0.0, 4.0},
                    };
                    section.minY = 0.0;
                    section.maxY = 3.0;
                    section.coverage = SectionCoverage::Blind;
                    section.occupancyPolicy =
                        OccupancyPolicy::InferFromPortals;
                    editor.setSection(section);

                    CameraDefinition camera;
                    camera.id = optional(
                        event.fields, "camera", "front-camera");
                    camera.position = {0.0, 2.5, -4.5};
                    camera.frustumBounds =
                        {{-4.0, 0.0, -4.0},
                         {4.0, 3.0, 4.0}};
                    camera.coveredSectionIds = {section.id};
                    editor.setCameraDefinition(camera);

                    Portal portal;
                    portal.id = optional(
                        event.fields, "portal", "front-exit");
                    portal.fromSectionId = section.id;
                    portal.bounds =
                        {{-0.6, 0.0, -4.1},
                         {0.6, 2.4, -3.9}};
                    portal.expectedCameraIds = {camera.id};
                    editor.setPortal(portal);

                    LightFixture fixture;
                    fixture.id = optional(
                        event.fields, "fixture", "entry-light");
                    fixture.displayName = "Entry Light";
                    fixture.entityBindingId = "ha-entry-light";
                    editor.setLightFixture(fixture);

                    Zone zone;
                    zone.id = optional(
                        event.fields, "zone", "entry-zone");
                    zone.bounds =
                        {{-2.0, 0.0, -4.0},
                         {2.0, 2.8, 0.0}};
                    zone.sectionId = section.id;
                    editor.setLightZone(zone);
                    editor.setLightAssignment(
                        zone.id, fixture.id, true);
                } else if (
                    event.action == "editor_managed_remove") {
                    const std::string kind =
                        required(event.fields, "kind");
                    const std::string id =
                        optional(event.fields, "id", "");
                    if (kind == "property") {
                        editor.setPropertyBoundary(std::nullopt);
                    } else if (kind == "section") {
                        editor.removeSection(id);
                    } else if (kind == "portal") {
                        editor.removePortal(id);
                    } else if (kind == "camera") {
                        editor.removeCameraDefinition(id);
                    } else if (kind == "zone") {
                        editor.removeLightZone(id);
                    } else if (kind == "fixture") {
                        editor.removeLightFixture(id);
                    } else {
                        throw std::invalid_argument(
                            "Unknown managed editor record kind: "
                            + kind);
                    }
                } else if (event.action == "editor_extrude") {
                    editor.extrudeEntityFace(
                        required(event.fields, "id"),
                        static_cast<std::size_t>(
                            parseInt(required(event.fields, "face"))),
                        parseDouble(required(event.fields, "distance")));
                } else if (event.action == "editor_knife") {
                    editor.splitEntityEdges(
                        required(event.fields, "id"),
                        {{static_cast<std::size_t>(
                              parseInt(required(event.fields, "edge"))),
                          parseDouble(required(event.fields, "amount"))}});
                    lastEditorDecision = "inserted";
                } else if (event.action == "editor_hide") {
                    editor.setObjectHidden(
                        required(event.fields, "id"),
                        parseBool(required(event.fields, "hidden")));
                } else if (event.action == "editor_occlusion_probe") {
                    const SpatialQuery query(patchStore.snapshot());
                    const auto hit = query.firstHit(
                        parseVec3(required(event.fields, "start")),
                        parseVec3(required(event.fields, "end")));
                    lastEditorFrontmost =
                        hit ? hit->objectId : "-";
                } else if (event.action == "editor_voxel") {
                    const Vec3 point = parseVec3(required(event.fields, "pos"));
                    const std::string operation = required(event.fields, "op");
                    const bool expectRejected = parseBool(optional(
                        event.fields, "expect_rejected", "false"));
                    try {
                        if (operation == "add") {
                            editor.addVoxel(
                                point,
                                parseSemanticClass(optional(
                                    event.fields, "semantic", "structure")));
                        } else if (operation == "paint") {
                            editor.paintVoxel(
                                addressFor(point).key,
                                parseSemanticClass(required(event.fields, "semantic")));
                        } else if (operation == "erase") {
                            editor.eraseVoxel(addressFor(point).key);
                        } else {
                            throw std::runtime_error(
                                "Unknown editor voxel operation '" + operation + "'");
                        }
                        if (expectRejected) {
                            throw std::runtime_error(
                                "Editor voxel edit unexpectedly succeeded");
                        }
                    } catch (const std::invalid_argument&) {
                        if (!expectRejected) throw;
                        lastEditorDecision = "rejected";
                    }
                } else if (event.action == "editor_select") {
                    const std::string id = required(event.fields, "id");
                    editor.setSelection(id == "-" ? std::nullopt
                                                   : std::optional<std::string>{id});
                } else if (event.action == "editor_select_element") {
                    editor.selectEntityElement(
                        required(event.fields, "id"),
                        parseEditorSelectionMode(
                            required(event.fields, "mode")),
                        static_cast<std::size_t>(
                            parseInt(optional(event.fields, "index", "0"))),
                        parseBool(optional(
                            event.fields, "additive", "false")));
                } else if (event.action == "editor_transform") {
                    const bool expectRejected = parseBool(optional(
                        event.fields, "expect_rejected", "false"));
                    try {
                        editor.transformSelectedVertices(
                            parseVec3(required(event.fields, "delta")));
                        if (expectRejected) {
                            throw std::runtime_error(
                                "Editor transform unexpectedly succeeded");
                        }
                        lastEditorDecision = "transformed";
                    } catch (const std::invalid_argument&) {
                        if (!expectRejected) throw;
                        lastEditorDecision = "rejected";
                    }
                } else if (event.action == "editor_rotate") {
                    const bool expectRejected = parseBool(optional(
                        event.fields, "expect_rejected", "false"));
                    try {
                        editor.rotateSelectedVertices(
                            parseVec3(required(event.fields, "axis")),
                            parseDouble(required(event.fields, "radians")),
                            parseVec3(required(event.fields, "pivot")));
                        if (expectRejected) {
                            throw std::runtime_error(
                                "Editor rotation unexpectedly succeeded");
                        }
                        lastEditorDecision = "rotated";
                    } catch (const std::invalid_argument&) {
                        if (!expectRejected) throw;
                        lastEditorDecision = "rejected";
                    }
                } else if (event.action == "editor_scale") {
                    const bool expectRejected = parseBool(optional(
                        event.fields, "expect_rejected", "false"));
                    try {
                        editor.scaleSelectedVertices(
                            parseVec3(required(event.fields, "factors")),
                            parseVec3(required(event.fields, "pivot")));
                        if (expectRejected) {
                            throw std::runtime_error(
                                "Editor scale unexpectedly succeeded");
                        }
                        lastEditorDecision = "scaled";
                    } catch (const std::invalid_argument&) {
                        if (!expectRejected) throw;
                        lastEditorDecision = "rejected";
                    }
                } else if (event.action == "editor_snap_store") {
                    editor.storeSnapSelection();
                } else if (event.action == "editor_snap_axes") {
                    const std::string axes =
                        required(event.fields, "axes");
                    if (axes.empty()
                        || axes.find_first_not_of("xyz")
                            != std::string::npos) {
                        throw std::invalid_argument(
                            "Snap axes must contain x, y, or z");
                    }
                    constexpr std::array<char, 3> names{'x', 'y', 'z'};
                    for (std::size_t axisIndex = 0;
                         axisIndex < names.size(); ++axisIndex) {
                        const bool enabled =
                            axes.find(names[axisIndex])
                            != std::string::npos;
                        if (editor.status().snapAxes[axisIndex] != enabled) {
                            editor.setSnapAxisEnabled(axisIndex, enabled);
                        }
                    }
                } else if (event.action == "editor_snap_cancel") {
                    editor.cancelStoredSnapSelection();
                    lastEditorDecision = "cancelled";
                } else if (event.action == "editor_snap") {
                    const bool expectRejected = parseBool(optional(
                        event.fields, "expect_rejected", "false"));
                    try {
                        editor.snapStoredSelection(
                            required(event.fields, "from_id"),
                            static_cast<std::size_t>(parseInt(
                                required(event.fields, "from_vertex"))),
                            required(event.fields, "to_id"),
                            static_cast<std::size_t>(parseInt(
                                required(event.fields, "to_vertex"))));
                        if (expectRejected) {
                            throw std::runtime_error(
                                "Editor snap unexpectedly succeeded");
                        }
                        lastEditorDecision = "snapped";
                    } catch (const std::invalid_argument&) {
                        if (!expectRejected) throw;
                        lastEditorDecision = "rejected";
                    }
                } else if (event.action == "editor_delete") {
                    editor.deleteSelection();
                } else if (event.action == "editor_undo") {
                    editor.handleKey("Ctrl+Z");
                } else if (event.action == "editor_redo") {
                    editor.handleKey("Ctrl+Y");
                } else if (event.action == "expect") {
                    expectations.push_back(&event);
                } else if (event.action == "note") {
                    if (!options.quiet) {
                        output << "  note: " << optional(event.fields, "text", "") << '\n';
                    }
                } else {
                    throw std::runtime_error("Unknown event action '" + event.action + "'");
                }
            } catch (const std::exception& error) {
                throw std::runtime_error(
                    path.string() + ':' + std::to_string(event.line) + ": " + error.what());
            }
        }

        const Millis engineTimeMs = hasPersonPaths
            ? static_cast<Millis>(
                transport.playheadNs() / 1'000'000LL)
            : timeMs;
        if (hasFrame) {
            if (hasPersonPaths) {
                std::vector<Observation> pathObservations =
                    detectedPersonObservations(
                        scenario.pathWorld,
                        scenario.world,
                        transport.playheadNs());
                for (Observation& observation : pathObservations) {
                    const auto found = scenario.personPostures.find(
                        observation.actorHint);
                    if (found != scenario.personPostures.end()) {
                        observation.posture = found->second;
                    }
                }
                observations.insert(
                    observations.end(),
                    pathObservations.begin(),
                    pathObservations.end());
            }
            frame = engine.processFrame(engineTimeMs, observations, coverage);
            commands.insert(
                commands.end(),
                frame.commands.begin(),
                frame.commands.end());
            hasPlaybackFrame = hasPersonPaths;
        } else if (worldChanged) {
            frame = engine.reevaluate(engineTimeMs);
            commands.insert(
                commands.end(),
                frame.commands.begin(),
                frame.commands.end());
        } else if (!hasPlaybackFrame) {
            frame.atMs = engineTimeMs;
            frame.tracks = engine.tracks();
            frame.visibleZones.assign(engine.visibleZones().begin(), engine.visibleZones().end());
        }
        std::vector<LightCommand> settled =
            engine.settleAt(engineTimeMs);
        commands.insert(commands.end(), settled.begin(), settled.end());

        if (!options.quiet) {
            output << '[' << std::setw(6) << timeMs << " ms] tracks=" << engine.tracks().size()
                   << " visible=" << joinSet(engine.visibleZones());
            if (!commands.empty()) {
                output << " commands=";
                for (std::size_t index = 0; index < commands.size(); ++index) {
                    if (index != 0) output << ',';
                    output << commands[index].zoneId << ':'
                           << (commands[index].on ? "on" : "off")
                           << '@' << commands[index].atMs;
                }
            }
            output << '\n';
            for (const RejectedObservation& rejected : frame.rejected) {
                output << "         rejected " << rejected.cameraId
                       << '/' << rejected.actorHint << ": " << rejected.reason << '\n';
            }
        }

        for (const Event* expectation : expectations) {
            for (const auto& [key, value] : expectation->fields) {
                ++summary.assertions;
                bool passed = false;
                std::string actual;
                if (key == "playback") {
                    actual = playbackStateText(transport.state());
                    passed = actual == value;
                } else if (key == "playhead") {
                    const std::int64_t wanted = durationNs(value);
                    passed = transport.playheadNs() == wanted;
                    actual = std::to_string(
                        transport.playheadNs() / 1'000'000LL) + "ms";
                } else if (key == "playback_rate") {
                    const TimelineRate wanted =
                        parseTimelineRate(value);
                    passed = transport.rate() == wanted;
                    actual = timelineRateText(transport.rate());
                } else if (key == "person_position"
                           || key == "person_gaze") {
                    const NamedVector wanted =
                        parseNamedVector(value);
                    const auto found =
                        scenario.pathWorld.entities.find(wanted.id);
                    Vec3 foundValue{};
                    if (found != scenario.pathWorld.entities.end()) {
                        const EvaluatedPersonPose pose =
                            evaluatePersonPose(
                                found->second,
                                transport.playheadNs());
                        foundValue = key == "person_position"
                            ? pose.position : pose.gazeDirection;
                    }
                    passed = found != scenario.pathWorld.entities.end()
                        && nearVector(foundValue, wanted.value);
                    std::ostringstream formatted;
                    formatted << wanted.id << ':' << foundValue;
                    actual = formatted.str();
                } else if (key == "path_keyframes"
                           || key == "path_density_samples") {
                    const NamedCount wanted = parseNamedCount(value);
                    const auto found =
                        scenario.pathWorld.entities.find(wanted.id);
                    std::size_t count{};
                    if (found != scenario.pathWorld.entities.end()) {
                        const EditorPathPlot plot =
                            buildEditorPathPlot(found->second);
                        count = key == "path_keyframes"
                            ? plot.keyframes.size()
                            : plot.densitySamples.size();
                    }
                    passed = found != scenario.pathWorld.entities.end()
                        && static_cast<int>(count) == wanted.count;
                    actual =
                        wanted.id + ':' + std::to_string(count);
                } else if (key == "light") {
                    const std::size_t colon = value.find(':');
                    if (colon == std::string::npos) {
                        throw std::runtime_error(
                            path.string() + ':' + std::to_string(expectation->line)
                            + ": light expectation must be zone:state");
                    }
                    const std::string zone = value.substr(0, colon);
                    const LightState wanted = parseLightState(value.substr(colon + 1));
                    const LightState found = engine.lightState(zone);
                    passed = found == wanted;
                    actual = zone + ':' + toString(found);
                } else if (key == "reason") {
                    const std::size_t colon = value.find(':');
                    if (colon == std::string::npos) {
                        throw std::runtime_error(
                            path.string() + ':'
                            + std::to_string(expectation->line)
                            + ": reason expectation must be "
                              "zone:activation_reason");
                    }
                    const std::string zone =
                        value.substr(0, colon);
                    const ActivationReason wanted =
                        parseActivationReason(
                            value.substr(colon + 1));
                    const ActivationReason found =
                        engine.activationReason(zone);
                    passed = found == wanted;
                    actual = zone + ':' + toString(found);
                } else if (key == "occupancy"
                           || key == "uncertain") {
                    const NamedCount wanted =
                        parseNamedCount(value);
                    const auto occupancy =
                        engine.sectionOccupancy();
                    const auto found =
                        occupancy.find(wanted.id);
                    std::size_t count{};
                    if (found != occupancy.end()) {
                        count = key == "occupancy"
                            ? found->second.count
                            : found->second.uncertainCount;
                    }
                    passed = found != occupancy.end()
                        && static_cast<int>(count)
                            == wanted.count;
                    actual =
                        wanted.id + ':' + std::to_string(count);
                } else if (key == "occupancy_uncertain") {
                    const std::size_t colon = value.find(':');
                    if (colon == std::string::npos) {
                        throw std::runtime_error(
                            path.string() + ':'
                            + std::to_string(expectation->line)
                            + ": occupancy_uncertain expectation "
                              "must be section:true|false");
                    }
                    const std::string sectionId =
                        value.substr(0, colon);
                    const bool wanted =
                        parseBool(value.substr(colon + 1));
                    const auto occupancy =
                        engine.sectionOccupancy();
                    const auto found =
                        occupancy.find(sectionId);
                    passed = found != occupancy.end()
                        && found->second.uncertain == wanted;
                    actual = sectionId + ':'
                        + (found != occupancy.end()
                               && found->second.uncertain
                            ? "true" : "false");
                } else if (key == "occupied") {
                    const std::set<std::string> wanted =
                        parseSet(value);
                    passed = engine.occupiedZones() == wanted;
                    actual = joinSet(engine.occupiedZones());
                } else if (key == "fixture_desired"
                           || key == "fixture_reported"
                           || key == "fixture_mode") {
                    const std::size_t colon = value.find(':');
                    if (colon == std::string::npos) {
                        throw std::runtime_error(
                            path.string() + ':'
                            + std::to_string(expectation->line)
                            + ": fixture expectation must be id:value");
                    }
                    const std::string fixtureId =
                        value.substr(0, colon);
                    const std::string wanted =
                        value.substr(colon + 1);
                    const auto found =
                        engine.fixtureStates().find(fixtureId);
                    if (found != engine.fixtureStates().end()) {
                        if (key == "fixture_desired") {
                            actual = fixtureId + ':'
                                + (found->second.desiredOn
                                    ? "on" : "off");
                            passed = found->second.desiredOn
                                == parseBool(wanted);
                        } else if (key == "fixture_reported") {
                            actual = fixtureId + ':'
                                + toString(found->second.reported);
                            passed = found->second.reported
                                == parseReportedLightState(wanted);
                        } else {
                            actual = fixtureId + ':'
                                + toString(
                                    found->second.automationMode);
                            passed = found->second.automationMode
                                == parseAutomationMode(wanted);
                        }
                    } else {
                        actual = fixtureId + ":missing";
                    }
                } else if (key == "zone_visual") {
                    const std::size_t colon = value.find(':');
                    if (colon == std::string::npos) {
                        throw std::runtime_error(
                            path.string() + ':'
                            + std::to_string(expectation->line)
                            + ": zone_visual expectation must be "
                              "zone:state");
                    }
                    const std::string zone = value.substr(0, colon);
                    const LightState wanted =
                        parseLightState(value.substr(colon + 1));
                    const LightState found = engine.lightState(zone);
                    passed = found == wanted;
                    actual = zone + ':' + toString(found);
                } else if (key == "tracks") {
                    const int wanted = parseInt(value);
                    passed = static_cast<int>(engine.tracks().size()) == wanted;
                    actual = std::to_string(engine.tracks().size());
                } else if (key == "corridors") {
                    const int wanted = parseInt(value);
                    passed = static_cast<int>(engine.corridors().size()) == wanted;
                    actual = std::to_string(engine.corridors().size());
                } else if (key == "source") {
                    passed = std::any_of(
                        engine.tracks().begin(), engine.tracks().end(),
                        [&](const Track& track) { return track.sourceCamera == value; });
                    actual = engine.tracks().empty() ? "-" : engine.tracks().front().sourceCamera;
                } else if (key == "sight" || key == "blocker" || key == "eye_source") {
                    const auto values = split(value, ':');
                    if (values.size() != 2) {
                        throw std::runtime_error(key + " expectation must be zone:value");
                    }
                    const auto& sight = engine.sight(values[0]);
                    const std::string found = key == "sight" ? toString(sight.state)
                        : (key == "blocker" ? sight.blockerId : sight.cameraId);
                    actual = values[0] + ':' + (found.empty() ? "-" : found);
                    passed = actual == value;
                } else if (key == "evidence_at") {
                    const auto values = split(value, ':');
                    if (values.size() != 2) {
                        throw std::runtime_error("evidence_at expectation must be section:time");
                    }
                    Millis latest{};
                    for (const auto& [id, token] : engine.occupancyTokens()) {
                        static_cast<void>(id);
                        if (token.sectionId == values[0]) {
                            latest = std::max(latest, token.lastObservedAtMs);
                        }
                    }
                    actual = values[0] + ':' + std::to_string(latest);
                    passed = latest == parseDuration(values[1]);
                } else if (key == "visible") {
                    const std::set<std::string> wanted = parseSet(value);
                    passed = engine.visibleZones() == wanted;
                    actual = joinSet(engine.visibleZones());
                } else if (key == "rejected") {
                    const int wanted = parseInt(value);
                    passed = static_cast<int>(frame.rejected.size()) == wanted;
                    actual = std::to_string(frame.rejected.size());
                } else if (key == "command") {
                    const std::size_t colon = value.find(':');
                    if (colon == std::string::npos) {
                        throw std::runtime_error(
                            path.string() + ':' + std::to_string(expectation->line)
                            + ": command expectation must be zone:on|off");
                    }
                    const std::string zone = value.substr(0, colon);
                    const bool on = parseBool(value.substr(colon + 1));
                    passed = std::any_of(
                        commands.begin(), commands.end(),
                        [&](const LightCommand& command) {
                            return command.zoneId == zone && command.on == on;
                        });
                    actual = passed ? value : "not emitted";
                } else if (key == "patch") {
                    passed = lastPatchDecision == value;
                    actual = lastPatchDecision;
                } else if (key == "revision") {
                    const int wanted = parseInt(value);
                    passed = static_cast<int>(patchStore.snapshot().revision) == wanted;
                    actual = std::to_string(patchStore.snapshot().revision);
                } else if (key == "graphics_backend") {
                    actual = toString(graphicsState.effective.backend);
                    passed = actual == value;
                } else if (key == "graphics_gpu") {
                    actual = graphicsState.effective.gpuUuid.empty()
                        ? "-" : graphicsState.effective.gpuUuid;
                    passed = actual == value;
                } else if (key == "graphics_presentation") {
                    actual = toString(graphicsState.effective.presentation);
                    passed = actual == value;
                } else if (key == "graphics_msaa") {
                    actual = std::to_string(
                        graphicsState.effective.msaaSamples);
                    passed = actual == value;
                } else if (key == "graphics_frames") {
                    actual = std::to_string(
                        graphicsState.effective.framesInFlight);
                    passed = actual == value;
                } else if (key == "graphics_render_scale") {
                    actual = std::to_string(
                        graphicsState.effective.renderScalePercent);
                    passed = actual == value;
                } else if (key == "graphics_fallback") {
                    actual = graphicsState.fellBack ? "true" : "false";
                    passed = actual == value;
                } else if (key == "editor_dirty") {
                    actual = application.dirty() ? "true" : "false";
                    passed = application.dirty() == parseBool(value);
                } else if (key == "editor_revision") {
                    const int wanted = parseInt(value);
                    passed = static_cast<int>(patchStore.snapshot().revision) == wanted;
                    actual = std::to_string(patchStore.snapshot().revision);
                } else if (key == "editor_entities") {
                    const int wanted = parseInt(value);
                    passed = static_cast<int>(
                        patchStore.snapshot().world->entities.size()) == wanted;
                    actual = std::to_string(
                        patchStore.snapshot().world->entities.size());
                } else if (key == "editor_managed_records") {
                    const auto values = split(value, ',');
                    if (values.size() != 6) {
                        throw std::runtime_error(
                            path.string() + ':'
                            + std::to_string(expectation->line)
                            + ": editor_managed_records expects "
                              "property,sections,portals,cameras,zones,"
                              "fixtures");
                    }
                    const auto managed = patchStore.snapshot().world;
                    const std::array<std::size_t, 6> counts{
                        managed->propertyBoundary ? 1U : 0U,
                        managed->sections.size(),
                        managed->portals.size(),
                        managed->cameraDefinitions.size(),
                        managed->lightZones.size(),
                        managed->lightFixtures.size(),
                    };
                    std::ostringstream formatted;
                    passed = true;
                    for (std::size_t index = 0;
                         index < counts.size(); ++index) {
                        if (index != 0) formatted << ',';
                        formatted << counts[index];
                        passed = passed
                            && counts[index]
                                == static_cast<std::size_t>(
                                    parseInt(values[index]));
                    }
                    actual = formatted.str();
                } else if (key == "editor_light_mapping") {
                    const auto values = split(value, ':');
                    if (values.size() != 3) {
                        throw std::runtime_error(
                            path.string() + ':'
                            + std::to_string(expectation->line)
                            + ": editor_light_mapping expects "
                              "zone:fixture:true|false");
                    }
                    const auto managed = patchStore.snapshot().world;
                    const auto zone =
                        managed->lightZones.find(values[0]);
                    const auto fixture =
                        managed->lightFixtures.find(values[1]);
                    const bool mapped =
                        zone != managed->lightZones.end()
                        && fixture
                            != managed->lightFixtures.end()
                        && std::find(
                               zone->second.fixtureIds.begin(),
                               zone->second.fixtureIds.end(),
                               values[1])
                            != zone->second.fixtureIds.end()
                        && std::find(
                               fixture->second.zoneIds.begin(),
                               fixture->second.zoneIds.end(),
                               values[0])
                            != fixture->second.zoneIds.end();
                    const bool wanted = parseBool(values[2]);
                    passed = mapped == wanted;
                    actual = values[0] + ':' + values[1] + ':'
                        + (mapped ? "true" : "false");
                } else if (key == "editor_portal_cameras") {
                    const NamedCount wanted = parseNamedCount(value);
                    const auto managed = patchStore.snapshot().world;
                    const auto portal =
                        managed->portals.find(wanted.id);
                    const std::size_t count =
                        portal == managed->portals.end()
                        ? 0U
                        : portal->second.expectedCameraIds.size();
                    passed =
                        portal != managed->portals.end()
                        && static_cast<int>(count) == wanted.count;
                    actual = wanted.id + ':'
                        + std::to_string(count);
                } else if (key == "editor_zone_fixtures") {
                    const NamedCount wanted = parseNamedCount(value);
                    const auto managed = patchStore.snapshot().world;
                    const auto zone =
                        managed->lightZones.find(wanted.id);
                    const std::size_t count =
                        zone == managed->lightZones.end()
                        ? 0U : zone->second.fixtureIds.size();
                    passed =
                        zone != managed->lightZones.end()
                        && static_cast<int>(count) == wanted.count;
                    actual = wanted.id + ':'
                        + std::to_string(count);
                } else if (key == "editor_voxels") {
                    const int wanted = parseInt(value);
                    passed = static_cast<int>(
                        patchStore.snapshot().world->voxels.size()) == wanted;
                    actual = std::to_string(
                        patchStore.snapshot().world->voxels.size());
                } else if (key == "editor_entity") {
                    const std::size_t colon = value.rfind(':');
                    if (colon == std::string::npos) {
                        throw std::runtime_error(
                            path.string() + ':' + std::to_string(expectation->line)
                            + ": editor_entity expectation must be id:present|absent");
                    }
                    const std::string id = value.substr(0, colon);
                    const bool exists =
                        patchStore.snapshot().world->entities.contains(id);
                    const std::string wantedText = value.substr(colon + 1);
                    const bool wanted = wantedText == "present"
                        ? true
                        : wantedText == "absent"
                            ? false
                            : parseBool(wantedText);
                    passed = exists == wanted;
                    actual = id + ':' + (exists ? "present" : "absent");
                } else if (key == "editor_hidden") {
                    const bool hidden = editorObjectHidden(
                        *patchStore.snapshot().world, value);
                    passed = hidden;
                    actual = hidden ? value : "-";
                } else if (key == "editor_frontmost") {
                    passed = lastEditorFrontmost == value;
                    actual = lastEditorFrontmost;
                } else if (key == "editor_vertices"
                           || key == "editor_edges"
                           || key == "editor_faces") {
                    const NamedCount wanted = parseNamedCount(value);
                    const auto snapshot = patchStore.snapshot();
                    const auto found = snapshot.world->entities.find(wanted.id);
                    std::size_t count{};
                    if (found != snapshot.world->entities.end()) {
                        if (key == "editor_vertices") {
                            count = found->second.controlVertices.size();
                        } else if (key == "editor_edges") {
                            count = found->second.controlEdges.size();
                        } else {
                            count = found->second.controlFaces.size();
                        }
                    }
                    passed = found != snapshot.world->entities.end()
                        && static_cast<int>(count) == wanted.count;
                    actual = wanted.id + ':' + std::to_string(count);
                } else if (key == "editor_extent") {
                    const std::size_t colon = value.find(':');
                    if (colon == std::string::npos) {
                        throw std::runtime_error(
                            path.string() + ':' + std::to_string(expectation->line)
                            + ": editor_extent expectation must be id:x,y,z");
                    }
                    const std::string id = value.substr(0, colon);
                    const Vec3 wanted = parseVec3(value.substr(colon + 1));
                    const auto snapshot = patchStore.snapshot();
                    const auto found = snapshot.world->entities.find(id);
                    Vec3 extent{};
                    if (found != snapshot.world->entities.end()) {
                        extent = found->second.closedBounds.max
                            - found->second.closedBounds.min;
                    }
                    passed = found != snapshot.world->entities.end()
                        && std::abs(extent.x - wanted.x) <= 1e-9
                        && std::abs(extent.y - wanted.y) <= 1e-9
                        && std::abs(extent.z - wanted.z) <= 1e-9;
                    std::ostringstream formatted;
                    formatted << id << ':' << extent.x << ','
                              << extent.y << ',' << extent.z;
                    actual = formatted.str();
                } else if (key == "editor_voxel") {
                    const VoxelExpectation wanted = parseVoxelExpectation(value);
                    const auto snapshot = patchStore.snapshot();
                    const auto found = snapshot.world->voxels.find(
                        addressFor(wanted.point).key);
                    if (wanted.semantic == "absent") {
                        passed = found == snapshot.world->voxels.end();
                    } else {
                        passed = found != snapshot.world->voxels.end()
                            && found->second.semantic
                                == parseSemanticClass(wanted.semantic);
                    }
                    actual = found == snapshot.world->voxels.end()
                        ? "absent" : toString(found->second.semantic);
                } else if (key == "editor_selected_vertices") {
                    actual = joinVertexIndices(
                        editor.status().selectedVertices);
                    passed = actual == value;
                } else if (key == "editor_selected_edges") {
                    actual = joinElementIndices(
                        editor.status().selectedEdges);
                    passed = actual == value;
                } else if (key == "editor_selected_faces") {
                    actual = joinElementIndices(
                        editor.status().selectedFaces);
                    passed = actual == value;
                } else if (key == "editor_selected_refs") {
                    actual = joinVertexReferences(
                        editor.status().selectedVertexRefs);
                    passed = actual == value;
                } else if (key == "editor_snap_stored") {
                    const bool wanted = parseBool(value);
                    passed = editor.status().snapSelectionStored == wanted;
                    actual = editor.status().snapSelectionStored
                        ? "true" : "false";
                } else if (key == "editor_snap_axes") {
                    actual.clear();
                    constexpr std::array<char, 3> names{'x', 'y', 'z'};
                    for (std::size_t axisIndex = 0;
                         axisIndex < names.size(); ++axisIndex) {
                        if (editor.status().snapAxes[axisIndex]) {
                            actual += names[axisIndex];
                        }
                    }
                    passed = actual == value;
                } else if (key == "editor_vertex") {
                    const VertexExpectation wanted =
                        parseVertexExpectation(value);
                    const auto snapshot = patchStore.snapshot();
                    const auto found =
                        snapshot.world->entities.find(wanted.entityId);
                    Vec3 point{};
                    if (found != snapshot.world->entities.end()
                        && wanted.vertexIndex
                            < found->second.controlVertices.size()) {
                        point =
                            found->second.controlVertices[wanted.vertexIndex];
                    }
                    passed = found != snapshot.world->entities.end()
                        && wanted.vertexIndex
                            < found->second.controlVertices.size()
                        && std::abs(point.x - wanted.point.x) <= 1e-9
                        && std::abs(point.y - wanted.point.y) <= 1e-9
                        && std::abs(point.z - wanted.point.z) <= 1e-9;
                    std::ostringstream formatted;
                    formatted << wanted.entityId << ':'
                              << wanted.vertexIndex << ':'
                              << point.x << ',' << point.y << ',' << point.z;
                    actual = formatted.str();
                } else if (key == "editor_action") {
                    passed = lastEditorDecision == value;
                    actual = lastEditorDecision;
                } else {
                    throw std::runtime_error(
                        path.string() + ':' + std::to_string(expectation->line)
                        + ": unknown expectation '" + key + "'");
                }

                if (!passed) {
                    ++summary.failures;
                    errors << path.filename().string() << ':' << expectation->line
                           << ": expected " << key << '=' << value
                           << ", got " << actual << '\n';
                }
            }
        }

        if (traceFile) {
            writeTrace(traceFile, timeMs, engine, frame, commands);
        }
        previousScenarioTimeMs = timeMs;
        eventIndex = groupEnd;
    }

    if (options.ascii) {
        output << '\n' << renderAscii(engine);
    }
    if (!options.quiet || summary.failures != 0) {
        output << path.filename().string() << ": "
               << (summary.failures == 0 ? "PASS" : "FAIL")
               << " (" << summary.assertions << " assertions, "
               << summary.failures << " failures)\n";
    }
    return summary;
}

} // namespace lumen
