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
#include <tuple>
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

[[nodiscard]] bool validBounds(const Aabb& bounds) {
    return finite(bounds.min) && finite(bounds.max)
        && bounds.min.x < bounds.max.x
        && bounds.min.y < bounds.max.y
        && bounds.min.z < bounds.max.z;
}

[[nodiscard]] double polygonAreaXZ(const std::vector<Vec3>& polygon) {
    double twiceArea{};
    for (std::size_t index = 0; index < polygon.size(); ++index) {
        const Vec3& first = polygon[index];
        const Vec3& second = polygon[(index + 1U) % polygon.size()];
        twiceArea += first.x * second.z - second.x * first.z;
    }
    return std::abs(twiceArea) * 0.5;
}

[[nodiscard]] bool pointOnSegmentXZ(
    const Vec3& point, const Vec3& first, const Vec3& second) {
    const double crossValue =
        (point.x - first.x) * (second.z - first.z)
        - (point.z - first.z) * (second.x - first.x);
    if (std::abs(crossValue) > 1e-9) return false;
    return point.x >= std::min(first.x, second.x) - 1e-9
        && point.x <= std::max(first.x, second.x) + 1e-9
        && point.z >= std::min(first.z, second.z) - 1e-9
        && point.z <= std::max(first.z, second.z) + 1e-9;
}

[[nodiscard]] bool pointInPolygonXZ(
    const std::vector<Vec3>& polygon, const Vec3& point) {
    if (polygon.size() < 3U) return false;
    bool inside = false;
    for (std::size_t index = 0, previous = polygon.size() - 1U;
         index < polygon.size(); previous = index++) {
        const Vec3& first = polygon[index];
        const Vec3& second = polygon[previous];
        if (pointOnSegmentXZ(point, first, second)) return true;
        const bool crosses =
            ((first.z > point.z) != (second.z > point.z))
            && point.x
                < (second.x - first.x) * (point.z - first.z)
                        / (second.z - first.z)
                    + first.x;
        if (crosses) inside = !inside;
    }
    return inside;
}

[[nodiscard]] bool opaqueBindingId(const std::string& value) {
    const std::string normalized = lower(value);
    return value.size() <= 512U
        && value.find('\r') == std::string::npos
        && value.find('\n') == std::string::npos
        && value.find("://") == std::string::npos
        && normalized.find("password=") == std::string::npos
        && normalized.find("token=") == std::string::npos;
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

std::string toString(SectionKind value) {
    switch (value) {
    case SectionKind::Indoor: return "indoor";
    case SectionKind::OutdoorProperty: return "outdoor_property";
    }
    return "unknown";
}

std::string toString(SectionCoverage value) {
    switch (value) {
    case SectionCoverage::Covered: return "covered";
    case SectionCoverage::Partial: return "partial";
    case SectionCoverage::Blind: return "blind";
    }
    return "unknown";
}

std::string toString(OccupancyPolicy value) {
    switch (value) {
    case OccupancyPolicy::DirectVisibilityOnly:
        return "direct_visibility_only";
    case OccupancyPolicy::InferFromPortals:
        return "infer_from_portals";
    }
    return "unknown";
}

std::string toString(CameraCalibrationState value) {
    switch (value) {
    case CameraCalibrationState::Uncalibrated: return "uncalibrated";
    case CameraCalibrationState::Calibrating: return "calibrating";
    case CameraCalibrationState::Calibrated: return "calibrated";
    case CameraCalibrationState::Invalid: return "invalid";
    }
    return "unknown";
}

std::string toString(FixtureLocation value) {
    switch (value) {
    case FixtureLocation::Indoor: return "indoor";
    case FixtureLocation::Outdoor: return "outdoor";
    }
    return "unknown";
}

std::string toString(AutomationMode value) {
    switch (value) {
    case AutomationMode::Auto: return "auto";
    case AutomationMode::ForcedOn: return "forced_on";
    case AutomationMode::ForcedOff: return "forced_off";
    case AutomationMode::ExternalOverride: return "external_override";
    }
    return "unknown";
}

std::string toString(ReportedLightState value) {
    switch (value) {
    case ReportedLightState::Off: return "off";
    case ReportedLightState::On: return "on";
    case ReportedLightState::Unknown: return "unknown";
    case ReportedLightState::Unavailable: return "unavailable";
    }
    return "unknown";
}

std::string toString(ActivationReason value) {
    switch (value) {
    case ActivationReason::None: return "none";
    case ActivationReason::DirectVisibility: return "direct_visibility";
    case ActivationReason::BlindOccupancy: return "blind_occupancy";
    case ActivationReason::ManualOverride: return "manual_override";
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

SectionKind parseSectionKind(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "indoor") return SectionKind::Indoor;
    if (normalized == "outdoor_property") {
        return SectionKind::OutdoorProperty;
    }
    return invalidEnum<SectionKind>("section kind", value);
}

SectionCoverage parseSectionCoverage(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "covered") return SectionCoverage::Covered;
    if (normalized == "partial") return SectionCoverage::Partial;
    if (normalized == "blind") return SectionCoverage::Blind;
    return invalidEnum<SectionCoverage>("section coverage", value);
}

OccupancyPolicy parseOccupancyPolicy(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "direct_visibility_only") {
        return OccupancyPolicy::DirectVisibilityOnly;
    }
    if (normalized == "infer_from_portals") {
        return OccupancyPolicy::InferFromPortals;
    }
    return invalidEnum<OccupancyPolicy>("occupancy policy", value);
}

CameraCalibrationState parseCameraCalibrationState(
    const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "uncalibrated") {
        return CameraCalibrationState::Uncalibrated;
    }
    if (normalized == "calibrating") {
        return CameraCalibrationState::Calibrating;
    }
    if (normalized == "calibrated") {
        return CameraCalibrationState::Calibrated;
    }
    if (normalized == "invalid") {
        return CameraCalibrationState::Invalid;
    }
    return invalidEnum<CameraCalibrationState>(
        "camera calibration state", value);
}

FixtureLocation parseFixtureLocation(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "indoor") return FixtureLocation::Indoor;
    if (normalized == "outdoor") return FixtureLocation::Outdoor;
    return invalidEnum<FixtureLocation>("fixture location", value);
}

AutomationMode parseAutomationMode(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "auto") return AutomationMode::Auto;
    if (normalized == "forced_on") return AutomationMode::ForcedOn;
    if (normalized == "forced_off") return AutomationMode::ForcedOff;
    if (normalized == "external_override") {
        return AutomationMode::ExternalOverride;
    }
    return invalidEnum<AutomationMode>("automation mode", value);
}

ReportedLightState parseReportedLightState(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "off") return ReportedLightState::Off;
    if (normalized == "on") return ReportedLightState::On;
    if (normalized == "unknown") return ReportedLightState::Unknown;
    if (normalized == "unavailable") {
        return ReportedLightState::Unavailable;
    }
    return invalidEnum<ReportedLightState>("reported light state", value);
}

ActivationReason parseActivationReason(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "none") return ActivationReason::None;
    if (normalized == "direct_visibility") {
        return ActivationReason::DirectVisibility;
    }
    if (normalized == "blind_occupancy") {
        return ActivationReason::BlindOccupancy;
    }
    if (normalized == "manual_override") {
        return ActivationReason::ManualOverride;
    }
    return invalidEnum<ActivationReason>("activation reason", value);
}

bool contains(const PropertyBoundary& boundary, const Vec3& point) {
    return finite(point)
        && point.y >= boundary.minY - 1e-9
        && point.y <= boundary.maxY + 1e-9
        && pointInPolygonXZ(boundary.polygon, point);
}

bool contains(const Section& section, const Vec3& point) {
    return finite(point)
        && point.y >= section.minY - 1e-9
        && point.y <= section.maxY + 1e-9
        && pointInPolygonXZ(section.polygon, point);
}

bool validatePropertyBoundary(
    const PropertyBoundary& boundary, std::string& reason) {
    if (boundary.polygon.size() < 3U) {
        reason = "property_polygon_requires_three_vertices";
        return false;
    }
    if (!std::all_of(
            boundary.polygon.begin(), boundary.polygon.end(),
            [](const Vec3& point) { return finite(point); })
        || !std::isfinite(boundary.minY)
        || !std::isfinite(boundary.maxY)
        || !std::isfinite(boundary.offPropertyBufferM)) {
        reason = "non_finite_property_boundary";
        return false;
    }
    if (boundary.minY >= boundary.maxY) {
        reason = "invalid_property_vertical_range";
        return false;
    }
    if (boundary.offPropertyBufferM < 0.0) {
        reason = "negative_off_property_buffer";
        return false;
    }
    if (polygonAreaXZ(boundary.polygon) <= 1e-8) {
        reason = "degenerate_property_polygon";
        return false;
    }
    reason.clear();
    return true;
}

bool validateSection(const Section& section, std::string& reason) {
    if (section.id.empty()) {
        reason = "missing_section_id";
        return false;
    }
    if (section.polygon.size() < 3U) {
        reason = "section_polygon_requires_three_vertices";
        return false;
    }
    if (!std::all_of(
            section.polygon.begin(), section.polygon.end(),
            [](const Vec3& point) { return finite(point); })
        || !std::isfinite(section.minY)
        || !std::isfinite(section.maxY)) {
        reason = "non_finite_section";
        return false;
    }
    if (section.minY >= section.maxY
        || polygonAreaXZ(section.polygon) <= 1e-8) {
        reason = "degenerate_section";
        return false;
    }
    if (section.outdoorExpiryMs < 0) {
        reason = "negative_outdoor_expiry";
        return false;
    }
    reason.clear();
    return true;
}

bool validatePortal(
    const Portal& portal, const World& world, std::string& reason) {
    if (portal.id.empty()) {
        reason = "missing_portal_id";
        return false;
    }
    if (!world.sections.contains(portal.fromSectionId)) {
        reason = "unknown_portal_source_section";
        return false;
    }
    if (!portal.toSectionId.empty()
        && !world.sections.contains(portal.toSectionId)) {
        reason = "unknown_portal_destination_section";
        return false;
    }
    if (portal.fromSectionId == portal.toSectionId) {
        reason = "portal_must_cross_section_boundary";
        return false;
    }
    if (!validBounds(portal.bounds)) {
        reason = "invalid_portal_bounds";
        return false;
    }
    for (const std::string& cameraId : portal.expectedCameraIds) {
        if (!world.cameras.contains(cameraId)
            && !world.cameraDefinitions.contains(cameraId)) {
            reason = "unknown_portal_camera";
            return false;
        }
    }
    reason.clear();
    return true;
}

bool validateCameraDefinition(
    const CameraDefinition& camera, std::string& reason) {
    if (camera.id.empty()) {
        reason = "missing_camera_id";
        return false;
    }
    if (!finite(camera.position)
        || !finite(camera.rotationEulerDegrees)) {
        reason = "non_finite_camera_pose";
        return false;
    }
    if (!opaqueBindingId(camera.sourceBindingId)) {
        reason = "camera_source_binding_must_be_opaque_id";
        return false;
    }
    if (camera.calibration == CameraCalibrationState::Calibrated
        && (camera.imageWidth == 0U || camera.imageHeight == 0U
            || !std::isfinite(camera.focalX)
            || !std::isfinite(camera.focalY)
            || camera.focalX <= 0.0 || camera.focalY <= 0.0)) {
        reason = "invalid_calibrated_camera_intrinsics";
        return false;
    }
    reason.clear();
    return true;
}

bool validateZone(
    const Zone& zone, const World& world, std::string& reason) {
    if (zone.id.empty()) {
        reason = "missing_zone_id";
        return false;
    }
    if (!validBounds(zone.bounds)) {
        reason = "invalid_zone_bounds";
        return false;
    }
    if (zone.onDelayMs < 0 || zone.offDelayMs < 0) {
        reason = "negative_zone_delay";
        return false;
    }
    if (!zone.sectionId.empty()
        && !world.sections.contains(zone.sectionId)) {
        reason = "unknown_zone_section";
        return false;
    }
    for (const std::string& fixtureId : zone.fixtureIds) {
        if (!world.fixtures.contains(fixtureId)) {
            reason = "unknown_zone_fixture";
            return false;
        }
    }
    reason.clear();
    return true;
}

bool validateLightFixture(
    const LightFixture& fixture, const World& world, std::string& reason) {
    if (fixture.id.empty()) {
        reason = "missing_fixture_id";
        return false;
    }
    if (!opaqueBindingId(fixture.entityBindingId)) {
        reason = "fixture_binding_must_be_opaque_id";
        return false;
    }
    for (const std::string& zoneId : fixture.zoneIds) {
        if (!world.zones.contains(zoneId)) {
            reason = "unknown_fixture_zone";
            return false;
        }
    }
    reason.clear();
    return true;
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
            commands.push_back({
                zoneState.deadlineMs, id, true, zoneState.reason,
            });
        } else if (zoneState.state == LightState::PendingOff) {
            zoneState.state = LightState::Off;
            commands.push_back({
                zoneState.deadlineMs, id, false, zoneState.reason,
            });
            zoneState.reason = ActivationReason::None;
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
    std::map<std::string, ActivationReason> reasons;
    for (const std::string& id : visibleZones) {
        reasons.emplace(id, ActivationReason::DirectVisibility);
    }
    return observe(
        timeMs, visibleZones, offDelayMultipliers, reasons);
}

std::vector<LightCommand> StateController::observe(
    Millis timeMs,
    const std::set<std::string>& demandedZones,
    const std::map<std::string, double>& offDelayMultipliers,
    const std::map<std::string, ActivationReason>& reasons) {
    std::vector<LightCommand> commands;
    for (const auto& [id, zone] : zones_) {
        ZoneState& zoneState = state_.at(id);
        const bool demanded = demandedZones.contains(id);

        if (demanded) {
            const auto reason = reasons.find(id);
            zoneState.reason = reason == reasons.end()
                ? ActivationReason::DirectVisibility
                : reason->second;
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
            zoneState.reason = ActivationReason::None;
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

ActivationReason StateController::activationReason(
    const std::string& zoneId) const {
    const auto found = state_.find(zoneId);
    if (found == state_.end()) {
        throw std::out_of_range("Unknown light zone: " + zoneId);
    }
    return found->second.reason;
}

std::map<std::string, LightState> StateController::states() const {
    std::map<std::string, LightState> result;
    for (const auto& [id, zoneState] : state_) {
        result.emplace(id, zoneState.state);
    }
    return result;
}

std::map<std::string, ActivationReason>
StateController::activationReasons() const {
    std::map<std::string, ActivationReason> result;
    for (const auto& [id, zoneState] : state_) {
        result.emplace(id, zoneState.reason);
    }
    return result;
}

SpatialEngine::SpatialEngine(World world, EngineConfig config)
    : world_(std::move(world)),
      config_(config),
      controller_(world_.zones) {
    if (config_.temporalAssociationGapMs < 0
        || config_.portalCrossingWindowMs < 0
        || config_.indoorUncertainAfterMs < 0
        || !std::isfinite(config_.temporalAssociationRadiusM)
        || config_.temporalAssociationRadiusM < 0.0) {
        throw std::invalid_argument(
            "Temporal occupancy configuration must be non-negative");
    }
    if (world_.propertyBoundary) {
        std::string reason;
        if (!validatePropertyBoundary(*world_.propertyBoundary, reason)) {
            throw std::invalid_argument(
                "Invalid property boundary: " + reason);
        }
    }
    for (const auto& [id, section] : world_.sections) {
        std::string reason;
        if (id != section.id || !validateSection(section, reason)) {
            throw std::invalid_argument(
                "Invalid section '" + id + "': "
                + (id != section.id ? "id_mismatch" : reason));
        }
    }
    for (const auto& [id, camera] :
         world_.cameraDefinitions) {
        std::string reason;
        if (id != camera.id
            || !validateCameraDefinition(camera, reason)) {
            throw std::invalid_argument(
                "Invalid camera definition '" + id + "': "
                + (id != camera.id ? "id_mismatch" : reason));
        }
    }
    for (const auto& [id, portal] : world_.portals) {
        std::string reason;
        if (id != portal.id || !validatePortal(portal, world_, reason)) {
            throw std::invalid_argument(
                "Invalid portal '" + id + "': "
                + (id != portal.id ? "id_mismatch" : reason));
        }
    }
    for (const auto& [id, zone] : world_.zones) {
        std::string reason;
        if (id != zone.id || !validateZone(zone, world_, reason)) {
            throw std::invalid_argument(
                "Invalid light zone '" + id + "': "
                + (id != zone.id ? "id_mismatch" : reason));
        }
    }
    for (const auto& [id, fixture] : world_.fixtures) {
        std::string reason;
        if (id != fixture.id
            || !validateLightFixture(fixture, world_, reason)) {
            throw std::invalid_argument(
                "Invalid light fixture '" + id + "': "
                + (id != fixture.id ? "id_mismatch" : reason));
        }
        fixtureStates_.emplace(id, FixtureRuntimeState{
            id,
            false,
            ReportedLightState::Unknown,
            false,
            fixture.automationMode,
            ActivationReason::None,
            0,
        });
    }
    constexpr double pi = 3.14159265358979323846;
    gazeCosines_ = {
        std::cos(config_.walkingFovDeg * pi / 360.0),
        std::cos(config_.standingFovDeg * pi / 360.0),
        std::cos(config_.sittingFovDeg * pi / 360.0),
        std::cos(config_.lyingFovDeg * pi / 360.0),
    };
}

std::vector<LightCommand> SpatialEngine::advanceBefore(Millis timeMs) {
    std::vector<LightCommand> commands =
        controller_.advanceBefore(timeMs);
    updateFixtureRuntime(
        timeMs, controller_.activationReasons());
    return commands;
}

std::vector<LightCommand> SpatialEngine::settleAt(Millis timeMs) {
    std::vector<LightCommand> commands =
        controller_.settleAt(timeMs);
    updateFixtureRuntime(
        timeMs, controller_.activationReasons());
    return commands;
}

void SpatialEngine::setObstacleActive(const std::string& id, bool active) {
    auto found = world_.obstacles.find(id);
    if (found == world_.obstacles.end()) {
        throw std::out_of_range("Unknown obstacle: " + id);
    }
    found->second.active = active;
}

void SpatialEngine::setFixtureReportedState(
    const std::string& fixtureId,
    ReportedLightState reported,
    Millis observedAtMs,
    bool causedByLumen) {
    auto runtime = fixtureStates_.find(fixtureId);
    if (runtime == fixtureStates_.end()) {
        throw std::out_of_range("Unknown light fixture: " + fixtureId);
    }
    if (observedAtMs < runtime->second.observedAtMs) {
        return;
    }
    runtime->second.reported = reported;
    runtime->second.connected =
        reported == ReportedLightState::On
        || reported == ReportedLightState::Off;
    runtime->second.observedAtMs = observedAtMs;
    if (!causedByLumen) {
        runtime->second.automationMode =
            AutomationMode::ExternalOverride;
        runtime->second.lastReason =
            ActivationReason::ManualOverride;
    }
    updateFixtureRuntime(
        observedAtMs, controller_.activationReasons());
}

void SpatialEngine::setFixtureAutomationMode(
    const std::string& fixtureId, AutomationMode mode) {
    auto runtime = fixtureStates_.find(fixtureId);
    if (runtime == fixtureStates_.end()) {
        throw std::out_of_range("Unknown light fixture: " + fixtureId);
    }
    runtime->second.automationMode = mode;
    if (mode != AutomationMode::Auto) {
        runtime->second.lastReason =
            ActivationReason::ManualOverride;
    }
    updateFixtureRuntime(
        lastFrameTimeMs_.value_or(0),
        controller_.activationReasons());
}

void SpatialEngine::clearOccupancy(const std::string& sectionId) {
    if (!world_.sections.contains(sectionId)) {
        throw std::out_of_range("Unknown section: " + sectionId);
    }
    std::erase_if(
        occupancyTokens_,
        [&](const auto& entry) {
            return entry.second.sectionId == sectionId;
        });
    uncertainSections_.erase(sectionId);
}

void SpatialEngine::reconcileOccupancy(
    const std::string& sectionId,
    std::size_t count,
    Millis observedAtMs) {
    const auto section = world_.sections.find(sectionId);
    if (section == world_.sections.end()) {
        throw std::out_of_range("Unknown section: " + sectionId);
    }
    if (!section->second.confirmed
        || section->second.coverage != SectionCoverage::Blind
        || section->second.occupancyPolicy
            != OccupancyPolicy::InferFromPortals) {
        throw std::invalid_argument(
            "Only confirmed blind inferred-occupancy sections may be reconciled");
    }
    if (observedAtMs < 0
        || (lastFrameTimeMs_ && observedAtMs < *lastFrameTimeMs_)) {
        throw std::invalid_argument(
            "Occupancy reconciliation time may not move backwards");
    }
    constexpr std::size_t maximumManualOccupancy = 10'000;
    if (count > maximumManualOccupancy) {
        throw std::invalid_argument(
            "Occupancy reconciliation count is unreasonably large");
    }
    clearOccupancy(sectionId);
    for (std::size_t index = 0; index < count; ++index) {
        std::string tokenId;
        do {
            tokenId =
                "occupancy-" + std::to_string(nextOccupancyTokenId_++);
        } while (occupancyTokens_.contains(tokenId));
        OccupancyToken token;
        token.id = tokenId;
        token.sectionId = sectionId;
        token.trackId =
            "operator-reconciliation-" + std::to_string(index + 1);
        token.enteredAtMs = observedAtMs;
        token.lastObservedAtMs = observedAtMs;
        token.expiresAtMs =
            section->second.kind == SectionKind::OutdoorProperty
            ? observedAtMs + section->second.outdoorExpiryMs
            : 0;
        token.uncertain = false;
        occupancyTokens_.emplace(token.id, std::move(token));
    }
}

OccupancyCheckpoint SpatialEngine::occupancyCheckpoint(
    Millis capturedAtMs) const {
    OccupancyCheckpoint checkpoint;
    checkpoint.capturedAtMs = capturedAtMs;
    checkpoint.tokens.reserve(occupancyTokens_.size());
    for (const auto& [id, token] : occupancyTokens_) {
        static_cast<void>(id);
        checkpoint.tokens.push_back(token);
    }
    return checkpoint;
}

void SpatialEngine::restoreOccupancy(
    const OccupancyCheckpoint& checkpoint,
    Millis elapsedMs,
    Millis nowMs) {
    if (elapsedMs < 0) {
        throw std::invalid_argument(
            "Occupancy restore elapsed time may not be negative");
    }
    occupancyTokens_.clear();
    uncertainSections_.clear();
    for (OccupancyToken token : checkpoint.tokens) {
        const auto section = world_.sections.find(token.sectionId);
        if (section == world_.sections.end()
            || section->second.coverage != SectionCoverage::Blind
            || section->second.occupancyPolicy
                != OccupancyPolicy::InferFromPortals) {
            continue;
        }
        token.uncertain = true;
        token.lastObservedAtMs = nowMs;
        if (section->second.kind == SectionKind::OutdoorProperty) {
            const Millis remaining =
                token.expiresAtMs - checkpoint.capturedAtMs - elapsedMs;
            if (remaining <= 0) continue;
            token.expiresAtMs = nowMs + remaining;
        } else {
            token.expiresAtMs = 0;
        }
        uncertainSections_.insert(token.sectionId);
        while (occupancyTokens_.contains(token.id)) {
            token.id =
                "occupancy-" + std::to_string(nextOccupancyTokenId_++);
        }
        occupancyTokens_.emplace(token.id, std::move(token));
    }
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
    const auto definition =
        world_.cameraDefinitions.find(observation.cameraId);
    if (definition != world_.cameraDefinitions.end()
        && definition->second.calibration
            != CameraCalibrationState::Calibrated) {
        reason = "uncalibrated_camera";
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
            {},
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

std::string SpatialEngine::sectionAt(const Vec3& point) const {
    for (const auto& [id, section] : world_.sections) {
        if (section.confirmed && contains(section, point)) {
            return id;
        }
    }
    return {};
}

std::vector<SpatialEngine::TrackTransition>
SpatialEngine::associateTemporally(
    Millis timeMs, std::vector<Track>& tracks) {
    struct CandidatePair {
        double distanceSquared{};
        std::string trackId;
        std::size_t observationIndex{};
    };
    std::vector<CandidatePair> pairs;
    const double radiusSquared =
        config_.temporalAssociationRadiusM
        * config_.temporalAssociationRadiusM;
    for (std::size_t index = 0; index < tracks.size(); ++index) {
        for (const auto& [trackId, previous] : temporalTracks_) {
            const Millis elapsed = timeMs - previous.lastSeenAtMs;
            if (elapsed < 0
                || elapsed > config_.temporalAssociationGapMs) {
                continue;
            }
            const Vec3 predicted = previous.position
                + previous.velocity * static_cast<double>(elapsed);
            const double separation = std::min(
                lengthSquared(predicted - tracks[index].position),
                lengthSquared(
                    previous.position - tracks[index].position));
            if (separation <= radiusSquared) {
                pairs.push_back({separation, trackId, index});
            }
        }
    }
    std::sort(
        pairs.begin(), pairs.end(),
        [](const CandidatePair& lhs, const CandidatePair& rhs) {
            if (lhs.distanceSquared != rhs.distanceSquared) {
                return lhs.distanceSquared < rhs.distanceSquared;
            }
            if (lhs.trackId != rhs.trackId) {
                return lhs.trackId < rhs.trackId;
            }
            return lhs.observationIndex < rhs.observationIndex;
        });

    std::vector<std::optional<std::string>> assignments(tracks.size());
    std::set<std::string> assignedTracks;
    for (const CandidatePair& pair : pairs) {
        if (assignments[pair.observationIndex]
            || assignedTracks.contains(pair.trackId)) {
            continue;
        }
        assignments[pair.observationIndex] = pair.trackId;
        assignedTracks.insert(pair.trackId);
    }

    std::vector<TrackTransition> transitions;
    transitions.reserve(tracks.size());
    for (std::size_t index = 0; index < tracks.size(); ++index) {
        Track& track = tracks[index];
        if (!assignments[index]) {
            std::string id;
            do {
                id = "target-" + std::to_string(nextTrackId_++);
            } while (temporalTracks_.contains(id));
            assignments[index] = std::move(id);
        }
        track.id = *assignments[index];
        const std::string currentSection = sectionAt(track.position);
        const auto previous = temporalTracks_.find(track.id);
        if (previous == temporalTracks_.end()) {
            temporalTracks_[track.id] = {
                track.position,
                {},
                currentSection,
                track.sourceCamera,
                track.actorHint,
                timeMs,
            };
            continue;
        }

        const TemporalTrackState old = previous->second;
        const Millis elapsed = timeMs - old.lastSeenAtMs;
        Vec3 velocity = old.velocity;
        if (elapsed > 0) {
            velocity =
                (track.position - old.position)
                / static_cast<double>(elapsed);
        }
        previous->second = {
            track.position,
            velocity,
            currentSection,
            track.sourceCamera,
            track.actorHint,
            timeMs,
        };
        transitions.push_back({
            track.id,
            old.sectionId,
            currentSection,
            old.position,
            track.position,
            track.sourceCamera,
            old.lastSeenAtMs,
            timeMs,
        });
    }

    std::erase_if(
        temporalTracks_,
        [&](const auto& entry) {
            return timeMs - entry.second.lastSeenAtMs
                > config_.temporalAssociationGapMs;
        });

    for (const Track& track : tracks) {
        const std::string currentSection = sectionAt(track.position);
        for (auto& [tokenId, token] : occupancyTokens_) {
            static_cast<void>(tokenId);
            if (token.trackId == track.id
                && token.sectionId == currentSection) {
                token.lastObservedAtMs = timeMs;
                token.uncertain = false;
            }
        }
    }
    return transitions;
}

const Portal* SpatialEngine::crossedPortal(
    const TrackTransition& transition) const {
    if (transition.previousSectionId
            == transition.currentSectionId
        || transition.currentAtMs - transition.previousAtMs
            > config_.portalCrossingWindowMs) {
        return nullptr;
    }
    for (const auto& [id, portal] : world_.portals) {
        static_cast<void>(id);
        if (!portal.confirmed
            || portal.fromSectionId
                != transition.previousSectionId
            || portal.toSectionId
                != transition.currentSectionId) {
            continue;
        }
        if (!portal.expectedCameraIds.empty()
            && std::find(
                   portal.expectedCameraIds.begin(),
                   portal.expectedCameraIds.end(),
                   transition.sourceCamera)
                == portal.expectedCameraIds.end()) {
            continue;
        }
        if (segmentAabbHit(
                transition.previousPosition,
                transition.currentPosition,
                portal.bounds)) {
            return &portal;
        }
    }
    return nullptr;
}

void SpatialEngine::applyPortalTransition(
    Millis timeMs,
    const TrackTransition& transition,
    const Portal& portal) {
    auto sourceToken = occupancyTokens_.end();
    bool ambiguousSource{};
    for (auto iterator = occupancyTokens_.begin();
         iterator != occupancyTokens_.end(); ++iterator) {
        if (iterator->second.sectionId == portal.fromSectionId
            && iterator->second.trackId == transition.trackId) {
            sourceToken = iterator;
            break;
        }
    }
    if (sourceToken == occupancyTokens_.end()) {
        for (auto iterator = occupancyTokens_.begin();
             iterator != occupancyTokens_.end(); ++iterator) {
            if (iterator->second.sectionId != portal.fromSectionId) {
                continue;
            }
            if (sourceToken == occupancyTokens_.end()
                || std::tie(
                       iterator->second.enteredAtMs,
                       iterator->second.id)
                    < std::tie(
                       sourceToken->second.enteredAtMs,
                       sourceToken->second.id)) {
                sourceToken = iterator;
            }
        }
        ambiguousSource =
            sourceToken != occupancyTokens_.end();
    }

    std::optional<OccupancyToken> transferring;
    if (sourceToken != occupancyTokens_.end()) {
        transferring = sourceToken->second;
        occupancyTokens_.erase(sourceToken);
        if (ambiguousSource) {
            uncertainSections_.insert(
                portal.fromSectionId);
        }
    }

    const auto destination =
        world_.sections.find(portal.toSectionId);
    if (destination == world_.sections.end()
        || !destination->second.confirmed
        || destination->second.coverage != SectionCoverage::Blind
        || destination->second.occupancyPolicy
            != OccupancyPolicy::InferFromPortals) {
        return;
    }

    OccupancyToken token;
    if (transferring) {
        token = std::move(*transferring);
    } else {
        do {
            token.id =
                "occupancy-" + std::to_string(nextOccupancyTokenId_++);
        } while (occupancyTokens_.contains(token.id));
        token.enteredAtMs = timeMs;
    }
    token.sectionId = destination->first;
    token.trackId = transition.trackId;
    token.lastObservedAtMs = timeMs;
    token.uncertain = false;
    token.expiresAtMs =
        destination->second.kind == SectionKind::OutdoorProperty
        ? timeMs + destination->second.outdoorExpiryMs
        : 0;
    occupancyTokens_[token.id] = std::move(token);
}

void SpatialEngine::ageOccupancy(Millis timeMs) {
    for (auto token = occupancyTokens_.begin();
         token != occupancyTokens_.end();) {
        const auto section = world_.sections.find(token->second.sectionId);
        const bool missingSection = section == world_.sections.end();
        const bool outdoorExpired =
            !missingSection
            && section->second.kind == SectionKind::OutdoorProperty
            && token->second.expiresAtMs > 0
            && token->second.expiresAtMs <= timeMs;
        if (missingSection || outdoorExpired) {
            token = occupancyTokens_.erase(token);
            continue;
        }
        if (section->second.kind == SectionKind::Indoor
            && timeMs - token->second.lastObservedAtMs
                >= config_.indoorUncertainAfterMs) {
            token->second.uncertain = true;
        }
        ++token;
    }
}

std::map<std::string, SectionOccupancy>
SpatialEngine::sectionOccupancy() const {
    std::map<std::string, SectionOccupancy> result;
    for (const auto& [id, section] : world_.sections) {
        static_cast<void>(section);
        result.emplace(id, SectionOccupancy{
            id,
            0,
            0,
            uncertainSections_.contains(id),
        });
    }
    for (const auto& [tokenId, token] : occupancyTokens_) {
        static_cast<void>(tokenId);
        auto found = result.find(token.sectionId);
        if (found == result.end()) continue;
        ++found->second.count;
        if (token.uncertain) {
            ++found->second.uncertainCount;
            found->second.uncertain = true;
        }
    }
    return result;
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

void SpatialEngine::updateFixtureRuntime(
    Millis timeMs,
    const std::map<std::string, ActivationReason>& zoneReasons) {
    static_cast<void>(timeMs);
    for (const auto& [fixtureId, fixture] : world_.fixtures) {
        FixtureRuntimeState& runtime = fixtureStates_.at(fixtureId);
        if (!fixture.managed) {
            runtime.desiredOn = false;
            runtime.lastReason = ActivationReason::None;
            continue;
        }
        if (runtime.automationMode == AutomationMode::ForcedOn) {
            runtime.desiredOn = true;
            runtime.lastReason = ActivationReason::ManualOverride;
            continue;
        }
        if (runtime.automationMode == AutomationMode::ForcedOff) {
            runtime.desiredOn = false;
            runtime.lastReason = ActivationReason::ManualOverride;
            continue;
        }
        if (runtime.automationMode
            == AutomationMode::ExternalOverride) {
            runtime.desiredOn =
                runtime.reported == ReportedLightState::On;
            runtime.lastReason = ActivationReason::ManualOverride;
            continue;
        }

        bool desired{};
        ActivationReason selectedReason{ActivationReason::None};
        for (const auto& [zoneId, zone] : world_.zones) {
            const bool mapped =
                std::find(
                    fixture.zoneIds.begin(), fixture.zoneIds.end(),
                    zoneId)
                    != fixture.zoneIds.end()
                || std::find(
                    zone.fixtureIds.begin(), zone.fixtureIds.end(),
                    fixtureId)
                    != zone.fixtureIds.end();
            if (!mapped) continue;
            const LightState state = controller_.state(zoneId);
            if (state != LightState::On
                && state != LightState::PendingOff) {
                continue;
            }
            ActivationReason reason =
                controller_.activationReason(zoneId);
            const auto currentReason = zoneReasons.find(zoneId);
            if (currentReason != zoneReasons.end()) {
                reason = currentReason->second;
            }
            if (reason == ActivationReason::BlindOccupancy
                && fixture.location == FixtureLocation::Outdoor
                && !fixture.inferredOccupancyEligible) {
                continue;
            }
            desired = true;
            if (selectedReason == ActivationReason::None
                || reason == ActivationReason::DirectVisibility) {
                selectedReason = reason;
            }
        }
        runtime.desiredOn = desired;
        runtime.lastReason = desired
            ? selectedReason : ActivationReason::None;
    }
}

FrameResult SpatialEngine::evaluate(Millis timeMs) {
    ageOccupancy(timeMs);
    visibleZones_.clear();
    occupiedZones_.clear();
    std::map<std::string, double> multipliers;
    std::map<std::string, ActivationReason> reasons;
    const std::map<std::string, SectionOccupancy> occupancy =
        sectionOccupancy();
    for (const auto& [id, zone] : world_.zones) {
        const auto section = world_.sections.find(zone.sectionId);
        const auto sectionCount = occupancy.find(zone.sectionId);
        bool occupied = section != world_.sections.end()
            && sectionCount != occupancy.end()
            && sectionCount->second.count > 0U
            && section->second.confirmed
            && section->second.coverage == SectionCoverage::Blind
            && section->second.occupancyPolicy
                == OccupancyPolicy::InferFromPortals;
        if (occupied
            && section->second.kind
                == SectionKind::OutdoorProperty) {
            occupied = false;
            for (const auto& [fixtureId, fixture] : world_.fixtures) {
                const bool mapped =
                    std::find(
                        zone.fixtureIds.begin(),
                        zone.fixtureIds.end(),
                        fixtureId)
                        != zone.fixtureIds.end()
                    || std::find(
                        fixture.zoneIds.begin(),
                        fixture.zoneIds.end(),
                        id)
                        != fixture.zoneIds.end();
                if (mapped
                    && fixture.location == FixtureLocation::Outdoor
                    && fixture.inferredOccupancyEligible) {
                    occupied = true;
                    break;
                }
            }
        }
        if (occupied) {
            occupiedZones_.insert(id);
            reasons[id] = ActivationReason::BlindOccupancy;
        }
    }
    for (const auto& [id, zone] : world_.zones) {
        const bool visible = std::any_of(
            tracks_.begin(), tracks_.end(),
            [&](const Track& track) {
                return zoneVisibleFrom(zone, track);
            });
        if (visible) {
            visibleZones_.insert(id);
            reasons[id] = ActivationReason::DirectVisibility;
            lastOffMultipliers_[id] =
                offDelayMultiplier(zone, tracks_);
        }
        const auto remembered = lastOffMultipliers_.find(id);
        multipliers[id] = remembered == lastOffMultipliers_.end()
            ? 1.0 : remembered->second;
    }

    std::set<std::string> demandedZones = visibleZones_;
    demandedZones.insert(
        occupiedZones_.begin(), occupiedZones_.end());
    FrameResult result;
    result.atMs = timeMs;
    result.tracks = tracks_;
    result.visibleZones.assign(visibleZones_.begin(), visibleZones_.end());
    result.occupiedZones.assign(
        occupiedZones_.begin(), occupiedZones_.end());
    result.commands = controller_.observe(
        timeMs, demandedZones, multipliers, reasons);
    result.activationReasons = controller_.activationReasons();
    result.sectionOccupancy = occupancy;
    updateFixtureRuntime(timeMs, reasons);
    result.fixtureStates = fixtureStates_;
    return result;
}

FrameResult SpatialEngine::processFrame(
    Millis timeMs, const std::vector<Observation>& observations) {
    if (lastFrameTimeMs_ && timeMs < *lastFrameTimeMs_) {
        FrameResult result;
        result.atMs = timeMs;
        result.tracks = tracks_;
        result.visibleZones.assign(
            visibleZones_.begin(), visibleZones_.end());
        result.occupiedZones.assign(
            occupiedZones_.begin(), occupiedZones_.end());
        result.sectionOccupancy = sectionOccupancy();
        result.fixtureStates = fixtureStates_;
        result.activationReasons =
            controller_.activationReasons();
        for (const Observation& observation : observations) {
            result.rejected.push_back({
                observation.cameraId,
                observation.actorHint,
                "late_frame",
            });
        }
        return result;
    }
    lastFrameTimeMs_ = timeMs;
    corridors_.clear();
    std::vector<RejectedObservation> rejected;
    rejected.reserve(observations.size());
    tracks_ = fuse(observations, rejected);
    const std::vector<TrackTransition> transitions =
        associateTemporally(timeMs, tracks_);
    for (const TrackTransition& transition : transitions) {
        if (const Portal* portal = crossedPortal(transition)) {
            applyPortalTransition(timeMs, transition, *portal);
        }
    }
    FrameResult result = evaluate(timeMs);
    result.rejected = std::move(rejected);
    return result;
}

FrameResult SpatialEngine::reevaluate(Millis timeMs) {
    if (lastFrameTimeMs_ && timeMs < *lastFrameTimeMs_) {
        throw std::invalid_argument(
            "Cannot reevaluate occupancy before the latest frame");
    }
    lastFrameTimeMs_ = timeMs;
    corridors_.clear();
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
