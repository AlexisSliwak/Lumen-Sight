#include "detail/box_topology.hpp"
#include "detail/person_playback.hpp"
#include "detail/spatial_ray.hpp"
#include "lumen/editor.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <iomanip>
#include <limits>
#include <numeric>
#include <sstream>
#include <stdexcept>
#include <string_view>
#include <unordered_set>

namespace lumen {

std::string toString(EditorTool value) {
    switch (value) {
    case EditorTool::Select: return "select";
    case EditorTool::Add: return "add";
    case EditorTool::Erase: return "erase";
    case EditorTool::Paint: return "paint";
    case EditorTool::Components: return "components";
    case EditorTool::Zones: return "zones";
    case EditorTool::Knife: return "knife";
    case EditorTool::Path: return "path";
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
    case EditorPrimitive::Sphere: return "sphere";
    case EditorPrimitive::Cylinder: return "cylinder";
    case EditorPrimitive::Cone: return "cone";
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
    case ComponentPreset::Person: return "detected person";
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

namespace {

[[nodiscard]] Vec3 boxCorner(const Aabb& bounds, std::size_t corner) {
    return {
        (corner & 1) != 0 ? bounds.max.x : bounds.min.x,
        (corner & 2) != 0 ? bounds.max.y : bounds.min.y,
        (corner & 4) != 0 ? bounds.max.z : bounds.min.z,
    };
}

void extendBounds(std::optional<Aabb>& bounds, const Aabb& part) {
    if (!bounds) {
        bounds = part;
        return;
    }
    bounds->min = {
        std::min(bounds->min.x, part.min.x),
        std::min(bounds->min.y, part.min.y),
        std::min(bounds->min.z, part.min.z),
    };
    bounds->max = {
        std::max(bounds->max.x, part.max.x),
        std::max(bounds->max.y, part.max.y),
        std::max(bounds->max.z, part.max.z),
    };
}

void includePrism(std::optional<Aabb>& bounds, const auto& area) {
    for (const auto& point : area.polygon) {
        extendBounds(bounds, {{point.x, area.minY, point.z}, {point.x, area.maxY, point.z}});
    }
}

void includeCamera(std::optional<Aabb>& bounds, const CameraDefinition& camera) {
    extendBounds(bounds, camera.frustumBounds);
    extendBounds(bounds, {camera.position, camera.position});
}

bool inCollection(std::string_view path, std::string_view collection) {
    return path.starts_with(collection)
        && (path.size() == collection.size() || path[collection.size()] == '/');
}

[[nodiscard]] EditorDerivedSelection deriveSelection(
    std::size_t vertexCount, const auto& edges, const auto& faces,
    const std::vector<std::uint16_t>& selectedVertices) {
    if (selectedVertices.empty()) return {};
    std::vector<bool> selected(vertexCount, false);
    for (const std::uint16_t vertex : selectedVertices) {
        if (vertex < selected.size()) selected[vertex] = true;
    }

    EditorDerivedSelection result;
    if (selectedVertices.size() == vertexCount) result.edges.reserve(edges.size());
    for (std::size_t index = 0; index < edges.size(); ++index) {
        const auto& edge = edges[index];
        if (edge[0] < selected.size()
            && edge[1] < selected.size()
            && selected[edge[0]]
            && selected[edge[1]]) {
            result.edges.push_back(index);
        }
    }

    if (selectedVertices.size() == vertexCount) result.faces.reserve(faces.size());
    for (std::size_t index = 0; index < faces.size(); ++index) {
        const auto& face = faces[index];
        if (face.size() < 3) continue;
        const bool boundarySelected = std::all_of(
            face.begin(), face.end(),
            [&](std::uint16_t vertex) {
                return vertex < selected.size() && selected[vertex];
            });
        if (boundarySelected) result.faces.push_back(index);
    }
    return result;
}

} // namespace

EditorMesh boxMesh(const Aabb& bounds) {
    EditorMesh mesh;
    mesh.vertices.reserve(8);
    for (std::size_t corner = 0; corner < 8; ++corner) {
        mesh.vertices.push_back(boxCorner(bounds, corner));
    }
    mesh.edges.assign(detail::boxEdges.begin(), detail::boxEdges.end());
    mesh.faces.reserve(detail::boxFaces.size());
    for (const auto& face : detail::boxFaces) {
        mesh.faces.emplace_back(face.begin(), face.end());
    }
    return mesh;
}

EditorDerivedSelection deriveMeshSelection(
    const EditorMesh& mesh,
    const std::vector<std::uint16_t>& selectedVertices) {
    return deriveSelection(mesh.vertices.size(), mesh.edges, mesh.faces, selectedVertices);
}

EditorPathPlot buildEditorPathPlot(
    const SpatialEntity& person,
    std::int64_t preferredSampleIntervalNs,
    std::size_t maximumSamples) {
    EditorPathPlot result;
    if (person.kind != EntityKind::Person || !person.personPath) {
        return result;
    }
    std::string reason;
    if (!validatePersonPath(*person.personPath, reason)) {
        throw std::invalid_argument("Invalid person path: " + reason);
    }
    if (preferredSampleIntervalNs <= 0 || maximumSamples < 2) {
        throw std::invalid_argument(
            "Path density sampling requires a positive interval "
            "and at least two samples");
    }

    const PersonPath& path = *person.personPath;
    const Vec3 anchor = detail::personAnchor(person);
    std::vector<double> segmentSpeeds;
    segmentSpeeds.reserve(path.keyframes.size() - 1);
    double minimumSpeed = std::numeric_limits<double>::infinity();
    double maximumSpeed{};
    for (std::size_t index = 0;
         index + 1 < path.keyframes.size(); ++index) {
        const PersonPathKeyframe& first = path.keyframes[index];
        const PersonPathKeyframe& second = path.keyframes[index + 1];
        const double seconds =
            static_cast<double>(second.atNs - first.atNs) / 1.0e9;
        const double speed =
            distance(first.positionOffset, second.positionOffset) / seconds;
        segmentSpeeds.push_back(speed);
        minimumSpeed = std::min(minimumSpeed, speed);
        maximumSpeed = std::max(maximumSpeed, speed);
    }
    const auto densityForSpeed = [&](double speed) {
        if (maximumSpeed - minimumSpeed <= 1e-12) return 0.5;
        return std::clamp(
            1.0 - (speed - minimumSpeed)
                / (maximumSpeed - minimumSpeed),
            0.0, 1.0);
    };
    const auto segmentForTime = [&](std::int64_t atNs) {
        const auto upper = std::upper_bound(
            path.keyframes.begin(), path.keyframes.end(), atNs,
            [](std::int64_t time, const PersonPathKeyframe& keyframe) {
                return time < keyframe.atNs;
            });
        if (upper == path.keyframes.begin()) return std::size_t{0};
        return std::min<std::size_t>(
            static_cast<std::size_t>(
                std::distance(path.keyframes.begin(), upper) - 1),
            segmentSpeeds.size() - 1);
    };

    result.keyframes.reserve(path.keyframes.size());
    for (std::size_t index = 0;
         index < path.keyframes.size(); ++index) {
        const PersonPathKeyframe& keyframe = path.keyframes[index];
        const std::size_t segment = std::min(
            index, segmentSpeeds.size() - 1);
        const double speed = segmentSpeeds[segment];
        result.keyframes.push_back({
            keyframe.atNs,
            anchor + keyframe.positionOffset,
            speed,
            densityForSpeed(speed),
        });
    }

    const std::int64_t duration = personPathDuration(path);
    const std::uint64_t sampleSegments = maximumSamples - 1;
    const std::uint64_t unsignedDuration = static_cast<std::uint64_t>(duration);
    const std::int64_t minimumInterval = static_cast<std::int64_t>(
        unsignedDuration / sampleSegments
        + (unsignedDuration % sampleSegments != 0 ? 1U : 0U));
    const std::int64_t interval = std::max(
        preferredSampleIntervalNs, minimumInterval);
    result.densitySamples.reserve(std::min<std::size_t>(
        maximumSamples,
        static_cast<std::size_t>(duration / interval) + 2));
    for (std::int64_t atNs = 0; atNs < duration;) {
        const std::size_t segment = segmentForTime(atNs);
        const double speed = segmentSpeeds[segment];
        const PersonPathKeyframe& first = path.keyframes[segment];
        const PersonPathKeyframe& second = path.keyframes[segment + 1];
        // The path was validated above and this segment is already known.
        // Sampling only positions avoids revalidating every keyframe and
        // interpolating an unused gaze for every density marker.
        const double amount = static_cast<double>(atNs - first.atNs)
            / static_cast<double>(second.atNs - first.atNs);
        const Vec3 position = atNs == first.atNs
            ? anchor + first.positionOffset
            : anchor + first.positionOffset * (1.0 - amount)
                + second.positionOffset * amount;
        result.densitySamples.push_back({
            atNs,
            position,
            speed,
            densityForSpeed(speed),
        });
        if (atNs > std::numeric_limits<std::int64_t>::max() - interval) {
            break;
        }
        atNs += interval;
    }
    const std::size_t finalSegment = segmentSpeeds.size() - 1;
    const double finalSpeed = segmentSpeeds[finalSegment];
    result.densitySamples.push_back({
        duration,
        anchor + (path.loop ? path.keyframes.front() : path.keyframes.back())
            .positionOffset,
        finalSpeed,
        densityForSpeed(finalSpeed),
    });
    return result;
}

namespace {

using EdgeIndex = std::unordered_set<std::uint32_t>;

void appendUniqueEdge(
    EditorMesh& mesh,
    EdgeIndex& edgeIndex,
    std::uint16_t first,
    std::uint16_t second) {
    if (first > second) std::swap(first, second);
    const std::array<std::uint16_t, 2> edge{first, second};
    const std::uint32_t key =
        (static_cast<std::uint32_t>(first) << 16U)
        | static_cast<std::uint32_t>(second);
    if (edgeIndex.insert(key).second) {
        mesh.edges.push_back(edge);
    }
}

void appendFace(
    EditorMesh& mesh,
    EdgeIndex& edgeIndex,
    std::vector<std::uint16_t> face) {
    for (std::size_t index = 0; index < face.size(); ++index) {
        appendUniqueEdge(
            mesh, edgeIndex,
            face[index], face[(index + 1) % face.size()]);
    }
    mesh.faces.push_back(std::move(face));
}

std::size_t checkedSegments(std::size_t segments) {
    if (segments < 3 || segments > 128) {
        throw std::invalid_argument(
            "Primitive segments must be in [3, 128]");
    }
    return segments;
}

std::vector<std::array<double, 2>> unitCircle(
    std::size_t segments) {
    constexpr double pi = 3.14159265358979323846;
    std::vector<std::array<double, 2>> samples;
    samples.reserve(segments);
    for (std::size_t segment = 0; segment < segments; ++segment) {
        const double angle =
            2.0 * pi * static_cast<double>(segment)
            / static_cast<double>(segments);
        samples.push_back({std::cos(angle), std::sin(angle)});
    }
    return samples;
}

} // namespace

EditorMesh sphereMesh(const Aabb& bounds, std::size_t segments) {
    segments = checkedSegments(segments);
    const std::size_t rings = std::max<std::size_t>(3, segments / 2);
    if (segments * (rings - 1) + 2 > 65'535) {
        throw std::length_error("Sphere mesh exceeds editor index limit");
    }
    EditorMesh mesh;
    const std::size_t vertexCount = segments * (rings - 1) + 2;
    const std::size_t faceCount = segments * rings;
    const std::size_t edgeCount = segments * (2 * rings - 1);
    mesh.vertices.reserve(vertexCount);
    mesh.edges.reserve(edgeCount);
    mesh.faces.reserve(faceCount);
    EdgeIndex edgeIndex;
    edgeIndex.reserve(edgeCount);
    constexpr double pi = 3.14159265358979323846;
    const Vec3 center = bounds.center();
    const Vec3 radius = (bounds.max - bounds.min) * 0.5;
    const auto circle = unitCircle(segments);
    mesh.vertices.push_back({center.x, bounds.min.y, center.z});
    for (std::size_t ring = 1; ring < rings; ++ring) {
        const double latitude =
            -pi * 0.5 + pi * static_cast<double>(ring)
                / static_cast<double>(rings);
        const double latitudeCosine = std::cos(latitude);
        const double latitudeSine = std::sin(latitude);
        for (std::size_t segment = 0; segment < segments; ++segment) {
            mesh.vertices.push_back({
                center.x + radius.x * latitudeCosine
                    * circle[segment][0],
                center.y + radius.y * latitudeSine,
                center.z + radius.z * latitudeCosine
                    * circle[segment][1],
            });
        }
    }
    const std::uint16_t top =
        static_cast<std::uint16_t>(mesh.vertices.size());
    mesh.vertices.push_back({center.x, bounds.max.y, center.z});
    for (std::size_t segment = 0; segment < segments; ++segment) {
        const std::uint16_t current =
            static_cast<std::uint16_t>(1 + segment);
        const std::uint16_t next = static_cast<std::uint16_t>(
            1 + (segment + 1) % segments);
        appendFace(mesh, edgeIndex, {0, next, current});
    }
    for (std::size_t ring = 0; ring + 2 < rings; ++ring) {
        const std::size_t firstRing = 1 + ring * segments;
        const std::size_t nextRing = firstRing + segments;
        for (std::size_t segment = 0; segment < segments; ++segment) {
            const std::size_t next = (segment + 1) % segments;
            appendFace(mesh, edgeIndex, {
                static_cast<std::uint16_t>(firstRing + segment),
                static_cast<std::uint16_t>(firstRing + next),
                static_cast<std::uint16_t>(nextRing + next),
                static_cast<std::uint16_t>(nextRing + segment),
            });
        }
    }
    const std::size_t lastRing = 1 + (rings - 2) * segments;
    for (std::size_t segment = 0; segment < segments; ++segment) {
        const std::size_t next = (segment + 1) % segments;
        appendFace(mesh, edgeIndex, {
            static_cast<std::uint16_t>(lastRing + segment),
            static_cast<std::uint16_t>(lastRing + next),
            top,
        });
    }
    return mesh;
}

EditorMesh cylinderMesh(const Aabb& bounds, std::size_t segments) {
    segments = checkedSegments(segments);
    EditorMesh mesh;
    mesh.vertices.reserve(segments * 2);
    mesh.edges.reserve(segments * 3);
    mesh.faces.reserve(segments + 2);
    EdgeIndex edgeIndex;
    edgeIndex.reserve(segments * 3);
    const Vec3 center = bounds.center();
    const double radiusX = (bounds.max.x - bounds.min.x) * 0.5;
    const double radiusZ = (bounds.max.z - bounds.min.z) * 0.5;
    const auto circle = unitCircle(segments);
    for (double y : {bounds.min.y, bounds.max.y}) {
        for (std::size_t segment = 0; segment < segments; ++segment) {
            mesh.vertices.push_back({
                center.x + radiusX * circle[segment][0],
                y,
                center.z + radiusZ * circle[segment][1],
            });
        }
    }
    std::vector<std::uint16_t> bottom;
    std::vector<std::uint16_t> top;
    bottom.reserve(segments);
    top.reserve(segments);
    for (std::size_t segment = 0; segment < segments; ++segment) {
        const std::size_t next = (segment + 1) % segments;
        bottom.push_back(static_cast<std::uint16_t>(
            segments - 1 - segment));
        top.push_back(static_cast<std::uint16_t>(
            segments + segment));
        appendFace(mesh, edgeIndex, {
            static_cast<std::uint16_t>(segment),
            static_cast<std::uint16_t>(next),
            static_cast<std::uint16_t>(segments + next),
            static_cast<std::uint16_t>(segments + segment),
        });
    }
    appendFace(mesh, edgeIndex, std::move(bottom));
    appendFace(mesh, edgeIndex, std::move(top));
    return mesh;
}

EditorMesh coneMesh(const Aabb& bounds, std::size_t segments) {
    segments = checkedSegments(segments);
    EditorMesh mesh;
    mesh.vertices.reserve(segments + 1);
    mesh.edges.reserve(segments * 2);
    mesh.faces.reserve(segments + 1);
    EdgeIndex edgeIndex;
    edgeIndex.reserve(segments * 2);
    const Vec3 center = bounds.center();
    const double radiusX = (bounds.max.x - bounds.min.x) * 0.5;
    const double radiusZ = (bounds.max.z - bounds.min.z) * 0.5;
    const auto circle = unitCircle(segments);
    for (std::size_t segment = 0; segment < segments; ++segment) {
        mesh.vertices.push_back({
            center.x + radiusX * circle[segment][0],
            bounds.min.y,
            center.z + radiusZ * circle[segment][1],
        });
    }
    const std::uint16_t apex =
        static_cast<std::uint16_t>(mesh.vertices.size());
    mesh.vertices.push_back({center.x, bounds.max.y, center.z});
    std::vector<std::uint16_t> base;
    base.reserve(segments);
    for (std::size_t segment = 0; segment < segments; ++segment) {
        const std::size_t next = (segment + 1) % segments;
        base.push_back(static_cast<std::uint16_t>(
            segments - 1 - segment));
        appendFace(mesh, edgeIndex, {
            static_cast<std::uint16_t>(segment),
            static_cast<std::uint16_t>(next),
            apex,
        });
    }
    appendFace(mesh, edgeIndex, std::move(base));
    return mesh;
}

EditorMesh personMesh(const Aabb& bounds) {
    const Vec3 size = bounds.max - bounds.min;
    if (size.x <= 1e-9 || size.y <= 1e-9 || size.z <= 1e-9) {
        throw std::invalid_argument(
            "Person bounds must be positive and nondegenerate");
    }
    EditorMesh result;
    const auto append = [&](const EditorMesh& part) {
        if (result.vertices.size() + part.vertices.size() > 65'535) {
            throw std::length_error("Person mesh exceeds editor index limit");
        }
        const std::uint16_t offset =
            static_cast<std::uint16_t>(result.vertices.size());
        result.vertices.insert(
            result.vertices.end(),
            part.vertices.begin(), part.vertices.end());
        for (const auto& edge : part.edges) {
            result.edges.push_back({
                static_cast<std::uint16_t>(edge[0] + offset),
                static_cast<std::uint16_t>(edge[1] + offset),
            });
        }
        for (const auto& face : part.faces) {
            std::vector<std::uint16_t> shifted;
            shifted.reserve(face.size());
            for (const std::uint16_t vertex : face) {
                shifted.push_back(
                    static_cast<std::uint16_t>(vertex + offset));
            }
            result.faces.push_back(std::move(shifted));
        }
    };
    const auto partBounds = [&](double minX, double minY, double minZ,
                                double maxX, double maxY, double maxZ) {
        return Aabb{{
            bounds.min.x + size.x * minX,
            bounds.min.y + size.y * minY,
            bounds.min.z + size.z * minZ,
        }, {
            bounds.min.x + size.x * maxX,
            bounds.min.y + size.y * maxY,
            bounds.min.z + size.z * maxZ,
        }};
    };

    // A compact, neutral mannequin: rounded head, torso, two arms, and two
    // separated legs. Each part remains ordinary editable topology.
    append(sphereMesh(partBounds(
        0.28, 0.78, 0.28, 0.72, 1.0, 0.72), 12));
    append(boxMesh(partBounds(
        0.25, 0.42, 0.0, 0.75, 0.79, 1.0)));
    append(boxMesh(partBounds(
        0.0, 0.45, 0.34, 0.25, 0.72, 0.66)));
    append(boxMesh(partBounds(
        0.75, 0.45, 0.34, 1.0, 0.72, 0.66)));
    append(boxMesh(partBounds(
        0.27, 0.0, 0.31, 0.48, 0.44, 0.69)));
    append(boxMesh(partBounds(
        0.52, 0.0, 0.31, 0.73, 0.44, 0.69)));
    return result;
}

EditorMesh primitiveMesh(EditorPrimitive primitive, const Aabb& bounds) {
    switch (primitive) {
    case EditorPrimitive::Box:
    case EditorPrimitive::Wall:
    case EditorPrimitive::Slab:
        return boxMesh(bounds);
    case EditorPrimitive::Sphere:
        return sphereMesh(bounds);
    case EditorPrimitive::Cylinder:
        return cylinderMesh(bounds);
    case EditorPrimitive::Cone:
        return coneMesh(bounds);
    }
    return boxMesh(bounds);
}

bool editorObjectIdShared(const SpatialWorld& world, const std::string& id) {
    return world.entities.contains(id) && world.surfaces.contains(id);
}

bool editorObjectHidden(
    const SpatialWorld& world,
    const std::string& id) {
    const auto found = world.labels.find("editor.hidden." + id);
    return found != world.labels.end() && found->second == "true";
}

std::string editorObjectCollection(
    const SpatialWorld& world,
    const std::string& id) {
    const auto found =
        world.labels.find("editor.collection_of." + id);
    return found == world.labels.end() ? std::string{} : found->second;
}

std::set<std::string> editorCollections(const SpatialWorld& world) {
    constexpr std::string_view prefix = "editor.collection.";
    std::set<std::string> result;
    for (const auto& [key, value] : world.labels) {
        static_cast<void>(value);
        if (key.starts_with(prefix)) {
            result.insert(key.substr(prefix.size()));
        }
    }
    for (const auto& [id, entity] : world.entities) {
        static_cast<void>(entity);
        const std::string collection =
            editorObjectCollection(world, id);
        std::string current;
        std::istringstream parts(collection);
        std::string part;
        while (std::getline(parts, part, '/')) {
            if (part.empty()) continue;
            if (!current.empty()) current += '/';
            current += part;
            result.insert(current);
        }
    }
    for (const auto& [id, surface] : world.surfaces) {
        static_cast<void>(surface);
        const std::string collection =
            editorObjectCollection(world, id);
        std::string current;
        std::istringstream parts(collection);
        std::string part;
        while (std::getline(parts, part, '/')) {
            if (part.empty()) continue;
            if (!current.empty()) current += '/';
            current += part;
            result.insert(current);
        }
    }
    return result;
}

SpatialWorld defaultEditorHome() {
    SpatialWorld world;
    world.id = "default-rectangular-home";
    const auto addEntity = [&](
        std::string id,
        EntityKind kind,
        const Aabb& bounds,
        std::string editorType,
        std::string collection,
        EditorPrimitive primitive = EditorPrimitive::Box) {
        SpatialEntity entity;
        entity.id = std::move(id);
        entity.kind = kind;
        entity.closedBounds = bounds;
        entity.dynamic =
            kind == EntityKind::HingedDoor
            || kind == EntityKind::SlidingPanel;
        entity.editorType = std::move(editorType);
        EditorMesh mesh = primitiveMesh(primitive, bounds);
        entity.controlVertices = std::move(mesh.vertices);
        entity.controlEdges = std::move(mesh.edges);
        entity.controlFaces = std::move(mesh.faces);
        const std::string objectId = entity.id;
        world.entities.emplace(objectId, std::move(entity));
        world.labels["editor.collection_of." + objectId] =
            std::move(collection);
    };

    world.labels["editor.collection.Home"] = "true";
    world.labels["editor.collection.Home/Structure"] = "true";
    world.labels["editor.collection.Home/Structure/Front Wall"] = "true";
    world.labels["editor.collection.Home/Openings"] = "true";
    world.labels["editor.collection.Home/Lighting"] = "true";
    world.labels["editor.collection.Home/Sensors"] = "true";

    addEntity(
        "floor", EntityKind::Furniture,
        {{-4.0, -0.16, -3.0}, {4.0, 0.0, 3.0}},
        "floor", "Home/Structure", EditorPrimitive::Slab);
    addEntity(
        "ceiling", EntityKind::Furniture,
        {{-4.0, 3.0, -3.0}, {4.0, 3.16, 3.0}},
        "ceiling", "Home/Structure", EditorPrimitive::Slab);
    addEntity(
        "left-wall", EntityKind::Furniture,
        {{-4.0, 0.0, -3.0}, {-3.84, 3.0, 3.0}},
        "wall", "Home/Structure", EditorPrimitive::Wall);
    addEntity(
        "right-wall", EntityKind::Furniture,
        {{3.84, 0.0, -3.0}, {4.0, 3.0, 3.0}},
        "wall", "Home/Structure", EditorPrimitive::Wall);
    addEntity(
        "back-wall", EntityKind::Furniture,
        {{-4.0, 0.0, 2.84}, {4.0, 3.0, 3.0}},
        "wall", "Home/Structure", EditorPrimitive::Wall);
    addEntity(
        "front-wall-left", EntityKind::Furniture,
        {{-4.0, 0.0, -3.0}, {-0.55, 3.0, -2.84}},
        "front wall", "Home/Structure/Front Wall",
        EditorPrimitive::Wall);
    addEntity(
        "front-wall-right", EntityKind::Furniture,
        {{0.55, 0.0, -3.0}, {4.0, 3.0, -2.84}},
        "front wall", "Home/Structure/Front Wall",
        EditorPrimitive::Wall);
    addEntity(
        "front-wall-header", EntityKind::Furniture,
        {{-0.55, 2.2, -3.0}, {0.55, 3.0, -2.84}},
        "front wall", "Home/Structure/Front Wall",
        EditorPrimitive::Wall);
    addEntity(
        "front-door", EntityKind::HingedDoor,
        {{-0.5, 0.0, -2.98}, {0.5, 2.18, -2.88}},
        "hinged door", "Home/Openings");
    world.entities.at("front-door").openRotationDegrees =
        {0.0, 90.0, 0.0};

    addEntity(
        "living-light-zone", EntityKind::LightZone,
        {{0.5, 0.05, -1.5}, {3.5, 2.65, 2.2}},
        "task light zone", "Home/Lighting");
    addEntity(
        "tracking-camera", EntityKind::Camera,
        {{-3.3, 2.35, -2.3}, {-3.0, 2.65, -2.0}},
        "tracking camera", "Home/Sensors");
    addEntity(
        "detected-person", EntityKind::Person,
        {{-0.28, 0.0, -0.28}, {0.28, 1.78, 0.28}},
        "detected person", "Home/Sensors");
    {
        SpatialEntity& person = world.entities.at("detected-person");
        const EditorMesh mesh = personMesh(person.closedBounds);
        person.controlVertices = mesh.vertices;
        person.controlEdges = mesh.edges;
        person.controlFaces = mesh.faces;
    }
    world.entities.at("detected-person").gazeDirection =
        {1.0, 0.0, 0.15};
    return world;
}

World visibilityWorldForSpatial(const SpatialWorld& spatial, bool includeVoxels) {
    World world;
    bool hasBounds = false;
    const auto includeBounds = [&](const Aabb& bounds) {
        if (!hasBounds) {
            world.bounds = bounds;
            hasBounds = true;
            return;
        }
        world.bounds.min = {
            std::min(world.bounds.min.x, bounds.min.x),
            std::min(world.bounds.min.y, bounds.min.y),
            std::min(world.bounds.min.z, bounds.min.z),
        };
        world.bounds.max = {
            std::max(world.bounds.max.x, bounds.max.x),
            std::max(world.bounds.max.y, bounds.max.y),
            std::max(world.bounds.max.z, bounds.max.z),
        };
    };
    if (includeVoxels) {
        for (auto& obstacle : occupiedVoxelObstacles(spatial)) {
            includeBounds(obstacle.bounds);
            world.obstacles.emplace(obstacle.id, std::move(obstacle));
        }
    }
    for (const auto& [id, entity] : spatial.entities) {
        if (!entity.active) continue;
        const Aabb bounds = entity.kind == EntityKind::Person
            ? personPathSweptBounds(entity)
            : entity.currentBounds();
        includeBounds(bounds);
        if (entity.kind == EntityKind::Camera) {
            world.cameras.emplace(id, Camera{id, bounds.center()});
        } else if (entity.kind == EntityKind::LightZone) {
            world.zones.emplace(id, Zone{
                id, bounds, ZoneCategory::Task, 0, 8000,
                {}, {}, false,
            });
        } else if (entity.kind != EntityKind::Person
                   && entity.kind != EntityKind::Window) {
            world.obstacles.emplace(id, Obstacle{
                id,
                bounds,
                entity.kind == EntityKind::Mirror
                    ? Material::Mirror : Material::Solid,
                entity.dynamic,
                true,
            });
        }
    }
    for (const auto& [id, surface] : spatial.surfaces) {
        if (!surface.active || surface.vertices.empty()) continue;
        auto obstacle = obstacleForSurface(surface);
        includeBounds(obstacle.bounds);
        world.obstacles.emplace(id, std::move(obstacle));
    }
    if (!hasBounds) {
        world.bounds = {{-10.0, -2.0, -10.0}, {10.0, 6.0, 10.0}};
    } else {
        world.bounds.min = world.bounds.min - Vec3{1.0, 1.0, 1.0};
        world.bounds.max = world.bounds.max + Vec3{1.0, 1.0, 1.0};
    }
    if (world.cameras.empty()) {
        world.cameras.emplace(
            "virtual-editor-camera",
            Camera{"virtual-editor-camera", {
                world.bounds.min.x + 0.5,
                world.bounds.max.y - 0.5,
                world.bounds.min.z + 0.5,
            }});
    }
    return world;
}

std::vector<Observation> detectedPersonObservations(
    const SpatialWorld& spatial,
    const World& visibilityWorld,
    std::int64_t playbackTimeNs) {
    return detail::PlaybackPeople(spatial).observations(visibilityWorld, playbackTimeNs);
}

detail::PlaybackPeople::PlaybackPeople(const SpatialWorld& spatial) {
    for (const auto& [id, entity] : spatial.entities) {
        if (!entity.active || entity.kind != EntityKind::Person) continue;
        people_.push_back({id, PersonMotion(entity), entity.currentBounds(),
                           std::clamp(entity.confidence, 0.0, 1.0)});
    }
}

std::vector<Observation> detail::PlaybackPeople::observations(
    const World& visibilityWorld, std::int64_t playbackTimeNs) const {
    std::vector<Observation> observations;
    for (const auto& [id, motion, baseBounds, confidence] : people_) {
        const EvaluatedPersonPose pose = motion.at(playbackTimeNs);
        const Vec3 baseAnchor{
            baseBounds.center().x,
            baseBounds.min.y,
            baseBounds.center().z,
        };
        const Vec3 translation = pose.position - baseAnchor;
        const Aabb bounds{
            baseBounds.min + translation,
            baseBounds.max + translation,
        };
        const Vec3 head{
            bounds.center().x,
            bounds.max.y
                - std::min(0.12, (bounds.max.y - bounds.min.y) * 0.1),
            bounds.center().z,
        };
        const Vec3 gaze = pose.gazeDirection;
        for (const auto& [cameraId, camera] : visibilityWorld.cameras) {
            static_cast<void>(camera);
            observations.push_back({
                cameraId,
                id,
                head,
                gaze,
                confidence,
                Posture::Standing,
            });
        }
    }
    return observations;
}

namespace {

// Selection IDs also identify individual cells. Resolve the exact key without
// walking a potentially large voxel grid after every edit or history change.
[[nodiscard]] std::optional<VoxelKey> selectedVoxelKey(
    const SpatialWorld& world, const std::string& id) {
    if (!id.starts_with("voxel:")) return std::nullopt;
    std::istringstream input(id.substr(6));
    std::string precision;
    VoxelKey key;
    char separator{};
    if (!std::getline(input, precision, ':')
        || !(input >> key.chunk.x >> separator >> key.chunk.y
                   >> separator >> key.chunk.z >> separator >> key.localIndex)) {
        return std::nullopt;
    }
    for (const auto level : {PrecisionLevel::Base, PrecisionLevel::Fine, PrecisionLevel::Detail}) {
        if (precision != toString(level)) continue;
        key.chunk.precision = level;
        if (voxelObjectId(key) == id && world.voxels.contains(key)) return key;
    }
    return std::nullopt;
}

[[nodiscard]] EditorMesh editableMesh(const SpatialEntity& entity) {
    if (entity.controlVertices.empty()) {
        return boxMesh(entity.closedBounds);
    }
    return {
        entity.controlVertices,
        entity.controlEdges,
        entity.controlFaces,
    };
}

[[nodiscard]] std::size_t editableVertexCount(const SpatialEntity& entity) {
    return entity.controlVertices.empty() ? 8U : entity.controlVertices.size();
}

[[nodiscard]] Vec3 editableVertex(const SpatialEntity& entity, std::size_t index) {
    return entity.controlVertices.empty()
        ? boxCorner(entity.closedBounds, index) : entity.controlVertices[index];
}

[[nodiscard]] std::vector<std::uint16_t> verticesForElement(
    const SpatialEntity& entity,
    EditorSelectionMode mode,
    std::size_t elementIndex) {
    const auto count = editableVertexCount(entity);
    std::vector<std::uint16_t> vertices;
    const auto copyElement = [&](const auto& elements, const char* message) {
        if (elementIndex >= elements.size()) throw std::out_of_range(message);
        const auto& element = elements[elementIndex];
        vertices.assign(element.begin(), element.end());
    };
    if (mode == EditorSelectionMode::Object) {
        if (count
            > static_cast<std::size_t>(
                std::numeric_limits<std::uint16_t>::max()) + 1U) {
            throw std::length_error("Editable mesh vertex limit reached");
        }
        vertices.reserve(count);
        for (std::size_t index = 0; index < count; ++index) {
            vertices.push_back(static_cast<std::uint16_t>(index));
        }
        return vertices;
    } else if (mode == EditorSelectionMode::Vertex) {
        if (elementIndex >= count) {
            throw std::out_of_range("Unknown editable vertex");
        }
        return {static_cast<std::uint16_t>(elementIndex)};
    } else if (mode == EditorSelectionMode::Edge) {
        if (entity.controlVertices.empty()) copyElement(detail::boxEdges, "Unknown editable edge");
        else copyElement(entity.controlEdges, "Unknown editable edge");
    } else {
        if (entity.controlVertices.empty()) copyElement(detail::boxFaces, "Unknown editable face");
        else copyElement(entity.controlFaces, "Unknown editable face");
    }
    std::sort(vertices.begin(), vertices.end());
    vertices.erase(std::unique(vertices.begin(), vertices.end()), vertices.end());
    return vertices;
}

[[nodiscard]] Vec3 crossProduct(const Vec3& left, const Vec3& right) {
    return {
        left.y * right.z - left.z * right.y,
        left.z * right.x - left.x * right.z,
        left.x * right.y - left.y * right.x,
    };
}

struct EulerRotation {
    double pitchCosine{};
    double pitchSine{};
    double yawCosine{};
    double yawSine{};
    double rollCosine{};
    double rollSine{};
};

[[nodiscard]] EulerRotation eulerRotation(const Vec3& angles) {
    return {
        std::cos(angles.x),
        std::sin(angles.x),
        std::cos(angles.y),
        std::sin(angles.y),
        std::cos(angles.z),
        std::sin(angles.z),
    };
}

[[nodiscard]] Vec3 rotateEntityVector(
    Vec3 vector,
    const EulerRotation& rotation) {
    vector = {
        vector.x,
        vector.y * rotation.pitchCosine
            - vector.z * rotation.pitchSine,
        vector.y * rotation.pitchSine
            + vector.z * rotation.pitchCosine,
    };
    vector = {
        vector.x * rotation.yawCosine
            + vector.z * rotation.yawSine,
        vector.y,
        -vector.x * rotation.yawSine
            + vector.z * rotation.yawCosine,
    };
    return {
        vector.x * rotation.rollCosine
            - vector.y * rotation.rollSine,
        vector.x * rotation.rollSine
            + vector.y * rotation.rollCosine,
        vector.z,
    };
}

[[nodiscard]] Vec3 rotateEntityVectorByAngles(
    const Vec3& vector,
    const Vec3& angles) {
    return rotateEntityVector(vector, eulerRotation(angles));
}

[[nodiscard]] Vec3 entityRotationRadians(const SpatialEntity& entity) {
    constexpr double radians = 3.14159265358979323846 / 180.0;
    return entity.openRotationDegrees
        * (std::clamp(entity.parameter, 0.0, 1.0) * radians);
}

struct CurrentEntityTransform {
    Vec3 pivot;
    Vec3 offset;
    EulerRotation rotation;
};

[[nodiscard]] CurrentEntityTransform currentEntityTransform(
    const SpatialEntity& entity) {
    const double amount = std::clamp(entity.parameter, 0.0, 1.0);
    return {
        entity.closedBounds.min,
        entity.openOffset * amount,
        eulerRotation(entityRotationRadians(entity)),
    };
}

[[nodiscard]] Vec3 entityPointToCurrent(
    const CurrentEntityTransform& transform,
    const Vec3& point) {
    return rotateEntityVector(
               point - transform.pivot, transform.rotation)
        + transform.pivot + transform.offset;
}

[[nodiscard]] Vec3 entityPointToCurrent(
    const SpatialEntity& entity,
    const Vec3& point) {
    return entityPointToCurrent(currentEntityTransform(entity), point);
}

[[nodiscard]] Vec3 entityPointToClosed(
    const SpatialEntity& entity,
    Vec3 point) {
    const double amount = std::clamp(entity.parameter, 0.0, 1.0);
    const Vec3 pivot = entity.closedBounds.min;
    const Vec3 angles = entityRotationRadians(entity);
    point = point - pivot - entity.openOffset * amount;
    point = rotateEntityVectorByAngles(
        point, {0.0, 0.0, -angles.z});
    point = rotateEntityVectorByAngles(
        point, {0.0, -angles.y, 0.0});
    point = rotateEntityVectorByAngles(
        point, {-angles.x, 0.0, 0.0});
    return point + pivot;
}

[[nodiscard]] Vec3 solveLinear3x3(
    std::array<std::array<double, 3>, 3> matrix,
    Vec3 rightHandSide) {
    std::array<double, 3> result{
        rightHandSide.x, rightHandSide.y, rightHandSide.z,
    };
    for (std::size_t column = 0; column < 3; ++column) {
        std::size_t pivot = column;
        for (std::size_t row = column + 1; row < 3; ++row) {
            if (std::abs(matrix[row][column])
                > std::abs(matrix[pivot][column])) {
                pivot = row;
            }
        }
        if (std::abs(matrix[pivot][column]) <= 1e-10) {
            throw std::runtime_error(
                "Snap transform is geometrically degenerate");
        }
        std::swap(matrix[column], matrix[pivot]);
        std::swap(result[column], result[pivot]);
        const double divisor = matrix[column][column];
        for (std::size_t index = column; index < 3; ++index) {
            matrix[column][index] /= divisor;
        }
        result[column] /= divisor;
        for (std::size_t row = 0; row < 3; ++row) {
            if (row == column) continue;
            const double factor = matrix[row][column];
            for (std::size_t index = column; index < 3; ++index) {
                matrix[row][index] -= factor * matrix[column][index];
            }
            result[row] -= factor * result[column];
        }
    }
    return {result[0], result[1], result[2]};
}

[[nodiscard]] std::map<std::uint16_t, Vec3> closedVerticesForCurrentTargets(
    const SpatialEntity& entity,
    const EditorMesh& mesh,
    const std::map<std::uint16_t, Vec3>& currentTargets) {
    if (currentTargets.empty()) {
        throw std::invalid_argument("Snap entity has no selected vertices");
    }
    std::map<std::uint16_t, Vec3> baseClosedVertices;
    for (const auto& [index, target] : currentTargets) {
        baseClosedVertices[index] =
            entityPointToClosed(entity, target);
    }
    const std::uint16_t referenceIndex =
        currentTargets.begin()->first;
    // Residuals change only selected positions and the bounds-derived pivot.
    // Keep topology and entity metadata out of the iterative scratch state.
    std::vector<Vec3> candidateVertices = mesh.vertices;
    CurrentEntityTransform candidateTransform = currentEntityTransform(entity);
    const auto residualFor = [&](const Vec3& correction) {
        for (const auto& [index, point] : baseClosedVertices) {
            candidateVertices[index] = point + correction;
        }
        candidateTransform.pivot = boundsForVertices(candidateVertices).min;
        return entityPointToCurrent(
                   candidateTransform, candidateVertices[referenceIndex])
            - currentTargets.at(referenceIndex);
    };

    Vec3 correction{};
    constexpr double derivativeStep = 1e-6;
    for (int iteration = 0; iteration < 12; ++iteration) {
        const Vec3 residual = residualFor(correction);
        if (length(residual) <= 1e-10) break;
        std::array<std::array<double, 3>, 3> jacobian{};
        for (std::size_t column = 0; column < 3; ++column) {
            Vec3 stepped = correction;
            if (column == 0) stepped.x += derivativeStep;
            else if (column == 1) stepped.y += derivativeStep;
            else stepped.z += derivativeStep;
            const Vec3 derivative =
                (residualFor(stepped) - residual) / derivativeStep;
            jacobian[0][column] = derivative.x;
            jacobian[1][column] = derivative.y;
            jacobian[2][column] = derivative.z;
        }
        std::array<std::array<double, 3>, 3> normal{};
        Vec3 projectedResidual{};
        const std::array<double, 3> residualValues{
            residual.x, residual.y, residual.z,
        };
        for (std::size_t row = 0; row < 3; ++row) {
            for (std::size_t column = 0; column < 3; ++column) {
                for (std::size_t component = 0; component < 3; ++component) {
                    normal[row][column] +=
                        jacobian[component][row]
                        * jacobian[component][column];
                }
            }
            normal[row][row] += 1e-10;
        }
        projectedResidual = {
            jacobian[0][0] * residualValues[0]
                + jacobian[1][0] * residualValues[1]
                + jacobian[2][0] * residualValues[2],
            jacobian[0][1] * residualValues[0]
                + jacobian[1][1] * residualValues[1]
                + jacobian[2][1] * residualValues[2],
            jacobian[0][2] * residualValues[0]
                + jacobian[1][2] * residualValues[1]
                + jacobian[2][2] * residualValues[2],
        };
        correction =
            correction - solveLinear3x3(normal, projectedResidual);
    }
    if (length(residualFor(correction)) > 1e-8) {
        throw std::runtime_error(
            "Could not solve an exact current-space snap");
    }
    std::map<std::uint16_t, Vec3> result;
    for (const auto& [index, point] : baseClosedVertices) {
        result[index] = point + correction;
    }
    for (const auto& [index, point] : result) {
        candidateVertices[index] = point;
    }
    candidateTransform.pivot = boundsForVertices(candidateVertices).min;
    for (const auto& [index, wanted] : currentTargets) {
        if (length(entityPointToCurrent(
                       candidateTransform, candidateVertices[index])
                   - wanted) > 1e-8) {
            throw std::runtime_error(
                "Could not solve all current-space vertices exactly");
        }
    }
    return result;
}

// One pose per entity. Sparse selections can evaluate just the requested corners.
struct EvaluatedVertices {
    const SpatialEntity& entity;
    CurrentEntityTransform transform;
    std::optional<Vec3> translation;

    EvaluatedVertices(const SpatialEntity& source, std::int64_t playbackTimeNs)
        : entity(source), transform(currentEntityTransform(source)) {
        if (entity.kind == EntityKind::Person) {
            const Aabb current = entity.currentBounds();
            const Vec3 anchor{current.center().x, current.min.y, current.center().z};
            translation = evaluatePersonPose(entity, playbackTimeNs).position - anchor;
        }
    }

    [[nodiscard]] Vec3 operator[](std::size_t index) const {
        const auto point = entityPointToCurrent(transform, editableVertex(entity, index));
        return translation ? point + *translation : point;
    }
};

} // namespace

std::vector<Vec3> evaluatedEntityVertices(
    const SpatialEntity& entity,
    std::int64_t playbackTimeNs) {
    const EvaluatedVertices evaluated(entity, playbackTimeNs);
    const auto count = editableVertexCount(entity);
    std::vector<Vec3> vertices;
    vertices.reserve(count);
    for (std::size_t index = 0; index < count; ++index) {
        vertices.push_back(evaluated[index]);
    }
    return vertices;
}

EditorMesh evaluatedEntityMesh(
    const SpatialEntity& entity,
    std::int64_t playbackTimeNs) {
    EditorMesh mesh = editableMesh(entity);
    const EvaluatedVertices evaluated(entity, playbackTimeNs);
    for (std::size_t index = 0; index < mesh.vertices.size(); ++index) {
        mesh.vertices[index] = evaluated[index];
    }
    return mesh;
}

namespace {

void visitSelectedVertices(
    const SpatialWorld& world,
    const std::set<EditorVertexRef>& selected,
    std::int64_t playbackTimeNs,
    const std::map<std::string, EditorMesh>& previewMeshes,
    const auto& visit) {
    std::optional<EvaluatedVertices> evaluated;
    const EditorMesh* preview = nullptr;
    const std::string* previousId = nullptr;
    // The set groups references by entity and fixes the summation order.
    for (const EditorVertexRef& reference : selected) {
        if (!previousId || *previousId != reference.entityId) {
            previousId = &reference.entityId;
            evaluated.reset();
            preview = nullptr;
            if (const auto found = previewMeshes.find(reference.entityId);
                found != previewMeshes.end()) {
                preview = &found->second;
            } else if (const auto entity = world.entities.find(reference.entityId);
                       entity != world.entities.end()) {
                evaluated.emplace(entity->second, playbackTimeNs);
            }
        }
        const auto index = reference.vertexIndex;
        if (preview && index < preview->vertices.size()) {
            visit(preview->vertices[index]);
        } else if (evaluated && index < editableVertexCount(evaluated->entity)) {
            visit((*evaluated)[index]);
        }
    }
}

} // namespace

std::optional<Vec3> selectedEditorVertexPivot(
    const SpatialWorld& world,
    const std::set<EditorVertexRef>& selected,
    std::int64_t playbackTimeNs,
    const std::map<std::string, EditorMesh>& previewMeshes) {
    Vec3 total{};
    std::size_t count{};
    visitSelectedVertices(world, selected, playbackTimeNs, previewMeshes,
        [&](const Vec3& point) {
            total = total + point;
            ++count;
        });
    return count == 0 ? std::nullopt
                      : std::optional<Vec3>{total / static_cast<double>(count)};
}

Aabb evaluatedEntityBounds(
    const SpatialEntity& entity,
    std::int64_t playbackTimeNs) {
    if (entity.kind != EntityKind::Person) {
        return entity.currentBounds();
    }
    const Aabb current = entity.currentBounds();
    const Vec3 baseAnchor{
        current.center().x,
        current.min.y,
        current.center().z,
    };
    const Vec3 translation =
        evaluatePersonPose(entity, playbackTimeNs).position
        - baseAnchor;
    return {current.min + translation, current.max + translation};
}

std::optional<SpatialHit> firstEditorSceneHit(
    const SpatialQuery& geometry, const SpatialWorld& world,
    const Vec3& start, const Vec3& end, std::int64_t playbackTimeNs,
    const std::vector<std::string>& ignoredObjects) {
    if (!finite(start) || !finite(end)) return std::nullopt;
    detail::SpatialRay ray(start, end, ignoredObjects);
    return ray.firstHit(geometry, [&](const auto& person) {
        return evaluatedEntityBounds(world.entities.at(*person.id), playbackTimeNs);
    });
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

double cameraVerticalFovDegrees(
    const EditorCamera& camera,
    double viewportAspectRatio) {
    if (!std::isfinite(viewportAspectRatio)
        || viewportAspectRatio <= 0.0) {
        throw std::invalid_argument(
            "Viewport aspect ratio must be positive");
    }
    constexpr double radians = 3.14159265358979323846 / 180.0;
    constexpr double degrees = 180.0 / 3.14159265358979323846;
    const double horizontalHalf =
        camera.horizontalFovDegrees * radians * 0.5;
    return 2.0 * std::atan(
        std::tan(horizontalHalf) / viewportAspectRatio) * degrees;
}

double cameraFocalLengthPixels(
    const EditorCamera& camera,
    double viewportWidthPixels) {
    if (!std::isfinite(viewportWidthPixels)
        || viewportWidthPixels <= 0.0) {
        throw std::invalid_argument(
            "Viewport width must be positive");
    }
    constexpr double radians = 3.14159265358979323846 / 180.0;
    return viewportWidthPixels
        / (2.0 * std::tan(
            camera.horizontalFovDegrees * radians * 0.5));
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
    const double horizontalTangent =
        std::tan(camera.horizontalFovDegrees
            * 3.14159265358979323846 / 360.0);
    const double verticalTangent = std::tan(
        cameraVerticalFovDegrees(camera, viewportAspectRatio)
            * 3.14159265358979323846 / 360.0);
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
          {"7", "Knife"},
          {"8", "Path"},
          {"F1/F2/F3/F4", "Object/vertex/edge/face selection"},
          {"Alt+1..6", "Choose the active tool preset"},
          {"`", "Toggle voxel/smooth"},
          {"P", "Play/pause simulation"},
          {"Ctrl+Z/Ctrl+Y", "Undo/redo"},
          {"Delete", "Delete selection"},
      }) {
    refreshRevision();
}

void EditorSession::refreshRevision(const SpatialWorld* beforeVisibilityChange) {
    status_.worldRevision = store_.snapshot().revision;
    reconcileSelection(beforeVisibilityChange);
    refreshPlaybackStatus();
}

std::int64_t EditorSession::playbackDurationNs() const {
    refreshPathMetadata();
    return cachedPlaybackDurationNs_;
}

bool EditorSession::hasLoopingPersonPath() const {
    refreshPathMetadata();
    return cachedLoopingPersonPath_;
}

void EditorSession::refreshPathMetadata() const {
    const WorldSnapshot snapshot = store_.snapshot();
    if (pathMetadataWorld_ == snapshot.world) {
        return;
    }
    cachedPlaybackDurationNs_ = 0;
    cachedLoopingPersonPath_ = false;
    for (const auto& [id, entity] : snapshot.world->entities) {
        static_cast<void>(id);
        if (entity.kind == EntityKind::Person && entity.personPath) {
            cachedPlaybackDurationNs_ = std::max(
                cachedPlaybackDurationNs_,
                personPathDuration(*entity.personPath));
            cachedLoopingPersonPath_ =
                cachedLoopingPersonPath_ || entity.personPath->loop;
        }
    }
    pathMetadataWorld_ = snapshot.world;
}

void EditorSession::refreshPlaybackStatus() {
    status_.playbackState = transport_.state();
    status_.playbackRate = transport_.rate();
    status_.playbackTimeNs = transport_.playheadNs();
    status_.playbackDurationNs = playbackDurationNs();
    status_.simulationPlaying =
        status_.playbackState == TimelinePlaybackState::Playing;
}

void EditorSession::reconcileSelection(const SpatialWorld* beforeVisibilityChange) {
    const auto snapshot = store_.snapshot();
    // Drop only objects that became hidden. An explicit selection of an
    // already hidden reference in the Explorer must survive unrelated edits.
    const auto newlyHidden = [&](const std::string& id) {
        return beforeVisibilityChange && editorObjectHidden(*snapshot.world, id)
            && !editorObjectHidden(*beforeVisibilityChange, id);
    };
    // Undo can restore a same-named entity behind a selected surface. An
    // ID-only selection must not silently switch to that entity on Delete.
    const bool becameAmbiguous = status_.selection && beforeVisibilityChange
        && status_.selectedVertexRefs.empty() && editorObjectIdShared(*snapshot.world, *status_.selection)
        && !editorObjectIdShared(*beforeVisibilityChange, *status_.selection);
    if (becameAmbiguous || (status_.selection && newlyHidden(*status_.selection)
        && (snapshot.world->entities.contains(*status_.selection)
            || snapshot.world->surfaces.contains(*status_.selection)))) {
        status_.selection.reset();
        status_.selectedElement.reset();
    }
    const auto validReference = [&](const EditorVertexRef& reference) {
        const auto found = snapshot.world->entities.find(reference.entityId);
        return found != snapshot.world->entities.end()
            && reference.vertexIndex
                < editableVertexCount(found->second)
            && !newlyHidden(reference.entityId);
    };
    std::erase_if(
        status_.selectedVertexRefs,
        [&](const EditorVertexRef& reference) {
            return !validReference(reference);
        });

    if (storedSnapSelection_) {
        const bool valid = !storedSnapSelection_->vertices.empty()
            && std::all_of(
                storedSnapSelection_->vertices.begin(),
                storedSnapSelection_->vertices.end(),
                validReference);
        if (!valid) storedSnapSelection_.reset();
    }
    status_.snapSelectionStored = storedSnapSelection_.has_value();

    if ((!status_.selection
         || !snapshot.world->entities.contains(*status_.selection))
        && !status_.selectedVertexRefs.empty()) {
        status_.selection =
            status_.selectedVertexRefs.begin()->entityId;
    }
    if (status_.selection && !snapshot.world->entities.contains(*status_.selection)
        && !snapshot.world->surfaces.contains(*status_.selection)
        && !selectedVoxelKey(*snapshot.world, *status_.selection)) {
        status_.selection.reset();
    }
    status_.selectedVertices.clear();
    status_.selectedEdges.clear();
    status_.selectedFaces.clear();
    if (status_.selection && !status_.selectedVertexRefs.empty()) {
        for (const EditorVertexRef& reference : status_.selectedVertexRefs) {
            if (reference.entityId == *status_.selection) {
                status_.selectedVertices.push_back(reference.vertexIndex);
            }
        }
        const auto selectedEntity =
            snapshot.world->entities.find(*status_.selection);
        if (selectedEntity != snapshot.world->entities.end()) {
            const auto& entity = selectedEntity->second;
            auto derived = entity.controlVertices.empty()
                ? deriveSelection(8, detail::boxEdges, detail::boxFaces, status_.selectedVertices)
                : deriveSelection(entity.controlVertices.size(), entity.controlEdges,
                                  entity.controlFaces, status_.selectedVertices);
            status_.selectedEdges = std::move(derived.edges);
            status_.selectedFaces = std::move(derived.faces);
        }
    }
    if (status_.selectedVertices.empty()) {
        status_.selectedElement.reset();
    }
}

void EditorSession::validateVertexSelection(
    const std::set<EditorVertexRef>& vertices) const {
    if (vertices.empty()) {
        throw std::invalid_argument("No editable vertices are selected");
    }
    const auto snapshot = store_.snapshot();
    for (const EditorVertexRef& reference : vertices) {
        const auto found =
            snapshot.world->entities.find(reference.entityId);
        if (found == snapshot.world->entities.end()) {
            throw std::out_of_range(
                "Unknown component: " + reference.entityId);
        }
        if (found->second.locked) {
            throw std::invalid_argument(
                "Locked components cannot be transformed");
        }
        if (reference.vertexIndex
            >= editableVertexCount(found->second)) {
            throw std::out_of_range(
                "Selected vertex is no longer editable");
        }
    }
}

void EditorSession::applyVertexTransform(
    const std::set<EditorVertexRef>& vertices,
    const std::string& message,
    const std::function<Vec3(const EditorVertexRef&, const Vec3&)>& transform) {
    validateVertexSelection(vertices);
    const auto snapshot = store_.snapshot();
    std::map<std::string, EditorMesh> changedMeshes;
    for (const EditorVertexRef& reference : vertices) {
        const auto found =
            snapshot.world->entities.find(reference.entityId);
        if (found == snapshot.world->entities.end()) {
            throw std::out_of_range(
                "Unknown component: " + reference.entityId);
        }
        if (found->second.locked) {
            throw std::invalid_argument(
                "Locked components cannot be transformed");
        }
        auto mesh = changedMeshes.find(reference.entityId);
        if (mesh == changedMeshes.end()) {
            mesh = changedMeshes.emplace(
                reference.entityId, editableMesh(found->second)).first;
        }
        if (reference.vertexIndex >= mesh->second.vertices.size()) {
            throw std::out_of_range(
                "Selected vertex is no longer editable");
        }
    }
    for (const EditorVertexRef& reference : vertices) {
        Vec3& vertex =
            changedMeshes.at(reference.entityId)
                .vertices[reference.vertexIndex];
        vertex = transform(reference, vertex);
        if (!finite(vertex)) {
            throw std::invalid_argument(
                "Selection transform produced a non-finite vertex");
        }
    }

    WorldTransaction transaction{
        transactionId(), "editor", 0, {},
    };
    transaction.edits.reserve(changedMeshes.size());
    for (auto& [id, mesh] : changedMeshes) {
        SpatialEntity changed =
            snapshot.world->entities.at(id);
        changed.controlVertices = std::move(mesh.vertices);
        changed.controlEdges = std::move(mesh.edges);
        changed.controlFaces = std::move(mesh.faces);
        changed.closedBounds =
            boundsForVertices(changed.controlVertices);
        transaction.edits.emplace_back(
            SetEntityEdit{id, std::move(changed)});
    }
    store_.apply(transaction);
    status_.message =
        std::to_string(vertices.size()) + " vertices " + message;
    refreshRevision();
}

void EditorSession::applyCurrentSpaceTransform(
    const std::set<EditorVertexRef>& vertices,
    const std::string& message,
    const std::function<Vec3(const Vec3&)>& transform) {
    validateVertexSelection(vertices);
    const auto snapshot = store_.snapshot();
    std::map<std::string, std::map<std::uint16_t, Vec3>>
        targetsByEntity;
    for (const EditorVertexRef& reference : vertices) {
        const SpatialEntity& entity =
            snapshot.world->entities.at(reference.entityId);
        const Vec3 vertex = editableVertex(entity, reference.vertexIndex);
        targetsByEntity[reference.entityId][reference.vertexIndex] =
            transform(entityPointToCurrent(
                entity, vertex));
    }
    std::map<std::string, std::map<std::uint16_t, Vec3>>
        closedVerticesByEntity;
    for (const auto& [entityId, targets] : targetsByEntity) {
        const SpatialEntity& entity =
            snapshot.world->entities.at(entityId);
        closedVerticesByEntity[entityId] =
            closedVerticesForCurrentTargets(
                entity, editableMesh(entity), targets);
    }
    applyVertexTransform(
        vertices,
        message,
        [&](const EditorVertexRef& reference, const Vec3&) {
            return closedVerticesByEntity.at(reference.entityId)
                .at(reference.vertexIndex);
        });
}

std::string EditorSession::transactionId() {
    return "editor-" + std::to_string(nextTransaction_++);
}

void EditorSession::handleKey(const std::string& key, double deltaSeconds) {
    std::shared_ptr<const SpatialWorld> beforeHistory;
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
    } else if (key == "7" || key == "K") {
        status_.tool = EditorTool::Knife;
        status_.message =
            "Drag a cut line across the selected object's edges";
    } else if (key == "8") {
        status_.tool = EditorTool::Path;
        status_.message =
            "Select a person, then click to append a timed waypoint";
    } else if (key == "`") {
        status_.displayMode = status_.displayMode == DisplayMode::Voxels
            ? DisplayMode::Smooth : DisplayMode::Voxels;
        status_.message = toString(status_.displayMode) + " display";
    } else if (key == "P") {
        if (status_.simulationPlaying) pauseSimulation();
        else playSimulation();
    } else if (key == "[") {
        switch (transport_.rate()) {
        case TimelineRate::Quarter: break;
        case TimelineRate::Half:
            setSimulationRate(TimelineRate::Quarter);
            break;
        case TimelineRate::Normal:
            setSimulationRate(TimelineRate::Half);
            break;
        case TimelineRate::Double:
            setSimulationRate(TimelineRate::Normal);
            break;
        case TimelineRate::Quadruple:
            setSimulationRate(TimelineRate::Double);
            break;
        }
    } else if (key == "]") {
        switch (transport_.rate()) {
        case TimelineRate::Quarter:
            setSimulationRate(TimelineRate::Half);
            break;
        case TimelineRate::Half:
            setSimulationRate(TimelineRate::Normal);
            break;
        case TimelineRate::Normal:
            setSimulationRate(TimelineRate::Double);
            break;
        case TimelineRate::Double:
            setSimulationRate(TimelineRate::Quadruple);
            break;
        case TimelineRate::Quadruple: break;
        }
    } else if (key == "Ctrl+Z") {
        if (store_.canUndo()) {
            beforeHistory = store_.snapshot().world;
            store_.undo();
            status_.message = "Undo";
        } else {
            status_.message = "Nothing to undo";
        }
    } else if (key == "Ctrl+Y") {
        if (store_.canRedo()) {
            beforeHistory = store_.snapshot().world;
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
    refreshRevision(beforeHistory.get());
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
    if (!std::isfinite(camera.horizontalFovDegrees)
        || camera.horizontalFovDegrees < 10.0 || camera.horizontalFovDegrees > 170.0) {
        throw std::invalid_argument("Editor camera FOV must be in [10, 170] degrees");
    }
    if (!std::isfinite(camera.nearM) || !std::isfinite(camera.farM)
        || camera.nearM <= 0.0 || camera.farM <= camera.nearM) {
        throw std::invalid_argument("Editor camera clip distances must be finite and satisfy 0 < near < far");
    }
    if (!std::isfinite(camera.moveSpeedMps) || camera.moveSpeedMps < 0.0) {
        throw std::invalid_argument("Editor camera movement speed must be finite and non-negative");
    }
    camera_ = camera;
    status_.message = "Camera updated";
}

void EditorSession::frameBounds(const Aabb& bounds, double viewportAspectRatio) {
    if (!std::isfinite(viewportAspectRatio) || viewportAspectRatio <= 0.0) {
        throw std::invalid_argument("Viewport aspect ratio must be positive");
    }
    const Vec3 center = bounds.min * 0.5 + bounds.max * 0.5;
    const auto basis = cameraBasis(camera_);
    const double focal = cameraFocalLengthPixels(camera_, 2.0);
    double nearest = camera_.nearM;
    double furthest = camera_.farM;
    double preferred = 0.25; // Leave context around a single vertex or voxel.
    for (std::size_t i = 0; i < 8; ++i) {
        const auto offset = boxCorner(bounds, i) - center;
        const double depth = dot(offset, basis.forward);
        // At oblique angles the near corners need more space than the far ones.
        const double fit = focal * std::max(std::abs(dot(offset, basis.right)),
            std::abs(dot(offset, basis.up)) * viewportAspectRatio);
        nearest = std::max(nearest, std::max(camera_.nearM, fit) - depth);
        furthest = std::min(furthest, camera_.farM - depth);
        preferred = std::max(preferred, 1.15 * std::max(camera_.nearM, fit) - depth);
    }
    const double distance = preferred < furthest ? preferred : std::midpoint(nearest, furthest);
    EditorCamera next = camera_;
    next.position = center - basis.forward * distance;
    if (!(nearest < furthest) || !finite(next.position)) {
        status_.message = "Cannot fit this view. Widen the field of view or frame a smaller area.";
        return;
    }
    if (next.position == camera_.position) return;
    const auto previous = camera_;
    setCamera(next);
    previousView_ = previous;
}

void EditorSession::frameSelection(double viewportAspectRatio) {
    const auto snapshot = store_.snapshot();
    const auto& world = *snapshot.world;
    std::optional<Aabb> bounds;
    if (!status_.selectedVertexRefs.empty()) {
        visitSelectedVertices(world, status_.selectedVertexRefs, status_.playbackTimeNs, {},
            [&](const Vec3& point) { extendBounds(bounds, {point, point}); });
    } else if (status_.selection) {
        const auto& id = *status_.selection;
        if (const auto entity = world.entities.find(id); entity != world.entities.end()) {
            bounds = evaluatedEntityBounds(entity->second, status_.playbackTimeNs);
        } else if (const auto surface = world.surfaces.find(id);
                   surface != world.surfaces.end() && !surface->second.vertices.empty()) {
            bounds = boundsForVertices(surface->second.vertices);
        } else if (const auto key = selectedVoxelKey(world, id)) {
            bounds = voxelBounds(*key);
        }
    }
    if (bounds) frameBounds(*bounds, viewportAspectRatio);
    else status_.message = "Select an object to frame.";
}

void EditorSession::framePath(double viewportAspectRatio) {
    const auto current = store_.snapshot();
    const auto& entities = current.world->entities;
    const auto person = status_.selection ? entities.find(*status_.selection) : entities.end();
    if (person == entities.end() || !person->second.personPath) {
        status_.message = "Select a person with a path to frame.";
        return;
    }
    const auto& entity = person->second;
    const auto& keys = entity.personPath->keyframes;
    // The first key may already be far from the base model. Translate the
    // actual pose along each straight segment, including the end of a loop.
    const auto first = evaluatedEntityBounds(entity, 0);
    std::optional<Aabb> visible = first;
    for (const auto& key : keys) {
        const auto shift = key.positionOffset - keys.front().positionOffset;
        extendBounds(visible, {first.min + shift, first.max + shift});
    }
    frameBounds(*visible, viewportAspectRatio);
}

void EditorSession::frameLayout(double viewportAspectRatio, const std::string& collection) {
    const auto snapshot = store_.snapshot();
    const auto& world = *snapshot.world;
    std::optional<Aabb> bounds;
    const auto include = [&](const std::string& id) {
        return collection.empty() || inCollection(editorObjectCollection(world, id), collection);
    };
    for (const auto& [id, entity] : world.entities) {
        if (entity.active && include(id)) {
            extendBounds(bounds, evaluatedEntityBounds(entity, status_.playbackTimeNs));
        }
    }
    for (const auto& [id, surface] : world.surfaces) {
        if (surface.active && !surface.vertices.empty() && include(id)) {
            extendBounds(bounds, boundsForVertices(surface.vertices));
        }
    }
    if (collection.empty()) {
        for (const auto& [key, voxel] : world.voxels) {
            if (voxel.occupancy >= 0.5F) extendBounds(bounds, voxelBounds(key));
        }
        if (world.propertyBoundary) includePrism(bounds, *world.propertyBoundary);
        for (const auto& [id, section] : world.sections) includePrism(bounds, section);
        for (const auto& [id, portal] : world.portals) extendBounds(bounds, portal.bounds);
        for (const auto& [id, zone] : world.lightZones) extendBounds(bounds, zone.bounds);
        for (const auto& [id, camera] : world.cameraDefinitions) includeCamera(bounds, camera);
    }
    if (bounds) frameBounds(*bounds, viewportAspectRatio);
    else status_.message = collection.empty() ? "No geometry to frame." : "No geometry in this collection.";
}

void EditorSession::focusExplorerItem(ExplorerKind kind, const std::string& id, double viewportAspectRatio) {
    if (kind == ExplorerKind::Object) {
        setSelection(id);
        if (status_.selection) frameSelection(viewportAspectRatio);
        return;
    }
    // Managed records have separate ID namespaces. Showing one in the Inspector
    // must never target a same-named editable object for the next command.
    const auto snapshot = store_.snapshot();
    const auto& world = *snapshot.world;
    std::optional<Aabb> bounds;
    if (kind == ExplorerKind::Boundary && world.propertyBoundary) {
        includePrism(bounds, *world.propertyBoundary);
    } else if (kind == ExplorerKind::Section) {
        if (auto it = world.sections.find(id); it != world.sections.end()) includePrism(bounds, it->second);
    } else if (kind == ExplorerKind::Portal) {
        if (auto it = world.portals.find(id); it != world.portals.end()) bounds = it->second.bounds;
    } else if (kind == ExplorerKind::Zone) {
        if (auto it = world.lightZones.find(id); it != world.lightZones.end()) bounds = it->second.bounds;
    } else if (kind == ExplorerKind::Camera) {
        if (auto it = world.cameraDefinitions.find(id); it != world.cameraDefinitions.end()) {
            includeCamera(bounds, it->second);
        }
    }
    setSelection(std::nullopt);
    // Fixtures have no spatial bounds. Their assigned zones are separate records.
    if (bounds) frameBounds(*bounds, viewportAspectRatio);
}

void EditorSession::previousView() {
    if (!previousView_) return;
    std::swap(camera_, *previousView_);
    status_.message = "Previous view";
}

void EditorSession::setSelection(std::optional<std::string> id) {
    const bool shared = id && editorObjectIdShared(*store_.snapshot().world, *id);
    if (shared) id.reset();
    status_.selection = std::move(id);
    status_.selectedElement.reset();
    status_.selectedVertexRefs.clear();
    reconcileSelection();
    status_.message = shared ? "An entity and a surface share this ID. Select a unique object to edit."
        : status_.selection
        ? "Selected " + *status_.selection
        : "Selection cleared";
}

bool EditorSession::hasObjectSelection() const {
    if (!status_.selection) return false;
    const auto snapshot = store_.snapshot();
    return snapshot.world->entities.contains(*status_.selection)
        || snapshot.world->surfaces.contains(*status_.selection);
}

void EditorSession::setSelectedElement(std::optional<std::size_t> index) {
    status_.selectedElement = index;
    status_.selectedVertexRefs.clear();
    if (index && status_.selection) {
        const auto snapshot = store_.snapshot();
        const auto found = snapshot.world->entities.find(*status_.selection);
        if (found != snapshot.world->entities.end()) {
            for (const std::uint16_t vertex : verticesForElement(
                     found->second, status_.selectionMode, *index)) {
                status_.selectedVertexRefs.insert(
                    {*status_.selection, vertex});
            }
        }
    }
    reconcileSelection();
    status_.message = index
        ? "Selected " + toString(status_.selectionMode)
            + " " + std::to_string(*index)
        : "Element selection cleared";
}

void EditorSession::setSelectionMode(EditorSelectionMode mode) {
    status_.selectionMode = mode;
    status_.selectedElement.reset();
    reconcileSelection();
    status_.message = toString(mode) + " selection mode";
}

void EditorSession::selectEntityElement(
    const std::string& id,
    EditorSelectionMode mode,
    std::size_t elementIndex,
    bool additive) {
    const auto snapshot = store_.snapshot();
    const auto found = snapshot.world->entities.find(id);
    if (found == snapshot.world->entities.end()) {
        throw std::out_of_range("Unknown component: " + id);
    }
    const std::vector<std::uint16_t> implied =
        verticesForElement(found->second, mode, elementIndex);
    std::set<EditorVertexRef> impliedReferences;
    for (const std::uint16_t vertex : implied) {
        impliedReferences.insert({id, vertex});
    }
    const bool sameLogicalSelection =
        status_.selection && *status_.selection == id
        && status_.selectionMode == mode
        && status_.selectedElement == elementIndex
        && status_.selectedVertexRefs == impliedReferences;

    if (!additive) {
        if (sameLogicalSelection) {
            status_.selectedElement.reset();
            status_.selectedVertexRefs.clear();
            if (mode == EditorSelectionMode::Object) {
                status_.selection.reset();
            }
            reconcileSelection();
            status_.message = "Element selection cleared";
            return;
        }
        status_.selectedVertexRefs = impliedReferences;
    } else {
        const bool allSelected = std::all_of(
            impliedReferences.begin(), impliedReferences.end(),
            [&](const EditorVertexRef& reference) {
                return status_.selectedVertexRefs.contains(reference);
            });
        if (allSelected) {
            for (const EditorVertexRef& reference : impliedReferences) {
                status_.selectedVertexRefs.erase(reference);
            }
        } else {
            status_.selectedVertexRefs.insert(
                impliedReferences.begin(), impliedReferences.end());
        }
    }

    status_.selection = id;
    status_.selectionMode = mode;
    status_.selectedElement = additive
        ? std::nullopt
        : std::optional<std::size_t>{elementIndex};
    reconcileSelection();
    status_.message = status_.selectedVertexRefs.empty()
        ? "Element selection cleared"
        : std::to_string(status_.selectedVertexRefs.size())
            + " vertices selected";
}

void EditorSession::transformSelectedVertices(const Vec3& translation) {
    if (!finite(translation)) {
        throw std::invalid_argument("Selection translation must be finite");
    }
    validateVertexSelection(status_.selectedVertexRefs);
    if (length(translation) <= 1e-12) {
        status_.message = "Selection already at target";
        return;
    }
    applyCurrentSpaceTransform(
        status_.selectedVertexRefs,
        "transformed",
        [&](const Vec3& vertex) {
            return vertex + translation;
        });
}

void EditorSession::rotateSelectedVertices(
    const Vec3& axis,
    double radians,
    const Vec3& pivot) {
    if (!finite(axis) || !std::isfinite(radians) || !finite(pivot)) {
        throw std::invalid_argument("Selection rotation must be finite");
    }
    if (length(axis) <= 1e-12) {
        throw std::invalid_argument("Selection rotation axis must be nonzero");
    }
    validateVertexSelection(status_.selectedVertexRefs);
    if (std::abs(radians) <= 1e-12) {
        status_.message = "Selection already at target";
        return;
    }
    const Vec3 unitAxis = normalized(axis);
    const double cosine = std::cos(radians);
    const double sine = std::sin(radians);
    applyCurrentSpaceTransform(
        status_.selectedVertexRefs,
        "rotated",
        [&](const Vec3& vertex) {
            const Vec3 relative = vertex - pivot;
            return pivot
                + relative * cosine
                + crossProduct(unitAxis, relative) * sine
                + unitAxis * (dot(unitAxis, relative) * (1.0 - cosine));
        });
}

void EditorSession::scaleSelectedVertices(
    const Vec3& factors,
    const Vec3& pivot) {
    if (!finite(factors) || !finite(pivot)) {
        throw std::invalid_argument("Selection scale must be finite");
    }
    if (factors.x <= 1e-9 || factors.y <= 1e-9 || factors.z <= 1e-9) {
        throw std::invalid_argument(
            "Selection scale factors must be positive and nondegenerate");
    }
    validateVertexSelection(status_.selectedVertexRefs);
    if (std::abs(factors.x - 1.0) <= 1e-12
        && std::abs(factors.y - 1.0) <= 1e-12
        && std::abs(factors.z - 1.0) <= 1e-12) {
        status_.message = "Selection already at target";
        return;
    }
    applyCurrentSpaceTransform(
        status_.selectedVertexRefs,
        "scaled",
        [&](const Vec3& vertex) {
            const Vec3 relative = vertex - pivot;
            return Vec3{
                pivot.x + relative.x * factors.x,
                pivot.y + relative.y * factors.y,
                pivot.z + relative.z * factors.z,
            };
        });
}

void EditorSession::storeSnapSelection() {
    if (status_.selectedVertexRefs.empty()) {
        throw std::invalid_argument("No editable vertices are selected");
    }
    reconcileSelection();
    if (status_.selectedVertexRefs.empty()) {
        throw std::invalid_argument("No editable vertices are selected");
    }
    storedSnapSelection_ =
        StoredSnapSelection{status_.selectedVertexRefs};
    status_.snapSelectionStored =
        storedSnapSelection_.has_value();
    status_.message =
        std::to_string(status_.selectedVertexRefs.size())
        + " vertices stored for snap";
}

void EditorSession::cancelStoredSnapSelection() {
    storedSnapSelection_.reset();
    reconcileSelection();
    status_.message = "Snap cancelled";
}

void EditorSession::snapStoredSelection(
    const std::string& fromEntityId,
    std::size_t fromVertexIndex,
    const std::string& toEntityId,
    std::size_t toVertexIndex) {
    if (!storedSnapSelection_) {
        throw std::invalid_argument("No snap selection has been stored");
    }
    const auto snapshot = store_.snapshot();
    const auto from = snapshot.world->entities.find(fromEntityId);
    const auto to = snapshot.world->entities.find(toEntityId);
    if (from == snapshot.world->entities.end()) {
        throw std::out_of_range("Unknown snap source vertex");
    }
    if (to == snapshot.world->entities.end()) {
        throw std::out_of_range("Unknown snap target vertex");
    }
    if (fromVertexIndex >= editableVertexCount(from->second)) {
        throw std::out_of_range("Unknown snap source vertex");
    }
    if (toVertexIndex >= editableVertexCount(to->second)) {
        throw std::out_of_range("Unknown snap target vertex");
    }
    Vec3 translation =
        entityPointToCurrent(
            to->second, editableVertex(to->second, toVertexIndex))
        - entityPointToCurrent(
            from->second, editableVertex(from->second, fromVertexIndex));
    if (!status_.snapAxes[0]) translation.x = 0.0;
    if (!status_.snapAxes[1]) translation.y = 0.0;
    if (!status_.snapAxes[2]) translation.z = 0.0;
    validateVertexSelection(storedSnapSelection_->vertices);
    if (length(translation) > 1e-12) {
        applyCurrentSpaceTransform(
            storedSnapSelection_->vertices,
            "snapped",
            [&](const Vec3& vertex) {
                return vertex + translation;
            });
    }
    status_.selectedVertexRefs =
        storedSnapSelection_->vertices;
    if (!status_.selectedVertexRefs.empty()) {
        status_.selection =
            status_.selectedVertexRefs.begin()->entityId;
    }
    status_.selectedElement.reset();
    storedSnapSelection_.reset();
    reconcileSelection();
    status_.message =
        std::to_string(status_.selectedVertexRefs.size())
        + " vertices snapped";
}

void EditorSession::setSnapAxisEnabled(
    std::size_t axisIndex,
    bool enabled) {
    if (axisIndex >= status_.snapAxes.size()) {
        throw std::out_of_range("Unknown snap axis");
    }
    std::array<bool, 3> changed = status_.snapAxes;
    changed[axisIndex] = enabled;
    if (std::none_of(changed.begin(), changed.end(),
                     [](bool value) { return value; })) {
        throw std::invalid_argument(
            "Snap requires at least one enabled axis");
    }
    status_.snapAxes = changed;
    const char axes[] = {'X', 'Y', 'Z'};
    std::string active;
    for (std::size_t index = 0; index < changed.size(); ++index) {
        if (changed[index]) active += axes[index];
    }
    status_.message = "Snap axes " + active;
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

std::string EditorSession::nextObjectName(const std::string& prefix) {
    const auto snapshot = store_.snapshot();
    const auto& world = *snapshot.world;
    for (;;) {
        const auto id = prefix + '-' + std::to_string(nextObjectId_++);
        // A new shape must not inherit a retired object's visibility or collection.
        if (!world.entities.contains(id) && !world.surfaces.contains(id)
            && !world.sections.contains(id) && !world.portals.contains(id)
            && !world.cameraDefinitions.contains(id) && !world.lightZones.contains(id)
            && !world.lightFixtures.contains(id) && !world.labels.contains("editor.hidden." + id)
            && !world.labels.contains("editor.collection_of." + id)) return id;
    }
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
    status_.selectedVertexRefs.clear();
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

bool EditorSession::canDuplicateObject(const std::string& id) const {
    if (status_.selectionMode != EditorSelectionMode::Object) return false;
    const auto snapshot = store_.snapshot();
    const auto& world = *snapshot.world;
    if (editorObjectHidden(world, id)) return false;
    const auto entity = world.entities.find(id);
    const auto surface = world.surfaces.find(id);
    // The Explorer cannot distinguish two kinds of geometry sharing one ID.
    if (surface != world.surfaces.end()) {
        return entity == world.entities.end() && surface->second.active && !surface->second.locked;
    }
    if (entity == world.entities.end()) return false;
    const auto& object = entity->second;
    return object.active && !object.locked && object.kind != EntityKind::Person
        && object.kind != EntityKind::Camera && object.kind != EntityKind::LightZone;
}

bool EditorSession::canDuplicateSelection() const {
    if (!status_.selection || !canDuplicateObject(*status_.selection)) return false;
    const auto& vertices = status_.selectedVertexRefs;
    if (vertices.empty()) return true;
    const auto& id = *status_.selection;
    const auto snapshot = store_.snapshot();
    const auto entity = snapshot.world->entities.find(id);
    return entity != snapshot.world->entities.end() && vertices.begin()->entityId == id
        && vertices.rbegin()->entityId == id && vertices.size() == editableVertexCount(entity->second);
}

bool EditorSession::validCopySpacing(int copies, const Vec3& step) {
    return copies > 0 && copies <= kMaxCopies && length(step) > 1e-12
        && std::isfinite(lengthSquared(step * copies));
}

void EditorSession::duplicateSelection(int copies, const Vec3& step) {
    if (!canDuplicateSelection()) {
        throw std::invalid_argument("Select one visible, unlocked shape in Object mode.");
    }
    if (!validCopySpacing(copies, step)) {
        throw std::invalid_argument("Choose a valid copy count and a nonzero step in metres.");
    }
    const auto snapshot = store_.snapshot();
    const auto& world = *snapshot.world;
    const auto& id = *status_.selection;
    const auto entity = world.entities.find(id);
    const auto collection = editorObjectCollection(world, id);
    auto prefix = id + "-copy";
    const auto suffix = id.rfind('-');
    if (suffix != std::string::npos && suffix + 1 < id.size()
        && std::string_view(id).substr(0, suffix).ends_with("-copy")
        && id.find_first_not_of("0123456789", suffix + 1) == std::string::npos) {
        prefix = id.substr(0, suffix);
    }
    std::vector<WorldEdit> edits;
    std::string last;
    for (int index = 1; index <= copies; ++index) {
        const auto offset = step * index;
        const auto translate = [&](Vec3& point) {
            const auto destination = point + offset;
            // Even a finite offset can collapse a room-sized mesh to one point.
            if (!finite(destination) || lengthSquared((destination - offset) - point) > 1e-18) {
                throw std::invalid_argument("Use a smaller step to preserve the shape.");
            }
            point = destination;
        };
        last = nextObjectName(prefix);
        if (entity != world.entities.end()) {
            auto copy = entity->second;
            copy.id = last;
            translate(copy.closedBounds.min);
            translate(copy.closedBounds.max);
            for (auto& point : copy.controlVertices) translate(point);
            edits.emplace_back(SetEntityEdit{last, std::move(copy)});
        } else {
            auto copy = world.surfaces.at(id);
            copy.id = last;
            copy.provenance = Provenance::Authored;
            for (auto& point : copy.vertices) translate(point);
            edits.emplace_back(SetSurfaceEdit{last, std::move(copy)});
        }
        if (!collection.empty()) {
            edits.emplace_back(SetLabelEdit{"editor.collection_of." + last, collection});
        }
    }
    store_.apply({transactionId(), "editor", 0, std::move(edits)});
    storedSnapSelection_.reset();
    if (entity != world.entities.end()) selectEntityElement(last, EditorSelectionMode::Object);
    else setSelection(last);
    status_.message = "Created " + std::to_string(copies) + (copies == 1 ? " copy" : " copies");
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
    EditorMesh mesh = editableMesh(entity);
    if (faceIndex >= mesh.faces.size() || mesh.faces[faceIndex].size() < 3) {
        throw std::out_of_range("Unknown editable face");
    }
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
    status_.selection = id;
    status_.selectedVertexRefs.clear();
    for (const std::uint16_t vertex : extruded) {
        status_.selectedVertexRefs.insert({id, vertex});
    }
    reconcileSelection();
    status_.message = "Face extruded";
}

void EditorSession::splitEntityEdges(
    const std::string& id,
    const std::vector<EditorEdgeSplit>& splits) {
    if (splits.empty()) {
        status_.message = "Knife line did not cross an edge";
        return;
    }
    const auto snapshot = store_.snapshot();
    const auto found = snapshot.world->entities.find(id);
    if (found == snapshot.world->entities.end()) {
        throw std::out_of_range("Unknown component: " + id);
    }
    if (found->second.locked) {
        throw std::invalid_argument(
            "Locked components cannot be cut");
    }
    EditorMesh mesh = editableMesh(found->second);
    std::map<std::size_t, double> uniqueSplits;
    for (const EditorEdgeSplit& split : splits) {
        if (split.edgeIndex >= mesh.edges.size()) {
            throw std::out_of_range("Unknown editable edge");
        }
        if (!std::isfinite(split.amount)
            || split.amount <= 1e-6
            || split.amount >= 1.0 - 1e-6) {
            throw std::invalid_argument(
                "Knife intersections must lie inside an edge");
        }
        uniqueSplits.emplace(split.edgeIndex, split.amount);
    }
    if (mesh.vertices.size() + uniqueSplits.size() > 65'535) {
        throw std::length_error("Editable mesh vertex limit reached");
    }

    using EdgeKey = std::pair<std::uint16_t, std::uint16_t>;
    const auto edgeKey = [](std::uint16_t first,
                            std::uint16_t second) {
        return first < second
            ? EdgeKey{first, second}
            : EdgeKey{second, first};
    };
    std::map<EdgeKey, std::uint16_t> insertedByEdge;
    std::vector<std::array<std::uint16_t, 2>> changedEdges;
    changedEdges.reserve(mesh.edges.size() + uniqueSplits.size());
    for (std::size_t index = 0; index < mesh.edges.size(); ++index) {
        const auto& edge = mesh.edges[index];
        const auto split = uniqueSplits.find(index);
        if (split == uniqueSplits.end()) {
            changedEdges.push_back(edge);
            continue;
        }
        const std::uint16_t inserted =
            static_cast<std::uint16_t>(mesh.vertices.size());
        mesh.vertices.push_back(
            mesh.vertices[edge[0]]
            + (mesh.vertices[edge[1]] - mesh.vertices[edge[0]])
                * split->second);
        insertedByEdge[edgeKey(edge[0], edge[1])] = inserted;
        changedEdges.push_back({edge[0], inserted});
        changedEdges.push_back({inserted, edge[1]});
    }
    mesh.edges = std::move(changedEdges);

    for (std::vector<std::uint16_t>& face : mesh.faces) {
        std::vector<std::uint16_t> changed;
        changed.reserve(face.size() * 2);
        for (std::size_t index = 0; index < face.size(); ++index) {
            const std::uint16_t first = face[index];
            const std::uint16_t second =
                face[(index + 1) % face.size()];
            changed.push_back(first);
            const auto inserted =
                insertedByEdge.find(edgeKey(first, second));
            if (inserted != insertedByEdge.end()) {
                changed.push_back(inserted->second);
            }
        }
        face = std::move(changed);
    }

    updateEntityMesh(id, mesh);
    status_.selection = id;
    status_.selectedElement.reset();
    status_.selectedVertexRefs.clear();
    for (const auto& [edge, vertex] : insertedByEdge) {
        static_cast<void>(edge);
        status_.selectedVertexRefs.insert({id, vertex});
    }
    status_.selectionMode = EditorSelectionMode::Vertex;
    reconcileSelection();
    status_.message =
        std::to_string(insertedByEdge.size())
        + (insertedByEdge.size() == 1
            ? " knife vertex inserted"
            : " knife vertices inserted");
}

void EditorSession::deleteSelection() {
    if (!status_.selection) return;
    const auto snapshot = store_.snapshot();
    const std::string id = *status_.selection;
    const auto entity = snapshot.world->entities.find(id);
    const auto surface = snapshot.world->surfaces.find(id);
    const bool hasEntity = entity != snapshot.world->entities.end();
    const bool hasSurface = surface != snapshot.world->surfaces.end();
    std::vector<WorldEdit> edits;
    if (hasEntity || hasSurface) {
        if (hasEntity ? entity->second.locked : surface->second.locked) {
            status_.message = "Selection is locked";
            return;
        }
        if (hasEntity) edits.emplace_back(SetEntityEdit{id, std::nullopt});
        else edits.emplace_back(SetSurfaceEdit{id, std::nullopt});
        // An entity and a surface can share an ID and its editor metadata.
        if (!(hasEntity && hasSurface)) {
            for (const auto* prefix : {"editor.hidden.", "editor.collection_of."}) {
                const auto key = prefix + id;
                if (snapshot.world->labels.contains(key)) {
                    edits.emplace_back(SetLabelEdit{key, std::nullopt});
                }
            }
        }
    } else if (const auto voxel = selectedVoxelKey(*snapshot.world, id)) {
        edits.emplace_back(SetVoxelEdit{*voxel, std::nullopt});
    } else {
        setSelection(std::nullopt);
        return;
    }
    store_.apply({transactionId(), "editor", 0, std::move(edits)});
    status_.selection.reset();
    status_.selectedElement.reset();
    std::erase_if(
        status_.selectedVertexRefs,
        [&](const EditorVertexRef& reference) {
            return reference.entityId == id;
        });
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

void EditorSession::setPersonPath(
    const std::string& id,
    PersonPath path) {
    const auto snapshot = store_.snapshot();
    const auto found = snapshot.world->entities.find(id);
    if (found == snapshot.world->entities.end()) {
        throw std::out_of_range("Unknown component: " + id);
    }
    if (found->second.kind != EntityKind::Person) {
        throw std::invalid_argument(
            "Only person entities can own a programmed path");
    }
    if (found->second.locked) {
        throw std::invalid_argument(
            "Locked people cannot have their path edited");
    }
    std::string reason;
    if (!validatePersonPath(path, reason)) {
        throw std::invalid_argument("Invalid person path: " + reason);
    }
    SpatialEntity changed = found->second;
    changed.personPath = std::move(path);
    store_.apply({
        transactionId(), "editor", 0,
        {SetEntityEdit{id, std::move(changed)}},
    });
    transport_.pause();
    status_.message = "Programmed path updated for " + id;
    refreshRevision();
}

void EditorSession::clearPersonPath(const std::string& id) {
    const auto snapshot = store_.snapshot();
    const auto found = snapshot.world->entities.find(id);
    if (found == snapshot.world->entities.end()) {
        throw std::out_of_range("Unknown component: " + id);
    }
    if (found->second.kind != EntityKind::Person) {
        throw std::invalid_argument(
            "Only person entities can own a programmed path");
    }
    if (found->second.locked) {
        throw std::invalid_argument(
            "Locked people cannot have their path edited");
    }
    if (!found->second.personPath) {
        status_.message = "Person has no programmed path";
        return;
    }
    SpatialEntity changed = found->second;
    changed.personPath.reset();
    store_.apply({
        transactionId(), "editor", 0,
        {SetEntityEdit{id, std::move(changed)}},
    });
    transport_.reset();
    status_.message = "Programmed path cleared for " + id;
    refreshRevision();
}

void EditorSession::appendPersonPathKeyframe(
    const std::string& id,
    std::int64_t atNs,
    const Vec3& worldPosition,
    const Vec3& gazeDirection) {
    const auto snapshot = store_.snapshot();
    const auto found = snapshot.world->entities.find(id);
    if (found == snapshot.world->entities.end()) {
        throw std::out_of_range("Unknown component: " + id);
    }
    const SpatialEntity& entity = found->second;
    if (entity.kind != EntityKind::Person) {
        throw std::invalid_argument(
            "Only person entities can own a programmed path");
    }
    if (!finite(worldPosition) || !finite(gazeDirection)
        || lengthSquared(gazeDirection) <= 1e-12) {
        throw std::invalid_argument(
            "Path positions and gaze directions must be finite");
    }
    PersonPath path = entity.personPath.value_or(PersonPath{});
    if (path.keyframes.empty()) {
        path.keyframes.push_back({
            0, {0.0, 0.0, 0.0},
            lengthSquared(entity.gazeDirection) <= 1e-12
                ? Vec3{0.0, 0.0, 1.0}
                : normalized(entity.gazeDirection),
        });
    }
    if (atNs <= path.keyframes.back().atNs) {
        throw std::invalid_argument(
            "A new path keyframe must be later than the previous keyframe");
    }
    path.keyframes.push_back({
        atNs,
        worldPosition - detail::personAnchor(entity),
        normalized(gazeDirection),
    });
    setPersonPath(id, std::move(path));
}

void EditorSession::setPersonPathLoop(
    const std::string& id,
    bool loop) {
    const auto snapshot = store_.snapshot();
    const auto found = snapshot.world->entities.find(id);
    if (found == snapshot.world->entities.end()
        || !found->second.personPath) {
        throw std::invalid_argument(
            "A programmed path is required before changing loop mode");
    }
    PersonPath path = *found->second.personPath;
    path.loop = loop;
    setPersonPath(id, std::move(path));
}

void EditorSession::setPropertyBoundary(
    std::optional<PropertyBoundary> boundary) {
    store_.apply({
        transactionId(), "editor", 0,
        {SetPropertyBoundaryEdit{std::move(boundary)}},
    });
    status_.message = store_.snapshot().world->propertyBoundary
        ? "Property boundary updated"
        : "Property boundary removed";
    refreshRevision();
}

void EditorSession::setSection(Section section) {
    if (section.id.empty()) {
        throw std::invalid_argument("A section ID is required");
    }
    const std::string id = section.id;
    store_.apply({
        transactionId(), "editor", 0,
        {SetSectionEdit{id, std::move(section)}},
    });
    status_.message = "Section updated: " + id;
    refreshRevision();
}

void EditorSession::removeSection(const std::string& id) {
    const WorldSnapshot snapshot = store_.snapshot();
    if (!snapshot.world->sections.contains(id)) {
        throw std::out_of_range("Unknown section: " + id);
    }
    std::vector<WorldEdit> edits;
    edits.emplace_back(SetSectionEdit{id, std::nullopt});
    for (const auto& [portalId, portal] : snapshot.world->portals) {
        if (portal.fromSectionId == id || portal.toSectionId == id) {
            edits.emplace_back(SetPortalEdit{portalId, std::nullopt});
        }
    }
    for (const auto& [cameraId, camera] :
         snapshot.world->cameraDefinitions) {
        if (std::find(
                camera.coveredSectionIds.begin(),
                camera.coveredSectionIds.end(), id)
            == camera.coveredSectionIds.end()) {
            continue;
        }
        CameraDefinition changed = camera;
        std::erase(changed.coveredSectionIds, id);
        edits.emplace_back(SetCameraDefinitionEdit{
            cameraId, std::move(changed)});
    }
    for (const auto& [zoneId, zone] : snapshot.world->lightZones) {
        if (zone.sectionId != id) continue;
        Zone changed = zone;
        changed.sectionId.clear();
        changed.confirmed = false;
        edits.emplace_back(SetLightZoneEdit{zoneId, std::move(changed)});
    }
    store_.apply({
        transactionId(), "editor", 0, std::move(edits),
    });
    status_.message =
        "Section removed with dependent portal assignments: " + id;
    refreshRevision();
}

void EditorSession::setPortal(Portal portal) {
    if (portal.id.empty()) {
        throw std::invalid_argument("A portal ID is required");
    }
    const std::string id = portal.id;
    store_.apply({
        transactionId(), "editor", 0,
        {SetPortalEdit{id, std::move(portal)}},
    });
    status_.message = "Portal updated: " + id;
    refreshRevision();
}

void EditorSession::removePortal(const std::string& id) {
    if (!store_.snapshot().world->portals.contains(id)) {
        throw std::out_of_range("Unknown portal: " + id);
    }
    store_.apply({
        transactionId(), "editor", 0,
        {SetPortalEdit{id, std::nullopt}},
    });
    status_.message = "Portal removed: " + id;
    refreshRevision();
}

void EditorSession::setCameraDefinition(CameraDefinition camera) {
    if (camera.id.empty()) {
        throw std::invalid_argument("A camera ID is required");
    }
    const std::string id = camera.id;
    store_.apply({
        transactionId(), "editor", 0,
        {SetCameraDefinitionEdit{id, std::move(camera)}},
    });
    status_.message = "Authored camera updated: " + id;
    refreshRevision();
}

void EditorSession::removeCameraDefinition(const std::string& id) {
    const WorldSnapshot snapshot = store_.snapshot();
    if (!snapshot.world->cameraDefinitions.contains(id)) {
        throw std::out_of_range("Unknown camera: " + id);
    }
    std::vector<WorldEdit> edits{
        SetCameraDefinitionEdit{id, std::nullopt},
    };
    for (const auto& [portalId, portal] : snapshot.world->portals) {
        if (std::find(
                portal.expectedCameraIds.begin(),
                portal.expectedCameraIds.end(), id)
            == portal.expectedCameraIds.end()) {
            continue;
        }
        Portal changed = portal;
        std::erase(changed.expectedCameraIds, id);
        changed.confirmed = false;
        edits.emplace_back(
            SetPortalEdit{portalId, std::move(changed)});
    }
    store_.apply({
        transactionId(), "editor", 0, std::move(edits),
    });
    status_.message =
        "Camera removed from authored coverage: " + id;
    refreshRevision();
}

void EditorSession::setLightZone(Zone zone) {
    if (zone.id.empty()) {
        throw std::invalid_argument("A light-zone ID is required");
    }
    const std::string id = zone.id;
    store_.apply({
        transactionId(), "editor", 0,
        {SetLightZoneEdit{id, std::move(zone)}},
    });
    status_.message = "Light zone updated: " + id;
    refreshRevision();
}

void EditorSession::removeLightZone(const std::string& id) {
    const WorldSnapshot snapshot = store_.snapshot();
    if (!snapshot.world->lightZones.contains(id)) {
        throw std::out_of_range("Unknown light zone: " + id);
    }
    std::vector<WorldEdit> edits{
        SetLightZoneEdit{id, std::nullopt},
    };
    for (const auto& [fixtureId, fixture] :
         snapshot.world->lightFixtures) {
        if (std::find(
                fixture.zoneIds.begin(), fixture.zoneIds.end(), id)
            == fixture.zoneIds.end()) {
            continue;
        }
        LightFixture changed = fixture;
        std::erase(changed.zoneIds, id);
        if (changed.zoneIds.empty()) {
            changed.managed = false;
        }
        edits.emplace_back(
            SetLightFixtureEdit{fixtureId, std::move(changed)});
    }
    store_.apply({
        transactionId(), "editor", 0, std::move(edits),
    });
    status_.message =
        "Light zone removed and fixture assignments cleared: " + id;
    refreshRevision();
}

void EditorSession::setLightFixture(LightFixture fixture) {
    if (fixture.id.empty()) {
        throw std::invalid_argument("A light-fixture ID is required");
    }
    const std::string id = fixture.id;
    store_.apply({
        transactionId(), "editor", 0,
        {SetLightFixtureEdit{id, std::move(fixture)}},
    });
    status_.message = "Light fixture updated: " + id;
    refreshRevision();
}

void EditorSession::removeLightFixture(const std::string& id) {
    const WorldSnapshot snapshot = store_.snapshot();
    if (!snapshot.world->lightFixtures.contains(id)) {
        throw std::out_of_range("Unknown light fixture: " + id);
    }
    std::vector<WorldEdit> edits{
        SetLightFixtureEdit{id, std::nullopt},
    };
    for (const auto& [zoneId, zone] : snapshot.world->lightZones) {
        if (std::find(
                zone.fixtureIds.begin(), zone.fixtureIds.end(), id)
            == zone.fixtureIds.end()) {
            continue;
        }
        Zone changed = zone;
        std::erase(changed.fixtureIds, id);
        changed.confirmed = false;
        edits.emplace_back(SetLightZoneEdit{zoneId, std::move(changed)});
    }
    store_.apply({
        transactionId(), "editor", 0, std::move(edits),
    });
    status_.message =
        "Light fixture removed from mapped zones: " + id;
    refreshRevision();
}

void EditorSession::setLightAssignment(
    const std::string& zoneId,
    const std::string& fixtureId,
    bool assigned) {
    const WorldSnapshot snapshot = store_.snapshot();
    const auto zone = snapshot.world->lightZones.find(zoneId);
    const auto fixture =
        snapshot.world->lightFixtures.find(fixtureId);
    if (zone == snapshot.world->lightZones.end()) {
        throw std::out_of_range("Unknown light zone: " + zoneId);
    }
    if (fixture == snapshot.world->lightFixtures.end()) {
        throw std::out_of_range(
            "Unknown light fixture: " + fixtureId);
    }
    Zone changedZone = zone->second;
    LightFixture changedFixture = fixture->second;
    const auto update = [assigned](std::vector<std::string>& values,
                                   const std::string& value) {
        if (assigned) {
            if (std::find(values.begin(), values.end(), value)
                == values.end()) {
                values.push_back(value);
                std::sort(values.begin(), values.end());
            }
        } else {
            std::erase(values, value);
        }
    };
    update(changedZone.fixtureIds, fixtureId);
    update(changedFixture.zoneIds, zoneId);
    if (!assigned) {
        changedZone.confirmed = false;
        if (changedFixture.zoneIds.empty()) {
            changedFixture.managed = false;
        }
    }
    store_.apply({
        transactionId(), "editor", 0,
        {
            SetLightZoneEdit{zoneId, std::move(changedZone)},
            SetLightFixtureEdit{
                fixtureId, std::move(changedFixture)},
        },
    });
    status_.message = assigned
        ? "Fixture assigned to light zone"
        : "Fixture removed from light zone";
    refreshRevision();
}

void EditorSession::playSimulation() {
    if (transport_.state() == TimelinePlaybackState::Completed) {
        transport_.reset();
    }
    transport_.play();
    refreshPlaybackStatus();
    status_.message = "Simulation playing";
}

void EditorSession::pauseSimulation() {
    transport_.pause();
    refreshPlaybackStatus();
    status_.message = "Simulation paused";
}

void EditorSession::resumeSimulation() {
    transport_.resume();
    refreshPlaybackStatus();
    status_.message = "Simulation resumed";
}

void EditorSession::resetSimulation() {
    transport_.reset();
    refreshPlaybackStatus();
    status_.message = "Simulation reset";
}

void EditorSession::seekSimulation(std::int64_t atNs) {
    transport_.seek(
        atNs, playbackDurationNs(), hasLoopingPersonPath());
    refreshPlaybackStatus();
    status_.message = "Simulation seeked";
}

void EditorSession::setSimulationRate(TimelineRate rate) {
    transport_.setRate(rate);
    refreshPlaybackStatus();
    status_.message = "Simulation rate changed";
}

void EditorSession::advanceSimulation(std::int64_t elapsedNs) {
    transport_.advance(
        elapsedNs, playbackDurationNs(), hasLoopingPersonPath());
    refreshPlaybackStatus();
}

void EditorSession::stepSimulation(std::int64_t durationNs) {
    if (durationNs < 0) {
        seekSimulation(std::max<std::int64_t>(
            0, transport_.playheadNs() + durationNs));
        return;
    }
    transport_.step(
        durationNs, playbackDurationNs(), hasLoopingPersonPath());
    refreshPlaybackStatus();
    status_.message = "Simulation stepped";
}

void EditorSession::setObjectHidden(
    std::string id,
    bool hidden) {
    const auto snapshot = store_.snapshot();
    if (!snapshot.world->entities.contains(id)
        && !snapshot.world->surfaces.contains(id)) {
        throw std::out_of_range("Unknown editor object: " + id);
    }
    if (editorObjectHidden(*snapshot.world, id) == hidden) return;
    store_.apply({
        transactionId(), "editor", 0,
        {SetLabelEdit{
            "editor.hidden." + id,
            hidden
                ? std::optional<std::string>{"true"}
                : std::nullopt}},
    });
    status_.message = hidden
        ? "Hidden " + id : "Shown " + id;
    refreshRevision(hidden ? snapshot.world.get() : nullptr);
}

void EditorSession::setCollectionHidden(std::string collection, bool hidden) {
    if (collection.empty()) throw std::invalid_argument("Select a collection");
    const auto snapshot = store_.snapshot();
    const auto& world = *snapshot.world;
    std::vector<WorldEdit> edits;
    constexpr std::string_view prefix = "editor.collection_of.";
    for (const auto& [key, path] : world.labels) {
        if (!key.starts_with(prefix) || !inCollection(path, collection)) continue;
        const auto id = key.substr(prefix.size());
        if ((!world.entities.contains(id) && !world.surfaces.contains(id))
            || editorObjectHidden(world, id) == hidden) continue;
        edits.emplace_back(SetLabelEdit{"editor.hidden." + id,
            hidden ? std::optional<std::string>{"true"} : std::nullopt});
    }
    if (edits.empty()) {
        status_.message = "No visibility changes in " + collection;
        return;
    }
    store_.apply({transactionId(), "editor", 0, std::move(edits)});
    status_.message = (hidden ? "Hidden " : "Shown ") + collection;
    refreshRevision(hidden ? &world : nullptr);
}

void EditorSession::showOnlySelection() {
    if (!hasObjectSelection()) {
        status_.message = "Select objects to keep visible.";
        return;
    }
    const auto snapshot = store_.snapshot();
    const auto& world = *snapshot.world;
    std::set<std::string_view> keep;
    for (const auto& vertex : status_.selectedVertexRefs) keep.insert(vertex.entityId);
    if (keep.empty()) keep.insert(*status_.selection);
    std::vector<WorldEdit> edits;
    const auto update = [&](const std::string& id) {
        const bool hide = !keep.contains(id);
        if (editorObjectHidden(world, id) != hide) {
            edits.emplace_back(SetLabelEdit{"editor.hidden." + id,
                hide ? std::optional<std::string>{"true"} : std::nullopt});
        }
    };
    for (const auto& [id, entity] : world.entities) update(id);
    for (const auto& [id, surface] : world.surfaces) {
        if (!world.entities.contains(id)) update(id);
    }
    if (edits.empty()) return;
    store_.apply({transactionId(), "editor", 0, std::move(edits)});
    status_.message = "Other objects are translucent. Undo restores previous visibility.";
    refreshRevision(&world);
}

void EditorSession::showAllHidden() {
    const auto snapshot = store_.snapshot();
    std::vector<WorldEdit> edits;
    // Hidden labels are unique even when an entity and surface share an ID.
    // Publish one user action as one snapshot and one undo step.
    constexpr std::string_view prefix = "editor.hidden.";
    for (const auto& [key, value] : snapshot.world->labels) {
        if (!key.starts_with(prefix)) continue;
        const std::string id = key.substr(prefix.size());
        if ((snapshot.world->entities.contains(id)
             || snapshot.world->surfaces.contains(id))
            && editorObjectHidden(*snapshot.world, id)) {
            edits.emplace_back(SetLabelEdit{key, std::nullopt});
        }
    }
    if (edits.empty()) return;
    store_.apply({transactionId(), "editor", 0, std::move(edits)});
    status_.message = "Shown all hidden objects";
    refreshRevision();
}

void EditorSession::setObjectCollection(
    const std::string& id,
    const std::string& collection) {
    const auto snapshot = store_.snapshot();
    if (!snapshot.world->entities.contains(id)
        && !snapshot.world->surfaces.contains(id)) {
        throw std::out_of_range("Unknown editor object: " + id);
    }
    std::vector<WorldEdit> edits;
    if (!collection.empty()) {
        edits.emplace_back(SetLabelEdit{
            "editor.collection." + collection,
            std::string{"true"}});
    }
    edits.emplace_back(SetLabelEdit{
        "editor.collection_of." + id,
        collection.empty()
            ? std::nullopt
            : std::optional<std::string>{collection}});
    store_.apply({
        transactionId(), "editor", 0, std::move(edits),
    });
    status_.message = collection.empty()
        ? "Moved " + id + " to scene root"
        : "Moved " + id + " to " + collection;
    refreshRevision();
}

void EditorSession::createCollection(
    const std::string& collection) {
    if (collection.empty()
        || collection.front() == '/'
        || collection.back() == '/'
        || collection.find("//") != std::string::npos) {
        throw std::invalid_argument(
            "Collection path must contain non-empty names");
    }
    std::vector<WorldEdit> edits;
    std::string current;
    std::istringstream parts(collection);
    std::string part;
    while (std::getline(parts, part, '/')) {
        if (part.empty()) {
            throw std::invalid_argument(
                "Collection path contains an empty name");
        }
        if (!current.empty()) current += '/';
        current += part;
        edits.emplace_back(SetLabelEdit{
            "editor.collection." + current,
            std::string{"true"}});
    }
    store_.apply({
        transactionId(), "editor", 0, std::move(edits),
    });
    status_.message = "Created collection " + collection;
    refreshRevision();
}

void EditorSession::renameCollection(
    const std::string& collection,
    const std::string& replacement) {
    if (collection.empty() || replacement.empty()
        || replacement.front() == '/'
        || replacement.back() == '/'
        || replacement.find("//") != std::string::npos) {
        throw std::invalid_argument("Collection names must be non-empty");
    }
    const auto snapshot = store_.snapshot();
    const std::set<std::string> collections =
        editorCollections(*snapshot.world);
    if (!collections.contains(collection)) {
        throw std::out_of_range(
            "Unknown collection: " + collection);
    }
    const auto remap = [&](const std::string& path) {
        if (path == collection) return replacement;
        if (path.starts_with(collection + '/')) {
            return replacement + path.substr(collection.size());
        }
        return path;
    };
    std::vector<WorldEdit> edits;
    for (const std::string& path : collections) {
        const std::string changed = remap(path);
        if (changed == path) continue;
        edits.emplace_back(SetLabelEdit{
            "editor.collection." + path, std::nullopt});
        edits.emplace_back(SetLabelEdit{
            "editor.collection." + changed,
            std::string{"true"}});
    }
    for (const auto& [key, value] : snapshot.world->labels) {
        constexpr std::string_view prefix =
            "editor.collection_of.";
        if (!key.starts_with(prefix)) continue;
        const std::string changed = remap(value);
        if (changed != value) {
            edits.emplace_back(SetLabelEdit{key, changed});
        }
    }
    if (edits.empty()) return;
    store_.apply({
        transactionId(), "editor", 0, std::move(edits),
    });
    status_.message =
        "Renamed collection to " + replacement;
    refreshRevision();
}

void EditorSession::worldReloaded() {
    storedSnapSelection_.reset();
    previousView_.reset();
    transport_.reset();
    pathMetadataWorld_.reset();
    status_.selection.reset();
    status_.selectedElement.reset();
    status_.selectedVertexRefs.clear();
    status_.selectedVertices.clear();
    status_.selectedEdges.clear();
    status_.selectedFaces.clear();
    status_.snapSelectionStored = false;
    status_.message = "Layout loaded";
    refreshRevision();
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
           << "  time " << status_.playbackTimeNs / 1'000'000 << " ms"
           << "\nselection " << (status_.selection ? *status_.selection : "-")
           << "  " << status_.message << '\n';
    return output.str();
}

} // namespace lumen
