#include "lumen/editor_app.hpp"
#include "../src/detail/box_topology.hpp"
#include "../src/detail/editor_batch.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <exception>
#include <filesystem>
#include <fstream>
#include <future>
#include <iostream>
#include <limits>
#include <set>
#include <sstream>
#include <stdexcept>
#include <string>
#include <utility>

namespace {

void require(bool condition, const std::string& message) {
    if (!condition) throw std::runtime_error(message);
}

void testVoxelFrameMatchesEditableBox() {
    for (const auto precision : {lumen::PrecisionLevel::Base,
             lumen::PrecisionLevel::Fine, lumen::PrecisionLevel::Detail}) {
        for (const auto semantic : {lumen::SemanticClass::Structure,
                 lumen::SemanticClass::Window, lumen::SemanticClass::Furniture}) {
            lumen::SpatialWorld world;
            const lumen::VoxelKey key{{-2, 1, -3, precision}, 1057};
            lumen::VoxelCell cell;
            cell.occupancy = 0.5F;
            cell.semantic = semantic;
            cell.material = lumen::Material::Mirror;
            world.voxels.emplace(key, cell);
            auto absent = key;
            absent.localIndex = 1058;
            cell.occupancy = 0.49F;
            world.voxels.emplace(absent, cell);
            lumen::EditorApplication voxels(world);
            lumen::SpatialWorld authored;
            lumen::SpatialEntity entity;
            entity.id = "reference-box";
            entity.kind = semantic == lumen::SemanticClass::Window
                ? lumen::EntityKind::Window : lumen::EntityKind::Furniture;
            const auto mesh = lumen::boxMesh(lumen::voxelBounds(key));
            entity.closedBounds = lumen::voxelBounds(key);
            entity.controlVertices = mesh.vertices;
            entity.controlEdges = mesh.edges;
            entity.controlFaces = mesh.faces;
            authored.entities.emplace(entity.id, entity);
            // Structure uses its explicit semantic RGB; compare geometry for all
            // semantics and exact color against the matching editable kinds.
            lumen::EditorApplication boxes(authored);
            for (int cameraIndex = 0; cameraIndex < 2; ++cameraIndex) {
                auto camera = voxels.session().camera();
                camera.position = {10000.25 + cameraIndex, -3.5, -20000.75};
                voxels.session().setCamera(camera);
                boxes.session().setCamera(camera);
                const auto& frame = voxels.renderFrame();
                const auto& reference = boxes.renderFrame();
                require(frame.triangles.size() == 12 && frame.gridLineCount == 125 && frame.lines.size() == 137,
                    "occupied threshold must emit one complete cube and skip subthreshold cell");
                const auto compare = [&](const auto& first, const auto& second) {
                    require(first.x == second.x && first.y == second.y && first.z == second.z,
                        "voxel geometry must retain editable cube corner and triangle order");
                    if (semantic != lumen::SemanticClass::Structure) {
                        require(first.color == second.color,
                            "voxel face shading and translucent edges must match editable box");
                    }
                };
                for (std::size_t index = 0; index < frame.triangles.size(); ++index) {
                    for (std::size_t vertex = 0; vertex < 3; ++vertex)
                        compare(frame.triangles[index].vertices[vertex],
                            reference.triangles[index].vertices[vertex]);
                }
                for (std::size_t index = 0; index < frame.lines.size(); ++index) {
                    for (std::size_t vertex = 0; vertex < 2; ++vertex)
                        compare(frame.lines[index].vertices[vertex], reference.lines[index].vertices[vertex]);
                }
                const auto version = frame.version;
                require(voxels.renderFrame().version == version,
                    "unchanged voxel frame must retain its cache");
                if (semantic == lumen::SemanticClass::Window) {
                    voxels.setVoxelInstancing(true);
                    const auto& glass = voxels.renderFrame();
                    require(!glass.voxelInstances && glass.triangles.size() == 12 && glass.gridLineCount == 125 && glass.lines.size() == 137,
                            "entirely translucent grids use the normal sorted draw without instances");
                    voxels.setVoxelInstancing(false);
                }
            }
        }
    }
}

void testCompactVoxelsPreserveTheExpandedBatch() {
    lumen::SpatialWorld world;
    for (std::uint16_t index = 0; index < 4; ++index) {
        lumen::VoxelCell cell;
        cell.occupancy = index == 3 ? 0.49F : 0.5F;
        cell.semantic = index == 1 ? lumen::SemanticClass::Window
            : index == 2 ? lumen::SemanticClass::Furniture : lumen::SemanticClass::Structure;
        world.voxels.emplace(lumen::VoxelKey{{-40000, 1, -3, lumen::PrecisionLevel::Base}, index}, cell);
    }
    lumen::Zone zone;
    zone.id = "task";
    zone.bounds = {{-1, 0, -1}, {1, 2, 1}};
    world.lightZones.emplace(zone.id, zone);
    lumen::EditorApplication app(std::move(world));
    lumen::detail::EditorBatchBuilder builder;
    const auto prepare = [&]() {
        return builder.prepare(app.renderFrame(), {0, 0, 1280, 720});
    };
    for (const auto offset : {0.0, 40.0, 130.0}) {
        auto camera = app.session().camera();
        camera.position = {-64000.15 + offset, -3.5, -8.25};
        camera.rotationEulerDegrees = {14.0, offset, 0.0};
        app.session().setCamera(camera);
        const auto expanded = prepare();
        app.setVoxelInstancing(true);
        const auto packed = prepare();
        require(packed.voxelCount() == 3 && packed.triangles.empty()
                    && packed.translucentTriangles == expanded.translucentTriangles
                    && packed.translucentTriangles.size() == 36 && packed.gridVertices == 0,
                "only transparent faces need sorting and the distant grid is outside the frustum");
        const auto& vt = packed.voxelViewTransform;
        const auto vertex = [&vt](const lumen::EditorVoxelInstance& cell, unsigned corner, unsigned side) {
            const float ox = (corner & 1U) != 0 ? cell.size : 0.0F;
            const float oy = (corner & 2U) != 0 ? cell.size : 0.0F;
            const float oz = (corner & 4U) != 0 ? cell.size : 0.0F;
            const float rx = (cell.min[0] + ox) + vt[3];
            const float ry = (cell.min[1] + oy) + vt[7];
            const float rz = (cell.min[2] + oz) + vt[11];
            const float px = rx * vt[0] + ry * vt[1] + rz * vt[2];
            const float py = rx * vt[4] + ry * vt[5] + rz * vt[6];
            const float pz = rx * vt[8] + ry * vt[9] + rz * vt[10];
            const auto color = cell.colors[side];
            const auto channel = [color](unsigned shift) {
                return static_cast<float>((color >> shift) & 255U) * (1.0F / 255.0F);
            };
            return lumen::EditorRenderVertex{px, py, pz,
                channel(0), channel(8), channel(16), channel(24)};
        };
        const auto sameVertices = [](const std::vector<lumen::EditorRenderVertex>& a,
                                     const std::vector<lumen::EditorRenderVertex>& b) {
            if (a.size() != b.size()) return false;
            for (std::size_t i = 0; i < a.size(); ++i) {
                const float tol = 1e-4F * std::max({1.0F, std::abs(b[i].x), std::abs(b[i].y), std::abs(b[i].z)});
                if (std::abs(a[i].x - b[i].x) > tol || std::abs(a[i].y - b[i].y) > tol
                    || std::abs(a[i].z - b[i].z) > tol || a[i].red != b[i].red
                    || a[i].green != b[i].green || a[i].blue != b[i].blue
                    || a[i].alpha != b[i].alpha) {
                    return false;
                }
            }
            return true;
        };
        auto lines = packed.lines;
        auto outline = lines.begin() + static_cast<std::ptrdiff_t>(packed.gridVertices);
        std::vector<lumen::EditorRenderVertex> faces;
        for (const auto& cell : *packed.voxelInstances) {
            for (const auto index : lumen::detail::voxelIndices) {
                const unsigned corner = index & 7U;
                const unsigned slot = index >> 3U;
                require(slot <= 6, "voxel indices must use a defined face or outline color");
                if (slot == 6) {
                    outline = lines.insert(outline, vertex(cell, corner, slot)) + 1;
                } else if ((cell.colors[slot] >> 24U) == 255U) {
                    faces.push_back(vertex(cell, corner, slot));
                }
            }
        }
        require(sameVertices(faces, expanded.triangles) && sameVertices(lines, expanded.lines),
                "all camera-space positions, color channels, grid and outline ordering must match");
        app.resizeViewport(800 + static_cast<int>(offset), 600);
        require(prepare().voxelInstances == packed.voxelInstances, "resizing must reuse the compact geometry");
        app.addLookDelta(6.0, -3.0);
        app.fixedUpdate(1.0 / 120.0);
        const auto rotated = prepare();
        require(rotated.voxelInstances == packed.voxelInstances
                    && rotated.voxelBatchVersion == packed.voxelBatchVersion
                    && rotated.voxelViewTransform != packed.voxelViewTransform,
                "rotating must reuse anchor-relative GPU voxel instances and update push constants");
        app.setVoxelInstancing(false);
        const auto portable = app.renderFrame();
        require(!portable.voxelInstances && portable.triangles.size() == 36,
                "switching to portable must regenerate ordinary voxel geometry");
    }
}

void testVoxelBatchFollowsPoseAndUndoBranches() {
    lumen::SpatialWorld world;
    const lumen::VoxelKey key{{-2, 0, 3, lumen::PrecisionLevel::Detail}, 62};
    lumen::VoxelCell cell;
    cell.occupancy = 0.5F;
    cell.semantic = lumen::SemanticClass::Window;
    world.voxels.emplace(key, cell);
    lumen::EditorApplication app(world);
    const auto original = app.renderFrame();
    require(original.vertexBatchVersion != 0, "the first scene must publish its vertices");
    static_cast<void>(app.store().apply({
        "note", "test", 0, {lumen::SetLabelEdit{"note", "draft"}},
    }));
    const auto& annotated = app.renderFrame();
    require(annotated.worldRevision != original.worldRevision
                && annotated.vertexBatchVersion == original.vertexBatchVersion,
            "editing an unrelated label must preserve an identical voxel batch");
    app.addLookDelta(13, -2);
    app.fixedUpdate(1.0 / 120.0);
    const auto rotated = app.renderFrame();
    require(rotated.vertexBatchVersion != original.vertexBatchVersion
                && rotated.cameraOrigin == original.cameraOrigin
                && rotated.triangles.front().vertices.front().x
                    == original.triangles.front().vertices.front().x,
            "looking around must rotate the GPU batch while retaining camera-relative corners");
    auto camera = app.session().camera();
    camera.position.x += 1.0;
    app.session().setCamera(camera);
    const auto translated = app.renderFrame();
    require(translated.vertexBatchVersion != rotated.vertexBatchVersion
                && translated.triangles.front().vertices.front().x
                    != rotated.triangles.front().vertices.front().x
                && translated.lines.front().vertices.front().x
                    != rotated.lines.front().vertices.front().x,
            "moving the origin must regenerate both grid and voxel coordinates");
    cell.semantic = lumen::SemanticClass::Structure;
    static_cast<void>(app.store().apply({
        "paint", "test", 0, {lumen::SetVoxelEdit{key, cell}},
    }));
    const auto painted = app.renderFrame();
    require(painted.vertexBatchVersion != translated.vertexBatchVersion
                && painted.triangles.front().vertices.front().color.a == 255,
            "same-size edits must refresh the opaque and translucent partitions");
    app.undo();
    static_cast<void>(app.store().apply({
        "branch", "test", 0, {lumen::SetLabelEdit{"note", "different"}},
    }));
    const auto& branched = app.renderFrame();
    require(branched.worldRevision == painted.worldRevision
                && branched.vertexBatchVersion != painted.vertexBatchVersion
                && branched.triangles.front().vertices.front().color.a < 255,
            "a different voxel store at the same revision must restore translucent geometry");
    cell.occupancy = 0.49F;
    static_cast<void>(app.store().apply({
        "erase", "test", 0, {lumen::SetVoxelEdit{key, cell}},
    }));
    require(app.renderFrame().triangles.empty() && app.renderFrame().lines.size() == 125,
            "falling below the occupancy threshold must remove all voxel faces and edges");
}

void testRenderFrameCachingAndCameraPrecision() {
    lumen::EditorApplication application;
    application.resizeViewport(1280, 720);

    const lumen::EditorSceneFrame& first = application.renderFrame();
    require(!first.triangles.empty(), "default home should produce triangles");
    require(!first.lines.empty(), "default home should produce batched lines");
    const std::uint64_t firstVersion = first.version;
    require(
        application.renderFrame().version == firstVersion,
        "an unchanged editor frame should stay cached");

    const std::uint64_t revision = application.snapshot().revision;
    application.setMovementInput({1.0, 0.0, 1.0, 1.0});
    application.fixedUpdate(1.0 / 120.0);
    application.clearInput();
    const lumen::EditorSceneFrame& moved = application.renderFrame();
    require(
        moved.version != firstVersion,
        "camera movement should invalidate projection data");
    require(
        application.snapshot().revision == revision,
        "camera movement must not mutate authored world state");

    for (const lumen::EditorSceneTriangle& triangle : moved.triangles) {
        for (const lumen::EditorSceneVertex& vertex : triangle.vertices) {
            require(
                std::isfinite(vertex.x)
                    && std::isfinite(vertex.y)
                    && std::isfinite(vertex.z),
                "camera-relative vertices must remain finite");
        }
    }
}

void testSelectionModeChangesInvalidateFrame() {
    lumen::SpatialWorld world;
    lumen::SpatialEntity entity;
    entity.id = "selected-box";
    entity.kind = lumen::EntityKind::Furniture;
    entity.closedBounds = {{0, 0, 0}, {1, 1, 1}};
    const auto mesh = lumen::boxMesh(entity.closedBounds);
    entity.controlVertices = mesh.vertices;
    entity.controlEdges = mesh.edges;
    entity.controlFaces = mesh.faces;
    world.entities.emplace(entity.id, entity);
    lumen::EditorApplication application(world);
    application.session().selectEntityElement(
        entity.id, lumen::EditorSelectionMode::Object, 0);
    const auto initialWorld = application.snapshot().world;
    const auto objectColor = application.renderFrame().triangles.front().vertices.front().color;
    auto version = application.renderFrame().version;
    auto batch = application.renderFrame().vertexBatchVersion;
    for (const auto mode : {lumen::EditorSelectionMode::Face,
             lumen::EditorSelectionMode::Edge, lumen::EditorSelectionMode::Vertex,
             lumen::EditorSelectionMode::Object}) {
        application.session().setSelectionMode(mode);
        const auto& frame = application.renderFrame();
        require(frame.version != version && frame.vertexBatchVersion != batch,
            "selection mode changes must refresh selected face shading without explicit invalidation");
        const auto color = frame.triangles.front().vertices.front().color;
        require((color == objectColor) == (mode == lumen::EditorSelectionMode::Object),
            "selected face shading must follow object versus element selection mode");
        version = frame.version;
        batch = frame.vertexBatchVersion;
        application.session().setSelectionMode(mode);
        require(application.renderFrame().version == version,
            "unchanged selection mode must reuse the frame");
    }
    require(application.snapshot().world == initialWorld && !application.dirty(),
        "selection mode changes must preserve authored world state");
}

void testClippedGridFollowsProjection() {
    lumen::EditorApplication app;
    app.setVoxelInstancing(true);
    lumen::detail::EditorBatchBuilder builder;
    const auto prepare = [&](int width, int height) {
        return builder.prepare(app.renderFrame(), {0, 0, width, height});
    };
    const auto first = prepare(1280, 720);
    const auto sceneVersion = app.renderFrame().vertexBatchVersion;
    require(first.valid() && !first.lines.empty()
                && first.lines.size() < app.renderFrame().lines.size() * 2,
            "the grid should be clipped before upload");
    require(prepare(1280, 720).batchVersion == first.batchVersion,
            "an unchanged projection should retain uploaded vertices");
    const auto narrow = prepare(360, 720);
    require(first.batchVersion != narrow.batchVersion && first.lines != narrow.lines
                && first.triangles == narrow.triangles
                && app.renderFrame().vertexBatchVersion == sceneVersion,
            "aspect changes must reclip the grid without rebuilding scene geometry");
    auto camera = app.session().camera();
    camera.farM = 1.0;
    app.session().setCamera(camera);
    const auto distant = prepare(360, 720);
    require(distant.lines.size() < narrow.lines.size()
                && distant.batchVersion != narrow.batchVersion,
            "changing only the far clip plane must discard distant grid lines");
}

void testCameraClipChangesInvalidateFrame() {
    lumen::EditorApplication application;
    const auto initialWorld = application.snapshot().world;
    const std::uint64_t originalVersion = application.renderFrame().version;
    const auto batch = application.renderFrame().vertexBatchVersion;
    const auto labelCount = application.renderFrame().overlays.size();
    lumen::EditorCamera camera = application.session().camera();
    camera.nearM *= 2.0;
    application.session().setCamera(camera);
    const auto nearVersion = application.renderFrame().version;
    require(nearVersion != originalVersion
                && application.renderFrame().camera.nearM == camera.nearM,
            "changing only the near plane must refresh the rendered camera");
    camera.farM = 1.0;
    application.session().setCamera(camera);
    const auto farVersion = application.renderFrame().version;
    require(farVersion != nearVersion
                && application.renderFrame().camera.farM == camera.farM,
            "changing only the far plane must refresh the rendered camera");
    require(application.renderFrame().version == farVersion,
            "unchanged clipping must reuse the frame");
    require(application.renderFrame().overlays.size() < labelCount
                && application.renderFrame().vertexBatchVersion == batch,
            "clipping labels must keep identical camera-space geometry");
    camera.horizontalFovDegrees = 85.0;
    application.session().setCamera(camera);
    const auto zoomed = application.renderFrame().version;
    require(zoomed != farVersion && application.renderFrame().vertexBatchVersion == batch,
            "zoom must refresh the portable projection while retaining the GPU batch");
    application.resizeViewport(720, 900);
    const auto& resized = application.renderFrame();
    require(resized.version != zoomed && resized.vertexBatchVersion == batch
                && resized.viewportWidth == 720 && resized.viewportHeight == 900,
            "a resize must update the projection independently of the vertex buffer");
    require(application.snapshot().world == initialWorld && !application.dirty(),
            "camera clipping changes must preserve authored world state");
}

void testPaintingRejectsClippedVoxels() {
    lumen::SpatialWorld world;
    const lumen::VoxelKey key{{0, 0, 0, lumen::PrecisionLevel::Fine}, 32};
    lumen::VoxelCell cell;
    cell.occupancy = 1.0F;
    cell.semantic = lumen::SemanticClass::Structure;
    world.voxels.emplace(key, cell);
    lumen::EditorApplication application(world);
    lumen::EditorCamera camera;
    camera.position = {0.0125, 0.0375, -1.0};
    camera.rotationEulerDegrees = {};
    camera.farM = 0.5;
    application.session().setCamera(camera);
    application.session().handleKey("4");
    const auto original = application.snapshot().world;
    require(!application.pick({640.0F, 360.0F}),
            "a voxel beyond the rendered far plane must not be picked");
    application.primaryAction({640.0F, 360.0F});
    require(application.snapshot().world == original,
            "painting empty clipped space must not alter an invisible voxel");
    camera.farM = 10.0;
    camera.nearM = 2.0;
    application.session().setCamera(camera);
    require(!application.pick({640.0F, 360.0F}),
            "a voxel before the rendered near plane must not be picked");
    application.primaryAction({640.0F, 360.0F});
    require(application.snapshot().world == original,
            "near-clipped painting must preserve the authored world");
}

void testOffAxisPickingUsesCameraDepth() {
    lumen::EditorCamera camera;
    camera.position = {};
    camera.rotationEulerDegrees = {};
    camera.horizontalFovDegrees = 90.0;
    camera.nearM = 1.0;
    camera.farM = 2.0;
    const lumen::Vec3 direction = lumen::normalized(lumen::Vec3{0.8, 0.0, 1.0});
    const auto [start, end] = lumen::editorViewSegment(camera, direction);
    require(std::abs(start.z - 1.0) < 1e-12 && std::abs(end.z - 2.0) < 1e-12,
            "off-axis pick endpoints must lie on axial clipping planes");
    require(lumen::length(end) > camera.farM,
            "visible off-axis points can exceed the radial far distance");
    lumen::SpatialWorld world;
    lumen::SpatialEntity entity;
    entity.id = "off-axis";
    entity.kind = lumen::EntityKind::Furniture;
    entity.closedBounds = {{1.4, -0.1, 1.8}, {1.55, 0.1, 1.9}};
    world.entities.emplace(entity.id, entity);
    lumen::EditorApplication application(world);
    application.session().setCamera(camera);
    require(application.pick({1152.0F, 360.0F}).has_value(),
            "a visible off-axis box beyond radial far distance must be pickable");
    camera.nearM = 1.95;
    application.session().setCamera(camera);
    require(!application.pick({1152.0F, 360.0F}),
            "off-axis objects before the axial near plane must be excluded");
    camera.position.y = 1.0;
    camera.nearM = 0.05;
    application.session().setCamera(camera);
    const auto ground = application.groundPoint({1152.0F, 700.0F});
    require(ground && ground->z < camera.farM
                && lumen::length(*ground - camera.position) > camera.farM,
            "ground placement must use axial depth rather than radial distance");
}

void testConcaveEditedFacesPreserveArea() {
    lumen::SpatialWorld world;
    lumen::SpatialEntity entity;
    entity.id = "concave";
    entity.kind = lumen::EntityKind::Furniture;
    entity.closedBounds = {{0.0, 0.0, 0.0}, {3.0, 3.0, 0.0}};
    world.entities.emplace(entity.id, entity);
    lumen::EditorApplication application(world);
    lumen::EditorMesh mesh;
    mesh.vertices = {
        {0.0, 0.0, 0.0}, {3.0, 0.0, 0.0},
        {3.0, 3.0, 0.0}, {2.0, 3.0, 0.0},
        {2.0, 1.0, 0.0}, {1.0, 1.0, 0.0},
        {1.0, 3.0, 0.0}, {0.0, 3.0, 0.0},
    };
    mesh.faces = {{0, 1, 2, 3, 4, 5, 6, 7}};
    lumen::EditorCamera camera;
    camera.position = {};
    camera.rotationEulerDegrees = {};
    application.session().setCamera(camera);
    const auto covers = [](const lumen::EditorSceneFrame& frame,
                           double x, double y, int axis = 2) {
        return std::any_of(frame.triangles.begin(), frame.triangles.end(),
            [=](const auto& triangle) {
                const auto edge = [=](const auto& a, const auto& b) {
                    const double ax = axis == 0 ? a.y : a.x;
                    const double ay = axis == 2 ? a.y : a.z;
                    const double bx = axis == 0 ? b.y : b.x;
                    const double by = axis == 2 ? b.y : b.z;
                    return (bx - ax) * (y - ay) - (by - ay) * (x - ax);
                };
                const double a = edge(triangle.vertices[0], triangle.vertices[1]);
                const double b = edge(triangle.vertices[1], triangle.vertices[2]);
                const double c = edge(triangle.vertices[2], triangle.vertices[0]);
                return (a >= 0.0 && b >= 0.0 && c >= 0.0)
                    || (a <= 0.0 && b <= 0.0 && c <= 0.0);
            });
    };
    for (int winding = 0; winding < 2; ++winding) {
        application.session().updateEntityMesh(entity.id, mesh);
        const auto& frame = application.renderFrame();
        require(!covers(frame, 1.5, 2.0),
                "the notch of a concave face must remain uncovered");
        require(covers(frame, 0.5, 2.0) && covers(frame, 2.5, 2.0)
                    && covers(frame, 1.5, 0.5),
                "triangulation must cover both arms and base of a concave face");
        double area = 0.0;
        for (const auto& triangle : frame.triangles) {
            const auto& a = triangle.vertices[0];
            const auto& b = triangle.vertices[1];
            const auto& c = triangle.vertices[2];
            area += 0.5 * std::abs(
                static_cast<double>(b.x - a.x) * (c.y - a.y)
                - static_cast<double>(b.y - a.y) * (c.x - a.x));
        }
        require(std::abs(area - 7.0) < 1e-6,
                "concave face triangles must preserve polygon area in either winding");
        std::reverse(mesh.faces.front().begin(), mesh.faces.front().end());
    }
    const auto originalVertices = mesh.vertices;
    for (int axis : {0, 1}) {
        for (std::size_t index = 0; index < mesh.vertices.size(); ++index) {
            const auto& point = originalVertices[index];
            mesh.vertices[index] = axis == 0
                ? lumen::Vec3{0.0, point.x, point.y}
                : lumen::Vec3{point.x, 0.0, point.y};
        }
        for (int winding = 0; winding < 2; ++winding) {
            application.session().updateEntityMesh(entity.id, mesh);
            const auto& frame = application.renderFrame();
            require(!covers(frame, 1.5, 2.0, axis)
                        && covers(frame, 0.5, 2.0, axis)
                        && covers(frame, 2.5, 2.0, axis)
                        && covers(frame, 1.5, 0.5, axis),
                    "concave XZ and YZ faces must preserve their contour in either winding");
            std::reverse(mesh.faces.front().begin(), mesh.faces.front().end());
        }
    }
    mesh.vertices = {{0.0, 0.0, 0.0}, {1.0, 0.0, 0.0},
                     {2.0, 0.0, 0.0}, {2.0, 2.0, 0.0},
                     {0.0, 2.0, 0.0}};
    mesh.faces = {{0, 1, 2, 3, 4}};
    application.session().updateEntityMesh(entity.id, mesh);
    require(covers(application.renderFrame(), 1.0, 1.0),
            "a collinear boundary vertex must not remove the face interior");
    mesh.vertices = {{0.0, 0.0, 0.0}, {1.0, 0.0, 0.0},
                     {2.0, 0.0, 0.0}};
    mesh.faces = {{0, 1, 2}};
    application.session().updateEntityMesh(entity.id, mesh);
    require(application.renderFrame().triangles.empty(),
            "an entirely collinear face must not emit degenerate triangles");
}

void testConcaveRedrawsAndBranches() {
    lumen::SpatialWorld world;
    auto& surface = world.surfaces["panel"];
    surface.id = "panel";
    surface.normal = {0, 0, 1};
    surface.vertices = {{0, 0, 1}, {3, 0, 1}, {3, 1, 1},
                        {1, 1, 1}, {1, 3, 1}, {0, 3, 1}};
    auto& entity = world.entities["panel"];
    entity.id = surface.id;
    entity.closedBounds = {{0, 0, 2}, {3, 3, 2}};
    entity.controlVertices = {{0, 0, 2}, {3, 0, 2}, {3, 3, 2}, {2, 3, 2},
                              {2, 1, 2}, {1, 1, 2}, {1, 3, 2}, {0, 3, 2}};
    entity.controlFaces = {{0, 1, 2, 3, 4, 5, 6, 7}};
    lumen::EditorApplication app(world);
    const auto checkRedraw = [&](std::size_t expected) {
        auto camera = app.session().camera();
        camera.position.x += 0.5;
        app.session().setCamera(camera);
        const auto& changed = app.renderFrame();
        lumen::EditorApplication fresh(*app.snapshot().world);
        fresh.session().setCamera(camera);
        const auto& reference = fresh.renderFrame();
        require(changed.triangles.size() == expected && reference.triangles.size() == expected,
                "a surface and entity sharing a name must retain distinct triangulations");
        for (std::size_t i = 0; i < expected; ++i) {
            for (std::size_t j = 0; j < 3; ++j) {
                const auto& a = changed.triangles[i].vertices[j];
                const auto& b = reference.triangles[i].vertices[j];
                require(a.x == b.x && a.y == b.y && a.z == b.z && a.color == b.color,
                        "a camera redraw must match a fresh triangulation of this snapshot");
            }
        }
    };
    checkRedraw(10);
    checkRedraw(10);
    std::reverse(surface.vertices.begin(), surface.vertices.end());
    app.store().apply({"reverse", "test", 0, {lumen::SetSurfaceEdit{surface.id, surface}}});
    checkRedraw(10);
    app.undo();
    entity.controlFaces = {{0, 1, 2, 5, 7}};
    app.store().apply({"branch", "test", 0, {lumen::SetEntityEdit{entity.id, entity}}});
    checkRedraw(7);
    checkRedraw(7);
}

void testVoxelPickingPreservesPrecision() {
    lumen::SpatialWorld world;
    const lumen::VoxelKey fine{{0, 0, 0, lumen::PrecisionLevel::Fine}, 32};
    const lumen::VoxelKey base{{0, 0, 0, lumen::PrecisionLevel::Base}, 32};
    lumen::VoxelCell cell;
    cell.occupancy = 1.0F;
    world.voxels.emplace(fine, cell);
    world.voxels.emplace(base, cell);
    require(lumen::voxelObjectId(fine) != lumen::voxelObjectId(base),
            "voxel identity must include precision");
    lumen::EditorApplication application(world);
    application.resizeViewport(1280, 720);
    lumen::EditorCamera camera;
    camera.position = {0.0125, 0.0375, -1.0};
    camera.rotationEulerDegrees = {};
    application.session().setCamera(camera);
    // The fine cell sits below the base cell with the same integer address.
    // The active base brush precision is irrelevant to erasing the fine hit.
    const auto picked = application.pick({640.0F, 360.0F});
    require(picked && picked->voxel, "occupied voxel must expose its typed key");
    const auto pickedKey = *picked->voxel;
    require(pickedKey == fine, "the ray must hit the fine-resolution cell");
    application.session().handleKey("4");
    application.primaryAction({640.0F, 360.0F});
    require(application.snapshot().world->voxels.at(pickedKey).semantic
                == lumen::SemanticClass::Fixture,
            "paint must modify the picked resolution");
    application.session().handleKey("3");
    application.primaryAction({640.0F, 360.0F});
    require(!application.snapshot().world->voxels.contains(pickedKey)
                && application.snapshot().world->voxels.size() == 1,
            "erase must remove exactly the picked resolution");
    application.undo();
    application.session().handleKey("1");
    application.primaryAction({640.0F, 360.0F});
    const auto beforeHide = application.snapshot().world;
    application.hideSelection();
    require(application.snapshot().world == beforeHide && !application.session().hasObjectSelection()
                && application.session().status().selection == lumen::voxelObjectId(pickedKey),
            "unsupported object commands must leave the picked voxel selected for deletion");
    application.session().deleteSelection();
    require(!application.snapshot().world->voxels.contains(pickedKey)
                && application.snapshot().world->voxels.size() == 1,
            "selection deletion must agree with viewport voxel identity");
    application.undo();
    application.attachManagedHome({"home", "https://example.test"});
    application.session().handleKey("3");
    const auto beforeReadOnlyAction = application.snapshot().world;
    application.primaryAction({640.0F, 360.0F});
    require(application.snapshot().world == beforeReadOnlyAction,
            "a read-only managed primary action must not mutate a picked voxel");
}

void testRepeatedPicksMatchTheFirst() {
    // The first pick of a grid scans it and later ones use an index, so every
    // ray compares the two and checks the hit independently.
    lumen::SpatialWorld world;
    lumen::VoxelCell cell;
    for (int x = -20; x < 20; ++x) {
        for (int y = -20; y < 20; ++y) {
            if ((x * 7 + y * 3) % 11 == 0) continue;
            cell.occupancy = (x + y) % 9 == 0 ? 0.49F : 0.5F;
            const auto precision = static_cast<lumen::PrecisionLevel>((x + 20) / 14);
            world.voxels.emplace(lumen::addressFor(
                {x * 0.05 + 0.001, y * 0.05 + 0.001, x % 4 * 0.05 + 0.001}, precision).key, cell);
        }
    }
    // A box in the plane of the voxel faces ties with the voxels behind it.
    lumen::SpatialEntity box;
    box.id = "box";
    box.kind = lumen::EntityKind::Furniture;
    box.closedBounds = {{-0.4, -0.4, 0}, {0.1, 0.1, 0.3}};
    world.entities.emplace(box.id, box);
    lumen::EditorApplication indexed(world);
    lumen::EditorCamera camera;
    camera.position = {0.0125, 0.0375, -2.0};
    camera.rotationEulerDegrees = {};
    std::optional<lumen::VoxelKey> erased;
    int voxelHits{};
    int boxHits{};
    for (int edit = 0; edit < 2; ++edit) {
        for (int ray = 0; ray < 150; ++ray) {
            camera.rotationEulerDegrees = ray % 5 == 0 ? lumen::Vec3{} : lumen::Vec3{
                (ray % 13 - 6) * 2.0, (ray % 17 - 8) * 2.0, 0};
            indexed.session().setCamera(camera);
            const lumen::EditorPoint point{640.0F + static_cast<float>(ray % 7 - 3) * 40.0F,
                                           360.0F + static_cast<float>(ray % 3 - 1) * 40.0F};
            const auto actual = indexed.pick(point);
            lumen::EditorApplication fresh(*indexed.snapshot().world);
            fresh.session().setCamera(camera);
            const auto scanned = fresh.pick(point);
            require(actual.has_value() == scanned.has_value()
                        && (!actual || (actual->objectId == scanned->objectId
                            && actual->distance == scanned->distance
                            && actual->worldPoint == scanned->worldPoint && actual->voxel == scanned->voxel)),
                    "a repeated pick must match the first pick of the same grid");
            if (!actual) continue;
            // The hit lies on the ray, so it also gives the direction.
            const auto direction = (actual->worldPoint - camera.position) / actual->distance;
            const auto distanceTo = [&](const lumen::Aabb& bounds) {
                return lumen::rayAabbHit(camera.position, direction, bounds, 0, 100);
            };
            const auto hit = actual->voxel ? distanceTo(lumen::voxelBounds(*actual->voxel))
                                           : distanceTo(box.closedBounds);
            require(hit && std::abs(*hit - actual->distance) < 1e-9, "a pick must lie on the picked object");
            for (const auto& [key, value] : indexed.snapshot().world->voxels) {
                const auto other = value.occupancy < 0.5F ? std::nullopt : distanceTo(lumen::voxelBounds(key));
                require(!other || *other > actual->distance - 1e-9, "no occupied voxel may be nearer than the pick");
            }
            ++(actual->voxel ? voxelHits : boxHits);
            if (actual->voxel) erased = actual->voxel;
        }
        if (edit == 0) {
            // Erasing the picked voxel must retire the index.
            require(erased.has_value(), "the rays must pick a voxel");
            indexed.session().setSelection(lumen::voxelObjectId(*erased));
            indexed.session().deleteSelection();
            require(!indexed.snapshot().world->voxels.contains(*erased), "the picked voxel must be erased");
        }
    }
    require(voxelHits > 50 && boxHits > 20, "the rays must pick both voxels and the box");
}

void testVoxelSelectionTracksTheExactAddress() {
    lumen::EditorApplication app(lumen::SpatialWorld{});
    auto& editor = app.session();
    for (const auto level : {lumen::PrecisionLevel::Base, lumen::PrecisionLevel::Fine,
                             lumen::PrecisionLevel::Detail}) {
        const lumen::VoxelKey key{{-3, 2, -1, level}, 32767};
        const auto id = lumen::voxelObjectId(key);
        static_cast<void>(app.store().apply({
            id, "test", 0, {lumen::SetVoxelEdit{key, lumen::VoxelCell{}}},
        }));
        editor.setSelection(id + "x");
        require(!editor.status().selection, "reject trailing data in a voxel identifier");
        editor.setSelection(id);
        require(editor.status().selection == id && !editor.hasObjectSelection(),
                "select a voxel in a signed chunk at any resolution");
        app.undo();
        require(!editor.status().selection && !app.dirty(), "undo must clear an absent cell");
        app.redo();
        editor.setSelection(id);
        editor.deleteSelection();
        require(app.snapshot().world->voxels.empty(), "delete only the addressed voxel");
        app.undo();
        app.undo();
    }
}

void testPickCacheFollowsWorldIdentity() {
    lumen::SpatialWorld world;
    lumen::SpatialEntity person;
    person.id = "walker";
    person.kind = lumen::EntityKind::Person;
    person.closedBounds = {{-0.25, 0, -0.25}, {0.25, 1.8, 0.25}};
    person.personPath = lumen::PersonPath{{
        {0, {0, 0, 0}, {0, 0, 1}},
        {1'000'000'000LL, {4, 0, 0}, {0, 0, 1}},
    }, false};
    world.entities.emplace(person.id, person);
    lumen::InMemoryWorldStore store(std::move(world));
    lumen::EditorPickCache cache;
    const auto pick = [&](std::int64_t time, const std::vector<std::string>& ignored = {}) {
        const auto current = store.snapshot();
        return lumen::firstEditorSceneHit(cache.query(current), *current.world,
            {0.025, 1.025, -2}, {0.025, 1.025, 2}, time, ignored);
    };
    const auto initial = pick(0);
    require(initial && initial->objectId == person.id && !pick(1'000'000'000LL)
                && !pick(0, {person.id}) && pick(0),
            "a reused geometry query must follow the current playhead and ignore list");

    const auto front = lumen::addressFor({0.025, 1.025, -1.025}).key;
    const auto back = lumen::addressFor({0.025, 1.025, -0.525}).key;
    lumen::VoxelCell cell;
    cell.occupancy = 1.0F;
    const auto revision = store.apply({"front", "test", 0,
        {lumen::SetVoxelEdit{front, cell}}}).revision;
    const auto first = pick(0);
    const auto behind = pick(0, {lumen::voxelObjectId(front)});
    require(first && first->voxelKey == front && behind && behind->objectId == person.id,
            "the first voxel must occlude the person until ignored");
    store.undo();
    require(!pick(1'000'000'000LL), "undo must remove the cached occluder");
    store.redo();
    const auto restored = pick(0);
    require(restored && restored->voxelKey == front, "redo must restore the voxel hit");

    // No query between undo and the new edit. The previous query has the same revision.
    store.undo();
    store.apply({"back", "test", 0, {lumen::SetVoxelEdit{back, cell}}});
    const auto branched = pick(0);
    require(store.snapshot().revision == revision && branched && branched->voxelKey == back,
            "a different branch at the same revision must use its own geometry");
    const std::weak_ptr<const lumen::SpatialWorld> old = store.snapshot().world;
    store.reset({});
    cache.discardIfChanged(store.snapshot());
    require(old.expired() && !pick(0),
            "closing a project must release the old world even before the next pick");
    lumen::SpatialWorld replacement;
    replacement.voxels.emplace(front, cell);
    store.reset(std::move(replacement));
    const auto reopened = pick(0);
    require(reopened && reopened->voxelKey == front,
            "reopening a project at revision zero must replace a cached miss");
}

void testDraftSchedule() {
    lumen::DraftSchedule schedule;
    const lumen::WorldSnapshot first{5, std::make_shared<const lumen::SpatialWorld>()};
    const lumen::WorldSnapshot branch{5, std::make_shared<const lumen::SpatialWorld>()};
    require(!schedule.due(first, 0) && !schedule.due(first, 2999) && schedule.due(first, 3000),
        "recovery should wait until edits settle");
    require(!schedule.due(first, 40000), "unchanged worlds must not be written again");
    require(!schedule.due(branch, 40001) && schedule.due(branch, 43001),
        "a different world with the same revision needs its own checkpoint");
    for (std::uint64_t i = 0; i <= 30; ++i) {
        const lumen::WorldSnapshot next{i, std::make_shared<const lumen::SpatialWorld>()};
        require(schedule.due(next, 44000 + 1000 * i) == (i == 30),
            "continuous editing should still get a checkpoint every thirty seconds");
    }
    require(!schedule.due(first, 90000) && !schedule.due(first, 10)
            && !schedule.due(first, 3009) && schedule.due(first, 3010),
        "a reset clock must not turn a debounce into an immediate write");
}

void testConcurrentDraftAndForegroundSaves() {
    const auto nonce = std::chrono::steady_clock::now().time_since_epoch().count();
    const auto root = std::filesystem::temp_directory_path()
        / ("lumen-editor-shared-encoding-" + std::to_string(nonce));
    require(std::filesystem::create_directory(root), "expected a private save fixture");
    const auto project = root / "local.lumenworld";
    const auto recovery = root / "draft.lumenworld";
    const auto publication = root / "published.lumenworld";
    const auto key = lumen::addressFor({1.25, 0.5, 4.0}).key;
    lumen::EditorApplication app(lumen::SpatialWorld{});
    const auto paint = [&](float value) {
        lumen::VoxelCell cell;
        cell.occupancy = value;
        return app.store().apply({"paint", "test", 0, {lumen::SetVoxelEdit{key, cell}}});
    };

    const auto original = paint(0.25F);
    require(app.saveProjectAs(project), "the foreground writer should store the initial layout");
    std::weak_ptr<lumen::WorldSaveBuffer> previous = app.saveBuffer();
    app.undo();
    const auto edited = paint(0.75F);
    require(original.revision == edited.revision, "the two writers must have distinct same-revision inputs");
    auto background = std::async(std::launch::async,
        [original, recovery, buffer = app.saveBuffer()] {
            lumen::WorldProjectStore::save(recovery, original, buffer.get());
        });
    require(app.saveProject() && !app.dirty(), "foreground save failed while a checkpoint was queued");
    background.get();
    require(lumen::WorldProjectStore::load(project).voxels.at(key).occupancy == 0.75F
                && lumen::WorldProjectStore::load(recovery).voxels.at(key).occupancy == 0.25F,
            "a concurrent draft must store its own immutable branch");

    // A failed open still owns the original layout. An already queued save
    // can finish after a successful switch without retaining the new layout.
    require(!app.openProject(root / "absent.lumenworld") && !previous.expired(),
            "a failed open must leave the current layout intact");
    {
        const auto queued = app.saveBuffer();
        require(app.openProject(recovery), "could not switch to a saved draft");
        lumen::WorldProjectStore::save(publication, edited, queued.get());
    }
    require(previous.expired() && app.saveProject()
                && lumen::WorldProjectStore::load(publication).voxels.at(key).occupancy == 0.75F
                && lumen::WorldProjectStore::load(recovery).voxels.at(key).occupancy == 0.25F,
            "an old worker must release its encoding without changing the new layout");
    previous = app.saveBuffer();
    app.newDefaultHome();
    require(previous.expired(), "starting a new layout must release the previous encoding");
    std::filesystem::remove_all(root);
}

void testSavingConflictsKeepBothLayouts() {
    const auto nonce = std::chrono::steady_clock::now().time_since_epoch().count();
    const auto root = std::filesystem::temp_directory_path()
        / ("lumen-editor-save-conflict-" + std::to_string(nonce));
    require(std::filesystem::create_directory(root), "expected a private save fixture");
    const auto project = root / "house.lumenworld";
    const auto copy = root / "my-edits.lumenworld";
    const auto draft = root / "recovery.lumenworld";
    lumen::EditorApplication first(lumen::SpatialWorld{});
    lumen::EditorApplication second(lumen::SpatialWorld{});
    const auto edit = [](lumen::EditorApplication& app, const std::string& note) {
        return app.store().apply({note, "test", 0, {lumen::SetLabelEdit{"note", note}}});
    };
    const auto noteAt = [](const std::filesystem::path& path) {
        return lumen::WorldProjectStore::load(path).labels.at("note");
    };
    const auto original = edit(first, "original");
    require(first.saveProjectAs(project) && second.openProject(project),
            "two editors must be able to open a saved layout");
    first.undo();
    const auto branch = edit(first, "new branch");
    const auto other = edit(second, "local work");
    require(original.revision == branch.revision && branch.revision == other.revision,
            "fixture requires different branches at the same revision");
    require(first.saveProject() && first.saveProject(), "a writer can update its own branch");
    require(!second.saveProject() && second.lastError().find("Save As") != std::string::npos
                && second.dirty() && second.projectPath() == project
                && second.snapshot().world == other.world && noteAt(project) == "new branch",
            "stale Save must protect the newer layout and retain unsaved work");
    require(!second.saveDraft(project / ".") && !second.saveProjectAs(project / "manifest.json" / "bad")
                && second.projectPath() == project && second.dirty() && noteAt(project) == "new branch",
            "an alias of the saved layout is never a recovery destination, even after a conflict");
    require(second.saveDraft(draft) && noteAt(draft) == "local work"
                && !second.saveProject() && second.dirty() && noteAt(project) == "new branch",
            "saving a checkpoint must not bypass conflict detection on retry");
    require(second.saveProjectAs(copy) && !second.dirty() && second.projectPath() == copy
                && noteAt(copy) == "local work" && noteAt(project) == "new branch",
            "Save As must preserve both authors' work");
    second.undo();
    require(second.dirty() && second.saveProject() && noteAt(copy) == "original",
            "after Save As the next normal save must target the new layout");
    require(second.openProject(project), "the newer layout should reopen after a conflict");
    edit(second, "merged");
    require(second.saveProject() && noteAt(project) == "merged",
            "reopening must pick up the latest saved version");
    edit(second, "more work");
    std::filesystem::remove(project / "manifest.json");
    require(!second.saveProject() && second.dirty()
                && second.lastError().find("Save As") != std::string::npos
                && !std::filesystem::exists(project / "manifest.json"),
            "a missing manifest must not be silently replaced");
    std::filesystem::remove_all(project);
    require(!second.saveDraft(project) && !second.saveProject() && second.dirty()
                && second.lastError().find("Save As") != std::string::npos
                && !std::filesystem::exists(project),
            "a removed project must not be silently recreated");
    require(second.saveProjectAs(copy) && noteAt(copy) == "more work",
            "an explicit replacement should still work after a conflict");
    std::filesystem::remove_all(root);
}

void testSavedStateSurvivesUndoBranches() {
    lumen::EditorApplication application(lumen::SpatialWorld{});
    const auto edit = [&](const std::string& value) {
        static_cast<void>(application.store().apply({
            value, "test", 0, {lumen::SetLabelEdit{"note", value}},
        }));
    };
    const auto path = std::filesystem::temp_directory_path()
        / "lumen-editor-dirty-branch.lumenworld";
    edit("saved");
    require(application.saveProjectAs(path), "test snapshot should save");
    const auto saved = application.snapshot();
    require(!application.dirty(), "successful save must clear dirty state");
    application.undo();
    require(application.dirty(), "undoing a saved edit must become dirty");
    application.redo();
    require(!application.dirty(), "redoing the exact saved edit must become clean");
    application.undo();
    edit("branch");
    require(application.snapshot().revision == saved.revision && application.dirty(),
            "a different branch at the saved revision must retain the save prompt");
    require(lumen::WorldProjectStore::load(path).labels.at("note") == "saved",
            "the dirty branch must still differ from the saved project");
    const auto draft = path.parent_path() / "lumen-editor-unsent.lumenworld";
    require(application.saveDraft(draft), "a local layout should support a recovery copy");
    application.attachManagedHome({"home", "https://example.test"});
    application.requireManagedWorldReload();
    edit("unpublished");
    require(!application.saveProject() && !application.saveProjectAs(path)
                && application.saveProjectAs(draft) && application.managed() && application.dirty()
                && application.projectPath() == path && lumen::WorldProjectStore::load(draft).labels.at("note") == "unpublished",
            "managed Save As must export a copy and preserve the bound project and unsent changes");
    require(!application.saveDraft(path)
                && lumen::WorldProjectStore::load(path).labels.at("note") == "saved",
            "a managed draft must not overwrite the installed project");
    require(application.saveDraft(draft)
                && lumen::WorldProjectStore::load(draft).labels.at("note") == "unpublished"
                && application.dirty() && application.readOnly() && application.projectPath() == path,
            "a conflicted draft must be recoverable without granting write access or clearing unsaved edits");
    require(!application.recoverDraft(draft) && application.managed() && application.readOnly(),
        "a recovery must not replace a managed editor's bound world");
    lumen::EditorApplication recovered(lumen::SpatialWorld{});
    require(recovered.recoverDraft(draft) && recovered.dirty() && recovered.projectPath().empty()
        && recovered.isRecoveredDraft() && recovered.layoutName() == "Recovered draft"
        && !recovered.managed() && !recovered.saveProject()
        && recovered.snapshot().world->labels.at("note") == "unpublished",
        "a recovered draft should reopen as an unsaved local copy");
    const auto copy = path.parent_path() / "lumen-editor-recovered.lumenworld";
    require(recovered.saveProjectAs(copy) && !recovered.dirty() && !recovered.isRecoveredDraft()
        && lumen::WorldProjectStore::load(copy).labels.at("note") == "unpublished"
        && lumen::WorldProjectStore::load(path).labels.at("note") == "saved",
        "Save As must preserve the original world and all recovered edits");
    std::filesystem::remove_all(copy);
    require(!application.saveDraft(draft / "manifest.json" / "invalid")
                && application.dirty() && application.projectPath() == path,
            "a failed recovery must preserve both dirty status and active project");
    std::filesystem::remove_all(draft);
    std::filesystem::remove_all(path);
}

void testDefaultCameraFramesTheHome() {
    lumen::EditorApplication application;
    application.resizeViewport(1280, 720);
    const lumen::EditorCamera& camera = application.session().camera();
    const lumen::EditorCameraBasis basis = lumen::cameraBasis(camera);
    constexpr lumen::Vec3 homeCenter{0.0, 1.5, 0.0};
    const lumen::Vec3 toHome = lumen::normalized(
        homeCenter - camera.position);

    require(
        camera.position.x > 4.0
            && camera.position.y > 3.16
            && camera.position.z < -3.0,
        "the default camera should begin outside the home shell");
    require(
        lumen::dot(basis.forward, toHome) > 0.995,
        "the default camera should look at the center of the home");

    const lumen::EditorSceneFrame& frame = application.renderFrame();
    std::size_t verticesInFront = 0;
    std::size_t totalVertices = 0;
    for (const lumen::EditorSceneTriangle& triangle : frame.triangles) {
        for (const lumen::EditorSceneVertex& vertex : triangle.vertices) {
            const lumen::Vec3 relative{vertex.x, vertex.y, vertex.z};
            if (lumen::dot(relative, basis.forward) > camera.nearM) {
                ++verticesInFront;
            }
            ++totalVertices;
        }
    }
    require(
        totalVertices != 0 && verticesInFront == totalVertices,
        "the default home should begin entirely in front of the camera");
}

void requireVisiblePoint(const lumen::EditorCamera& camera, const lumen::Vec3& point, double aspect) {
    const auto basis = lumen::cameraBasis(camera);
    const double focal = lumen::cameraFocalLengthPixels(camera, 1000.0);
    const auto offset = point - camera.position;
    const double depth = lumen::dot(offset, basis.forward);
    require(depth > camera.nearM && depth < camera.farM
            && std::abs(lumen::dot(offset, basis.right)) * focal / depth < 450.0
            && std::abs(lumen::dot(offset, basis.up)) * focal / depth < 450.0 / aspect,
        "framing must leave space around every projected point");
}

void requireFramed(const lumen::EditorCamera& camera, const lumen::Aabb& bounds, double aspect) {
    const auto basis = lumen::cameraBasis(camera);
    const auto center = bounds.center() - camera.position;
    require(lumen::dot(basis.forward, lumen::normalized(center)) > 0.999999,
        "the camera must aim at the middle of the requested bounds");
    for (const auto corner : lumen::boxMesh(bounds).vertices) {
        requireVisiblePoint(camera, corner, aspect);
    }
}

void testFrameSelectionAndReturn() {
    lumen::SpatialWorld world;
    auto& panel = world.surfaces["panel"];
    panel.id = "panel";
    panel.vertices = {{-18, 0, 0}, {22, 0, 0}, {22, 2, 0}, {-18, 2, 0}};
    panel.normal = {0, 0, 1};
    auto& desk = world.entities["desk"];
    desk.id = "desk";
    desk.closedBounds = {{-3, 0, 1}, {2, 1, 3}};
    auto& shelf = world.entities["shelf"];
    shelf.id = "shelf";
    shelf.closedBounds = {{5, 1, -2}, {7, 4, 1}};
    const lumen::VoxelKey cell{{-2, 1, 3, lumen::PrecisionLevel::Fine}, 1057};
    lumen::VoxelCell occupied;
    occupied.occupancy = 0.5F;
    world.voxels.emplace(cell, occupied);
    lumen::EditorApplication app(world);
    auto& editor = app.session();
    const auto before = app.snapshot().world;
    const auto initial = editor.camera();
    editor.frameSelection(1.0);
    require(!editor.hasPreviousView(), "missing selections must not add a view");
    editor.setSelection("panel");
    for (const double aspect : {0.6, 2.4}) {
        editor.setCamera(initial);
        editor.frameSelection(aspect);
        const auto framed = editor.camera();
        requireFramed(framed, lumen::boundsForVertices(panel.vertices), aspect);
        require(framed.rotationEulerDegrees == initial.rotationEulerDegrees
                && framed.horizontalFovDegrees == initial.horizontalFovDegrees
                && framed.nearM == initial.nearM && framed.farM == initial.farM,
            "framing must preserve lens, clipping and orientation");
        editor.frameSelection(aspect);
        editor.previousView();
        require(editor.camera().position == initial.position && editor.status().selection == panel.id,
            "repeated focus must preserve the return view and selection");
        editor.previousView();
        require(editor.camera().position == framed.position, "return again must revisit the framed view");
    }
    editor.selectEntityElement("desk", lumen::EditorSelectionMode::Vertex, 0);
    editor.frameSelection(1.5);
    requireFramed(editor.camera(), {desk.closedBounds.min, desk.closedBounds.min}, 1.5);
    editor.selectEntityElement("shelf", lumen::EditorSelectionMode::Vertex, 7, true);
    editor.frameSelection(1.5);
    requireFramed(editor.camera(), {desk.closedBounds.min, shelf.closedBounds.max}, 1.5);
    editor.setSelection(lumen::voxelObjectId(cell));
    editor.frameSelection(1.5);
    requireFramed(editor.camera(), lumen::voxelBounds(cell), 1.5);
    require(lumen::distance(editor.camera().position, lumen::voxelBounds(cell).center()) < 1.0,
        "a fine voxel should be inspected at close range");
    const auto version = app.renderFrame().version;
    require(app.renderFrame().version == version && app.snapshot().world == before
            && !app.store().canUndo() && !app.dirty(),
        "framing must settle without continuous drawing or an authored revision");
    auto clipped = editor.camera();
    clipped.farM = 0.5;
    editor.setCamera(clipped);
    editor.setSelection(panel.id);
    editor.frameSelection(1.0);
    require(editor.camera().position == clipped.position && editor.camera().farM == clipped.farM,
        "an impossible fit must leave the view intact");
    bool rejected = false;
    try { editor.frameSelection(std::numeric_limits<double>::quiet_NaN()); }
    catch (const std::invalid_argument&) { rejected = true; }
    require(rejected && editor.camera().position == clipped.position,
        "invalid view dimensions must be rejected before moving the camera");
    app.newEmptyLayout();
    editor.frameLayout(1.0);
    require(!editor.hasPreviousView() && !app.dirty(), "a new layout must forget prior views");
}

void testFrameManagedLayout() {
    lumen::SpatialWorld world;
    world.propertyBoundary.emplace();
    world.propertyBoundary->polygon = {{-6, 0, -4}, {6, 0, -4}, {6, 0, 4}, {-6, 0, 4}};
    world.propertyBoundary->maxY = 4;
    auto& sensor = world.cameraDefinitions["camera"];
    sensor.id = "camera";
    sensor.frustumBounds = {{-4, 0, -3}, {4, 3, 3}};
    sensor.position = {0, 2, -6};
    auto& object = world.entities["north"];
    object.id = "north";
    object.closedBounds = {{2, 0, 0}, {3, 1, 1}};
    auto& section = world.sections["north"];
    section.id = "north";
    section.polygon = {{-4, 0, -3}, {-1, 0, -3}, {-1, 0, 0}, {-4, 0, 0}};
    section.minY = 1;
    auto& portal = world.portals["entry"];
    portal.id = "entry";
    portal.fromSectionId = "north";
    portal.bounds = {{-4, 1, -2}, {-3.9, 3, -1}};
    auto& zone = world.lightZones["entry"];
    zone.id = "entry";
    zone.bounds = {{-4, 1, -3}, {-2, 2, -1}};
    auto& fixture = world.lightFixtures["lamp"];
    fixture.id = "lamp";
    fixture.zoneIds = {"entry"};
    lumen::VoxelCell cell;
    cell.occupancy = 0.49F;
    world.voxels.emplace({{800, 0, 0, lumen::PrecisionLevel::Base}, 0}, cell);
    cell.occupancy = 0.5F;
    const lumen::VoxelKey key{{12, 0, 0, lumen::PrecisionLevel::Base}, 0};
    world.voxels.emplace(key, cell);
    lumen::EditorApplication app(std::move(world));
    app.attachManagedHome({"home", "https://control.example.test"});
    auto& editor = app.session();
    editor.frameLayout(1.8);
    requireFramed(editor.camera(), {{-6, 0, -6}, {lumen::voxelBounds(key).max.x, 4, 4}}, 1.8);
    using lumen::ExplorerKind;
    editor.focusExplorerItem(ExplorerKind::Object, "north", 1.8);
    requireFramed(editor.camera(), {{2, 0, 0}, {3, 1, 1}}, 1.8);
    require(editor.status().selection == "north", "a geometry match must select the object");
    editor.focusExplorerItem(ExplorerKind::Section, "north", 1.8);
    requireFramed(editor.camera(), {{-4, 1, -3}, {-1, 3, 0}}, 1.8);
    require(!editor.status().selection, "a section cannot target the object with the same ID");
    editor.focusExplorerItem(ExplorerKind::Boundary, "Property Boundary", 1.8);
    requireFramed(editor.camera(), {{-6, 0, -4}, {6, 4, 4}}, 1.8);
    editor.focusExplorerItem(ExplorerKind::Camera, "camera", 1.8);
    requireFramed(editor.camera(), {{-4, 0, -6}, {4, 3, 3}}, 1.8);
    editor.focusExplorerItem(ExplorerKind::Zone, "entry", 1.8);
    requireFramed(editor.camera(), {{-4, 1, -3}, {-2, 2, -1}}, 1.8);
    editor.focusExplorerItem(ExplorerKind::Portal, "entry", 1.8);
    requireFramed(editor.camera(), {{-4, 1, -2}, {-3.9, 3, -1}}, 1.8);
    const auto before = editor.camera().position;
    editor.focusExplorerItem(ExplorerKind::Fixture, "lamp", 1.8);
    editor.focusExplorerItem(ExplorerKind::Zone, "missing", 1.8);
    require(editor.camera().position == before && !editor.status().selection,
        "fixtures and missing records supply no geometry to frame");
    require(app.readOnly() && !app.dirty() && !app.store().canUndo(),
        "a read-only home can frame the model without writing any state");
}

void testRenderingSurvivesUndoBranches() {
    lumen::EditorApplication application;
    const auto original = application.renderFrame().lightZoneStates;
    auto person = application.snapshot().world->entities.at("detected-person");
    person.gazeDirection = {-1.0, 0.0, 0.0};
    static_cast<void>(application.store().apply({
        "away", "test", 0, {lumen::SetEntityEdit{person.id, person}},
    }));
    const auto changed = application.renderFrame().lightZoneStates;
    require(changed != original, "the changed gaze must alter simulated lighting");
    static_cast<void>(application.store().undo());
    static_cast<void>(application.store().apply({
        "branch", "test", 0, {lumen::SetLabelEdit{"note", "branch"}},
    }));
    require(application.renderFrame().lightZoneStates == original,
            "rendering and lighting must follow a new branch at the same revision");
}

void testGeometryOnlyLightingTransitions() {
    lumen::SpatialWorld world;
    lumen::VoxelCell cell;
    cell.occupancy = 1.0F;
    world.voxels.emplace(lumen::VoxelKey{}, cell);
    lumen::EditorApplication app(world);
    const auto checkDraft = [&] {
        const auto& frame = app.renderFrame();
        require(frame.lightZoneStates.empty() && frame.triangles.size() == 12,
                "a geometry-only draft must drop all simulated lights and keep its voxel");
    };
    checkDraft();
    lumen::SpatialEntity zone;
    zone.id = "zone";
    zone.kind = lumen::EntityKind::LightZone;
    zone.closedBounds = {{1, 0, 0}, {2, 1, 1}};
    static_cast<void>(app.store().apply({
        "add-zone", "test", 0, {lumen::SetEntityEdit{zone.id, zone}},
    }));
    const auto litRevision = app.snapshot().revision;
    const auto states = app.renderFrame().lightZoneStates;
    require(states.size() == 1 && states.contains(zone.id),
            "adding the first simulated zone must start local evaluation");
    app.undo();
    checkDraft();
    app.redo();
    require(app.renderFrame().lightZoneStates == states,
            "redo must restore the zone after a geometry-only frame");
    app.undo();
    static_cast<void>(app.store().apply({
        "branch", "test", 0, {lumen::SetLabelEdit{"note", "draft"}},
    }));
    require(app.snapshot().revision == litRevision,
            "the geometry-only branch must reuse the simulated world revision");
    checkDraft();

    // Initial in-memory worlds can bypass file and transaction validation.
    const auto checkInvalid = [&](const std::string& diagnostic) {
        app.store().reset(world);
        for (int attempt = 0; attempt < 2; ++attempt) {
            try {
                static_cast<void>(app.renderFrame());
                require(false, "a failed conversion must never publish a reusable frame");
            } catch (const std::invalid_argument& error) {
                require(std::string(error.what()).starts_with(diagnostic),
                        "world validation must preserve the conversion diagnostic");
            }
        }
    };
    auto& surface = world.surfaces["bad-surface"];
    surface.id = "bad-surface";
    surface.vertices = {{0, 0, 0}};
    checkInvalid("Invalid obstacle surface");
    world.surfaces.clear();
    auto& person = world.entities["bad-person"];
    person.id = "bad-person";
    person.kind = lumen::EntityKind::Person;
    person.personPath.emplace();
    checkInvalid("Invalid person path");
    world.entities.clear();
    app.store().reset(world);
    checkDraft();
}

void testPreviewStartsAndStopsWithAnObserver() {
    lumen::SpatialWorld world;
    auto& zone = world.entities["target"];
    zone.id = "target";
    zone.kind = lumen::EntityKind::LightZone;
    zone.closedBounds = {{0.02, 1.62, 1.0}, {0.03, 1.63, 1.1}};
    auto& person = world.entities["observer"];
    person.id = "observer";
    person.kind = lumen::EntityKind::Person;
    person.closedBounds = {{0, 0, 0}, {0.05, 1.75, 0.1}};
    person.active = false;
    const auto key = lumen::addressFor({0.025, 1.625, 0.625}).key;
    lumen::VoxelCell cell;
    cell.occupancy = 1.0F;
    world.voxels.emplace(key, cell);
    lumen::EditorApplication app(world);
    const auto state = [&] { return app.renderFrame().lightZoneStates.at(zone.id); };
    require(state() == lumen::LightState::Off, "inactive people cannot activate a preview");
    person.active = true;
    app.store().apply({"start", "test", 0, {lumen::SetEntityEdit{person.id, person}}});
    require(state() == lumen::LightState::Off, "the first active observer must see voxel occlusion");
    app.store().apply({"clear", "test", 0, {lumen::SetVoxelEdit{key, std::nullopt}}});
    require(state() == lumen::LightState::On, "clearing the sightline must light the preview");
    person.active = false;
    app.store().apply({"stop", "test", 0, {lumen::SetEntityEdit{person.id, person}}});
    require(state() == lumen::LightState::Off, "removing the last observer must reset the preview");
    app.undo();
    require(state() == lumen::LightState::On, "undo must restore the lit preview");
    app.undo();
    require(state() == lumen::LightState::Off, "undo must also restore voxel occlusion");
}

void testShowAllHiddenIsOneTransaction() {
    lumen::SpatialWorld world;
    for (const std::string id : {"shared", "entity", "visible"}) {
        lumen::SpatialEntity entity;
        entity.id = id;
        entity.locked = true;
        entity.closedBounds = {{0.0, 0.0, 0.0}, {1.0, 1.0, 1.0}};
        world.entities.emplace(id, entity);
    }
    for (const std::string id : {"shared", "surface"}) {
        lumen::SurfacePrimitive surface;
        surface.id = id;
        surface.locked = true;
        surface.vertices = {{0.0, 0.0, 0.0}, {1.0, 0.0, 0.0}, {0.0, 1.0, 0.0}};
        world.surfaces.emplace(id, surface);
    }
    for (const std::string id : {"shared", "entity", "surface", "orphan"}) {
        world.labels.emplace("editor.hidden." + id, "true");
    }
    world.labels.emplace("editor.hidden.visible", "false");
    world.labels.emplace("note", "preserve");
    lumen::EditorApplication application(std::move(world));
    const auto original = application.snapshot().world;
    application.session().setSelection("visible");
    application.showAllHidden();
    const auto shown = application.snapshot().world;
    require(application.snapshot().revision == 1,
            "Show all must publish one transaction regardless of object count");
    for (const std::string id : {"shared", "entity", "surface"}) {
        require(!lumen::editorObjectHidden(*shown, id),
                "Show all must reveal both locked entities and surfaces");
    }
    require(shown->labels.at("editor.hidden.orphan") == "true"
                && shown->labels.at("editor.hidden.visible") == "false"
                && shown->labels.at("note") == "preserve"
                && shown->entities.at("entity").locked
                && shown->surfaces.at("surface").locked
                && application.session().status().selection == "visible",
            "Show all must preserve unrelated metadata, geometry locks and selection");
    application.showAllHidden();
    require(application.snapshot().world == shown,
            "Show all with no hidden objects must not create history");
    application.undo();
    require(application.snapshot().world == original && !application.dirty(),
            "One undo must restore every hidden object and the saved identity");
    application.redo();
    require(application.snapshot().world == shown,
            "One redo must reveal every object again");
    application.undo();
    application.showAllHidden();
    require(!application.store().canRedo()
                && !lumen::editorObjectHidden(*application.snapshot().world, "surface"),
            "Show all after undo must replace the old redo branch atomically");
    lumen::EditorApplication empty(lumen::SpatialWorld{});
    const auto emptyWorld = empty.snapshot().world;
    empty.showAllHidden();
    require(empty.snapshot().world == emptyWorld && !empty.store().canUndo(),
            "Show all on an empty world must leave history untouched");
}

void testShowOnlySelectionPreservesLightingAndHistory() {
    auto world = lumen::defaultEditorHome();
    auto& panel = world.surfaces["divider"];
    panel.id = "divider";
    panel.vertices = {{0, 0, 0}, {0, 1, 0}, {1, 1, 0}};
    panel.normal = {0, 0, 1};
    panel.locked = true;
    world.labels["editor.hidden.divider"] = "true";
    world.labels["editor.hidden.orphan"] = "true";
    lumen::EditorApplication app(std::move(world));
    auto& editor = app.session();
    const auto original = app.snapshot().world;
    const auto lights = app.renderFrame().lightZoneStates;
    editor.showOnlySelection();
    require(!app.dirty() && !app.store().canUndo(), "show only requires a selection");
    editor.selectEntityElement("front-door", lumen::EditorSelectionMode::Vertex, 0);
    editor.selectEntityElement("floor", lumen::EditorSelectionMode::Vertex, 2, true);
    const auto selected = editor.status().selectedVertexRefs;
    editor.showOnlySelection();
    const auto isolated = app.snapshot().world;
    require(app.snapshot().revision == 1 && selected == editor.status().selectedVertexRefs
            && app.renderFrame().lightZoneStates == lights && !lights.empty()
            && isolated->entities == original->entities && isolated->surfaces == original->surfaces,
        "isolating a multi-object edit preserves the full lighting model and selected vertices");
    for (const auto& [id, entity] : isolated->entities) {
        require(lumen::editorObjectHidden(*isolated, id) == (id != "front-door" && id != "floor"),
            "only objects owning selected vertices should stay visible");
    }
    editor.showOnlySelection();
    require(app.snapshot().world == isolated, "repeating show only must not add undo steps");
    editor.setSelection("divider");
    editor.showOnlySelection();
    require(!lumen::editorObjectHidden(*app.snapshot().world, "divider")
            && lumen::editorObjectHidden(*app.snapshot().world, "floor")
            && app.snapshot().world->surfaces.at("divider").locked
            && app.snapshot().world->labels.at("editor.hidden.orphan") == "true",
        "isolating a hidden surface reveals it without unlocking or changing orphan metadata");
    app.undo();
    require(app.snapshot().world == isolated && !editor.status().selection,
        "undo restores mixed visibility and drops the newly hidden surface selection");
    app.undo();
    require(app.snapshot().world == original && !app.dirty(), "one undo restores the saved scene");
    app.redo();
    require(app.snapshot().world == isolated, "redo restores the same isolated set");
    app.showAllHidden();
    for (const auto& [id, entity] : isolated->entities) {
        require(!lumen::editorObjectHidden(*app.snapshot().world, id), "show all exits isolation");
    }
}

void testDuplicateShapeAsOneEdit() {
    lumen::SpatialWorld world;
    world.entities["front-door"] = lumen::defaultEditorHome().entities.at("front-door");
    world.entities.at("front-door").parameter = 0.5;
    world.labels["editor.collection_of.front-door"] = "Home/Openings";
    world.labels["editor.hidden.front-door-copy-1"] = "true";
    world.labels["editor.collection_of.front-door-copy-2"] = "Unrelated";
    auto& fixture = world.lightFixtures["front-door-copy-3"];
    fixture.id = "front-door-copy-3";
    fixture.displayName = "Porch light";
    fixture.entityBindingId = "ha-porch";
    lumen::EditorApplication app(std::move(world));
    auto& editor = app.session();
    const auto original = app.snapshot().world;
    const auto& source = original->entities.at("front-door");
    editor.selectEntityElement(source.id, lumen::EditorSelectionMode::Object);
    const lumen::Vec3 step{-1.5, 0.25, 0.5};
    editor.duplicateSelection(3, step);
    const auto copies = app.snapshot().world;
    require(app.snapshot().revision == 1 && copies->entities.size() == original->entities.size() + 3
            && editor.status().selection == "front-door-copy-6" && !editor.status().selectedVertices.empty()
            && copies->entities.at(source.id) == source && copies->lightFixtures == original->lightFixtures
            && copies->lightZones.empty() && copies->cameraDefinitions.empty(),
        "array creation skips conflicting IDs, selects the last copy and leaves device records alone");
    for (int i = 1; i <= 3; ++i) {
        const auto id = "front-door-copy-" + std::to_string(3 + i);
        auto expected = source;
        expected.id = id;
        expected.closedBounds.min = source.closedBounds.min + step * i;
        expected.closedBounds.max = source.closedBounds.max + step * i;
        for (auto& point : expected.controlVertices) point = point + step * i;
        require(copies->entities.at(id) == expected
                && lumen::editorObjectCollection(*copies, id) == "Home/Openings"
                && !lumen::editorObjectHidden(*copies, id),
            "each copy preserves topology, door motion and collection at its exact world offset");
    }
    const auto project = std::filesystem::temp_directory_path()
        / ("lumen-copies-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count())
            + ".lumenworld");
    require(app.saveDraft(project), "the copy transaction should be serializable");
    const auto loaded = lumen::WorldProjectStore::load(project);
    std::filesystem::remove_all(project);
    require(loaded.entities == copies->entities && loaded.labels == copies->labels,
        "opening a draft must retain positions, collection membership and original labels");
    app.undo();
    require(!editor.status().selection && app.snapshot().world == original && !app.dirty(),
        "one undo removes copies, labels and stale selection");
    app.redo();
    require(app.snapshot().world == copies, "one redo restores the whole row");
    editor.setSelection("front-door-copy-4");
    editor.duplicateSelection(1, step);
    require(editor.status().selection == "front-door-copy-7",
        "copying a copy should continue the same name series");
    app.undo();
    editor.setSelection("front-door-copy-4");
    editor.deleteSelection();
    require(!app.snapshot().world->labels.contains("editor.collection_of.front-door-copy-4")
            && app.snapshot().world->entities.at(source.id) == source,
        "copies can be removed independently");
}

void testDuplicateSelectionGuards() {
    auto world = lumen::defaultEditorHome();
    world.entities.at("floor").locked = true;
    world.labels["editor.hidden.right-wall"] = "true";
    auto& panel = world.surfaces["panel"];
    panel.id = "panel";
    panel.provenance = lumen::Provenance::Imported;
    panel.vertices = {{0, 0, 0}, {0, 1, 0}, {1, 1, 0}};
    panel.normal = {0, 0, 1};
    world.entities["shared"].id = "shared";
    world.surfaces["shared"] = panel;
    world.surfaces["shared"].id = "shared";
    lumen::EditorApplication app(std::move(world));
    auto& editor = app.session();
    const auto original = app.snapshot().world;
    const auto rejected = [&](int count, const lumen::Vec3& step) {
        const auto selection = editor.status().selection;
        try {
            editor.duplicateSelection(count, step);
        } catch (const std::invalid_argument&) {
            return app.snapshot().world == original && !app.store().canUndo()
                && editor.status().selection == selection;
        }
        return false;
    };
    for (const auto id : {"missing", "living-light-zone", "tracking-camera",
                          "detected-person", "floor", "right-wall", "shared"}) {
        editor.setSelection(id);
        require(!editor.canDuplicateObject(id) && !editor.canDuplicateSelection() && rejected(1, {2, 0, 0}),
            "a missing, locked, hidden, ambiguous or special object should not duplicate");
    }
    editor.selectEntityElement("front-door", lumen::EditorSelectionMode::Vertex, 1);
    require(!editor.canDuplicateObject("front-door") && !editor.canDuplicateSelection() && rejected(1, {1, 0, 0}),
        "partial vertex selections cannot silently duplicate a complete shape");
    editor.selectEntityElement("front-door", lumen::EditorSelectionMode::Object);
    require(rejected(1, {1e-24, 0, 0}) && rejected(1, {1e40, 0, 0}),
        "copying must preserve the shape at the destination and avoid an imperceptible displacement");
    editor.selectEntityElement("back-wall", lumen::EditorSelectionMode::Object, 0, true);
    require(editor.canDuplicateObject("front-door") && !editor.canDuplicateSelection() && rejected(1, {1, 0, 0}),
        "a specific Explorer row can be copied but bulk selection cannot silently copy one object");
    editor.setSelection("panel");
    require(editor.canDuplicateSelection() && rejected(0, {1, 0, 0})
            && rejected(lumen::EditorSession::kMaxCopies + 1, {1, 0, 0})
            && rejected(1, {}) && rejected(1, {0, 0, std::numeric_limits<double>::quiet_NaN()})
            && rejected(2, {std::numeric_limits<double>::max(), 0, 0}),
        "invalid counts and displacements must leave the draft intact");
    editor.duplicateSelection(lumen::EditorSession::kMaxCopies, {0, 0, -2});
    const auto& last = app.snapshot().world->surfaces.at(*editor.status().selection);
    require(last.vertices.front().z == -2 * lumen::EditorSession::kMaxCopies
            && last.provenance == lumen::Provenance::Authored
            && app.snapshot().world->surfaces.at("panel").provenance == lumen::Provenance::Imported,
        "the last surface uses the requested spacing and is a new authored record");
    app.undo();
    require(app.snapshot().world == original, "undo reverses the full set of surfaces");
}

void testNestedCollectionControls() {
    lumen::SpatialWorld world;
    auto& desk = world.entities["desk"];
    desk.id = "desk";
    desk.closedBounds = {{0, 0, 0}, {2, 1, 1}};
    auto& panel = world.surfaces["panel"];
    panel.id = "panel";
    panel.locked = true;
    panel.vertices = {{3, 0, 0}, {3, 2, 0}, {3, 2, 2}};
    panel.normal = {1, 0, 0};
    auto& other = world.entities["other"];
    other.id = "other";
    other.closedBounds = {{20, 0, 0}, {21, 2, 1}};
    world.labels["editor.collection_of.desk"] = "Office";
    world.labels["editor.collection_of.panel"] = "Office/Partitions/East";
    world.labels["editor.collection_of.other"] = "Offices";
    world.labels["editor.collection_of.orphan"] = "Office";
    const lumen::VoxelKey cell{{-1, 0, 0, lumen::PrecisionLevel::Fine}, 42};
    lumen::VoxelCell occupied;
    occupied.occupancy = 1.0F;
    world.voxels.emplace(cell, occupied);
    lumen::EditorApplication app(std::move(world));
    auto& editor = app.session();
    const auto original = app.snapshot().world;
    editor.frameLayout(1.2, "Office");
    requireFramed(editor.camera(), {{0, 0, 0}, {3, 2, 2}}, 1.2);
    const auto framed = editor.camera().position;
    editor.frameLayout(1.2, "Missing");
    editor.setCollectionHidden("Missing", true);
    require(editor.camera().position == framed && !app.dirty() && !app.store().canUndo(),
        "empty collections have no view or history effects");
    const auto selectAcrossCollections = [&] {
        editor.selectEntityElement("other", lumen::EditorSelectionMode::Vertex, 0);
        editor.selectEntityElement("desk", lumen::EditorSelectionMode::Vertex, 0, true);
        editor.storeSnapSelection();
    };
    const std::set<lumen::EditorVertexRef> visibleVertex{{"other", 0}};
    const auto onlyVisibleSelected = [&] {
        return editor.status().selection == "other" && !editor.status().snapSelectionStored
            && editor.status().selectedVertexRefs == visibleVertex;
    };
    selectAcrossCollections();
    editor.setCollectionHidden("Office", true);
    const auto hidden = app.snapshot().world;
    require(app.snapshot().revision == 1 && lumen::editorObjectHidden(*hidden, "desk")
            && lumen::editorObjectHidden(*hidden, "panel") && hidden->surfaces.at("panel").locked
            && !lumen::editorObjectHidden(*hidden, "other") && !lumen::editorObjectHidden(*hidden, "orphan"),
        "one hide covers descendants, preserves locks, and skips siblings and orphan labels");
    require(onlyVisibleSelected(),
        "hidden vertices cannot remain active in a multi-object transform or snap");
    editor.setCollectionHidden("Office", true);
    require(app.snapshot().world == hidden, "hiding a collection twice must not add history");
    app.undo();
    require(app.snapshot().world == original && !app.dirty(), "one undo restores the entire collection");
    selectAcrossCollections();
    app.redo();
    require(app.snapshot().world == hidden, "redo hides the same descendants");
    const bool selectionPruned = onlyVisibleSelected();
    editor.transformSelectedVertices({-0.25, 0, 0});
    require(app.snapshot().world->entities.at("desk") == hidden->entities.at("desk")
            && app.snapshot().world->entities.at("other") != hidden->entities.at("other"),
        "a transform after redoing Hide must only move still-visible vertices");
    require(selectionPruned, "redoing Hide must clear hidden vertices and invalidate their snap");
    app.undo();
    require(app.snapshot().world == hidden, "undoing just the transform must keep the collection hidden");
    app.undo();
    editor.setSelection("panel");
    app.redo();
    require(!editor.status().selection, "redoing Hide must clear a newly hidden surface selection");
    app.undo();
    editor.setSelection(lumen::voxelObjectId(cell));
    app.redo();
    require(editor.status().selection == lumen::voxelObjectId(cell),
        "redoing Hide must preserve unrelated voxel selections");
    editor.setCollectionHidden("Office/Partitions", false);
    const auto partlyShown = app.snapshot().world;
    require(lumen::editorObjectHidden(*partlyShown, "desk")
            && !lumen::editorObjectHidden(*partlyShown, "panel"),
        "showing one branch must keep the rest hidden");
    editor.setCollectionHidden("Office", false);
    const auto visible = app.snapshot().world;
    require(visible->labels == original->labels, "show must remove the targeted visibility labels");
    editor.setCollectionHidden("Office", false);
    selectAcrossCollections();
    app.undo();
    require(app.snapshot().world == partlyShown && onlyVisibleSelected(),
        "undoing Show must restore mixed visibility and retain only visible selections");
    app.redo();
    selectAcrossCollections();
    editor.setObjectHidden("desk", true);
    require(onlyVisibleSelected(), "hiding one object must preserve vertices on other objects");
    app.undo();
    editor.setSelection("desk");
    app.redo();
    require(!editor.status().selection, "redoing a single Hide must clear the newly hidden object");
    editor.setSelection("desk");
    editor.setObjectHidden("panel", true);
    const auto firstHide = app.snapshot().world;
    editor.setSelection("panel");
    app.hideSelection();
    require(app.snapshot().world == firstHide && editor.status().selection == "panel",
        "hiding an already hidden Explorer item must preserve the selection and undo history");
    editor.setSelection("desk");
    app.undo();
    app.redo();
    require(editor.status().selection == "desk",
        "unrelated history must preserve an explicitly selected hidden reference");
    app.showAllHidden();
    app.undo();
    require(!editor.status().selection, "undoing Show all must clear a newly hidden object");
    app.redo();
    editor.selectEntityElement("other", lumen::EditorSelectionMode::Vertex, 1);
    editor.storeSnapSelection();
    editor.selectEntityElement("desk", lumen::EditorSelectionMode::Vertex, 0, true);
    editor.selectEntityElement("other", lumen::EditorSelectionMode::Vertex, 0, true);
    app.undo();
    const std::set<lumen::EditorVertexRef> visiblePair{{"other", 0}, {"other", 1}};
    require(editor.status().selection == "other" && editor.status().snapSelectionStored
            && editor.status().selectedVertexRefs == visiblePair,
        "undoing Show all must keep a visible snap set while dropping other hidden vertices");
}

void testRejectedBoundsOnlyExtrusionsLeaveHistoryIntact() {
    lumen::SpatialWorld world;
    lumen::SpatialEntity box;
    box.id = "box";
    box.closedBounds = {{0, 0, 0}, {1, 1, 1}};
    world.entities.emplace(box.id, box);
    box.id = "locked";
    box.locked = true;
    world.entities.emplace(box.id, box);
    lumen::EditorApplication app(std::move(world));
    const auto initial = app.snapshot();
    auto& editor = app.session();
    bool invalidFace = false;
    try {
        editor.extrudeEntityFace("box", 6, 0.5);
    } catch (const std::out_of_range&) {
        invalidFace = true;
    }
    bool locked = false;
    try {
        editor.extrudeEntityFace("locked", 1, 0.5);
    } catch (const std::invalid_argument&) {
        locked = true;
    }
    require(invalidFace && locked && app.snapshot().world == initial.world
                && !app.dirty() && !app.store().canUndo(),
            "invalid or locked extrusions cannot materialize geometry or add to history");
}

void testSelectionFollowsHistoryAndObjectIdentity() {
    lumen::EditorApplication app(lumen::SpatialWorld{});
    auto& editor = app.session();
    lumen::SpatialEntity entity;
    entity.id = "desk";
    entity.closedBounds = {{0, 0, 0}, {1, 1, 1}};
    editor.placeComponent(entity);
    app.undo();
    require(!editor.status().selection, "undoing placement must clear the missing selection");
    app.hideSelection();
    require(!app.dirty() && app.store().canRedo(), "Hide after undo must preserve redo");
    app.redo();
    editor.setObjectCollection(entity.id, "Office");
    editor.setObjectHidden(entity.id, true);
    editor.setSelection(entity.id);
    const auto hidden = app.snapshot();
    editor.deleteSelection();
    const auto removed = app.snapshot();
    require(removed.revision == hidden.revision + 1 && !removed.world->entities.contains(entity.id)
                && !removed.world->labels.contains("editor.hidden.desk")
                && !removed.world->labels.contains("editor.collection_of.desk")
                && removed.world->labels.contains("editor.collection.Office"),
            "deleting geometry should remove only its own metadata in the same transaction");
    app.undo();
    require(app.snapshot().world == hidden.world, "undo must restore geometry and metadata together");
    app.redo();
    editor.placeComponent(entity);
    require(!lumen::editorObjectHidden(*app.snapshot().world, entity.id)
                && lumen::editorObjectCollection(*app.snapshot().world, entity.id).empty(),
            "a new component reusing an identifier must start visible and unassigned");

    lumen::SurfacePrimitive surface;
    surface.id = entity.id;
    surface.vertices = {{0, 0, 0}, {1, 0, 0}, {0, 1, 0}};
    surface.normal = {0, 0, 1};
    static_cast<void>(app.store().apply({
        "shared", "test", 0, {lumen::SetSurfaceEdit{surface.id, surface}},
    }));
    editor.setObjectCollection(entity.id, "Office");
    editor.deleteSelection();
    require(app.snapshot().world->surfaces.contains(surface.id)
                && lumen::editorObjectCollection(*app.snapshot().world, surface.id) == "Office",
            "a surviving surface sharing the identifier must keep its metadata");
    editor.setSelection(surface.id);
    editor.deleteSelection();
    require(!app.snapshot().world->labels.contains("editor.collection_of.desk"),
            "deleting the last surface should retire the shared metadata");
    app.undo();
    editor.setSelection(surface.id);
    app.redo();
    require(!editor.status().selection, "redoing a surface deletion must clear the selection");
}

void testSharedExplorerIdCannotTargetTheWrongObject() {
    auto world = lumen::defaultEditorHome();
    auto& surface = world.surfaces["front-door"];
    surface.id = "front-door";
    surface.vertices = {{0, 0, 0}, {1, 0, 0}, {0, 1, 0}};
    surface.normal = {0, 0, 1};
    lumen::EditorApplication app(std::move(world));
    auto& editor = app.session();
    const auto original = app.snapshot().world;
    editor.selectEntityElement("floor", lumen::EditorSelectionMode::Object);
    editor.focusExplorerItem(lumen::ExplorerKind::Object, "front-door", 1.5);
    editor.handleKey("Delete");
    require(!editor.status().selection && editor.status().selectedVertexRefs.empty()
            && app.snapshot().world == original && !app.store().canUndo(),
        "opening an ambiguous result must clear the old selection and leave both objects intact on Delete");
    editor.setSelection("front-door");
    editor.deleteSelection();
    require(app.snapshot().world == original && !editor.hasObjectSelection(),
        "an ID-only Explorer row must never silently target the entity instead of the surface");
    editor.selectEntityElement("front-door", lumen::EditorSelectionMode::Object);
    editor.deleteSelection();
    editor.focusExplorerItem(lumen::ExplorerKind::Object, "front-door", 1.5);
    require(editor.hasObjectSelection() && !app.snapshot().world->entities.contains("front-door"),
        "the surviving unambiguous surface must remain selectable");
    app.undo();
    editor.handleKey("Delete");
    require(app.snapshot().world == original && app.store().canRedo() && !editor.status().selection,
        "undo must retire a surface selection that would now target a different entity");
}

void testCutawayAffectsOnlyViewportGeometryAndPicking() {
    lumen::EditorApplication application;
    application.resizeViewport(1280, 720);
    const auto original = application.snapshot();
    const auto full = application.renderFrame();
    const auto first = application.pick({640.0F, 360.0F});
    require(first && !application.cutawayEnabled(),
            "regular projects should start with the full shell");
    application.setCutawayEnabled(true);
    const auto removed = application.cutawayObjects();
    require(removed == std::set<std::string>{
                "ceiling", "right-wall", "front-wall-left", "front-wall-right",
                "front-wall-header", "front-door"},
            "cutaway removes only the two near facades and ceiling");
    const auto through = application.pick({640.0F, 360.0F});
    require(removed.contains(first->objectId)
                && through && !removed.contains(through->objectId),
            "the center ray should pass through the cutaway");
    const auto view = application.renderFrame();
    require(view.version != full.version
                && view.triangles.size() < full.triangles.size()
                && view.lightZoneStates == full.lightZoneStates,
            "cutaway must refresh the scene without changing light output");
    application.setCutawayEnabled(true);
    require(application.renderFrame().version == view.version,
            "an unchanged cutaway should reuse the frame");

    application.session().setSelection(first->objectId);
    application.invalidateRenderFrame();
    const auto selected = application.pick({640.0F, 360.0F});
    require(selected && selected->objectId == first->objectId
                && application.renderFrame().triangles.size() > view.triangles.size(),
            "an explorer selection must restore the selected facade");
    const auto facadeFrame = application.renderFrame().version;
    const auto otherId = first->objectId == "ceiling" ? "right-wall" : "ceiling";
    application.session().setSelection(otherId);
    require(application.renderFrame().version != facadeFrame
                && !application.cutawayObjects().contains(otherId)
                && application.cutawayObjects().contains(first->objectId),
            "changing the selected facade must refresh the cutaway even with one object still selected");
    application.session().setSelection(std::nullopt);
    auto camera = application.session().camera();
    camera.position = {-7.5, 5.0, 9.0};
    application.session().setCamera(camera);
    require(application.cutawayObjects() == std::set<std::string>{
                "ceiling", "back-wall", "left-wall"},
            "opposite camera position should reveal the front wall and door");
    camera.position = {1.0, 1.6, 1.0};
    application.session().setCamera(camera);
    require(application.cutawayObjects().empty()
                && application.renderFrame().triangles.size() == full.triangles.size(),
            "an indoor camera should see the complete room");
    require(application.snapshot().world == original.world
                && application.snapshot().revision == original.revision
                && !application.dirty() && !application.store().canUndo(),
            "view changes should leave the world and undo history untouched");

    auto world = lumen::defaultEditorHome();
    world.entities.erase("floor");
    lumen::EditorApplication noFloor(std::move(world));
    noFloor.setCutawayEnabled(true);
    require(noFloor.cutawayObjects().empty(),
            "do not guess a perimeter for an unstructured scene");
}

void testNewEmptyLayoutKeepsDemoOutOfRealProjects() {
    lumen::EditorApplication app;
    app.setCutawayEnabled(true);
    app.addSampleWalk();
    app.newEmptyLayout();
    const auto empty = app.snapshot();
    require(empty.world->entities.empty() && empty.world->lightFixtures.empty()
                && empty.world->lightZones.empty() && !app.dirty() && !app.canAddSampleWalk()
                && !app.cutawayEnabled() && !app.store().canUndo() && app.projectPath().empty()
                && app.windowTitle().find("Untitled") != std::string::npos,
            "a blank local project must not inherit the demo, cutaway or undo history");
    app.attachManagedHome({"home", "https://control.example.test"});
    app.newDefaultHome();
    app.addSampleWalk();
    app.newEmptyLayout();
    require(app.snapshot().world == empty.world && app.managed() && !app.canAddSampleWalk(),
            "local layout commands must never replace a managed home");
    app.detachManagedHome();
    app.newDefaultHome();
    require(app.canAddSampleWalk() && !app.dirty(), "the demo must be explicitly restorable");
}

void testSampleWalkIsAnExplicitUndoableEdit() {
    lumen::EditorApplication app;
    require(app.canAddSampleWalk(), "the original demo should offer a walk");
    app.addSampleWalk();
    const auto& status = app.session().status();
    require(!app.canAddSampleWalk() && app.dirty()
                && status.selection == "detected-person"
                && status.playbackDurationNs == 16'000'000'000LL
                && !status.simulationPlaying,
            "add exactly one paused path and select its person");
    app.addSampleWalk();
    require(app.snapshot().revision == 1,
            "a second sample must not overwrite a user's path");
    const auto stateAt = [&](std::int64_t ns) {
        app.session().seekSimulation(ns);
        return app.renderFrame().lightZoneStates.at("living-light-zone");
    };
    require(stateAt(0) == lumen::LightState::On, "start looking into the zone");
    require(stateAt(2'000'000'000LL) == lumen::LightState::PendingOff,
            "turning away should begin the off delay");
    require(stateAt(11'000'000'000LL) == lumen::LightState::Off,
            "the route must stay away through the off deadline");
    require(stateAt(16'000'000'000LL) == lumen::LightState::On,
            "the returning person should light the room");
    require(stateAt(2'000'000'000LL) == lumen::LightState::PendingOff,
            "scrubbing back must restore the same cooldown");
    app.session().frameSelection(1.6);
    requireFramed(app.session().camera(),
        lumen::evaluatedEntityBounds(app.snapshot().world->entities.at("detected-person"),
            2'000'000'000LL), 1.6);
    const auto atTwo = app.renderFrame().playbackTimeNs;
    app.session().stepSimulation(lumen::TimelineTransport::kStepNs);
    require(app.renderFrame().playbackTimeNs == atTwo + lumen::TimelineTransport::kStepNs,
            "advance exactly one deterministic step");
    app.session().stepSimulation(-lumen::TimelineTransport::kStepNs);
    require(app.renderFrame().playbackTimeNs == atTwo,
            "step back to the same sample pose");
    app.undo();
    require(!app.dirty() && app.canAddSampleWalk()
                && !app.snapshot().world->entities.at("detected-person").personPath,
            "one undo restores the original sample");
    lumen::EditorApplication ownHome(lumen::defaultEditorHome());
    ownHome.addSampleWalk();
    require(!ownHome.canAddSampleWalk() && !ownHome.dirty(),
            "never infer a demo from the user's entity names");
}

void testWaypointAtPlayhead() {
    lumen::SpatialWorld world;
    auto& person = world.entities["pat"];
    person.id = "pat";
    person.kind = lumen::EntityKind::Person;
    person.closedBounds = {{10, 2, -5}, {11, 4, -4}};
    person.openOffset = {4, 0, 1};
    person.parameter = 0.5;
    person.personPath = lumen::PersonPath{{
        {0, {1, 0, 0}, {1, 0, 0}},
        {2'000'000'000, {5, 0, 2}, {-1, 0, 0}},
        {4'000'000'000, {7, 0, -3}, {0, 0, 1}},
    }, true};
    lumen::EditorApplication app(world);
    auto& editor = app.session();
    const auto original = app.snapshot().world;
    editor.setSelection(person.id);
    const auto view = editor.camera();
    editor.framePath(1.5);
    for (const auto& point : lumen::buildEditorPathPlot(person).keyframes) {
        requireVisiblePoint(editor.camera(), point.position, 1.5);
    }
    editor.previousView();
    require(editor.camera().position == view.position && editor.status().selection == person.id,
        "framing a route and returning must not lose the selected person");
    for (const auto at : {0LL, 2'000'000'000LL, 4'000'000'000LL, 5'000'000'000LL}) {
        editor.seekSimulation(at);
        require(!app.pathInsertionIndex() && !app.insertPathKeyframe(),
            "existing keys, endpoints and later loop cycles must not create duplicate keys");
    }
    constexpr std::int64_t at = 800'000'001;
    editor.seekSimulation(at);
    editor.playSimulation();
    require(!app.insertPathKeyframe() && editor.status().simulationPlaying,
        "playing must not create a key for the wrong instant");
    editor.pauseSimulation();
    editor.setSelection(std::nullopt);
    require(!app.insertPathKeyframe() && !app.dirty() && !app.store().canUndo(),
        "insertion needs an explicit person and navigation leaves no undo steps");
    editor.setSelection(person.id);
    require(app.pathInsertionIndex() == 1 && app.insertPathKeyframe() == 1,
        "insert between the two keys surrounding the playhead");
    const auto inserted = app.snapshot().world;
    const auto& changed = inserted->entities.at(person.id);
    const auto& path = *changed.personPath;
    require(path.loop && path.keyframes.size() == 4 && path.keyframes[1].atNs == at
        && path.keyframes.front() == person.personPath->keyframes.front()
        && path.keyframes[2] == person.personPath->keyframes[1]
        && path.keyframes[3] == person.personPath->keyframes.back()
        && editor.status().playbackTimeNs == at && !editor.status().simulationPlaying,
        "preserve timing, loop mode, the other keys and the exact paused time");
    for (const auto sample : {1LL, 800'000'001LL, 1'400'000'000LL, 2'500'000'000LL}) {
        const auto before = lumen::evaluatePersonPose(person, sample);
        const auto after = lumen::evaluatePersonPose(changed, sample);
        require(lumen::distance(before.position, after.position) < 1.0e-10
            && lumen::distance(before.gazeDirection, after.gazeDirection) < 1.0e-10,
            "a new key begins on the same path, even across a 180 degree turn");
    }
    require(!app.insertPathKeyframe() && app.snapshot().world == inserted,
        "clicking twice at the same time must not create another key");
    app.undo();
    require(!app.dirty() && app.snapshot().world == original, "one undo must restore the route");
    app.redo();
    require(app.snapshot().world == inserted, "redo must recover the inserted pose");

    app.attachManagedHome({"home", "https://control.example.test"});
    editor.seekSimulation(1'000'000'000);
    require(app.readOnly() && !app.insertPathKeyframe() && app.snapshot().world == inserted,
        "a read-only managed layout cannot gain a keyframe");
    person.locked = true;
    lumen::EditorApplication locked(world);
    locked.session().setSelection(person.id);
    locked.session().seekSimulation(at);
    require(!locked.insertPathKeyframe() && !locked.dirty(), "locked paths must remain intact");
}

void testInsertingDuringAHalfTurn() {
    lumen::SpatialWorld world;
    auto& person = world.entities["turn"];
    person.id = "turn";
    person.kind = lumen::EntityKind::Person;
    person.closedBounds = {{0, 0, 0}, {1, 2, 1}};
    constexpr std::int64_t duration = 300'000'000'000;
    person.personPath = lumen::PersonPath{{
        {0, {}, lumen::normalized({1, 1, -1})},
        {duration, {1, 0, 0}, lumen::normalized({-1, -1, 1})},
    }, false};
    lumen::EditorApplication app(world);
    app.session().setSelection(person.id);
    const auto original = app.snapshot().world;
    for (const auto at : {1'000'000LL, 1LL, 299'999'000'000LL}) {
        app.session().seekSimulation(at);
        bool refused = false;
        try {
            static_cast<void>(app.insertPathKeyframe());
        } catch (const std::invalid_argument& error) {
            refused = std::string(error.what()).find("gaze") != std::string::npos;
        }
        const auto before = lumen::evaluatePersonPose(person, duration / 2);
        const auto after = lumen::evaluatePersonPose(app.snapshot().world->entities.at(person.id), duration / 2);
        require(lumen::distance(before.gazeDirection, after.gazeDirection) < 1e-9,
            "inserting next to an opposing gaze must not change the plane of a half turn");
        require(refused && app.snapshot().world == original && app.session().status().playbackTimeNs == at
            && !app.dirty() && !app.store().canUndo(), "explain unsafe splits without changing playback or history");
    }
    for (const auto at : {50'000'000LL, 150'000'000'000LL, 299'999'999'999LL}) {
        app.session().seekSimulation(at);
        require(app.insertPathKeyframe() == 1, "safe splits of a half turn should still work");
        const auto changed = app.snapshot().world;
        for (const auto sample : {duration / 4, duration / 2, 3 * duration / 4}) {
            const auto before = lumen::evaluatePersonPose(person, sample);
            const auto after = lumen::evaluatePersonPose(changed->entities.at(person.id), sample);
            require(lumen::distance(before.gazeDirection, after.gazeDirection) < 1e-8,
                "an inserted key must preserve the gaze across the whole turn");
        }
        app.undo();
        require(app.snapshot().world == original, "undo the split in one step");
    }
}

void testFrameArticulatedPath() {
    lumen::SpatialWorld world;
    auto& person = world.entities["walker"];
    person.id = "walker";
    person.kind = lumen::EntityKind::Person;
    person.closedBounds = {{0, 0, 0}, {1, 2, 1}};
    person.openOffset = {10, 0, 0};
    person.parameter = 1;
    person.personPath = lumen::PersonPath{{
        {0, {}, {1, 0, 0}}, {1'000'000'000, {1, 0, 0}, {1, 0, 0}},
    }, false};
    lumen::EditorApplication app(world);
    auto& editor = app.session();
    editor.setSelection(person.id);
    const auto plot = lumen::buildEditorPathPlot(person);
    for (const auto& key : plot.keyframes) {
        require(key.position == lumen::evaluatePersonPose(person, key.atNs).position,
            "waypoint markers must sit at the walking person's feet, even with an open offset");
    }
    for (const auto aspect : {0.75, 1.5}) {
        editor.framePath(aspect);
        const auto& view = editor.camera();
        for (const auto& key : plot.keyframes) requireVisiblePoint(view, key.position, aspect);
        for (const auto& sample : plot.densitySamples) requireVisiblePoint(view, sample.position, aspect);
        for (const auto at : {0LL, 500'000'000LL, 1'000'000'000LL}) {
            for (const auto corner : lumen::boxMesh(lumen::evaluatedEntityBounds(person, at)).vertices) {
                requireVisiblePoint(view, corner, aspect);
            }
        }
        requireFramed(view, {{0, 0, 0}, {2, 2, 1}}, aspect);
    }
    require(!app.store().canUndo() && !app.dirty(), "framing an articulated route is view-only");
    const lumen::Vec3 picked{3, 1, -2};
    editor.appendPersonPathKeyframe(person.id, 2'000'000'000, picked, {1, 0, 0});
    const auto after = app.snapshot();
    const auto& extended = after.world->entities.at(person.id);
    require(lumen::evaluatePersonPose(extended, 2'000'000'000).position == picked
            && lumen::buildEditorPathPlot(extended).keyframes.back().position == picked,
        "a new waypoint must place the person and marker at the same clicked world position");
    app.undo();
    require(!app.dirty() && app.snapshot().world->entities.at(person.id) == person,
        "undoing an appended waypoint must restore the articulated path");
    for (auto& key : person.personPath->keyframes) key.positionOffset.x += 100;
    editor.setPersonPath(person.id, *person.personPath);
    editor.framePath(1.5);
    requireFramed(editor.camera(), {{100, 0, 0}, {102, 2, 1}}, 1.5);
}

void testEditingAndHiddenStateUseWorldTransactions() {
    lumen::EditorApplication application;
    const std::uint64_t initialRevision = application.snapshot().revision;
    application.session().handleKey("2");
    application.primaryAction({640.0F, 600.0F});
    require(
        application.snapshot().revision > initialRevision,
        "placing a primitive should create a world transaction");
    require(application.dirty(), "authored edits should mark the project dirty");

    application.session().handleKey("1");
    application.primaryAction({640.0F, 360.0F});
    const auto selection = application.session().status().selection;
    require(selection.has_value(), "select a scene object before hiding it");
    const std::uint64_t beforeHide = application.snapshot().revision;
    application.hideSelection();
    require(
        application.snapshot().revision > beforeHide,
        "hiding a selection should be undoable authored metadata");
    require(
        !application.session().status().selection
            && application.session().status().message == "Hidden " + *selection,
        "the hide confirmation should retain the name after deselecting");
    application.undo();
    require(
        application.snapshot().revision == beforeHide,
        "undo should restore the hidden-state transaction");

    const std::string longId = "selected-component-with-an-owned-long-identifier";
    lumen::SpatialEntity entity;
    entity.id = longId;
    entity.closedBounds = {{0.0, 0.0, 0.0}, {1.0, 1.0, 1.0}};
    static_cast<void>(application.store().apply({
        "long-id", "test", 0, {lumen::SetEntityEdit{longId, entity}},
    }));
    application.session().setSelection(longId);
    application.hideSelection();
    require(!application.session().status().selection
                && application.session().status().message == "Hidden " + longId
                && lumen::editorObjectHidden(*application.snapshot().world, longId),
            "hiding a selection must preserve its identifier after clearing selection");
    application.undo();
    require(!lumen::editorObjectHidden(*application.snapshot().world, longId),
            "hiding a long identifier remains undoable");
}

void testExplicitFixedPlaybackTime() {
    lumen::EditorApplication application;
    std::string personId;
    for (const auto& [id, entity] : application.snapshot().world->entities) {
        if (entity.kind == lumen::EntityKind::Person) {
            personId = id;
            break;
        }
    }
    require(!personId.empty(), "default home should contain a person");
    lumen::PersonPath path;
    path.keyframes = {
        {0, {0.0, 0.0, 0.0}, {0.0, 0.0, 1.0}},
        {1'000'000'000LL, {1.0, 0.0, 0.0}, {1.0, 0.0, 0.0}},
    };
    application.session().setPersonPath(personId, path);
    const std::uint64_t revision = application.snapshot().revision;
    const auto batch = application.renderFrame().vertexBatchVersion;
    application.session().playSimulation();
    application.fixedUpdate(1.0 / 120.0);
    require(application.renderFrame().vertexBatchVersion != batch,
            "animation must update the rendered person without a world edit");
    require(
        application.session().status().playbackTimeNs > 0,
        "the shell should advance playback from explicit elapsed time");
    require(
        application.snapshot().revision == revision,
        "timeline playback must not create world revisions");
}

void testPlaybackLightingIsIndependentOfDrawing() {
    const auto check = [](const lumen::PersonPath& path, int ticks,
                          lumen::LightState initial, lumen::LightState expected) {
        // Draw every tick, every 50 ms, or only on restoration.
        for (const int interval : {1, 6, 0}) {
            lumen::EditorApplication app;
            app.session().setPersonPath("detected-person", path);
            app.session().playSimulation();
            const auto& first = app.renderFrame();
            const auto firstVersion = first.version;
            require(first.lightZoneStates.at("living-light-zone") == initial,
                    "playback must start with the programmed gaze");
            for (int tick = 1; tick <= ticks; ++tick) {
                app.fixedUpdate(1.0 / 120.0);
                if (interval && tick % interval == 0) {
                    static_cast<void>(app.renderFrame());
                }
            }
            const auto& restored = app.renderFrame();
            require(restored.playbackTimeNs == ticks * 8'333'333LL
                        && restored.lightZoneStates.at("living-light-zone") == expected,
                    "skipping draws must preserve gaze history and delayed-off deadlines");
            if (interval == 0) {
                require(restored.version == firstVersion + 1,
                        "hidden playback must not build intermediate scene frames");
            }
            const auto pausedVersion = restored.version;
            app.session().pauseSimulation();
            app.fixedUpdate(1.0 / 120.0);
            require(app.renderFrame().version == pausedVersion,
                    "an idle paused tick must leave the rendered scene intact");
        }
    };
    const auto toward = lumen::normalized({1.0, 0.0, 0.15});
    const auto away = lumen::normalized({-1.0, 0.0, 0.15});
    check({{{0, {}, away}, {500'000'000, {}, toward}, {1'500'000'000, {}, toward},
            {2'000'000'000, {}, away}, {12'000'000'000LL, {}, away}}, false},
          360, lumen::LightState::Off, lumen::LightState::PendingOff);
    check({{{0, {}, toward}, {500'000'000, {}, away}, {12'000'000'000LL, {}, away}}, false},
          1200, lumen::LightState::On, lumen::LightState::Off);
}

void testReplayAfterPathEdits() {
    const auto toward = lumen::normalized({1.0, 0.0, 0.15});
    const auto away = lumen::normalized({-1.0, 0.0, 0.15});
    for (const bool loop : {false, true}) {
        lumen::EditorApplication app;
        lumen::PersonPath path{{{0, {}, toward}, {500'000'000, {}, away},
                                {12'000'000'000LL, {}, away}}, loop};
        app.session().setPersonPath("detected-person", path);
        const auto zone = [&] { return app.renderFrame().lightZoneStates.at("living-light-zone"); };
        require(zone() == lumen::LightState::On, "the starting gaze must be visible");
        app.session().playSimulation();
        for (int i = 0; i < 240; ++i) app.fixedUpdate(1.0 / 120.0);
        app.session().pauseSimulation();
        const auto time = app.session().status().playbackTimeNs;
        const auto stepped = zone();
        require(stepped == lumen::LightState::PendingOff, "the zone must retain its off deadline");
        app.store().apply({"note", "test", 0, {lumen::SetLabelEdit{"note", "held"}}});
        require(zone() == stepped, "a label must leave the current cooldown intact");
        app.session().seekSimulation(12'000'000'000LL);
        require(zone() == (loop ? lumen::LightState::On : lumen::LightState::Off),
                "only looping playback must return to the first gaze at the endpoint");
        app.session().seekSimulation(time);
        require(zone() == stepped, "a backward seek must reproduce fixed-step lighting");
        for (auto& key : path.keyframes) key.gazeDirection = away;
        app.session().setPersonPath("detected-person", path);
        require(zone() == lumen::LightState::Off, "a replacement path must discard previous sightings");
        app.undo();
        require(zone() == stepped, "undo must recover the original path and its deadline");

        auto invalid = *app.snapshot().world;
        auto& person = invalid.entities.at("detected-person");
        person.personPath->keyframes[1].atNs = 0;
        try {
            static_cast<void>(lumen::evaluatePersonPose(person, time));
            require(false, "standalone pose queries must still validate the path");
        } catch (const std::invalid_argument&) {}
        app.store().reset(std::move(invalid));
        try {
            static_cast<void>(app.renderFrame());
            require(false, "an invalid replacement must not reuse validated playback");
        } catch (const std::invalid_argument&) {}
    }
}

void testPathPlotMatchesPoseSampling() {
    lumen::SpatialEntity person;
    person.kind = lumen::EntityKind::Person;
    person.closedBounds = {{4.0, -2.0, 8.0}, {6.0, 1.0, 10.0}};
    person.personPath = lumen::PersonPath{{
        {0, {1.0, 2.0, -3.0}, {1.0, 0.0, 0.0}},
        {7, {9.0, -1.0, 5.0}, {-1.0, 0.0, 0.0}},
        {19, {-2.0, 4.0, 11.0}, {0.0, 0.0, 1.0}},
        {53, {13.0, 8.0, -7.0}, {0.0, 1.0, 0.0}},
    }, false};
    const auto check = [&](std::int64_t interval, std::size_t maximum) {
        const auto plot = lumen::buildEditorPathPlot(person, interval, maximum);
        auto unwrapped = person;
        unwrapped.personPath->loop = false;
        for (const auto& key : plot.keyframes) {
            require(key.position == lumen::evaluatePersonPose(unwrapped, key.atNs).position,
                "key positions must match playback before the end of the path wraps");
        }
        require(plot.densitySamples.size() <= maximum
                    && plot.densitySamples.front().atNs == 0
                    && plot.densitySamples.back().atNs
                        == person.personPath->keyframes.back().atNs,
                "density samples must remain bounded and include both endpoints");
        for (const auto& sample : plot.densitySamples) {
            const auto expected = lumen::evaluatePersonPose(person, sample.atNs);
            require(sample.position.x == expected.position.x
                        && sample.position.y == expected.position.y
                        && sample.position.z == expected.position.z,
                    "density positions must exactly match ordinary pose sampling");
        }
    };
    for (const double parameter : {0.0, 0.5, 1.0}) {
        person.parameter = parameter;
        person.openOffset = {3.0, 4.0, -7.0};
        person.openRotationDegrees = {10.0, 35.0, -20.0};
        for (const bool loop : {false, true}) {
            person.personPath->loop = loop;
            check(1, 100); // Includes exact keyframes and interpolated samples.
            check(2, 7); // Forces adaptive sample spacing.
            check(100, 2); // Only the start and loop/non-loop endpoint.
        }
    }
    person.personPath->keyframes.back().atNs =
        std::numeric_limits<std::int64_t>::max();
    for (const bool loop : {false, true}) {
        person.personPath->loop = loop;
        check(1, 512);
    }
    const auto rejects = [&](std::int64_t interval, std::size_t maximum) {
        bool rejected = false;
        try { static_cast<void>(lumen::buildEditorPathPlot(person, interval, maximum)); }
        catch (const std::invalid_argument&) { rejected = true; }
        require(rejected, "invalid paths and sampling parameters must still reject");
    };
    rejects(0, 512);
    rejects(1, 1);
    person.personPath->keyframes[1].atNs = 0;
    rejects(1, 512);
    person.personPath->keyframes[1].atNs = 7;
    person.personPath->keyframes[1].gazeDirection = {};
    rejects(1, 512); // Gaze remains validated even though the plot only uses position.
    person.personPath->keyframes[1].gazeDirection = {1.0, 0.0, 0.0};
    person.personPath->keyframes[1].positionOffset.x =
        std::numeric_limits<double>::quiet_NaN();
    rejects(1, 512);
}

void testPathAppendRejectsTimeOverflow() {
    lumen::SpatialWorld world;
    lumen::SpatialEntity person;
    person.id = "person";
    person.kind = lumen::EntityKind::Person;
    person.closedBounds = {{0.0, 0.0, 0.0}, {0.5, 1.8, 0.5}};
    lumen::PersonPath path;
    path.keyframes = {
        {0, {}, {0.0, 0.0, 1.0}},
        {std::numeric_limits<std::int64_t>::max(), {}, {0.0, 0.0, 1.0}},
    };
    person.personPath = path;
    const auto plot = lumen::buildEditorPathPlot(person);
    require(plot.densitySamples.size() <= 512
                && plot.densitySamples.back().atNs
                    == std::numeric_limits<std::int64_t>::max(),
            "maximum-duration path density must remain bounded and reach its endpoint");
    world.entities.emplace(person.id, person);
    lumen::EditorApplication application(world);
    application.resizeViewport(1280, 720);
    application.session().setSelection("person");
    application.session().handleKey("8");
    require(application.groundPoint({640.0F, 600.0F}).has_value(),
            "path regression requires a ground intersection");
    const auto before = application.snapshot().world;
    bool rejected = false;
    try {
        application.primaryAction({640.0F, 600.0F});
    } catch (const std::runtime_error& error) {
        rejected = std::string(error.what()).find("one-second step")
            != std::string::npos;
    }
    require(rejected && application.snapshot().world == before,
            "an unrepresentable path extension must fail without mutation");
}

void testHiddenObjectsRemainTranslucentReferences() {
    lumen::SpatialWorld world;
    lumen::SpatialEntity entity;
    entity.id = "reference";
    entity.kind = lumen::EntityKind::Furniture;
    entity.dynamic = false;
    entity.active = true;
    entity.closedBounds = {
        {-0.5, 0.0, -0.5},
        {0.5, 1.0, 0.5},
    };
    const lumen::EditorMesh mesh =
        lumen::boxMesh(entity.closedBounds);
    entity.controlVertices = mesh.vertices;
    entity.controlEdges = mesh.edges;
    entity.controlFaces = mesh.faces;
    world.entities.emplace(entity.id, entity);

    lumen::EditorApplication application(std::move(world));
    application.session().setObjectHidden("reference", true);
    const lumen::EditorSceneFrame& frame =
        application.renderFrame();
    require(
        !frame.triangles.empty(),
        "hidden objects should remain visible as reference geometry");
    for (const lumen::EditorSceneTriangle& triangle :
         frame.triangles) {
        for (const lumen::EditorSceneVertex& vertex :
             triangle.vertices) {
            require(
                vertex.color.a > 0 && vertex.color.a < 255,
                "hidden reference faces should be translucent");
        }
    }
}

void testComponentHighlightsAreDerivedFromSelectedVertices() {
    lumen::SpatialWorld world;
    lumen::SpatialEntity entity;
    entity.id = "quad";
    entity.kind = lumen::EntityKind::Furniture;
    entity.active = true;
    entity.closedBounds = {{0.0, 0.0, 0.0}, {1.0, 1.0, 0.01}};
    entity.controlVertices = {
        {0.0, 0.0, 0.0},
        {1.0, 0.0, 0.0},
        {1.0, 1.0, 0.0},
        {0.0, 1.0, 0.0},
    };
    entity.controlEdges = {
        {0, 1}, {1, 2}, {2, 3}, {3, 0},
    };
    entity.controlFaces = {{0, 1, 2, 3}};
    const lumen::EditorMesh mesh{entity.controlVertices, entity.controlEdges, entity.controlFaces};
    const auto none = lumen::deriveMeshSelection(mesh, {});
    require(none.edges.empty() && none.faces.empty(), "an unselected mesh has no highlighted components");
    world.entities.emplace(entity.id, entity);

    lumen::EditorApplication application(std::move(world));
    const lumen::EditorRgba selectedEdge{255, 174, 94, 255};
    const auto highlightedEdges =
        [&](const lumen::EditorSceneFrame& frame) {
            return std::count_if(
                frame.lines.begin(), frame.lines.end(),
                [&](const lumen::EditorSceneLine& line) {
                    return line.vertices[0].color == selectedEdge
                        && line.vertices[1].color == selectedEdge;
                });
        };

    const lumen::EditorSceneFrame& baseline =
        application.renderFrame();
    require(
        baseline.triangles.size() == 2,
        "the quad fixture should triangulate into two faces");
    const lumen::EditorRgba baselineFace =
        baseline.triangles.front().vertices.front().color;

    application.session().selectEntityElement(
        "quad", lumen::EditorSelectionMode::Vertex, 0, false);
    application.invalidateRenderFrame();
    require(
        application.session().status().selectedEdges.empty()
            && application.session().status().selectedFaces.empty(),
        "one selected vertex must not imply an edge or face");
    require(
        highlightedEdges(application.renderFrame()) == 0,
        "one selected vertex must not highlight an adjacent edge");

    application.session().selectEntityElement(
        "quad", lumen::EditorSelectionMode::Vertex, 1, true);
    application.invalidateRenderFrame();
    require(
        application.session().status().selectedEdges
                == std::vector<std::size_t>{0}
            && application.session().status().selectedFaces.empty(),
        "an edge is selected exactly when both endpoints are selected");
    const lumen::EditorSceneFrame& edgeFrame =
        application.renderFrame();
    require(
        highlightedEdges(edgeFrame) == 1,
        "only the edge between two selected vertices should highlight");
    require(
        edgeFrame.triangles.front().vertices.front().color
            == baselineFace,
        "a partial face boundary must retain its normal fill");

    application.session().selectEntityElement(
        "quad", lumen::EditorSelectionMode::Vertex, 2, true);
    application.session().selectEntityElement(
        "quad", lumen::EditorSelectionMode::Vertex, 3, true);
    application.invalidateRenderFrame();
    require(
        application.session().status().selectedEdges
                == std::vector<std::size_t>({0, 1, 2, 3})
            && application.session().status().selectedFaces
                == std::vector<std::size_t>{0},
        "a face is selected only when every boundary vertex is selected");
    const lumen::EditorSceneFrame& faceFrame =
        application.renderFrame();
    require(
        highlightedEdges(faceFrame) == 4,
        "all and only fully selected boundary edges should highlight");
    require(
        std::all_of(
            faceFrame.triangles.begin(), faceFrame.triangles.end(),
            [&](const lumen::EditorSceneTriangle& triangle) {
                return triangle.vertices.front().color != baselineFace;
            }),
        "a fully selected boundary should highlight the enclosed face");
}

void testLightZonesAndDensityPathsAreExplicitlyVisualized() {
    lumen::EditorApplication application;
    const std::string zoneId = "living-light-zone";
    const std::string personId = "detected-person";
    const lumen::EditorSceneFrame& litFrame =
        application.renderFrame();
    require(
        litFrame.lightZoneStates.at(zoneId)
            == lumen::LightState::On,
        "the viewport frame should expose the evaluated light state");
    require(
        std::any_of(
            litFrame.overlays.begin(), litFrame.overlays.end(),
            [&](const lumen::EditorOverlayCommand& command) {
                return command.kind == lumen::EditorOverlayKind::Text
                    && command.text.find("LIGHT ON") != std::string::npos
                    && command.text.find(zoneId) != std::string::npos;
            }),
        "an activated zone should carry an explicit LIGHT ON label");

    lumen::SpatialWorld unlitWorld = lumen::defaultEditorHome();
    unlitWorld.entities.at(personId).gazeDirection =
        {-1.0, 0.0, 0.0};
    lumen::EditorApplication unlitApplication(
        std::move(unlitWorld));
    const lumen::EditorSceneFrame& unlitFrame =
        unlitApplication.renderFrame();
    require(
        unlitFrame.lightZoneStates.at(zoneId)
                == lumen::LightState::Off
            && std::any_of(
                unlitFrame.overlays.begin(), unlitFrame.overlays.end(),
                [&](const lumen::EditorOverlayCommand& command) {
                    return command.text.find("LIGHT OFF")
                            != std::string::npos
                        && command.text.find(zoneId)
                            != std::string::npos;
                }),
        "an inactive zone should carry a distinct LIGHT OFF label");

    lumen::PersonPath path;
    path.keyframes = {
        {0, {}, {1.0, 0.0, 0.0}},
        {1'000'000'000LL, {3.0, 0.0, 0.0}, {1.0, 0.0, 0.0}},
        {3'000'000'000LL, {4.0, 0.0, 0.0}, {1.0, 0.0, 0.0}},
    };
    application.session().setPersonPath(personId, path);
    application.session().setSelection(personId);
    application.session().handleKey("8");
    application.invalidateRenderFrame();
    const lumen::EditorSceneFrame& pathFrame =
        application.renderFrame();
    require(
        std::any_of(
            pathFrame.overlays.begin(), pathFrame.overlays.end(),
            [](const lumen::EditorOverlayCommand& command) {
                return command.text.find("PATH DENSITY")
                    != std::string::npos;
            }),
        "the selected route should explain its speed-density encoding");
    require(
        std::count_if(
            pathFrame.overlays.begin(), pathFrame.overlays.end(),
            [](const lumen::EditorOverlayCommand& command) {
                return command.kind == lumen::EditorOverlayKind::Text
                    && !command.text.empty()
                    && command.text.front() == 'K';
            }) == 3,
        "every programmed position keyframe should have a viewport label");
    std::size_t nextKey{};
    for (const auto& label : pathFrame.overlays) {
        if (!label.pathKey) continue;
        require(label.anchorObject == personId && label.pathKey == nextKey,
                "clicking a waypoint needs its original route and keyframe index");
        ++nextKey;
    }
    require(nextKey == path.keyframes.size(), "the first waypoint must be clickable too");
}

void testUnicodeProjectRoundTrip() {
    lumen::EditorApplication application;
    const std::u8string projectName =
        u8"lumen-\u706f-\U0001f4a1.lumenworld";
    const std::filesystem::path projectPath =
        std::filesystem::temp_directory_path()
        / std::filesystem::path(projectName);
    std::filesystem::remove_all(projectPath);
    require(
        application.saveProjectAs(projectPath),
        "the Unicode-named project should save");
    const std::string utf8Name{
        reinterpret_cast<const char*>(projectName.data()),
        projectName.size(),
    };
    require(
        application.windowTitle().find(utf8Name) != std::string::npos,
        "the window title should preserve a UTF-8 project name");
    static_cast<void>(application.store().apply({
        "edit", "test", 0, {lumen::SetLabelEdit{"note", "updated"}},
    }));
    require(application.saveProject(), "the Unicode-named project should update");
    lumen::EditorApplication reopened;
    require(reopened.openProject(projectPath)
                && reopened.snapshot().world->labels.at("note") == "updated"
                && reopened.windowTitle().find(utf8Name) != std::string::npos,
            "the edited project should reopen with its original UTF-8 name");
    std::filesystem::remove_all(projectPath);
    require(!reopened.openProject(projectPath)
                && reopened.lastError().find(utf8Name) != std::string::npos,
            "a missing project error should preserve the UTF-8 name");
}

void testManagedTargetRejectsSecretsAndIncompleteRouting() {
    const lumen::EditorManagedTarget target =
        lumen::validateEditorManagedTarget(
            "home-123", "https://control.example.test/api/v2");
    require(
        target.homeId == "home-123"
            && target.endpoint
                == "https://control.example.test/api/v2",
        "managed editor routing should preserve a credential-free target");

    const auto rejects = [](const std::string& endpoint, const std::string& home = "home-123") {
        try {
            static_cast<void>(lumen::validateEditorManagedTarget(home, endpoint));
            return false;
        } catch (const std::invalid_argument&) {
            return true;
        }
    };
    require(
        rejects(target.endpoint, ".") && rejects(target.endpoint, "..") && rejects(target.endpoint, "..."),
        "a managed home must name a property within its own cache directory");
    require(
        rejects("https://user:secret@control.example.test")
            && rejects("https://control.example.test?token=secret")
            && rejects("http://control.example.test")
            && rejects("file:///tmp/runtime"),
        "argv endpoint validation must reject credentials and "
        "unencrypted remote or non-network schemes");
    require(
        lumen::validateEditorManagedTarget(
            "home-123", "http://127.0.0.1:8787")
                .endpoint
            == "http://127.0.0.1:8787",
        "loopback HTTP should remain available for local development");
}

void testLayoutStatusUsesTheAcknowledgedWorld() {
    lumen::EditorApplication app(lumen::SpatialWorld{});
    require(app.layoutStatus() == "Local rev 0", "a local project reports its edit history");
    app.attachManagedHome({"home", "https://example.test"}, 7);
    auto runtime = std::make_shared<lumen::EditorLiveRuntimeSnapshot>();
    runtime->homeId = "home";
    runtime->worldRevision = 7;
    require(app.ingestRuntimeSnapshot(runtime) == lumen::EditorRuntimeIngestResult::Applied,
        "a current property snapshot should load");
    app.setLocalWriterReachable(true);
    app.resizeViewport(240, 200);
    require(app.snapshot().revision == 0 && app.layoutStatus() == "World 7",
        "even a narrow managed layout must never use the local cursor for its world number");
    const auto sent = app.store().apply({"edit", "test", 0, {lumen::SetLabelEdit{"desk", "draft"}}});
    require(app.layoutStatus() == "Unsaved changes", "an edit must disclose the pending draft");
    app.undo();
    require(!app.dirty() && app.layoutStatus() == "World 7", "undo returns to the reviewed layout");
    app.redo();
    static_cast<void>(app.store().apply({"edit", "test", 0, {lumen::SetLabelEdit{"desk", "newer"}}}));
    app.acceptManagedSave("verified.lumenworld", sent, 8);
    require(app.layoutStatus() == "Unsaved changes", "a receipt must not acknowledge a later draft");
    app.undo();
    require(!app.dirty() && app.snapshot().revision == 1 && app.layoutStatus() == "World 8",
        "a clean layout follows its receipt even before telemetry catches up");
    app.requireManagedWorldReload();
    require(app.layoutStatus() == "Read only", "a conflict must take priority over the saved base");
}

void testReceiptAcknowledgesOnlyThePublishedSnapshot() {
    lumen::EditorApplication app(lumen::SpatialWorld{});
    app.attachManagedHome({"demo", "https://example.test"}, 8);
    const auto edit = [&](std::string value) {
        static_cast<void>(app.store().apply({
            "draft", "test", 0, {lumen::SetLabelEdit{"desk", std::move(value)}},
        }));
    };
    edit("sent");
    const auto sent = app.snapshot();
    edit("newer");
    const auto newer = app.snapshot();
    for (const auto wrong : {8U, 10U}) {
        bool rejected = false;
        try {
            app.acceptManagedSave("stale.lumenworld", sent, wrong);
        } catch (const std::invalid_argument&) {
            rejected = true;
        }
        require(rejected && app.dirty() && app.projectPath().empty() && app.snapshot().world == newer.world,
                "a mismatched receipt cannot acknowledge or replace a layout");
    }
    auto runtime = std::make_shared<lumen::EditorLiveRuntimeSnapshot>();
    runtime->homeId = "demo";
    runtime->worldRevision = 10;
    runtime->eventSequence = 22;
    require(app.ingestRuntimeSnapshot(runtime) == lumen::EditorRuntimeIngestResult::Applied,
            "newer writer state must be observed during publication");
    app.acceptManagedSave("sent.lumenworld", sent, 9);
    require(app.dirty() && app.snapshot().world == newer.world && app.managedWorldReloadRequired()
                && app.projectPath() == "sent.lumenworld",
            "a late acknowledgment must retain newer edits and a newer writer conflict");
    static_cast<void>(app.store().undo());
    require(!app.dirty() && app.snapshot().world == sent.world,
            "undoing a later change returns to the acknowledged layout");
    static_cast<void>(app.store().redo());
    require(app.dirty() && app.snapshot().world == newer.world,
            "redoing an unpublished change remains dirty");
}

void testExplicitPropertyLights() {
    lumen::EditorApplication app(lumen::SpatialWorld{});
    app.attachManagedHome({"home", "https://example.test"}, 7);
    app.setLocalWriterReachable(true);
    auto state = std::make_shared<lumen::EditorLiveRuntimeSnapshot>();
    state->homeId = "home";
    state->worldRevision = 7;
    state->configRevision = 9;
    state->eventSequence = 10;
    state->edgeReachable = true;
    state->source = lumen::EditorRuntimeSource::LocalEdge;
    const auto add = [&](const std::string& id, const std::string& entity) {
        auto& light = state->lights.emplace_back();
        light.id = id;
        light.entityId = entity;
        light.displayName = "Hall";
    };
    add("fixture-1", "light.hall");
    add("added-id", "light.hall_2");
    add("missing", "");
    add("other", "switch.hall");
    add("wrong", "light.invalid-name");
    add("repeated", "light.first");
    add("repeated", "light.second");
    add("one", "light.same");
    add("two", "light.same");
    const auto refresh = [&] {
        require(app.ingestRuntimeSnapshot(state) == lumen::EditorRuntimeIngestResult::Applied,
            "the authorized property catalog must apply");
    };
    refresh();
    auto& editor = app.session();
    lumen::LightFixture fixture;
    fixture.id = app.nextLightFixtureId();
    fixture.displayName = "Unassigned Light";
    require(fixture.id == "fixture-2" && !app.dirty() && app.snapshot().world->lightFixtures.empty(),
        "receiving a catalog must neither enroll nor implicitly link any fixture");
    editor.setLightFixture(fixture);
    const auto choices = app.propertyLightsFor(fixture.id);
    require(choices && choices->size() == 2 && choices->front().displayName == choices->back().displayName
            && choices->front().entityId == "light.hall" && choices->back().entityId == "light.hall_2",
        "same-name lights remain distinct and malformed or ambiguous rows cannot be bound");
    const auto reject = [&](const std::string& id, const lumen::EditorPropertyLight& choice) {
        const auto before = app.snapshot().world;
        try {
            app.bindPropertyLight(id, choice);
            throw std::runtime_error("an unavailable or mismatched binding unexpectedly succeeded");
        } catch (const std::invalid_argument&) {
            require(app.snapshot().world == before, "a failed binding must preserve model and history");
        }
    };
    auto mixed = choices->front();
    mixed.entityId = choices->back().entityId;
    reject(fixture.id, mixed);
    app.bindPropertyLight(fixture.id, choices->back());
    const auto bound = app.snapshot().world;
    const auto& record = bound->lightFixtures.at(fixture.id);
    require(record.entityBindingId == "light.hall_2" && record.displayName == "Hall"
            && !record.managed && record.zoneIds.empty() && bound->lightZones.empty()
            && app.liveRuntime()->lights.size() == 9,
        "a catalog choice must only bind the exact entity in the model");
    app.bindPropertyLight(fixture.id, choices->back());
    require(app.snapshot().world == bound, "choosing the existing binding must not add an edit");
    app.undo();
    require(app.snapshot().world->lightFixtures.at(fixture.id) == fixture, "undo must remove a model binding");
    app.redo();
    lumen::LightFixture another;
    another.id = app.nextLightFixtureId();
    editor.setLightFixture(another);
    reject(another.id, choices->back());
    lumen::Zone zone;
    zone.id = "hall";
    zone.bounds = {{0, 0, 0}, {1, 2, 1}};
    editor.setLightZone(zone);
    editor.setLightAssignment(zone.id, fixture.id, true);
    auto assigned = app.snapshot().world->lightFixtures.at(fixture.id);
    assigned.managed = true;
    assigned.displayName = "Custom";
    editor.setLightFixture(assigned);
    app.bindPropertyLight(fixture.id, choices->front());
    const auto changed = app.snapshot().world;
    const auto& rebound = changed->lightFixtures.at(fixture.id);
    require(!rebound.managed && rebound.displayName == "Custom" && rebound.zoneIds == assigned.zoneIds
            && changed->lightZones.at(zone.id).fixtureIds == std::vector<std::string>{fixture.id}
            && !changed->lightZones.at(zone.id).confirmed,
        "rebinding must preserve the reviewed mapping and custom label without enabling automation");
    app.undo();
    require(app.snapshot().world->lightFixtures.at(fixture.id) == assigned,
        "undo must restore the original assignment and Managed state together");
    editor.setLightAssignment(zone.id, fixture.id, false);
    require(!app.snapshot().world->lightFixtures.at(fixture.id).managed
            && app.snapshot().world->lightZones.at(zone.id).fixtureIds.empty(),
        "unassignment must still clear both sides and disable the final managed mapping");

    app.setLocalWriterReachable(false);
    require(!app.propertyLightsFor(fixture.id), "cached lights cannot be offered after losing the writer");
    reject(fixture.id, choices->front());
    app.setLocalWriterReachable(true);
    ++state->eventSequence;
    ++state->configRevision;
    refresh();
    reject(fixture.id, choices->front());
    state->lights.clear();
    ++state->eventSequence;
    ++state->configRevision;
    refresh();
    const auto empty = app.propertyLightsFor(fixture.id);
    require(empty && empty->empty(), "an empty catalog must not fall back to stale choices");
    app.attachManagedHome({"other", "https://example.test"}, 7);
    app.setLocalWriterReachable(true);
    state->homeId = "other";
    state->configRevision = 9;
    add("fixture-1", "light.hall");
    add("added-id", "light.hall_2");
    refresh();
    reject(fixture.id, choices->front());
    editor.removeLightFixture(fixture.id);
    reject(fixture.id, choices->front());

    // Imported records can use the catalog ID directly. Clearing an entity
    // alone does not retire that reference or free the row for another record.
    lumen::LightFixture imported;
    imported.id = "fixture-1";
    editor.setLightFixture(imported);
    editor.setLightAssignment(zone.id, imported.id, true);
    zone = app.snapshot().world->lightZones.at(zone.id);
    zone.confirmed = true;
    editor.setLightZone(zone);
    const auto byId = app.propertyLightsFor(imported.id);
    const auto free = app.propertyLightsFor(another.id);
    require(byId && byId->size() == 1 && byId->front().entityId == "light.hall"
            && free && free->size() == 1 && free->front().entityId == "light.hall_2",
        "an exact catalog ID reserves that row and cannot be redirected to another light");
    reject(imported.id, free->front());
    editor.removeLightFixture(imported.id);
    const auto retired = app.snapshot().world;
    require(!retired->lightFixtures.contains(imported.id) && !retired->lightZones.at(zone.id).confirmed
            && retired->lightZones.at(zone.id).fixtureIds.empty() && app.nextLightFixtureId() != imported.id,
        "retiring an ID-bound light clears every reference without reusing the selected ID");
    app.detachManagedHome();
    another.entityBindingId = "light.manual";
    editor.setLightFixture(another);
    require(!app.propertyLightsFor(another.id) && app.snapshot().world->lightFixtures.at(another.id) == another,
        "standalone records retain manual binding without a property catalog");
}

void testCameraReportBindings() {
    const auto check = [](std::string sourceId, std::vector<std::string> reports,
                          bool shared, lumen::EditorCameraHealth health,
                          std::string_view expected) {
        lumen::SpatialWorld world;
        auto& camera = world.cameraDefinitions["camera-logical"];
        camera.id = "camera-logical";
        camera.sourceBindingId = std::move(sourceId);
        camera.position = {0, 1.5, 0};
        camera.frustumBounds = {{-1, 0, -1}, {1, 2, 1}};
        if (shared) {
            auto other = camera;
            other.id = "other-camera";
            world.cameraDefinitions.emplace(other.id, other);
        }
        lumen::EditorApplication app(world);
        app.attachManagedHome({"home", "https://example.test"}, 1);
        app.setLocalWriterReachable(true);
        auto state = std::make_shared<lumen::EditorLiveRuntimeSnapshot>();
        state->homeId = "home";
        state->worldRevision = 1;
        state->source = lumen::EditorRuntimeSource::LocalEdge;
        state->edgeReachable = true;
        for (const auto& id : reports) {
            auto& report = state->cameras.emplace_back();
            report.id = id;
            report.displayName = "Front";
            report.health = health;
            report.calibrated = true;
        }
        require(app.ingestRuntimeSnapshot(state) == lumen::EditorRuntimeIngestResult::Applied,
            "camera reports must remain home scoped");
        const auto& overlays = app.renderFrame().overlays;
        const auto matches = [&](const auto& label) { return label.text.find(expected) != std::string::npos; };
        const auto found = std::find_if(overlays.begin(), overlays.end(), matches);
        require(found != overlays.end() && std::count_if(overlays.begin(), overlays.end(), matches) == (shared ? 2 : 1),
            "missing or duplicated camera label " + std::string(expected));
        require(!app.dirty() && app.snapshot().revision == 0 && app.liveRuntime()->cameras.size() == reports.size(),
            "resolving reports must not change the authored definitions or the catalog");
        return found->color;
    };
    const auto online = lumen::EditorCameraHealth::Online;
    const auto equal = check("camera-logical", {"camera-logical"}, false, online, "Front  |  ONLINE  |  CALIBRATED");
    const auto alias = check("cam", {"cam"}, false, online, "Front  |  ONLINE  |  CALIBRATED");
    const auto offline = check("cam", {"cam"}, false, lumen::EditorCameraHealth::Offline, "Front  |  OFFLINE");
    const auto missing = check("cam", {}, false, online, "camera-logical  |  NO REPORT");
    require(equal == alias && offline != alias && missing != offline && missing != alias,
        "unique aliases must share health colors and missing reports need a neutral state");
    check("cam", {"cam"}, true, online, "BINDING CONFLICT");
    check("cam", {"cam", "camera-logical"}, false, online, "BINDING CONFLICT");
    check("cam", {"cam", "cam"}, false, online, "BINDING CONFLICT");
    check("new-source", {"cam"}, false, online, "NO REPORT");
}

void testManagedZoneOverlayOrder() {
    lumen::SpatialWorld world;
    for (const auto* id : {"a", "b", "c", "d"}) {
        lumen::Zone zone;
        zone.id = id;
        zone.bounds = {{-1.0, 0.0, -1.0}, {1.0, 2.5, 1.0}};
        world.lightZones.emplace(zone.id, zone);
    }
    lumen::EditorApplication app(std::move(world));
    app.attachManagedHome({"demo", "https://example.test"}, 1);
    auto snapshot = std::make_shared<lumen::EditorLiveRuntimeSnapshot>();
    snapshot->homeId = "demo";
    snapshot->worldRevision = 1;
    snapshot->eventSequence = 7;
    snapshot->edgeReachable = true;
    snapshot->source = lumen::EditorRuntimeSource::LocalEdge;
    app.setLocalWriterReachable(true);
    const auto labels = [&]() {
        require(app.ingestRuntimeSnapshot(snapshot) == lumen::EditorRuntimeIngestResult::Applied,
                "zone sample should be accepted");
        std::vector<std::string> result;
        for (const auto& overlay : app.renderFrame().overlays) {
            if (overlay.text.starts_with("AUTHORED ZONE ")) result.push_back(overlay.text);
            constexpr std::string_view prefix = "ZONE ACTIVE  |  ";
            if (overlay.text.starts_with(prefix)) result.push_back(overlay.text.substr(0, prefix.size() + 1));
        }
        return result;
    };
    for (const auto* id : {"d", "remote", "b", "b"}) {
        snapshot->zones.push_back({id, lumen::LightState::On, true, {}});
    }
    require(labels() == std::vector<std::string>{
        "AUTHORED ZONE a", "AUTHORED ZONE c", "ZONE ACTIVE  |  d", "ZONE ACTIVE  |  b", "ZONE ACTIVE  |  b"},
        "missing zones precede live overlays in their original order and remote-only IDs are ignored");
    snapshot->zones.clear();
    ++snapshot->eventSequence;
    require(labels() == std::vector<std::string>{
        "AUTHORED ZONE a", "AUTHORED ZONE b", "AUTHORED ZONE c", "AUTHORED ZONE d"},
        "removing live zone data should restore every authored label");
}

void testAccountChangeRetiresManagedStateWithoutLosingDraft() {
    lumen::EditorApplication app;
    app.attachManagedHome({"home", "https://control.example.test"}, 4);
    auto state = std::make_shared<lumen::EditorLiveRuntimeSnapshot>();
    state->homeId = "home";
    state->worldRevision = 4;
    state->eventSequence = 5;
    state->source = lumen::EditorRuntimeSource::LocalEdge;
    state->edgeReachable = true;
    require(app.ingestRuntimeSnapshot(state) == lumen::EditorRuntimeIngestResult::Applied,
            "the current home should receive a live snapshot");
    app.setLocalWriterReachable(true);
    require(!app.readOnly() && app.renderFrame().liveRuntime, "the local writer must be available");
    app.setRuntimeConnectivity(false, false);
    require(app.liveRuntime() && app.liveRuntime()->eventSequence == 5,
            "a transport interruption must retain the last authorized reading");
    static_cast<void>(app.store().apply({"edit", "test", 0,
        {lumen::SetLabelEdit{"note", "unpublished"}}}));
    const auto draft = app.snapshot();
    app.rejectManagedAccess();
    require(app.managed() && app.readOnly() && app.dirty() && !app.liveRuntime()
                && !app.renderFrame().liveRuntime && !app.localSight() && app.snapshot().world == draft.world,
            "an account change must clear live data and keep the unsaved bound draft");
    app.setLocalWriterReachable(true);
    app.setRuntimeConnectivity(true, true);
    require(app.ingestRuntimeSnapshot(state) == lumen::EditorRuntimeIngestResult::IgnoredStale
                && app.readOnly() && !app.liveRuntime(),
            "a later connectivity signal or queued snapshot cannot restore the rejected session");
    app.acceptManagedSave("published.lumenworld", draft, 5);
    require(!app.dirty() && app.readOnly() && app.managedWorldReloadRequired(),
            "a confirmed in-flight save remains acknowledged without restoring access");
    app.attachManagedHome({"home", "https://control.example.test"}, 5);
    state->worldRevision = 5;
    require(app.ingestRuntimeSnapshot(state) == lumen::EditorRuntimeIngestResult::Applied,
            "an explicitly reopened session may receive its own readings");
}

void testLiveRuntimeIsImmutableAndDoesNotDirtyTheWorld() {
    lumen::SpatialWorld world = lumen::defaultEditorHome();
    lumen::Section section;
    section.id = "blind-hall";
    section.name = "Blind Hall";
    section.polygon = {
        {-1.0, 0.0, -1.0},
        {1.0, 0.0, -1.0},
        {1.0, 0.0, 1.0},
        {-1.0, 0.0, 1.0},
    };
    section.minY = 0.0;
    section.maxY = 2.5;
    section.coverage = lumen::SectionCoverage::Blind;
    section.confirmed = true;
    world.sections.emplace(section.id, section);

    lumen::CameraDefinition camera;
    camera.id = "front-camera";
    camera.position = {0.0, 2.2, -3.0};
    camera.frustumBounds = {
        {-2.0, 0.0, -2.0},
        {2.0, 2.5, 3.0},
    };
    world.cameraDefinitions.emplace(camera.id, camera);

    lumen::Zone zone;
    zone.id = "hall-zone";
    zone.bounds = {{-1.0, 0.0, -1.0}, {1.0, 2.5, 1.0}};
    zone.sectionId = section.id;
    world.lightZones.emplace(zone.id, zone);

    lumen::EditorApplication application(std::move(world));
    application.attachManagedHome({
        "home-123", "https://control.example.test",
    });
    require(
        application.readOnly(),
        "a managed home must start read-only until a runtime is reachable");

    const std::uint64_t authoredRevision =
        application.snapshot().revision;
    const std::size_t authoredEntityCount =
        application.snapshot().world->entities.size();
    auto initial =
        std::make_shared<lumen::EditorLiveRuntimeSnapshot>();
    initial->homeId = "home-123";
    initial->worldRevision = 7;
    initial->configRevision = 11;
    initial->eventSequence = 20;
    initial->lifecycle = "shadow";
    initial->edgeReachable = true;
    initial->cloudReachable = true;
    initial->leaseExpiresAtUnixMs = 90'000;
    initial->tracks.push_back({
        "track-1",
        {0.2, 0.0, 0.3},
        {1.0, 0.0, 0.0},
        lumen::Posture::Walking,
        0.94,
        {"front-camera"},
    });
    initial->cameras.push_back({
        "front-camera",
        "Front Camera",
        lumen::EditorCameraHealth::Online,
        true,
        0.42,
        false,
        std::nullopt,
        std::nullopt,
        std::nullopt,
        {}, {}, {},
    });
    initial->sections.push_back({
        "blind-hall",
        "Blind Hall",
        lumen::SectionKind::Indoor,
        std::nullopt,
        2,
        1,
        false,
        true,
        true,
    });
    initial->zones.push_back({
        "hall-zone",
        lumen::LightState::On,
        true,
        {lumen::ActivationReason::BlindOccupancy},
    });
    initial->lights.push_back({
        "hall-light",
        "Hall Light",
        true,
        lumen::ReportedLightState::Off,
        true,
        lumen::AutomationMode::Auto,
        lumen::ActivationReason::BlindOccupancy,
        "2026-07-19T12:00:00Z",
    });

    require(
        application.ingestRuntimeSnapshot(initial)
            == lumen::EditorRuntimeIngestResult::Applied,
        "the first complete live snapshot should be accepted");
    require(application.readOnly(),
        "cloud telemetry about a connected edge cannot establish local writer access");
    application.setLocalWriterReachable(true);
    require(
        !application.readOnly(),
        "a reachable edge should enable managed editing");
    application.setLocalWriterReachable(false);
    application.setRuntimeConnectivity(true, true);
    require(application.readOnly(),
        "cloud connectivity must not bypass a failed local writer probe");
    application.setLocalWriterReachable(true);
    application.setRuntimeConnectivity(false, true);
    require(!application.readOnly(),
        "local writer recovery must enable offline authoring without a newer cloud event");
    require(!application.renderFrame().liveRuntime,
        "a connected local writer cannot make a disconnected hosted report current");
    application.setRuntimeConnectivity(true, true);
    require(!application.renderFrame().liveRuntime && application.liveRuntime()->eventSequence == 20,
        "reconnecting a transport cannot restore cached overlays without an authorized reading");
    require(application.ingestRuntimeSnapshot(initial) == lumen::EditorRuntimeIngestResult::Applied,
        "a full hosted refresh at the same cursor can restore current evidence");
    initial->tracks.front().id = "mutated-by-caller";
    require(
        application.liveRuntime()->tracks.front().id == "track-1",
        "runtime ingestion must retain an immutable owned copy");
    require(
        application.snapshot().revision == authoredRevision
            && application.snapshot().world->entities.size()
                == authoredEntityCount
            && !application.dirty(),
        "live tracks and telemetry must not mutate or dirty authored state");

    const lumen::EditorSceneFrame& frame = application.renderFrame();
    require(
        frame.liveRuntime
            && frame.liveRuntime->eventSequence == 20
            && !frame.managedReadOnly,
        "render frames should expose the immutable live snapshot");
    require(
        frame.liveRuntime->lights.front().desiredOn
            && frame.liveRuntime->lights.front().reported
                == lumen::ReportedLightState::Off,
        "the editor must preserve desired and reported light state "
        "independently");
    require(
        std::any_of(
            frame.overlays.begin(), frame.overlays.end(),
            [](const lumen::EditorOverlayCommand& overlay) {
                return overlay.text.find("PEOPLE 2")
                           != std::string::npos
                    || overlay.text.find("TRACK track-1")
                           != std::string::npos
                    || overlay.text.find("blind_occupancy")
                           != std::string::npos;
            }),
        "live occupancy, tracks, and activation reasons should be "
        "viewport-visible");

    auto wrongHome =
        std::make_shared<lumen::EditorLiveRuntimeSnapshot>(*initial);
    wrongHome->homeId = "another-home";
    wrongHome->eventSequence = 21;
    require(
        application.ingestRuntimeSnapshot(wrongHome)
            == lumen::EditorRuntimeIngestResult::WrongHome
            && application.liveRuntime()->eventSequence == 20,
        "home-scoped runtime state must never cross home boundaries");

    auto gap =
        std::make_shared<lumen::EditorLiveRuntimeSnapshot>(
            *application.liveRuntime());
    gap->eventSequence = 22;
    require(
        application.ingestRuntimeEvent({
            "home-123", 22, gap,
        }) == lumen::EditorRuntimeIngestResult::NeedsResync,
        "an event sequence gap must force a full resync");
    require(
        application.runtimeResyncRequired()
            && application.readOnly() && !application.renderFrame().liveRuntime
            && application.liveRuntime()->eventSequence == 20,
        "a sequence gap must pause overlays and optimistic editing while retaining the last reading");
    auto stale = std::make_shared<lumen::EditorLiveRuntimeSnapshot>(*initial);
    stale->eventSequence = 19;
    require(
        application.ingestRuntimeSnapshot(stale) == lumen::EditorRuntimeIngestResult::IgnoredStale
            && application.liveRuntime()->eventSequence == 20
            && application.runtimeResyncRequired() && application.readOnly(),
        "a stale replacement must preserve the resume cursor and resync latch");
    require(
        application.ingestRuntimeSnapshot(gap)
            == lumen::EditorRuntimeIngestResult::Applied
            && !application.runtimeResyncRequired(),
        "a complete snapshot should clear the sequence-gap latch");

    auto local = std::make_shared<lumen::EditorLiveRuntimeSnapshot>(*gap);
    local->source = lumen::EditorRuntimeSource::LocalEdge;
    local->eventSequence = 3;
    require(application.ingestRuntimeSnapshot(local) == lumen::EditorRuntimeIngestResult::Applied
                && !application.readOnly(),
            "a reachable local writer may have a smaller counter than the cloud stream");
    require(application.ingestRuntimeSnapshot(stale) == lumen::EditorRuntimeIngestResult::IgnoredStale
                && application.liveRuntime()->source == lumen::EditorRuntimeSource::LocalEdge,
            "switching sources must retain the cloud resume cursor");
    auto lagging = std::make_shared<lumen::EditorLiveRuntimeSnapshot>(*gap);
    lagging->eventSequence = 23;
    --lagging->worldRevision;
    require(application.ingestRuntimeSnapshot(lagging) == lumen::EditorRuntimeIngestResult::IgnoredStale
                && !application.readOnly(),
            "a lagging cloud copy must not disable the current local writer");
    auto nextLocal = std::make_shared<lumen::EditorLiveRuntimeSnapshot>(*local);
    nextLocal->eventSequence = 4;
    require(application.ingestRuntimeEvent({"home-123", 4, nextLocal})
                == lumen::EditorRuntimeIngestResult::Applied,
            "local updates must continue from the edge cursor");
    require(application.ingestRuntimeSnapshot(gap) == lumen::EditorRuntimeIngestResult::Applied
                && application.liveRuntime()->source == lumen::EditorRuntimeSource::ControlPlane,
            "a complete current cloud view may resume after local operation");
    require(application.ingestRuntimeSnapshot(local) == lumen::EditorRuntimeIngestResult::IgnoredStale,
            "a prior local view must not overwrite the resumed cloud view");
    const std::filesystem::path cached =
        std::filesystem::temp_directory_path()
        / "managed-editor-cache-test.lumenworld";
    application.acceptManagedSave(cached, application.snapshot(), gap->worldRevision);
    require(
        !application.dirty()
            && application.projectPath() == cached,
        "a confirmed managed upload should acknowledge the current "
        "snapshot and cache path");
    application.requireManagedWorldReload();
    require(
        application.runtimeResyncRequired()
            && application.readOnly(),
        "an optimistic save conflict must latch managed editing read-only");
    require(
        application.ingestRuntimeSnapshot(gap)
            == lumen::EditorRuntimeIngestResult::Applied
            && application.readOnly(),
        "runtime metadata alone must not clear a stale authored-world "
        "save conflict");

    auto offline =
        std::make_shared<lumen::EditorLiveRuntimeSnapshot>(*gap);
    offline->eventSequence = 23;
    offline->edgeReachable = false;
    offline->cloudReachable = false;
    application.setLocalWriterReachable(false);
    require(
        application.ingestRuntimeEvent({
            "home-123", 23, offline,
        }) == lumen::EditorRuntimeIngestResult::Applied
            && application.readOnly(),
        "a managed home must become read-only when cloud and edge are "
        "both unreachable");
}

void testWindowVisibility() {
    lumen::SpatialWorld world;
    auto& pane = world.entities["pane"];
    pane.id = "pane";
    pane.kind = lumen::EntityKind::Window;
    pane.dynamic = false;
    pane.closedBounds = {{2.95, 0, 0}, {3.05, 2, 1}};
    pane.openOffset = {0, 0, 1.5};
    const auto preview = [&] {
        auto scene = lumen::visibilityWorldForSpatial(world);
        scene.bounds = {{-1, -1, -1}, {6, 3, 3}};
        scene.cameras.clear();
        scene.cameras.emplace("cam", lumen::Camera{"cam", {0, 2, 0}});
        auto& zone = scene.zones["zone"];
        zone.id = "zone";
        zone.bounds = {{4, 1.45, 0.45}, {5, 1.55, 0.55}};
        zone.onDelayMs = 0;
        lumen::SpatialEngine engine(std::move(scene));
        const lumen::Observation eye{"cam", "body", {2, 0, 0.5}, {}, 0.9,
            lumen::Posture::Standing, {lumen::SightPolicy::Reachable, {2, 1.5, 0.5}, 0.01}};
        const auto frame = engine.processFrame(0, {eye});
        if (pane.kind == lumen::EntityKind::Mirror) {
            require(frame.rejected.size() == 1 && frame.rejected.front().reason == "camera_ray_hits_mirror",
                "a mirror still rejects the camera observation");
        } else {
            require(frame.rejected.empty(), "glass cannot reject the camera observation");
        }
        return engine.sight("zone");
    };
    require(preview().state == lumen::SightState::Clear, "a window transmits sight");
    pane.parameter = 1;
    require(preview().state == lumen::SightState::Clear, "moving a pane does not block sight");
    pane.parameter = 0;
    pane.active = false;
    require(preview().state == lumen::SightState::Clear, "inactive glass has no effect");
    pane.active = true;
    auto& wall = world.entities["wall"];
    wall = pane;
    wall.id = "wall";
    wall.kind = lumen::EntityKind::Furniture;
    wall.closedBounds = {{3.15, 0, 0}, {3.25, 2, 1}};
    require(preview().blockerId == wall.id, "a pane cannot remove an adjacent solid blocker");
    wall.active = false;
    pane.closedBounds = {{0.95, 0, 0}, {1.05, 2, 1}};
    require(preview().state == lumen::SightState::Clear, "camera rays pass through glass");
    pane.kind = lumen::EntityKind::Mirror;
    require(preview().state != lumen::SightState::Clear, "a rejected observation cannot turn on a zone");
}

void testEditorVisibilityUsesTheAuthoredOutline() {
    for (const double slope : {0.0, 0.25}) {
        for (const bool closed : {false, true}) {
            lumen::SurfacePrimitive sheet;
            sheet.id = "wall";
            sheet.normal = lumen::normalized({-slope, 0, 1});
            sheet.vertices = {{0, 0, 0}, {3, 0, 0}};
            if (closed) {
                sheet.vertices.emplace_back(3, 3, 0);
            } else {
                sheet.vertices.insert(sheet.vertices.end(), {{3, 1, 0}, {1, 1, 0}, {1, 3, 0}});
            }
            sheet.vertices.emplace_back(0, 3, 0);
            for (auto& vertex : sheet.vertices) vertex.z = slope * vertex.x;
            lumen::SpatialWorld layout;
            layout.surfaces.emplace(sheet.id, sheet);
            auto preview = lumen::visibilityWorldForSpatial(layout);
            const auto& obstacle = preview.obstacles.at(sheet.id);
            require(obstacle.outline && obstacle.outline->vertices == sheet.vertices,
                    "the editor must retain the authored outline for broad-phase bounds");
            preview.bounds = {{-1, -1, -4}, {4, 4, 4}};
            preview.cameras.clear();
            preview.cameras.emplace("camera", lumen::Camera{"camera", {2, 2, -3}});
            lumen::Zone desk;
            desk.id = "desk";
            desk.bounds = {{1.9, 1.9, 2}, {2.1, 2.1, 2.2}};
            preview.zones.emplace(desk.id, desk);
            lumen::SpatialEngine simulation(std::move(preview));
            const lumen::Observation eye{"camera", "synthetic", {2, 0, -2}, {0, 0, 1}, 1.0,
                lumen::Posture::Standing, {lumen::SightPolicy::Reachable, {2, 2, -2}, 0.0}};
            static_cast<void>(simulation.processFrame(0, {eye}));
            require(simulation.visibleZones().contains("desk") == !closed,
                    "solid and notched walls must remain distinct, including an oblique partition");
        }
    }
}

void testEvidenceExpiresWithoutEvents() {
    lumen::EditorApplication app;
    app.attachManagedHome({"home", "https://example.test"}, 1);
    auto sample = std::make_shared<lumen::EditorLiveRuntimeSnapshot>();
    sample->homeId = "home";
    sample->worldRevision = 1;
    sample->edgeReachable = true;
    sample->eventSequence = 7;
    sample->leaseExpiresAtUnixMs = 90'000;
    sample->cloudReachable = true;
    auto& camera = sample->cameras.emplace_back();
    camera.id = "hall";
    camera.healthObservedAtUnixMs = 20'000;
    camera.cloudInferenceEnabled = true;
    camera.cloudInferenceActive = false;
    require(app.ingestRuntimeSnapshot(sample) == lumen::EditorRuntimeIngestResult::Applied
                && app.expireRuntimeObservations(79'999) == 80'000
                && app.liveRuntime()->cameras.front().cloudInferenceActive == false,
            "an explicit inactive report remains distinct from a missing one before the deadline");
    app.setRuntimeConnectivity(true, false);
    require(!app.runtimeCurrent() && !app.renderFrame().liveRuntime
                && app.ingestRuntimeSnapshot(sample) == lumen::EditorRuntimeIngestResult::Applied,
        "edge loss must pause hosted readings even while the coordinator stays online");
    const auto original = app.liveRuntime();
    require(app.expireRuntimeObservations(80'000) == 90'000
                && !app.liveRuntime()->cameras.front().cloudInferenceActive
                && app.liveRuntime()->cameras.front().cloudInferenceEnabled == true
                && original->cameras.front().cloudInferenceActive == false
                && app.liveRuntime()->eventSequence == 7 && app.liveRuntime()->edgeReachable,
            "health expiry clears only effective processing and cannot mutate a previous snapshot");
    require(app.renderFrame().liveRuntime && !app.expireRuntimeObservations(90'000)
                && !app.liveRuntime()->edgeReachable && !app.renderFrame().liveRuntime
                && app.liveRuntime()->cameras.front().id == "hall",
            "a quiet transport must pause overlays at lease expiry and keep the authorized reading");
    require(app.ingestRuntimeSnapshot(sample) == lumen::EditorRuntimeIngestResult::IgnoredStale
                && !app.renderFrame().liveRuntime,
            "repeating an expired lease at the same cursor cannot revive an overlay");
    sample->leaseExpiresAtUnixMs = 150'000;
    camera.healthObservedAtUnixMs = 90'000;
    camera.cloudInferenceActive = true;
    require(app.ingestRuntimeSnapshot(sample) == lumen::EditorRuntimeIngestResult::Applied
                && app.expireRuntimeObservations(90'001) == 150'000
                && app.liveRuntime()->cameras.front().cloudInferenceActive == true
                && app.liveRuntime()->eventSequence == 7 && app.renderFrame().liveRuntime,
            "a newer complete lease receipt may restore fresh evidence at the same event cursor");
    require(app.ingestRuntimeSnapshot(original) == lumen::EditorRuntimeIngestResult::IgnoredStale
                && !app.expireRuntimeObservations(150'000)
                && !app.liveRuntime()->cameras.front().cloudInferenceActive,
            "renewal cannot be replaced by a delayed receipt");
    ++sample->eventSequence;
    sample->source = lumen::EditorRuntimeSource::LocalEdge;
    sample->leaseExpiresAtUnixMs.reset();
    camera.healthObservedAtUnixMs = 150'000;
    app.setLocalWriterReachable(true);
    require(app.ingestRuntimeSnapshot(sample) == lumen::EditorRuntimeIngestResult::Applied
                && app.expireRuntimeObservations(150'000) == 210'000,
            "a directly authenticated local writer does not need a cloud lease timestamp");
    app.setRuntimeConnectivity(false, true);
    require(app.renderFrame().liveRuntime != nullptr,
        "a directly connected controller must remain current during a coordinator outage");
    app.setLocalWriterReachable(false);
    require(!app.renderFrame().liveRuntime && !app.expireRuntimeObservations(150'001) && !app.liveRuntime()->edgeReachable
                && !app.liveRuntime()->cameras.front().cloudInferenceActive && !app.dirty(),
            "losing the local writer must clear claims about current processing");
    app.setLocalWriterReachable(true);
    app.setRuntimeConnectivity(false, true);
    require(!app.renderFrame().liveRuntime
                && app.ingestRuntimeSnapshot(sample) == lumen::EditorRuntimeIngestResult::Applied
                && app.renderFrame().liveRuntime,
            "only a new direct reading can resume local overlays at the same event cursor");
}

void testLocalSightFollowsOnlyVerifiedGeometry() {
    lumen::SpatialWorld base;
    base.id = "mapped";
    lumen::Zone zone;
    zone.id = "desk";
    zone.bounds = {{-1, 0, -1}, {1, 2, 1}};
    base.lightZones.emplace(zone.id, zone);
    lumen::EditorApplication app(base);
    app.attachManagedHome({"home", "https://example.test"}, 3);
    auto writer = std::make_shared<lumen::EditorLiveRuntimeSnapshot>();
    writer->homeId = "home";
    writer->worldRevision = 3;
    writer->eventSequence = 9;
    writer->edgeReachable = true;
    writer->source = lumen::EditorRuntimeSource::LocalEdge;
    require(app.ingestRuntimeSnapshot(writer) == lumen::EditorRuntimeIngestResult::Applied,
            "a matching runtime should initialize local monitoring");
    lumen::EditorSightFrame sample{"home", 3, {{
        "desk", "blocked", "reachable", "screen", true,
        lumen::Vec3{2, 1.6, 0}, lumen::Vec3{0, 1, 0}, std::nullopt,
    }}};
    const auto baseline = app.renderFrame().lines.size();
    app.setLocalSight(sample);
    require(!app.localSight(), "a viewer without a reachable active writer cannot project rays");
    app.setLocalWriterReachable(true);
    app.setLocalSight(sample);
    const auto direct = app.renderFrame().lines.size();
    const auto directBatch = app.renderFrame().vertexBatchVersion;
    require(app.localSight() && !app.dirty() && direct > baseline && app.liveRuntime()->tracks.empty(),
            "one anonymous sight segment must draw without adding a person or modifying the project");
    sample.zones.front().state = "clear";
    app.setLocalSight(sample);
    app.resizeViewport(900, 680);
    require(app.renderFrame().lines.size() == direct
                && app.renderFrame().vertexBatchVersion != directBatch,
            "a same-size sight update during a resize must refresh the GPU line colors");
    sample.zones.front().reflection = lumen::Vec3{1, 1.4, 1};
    app.setLocalSight(sample);
    require(app.renderFrame().lines.size() > direct, "a reflected path must show the second segment");
    app.setLocalSight(std::nullopt);
    require(!app.localSight() && app.renderFrame().lines.size() == baseline,
            "expiry must immediately remove stale evidence from the cached frame");
    auto hosted = std::make_shared<lumen::EditorLiveRuntimeSnapshot>(*writer);
    hosted->source = lumen::EditorRuntimeSource::ControlPlane;
    hosted->cloudReachable = true;
    hosted->leaseExpiresAtUnixMs = 90'000;
    require(app.ingestRuntimeSnapshot(hosted) == lumen::EditorRuntimeIngestResult::Applied,
        "a matching hosted report should be accepted");
    app.setRuntimeConnectivity(false, true);
    app.setLocalSight(sample);
    require(!app.renderFrame().liveRuntime && app.renderFrame().lines.size() > direct,
        "fresh direct sight survives a paused hosted overlay");
    app.setLocalSight(std::nullopt);
    sample.homeId = "other";
    app.setLocalSight(sample);
    require(!app.localSight(), "another home's coordinates must never be accepted");
    sample.homeId = "home";
    sample.worldRevision = 2;
    app.setLocalSight(sample);
    require(!app.localSight(), "an earlier world must never be projected onto new geometry");
    sample.worldRevision = 3;
    sample.zones.front().zoneId = "missing";
    app.setLocalSight(sample);
    require(!app.localSight(), "unknown zones are not part of the verified project");
    sample.zones.clear();
    app.setLocalSight(sample);
    require(app.localSight() && app.localSight()->zones.empty(), "a fresh empty sample differs from a missing frame");
    app.setLocalWriterReachable(false);
    app.setLocalWriterReachable(true);
    require(!app.localSight(), "reconnection cannot revive a stale local observation");
    app.setLocalSight(sample);
    ++writer->eventSequence;
    ++writer->worldRevision;
    require(app.ingestRuntimeSnapshot(writer) == lumen::EditorRuntimeIngestResult::Applied
                && !app.localSight() && app.readOnly(), "a revision switch must clear even an empty sample");
}

void testManagedGeometryAndDraftRecovery() {
    lumen::SpatialWorld base;
    base.id = "home-world";
    base.labels["entry"] = "original";
    lumen::EditorApplication app(base);
    const lumen::Aabb volume{{-1, 0, -1}, {1, 2, 1}};
    app.session().handleKey("6");
    require(!app.placeManagedTool(volume), "local layouts retain simulation tools");
    app.attachManagedHome({"home-1", "https://example.test"}, 1);
    require(!app.placeManagedTool(volume) && !app.dirty(), "an unverified writer cannot create zones");
    auto writer = std::make_shared<lumen::EditorLiveRuntimeSnapshot>();
    writer->homeId = "home-1";
    writer->edgeReachable = true;
    writer->source = lumen::EditorRuntimeSource::LocalEdge;
    writer->worldRevision = 1;
    writer->eventSequence = 1;
    app.setLocalWriterReachable(true);
    require(app.ingestRuntimeSnapshot(writer) == lumen::EditorRuntimeIngestResult::Applied
                && app.renderFrame().liveRuntime, "the matching writer may supply overlays");
    require(app.placeManagedTool(volume) && !app.renderFrame().liveRuntime,
            "a managed zone drag should pause live overlays while the geometry is dirty");
    const auto zone = app.snapshot().world->lightZones.begin()->second;
    require(zone.bounds == volume && !zone.confirmed && zone.fixtureIds.empty()
                && app.snapshot().world->entities.empty() && app.snapshot().world->lightFixtures.empty(),
            "dragging a managed volume cannot create a simulation entity or physical light");
    app.undo();
    require(app.snapshot().world->lightZones.empty() && app.renderFrame().liveRuntime,
            "undo restores the eligible live overlay");
    app.redo();
    app.session().handleKey("5");
    app.session().setComponentPreset(lumen::ComponentPreset::Camera);
    require(app.placeManagedTool({{1, 2, 3}, {1.2, 2.2, 3.2}})
                && app.snapshot().world->cameraDefinitions.size() == 1
                && app.snapshot().world->cameraDefinitions.begin()->second.sourceBindingId.empty()
                && app.snapshot().world->entities.empty(), "placing a camera never binds a source");
    static_cast<void>(app.store().apply({
        "draft", "editor", 0, {lumen::SetLabelEdit{"entry", "edited"}},
    }));
    auto newWriter = std::make_shared<lumen::EditorLiveRuntimeSnapshot>(*writer);
    newWriter->worldRevision = 2;
    newWriter->eventSequence = 2;
    require(app.ingestRuntimeSnapshot(newWriter) == lumen::EditorRuntimeIngestResult::Applied
                && app.managedWorldReloadRequired() && app.readOnly() && !app.renderFrame().liveRuntime,
            "a newer runtime must not project onto draft or older geometry");
    const auto pending = app.snapshot().world;
    const auto path = std::filesystem::temp_directory_path() / "lumensight-editor-latest.lumenworld";
    require(app.saveDraft(path) && app.dirty() && app.readOnly(),
            "a local recovery copy must leave the managed draft open and unpublished");
    const std::weak_ptr<lumen::WorldSaveBuffer> draftBuffer = app.saveBuffer();
    const auto recovered = lumen::WorldProjectStore::load(path);
    require(recovered.lightZones.at(zone.id) == zone && recovered.cameraDefinitions == pending->cameraDefinitions
                && lumen::visibilityWorldForSpatial(recovered).zones.empty(),
            "a recovered managed zone must keep its own timers and never become a simulation entity");
    auto revised = base;
    auto moved = zone;
    moved.bounds.max.x += 0.25;
    revised.lightZones.emplace(moved.id, moved);
    lumen::WorldProjectStore::save(path, {2, std::make_shared<const lumen::SpatialWorld>(revised)});
    require(!app.reviewManagedWorld(path, newWriter, true) && app.lastError().find(zone.id) != std::string::npos
                && app.snapshot().world == pending, "same-ID geometry changes require explicit review");
    revised = base;
    revised.labels["entry"] = "writer changed the same label";
    lumen::WorldProjectStore::save(path, {2, std::make_shared<const lumen::SpatialWorld>(revised)});
    require(!app.reviewManagedWorld(path, newWriter, true) && app.lastError().find("entry") != std::string::npos
                && app.snapshot().world == pending && app.dirty() && app.readOnly(),
            "a conflict should identify the changed record and keep the draft intact");
    revised.labels.erase("entry");
    lumen::WorldProjectStore::save(path, {2, std::make_shared<const lumen::SpatialWorld>(revised)});
    require(!app.reviewManagedWorld(path, newWriter, true) && app.snapshot().world == pending,
            "concurrent delete and edit must require manual resolution");
    revised = base;
    revised.labels["elsewhere"] = "writer";
    lumen::WorldProjectStore::save(path, {2, std::make_shared<const lumen::SpatialWorld>(revised)});
    auto foreign = std::make_shared<lumen::EditorLiveRuntimeSnapshot>(*newWriter);
    foreign->homeId = "home-2";
    require(!app.reviewManagedWorld(path, foreign, false) && !app.reviewManagedWorld(path, writer, true)
                && app.snapshot().world == pending, "foreign and stale bases cannot replace the draft");
    require(!draftBuffer.expired(), "a rejected review must retain the pending draft");
    require(app.reviewManagedWorld(path, newWriter, true) && !app.readOnly() && app.dirty()
                && draftBuffer.expired()
                && app.snapshot().world->labels.at("entry") == "edited"
                && app.snapshot().world->labels.at("elsewhere") == "writer"
                && app.snapshot().world->lightZones.contains(zone.id)
                && app.snapshot().world->cameraDefinitions.size() == 1,
            "non-overlapping changes must survive rebase without automatically publishing");
    app.undo();
    require(!app.dirty() && app.snapshot().world->labels.at("entry") == "original"
                && app.snapshot().world->labels.at("elsewhere") == "writer"
                && app.snapshot().world->lightZones.empty() && app.renderFrame().liveRuntime,
            "undoing a rebase must return to the latest verified layout");
    app.redo();
    require(app.dirty() && app.reviewManagedWorld(path, newWriter, false) && !app.dirty()
                && app.snapshot().world->lightZones.empty(), "explicit reload can replace a backed-up draft");
    std::filesystem::remove_all(path);
}

void testManagedSchemaRecordsAreFirstClassEditorTransactions() {
    lumen::SpatialWorld empty;
    empty.id = "empty-managed-home";
    lumen::EditorApplication application(std::move(empty));
    lumen::EditorSession& editor = application.session();

    lumen::PropertyBoundary boundary;
    boundary.polygon = {
        {-6.0, 0.0, -5.0},
        {6.0, 0.0, -5.0},
        {6.0, 0.0, 5.0},
        {-6.0, 0.0, 5.0},
    };
    boundary.minY = 0.0;
    boundary.maxY = 4.0;
    boundary.offPropertyBufferM = 2.0;
    editor.setPropertyBoundary(boundary);

    lumen::Section section;
    section.id = "house";
    section.name = "House";
    section.polygon = {
        {-5.0, 0.0, -4.0},
        {5.0, 0.0, -4.0},
        {5.0, 0.0, 4.0},
        {-5.0, 0.0, 4.0},
    };
    section.minY = 0.0;
    section.maxY = 3.0;
    section.coverage = lumen::SectionCoverage::Blind;
    section.occupancyPolicy =
        lumen::OccupancyPolicy::InferFromPortals;
    editor.setSection(section);

    lumen::CameraDefinition camera;
    camera.id = "camera-front";
    camera.position = {0.0, 2.5, -4.5};
    camera.frustumBounds =
        {{-4.0, 0.0, -4.0}, {4.0, 3.0, 4.0}};
    camera.coveredSectionIds = {"house"};
    editor.setCameraDefinition(camera);

    lumen::Portal portal;
    portal.id = "front-exit";
    portal.fromSectionId = "house";
    portal.bounds =
        {{-0.6, 0.0, -4.1}, {0.6, 2.4, -3.9}};
    portal.expectedCameraIds = {"camera-front"};
    editor.setPortal(portal);

    lumen::LightFixture fixture;
    fixture.id = "light-entry";
    fixture.displayName = "Entry Light";
    fixture.entityBindingId = "ha-light-entry";
    editor.setLightFixture(fixture);

    lumen::Zone zone;
    zone.id = "zone-entry";
    zone.bounds =
        {{-2.0, 0.0, -4.0}, {2.0, 2.8, 0.0}};
    zone.sectionId = "house";
    editor.setLightZone(zone);
    editor.setLightAssignment(
        "zone-entry", "light-entry", true);

    fixture =
        application.snapshot().world->lightFixtures.at(
            "light-entry");
    fixture.managed = true;
    editor.setLightFixture(fixture);

    const lumen::WorldSnapshot authored =
        application.snapshot();
    require(
        authored.revision == 8
            && authored.world->propertyBoundary.has_value()
            && authored.world->sections.contains("house")
            && authored.world->portals.contains("front-exit")
            && authored.world->cameraDefinitions.contains(
                "camera-front")
            && authored.world->lightZones.at("zone-entry")
                .fixtureIds
                == std::vector<std::string>{"light-entry"}
            && authored.world->lightFixtures.at("light-entry")
                .zoneIds
                == std::vector<std::string>{"zone-entry"},
        "an empty v3 project should author every managed record "
        "as undoable world transactions");
    const lumen::EditorSceneFrame& authoredFrame =
        application.renderFrame();
    require(
        std::any_of(
            authoredFrame.overlays.begin(),
            authoredFrame.overlays.end(),
            [](const lumen::EditorOverlayCommand& overlay) {
                return overlay.text.find("AUTHORED CAMERA")
                           != std::string::npos
                    || overlay.text.find("PORTAL")
                           != std::string::npos;
            }),
        "authored managed records should be visible before live "
        "runtime state exists");

    section =
        authored.world->sections.at("house");
    section.name = "Main House";
    section.confirmed = true;
    editor.setSection(section);
    require(
        application.snapshot().world->sections.at("house").name
                == "Main House"
            && application.store().canUndo(),
        "managed records should be editable and undoable");
    application.undo();
    require(
        application.snapshot().world->sections.at("house").name
            == "House",
        "undo should restore a managed record edit");
    application.redo();

    editor.removeCameraDefinition("camera-front");
    require(
        !application.snapshot().world->cameraDefinitions.contains(
            "camera-front")
            && application.snapshot().world->portals.at(
                "front-exit").expectedCameraIds.empty()
            && !application.snapshot().world->portals.at(
                "front-exit").confirmed,
        "removing a camera should atomically clear portal coverage");
    editor.removeLightFixture("light-entry");
    require(
        application.snapshot().world->lightZones.at("zone-entry")
                .fixtureIds.empty()
            && !application.snapshot().world->lightZones.at(
                "zone-entry").confirmed,
        "removing a fixture should atomically clear zone mappings");
}

void testOpeningLegacyProjectImportsSeparateV3Copy() {
    const std::filesystem::path source =
        std::filesystem::temp_directory_path()
        / u8"lumen_editor_legacy_open-\u706f.lumenworld";
    const std::filesystem::path expectedCopy =
        std::filesystem::temp_directory_path()
        / u8"lumen_editor_legacy_open-\u706f-v3.lumenworld";
    const std::filesystem::path collisionCopy =
        std::filesystem::temp_directory_path()
        / u8"lumen_editor_legacy_open-\u706f-v3-2.lumenworld";
    std::error_code ignored;
    std::filesystem::remove_all(source, ignored);
    std::filesystem::remove_all(expectedCopy, ignored);
    std::filesystem::remove_all(collisionCopy, ignored);

    lumen::InMemoryWorldStore sourceStore(
        lumen::defaultEditorHome());
    lumen::WorldProjectStore::save(
        source, sourceStore.snapshot());
    const std::filesystem::path manifestPath =
        source / "manifest.json";
    std::ifstream input(manifestPath, std::ios::binary);
    std::ostringstream buffer;
    buffer << input.rdbuf();
    std::string legacyManifest = buffer.str();
    const std::size_t schema =
        legacyManifest.find("\"schema_version\": 3");
    require(
        schema != std::string::npos,
        "test source should start as schema v3");
    legacyManifest.replace(
        schema, std::string("\"schema_version\": 3").size(),
        "\"schema_version\": 2");
    {
        std::ofstream output(
            manifestPath,
            std::ios::binary | std::ios::trunc);
        output << legacyManifest;
    }

    lumen::EditorApplication application;
    require(
        application.openProject(source),
        "the editor should import a legacy project");
    require(
        application.projectPath() == expectedCopy
            && application.legacyImportSource()
            && *application.legacyImportSource() == source
            && lumen::WorldProjectStore::schemaVersion(
                expectedCopy) == 3,
        "legacy open should switch editing to a separate v3 sibling");
    std::ifstream preservedInput(
        manifestPath, std::ios::binary);
    std::ostringstream preserved;
    preserved << preservedInput.rdbuf();
    require(
        preserved.str() == legacyManifest
            && lumen::WorldProjectStore::schemaVersion(source) == 2,
        "legacy import must preserve the original source byte-for-byte");
    lumen::EditorApplication secondApplication;
    require(
        secondApplication.openProject(source)
            && secondApplication.projectPath() == collisionCopy
            && lumen::WorldProjectStore::schemaVersion(
                collisionCopy) == 3,
        "legacy import should allocate a numeric suffix without "
        "overwriting an existing v3 copy");

    std::filesystem::remove_all(source, ignored);
    std::filesystem::remove_all(expectedCopy, ignored);
    std::filesystem::remove_all(collisionCopy, ignored);
}

void testAnchorRelativeVoxelReuseAndStaticEntityBorrowParity() {
    lumen::SpatialWorld world;
    for (std::uint16_t i = 0; i < 6; ++i) {
        lumen::VoxelCell cell;
        cell.occupancy = 0.85F;
        cell.semantic = (i % 3 == 0) ? lumen::SemanticClass::Window
                                     : lumen::SemanticClass::Structure;
        world.voxels.emplace(
            lumen::VoxelKey{{static_cast<std::int32_t>(i % 2) - 1, 0, 1,
                             (i < 3) ? lumen::PrecisionLevel::Base : lumen::PrecisionLevel::Fine},
                            static_cast<std::uint16_t>(100 + i)},
            cell);
    }
    lumen::SpatialEntity table;
    table.id = "static-table";
    table.kind = lumen::EntityKind::Furniture;
    table.closedBounds = {{0.0, 0.0, 1.0}, {2.0, 0.8, 2.0}};
    const auto tableMesh = lumen::boxMesh(table.closedBounds);
    table.controlVertices = tableMesh.vertices;
    table.controlEdges = tableMesh.edges;
    table.controlFaces = tableMesh.faces;
    world.entities.emplace(table.id, table);

    lumen::SpatialEntity door;
    door.id = "opened-door";
    door.kind = lumen::EntityKind::Articulated;
    door.closedBounds = {{3.0, 0.0, 1.0}, {3.1, 2.1, 2.0}};
    door.openRotationDegrees = {0.0, 45.0, 0.0};
    door.parameter = 0.4;
    const auto doorMesh = lumen::boxMesh(door.closedBounds);
    door.controlVertices = doorMesh.vertices;
    door.controlEdges = doorMesh.edges;
    door.controlFaces = doorMesh.faces;
    world.entities.emplace(door.id, door);

    lumen::EditorApplication app(world);
    lumen::EditorApplication reference(std::move(world));
    lumen::detail::EditorBatchBuilder appBuilder;
    lumen::detail::EditorBatchBuilder refBuilder;
    const auto prepare = [&]() {
        return appBuilder.prepare(app.renderFrame(), {0, 0, 1280, 720});
    };
    const auto verifyMatchesExpanded = [&](const lumen::EditorRenderFrame& packed) {
        reference.session().setCamera(app.session().camera());
        const auto expanded = refBuilder.prepare(reference.renderFrame(), {0, 0, 1280, 720});
        const auto& vt = packed.voxelViewTransform;
        const auto transformCorner = [&](const lumen::EditorVoxelInstance& cell,
                                         unsigned corner, unsigned side) {
            const float ox = (corner & 1U) != 0 ? cell.size : 0.0F;
            const float oy = (corner & 2U) != 0 ? cell.size : 0.0F;
            const float oz = (corner & 4U) != 0 ? cell.size : 0.0F;
            const float rx = (cell.min[0] + ox) + vt[3];
            const float ry = (cell.min[1] + oy) + vt[7];
            const float rz = (cell.min[2] + oz) + vt[11];
            const float px = rx * vt[0] + ry * vt[1] + rz * vt[2];
            const float py = rx * vt[4] + ry * vt[5] + rz * vt[6];
            const float pz = rx * vt[8] + ry * vt[9] + rz * vt[10];
            const auto color = cell.colors[side];
            const auto channel = [color](unsigned shift) {
                return static_cast<float>((color >> shift) & 255U) * (1.0F / 255.0F);
            };
            return lumen::EditorRenderVertex{px, py, pz,
                channel(0), channel(8), channel(16), channel(24)};
        };
        std::vector<lumen::EditorRenderVertex> combined;
        auto combinedLines = packed.lines;
        auto outlineInsert = combinedLines.begin()
            + static_cast<std::ptrdiff_t>(packed.gridVertices);
        for (const auto& cell : *packed.voxelInstances) {
            for (const auto index : lumen::detail::voxelIndices) {
                const unsigned corner = index & 7U;
                const unsigned slot = index >> 3U;
                if (slot == 6) {
                    outlineInsert = combinedLines.insert(
                        outlineInsert, transformCorner(cell, corner, slot)) + 1;
                } else if (slot < 6 && (cell.colors[slot] >> 24U) == 255U) {
                    combined.push_back(transformCorner(cell, corner, slot));
                }
            }
        }
        combined.insert(combined.end(), packed.triangles.begin(), packed.triangles.end());
        require(combined.size() == expanded.triangles.size()
                    && combinedLines.size() == expanded.lines.size()
                    && packed.translucentTriangles == expanded.translucentTriangles,
                "instanced opaque, outline, and translucent counts must match expanded frame");
        for (std::size_t i = 0; i < combined.size(); ++i) {
            const auto& a = combined[i];
            const auto& b = expanded.triangles[i];
            const float tol = 1e-3F * std::max({1.0F, std::abs(b.x), std::abs(b.y), std::abs(b.z)});
            require(std::abs(a.x - b.x) <= tol && std::abs(a.y - b.y) <= tol
                        && std::abs(a.z - b.z) <= tol
                        && a.red == b.red && a.green == b.green
                        && a.blue == b.blue && a.alpha == b.alpha,
                    "anchor-relative transformed voxel and borrowed entity vertices must match expanded frame");
        }
    };

    app.setVoxelInstancing(true);
    auto cam = app.session().camera();
    cam.position = {1.0, 2.0, -4.0};
    cam.rotationEulerDegrees = {10.0, 15.0, 0.0};
    app.session().setCamera(cam);
    const auto initial = prepare();
    require(initial.voxelCount() == 6 && initial.voxelBatchVersion != 0,
            "instanced mode should build the initial anchor-relative voxel batch");
    verifyMatchesExpanded(initial);

    // Viewport resize with empty overlays must keep renderedWorld_ intact so the next
    // local camera move still reuses the GPU voxel batch.
    app.resizeViewport(900, 600);
    const auto resized = appBuilder.prepare(app.renderFrame(), {0, 0, 900, 600});
    require(resized.voxelInstances == initial.voxelInstances
                && resized.voxelBatchVersion == initial.voxelBatchVersion,
            "projection-only resize must reuse the GPU voxel batch");
    app.resizeViewport(1280, 720);

    // Local translation (< 256 m from anchor) + rotation must reuse the GPU voxel batch
    // without emitting duplicate translucent outlines.
    cam.position = {41.0, 7.0, -34.0};
    cam.rotationEulerDegrees = {-5.0, 140.0, 0.0};
    app.session().setCamera(cam);
    const auto localMove = prepare();
    require(localMove.voxelInstances == initial.voxelInstances
                && localMove.voxelBatchVersion == initial.voxelBatchVersion
                && localMove.voxelViewTransform != initial.voxelViewTransform,
            "camera movement within 256 m of voxelAnchor must reuse GPU voxel instances");
    verifyMatchesExpanded(localMove);

    // Large translation (> 256 m from anchor) must re-anchor to preserve float precision.
    cam.position = {320.0, 2.0, -4.0};
    cam.rotationEulerDegrees = {5.0, -85.0, 0.0};
    app.session().setCamera(cam);
    const auto farMove = prepare();
    require(farMove.voxelInstances != initial.voxelInstances
                && farMove.voxelBatchVersion != initial.voxelBatchVersion,
            "camera movement beyond 256 m must re-anchor the GPU voxel batch");
    verifyMatchesExpanded(farMove);
}

} // namespace

int main() {
    try {
        testVoxelFrameMatchesEditableBox();
        testCompactVoxelsPreserveTheExpandedBatch();
        testVoxelBatchFollowsPoseAndUndoBranches();
        testRenderFrameCachingAndCameraPrecision();
        testClippedGridFollowsProjection();
        testCameraClipChangesInvalidateFrame();
        testSelectionModeChangesInvalidateFrame();
        testConcaveEditedFacesPreserveArea();
        testConcaveRedrawsAndBranches();
        testPaintingRejectsClippedVoxels();
        testOffAxisPickingUsesCameraDepth();
        testVoxelPickingPreservesPrecision();
        testRepeatedPicksMatchTheFirst();
        testVoxelSelectionTracksTheExactAddress();
        testPickCacheFollowsWorldIdentity();
        testDraftSchedule();
        testSavingConflictsKeepBothLayouts();
        testSavedStateSurvivesUndoBranches();
        testConcurrentDraftAndForegroundSaves();
        testRenderingSurvivesUndoBranches();
        testGeometryOnlyLightingTransitions();
        testPreviewStartsAndStopsWithAnObserver();
        testDefaultCameraFramesTheHome();
        testFrameSelectionAndReturn();
        testFrameManagedLayout();
        testRejectedBoundsOnlyExtrusionsLeaveHistoryIntact();
        testSelectionFollowsHistoryAndObjectIdentity();
        testSharedExplorerIdCannotTargetTheWrongObject();
        testCutawayAffectsOnlyViewportGeometryAndPicking();
        testNewEmptyLayoutKeepsDemoOutOfRealProjects();
        testSampleWalkIsAnExplicitUndoableEdit();
        testWaypointAtPlayhead();
        testInsertingDuringAHalfTurn();
        testFrameArticulatedPath();
        testEditingAndHiddenStateUseWorldTransactions();
        testShowAllHiddenIsOneTransaction();
        testShowOnlySelectionPreservesLightingAndHistory();
        testDuplicateShapeAsOneEdit();
        testDuplicateSelectionGuards();
        testNestedCollectionControls();
        testExplicitFixedPlaybackTime();
        testPlaybackLightingIsIndependentOfDrawing();
        testReplayAfterPathEdits();
        testPathPlotMatchesPoseSampling();
        testPathAppendRejectsTimeOverflow();
        testHiddenObjectsRemainTranslucentReferences();
        testComponentHighlightsAreDerivedFromSelectedVertices();
        testLightZonesAndDensityPathsAreExplicitlyVisualized();
        testUnicodeProjectRoundTrip();
        testManagedTargetRejectsSecretsAndIncompleteRouting();
        testLayoutStatusUsesTheAcknowledgedWorld();
        testReceiptAcknowledgesOnlyThePublishedSnapshot();
        testExplicitPropertyLights();
        testCameraReportBindings();
        testManagedZoneOverlayOrder();
        testAccountChangeRetiresManagedStateWithoutLosingDraft();
        testLiveRuntimeIsImmutableAndDoesNotDirtyTheWorld();
        testWindowVisibility();
        testEditorVisibilityUsesTheAuthoredOutline();
        testEvidenceExpiresWithoutEvents();
        testLocalSightFollowsOnlyVerifiedGeometry();
        testManagedGeometryAndDraftRecovery();
        testManagedSchemaRecordsAreFirstClassEditorTransactions();
        testOpeningLegacyProjectImportsSeparateV3Copy();
        testAnchorRelativeVoxelReuseAndStaticEntityBorrowParity();
        std::cout << "editor app tests passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "editor app tests failed: " << error.what() << '\n';
        return 1;
    }
}
