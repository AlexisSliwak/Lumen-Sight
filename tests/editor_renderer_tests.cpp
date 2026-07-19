#include "lumen/editor_renderer.hpp"

#include <exception>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <string>

namespace {

void require(bool condition, const std::string& message) {
    if (!condition) throw std::runtime_error(message);
}

void testRenderFrameValidation() {
    lumen::EditorRenderFrame frame;
    require(!frame.valid(), "an empty viewport should not be renderable");
    frame.viewport = {0, 0, 1280, 720};
    require(frame.valid(), "a finite empty batch should be renderable");

    frame.horizontalTangent = 0.0F;
    require(!frame.valid(), "a zero projection tangent should be rejected");
    frame.horizontalTangent = 1.0F;
    frame.nearM = 1.0F;
    frame.farM = 1.0F;
    require(!frame.valid(), "an empty camera depth range should be rejected");

    frame.nearM = 0.05F;
    frame.farM = 500.0F;
    frame.triangles.resize(3);
    frame.lines.resize(2);
    require(frame.valid(), "a normal two-batch frame should validate");
    require(frame.vertexCount() == 5, "vertex count should combine both batches");
}

void testUnavailableRendererContract() {
    lumen::GraphicsPreferences preferences;
    preferences.backend = lumen::GraphicsBackend::Vulkan;
    lumen::EditorRendererCreateInfo createInfo;
    std::string error;
    std::unique_ptr<lumen::IEditorRenderer> renderer =
        lumen::createEditorRenderer(createInfo, preferences, &error);
    require(renderer != nullptr, "renderer creation should always return a contract");
    require(!error.empty(), "an absent SDL window should explain the fallback");
    require(
        renderer->status().effective.backend
            == lumen::GraphicsBackend::Portable,
        "an unavailable Vulkan device should recommend portable rendering");

    lumen::EditorRenderFrame frame;
    frame.viewport = {0, 0, 64, 64};
    const lumen::EditorFrameReport report = renderer->render(frame);
    require(
        report.outcome == lumen::EditorFrameOutcome::BackendUnavailable
            && report.fallbackRecommended,
        "the unavailable renderer should not pretend to present");

    std::string stagedError;
    require(
        !renderer->stageConfiguration(preferences, stagedError)
            && !stagedError.empty(),
        "unavailable renderers should reject staged GPU changes");
    renderer->shutdown();
}

} // namespace

int main() {
    try {
        testRenderFrameValidation();
        testUnavailableRendererContract();
        std::cout << "editor renderer tests passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "editor renderer tests failed: " << error.what() << '\n';
        return 1;
    }
}
