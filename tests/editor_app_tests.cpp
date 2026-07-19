#include "lumen/editor_app.hpp"

#include <cmath>
#include <exception>
#include <iostream>
#include <stdexcept>
#include <string>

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

} // namespace

int main() {
    try {
        testRenderFrameCachingAndCameraPrecision();
        testEditingAndHiddenStateUseWorldTransactions();
        testExplicitFixedPlaybackTime();
        std::cout << "editor app tests passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "editor app tests failed: " << error.what() << '\n';
        return 1;
    }
}
