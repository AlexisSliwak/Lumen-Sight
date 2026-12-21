#include "lumen/editor_app.hpp"

#include <algorithm>
#include <bit>
#include <cctype>
#include <cmath>
#include <iomanip>
#include <limits>
#include <map>
#include <numbers>
#include <sstream>
#include <stdexcept>
#include <string_view>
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

std::string cameraHealthLabel(EditorCameraHealth health) {
    switch (health) {
    case EditorCameraHealth::Discovering: return "DISCOVERING";
    case EditorCameraHealth::Connecting: return "CONNECTING";
    case EditorCameraHealth::Online: return "ONLINE";
    case EditorCameraHealth::Degraded: return "DEGRADED";
    case EditorCameraHealth::Offline: return "OFFLINE";
    case EditorCameraHealth::AuthenticationError: return "AUTH ERROR";
    }
    return "OFFLINE";
}

EditorRgba cameraHealthColor(EditorCameraHealth health) {
    switch (health) {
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
    return kLiveCameraOffline;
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
            {},
            true,
        });
    }
}

bool rayAabb(
    const Vec3& origin,
    const Vec3& direction,
    const Aabb& bounds,
    double& distance) {
    double minimum = 0.0;
    double maximum = std::numeric_limits<double>::infinity();
    const std::array<double, 3> origins{origin.x, origin.y, origin.z};
    const std::array<double, 3> directions{
        direction.x, direction.y, direction.z,
    };
    const std::array<double, 3> boundsMinimum{
        bounds.min.x, bounds.min.y, bounds.min.z,
    };
    const std::array<double, 3> boundsMaximum{
        bounds.max.x, bounds.max.y, bounds.max.z,
    };
    for (std::size_t axis = 0; axis < 3; ++axis) {
        if (std::abs(directions[axis]) < 1e-12) {
            if (origins[axis] < boundsMinimum[axis]
                || origins[axis] > boundsMaximum[axis]) {
                return false;
            }
            continue;
        }
        double first =
            (boundsMinimum[axis] - origins[axis]) / directions[axis];
        double second =
            (boundsMaximum[axis] - origins[axis]) / directions[axis];
        if (first > second) std::swap(first, second);
        minimum = std::max(minimum, first);
        maximum = std::min(maximum, second);
        if (maximum < minimum) return false;
    }
    distance = minimum;
    return std::isfinite(distance) && distance >= 0.0;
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

void appendBox(
    EditorSceneFrame& frame,
    const Aabb& bounds,
    EditorRgba color,
    bool selected) {
    const EditorMesh mesh = boxMesh(bounds);
    for (const std::vector<std::uint16_t>& face : mesh.faces) {
        if (face.size() < 3) continue;
        const Vec3 normal = normalized(crossProduct(
            mesh.vertices[face[1]] - mesh.vertices[face[0]],
            mesh.vertices[face[2]] - mesh.vertices[face[0]]));
        const double directional =
            0.62 + 0.22 * std::abs(normal.y)
            + 0.16 * std::max(0.0, normal.z);
        const EditorRgba faceColor = shade(color, directional);
        for (std::size_t index = 1; index + 1 < face.size(); ++index) {
            frame.triangles.push_back({{
                sceneVertex(
                    mesh.vertices[face[0]], frame.cameraOrigin, faceColor),
                sceneVertex(
                    mesh.vertices[face[index]], frame.cameraOrigin, faceColor),
                sceneVertex(
                    mesh.vertices[face[index + 1]],
                    frame.cameraOrigin, faceColor),
            }});
        }
    }
    for (const auto& edge : mesh.edges) {
        EditorRgba edgeColor = selected ? kSelected : kEdge;
        if (!selected && color.a < 255) {
            edgeColor.a = color.a;
        }
        frame.lines.push_back({{
            sceneVertex(
                mesh.vertices[edge[0]], frame.cameraOrigin,
                edgeColor),
            sceneVertex(
                mesh.vertices[edge[1]], frame.cameraOrigin,
                edgeColor),
        }});
    }
}

void appendMesh(
    EditorSceneFrame& frame,
    const EditorMesh& mesh,
    EditorRgba color,
    bool objectSelected,
    bool fillDerivedFaces,
    const std::vector<std::uint16_t>& selectedVertices,
    const SpatialEntity* material = nullptr) {
    const bool wall = material && isWall(*material);
    const bool zone = material && material->kind == EntityKind::LightZone;
    const EditorDerivedSelection derived =
        deriveMeshSelection(mesh, selectedVertices);
    for (std::size_t faceIndex = 0;
         faceIndex < mesh.faces.size(); ++faceIndex) {
        const std::vector<std::uint16_t>& face =
            mesh.faces[faceIndex];
        if (face.size() < 3) continue;
        if (std::any_of(
                face.begin(), face.end(),
                [&](std::uint16_t index) {
                    return index >= mesh.vertices.size();
                })) {
            continue;
        }
        const Vec3 normal = normalized(crossProduct(
            mesh.vertices[face[1]] - mesh.vertices[face[0]],
            mesh.vertices[face[2]] - mesh.vertices[face[0]]));
        const double directional =
            0.62 + 0.22 * std::abs(normal.y)
            + 0.16 * std::max(0.0, normal.z);
        const bool faceSelected =
            fillDerivedFaces
            && std::binary_search(
                derived.faces.begin(), derived.faces.end(),
                faceIndex);
        const EditorRgba faceColor = shade(
            faceSelected ? kSelectedFace : color,
            directional);
        // Give walls a darker base and keep the top of a light volume
        // transparent enough to see through when looking down into it.
        const auto vertex = [&](std::uint16_t i) {
            const Vec3& position = mesh.vertices[i];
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
        for (std::size_t index = 1; index + 1 < face.size(); ++index) {
            frame.triangles.push_back({{
                vertex(face[0]), vertex(face[index]), vertex(face[index + 1]),
            }});
        }
    }
    for (std::size_t edgeIndex = 0;
         edgeIndex < mesh.edges.size(); ++edgeIndex) {
        const auto& edge = mesh.edges[edgeIndex];
        if (edge[0] >= mesh.vertices.size()
            || edge[1] >= mesh.vertices.size()) {
            continue;
        }
        const bool edgeSelected =
            objectSelected
            || std::binary_search(
                derived.edges.begin(), derived.edges.end(),
                edgeIndex);
        EditorRgba edgeColor = edgeSelected ? kSelected : kEdge;
        if (!edgeSelected && color.a < 255) {
            edgeColor.a = color.a;
        }
        frame.lines.push_back({{
            sceneVertex(
                mesh.vertices[edge[0]], frame.cameraOrigin,
                edgeColor),
            sceneVertex(
                mesh.vertices[edge[1]], frame.cameraOrigin,
                edgeColor),
        }});
    }
}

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
    if (homeId.empty() || homeId.size() > 128) {
        throw std::invalid_argument(
            "--home requires a non-empty home identifier");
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

std::string EditorApplication::windowTitle() const {
    std::ostringstream title;
    title << "LumenSight Editor - ";
    if (managedTarget_) {
        title << managedTarget_->homeId;
    } else if (projectPath_.empty()) {
        title << (isRecoveredDraft() ? "Recovered draft" : "Demo home");
    } else {
        try {
            const std::u8string filename =
                projectPath_.filename().u8string();
            title.write(
                reinterpret_cast<const char*>(filename.data()),
                static_cast<std::streamsize>(filename.size()));
        } catch (const std::filesystem::filesystem_error&) {
            title << "Layout";
        }
    }
    if (dirty()) title << " *";
    if (readOnly()) title << " [READ ONLY]";
    return title.str();
}

const std::string& EditorApplication::lastError() const {
    return lastError_;
}

void EditorApplication::attachManagedHome(EditorManagedTarget target) {
    managedTarget_ = validateEditorManagedTarget(
        std::move(target.homeId), std::move(target.endpoint));
    liveRuntime_.reset();
    runtimeResyncRequired_ = false;
    managedWorldReloadRequired_ = false;
    invalidateRenderFrame();
}

void EditorApplication::detachManagedHome() {
    managedTarget_.reset();
    liveRuntime_.reset();
    runtimeResyncRequired_ = false;
    managedWorldReloadRequired_ = false;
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
            || (!liveRuntime_->cloudReachable
                && !liveRuntime_->edgeReachable));
}

bool EditorApplication::runtimeResyncRequired() const {
    return runtimeResyncRequired_;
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
    if (liveRuntime_
        && snapshot->eventSequence <= liveRuntime_->eventSequence
        && !runtimeResyncRequired_) {
        return EditorRuntimeIngestResult::IgnoredStale;
    }
    if (liveRuntime_
        && (snapshot->worldRevision < liveRuntime_->worldRevision
            || snapshot->configRevision
                < liveRuntime_->configRevision)) {
        runtimeResyncRequired_ = true;
        invalidateRenderFrame();
        return EditorRuntimeIngestResult::NeedsResync;
    }
    liveRuntime_ =
        std::make_shared<const EditorLiveRuntimeSnapshot>(*snapshot);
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
    if (event.state->eventSequence != event.sequence) {
        runtimeResyncRequired_ = true;
        invalidateRenderFrame();
        return EditorRuntimeIngestResult::NeedsResync;
    }
    if (!liveRuntime_ || runtimeResyncRequired_) {
        runtimeResyncRequired_ = true;
        invalidateRenderFrame();
        return EditorRuntimeIngestResult::NeedsResync;
    }
    if (event.sequence <= liveRuntime_->eventSequence) {
        return EditorRuntimeIngestResult::IgnoredStale;
    }
    if (event.sequence != liveRuntime_->eventSequence + 1
        || event.state->worldRevision < liveRuntime_->worldRevision
        || event.state->configRevision < liveRuntime_->configRevision) {
        runtimeResyncRequired_ = true;
        invalidateRenderFrame();
        return EditorRuntimeIngestResult::NeedsResync;
    }
    liveRuntime_ =
        std::make_shared<const EditorLiveRuntimeSnapshot>(*event.state);
    invalidateRenderFrame();
    return EditorRuntimeIngestResult::Applied;
}

void EditorApplication::setRuntimeConnectivity(
    bool cloudReachable,
    bool edgeReachable) {
    if (!managedTarget_) return;
    EditorLiveRuntimeSnapshot updated;
    if (liveRuntime_) updated = *liveRuntime_;
    else updated.homeId = managedTarget_->homeId;
    if (updated.cloudReachable == cloudReachable
        && updated.edgeReachable == edgeReachable
        && liveRuntime_) {
        return;
    }
    updated.cloudReachable = cloudReachable;
    updated.edgeReachable = edgeReachable;
    liveRuntime_ =
        std::make_shared<const EditorLiveRuntimeSnapshot>(
            std::move(updated));
    invalidateRenderFrame();
}

void EditorApplication::newDefaultHome() {
    store_.reset(defaultEditorHome());
    demoWorld_ = store_.snapshot().world;
    cutawayEnabled_ = false;
    editor_.worldReloaded();
    lightingEngine_.reset();
    lightingWorldRevision_ =
        std::numeric_limits<std::uint64_t>::max();
    lightingTimeNs_ = -1;
    lightingStates_.clear();
    projectPath_.clear();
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
            const std::filesystem::path parent =
                path.parent_path();
            const std::string extension =
                path.extension().string();
            const std::string base = extension.empty()
                ? path.filename().string()
                : path.stem().string();
            std::size_t suffix = 1;
            do {
                const std::string discriminator =
                    suffix == 1
                    ? "-v3"
                    : "-v3-" + std::to_string(suffix);
                openedPath = parent
                    / (base + discriminator + extension);
                ++suffix;
            } while (
                std::filesystem::exists(openedPath)
                || std::filesystem::exists(
                    openedPath.string() + ".importing"));
            WorldProjectStore::importAsV3(path, openedPath);
            importedFrom = path;
        }
        SpatialWorld world = WorldProjectStore::load(openedPath);
        store_.reset(std::move(world));
        editor_.worldReloaded();
        lightingEngine_.reset();
        lightingWorldRevision_ =
            std::numeric_limits<std::uint64_t>::max();
        lightingTimeNs_ = -1;
        lightingStates_.clear();
        projectPath_ = std::move(openedPath);
        cutawayEnabled_ = false;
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

bool EditorApplication::saveDraft(
    const std::filesystem::path& path) {
    try {
        if (!projectPath_.empty()
            && std::filesystem::exists(path)
            && std::filesystem::equivalent(projectPath_, path)) {
            throw std::runtime_error(
                "Choose a separate draft outside the saved property.");
        }
        WorldProjectStore::save(path, store_.snapshot());
        lastError_.clear();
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
    savedWorld_.reset();
    legacyImportSource_.reset();
    return true;
}

bool EditorApplication::saveProject() {
    if (projectPath_.empty()) {
        lastError_ = "Choose a project folder before saving";
        return false;
    }
    return saveProjectAs(projectPath_);
}

bool EditorApplication::saveProjectAs(
    const std::filesystem::path& path) {
    try {
        WorldProjectStore::save(path, store_.snapshot());
        projectPath_ = path;
        legacyImportSource_.reset();
        savedWorld_ = store_.snapshot().world;
        lastError_.clear();
        return true;
    } catch (const std::exception& error) {
        lastError_ = error.what();
        return false;
    }
}

void EditorApplication::acceptManagedSave(
    const std::filesystem::path& cachedProjectPath) {
    if (!managedTarget_) {
        throw std::logic_error(
            "Only a managed editor session can accept a remote save");
    }
    if (cachedProjectPath.empty()) {
        throw std::invalid_argument(
            "Managed editor cache path must not be empty");
    }
    projectPath_ = cachedProjectPath;
    savedWorld_ = store_.snapshot().world;
    managedWorldReloadRequired_ = false;
    lastError_.clear();
}

void EditorApplication::requireManagedWorldReload() {
    if (!managedTarget_) return;
    runtimeResyncRequired_ = true;
    managedWorldReloadRequired_ = true;
    invalidateRenderFrame();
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
    const std::optional<std::string>& selection =
        editor_.status().selection;
    if (selection) {
        editor_.setObjectHidden(*selection, true);
        invalidateRenderFrame();
    }
}

void EditorApplication::showAllHidden() {
    const WorldSnapshot current = store_.snapshot();
    std::vector<std::string> hidden;
    for (const auto& [id, entity] : current.world->entities) {
        static_cast<void>(entity);
        if (editorObjectHidden(*current.world, id)) hidden.push_back(id);
    }
    for (const auto& [id, surface] : current.world->surfaces) {
        static_cast<void>(surface);
        if (editorObjectHidden(*current.world, id)) hidden.push_back(id);
    }
    for (const std::string& id : hidden) {
        editor_.setObjectHidden(id, false);
    }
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
        changed = true;
    }
    if (changed) invalidateRenderFrame();
}

void EditorApplication::resizeViewport(int width, int height) {
    width = std::max(1, width);
    height = std::max(1, height);
    if (width != viewportWidth_ || height != viewportHeight_) {
        viewportWidth_ = width;
        viewportHeight_ = height;
        invalidateRenderFrame();
    }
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
    const WorldSnapshot current = store_.snapshot();
    const auto cutaway = cutawayObjects();
    std::optional<EditorPickResult> closest;
    const auto consider = [&](const std::string& id, const Aabb& bounds) {
        if (editorObjectHidden(*current.world, id)) return;
        double distance{};
        if (!rayAabb(origin, direction, bounds, distance)) return;
        if (!closest || distance < closest->distance) {
            closest = EditorPickResult{
                id, origin + direction * distance, distance,
            };
        }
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
    for (const auto& [key, voxel] : current.world->voxels) {
        if (voxel.occupancy < 0.5F) continue;
        double distance{};
        if (!rayAabb(origin, direction, voxelBounds(key), distance)) {
            continue;
        }
        if (!closest || distance < closest->distance) {
            std::ostringstream id;
            id << "voxel:" << key.chunk.x << ':' << key.chunk.y << ':'
               << key.chunk.z << ':' << key.localIndex;
            closest = EditorPickResult{
                id.str(), origin + direction * distance, distance,
            };
        }
    }
    return closest;
}

std::optional<Vec3> EditorApplication::groundPoint(
    EditorPoint viewportPoint) const {
    const auto [origin, direction] = viewportRay(viewportPoint);
    if (std::abs(direction.y) < 1e-9) return std::nullopt;
    const double distance = -origin.y / direction.y;
    if (distance <= 0.0 || distance > editor_.camera().farM) {
        return std::nullopt;
    }
    return origin + direction * distance;
}

std::string EditorApplication::nextObjectName(
    const std::string& prefix) {
    const WorldSnapshot current = store_.snapshot();
    for (;;) {
        const std::string candidate =
            prefix + '-' + std::to_string(nextObjectId_++);
        if (!current.world->entities.contains(candidate)
            && !current.world->surfaces.contains(candidate)) {
            return candidate;
        }
    }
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
    entity.id = nextObjectName(prefix);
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

void EditorApplication::placeComponent(const Vec3& point) {
    const ComponentPreset preset = editor_.status().componentPreset;
    editor_.placeComponent(componentAt(
        nextObjectName(toString(preset)), preset, point));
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
    const std::optional<EditorPickResult> picked = pick(viewportPoint);
    if (tool == EditorTool::Select
        || tool == EditorTool::Knife) {
        editor_.setSelection(
            picked
                ? std::optional<std::string>{picked->objectId}
                : std::nullopt);
    } else if (tool == EditorTool::Erase) {
        if (picked && picked->objectId.starts_with("voxel:")) {
            const auto [origin, direction] = viewportRay(viewportPoint);
            const Vec3 sample =
                origin + direction * (picked->distance + 0.001);
            editor_.eraseVoxel(addressFor(
                sample, editor_.status().precision).key);
        } else if (picked) {
            editor_.setSelection(picked->objectId);
            editor_.deleteSelection();
        }
    } else if (tool == EditorTool::Paint && picked) {
        const auto [origin, direction] = viewportRay(viewportPoint);
        const Vec3 sample =
            origin + direction * (picked->distance + 0.001);
        editor_.paintVoxel(
            addressFor(sample, editor_.status().precision).key,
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
                zone.id = nextObjectName("light-zone");
                zone.kind = EntityKind::LightZone;
                zone.dynamic = false;
                zone.editorType = "light-zone";
                zone.closedBounds = {
                    {point->x - 0.75, point->y, point->z - 0.75},
                    {point->x + 0.75, point->y + 1.5, point->z + 0.75},
                };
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

std::uint64_t EditorApplication::cameraHash() const {
    const EditorCamera& camera = editor_.camera();
    std::uint64_t result = 1469598103934665603ULL;
    const auto combine = [&result](double value) {
        result ^= std::bit_cast<std::uint64_t>(value);
        result *= 1099511628211ULL;
    };
    combine(camera.position.x);
    combine(camera.position.y);
    combine(camera.position.z);
    combine(camera.rotationEulerDegrees.x);
    combine(camera.rotationEulerDegrees.y);
    combine(camera.rotationEulerDegrees.z);
    combine(camera.horizontalFovDegrees);
    result ^= static_cast<std::uint64_t>(
        static_cast<std::uint32_t>(viewportWidth_));
    result *= 1099511628211ULL;
    result ^= static_cast<std::uint64_t>(
        static_cast<std::uint32_t>(viewportHeight_));
    return result;
}

const EditorSceneFrame& EditorApplication::renderFrame() {
    const WorldSnapshot current = store_.snapshot();
    const std::uint64_t currentCameraHash = cameraHash();
    if (renderFrameDirty_
        || !cachedFrame_
        || cachedFrame_->worldRevision != current.revision
        || cachedFrame_->playbackTimeNs
            != editor_.status().playbackTimeNs
        || cachedCameraHash_ != currentCameraHash) {
        rebuildRenderFrame();
        cachedCameraHash_ = currentCameraHash;
    }
    return *cachedFrame_;
}

void EditorApplication::invalidateRenderFrame() {
    renderFrameDirty_ = true;
}

void EditorApplication::refreshLighting(
    const WorldSnapshot& current) {
    const std::int64_t playbackTimeNs =
        std::max<std::int64_t>(
            0, editor_.status().playbackTimeNs);
    const bool rebuild =
        !lightingEngine_
        || lightingWorldRevision_ != current.revision
        || playbackTimeNs < lightingTimeNs_;
    if (rebuild) {
        lightingEngine_ = std::make_unique<SpatialEngine>(
            visibilityWorldForSpatial(*current.world));
        lightingWorldRevision_ = current.revision;
        lightingTimeNs_ = -1;
        lightingStates_.clear();
    }
    if (lightingTimeNs_ == playbackTimeNs) return;

    const auto process = [&](std::int64_t ns) {
        const Millis at = static_cast<Millis>(ns / 1'000'000LL);
        if (lightingTimeNs_ >= 0) {
            static_cast<void>(lightingEngine_->advanceBefore(at));
        }
        static_cast<void>(lightingEngine_->processFrame(
            at, detectedPersonObservations(
                *current.world, lightingEngine_->world(), ns)));
        static_cast<void>(lightingEngine_->settleAt(at));
        lightingTimeNs_ = ns;
    };

    // A seek may cross the last sighting of a zone. Replay the same fixed
    // path ticks as the scenario transport before evaluating the final pose.
    // Editor zones turn on immediately and authored observations are standing,
    // so only the longest off delay plus its preceding tick can affect now.
    constexpr auto step = TimelineTransport::kStepNs;
    if (editor_.status().playbackDurationNs > 0
        && (lightingTimeNs_ < 0 || playbackTimeNs - lightingTimeNs_ > step)) {
        Millis delay = 0;
        for (const auto& [id, zone] : lightingEngine_->world().zones) {
            delay = std::max(delay, zone.offDelayMs);
        }
        const std::int64_t earliest = std::max<std::int64_t>(
            0, playbackTimeNs - delay * 1'000'000LL - step);
        const auto firstTick = std::max(
            earliest / step, lightingTimeNs_ < 0 ? 0 : lightingTimeNs_ / step + 1);
        const auto targetMs = playbackTimeNs / 1'000'000LL;
        for (auto tick = firstTick; tick <= playbackTimeNs / step; ++tick) {
            const std::int64_t ns = tick * step;
            if (ns / 1'000'000LL >= targetMs) break;
            process(ns);
        }
    }
    process(playbackTimeNs);
    lightingStates_ = lightingEngine_->lightStates();
}

void EditorApplication::rebuildRenderFrame() {
    const WorldSnapshot current = store_.snapshot();
    refreshLighting(current);
    if (!cachedFrame_) cachedFrame_.emplace();
    EditorSceneFrame& frame = *cachedFrame_;
    frame.version = nextFrameVersion_++;
    frame.worldRevision = current.revision;
    frame.playbackTimeNs = editor_.status().playbackTimeNs;
    frame.viewportWidth = viewportWidth_;
    frame.viewportHeight = viewportHeight_;
    frame.camera = editor_.camera();
    frame.cameraOrigin = frame.camera.position;
    // Camera motion and playback rebuild this frame at up to the fixed 120 Hz
    // input rate. Reuse the geometric batch storage so those steady updates do
    // not repeatedly return and reacquire the same large heap blocks.
    frame.triangles.clear();
    frame.lines.clear();
    frame.overlays.clear();
    frame.lightZoneStates = lightingStates_;
    frame.liveRuntime = liveRuntime_;
    frame.managedReadOnly = readOnly();
    frame.runtimeResyncRequired = runtimeResyncRequired_;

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
    if (!cutawayEnabled_) {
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
    for (const auto& [key, voxel] : current.world->voxels) {
        if (voxel.occupancy < 0.5F) continue;
        appendBox(
            frame, voxelBounds(key), semanticColor(voxel.semantic), false);
    }
    for (const auto& [id, surface] : current.world->surfaces) {
        if (!surface.active
            || surface.vertices.size() < 3) {
            continue;
        }
        const bool hidden =
            editorObjectHidden(*current.world, id);
        EditorMesh mesh;
        mesh.vertices = surface.vertices;
        if (surface.vertices.size()
            <= std::numeric_limits<std::uint16_t>::max()) {
            std::vector<std::uint16_t> face;
            face.reserve(surface.vertices.size());
            for (std::size_t index = 0;
                 index < surface.vertices.size(); ++index) {
                face.push_back(static_cast<std::uint16_t>(index));
                mesh.edges.push_back({
                    static_cast<std::uint16_t>(index),
                    static_cast<std::uint16_t>(
                        (index + 1) % surface.vertices.size()),
                });
            }
            mesh.faces.push_back(std::move(face));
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
            frame, mesh,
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
        const auto lightStateEntry =
            lightingStates_.find(id);
        const LightState lightState =
            lightStateEntry == lightingStates_.end()
            ? LightState::Off : lightStateEntry->second;
        const EditorRgba baseColor =
            entity.kind == EntityKind::LightZone
            ? lightZoneColor(lightState)
            : entityColor(entity);
        appendMesh(
            frame,
            evaluatedEntityMesh(
                entity, editor_.status().playbackTimeNs),
            hidden
                ? hiddenReferenceColor(baseColor)
                : baseColor,
            objectSelected,
            fillDerivedFaces && !hidden,
            hidden ? noSelectedVertices : selectedForEntity,
            hidden ? nullptr : &entity);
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
    for (const auto& [id, zone] : current.world->lightZones) {
        const bool hasLiveZone =
            liveRuntime_
            && std::any_of(
                liveRuntime_->zones.begin(),
                liveRuntime_->zones.end(),
                [&](const EditorLiveZoneState& state) {
                    return state.id == id;
                });
        if (hasLiveZone) continue;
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
    if (!liveRuntime_) {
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

    if (liveRuntime_) {
        const EditorLiveRuntimeSnapshot& live = *liveRuntime_;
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
                state ? state->coverage : section.coverage;
            const bool confirmed =
                state ? state->confirmed : section.confirmed;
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
                    if (state->uncertainCount != 0) {
                        text << " (" << state->uncertainCount
                             << " UNCERTAIN)";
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

        std::map<std::string, const EditorLiveCameraState*> liveCameras;
        for (const EditorLiveCameraState& camera : live.cameras) {
            liveCameras[camera.id] = &camera;
        }
        for (const auto& [id, camera] :
             current.world->cameraDefinitions) {
            const auto runtime = liveCameras.find(id);
            const EditorLiveCameraState* state =
                runtime == liveCameras.end() ? nullptr : runtime->second;
            const EditorCameraHealth health = state
                ? state->health : EditorCameraHealth::Offline;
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
                text << (state && !state->displayName.empty()
                             ? state->displayName : id)
                     << "  |  " << cameraHealthLabel(health)
                     << "  |  "
                     << (state && state->calibrated
                             ? "CALIBRATED" : "UNCALIBRATED");
                if (state && state->reprojectionErrorPixels) {
                    text << "  |  " << std::fixed
                         << std::setprecision(2)
                         << *state->reprojectionErrorPixels << " px";
                }
                if (state && state->cloudInferenceEnabled) {
                    text << "  |  CLOUD FALLBACK";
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
        if (runtimeResyncRequired_) {
            status << "SEQUENCE GAP - RESYNC REQUIRED";
        } else if (!liveRuntime_) {
            status << "WAITING FOR LIVE STATE";
        } else {
            status << "EVENT " << liveRuntime_->eventSequence
                   << "  |  WORLD " << liveRuntime_->worldRevision
                   << "  |  CONFIG " << liveRuntime_->configRevision
                   << "  |  "
                   << (liveRuntime_->edgeReachable
                           ? "EDGE ONLINE"
                           : liveRuntime_->cloudReachable
                               ? "CLOUD ONLINE" : "OFFLINE");
        }
        if (readOnly()) status << "  |  READ ONLY";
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
    renderFrameDirty_ = false;
}

} // namespace lumen
