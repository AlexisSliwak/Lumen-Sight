#include "lumen/editor_app.hpp"

#include <algorithm>
#include <bit>
#include <cmath>
#include <limits>
#include <numbers>
#include <sstream>
#include <stdexcept>
#include <utility>

namespace lumen {

namespace {

constexpr EditorRgba kStructure{91, 132, 163, 255};
constexpr EditorRgba kFurniture{90, 155, 151, 255};
constexpr EditorRgba kDoor{64, 190, 184, 255};
constexpr EditorRgba kWindow{99, 216, 255, 190};
constexpr EditorRgba kMirror{144, 180, 214, 210};
constexpr EditorRgba kCamera{255, 174, 94, 255};
constexpr EditorRgba kPerson{103, 232, 174, 255};
constexpr EditorRgba kZoneOff{57, 113, 137, 150};
constexpr EditorRgba kSelected{255, 174, 94, 255};
constexpr EditorRgba kEdge{34, 54, 73, 255};
constexpr EditorRgba kGrid{39, 58, 75, 255};
constexpr EditorRgba kAxisX{244, 104, 116, 255};
constexpr EditorRgba kAxisY{103, 232, 174, 255};
constexpr EditorRgba kAxisZ{90, 150, 255, 255};

Vec3 crossProduct(const Vec3& left, const Vec3& right) {
    return {
        left.y * right.z - left.z * right.y,
        left.z * right.x - left.x * right.z,
        left.x * right.y - left.y * right.x,
    };
}

EditorRgba entityColor(const SpatialEntity& entity) {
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

EditorRgba hiddenReferenceColor(EditorRgba color) {
    color.a = std::min<std::uint8_t>(color.a, 72);
    return color;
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
    bool selected) {
    for (const std::vector<std::uint16_t>& face : mesh.faces) {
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
        if (edge[0] >= mesh.vertices.size()
            || edge[1] >= mesh.vertices.size()) {
            continue;
        }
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
    : EditorApplication(defaultEditorHome()) {}

EditorApplication::EditorApplication(SpatialWorld initialWorld)
    : store_(std::move(initialWorld)),
      editor_(store_),
      savedRevision_(store_.snapshot().revision) {}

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

bool EditorApplication::dirty() const {
    return store_.snapshot().revision != savedRevision_;
}

std::string EditorApplication::windowTitle() const {
    std::ostringstream title;
    title << "Light Engine - Spatial Twin Editor - ";
    if (projectPath_.empty()) {
        title << "Default Home";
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
    return title.str();
}

const std::string& EditorApplication::lastError() const {
    return lastError_;
}

void EditorApplication::newDefaultHome() {
    store_.reset(defaultEditorHome());
    editor_.worldReloaded();
    projectPath_.clear();
    savedRevision_ = store_.snapshot().revision;
    lastError_.clear();
    clearInput();
    invalidateRenderFrame();
}

bool EditorApplication::openProject(const std::filesystem::path& path) {
    try {
        SpatialWorld world = WorldProjectStore::load(path);
        store_.reset(std::move(world));
        editor_.worldReloaded();
        projectPath_ = path;
        savedRevision_ = store_.snapshot().revision;
        lastError_.clear();
        clearInput();
        invalidateRenderFrame();
        return true;
    } catch (const std::exception& error) {
        lastError_ = error.what();
        return false;
    }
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
        savedRevision_ = store_.snapshot().revision;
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

std::optional<EditorPickResult> EditorApplication::pick(
    EditorPoint viewportPoint) const {
    const auto [origin, direction] = viewportRay(viewportPoint);
    const WorldSnapshot current = store_.snapshot();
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
        if (!entity.active) continue;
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

void EditorApplication::rebuildRenderFrame() {
    const WorldSnapshot current = store_.snapshot();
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

    constexpr int gridRadius = 20;
    for (int offset = -gridRadius; offset <= gridRadius; ++offset) {
        const EditorRgba color = offset == 0
            ? EditorRgba{52, 76, 95, 255} : kGrid;
        frame.lines.push_back({{
            sceneVertex(
                {static_cast<double>(offset), 0.0, -gridRadius},
                frame.cameraOrigin, color),
            sceneVertex(
                {static_cast<double>(offset), 0.0, gridRadius},
                frame.cameraOrigin, color),
        }});
        frame.lines.push_back({{
            sceneVertex(
                {-gridRadius, 0.0, static_cast<double>(offset)},
                frame.cameraOrigin, color),
            sceneVertex(
                {gridRadius, 0.0, static_cast<double>(offset)},
                frame.cameraOrigin, color),
        }});
    }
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

    const std::optional<std::string>& selection =
        editor_.status().selection;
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
        appendMesh(
            frame, mesh,
            hidden
                ? hiddenReferenceColor(
                    semanticColor(surface.semantic))
                : semanticColor(surface.semantic),
            !hidden && selection && *selection == id);
    }
    for (const auto& [id, entity] : current.world->entities) {
        if (!entity.active) continue;
        const bool hidden =
            editorObjectHidden(*current.world, id);
        appendMesh(
            frame,
            evaluatedEntityMesh(
                entity, editor_.status().playbackTimeNs),
            hidden
                ? hiddenReferenceColor(entityColor(entity))
                : entityColor(entity),
            !hidden && selection && *selection == id);
    }

    frame.overlays.push_back({
        EditorOverlayKind::Text,
        {16.0F, 16.0F},
        {},
        0.0F,
        1.0F,
        {132, 151, 171, 255},
        "WASD + QE fly  |  MMB look  |  wheel FOV",
    });
    renderFrameDirty_ = false;
}

} // namespace lumen
