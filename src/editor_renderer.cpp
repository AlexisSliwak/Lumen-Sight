#include "lumen/editor_renderer.hpp"
#include "detail/box_topology.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <limits>
#include <sstream>
#include <utility>

namespace lumen {
namespace {

class UnavailableEditorRenderer final : public IEditorRenderer {
public:
    UnavailableEditorRenderer(
        GraphicsPreferences requested,
        std::string reason)
        : reason_(std::move(reason)) {
        capabilities_.portableAvailable = true;
        status_.requested = std::move(requested);
        status_.effective = status_.requested;
        status_.effective.backend = GraphicsBackend::Portable;
        status_.fallbackReason = reason_;
        status_.apiVersion = "Unavailable";
    }

    [[nodiscard]] GraphicsCapabilities capabilities() const override {
        return capabilities_;
    }

    [[nodiscard]] GraphicsStatus status() const override {
        return status_;
    }

    [[nodiscard]] bool stageConfiguration(
        const GraphicsPreferences& preferences,
        std::string& error) override {
        status_.requested = preferences;
        error = reason_;
        return false;
    }

    [[nodiscard]] bool applyStagedConfiguration(
        std::string& error) override {
        error = reason_;
        return false;
    }

    void discardStagedConfiguration() override {}

    [[nodiscard]] EditorFrameReport render(
        const EditorRenderFrame&) override {
        return {
            EditorFrameOutcome::BackendUnavailable,
            false,
            false,
            true,
            reason_,
        };
    }

    [[nodiscard]] bool waitIdle(std::string& error) override {
        error.clear();
        return true;
    }

    [[nodiscard]] bool recover(std::string& error) override {
        error = reason_;
        return false;
    }

    void shutdown() override {}

    [[nodiscard]] std::string graphicsInfo() const override {
        return "Renderer: unavailable\nReason: " + reason_;
    }

    [[nodiscard]] EditorRendererSmokeResult runSmokeTest(
        const EditorRenderFrame&,
        std::uint32_t frameCount) override {
        return {
            false,
            frameCount,
            0,
            reason_,
        };
    }

    void setOverlayRecorder(
        EditorOverlayRecorder,
        void*) override {}

    [[nodiscard]] EditorRendererNativeHandles nativeHandles()
        const override {
        return {};
    }

private:
    GraphicsCapabilities capabilities_;
    GraphicsStatus status_;
    std::string reason_;
};

[[nodiscard]] bool unitFloat(float value) {
    return std::isfinite(value) && value >= 0.0F && value <= 1.0F;
}

[[nodiscard]] bool validRenderVertex(const EditorRenderVertex& vertex) {
    return std::isfinite(vertex.x)
        && std::isfinite(vertex.y)
        && std::isfinite(vertex.z)
        && unitFloat(vertex.red)
        && unitFloat(vertex.green)
        && unitFloat(vertex.blue)
        && unitFloat(vertex.alpha);
}

[[nodiscard]] bool validFrameLayout(const EditorRenderFrame& frame) {
    return !frame.viewport.empty()
        && std::isfinite(frame.horizontalTangent) && frame.horizontalTangent > 0.0F
        && std::isfinite(frame.verticalTangent) && frame.verticalTangent > 0.0F
        && std::isfinite(frame.nearM) && frame.nearM > 0.0F
        && std::isfinite(frame.farM) && frame.farM > frame.nearM
        && unitFloat(frame.clearRed) && unitFloat(frame.clearGreen)
        && unitFloat(frame.clearBlue) && unitFloat(frame.clearAlpha)
        && frame.triangles.size() % 3 == 0
        && frame.translucentTriangles.size() % 3 == 0
        && frame.lines.size() % 2 == 0
        && frame.gridVertices <= frame.lines.size() && frame.gridVertices % 2 == 0
        && std::all_of(frame.voxelViewTransform.begin(), frame.voxelViewTransform.end(),
                       [](float value) { return std::isfinite(value); })
        // vertexCount saturates on overflow. All Vulkan draw offsets must fit.
        && frame.vertexCount() <= std::numeric_limits<std::uint32_t>::max();
}

[[nodiscard]] bool validBatch(const EditorRenderFrame& frame, bool retainedVoxels) {
    if (!validFrameLayout(frame)
        || !std::all_of(frame.triangles.begin(), frame.triangles.end(), validRenderVertex)
        || !std::all_of(frame.translucentTriangles.begin(), frame.translucentTriangles.end(), validRenderVertex)
        || !std::all_of(frame.lines.begin(), frame.lines.end(), validRenderVertex)) return false;
    if (retainedVoxels || !frame.voxelInstances) return true;
    for (const auto& instance : *frame.voxelInstances) {
        if (!std::isfinite(instance.min[0]) || !std::isfinite(instance.min[1])
            || !std::isfinite(instance.min[2]) || !std::isfinite(instance.size)
            || instance.size < 0.0F) {
            return false;
        }
    }
    return true;
}

[[nodiscard]] std::array<float, 20> worldParameters(const EditorRenderFrame& frame) {
    return {
        frame.horizontalTangent, frame.verticalTangent, frame.nearM, frame.farM,
        frame.clearRed, frame.clearGreen, frame.clearBlue, frame.clearAlpha,
        frame.voxelViewTransform[0], frame.voxelViewTransform[1],
        frame.voxelViewTransform[2], frame.voxelViewTransform[3],
        frame.voxelViewTransform[4], frame.voxelViewTransform[5],
        frame.voxelViewTransform[6], frame.voxelViewTransform[7],
        frame.voxelViewTransform[8], frame.voxelViewTransform[9],
        frame.voxelViewTransform[10], frame.voxelViewTransform[11],
    };
}

[[nodiscard]] auto vertexRanges(const EditorRenderFrame& frame) {
    // Compare storage identities without retaining pointers into a caller's vectors.
    const auto range = [](const auto& vertices) {
        return std::pair{reinterpret_cast<std::uintptr_t>(vertices.data()), vertices.size()};
    };
    const auto instances = frame.voxelInstances ? range(*frame.voxelInstances)
        : std::pair<std::uintptr_t, std::size_t>{};
    return std::array{
        range(frame.triangles), range(frame.translucentTriangles), range(frame.lines), instances,
    };
}

} // namespace

namespace editor_renderer_detail {

bool UploadedBatch::matches(const EditorRenderFrame& frame) const {
    return version_ != 0 && version_ == frame.batchVersion
        && gridVertices_ == frame.gridVertices && ranges_ == vertexRanges(frame)
        && voxelVersion_ == frame.voxelBatchVersion && voxelOwner_.lock() == frame.voxelInstances;
}

bool UploadedBatch::valid(const EditorRenderFrame& frame) const {
    return matches(frame) ? validFrameLayout(frame) : validBatch(frame, retainedVoxelBytes(frame) != 0);
}

std::uint64_t UploadedBatch::retainedVoxelBytes(const EditorRenderFrame& frame) const {
    if (!version_ || !frame.batchVersion || !voxelVersion_ || voxelVersion_ != frame.voxelBatchVersion
        || !frame.voxelCount() || voxelOwner_.lock() != frame.voxelInstances
        || ranges_.back() != vertexRanges(frame).back()) return 0;
    return frame.voxelBytes();
}

void UploadedBatch::submitted(const EditorRenderFrame& frame) {
    version_ = frame.batchVersion;
    voxelOwner_ = frame.voxelInstances;
    voxelVersion_ = frame.voxelBatchVersion;
    ranges_ = vertexRanges(frame);
    gridVertices_ = frame.gridVertices;
}

bool RenderedWorld::matches(const EditorRenderFrame& frame,
                            std::uint32_t width, std::uint32_t height) const {
    return width == width_ && height == height_ && batch_.matches(frame)
        && parameters_ == worldParameters(frame);
}

void RenderedWorld::submitted(const EditorRenderFrame& frame,
                              std::uint32_t width, std::uint32_t height) {
    batch_.submitted(frame);
    parameters_ = worldParameters(frame);
    width_ = width;
    height_ = height;
}

namespace {

constexpr std::uint64_t mebibyte = 1024ULL * 1024ULL;
constexpr std::uint64_t minimumOffscreenBudget = 64ULL * mebibyte;
constexpr std::uint64_t defaultOffscreenBudget = 256ULL * mebibyte;
constexpr std::uint64_t maximumOffscreenBudget = 512ULL * mebibyte;

[[nodiscard]] std::uint64_t saturatingMultiply(
    std::uint64_t left,
    std::uint64_t right) {
    if (left == 0 || right == 0) return 0;
    if (left > std::numeric_limits<std::uint64_t>::max() / right) {
        return std::numeric_limits<std::uint64_t>::max();
    }
    return left * right;
}

[[nodiscard]] std::uint32_t normalizedSamples(std::uint32_t samples) {
    switch (samples) {
    case 8:
    case 4:
    case 2:
        return samples;
    default:
        return 1;
    }
}

} // namespace

EditorOffscreenTargetPlan planEditorOffscreenTarget(
    std::uint32_t viewportWidth,
    std::uint32_t viewportHeight,
    std::uint32_t renderScalePercent,
    std::uint32_t msaaSamples,
    std::uint32_t imageCount,
    std::uint32_t maximumImageDimension,
    std::uint64_t dedicatedVideoMemoryBytes) {
    const std::uint32_t baseWidth = std::max(viewportWidth, 1U);
    const std::uint32_t baseHeight = std::max(viewportHeight, 1U);
    const std::uint32_t requestedScale =
        std::clamp(renderScalePercent, 50U, 200U);
    const std::uint32_t samples = normalizedSamples(msaaSamples);
    const std::uint32_t targets = std::max(imageCount, 1U);
    const std::uint32_t maximumDimension =
        std::max(maximumImageDimension, 1U);

    const std::uint64_t requestedWidth64 = std::max<std::uint64_t>(
        1, (static_cast<std::uint64_t>(baseWidth) * requestedScale + 50) / 100);
    const std::uint64_t requestedHeight64 = std::max<std::uint64_t>(
        1, (static_cast<std::uint64_t>(baseHeight) * requestedScale + 50) / 100);
    const double requestedWidth = static_cast<double>(requestedWidth64);
    const double requestedHeight = static_cast<double>(requestedHeight64);

    std::uint64_t budget = defaultOffscreenBudget;
    if (dedicatedVideoMemoryBytes != 0) {
        budget = dedicatedVideoMemoryBytes / 8;
    }
    budget = std::clamp(
        budget, minimumOffscreenBudget, maximumOffscreenBudget);

    const std::uint64_t multisampledBytesPerPixel =
        8ULL * static_cast<std::uint64_t>(samples);
    const std::uint64_t resolveBytesPerPixel = samples > 1 ? 4ULL : 0ULL;
    const std::uint64_t bytesPerPixel =
        multisampledBytesPerPixel + resolveBytesPerPixel;
    const std::uint64_t maximumPixelsPerTarget =
        std::max<std::uint64_t>(
            1, budget
                / static_cast<std::uint64_t>(targets)
                / bytesPerPixel);

    double reduction = 1.0;
    reduction = std::min(
        reduction,
        static_cast<double>(maximumDimension) / requestedWidth);
    reduction = std::min(
        reduction,
        static_cast<double>(maximumDimension) / requestedHeight);
    const long double requestedPixels =
        static_cast<long double>(requestedWidth64)
        * static_cast<long double>(requestedHeight64);
    if (requestedPixels
        > static_cast<long double>(maximumPixelsPerTarget)) {
        reduction = std::min(
            reduction,
            std::sqrt(
                static_cast<double>(maximumPixelsPerTarget)
                / static_cast<double>(requestedPixels)));
    }
    reduction = std::clamp(reduction, 0.0, 1.0);

    EditorOffscreenTargetPlan result;
    result.width = std::max(
        1U, static_cast<std::uint32_t>(
            std::floor(requestedWidth * reduction)));
    result.height = std::max(
        1U, static_cast<std::uint32_t>(
            std::floor(requestedHeight * reduction)));
    result.width = std::min(result.width, maximumDimension);
    result.height = std::min(result.height, maximumDimension);

    // Floating-point rounding must never push the final integer extent over
    // the allocation budget.
    while (saturatingMultiply(result.width, result.height)
           > maximumPixelsPerTarget) {
        if (result.width >= result.height && result.width > 1) {
            --result.width;
        } else if (result.height > 1) {
            --result.height;
        } else {
            break;
        }
    }

    const std::uint64_t pixels = saturatingMultiply(
        result.width, result.height);
    result.estimatedAllocationBytes = saturatingMultiply(
        saturatingMultiply(pixels, bytesPerPixel), targets);
    result.allocationBudgetBytes = budget;
    result.limited =
        result.width != requestedWidth64
        || result.height != requestedHeight64;
    if (!result.limited) {
        result.effectiveRenderScalePercent = requestedScale;
    } else {
        const double widthScale =
            static_cast<double>(result.width)
            / static_cast<double>(baseWidth);
        const double heightScale =
            static_cast<double>(result.height)
            / static_cast<double>(baseHeight);
        result.effectiveRenderScalePercent = std::max(
            1U, static_cast<std::uint32_t>(std::floor(
                std::min(widthScale, heightScale) * 100.0)));
    }
    return result;
}

} // namespace editor_renderer_detail

void EditorRenderFrame::appendClippedLine(
    const EditorRenderVertex& a, const EditorRenderVertex& b) {
    // Clip in camera space, before the perspective divide. In particular a
    // grid segment crossing z=0 can otherwise produce screen-sized artifacts
    // on software Vulkan implementations.
    double start = 0.0;
    double end = 1.0;
    const auto inside = [&](double first, double second) {
        if (first >= 0 && second >= 0) return true;
        if (first < 0 && second < 0) return false;
        const double t = first / (first - second);
        if (first < 0) start = std::max(start, t);
        else end = std::min(end, t);
        return start <= end;
    };
    const double ax = static_cast<double>(a.z) * horizontalTangent;
    const double bx = static_cast<double>(b.z) * horizontalTangent;
    const double ay = static_cast<double>(a.z) * verticalTangent;
    const double by = static_cast<double>(b.z) * verticalTangent;
    if (!inside(a.z - nearM, b.z - nearM)
        || !inside(farM - a.z, farM - b.z)
        || !inside(ax + a.x, bx + b.x) || !inside(ax - a.x, bx - b.x)
        || !inside(ay + a.y, by + b.y) || !inside(ay - a.y, by - b.y)) return;
    const auto point = [&](double t) {
        const auto lerp = [t](float first, float second) {
            return static_cast<float>(std::lerp(
                static_cast<double>(first), static_cast<double>(second), t));
        };
        return EditorRenderVertex{
            lerp(a.x, b.x), lerp(a.y, b.y), lerp(a.z, b.z),
            lerp(a.red, b.red), lerp(a.green, b.green),
            lerp(a.blue, b.blue), lerp(a.alpha, b.alpha),
        };
    };
    lines.push_back(start == 0.0 ? a : point(start));
    lines.push_back(end == 1.0 ? b : point(end));
}

bool EditorRenderFrame::valid() const {
    return validBatch(*this, false);
}

std::uint64_t EditorRenderFrame::vertexCount() const {
    const std::uint64_t trianglesCount =
        static_cast<std::uint64_t>(triangles.size());
    const std::uint64_t translucentTrianglesCount =
        static_cast<std::uint64_t>(translucentTriangles.size());
    const std::uint64_t linesCount =
        static_cast<std::uint64_t>(lines.size());
    if (trianglesCount
        > std::numeric_limits<std::uint64_t>::max()
            - translucentTrianglesCount
        || trianglesCount + translucentTrianglesCount
            > std::numeric_limits<std::uint64_t>::max()
                - linesCount) {
        return std::numeric_limits<std::uint64_t>::max();
    }
    const auto vertices = trianglesCount + translucentTrianglesCount + linesCount;
    if (voxelCount() > (std::numeric_limits<std::uint64_t>::max() - vertices) / 8U) {
        return std::numeric_limits<std::uint64_t>::max();
    }
    return vertices + 8ULL * voxelCount();
}

std::uint64_t EditorRenderFrame::voxelBytes() const {
    return voxelCount() ? sizeof(detail::voxelIndices)
        + static_cast<std::uint64_t>(voxelCount()) * sizeof(EditorVoxelInstance) : 0;
}

std::uint64_t EditorRenderFrame::uploadBytes() const {
    // A validated frame has at most UINT32_MAX uploaded positions.
    const auto count = vertexCount();
    if (count > std::numeric_limits<std::uint32_t>::max()) return std::numeric_limits<std::uint64_t>::max();
    return (count - 8ULL * voxelCount()) * sizeof(EditorRenderVertex) + voxelBytes();
}

std::unique_ptr<IEditorRenderer> createEditorRenderer(
    const EditorRendererCreateInfo& createInfo,
    const GraphicsPreferences& preferences,
    std::string* error) {
    std::string failure;
    const bool forceSoftware = forceSoftwareRendererFromEnvironment();
    if (!forceSoftware && preferences.backend != GraphicsBackend::Portable) {
        if (auto renderer =
                editor_renderer_detail::createVulkanEditorRenderer(
                    createInfo, preferences, failure)) {
            if (error) error->clear();
            return renderer;
        }
    } else if (forceSoftware) {
        failure =
            "LUMEN_FORCE_SOFTWARE_RENDERER requests the portable backend";
    } else {
        failure = "The portable backend was requested";
    }

    if (failure.empty()) {
        failure = vulkanRendererCompiled()
            ? "Vulkan initialization failed"
            : "The editor was built without Vulkan support";
    }
    if (error) *error = failure;
    return std::make_unique<UnavailableEditorRenderer>(
        preferences, std::move(failure));
}

std::string editorFrameOutcomeName(EditorFrameOutcome outcome) {
    switch (outcome) {
    case EditorFrameOutcome::Presented: return "presented";
    case EditorFrameOutcome::SkippedMinimized: return "minimized";
    case EditorFrameOutcome::Reconfigured: return "reconfigured";
    case EditorFrameOutcome::BackendUnavailable: return "unavailable";
    case EditorFrameOutcome::DeviceLost: return "device-lost";
    case EditorFrameOutcome::Error: return "error";
    }
    return "unknown";
}

} // namespace lumen
