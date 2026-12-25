#include "lumen/editor_app.hpp"

#include <algorithm>
#include <cmath>
#include <exception>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <set>
#include <sstream>
#include <stdexcept>
#include <string>
#include <utility>

namespace {

void require(bool condition, const std::string& message) {
    if (!condition) throw std::runtime_error(message);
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
        && recovered.isRecoveredDraft() && recovered.windowTitle().find("Recovered draft") != std::string::npos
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
    });
    initial->sections.push_back({
        "blind-hall",
        "Blind Hall",
        lumen::SectionKind::Indoor,
        lumen::SectionCoverage::Blind,
        2,
        1,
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
    require(
        !application.readOnly(),
        "a reachable edge should enable managed editing");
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
    require(
        application.ingestRuntimeSnapshot(gap)
            == lumen::EditorRuntimeIngestResult::Applied
            && !application.runtimeResyncRequired(),
        "a complete snapshot should clear the sequence-gap latch");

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
    require(
        application.ingestRuntimeEvent({
            "home-123", 23, offline,
        }) == lumen::EditorRuntimeIngestResult::Applied
            && application.readOnly(),
        "a managed home must become read-only when cloud and edge are "
        "both unreachable");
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
    const auto root = std::filesystem::temp_directory_path();
    const auto source = root / u8"lumen_editor_legacy_open-\u706f.lumenworld";
    const auto expectedCopy = root / u8"lumen_editor_legacy_open-\u706f-v3.lumenworld";
    const auto collisionCopy = root / u8"lumen_editor_legacy_open-\u706f-v3-2.lumenworld";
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
        testRenderFrameCachingAndCameraPrecision();
        testDefaultCameraFramesTheHome();
        testCutawayAffectsOnlyViewportGeometryAndPicking();
        testDraftSchedule();
        testSavedStateSurvivesUndoBranches();
        testSampleWalkIsAnExplicitUndoableEdit();
        testEditingAndHiddenStateUseWorldTransactions();
        testExplicitFixedPlaybackTime();
        testHiddenObjectsRemainTranslucentReferences();
        testComponentHighlightsAreDerivedFromSelectedVertices();
        testLightZonesAndDensityPathsAreExplicitlyVisualized();
        testUnicodeProjectRoundTrip();
        testManagedTargetRejectsSecretsAndIncompleteRouting();
        testLiveRuntimeIsImmutableAndDoesNotDirtyTheWorld();
        testManagedSchemaRecordsAreFirstClassEditorTransactions();
        testOpeningLegacyProjectImportsSeparateV3Copy();
        std::cout << "editor app tests passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "editor app tests failed: " << error.what() << '\n';
        return 1;
    }
}
