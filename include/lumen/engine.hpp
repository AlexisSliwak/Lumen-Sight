#pragma once

#include "lumen/model.hpp"

#include <array>
#include <map>
#include <optional>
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
    [[nodiscard]] std::vector<LightCommand> observe(
        Millis timeMs,
        const std::set<std::string>& demandedZones,
        const std::map<std::string, double>& offDelayMultipliers,
        const std::map<std::string, ActivationReason>& reasons);
    [[nodiscard]] std::vector<LightCommand> settleAt(Millis timeMs);
    [[nodiscard]] LightState state(const std::string& zoneId) const;
    [[nodiscard]] ActivationReason activationReason(
        const std::string& zoneId) const;
    [[nodiscard]] std::map<std::string, LightState> states() const;
    [[nodiscard]] std::map<std::string, ActivationReason>
        activationReasons() const;

private:
    struct ZoneState {
        LightState state{LightState::Off};
        Millis deadlineMs{};
        ActivationReason reason{ActivationReason::None};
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
    void setFixtureReportedState(
        const std::string& fixtureId,
        ReportedLightState reported,
        Millis observedAtMs,
        bool causedByLumen = true);
    void setFixtureAutomationMode(
        const std::string& fixtureId,
        AutomationMode mode);
    void clearOccupancy(const std::string& sectionId);
    void reconcileOccupancy(
        const std::string& sectionId,
        std::size_t count,
        Millis observedAtMs);
    [[nodiscard]] OccupancyCheckpoint occupancyCheckpoint(
        Millis capturedAtMs) const;
    void restoreOccupancy(
        const OccupancyCheckpoint& checkpoint,
        Millis elapsedMs,
        Millis nowMs);

    [[nodiscard]] const World& world() const { return world_; }
    [[nodiscard]] const EngineConfig& config() const { return config_; }
    [[nodiscard]] const std::vector<Track>& tracks() const { return tracks_; }
    [[nodiscard]] const std::vector<VisibilityCorridor>& corridors() const { return corridors_; }
    [[nodiscard]] const std::set<std::string>& visibleZones() const { return visibleZones_; }
    [[nodiscard]] const std::set<std::string>& occupiedZones() const {
        return occupiedZones_;
    }
    [[nodiscard]] std::map<std::string, SectionOccupancy>
        sectionOccupancy() const;
    [[nodiscard]] const std::map<std::string, OccupancyToken>&
        occupancyTokens() const {
        return occupancyTokens_;
    }
    [[nodiscard]] const std::map<std::string, FixtureRuntimeState>&
        fixtureStates() const {
        return fixtureStates_;
    }
    [[nodiscard]] ActivationReason activationReason(
        const std::string& zoneId) const {
        return controller_.activationReason(zoneId);
    }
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
    std::set<std::string> occupiedZones_;
    std::map<std::string, double> lastOffMultipliers_;
    std::map<std::string, FixtureRuntimeState> fixtureStates_;
    std::map<std::string, OccupancyToken> occupancyTokens_;
    std::set<std::string> uncertainSections_;
    std::size_t nextTrackId_{1};
    std::size_t nextOccupancyTokenId_{1};
    std::array<double, 4> gazeCosines_{};
    std::optional<Millis> lastFrameTimeMs_;

    struct TemporalTrackState {
        Vec3 position;
        Vec3 velocity;
        std::string sectionId;
        std::string sourceCamera;
        std::string actorHint;
        Millis lastSeenAtMs{};
    };
    std::map<std::string, TemporalTrackState> temporalTracks_;

    struct TrackTransition {
        std::string trackId;
        std::string previousSectionId;
        std::string currentSectionId;
        Vec3 previousPosition;
        Vec3 currentPosition;
        std::string sourceCamera;
        Millis previousAtMs{};
        Millis currentAtMs{};
    };

    [[nodiscard]] bool isObservationValid(
        const Observation& observation, std::string& reason,
        VisibilityCorridor& corridor) const;
    [[nodiscard]] std::vector<Track> fuse(
        const std::vector<Observation>& observations,
        std::vector<RejectedObservation>& rejected);
    [[nodiscard]] std::vector<TrackTransition> associateTemporally(
        Millis timeMs, std::vector<Track>& tracks);
    [[nodiscard]] std::string sectionAt(const Vec3& point) const;
    [[nodiscard]] const Portal* crossedPortal(
        const TrackTransition& transition) const;
    void applyPortalTransition(
        Millis timeMs,
        const TrackTransition& transition,
        const Portal& portal);
    void ageOccupancy(Millis timeMs);
    void updateFixtureRuntime(
        Millis timeMs,
        const std::map<std::string, ActivationReason>& zoneReasons);
    [[nodiscard]] bool zoneVisibleFrom(const Zone& zone, const Track& track) const;
    [[nodiscard]] bool zoneVisibleViaMirror(const Zone& zone, const Track& track) const;
    [[nodiscard]] bool segmentBlocked(
        const Vec3& start, const Vec3& end,
        const std::string& ignoredObstacle = {}) const;
    [[nodiscard]] bool withinGaze(const Track& track, const Vec3& target) const;
    [[nodiscard]] double offDelayMultiplier(
        const Zone& zone, const std::vector<Track>& tracks) const;
    [[nodiscard]] FrameResult evaluate(Millis timeMs);
};

[[nodiscard]] std::string renderAscii(
    const SpatialEngine& engine, std::size_t width = 64, std::size_t height = 24);

} // namespace lumen
