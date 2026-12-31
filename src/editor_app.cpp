#include "detail/filesystem_path.hpp"
#include "detail/box_topology.hpp"
#include "detail/person_playback.hpp"
#include "lumen/editor_app.hpp"

#include <algorithm>
#include <bit>
#include <cctype>
#include <cmath>
#include <iomanip>
#include <limits>
#include <map>
#include <numbers>
#include <numeric>
#include <sstream>
#include <stdexcept>
#include <string_view>
#include <type_traits>
#include <utility>

namespace lumen {

namespace {

constexpr EditorRgba kStructure{91, 132, 163, 255};
constexpr EditorRgba kFurniture{90, 155, 151, 255};
constexpr EditorRgba kDoor{189, 143, 96, 255};
constexpr EditorRgba kWindow{99, 216, 255, 190};
constexpr EditorRgba kMirror{144, 180, 214, 210};
constexpr EditorRgba kCamera{138, 191, 255, 255};
constexpr EditorRgba kPerson{125, 255, 210, 255};
constexpr EditorRgba kZoneOff{105, 160, 193, 28};
constexpr EditorRgba kZoneOn{255, 177, 60, 58};
constexpr EditorRgba kZoneOnEdge{255, 194, 100, 255};
constexpr EditorRgba kZonePending{245, 155, 61, 42};
constexpr EditorRgba kSelected{255, 174, 94, 255};
constexpr EditorRgba kSelectedFace{224, 124, 48, 255};
constexpr EditorRgba kEdge{43, 45, 49, 255};
constexpr EditorRgba kGrid{39, 42, 48, 255};
constexpr EditorRgba kAxisX{244, 104, 116, 255};
constexpr EditorRgba kAxisY{103, 232, 174, 255};
constexpr EditorRgba kAxisZ{90, 150, 255, 255};
constexpr EditorRgba kPathFast{82, 184, 218, 220};
constexpr EditorRgba kPathSlow{255, 174, 94, 255};
constexpr EditorRgba kPathKeyframe{238, 244, 250, 255};
constexpr EditorRgba kLiveTrack{103, 232, 174, 255};
constexpr EditorRgba kLiveCameraOnline{99, 216, 255, 255};
constexpr EditorRgba kLiveCameraDegraded{255, 174, 94, 255};
constexpr EditorRgba kLiveCameraOffline{244, 104, 116, 220};
constexpr EditorRgba kBlindSection{187, 125, 255, 210};
constexpr EditorRgba kCoveredSection{82, 184, 218, 175};
constexpr EditorRgba kUnconfirmedSection{155, 165, 178, 145};

EditorSceneVertex sceneVertex(
    const Vec3& world,
    const Vec3& cameraOrigin,
    EditorRgba color);

Vec3 crossProduct(const Vec3& left, const Vec3& right) {
    return {
        left.y * right.z - left.z * right.y,
        left.z * right.x - left.x * right.z,
        left.x * right.y - left.y * right.x,
    };
}

const Aabb* singleFloor(const SpatialWorld& world) {
    const Aabb* floor = nullptr;
    for (const auto& [id, entity] : world.entities) {
        if (!entity.active || entity.editorType != "floor") continue;
        if (floor) return nullptr;
        floor = &entity.closedBounds;
    }
    return floor;
}

bool isWall(const SpatialEntity& entity) {
    return entity.editorType == "wall" || entity.editorType.ends_with(" wall");
}

EditorRgba entityColor(const SpatialEntity& entity) {
    if (entity.editorType == "floor") return {111, 107, 101, 255};
    if (isWall(entity) || entity.editorType == "ceiling") {
        return {220, 210, 195, 255};
    }
    switch (entity.kind) {
    case EntityKind::HingedDoor:
    case EntityKind::SlidingPanel:
        return kDoor;
    case EntityKind::Window:
        return kWindow;
    case EntityKind::Camera:
        return kCamera;
    case EntityKind::LightZone:
        return kZoneOff;
    case EntityKind::Mirror:
        return kMirror;
    case EntityKind::Person:
        return kPerson;
    case EntityKind::Furniture:
    case EntityKind::Articulated:
        return kFurniture;
    }
    return kFurniture;
}

EditorRgba semanticColor(SemanticClass semantic) {
    switch (semantic) {
    case SemanticClass::Door: return kDoor;
    case SemanticClass::Window: return kWindow;
    case SemanticClass::Fixture: return kCamera;
    case SemanticClass::Furniture: return kFurniture;
    case SemanticClass::Clutter: return {129, 111, 151, 255};
    case SemanticClass::Unknown: return {89, 105, 122, 255};
    case SemanticClass::Structure: return kStructure;
    }
    return kStructure;
}

EditorRgba shade(EditorRgba color, double amount) {
    const auto channel = [amount](std::uint8_t value) {
        return static_cast<std::uint8_t>(std::clamp(
            std::lround(static_cast<double>(value) * amount),
            0L, 255L));
    };
    return {
        channel(color.r), channel(color.g), channel(color.b), color.a,
    };
}

EditorRgba mixColor(
    EditorRgba first,
    EditorRgba second,
    double amount) {
    amount = std::clamp(amount, 0.0, 1.0);
    const auto channel = [amount](
        std::uint8_t start,
        std::uint8_t end) {
        return static_cast<std::uint8_t>(std::lround(
            static_cast<double>(start)
            + (static_cast<double>(end)
               - static_cast<double>(start)) * amount));
    };
    return {
        channel(first.r, second.r),
        channel(first.g, second.g),
        channel(first.b, second.b),
        channel(first.a, second.a),
    };
}

EditorRgba lightZoneColor(LightState state) {
    switch (state) {
    case LightState::On:
    case LightState::PendingOff:
        return kZoneOn;
    case LightState::PendingOn:
        return kZonePending;
    case LightState::Off:
        return kZoneOff;
    }
    return kZoneOff;
}

// A report may use either the authored camera ID or its source binding.
// A present null entry means the match is not one-to-one in this snapshot.
std::map<std::string_view, const EditorLiveCameraState*> cameraReports(
    const SpatialWorld& world, const EditorLiveRuntimeSnapshot& runtime) {
    std::map<std::string_view, std::vector<std::string_view>> aliases;
    for (const auto& [id, camera] : world.cameraDefinitions) {
        aliases[id].push_back(id);
        if (!camera.sourceBindingId.empty() && camera.sourceBindingId != id) {
            aliases[camera.sourceBindingId].push_back(id);
        }
    }
    std::map<std::string_view, const EditorLiveCameraState*> matches;
    for (const auto& report : runtime.cameras) {
        const auto found = aliases.find(report.id);
        if (found == aliases.end()) continue;
        for (const auto id : found->second) {
            auto [entry, unique] = matches.emplace(id, &report);
            if (!unique || found->second.size() != 1) entry->second = nullptr;
        }
    }
    return matches;
}

std::string cameraHealthLabel(EditorCameraHealth health) {
    switch (health) {
    case EditorCameraHealth::Unknown: return "UNKNOWN";
    case EditorCameraHealth::Discovering: return "DISCOVERING";
    case EditorCameraHealth::Connecting: return "CONNECTING";
    case EditorCameraHealth::Online: return "ONLINE";
    case EditorCameraHealth::Degraded: return "DEGRADED";
    case EditorCameraHealth::Offline: return "OFFLINE";
    case EditorCameraHealth::AuthenticationError: return "AUTH ERROR";
    }
    return "UNKNOWN";
}

EditorRgba cameraHealthColor(EditorCameraHealth health) {
    switch (health) {
    case EditorCameraHealth::Unknown:
        return kCamera;
    case EditorCameraHealth::Online:
        return kLiveCameraOnline;
    case EditorCameraHealth::Discovering:
    case EditorCameraHealth::Connecting:
    case EditorCameraHealth::Degraded:
        return kLiveCameraDegraded;
    case EditorCameraHealth::Offline:
    case EditorCameraHealth::AuthenticationError:
        return kLiveCameraOffline;
    }
    return kCamera;
}

std::string activationReasonsLabel(
    const std::vector<ActivationReason>& reasons) {
    if (reasons.empty()) return "none";
    std::ostringstream result;
    for (std::size_t index = 0; index < reasons.size(); ++index) {
        if (index != 0) result << " + ";
        result << toString(reasons[index]);
    }
    return result.str();
}

bool lightOutputActive(LightState state) {
    return state == LightState::On
        || state == LightState::PendingOff;
}

std::string lightZoneStateLabel(LightState state) {
    switch (state) {
    case LightState::On: return "LIGHT ON";
    case LightState::PendingOn: return "LIGHT ARMING";
    case LightState::PendingOff: return "LIGHT ON - COOLDOWN";
    case LightState::Off: return "LIGHT OFF";
    }
    return "LIGHT OFF";
}

EditorRgba hiddenReferenceColor(EditorRgba color) {
    color.a = std::min<std::uint8_t>(color.a, 72);
    return color;
}

void appendSceneLine(
    EditorSceneFrame& frame,
    const Vec3& first,
    const Vec3& second,
    EditorRgba color) {
    frame.lines.push_back({{
        sceneVertex(first, frame.cameraOrigin, color),
        sceneVertex(second, frame.cameraOrigin, color),
    }});
}

void appendBoxOutline(
    EditorSceneFrame& frame,
    const Aabb& bounds,
    EditorRgba color) {
    const EditorMesh mesh = boxMesh(bounds);
    for (const auto& edge : mesh.edges) {
        appendSceneLine(
            frame,
            mesh.vertices[edge[0]],
            mesh.vertices[edge[1]],
            color);
    }
}

void appendSectionPrism(
    EditorSceneFrame& frame,
    const Section& section,
    EditorRgba color) {
    if (section.polygon.size() < 3) return;
    for (std::size_t index = 0; index < section.polygon.size(); ++index) {
        const Vec3& authoredFirst = section.polygon[index];
        const Vec3& authoredSecond =
            section.polygon[(index + 1) % section.polygon.size()];
        const Vec3 lowerFirst{
            authoredFirst.x, section.minY, authoredFirst.z,
        };
        const Vec3 lowerSecond{
            authoredSecond.x, section.minY, authoredSecond.z,
        };
        const Vec3 upperFirst{
            authoredFirst.x, section.maxY, authoredFirst.z,
        };
        const Vec3 upperSecond{
            authoredSecond.x, section.maxY, authoredSecond.z,
        };
        appendSceneLine(frame, lowerFirst, lowerSecond, color);
        appendSceneLine(frame, upperFirst, upperSecond, color);
        appendSceneLine(frame, lowerFirst, upperFirst, color);
    }
}

Vec3 polygonCenter(const Section& section) {
    Vec3 center;
    if (section.polygon.empty()) return center;
    for (const Vec3& point : section.polygon) center = center + point;
    center = center / static_cast<double>(section.polygon.size());
    center.y = section.maxY;
    return center;
}

void appendHorizontalDiamond(
    EditorSceneFrame& frame,
    const Vec3& center,
    double radius,
    EditorRgba color) {
    const std::array<Vec3, 4> points{{
        center + Vec3{radius, 0.0, 0.0},
        center + Vec3{0.0, 0.0, radius},
        center + Vec3{-radius, 0.0, 0.0},
        center + Vec3{0.0, 0.0, -radius},
    }};
    for (std::size_t index = 0; index < points.size(); ++index) {
        appendSceneLine(
            frame,
            points[index],
            points[(index + 1) % points.size()],
            color);
    }
}

std::optional<EditorPoint> projectOverlayPoint(
    const EditorSceneFrame& frame,
    const Vec3& world) {
    const EditorCameraBasis basis = cameraBasis(frame.camera);
    const Vec3 relative = world - frame.camera.position;
    const double depth = dot(relative, basis.forward);
    if (depth <= frame.camera.nearM || depth >= frame.camera.farM) {
        return std::nullopt;
    }
    const double width =
        static_cast<double>(std::max(1, frame.viewportWidth));
    const double height =
        static_cast<double>(std::max(1, frame.viewportHeight));
    const double horizontalTangent = std::tan(
        frame.camera.horizontalFovDegrees * std::numbers::pi / 360.0);
    const double verticalTangent = horizontalTangent * height / width;
    const double normalizedX =
        dot(relative, basis.right) / (depth * horizontalTangent);
    const double normalizedY =
        dot(relative, basis.up) / (depth * verticalTangent);
    if (std::abs(normalizedX) > 1.1 || std::abs(normalizedY) > 1.1) {
        return std::nullopt;
    }
    return EditorPoint{
        static_cast<float>((normalizedX + 1.0) * 0.5 * width),
        static_cast<float>((1.0 - normalizedY) * 0.5 * height),
    };
}

void appendPersonPathPlot(
    EditorSceneFrame& frame,
    const SpatialEntity& person,
    bool emphasized) {
    const EditorPathPlot plot = buildEditorPathPlot(person);
    if (plot.keyframes.size() < 2) return;
    EditorRgba routeColor = kPathFast;
    if (!emphasized) routeColor.a = 105;
    constexpr double pathLift = 0.035;
    for (std::size_t index = 1;
         index < plot.keyframes.size(); ++index) {
        Vec3 first = plot.keyframes[index - 1].position;
        Vec3 second = plot.keyframes[index].position;
        first.y += pathLift;
        second.y += pathLift;
        appendSceneLine(frame, first, second, routeColor);
    }
    for (const EditorPathPlotPoint& sample : plot.densitySamples) {
        Vec3 point = sample.position;
        point.y += pathLift + 0.004;
        EditorRgba color =
            mixColor(kPathFast, kPathSlow, sample.relativeDensity);
        if (!emphasized) {
            color.a = static_cast<std::uint8_t>(
                std::min<int>(color.a, 115));
        }
        const double radius =
            0.025 + sample.relativeDensity * 0.035;
        appendHorizontalDiamond(frame, point, radius, color);
    }
    for (std::size_t index = 0;
         index < plot.keyframes.size(); ++index) {
        Vec3 point = plot.keyframes[index].position;
        point.y += pathLift + 0.008;
        EditorRgba marker = kPathKeyframe;
        if (!emphasized) marker.a = 145;
        appendHorizontalDiamond(frame, point, 0.11, marker);
        appendSceneLine(
            frame,
            point,
            point + Vec3{0.0, 0.32, 0.0},
            marker);
        if (index < person.personPath->keyframes.size()) {
            const Vec3 gaze =
                person.personPath->keyframes[index].gazeDirection;
            appendSceneLine(
                frame,
                point + Vec3{0.0, 0.18, 0.0},
                point + Vec3{0.0, 0.18, 0.0} + gaze * 0.42,
                marker);
        }
        if (!emphasized) continue;
        const auto projected = projectOverlayPoint(
            frame, point + Vec3{0.0, 0.38, 0.0});
        if (!projected) continue;
        std::ostringstream label;
        label << "K" << (index + 1) << "  "
              << std::fixed << std::setprecision(2)
              << static_cast<double>(plot.keyframes[index].atNs) / 1.0e9
              << "s";
        frame.overlays.push_back({
            EditorOverlayKind::Text,
            *projected,
            {},
            0.0F,
            1.0F,
            marker,
            label.str(),
            person.id,
            index,
        });
    }
}

std::pair<double, double> cameraRayRange(
    const EditorCamera& camera,
    const Vec3& direction) {
    const double forward = dot(direction, cameraBasis(camera).forward);
    if (!std::isfinite(forward) || forward <= 0.0
        || !std::isfinite(direction.x) || !std::isfinite(direction.y)
        || !std::isfinite(direction.z)) {
        throw std::invalid_argument("Viewport direction must be finite and forward-facing");
    }
    return {camera.nearM / forward, camera.farM / forward};
}

Aabb surfaceBounds(const SurfacePrimitive& surface) {
    if (surface.vertices.empty()) return {};
    Vec3 minimum = surface.vertices.front();
    Vec3 maximum = minimum;
    for (const Vec3& vertex : surface.vertices) {
        minimum = {
            std::min(minimum.x, vertex.x),
            std::min(minimum.y, vertex.y),
            std::min(minimum.z, vertex.z),
        };
        maximum = {
            std::max(maximum.x, vertex.x),
            std::max(maximum.y, vertex.y),
            std::max(maximum.z, vertex.z),
        };
    }
    constexpr double thickness = 0.015;
    if (maximum.x - minimum.x < thickness) {
        minimum.x -= thickness;
        maximum.x += thickness;
    }
    if (maximum.y - minimum.y < thickness) {
        minimum.y -= thickness;
        maximum.y += thickness;
    }
    if (maximum.z - minimum.z < thickness) {
        minimum.z -= thickness;
        maximum.z += thickness;
    }
    return {minimum, maximum};
}

EditorSceneVertex sceneVertex(
    const Vec3& world,
    const Vec3& cameraOrigin,
    EditorRgba color) {
    const Vec3 relative = world - cameraOrigin;
    return {
        static_cast<float>(relative.x),
        static_cast<float>(relative.y),
        static_cast<float>(relative.z),
        color,
    };
}

bool samePoseVector(const Vec3& a, const Vec3& b) {
    // Keep even the sign of zero when reusing camera-relative coordinates.
    const auto bits = [](double value) { return std::bit_cast<std::uint64_t>(value); };
    return bits(a.x) == bits(b.x) && bits(a.y) == bits(b.y) && bits(a.z) == bits(b.z);
}

std::uint32_t packColor(EditorRgba value) {
    return static_cast<std::uint32_t>(value.r)
        | (static_cast<std::uint32_t>(value.g) << 8U)
        | (static_cast<std::uint32_t>(value.b) << 16U)
        | (static_cast<std::uint32_t>(value.a) << 24U);
}

struct VoxelStyle {
    std::array<EditorRgba, 6> faces;
    EditorRgba edge;
    std::array<std::uint32_t, 8> packed{};
};

const VoxelStyle& voxelStyle(SemanticClass semantic) {
    // Axis-aligned unit normals have the same directional shading at every
    // precision. Evaluate it once per semantic in detail::boxFaces order.
    static const auto palette = [] {
        constexpr std::array<double, 6> light{0.62, 0.62, 0.84, 0.84, 0.78, 0.62};
        std::array<VoxelStyle, static_cast<std::size_t>(SemanticClass::Clutter) + 1> values{};
        for (std::size_t i = 0; i < values.size(); ++i) {
            auto& style = values[i];
            const auto color = semanticColor(static_cast<SemanticClass>(i));
            for (std::size_t side = 0; side < light.size(); ++side) {
                style.faces[side] = shade(color, light[side]);
                style.packed[side] = packColor(style.faces[side]);
            }
            style.edge = kEdge;
            style.edge.a = color.a;
            style.packed[6] = packColor(style.edge);
        }
        return values;
    }();
    const auto index = static_cast<std::size_t>(semantic);
    return palette[index < palette.size() ? index : static_cast<std::size_t>(SemanticClass::Structure)];
}

void appendVoxel(
    EditorSceneFrame& frame,
    const Aabb& bounds,
    const VoxelStyle& style,
    const Vec3& voxelAnchor,
    EditorVoxelInstance* instance,
    bool emitOutlines = true) {
    if (instance) {
        instance->min = {
            static_cast<float>(bounds.min.x - voxelAnchor.x),
            static_cast<float>(bounds.min.y - voxelAnchor.y),
            static_cast<float>(bounds.min.z - voxelAnchor.z),
        };
        instance->size = static_cast<float>(bounds.max.x - bounds.min.x);
        instance->colors = style.packed;
        if (style.edge.a == 255) return;
    }
    // Subtract the camera origin before converting either endpoint to float.
    const auto lower = sceneVertex(bounds.min, frame.cameraOrigin, style.edge);
    const auto upper = sceneVertex(bounds.max, frame.cameraOrigin, style.edge);
    std::array<EditorSceneVertex, 8> vertices;
    for (std::size_t corner = 0; corner < vertices.size(); ++corner) {
        vertices[corner] = {
            (corner & 1) != 0 ? upper.x : lower.x,
            (corner & 2) != 0 ? upper.y : lower.y,
            (corner & 4) != 0 ? upper.z : lower.z,
            style.edge,
        };
    }
    for (std::size_t side = 0; side < detail::boxFaces.size(); ++side) {
        const auto& face = detail::boxFaces[side];
        const auto point = [&](std::size_t index) {
            auto vertex = vertices[face[index]];
            vertex.color = style.faces[side];
            return vertex;
        };
        frame.triangles.push_back({{point(0), point(1), point(2)}});
        frame.triangles.push_back({{point(0), point(2), point(3)}});
    }
    if (!instance && emitOutlines) {
        for (const auto& edge : detail::boxEdges) {
            frame.lines.push_back({{vertices[edge[0]], vertices[edge[1]]}});
        }
    }
}

void appendReferenceGrid(EditorSceneFrame& frame, bool cutaway) {
    // Sink the reference grid just below the floor, avoiding coplanar
    // flicker on both the software depth buffer and Vulkan.
    constexpr double gridY = -0.025;
    constexpr int gridRadius = 30;
    for (int offset = -gridRadius; offset <= gridRadius; ++offset) {
        const EditorRgba color = offset == 0
            ? EditorRgba{65, 71, 80, 255} : kGrid;
        frame.lines.push_back({{
            sceneVertex(
                {static_cast<double>(offset), gridY, -gridRadius},
                frame.cameraOrigin, color),
            sceneVertex(
                {static_cast<double>(offset), gridY, gridRadius},
                frame.cameraOrigin, color),
        }});
        frame.lines.push_back({{
            sceneVertex(
                {-gridRadius, gridY, static_cast<double>(offset)},
                frame.cameraOrigin, color),
            sceneVertex(
                {gridRadius, gridY, static_cast<double>(offset)},
                frame.cameraOrigin, color),
        }});
    }
    if (!cutaway) {
        frame.lines.push_back({{
            sceneVertex({0.0, 0.002, 0.0}, frame.cameraOrigin, kAxisX),
            sceneVertex({2.0, 0.002, 0.0}, frame.cameraOrigin, kAxisX),
        }});
        frame.lines.push_back({{
            sceneVertex({0.0, 0.002, 0.0}, frame.cameraOrigin, kAxisY),
            sceneVertex({0.0, 2.0, 0.0}, frame.cameraOrigin, kAxisY),
        }});
        frame.lines.push_back({{
            sceneVertex({0.0, 0.002, 0.0}, frame.cameraOrigin, kAxisZ),
            sceneVertex({0.0, 0.002, 2.0}, frame.cameraOrigin, kAxisZ),
        }});
    }
    frame.gridLineCount = frame.lines.size();
}

void appendGridAndVoxels(EditorSceneFrame& frame, const VoxelGrid& voxels,
                         bool instanceVoxels, bool cutaway,
                         bool reuseVoxelInstances, bool& hasTranslucentVoxels) {
    appendReferenceGrid(frame, cutaway);
    if (reuseVoxelInstances) {
        // Voxel instances remain valid across camera rotation and local
        // translation; only translucent voxel triangles (if any) need origin-relative updates.
        if (hasTranslucentVoxels) {
            for (const auto& [key, voxel] : voxels) {
                if (voxel.occupancy < 0.5F) continue;
                const auto& style = voxelStyle(voxel.semantic);
                if (style.edge.a == 255) continue;
                appendVoxel(frame, voxelBounds(key), style, frame.voxelAnchor, nullptr, false);
            }
        }
        frame.voxelLineCount = 0;
        return;
    }
    frame.voxelInstances.reset();
    hasTranslucentVoxels = false;
    if (voxels.empty()) {
        frame.voxelLineCount = 0;
        return;
    }
    if (instanceVoxels) {
        frame.voxelAnchor = frame.cameraOrigin;
        auto instances = std::make_shared<std::vector<EditorVoxelInstance>>();
        instances->reserve(voxels.size());
        bool anyOpaque = false;
        for (const auto& [key, voxel] : voxels) {
            if (voxel.occupancy < 0.5F) continue;
            const auto& style = voxelStyle(voxel.semantic);
            if (style.edge.a == 255) anyOpaque = true;
            else hasTranslucentVoxels = true;
            appendVoxel(frame, voxelBounds(key), style, frame.voxelAnchor, &instances->emplace_back());
        }
        if (anyOpaque) {
            frame.voxelLineCount = 0;
            frame.voxelInstances = std::move(instances);
            return;
        }
        // Only translucent voxels exist: fall back to ordinary triangles + outlines.
        frame.triangles.clear();
        frame.lines.resize(frame.gridLineCount);
    }
    for (const auto& [key, voxel] : voxels) {
        if (voxel.occupancy < 0.5F) continue;
        const auto& style = voxelStyle(voxel.semantic);
        if (style.edge.a < 255) hasTranslucentVoxels = true;
        appendVoxel(frame, voxelBounds(key), style, frame.cameraOrigin, nullptr);
    }
    frame.voxelLineCount = frame.lines.size() - frame.gridLineCount;
}

bool strictlyConvexFace(const std::vector<Vec3>& vertices, const std::vector<std::uint16_t>& face) {
    const Vec3 origin = vertices[face.front()];
    Vec3 normal{};
    for (std::size_t index = 1; index + 1 < face.size(); ++index) {
        normal = normal + crossProduct(vertices[face[index]] - origin,
                                       vertices[face[index + 1]] - origin);
    }
    const double squaredNormal = dot(normal, normal);
    if (!std::isfinite(squaredNormal) || squaredNormal == 0.0) return false;
    for (std::size_t index = 0; index < face.size(); ++index) {
        const Vec3& a = vertices[face[index]];
        const Vec3& b = vertices[face[(index + 1) % face.size()]];
        const Vec3& c = vertices[face[(index + 2) % face.size()]];
        if (dot(crossProduct(b - a, c - b), normal) <= squaredNormal * 1e-12) {
            return false;
        }
    }
    return true;
}

// Triangulate the simple authored boundary, including concave edited faces. Project
// along the dominant normal axis so vertical faces use the same contour rule.
std::vector<std::array<std::uint16_t, 3>> triangulateFace(
    const std::vector<Vec3>& vertices,
    const std::vector<std::uint16_t>& face) {
    std::vector<std::array<std::uint16_t, 3>> triangles;
    if (face.size() < 3) return triangles;
    const Vec3 origin = vertices[face.front()];
    Vec3 normal{};
    for (std::size_t index = 0; index < face.size(); ++index) {
        normal = normal + crossProduct(
            vertices[face[index]] - origin,
            vertices[face[(index + 1) % face.size()]] - origin);
    }
    const Vec3 absolute{std::abs(normal.x), std::abs(normal.y), std::abs(normal.z)};
    const int axis = absolute.x >= absolute.y && absolute.x >= absolute.z
        ? 0 : absolute.y >= absolute.z ? 1 : 2;
    std::vector<Vec3> points;
    points.reserve(face.size());
    double extent = 0.0;
    for (const auto vertex : face) {
        const Vec3 relative = vertices[vertex] - origin;
        const Vec3 point = axis == 0 ? Vec3{relative.y, relative.z, 0.0}
            : axis == 1 ? Vec3{relative.z, relative.x, 0.0}
                        : Vec3{relative.x, relative.y, 0.0};
        points.push_back(point);
        extent = std::max({extent, std::abs(point.x), std::abs(point.y)});
    }
    const double epsilon = extent * extent * 1e-12;
    const auto cross = [&](std::size_t a, std::size_t b, std::size_t c) {
        return (points[b].x - points[a].x) * (points[c].y - points[a].y)
            - (points[b].y - points[a].y) * (points[c].x - points[a].x);
    };
    double signedArea = 0.0;
    for (std::size_t index = 1; index + 1 < face.size(); ++index) {
        signedArea += cross(0, index, index + 1);
    }
    if (!std::isfinite(signedArea) || std::abs(signedArea) <= epsilon) {
        return triangles;
    }
    const double orientation = signedArea > 0.0 ? 1.0 : -1.0;
    std::vector<std::size_t> remaining;
    remaining.reserve(face.size());
    for (std::size_t index = 0; index < face.size(); ++index) {
        remaining.push_back(index);
    }
    // Collinear boundary points do not change the filled region, but can
    // otherwise prevent a valid ear from being selected.
    for (std::size_t index = 0; remaining.size() >= 3 && index < remaining.size();) {
        const auto previous = remaining[(index + remaining.size() - 1) % remaining.size()];
        const auto current = remaining[index];
        const auto next = remaining[(index + 1) % remaining.size()];
        if (std::abs(cross(previous, current, next)) <= epsilon) {
            remaining.erase(remaining.begin() + static_cast<std::ptrdiff_t>(index));
            index = 0;
        } else {
            ++index;
        }
    }
    if (remaining.size() < 3) return triangles;
    triangles.reserve(remaining.size() - 2);
    const bool convex = [&] {
        for (std::size_t index = 0; index < remaining.size(); ++index) {
            if (orientation * cross(
                    remaining[index], remaining[(index + 1) % remaining.size()],
                    remaining[(index + 2) % remaining.size()]) <= epsilon) return false;
        }
        return true;
    }();
    if (convex) {
        for (std::size_t index = 1; index + 1 < remaining.size(); ++index) {
            triangles.push_back({face[remaining[0]], face[remaining[index]],
                                 face[remaining[index + 1]]});
        }
        return triangles;
    }
    while (remaining.size() > 3) {
        bool removed = false;
        for (std::size_t index = 0; index < remaining.size(); ++index) {
            const auto a = remaining[(index + remaining.size() - 1) % remaining.size()];
            const auto b = remaining[index];
            const auto c = remaining[(index + 1) % remaining.size()];
            if (orientation * cross(a, b, c) <= epsilon) continue;
            const bool containsVertex = std::any_of(
                remaining.begin(), remaining.end(), [&](std::size_t point) {
                    return point != a && point != b && point != c
                        && orientation * cross(a, b, point) >= -epsilon
                        && orientation * cross(b, c, point) >= -epsilon
                        && orientation * cross(c, a, point) >= -epsilon;
                });
            if (containsVertex) continue;
            triangles.push_back({face[a], face[b], face[c]});
            remaining.erase(remaining.begin() + static_cast<std::ptrdiff_t>(index));
            removed = true;
            break;
        }
        // If no ear can be found, keep the outline without emitting a partial
        // fill. This helper expects a simple contour, not intersecting edges.
        if (!removed) return {};
    }
    if (orientation * cross(remaining[0], remaining[1], remaining[2]) > epsilon) {
        triangles.push_back({face[remaining[0]], face[remaining[1]], face[remaining[2]]});
    }
    return triangles;
}

} // namespace

void EditorApplication::appendMesh(
    EditorSceneFrame& frame,
    const std::vector<Vec3>& vertices,
    const std::vector<std::array<std::uint16_t, 2>>& edges,
    const std::vector<std::vector<std::uint16_t>>& faces,
    const std::string* staticKey,
    EditorRgba color,
    bool objectSelected,
    bool fillDerivedFaces,
    const std::vector<std::uint16_t>& selectedVertices,
    const SpatialEntity* material) {
    const bool wall = material && isWall(*material);
    const bool zone = material && material->kind == EntityKind::LightZone;
    EditorDerivedSelection derived;
    if (!selectedVertices.empty()) {
        derived = deriveMeshSelection({vertices, edges, faces}, selectedVertices);
    }
    for (std::size_t faceIndex = 0;
         faceIndex < faces.size(); ++faceIndex) {
        const std::vector<std::uint16_t>& face = faces[faceIndex];
        if (face.size() < 3) continue;
        if (std::any_of(
                face.begin(), face.end(),
                [&](std::uint16_t index) {
                    return index >= vertices.size();
                })) {
            continue;
        }
        const Vec3 normal = normalized(crossProduct(
            vertices[face[1]] - vertices[face[0]],
            vertices[face[2]] - vertices[face[0]]));
        const double directional =
            0.62 + 0.22 * std::abs(normal.y)
            + 0.16 * std::max(0.0, normal.z);
        const bool faceSelected =
            fillDerivedFaces && !derived.faces.empty()
            && std::binary_search(
                derived.faces.begin(), derived.faces.end(),
                faceIndex);
        const EditorRgba faceColor = shade(
            faceSelected ? kSelectedFace : color,
            directional);
        // Give walls a darker base and keep the top of a light volume
        // transparent enough to see through when looking down into it.
        const auto vertex = [&](std::uint16_t i) {
            const Vec3& position = vertices[i];
            EditorRgba tint = faceColor;
            if (!faceSelected && (wall || zone)) {
                const Aabb& bounds = material->closedBounds;
                const double level = std::clamp(
                    (position.y - bounds.min.y)
                        / std::max(1e-6, bounds.max.y - bounds.min.y),
                    0.0, 1.0);
                if (wall) tint = shade(faceColor, 0.58 + 0.54 * level);
                if (zone) {
                    tint.a = static_cast<std::uint8_t>(
                        faceColor.a * (1.55 - 1.22 * level));
                }
            }
            return sceneVertex(position, frame.cameraOrigin, tint);
        };
        const auto appendTriangle = [&](const std::array<std::uint16_t, 3>& triangle) {
            frame.triangles.push_back({{
                vertex(triangle[0]), vertex(triangle[1]), vertex(triangle[2]),
            }});
        };
        if (face.size() == 3) {
            const Vec3 area = crossProduct(vertices[face[1]] - vertices[face[0]],
                                           vertices[face[2]] - vertices[face[0]]);
            if (dot(area, area) > 0.0) appendTriangle({face[0], face[1], face[2]});
        } else if (strictlyConvexFace(vertices, face)) {
            // The common box/primitive path retains its allocation-free fan.
            for (std::size_t index = 1; index + 1 < face.size(); ++index) {
                appendTriangle({face[0], face[index], face[index + 1]});
            }
        } else if (staticKey) {
            // Only ear clipping is expensive. Always re-evaluate geometry,
            // camera-relative positions, selection and shading for this frame.
            auto& cachedFaces = faceTriangles_[staticKey];
            auto found = cachedFaces.find(faceIndex);
            if (found == cachedFaces.end()) {
                found = cachedFaces.emplace(faceIndex, triangulateFace(vertices, face)).first;
            }
            for (const auto& triangle : found->second) appendTriangle(triangle);
        } else {
            for (const auto& triangle : triangulateFace(vertices, face)) appendTriangle(triangle);
        }
    }
    for (std::size_t edgeIndex = 0;
         edgeIndex < edges.size(); ++edgeIndex) {
        const auto& edge = edges[edgeIndex];
        if (edge[0] >= vertices.size()
            || edge[1] >= vertices.size()) {
            continue;
        }
        const bool edgeSelected =
            objectSelected
            || (!derived.edges.empty() && std::binary_search(
                derived.edges.begin(), derived.edges.end(),
                edgeIndex));
        EditorRgba edgeColor = edgeSelected ? kSelected : kEdge;
        if (!edgeSelected && color.a < 255) {
            edgeColor.a = color.a;
        }
        frame.lines.push_back({{
            sceneVertex(
                vertices[edge[0]], frame.cameraOrigin,
                edgeColor),
            sceneVertex(
                vertices[edge[1]], frame.cameraOrigin,
                edgeColor),
        }});
    }
}

namespace {

SpatialEntity componentAt(
    const std::string& id,
    ComponentPreset preset,
    const Vec3& point) {
    SpatialEntity component;
    component.id = id;
    component.dynamic = false;
    component.active = true;
    component.closedBounds = {
        {point.x - 0.4, point.y, point.z - 0.15},
        {point.x + 0.4, point.y + 1.9, point.z + 0.15},
    };
    switch (preset) {
    case ComponentPreset::HingedDoor:
        component.kind = EntityKind::HingedDoor;
        component.dynamic = true;
        component.editorType = "hinged-door";
        component.openRotationDegrees = {0.0, 90.0, 0.0};
        break;
    case ComponentPreset::SlidingDoor:
        component.kind = EntityKind::SlidingPanel;
        component.dynamic = true;
        component.editorType = "sliding-door";
        component.openOffset = {0.9, 0.0, 0.0};
        break;
    case ComponentPreset::Window:
        component.kind = EntityKind::Window;
        component.editorType = "window";
        component.closedBounds = {
            {point.x - 0.7, point.y + 0.8, point.z - 0.06},
            {point.x + 0.7, point.y + 1.8, point.z + 0.06},
        };
        break;
    case ComponentPreset::Mirror:
        component.kind = EntityKind::Mirror;
        component.editorType = "mirror";
        component.closedBounds = {
            {point.x - 0.45, point.y + 0.6, point.z - 0.04},
            {point.x + 0.45, point.y + 1.8, point.z + 0.04},
        };
        break;
    case ComponentPreset::Furniture:
        component.kind = EntityKind::Furniture;
        component.editorType = "furniture";
        component.closedBounds = {
            {point.x - 0.6, point.y, point.z - 0.45},
            {point.x + 0.6, point.y + 0.8, point.z + 0.45},
        };
        break;
    case ComponentPreset::Camera:
        component.kind = EntityKind::Camera;
        component.editorType = "camera";
        component.closedBounds = {
            {point.x - 0.16, point.y + 1.8, point.z - 0.16},
            {point.x + 0.16, point.y + 2.1, point.z + 0.16},
        };
        break;
    case ComponentPreset::Person:
        component.kind = EntityKind::Person;
        component.dynamic = true;
        component.editorType = "person";
        component.closedBounds = {
            {point.x - 0.28, point.y, point.z - 0.22},
            {point.x + 0.28, point.y + 1.75, point.z + 0.22},
        };
        break;
    }
    const EditorMesh mesh = component.kind == EntityKind::Person
        ? personMesh(component.closedBounds)
        : boxMesh(component.closedBounds);
    component.controlVertices = mesh.vertices;
    component.controlEdges = mesh.edges;
    component.controlFaces = mesh.faces;
    return component;
}

} // namespace

EditorManagedTarget validateEditorManagedTarget(
    std::string homeId,
    std::string endpoint) {
    if (homeId.find_first_not_of('.') == std::string::npos || homeId.size() > 128) {
        throw std::invalid_argument(
            "--home requires a valid home identifier");
    }
    if (!std::all_of(
            homeId.begin(), homeId.end(),
            [](unsigned char value) {
                return std::isalnum(value) != 0
                    || value == '-' || value == '_'
                    || value == '.' || value == ':';
            })) {
        throw std::invalid_argument(
            "--home contains unsupported characters");
    }
    if (endpoint.empty() || endpoint.size() > 2048) {
        throw std::invalid_argument(
            "--endpoint requires a control-plane URL");
    }
    if (std::any_of(
            endpoint.begin(), endpoint.end(),
            [](unsigned char value) {
                return std::iscntrl(value) != 0
                    || std::isspace(value) != 0;
            })) {
        throw std::invalid_argument(
            "--endpoint must not contain whitespace");
    }
    constexpr std::array<std::string_view, 4> schemes{
        "https://", "http://", "wss://", "ws://",
    };
    const auto scheme = std::find_if(
        schemes.begin(), schemes.end(),
        [&](std::string_view candidate) {
            return endpoint.starts_with(candidate);
        });
    if (scheme == schemes.end()) {
        throw std::invalid_argument(
            "--endpoint must use https, http, wss, or ws");
    }
    const std::size_t authorityStart = scheme->size();
    const std::size_t authorityEnd =
        endpoint.find('/', authorityStart);
    const std::string_view authority(
        endpoint.data() + authorityStart,
        (authorityEnd == std::string::npos
             ? endpoint.size() : authorityEnd)
            - authorityStart);
    if (authority.empty()) {
        throw std::invalid_argument(
            "--endpoint requires a host");
    }
    if (authority.find('@') != std::string_view::npos) {
        throw std::invalid_argument(
            "--endpoint must not contain credentials");
    }
    const bool encrypted =
        endpoint.starts_with("https://")
        || endpoint.starts_with("wss://");
    const bool loopback =
        authority == "localhost"
        || authority.starts_with("localhost:")
        || authority == "127.0.0.1"
        || authority.starts_with("127.0.0.1:")
        || authority == "[::1]"
        || authority.starts_with("[::1]:");
    if (!encrypted && !loopback) {
        throw std::invalid_argument(
            "--endpoint requires HTTPS except for loopback development");
    }
    if (endpoint.find_first_of("?#\\") != std::string::npos) {
        throw std::invalid_argument(
            "--endpoint must not contain query credentials or fragments");
    }
    return {std::move(homeId), std::move(endpoint)};
}

bool EditorRect::contains(EditorPoint point) const {
    return point.x >= x && point.y >= y
        && point.x < x + width && point.y < y + height;
}

std::uint32_t packEditorRgba(EditorRgba color) {
    return static_cast<std::uint32_t>(color.r)
        | (static_cast<std::uint32_t>(color.g) << 8U)
        | (static_cast<std::uint32_t>(color.b) << 16U)
        | (static_cast<std::uint32_t>(color.a) << 24U);
}

struct EditorApplication::LightingPreview {
    // The sampled paths borrow entities and IDs from this snapshot.
    std::shared_ptr<const SpatialWorld> world;
    std::optional<detail::PlaybackPeople> people;
    SpatialEngine engine;
    std::int64_t timeNs{-1};

    LightingPreview(std::shared_ptr<const SpatialWorld> source, bool simulate)
        : world(std::move(source)), engine(visibilityWorldForSpatial(*world, simulate)) {
        if (simulate) people.emplace(*world);
    }
};

EditorApplication::~EditorApplication() = default;

EditorApplication::EditorApplication()
    : EditorApplication(defaultEditorHome()) {
    demoWorld_ = store_.snapshot().world;
}

EditorApplication::EditorApplication(SpatialWorld initialWorld)
    : store_(std::move(initialWorld)),
      editor_(store_),
      savedWorld_(store_.snapshot().world) {}

EditorSession& EditorApplication::session() {
    return editor_;
}

const EditorSession& EditorApplication::session() const {
    return editor_;
}

InMemoryWorldStore& EditorApplication::store() {
    return store_;
}

const InMemoryWorldStore& EditorApplication::store() const {
    return store_;
}

WorldSnapshot EditorApplication::snapshot() const {
    return store_.snapshot();
}

const std::filesystem::path& EditorApplication::projectPath() const {
    return projectPath_;
}

const std::optional<std::filesystem::path>&
EditorApplication::legacyImportSource() const {
    return legacyImportSource_;
}

bool DraftSchedule::due(const WorldSnapshot& snapshot, std::uint64_t nowMs) {
    if (!snapshot.world || submitted_.lock() == snapshot.world) {
        firstChange_.reset();
        observed_.reset();
        return false;
    }
    if (!firstChange_ || nowMs < changedAt_) firstChange_ = nowMs;
    if (observed_.lock() != snapshot.world || nowMs < changedAt_) {
        observed_ = snapshot.world;
        changedAt_ = nowMs;
    }
    if (nowMs - changedAt_ < 3000 && nowMs - *firstChange_ < 30000) return false;
    submitted_ = snapshot.world;
    firstChange_.reset();
    return true;
}

bool EditorApplication::dirty() const {
    return store_.snapshot().world != savedWorld_;
}

std::string EditorApplication::layoutName() const {
    if (managedTarget_) return managedTarget_->homeId;
    if (isRecoveredDraft()) return "Recovered draft";
    if (projectPath_.empty()) return demoWorld_.expired() ? "Untitled" : "Demo home";
    try {
        return detail::pathToUtf8(projectPath_.filename());
    } catch (const std::filesystem::filesystem_error&) {
        return "Layout";
    }
}

std::string EditorApplication::layoutStatus() const {
    if (readOnly()) return "Read only";
    if (dirty()) return "Unsaved changes";
    if (!managed()) return "Local rev " + std::to_string(snapshot().revision);
    return managedBaseRevision_
        ? "World " + std::to_string(*managedBaseRevision_) : "World unverified";
}

std::string EditorApplication::windowTitle() const {
    std::ostringstream title;
    title << "LumenSight Editor - " << layoutName();
    if (dirty()) title << " *";
    if (readOnly()) title << " [READ ONLY]";
    return title.str();
}

const std::string& EditorApplication::lastError() const {
    return lastError_;
}

void EditorApplication::attachManagedHome(
    EditorManagedTarget target, std::optional<std::uint64_t> worldRevision) {
    managedTarget_ = validateEditorManagedTarget(
        std::move(target.homeId), std::move(target.endpoint));
    managedBaseRevision_ = worldRevision;
    liveRuntime_.reset();
    localSight_.reset();
    cloudSequence_.reset();
    edgeSequence_.reset();
    runtimeResyncRequired_ = false;
    managedWorldReloadRequired_ = false;
    managedAccessRejected_ = false;
    localWriterReachable_ = false;
    invalidateRenderFrame();
}

void EditorApplication::detachManagedHome() {
    managedTarget_.reset();
    managedBaseRevision_.reset();
    liveRuntime_.reset();
    localSight_.reset();
    cloudSequence_.reset();
    edgeSequence_.reset();
    runtimeResyncRequired_ = false;
    managedWorldReloadRequired_ = false;
    managedAccessRejected_ = false;
    localWriterReachable_ = false;
    invalidateRenderFrame();
}

bool EditorApplication::managed() const {
    return managedTarget_.has_value();
}

const std::optional<EditorManagedTarget>&
EditorApplication::managedTarget() const {
    return managedTarget_;
}

bool EditorApplication::readOnly() const {
    return managedTarget_.has_value()
        && (runtimeResyncRequired_
            || managedWorldReloadRequired_
            || !liveRuntime_
            || !localWriterReachable_);
}

void EditorApplication::setLocalWriterReachable(bool reachable) {
    if (!managedTarget_ || managedAccessRejected_ || localWriterReachable_ == reachable) return;
    localWriterReachable_ = reachable;
    if (!reachable) {
        localSight_.reset();
        if (liveRuntime_ && liveRuntime_->source == EditorRuntimeSource::LocalEdge) {
            setRuntimeConnectivity(liveRuntime_->cloudReachable, false);
        }
    }
    invalidateRenderFrame();
}

const EditorSightFrame* EditorApplication::localSight() const {
    if (!localSight_ || readOnly() || dirty() || !managedTarget_ || !liveRuntime_
        || managedBaseRevision_ != localSight_->worldRevision
        || liveRuntime_->worldRevision != localSight_->worldRevision
        || managedTarget_->homeId != localSight_->homeId) return nullptr;
    return &*localSight_;
}

void EditorApplication::setLocalSight(std::optional<EditorSightFrame> frame) {
    if (frame == localSight_) return;
    if (frame) {
        const auto current = snapshot();
        if (std::any_of(frame->zones.begin(), frame->zones.end(), [&](const auto& zone) {
                return !current.world->lightZones.contains(zone.zoneId);
            })) {
            frame.reset();
        }
    }
    localSight_ = std::move(frame);
    if (!localSight()) localSight_.reset();
    invalidateRenderFrame();
}

bool EditorApplication::runtimeResyncRequired() const {
    return runtimeResyncRequired_;
}

bool EditorApplication::runtimeCurrent() const {
    if (!liveRuntime_ || runtimeResyncRequired_ || !liveRuntime_->edgeReachable) return false;
    return liveRuntime_->source == EditorRuntimeSource::LocalEdge
        ? localWriterReachable_
        : liveRuntime_->cloudReachable && liveRuntime_->leaseExpiresAtUnixMs.value_or(0) > 0;
}

std::string EditorApplication::nextLightFixtureId() const {
    const auto world = snapshot().world;
    std::set<std::string_view> reserved;
    if (liveRuntime_) {
        for (const auto& light : liveRuntime_->lights) reserved.insert(light.id);
    }
    for (std::size_t suffix = 1;; ++suffix) {
        auto id = "fixture-" + std::to_string(suffix);
        if (!world->lightFixtures.contains(id) && !reserved.contains(id)) return id;
    }
}

std::optional<std::vector<EditorPropertyLight>> EditorApplication::propertyLightsFor(
    const std::string& fixtureId) const {
    const auto world = snapshot().world;
    if (!managedTarget_ || readOnly() || !runtimeCurrent()
        || liveRuntime_->worldRevision != managedBaseRevision_
        || !world->lightFixtures.contains(fixtureId)) return std::nullopt;

    // The controller resolves both fixture IDs and entity bindings. Either
    // route must identify only this fixture and exactly one catalog row.
    std::map<std::string_view, std::size_t> ids;
    std::map<std::string_view, std::size_t> entities;
    for (const auto& light : liveRuntime_->lights) {
        ++ids[light.id];
        ++entities[light.entityId];
    }
    for (const auto& [id, fixture] : world->lightFixtures) {
        if (id == fixtureId) continue;
        ++ids[id];
        ++entities[fixture.entityBindingId];
    }
    std::vector<EditorPropertyLight> result;
    for (const auto& light : liveRuntime_->lights) {
        const auto& entity = light.entityId;
        if (light.id.empty() || ids.at(light.id) != 1 || entities.at(entity) != 1
            || (ids.contains(fixtureId) && light.id != fixtureId)
            || !entity.starts_with("light.") || entity.size() <= 6 || entity.size() > 512
            || entity.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789_", 6) != std::string::npos) {
            continue;
        }
        result.push_back({liveRuntime_->homeId, liveRuntime_->configRevision,
            light.id, light.entityId, light.displayName});
    }
    return result;
}

void EditorApplication::bindPropertyLight(
    const std::string& fixtureId, const EditorPropertyLight& choice) {
    const auto available = propertyLightsFor(fixtureId);
    if (!available || std::find(available->begin(), available->end(), choice) == available->end()) {
        throw std::invalid_argument("The selected light is unavailable. Review the current property lights.");
    }
    auto fixture = snapshot().world->lightFixtures.at(fixtureId);
    if (fixture.entityBindingId == choice.entityId) return;
    fixture.entityBindingId = choice.entityId;
    if (fixture.displayName.empty() || fixture.displayName == "Unassigned Light") {
        fixture.displayName = choice.displayName.empty() ? choice.entityId : choice.displayName;
    }
    fixture.managed = false;
    editor_.setLightFixture(std::move(fixture));
    invalidateRenderFrame();
}

std::shared_ptr<const EditorLiveRuntimeSnapshot>
EditorApplication::liveRuntime() const {
    return liveRuntime_;
}

EditorRuntimeIngestResult EditorApplication::ingestRuntimeSnapshot(
    std::shared_ptr<const EditorLiveRuntimeSnapshot> snapshot) {
    if (!snapshot || !managedTarget_
        || snapshot->homeId != managedTarget_->homeId) {
        return EditorRuntimeIngestResult::WrongHome;
    }
    if (managedAccessRejected_) return EditorRuntimeIngestResult::IgnoredStale;
    auto& sequence = snapshot->source == EditorRuntimeSource::LocalEdge
        ? edgeSequence_ : cloudSequence_;
    const bool sameSource = liveRuntime_ && snapshot->source == liveRuntime_->source;
    const bool sameRevision = sameSource && snapshot->worldRevision == liveRuntime_->worldRevision
        && snapshot->configRevision == liveRuntime_->configRevision;
    const bool renewed = sameRevision && snapshot->source == EditorRuntimeSource::ControlPlane
        && snapshot->leaseExpiresAtUnixMs > liveRuntime_->leaseExpiresAtUnixMs;
    // An authenticated re-fetch may restore the same cursor without a new event.
    const bool resumed = sameRevision && runtimeTransportInterrupted_ && snapshot->edgeReachable
        && (snapshot->source == EditorRuntimeSource::LocalEdge
            || (snapshot->cloudReachable && snapshot->leaseExpiresAtUnixMs
                && snapshot->leaseExpiresAtUnixMs >= liveRuntime_->leaseExpiresAtUnixMs));
    if (sequence && (snapshot->eventSequence < *sequence
            || (snapshot->eventSequence == *sequence && sameSource && !runtimeResyncRequired_
                && !renewed && !resumed))) {
        return EditorRuntimeIngestResult::IgnoredStale;
    }
    if (liveRuntime_
        && (snapshot->worldRevision < liveRuntime_->worldRevision
            || snapshot->configRevision
                < liveRuntime_->configRevision)) {
        // A lagging fallback must not invalidate the active writer's newer world.
        if (!sameSource) return EditorRuntimeIngestResult::IgnoredStale;
        runtimeResyncRequired_ = true;
        invalidateRenderFrame();
        return EditorRuntimeIngestResult::NeedsResync;
    }
    if (managedBaseRevision_ && snapshot->worldRevision > *managedBaseRevision_) {
        localSight_.reset();
        managedWorldReloadRequired_ = true;
    }
    liveRuntime_ =
        std::make_shared<const EditorLiveRuntimeSnapshot>(*snapshot);
    sequence = snapshot->eventSequence;
    runtimeTransportInterrupted_ = false;
    runtimeResyncRequired_ = false;
    invalidateRenderFrame();
    return EditorRuntimeIngestResult::Applied;
}

EditorRuntimeIngestResult EditorApplication::ingestRuntimeEvent(
    const EditorRuntimeEvent& event) {
    if (!managedTarget_
        || event.homeId != managedTarget_->homeId
        || !event.state
        || event.state->homeId != managedTarget_->homeId) {
        return EditorRuntimeIngestResult::WrongHome;
    }
    if (managedAccessRejected_) return EditorRuntimeIngestResult::IgnoredStale;
    if (event.state->eventSequence != event.sequence) {
        runtimeResyncRequired_ = true;
        invalidateRenderFrame();
        return EditorRuntimeIngestResult::NeedsResync;
    }
    const auto& sequence = event.state->source == EditorRuntimeSource::LocalEdge
        ? edgeSequence_ : cloudSequence_;
    if (!sequence || runtimeResyncRequired_) {
        runtimeResyncRequired_ = true;
        invalidateRenderFrame();
        return EditorRuntimeIngestResult::NeedsResync;
    }
    if (event.sequence <= *sequence) {
        return EditorRuntimeIngestResult::IgnoredStale;
    }
    if (event.sequence != *sequence + 1) {
        runtimeResyncRequired_ = true;
        invalidateRenderFrame();
        return EditorRuntimeIngestResult::NeedsResync;
    }
    return ingestRuntimeSnapshot(event.state);
}

void EditorApplication::setRuntimeConnectivity(
    bool cloudReachable,
    bool edgeReachable) {
    if (!managedTarget_ || managedAccessRejected_ || !liveRuntime_) return;
    // A transport signal can retire a report. Only a fresh snapshot from
    // that source can restore it, even when the other route stayed online.
    const bool sourceReachable = edgeReachable
        && (liveRuntime_->source == EditorRuntimeSource::LocalEdge || cloudReachable);
    const bool currentEdge = liveRuntime_->edgeReachable && sourceReachable;
    if (!sourceReachable && liveRuntime_->edgeReachable) runtimeTransportInterrupted_ = true;
    if (liveRuntime_->cloudReachable == cloudReachable && liveRuntime_->edgeReachable == currentEdge) return;
    EditorLiveRuntimeSnapshot updated = *liveRuntime_;
    updated.cloudReachable = cloudReachable;
    updated.edgeReachable = currentEdge;
    liveRuntime_ =
        std::make_shared<const EditorLiveRuntimeSnapshot>(
            std::move(updated));
    invalidateRenderFrame();
}

std::optional<std::int64_t> EditorApplication::expireRuntimeObservations(std::int64_t nowUnixMs) {
    if (!liveRuntime_ || nowUnixMs < 0) return std::nullopt;
    const auto& current = *liveRuntime_;
    const auto lease = current.leaseExpiresAtUnixMs;
    const bool hosted = current.source == EditorRuntimeSource::ControlPlane;
    const bool expired = hosted ? (lease && *lease <= nowUnixMs) : !localWriterReachable_;
    // An expired hosted lease needs a newer deadline, even after reconnecting.
    if (expired) runtimeTransportInterrupted_ = !hosted;
    const bool validSource = !expired && runtimeCurrent();
    std::optional<std::int64_t> next;
    if (validSource && hosted) next = lease;
    std::optional<EditorLiveRuntimeSnapshot> replacement;
    if (expired && current.edgeReachable) {
        replacement = current;
        replacement->edgeReachable = false;
    }
    for (std::size_t index = 0; index < current.cameras.size(); ++index) {
        const auto& camera = current.cameras[index];
        if (!camera.cloudInferenceActive.has_value()) continue;
        constexpr std::int64_t healthLifetimeMs = 60'000;
        const auto observed = camera.healthObservedAtUnixMs.value_or(0);
        if (!validSource || observed <= 0 || observed > std::numeric_limits<std::int64_t>::max() - healthLifetimeMs
            || observed - nowUnixMs > healthLifetimeMs || nowUnixMs - observed >= healthLifetimeMs) {
            if (!replacement) replacement = current;
            replacement->cameras[index].cloudInferenceActive.reset();
        } else {
            const auto deadline = observed + healthLifetimeMs;
            if (!next || deadline < *next) next = deadline;
        }
    }
    if (replacement) {
        liveRuntime_ = std::make_shared<const EditorLiveRuntimeSnapshot>(std::move(*replacement));
        invalidateRenderFrame();
    }
    return next;
}

void EditorApplication::newDefaultHome() {
    newLocalLayout(true);
}

void EditorApplication::newEmptyLayout() {
    newLocalLayout(false);
}

void EditorApplication::newLocalLayout(bool demo) {
    if (managed()) return;
    store_.reset(demo ? defaultEditorHome() : SpatialWorld{});
    demoWorld_.reset();
    if (demo) demoWorld_ = store_.snapshot().world;
    cutawayEnabled_ = false;
    saveBuffer_.reset();
    editor_.worldReloaded();
    resetLighting();
    projectPath_.clear();
    projectVersion_ = {};
    legacyImportSource_.reset();
    savedWorld_ = store_.snapshot().world;
    lastError_.clear();
    clearInput();
    invalidateRenderFrame();
}

bool EditorApplication::canAddSampleWalk() const {
    return !managed() && projectPath_.empty()
        && demoWorld_.lock() == store_.snapshot().world;
}

void EditorApplication::addSampleWalk() {
    if (!canAddSampleWalk()) return;
    // The sample person's anchor is at the origin. The walk turns away
    // from the light and then re-enters the zone from the front door.
    PersonPath walk;
    walk.keyframes = {
        {0, {}, {1.0, 0.0, 0.15}},
        {2'000'000'000LL, {-1.3, 0.0, 1.6}, {-1.0, 0.0, 0.1}},
        {7'000'000'000LL, {-1.6, 0.0, -0.25}, {-1.0, 0.0, -0.2}},
        {12'000'000'000LL, {-0.9, 0.0, -2.05}, {0.1, 0.0, -1.0}},
        {14'000'000'000LL, {1.5, 0.0, -1.7}, {1.0, 0.0, 0.2}},
        {16'000'000'000LL, {2.1, 0.0, 0.9}, {0.0, 0.0, 1.0}},
    };
    for (auto& key : walk.keyframes) {
        key.gazeDirection = normalized(key.gazeDirection);
    }
    editor_.setPersonPath("detected-person", std::move(walk));
    editor_.setSelection("detected-person");
    editor_.resetSimulation();
    invalidateRenderFrame();
}

bool EditorApplication::openProject(const std::filesystem::path& path) {
    try {
        std::filesystem::path openedPath = path;
        std::optional<std::filesystem::path> importedFrom;
        const std::uint32_t schema =
            WorldProjectStore::schemaVersion(path);
        if (schema < 3U) {
            const auto base = path.parent_path() / path.stem();
            const auto extension = path.extension();
            std::size_t suffix = 1;
            do {
                const std::string discriminator =
                    suffix == 1
                    ? "-v3"
                    : "-v3-" + std::to_string(suffix);
                openedPath = detail::withSuffix(base, discriminator);
                openedPath += extension;
                ++suffix;
            } while (
                std::filesystem::exists(openedPath)
                || std::filesystem::exists(
                    detail::withSuffix(openedPath, ".importing")));
            WorldProjectStore::importAsV3(path, openedPath);
            importedFrom = path;
        }
        WorldProjectVersion version;
        SpatialWorld world = WorldProjectStore::load(openedPath, &version);
        store_.reset(std::move(world));
        saveBuffer_.reset();
        editor_.worldReloaded();
        resetLighting();
        cutawayEnabled_ = false;
        projectPath_ = std::move(openedPath);
        projectVersion_ = std::move(version);
        legacyImportSource_ = std::move(importedFrom);
        savedWorld_ = store_.snapshot().world;
        lastError_.clear();
        clearInput();
        invalidateRenderFrame();
        return true;
    } catch (const std::exception& error) {
        lastError_ = error.what();
        return false;
    }
}

bool EditorApplication::recoverDraft(const std::filesystem::path& path) {
    if (managed()) {
        lastError_ = "Open the local editor to recover a separate draft.";
        return false;
    }
    if (!openProject(path)) return false;
    projectPath_.clear();
    projectVersion_ = {};
    savedWorld_.reset();
    legacyImportSource_.reset();
    return true;
}

std::shared_ptr<WorldSaveBuffer> EditorApplication::saveBuffer() {
    if (!saveBuffer_) saveBuffer_ = std::make_shared<WorldSaveBuffer>();
    return saveBuffer_;
}

bool EditorApplication::saveProject() {
    if (managed()) {
        lastError_ = "Use Publish Home or export a separate local draft.";
        return false;
    }
    if (projectPath_.empty()) {
        lastError_ = "Choose a project folder before saving";
        return false;
    }
    return writeProject(projectPath_, &projectVersion_);
}

bool EditorApplication::saveProjectAs(
    const std::filesystem::path& path) {
    if (managed()) return saveDraft(path);
    WorldProjectVersion version;
    if (!writeProject(path, &version)) return false;
    projectPath_ = path;
    projectVersion_ = std::move(version);
    legacyImportSource_.reset();
    return true;
}

bool EditorApplication::saveDraft(
    const std::filesystem::path& path) {
    return writeProject(path, nullptr);
}

bool EditorApplication::writeProject(
    const std::filesystem::path& path, WorldProjectVersion* version) {
    try {
        if (!version && !projectPath_.empty()) {
            // An unavailable original must not prevent recovery to another drive.
            std::error_code error;
            const auto original = std::filesystem::weakly_canonical(projectPath_, error);
            if (projectPath_ == path
                || (!error && original == std::filesystem::weakly_canonical(path))
                || std::filesystem::equivalent(projectPath_, path, error)) {
                throw std::runtime_error("Choose a separate draft outside the open layout.");
            }
        }
        const auto current = store_.snapshot();
        WorldProjectStore::save(path, current, saveBuffer().get(), version);
        if (version) savedWorld_ = current.world;
        lastError_.clear();
        return true;
    } catch (const std::exception& error) {
        lastError_ = error.what();
        return false;
    }
}

void EditorApplication::acceptManagedSave(
    const std::filesystem::path& verifiedProject,
    const WorldSnapshot& published, std::uint64_t worldRevision) {
    if (!managedTarget_) {
        throw std::logic_error(
            "Only a managed editor session can accept a remote save");
    }
    if (verifiedProject.empty() || !published.world) {
        throw std::invalid_argument("A managed receipt must identify the published layout");
    }
    if (managedBaseRevision_ && (worldRevision == 0 || worldRevision - 1 != *managedBaseRevision_)) {
        throw std::invalid_argument("The receipt does not advance this managed layout");
    }
    projectPath_ = verifiedProject;
    managedBaseRevision_ = worldRevision;
    localSight_.reset();
    savedWorld_ = published.world;
    managedWorldReloadRequired_ = managedAccessRejected_
        || (liveRuntime_ && liveRuntime_->worldRevision > worldRevision);
    lastError_.clear();
    invalidateRenderFrame();
}

void EditorApplication::rejectManagedAccess() {
    if (!managedTarget_) return;
    managedAccessRejected_ = true;
    // Keep the bound draft exportable, without exposing the previous live state.
    liveRuntime_.reset();
    localWriterReachable_ = false;
    requireManagedWorldReload();
}

void EditorApplication::requireManagedWorldReload() {
    if (!managedTarget_) return;
    runtimeResyncRequired_ = true;
    localSight_.reset();
    managedWorldReloadRequired_ = true;
    invalidateRenderFrame();
}

bool EditorApplication::managedWorldReloadRequired() const {
    return managedWorldReloadRequired_;
}

namespace {

// All collections iterate in key order. Look up the writer only for changed
// records, including deletion and independent creation.
template<typename Edit, typename Collection>
void appendDraftChanges(
    WorldTransaction& transaction, const std::string& category,
    const Collection& base, const Collection& draft, const Collection& writer) {
    using Key = typename Collection::key_type;
    using Value = typename Collection::mapped_type;
    auto previous = base.begin();
    auto edited = draft.begin();
    while (previous != base.end() || edited != draft.end()) {
        const bool removed = edited == draft.end()
            || (previous != base.end() && previous->first < edited->first);
        const bool added = previous == base.end()
            || (edited != draft.end() && edited->first < previous->first);
        const auto& key = removed ? previous->first : edited->first;
        const Value* before = added ? nullptr : &previous++->second;
        const Value* after = removed ? nullptr : &edited++->second;
        if (before && after && *before == *after) continue;
        const auto current = writer.find(key);
        const auto matches = [&](const Value* value) {
            return value ? current != writer.end() && current->second == *value
                         : current == writer.end();
        };
        if (matches(after)) continue;
        if (!matches(before)) {
            if constexpr (std::is_same_v<Key, VoxelKey>) {
                throw std::runtime_error("Both layouts changed " + voxelObjectId(key));
            } else {
                throw std::runtime_error("Both layouts changed " + category + " " + key);
            }
        }
        transaction.edits.emplace_back(Edit{
            key, after ? std::optional<Value>{*after} : std::nullopt,
        });
    }
}

WorldTransaction draftChanges(
    const SpatialWorld& base, const SpatialWorld& draft, const SpatialWorld& writer) {
    WorldTransaction changes{"rebase", "editor", 0, {}};
    if (writer.id != base.id || draft.id != base.id
        || writer.baseVoxelSizeM != base.baseVoxelSizeM || draft.baseVoxelSizeM != base.baseVoxelSizeM) {
        throw std::runtime_error("The property layout was replaced. Review the exported draft separately.");
    }
    if (draft.propertyBoundary != base.propertyBoundary && draft.propertyBoundary != writer.propertyBoundary) {
        if (writer.propertyBoundary != base.propertyBoundary) {
            throw std::runtime_error("Both layouts changed the property boundary");
        }
        changes.edits.emplace_back(SetPropertyBoundaryEdit{draft.propertyBoundary});
    }
    if (!base.voxels.sharesStorageWith(draft.voxels)) {
        appendDraftChanges<SetVoxelEdit>(changes, "voxel", base.voxels, draft.voxels, writer.voxels);
    }
    appendDraftChanges<SetSurfaceEdit>(changes, "surface", base.surfaces, draft.surfaces, writer.surfaces);
    appendDraftChanges<SetEntityEdit>(changes, "entity", base.entities, draft.entities, writer.entities);
    appendDraftChanges<SetLabelEdit>(changes, "label", base.labels, draft.labels, writer.labels);
    appendDraftChanges<SetSectionEdit>(changes, "section", base.sections, draft.sections, writer.sections);
    appendDraftChanges<SetPortalEdit>(changes, "portal", base.portals, draft.portals, writer.portals);
    appendDraftChanges<SetCameraDefinitionEdit>(changes, "camera",
        base.cameraDefinitions, draft.cameraDefinitions, writer.cameraDefinitions);
    appendDraftChanges<SetLightZoneEdit>(changes, "zone", base.lightZones, draft.lightZones, writer.lightZones);
    appendDraftChanges<SetLightFixtureEdit>(changes, "fixture",
        base.lightFixtures, draft.lightFixtures, writer.lightFixtures);
    return changes;
}

} // namespace

bool EditorApplication::reviewManagedWorld(
    const std::filesystem::path& verifiedProject,
    std::shared_ptr<const EditorLiveRuntimeSnapshot> writer, bool keepDraft) {
    try {
        if (!managedTarget_ || managedAccessRejected_ || !writer || writer->homeId != managedTarget_->homeId
            || writer->source != EditorRuntimeSource::LocalEdge || !writer->edgeReachable
            || (managedBaseRevision_ && writer->worldRevision < *managedBaseRevision_)
            || (liveRuntime_ && (writer->worldRevision < liveRuntime_->worldRevision
                             || writer->configRevision < liveRuntime_->configRevision))) {
            throw std::runtime_error("A current snapshot from the selected property's writer is required.");
        }
        InMemoryWorldStore next(WorldProjectStore::load(verifiedProject));
        const auto base = next.snapshot().world;
        if (keepDraft && dirty()) {
            const auto changes = draftChanges(*savedWorld_, *store_.snapshot().world, *base);
            // One transaction revalidates the merged schema and allows one-step undo.
            if (!changes.edits.empty()) static_cast<void>(next.apply(changes));
        }
        auto nextRuntime = std::make_shared<const EditorLiveRuntimeSnapshot>(*writer);
        projectPath_ = verifiedProject;
        store_ = std::move(next);
        saveBuffer_.reset();
        savedWorld_ = base;
        editor_.worldReloaded();
        liveRuntime_ = std::move(nextRuntime);
        managedBaseRevision_ = writer->worldRevision;
        localSight_.reset();
        edgeSequence_ = writer->eventSequence;
        runtimeTransportInterrupted_ = false;
        runtimeResyncRequired_ = false;
        managedWorldReloadRequired_ = false;
        localWriterReachable_ = true;
        resetLighting();
        clearInput();
        invalidateRenderFrame();
        lastError_.clear();
        return true;
    } catch (const std::exception& error) {
        lastError_ = error.what();
        return false;
    }
}

void EditorApplication::undo() {
    editor_.handleKey("Ctrl+Z");
    invalidateRenderFrame();
}

void EditorApplication::redo() {
    editor_.handleKey("Ctrl+Y");
    invalidateRenderFrame();
}

void EditorApplication::hideSelection() {
    if (editor_.hasObjectSelection()) {
        editor_.setObjectHidden(*editor_.status().selection, true);
        invalidateRenderFrame();
    }
}

void EditorApplication::showAllHidden() {
    editor_.showAllHidden();
    invalidateRenderFrame();
}

void EditorApplication::setMovementInput(EditorMovementInput input) {
    movement_ = input;
}

void EditorApplication::addLookDelta(
    double horizontalPixels,
    double verticalPixels) {
    if (std::isfinite(horizontalPixels)
        && std::isfinite(verticalPixels)) {
        pendingLookX_ += horizontalPixels;
        pendingLookY_ += verticalPixels;
    }
}

void EditorApplication::clearInput() {
    movement_ = {};
    pendingLookX_ = 0.0;
    pendingLookY_ = 0.0;
}

void EditorApplication::fixedUpdate(double deltaSeconds) {
    bool changed = false;
    if (std::abs(pendingLookX_) > 1e-9
        || std::abs(pendingLookY_) > 1e-9) {
        editor_.rotateCameraView(pendingLookX_, pendingLookY_);
        pendingLookX_ = 0.0;
        pendingLookY_ = 0.0;
        changed = true;
    }
    const Vec3 direction{
        movement_.right, movement_.up, movement_.forward,
    };
    if (length(direction) > 1e-9) {
        editor_.moveCameraLocal(
            direction, deltaSeconds,
            std::clamp(movement_.speedMultiplier, 0.05, 20.0));
        changed = true;
    }
    if (editor_.status().simulationPlaying) {
        editor_.advanceSimulation(static_cast<std::int64_t>(
            std::llround(deltaSeconds * 1'000'000'000.0)));
        // A throttled or hidden viewport may skip an entire gaze change.
        // Advance the controller on each playback tick, without building a scene.
        refreshLighting(store_.snapshot());
        changed = true;
    }
    if (changed) invalidateRenderFrame();
}

void EditorApplication::resizeViewport(int width, int height) {
    viewportWidth_ = std::max(1, width);
    viewportHeight_ = std::max(1, height);
}

int EditorApplication::viewportWidth() const {
    return viewportWidth_;
}

int EditorApplication::viewportHeight() const {
    return viewportHeight_;
}

std::pair<Vec3, Vec3> EditorApplication::viewportRay(
    EditorPoint viewportPoint) const {
    const EditorCamera& camera = editor_.camera();
    const EditorCameraBasis basis = cameraBasis(camera);
    const double width = static_cast<double>(std::max(1, viewportWidth_));
    const double height = static_cast<double>(std::max(1, viewportHeight_));
    const double normalizedX =
        (2.0 * static_cast<double>(viewportPoint.x) / width) - 1.0;
    const double normalizedY =
        1.0 - (2.0 * static_cast<double>(viewportPoint.y) / height);
    const double horizontalTangent = std::tan(
        camera.horizontalFovDegrees * std::numbers::pi / 360.0);
    const double verticalTangent = horizontalTangent * height / width;
    const Vec3 direction = normalized(
        basis.forward
        + basis.right * (normalizedX * horizontalTangent)
        + basis.up * (normalizedY * verticalTangent));
    return {camera.position, direction};
}

void EditorApplication::setCutawayEnabled(bool enabled) {
    if (enabled == cutawayEnabled_) return;
    cutawayEnabled_ = enabled;
    renderedWorld_.reset(); // The cached grid owns the world axes.
    invalidateRenderFrame();
}

bool EditorApplication::cutawayEnabled() const {
    return cutawayEnabled_;
}

std::set<std::string> EditorApplication::cutawayObjects() const {
    std::set<std::string> result;
    if (!cutawayEnabled_) return result;

    // Require one explicit floor. Inferring a perimeter from a scan, a room
    // partition or several storeys could remove geometry inside the home.
    const WorldSnapshot current = store_.snapshot();
    const Aabb* floor = singleFloor(*current.world);
    if (!floor) return result;

    const Vec3 eye = editor_.camera().position;
    for (const auto& [id, entity] : current.world->entities) {
        if (!entity.active || editor_.status().selection == id) continue;
        const Aabb& bounds = entity.closedBounds;
        constexpr double bandM = 0.30;
        if (bounds.min.x < floor->min.x - bandM || bounds.max.x > floor->max.x + bandM
            || bounds.min.z < floor->min.z - bandM || bounds.max.z > floor->max.z + bandM
            || bounds.max.y < floor->max.y) continue;
        if (entity.editorType == "ceiling") {
            if (eye.y > bounds.max.y) result.insert(id);
            continue;
        }
        const bool wall = isWall(entity);
        const bool opening = entity.kind == EntityKind::HingedDoor
            || entity.kind == EntityKind::SlidingPanel
            || entity.kind == EntityKind::Window;
        if (!wall && !opening) continue;

        // Test the closed opening so that a door swinging into the room
        // stays with its facade. Only thin, axis-aligned perimeter pieces
        // within the outer 30 cm qualify.
        const auto nearSide = [](double camera, double low, double high,
                                 double a, double b) {
            return (camera < low && b <= low + bandM)
                || (camera > high && a >= high - bandM);
        };
        const Vec3 span = bounds.max - bounds.min;
        if ((span.x < span.z
                && nearSide(eye.x, floor->min.x, floor->max.x,
                            bounds.min.x, bounds.max.x))
            || (span.z < span.x
                && nearSide(eye.z, floor->min.z, floor->max.z,
                            bounds.min.z, bounds.max.z))) {
            result.insert(id);
        }
    }
    for (const auto& vertex : editor_.status().selectedVertexRefs) {
        result.erase(vertex.entityId);
    }
    return result;
}

std::optional<EditorPickResult> EditorApplication::pick(
    EditorPoint viewportPoint) const {
    const auto [origin, direction] = viewportRay(viewportPoint);
    const auto [minimum, maximum] = cameraRayRange(editor_.camera(), direction);
    const WorldSnapshot current = store_.snapshot();
    const auto cutaway = cutawayObjects();
    std::optional<EditorPickResult> closest;
    const auto consider = [&](const std::string& id, const Aabb& bounds) {
        const auto distance = rayAabbHit(origin, direction, bounds, minimum, maximum);
        if (!distance || (closest && *distance >= closest->distance)
            || editorObjectHidden(*current.world, id)) return;
        closest = EditorPickResult{
            id, origin + direction * *distance, *distance, std::nullopt,
        };
    };
    for (const auto& [id, entity] : current.world->entities) {
        if (!entity.active || cutaway.contains(id)) continue;
        consider(
            id,
            evaluatedEntityBounds(
                entity, editor_.status().playbackTimeNs));
    }
    for (const auto& [id, surface] : current.world->surfaces) {
        if (!surface.active || surface.vertices.empty()) continue;
        consider(id, surfaceBounds(surface));
    }
    const auto voxel = pickVoxel(current.world->voxels, origin, direction, minimum, maximum);
    if (voxel && (!closest || voxel->distance < closest->distance)) {
        closest = EditorPickResult{
            voxelObjectId(voxel->key), origin + direction * voxel->distance,
            voxel->distance, voxel->key,
        };
    }
    return closest;
}

std::optional<SpatialQuery::VoxelHit> EditorApplication::pickVoxel(
    const VoxelGrid& voxels, const Vec3& origin, const Vec3& direction,
    double minimum, double maximum) const {
    if (voxels.empty()) return std::nullopt;
    if (pickedVoxels_.sharesStorageWith(voxels)) {
        if (!voxelIndex_) {
            auto world = std::make_shared<SpatialWorld>();
            world->voxels = voxels;
            voxelIndex_.emplace(WorldSnapshot{0, std::move(world)});
        }
        return voxelIndex_->firstVoxel(origin, direction, minimum, maximum);
    }
    voxelIndex_.reset();
    pickedVoxels_ = voxels;
    std::optional<SpatialQuery::VoxelHit> closest;
    for (const auto& [key, voxel] : voxels) {
        if (voxel.occupancy < 0.5F) continue;
        const auto distance = rayAabbHit(origin, direction, voxelBounds(key), minimum, maximum);
        if (distance && (!closest || *distance < closest->distance)) closest = {*distance, key};
    }
    return closest;
}

std::optional<Vec3> EditorApplication::groundPoint(
    EditorPoint viewportPoint) const {
    const auto [origin, direction] = viewportRay(viewportPoint);
    if (std::abs(direction.y) < 1e-9) return std::nullopt;
    const double distance = -origin.y / direction.y;
    const double depth = distance * dot(direction, cameraBasis(editor_.camera()).forward);
    if (depth < editor_.camera().nearM || depth > editor_.camera().farM) {
        return std::nullopt;
    }
    return origin + direction * distance;
}

void EditorApplication::placePrimitive(const Vec3& point) {
    const EditorPrimitive primitive = editor_.status().primitive;
    Vec3 halfSize{0.5, 0.5, 0.5};
    std::string prefix = toString(primitive);
    switch (primitive) {
    case EditorPrimitive::Wall:
        halfSize = {1.2, 1.25, 0.08};
        break;
    case EditorPrimitive::Slab:
        halfSize = {1.2, 0.08, 1.2};
        break;
    case EditorPrimitive::Sphere:
        halfSize = {0.5, 0.5, 0.5};
        break;
    case EditorPrimitive::Cylinder:
    case EditorPrimitive::Cone:
        halfSize = {0.45, 0.75, 0.45};
        break;
    case EditorPrimitive::Box:
        break;
    }
    SpatialEntity entity;
    entity.id = editor_.nextObjectName(prefix);
    entity.kind = EntityKind::Furniture;
    entity.dynamic = false;
    entity.editorType = prefix;
    entity.closedBounds = {
        {point.x - halfSize.x, point.y, point.z - halfSize.z},
        {point.x + halfSize.x, point.y + halfSize.y * 2.0,
         point.z + halfSize.z},
    };
    EditorMesh mesh = primitiveMesh(primitive, entity.closedBounds);
    entity.controlVertices = std::move(mesh.vertices);
    entity.controlEdges = std::move(mesh.edges);
    entity.controlFaces = std::move(mesh.faces);
    editor_.placeComponent(std::move(entity));
}

bool EditorApplication::placeManagedTool(const Aabb& bounds) {
    if (!managed() || readOnly()) return false;
    const auto& status = editor_.status();
    if (status.tool == EditorTool::Zones) {
        Zone zone;
        zone.id = editor_.nextObjectName("zone");
        zone.bounds = bounds;
        editor_.setLightZone(std::move(zone));
    } else if (status.tool == EditorTool::Components
               && status.componentPreset == ComponentPreset::Camera) {
        CameraDefinition camera;
        camera.id = editor_.nextObjectName("camera");
        camera.position = (bounds.min + bounds.max) * 0.5;
        camera.frustumBounds = {
            {camera.position.x - 3.0, bounds.min.y - 2.5, camera.position.z},
            {camera.position.x + 3.0, bounds.max.y + 0.5, camera.position.z + 6.0},
        };
        editor_.setCameraDefinition(std::move(camera));
    } else {
        return false;
    }
    invalidateRenderFrame();
    return true;
}

void EditorApplication::placeComponent(const Vec3& point) {
    const ComponentPreset preset = editor_.status().componentPreset;
    auto component = componentAt(editor_.nextObjectName(toString(preset)), preset, point);
    if (!placeManagedTool(component.closedBounds)) {
        editor_.placeComponent(std::move(component));
    }
}

std::optional<std::size_t> EditorApplication::pathInsertionIndex() const {
    const auto& status = editor_.status();
    if (readOnly() || !status.selection || status.simulationPlaying) return std::nullopt;
    const auto current = store_.snapshot();
    const auto person = current.world->entities.find(*status.selection);
    if (person == current.world->entities.end() || person->second.kind != EntityKind::Person
        || person->second.locked || !person->second.personPath) return std::nullopt;
    const auto& keys = person->second.personPath->keyframes;
    const auto next = std::lower_bound(keys.begin(), keys.end(), status.playbackTimeNs,
        [](const auto& key, std::int64_t time) { return key.atNs < time; });
    if (next == keys.begin() || next == keys.end() || next->atNs == status.playbackTimeNs) {
        return std::nullopt;
    }
    return static_cast<std::size_t>(next - keys.begin());
}

std::optional<std::size_t> EditorApplication::insertPathKeyframe() {
    const auto index = pathInsertionIndex();
    if (!index) return std::nullopt;
    const auto current = store_.snapshot();
    const auto& person = current.world->entities.at(*editor_.status().selection);
    const auto time = editor_.status().playbackTimeNs;
    const detail::PersonMotion original(person);
    const auto pose = original.at(time);
    const Vec3 anchor = detail::personAnchor(person);
    PersonPath path = *person.personPath;
    path.keyframes.insert(path.keyframes.begin() + static_cast<std::ptrdiff_t>(*index),
        PersonPathKeyframe{time, pose.position - anchor, pose.gazeDirection});
    auto preview = person;
    preview.personPath = path;
    // A nearly opposite pair can choose a different plane of rotation after
    // a split. Check both new arcs against playback before touching history.
    const detail::PersonMotion split(preview);
    for (const auto sample : {std::midpoint(path.keyframes[*index - 1].atNs, time),
                              std::midpoint(time, path.keyframes[*index + 1].atNs)}) {
        if (distance(original.at(sample).gazeDirection, split.at(sample).gazeDirection) > 1e-8) {
            throw std::invalid_argument(
                "Inserting here would change the gaze during this turn. Move closer to the middle and try again.");
        }
    }
    editor_.setPersonPath(person.id, std::move(path));
    invalidateRenderFrame();
    return index;
}

void EditorApplication::appendPathPoint(const Vec3& point) {
    const auto& selection = editor_.status().selection;
    if (!selection) return;
    const WorldSnapshot current = store_.snapshot();
    const auto found = current.world->entities.find(*selection);
    if (found == current.world->entities.end()
        || found->second.kind != EntityKind::Person) {
        return;
    }
    if (found->second.personPath
        && personPathDuration(*found->second.personPath)
            > std::numeric_limits<std::int64_t>::max() - 1'000'000'000LL) {
        throw std::runtime_error("The person path cannot fit another one-second step.");
    }
    const std::int64_t nextTime =
        std::max<std::int64_t>(
            editor_.status().playbackTimeNs,
            found->second.personPath
                && !found->second.personPath->keyframes.empty()
                ? found->second.personPath->keyframes.back().atNs
                    + 1'000'000'000LL
                : 0);
    editor_.appendPersonPathKeyframe(
        *selection,
        nextTime,
        point,
        found->second.gazeDirection);
}

void EditorApplication::primaryAction(
    EditorPoint viewportPoint,
    bool additive) {
    const EditorTool tool = editor_.status().tool;
    if (readOnly() && tool != EditorTool::Select) return;
    const std::optional<EditorPickResult> picked = pick(viewportPoint);
    if (tool == EditorTool::Select
        || tool == EditorTool::Knife) {
        editor_.setSelection(
            picked
                ? std::optional<std::string>{picked->objectId}
                : std::nullopt);
    } else if (tool == EditorTool::Erase) {
        if (picked && picked->voxel) {
            editor_.eraseVoxel(*picked->voxel);
        } else if (picked) {
            editor_.setSelection(picked->objectId);
            editor_.deleteSelection();
        }
    } else if (tool == EditorTool::Paint && picked && picked->voxel) {
        editor_.paintVoxel(
            *picked->voxel,
            SemanticClass::Fixture);
    } else {
        std::optional<Vec3> point =
            picked ? std::optional<Vec3>{picked->worldPoint}
                   : groundPoint(viewportPoint);
        if (point) {
            if (tool == EditorTool::Add) {
                placePrimitive(*point);
            } else if (tool == EditorTool::Components) {
                placeComponent(*point);
            } else if (tool == EditorTool::Zones) {
                const ComponentPreset previous =
                    editor_.status().componentPreset;
                SpatialEntity zone;
                zone.id = editor_.nextObjectName("light-zone");
                zone.kind = EntityKind::LightZone;
                zone.dynamic = false;
                zone.editorType = "light-zone";
                zone.closedBounds = {
                    {point->x - 0.75, point->y, point->z - 0.75},
                    {point->x + 0.75, point->y + 1.5, point->z + 0.75},
                };
                if (placeManagedTool(zone.closedBounds)) return;
                const EditorMesh mesh = boxMesh(zone.closedBounds);
                zone.controlVertices = mesh.vertices;
                zone.controlEdges = mesh.edges;
                zone.controlFaces = mesh.faces;
                editor_.placeComponent(std::move(zone));
                editor_.setComponentPreset(previous);
            } else if (tool == EditorTool::Path) {
                appendPathPoint(*point);
            } else if (tool == EditorTool::Paint) {
                editor_.addVoxel(*point, SemanticClass::Fixture);
            }
        }
    }
    static_cast<void>(additive);
    invalidateRenderFrame();
}

void EditorApplication::setVoxelInstancing(bool enabled) {
    if (voxelInstancing_ == enabled) return;
    voxelInstancing_ = enabled;
    cachedFrame_.reset();
    renderedWorld_.reset();
    invalidateRenderFrame();
}

const EditorSceneFrame& EditorApplication::renderFrame() {
    const WorldSnapshot current = store_.snapshot();
    const auto& status = editor_.status();
    const auto& camera = editor_.camera();
    const bool hasSelection = status.selection || !status.selectedVertexRefs.empty();
    const bool sceneChanged = renderFrameDirty_
        || !cachedFrame_
        || renderedWorld_ != current.world
        || cachedFrame_->playbackTimeNs != status.playbackTimeNs
        || cachedSelectionMode_ != status.selectionMode
        || cachedSelection_ != status.selection
        || cachedSelectedElement_ != status.selectedElement
        || cachedSelectedVertexCount_ != status.selectedVertexRefs.size();
    const bool poseChanged = !cachedFrame_
        || !samePoseVector(cachedFrame_->cameraOrigin, camera.position)
        || !samePoseVector(cachedFrame_->camera.rotationEulerDegrees, camera.rotationEulerDegrees);
    if (sceneChanged || poseChanged
        || cachedFrame_->viewportWidth != viewportWidth_
        || cachedFrame_->viewportHeight != viewportHeight_
        || cachedFrame_->camera.horizontalFovDegrees != camera.horizontalFovDegrees
        || cachedFrame_->camera.nearM != camera.nearM
        || cachedFrame_->camera.farM != camera.farM) {
        // Selection highlights and live evidence can change independently
        // of the immutable world and simulation clock.
        const bool projectionOnly = !sceneChanged && !poseChanged && !hasSelection && !liveRuntime_;
        rebuildRenderFrame(current, projectionOnly);
        renderedWorld_ = current.world;
        cachedSelectionMode_ = status.selectionMode;
        cachedSelection_ = status.selection;
        cachedSelectedElement_ = status.selectedElement;
        cachedSelectedVertexCount_ = status.selectedVertexRefs.size();
    }
    return *cachedFrame_;
}

void EditorApplication::invalidateRenderFrame() {
    renderFrameDirty_ = true;
}

void EditorApplication::resetLighting() {
    lighting_.reset();
}

void EditorApplication::refreshLighting(const WorldSnapshot& current) {
    // Surface and person-path validation still runs in a partially built scene.
    if (current.world->entities.empty() && current.world->surfaces.empty()) {
        resetLighting();
        return;
    }
    const std::int64_t playbackTimeNs =
        std::max<std::int64_t>(
            0, editor_.status().playbackTimeNs);
    // Labels and managed configuration can change without changing any
    // input to the synthetic preview. Keep its history across those edits.
    if (lighting_ && lighting_->world != current.world
        && lighting_->world->voxels.sharesStorageWith(current.world->voxels)
        && lighting_->world->entities == current.world->entities
        && lighting_->world->surfaces == current.world->surfaces) {
        if (lighting_->people) lighting_->people = detail::PlaybackPeople(*current.world);
        lighting_->world = current.world;
    }
    if (!lighting_ || lighting_->world != current.world) {
        bool person = false;
        bool zone = false;
        for (const auto& [id, entity] : current.world->entities) {
            if (!entity.active) continue;
            person |= entity.kind == EntityKind::Person;
            zone |= entity.kind == EntityKind::LightZone;
            if (person && zone) break;
        }
        // With no observer or no target, occluders cannot affect a preview.
        // The initial off states still belong to the current synthetic zones.
        lighting_ = std::make_unique<LightingPreview>(current.world, person && zone);
    } else if (playbackTimeNs < lighting_->timeNs) {
        lighting_->engine.resetTimeline();
        lighting_->timeNs = -1;
    }
    if (!lighting_->people || lighting_->timeNs == playbackTimeNs) return;

    auto& engine = lighting_->engine;
    const auto process = [&](std::int64_t ns) {
        const Millis at = static_cast<Millis>(ns / 1'000'000LL);
        // processFrame advances earlier deadlines and settles this timestamp
        // after incorporating the new observations.
        engine.processFrameInPlace(at, lighting_->people->observations(engine.world(), ns));
        lighting_->timeNs = ns;
    };

    // A seek may cross the last sighting of a zone. Replay the same fixed
    // path ticks as the scenario transport before evaluating the final pose.
    // Editor zones turn on immediately and authored observations are standing,
    // so only the longest off delay plus its preceding tick can affect now.
    constexpr auto step = TimelineTransport::kStepNs;
    if (editor_.status().playbackDurationNs > 0
        && (lighting_->timeNs < 0 || playbackTimeNs - lighting_->timeNs > step)) {
        Millis delay = 0;
        for (const auto& [id, zone] : engine.world().zones) {
            delay = std::max(delay, zone.offDelayMs);
        }
        const std::int64_t earliest = std::max<std::int64_t>(
            0, playbackTimeNs - delay * 1'000'000LL - step);
        const auto firstTick = std::max(
            earliest / step, lighting_->timeNs < 0 ? 0 : lighting_->timeNs / step + 1);
        const auto targetMs = playbackTimeNs / 1'000'000LL;
        for (auto tick = firstTick; tick <= playbackTimeNs / step; ++tick) {
            const std::int64_t ns = tick * step;
            if (ns / 1'000'000LL >= targetMs) break;
            process(ns);
        }
    }
    process(playbackTimeNs);
}

void EditorApplication::rebuildRenderFrame(
    const WorldSnapshot& current, bool projectionOnly) {
    refreshLighting(current);
    if (!cachedFrame_) cachedFrame_.emplace();
    EditorSceneFrame& frame = *cachedFrame_;
    // Compact voxel instances are anchor-relative and transformed by GPU push
    // constants, so they survive both camera rotation and local movement
    // (re-anchoring only beyond 256 m to protect float precision in large worlds).
    constexpr double kVoxelReanchorDistanceM = 256.0;
    const bool sameOrigin = samePoseVector(frame.cameraOrigin, editor_.camera().position);
    const bool sameRotation = samePoseVector(
        frame.camera.rotationEulerDegrees, editor_.camera().rotationEulerDegrees);
    const bool sameVoxels = renderedWorld_
        && renderedWorld_->voxels.sharesStorageWith(current.world->voxels);
    const bool reuseVoxelInstances = voxelInstancing_ && sameVoxels
        && frame.voxelInstances
        && distance(frame.voxelAnchor, editor_.camera().position) <= kVoxelReanchorDistanceM;
    const bool reuseGrid = sameVoxels && sameOrigin;
    const bool staticBatch = reuseGrid && sameRotation
        && frame.triangles.size() == voxelTriangles_ && frame.lines.size() == gridAndVoxelLines_;
    if (renderedWorld_ != current.world) faceTriangles_.clear();
    renderedWorld_.reset(); // Never reuse a partially rebuilt frame after an exception.
    frame.version = nextFrameVersion_++;
    frame.worldRevision = current.revision;
    frame.playbackTimeNs = editor_.status().playbackTimeNs;
    frame.viewportWidth = viewportWidth_;
    frame.viewportHeight = viewportHeight_;
    frame.camera = editor_.camera();
    frame.cameraOrigin = frame.camera.position;
    // Fast path: when only viewport/projection changed and there are no screen-projected
    // overlays to recompute, keep every vertex and instance intact.
    if (projectionOnly && frame.overlays.empty()) {
        renderedWorld_ = current.world;
        renderFrameDirty_ = false;
        return;
    }
    if (reuseGrid) {
        frame.triangles.resize(voxelTriangles_);
        frame.lines.resize(gridAndVoxelLines_);
    } else {
        frame.triangles.clear();
        frame.lines.clear();
        appendGridAndVoxels(
            frame, current.world->voxels, voxelInstancing_, cutawayEnabled_,
            reuseVoxelInstances, hasTranslucentVoxels_);
        if (!reuseVoxelInstances) {
            frame.voxelBatchVersion = frame.voxelInstances ? frame.version : 0;
        }
        voxelTriangles_ = frame.triangles.size();
        gridAndVoxelLines_ = frame.lines.size();
    }
    frame.overlays.clear();
    if (lighting_) frame.lightZoneStates = lighting_->engine.lightStates();
    else frame.lightZoneStates.clear();
    // An event can advance the live configuration before the operator has
    // reviewed the new geometry. Never map those coordinates onto old walls.
    frame.liveRuntime.reset();
    if (runtimeCurrent() && !managedWorldReloadRequired_ && !dirty()
        && (!managedBaseRevision_ || liveRuntime_->worldRevision == *managedBaseRevision_)) {
        frame.liveRuntime = liveRuntime_;
    }
    frame.managedReadOnly = readOnly();
    frame.runtimeResyncRequired = runtimeResyncRequired_;

    const std::optional<std::string>& selection =
        editor_.status().selection;
    std::map<std::string, std::vector<std::uint16_t>>
        selectedVerticesByEntity;
    for (const EditorVertexRef& reference :
         editor_.status().selectedVertexRefs) {
        selectedVerticesByEntity[reference.entityId].push_back(
            reference.vertexIndex);
    }
    const std::vector<std::uint16_t> noSelectedVertices;
    const bool fillDerivedFaces =
        editor_.status().selectionMode
        != EditorSelectionMode::Object;
    for (const auto& [id, surface] : current.world->surfaces) {
        if (!surface.active
            || surface.vertices.size() < 3) {
            continue;
        }
        const bool hidden =
            editorObjectHidden(*current.world, id);
        std::vector<std::array<std::uint16_t, 2>> surfaceEdges;
        std::vector<std::vector<std::uint16_t>> surfaceFaces;
        if (surface.vertices.size()
            <= std::numeric_limits<std::uint16_t>::max()) {
            surfaceEdges.reserve(surface.vertices.size());
            std::vector<std::uint16_t> face;
            face.reserve(surface.vertices.size());
            for (std::size_t index = 0;
                 index < surface.vertices.size(); ++index) {
                face.push_back(static_cast<std::uint16_t>(index));
                surfaceEdges.push_back({
                    static_cast<std::uint16_t>(index),
                    static_cast<std::uint16_t>(
                        (index + 1) % surface.vertices.size()),
                });
            }
            surfaceFaces.push_back(std::move(face));
        }
        const auto selectedVertices =
            selectedVerticesByEntity.find(id);
        const std::vector<std::uint16_t>& selectedForSurface =
            selectedVertices == selectedVerticesByEntity.end()
            ? noSelectedVertices : selectedVertices->second;
        const bool objectSelected =
            !hidden && selection && *selection == id
            && selectedForSurface.empty();
        appendMesh(
            frame, surface.vertices, surfaceEdges, surfaceFaces, &id,
            hidden
                ? hiddenReferenceColor(
                    semanticColor(surface.semantic))
                : semanticColor(surface.semantic),
            objectSelected,
            fillDerivedFaces && !hidden,
            hidden ? noSelectedVertices : selectedForSurface);
    }
    const auto cutaway = cutawayObjects();
    const auto* floor = cutawayEnabled_ ? singleFloor(*current.world) : nullptr;
    for (const auto& [id, entity] : current.world->entities) {
        if (!entity.active || cutaway.contains(id)) continue;
        const bool hidden =
            editorObjectHidden(*current.world, id);
        const auto selectedVertices =
            selectedVerticesByEntity.find(id);
        const std::vector<std::uint16_t>& selectedForEntity =
            selectedVertices == selectedVerticesByEntity.end()
            ? noSelectedVertices : selectedVertices->second;
        const bool objectSelected =
            !hidden && selection && *selection == id
            && selectedForEntity.empty();
        const auto lightStateEntry = frame.lightZoneStates.find(id);
        const LightState lightState =
            lightStateEntry == frame.lightZoneStates.end()
            ? LightState::Off : lightStateEntry->second;
        const EditorRgba baseColor =
            entity.kind == EntityKind::LightZone
            ? lightZoneColor(lightState)
            : entityColor(entity);
        const EditorRgba color = hidden
            ? hiddenReferenceColor(baseColor) : baseColor;
        const std::string* staticKey = entity.kind == EntityKind::Person ? nullptr : &id;
        const auto& entitySelectedVerts = hidden ? noSelectedVertices : selectedForEntity;
        const SpatialEntity* entityMaterial = hidden ? nullptr : &entity;
        // Static control meshes (parameter == 0, non-person) require no copy or transform.
        if (entity.kind != EntityKind::Person && entity.parameter == 0.0
            && !entity.controlVertices.empty()) {
            appendMesh(
                frame,
                entity.controlVertices, entity.controlEdges, entity.controlFaces,
                staticKey, color, objectSelected,
                fillDerivedFaces && !hidden, entitySelectedVerts, entityMaterial);
        } else {
            const EditorMesh evaluated = evaluatedEntityMesh(
                entity, editor_.status().playbackTimeNs);
            appendMesh(
                frame,
                evaluated.vertices, evaluated.edges, evaluated.faces,
                staticKey, color, objectSelected,
                fillDerivedFaces && !hidden, entitySelectedVerts, entityMaterial);
        }
        if (cutawayEnabled_ && !hidden
            && (entity.kind == EntityKind::Person || entity.kind == EntityKind::Camera)) {
            const Aabb bounds = evaluatedEntityBounds(
                entity, editor_.status().playbackTimeNs);
            const Vec3 center = bounds.center();
            if (floor && entity.kind == EntityKind::Camera
                && floor->min.x <= center.x && center.x <= floor->max.x
                && floor->min.z <= center.z && center.z <= floor->max.z
                && floor->max.y < bounds.min.y) {
                // A ground reference makes the sensor's mounting height
                // legible without inventing a camera frustum.
                const Vec3 foot{center.x, floor->max.y + 0.018, center.z};
                const Vec3 dash{0.0, (bounds.min.y - foot.y) / 24, 0.0};
                for (int i = 0; i < 24; i += 2) {
                    appendSceneLine(
                        frame, foot + dash * i, foot + dash * (i + 1), kCamera);
                }
                appendHorizontalDiamond(frame, foot, 0.10, kCamera);
            }
            if (const auto anchor = projectOverlayPoint(frame, {
                    center.x, bounds.max.y, center.z})) {
                frame.overlays.push_back({
                    EditorOverlayKind::Text, *anchor, {}, 0.0F, 1.0F,
                    baseColor, id, id,
                });
            }
        }
        if (entity.kind == EntityKind::LightZone && !hidden) {
            const Aabb bounds = evaluatedEntityBounds(
                entity, editor_.status().playbackTimeNs);
            const bool outputActive =
                lightOutputActive(lightState);
            const EditorRgba outline = outputActive
                ? kZoneOnEdge
                : lightState == LightState::PendingOn
                    ? kZonePending
                    : EditorRgba{75, 151, 174, 205};
            appendBoxOutline(frame, bounds, outline);
            if (outputActive) {
                const Vec3 beacon{
                    bounds.center().x,
                    bounds.max.y + 0.08,
                    bounds.center().z,
                };
                appendHorizontalDiamond(
                    frame, beacon, 0.22, kZoneOnEdge);
                appendSceneLine(
                    frame,
                    beacon,
                    beacon + Vec3{0.0, 0.34, 0.0},
                    kZoneOnEdge);
            }
            const auto labelPosition = projectOverlayPoint(
                frame,
                {
                    bounds.center().x,
                    bounds.max.y + (outputActive ? 0.48 : 0.18),
                    bounds.center().z,
                });
            if (labelPosition) {
                frame.overlays.push_back({
                    EditorOverlayKind::Text,
                    *labelPosition,
                    {},
                    0.0F,
                    1.0F,
                    outline,
                    lightZoneStateLabel(lightState) + "  |  " + id,
                    id,
                });
            }
        }
    }

    if (current.world->propertyBoundary) {
        const PropertyBoundary& boundary =
            *current.world->propertyBoundary;
        Section outline;
        outline.polygon = boundary.polygon;
        outline.minY = boundary.minY;
        outline.maxY = boundary.maxY;
        appendSectionPrism(
            frame, outline,
            boundary.confirmed
                ? EditorRgba{231, 238, 246, 155}
                : kUnconfirmedSection);
    }
    for (const auto& [id, portal] : current.world->portals) {
        const EditorRgba color = portal.confirmed
            ? EditorRgba{103, 232, 174, 220}
            : kUnconfirmedSection;
        appendBoxOutline(frame, portal.bounds, color);
        const Vec3 center = portal.bounds.center();
        appendHorizontalDiamond(frame, center, 0.12, color);
        if (const auto label = projectOverlayPoint(
                frame, center + Vec3{0.0, 0.22, 0.0})) {
            frame.overlays.push_back({
                EditorOverlayKind::Text,
                *label,
                {},
                0.0F,
                1.0F,
                color,
                "PORTAL " + id + "  |  "
                    + portal.fromSectionId + " -> "
                    + (portal.toSectionId.empty()
                           ? "OFF-PROPERTY"
                           : portal.toSectionId),
            });
        }
    }
    // Merge in authored map order without changing the live overlay order.
    // The frame owns the immutable runtime snapshot for the lifetime of these views.
    std::vector<std::string_view> liveZoneIds;
    if (frame.liveRuntime && !current.world->lightZones.empty()) {
        liveZoneIds.reserve(frame.liveRuntime->zones.size());
        for (const auto& zone : frame.liveRuntime->zones) liveZoneIds.emplace_back(zone.id);
        std::sort(liveZoneIds.begin(), liveZoneIds.end());
    }
    auto liveZone = liveZoneIds.begin();
    for (const auto& [id, zone] : current.world->lightZones) {
        while (liveZone != liveZoneIds.end() && *liveZone < id) ++liveZone;
        if (liveZone != liveZoneIds.end() && *liveZone == id) continue;
        const EditorRgba color = zone.confirmed
            ? EditorRgba{75, 151, 174, 205}
            : kUnconfirmedSection;
        appendBoxOutline(frame, zone.bounds, color);
        if (const auto label = projectOverlayPoint(
                frame,
                zone.bounds.center()
                    + Vec3{
                        0.0,
                        zone.bounds.max.y
                            - zone.bounds.center().y + 0.2,
                        0.0,
                    })) {
            frame.overlays.push_back({
                EditorOverlayKind::Text,
                *label,
                {},
                0.0F,
                1.0F,
                color,
                "AUTHORED ZONE " + id,
            });
        }
    }
    if (!frame.liveRuntime) {
        for (const auto& [id, section] : current.world->sections) {
            const EditorRgba color = !section.confirmed
                ? kUnconfirmedSection
                : section.coverage == SectionCoverage::Blind
                    ? kBlindSection : kCoveredSection;
            appendSectionPrism(frame, section, color);
            Vec3 labelWorld = polygonCenter(section);
            labelWorld.y += 0.16;
            if (const auto label =
                    projectOverlayPoint(frame, labelWorld)) {
                frame.overlays.push_back({
                    EditorOverlayKind::Text,
                    *label,
                    {},
                    0.0F,
                    1.0F,
                    color,
                    (section.name.empty() ? id : section.name)
                        + "  |  " + toString(section.coverage),
                });
            }
        }
        for (const auto& [id, camera] :
             current.world->cameraDefinitions) {
            appendBoxOutline(frame, camera.frustumBounds, kCamera);
            const EditorMesh bounds = boxMesh(camera.frustumBounds);
            for (const Vec3& corner : bounds.vertices) {
                appendSceneLine(
                    frame, camera.position, corner, kCamera);
            }
            appendHorizontalDiamond(
                frame, camera.position, 0.16, kCamera);
            if (const auto label = projectOverlayPoint(
                    frame,
                    camera.position + Vec3{0.0, 0.25, 0.0})) {
                frame.overlays.push_back({
                    EditorOverlayKind::Text,
                    *label,
                    {},
                    0.0F,
                    1.0F,
                    kCamera,
                    "AUTHORED CAMERA " + id + "  |  "
                        + toString(camera.calibration),
                });
            }
        }
    }

    // The direct sight feed has its own writer, geometry and expiry checks.
    if (const auto* sight = localSight()) {
        for (const auto& ray : sight->zones) {
            if (!current.world->lightZones.contains(ray.zoneId)
                || !ray.origin || !ray.target || ray.state == "empty") continue;
            const auto color = ray.state == "clear" ? kLiveTrack
                : ray.state == "blocked" ? kLiveCameraOffline : kLiveCameraDegraded;
            appendHorizontalDiamond(frame, *ray.origin, 0.08, color);
            if (ray.reflection) {
                appendSceneLine(frame, *ray.origin, *ray.reflection, color);
                appendHorizontalDiamond(frame, *ray.reflection, 0.06, color);
            }
            appendSceneLine(frame, ray.reflection.value_or(*ray.origin), *ray.target, color);
            appendHorizontalDiamond(frame, *ray.target, 0.08, color);
            if (const auto label = projectOverlayPoint(frame, *ray.origin)) {
                frame.overlays.push_back({
                    EditorOverlayKind::Text, *label, {}, 0.0F, 1.0F, color,
                    "SIGHT  |  " + ray.zoneId + "  |  " + ray.state
                        + (ray.blockerId.empty() ? "" : "  |  " + ray.blockerId),
                });
            }
        }
    }

    if (frame.liveRuntime) {
        const EditorLiveRuntimeSnapshot& live = *frame.liveRuntime;
        std::map<std::string, const EditorLiveSectionState*>
            liveSections;
        for (const EditorLiveSectionState& section : live.sections) {
            liveSections[section.id] = &section;
        }
        for (const auto& [id, section] : current.world->sections) {
            const auto runtime = liveSections.find(id);
            const EditorLiveSectionState* state =
                runtime == liveSections.end() ? nullptr : runtime->second;
            const SectionCoverage coverage =
                state && state->coverage ? *state->coverage : section.coverage;
            // Confidence in a count cannot confirm drafted geometry.
            const bool confirmed = section.confirmed;
            EditorRgba color = !confirmed
                ? kUnconfirmedSection
                : coverage == SectionCoverage::Blind
                    ? kBlindSection : kCoveredSection;
            appendSectionPrism(frame, section, color);
            Vec3 labelWorld = polygonCenter(section);
            labelWorld.y += 0.16;
            if (const auto label =
                    projectOverlayPoint(frame, labelWorld)) {
                std::ostringstream text;
                text << (state && !state->displayName.empty()
                             ? state->displayName : section.name)
                     << "  |  "
                     << (coverage == SectionCoverage::Blind
                             ? "BLIND" : toString(coverage));
                if (!confirmed) text << "  |  UNCONFIRMED";
                if (state) {
                    text << "  |  PEOPLE " << state->occupancyCount;
                    if (state->uncertainCount.value_or(0) > 0) {
                        text << " (" << *state->uncertainCount << " UNCERTAIN)";
                    }
                    if (state->coverageUncertain.value_or(false)) {
                        text << "  |  COVERAGE UNCERTAIN";
                    } else if (state->uncertain.value_or(false)
                               && state->uncertainCount.value_or(0) == 0) {
                        text << "  |  UNCERTAIN";
                    }
                }
                frame.overlays.push_back({
                    EditorOverlayKind::Text,
                    *label,
                    {},
                    0.0F,
                    1.0F,
                    color,
                    text.str(),
                });
            }
        }

        const auto liveCameras = cameraReports(*current.world, live);
        for (const auto& [id, camera] :
             current.world->cameraDefinitions) {
            const auto runtime = liveCameras.find(id);
            const EditorLiveCameraState* state =
                runtime == liveCameras.end() ? nullptr : runtime->second;
            const EditorCameraHealth health = state
                ? state->health : EditorCameraHealth::Unknown;
            const EditorRgba color = cameraHealthColor(health);
            appendBoxOutline(frame, camera.frustumBounds, color);
            const EditorMesh bounds = boxMesh(camera.frustumBounds);
            for (const Vec3& corner : bounds.vertices) {
                appendSceneLine(frame, camera.position, corner, color);
            }
            appendHorizontalDiamond(
                frame, camera.position, 0.16, color);
            if (const auto label = projectOverlayPoint(
                    frame, camera.position + Vec3{0.0, 0.25, 0.0})) {
                std::ostringstream text;
                if (state) {
                    text << (state->displayName.empty() ? state->id : state->displayName)
                         << "  |  " << cameraHealthLabel(health)
                         << "  |  " << (state->calibrated ? "CALIBRATED" : "UNCALIBRATED");
                } else {
                    text << id << "  |  "
                         << (runtime == liveCameras.end() ? "NO REPORT" : "BINDING CONFLICT");
                }
                if (state && state->reprojectionErrorPixels) {
                    text << "  |  " << std::fixed
                         << std::setprecision(2)
                         << *state->reprojectionErrorPixels << " px";
                }
                if (state && state->cloudInferenceActive.value_or(false)) {
                    text << "  |  CLOUD PROCESSING";
                }
                frame.overlays.push_back({
                    EditorOverlayKind::Text,
                    *label,
                    {},
                    0.0F,
                    1.0F,
                    color,
                    text.str(),
                });
            }
        }

        for (const EditorLiveTrack& track : live.tracks) {
            appendHorizontalDiamond(
                frame, track.position, 0.18, kLiveTrack);
            appendSceneLine(
                frame,
                track.position,
                track.position + Vec3{0.0, 1.7, 0.0},
                kLiveTrack);
            appendSceneLine(
                frame,
                track.position + Vec3{0.0, 1.45, 0.0},
                track.position + Vec3{0.0, 1.45, 0.0}
                    + normalized(track.gaze) * 0.65,
                kLiveTrack);
            if (const auto label = projectOverlayPoint(
                    frame,
                    track.position + Vec3{0.0, 1.9, 0.0})) {
                std::ostringstream text;
                text << "TRACK " << track.id
                     << "  |  " << toString(track.posture)
                     << "  |  " << std::fixed << std::setprecision(0)
                     << track.confidence * 100.0 << "%";
                frame.overlays.push_back({
                    EditorOverlayKind::Text,
                    *label,
                    {},
                    0.0F,
                    1.0F,
                    kLiveTrack,
                    text.str(),
                });
            }
        }

        for (const EditorLiveZoneState& zone : live.zones) {
            const auto authored = current.world->lightZones.find(zone.id);
            if (authored == current.world->lightZones.end()) continue;
            const EditorRgba color =
                zone.active ? kZoneOnEdge : lightZoneColor(zone.transition);
            appendBoxOutline(frame, authored->second.bounds, color);
            const Vec3 labelWorld =
                authored->second.bounds.center()
                + Vec3{0.0,
                       (authored->second.bounds.max.y
                        - authored->second.bounds.center().y)
                           + 0.2,
                       0.0};
            if (const auto label =
                    projectOverlayPoint(frame, labelWorld)) {
                frame.overlays.push_back({
                    EditorOverlayKind::Text,
                    *label,
                    {},
                    0.0F,
                    1.0F,
                    color,
                    std::string(zone.active ? "ZONE ACTIVE" : "ZONE IDLE")
                        + "  |  " + zone.id
                        + "  |  "
                        + activationReasonsLabel(zone.reasons),
                });
            }
        }
    }

    bool drewPathPlot = false;
    for (const auto& [id, entity] : current.world->entities) {
        if (!entity.active
            || entity.kind != EntityKind::Person
            || !entity.personPath
            || editorObjectHidden(*current.world, id)) {
            continue;
        }
        const bool emphasized =
            selection && *selection == id;
        if (!emphasized) {
            continue;
        }
        appendPersonPathPlot(frame, entity, emphasized);
        drewPathPlot = true;
    }
    if (drewPathPlot) {
        frame.overlays.push_back({
            EditorOverlayKind::Text,
            {
                16.0F,
                static_cast<float>(
                    std::max(32, frame.viewportHeight - 28)),
            },
            {},
            0.0F,
            1.0F,
            {155, 190, 207, 255},
            "PATH DENSITY  |  Close, warm marks show slower movement",
        });
    }

    if (managedTarget_) {
        std::ostringstream status;
        status << "HOME " << managedTarget_->homeId << "  |  ";
        if (managedWorldReloadRequired_) {
            status << "NEWER WORLD - REVIEW IN FILE MENU";
        } else if (runtimeResyncRequired_) {
            status << "SEQUENCE GAP - RESYNC REQUIRED";
        } else if (!liveRuntime_) {
            status << "WAITING FOR LIVE STATE";
        } else {
            if (!runtimeCurrent()) status << "LAST KNOWN  |  ";
            status << "EVENT " << liveRuntime_->eventSequence
                   << "  |  WORLD " << liveRuntime_->worldRevision
                   << "  |  CONFIG " << liveRuntime_->configRevision
                   << "  |  "
                   << (runtimeCurrent()
                           ? "EDGE ONLINE"
                           : liveRuntime_->cloudReachable
                               ? "CLOUD ONLINE" : "OFFLINE");
        }
        if (readOnly()) status << "  |  READ ONLY";
        if (liveRuntime_ && !frame.liveRuntime) status << "  |  LIVE OVERLAYS PAUSED";
        frame.overlays.push_back({
            EditorOverlayKind::Text,
            {16.0F, 38.0F},
            {},
            0.0F,
            1.0F,
            readOnly()
                ? kLiveCameraOffline : kLiveCameraOnline,
            status.str(),
        });
    }
    // A grid-only draw can also survive an unrelated world edit. Require
    // both frames to be free of extra vertices, including live sight lines.
    if (!projectionOnly && (!staticBatch
        || frame.triangles.size() != voxelTriangles_ || frame.lines.size() != gridAndVoxelLines_)) {
        frame.vertexBatchVersion = frame.version;
    }
    renderFrameDirty_ = false;
}

std::pair<Vec3, Vec3> editorViewSegment(
    const EditorCamera& camera,
    const Vec3& direction) {
    const auto [nearDistance, farDistance] = cameraRayRange(camera, direction);
    return {
        camera.position + direction * nearDistance,
        camera.position + direction * farDistance,
    };
}

} // namespace lumen
