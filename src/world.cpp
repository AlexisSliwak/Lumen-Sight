#include "lumen/world.hpp"

#include "detail/filesystem_path.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <fstream>
#include <iomanip>
#include <limits>
#include <set>
#include <sstream>
#include <stdexcept>
#include <system_error>
#include <type_traits>

namespace lumen {
namespace {

[[nodiscard]] std::int64_t floorDiv(std::int64_t value, std::int64_t divisor) {
    std::int64_t result = value / divisor;
    const std::int64_t remainder = value % divisor;
    if (remainder != 0 && ((remainder < 0) != (divisor < 0))) {
        --result;
    }
    return result;
}

[[nodiscard]] std::int64_t positiveMod(std::int64_t value, std::int64_t divisor) {
    const std::int64_t result = value % divisor;
    return result < 0 ? result + std::abs(divisor) : result;
}

[[nodiscard]] std::string lower(std::string value) {
    std::transform(value.begin(), value.end(), value.begin(), [](unsigned char character) {
        return static_cast<char>(std::tolower(character));
    });
    return value;
}

template <typename Value>
[[nodiscard]] Value invalid(const std::string& kind, const std::string& value) {
    throw std::invalid_argument("Unknown " + kind + ": " + value);
}

[[nodiscard]] Vec3 cross(const Vec3& lhs, const Vec3& rhs) {
    return {
        lhs.y * rhs.z - lhs.z * rhs.y,
        lhs.z * rhs.x - lhs.x * rhs.z,
        lhs.x * rhs.y - lhs.y * rhs.x,
    };
}

[[nodiscard]] Vec3 personAnchor(const SpatialEntity& entity) {
    return {
        (entity.closedBounds.min.x + entity.closedBounds.max.x) * 0.5,
        entity.closedBounds.min.y,
        (entity.closedBounds.min.z + entity.closedBounds.max.z) * 0.5,
    };
}

[[nodiscard]] Vec3 interpolateDirection(
    const Vec3& firstValue, const Vec3& secondValue, double amount) {
    constexpr double pi = 3.14159265358979323846;
    const Vec3 first = normalized(firstValue);
    const Vec3 second = normalized(secondValue);
    const double cosine = std::clamp(dot(first, second), -1.0, 1.0);
    if (cosine > 1.0 - 1e-10) {
        return normalized(first * (1.0 - amount) + second * amount);
    }
    if (cosine < -1.0 + 1e-10) {
        Vec3 reference = std::abs(first.x) <= std::abs(first.y)
            && std::abs(first.x) <= std::abs(first.z)
            ? Vec3{1.0, 0.0, 0.0}
            : (std::abs(first.y) <= std::abs(first.z)
                ? Vec3{0.0, 1.0, 0.0}
                : Vec3{0.0, 0.0, 1.0});
        const Vec3 orthogonal = normalized(cross(first, reference));
        return normalized(
            first * std::cos(pi * amount)
            + orthogonal * std::sin(pi * amount));
    }
    const double angle = std::acos(cosine);
    const double sine = std::sin(angle);
    return normalized(
        first * (std::sin((1.0 - amount) * angle) / sine)
        + second * (std::sin(amount * angle) / sine));
}

[[nodiscard]] std::pair<std::int64_t, std::int64_t> timelineRateRatio(
    TimelineRate rate) {
    switch (rate) {
    case TimelineRate::Quarter: return {1, 4};
    case TimelineRate::Half: return {1, 2};
    case TimelineRate::Normal: return {1, 1};
    case TimelineRate::Double: return {2, 1};
    case TimelineRate::Quadruple: return {4, 1};
    }
    return {1, 1};
}

[[nodiscard]] bool ignored(
    const std::string& id, const std::vector<std::string>& ignoredObjects) {
    return std::find(ignoredObjects.begin(), ignoredObjects.end(), id)
        != ignoredObjects.end();
}

[[nodiscard]] bool pointInConvexPolygon(
    const Vec3& point, const SurfacePrimitive& surface) {
    double sign{};
    for (std::size_t index = 0; index < surface.vertices.size(); ++index) {
        const Vec3& first = surface.vertices[index];
        const Vec3& second = surface.vertices[(index + 1) % surface.vertices.size()];
        const double side = dot(cross(second - first, point - first), surface.normal);
        if (std::abs(side) <= 1e-8) {
            continue;
        }
        if (sign == 0.0) {
            sign = side;
        } else if ((sign > 0.0) != (side > 0.0)) {
            return false;
        }
    }
    return true;
}

[[nodiscard]] std::optional<SpatialHit> segmentSurfaceHit(
    const Vec3& start, const Vec3& end, const SurfacePrimitive& surface) {
    if (!surface.active || surface.vertices.size() < 3) {
        return std::nullopt;
    }
    const Vec3 delta = end - start;
    const double denominator = dot(surface.normal, delta);
    if (std::abs(denominator) <= 1e-12) {
        return std::nullopt;
    }
    const double parameter =
        dot(surface.normal, surface.vertices.front() - start) / denominator;
    if (parameter < 0.0 || parameter > 1.0) {
        return std::nullopt;
    }
    const Vec3 point = start + delta * parameter;
    if (!pointInConvexPolygon(point, surface)) {
        return std::nullopt;
    }
    return SpatialHit{
        parameter, point, denominator < 0.0 ? surface.normal : surface.normal * -1.0,
        surface.id, surface.material, surface.dynamic,
    };
}

[[nodiscard]] std::uint64_t fnv1a(const std::string& text) {
    std::uint64_t result = 14695981039346656037ULL;
    for (const char character : text) {
        result ^= static_cast<unsigned char>(character);
        result *= 1099511628211ULL;
    }
    return result;
}

void atomicWrite(const std::filesystem::path& path, const std::string& content) {
    std::filesystem::create_directories(path.parent_path());
    const auto temporary = detail::withSuffix(path, ".tmp");
    {
        std::ofstream output(temporary, std::ios::binary | std::ios::trunc);
        if (!output) {
            throw std::runtime_error("Could not write " + detail::pathToUtf8(temporary));
        }
        output.write(content.data(), static_cast<std::streamsize>(content.size()));
        if (!output) {
            throw std::runtime_error("Write failed for " + detail::pathToUtf8(temporary));
        }
    }
    std::error_code error;
    std::filesystem::remove(path, error);
    error.clear();
    std::filesystem::rename(temporary, path, error);
    if (error) {
        throw std::runtime_error("Could not atomically replace " + detail::pathToUtf8(path)
            + ": " + error.message());
    }
}

[[nodiscard]] std::string readText(const std::filesystem::path& path) {
    std::ifstream input(path, std::ios::binary);
    if (!input) {
        throw std::runtime_error("Could not read " + detail::pathToUtf8(path));
    }
    std::ostringstream output;
    output << input.rdbuf();
    return output.str();
}

[[nodiscard]] std::optional<std::uint64_t> manifestChecksum(
    const std::string& manifest, const std::string& name) {
    const std::string key = '"' + name + '"';
    const std::size_t keyPosition = manifest.find(key);
    if (keyPosition == std::string::npos) return std::nullopt;
    const std::size_t valueStart = manifest.find('"', keyPosition + key.size());
    if (valueStart == std::string::npos) return std::nullopt;
    const std::size_t valueEnd = manifest.find('"', valueStart + 1);
    if (valueEnd == std::string::npos) return std::nullopt;
    const std::string hex = manifest.substr(valueStart + 1, valueEnd - valueStart - 1);
    try {
        return std::stoull(hex, nullptr, 16);
    } catch (...) {
        return std::nullopt;
    }
}

void verifyChecksum(
    const std::string& manifest, const std::string& name,
    const std::string& content) {
    const std::optional<std::uint64_t> expected = manifestChecksum(manifest, name);
    if (!expected) {
        throw std::runtime_error("Missing checksum for " + name);
    }
    if (*expected != fnv1a(content)) {
        throw std::runtime_error("Checksum mismatch for " + name);
    }
}

} // namespace

double voxelSize(PrecisionLevel precision) {
    return kBaseVoxelSizeM / static_cast<double>(1U << static_cast<unsigned>(precision));
}

std::string toString(PrecisionLevel value) {
    switch (value) {
    case PrecisionLevel::Base: return "base";
    case PrecisionLevel::Fine: return "fine";
    case PrecisionLevel::Detail: return "detail";
    }
    return "unknown";
}

std::string toString(Provenance value) {
    switch (value) {
    case Provenance::Reconstructed: return "reconstructed";
    case Provenance::Authored: return "authored";
    case Provenance::Imported: return "imported";
    }
    return "unknown";
}

std::string toString(SemanticClass value) {
    switch (value) {
    case SemanticClass::Unknown: return "unknown";
    case SemanticClass::Structure: return "structure";
    case SemanticClass::Door: return "door";
    case SemanticClass::Window: return "window";
    case SemanticClass::Fixture: return "fixture";
    case SemanticClass::Furniture: return "furniture";
    case SemanticClass::Clutter: return "clutter";
    }
    return "unknown";
}

std::string toString(EntityKind value) {
    switch (value) {
    case EntityKind::HingedDoor: return "hinged_door";
    case EntityKind::SlidingPanel: return "sliding_panel";
    case EntityKind::Window: return "window";
    case EntityKind::Camera: return "camera";
    case EntityKind::LightZone: return "light_zone";
    case EntityKind::Mirror: return "mirror";
    case EntityKind::Furniture: return "furniture";
    case EntityKind::Articulated: return "articulated";
    case EntityKind::Person: return "person";
    }
    return "unknown";
}

PrecisionLevel parsePrecisionLevel(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "base") return PrecisionLevel::Base;
    if (normalized == "fine") return PrecisionLevel::Fine;
    if (normalized == "detail") return PrecisionLevel::Detail;
    return invalid<PrecisionLevel>("precision", value);
}

Provenance parseProvenance(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "reconstructed") return Provenance::Reconstructed;
    if (normalized == "authored") return Provenance::Authored;
    if (normalized == "imported") return Provenance::Imported;
    return invalid<Provenance>("provenance", value);
}

SemanticClass parseSemanticClass(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "unknown") return SemanticClass::Unknown;
    if (normalized == "structure") return SemanticClass::Structure;
    if (normalized == "door") return SemanticClass::Door;
    if (normalized == "window") return SemanticClass::Window;
    if (normalized == "fixture") return SemanticClass::Fixture;
    if (normalized == "furniture") return SemanticClass::Furniture;
    if (normalized == "clutter") return SemanticClass::Clutter;
    return invalid<SemanticClass>("semantic class", value);
}

EntityKind parseEntityKind(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "hinged_door") return EntityKind::HingedDoor;
    if (normalized == "sliding_panel") return EntityKind::SlidingPanel;
    if (normalized == "window") return EntityKind::Window;
    if (normalized == "camera") return EntityKind::Camera;
    if (normalized == "light_zone") return EntityKind::LightZone;
    if (normalized == "mirror") return EntityKind::Mirror;
    if (normalized == "furniture") return EntityKind::Furniture;
    if (normalized == "articulated") return EntityKind::Articulated;
    if (normalized == "person") return EntityKind::Person;
    return invalid<EntityKind>("entity kind", value);
}

Aabb SpatialEntity::currentBounds() const {
    constexpr double radians = 3.14159265358979323846 / 180.0;
    const double amount = std::clamp(parameter, 0.0, 1.0);
    const Vec3 offset = openOffset * amount;
    const Vec3 angles = openRotationDegrees * (amount * radians);
    const double pitchCosine = std::cos(angles.x);
    const double pitchSine = std::sin(angles.x);
    const double yawCosine = std::cos(angles.y);
    const double yawSine = std::sin(angles.y);
    const double rollCosine = std::cos(angles.z);
    const double rollSine = std::sin(angles.z);
    const Vec3 pivot = closedBounds.min;
    Vec3 minimum{
        std::numeric_limits<double>::infinity(),
        std::numeric_limits<double>::infinity(),
        std::numeric_limits<double>::infinity(),
    };
    Vec3 maximum{
        -std::numeric_limits<double>::infinity(),
        -std::numeric_limits<double>::infinity(),
        -std::numeric_limits<double>::infinity(),
    };
    for (int corner = 0; corner < 8; ++corner) {
        Vec3 point{
            (corner & 1) != 0 ? closedBounds.max.x : closedBounds.min.x,
            (corner & 2) != 0 ? closedBounds.max.y : closedBounds.min.y,
            (corner & 4) != 0 ? closedBounds.max.z : closedBounds.min.z,
        };
        point = point - pivot;
        point = {
            point.x,
            point.y * pitchCosine - point.z * pitchSine,
            point.y * pitchSine + point.z * pitchCosine,
        };
        point = {
            point.x * yawCosine + point.z * yawSine,
            point.y,
            -point.x * yawSine + point.z * yawCosine,
        };
        point = {
            point.x * rollCosine - point.y * rollSine,
            point.x * rollSine + point.y * rollCosine,
            point.z,
        };
        point = point + pivot + offset;
        minimum = {
            std::min(minimum.x, point.x),
            std::min(minimum.y, point.y),
            std::min(minimum.z, point.z),
        };
        maximum = {
            std::max(maximum.x, point.x),
            std::max(maximum.y, point.y),
            std::max(maximum.z, point.z),
        };
    }
    return {minimum, maximum};
}

bool validatePersonPath(const PersonPath& path, std::string& reason) {
    if (path.keyframes.size() < 2) {
        reason = "a person path requires at least two keyframes";
        return false;
    }
    if (path.keyframes.front().atNs != 0) {
        reason = "the first person path keyframe must be at time zero";
        return false;
    }
    std::int64_t previous = -1;
    for (const PersonPathKeyframe& keyframe : path.keyframes) {
        if (keyframe.atNs <= previous) {
            reason = "person path keyframe times must be strictly increasing";
            return false;
        }
        if (!finite(keyframe.positionOffset)) {
            reason = "person path positions must be finite";
            return false;
        }
        if (!finite(keyframe.gazeDirection)
            || lengthSquared(keyframe.gazeDirection) <= 1e-12) {
            reason = "person path gaze directions must be finite and non-zero";
            return false;
        }
        if (std::abs(length(keyframe.gazeDirection) - 1.0) > 1e-9) {
            reason = "person path gaze directions must be normalized";
            return false;
        }
        previous = keyframe.atNs;
    }
    reason.clear();
    return true;
}

std::int64_t personPathDuration(const PersonPath& path) {
    return path.keyframes.empty() ? 0 : path.keyframes.back().atNs;
}

EvaluatedPersonPose evaluatePersonPose(
    const SpatialEntity& entity, std::int64_t atNs) {
    const Vec3 anchor = personAnchor(entity);
    const Vec3 fallbackGaze =
        finite(entity.gazeDirection) && lengthSquared(entity.gazeDirection) > 1e-12
        ? normalized(entity.gazeDirection) : Vec3{0.0, 0.0, 1.0};
    if (!entity.personPath) {
        return {anchor, fallbackGaze};
    }
    std::string reason;
    if (!validatePersonPath(*entity.personPath, reason)) {
        throw std::invalid_argument("Invalid person path: " + reason);
    }
    const PersonPath& path = *entity.personPath;
    const std::int64_t duration = personPathDuration(path);
    std::int64_t sampleTime = std::max<std::int64_t>(0, atNs);
    if (path.loop && duration > 0) {
        sampleTime %= duration;
    } else {
        sampleTime = std::min(sampleTime, duration);
    }

    const auto upper = std::lower_bound(
        path.keyframes.begin(), path.keyframes.end(), sampleTime,
        [](const PersonPathKeyframe& keyframe, std::int64_t time) {
            return keyframe.atNs < time;
        });
    if (upper == path.keyframes.begin()) {
        return {
            anchor + upper->positionOffset,
            normalized(upper->gazeDirection),
        };
    }
    if (upper == path.keyframes.end()) {
        const PersonPathKeyframe& last = path.keyframes.back();
        return {anchor + last.positionOffset, normalized(last.gazeDirection)};
    }
    if (upper->atNs == sampleTime) {
        return {
            anchor + upper->positionOffset,
            normalized(upper->gazeDirection),
        };
    }
    const PersonPathKeyframe& first = *(upper - 1);
    const double amount = static_cast<double>(sampleTime - first.atNs)
        / static_cast<double>(upper->atNs - first.atNs);
    return {
        anchor + first.positionOffset * (1.0 - amount)
            + upper->positionOffset * amount,
        interpolateDirection(
            first.gazeDirection, upper->gazeDirection, amount),
    };
}

Aabb personPathSweptBounds(const SpatialEntity& entity) {
    const Aabb current = entity.currentBounds();
    Aabb swept = current;
    if (!entity.personPath) {
        return swept;
    }
    std::string reason;
    if (!validatePersonPath(*entity.personPath, reason)) {
        throw std::invalid_argument("Invalid person path: " + reason);
    }
    for (const PersonPathKeyframe& keyframe : entity.personPath->keyframes) {
        const Vec3 minimum = current.min + keyframe.positionOffset;
        const Vec3 maximum = current.max + keyframe.positionOffset;
        swept.min = {
            std::min(swept.min.x, minimum.x),
            std::min(swept.min.y, minimum.y),
            std::min(swept.min.z, minimum.z),
        };
        swept.max = {
            std::max(swept.max.x, maximum.x),
            std::max(swept.max.y, maximum.y),
            std::max(swept.max.z, maximum.z),
        };
    }
    return swept;
}

TimelinePlaybackState TimelineTransport::state() const {
    return state_;
}

std::int64_t TimelineTransport::playheadNs() const {
    return playheadNs_;
}

TimelineRate TimelineTransport::rate() const {
    return rate_;
}

void TimelineTransport::play() {
    if (state_ != TimelinePlaybackState::Completed) {
        state_ = TimelinePlaybackState::Playing;
    }
}

void TimelineTransport::pause() {
    if (state_ != TimelinePlaybackState::Completed) {
        state_ = TimelinePlaybackState::Paused;
    }
}

void TimelineTransport::resume() {
    play();
}

void TimelineTransport::seek(
    std::int64_t atNs, std::int64_t durationNs, bool hasLoopingPaths) {
    if (atNs < 0 || durationNs < 0) {
        throw std::invalid_argument("Timeline times cannot be negative");
    }
    rateRemainder_ = 0;
    if (hasLoopingPaths) {
        playheadNs_ = atNs;
        if (state_ == TimelinePlaybackState::Completed) {
            state_ = TimelinePlaybackState::Paused;
        }
        return;
    }
    playheadNs_ = std::min(atNs, durationNs);
    if (playheadNs_ >= durationNs) {
        state_ = TimelinePlaybackState::Completed;
    } else if (state_ == TimelinePlaybackState::Completed) {
        state_ = TimelinePlaybackState::Paused;
    }
}

void TimelineTransport::reset() {
    playheadNs_ = 0;
    rateRemainder_ = 0;
    state_ = TimelinePlaybackState::Paused;
}

void TimelineTransport::setRate(TimelineRate rate) {
    rate_ = rate;
    rateRemainder_ = 0;
}

void TimelineTransport::advance(
    std::int64_t elapsedNs, std::int64_t durationNs,
    bool hasLoopingPaths) {
    if (elapsedNs < 0 || durationNs < 0) {
        throw std::invalid_argument("Timeline times cannot be negative");
    }
    if (state_ != TimelinePlaybackState::Playing) {
        return;
    }
    const auto [numerator, denominator] = timelineRateRatio(rate_);
    const std::int64_t whole = elapsedNs / denominator;
    const std::int64_t fractional = elapsedNs % denominator;
    std::int64_t scaledElapsed{};
    if (whole > (std::numeric_limits<std::int64_t>::max()
            - playheadNs_) / numerator) {
        scaledElapsed = std::numeric_limits<std::int64_t>::max() - playheadNs_;
        rateRemainder_ = 0;
    } else {
        scaledElapsed = whole * numerator;
        const std::int64_t fractionScaled =
            fractional * numerator + rateRemainder_;
        scaledElapsed += fractionScaled / denominator;
        rateRemainder_ = fractionScaled % denominator;
    }
    if (hasLoopingPaths) {
        playheadNs_ += scaledElapsed;
        return;
    }
    if (durationNs == 0 || scaledElapsed >= durationNs - playheadNs_) {
        playheadNs_ = durationNs;
        rateRemainder_ = 0;
        state_ = TimelinePlaybackState::Completed;
        return;
    }
    playheadNs_ += scaledElapsed;
}

void TimelineTransport::step(
    std::int64_t durationNs, bool hasLoopingPaths) {
    step(kStepNs, durationNs, hasLoopingPaths);
}

void TimelineTransport::step(
    std::int64_t stepNs, std::int64_t durationNs,
    bool hasLoopingPaths) {
    if (stepNs < 0 || durationNs < 0) {
        throw std::invalid_argument("Timeline times cannot be negative");
    }
    rateRemainder_ = 0;
    if (hasLoopingPaths) {
        if (playheadNs_ <= std::numeric_limits<std::int64_t>::max() - stepNs) {
            playheadNs_ += stepNs;
        } else {
            playheadNs_ = std::numeric_limits<std::int64_t>::max();
        }
        state_ = TimelinePlaybackState::Paused;
    } else if (playheadNs_ >= durationNs - std::min(durationNs, stepNs)) {
        playheadNs_ = durationNs;
        state_ = TimelinePlaybackState::Completed;
    } else {
        playheadNs_ += stepNs;
        state_ = TimelinePlaybackState::Paused;
    }
}

VoxelAddress addressFor(const Vec3& point, PrecisionLevel precision) {
    if (!finite(point)) {
        throw std::invalid_argument("Cannot address a non-finite point");
    }
    const double size = voxelSize(precision);
    const std::array<std::int64_t, 3> global{
        static_cast<std::int64_t>(std::floor(point.x / size)),
        static_cast<std::int64_t>(std::floor(point.y / size)),
        static_cast<std::int64_t>(std::floor(point.z / size)),
    };
    const std::array<std::int32_t, 3> local{
        static_cast<std::int32_t>(positiveMod(global[0], kVoxelsPerChunk)),
        static_cast<std::int32_t>(positiveMod(global[1], kVoxelsPerChunk)),
        static_cast<std::int32_t>(positiveMod(global[2], kVoxelsPerChunk)),
    };
    const std::int64_t flat =
        (static_cast<std::int64_t>(local[0]) * kVoxelsPerChunk
            + static_cast<std::int64_t>(local[1])) * kVoxelsPerChunk
        + static_cast<std::int64_t>(local[2]);
    return {
        {
            {
                floorDiv(global[0], kVoxelsPerChunk),
                floorDiv(global[1], kVoxelsPerChunk),
                floorDiv(global[2], kVoxelsPerChunk),
                precision,
            },
            static_cast<std::uint16_t>(flat),
        },
        local[0], local[1], local[2],
    };
}

Aabb voxelBounds(const VoxelKey& key) {
    const std::int64_t index = key.localIndex;
    const std::int64_t localZ = index % kVoxelsPerChunk;
    const std::int64_t remaining = index / kVoxelsPerChunk;
    const std::int64_t localY = remaining % kVoxelsPerChunk;
    const std::int64_t localX = remaining / kVoxelsPerChunk;
    const double size = voxelSize(key.chunk.precision);
    const Vec3 minimum{
        static_cast<double>(key.chunk.x * kVoxelsPerChunk + localX) * size,
        static_cast<double>(key.chunk.y * kVoxelsPerChunk + localY) * size,
        static_cast<double>(key.chunk.z * kVoxelsPerChunk + localZ) * size,
    };
    const Vec3 extent{size, size, size};
    return {minimum, minimum + extent};
}

bool validateSurface(const SurfacePrimitive& surface, std::string& reason) {
    if (surface.id.empty()) {
        reason = "missing_id";
        return false;
    }
    if (surface.vertices.size() < 3) {
        reason = "fewer_than_three_vertices";
        return false;
    }
    for (const Vec3& vertex : surface.vertices) {
        if (!finite(vertex)) {
            reason = "non_finite_vertex";
            return false;
        }
    }
    if (!finite(surface.normal) || lengthSquared(surface.normal) <= 1e-12) {
        reason = "invalid_normal";
        return false;
    }
    const Vec3 normal = normalized(surface.normal);
    for (const Vec3& vertex : surface.vertices) {
        if (std::abs(dot(normal, vertex - surface.vertices.front())) > 1e-5) {
            reason = "non_planar";
            return false;
        }
    }
    reason.clear();
    return true;
}

bool validateManagedConfiguration(
    const SpatialWorld& spatial, std::string& reason) {
    World world;
    world.propertyBoundary = spatial.propertyBoundary;
    world.sections = spatial.sections;
    world.portals = spatial.portals;
    world.cameraDefinitions = spatial.cameraDefinitions;
    world.zones = spatial.lightZones;
    world.fixtures = spatial.lightFixtures;
    for (const auto& [id, definition] : spatial.cameraDefinitions) {
        world.cameras.emplace(
            id, Camera{id, definition.position});
    }

    if (spatial.propertyBoundary
        && !validatePropertyBoundary(
            *spatial.propertyBoundary, reason)) {
        return false;
    }
    for (const auto& [id, section] : spatial.sections) {
        if (id != section.id) {
            reason = "section_id_mismatch";
            return false;
        }
        if (!validateSection(section, reason)) return false;
    }
    for (const auto& [id, camera] : spatial.cameraDefinitions) {
        if (id != camera.id) {
            reason = "camera_id_mismatch";
            return false;
        }
        if (!validateCameraDefinition(camera, reason)) return false;
        for (const std::string& sectionId :
             camera.coveredSectionIds) {
            if (!spatial.sections.contains(sectionId)) {
                reason = "unknown_camera_covered_section";
                return false;
            }
        }
    }
    for (const auto& [id, portal] : spatial.portals) {
        if (id != portal.id) {
            reason = "portal_id_mismatch";
            return false;
        }
        if (!validatePortal(portal, world, reason)) return false;
    }
    for (const auto& [id, zone] : spatial.lightZones) {
        if (id != zone.id) {
            reason = "zone_id_mismatch";
            return false;
        }
        if (!validateZone(zone, world, reason)) return false;
    }
    for (const auto& [id, fixture] : spatial.lightFixtures) {
        if (id != fixture.id) {
            reason = "fixture_id_mismatch";
            return false;
        }
        if (!validateLightFixture(fixture, world, reason)) {
            return false;
        }
    }
    reason.clear();
    return true;
}

World runtimeWorldForManagedConfiguration(
    const SpatialWorld& spatial) {
    std::string reason;
    if (!validateManagedConfiguration(spatial, reason)) {
        throw std::invalid_argument(
            "Invalid managed-home configuration: " + reason);
    }
    World result;
    result.propertyBoundary = spatial.propertyBoundary;
    result.sections = spatial.sections;
    result.portals = spatial.portals;
    result.cameraDefinitions = spatial.cameraDefinitions;
    result.zones = spatial.lightZones;
    result.fixtures = spatial.lightFixtures;
    for (const auto& [id, camera] :
         spatial.cameraDefinitions) {
        result.cameras.emplace(
            id, Camera{id, camera.position});
    }

    Vec3 minimum{
        std::numeric_limits<double>::infinity(),
        std::numeric_limits<double>::infinity(),
        std::numeric_limits<double>::infinity(),
    };
    Vec3 maximum{
        -std::numeric_limits<double>::infinity(),
        -std::numeric_limits<double>::infinity(),
        -std::numeric_limits<double>::infinity(),
    };
    const auto includePoint = [&](const Vec3& point) {
        minimum.x = std::min(minimum.x, point.x);
        minimum.y = std::min(minimum.y, point.y);
        minimum.z = std::min(minimum.z, point.z);
        maximum.x = std::max(maximum.x, point.x);
        maximum.y = std::max(maximum.y, point.y);
        maximum.z = std::max(maximum.z, point.z);
    };
    double buffer{};
    if (spatial.propertyBoundary) {
        buffer = spatial.propertyBoundary->offPropertyBufferM;
        for (const Vec3& point :
             spatial.propertyBoundary->polygon) {
            includePoint({
                point.x,
                spatial.propertyBoundary->minY,
                point.z,
            });
            includePoint({
                point.x,
                spatial.propertyBoundary->maxY,
                point.z,
            });
        }
    } else {
        for (const auto& [id, section] : spatial.sections) {
            static_cast<void>(id);
            for (const Vec3& point : section.polygon) {
                includePoint({
                    point.x, section.minY, point.z});
                includePoint({
                    point.x, section.maxY, point.z});
            }
        }
    }
    if (finite(minimum) && finite(maximum)) {
        result.bounds = {
            {
                minimum.x - buffer,
                minimum.y,
                minimum.z - buffer,
            },
            {
                maximum.x + buffer,
                maximum.y,
                maximum.z + buffer,
            },
        };
    }
    return result;
}

InMemoryWorldStore::InMemoryWorldStore(SpatialWorld initial) {
    auto world = std::make_shared<SpatialWorld>(std::move(initial));
    history_.push_back({{0, std::move(world)}, {"initial", "system", 0, {}}});
}

WorldSnapshot InMemoryWorldStore::snapshot() const {
    return history_.at(cursor_).snapshot;
}

WorldSnapshot InMemoryWorldStore::apply(const WorldTransaction& transaction) {
    if (transaction.id.empty()) {
        throw std::invalid_argument("A transaction ID is required");
    }
    auto next = std::make_shared<SpatialWorld>(*snapshot().world);
    for (const WorldEdit& edit : transaction.edits) {
        std::visit([&](const auto& typed) {
            using Edit = std::decay_t<decltype(typed)>;
            if constexpr (std::is_same_v<Edit, SetVoxelEdit>) {
                if (typed.value) next->voxels[typed.key] = *typed.value;
                else next->voxels.erase(typed.key);
            } else if constexpr (std::is_same_v<Edit, SetSurfaceEdit>) {
                if (typed.value) {
                    std::string reason;
                    if (!validateSurface(*typed.value, reason)) {
                        throw std::invalid_argument(
                            "Invalid surface '" + typed.id + "': " + reason);
                    }
                    next->surfaces[typed.id] = *typed.value;
                } else next->surfaces.erase(typed.id);
            } else if constexpr (std::is_same_v<Edit, SetEntityEdit>) {
                if (typed.value) {
                    if (typed.value->personPath) {
                        if (typed.value->kind != EntityKind::Person) {
                            throw std::invalid_argument(
                                "Only person entities may own a person path: "
                                + typed.id);
                        }
                        std::string reason;
                        if (!validatePersonPath(
                                *typed.value->personPath, reason)) {
                            throw std::invalid_argument(
                                "Invalid person path for " + typed.id
                                + ": " + reason);
                        }
                    }
                    next->entities[typed.id] = *typed.value;
                } else next->entities.erase(typed.id);
            } else if constexpr (std::is_same_v<Edit, SetLabelEdit>) {
                if (typed.value) next->labels[typed.key] = *typed.value;
                else next->labels.erase(typed.key);
            } else if constexpr (
                std::is_same_v<Edit, SetPropertyBoundaryEdit>) {
                next->propertyBoundary = typed.value;
            } else if constexpr (
                std::is_same_v<Edit, SetSectionEdit>) {
                if (typed.value) next->sections[typed.id] = *typed.value;
                else next->sections.erase(typed.id);
            } else if constexpr (
                std::is_same_v<Edit, SetPortalEdit>) {
                if (typed.value) next->portals[typed.id] = *typed.value;
                else next->portals.erase(typed.id);
            } else if constexpr (
                std::is_same_v<Edit, SetCameraDefinitionEdit>) {
                if (typed.value) {
                    next->cameraDefinitions[typed.id] = *typed.value;
                } else {
                    next->cameraDefinitions.erase(typed.id);
                }
            } else if constexpr (
                std::is_same_v<Edit, SetLightZoneEdit>) {
                if (typed.value) next->lightZones[typed.id] = *typed.value;
                else next->lightZones.erase(typed.id);
            } else if constexpr (
                std::is_same_v<Edit, SetLightFixtureEdit>) {
                if (typed.value) {
                    next->lightFixtures[typed.id] = *typed.value;
                } else {
                    next->lightFixtures.erase(typed.id);
                }
            }
        }, edit);
    }
    std::string managedReason;
    if (!validateManagedConfiguration(*next, managedReason)) {
        throw std::invalid_argument(
            "Invalid managed-home configuration: " + managedReason);
    }
    history_.erase(history_.begin() + static_cast<std::ptrdiff_t>(cursor_ + 1),
                   history_.end());
    const std::uint64_t revision = snapshot().revision + 1;
    history_.push_back({{revision, std::move(next)}, transaction});
    cursor_ = history_.size() - 1;
    return snapshot();
}

bool InMemoryWorldStore::canUndo() const {
    return cursor_ > 0;
}

bool InMemoryWorldStore::canRedo() const {
    return cursor_ + 1 < history_.size();
}

WorldSnapshot InMemoryWorldStore::undo() {
    if (!canUndo()) {
        throw std::out_of_range("Nothing to undo");
    }
    --cursor_;
    return snapshot();
}

WorldSnapshot InMemoryWorldStore::redo() {
    if (!canRedo()) {
        throw std::out_of_range("Nothing to redo");
    }
    ++cursor_;
    return snapshot();
}

void InMemoryWorldStore::reset(SpatialWorld world) {
    history_.clear();
    cursor_ = 0;
    auto snapshotWorld =
        std::make_shared<SpatialWorld>(std::move(world));
    history_.push_back({
        {0, std::move(snapshotWorld)},
        {"loaded", "system", 0, {}},
    });
}

SpatialQuery::SpatialQuery(WorldSnapshot snapshot)
    : snapshot_(std::move(snapshot)) {
    if (!snapshot_.world) {
        throw std::invalid_argument("SpatialQuery requires a world snapshot");
    }
    occupiedVoxels_.reserve(snapshot_.world->voxels.size());
    for (const auto& [key, cell] : snapshot_.world->voxels) {
        if (cell.occupancy < 0.5F) continue;
        occupiedVoxels_.push_back({
            voxelBounds(key),
            "voxel:" + std::to_string(key.chunk.x) + ','
                + std::to_string(key.chunk.y) + ','
                + std::to_string(key.chunk.z) + ':'
                + std::to_string(key.localIndex),
            cell.material,
        });
    }
    activeSurfaces_.reserve(snapshot_.world->surfaces.size());
    for (const auto& [id, surface] : snapshot_.world->surfaces) {
        static_cast<void>(id);
        if (surface.active && surface.vertices.size() >= 3) {
            activeSurfaces_.push_back(&surface);
        }
    }
    activeEntities_.reserve(snapshot_.world->entities.size());
    for (const auto& [id, entity] : snapshot_.world->entities) {
        if (!entity.active) continue;
        activeEntities_.push_back({
            entity.currentBounds(),
            id,
            entity.kind == EntityKind::Mirror
                ? Material::Mirror : Material::Solid,
            entity.dynamic,
        });
    }
}

std::optional<SpatialHit> SpatialQuery::firstHit(
    const Vec3& start, const Vec3& end,
    const std::vector<std::string>& ignoredObjects) const {
    if (!finite(start) || !finite(end)) {
        return std::nullopt;
    }
    std::optional<SpatialHit> closest;
    const Vec3 span = end - start;
    const auto consider = [&](SpatialHit candidate) {
        if (!closest || candidate.segmentT < closest->segmentT) {
            closest = std::move(candidate);
        }
    };

    for (const CompiledVoxel& voxel : occupiedVoxels_) {
        if (ignored(voxel.id, ignoredObjects)) continue;
        const std::optional<double> hit =
            segmentAabbHit(start, end, voxel.bounds);
        if (hit) {
            consider({
                *hit, start + span * *hit, {}, voxel.id,
                voxel.material, false,
            });
        }
    }
    for (const SurfacePrimitive* surface : activeSurfaces_) {
        if (ignored(surface->id, ignoredObjects)) continue;
        if (const auto hit = segmentSurfaceHit(start, end, *surface)) {
            consider(*hit);
        }
    }
    for (const CompiledEntity& entity : activeEntities_) {
        if (ignored(entity.id, ignoredObjects)) continue;
        const std::optional<double> hit =
            segmentAabbHit(start, end, entity.bounds);
        if (hit) {
            consider({
                *hit, start + span * *hit, {}, entity.id,
                entity.material, entity.dynamic,
            });
        }
    }
    return closest;
}

bool SpatialQuery::occupied(const Vec3& point) const {
    for (const PrecisionLevel precision :
         {PrecisionLevel::Detail, PrecisionLevel::Fine, PrecisionLevel::Base}) {
        const VoxelAddress address = addressFor(point, precision);
        const auto found = snapshot_.world->voxels.find(address.key);
        if (found != snapshot_.world->voxels.end() && found->second.occupancy >= 0.5F) {
            return true;
        }
    }
    for (const auto& [id, entity] : snapshot_.world->entities) {
        static_cast<void>(id);
        if (entity.active && entity.currentBounds().contains(point)) return true;
    }
    for (const auto& [id, surface] : snapshot_.world->surfaces) {
        static_cast<void>(id);
        if (!surface.active || surface.vertices.size() < 3) continue;
        const double planeDistance =
            std::abs(dot(normalized(surface.normal), point - surface.vertices.front()));
        if (planeDistance <= 1e-6 && pointInConvexPolygon(point, surface)) {
            return true;
        }
    }
    return false;
}

std::uint32_t WorldProjectStore::schemaVersion(
    const std::filesystem::path& projectDirectory) {
    const std::string manifest =
        readText(projectDirectory / "manifest.json");
    if (manifest.find("\"schema_version\": 3")
        != std::string::npos) {
        return 3;
    }
    if (manifest.find("\"schema_version\": 2")
        != std::string::npos) {
        return 2;
    }
    if (manifest.find("\"schema_version\": 1")
        != std::string::npos) {
        return 1;
    }
    throw std::runtime_error(
        "Unsupported or missing world schema version");
}

void WorldProjectStore::save(
    const std::filesystem::path& projectDirectory, const WorldSnapshot& snapshot) {
    if (!snapshot.world) {
        throw std::invalid_argument("Cannot save an empty snapshot");
    }
    std::filesystem::create_directories(projectDirectory / "chunks");
    std::filesystem::create_directories(projectDirectory / "history");
    std::filesystem::create_directories(projectDirectory / "captures");
    std::filesystem::create_directories(projectDirectory / "scenarios");
    std::filesystem::create_directories(projectDirectory / "cache" / "meshes");

    std::ostringstream voxels;
    voxels << std::setprecision(9);
    for (const auto& [key, cell] : snapshot.world->voxels) {
        voxels << key.chunk.x << ' ' << key.chunk.y << ' ' << key.chunk.z << ' '
               << toString(key.chunk.precision) << ' ' << key.localIndex << ' '
               << cell.tsdf << ' ' << cell.occupancy << ' ' << cell.confidence << ' '
               << toString(cell.semantic) << ' ' << toString(cell.material) << ' '
               << cell.lastObservedRevision << ' ' << toString(cell.provenance) << ' '
               << cell.locked << '\n';
    }

    std::ostringstream surfaces;
    surfaces << std::setprecision(17);
    for (const auto& [id, surface] : snapshot.world->surfaces) {
        surfaces << std::quoted(id) << ' ' << surface.vertices.size() << ' '
                 << surface.normal.x << ' ' << surface.normal.y << ' ' << surface.normal.z
                 << ' ' << toString(surface.material) << ' ' << toString(surface.semantic)
                 << ' ' << surface.confidence << ' ' << toString(surface.provenance) << ' '
                 << surface.dynamic << ' ' << surface.active << ' ' << surface.locked;
        for (const Vec3& vertex : surface.vertices) {
            surfaces << ' ' << vertex.x << ' ' << vertex.y << ' ' << vertex.z;
        }
        surfaces << '\n';
    }

    std::ostringstream entities;
    entities << std::setprecision(17);
    for (const auto& [id, entity] : snapshot.world->entities) {
        constexpr std::size_t maximumMeshElements = 65'535;
        if (entity.controlVertices.size() > maximumMeshElements
            || entity.controlEdges.size() > maximumMeshElements
            || entity.controlFaces.size() > maximumMeshElements) {
            throw std::invalid_argument("Entity mesh exceeds format limit: " + id);
        }
        for (const auto& edge : entity.controlEdges) {
            if (edge[0] >= entity.controlVertices.size()
                || edge[1] >= entity.controlVertices.size()) {
                throw std::invalid_argument(
                    "Entity mesh has an invalid edge: " + id);
            }
        }
        for (const auto& face : entity.controlFaces) {
            if (face.size() < 3 || face.size() > entity.controlVertices.size()) {
                throw std::invalid_argument(
                    "Entity mesh has an invalid face: " + id);
            }
            for (const std::uint16_t index : face) {
                if (index >= entity.controlVertices.size()) {
                    throw std::invalid_argument(
                        "Entity mesh has an invalid face index: " + id);
                }
            }
        }
        entities << std::quoted(id) << ' ' << toString(entity.kind) << ' '
                 << entity.closedBounds.min.x << ' ' << entity.closedBounds.min.y << ' '
                 << entity.closedBounds.min.z << ' ' << entity.closedBounds.max.x << ' '
                 << entity.closedBounds.max.y << ' ' << entity.closedBounds.max.z << ' '
                 << entity.openOffset.x << ' ' << entity.openOffset.y << ' '
                 << entity.openOffset.z << ' ' << entity.openRotationDegrees.x << ' '
                 << entity.openRotationDegrees.y << ' ' << entity.openRotationDegrees.z
                 << ' ' << entity.parameter << ' ' << entity.confidence << ' '
                 << entity.dynamic << ' ' << entity.active << ' ' << entity.locked
                 << ' ' << entity.controlVertices.size();
        for (const Vec3& vertex : entity.controlVertices) {
            entities << ' ' << vertex.x << ' ' << vertex.y << ' ' << vertex.z;
        }
        entities << ' ' << entity.controlEdges.size();
        for (const auto& edge : entity.controlEdges) {
            entities << ' ' << edge[0] << ' ' << edge[1];
        }
        entities << ' ' << entity.controlFaces.size();
        for (const auto& face : entity.controlFaces) {
            entities << ' ' << face.size();
            for (const std::uint16_t index : face) entities << ' ' << index;
        }
        entities << ' ' << std::quoted(entity.editorType)
                 << ' ' << entity.gazeDirection.x
                 << ' ' << entity.gazeDirection.y
                 << ' ' << entity.gazeDirection.z << '\n';
    }

    std::ostringstream labels;
    for (const auto& [key, value] : snapshot.world->labels) {
        labels << std::quoted(key) << ' ' << std::quoted(value) << '\n';
    }

    std::ostringstream paths;
    paths << std::setprecision(17);
    for (const auto& [id, entity] : snapshot.world->entities) {
        if (!entity.personPath) {
            continue;
        }
        if (entity.kind != EntityKind::Person) {
            throw std::invalid_argument(
                "Only person entities may own a person path: " + id);
        }
        std::string reason;
        if (!validatePersonPath(*entity.personPath, reason)) {
            throw std::invalid_argument(
                "Invalid person path for " + id + ": " + reason);
        }
        paths << std::quoted(id) << ' ' << entity.personPath->loop << ' '
              << entity.personPath->keyframes.size();
        for (const PersonPathKeyframe& keyframe :
             entity.personPath->keyframes) {
            paths << ' ' << keyframe.atNs
                  << ' ' << keyframe.positionOffset.x
                  << ' ' << keyframe.positionOffset.y
                  << ' ' << keyframe.positionOffset.z
                  << ' ' << keyframe.gazeDirection.x
                  << ' ' << keyframe.gazeDirection.y
                  << ' ' << keyframe.gazeDirection.z;
        }
        paths << '\n';
    }

    std::string managedReason;
    if (!validateManagedConfiguration(
            *snapshot.world, managedReason)) {
        throw std::invalid_argument(
            "Invalid managed-home configuration: " + managedReason);
    }
    std::ostringstream managed;
    managed << std::setprecision(17);
    if (snapshot.world->propertyBoundary) {
        const PropertyBoundary& boundary =
            *snapshot.world->propertyBoundary;
        managed << "property "
                << boundary.confirmed << ' '
                << boundary.minY << ' '
                << boundary.maxY << ' '
                << boundary.offPropertyBufferM << ' '
                << boundary.polygon.size();
        for (const Vec3& point : boundary.polygon) {
            managed << ' ' << point.x << ' '
                    << point.y << ' ' << point.z;
        }
        managed << '\n';
    }
    for (const auto& [id, section] : snapshot.world->sections) {
        managed << "section " << std::quoted(id) << ' '
                << std::quoted(section.name) << ' '
                << section.minY << ' ' << section.maxY << ' '
                << toString(section.kind) << ' '
                << toString(section.coverage) << ' '
                << toString(section.occupancyPolicy) << ' '
                << std::quoted(section.floorId) << ' '
                << section.confirmed << ' '
                << section.outdoorExpiryMs << ' '
                << section.polygon.size();
        for (const Vec3& point : section.polygon) {
            managed << ' ' << point.x << ' '
                    << point.y << ' ' << point.z;
        }
        managed << '\n';
    }
    for (const auto& [id, portal] : snapshot.world->portals) {
        managed << "portal " << std::quoted(id) << ' '
                << std::quoted(portal.fromSectionId) << ' '
                << std::quoted(portal.toSectionId) << ' '
                << portal.bounds.min.x << ' '
                << portal.bounds.min.y << ' '
                << portal.bounds.min.z << ' '
                << portal.bounds.max.x << ' '
                << portal.bounds.max.y << ' '
                << portal.bounds.max.z << ' '
                << portal.confirmed << ' '
                << portal.expectedCameraIds.size();
        for (const std::string& cameraId :
             portal.expectedCameraIds) {
            managed << ' ' << std::quoted(cameraId);
        }
        managed << '\n';
    }
    for (const auto& [id, camera] :
         snapshot.world->cameraDefinitions) {
        managed << "camera " << std::quoted(id) << ' '
                << camera.position.x << ' '
                << camera.position.y << ' '
                << camera.position.z << ' '
                << camera.rotationEulerDegrees.x << ' '
                << camera.rotationEulerDegrees.y << ' '
                << camera.rotationEulerDegrees.z << ' '
                << camera.imageWidth << ' '
                << camera.imageHeight << ' '
                << camera.focalX << ' '
                << camera.focalY << ' '
                << camera.principalX << ' '
                << camera.principalY << ' '
                << std::quoted(camera.sourceBindingId) << ' '
                << toString(camera.calibration) << ' '
                << camera.frustumBounds.min.x << ' '
                << camera.frustumBounds.min.y << ' '
                << camera.frustumBounds.min.z << ' '
                << camera.frustumBounds.max.x << ' '
                << camera.frustumBounds.max.y << ' '
                << camera.frustumBounds.max.z << ' '
                << camera.cloudFallbackEnabled << ' '
                << camera.coveredSectionIds.size();
        for (const std::string& sectionId :
             camera.coveredSectionIds) {
            managed << ' ' << std::quoted(sectionId);
        }
        managed << '\n';
    }
    for (const auto& [id, zone] :
         snapshot.world->lightZones) {
        managed << "zone " << std::quoted(id) << ' '
                << zone.bounds.min.x << ' '
                << zone.bounds.min.y << ' '
                << zone.bounds.min.z << ' '
                << zone.bounds.max.x << ' '
                << zone.bounds.max.y << ' '
                << zone.bounds.max.z << ' '
                << toString(zone.category) << ' '
                << zone.onDelayMs << ' '
                << zone.offDelayMs << ' '
                << std::quoted(zone.sectionId) << ' '
                << zone.confirmed << ' '
                << zone.fixtureIds.size();
        for (const std::string& fixtureId : zone.fixtureIds) {
            managed << ' ' << std::quoted(fixtureId);
        }
        managed << '\n';
    }
    for (const auto& [id, fixture] :
         snapshot.world->lightFixtures) {
        managed << "fixture " << std::quoted(id) << ' '
                << std::quoted(fixture.displayName) << ' '
                << std::quoted(fixture.entityBindingId) << ' '
                << toString(fixture.location) << ' '
                << fixture.inferredOccupancyEligible << ' '
                << fixture.managed << ' '
                << toString(fixture.automationMode) << ' '
                << fixture.zoneIds.size();
        for (const std::string& zoneId : fixture.zoneIds) {
            managed << ' ' << std::quoted(zoneId);
        }
        managed << '\n';
    }

    const std::string voxelText = voxels.str();
    const std::string surfaceText = surfaces.str();
    const std::string entityText = entities.str();
    const std::string labelText = labels.str();
    const std::string pathText = paths.str();
    const std::string managedText = managed.str();
    atomicWrite(projectDirectory / "chunks" / "voxels.lvx", voxelText);
    atomicWrite(projectDirectory / "surfaces.lvs", surfaceText);
    atomicWrite(projectDirectory / "entities.lve", entityText);
    atomicWrite(projectDirectory / "labels.lvl", labelText);
    atomicWrite(projectDirectory / "paths.lvp", pathText);
    atomicWrite(projectDirectory / "managed.lmc", managedText);
    if (!std::filesystem::exists(projectDirectory / "captures" / "manifest.json")) {
        atomicWrite(projectDirectory / "captures" / "manifest.json",
                    "{\n  \"schema_version\": 1,\n  \"captures\": []\n}\n");
    }

    std::ostringstream manifest;
    manifest << "{\n"
             << "  \"schema_version\": 3,\n"
             << "  \"world_id\": " << std::quoted(snapshot.world->id) << ",\n"
             << "  \"coordinate_system\": \"right-handed-y-up-meters\",\n"
             << "  \"revision\": " << snapshot.revision << ",\n"
             << "  \"base_voxel_size_m\": " << snapshot.world->baseVoxelSizeM << ",\n"
             << "  \"checksums\": {\n"
             << "    \"chunks/voxels.lvx\": \"" << std::hex << fnv1a(voxelText) << "\",\n"
             << "    \"surfaces.lvs\": \"" << fnv1a(surfaceText) << "\",\n"
             << "    \"entities.lve\": \"" << fnv1a(entityText) << "\",\n"
             << "    \"labels.lvl\": \"" << fnv1a(labelText) << "\",\n"
             << "    \"paths.lvp\": \"" << fnv1a(pathText) << "\",\n"
             << "    \"managed.lmc\": \"" << fnv1a(managedText) << "\"\n"
             << "  }\n"
             << "}\n";
    atomicWrite(projectDirectory / "manifest.json", manifest.str());
    atomicWrite(projectDirectory / "history"
        / ("revision_" + std::to_string(snapshot.revision) + ".txn"),
        "revision " + std::to_string(snapshot.revision) + "\n");
}

SpatialWorld WorldProjectStore::load(const std::filesystem::path& projectDirectory) {
    const std::string manifest = readText(projectDirectory / "manifest.json");
    const bool schemaV1 =
        manifest.find("\"schema_version\": 1") != std::string::npos;
    const bool schemaV2 =
        manifest.find("\"schema_version\": 2") != std::string::npos;
    const bool schemaV3 =
        manifest.find("\"schema_version\": 3") != std::string::npos;
    if (!schemaV1 && !schemaV2 && !schemaV3) {
        throw std::runtime_error("Unsupported or missing world schema version");
    }
    SpatialWorld world;
    const std::size_t idKey = manifest.find("\"world_id\":");
    if (idKey != std::string::npos) {
        const std::size_t quote = manifest.find('"', idKey + 11);
        const std::size_t end = manifest.find('"', quote + 1);
        if (quote != std::string::npos && end != std::string::npos) {
            world.id = manifest.substr(quote + 1, end - quote - 1);
        }
    }

    const std::string voxelText = readText(projectDirectory / "chunks" / "voxels.lvx");
    const std::string surfaceText = readText(projectDirectory / "surfaces.lvs");
    const std::string entityText = readText(projectDirectory / "entities.lve");
    const std::string labelText = readText(projectDirectory / "labels.lvl");
    const std::string pathText =
        (schemaV2 || schemaV3)
        ? readText(projectDirectory / "paths.lvp")
        : std::string{};
    const std::string managedText =
        schemaV3
        ? readText(projectDirectory / "managed.lmc")
        : std::string{};
    verifyChecksum(manifest, "chunks/voxels.lvx", voxelText);
    verifyChecksum(manifest, "surfaces.lvs", surfaceText);
    verifyChecksum(manifest, "entities.lve", entityText);
    verifyChecksum(manifest, "labels.lvl", labelText);
    if (schemaV2 || schemaV3) {
        verifyChecksum(manifest, "paths.lvp", pathText);
    }
    if (schemaV3) {
        verifyChecksum(manifest, "managed.lmc", managedText);
    }

    std::istringstream voxels(voxelText);
    while (voxels) {
        ChunkKey chunk;
        std::string precision;
        VoxelCell cell;
        std::string semantic;
        std::string material;
        std::string provenance;
        std::uint16_t local{};
        if (!(voxels >> chunk.x >> chunk.y >> chunk.z >> precision >> local
              >> cell.tsdf >> cell.occupancy >> cell.confidence >> semantic >> material
              >> cell.lastObservedRevision >> provenance >> cell.locked)) {
            break;
        }
        chunk.precision = parsePrecisionLevel(precision);
        cell.semantic = parseSemanticClass(semantic);
        cell.material = parseMaterial(material);
        cell.provenance = parseProvenance(provenance);
        world.voxels[{chunk, local}] = cell;
    }

    std::istringstream surfaces(surfaceText);
    while (surfaces) {
        SurfacePrimitive surface;
        std::size_t count{};
        std::string material;
        std::string semantic;
        std::string provenance;
        if (!(surfaces >> std::quoted(surface.id) >> count
              >> surface.normal.x >> surface.normal.y >> surface.normal.z
              >> material >> semantic >> surface.confidence >> provenance
              >> surface.dynamic >> surface.active >> surface.locked)) {
            break;
        }
        surface.material = parseMaterial(material);
        surface.semantic = parseSemanticClass(semantic);
        surface.provenance = parseProvenance(provenance);
        surface.vertices.resize(count);
        for (Vec3& vertex : surface.vertices) {
            if (!(surfaces >> vertex.x >> vertex.y >> vertex.z)) {
                throw std::runtime_error("Truncated surface record");
            }
        }
        world.surfaces[surface.id] = std::move(surface);
    }

    std::istringstream entities(entityText);
    while (entities) {
        SpatialEntity entity;
        std::string kind;
        if (!(entities >> std::quoted(entity.id) >> kind
              >> entity.closedBounds.min.x >> entity.closedBounds.min.y
              >> entity.closedBounds.min.z >> entity.closedBounds.max.x
              >> entity.closedBounds.max.y >> entity.closedBounds.max.z
              >> entity.openOffset.x >> entity.openOffset.y >> entity.openOffset.z
              >> entity.openRotationDegrees.x >> entity.openRotationDegrees.y
              >> entity.openRotationDegrees.z >> entity.parameter >> entity.confidence
              >> entity.dynamic >> entity.active >> entity.locked)) {
            break;
        }
        entity.kind = parseEntityKind(kind);
        std::string meshRecord;
        std::getline(entities, meshRecord);
        std::istringstream mesh(meshRecord);
        std::size_t vertexCount{};
        if (mesh >> vertexCount) {
            constexpr std::size_t maximumMeshElements = 65'535;
            if (vertexCount > maximumMeshElements) {
                throw std::runtime_error("Entity vertex count exceeds format limit");
            }
            entity.controlVertices.resize(vertexCount);
            for (Vec3& vertex : entity.controlVertices) {
                if (!(mesh >> vertex.x >> vertex.y >> vertex.z)) {
                    throw std::runtime_error("Truncated entity vertex record");
                }
            }
            std::size_t edgeCount{};
            if (!(mesh >> edgeCount)) {
                throw std::runtime_error("Truncated entity edge count");
            }
            if (edgeCount > maximumMeshElements) {
                throw std::runtime_error("Entity edge count exceeds format limit");
            }
            entity.controlEdges.resize(edgeCount);
            for (auto& edge : entity.controlEdges) {
                if (!(mesh >> edge[0] >> edge[1])) {
                    throw std::runtime_error("Truncated entity edge record");
                }
                if (edge[0] >= entity.controlVertices.size()
                    || edge[1] >= entity.controlVertices.size()) {
                    throw std::runtime_error("Entity edge index is out of range");
                }
            }
            std::size_t faceCount{};
            if (!(mesh >> faceCount)) {
                throw std::runtime_error("Truncated entity face count");
            }
            if (faceCount > maximumMeshElements) {
                throw std::runtime_error("Entity face count exceeds format limit");
            }
            entity.controlFaces.resize(faceCount);
            for (auto& face : entity.controlFaces) {
                std::size_t count{};
                if (!(mesh >> count)) {
                    throw std::runtime_error("Truncated entity face record");
                }
                if (count < 3 || count > entity.controlVertices.size()) {
                    throw std::runtime_error("Entity face vertex count is invalid");
                }
                face.resize(count);
                for (std::uint16_t& index : face) {
                    if (!(mesh >> index)) {
                        throw std::runtime_error("Truncated entity face index");
                    }
                    if (index >= entity.controlVertices.size()) {
                        throw std::runtime_error("Entity face index is out of range");
                    }
                }
            }
            if (!(mesh >> std::quoted(entity.editorType))) {
                throw std::runtime_error("Truncated entity editor type");
            }
            Vec3 gaze;
            if (mesh >> gaze.x >> gaze.y >> gaze.z) {
                if (!finite(gaze) || lengthSquared(gaze) <= 1e-12) {
                    throw std::runtime_error(
                        "Entity gaze direction must be finite and non-zero");
                }
                entity.gazeDirection = normalized(gaze);
            }
        }
        world.entities[entity.id] = entity;
    }

    if (schemaV2 || schemaV3) {
        std::istringstream paths(pathText);
        while (paths) {
            std::string entityId;
            PersonPath path;
            std::size_t count{};
            if (!(paths >> std::quoted(entityId) >> path.loop >> count)) {
                break;
            }
            constexpr std::size_t maximumKeyframes = 1'000'000;
            if (count > maximumKeyframes) {
                throw std::runtime_error(
                    "Person path keyframe count exceeds format limit");
            }
            const auto entity = world.entities.find(entityId);
            if (entity == world.entities.end()) {
                throw std::runtime_error(
                    "Person path references an unknown entity: " + entityId);
            }
            if (entity->second.kind != EntityKind::Person) {
                throw std::runtime_error(
                    "Person path references a non-person entity: " + entityId);
            }
            if (entity->second.personPath) {
                throw std::runtime_error(
                    "Duplicate person path record: " + entityId);
            }
            path.keyframes.resize(count);
            for (PersonPathKeyframe& keyframe : path.keyframes) {
                if (!(paths >> keyframe.atNs
                      >> keyframe.positionOffset.x
                      >> keyframe.positionOffset.y
                      >> keyframe.positionOffset.z
                      >> keyframe.gazeDirection.x
                      >> keyframe.gazeDirection.y
                      >> keyframe.gazeDirection.z)) {
                    throw std::runtime_error(
                        "Truncated person path record: " + entityId);
                }
            }
            std::string reason;
            if (!validatePersonPath(path, reason)) {
                throw std::runtime_error(
                    "Invalid person path for " + entityId + ": " + reason);
            }
            entity->second.personPath = std::move(path);
        }
    }

    if (schemaV3) {
        std::istringstream records(managedText);
        std::string line;
        std::size_t lineNumber{};
        while (std::getline(records, line)) {
            ++lineNumber;
            if (line.empty()) continue;
            std::istringstream record(line);
            std::string kind;
            record >> kind;
            constexpr std::size_t maximumElements = 1'000'000;
            const auto readCount = [&]() {
                std::size_t count{};
                if (!(record >> count)) {
                    throw std::runtime_error(
                        "Truncated managed record count");
                }
                if (count > maximumElements) {
                    throw std::runtime_error(
                        "Managed record count exceeds format limit");
                }
                return count;
            };
            const auto readPoints = [&](std::size_t count) {
                std::vector<Vec3> points(count);
                for (Vec3& point : points) {
                    if (!(record >> point.x >> point.y >> point.z)) {
                        throw std::runtime_error(
                            "Truncated managed polygon");
                    }
                }
                return points;
            };
            try {
                if (kind == "property") {
                    if (world.propertyBoundary) {
                        throw std::runtime_error(
                            "Duplicate property boundary");
                    }
                    PropertyBoundary boundary;
                    if (!(record >> boundary.confirmed
                          >> boundary.minY
                          >> boundary.maxY
                          >> boundary.offPropertyBufferM)) {
                        throw std::runtime_error(
                            "Truncated property boundary");
                    }
                    boundary.polygon =
                        readPoints(readCount());
                    world.propertyBoundary = std::move(boundary);
                } else if (kind == "section") {
                    Section section;
                    std::string sectionKind;
                    std::string coverage;
                    std::string policy;
                    if (!(record >> std::quoted(section.id)
                          >> std::quoted(section.name)
                          >> section.minY >> section.maxY
                          >> sectionKind >> coverage >> policy
                          >> std::quoted(section.floorId)
                          >> section.confirmed
                          >> section.outdoorExpiryMs)) {
                        throw std::runtime_error(
                            "Truncated section record");
                    }
                    section.kind =
                        parseSectionKind(sectionKind);
                    section.coverage =
                        parseSectionCoverage(coverage);
                    section.occupancyPolicy =
                        parseOccupancyPolicy(policy);
                    section.polygon = readPoints(readCount());
                    if (!world.sections.emplace(
                            section.id, std::move(section)).second) {
                        throw std::runtime_error(
                            "Duplicate section record");
                    }
                } else if (kind == "portal") {
                    Portal portal;
                    if (!(record >> std::quoted(portal.id)
                          >> std::quoted(portal.fromSectionId)
                          >> std::quoted(portal.toSectionId)
                          >> portal.bounds.min.x
                          >> portal.bounds.min.y
                          >> portal.bounds.min.z
                          >> portal.bounds.max.x
                          >> portal.bounds.max.y
                          >> portal.bounds.max.z
                          >> portal.confirmed)) {
                        throw std::runtime_error(
                            "Truncated portal record");
                    }
                    portal.expectedCameraIds.resize(readCount());
                    for (std::string& cameraId :
                         portal.expectedCameraIds) {
                        if (!(record >> std::quoted(cameraId))) {
                            throw std::runtime_error(
                                "Truncated portal camera list");
                        }
                    }
                    if (!world.portals.emplace(
                            portal.id, std::move(portal)).second) {
                        throw std::runtime_error(
                            "Duplicate portal record");
                    }
                } else if (kind == "camera") {
                    CameraDefinition camera;
                    std::string calibration;
                    if (!(record >> std::quoted(camera.id)
                          >> camera.position.x
                          >> camera.position.y
                          >> camera.position.z
                          >> camera.rotationEulerDegrees.x
                          >> camera.rotationEulerDegrees.y
                          >> camera.rotationEulerDegrees.z
                          >> camera.imageWidth
                          >> camera.imageHeight
                          >> camera.focalX
                          >> camera.focalY
                          >> camera.principalX
                          >> camera.principalY
                          >> std::quoted(camera.sourceBindingId)
                          >> calibration
                          >> camera.frustumBounds.min.x
                          >> camera.frustumBounds.min.y
                          >> camera.frustumBounds.min.z
                          >> camera.frustumBounds.max.x
                          >> camera.frustumBounds.max.y
                          >> camera.frustumBounds.max.z
                          >> camera.cloudFallbackEnabled)) {
                        throw std::runtime_error(
                            "Truncated camera record");
                    }
                    camera.calibration =
                        parseCameraCalibrationState(calibration);
                    camera.coveredSectionIds.resize(readCount());
                    for (std::string& sectionId :
                         camera.coveredSectionIds) {
                        if (!(record >> std::quoted(sectionId))) {
                            throw std::runtime_error(
                                "Truncated camera section list");
                        }
                    }
                    if (!world.cameraDefinitions.emplace(
                            camera.id, std::move(camera)).second) {
                        throw std::runtime_error(
                            "Duplicate camera record");
                    }
                } else if (kind == "zone") {
                    Zone zone;
                    std::string category;
                    if (!(record >> std::quoted(zone.id)
                          >> zone.bounds.min.x
                          >> zone.bounds.min.y
                          >> zone.bounds.min.z
                          >> zone.bounds.max.x
                          >> zone.bounds.max.y
                          >> zone.bounds.max.z
                          >> category
                          >> zone.onDelayMs
                          >> zone.offDelayMs
                          >> std::quoted(zone.sectionId)
                          >> zone.confirmed)) {
                        throw std::runtime_error(
                            "Truncated light zone record");
                    }
                    zone.category = parseZoneCategory(category);
                    zone.fixtureIds.resize(readCount());
                    for (std::string& fixtureId :
                         zone.fixtureIds) {
                        if (!(record >> std::quoted(fixtureId))) {
                            throw std::runtime_error(
                                "Truncated zone fixture list");
                        }
                    }
                    if (!world.lightZones.emplace(
                            zone.id, std::move(zone)).second) {
                        throw std::runtime_error(
                            "Duplicate light zone record");
                    }
                } else if (kind == "fixture") {
                    LightFixture fixture;
                    std::string location;
                    std::string mode;
                    if (!(record >> std::quoted(fixture.id)
                          >> std::quoted(fixture.displayName)
                          >> std::quoted(fixture.entityBindingId)
                          >> location
                          >> fixture.inferredOccupancyEligible
                          >> fixture.managed
                          >> mode)) {
                        throw std::runtime_error(
                            "Truncated light fixture record");
                    }
                    fixture.location =
                        parseFixtureLocation(location);
                    fixture.automationMode =
                        parseAutomationMode(mode);
                    fixture.zoneIds.resize(readCount());
                    for (std::string& zoneId : fixture.zoneIds) {
                        if (!(record >> std::quoted(zoneId))) {
                            throw std::runtime_error(
                                "Truncated fixture zone list");
                        }
                    }
                    if (!world.lightFixtures.emplace(
                            fixture.id, std::move(fixture)).second) {
                        throw std::runtime_error(
                            "Duplicate light fixture record");
                    }
                } else {
                    throw std::runtime_error(
                        "Unknown managed record kind: " + kind);
                }
                record >> std::ws;
                if (!record.eof()) {
                    throw std::runtime_error(
                        "Unexpected trailing managed record data");
                }
            } catch (const std::exception& error) {
                throw std::runtime_error(
                    "managed.lmc:" + std::to_string(lineNumber)
                    + ": " + error.what());
            }
        }
        std::string reason;
        if (!validateManagedConfiguration(world, reason)) {
            throw std::runtime_error(
                "Invalid managed-home configuration: " + reason);
        }
    }

    std::istringstream labels(labelText);
    std::string labelKey;
    std::string labelValue;
    while (labels >> std::quoted(labelKey) >> std::quoted(labelValue)) {
        world.labels[labelKey] = labelValue;
    }
    return world;
}

void WorldProjectStore::importAsV3(
    const std::filesystem::path& sourceProjectDirectory,
    const std::filesystem::path& destinationProjectDirectory) {
    const std::filesystem::path source =
        std::filesystem::absolute(
            sourceProjectDirectory).lexically_normal();
    const std::filesystem::path destination =
        std::filesystem::absolute(
            destinationProjectDirectory).lexically_normal();
    if (source == destination) {
        throw std::invalid_argument(
            "World import destination must differ from the source");
    }
    if (std::filesystem::exists(destination)) {
        throw std::invalid_argument(
            "World import destination already exists");
    }
    SpatialWorld imported = load(source);
    const auto staging = detail::withSuffix(destination, ".importing");
    if (std::filesystem::exists(staging)) {
        throw std::invalid_argument(
            "World import staging destination already exists");
    }
    try {
        WorldSnapshot snapshot;
        snapshot.world =
            std::make_shared<const SpatialWorld>(
                std::move(imported));
        save(staging, snapshot);
        std::error_code error;
        std::filesystem::rename(staging, destination, error);
        if (error) {
            throw std::runtime_error(
                "Could not publish imported world: "
                + error.message());
        }
    } catch (...) {
        std::error_code ignoredError;
        std::filesystem::remove_all(
            staging, ignoredError);
        throw;
    }
}

} // namespace lumen
