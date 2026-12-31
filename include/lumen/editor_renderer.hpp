#pragma once

#include "lumen/editor_graphics.hpp"
#include "lumen/editor_voxel.hpp"

#include <array>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <utility>
#include <vector>

struct SDL_Window;

namespace lumen {

// World geometry is converted to camera-relative floats before it reaches a
// renderer. This keeps large-world precision work in the portable editor
// application layer and makes the upload layout identical on every backend.
struct EditorRenderVertex {
    float x{};
    float y{};
    float z{};
    float red{};
    float green{};
    float blue{};
    float alpha{1.0F};

    bool operator==(const EditorRenderVertex&) const = default;
};

struct EditorViewport {
    std::int32_t x{};
    std::int32_t y{};
    std::int32_t width{};
    std::int32_t height{};

    [[nodiscard]] bool empty() const {
        return width <= 0 || height <= 0;
    }

    bool operator==(const EditorViewport&) const = default;
};

struct EditorRenderFrame {
    // Framebuffer-pixel coordinates, not SDL logical window coordinates.
    EditorViewport viewport;
    // Change this version whenever any vertex changes, including in-place edits.
    // Zero always requests full validation and upload.
    std::uint64_t batchVersion{};
    float horizontalTangent{1.0F};
    float verticalTangent{1.0F};
    float nearM{0.01F};
    float farM{1000.0F};
    float clearRed{22.0F / 255.0F};
    float clearGreen{24.0F / 255.0F};
    float clearBlue{28.0F / 255.0F};
    float clearAlpha{1.0F};
    // Opaque triangles are submitted first and write depth. Translucent
    // triangles must be sorted far-to-near by the application layer; Vulkan
    // renders them with depth testing enabled and depth writes disabled.
    std::vector<EditorRenderVertex> triangles;
    std::vector<EditorRenderVertex> translucentTriangles;
    std::vector<EditorRenderVertex> lines;
    EditorVoxelBatch voxelInstances;
    // Camera view basis and anchor offset for instanced voxels:
    // {right.xyz, delta.x, up.xyz, delta.y, forward.xyz, delta.z} where
    // delta = voxelAnchor - cameraPosition. Defaults to identity.
    std::array<float, 12> voxelViewTransform{
        1.0F, 0.0F, 0.0F, 0.0F,
        0.0F, 1.0F, 0.0F, 0.0F,
        0.0F, 0.0F, 1.0F, 0.0F,
    };
    // Optional independent lifetime for the immutable instance prefix. Bump
    // both versions for a voxel change. Zero disables independent reuse.
    std::uint64_t voxelBatchVersion{};
    // Draw voxel outlines after this many line vertices and before the rest.
    std::size_t gridVertices{};

    [[nodiscard]] std::size_t voxelCount() const {
        return voxelInstances ? voxelInstances->size() : 0;
    }
    [[nodiscard]] std::uint64_t voxelBytes() const;
    [[nodiscard]] std::uint64_t uploadBytes() const;
    void appendClippedLine(const EditorRenderVertex& a, const EditorRenderVertex& b);
    [[nodiscard]] bool valid() const;
    // Count actual uploaded positions, including eight per instance.
    [[nodiscard]] std::uint64_t vertexCount() const;
};

enum class EditorFrameOutcome {
    Presented,
    SkippedMinimized,
    Reconfigured,
    BackendUnavailable,
    DeviceLost,
    Error,
};

struct EditorFrameReport {
    EditorFrameOutcome outcome{EditorFrameOutcome::Error};
    bool rendered{};
    bool presented{};
    bool fallbackRecommended{};
    std::string message;

    [[nodiscard]] bool succeeded() const {
        return outcome == EditorFrameOutcome::Presented
            || outcome == EditorFrameOutcome::SkippedMinimized
            || outcome == EditorFrameOutcome::Reconfigured;
    }
};

struct EditorRendererCreateInfo {
    SDL_Window* window{};
    // Directory containing editor_world.{vert,frag}.spv and
    // editor_composite.{vert,frag}.spv. The build installs these beside the
    // graphical editor and passes the resolved directory here.
    std::string shaderDirectory;
    std::string applicationName{"LumenSight Editor"};
    std::uint32_t applicationVersion{};
    bool enableValidation{};
};

// The callback is invoked inside the final swap-chain render pass. The native
// command buffer is a VkCommandBuffer when the Vulkan backend is active. It is
// intentionally opaque here so portable application code never includes a
// platform graphics header.
using EditorOverlayRecorder = void (*)(
    void* userData,
    void* nativeCommandBuffer);

struct EditorRendererNativeHandles {
    std::uintptr_t instance{};
    std::uintptr_t physicalDevice{};
    std::uintptr_t device{};
    std::uintptr_t queue{};
    std::uintptr_t renderPass{};
    std::uintptr_t descriptorPool{};
    std::uint32_t queueFamily{};
    std::uint32_t colorFormat{};
    std::uint32_t sampleCount{1};
    std::uint32_t minimumImageCount{};
    std::uint32_t imageCount{};
    std::uint64_t generation{};
};

struct EditorRendererSmokeResult {
    bool passed{};
    std::uint32_t framesRequested{};
    std::uint32_t framesPresented{};
    std::string message;
};

struct EditorOffscreenTargetPlan {
    std::uint32_t width{1};
    std::uint32_t height{1};
    std::uint32_t effectiveRenderScalePercent{100};
    std::uint64_t estimatedAllocationBytes{};
    std::uint64_t allocationBudgetBytes{};
    bool limited{};

    bool operator==(const EditorOffscreenTargetPlan&) const = default;
};

class IEditorRenderer {
public:
    virtual ~IEditorRenderer() = default;

    [[nodiscard]] virtual GraphicsCapabilities capabilities() const = 0;
    [[nodiscard]] virtual GraphicsStatus status() const = 0;

    // Staging performs capability normalization without changing the live
    // renderer. Apply either succeeds completely or retains the live setup.
    [[nodiscard]] virtual bool stageConfiguration(
        const GraphicsPreferences& preferences,
        std::string& error) = 0;
    [[nodiscard]] virtual bool applyStagedConfiguration(
        std::string& error) = 0;
    virtual void discardStagedConfiguration() = 0;

    [[nodiscard]] virtual EditorFrameReport render(
        const EditorRenderFrame& frame) = 0;
    // Waits until renderer-owned submissions and presentation work no longer
    // reference externally recorded overlay resources. UI backends must call
    // this before destroying pipelines, buffers, or descriptors used by an
    // EditorOverlayRecorder.
    [[nodiscard]] virtual bool waitIdle(std::string& error) = 0;
    [[nodiscard]] virtual bool recover(std::string& error) = 0;
    virtual void shutdown() = 0;

    [[nodiscard]] virtual std::string graphicsInfo() const = 0;
    [[nodiscard]] virtual EditorRendererSmokeResult runSmokeTest(
        const EditorRenderFrame& frame,
        std::uint32_t frameCount = 3) = 0;

    virtual void setOverlayRecorder(
        EditorOverlayRecorder recorder,
        void* userData) = 0;
    [[nodiscard]] virtual EditorRendererNativeHandles nativeHandles()
        const = 0;
};

// Auto requests Vulkan first. If Vulkan is not compiled or initialization
// fails, the returned unavailable renderer explains why and recommends the
// portable backend; the SDL shell can then construct its portable renderer
// without losing editor state.
[[nodiscard]] std::unique_ptr<IEditorRenderer> createEditorRenderer(
    const EditorRendererCreateInfo& createInfo,
    const GraphicsPreferences& preferences,
    std::string* error = nullptr);

[[nodiscard]] bool vulkanRendererCompiled();

namespace editor_renderer_detail {

// Each frame slot owns its uploaded geometry. Only a successful submission
// can authorize reuse. Frame parameters are still validated on every draw.
class UploadedBatch {
public:
    [[nodiscard]] bool matches(const EditorRenderFrame& frame) const;
    [[nodiscard]] bool valid(const EditorRenderFrame& frame) const;
    [[nodiscard]] std::uint64_t retainedVoxelBytes(const EditorRenderFrame& frame) const;
    void submitted(const EditorRenderFrame& frame);

private:
    std::uint64_t version_{};
    std::uint64_t voxelVersion_{};
    std::weak_ptr<const std::vector<EditorVoxelInstance>> voxelOwner_;
    std::array<std::pair<std::uintptr_t, std::size_t>, 4> ranges_{};
    std::size_t gridVertices_{};
};

// Belongs to the offscreen attachment of one acquired swap-chain image.
// Frame-slot upload buffers and the live interface have separate lifetimes.
class RenderedWorld {
public:
    [[nodiscard]] bool matches(const EditorRenderFrame& frame,
                               std::uint32_t width, std::uint32_t height) const;
    void submitted(const EditorRenderFrame& frame,
                   std::uint32_t width, std::uint32_t height);

private:
    UploadedBatch batch_;
    std::array<float, 20> parameters_{};
    std::uint32_t width_{};
    std::uint32_t height_{};
};

// Plans a viewport-sized offscreen target. The estimate includes one color and
// depth attachment per sample, an additional resolve image when MSAA is active,
// and one target set per swap-chain image. The budget is deliberately bounded
// so extreme render-scale/MSAA combinations cannot consume multiple gigabytes.
[[nodiscard]] EditorOffscreenTargetPlan planEditorOffscreenTarget(
    std::uint32_t viewportWidth,
    std::uint32_t viewportHeight,
    std::uint32_t renderScalePercent,
    std::uint32_t msaaSamples,
    std::uint32_t imageCount,
    std::uint32_t maximumImageDimension,
    std::uint64_t dedicatedVideoMemoryBytes);

[[nodiscard]] std::unique_ptr<IEditorRenderer> createVulkanEditorRenderer(
    const EditorRendererCreateInfo& createInfo,
    const GraphicsPreferences& preferences,
    std::string& error);

} // namespace editor_renderer_detail

} // namespace lumen
