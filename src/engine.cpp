#include "lumen/engine.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <cmath>
#include <iomanip>
#include <limits>
#include <numeric>
#include <sstream>
#include <stdexcept>
#include <utility>

namespace lumen {
namespace {

[[nodiscard]] std::string lower(std::string value) {
    std::transform(value.begin(), value.end(), value.begin(), [](unsigned char character) {
        return static_cast<char>(std::tolower(character));
    });
    return value;
}

template <typename Enum>
[[nodiscard]] Enum invalidEnum(const std::string& kind, const std::string& value) {
    throw std::invalid_argument("Unknown " + kind + ": " + value);
}

[[nodiscard]] bool deadlineReached(Millis deadline, Millis now, bool inclusive) {
    return inclusive ? deadline <= now : deadline < now;
}

[[nodiscard]] Vec3 mirrorNormal(const Aabb& bounds) {
    const Vec3 size = bounds.max - bounds.min;
    if (size.x <= size.y && size.x <= size.z) {
        return {1.0, 0.0, 0.0};
    }
    if (size.y <= size.x && size.y <= size.z) {
        return {0.0, 1.0, 0.0};
    }
    return {0.0, 0.0, 1.0};
}

struct VisibilityTargets {
    std::array<Vec3, 16> values{};
    std::size_t count{};

    [[nodiscard]] const Vec3* begin() const {
        return values.data();
    }
    [[nodiscard]] const Vec3* end() const {
        return values.data() + count;
    }
};

[[nodiscard]] VisibilityTargets zoneVisibilityTargets(
    const Aabb& bounds,
    const Vec3& observer) {
    const Vec3 center = bounds.center();
    VisibilityTargets targets;
    const auto appendUnique = [&](const Vec3& target) {
        for (std::size_t index = 0; index < targets.count; ++index) {
            if (lengthSquared(targets.values[index] - target) <= 1e-18) {
                return;
            }
        }
        targets.values[targets.count++] = target;
    };
    appendUnique(bounds.closestPoint(observer));
    appendUnique(center);
    for (int corner = 0; corner < 8; ++corner) {
        appendUnique({
            (corner & 1) != 0 ? bounds.max.x : bounds.min.x,
            (corner & 2) != 0 ? bounds.max.y : bounds.min.y,
            (corner & 4) != 0 ? bounds.max.z : bounds.min.z,
        });
    }
    appendUnique({bounds.min.x, center.y, center.z});
    appendUnique({bounds.max.x, center.y, center.z});
    appendUnique({center.x, bounds.min.y, center.z});
    appendUnique({center.x, bounds.max.y, center.z});
    appendUnique({center.x, center.y, bounds.min.z});
    appendUnique({center.x, center.y, bounds.max.z});
    return targets;
}

[[nodiscard]] double pointSegmentDistanceSquared(
    const Vec3& point,
    const Vec3& start,
    const Vec3& end) {
    const Vec3 span = end - start;
    const double spanLengthSquared = lengthSquared(span);
    if (spanLengthSquared <= 1e-12) {
        return lengthSquared(point - start);
    }
    const double amount = std::clamp(
        dot(point - start, span) / spanLengthSquared, 0.0, 1.0);
    return lengthSquared(point - (start + span * amount));
}

} // namespace

std::string toString(Material value) {
    switch (value) {
    case Material::Solid: return "solid";
    case Material::Mirror: return "mirror";
    }
    return "unknown";
}

std::string toString(ZoneCategory value) {
    switch (value) {
    case ZoneCategory::Transit: return "transit";
    case ZoneCategory::Task: return "task";
    case ZoneCategory::Rest: return "rest";
    }
    return "unknown";
}

std::string toString(Posture value) {
    switch (value) {
    case Posture::Walking: return "walking";
    case Posture::Standing: return "standing";
    case Posture::Sitting: return "sitting";
    case Posture::Lying: return "lying";
    }
    return "unknown";
}

std::string toString(LightState value) {
    switch (value) {
    case LightState::Off: return "off";
    case LightState::PendingOn: return "pending_on";
    case LightState::On: return "on";
    case LightState::PendingOff: return "pending_off";
    }
    return "unknown";
}

Material parseMaterial(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "solid") return Material::Solid;
    if (normalized == "mirror") return Material::Mirror;
    return invalidEnum<Material>("material", value);
}

ZoneCategory parseZoneCategory(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "transit") return ZoneCategory::Transit;
    if (normalized == "task") return ZoneCategory::Task;
    if (normalized == "rest") return ZoneCategory::Rest;
    return invalidEnum<ZoneCategory>("zone category", value);
}

Posture parsePosture(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "walking") return Posture::Walking;
    if (normalized == "standing") return Posture::Standing;
    if (normalized == "sitting") return Posture::Sitting;
    if (normalized == "lying") return Posture::Lying;
    return invalidEnum<Posture>("posture", value);
}

LightState parseLightState(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "off") return LightState::Off;
    if (normalized == "pending_on") return LightState::PendingOn;
    if (normalized == "on") return LightState::On;
    if (normalized == "pending_off") return LightState::PendingOff;
    return invalidEnum<LightState>("light state", value);
}

StateController::StateController(const std::map<std::string, Zone>& zones)
    : zones_(zones) {
    for (const auto& [id, zone] : zones) {
        static_cast<void>(zone);
        state_.emplace(id, ZoneState{});
    }
}

std::vector<LightCommand> StateController::advance(Millis timeMs, bool inclusive) {
    std::vector<LightCommand> commands;
    for (auto& [id, zoneState] : state_) {
        if (!deadlineReached(zoneState.deadlineMs, timeMs, inclusive)) {
            continue;
        }
        if (zoneState.state == LightState::PendingOn) {
            zoneState.state = LightState::On;
            commands.push_back({zoneState.deadlineMs, id, true});
        } else if (zoneState.state == LightState::PendingOff) {
            zoneState.state = LightState::Off;
            commands.push_back({zoneState.deadlineMs, id, false});
        }
    }
    return commands;
}

std::vector<LightCommand> StateController::advanceBefore(Millis timeMs) {
    return advance(timeMs, false);
}

std::vector<LightCommand> StateController::settleAt(Millis timeMs) {
    return advance(timeMs, true);
}

std::vector<LightCommand> StateController::observe(
    Millis timeMs,
    const std::set<std::string>& visibleZones,
    const std::map<std::string, double>& offDelayMultipliers) {
    std::vector<LightCommand> commands;
    for (const auto& [id, zone] : zones_) {
        ZoneState& zoneState = state_.at(id);
        const bool visible = visibleZones.contains(id);

        if (visible) {
            if (zoneState.state == LightState::Off) {
                zoneState.state = LightState::PendingOn;
                zoneState.deadlineMs = timeMs + zone.onDelayMs;
            } else if (zoneState.state == LightState::PendingOff) {
                zoneState.state = LightState::On;
                zoneState.deadlineMs = 0;
            }
            continue;
        }

        if (zoneState.state == LightState::PendingOn) {
            zoneState.state = LightState::Off;
            zoneState.deadlineMs = 0;
        } else if (zoneState.state == LightState::On) {
            const auto multiplierIt = offDelayMultipliers.find(id);
            const double multiplier = multiplierIt == offDelayMultipliers.end()
                ? 1.0 : multiplierIt->second;
            const double scaled = static_cast<double>(zone.offDelayMs) * multiplier;
            zoneState.state = LightState::PendingOff;
            zoneState.deadlineMs = timeMs + static_cast<Millis>(std::llround(scaled));
        }
    }

    std::vector<LightCommand> settled = settleAt(timeMs);
    commands.insert(commands.end(), settled.begin(), settled.end());
    return commands;
}

LightState StateController::state(const std::string& zoneId) const {
    const auto found = state_.find(zoneId);
    if (found == state_.end()) {
        throw std::out_of_range("Unknown light zone: " + zoneId);
    }
    return found->second.state;
}

std::map<std::string, LightState> StateController::states() const {
    std::map<std::string, LightState> result;
    for (const auto& [id, zoneState] : state_) {
        result.emplace(id, zoneState.state);
    }
    return result;
}

SpatialEngine::SpatialEngine(World world, EngineConfig config)
    : world_(std::move(world)),
      config_(config),
      controller_(world_.zones) {
    constexpr double pi = 3.14159265358979323846;
    gazeCosines_ = {
        std::cos(config_.walkingFovDeg * pi / 360.0),
        std::cos(config_.standingFovDeg * pi / 360.0),
        std::cos(config_.sittingFovDeg * pi / 360.0),
        std::cos(config_.lyingFovDeg * pi / 360.0),
    };
}

std::vector<LightCommand> SpatialEngine::advanceBefore(Millis timeMs) {
    return controller_.advanceBefore(timeMs);
}

std::vector<LightCommand> SpatialEngine::settleAt(Millis timeMs) {
    return controller_.settleAt(timeMs);
}

void SpatialEngine::setObstacleActive(const std::string& id, bool active) {
    auto found = world_.obstacles.find(id);
    if (found == world_.obstacles.end()) {
        throw std::out_of_range("Unknown obstacle: " + id);
    }
    found->second.active = active;
}

bool SpatialEngine::isObservationValid(
    const Observation& observation,
    std::string& reason,
    VisibilityCorridor& corridor) const {
    const auto cameraIt = world_.cameras.find(observation.cameraId);
    if (cameraIt == world_.cameras.end()) {
        reason = "unknown_camera";
        return false;
    }
    if (!finite(observation.position) || !finite(observation.gaze)
        || lengthSquared(observation.gaze) <= 1e-12) {
        reason = "non_finite_or_zero_vector";
        return false;
    }
    if (!std::isfinite(observation.confidence)
        || observation.confidence < 0.0 || observation.confidence > 1.0) {
        reason = "invalid_confidence";
        return false;
    }

    const Vec3 cameraPosition = cameraIt->second.position;
    if (config_.minDepthM >= 0.0
        && lengthSquared(cameraPosition - observation.position)
            <= config_.minDepthM * config_.minDepthM) {
        reason = "invalid_depth";
        return false;
    }
    if (!world_.bounds.contains(observation.position)) {
        reason = "outside_world";
        return false;
    }

    for (const auto& [id, obstacle] : world_.obstacles) {
        static_cast<void>(id);
        if (obstacle.active && obstacle.bounds.contains(observation.position)) {
            reason = obstacle.material == Material::Mirror
                ? "reflection_inside_mirror" : "inside_solid";
            return false;
        }
    }

    bool dynamicOcclusion = false;
    for (const auto& [id, obstacle] : world_.obstacles) {
        static_cast<void>(id);
        if (!obstacle.active) {
            continue;
        }
        const auto hit = segmentAabbHit(cameraPosition, observation.position, obstacle.bounds);
        if (!hit || *hit <= 1e-6 || *hit >= 1.0 - 1e-6) {
            continue;
        }
        if (obstacle.dynamic && obstacle.material == Material::Solid) {
            dynamicOcclusion = true;
            continue;
        }
        reason = obstacle.material == Material::Mirror
            ? "camera_ray_hits_mirror" : "camera_ray_occluded";
        return false;
    }

    if (dynamicOcclusion) {
        corridor = {cameraPosition, observation.position, config_.carveRadiusM};
    }
    return true;
}

std::vector<Track> SpatialEngine::fuse(
    const std::vector<Observation>& observations,
    std::vector<RejectedObservation>& rejected) {
    struct Candidate {
        const Observation* observation{};
        VisibilityCorridor corridor;
    };
    std::vector<Candidate> candidates;
    candidates.reserve(observations.size());
    for (const Observation& observation : observations) {
        std::string reason;
        VisibilityCorridor corridor;
        if (!isObservationValid(observation, reason, corridor)) {
            rejected.push_back({observation.cameraId, observation.actorHint, reason});
            continue;
        }
        candidates.push_back({&observation, corridor});
    }

    std::vector<std::size_t> parent(candidates.size());
    std::iota(parent.begin(), parent.end(), 0);
    const auto root = [&](std::size_t index) {
        while (parent[index] != index) {
            parent[index] = parent[parent[index]];
            index = parent[index];
        }
        return index;
    };
    const double dedupRadiusSquared =
        config_.dedupRadiusM * config_.dedupRadiusM;
    for (std::size_t lhs = 0; lhs < candidates.size(); ++lhs) {
        for (std::size_t rhs = lhs + 1; rhs < candidates.size(); ++rhs) {
            if (config_.dedupRadiusM < 0.0
                || lengthSquared(
                    candidates[lhs].observation->position
                    - candidates[rhs].observation->position)
                > dedupRadiusSquared) {
                continue;
            }
            const std::size_t lhsRoot = root(lhs);
            const std::size_t rhsRoot = root(rhs);
            parent[rhsRoot] = lhsRoot;
        }
    }

    const std::size_t noWinner = candidates.size();
    std::vector<std::size_t> winners(candidates.size(), noWinner);
    for (std::size_t index = 0; index < candidates.size(); ++index) {
        const std::size_t group = root(index);
        if (winners[group] == noWinner
            || candidates[index].observation->confidence
                > candidates[winners[group]].observation->confidence) {
            winners[group] = index;
        }
    }

    std::vector<Track> tracks;
    tracks.reserve(candidates.size());
    corridors_.reserve(candidates.size());
    for (const std::size_t winnerIndex : winners) {
        if (winnerIndex == noWinner) continue;
        const Candidate& winner = candidates[winnerIndex];
        const Observation& observation = *winner.observation;
        tracks.push_back({
            "target-" + std::to_string(nextTrackId_++),
            observation.cameraId,
            observation.actorHint,
            observation.position,
            normalized(observation.gaze),
            observation.confidence,
            observation.posture,
        });
        if (lengthSquared(winner.corridor.start - winner.corridor.end) > 1e-18) {
            corridors_.push_back(winner.corridor);
        }
    }
    return tracks;
}

bool SpatialEngine::withinGaze(const Track& track, const Vec3& target) const {
    const Vec3 toTarget = target - track.position;
    const double targetDistanceSquared = lengthSquared(toTarget);
    if (targetDistanceSquared <= 1e-18) {
        return true;
    }
    if (config_.maxViewDistanceM < 0.0
        || targetDistanceSquared
        > config_.maxViewDistanceM * config_.maxViewDistanceM) {
        return false;
    }
    const auto postureIndex = static_cast<std::size_t>(track.posture);
    return dot(track.gaze, toTarget) / std::sqrt(targetDistanceSquared)
        >= gazeCosines_[postureIndex];
}

bool SpatialEngine::segmentBlocked(
    const Vec3& start,
    const Vec3& end,
    const std::string& ignoredObstacle) const {
    const Vec3 span = end - start;
    for (const auto& [id, obstacle] : world_.obstacles) {
        if (!obstacle.active || id == ignoredObstacle) {
            continue;
        }
        const auto hit = segmentAabbHit(start, end, obstacle.bounds);
        if (!hit || *hit <= 1e-6 || *hit >= 1.0 - 1e-6) {
            continue;
        }

        if (obstacle.dynamic) {
            const Vec3 hitPoint = start + span * *hit;
            const bool carved = std::any_of(
                corridors_.begin(), corridors_.end(),
                [&](const VisibilityCorridor& corridor) {
                    return pointSegmentDistanceSquared(
                               hitPoint, corridor.start, corridor.end)
                        <= corridor.radius * corridor.radius
                        && corridor.radius >= 0.0;
                });
            if (carved) {
                continue;
            }
        }
        return true;
    }
    return false;
}

bool SpatialEngine::zoneVisibleViaMirror(const Zone& zone, const Track& track) const {
    for (const Vec3& zoneTarget :
         zoneVisibilityTargets(zone.bounds, track.position)) {
        for (const auto& [id, obstacle] : world_.obstacles) {
            if (!obstacle.active
                || obstacle.material != Material::Mirror) {
                continue;
            }
            const Vec3 normal = mirrorNormal(obstacle.bounds);
            const Vec3 planePoint = obstacle.bounds.center();
            const Vec3 virtualTarget = zoneTarget
                - normal
                    * (2.0 * dot(zoneTarget - planePoint, normal));
            if (!withinGaze(track, virtualTarget)) {
                continue;
            }

            const Vec3 span = virtualTarget - track.position;
            const double denominator = dot(span, normal);
            if (std::abs(denominator) <= 1e-12) {
                continue;
            }
            const double amount =
                dot(planePoint - track.position, normal)
                / denominator;
            if (amount <= 1e-6 || amount >= 1.0 - 1e-6) {
                continue;
            }
            const Vec3 hitPoint =
                track.position + span * amount;
            if (!obstacle.bounds.contains(hitPoint, 0.02)) {
                continue;
            }
            if (!segmentBlocked(track.position, hitPoint, id)
                && !segmentBlocked(hitPoint, zoneTarget, id)) {
                return true;
            }
        }
    }
    return false;
}

std::map<std::string, Vec3>
SpatialEngine::directVisibleZoneTargets(const Track& track) const {
    std::map<std::string, Vec3> result;
    for (const auto& [id, zone] : world_.zones) {
        for (const Vec3& target :
             zoneVisibilityTargets(zone.bounds, track.position)) {
            if (withinGaze(track, target)
                && !segmentBlocked(track.position, target)) {
                result.emplace(id, target);
                break;
            }
        }
    }
    return result;
}

bool SpatialEngine::zoneVisibleFrom(const Zone& zone, const Track& track) const {
    for (const Vec3& target :
         zoneVisibilityTargets(zone.bounds, track.position)) {
        if (withinGaze(track, target)
            && !segmentBlocked(track.position, target)) {
            return true;
        }
    }
    return zoneVisibleViaMirror(zone, track);
}

double SpatialEngine::offDelayMultiplier(
    const Zone& zone, const std::vector<Track>& tracks) const {
    double multiplier = 1.0;
    for (const Track& track : tracks) {
        if (zone.category == ZoneCategory::Transit) {
            continue;
        }
        if (zone.category == ZoneCategory::Task) {
            if (track.posture == Posture::Sitting) multiplier = std::max(multiplier, 1.5);
            if (track.posture == Posture::Lying) multiplier = std::max(multiplier, 2.0);
        } else if (zone.category == ZoneCategory::Rest) {
            if (track.posture == Posture::Sitting || track.posture == Posture::Lying) {
                multiplier = std::max(multiplier, 10.0);
            }
        }
    }
    return multiplier;
}

FrameResult SpatialEngine::evaluate(Millis timeMs) {
    visibleZones_.clear();
    std::map<std::string, double> multipliers;
    for (const auto& [id, zone] : world_.zones) {
        const bool visible = std::any_of(
            tracks_.begin(), tracks_.end(),
            [&](const Track& track) { return zoneVisibleFrom(zone, track); });
        if (visible) {
            visibleZones_.insert(id);
            lastOffMultipliers_[id] = offDelayMultiplier(zone, tracks_);
        }
        const auto remembered = lastOffMultipliers_.find(id);
        multipliers[id] = remembered == lastOffMultipliers_.end()
            ? 1.0 : remembered->second;
    }

    FrameResult result;
    result.atMs = timeMs;
    result.tracks = tracks_;
    result.visibleZones.assign(visibleZones_.begin(), visibleZones_.end());
    result.commands = controller_.observe(timeMs, visibleZones_, multipliers);
    return result;
}

FrameResult SpatialEngine::processFrame(
    Millis timeMs, const std::vector<Observation>& observations) {
    corridors_.clear();
    std::vector<RejectedObservation> rejected;
    rejected.reserve(observations.size());
    tracks_ = fuse(observations, rejected);
    FrameResult result = evaluate(timeMs);
    result.rejected = std::move(rejected);
    return result;
}

FrameResult SpatialEngine::reevaluate(Millis timeMs) {
    return evaluate(timeMs);
}

std::string renderAscii(
    const SpatialEngine& engine, std::size_t width, std::size_t height) {
    width = std::max<std::size_t>(width, 10);
    height = std::max<std::size_t>(height, 6);
    std::vector<std::string> canvas(height, std::string(width, ' '));
    const Aabb bounds = engine.world().bounds;
    const double rangeX = std::max(bounds.max.x - bounds.min.x, 1e-9);
    const double rangeZ = std::max(bounds.max.z - bounds.min.z, 1e-9);

    const auto cellPoint = [&](std::size_t row, std::size_t column) {
        return Vec3{
            bounds.min.x + (static_cast<double>(column) + 0.5)
                * rangeX / static_cast<double>(width),
            1.0,
            bounds.max.z - (static_cast<double>(row) + 0.5)
                * rangeZ / static_cast<double>(height),
        };
    };
    const auto plot = [&](const Vec3& point, char symbol) {
        if (!bounds.contains(point)) return;
        const double normalizedX = (point.x - bounds.min.x) / rangeX;
        const double normalizedZ = (bounds.max.z - point.z) / rangeZ;
        const std::size_t column = std::min(
            width - 1, static_cast<std::size_t>(normalizedX * static_cast<double>(width)));
        const std::size_t row = std::min(
            height - 1, static_cast<std::size_t>(normalizedZ * static_cast<double>(height)));
        canvas[row][column] = symbol;
    };

    for (std::size_t row = 0; row < height; ++row) {
        for (std::size_t column = 0; column < width; ++column) {
            const Vec3 point = cellPoint(row, column);
            for (const auto& [id, zone] : engine.world().zones) {
                static_cast<void>(id);
                if (zone.bounds.contains(point)) {
                    canvas[row][column] = '.';
                }
            }
            for (const auto& [id, obstacle] : engine.world().obstacles) {
                static_cast<void>(id);
                if (obstacle.active && obstacle.bounds.contains(point)) {
                    canvas[row][column] =
                        obstacle.material == Material::Mirror ? 'M' : '#';
                }
            }
        }
    }
    for (const auto& [id, camera] : engine.world().cameras) {
        static_cast<void>(id);
        plot(camera.position, 'C');
    }
    for (const Track& track : engine.tracks()) {
        for (int sample = 1; sample <= 20; ++sample) {
            plot(track.position + track.gaze * (0.2 * static_cast<double>(sample)), '*');
        }
        plot(track.position, 'P');
    }

    std::ostringstream output;
    output << '+' << std::string(width, '-') << "+\n";
    for (const std::string& row : canvas) {
        output << '|' << row << "|\n";
    }
    output << '+' << std::string(width, '-') << "+\n"
           << "C=camera P=person *=gaze #=solid M=mirror .=light zone\n";
    return output.str();
}

} // namespace lumen
