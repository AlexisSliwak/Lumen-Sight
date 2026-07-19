#include "lumen/editor_app.hpp"

#include <cmath>
#include <exception>
#include <filesystem>
#include <iostream>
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
    std::filesystem::remove_all(projectPath);
}

} // namespace

int main() {
    try {
        testRenderFrameCachingAndCameraPrecision();
        testDefaultCameraFramesTheHome();
        testEditingAndHiddenStateUseWorldTransactions();
        testExplicitFixedPlaybackTime();
        testHiddenObjectsRemainTranslucentReferences();
        testWindowTitleUsesUtf8ProjectName();
        std::cout << "editor app tests passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "editor app tests failed: " << error.what() << '\n';
        return 1;
    }
}
