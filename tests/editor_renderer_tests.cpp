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

void testVoxelInstanceValidationAndAccounting() {
    auto frame = validRenderFrame();
    const auto count = frame.vertexCount();
    const auto bytes = frame.uploadBytes();
    frame.batchVersion = 27;
    auto instances = std::make_shared<std::vector<lumen::EditorVoxelInstance>>(513);
    frame.voxelInstances = instances;
    frame.gridVertices = frame.lines.size();
    require(frame.valid() && frame.vertexCount() == count + 8U * instances->size()
                && frame.uploadBytes() == bytes + 120U + instances->size() * sizeof(lumen::EditorVoxelInstance),
            "instance uploads must account for actual corners and packed bytes");
    lumen::editor_renderer_detail::UploadedBatch slot;
    slot.submitted(frame);
    require(slot.matches(frame), "an unchanged instance batch is reusable");
    frame.gridVertices = 1;
    require(!slot.matches(frame) && !slot.valid(frame), "the grid may not split a line");
    frame.gridVertices = frame.lines.size() + 2;
    require(!slot.valid(frame), "the grid split cannot exceed the number of vertices");
    frame.gridVertices = frame.lines.size();
    auto other = std::make_shared<std::vector<lumen::EditorVoxelInstance>>(*instances);
    frame.voxelInstances = other;
    require(!slot.matches(frame) && slot.valid(frame), "replacement instance storage must be checked");
    other->back().min[2] = std::numeric_limits<float>::quiet_NaN();
    require(!slot.valid(frame), "all coordinates in the last instance must be finite");
    other->back().min[2] = 0.0F;
    other->back().size = -0.05F;
    require(!slot.valid(frame), "negative voxel size must be rejected");
    other->back().size = 0.05F;
    frame.voxelViewTransform[11] = std::numeric_limits<float>::infinity();
    require(!slot.valid(frame), "non-finite voxel view transform must be rejected");
    frame.voxelViewTransform[11] = 0.0F;
    frame.voxelInstances.reset();
    frame.gridVertices = 0;
    require(frame.valid() && !slot.matches(frame) && frame.uploadBytes() == bytes,
            "returning to ordinary vertices must invalidate cached instance data");
}

void testIndependentVoxelLifetime() {
    auto frame = validRenderFrame();
    auto instances = std::make_shared<std::vector<lumen::EditorVoxelInstance>>(2);
    frame.voxelInstances = instances;
    frame.batchVersion = 1;
    lumen::editor_renderer_detail::UploadedBatch slot;
    slot.submitted(frame);
    ++frame.batchVersion;
    require(slot.retainedVoxelBytes(frame) == 0, "an unversioned map requires a full upload");
    frame.voxelBatchVersion = 4;
    slot.submitted(frame);
    const auto prefix = frame.voxelBytes();
    require(prefix == 120U + sizeof(lumen::EditorVoxelInstance) * 2, "one shared index table per map");
    ++frame.batchVersion;
    require(!slot.matches(frame) && slot.retainedVoxelBytes(frame) == prefix && slot.valid(frame),
            "a changed scene can retain the immutable map in one submitted slot");
    frame.lines.back().x = std::numeric_limits<float>::infinity();
    require(!slot.valid(frame), "retaining the map cannot hide an invalid overlay");
    frame.lines.back().x = 0.0F;
    frame.batchVersion = 0;
    require(slot.retainedVoxelBytes(frame) == 0, "zero frame version must force a complete transfer");
    frame.batchVersion = 3;
    frame.voxelInstances = std::make_shared<const std::vector<lumen::EditorVoxelInstance>>(*instances);
    require(!slot.retainedVoxelBytes(frame), "equal-sized independent maps may not reuse an allocation");
    frame.voxelInstances = instances;
    frame.triangles.clear();
    frame.lines.clear();
    require(frame.uploadBytes() == slot.retainedVoxelBytes(frame) && slot.valid(frame),
            "retaining a map-only frame leaves no buffer copy to submit");
    ++frame.voxelBatchVersion;
    instances->back().min[2] = std::numeric_limits<float>::infinity();
    require(!slot.retainedVoxelBytes(frame) && !slot.valid(frame),
            "a new map generation requires full validation even at the same address");
    instances->back().min[2] = 0.0F;
    slot.submitted(frame);
    const std::weak_ptr<const std::vector<lumen::EditorVoxelInstance>> lifetime = instances;
    frame.voxelInstances.reset();
    instances.reset();
    require(lifetime.expired() && !slot.retainedVoxelBytes(frame),
            "submitted frames cannot retain the previous world's map");
}

void testUploadedBatchReuse() {
    auto frame = validRenderFrame();
    frame.triangles.reserve(6);
    frame.translucentTriangles = frame.triangles;
    frame.batchVersion = 7;
    lumen::editor_renderer_detail::UploadedBatch slot;
    lumen::editor_renderer_detail::UploadedBatch other;
    require(slot.valid(frame) && !slot.matches(frame),
            "validation alone must not publish an unsubmitted upload");
    slot.submitted(frame);
    require(slot.matches(frame) && slot.valid(frame) && !other.matches(frame),
            "only the slot with a successful upload may reuse the batch");

    frame.viewport.width = 720;
    frame.horizontalTangent = 0.8F;
    require(slot.matches(frame) && slot.valid(frame),
            "a viewport or projection change can reuse unchanged vertices");
    frame.viewport.width = 0;
    require(!slot.valid(frame), "cached geometry cannot mask an empty viewport");
    frame.viewport.width = 720;
    frame.verticalTangent = std::numeric_limits<float>::infinity();
    require(!slot.valid(frame), "cached geometry cannot mask invalid projection");
    frame.verticalTangent = 0.7F;
    frame.clearGreen = -0.01F;
    require(!slot.valid(frame), "cached geometry cannot mask invalid clear color");
    frame.clearGreen = 0.5F;
    frame.farM = frame.nearM;
    require(!slot.valid(frame), "cached geometry cannot mask invalid clipping");
    frame.farM = 500.0F;

    auto replacement = frame;
    replacement.lines.back().alpha = std::numeric_limits<float>::quiet_NaN();
    require(!slot.matches(replacement) && !slot.valid(replacement),
            "a new buffer with the same version and counts needs full validation");
    const auto count = frame.vertexCount();
    frame.triangles.resize(6);
    frame.translucentTriangles.clear();
    frame.triangles.back().red = 2.0F;
    require(frame.vertexCount() == count && !slot.matches(frame) && !slot.valid(frame),
            "moving a triangle between partitions must invalidate the upload");
    frame.triangles.pop_back();
    require(!slot.valid(frame), "an incomplete triangle must be rejected");
    frame.triangles.push_back(validVertex(0.0F, 0.0F, 1.0F));
    require(slot.valid(frame) && !slot.matches(frame),
            "a valid retry still needs submission");
    slot.submitted(frame);
    ++frame.batchVersion;
    frame.lines.back().z = std::numeric_limits<float>::infinity();
    require(!slot.matches(frame) && !slot.valid(frame) && !frame.valid(),
            "a changed version must validate every vertex, including the final line");
    frame.lines.back().z = 1.0F;
    frame.batchVersion = 0;
    require(slot.valid(frame), "unversioned frames remain renderable");
    slot.submitted(frame);
    frame.lines.back().green = -1.0F;
    require(!slot.matches(frame) && !slot.valid(frame),
            "version zero must always scan the full batch");
    frame.batchVersion = 7;
    require(!slot.matches(frame) && !slot.valid(frame),
            "an unversioned upload replaces the previous version in the slot");
}

void testWorldImageReuse() {
    auto frame = validRenderFrame();
    frame.batchVersion = 19;
    lumen::editor_renderer_detail::RenderedWorld first;
    lumen::editor_renderer_detail::RenderedWorld second;
    const auto reusable = [&] { return first.matches(frame, 640, 360); };
    require(!reusable(), "an image without a completed submission cannot be sampled");
    first.submitted(frame, 640, 360);
    require(reusable() && !second.matches(frame, 640, 360),
            "each acquired image has an independent rendered result");
    frame.viewport.x += 50;
    frame.viewport.y -= 10;
    require(reusable(), "moving the composite should preserve offscreen pixels");
    require(!first.matches(frame, 1280, 360) && !first.matches(frame, 640, 720),
            "either target dimension invalidates the stored image");
    for (auto* value : {&frame.horizontalTangent, &frame.verticalTangent,
                        &frame.nearM, &frame.farM, &frame.clearRed, &frame.clearGreen,
                        &frame.clearBlue, &frame.clearAlpha}) {
        const float saved = *value;
        *value *= 0.5F;
        require(!reusable(), "projection and clear changes must redraw the world");
        *value = saved;
        require(reusable(), "a rejected candidate must not change the stored image");
    }
    const auto copy = frame;
    require(!first.matches(copy, 640, 360), "new vertex storage must be redrawn");
    second.submitted(frame, 640, 360);
    frame.lines.clear();
    require(!reusable() && !second.matches(frame, 640, 360),
            "changed partition lengths invalidate all prior images");
    first.submitted(frame, 640, 360);
    ++frame.batchVersion;
    require(!reusable(), "in-place edits advance the vertex batch");
    first.submitted(frame, 640, 360);
    require(reusable(), "a submitted new generation may be reused");
    first = {};
    require(!reusable(), "replacement attachments start empty");
    frame.batchVersion = 0;
    first.submitted(frame, 640, 360);
    require(!reusable(), "version zero always redraws, even on the same attachment");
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
        testLineClippingForViewportGrid();
        testRenderFrameValidation();
        testRenderFrameRejectsInvalidViewportAndProjection();
        testRenderFrameRejectsInvalidClearColors();
        testRenderFrameRejectsIncompleteTopology();
        testRenderFrameRejectsInvalidVertices();
        testLargeValidRenderFrameValidation();
        testVoxelInstanceValidationAndAccounting();
        testIndependentVoxelLifetime();
        testUploadedBatchReuse();
        testWorldImageReuse();
        testUnavailableRendererContract();
        testOffscreenTargetPlanning();
        std::cout << "editor renderer tests passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "editor renderer tests failed: " << error.what() << '\n';
        return 1;
    }
}
