#pragma once

#include "lumen/model.hpp"

#include <map>
#include <set>
#include <string>
#include <vector>

namespace lumen {

class StateController {
public:
    explicit StateController(const std::map<std::string, Zone>& zones);

    [[nodiscard]] std::vector<LightCommand> advanceBefore(Millis timeMs);
    [[nodiscard]] std::vector<LightCommand> observe(
        Millis timeMs,
        const std::set<std::string>& visibleZones,
        const std::map<std::string, double>& offDelayMultipliers);
    [[nodiscard]] std::vector<LightCommand> settleAt(Millis timeMs);
    [[nodiscard]] LightState state(const std::string& zoneId) const;
    [[nodiscard]] std::map<std::string, LightState> states() const;

private:
    struct ZoneState {
        LightState state{LightState::Off};
        Millis deadlineMs{};
    };

    std::map<std::string, Zone> zones_;
    std::map<std::string, ZoneState> state_;

    [[nodiscard]] std::vector<LightCommand> advance(Millis timeMs, bool inclusive);
};

class SpatialEngine {
public:
    SpatialEngine(World world, EngineConfig config = {});

    [[nodiscard]] FrameResult processFrame(
        Millis timeMs, const std::vector<Observation>& observations);
    [[nodiscard]] FrameResult reevaluate(Millis timeMs);
    [[nodiscard]] std::vector<LightCommand> advanceBefore(Millis timeMs);
    [[nodiscard]] std::vector<LightCommand> settleAt(Millis timeMs);

    void setObstacleActive(const std::string& id, bool active);

    [[nodiscard]] const World& world() const { return world_; }
    [[nodiscard]] const EngineConfig& config() const { return config_; }
    [[nodiscard]] const std::vector<Track>& tracks() const { return tracks_; }
    [[nodiscard]] const std::vector<VisibilityCorridor>& corridors() const { return corridors_; }
    [[nodiscard]] const std::set<std::string>& visibleZones() const { return visibleZones_; }
    [[nodiscard]] LightState lightState(const std::string& zoneId) const {
        return controller_.state(zoneId);
    }
    [[nodiscard]] std::map<std::string, LightState> lightStates() const {
        return controller_.states();
    }
    [[nodiscard]] std::map<std::string, Vec3> directVisibleZoneTargets(
        const Track& track) const;

private:
    World world_;
    EngineConfig config_;
    StateController controller_;
    std::vector<Track> tracks_;
    std::vector<VisibilityCorridor> corridors_;
    std::set<std::string> visibleZones_;
    std::map<std::string, double> lastOffMultipliers_;
    std::size_t nextTrackId_{1};

    [[nodiscard]] bool isObservationValid(
        const Observation& observation, std::string& reason,
        VisibilityCorridor& corridor) const;
    [[nodiscard]] std::vector<Track> fuse(
        const std::vector<Observation>& observations,
        std::vector<RejectedObservation>& rejected);
    [[nodiscard]] bool zoneVisibleFrom(const Zone& zone, const Track& track) const;
    [[nodiscard]] bool zoneVisibleViaMirror(const Zone& zone, const Track& track) const;
    [[nodiscard]] bool segmentBlocked(
        const Vec3& start, const Vec3& end,
        const std::string& ignoredObstacle = {}) const;
    [[nodiscard]] bool withinGaze(const Track& track, const Vec3& target) const;
    [[nodiscard]] double fovDegrees(Posture posture) const;
    [[nodiscard]] double offDelayMultiplier(
        const Zone& zone, const std::vector<Track>& tracks) const;
    [[nodiscard]] FrameResult evaluate(Millis timeMs);
};

[[nodiscard]] std::string renderAscii(
    const SpatialEngine& engine, std::size_t width = 64, std::size_t height = 24);

} // namespace lumen
