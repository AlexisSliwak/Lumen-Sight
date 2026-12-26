#pragma once

#include "lumen/math.hpp"

#include <cstddef>
#include <cstdint>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace lumen {

using Millis = std::int64_t;

enum class Material { Solid, Mirror };
enum class ZoneCategory { Transit, Task, Rest };
enum class Posture { Walking, Standing, Sitting, Lying };
enum class SightPolicy { Legacy, Reachable, InView, Unknown };
enum class SightState { Empty, Clear, Blocked, Uncertain, OutOfView };
enum class FrameCoverage { Complete, Incomplete };
enum class LightState { Off, PendingOn, On, PendingOff };
enum class SectionKind { Indoor, OutdoorProperty };
enum class SectionCoverage { Covered, Partial, Blind };
enum class OccupancyPolicy { DirectVisibilityOnly, InferFromPortals };
enum class CameraCalibrationState {
    Uncalibrated,
    Calibrating,
    Calibrated,
    Invalid,
};
enum class FixtureLocation { Indoor, Outdoor };
enum class AutomationMode {
    Auto,
    ForcedOn,
    ForcedOff,
    ExternalOverride,
};
enum class ReportedLightState { Off, On, Unknown, Unavailable };
enum class ActivationReason {
    None,
    DirectVisibility,
    BlindOccupancy,
    ManualOverride,
};

[[nodiscard]] std::string toString(Material value);
[[nodiscard]] std::string toString(ZoneCategory value);
[[nodiscard]] std::string toString(Posture value);
[[nodiscard]] std::string toString(SightPolicy value);
[[nodiscard]] std::string toString(SightState value);
[[nodiscard]] std::string toString(LightState value);
[[nodiscard]] std::string toString(SectionKind value);
[[nodiscard]] std::string toString(SectionCoverage value);
[[nodiscard]] std::string toString(OccupancyPolicy value);
[[nodiscard]] std::string toString(CameraCalibrationState value);
[[nodiscard]] std::string toString(FixtureLocation value);
[[nodiscard]] std::string toString(AutomationMode value);
[[nodiscard]] std::string toString(ReportedLightState value);
[[nodiscard]] std::string toString(ActivationReason value);
[[nodiscard]] Material parseMaterial(const std::string& value);
[[nodiscard]] ZoneCategory parseZoneCategory(const std::string& value);
[[nodiscard]] Posture parsePosture(const std::string& value);
[[nodiscard]] SightPolicy parseSightPolicy(const std::string& value);
[[nodiscard]] LightState parseLightState(const std::string& value);
[[nodiscard]] SectionKind parseSectionKind(const std::string& value);
[[nodiscard]] SectionCoverage parseSectionCoverage(const std::string& value);
[[nodiscard]] OccupancyPolicy parseOccupancyPolicy(const std::string& value);
[[nodiscard]] CameraCalibrationState parseCameraCalibrationState(
    const std::string& value);
[[nodiscard]] FixtureLocation parseFixtureLocation(const std::string& value);
[[nodiscard]] AutomationMode parseAutomationMode(const std::string& value);
[[nodiscard]] ReportedLightState parseReportedLightState(
    const std::string& value);
[[nodiscard]] ActivationReason parseActivationReason(const std::string& value);

struct PropertyBoundary {
    std::vector<Vec3> polygon;
    double minY{};
    double maxY{3.0};
    double offPropertyBufferM{2.0};
    bool confirmed{};

    [[nodiscard]] bool operator==(const PropertyBoundary&) const = default;
};

struct Section {
    std::string id;
    std::string name;
    std::vector<Vec3> polygon;
    double minY{};
    double maxY{3.0};
    SectionKind kind{SectionKind::Indoor};
    SectionCoverage coverage{SectionCoverage::Covered};
    OccupancyPolicy occupancyPolicy{
        OccupancyPolicy::DirectVisibilityOnly};
    std::string floorId;
    bool confirmed{};
    Millis outdoorExpiryMs{600'000};

    [[nodiscard]] bool operator==(const Section&) const = default;
};

struct Portal {
    std::string id;
    std::string fromSectionId;
    // Empty means the observable off-property buffer.
    std::string toSectionId;
    Aabb bounds;
    std::vector<std::string> expectedCameraIds;
    bool confirmed{};

    [[nodiscard]] bool operator==(const Portal&) const = default;
};

struct CameraDefinition {
    std::string id;
    Vec3 position;
    Vec3 rotationEulerDegrees;
    std::uint32_t imageWidth{};
    std::uint32_t imageHeight{};
    double focalX{};
    double focalY{};
    double principalX{};
    double principalY{};
    std::string sourceBindingId;
    CameraCalibrationState calibration{
        CameraCalibrationState::Uncalibrated};
    Aabb frustumBounds;
    std::vector<std::string> coveredSectionIds;
    bool cloudFallbackEnabled{};

    [[nodiscard]] bool operator==(const CameraDefinition&) const = default;
};

struct Zone {
    std::string id;
    Aabb bounds;
    ZoneCategory category{ZoneCategory::Task};
    Millis onDelayMs{};
    Millis offDelayMs{3000};
    std::string sectionId;
    std::vector<std::string> fixtureIds;
    bool confirmed{};

    [[nodiscard]] bool operator==(const Zone&) const = default;
};

struct LightFixture {
    std::string id;
    std::string displayName;
    std::string entityBindingId;
    FixtureLocation location{FixtureLocation::Indoor};
    std::vector<std::string> zoneIds;
    bool inferredOccupancyEligible{};
    bool managed{};
    AutomationMode automationMode{AutomationMode::Auto};

    [[nodiscard]] bool operator==(const LightFixture&) const = default;
};

struct SurfaceOutline {
    std::vector<Vec3> vertices;
    Vec3 normal;
    bool convex{};
    // Optional bounds of consecutive edges, including the closing edge.
    std::vector<Aabb> edgeBounds{};
};

struct Obstacle {
    std::string id;
    Aabb bounds;
    Material material{Material::Solid};
    bool dynamic{};
    bool active{true};
    // A sheet's bounds only accelerate queries. The outline defines the solid.
    std::shared_ptr<const SurfaceOutline> outline{};
};

struct Camera {
    std::string id;
    Vec3 position;
};

struct EyeEvidence {
    // Legacy is reserved for explicitly supplied point-and-gaze observations.
    SightPolicy policy{SightPolicy::Legacy};
    Vec3 origin{};
    double errorM{};
};

struct ZoneSight {
    SightState state{SightState::Empty};
    SightPolicy policy{SightPolicy::Unknown};
    std::string trackId;
    std::string cameraId;
    std::optional<Vec3> origin;
    std::optional<Vec3> target;
    std::optional<Vec3> reflection;
    std::string blockerId;
    double errorM{};
};

struct Observation {
    std::string cameraId;
    std::string actorHint;
    Vec3 position;
    Vec3 gaze;
    double confidence{};
    Posture posture{Posture::Standing};
    EyeEvidence eye{};
};

struct Track {
    std::string id;
    std::string sourceCamera;
    std::string actorHint;
    Vec3 position;
    Vec3 gaze;
    double confidence{};
    Posture posture{Posture::Standing};
    EyeEvidence eye{};
    // Body confidence and eye evidence can come from different cameras.
    std::string eyeCamera{};
};

struct VisibilityCorridor {
    Vec3 start;
    Vec3 end;
    double radius{};
};

struct LightCommand {
    Millis atMs{};
    std::string zoneId;
    bool on{};
    ActivationReason reason{ActivationReason::None};
};

struct OccupancyToken {
    std::string id;
    std::string sectionId;
    std::string trackId;
    Millis enteredAtMs{};
    Millis lastObservedAtMs{};
    // Zero means the token has no automatic expiry.
    Millis expiresAtMs{};
    bool uncertain{};
};

struct SectionOccupancy {
    std::string sectionId;
    std::size_t count{};
    std::size_t uncertainCount{};
    bool uncertain{};
    Millis expiresAtMs{};
    bool coverageUncertain{};
};

struct OccupancyCheckpoint {
    Millis capturedAtMs{};
    std::vector<OccupancyToken> tokens;
};

struct FixtureRuntimeState {
    std::string fixtureId;
    bool desiredOn{};
    ReportedLightState reported{ReportedLightState::Unknown};
    bool connected{};
    AutomationMode automationMode{AutomationMode::Auto};
    ActivationReason lastReason{ActivationReason::None};
    Millis observedAtMs{};
};

struct RejectedObservation {
    std::string cameraId;
    std::string actorHint;
    std::string reason;
};

struct FrameResult {
    Millis atMs{};
    std::vector<Track> tracks;
    std::vector<RejectedObservation> rejected;
    std::vector<std::string> visibleZones;
    std::vector<std::string> occupiedZones;
    std::map<std::string, ActivationReason> activationReasons;
    std::map<std::string, SectionOccupancy> sectionOccupancy;
    std::map<std::string, FixtureRuntimeState> fixtureStates;
    std::vector<LightCommand> commands;
};

struct EngineConfig {
    double dedupRadiusM{0.4};
    double carveRadiusM{0.35};
    double minDepthM{0.2};
    double maxViewDistanceM{20.0};
    double walkingFovDeg{50.0};
    double standingFovDeg{60.0};
    double sittingFovDeg{120.0};
    double lyingFovDeg{140.0};
    double temporalAssociationRadiusM{1.5};
    Millis temporalAssociationGapMs{1000};
    Millis portalCrossingWindowMs{2000};
    Millis indoorUncertainAfterMs{2000};
    Millis uncertainSightHoldMs{6000};
};

struct World {
    Aabb bounds{{0.0, 0.0, 0.0}, {10.0, 3.0, 10.0}};
    std::optional<PropertyBoundary> propertyBoundary;
    std::map<std::string, Camera> cameras;
    std::map<std::string, Zone> zones;
    std::map<std::string, Obstacle> obstacles;
    std::map<std::string, Section> sections;
    std::map<std::string, Portal> portals;
    std::map<std::string, CameraDefinition> cameraDefinitions;
    std::map<std::string, LightFixture> fixtures;
};

[[nodiscard]] bool contains(
    const PropertyBoundary& boundary, const Vec3& point);
[[nodiscard]] bool contains(const Section& section, const Vec3& point);
[[nodiscard]] bool validatePropertyBoundary(
    const PropertyBoundary& boundary, std::string& reason);
[[nodiscard]] bool validateSection(
    const Section& section, std::string& reason);
[[nodiscard]] bool validatePortal(
    const Portal& portal, const World& world, std::string& reason);
[[nodiscard]] bool validateCameraDefinition(
    const CameraDefinition& camera, std::string& reason);
[[nodiscard]] bool validateZone(
    const Zone& zone, const World& world, std::string& reason);
[[nodiscard]] bool validateLightFixture(
    const LightFixture& fixture, const World& world, std::string& reason);

} // namespace lumen
