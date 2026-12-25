#include "lumen/editor_renderer.hpp"

#include <array>
#include <exception>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <string>

namespace {

void require(bool condition, const std::string& message) {
    if (!condition) throw std::runtime_error(message);
}

[[nodiscard]] lumen::EditorRenderVertex validVertex(
    float x,
    float y,
    float z) {
    return {x, y, z, 0.25F, 0.5F, 0.75F, 1.0F};
}

[[nodiscard]] lumen::EditorRenderFrame validRenderFrame() {
    lumen::EditorRenderFrame frame;
    frame.viewport = {-16, 24, 1280, 720};
    frame.horizontalTangent = 0.7F;
    frame.verticalTangent = 0.4F;
    frame.nearM = 0.05F;
    frame.farM = 500.0F;
    frame.clearRed = 0.1F;
    frame.clearGreen = 0.2F;
    frame.clearBlue = 0.3F;
    frame.clearAlpha = 1.0F;
    frame.triangles = {
        validVertex(-1.0F, -1.0F, 2.0F),
        validVertex(1.0F, -1.0F, 2.0F),
        validVertex(0.0F, 1.0F, 2.0F),
    };
    frame.lines = {
        validVertex(-1.0F, 0.0F, 3.0F),
        validVertex(1.0F, 0.0F, 3.0F),
    };
    return frame;
}

void testLineClippingForViewportGrid() {
    auto frame = validRenderFrame();
    frame.lines.clear();
    frame.nearM = 1.0F;
    frame.farM = 10.0F;
    frame.horizontalTangent = 1.0F;
    frame.verticalTangent = 0.5F;
    frame.appendClippedLine(validVertex(0, 0, -5), validVertex(0, 0, -1));
    frame.appendClippedLine(validVertex(0, 2, 2), validVertex(2, 2, 2));
    require(frame.lines.empty(), "lines entirely outside the frustum are culled");
    auto first = validVertex(-30, 0, 3);
    auto last = validVertex(30, 0, 3);
    first.red = 0;
    last.red = 1;
    frame.appendClippedLine(first, last);
    require(frame.lines.size() == 2
                && frame.lines[0].x == -3 && frame.lines[1].x == 3
                && frame.lines[0].red == 0.45F && frame.lines[1].red == 0.55F,
            "a grid line crossing both sides must keep its color gradient");
    frame.appendClippedLine(validVertex(0, 0, 15), validVertex(0, 0, -5));
    require(frame.lines.size() == 4 && frame.lines[2].z == 10
                && frame.lines[3].z == 1 && frame.valid(),
            "clip crossings behind the camera and beyond the far plane");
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
    frame.translucentTriangles.resize(3);
    frame.lines.resize(2);
    require(frame.valid(), "a normal three-batch frame should validate");
    require(
        frame.vertexCount() == 8,
        "vertex count should combine opaque, translucent, and line batches");

    frame.translucentTriangles.push_back({});
    require(
        !frame.valid(),
        "an incomplete translucent triangle should be rejected");
    frame.translucentTriangles.pop_back();
    frame.translucentTriangles.back().alpha =
        std::numeric_limits<float>::quiet_NaN();
    require(
        !frame.valid(),
        "non-finite translucent geometry should be rejected");
    frame.translucentTriangles.back().alpha = 0.5F;
    require(
        frame.valid(),
        "a normalized translucent alpha should validate");
}

void testRenderFrameRejectsInvalidViewportAndProjection() {
    const lumen::EditorRenderFrame baseline = validRenderFrame();
    require(baseline.valid(), "the validation fixture should be valid");

    for (const lumen::EditorViewport viewport : std::array{
             lumen::EditorViewport{0, 0, 0, 720},
             lumen::EditorViewport{0, 0, -1, 720},
             lumen::EditorViewport{0, 0, 1280, 0},
             lumen::EditorViewport{0, 0, 1280, -1},
         }) {
        lumen::EditorRenderFrame changed = baseline;
        changed.viewport = viewport;
        require(!changed.valid(), "empty viewport extents must be rejected");
    }

    constexpr std::array<float lumen::EditorRenderFrame::*, 4>
        finitePositiveFields{
            &lumen::EditorRenderFrame::horizontalTangent,
            &lumen::EditorRenderFrame::verticalTangent,
            &lumen::EditorRenderFrame::nearM,
            &lumen::EditorRenderFrame::farM,
        };
    for (float lumen::EditorRenderFrame::* field : finitePositiveFields) {
        for (float invalid : {
                 -1.0F,
                 0.0F,
                 std::numeric_limits<float>::infinity(),
                 std::numeric_limits<float>::quiet_NaN(),
             }) {
            lumen::EditorRenderFrame changed = baseline;
            changed.*field = invalid;
            require(
                !changed.valid(),
                "projection and depth values must be finite and positive");
        }
    }

    lumen::EditorRenderFrame emptyDepth = baseline;
    emptyDepth.farM = emptyDepth.nearM;
    require(
        !emptyDepth.valid(),
        "the far plane must be strictly beyond the near plane");
}

void testRenderFrameRejectsInvalidClearColors() {
    const lumen::EditorRenderFrame baseline = validRenderFrame();
    constexpr std::array<float lumen::EditorRenderFrame::*, 4> fields{
        &lumen::EditorRenderFrame::clearRed,
        &lumen::EditorRenderFrame::clearGreen,
        &lumen::EditorRenderFrame::clearBlue,
        &lumen::EditorRenderFrame::clearAlpha,
    };
    for (float lumen::EditorRenderFrame::* field : fields) {
        for (float invalid : {
                 -0.001F,
                 1.001F,
                 std::numeric_limits<float>::infinity(),
                 std::numeric_limits<float>::quiet_NaN(),
             }) {
            lumen::EditorRenderFrame changed = baseline;
            changed.*field = invalid;
            require(
                !changed.valid(),
                "clear colors must be finite normalized values");
        }
    }

    lumen::EditorRenderFrame endpoints = baseline;
    endpoints.clearRed = 0.0F;
    endpoints.clearGreen = 1.0F;
    endpoints.clearBlue = 0.0F;
    endpoints.clearAlpha = 1.0F;
    require(endpoints.valid(), "normalized clear-color endpoints should validate");
}

void testRenderFrameRejectsIncompleteTopology() {
    const lumen::EditorRenderFrame baseline = validRenderFrame();
    for (std::size_t triangleCount : {1U, 2U, 4U, 5U}) {
        lumen::EditorRenderFrame changed = baseline;
        changed.triangles.resize(
            triangleCount, validVertex(0.0F, 0.0F, 1.0F));
        require(
            !changed.valid(),
            "triangle batches must contain complete three-vertex primitives");
    }
    for (std::size_t lineCount : {1U, 3U, 5U}) {
        lumen::EditorRenderFrame changed = baseline;
        changed.lines.resize(
            lineCount, validVertex(0.0F, 0.0F, 1.0F));
        require(
            !changed.valid(),
            "line batches must contain complete two-vertex primitives");
    }
}

void testRenderFrameRejectsInvalidVertices() {
    const lumen::EditorRenderFrame baseline = validRenderFrame();
    constexpr std::array<float lumen::EditorRenderVertex::*, 7> fields{
        &lumen::EditorRenderVertex::x,
        &lumen::EditorRenderVertex::y,
        &lumen::EditorRenderVertex::z,
        &lumen::EditorRenderVertex::red,
        &lumen::EditorRenderVertex::green,
        &lumen::EditorRenderVertex::blue,
        &lumen::EditorRenderVertex::alpha,
    };
    for (float lumen::EditorRenderVertex::* field : fields) {
        for (bool triangleBatch : {true, false}) {
            lumen::EditorRenderFrame changed = baseline;
            lumen::EditorRenderVertex& vertex = triangleBatch
                ? changed.triangles.back() : changed.lines.back();
            vertex.*field = std::numeric_limits<float>::quiet_NaN();
            require(
                !changed.valid(),
                "every vertex component must be finite in every batch");
        }
    }

    constexpr std::array<float lumen::EditorRenderVertex::*, 4> colorFields{
        &lumen::EditorRenderVertex::red,
        &lumen::EditorRenderVertex::green,
        &lumen::EditorRenderVertex::blue,
        &lumen::EditorRenderVertex::alpha,
    };
    for (float lumen::EditorRenderVertex::* field : colorFields) {
        for (float invalid : {-0.001F, 1.001F}) {
            lumen::EditorRenderFrame changed = baseline;
            changed.triangles.front().*field = invalid;
            require(
                !changed.valid(),
                "vertex colors must stay in the normalized range");
        }
    }

    lumen::EditorRenderFrame endpoints = baseline;
    endpoints.triangles.front().red = 0.0F;
    endpoints.triangles.front().green = 1.0F;
    endpoints.lines.front().blue = 0.0F;
    endpoints.lines.front().alpha = 1.0F;
    require(endpoints.valid(), "normalized vertex-color endpoints should validate");
}

void testLargeValidRenderFrameValidation() {
    lumen::EditorRenderFrame frame = validRenderFrame();
    const lumen::EditorRenderVertex vertex =
        validVertex(1.0F, 2.0F, 3.0F);
    frame.triangles.assign(30'000, vertex);
    frame.lines.assign(20'000, vertex);
    require(
        frame.valid(),
        "large complete finite batches should remain valid");

    frame.lines.back().alpha =
        std::numeric_limits<float>::infinity();
    require(
        !frame.valid(),
        "validation must inspect the full large batch");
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
        testLineClippingForViewportGrid();
        testRenderFrameRejectsInvalidViewportAndProjection();
        testRenderFrameRejectsInvalidClearColors();
        testRenderFrameRejectsIncompleteTopology();
        testRenderFrameRejectsInvalidVertices();
        testLargeValidRenderFrameValidation();
        testUnavailableRendererContract();
        testOffscreenTargetPlanning();
        std::cout << "editor renderer tests passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "editor renderer tests failed: " << error.what() << '\n';
        return 1;
    }
}
