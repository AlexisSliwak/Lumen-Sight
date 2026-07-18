#include "lumen/editor.hpp"

#include <algorithm>
#include <array>
#include <iomanip>
#include <limits>
#include <sstream>
#include <stdexcept>

namespace lumen {

std::string toString(EditorTool value) {
    switch (value) {
    case EditorTool::Select: return "select";
    case EditorTool::Add: return "add";
    case EditorTool::Erase: return "erase";
    case EditorTool::Paint: return "paint";
    case EditorTool::Components: return "components";
    case EditorTool::Zones: return "zones";
    }
    return "unknown";
}

std::string toString(DisplayMode value) {
    switch (value) {
    case DisplayMode::Voxels: return "voxels";
    case DisplayMode::Smooth: return "smooth";
    }
    return "unknown";
}

std::string toString(EditorSelectionMode value) {
    switch (value) {
    case EditorSelectionMode::Object: return "object";
    case EditorSelectionMode::Vertex: return "vertex";
    case EditorSelectionMode::Edge: return "edge";
    case EditorSelectionMode::Face: return "face";
    }
    return "unknown";
}

std::string toString(EditorPrimitive value) {
    switch (value) {
    case EditorPrimitive::Box: return "box";
    case EditorPrimitive::Wall: return "wall";
    case EditorPrimitive::Slab: return "slab";
    }
    return "unknown";
}

std::string toString(ComponentPreset value) {
    switch (value) {
    case ComponentPreset::HingedDoor: return "hinged door";
    case ComponentPreset::SlidingDoor: return "sliding door";
    case ComponentPreset::Window: return "window";
    case ComponentPreset::Mirror: return "mirror";
    case ComponentPreset::Furniture: return "furniture";
    case ComponentPreset::Camera: return "camera";
    }
    return "unknown";
}

Aabb boundsForVertices(const std::vector<Vec3>& vertices) {
    if (vertices.empty()) {
        throw std::invalid_argument("Editable mesh requires vertices");
    }
    Vec3 minimum = vertices.front();
    Vec3 maximum = vertices.front();
    for (const Vec3& vertex : vertices) {
        if (!finite(vertex)) {
            throw std::invalid_argument("Editable mesh vertices must be finite");
        }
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
    return {minimum, maximum};
}

EditorMesh boxMesh(const Aabb& bounds) {
    EditorMesh mesh;
    mesh.vertices.reserve(8);
    for (int corner = 0; corner < 8; ++corner) {
        mesh.vertices.push_back({
            (corner & 1) != 0 ? bounds.max.x : bounds.min.x,
            (corner & 2) != 0 ? bounds.max.y : bounds.min.y,
            (corner & 4) != 0 ? bounds.max.z : bounds.min.z,
        });
    }
    mesh.edges = {
        {0, 1}, {0, 2}, {0, 4}, {1, 3}, {1, 5}, {2, 3},
        {2, 6}, {3, 7}, {4, 5}, {4, 6}, {5, 7}, {6, 7},
    };
    mesh.faces = {
        {0, 2, 6, 4}, {1, 5, 7, 3},
        {0, 4, 5, 1}, {2, 3, 7, 6},
        {0, 1, 3, 2}, {4, 6, 7, 5},
    };
    return mesh;
}

EditorCameraBasis cameraBasis(const EditorCamera& camera) {
    constexpr double radians = 3.14159265358979323846 / 180.0;
    const double pitch = camera.rotationEulerDegrees.x * radians;
    const double yaw = camera.rotationEulerDegrees.y * radians;
    const Vec3 forward{
        std::sin(yaw) * std::cos(pitch),
        std::sin(pitch),
        std::cos(yaw) * std::cos(pitch),
    };
    const Vec3 right{std::cos(yaw), 0.0, -std::sin(yaw)};
    const Vec3 up{
        -std::sin(yaw) * std::sin(pitch),
        std::cos(pitch),
        -std::cos(yaw) * std::sin(pitch),
    };
    return {right, up, forward};
}

bool clipSegmentToCameraDepth(
    const EditorCamera& camera,
    Vec3& start,
    Vec3& end) {
    const EditorCameraBasis basis = cameraBasis(camera);
    const Vec3 originalStart = start;
    const Vec3 span = end - start;
    const double startDepth = dot(originalStart - camera.position, basis.forward);
    const double endDepth = dot(end - camera.position, basis.forward);
    const double depthSpan = endDepth - startDepth;
    if (std::abs(depthSpan) <= 1e-12) {
        return startDepth >= camera.nearM && startDepth <= camera.farM;
    }

    double first = (camera.nearM - startDepth) / depthSpan;
    double second = (camera.farM - startDepth) / depthSpan;
    if (first > second) std::swap(first, second);
    const double enter = std::max(0.0, first);
    const double exit = std::min(1.0, second);
    if (enter > exit) return false;
    start = originalStart + span * enter;
    end = originalStart + span * exit;
    return true;
}

bool clipSegmentToCameraFrustum(
    const EditorCamera& camera,
    double viewportAspectRatio,
    Vec3& start,
    Vec3& end) {
    if (!std::isfinite(viewportAspectRatio) || viewportAspectRatio <= 0.0) {
        throw std::invalid_argument("Viewport aspect ratio must be positive");
    }
    constexpr double radians = 3.14159265358979323846 / 180.0;
    const double horizontalTangent =
        std::tan(camera.horizontalFovDegrees * radians * 0.5);
    const double verticalTangent = horizontalTangent / viewportAspectRatio;
    const EditorCameraBasis basis = cameraBasis(camera);
    const auto cameraPoint = [&](const Vec3& point) {
        const Vec3 relative = point - camera.position;
        return Vec3{
            dot(relative, basis.right),
            dot(relative, basis.up),
            dot(relative, basis.forward),
        };
    };
    const Vec3 first = cameraPoint(start);
    const Vec3 second = cameraPoint(end);
    const std::array<std::pair<double, double>, 6> planes{{
        {first.z - camera.nearM, second.z - camera.nearM},
        {camera.farM - first.z, camera.farM - second.z},
        {first.x + first.z * horizontalTangent,
         second.x + second.z * horizontalTangent},
        {-first.x + first.z * horizontalTangent,
         -second.x + second.z * horizontalTangent},
        {first.y + first.z * verticalTangent,
         second.y + second.z * verticalTangent},
        {-first.y + first.z * verticalTangent,
         -second.y + second.z * verticalTangent},
    }};

    double enter = 0.0;
    double exit = 1.0;
    for (const auto& [atStart, atEnd] : planes) {
        constexpr double boundaryEpsilon = 1e-9;
        const double startValue = std::abs(atStart) <= boundaryEpsilon
            ? 0.0 : atStart;
        const double endValue = std::abs(atEnd) <= boundaryEpsilon
            ? 0.0 : atEnd;
        const bool startOutside = startValue < 0.0;
        const bool endOutside = endValue < 0.0;
        if (startOutside && endOutside) return false;
        if (startOutside == endOutside) continue;
        const double amount = startValue / (startValue - endValue);
        if (startOutside) enter = std::max(enter, amount);
        else exit = std::min(exit, amount);
        if (enter > exit) return false;
    }

    const Vec3 originalStart = start;
    const Vec3 span = end - start;
    start = originalStart + span * enter;
    end = originalStart + span * exit;
    return true;
}

std::vector<Vec3> clipPolygonToCameraDepth(
    const EditorCamera& camera,
    const std::vector<Vec3>& vertices) {
    const EditorCameraBasis basis = cameraBasis(camera);
    const auto depth = [&](const Vec3& point) {
        return dot(point - camera.position, basis.forward);
    };
    const auto clipPlane = [&](const std::vector<Vec3>& input,
                               double boundary,
                               bool keepGreater) {
        std::vector<Vec3> output;
        if (input.empty()) return output;
        output.reserve(input.size() + 2);
        Vec3 previous = input.back();
        double previousDepth = depth(previous);
        bool previousInside = keepGreater
            ? previousDepth >= boundary
            : previousDepth <= boundary;
        for (const Vec3& current : input) {
            const double currentDepth = depth(current);
            const bool currentInside = keepGreater
                ? currentDepth >= boundary
                : currentDepth <= boundary;
            if (currentInside != previousInside) {
                const double denominator = currentDepth - previousDepth;
                if (std::abs(denominator) > 1e-12) {
                    const double amount =
                        (boundary - previousDepth) / denominator;
                    output.push_back(previous + (current - previous) * amount);
                }
            }
            if (currentInside) output.push_back(current);
            previous = current;
            previousDepth = currentDepth;
            previousInside = currentInside;
        }
        return output;
    };

    const std::vector<Vec3> nearClipped =
        clipPlane(vertices, camera.nearM, true);
    return clipPlane(nearClipped, camera.farM, false);
}

std::vector<Vec3> clipPolygonToCameraFrustum(
    const EditorCamera& camera,
    double viewportAspectRatio,
    const std::vector<Vec3>& vertices) {
    if (!std::isfinite(viewportAspectRatio) || viewportAspectRatio <= 0.0) {
        throw std::invalid_argument("Viewport aspect ratio must be positive");
    }
    constexpr double radians = 3.14159265358979323846 / 180.0;
    const double horizontalTangent =
        std::tan(camera.horizontalFovDegrees * radians * 0.5);
    const double verticalTangent = horizontalTangent / viewportAspectRatio;
    const EditorCameraBasis basis = cameraBasis(camera);
    const auto cameraPoint = [&](const Vec3& point) {
        const Vec3 relative = point - camera.position;
        return Vec3{
            dot(relative, basis.right),
            dot(relative, basis.up),
            dot(relative, basis.forward),
        };
    };
    const auto clipPlane = [&](const std::vector<Vec3>& input,
                               const auto& planeValue) {
        std::vector<Vec3> output;
        if (input.empty()) return output;
        output.reserve(input.size() + 2);
        Vec3 previous = input.back();
        double previousValue = planeValue(cameraPoint(previous));
        if (std::abs(previousValue) <= 1e-9) previousValue = 0.0;
        bool previousInside = previousValue >= 0.0;
        for (const Vec3& current : input) {
            double currentValue = planeValue(cameraPoint(current));
            if (std::abs(currentValue) <= 1e-9) currentValue = 0.0;
            const bool currentInside = currentValue >= 0.0;
            if (currentInside != previousInside) {
                const double denominator = previousValue - currentValue;
                if (std::abs(denominator) > 1e-12) {
                    const double amount = previousValue / denominator;
                    output.push_back(previous + (current - previous) * amount);
                }
            }
            if (currentInside) output.push_back(current);
            previous = current;
            previousValue = currentValue;
            previousInside = currentInside;
        }
        return output;
    };

    std::vector<Vec3> clipped = vertices;
    clipped = clipPlane(clipped, [&](const Vec3& point) {
        return point.z - camera.nearM;
    });
    clipped = clipPlane(clipped, [&](const Vec3& point) {
        return camera.farM - point.z;
    });
    clipped = clipPlane(clipped, [&](const Vec3& point) {
        return point.x + point.z * horizontalTangent;
    });
    clipped = clipPlane(clipped, [&](const Vec3& point) {
        return -point.x + point.z * horizontalTangent;
    });
    clipped = clipPlane(clipped, [&](const Vec3& point) {
        return point.y + point.z * verticalTangent;
    });
    return clipPlane(clipped, [&](const Vec3& point) {
        return -point.y + point.z * verticalTangent;
    });
}

EditorSession::EditorSession(IWorldStore& store)
    : store_(store),
      keyBindings_({
          {"W/A/S/D", "Move horizontally"},
          {"Q/E", "Move down/up"},
          {"Shift/Ctrl", "Fast/slow movement"},
          {"1", "Select"},
          {"2", "Add"},
          {"3", "Erase"},
          {"4", "Paint"},
          {"5", "Components"},
          {"6", "Zones"},
          {"F1/F2/F3/F4", "Object/vertex/edge/face selection"},
          {"Alt+1..6", "Choose the active tool preset"},
          {"`", "Toggle voxel/smooth"},
          {"P", "Play/pause simulation"},
          {"Ctrl+Z/Ctrl+Y", "Undo/redo"},
          {"Delete", "Delete selection"},
      }) {
    refreshRevision();
}

void EditorSession::refreshRevision() {
    status_.worldRevision = store_.snapshot().revision;
}

std::string EditorSession::transactionId() {
    return "editor-" + std::to_string(nextTransaction_++);
}

void EditorSession::handleKey(const std::string& key, double deltaSeconds) {
    if (key == "W") moveCameraLocal({0.0, 0.0, 1.0}, deltaSeconds);
    else if (key == "S") moveCameraLocal({0.0, 0.0, -1.0}, deltaSeconds);
    else if (key == "A") moveCameraLocal({-1.0, 0.0, 0.0}, deltaSeconds);
    else if (key == "D") moveCameraLocal({1.0, 0.0, 0.0}, deltaSeconds);
    else if (key == "Q") moveCameraLocal({0.0, -1.0, 0.0}, deltaSeconds);
    else if (key == "E") moveCameraLocal({0.0, 1.0, 0.0}, deltaSeconds);
    else if (key == "1") {
        status_.tool = EditorTool::Select;
        status_.message = "Select tool ready";
    } else if (key == "2") {
        status_.tool = EditorTool::Add;
        status_.message = "Drag to create the selected primitive";
    } else if (key == "3") {
        status_.tool = EditorTool::Erase;
        status_.message = "Drag across visible geometry to erase";
    } else if (key == "4") {
        status_.tool = EditorTool::Paint;
        status_.message = "Click a visible voxel to paint";
    } else if (key == "5") {
        status_.tool = EditorTool::Components;
        status_.message = "Choose a component preset, then drag to place";
    } else if (key == "6") {
        status_.tool = EditorTool::Zones;
        status_.message = "Drag to create an editable zone";
    } else if (key == "`") {
        status_.displayMode = status_.displayMode == DisplayMode::Voxels
            ? DisplayMode::Smooth : DisplayMode::Voxels;
        status_.message = toString(status_.displayMode) + " display";
    } else if (key == "P") {
        status_.simulationPlaying = !status_.simulationPlaying;
        status_.message = status_.simulationPlaying
            ? "Simulation playing" : "Simulation paused";
    } else if (key == "Ctrl+Z") {
        if (store_.canUndo()) {
            store_.undo();
            status_.message = "Undo";
        } else {
            status_.message = "Nothing to undo";
        }
    } else if (key == "Ctrl+Y") {
        if (store_.canRedo()) {
            store_.redo();
            status_.message = "Redo";
        } else {
            status_.message = "Nothing to redo";
        }
    } else if (key == "F1") {
        setSelectionMode(EditorSelectionMode::Object);
    } else if (key == "F2") {
        setSelectionMode(EditorSelectionMode::Vertex);
    } else if (key == "F3") {
        setSelectionMode(EditorSelectionMode::Edge);
    } else if (key == "F4") {
        setSelectionMode(EditorSelectionMode::Face);
    } else if (key == "Delete" && status_.selection) {
        deleteSelection();
    } else {
        status_.message = "Unbound key: " + key;
        return;
    }
    refreshRevision();
}

void EditorSession::moveCameraLocal(
    const Vec3& localDirection,
    double deltaSeconds,
    double speedMultiplier) {
    if (!finite(localDirection)
        || !std::isfinite(deltaSeconds)
        || !std::isfinite(speedMultiplier)) {
        throw std::invalid_argument("Camera movement must be finite");
    }
    const double magnitude = length(localDirection);
    if (magnitude <= 1e-12 || deltaSeconds <= 0.0 || speedMultiplier <= 0.0) {
        return;
    }
    const Vec3 input = magnitude > 1.0
        ? localDirection / magnitude
        : localDirection;
    const EditorCameraBasis basis = cameraBasis(camera_);
    const Vec3 horizontalForward =
        normalized({basis.forward.x, 0.0, basis.forward.z});
    const Vec3 worldDirection =
        basis.right * input.x
        + Vec3{0.0, 1.0, 0.0} * input.y
        + horizontalForward * input.z;
    const double distance = camera_.moveSpeedMps
        * deltaSeconds * speedMultiplier;
    camera_.position = camera_.position + worldDirection * distance;
    status_.message = "Camera moving";
}

void EditorSession::rotateCameraView(
    double horizontalPixels,
    double verticalPixels,
    double degreesPerPixel) {
    if (!std::isfinite(horizontalPixels)
        || !std::isfinite(verticalPixels)
        || !std::isfinite(degreesPerPixel)) {
        throw std::invalid_argument("Camera rotation input must be finite");
    }
    camera_.rotationEulerDegrees.y += horizontalPixels * degreesPerPixel;
    // Dragging downward rotates the view downward; screen Y grows downward.
    camera_.rotationEulerDegrees.x -= verticalPixels * degreesPerPixel;
    camera_.rotationEulerDegrees.x =
        std::clamp(camera_.rotationEulerDegrees.x, -89.0, 89.0);
    status_.message = "Camera updated";
}

void EditorSession::setCamera(EditorCamera camera) {
    if (!finite(camera.position) || !finite(camera.rotationEulerDegrees)) {
        throw std::invalid_argument("Editor camera must be finite");
    }
    if (camera.horizontalFovDegrees < 10.0 || camera.horizontalFovDegrees > 170.0) {
        throw std::invalid_argument("Editor camera FOV must be in [10, 170] degrees");
    }
    camera_ = camera;
    status_.message = "Camera updated";
}

void EditorSession::setSelection(std::optional<std::string> id) {
    status_.selection = std::move(id);
    status_.selectedElement.reset();
    status_.message = status_.selection
        ? "Selected " + *status_.selection
        : "Selection cleared";
}

void EditorSession::setSelectedElement(std::optional<std::size_t> index) {
    status_.selectedElement = index;
    status_.message = index
        ? "Selected " + toString(status_.selectionMode)
            + " " + std::to_string(*index)
        : "Element selection cleared";
}

void EditorSession::setSelectionMode(EditorSelectionMode mode) {
    status_.selectionMode = mode;
    status_.selectedElement.reset();
    status_.message = toString(mode) + " selection mode";
}

void EditorSession::setPrimitive(EditorPrimitive primitive) {
    status_.primitive = primitive;
    status_.message = toString(primitive) + " primitive";
}

void EditorSession::setComponentPreset(ComponentPreset preset) {
    status_.componentPreset = preset;
    status_.message = toString(preset) + " preset";
}

void EditorSession::addVoxel(const Vec3& point, SemanticClass semantic) {
    VoxelCell cell;
    cell.tsdf = -0.5F;
    cell.occupancy = 1.0F;
    cell.confidence = 1.0F;
    cell.semantic = semantic;
    cell.provenance = Provenance::Authored;
    cell.locked = true;
    store_.apply({
        transactionId(), "editor", 0,
        {SetVoxelEdit{addressFor(point, status_.precision).key, cell}},
    });
    status_.message = "Voxel added";
    refreshRevision();
}

void EditorSession::eraseVoxel(const Vec3& point) {
    eraseVoxel(addressFor(point, status_.precision).key);
}

void EditorSession::eraseVoxel(const VoxelKey& key) {
    if (!store_.snapshot().world->voxels.contains(key)) {
        status_.message = "No voxel to erase";
        return;
    }
    store_.apply({
        transactionId(), "editor", 0,
        {SetVoxelEdit{key, std::nullopt}},
    });
    status_.message = "Voxel erased";
    refreshRevision();
}

void EditorSession::paintVoxel(const VoxelKey& key, SemanticClass semantic) {
    const auto snapshot = store_.snapshot();
    const auto found = snapshot.world->voxels.find(key);
    if (found == snapshot.world->voxels.end()) {
        status_.message = "No voxel to paint";
        return;
    }
    VoxelCell changed = found->second;
    changed.semantic = semantic;
    changed.provenance = Provenance::Authored;
    changed.locked = true;
    store_.apply({
        transactionId(), "editor", 0,
        {SetVoxelEdit{key, changed}},
    });
    status_.message = "Voxel painted";
    refreshRevision();
}

void EditorSession::placeComponent(SpatialEntity component) {
    if (component.id.empty()) {
        throw std::invalid_argument("A component ID is required");
    }
    const std::string id = component.id;
    store_.apply({
        transactionId(), "editor", 0,
        {SetEntityEdit{id, std::move(component)}},
    });
    status_.selection = id;
    status_.selectedElement.reset();
    const auto placedSnapshot = store_.snapshot();
    const auto placed = placedSnapshot.world->entities.find(id);
    status_.message = placed != placedSnapshot.world->entities.end()
        && !placed->second.editorType.empty()
        ? placed->second.editorType
            + (placed->second.kind == EntityKind::LightZone
                ? " created" : " placed")
        : "Component placed";
    refreshRevision();
}

void EditorSession::updateEntityMesh(const std::string& id, const EditorMesh& mesh) {
    const auto snapshot = store_.snapshot();
    const auto found = snapshot.world->entities.find(id);
    if (found == snapshot.world->entities.end()) {
        throw std::out_of_range("Unknown component: " + id);
    }
    if (found->second.locked) {
        throw std::invalid_argument("Locked components cannot be reshaped");
    }
    for (const auto& edge : mesh.edges) {
        if (edge[0] >= mesh.vertices.size() || edge[1] >= mesh.vertices.size()) {
            throw std::invalid_argument("Editable edge index is out of range");
        }
    }
    for (const auto& face : mesh.faces) {
        if (face.size() < 3) {
            throw std::invalid_argument("Editable faces require at least three vertices");
        }
        for (const std::uint16_t index : face) {
            if (index >= mesh.vertices.size()) {
                throw std::invalid_argument("Editable face index is out of range");
            }
        }
    }
    SpatialEntity changed = found->second;
    changed.controlVertices = mesh.vertices;
    changed.controlEdges = mesh.edges;
    changed.controlFaces = mesh.faces;
    changed.closedBounds = boundsForVertices(mesh.vertices);
    store_.apply({
        transactionId(), "editor", 0,
        {SetEntityEdit{id, changed}},
    });
    status_.message = "Mesh updated";
    refreshRevision();
}

void EditorSession::extrudeEntityFace(
    const std::string& id,
    std::size_t faceIndex,
    double distance) {
    const auto snapshot = store_.snapshot();
    const auto found = snapshot.world->entities.find(id);
    if (found == snapshot.world->entities.end()) {
        throw std::out_of_range("Unknown component: " + id);
    }
    const SpatialEntity& entity = found->second;
    if (faceIndex >= entity.controlFaces.size()
        || entity.controlFaces[faceIndex].size() < 3) {
        throw std::out_of_range("Unknown editable face");
    }
    EditorMesh mesh{
        entity.controlVertices,
        entity.controlEdges,
        entity.controlFaces,
    };
    const std::vector<std::uint16_t> sourceFace = mesh.faces[faceIndex];
    const Vec3 a = mesh.vertices[sourceFace[0]];
    const Vec3 b = mesh.vertices[sourceFace[1]];
    const Vec3 c = mesh.vertices[sourceFace[2]];
    Vec3 normal = normalized({
        (b.y - a.y) * (c.z - a.z) - (b.z - a.z) * (c.y - a.y),
        (b.z - a.z) * (c.x - a.x) - (b.x - a.x) * (c.z - a.z),
        (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x),
    });
    Vec3 faceCenter{};
    for (const std::uint16_t index : sourceFace) {
        faceCenter = faceCenter + mesh.vertices[index];
    }
    faceCenter = faceCenter / static_cast<double>(sourceFace.size());
    if (dot(normal, faceCenter - entity.closedBounds.center()) < 0.0) {
        normal = normal * -1.0;
    }
    std::vector<std::uint16_t> extruded;
    extruded.reserve(sourceFace.size());
    for (const std::uint16_t index : sourceFace) {
        if (mesh.vertices.size() >=
            static_cast<std::size_t>(std::numeric_limits<std::uint16_t>::max())) {
            throw std::length_error("Editable mesh vertex limit reached");
        }
        extruded.push_back(static_cast<std::uint16_t>(mesh.vertices.size()));
        mesh.vertices.push_back(mesh.vertices[index] + normal * distance);
    }
    mesh.faces[faceIndex] = extruded;
    for (std::size_t index = 0; index < sourceFace.size(); ++index) {
        const std::size_t next = (index + 1) % sourceFace.size();
        mesh.edges.push_back({extruded[index], extruded[next]});
        mesh.edges.push_back({sourceFace[index], extruded[index]});
        mesh.faces.push_back({
            sourceFace[index], sourceFace[next],
            extruded[next], extruded[index],
        });
    }
    updateEntityMesh(id, mesh);
    status_.selectedElement = faceIndex;
    status_.message = "Face extruded";
}

void EditorSession::deleteSelection() {
    if (!status_.selection) return;
    const auto snapshot = store_.snapshot();
    const std::string id = *status_.selection;
    if (snapshot.world->entities.contains(id)) {
        if (snapshot.world->entities.at(id).locked) {
            status_.message = "Selection is locked";
            return;
        }
        store_.apply({transactionId(), "editor", 0,
            {SetEntityEdit{id, std::nullopt}}});
    } else if (snapshot.world->surfaces.contains(id)) {
        if (snapshot.world->surfaces.at(id).locked) {
            status_.message = "Selection is locked";
            return;
        }
        store_.apply({transactionId(), "editor", 0,
            {SetSurfaceEdit{id, std::nullopt}}});
    } else if (id.starts_with("voxel:")) {
        for (const auto& [key, cell] : snapshot.world->voxels) {
            static_cast<void>(cell);
            const std::string candidate =
                "voxel:" + std::to_string(key.chunk.x) + ','
                + std::to_string(key.chunk.y) + ','
                + std::to_string(key.chunk.z) + ':'
                + std::to_string(key.localIndex);
            if (candidate == id) {
                store_.apply({transactionId(), "editor", 0,
                    {SetVoxelEdit{key, std::nullopt}}});
                break;
            }
        }
    }
    status_.selection.reset();
    status_.selectedElement.reset();
    status_.message = "Selection deleted";
    refreshRevision();
}

void EditorSession::setComponentParameter(const std::string& id, double parameter) {
    const auto snapshot = store_.snapshot();
    const auto found = snapshot.world->entities.find(id);
    if (found == snapshot.world->entities.end()) {
        throw std::out_of_range("Unknown component: " + id);
    }
    SpatialEntity changed = found->second;
    changed.parameter = std::clamp(parameter, 0.0, 1.0);
    store_.apply({
        transactionId(), "editor", 0,
        {SetEntityEdit{id, changed}},
    });
    status_.message = "Component parameter changed";
    refreshRevision();
}

void EditorSession::setCameraFov(double horizontalFovDegrees) {
    EditorCamera changed = camera_;
    changed.horizontalFovDegrees = horizontalFovDegrees;
    setCamera(changed);
}

std::string EditorSession::renderStatus() const {
    const WorldSnapshot snapshot = store_.snapshot();
    std::ostringstream output;
    output << "LIGHT ENGINE / SPATIAL EDITOR\n"
           << "revision " << status_.worldRevision
           << "  mode " << toString(status_.displayMode)
           << "  tool " << toString(status_.tool)
           << "  precision " << voxelSize(status_.precision) * 100.0 << " cm\n"
           << std::fixed << std::setprecision(2)
           << "camera " << camera_.position << "  fov " << camera_.horizontalFovDegrees
           << " deg\n"
           << "voxels " << snapshot.world->voxels.size()
           << "  surfaces " << snapshot.world->surfaces.size()
           << "  components " << snapshot.world->entities.size()
           << "  simulation " << (status_.simulationPlaying ? "playing" : "paused")
           << "\nselection " << (status_.selection ? *status_.selection : "-")
           << "  " << status_.message << '\n';
    return output.str();
}

} // namespace lumen
