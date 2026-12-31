#include "lumen/engine.hpp"
#include "detail/sight_geometry.hpp"

#include <algorithm>
#include <array>
#include <cassert>
#include <cctype>
#include <cmath>
#include <iomanip>
#include <limits>
#include <numeric>
#include <span>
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

[[nodiscard]] Millis deadlineAfter(Millis now, Millis delay) {
    const Millis maximum = std::numeric_limits<Millis>::max();
    return now > maximum - delay ? maximum : now + delay;
}

// A checkpoint can predate this boot. A signed offset preserves FIFO even
// when several older tokens would otherwise collapse to the same zero time.
[[nodiscard]] Millis rebaseTime(
    Millis value, Millis captured, Millis elapsed, Millis now) {
    constexpr Millis minimum = std::numeric_limits<Millis>::min();
    const auto subtract = [](Millis from, Millis amount) {
        return from < minimum + amount ? minimum : from - amount;
    };
    value = std::min(value, captured);
    const Millis shifted = now >= captured
        ? value + (now - captured)
        : subtract(value, captured - now);
    return subtract(shifted, elapsed);
}

[[nodiscard]] double offDelayMultiplier(ZoneCategory category, Posture posture) {
    if (posture != Posture::Sitting && posture != Posture::Lying) return 1.0;
    if (category == ZoneCategory::Rest) return 10.0;
    if (category == ZoneCategory::Task) return posture == Posture::Sitting ? 1.5 : 2.0;
    return 1.0;
}

[[nodiscard]] Millis scaledDelay(Millis delay, double multiplier) {
    const long double rounded = std::round(
        static_cast<long double>(delay) * static_cast<long double>(multiplier));
    const long double upper = -static_cast<long double>(
        std::numeric_limits<Millis>::min());
    return rounded >= upper ? std::numeric_limits<Millis>::max()
                            : static_cast<Millis>(rounded);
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

// Try the gaps between projected occluder edges on each front face. These
// samples find openings smaller than a fixed grid cell. Exhausting either
// budget means "uncertain" unless a separate coverage proof succeeded.
template <typename Probe>
void probeOpenings(
    const Vec3& eye, const Aabb& zone,
    std::span<const Obstacle* const> blockers, Probe probe) {
    using Axis = double Vec3::*;
    constexpr std::array<Axis, 3> axes{&Vec3::x, &Vec3::y, &Vec3::z};
    const Vec3 anchor = zone.closestPoint(eye);
    for (std::size_t i = 0; i < axes.size(); ++i) {
        const Axis depth = axes[i];
        const double span = anchor.*depth - eye.*depth;
        if (std::abs(span) < 1e-12) continue;
        const Axis u = axes[(i + 1) % 3];
        const Axis v = axes[(i + 2) % 3];
        struct Cuts {
            std::array<double, 34> values;
            std::size_t count;
            [[nodiscard]] std::span<const double> view() const {
                return std::span(values).first(count);
            }
        };
        const auto cuts = [&](Axis axis) {
            Cuts result{{zone.min.*axis, zone.max.*axis}, 2};
            auto& [values, count] = result;
            constexpr std::size_t limit = std::tuple_size_v<decltype(Cuts::values)>;
            const auto project = [&](const Vec3& vertex) {
                const double fraction = (vertex.*depth - eye.*depth) / span;
                if (fraction <= 1e-9 || fraction > 1.0) return;
                const double value = eye.*axis + (vertex.*axis - eye.*axis) / fraction;
                if (value <= zone.min.*axis || value >= zone.max.*axis) return;
                const auto end = values.begin() + static_cast<std::ptrdiff_t>(count);
                if (std::find(values.begin(), end, value) == end) values[count++] = value;
            };
            for (const Obstacle* blocker : blockers) {
                if (blocker->outline) {
                    const auto& vertices = blocker->outline->vertices;
                    for (std::size_t j = 0; j < vertices.size() && j < 64 && count < limit; ++j) {
                        project(vertices[j]);
                    }
                } else {
                    for (int j = 0; j < 8 && count < limit; ++j) {
                        project(detail::corner(blocker->bounds, j));
                    }
                }
            }
            std::sort(values.begin(), values.begin() + static_cast<std::ptrdiff_t>(count));
            for (std::size_t j = 1; j < count; ++j) {
                values[j - 1] = std::midpoint(values[j - 1], values[j]);
            }
            --count;
            return result;
        };
        const auto horizontalCuts = cuts(u);
        const auto verticalCuts = cuts(v);
        const auto horizontal = horizontalCuts.view();
        const auto vertical = verticalCuts.view();
        std::size_t remaining = 128;
        const auto tryPoint = [&](double x, double y) {
            if (remaining == 0) return false;
            --remaining;
            Vec3 point = anchor;
            point.*u = x;
            point.*v = y;
            return probe(point);
        };
        for (const double x : horizontal) if (tryPoint(x, anchor.*v)) return;
        for (const double y : vertical) if (tryPoint(anchor.*u, y)) return;
        for (const double x : horizontal) {
            for (const double y : vertical) {
                if (remaining == 0) break;
                if (tryPoint(x, y)) return;
            }
        }
    }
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

std::string toString(SightPolicy value) {
    switch (value) {
    case SightPolicy::Legacy: return "legacy";
    case SightPolicy::Reachable: return "reachable";
    case SightPolicy::InView: return "in_view";
    case SightPolicy::Unknown: return "unknown";
    }
    return "unknown";
}

std::string toString(SightState value) {
    switch (value) {
    case SightState::Empty: return "empty";
    case SightState::Clear: return "clear";
    case SightState::Blocked: return "blocked";
    case SightState::Uncertain: return "uncertain";
    case SightState::OutOfView: return "out_of_view";
    }
    return "uncertain";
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

SightPolicy parseSightPolicy(const std::string& value) {
    if (value == "legacy") return SightPolicy::Legacy;
    if (value == "reachable") return SightPolicy::Reachable;
    if (value == "in_view") return SightPolicy::InView;
    if (value == "unknown") return SightPolicy::Unknown;
    return invalidEnum<SightPolicy>("sight policy", value);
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
    if (!std::isfinite(camera.focalX) || !std::isfinite(camera.focalY)
        || !std::isfinite(camera.principalX) || !std::isfinite(camera.principalY)
        || !finite(camera.frustumBounds.min) || !finite(camera.frustumBounds.max)) {
        reason = "non_finite_camera_intrinsics_or_frustum";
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

StateController::StateController(const std::map<std::string, Zone>& zones) {
    for (const auto& [id, zone] : zones) {
        if (zone.onDelayMs < 0 || zone.offDelayMs < 0) {
            throw std::invalid_argument("Zone delays must be non-negative");
        }
        state_.emplace_hint(state_.end(), id, ZoneState{zone.onDelayMs, zone.offDelayMs});
    }
}

std::vector<LightCommand> StateController::advance(Millis timeMs, bool inclusive) {
    if (timeMs < 0) throw std::invalid_argument("Time must be non-negative");
    if (!hasPending_ || !deadlineReached(earliestDeadlineMs_, timeMs, inclusive)) {
        return {};
    }
    std::vector<LightCommand> commands;
    bool pending = false;
    Millis nextEarliest = std::numeric_limits<Millis>::max();
    for (auto& [id, zoneState] : state_) {
        if (zoneState.state != LightState::PendingOn
            && zoneState.state != LightState::PendingOff) {
            continue;
        }
        if (!deadlineReached(zoneState.deadlineMs, timeMs, inclusive)) {
            pending = true;
            if (zoneState.deadlineMs < nextEarliest) nextEarliest = zoneState.deadlineMs;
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
    hasPending_ = pending;
    earliestDeadlineMs_ = nextEarliest;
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
    return observe(timeMs, visibleZones, offDelayMultipliers, {});
}

std::vector<LightCommand> StateController::observe(
    Millis timeMs,
    const std::set<std::string>& demandedZones,
    const std::map<std::string, double>& offDelayMultipliers,
    const std::map<std::string, ActivationReason>& reasons,
    const std::map<std::string, Millis>& uncertainHolds) {
    if (timeMs < 0) throw std::invalid_argument("Time must be non-negative");
    for (const auto& [id, multiplier] : offDelayMultipliers) {
        static_cast<void>(id);
        if (!std::isfinite(multiplier) || multiplier < 0.0) {
            throw std::invalid_argument("Off-delay multipliers must be finite and non-negative");
        }
    }
    for (auto& [id, zone] : state_) {
        std::optional<ActivationReason> demand;
        if (demandedZones.contains(id)) {
            const auto reason = reasons.find(id);
            demand = reason == reasons.end() ? ActivationReason::DirectVisibility : reason->second;
        }
        const auto multiplier = offDelayMultipliers.find(id);
        const auto hold = uncertainHolds.find(id);
        observeZone(zone, timeMs, demand,
                    multiplier == offDelayMultipliers.end() ? 1.0 : multiplier->second,
                    hold == uncertainHolds.end() ? std::nullopt : std::optional{hold->second});
    }
    return settleAt(timeMs);
}

void StateController::observeZone(
    ZoneState& zone, Millis timeMs, std::optional<ActivationReason> demand,
    double offDelayMultiplier, std::optional<Millis> uncertainHold) {
    zone.observe(timeMs, demand, offDelayMultiplier, uncertainHold);
    if (zone.state == LightState::PendingOn || zone.state == LightState::PendingOff) {
        if (!hasPending_ || zone.deadlineMs < earliestDeadlineMs_) {
            earliestDeadlineMs_ = zone.deadlineMs;
        }
        hasPending_ = true;
    }
}

void StateController::ZoneState::observe(
    Millis timeMs, std::optional<ActivationReason> demand,
    double offDelayMultiplier, std::optional<Millis> uncertainHold) {
    if (demand) {
        reason = *demand;
        if (state == LightState::Off) {
            state = LightState::PendingOn;
            deadlineMs = deadlineAfter(timeMs, onDelayMs);
        } else if (state == LightState::PendingOff) {
            state = LightState::On;
            deadlineMs = 0;
        }
    } else if (state == LightState::PendingOn) {
        state = LightState::Off;
        deadlineMs = 0;
        reason = ActivationReason::None;
    } else if (state == LightState::On) {
        state = LightState::PendingOff;
        ordinaryOffMs = deadlineAfter(timeMs, scaledDelay(offDelayMs, offDelayMultiplier));
        deadlineMs = ordinaryOffMs;
        if (reason == ActivationReason::DirectVisibility && uncertainHold && *uncertainHold > 0) {
            deadlineMs = std::max(deadlineMs, deadlineAfter(timeMs, *uncertainHold));
        }
    } else if (state == LightState::PendingOff && deadlineMs > ordinaryOffMs && !uncertainHold) {
        // Confirmed absence ends a loss hold. Never backdate an off event
        // to a time when the room was still unobserved.
        deadlineMs = std::max(timeMs, ordinaryOffMs);
    }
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
        result.emplace_hint(result.end(), id, zoneState.state);
    }
    return result;
}

std::map<std::string, ActivationReason>
StateController::activationReasons() const {
    std::map<std::string, ActivationReason> result;
    for (const auto& [id, zoneState] : state_) {
        result.emplace_hint(result.end(), id, zoneState.reason);
    }
    return result;
}

SpatialEngine::IndexedWorld::IndexedWorld(World world) : World(std::move(world)) {
    compiledObstacles.reserve(obstacles.size());
    for (const auto& entry : obstacles) {
        const Obstacle& obstacle = entry.second;
        compiledObstacles.push_back({
            obstacle.bounds,
            detail::searchBounds(obstacle),
            &obstacle,
            obstacle.outline.get(),
            obstacle.dynamic,
            obstacle.active,
        });
    }
}

SpatialEngine::IndexedWorld::IndexedWorld(const IndexedWorld& other)
    : IndexedWorld(static_cast<const World&>(other)) {}

SpatialEngine::IndexedWorld& SpatialEngine::IndexedWorld::operator=(const IndexedWorld& other) {
    if (this != &other) *this = IndexedWorld(other);
    return *this;
}

SpatialEngine::SpatialEngine(World world, EngineConfig config)
    : world_(std::move(world)),
      config_(config),
      controller_(world_.zones) {
    if (config_.temporalAssociationGapMs < 0
        || config_.portalCrossingWindowMs < 0
        || config_.indoorUncertainAfterMs < 0
        || config_.uncertainSightHoldMs < 0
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
        zoneViews_.try_emplace(id);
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
    }
    initializeFixtures();
    indexObstacles();
    for (const auto& [id, fixture] : world_.fixtures) {
        fixtureZoneIds_.emplace(id, fixture.zoneIds);
    }
    for (const auto& [id, zone] : world_.zones) {
        for (const std::string& fixtureId : zone.fixtureIds) {
            fixtureZoneIds_.at(fixtureId).push_back(id);
        }
    }
    for (auto& [fixtureId, zoneIds] : fixtureZoneIds_) {
        std::sort(zoneIds.begin(), zoneIds.end());
        zoneIds.erase(std::unique(zoneIds.begin(), zoneIds.end()), zoneIds.end());
        const LightFixture& fixture = world_.fixtures.at(fixtureId);
        if (fixture.location == FixtureLocation::Outdoor
            && fixture.inferredOccupancyEligible) {
            outdoorEligibleZoneIds_.insert(zoneIds.begin(), zoneIds.end());
        }
    }
    constexpr double pi = 3.14159265358979323846;
    gazeCosines_ = {
        std::cos(config_.walkingFovDeg * pi / 360.0),
        std::cos(config_.standingFovDeg * pi / 360.0),
        std::cos(config_.sittingFovDeg * pi / 360.0),
        std::cos(config_.lyingFovDeg * pi / 360.0),
    };
}

void SpatialEngine::initializeFixtures() {
    fixtureRuntimeInitialized_ = false;
    fixtureStates_.clear();
    for (const auto& [id, fixture] : world_.fixtures) {
        fixtureStates_.emplace_hint(fixtureStates_.end(), id, FixtureRuntimeState{
            id, false, ReportedLightState::Unknown, false, fixture.automationMode,
            ActivationReason::None, 0,
        });
    }
}

void SpatialEngine::resetTimeline() {
    controller_ = StateController(world_.zones);
    lastFrameTimeMs_.reset();
    coverage_ = FrameCoverage::Complete;
    tracks_.clear();
    corridors_.clear();
    temporalTracks_.clear();
    nextTrackId_ = 1;
    occupancyTokens_.clear();
    tokensByTrack_.clear();
    uncertainSections_.clear();
    nextOccupancyTokenId_ = 1;
    visibleZones_.clear();
    occupiedZones_.clear();
    for (auto& [id, view] : zoneViews_) view = {};
    initializeFixtures();
}

std::vector<LightCommand> SpatialEngine::advanceBefore(Millis timeMs) {
    std::vector<LightCommand> commands =
        controller_.advanceBefore(timeMs);
    if (!fixtureRuntimeInitialized_ || !commands.empty()) updateFixtureRuntime();
    return commands;
}

std::vector<LightCommand> SpatialEngine::settleAt(Millis timeMs) {
    std::vector<LightCommand> commands =
        controller_.settleAt(timeMs);
    if (!fixtureRuntimeInitialized_ || !commands.empty()) updateFixtureRuntime();
    return commands;
}

void SpatialEngine::setObstacleActive(const std::string& id, bool active) {
    auto found = world_.obstacles.find(id);
    if (found == world_.obstacles.end()) {
        throw std::out_of_range("Unknown obstacle: " + id);
    }
    found->second.active = active;
    const auto it = std::lower_bound(
        world_.compiledObstacles.begin(), world_.compiledObstacles.end(), id,
        [](const CompiledObstacle& entry, const std::string& targetId) {
            return entry.obstacle->id < targetId;
        });
    if (it != world_.compiledObstacles.end() && it->obstacle == &found->second) {
        it->active = active;
    }
}

void SpatialEngine::indexTokenTrack(const OccupancyToken& token) {
    if (!token.trackId.empty()) {
        tokensByTrack_[token.trackId].push_back(token.id);
    }
}

void SpatialEngine::unindexTokenTrack(const OccupancyToken& token) {
    if (token.trackId.empty()) return;
    const auto it = tokensByTrack_.find(token.trackId);
    if (it == tokensByTrack_.end()) return;
    auto& ids = it->second;
    const auto pos = std::find(ids.begin(), ids.end(), token.id);
    if (pos != ids.end()) {
        *pos = std::move(ids.back());
        ids.pop_back();
    }
    if (ids.empty()) tokensByTrack_.erase(it);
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
    updateFixtureRuntime(&runtime->second);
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
    updateFixtureRuntime(&runtime->second);
}

void SpatialEngine::clearOccupancy(const std::string& sectionId) {
    if (!world_.sections.contains(sectionId)) {
        throw std::out_of_range("Unknown section: " + sectionId);
    }
    for (auto it = occupancyTokens_.begin(); it != occupancyTokens_.end();) {
        if (it->second.sectionId == sectionId) {
            unindexTokenTrack(it->second);
            it = occupancyTokens_.erase(it);
        } else {
            ++it;
        }
    }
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
            ? deadlineAfter(observedAtMs, section->second.outdoorExpiryMs)
            : 0;
        token.uncertain = false;
        indexTokenTrack(token);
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
    if (elapsedMs < 0 || nowMs < 0 || checkpoint.capturedAtMs < 0) {
        throw std::invalid_argument(
            "Occupancy restore times may not be negative");
    }
    occupancyTokens_.clear();
    tokensByTrack_.clear();
    uncertainSections_.clear();
    temporalTracks_.clear();
    for (OccupancyToken token : checkpoint.tokens) {
        const auto section = world_.sections.find(token.sectionId);
        if (section == world_.sections.end() || !section->second.confirmed
            || section->second.coverage != SectionCoverage::Blind
            || section->second.occupancyPolicy
                != OccupancyPolicy::InferFromPortals) {
            continue;
        }
        token.uncertain = true;
        // Checkpoints retain occupancy, not temporal association evidence.
        token.trackId.clear();
        token.enteredAtMs = rebaseTime(
            token.enteredAtMs, checkpoint.capturedAtMs, elapsedMs, nowMs);
        token.lastObservedAtMs = std::max<Millis>(0, rebaseTime(
            token.lastObservedAtMs, checkpoint.capturedAtMs, elapsedMs, nowMs));
        if (section->second.kind == SectionKind::OutdoorProperty) {
            if (token.expiresAtMs <= checkpoint.capturedAtMs) continue;
            const Millis lifetime = token.expiresAtMs - checkpoint.capturedAtMs;
            if (elapsedMs >= lifetime) continue;
            token.expiresAtMs = deadlineAfter(nowMs, lifetime - elapsedMs);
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

void SpatialEngine::indexObstacles() {
    struct Entry {
        const Obstacle* obstacle;
        std::size_t key;
    };
    std::vector<Entry> entries;
    entries.reserve(world_.obstacles.size());
    for (const auto& [id, obstacle] : world_.obstacles) {
        const Aabb& box = obstacle.bounds;
        if (id.empty() || id != obstacle.id || !finite(box.min) || !finite(box.max)
            || box.min.x > box.max.x || box.min.y > box.max.y || box.min.z > box.max.z
            || (obstacle.outline && obstacle.outline->vertices.size() < 3)) {
            throw std::invalid_argument("Invalid obstacle: " + id);
        }
        if (obstacle.material == Material::Mirror) mirrorObstacleIds_.push_back(id);
        entries.push_back({&obstacle, entries.size()});
    }
    if (entries.empty()) return;
    obstacleNodes_.reserve(2 * entries.size() - 1);
    const auto compile = [&](auto& self, std::span<Entry> range) -> void {
        const auto index = obstacleNodes_.size();
        if (range.size() == 1) {
            obstacleNodes_.push_back({
                detail::searchBounds(*range.front().obstacle), index + 1, range.front().key});
            return;
        }
        const Vec3 center = range.front().obstacle->bounds.center();
        Aabb centers{center, center};
        for (const auto& entry : range) {
            detail::include(centers, entry.obstacle->bounds.center());
        }
        const Vec3 size = centers.max - centers.min;
        const auto axis = size.x >= size.y && size.x >= size.z ? &Vec3::x
            : (size.y >= size.z ? &Vec3::y : &Vec3::z);
        const std::size_t middle = range.size() / 2;
        std::nth_element(
            range.begin(), range.begin() + static_cast<std::ptrdiff_t>(middle),
            range.end(), [axis](const Entry& a, const Entry& b) {
                const double left = a.obstacle->bounds.center().*axis;
                const double right = b.obstacle->bounds.center().*axis;
                return left == right ? a.key < b.key : left < right;
            });
        obstacleNodes_.emplace_back();
        self(self, range.first(middle));
        self(self, range.subspan(middle));
        const auto& left = obstacleNodes_[index + 1];
        const auto& right = obstacleNodes_[left.end];
        auto& node = obstacleNodes_[index];
        node.bounds = left.bounds;
        detail::include(node.bounds, right.bounds.min);
        detail::include(node.bounds, right.bounds.max);
        node.end = obstacleNodes_.size();
        node.firstKey = std::min(left.firstKey, right.firstKey);
    };
    compile(compile, entries);
}

template <typename Visitor>
void SpatialEngine::visitObstacles(
    const Vec3& start, const Vec3& end, double margin, Visitor visit,
    const RayResult* nearest) const {
    if (obstacleNodes_.empty()) return;
    const detail::SegmentSlabs slabs(start, end - start);
    // Once a nominal hit exists, only a nearer hit or an earlier tied object
    // ID can change the explanation. Retain the full error envelope until
    // then so a possible hit cannot become false clearance.
    const auto haveHit = [nearest] { return nearest && nearest->blocker; };
    const auto entry = [&](std::size_t index) {
        return slabs.entry(obstacleNodes_[index].bounds, haveHit() ? 0.0 : margin);
    };
    const double rootEntry = entry(0);
    if (rootEntry == detail::SegmentSlabs::miss) return;
    struct StackEntry {
        std::size_t index;
        double first;
    };
    // indexObstacles halves each range. At most one deferred sibling
    // per size_t bit, plus the current node, can be on the stack.
    std::array<StackEntry, std::numeric_limits<std::size_t>::digits + 1> stack;
    std::size_t size = 0;
    const auto push = [&](std::size_t index, double first) {
        if (first == detail::SegmentSlabs::miss) return;
        assert(size < stack.size());
        stack[size++] = {index, first};
    };
    push(0, rootEntry);
    while (size > 0) {
        const auto current = stack[--size];
        if (haveHit() && current.first > nearest->parameter) continue;
        const ObstacleNode& node = obstacleNodes_[current.index];
        if (node.end == current.index + 1) {
            const CompiledObstacle& compiled = world_.compiledObstacles[node.firstKey];
            if (!compiled.active) continue;
            if (!visit(*compiled.obstacle, node.firstKey)) return;
            continue;
        }
        std::size_t near = current.index + 1;
        std::size_t far = obstacleNodes_[near].end;
        double nearEntry = entry(near);
        double farEntry = entry(far);
        if (farEntry < nearEntry) {
            std::swap(near, far);
            std::swap(nearEntry, farEntry);
        }
        // Push far first so near is popped and visited first.
        push(far, farEntry);
        push(near, nearEntry);
    }
}

bool SpatialEngine::partitionBehind(
    const Obstacle& first, const Vec3& eye, double error,
    const Aabb& zone, bool legacy) const {
    // Furniture may be nearer than a wall which blocks the entire volume.
    // A candidate partition must at least intersect two opposite corner rays.
    const detail::SegmentSlabs lower(eye, zone.min - eye);
    const detail::SegmentSlabs upper(eye, zone.max - eye);
    for (std::size_t index = 0; index < obstacleNodes_.size();) {
        const auto& node = obstacleNodes_[index];
        if (lower.entry(node.bounds) == detail::SegmentSlabs::miss
            || upper.entry(node.bounds) == detail::SegmentSlabs::miss) {
            index = node.end;
            continue;
        }
        if (++index != node.end) continue;
        const CompiledObstacle& compiled = world_.compiledObstacles[node.firstKey];
        if (!compiled.active || compiled.obstacle == &first) continue;
        if ((!compiled.dynamic || corridors_.empty())
            && detail::coversZone(*compiled.obstacle, eye, error, zone, legacy)) return true;
    }
    return false;
}

bool SpatialEngine::isObservationValid(
    const Observation& observation,
    std::string& reason,
    std::array<VisibilityCorridor, 2>& corridors) const {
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
    const SightPolicy policy = observation.eye.policy;
    const bool knownEye = policy == SightPolicy::InView || policy == SightPolicy::Reachable;
    const bool needsGaze = policy == SightPolicy::InView || policy == SightPolicy::Legacy;
    if (!finite(observation.position) || !finite(observation.gaze)
        || !std::isfinite(lengthSquared(observation.gaze))
        || (needsGaze && lengthSquared(observation.gaze) <= 1e-12)) {
        reason = "non_finite_or_zero_vector";
        return false;
    }
    if (!std::isfinite(observation.confidence)
        || observation.confidence < 0.0 || observation.confidence > 1.0
        || (knownEye && observation.confidence == 0.0)) {
        reason = "invalid_confidence";
        return false;
    }
    if (knownEye) {
        const Vec3 delta = observation.eye.origin - observation.position;
        if (!finite(observation.eye.origin) || !std::isfinite(observation.eye.errorM)
            || observation.eye.errorM < 0.0 || observation.eye.errorM > 0.25
            || delta.y < 0.10 || delta.y > 2.5
            || delta.x * delta.x + delta.z * delta.z > 4.0) {
            reason = "invalid_eye_evidence";
            return false;
        }
    }

    const Vec3 cameraPosition = cameraIt->second.position;
    if (config_.minDepthM >= 0.0
        && lengthSquared(cameraPosition - observation.position)
            <= config_.minDepthM * config_.minDepthM) {
        reason = "invalid_depth";
        return false;
    }
    const auto containsEvidence = [&](const Aabb& bounds) {
        return bounds.contains(observation.position)
            && (!knownEye || bounds.contains(observation.eye.origin));
    };
    if (!containsEvidence(world_.bounds)) {
        reason = "outside_world";
        return false;
    }
    if (policy != SightPolicy::Legacy && definition != world_.cameraDefinitions.end()
        && validBounds(definition->second.frustumBounds)
        && !containsEvidence(definition->second.frustumBounds)) {
        reason = "outside_camera_frustum";
        return false;
    }

    // Check both landmarks before confidence election. Only an upper support
    // contact is legal. A mirror or a wall can never be a supporting floor.
    const auto validPath = [&](const Vec3& point, bool contact, std::size_t index) {
        const Obstacle* containing{};
        const Obstacle* blocker{};
        double nearest = 1.0;
        visitObstacles(cameraPosition, point, 1e-6, [&](const Obstacle& obstacle, std::size_t) {
            if (detail::containsPoint(obstacle, point)) {
                if (contact && detail::supportsContact(obstacle, point, cameraPosition)) {
                    return true;
                }
                if (!containing || obstacle.id < containing->id) containing = &obstacle;
                return true;
            }
            const auto hit = detail::obstacleHit(obstacle, cameraPosition, point);
            if (!hit || *hit <= 1e-6 || *hit >= 1.0 - 1e-6) return true;
            if (obstacle.dynamic && obstacle.material == Material::Solid) {
                corridors[index] = {cameraPosition, point, config_.carveRadiusM};
                return true;
            }
            if (*hit < nearest || (*hit == nearest && blocker && obstacle.id < blocker->id)) {
                blocker = &obstacle;
                nearest = *hit;
            }
            return true;
        });
        if (containing) {
            reason = containing->material == Material::Mirror
                ? "reflection_inside_mirror" : "inside_solid";
            return false;
        }
        if (blocker) {
            reason = blocker->material == Material::Mirror
                ? "camera_ray_hits_mirror" : "camera_ray_occluded";
            return false;
        }
        return true;
    };
    return validPath(observation.position, true, 0)
        && (!knownEye || validPath(observation.eye.origin, false, 1));
}

std::vector<Track> SpatialEngine::fuse(
    const std::vector<Observation>& observations,
    std::vector<RejectedObservation>* rejected) {
    struct Candidate {
        const Observation* observation{};
        std::array<VisibilityCorridor, 2> corridors{};
    };
    std::vector<Candidate> candidates;
    candidates.reserve(observations.size());
    for (const Observation& observation : observations) {
        std::string reason;
        std::array<VisibilityCorridor, 2> corridors{};
        if (!isObservationValid(observation, reason, corridors)) {
            if (rejected) {
                rejected->push_back({observation.cameraId, observation.actorHint, std::move(reason)});
            }
            continue;
        }
        candidates.push_back({&observation, corridors});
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

    struct Election {
        const Candidate* body{};
        const Candidate* eye{};
        Aabb commonEyeRegion{};
        bool conflict{};
    };
    std::vector<Election> groups(candidates.size());
    for (std::size_t index = 0; index < candidates.size(); ++index) {
        auto& group = groups[root(index)];
        const auto& candidate = candidates[index];
        const auto& observation = *candidate.observation;
        if (!group.body || observation.confidence > group.body->observation->confidence) {
            group.body = &candidate;
        }
        const EyeEvidence& eye = observation.eye;
        if (eye.policy == SightPolicy::Unknown || eye.policy == SightPolicy::Legacy
            || group.conflict) continue;
        const Aabb estimate = detail::expanded({eye.origin, eye.origin}, eye.errorM);
        if (!group.eye) {
            group.eye = &candidate;
            group.commonEyeRegion = estimate;
            continue;
        }
        // A new estimate must agree with the entire group. Testing only
        // against the current winner can hide two disjoint measurements.
        Aabb& shared = group.commonEyeRegion;
        for (const auto axis : {&Vec3::x, &Vec3::y, &Vec3::z}) {
            shared.min.*axis = std::max(shared.min.*axis, estimate.min.*axis);
            shared.max.*axis = std::min(shared.max.*axis, estimate.max.*axis);
        }
        const Observation& previous = *group.eye->observation;
        if (!shared.contains(shared.min) || eye.policy != previous.eye.policy
            || (eye.policy == SightPolicy::InView
                && dot(observation.gaze, previous.gaze) <= 0.0)) {
            group.conflict = true;
        } else if (eye.errorM < previous.eye.errorM
            || (eye.errorM == previous.eye.errorM
                && observation.confidence > previous.confidence)) {
            group.eye = &candidate;
        }
    }

    std::vector<Track> tracks;
    tracks.reserve(candidates.size());
    corridors_.reserve(candidates.size());
    for (const auto& group : groups) {
        if (!group.body) continue;
        const Candidate& winner = *group.body;
        const Observation& observation = *winner.observation;
        const bool legacy = observation.eye.policy == SightPolicy::Legacy;
        const Candidate* eye = !legacy && !group.conflict ? group.eye : nullptr;
        tracks.push_back({
            {},
            observation.cameraId,
            observation.actorHint,
            observation.position,
            normalized(eye ? eye->observation->gaze : observation.gaze),
            observation.confidence,
            observation.posture,
            eye ? eye->observation->eye
                : EyeEvidence{legacy ? SightPolicy::Legacy : SightPolicy::Unknown},
            eye ? eye->observation->cameraId : observation.cameraId,
        });
        const auto addCorridor = [&](const VisibilityCorridor& corridor) {
            if (lengthSquared(corridor.start - corridor.end) > 1e-18) {
                corridors_.push_back(corridor);
            }
        };
        addCorridor(winner.corridors[0]);
        if (eye) addCorridor(eye->corridors[1]);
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
    for (const auto& [trackId, previous] : temporalTracks_) {
        const Millis elapsed = timeMs - previous.lastSeenAtMs;
        if (elapsed < 0 || elapsed > config_.temporalAssociationGapMs) continue;
        const Vec3 predicted = previous.position
            + previous.velocity * static_cast<double>(elapsed);
        for (std::size_t index = 0; index < tracks.size(); ++index) {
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
        if (const auto tracked = tokensByTrack_.find(track.id);
            tracked != tokensByTrack_.end()) {
            for (const std::string& tokenId : tracked->second) {
                auto tokenIt = occupancyTokens_.find(tokenId);
                if (tokenIt != occupancyTokens_.end()
                    && tokenIt->second.sectionId == currentSection) {
                    tokenIt->second.lastObservedAtMs = timeMs;
                    tokenIt->second.uncertain = false;
                }
            }
        }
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
        unindexTokenTrack(sourceToken->second);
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
        ? deadlineAfter(timeMs, destination->second.outdoorExpiryMs)
        : 0;
    indexTokenTrack(token);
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
            && token->second.expiresAtMs <= timeMs;
        if (missingSection || outdoorExpired) {
            unindexTokenTrack(token->second);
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
        const bool coverageUncertain = uncertainSections_.contains(id);
        result.emplace_hint(result.end(), id, SectionOccupancy{
            .sectionId = id,
            .uncertain = coverageUncertain,
            .coverageUncertain = coverageUncertain,
        });
    }
    for (const auto& [tokenId, token] : occupancyTokens_) {
        static_cast<void>(tokenId);
        auto found = result.find(token.sectionId);
        if (found == result.end()) continue;
        ++found->second.count;
        found->second.expiresAtMs =
            std::max(found->second.expiresAtMs, token.expiresAtMs);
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

bool SpatialEngine::insideCorridor(
    const Obstacle& obstacle, const Vec3& start, const Vec3& end,
    double hit, double errorM, bool legacy) const {
    if (corridors_.empty() || !obstacle.dynamic || obstacle.material != Material::Solid) return false;
    // A ray may enter a cupboard inside the observed corridor and
    // exit outside it. The corridor is convex, so enclosing the eye
    // envelope at both ends certifies the entire crossing. Preserve
    // the legacy simulator's single contact test for old recordings.
    const auto span = legacy
        ? std::optional{detail::RayInterval{hit, hit}}
        : detail::boxHitInterval(start, end, errorM, obstacle.bounds);
    if (!span) return false;
    return std::any_of(corridors_.begin(), corridors_.end(), [&](const VisibilityCorridor& corridor) {
        const auto inside = [&](double t) {
            const double radius = corridor.radius - std::sqrt(3.0) * errorM * (1 - t);
            return radius >= 0.0 && pointSegmentDistanceSquared(
                start + (end - start) * t,
                corridor.start, corridor.end) <= radius * radius;
        };
        return inside(span->first) && (legacy || inside(span->last));
    });
}

SpatialEngine::RayResult SpatialEngine::traceSight(
    const Vec3& start, const Vec3& end, double errorM, bool legacy) const {
    RayResult result;
    visitObstacles(start, end, errorM, [&](const Obstacle& obstacle, std::size_t key) {
        const auto hit = detail::obstacleHit(obstacle, start, end, result.parameter);
        if (!hit) {
            // Any blocker settles the ray, so uncertainty matters only without one.
            if (!result.blocker && !result.uncertain) {
                result.uncertain = detail::possibleHit(obstacle, start, end, errorM);
            }
            return true;
        }
        if (legacy && (*hit <= 1e-6 || *hit >= 1.0 - 1e-6)) return true;
        if (*hit > result.parameter || (*hit == result.parameter && result.blocker
                                         && key >= result.blockerKey)
            || insideCorridor(obstacle, start, end, *hit, errorM, legacy)) return true;
        result.blocker = &obstacle;
        result.blockerKey = key;
        result.parameter = *hit;
        return true;
    }, &result);
    return result;
}

SpatialEngine::RayResult SpatialEngine::traceSightCandidates(
    const Vec3& start, const Vec3& end, double errorM, bool legacy,
    std::span<const std::size_t> candidates) const {
    RayResult result;
    const detail::SegmentSlabs slabs(start, end - start);
    for (const std::size_t key : candidates) {
        const CompiledObstacle& compiled = world_.compiledObstacles[key];
        const double first = slabs.entry(
            compiled.searchBounds, result.blocker ? 0.0 : errorM);
        if (first == detail::SegmentSlabs::miss
            || (result.blocker && first > result.parameter)) continue;
        const Obstacle& obstacle = *compiled.obstacle;
        const auto hit = detail::obstacleHit(obstacle, start, end, result.parameter);
        if (!hit) {
            if (!result.blocker && !result.uncertain) {
                result.uncertain = detail::possibleHit(obstacle, start, end, errorM);
            }
            continue;
        }
        if (legacy && (*hit <= 1e-6 || *hit >= 1.0 - 1e-6)) continue;
        if (*hit > result.parameter || (*hit == result.parameter && result.blocker
                                         && key >= result.blockerKey)
            || insideCorridor(obstacle, start, end, *hit, errorM, legacy)) continue;
        result.blocker = &obstacle;
        result.blockerKey = key;
        result.parameter = *hit;
    }
    return result;
}

bool SpatialEngine::obstructs(
    const Obstacle& obstacle, const Vec3& start, const Vec3& end,
    double errorM, bool legacy) const {
    const auto hit = detail::obstacleHit(obstacle, start, end);
    if (!hit) return detail::possibleHit(obstacle, start, end, errorM);
    if (legacy && (*hit <= 1e-6 || *hit >= 1.0 - 1e-6)) return false;
    return !insideCorridor(obstacle, start, end, *hit, errorM, legacy);
}

const Obstacle* SpatialEngine::findObstruction(
    const Vec3& start, const Vec3& end, double errorM, bool legacy,
    const Obstacle* ignored) const {
    const Obstacle* blocker{};
    visitObstacles(start, end, errorM, [&](const Obstacle& obstacle, std::size_t) {
        if (&obstacle != ignored && obstructs(obstacle, start, end, errorM, legacy)) {
            blocker = &obstacle;
            return false;
        }
        return true;
    });
    return blocker;
}

const Obstacle* SpatialEngine::findObstructionCandidates(
    const Vec3& start, const Vec3& end, double errorM, bool legacy,
    std::span<const std::size_t> candidates, const Obstacle* ignored) const {
    const detail::SegmentSlabs slabs(start, end - start);
    for (const std::size_t key : candidates) {
        const CompiledObstacle& compiled = world_.compiledObstacles[key];
        if (compiled.obstacle == ignored) continue;
        if (slabs.entry(compiled.searchBounds, errorM) == detail::SegmentSlabs::miss) continue;
        if (obstructs(*compiled.obstacle, start, end, errorM, legacy)) {
            return compiled.obstacle;
        }
    }
    return nullptr;
}

bool SpatialEngine::clearSight(
    const Vec3& start, const Vec3& end, double errorM, bool legacy,
    const Obstacle* ignored) const {
    return findObstruction(start, end, errorM, legacy, ignored) == nullptr;
}

bool SpatialEngine::zoneVisibleViaMirror(
    const Zone& zone, const Track& track, ZoneSight& sight) const {
    if (mirrorObstacleIds_.empty()) return false;
    const auto targets = zoneVisibilityTargets(zone.bounds, track.position);
    for (const std::string& id : mirrorObstacleIds_) {
        const Obstacle& obstacle = world_.obstacles.at(id);
        if (!obstacle.active) continue;
        const Vec3 normal = obstacle.outline
            ? obstacle.outline->normal : mirrorNormal(obstacle.bounds);
        const Vec3 planePoint = obstacle.outline
            ? obstacle.outline->vertices.front() : obstacle.bounds.center();
        for (const Vec3& zoneTarget : targets) {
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
            if (obstacle.outline ? !detail::containsPoint(obstacle, hitPoint)
                                 : !obstacle.bounds.contains(hitPoint, 0.02)) continue;
            if (clearSight(track.position, hitPoint, 0.0, true, &obstacle)
                && clearSight(hitPoint, zoneTarget, 0.0, true, &obstacle)) {
                sight.state = SightState::Clear;
                sight.target = zoneTarget;
                sight.reflection = hitPoint;
                sight.blockerId.clear();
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
        const ZoneSight sight = zoneSightFrom(zone, track, false);
        if (sight.state == SightState::Clear && sight.target) {
            result.emplace(id, *sight.target);
        }
    }
    return result;
}

ZoneSight SpatialEngine::zoneSightFrom(
    const Zone& zone, const Track& track, bool allowMirror) const {
    ZoneSight sight;
    sight.trackId = track.id;
    sight.cameraId = track.eyeCamera.empty() ? track.sourceCamera : track.eyeCamera;
    sight.policy = track.eye.policy;
    sight.state = SightState::Uncertain;
    if (sight.policy == SightPolicy::Unknown) return sight;
    const bool legacy = sight.policy == SightPolicy::Legacy;
    const Vec3 eye = legacy ? track.position : track.eye.origin;
    sight.origin = eye;
    const double error = legacy ? 0.0 : track.eye.errorM;
    sight.errorM = error;
    const bool directional = sight.policy == SightPolicy::InView;
    const auto posture = static_cast<std::size_t>(track.posture);
    const double cosine = gazeCosines_[posture];
    if (directional) {
        // Reject the entire volume only when its enclosing ball cannot
        // intersect the field, including the supplied eye-position error.
        const Vec3 center = zone.bounds.center() - eye;
        const double radius = distance(zone.bounds.center(), zone.bounds.max)
            + std::sqrt(3.0) * error;
        const double range = length(center);
        const double sine = std::sqrt(std::max(0.0, 1.0 - cosine * cosine));
        // cos(half field + angular radius), scaled by the center distance.
        const double tangent = std::sqrt(std::max(0.0, range * range - radius * radius));
        const bool outside = range > radius && cosine >= 0.0
            && dot(track.gaze, center) < cosine * tangent - sine * radius;
        if (range - radius > config_.maxViewDistanceM || outside) {
            sight.state = SightState::OutOfView;
            return sight;
        }
    }
    // Only the written prefixes of these per-ray buffers are read.
    std::array<const Obstacle*, 16> blockers;
    std::size_t blockerCount{};
    std::array<const Obstacle*, 16> clearCache;
    std::size_t clearCacheCount{};
    bool sampled{};
    // Pre-filter active obstacles overlapping the eye-to-zone envelope only
    // after the first probe fails to settle visibility. Keeps small local
    // obstacle sets in L1 across all remaining corner and opening probes.
    constexpr std::size_t kMaxCandidates = 48;
    std::array<std::size_t, kMaxCandidates> candidateKeys;
    std::size_t candidateCount{};
    bool candidatesBuilt{};
    bool useCandidates{};
    const auto ensureCandidates = [&]() {
        if (candidatesBuilt || obstacleNodes_.empty()) return;
        candidatesBuilt = true;
        Aabb queryBox = detail::expanded({eye, eye}, error);
        detail::include(queryBox, zone.bounds.min);
        detail::include(queryBox, zone.bounds.max);
        queryBox = detail::expanded(queryBox, 1e-4);
        const auto overlaps = [&](const Aabb& box) {
            return !(box.max.x < queryBox.min.x || box.min.x > queryBox.max.x
                  || box.max.y < queryBox.min.y || box.min.y > queryBox.max.y
                  || box.max.z < queryBox.min.z || box.min.z > queryBox.max.z);
        };
        for (std::size_t index = 0; index < obstacleNodes_.size();) {
            const auto& node = obstacleNodes_[index];
            if (!overlaps(node.bounds)) {
                index = node.end;
                continue;
            }
            if (++index != node.end) continue;
            if (!world_.compiledObstacles[node.firstKey].active) continue;
            if (candidateCount == kMaxCandidates) {
                candidateCount = 0;
                return;
            }
            candidateKeys[candidateCount++] = node.firstKey;
        }
        useCandidates = true;
    };
    const auto cacheBlocker = [&](const Obstacle* blocker) {
        for (std::size_t i = 0; i < clearCacheCount; ++i) {
            if (clearCache[i] == blocker) {
                std::swap(clearCache[0], clearCache[i]);
                return;
            }
        }
        if (clearCacheCount < clearCache.size()) {
            clearCache[clearCacheCount++] = blocker;
            std::swap(clearCache[0], clearCache[clearCacheCount - 1]);
        } else {
            clearCache[clearCache.size() - 1] = blocker;
            std::swap(clearCache[0], clearCache[clearCache.size() - 1]);
        }
    };
    const auto inField = [&](const Vec3& target) {
        if (legacy) return withinGaze(track, target);
        if (!directional) return true;
        const Vec3 ray = target - eye;
        const double range = length(ray);
        const double margin = std::sqrt(3.0) * error;
        return !(range + margin > config_.maxViewDistanceM
            || dot(track.gaze, ray) - margin
                < cosine * (range + (cosine >= 0.0 ? margin : -margin)));
    };
    const auto clearAt = [&](const Vec3& target) {
        sight.target = target;
        sight.blockerId.clear();
        sight.state = SightState::Clear;
        return true;
    };
    // The first blocker already names the obstruction and decides whether any
    // single object hides the zone. Later rays can only find a clear view, so
    // try cached blockers first (move-to-front) and cache any newly discovered
    // obstruction without disturbing the discovery order passed to probeOpenings.
    const auto probeClear = [&](const Vec3& target) {
        if (!inField(target)) return false;
        for (std::size_t i = 0; i < clearCacheCount; ++i) {
            if (obstructs(*clearCache[i], eye, target, error, legacy)) {
                std::swap(clearCache[0], clearCache[i]);
                return false;
            }
        }
        const Obstacle* blocker = useCandidates
            ? findObstructionCandidates(
                eye, target, error, legacy,
                std::span(candidateKeys).first(candidateCount))
            : findObstruction(eye, target, error, legacy);
        if (blocker) {
            cacheBlocker(blocker);
            return false;
        }
        return clearAt(target);
    };
    const auto probe = [&](const Vec3& target) {
        // Point observations have no opening search to collect blockers for,
        // and once the blocker set is full we only need clear-or-blocked.
        if ((legacy && blockerCount > 0) || blockerCount == blockers.size()) {
            return probeClear(target);
        }
        if (!inField(target)) return false;
        sampled = true;
        const RayResult ray = useCandidates
            ? traceSightCandidates(
                eye, target, error, legacy,
                std::span(candidateKeys).first(candidateCount))
            : traceSight(eye, target, error, legacy);
        if (!ray.blocker) return !ray.uncertain && clearAt(target);
        const Obstacle& blocker = *ray.blocker;
        if (!sight.target) {
            sight.target = target;
            sight.blockerId = blocker.id;
        }
        cacheBlocker(&blocker);
        const auto seen = std::span(blockers).first(blockerCount);
        if (std::find(seen.begin(), seen.end(), &blocker) != seen.end()) {
            return false;
        }
        blockers[blockerCount++] = &blocker;
        // With the first blocker, partitionBehind tests every other obstacle
        // that could cover the zone. An object that blocks all corner eyes also
        // blocks the center eye used by its search, so later blockers cannot
        // cover the zone.
        if (blockerCount > 1) return false;
        if (((!blocker.dynamic || corridors_.empty())
             && detail::coversZone(blocker, eye, error, zone.bounds, legacy))
            || partitionBehind(blocker, eye, error, zone.bounds, legacy)) {
            sight.state = SightState::Blocked;
            sight.target = target;
            sight.blockerId = blocker.id;
            return true;
        }
        return false;
    };

    if (directional && config_.maxViewDistanceM > 0.0) {
        const Vec3 ray = track.gaze * config_.maxViewDistanceM;
        if (const auto hit = segmentAabbHit(eye, eye + ray, zone.bounds)) {
            if (probe(zone.bounds.closestPoint(eye + ray * *hit))) return sight;
        }
    }
    // Most clear rays end at the nearest point. Build and de-duplicate the
    // remaining samples and narrow the obstacle set only when the first probe
    // was inconclusive.
    if (!probe(zone.bounds.closestPoint(eye))) {
        ensureCandidates();
        const auto targets = zoneVisibilityTargets(zone.bounds, eye);
        for (std::size_t i = 1; i < targets.count; ++i) {
            if (probe(targets.values[i])) break;
        }
    }
    if (sight.state == SightState::Clear) return sight;
    if (legacy) {
        if (allowMirror && zoneVisibleViaMirror(zone, track, sight)) return sight;
        if (!sampled) sight.state = SightState::OutOfView;
    } else if (sight.state == SightState::Uncertain && blockerCount > 0) {
        ensureCandidates();
        // Probing reorders clearCache, while the opening grid keeps the exact
        // order in which blockers were discovered.
        probeOpenings(eye, zone.bounds, std::span(blockers).first(blockerCount), probeClear);
    }
    return sight;
}

void SpatialEngine::updateFixtureRuntime(FixtureRuntimeState* changed) {
    // The first accepted update also initializes forced modes on siblings.
    // Only a controller step can change demand for more than one lamp after that.
    if (changed && fixtureRuntimeInitialized_) {
        applyFixtureDemand(world_.fixtures.at(changed->fixtureId), *changed);
        return;
    }
    for (const auto& [id, fixture] : world_.fixtures) {
        applyFixtureDemand(fixture, fixtureStates_.at(id));
    }
    fixtureRuntimeInitialized_ = true;
}

void SpatialEngine::applyFixtureDemand(
    const LightFixture& fixture, FixtureRuntimeState& runtime) const {
    if (!fixture.managed) {
        runtime.desiredOn = false;
        runtime.lastReason = ActivationReason::None;
        return;
    }
    if (runtime.automationMode == AutomationMode::ForcedOn) {
        runtime.desiredOn = true;
        runtime.lastReason = ActivationReason::ManualOverride;
        return;
    }
    if (runtime.automationMode == AutomationMode::ForcedOff) {
        runtime.desiredOn = false;
        runtime.lastReason = ActivationReason::ManualOverride;
        return;
    }
    if (runtime.automationMode
        == AutomationMode::ExternalOverride) {
        runtime.desiredOn =
            runtime.reported == ReportedLightState::On;
        runtime.lastReason = ActivationReason::ManualOverride;
        return;
    }

    bool desired{};
    ActivationReason selectedReason{ActivationReason::None};
    for (const std::string& zoneId : fixtureZoneIds_.at(fixture.id)) {
        const LightState state = controller_.state(zoneId);
        if (state != LightState::On
            && state != LightState::PendingOff) {
            continue;
        }
        const auto reason = controller_.activationReason(zoneId);
        if (reason == ActivationReason::BlindOccupancy) {
            const Zone& zone = world_.zones.at(zoneId);
            const auto section = world_.sections.find(zone.sectionId);
            const bool outdoorSection = section != world_.sections.end()
                && section->second.kind == SectionKind::OutdoorProperty;
            if ((fixture.location == FixtureLocation::Outdoor
                 && !fixture.inferredOccupancyEligible)
                || (outdoorSection
                    && fixture.location != FixtureLocation::Outdoor)) {
                continue;
            }
        }
        desired = true;
        if (selectedReason == ActivationReason::None
            || reason == ActivationReason::DirectVisibility) {
            selectedReason = reason;
        }
        if (selectedReason == ActivationReason::DirectVisibility) break;
    }
    runtime.desiredOn = desired;
    runtime.lastReason = desired
        ? selectedReason : ActivationReason::None;
}

std::map<std::string, SectionOccupancy> SpatialEngine::evaluate(
    Millis timeMs, std::vector<LightCommand> elapsed, FrameResult* result) {
    ageOccupancy(timeMs);
    visibleZones_.clear();
    occupiedZones_.clear();
    auto occupancy = sectionOccupancy();
    bool reasonChanged = false;
    // Both maps are built from the same immutable zone keys in map order.
    auto viewIt = zoneViews_.begin();
    auto stateIt = controller_.state_.begin();
    for (const auto& [id, zone] : world_.zones) {
        assert(viewIt != zoneViews_.end() && viewIt->first == id);
        assert(stateIt != controller_.state_.end() && stateIt->first == id);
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
            occupied = outdoorEligibleZoneIds_.contains(id);
        }
        if (occupied) occupiedZones_.insert(occupiedZones_.end(), id);

        auto& view = (viewIt++)->second;
        ZoneSight& sight = view.sight;
        sight = {};
        if (coverage_ == FrameCoverage::Incomplete) sight.state = SightState::Uncertain;
        double longestMultiplier = 1.0;
        for (const Track& track : tracks_) {
            const double multiplier = offDelayMultiplier(zone.category, track.posture);
            // Preserve the first clear ray for display. Only trace another
            // person if their posture could extend this particular zone.
            if (sight.state == SightState::Clear) {
                if (multiplier > longestMultiplier
                    && zoneSightFrom(zone, track, true).state == SightState::Clear) {
                    longestMultiplier = multiplier;
                }
                continue;
            }
            ZoneSight candidate = zoneSightFrom(zone, track, true);
            if (candidate.state == SightState::Clear) longestMultiplier = multiplier;
            // A single clear witness wins. Otherwise loss/ambiguity outweighs
            // a single person's blockage, which outweighs looking elsewhere.
            if (candidate.state == SightState::Clear
                || candidate.state == SightState::Uncertain
                || sight.state == SightState::Empty
                || (candidate.state == SightState::Blocked
                    && sight.state == SightState::OutOfView)) {
                sight = std::move(candidate);
            }
        }
        std::optional<ActivationReason> demand;
        if (sight.state == SightState::Clear) {
            visibleZones_.insert(visibleZones_.end(), id);
            demand = ActivationReason::DirectVisibility;
            view.lastOffMultiplier = longestMultiplier;
        } else if (occupied) {
            demand = ActivationReason::BlindOccupancy;
        }
        std::optional<Millis> hold;
        if (sight.state == SightState::Uncertain && sight.policy != SightPolicy::Legacy) {
            hold = config_.uncertainSightHoldMs;
        }
        auto& state = (stateIt++)->second;
        const auto previousReason = state.reason;
        controller_.observeZone(state, timeMs, demand, view.lastOffMultiplier, hold);
        reasonChanged |= state.reason != previousReason;
    }

    // An off deadline at this timestamp is settled only after all observations.
    // Pending-off remains active. Only commands and changes of reason can
    // change fixture demand between reports or manual mode updates.
    auto settled = controller_.settleAt(timeMs);
    if (!fixtureRuntimeInitialized_ || reasonChanged || !elapsed.empty() || !settled.empty()) {
        updateFixtureRuntime();
    }
    if (result) {
        result->commands = std::move(elapsed);
        result->commands.insert(result->commands.end(), settled.begin(), settled.end());
        snapshotFrame(timeMs, *result);
    }
    return occupancy;
}

void SpatialEngine::snapshotFrame(Millis timeMs, FrameResult& result) const {
    result.atMs = timeMs;
    result.tracks = tracks_;
    result.visibleZones.assign(visibleZones_.begin(), visibleZones_.end());
    result.occupiedZones.assign(occupiedZones_.begin(), occupiedZones_.end());
    result.activationReasons = controller_.activationReasons();
    result.fixtureStates = fixtureStates_;
}

FrameResult SpatialEngine::processFrame(
    Millis timeMs, const std::vector<Observation>& observations,
    FrameCoverage coverage) {
    FrameResult result;
    result.sectionOccupancy = applyFrame(timeMs, observations, coverage, &result);
    return result;
}

std::map<std::string, SectionOccupancy> SpatialEngine::processFrameInPlace(
    Millis timeMs, const std::vector<Observation>& observations,
    FrameCoverage coverage) {
    return applyFrame(timeMs, observations, coverage, nullptr);
}

std::map<std::string, SectionOccupancy> SpatialEngine::applyFrame(
    Millis timeMs, const std::vector<Observation>& observations,
    FrameCoverage coverage, FrameResult* result) {
    if (timeMs < 0) throw std::invalid_argument("Time must be non-negative");
    if (lastFrameTimeMs_ && timeMs < *lastFrameTimeMs_) {
        if (result) {
            snapshotFrame(timeMs, *result);
            for (const Observation& observation : observations) {
                result->rejected.push_back({
                    observation.cameraId, observation.actorHint, "late_frame",
                });
            }
        }
        return sectionOccupancy();
    }
    lastFrameTimeMs_ = timeMs;
    std::vector<LightCommand> elapsedCommands =
        controller_.advanceBefore(timeMs);
    corridors_.clear();
    tracks_ = fuse(observations, result ? &result->rejected : nullptr);
    coverage_ = coverage;
    if (tracks_.empty() && std::any_of(
            observations.begin(), observations.end(), [](const Observation& observation) {
                return observation.eye.policy != SightPolicy::Legacy;
            })) {
        coverage_ = FrameCoverage::Incomplete;
    }
    const std::vector<TrackTransition> transitions =
        associateTemporally(timeMs, tracks_);
    for (const TrackTransition& transition : transitions) {
        if (const Portal* portal = crossedPortal(transition)) {
            applyPortalTransition(timeMs, transition, *portal);
        }
    }
    return evaluate(timeMs, std::move(elapsedCommands), result);
}

FrameResult SpatialEngine::reevaluate(Millis timeMs) {
    if (timeMs < 0) throw std::invalid_argument("Time must be non-negative");
    if (lastFrameTimeMs_ && timeMs < *lastFrameTimeMs_) {
        throw std::invalid_argument(
            "Cannot reevaluate occupancy before the latest frame");
    }
    lastFrameTimeMs_ = timeMs;
    std::vector<LightCommand> elapsedCommands =
        controller_.advanceBefore(timeMs);
    corridors_.clear();
    FrameResult result;
    result.sectionOccupancy = evaluate(timeMs, std::move(elapsedCommands), &result);
    return result;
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
