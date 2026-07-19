#include "lumen/editor_renderer.hpp"

#include <cmath>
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

} // namespace

bool EditorRenderFrame::valid() const {
    if (viewport.empty()
        || !std::isfinite(horizontalTangent)
        || !std::isfinite(verticalTangent)
        || !std::isfinite(nearM)
        || !std::isfinite(farM)
        || horizontalTangent <= 0.0F
        || verticalTangent <= 0.0F
        || nearM <= 0.0F
        || farM <= nearM) {
        return false;
    }
    const std::uint64_t trianglesCount =
        static_cast<std::uint64_t>(triangles.size());
    const std::uint64_t linesCount =
        static_cast<std::uint64_t>(lines.size());
    if (trianglesCount
        > std::numeric_limits<std::uint64_t>::max()
            - linesCount) {
        return false;
    }
    // Vulkan draw counts are uint32_t. Reject here instead of silently
    // truncating a pathological batch in a backend.
    return trianglesCount + linesCount
        <= std::numeric_limits<std::uint32_t>::max();
}

std::uint64_t EditorRenderFrame::vertexCount() const {
    const std::uint64_t trianglesCount =
        static_cast<std::uint64_t>(triangles.size());
    const std::uint64_t linesCount =
        static_cast<std::uint64_t>(lines.size());
    if (trianglesCount
        > std::numeric_limits<std::uint64_t>::max()
            - linesCount) {
        return std::numeric_limits<std::uint64_t>::max();
    }
    return trianglesCount + linesCount;
}

std::unique_ptr<IEditorRenderer> createEditorRenderer(
    const EditorRendererCreateInfo& createInfo,
    const GraphicsPreferences& preferences,
    std::string* error) {
    std::string failure;
    if (!forceSoftwareRendererFromEnvironment()
        && preferences.backend != GraphicsBackend::Portable) {
        if (auto renderer =
                editor_renderer_detail::createVulkanEditorRenderer(
                    createInfo, preferences, failure)) {
            if (error) error->clear();
            return renderer;
        }
    } else if (forceSoftwareRendererFromEnvironment()) {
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
