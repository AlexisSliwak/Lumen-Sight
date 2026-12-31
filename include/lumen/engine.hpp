#pragma once

#include "lumen/model.hpp"

#include <array>
#include <limits>
#include <map>
#include <optional>
#include <set>
#include <span>
#include <string>
#include <unordered_map>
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
        const std::map<std::string, ActivationReason>& reasons,
        const std::map<std::string, Millis>& uncertainHolds = {});
    [[nodiscard]] std::vector<LightCommand> settleAt(Millis timeMs);
    [[nodiscard]] LightState state(const std::string& zoneId) const;
    [[nodiscard]] ActivationReason activationReason(
        const std::string& zoneId) const;
    [[nodiscard]] std::map<std::string, LightState> states() const;
    [[nodiscard]] std::map<std::string, ActivationReason>
        activationReasons() const;

private:
    friend class SpatialEngine;
    struct ZoneState {
        Millis onDelayMs;
        Millis offDelayMs;
        LightState state{LightState::Off};
        Millis deadlineMs{};
        Millis ordinaryOffMs{};
        ActivationReason reason{ActivationReason::None};

        void observe(Millis timeMs, std::optional<ActivationReason> demand,
                     double offDelayMultiplier, std::optional<Millis> uncertainHold);
    };

    void observeZone(ZoneState& zone, Millis timeMs, std::optional<ActivationReason> demand,
                     double offDelayMultiplier, std::optional<Millis> uncertainHold);

    std::map<std::string, ZoneState> state_;
    bool hasPending_{};
    Millis earliestDeadlineMs_{std::numeric_limits<Millis>::max()};

    [[nodiscard]] std::vector<LightCommand> advance(Millis timeMs, bool inclusive);
};

class SpatialEngine {
public:
    SpatialEngine(World world, EngineConfig config = {});

    // Start a new timeline in the current world, including its active obstacles.
    // Discard prior evidence, overrides, reports and deadlines.
    void resetTimeline();
    [[nodiscard]] FrameResult processFrame(
        Millis timeMs, const std::vector<Observation>& observations,
        FrameCoverage coverage = FrameCoverage::Complete);
    // Apply all decisions and return the occupancy used to evaluate them.
    // Callers can read the live state without copying full frame diagnostics.
    std::map<std::string, SectionOccupancy> processFrameInPlace(
        Millis timeMs, const std::vector<Observation>& observations,
        FrameCoverage coverage = FrameCoverage::Complete);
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
    [[nodiscard]] const ZoneSight& sight(const std::string& zoneId) const {
        return zoneViews_.at(zoneId).sight;
    }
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
    // Resolve compiled obstacle keys without a map lookup per ray. A key is the
    // obstacle's position in ID order, so comparing keys orders IDs too.
    // A copy owns new map nodes and must never borrow the source's pointers.
    struct CompiledObstacle {
        Aabb bounds;
        Aabb searchBounds;
        const Obstacle* obstacle{};
        const SurfaceOutline* outline{};
        bool dynamic{};
        bool active{true};
    };

    struct IndexedWorld : World {
        explicit IndexedWorld(World world);
        IndexedWorld(const IndexedWorld& other);
        IndexedWorld(IndexedWorld&&) = default;
        IndexedWorld& operator=(const IndexedWorld& other);
        IndexedWorld& operator=(IndexedWorld&&) = default;
        ~IndexedWorld() = default;

        std::vector<CompiledObstacle> compiledObstacles;
    };

    IndexedWorld world_;
    EngineConfig config_;
    StateController controller_;
    std::vector<Track> tracks_;
    std::vector<VisibilityCorridor> corridors_;
    std::set<std::string> visibleZones_;
    struct ZoneView {
        ZoneSight sight;
        double lastOffMultiplier{1.0};
    };
    std::map<std::string, ZoneView> zoneViews_;
    FrameCoverage coverage_{FrameCoverage::Complete};
    std::set<std::string> occupiedZones_;
    std::map<std::string, FixtureRuntimeState> fixtureStates_;
    bool fixtureRuntimeInitialized_{};
    // Topology is immutable for this engine. Preserve mappings declared on
    // either side, without rediscovering the relationship on every frame.
    std::map<std::string, std::vector<std::string>> fixtureZoneIds_;
    std::set<std::string> outdoorEligibleZoneIds_;
    std::vector<std::string> mirrorObstacleIds_;
    // Flat, depth-first tree over obstacle keys. Copies keep the same keys, and
    // activation changes need no rebuild.
    struct ObstacleNode {
        Aabb bounds;
        std::size_t end{};
        std::size_t firstKey{};
    };
    std::vector<ObstacleNode> obstacleNodes_;
    struct RayResult {
        const Obstacle* blocker{};
        std::size_t blockerKey{};
        double parameter{1.0};
        bool uncertain{};
    };
    void indexObstacles();
    // Visits active obstacles near the segment, nearest regions first, until
    // the visitor returns false.
    template <typename Visitor>
    void visitObstacles(
        const Vec3& start, const Vec3& end, double margin, Visitor visit,
        const RayResult* nearest = nullptr) const;
    [[nodiscard]] bool insideCorridor(
        const Obstacle& obstacle, const Vec3& start, const Vec3& end,
        double hit, double errorM, bool legacy) const;
    [[nodiscard]] bool obstructs(
        const Obstacle& obstacle, const Vec3& start, const Vec3& end,
        double errorM, bool legacy) const;
    [[nodiscard]] bool partitionBehind(
        const Obstacle& first, const Vec3& eye, double error,
        const Aabb& zone, bool legacy) const;
    std::map<std::string, OccupancyToken> occupancyTokens_;
    std::unordered_map<std::string, std::vector<std::string>> tokensByTrack_;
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
        std::array<VisibilityCorridor, 2>& corridors) const;
    [[nodiscard]] std::vector<Track> fuse(
        const std::vector<Observation>& observations,
        std::vector<RejectedObservation>* rejected);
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
    void initializeFixtures();
    void updateFixtureRuntime(FixtureRuntimeState* changed = nullptr);
    void applyFixtureDemand(const LightFixture& fixture, FixtureRuntimeState& runtime) const;
    [[nodiscard]] ZoneSight zoneSightFrom(
        const Zone& zone, const Track& track, bool allowMirror) const;
    [[nodiscard]] bool zoneVisibleViaMirror(
        const Zone& zone, const Track& track, ZoneSight& sight) const;
    [[nodiscard]] RayResult traceSight(
        const Vec3& start, const Vec3& end, double errorM,
        bool legacy) const;
    [[nodiscard]] RayResult traceSightCandidates(
        const Vec3& start, const Vec3& end, double errorM,
        bool legacy, std::span<const std::size_t> candidates) const;
    // Returns the first obstacle that rules a clear view out, or nullptr if clear.
    [[nodiscard]] const Obstacle* findObstruction(
        const Vec3& start, const Vec3& end, double errorM,
        bool legacy, const Obstacle* ignored = nullptr) const;
    [[nodiscard]] const Obstacle* findObstructionCandidates(
        const Vec3& start, const Vec3& end, double errorM,
        bool legacy, std::span<const std::size_t> candidates,
        const Obstacle* ignored = nullptr) const;
    // Equivalent to a trace without a blocker or uncertainty, but stops at the
    // first obstacle that rules a clear view out.
    [[nodiscard]] bool clearSight(
        const Vec3& start, const Vec3& end, double errorM,
        bool legacy, const Obstacle* ignored = nullptr) const;
    void indexTokenTrack(const OccupancyToken& token);
    void unindexTokenTrack(const OccupancyToken& token);
    [[nodiscard]] bool withinGaze(const Track& track, const Vec3& target) const;
    [[nodiscard]] std::map<std::string, SectionOccupancy> applyFrame(
        Millis timeMs, const std::vector<Observation>& observations,
        FrameCoverage coverage, FrameResult* result);
    [[nodiscard]] std::map<std::string, SectionOccupancy> evaluate(
        Millis timeMs, std::vector<LightCommand> elapsed, FrameResult* result);
    void snapshotFrame(Millis timeMs, FrameResult& result) const;
};

[[nodiscard]] std::string renderAscii(
    const SpatialEngine& engine, std::size_t width = 64, std::size_t height = 24);

} // namespace lumen
