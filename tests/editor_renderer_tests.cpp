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
    std::string waitError = "stale";
    require(
        renderer->waitIdle(waitError) && waitError.empty(),
        "an unavailable renderer should have no outstanding GPU work");
    renderer->shutdown();
}

void testOffscreenTargetPlanning() {
    const auto normal =
        lumen::editor_renderer_detail::planEditorOffscreenTarget(
            1920, 1080, 100, 2, 3, 16384,
            8ULL * 1024ULL * 1024ULL * 1024ULL);
    require(
        normal.width == 1920 && normal.height == 1080
            && !normal.limited,
        "normal viewport targets should retain requested resolution");
    require(
        normal.estimatedAllocationBytes
            <= normal.allocationBudgetBytes,
        "normal viewport targets should fit their allocation budget");

    const auto extreme =
        lumen::editor_renderer_detail::planEditorOffscreenTarget(
            3840, 2160, 200, 8, 4, 16384,
            24ULL * 1024ULL * 1024ULL * 1024ULL);
    require(extreme.limited, "extreme targets should be memory bounded");
    require(
        extreme.width < 7680 && extreme.height < 4320,
        "bounding should reduce both dimensions without changing aspect");
    require(
        extreme.estimatedAllocationBytes
            <= extreme.allocationBudgetBytes,
        "bounded targets must not exceed the offscreen allocation budget");
    require(
        extreme.effectiveRenderScalePercent < 200,
        "bounded targets should report their effective render scale");

    const auto deviceLimited =
        lumen::editor_renderer_detail::planEditorOffscreenTarget(
            4000, 1000, 200, 1, 2, 4096, 0);
    require(
        deviceLimited.width <= 4096
            && deviceLimited.height <= 4096
            && deviceLimited.limited,
        "targets should respect the device image-dimension limit");
}

} // namespace

int main() {
    try {
        testRenderFrameValidation();
        testUnavailableRendererContract();
        testOffscreenTargetPlanning();
        std::cout << "editor renderer tests passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "editor renderer tests failed: " << error.what() << '\n';
        return 1;
    }
}
