#include "lumen/editor_app.hpp"

#include <algorithm>
#include <cmath>
#include <exception>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <limits>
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
                require(frame.triangles.size() == 12 && frame.lines.size() == 97,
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
            }
        }
    }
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
    for (const auto mode : {lumen::EditorSelectionMode::Face,
             lumen::EditorSelectionMode::Edge, lumen::EditorSelectionMode::Vertex,
             lumen::EditorSelectionMode::Object}) {
        application.session().setSelectionMode(mode);
        const auto& frame = application.renderFrame();
        require(frame.version != version,
            "selection mode changes must refresh selected face shading without explicit invalidation");
        const auto color = frame.triangles.front().vertices.front().color;
        require((color == objectColor) == (mode == lumen::EditorSelectionMode::Object),
            "selected face shading must follow object versus element selection mode");
        version = frame.version;
        application.session().setSelectionMode(mode);
        require(application.renderFrame().version == version,
            "unchanged selection mode must reuse the frame");
    }
    require(application.snapshot().world == initialWorld && !application.dirty(),
        "selection mode changes must preserve authored world state");
}

void testCameraClipChangesInvalidateFrame() {
    lumen::EditorApplication application;
    const auto initialWorld = application.snapshot().world;
    const std::uint64_t originalVersion = application.renderFrame().version;
    lumen::EditorCamera camera = application.session().camera();
    camera.nearM *= 2.0;
    application.session().setCamera(camera);
    const auto nearVersion = application.renderFrame().version;
    require(nearVersion != originalVersion
                && application.renderFrame().camera.nearM == camera.nearM,
            "changing only the near plane must refresh the rendered camera");
    camera.farM *= 0.5;
    application.session().setCamera(camera);
    const auto farVersion = application.renderFrame().version;
    require(farVersion != nearVersion
                && application.renderFrame().camera.farM == camera.farM,
            "changing only the far plane must refresh the rendered camera");
    require(application.renderFrame().version == farVersion,
            "unchanged clipping must reuse the frame");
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
        && !recovered.managed() && !recovered.saveProject()
        && recovered.snapshot().world->labels.at("note") == "unpublished",
        "a recovered draft should reopen as an unsaved local copy");
    const auto copy = path.parent_path() / "lumen-editor-recovered.lumenworld";
    require(recovered.saveProjectAs(copy) && !recovered.dirty()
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
    if (selection) {
        const std::uint64_t beforeHide = application.snapshot().revision;
        application.hideSelection();
        require(
            application.snapshot().revision > beforeHide,
            "hiding a selection should be undoable authored metadata");
        application.undo();
        require(
            application.snapshot().revision == beforeHide,
            "undo should restore the hidden-state transaction");
    }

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
    application.session().playSimulation();
    application.fixedUpdate(1.0 / 120.0);
    require(
        application.session().status().playbackTimeNs > 0,
        "the shell should advance playback from explicit elapsed time");
    require(
        application.snapshot().revision == revision,
        "timeline playback must not create world revisions");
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
}

void testWindowTitleUsesUtf8ProjectName() {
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

    const auto rejects = [](const std::string& endpoint) {
        try {
            static_cast<void>(lumen::validateEditorManagedTarget(
                "home-123", endpoint));
            return false;
        } catch (const std::invalid_argument&) {
            return true;
        }
    };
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
            && application.readOnly(),
        "a sequence gap must make optimistic editing read-only");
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
    application.acceptManagedSave(cached);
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
    auto& camera = sample->cameras.emplace_back();
    camera.id = "hall";
    camera.healthObservedAtUnixMs = 20'000;
    camera.cloudInferenceEnabled = true;
    camera.cloudInferenceActive = false;
    require(app.ingestRuntimeSnapshot(sample) == lumen::EditorRuntimeIngestResult::Applied
                && app.expireRuntimeObservations(79'999) == 80'000
                && app.liveRuntime()->cameras.front().cloudInferenceActive == false,
            "an explicit inactive report remains distinct from a missing one before the deadline");
    const auto original = app.liveRuntime();
    require(app.expireRuntimeObservations(80'000) == 90'000
                && !app.liveRuntime()->cameras.front().cloudInferenceActive
                && app.liveRuntime()->cameras.front().cloudInferenceEnabled == true
                && original->cameras.front().cloudInferenceActive == false
                && app.liveRuntime()->eventSequence == 7 && app.liveRuntime()->edgeReachable,
            "health expiry clears only effective processing and cannot mutate a previous snapshot");
    require(!app.expireRuntimeObservations(90'000) && !app.liveRuntime()->edgeReachable,
            "a quiet transport cannot extend an expired lease");
    sample->leaseExpiresAtUnixMs = 150'000;
    camera.healthObservedAtUnixMs = 90'000;
    camera.cloudInferenceActive = true;
    require(app.ingestRuntimeSnapshot(sample) == lumen::EditorRuntimeIngestResult::Applied
                && app.expireRuntimeObservations(90'001) == 150'000
                && app.liveRuntime()->cameras.front().cloudInferenceActive == true
                && app.liveRuntime()->eventSequence == 7,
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
    app.setLocalWriterReachable(false);
    require(!app.expireRuntimeObservations(150'001) && !app.liveRuntime()->edgeReachable
                && !app.liveRuntime()->cameras.front().cloudInferenceActive && !app.dirty(),
            "losing the local writer must clear claims about current processing");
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
    require(app.localSight() && !app.dirty() && direct > baseline && app.liveRuntime()->tracks.empty(),
            "one anonymous sight segment must draw without adding a person or modifying the project");
    sample.zones.front().reflection = lumen::Vec3{1, 1.4, 1};
    app.setLocalSight(sample);
    require(app.renderFrame().lines.size() > direct, "a reflected path must show the second segment");
    app.setLocalSight(std::nullopt);
    require(!app.localSight() && app.renderFrame().lines.size() == baseline,
            "expiry must immediately remove stale evidence from the cached frame");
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
    require(app.reviewManagedWorld(path, newWriter, true) && !app.readOnly() && app.dirty()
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

} // namespace

int main() {
    try {
        testVoxelFrameMatchesEditableBox();
        testRenderFrameCachingAndCameraPrecision();
        testCameraClipChangesInvalidateFrame();
        testSelectionModeChangesInvalidateFrame();
        testConcaveEditedFacesPreserveArea();
        testPaintingRejectsClippedVoxels();
        testOffAxisPickingUsesCameraDepth();
        testVoxelPickingPreservesPrecision();
        testDraftSchedule();
        testSavedStateSurvivesUndoBranches();
        testRenderingSurvivesUndoBranches();
        testDefaultCameraFramesTheHome();
        testEditingAndHiddenStateUseWorldTransactions();
        testShowAllHiddenIsOneTransaction();
        testExplicitFixedPlaybackTime();
        testPathPlotMatchesPoseSampling();
        testPathAppendRejectsTimeOverflow();
        testHiddenObjectsRemainTranslucentReferences();
        testComponentHighlightsAreDerivedFromSelectedVertices();
        testLightZonesAndDensityPathsAreExplicitlyVisualized();
        testWindowTitleUsesUtf8ProjectName();
        testManagedTargetRejectsSecretsAndIncompleteRouting();
        testLiveRuntimeIsImmutableAndDoesNotDirtyTheWorld();
        testEditorVisibilityUsesTheAuthoredOutline();
        testEvidenceExpiresWithoutEvents();
        testLocalSightFollowsOnlyVerifiedGeometry();
        testManagedGeometryAndDraftRecovery();
        testManagedSchemaRecordsAreFirstClassEditorTransactions();
        testOpeningLegacyProjectImportsSeparateV3Copy();
        std::cout << "editor app tests passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "editor app tests failed: " << error.what() << '\n';
        return 1;
    }
}
