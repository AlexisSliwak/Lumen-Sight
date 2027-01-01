#include "detail/filesystem_path.hpp"
#include "detail/json.hpp"
#include "lumen/editor_app.hpp"
#include "lumen/editor_graphics.hpp"
#include "lumen/editor_live_transport.hpp"
#include "lumen/managed_world.hpp"

#if !defined(LUMEN_ENABLE_CROSS_PLATFORM_EDITOR)

#include <cstdio>

int main() {
    std::fputs(
        "lumen_editor_native was built without cross-platform editor support\n",
        stderr);
    return 2;
}

#else

#include "detail/box_topology.hpp"
#include "detail/editor_batch.hpp"
#include "detail/editor_process.hpp"
#include "detail/environment.hpp"
#include "detail/person_playback.hpp"
#include "editor_widgets.hpp"
#include "editor_workspace.hpp"
#include "detail/session_file_lock.hpp"
#include "detail/read_file.hpp"

#include <SDL3/SDL.h>
#include <SDL3/SDL_main.h>

#include <imgui.h>
#if defined(IMGUI_HAS_DOCK)
#include <imgui_internal.h>
#endif
#if __has_include(<imgui_impl_sdl3.h>)
#include <imgui_impl_sdl3.h>
#include <imgui_impl_sdlrenderer3.h>
#else
#include <backends/imgui_impl_sdl3.h>
#include <backends/imgui_impl_sdlrenderer3.h>
#endif

#if defined(LUMEN_SDL_VULKAN_AVAILABLE) \
    && LUMEN_SDL_VULKAN_AVAILABLE \
    && __has_include("lumen/editor_renderer.hpp") \
    && __has_include(<vulkan/vulkan.h>) \
    && (__has_include(<imgui_impl_vulkan.h>) \
        || __has_include(<backends/imgui_impl_vulkan.h>))
#define LUMEN_SDL_HAS_VULKAN 1
#include "lumen/editor_renderer.hpp"
#if __has_include(<imgui_impl_vulkan.h>)
#include <imgui_impl_vulkan.h>
#else
#include <backends/imgui_impl_vulkan.h>
#endif
#include <vulkan/vulkan.h>
#else
#define LUMEN_SDL_HAS_VULKAN 0
#endif

#include <algorithm>
#include <array>
#include <atomic>
#include <charconv>
#include <chrono>
#include <condition_variable>
#include <future>
#include <cmath>
#include <cctype>
#include <cstdlib>
#include <cstdint>
#include <cstdio>
#include <deque>
#include <filesystem>
#include <fstream>
#include <functional>
#include <iomanip>
#include <initializer_list>
#include <limits>
#include <map>
#include <memory>
#include <mutex>
#include <numbers>
#include <optional>
#include <random>
#include <set>
#include <span>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <type_traits>
#include <utility>
#include <variant>
#include <vector>

#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <wincrypt.h>
#elif defined(__APPLE__)
#include <mach-o/dyld.h>
#endif

namespace {

namespace ui = lumen::editor_ui;
using lumen::detail::environment;

constexpr int kInitialWidth = 1440;
constexpr int kInitialHeight = 900;
constexpr double kFixedStepSeconds = 1.0 / 120.0;
#if defined(IMGUI_HAS_DOCK)
// Changing this name intentionally invalidates an older default workspace
// without discarding unrelated ImGui settings.
constexpr char kWorkspaceDockspaceName[] =
    "LumenSight.Workspace.Dockspace.v2";
#endif

#if defined(__APPLE__)
constexpr char kNewShortcut[] = "Cmd+N";
constexpr char kOpenShortcut[] = "Cmd+O";
constexpr char kSaveShortcut[] = "Cmd+S";
constexpr char kSaveAsShortcut[] = "Cmd+Shift+S";
constexpr char kUndoShortcut[] = "Cmd+Z";
constexpr char kRedoShortcut[] = "Cmd+Shift+Z";
constexpr char kFindShortcut[] = "Cmd+F";
constexpr char kDuplicateShortcut[] = "Cmd+J";
#else
constexpr char kNewShortcut[] = "Ctrl+N";
constexpr char kOpenShortcut[] = "Ctrl+O";
constexpr char kSaveShortcut[] = "Ctrl+S";
constexpr char kSaveAsShortcut[] = "Ctrl+Shift+S";
constexpr char kUndoShortcut[] = "Ctrl+Z";
constexpr char kRedoShortcut[] = "Ctrl+Y / Ctrl+Shift+Z";
constexpr char kFindShortcut[] = "Ctrl+F";
constexpr char kDuplicateShortcut[] = "Ctrl+J";
#endif

struct ProjectedVertex {
    float x{};
    float y{};
    float depth{};
    lumen::EditorRgba color;
    bool valid{};
};

struct CameraVertex {
    float x{};
    float y{};
    float z{};
    lumen::EditorRgba color;
};

#if LUMEN_SDL_HAS_VULKAN
[[nodiscard]] bool viewportHasUncoveredUiSample(
    const ImDrawData& drawData,
    const lumen::EditorRect& viewport) {
    std::array<ImVec2, 9> samples{};
    std::size_t sampleIndex = 0;
    for (float yFraction : {0.25F, 0.5F, 0.75F}) {
        for (float xFraction : {0.25F, 0.5F, 0.75F}) {
            samples[sampleIndex++] = {
                viewport.x + viewport.width * xFraction,
                viewport.y + viewport.height * yFraction,
            };
        }
    }
    std::array<bool, 9> covered{};
    const auto triangleContains = [](
        ImVec2 point,
        ImVec2 first,
        ImVec2 second,
        ImVec2 third) {
        const auto edge = [](ImVec2 start, ImVec2 end, ImVec2 sample) {
            return (sample.x - end.x) * (start.y - end.y)
                - (start.x - end.x) * (sample.y - end.y);
        };
        const float firstEdge = edge(first, second, point);
        const float secondEdge = edge(second, third, point);
        const float thirdEdge = edge(third, first, point);
        const bool hasNegative =
            firstEdge < 0.0F || secondEdge < 0.0F || thirdEdge < 0.0F;
        const bool hasPositive =
            firstEdge > 0.0F || secondEdge > 0.0F || thirdEdge > 0.0F;
        return !(hasNegative && hasPositive);
    };

    for (int listIndex = 0;
         listIndex < drawData.CmdListsCount;
         ++listIndex) {
        const ImDrawList& list = *drawData.CmdLists[listIndex];
        for (const ImDrawCmd& command : list.CmdBuffer) {
            if (command.UserCallback || command.ElemCount < 3) continue;
            const std::size_t firstIndex = command.IdxOffset;
            const std::size_t lastIndex =
                firstIndex + command.ElemCount;
            if (lastIndex
                > static_cast<std::size_t>(list.IdxBuffer.Size)) {
                return false;
            }
            for (std::size_t index = firstIndex;
                 index + 2 < lastIndex;
                 index += 3) {
                const std::array<std::size_t, 3> vertexIndices{{
                    static_cast<std::size_t>(list.IdxBuffer[
                        static_cast<int>(index)])
                        + command.VtxOffset,
                    static_cast<std::size_t>(list.IdxBuffer[
                        static_cast<int>(index + 1)])
                        + command.VtxOffset,
                    static_cast<std::size_t>(list.IdxBuffer[
                        static_cast<int>(index + 2)])
                        + command.VtxOffset,
                }};
                if (std::any_of(
                        vertexIndices.begin(),
                        vertexIndices.end(),
                        [&](std::size_t vertexIndex) {
                            return vertexIndex
                                >= static_cast<std::size_t>(
                                    list.VtxBuffer.Size);
                        })) {
                    return false;
                }
                const ImDrawVert& first =
                    list.VtxBuffer[
                        static_cast<int>(vertexIndices[0])];
                const ImDrawVert& second =
                    list.VtxBuffer[
                        static_cast<int>(vertexIndices[1])];
                const ImDrawVert& third =
                    list.VtxBuffer[
                        static_cast<int>(vertexIndices[2])];
                constexpr ImU32 opaqueAlpha = 0xffU;
                const auto alpha = [](const ImDrawVert& vertex) {
                    return (vertex.col >> IM_COL32_A_SHIFT) & 0xffU;
                };
                if (alpha(first) != opaqueAlpha
                    || alpha(second) != opaqueAlpha
                    || alpha(third) != opaqueAlpha) {
                    continue;
                }
                for (std::size_t sample = 0;
                     sample < samples.size();
                     ++sample) {
                    if (covered[sample]) continue;
                    const ImVec2 point = samples[sample];
                    if (point.x < command.ClipRect.x
                        || point.y < command.ClipRect.y
                        || point.x >= command.ClipRect.z
                        || point.y >= command.ClipRect.w) {
                        continue;
                    }
                    if (triangleContains(
                            point, first.pos, second.pos, third.pos)) {
                        covered[sample] = true;
                    }
                }
            }
        }
    }
    return std::any_of(
        covered.begin(), covered.end(),
        [](bool isCovered) { return !isCovered; });
}
#endif

class PortableViewportRenderer {
public:
    explicit PortableViewportRenderer(SDL_Renderer* renderer)
        : renderer_(renderer) {}

    ~PortableViewportRenderer() {
        if (texture_) SDL_DestroyTexture(texture_);
    }

    PortableViewportRenderer(const PortableViewportRenderer&) = delete;
    PortableViewportRenderer& operator=(const PortableViewportRenderer&) =
        delete;

    [[nodiscard]] static bool checkTriangleCoverage() {
        PortableViewportRenderer renderer(nullptr);
        renderer.renderedWidth_ = 8;
        renderer.renderedHeight_ = 8;
        const lumen::EditorRgba color{255, 0, 0, 128};
        const ProjectedVertex a{1, 1, 2, color, true};
        const ProjectedVertex b{7, 1, 2, color, true};
        const ProjectedVertex c{7, 7, 2, color, true};
        const ProjectedVertex d{1, 7, 2, color, true};
        for (bool reverseWinding : {false, true}) {
            for (bool reverseOrder : {false, true}) {
                for (bool otherDiagonal : {false, true}) {
                    std::array<std::array<ProjectedVertex, 3>, 2> triangles =
                        otherDiagonal
                        ? std::array{std::array{a, b, d}, std::array{b, c, d}}
                        : std::array{std::array{a, b, c}, std::array{a, c, d}};
                    if (reverseWinding) {
                        for (auto& triangle : triangles) {
                            std::swap(triangle[0], triangle[1]);
                        }
                    }
                    if (reverseOrder) std::swap(triangles[0], triangles[1]);
                    renderer.pixels_.assign(64, lumen::packEditorRgba({0, 0, 0, 255}));
                    renderer.depth_.assign(64, std::numeric_limits<float>::infinity());
                    for (const auto& triangle : triangles) {
                        renderer.rasterizeTriangle(triangle, false);
                    }
                    for (int y = 0; y < 8; ++y) {
                        for (int x = 0; x < 8; ++x) {
                            const auto expected = lumen::packEditorRgba(
                                x >= 1 && x < 7 && y >= 1 && y < 7
                                    ? lumen::EditorRgba{128, 0, 0, 255}
                                    : lumen::EditorRgba{0, 0, 0, 255});
                            if (renderer.pixels_[static_cast<std::size_t>(y * 8 + x)]
                                != expected) return false;
                        }
                    }
                }
            }
        }
        // An invisible foreground line must not hide an opaque triangle.
        // Both a farther line and a farther translucent triangle must be occluded.
        const lumen::EditorRgba clear{255, 0, 0, 0};
        const lumen::EditorRgba green{0, 255, 0, 255};
        renderer.rasterizeLine({1, 2, 1, clear, true}, {6, 2, 1, clear, true}, true);
        renderer.rasterizeTriangle({{
            {1, 1, 2, green, true}, {7, 1, 2, green, true}, {7, 7, 2, green, true},
        }}, true);
        renderer.rasterizeLine({1, 2, 3, color, true}, {6, 2, 3, color, true}, false);
        renderer.rasterizeTriangle({{
            {1, 1, 3, color, true}, {7, 1, 3, color, true}, {7, 7, 3, color, true},
        }}, false);
        if (renderer.pixels_[2 * 8 + 4] != lumen::packEditorRgba(green)) return false;

        // Non-integer projected coordinates must also assign a shared sample
        // once: computing reversed edges from different origins can round both
        // edge values positive.
        renderer.renderedWidth_ = 33;
        renderer.renderedHeight_ = 33;
        renderer.pixels_.assign(33 * 33, lumen::packEditorRgba({0, 0, 0, 255}));
        renderer.depth_.assign(33 * 33, std::numeric_limits<float>::infinity());
        const ProjectedVertex first{0.4133022427558899F, 0.6173157095909119F, 2, color, true};
        const ProjectedVertex second{32.58669662475586F, 32.38268280029297F, 2, color, true};
        renderer.rasterizeTriangle({first, second, {32, 0, 2, color, true}}, false);
        renderer.rasterizeTriangle({second, first, {0, 32, 2, color, true}}, false);
        return renderer.pixels_[16 * 33 + 16]
            == lumen::packEditorRgba({128, 0, 0, 255});
    }

    [[nodiscard]] static bool checkProjection(SDL_Renderer* sdl) {
        PortableViewportRenderer probe(sdl);
        lumen::EditorSceneFrame frame;
        frame.version = 1;
        frame.camera.rotationEulerDegrees = {};
        frame.camera.horizontalFovDegrees = 90.0;
        const lumen::EditorRgba green{0, 255, 0, 255};
        const lumen::EditorRgba red{255, 0, 0, 255};
        frame.triangles.push_back({{
            lumen::EditorSceneVertex{-1.5F, -0.5F, 2, green},
            lumen::EditorSceneVertex{-0.5F, -0.5F, 2, green},
            lumen::EditorSceneVertex{-1.0F, 0.5F, 2, green},
        }});
        frame.lines.push_back({{
            lumen::EditorSceneVertex{1, -0.5F, 2, red},
            lumen::EditorSceneVertex{1, 0.5F, 2, red},
        }});
        const auto check = [&](std::uint32_t scale, int triangleX, int lineX) {
            if (!probe.render(frame, 64, 32, scale)) return false;
            const int row = (probe.renderedHeight_ / 2) * probe.renderedWidth_;
            return probe.pixels_[static_cast<std::size_t>(row + triangleX)] == lumen::packEditorRgba(green)
                && probe.pixels_[static_cast<std::size_t>(row + lineX)] == lumen::packEditorRgba(red);
        };
        if (!check(50, 8, 24) || !check(100, 16, 48)) return false;
        ++frame.version;
        frame.camera.horizontalFovDegrees = 60.0;
        return check(100, 4, 60);
    }

    [[nodiscard]] SDL_Texture* render(
        const lumen::EditorSceneFrame& frame,
        int requestedWidth,
        int requestedHeight,
        std::uint32_t renderScalePercent) {
        const int width = std::max(
            1, requestedWidth
                * static_cast<int>(renderScalePercent) / 100);
        const int height = std::max(
            1, requestedHeight
                * static_cast<int>(renderScalePercent) / 100);
        if (!ensureTexture(width, height)) return nullptr;
        if (lastFrameVersion_ == frame.version
            && renderedWidth_ == width
            && renderedHeight_ == height) {
            return texture_;
        }
        renderedWidth_ = width;
        renderedHeight_ = height;
        pixels_.assign(
            static_cast<std::size_t>(width)
                * static_cast<std::size_t>(height),
            lumen::packEditorRgba({22, 24, 28, 255}));
        depth_.assign(pixels_.size(), std::numeric_limits<float>::infinity());

        const lumen::EditorCameraBasis basis =
            lumen::cameraBasis(frame.camera);
        const double focal = lumen::cameraFocalLengthPixels(
            frame.camera, static_cast<double>(width));
        opaqueTriangles_.clear();
        translucentTriangles_.clear();
        opaqueLines_.clear();
        translucentLines_.clear();
        clipInput_.reserve(6);
        clipOutput_.reserve(6);
        for (const lumen::EditorSceneTriangle& triangle : frame.triangles) {
            clipInput_.clear();
            for (const lumen::EditorSceneVertex& vertex :
                 triangle.vertices) {
                clipInput_.push_back(toCamera(vertex, basis));
            }
            clipPolygon(
                clipInput_, static_cast<float>(frame.camera.nearM),
                true, clipOutput_);
            clipPolygon(
                clipOutput_, static_cast<float>(frame.camera.farM),
                false, clipInput_);
            for (std::size_t index = 1;
                 index + 1 < clipInput_.size(); ++index) {
                const std::array<ProjectedVertex, 3> projected{{
                    projectCamera(
                        clipInput_[0], focal, width, height),
                    projectCamera(
                        clipInput_[index], focal, width, height),
                    projectCamera(
                        clipInput_[index + 1],
                        focal, width, height),
                }};
                if (projected[0].valid
                    && projected[1].valid
                    && projected[2].valid) {
                    const bool opaque = std::all_of(
                        projected.begin(), projected.end(),
                        [](const ProjectedVertex& vertex) {
                            return vertex.color.a == 255;
                        });
                    (opaque
                         ? opaqueTriangles_
                         : translucentTriangles_).push_back(projected);
                }
            }
        }
        for (const lumen::EditorSceneLine& line : frame.lines) {
            const auto clipped = clipLine(
                toCamera(line.vertices[0], basis),
                toCamera(line.vertices[1], basis),
                static_cast<float>(frame.camera.nearM),
                static_cast<float>(frame.camera.farM));
            if (!clipped) continue;
            const ProjectedVertex first = projectCamera(
                clipped->first, focal, width, height);
            const ProjectedVertex second = projectCamera(
                clipped->second, focal, width, height);
            if (first.valid && second.valid) {
                auto& destination =
                    first.color.a == 255
                        && second.color.a == 255
                    ? opaqueLines_ : translucentLines_;
                destination.emplace_back(first, second);
            }
        }
        for (const auto& triangle : opaqueTriangles_) {
            rasterizeTriangle(triangle, true);
        }
        for (const auto& line : opaqueLines_) {
            rasterizeLine(line.first, line.second, true);
        }
        std::sort(
            translucentTriangles_.begin(),
            translucentTriangles_.end(),
            [](const auto& first, const auto& second) {
                const float firstDepth =
                    first[0].depth + first[1].depth + first[2].depth;
                const float secondDepth =
                    second[0].depth + second[1].depth + second[2].depth;
                return firstDepth > secondDepth;
            });
        std::sort(
            translucentLines_.begin(), translucentLines_.end(),
            [](const auto& first, const auto& second) {
                return first.first.depth + first.second.depth
                    > second.first.depth + second.second.depth;
            });
        for (const auto& triangle : translucentTriangles_) {
            rasterizeTriangle(triangle, false);
        }
        for (const auto& line : translucentLines_) {
            rasterizeLine(line.first, line.second, false);
        }
        if (!SDL_UpdateTexture(
                texture_, nullptr, pixels_.data(),
                width * static_cast<int>(sizeof(std::uint32_t)))) {
            return nullptr;
        }
        lastFrameVersion_ = frame.version;
        return texture_;
    }

private:
    SDL_Renderer* renderer_{};
    SDL_Texture* texture_{};
    int textureWidth_{};
    int textureHeight_{};
    int renderedWidth_{};
    int renderedHeight_{};
    std::uint64_t lastFrameVersion_{};
    std::vector<std::uint32_t> pixels_;
    std::vector<float> depth_;
    std::vector<CameraVertex> clipInput_;
    std::vector<CameraVertex> clipOutput_;
    std::vector<std::array<ProjectedVertex, 3>> opaqueTriangles_;
    std::vector<std::array<ProjectedVertex, 3>> translucentTriangles_;
    std::vector<std::pair<ProjectedVertex, ProjectedVertex>>
        opaqueLines_;
    std::vector<std::pair<ProjectedVertex, ProjectedVertex>>
        translucentLines_;

    [[nodiscard]] bool ensureTexture(int width, int height) {
        if (texture_
            && textureWidth_ == width
            && textureHeight_ == height) {
            return true;
        }
        if (texture_) {
            SDL_DestroyTexture(texture_);
            texture_ = nullptr;
        }
        texture_ = SDL_CreateTexture(
            renderer_, SDL_PIXELFORMAT_RGBA32,
            SDL_TEXTUREACCESS_STREAMING, width, height);
        if (!texture_) return false;
        // The CPU compositor has already blended every surface onto an opaque background.
        SDL_SetTextureBlendMode(texture_, SDL_BLENDMODE_NONE);
        SDL_SetTextureScaleMode(texture_, SDL_SCALEMODE_LINEAR);
        textureWidth_ = width;
        textureHeight_ = height;
        lastFrameVersion_ = 0;
        return true;
    }

    [[nodiscard]] static CameraVertex toCamera(
        const lumen::EditorSceneVertex& vertex,
        const lumen::EditorCameraBasis& basis) {
        const lumen::Vec3 relative{
            static_cast<double>(vertex.x),
            static_cast<double>(vertex.y),
            static_cast<double>(vertex.z),
        };
        return {
            static_cast<float>(lumen::dot(relative, basis.right)),
            static_cast<float>(lumen::dot(relative, basis.up)),
            static_cast<float>(lumen::dot(relative, basis.forward)),
            vertex.color,
        };
    }

    [[nodiscard]] static lumen::EditorRgba interpolateColor(
        lumen::EditorRgba first,
        lumen::EditorRgba second,
        float amount) {
        const auto channel = [amount](
            std::uint8_t start,
            std::uint8_t end) {
            return static_cast<std::uint8_t>(std::clamp(
                std::lround(
                    static_cast<float>(start)
                    + (static_cast<float>(end)
                       - static_cast<float>(start)) * amount),
                0L, 255L));
        };
        return {
            channel(first.r, second.r),
            channel(first.g, second.g),
            channel(first.b, second.b),
            channel(first.a, second.a),
        };
    }

    [[nodiscard]] static CameraVertex interpolate(
        const CameraVertex& first,
        const CameraVertex& second,
        float amount) {
        return {
            first.x + (second.x - first.x) * amount,
            first.y + (second.y - first.y) * amount,
            first.z + (second.z - first.z) * amount,
            interpolateColor(first.color, second.color, amount),
        };
    }

    static void clipPolygon(
        const std::vector<CameraVertex>& input,
        float plane,
        bool keepGreater,
        std::vector<CameraVertex>& result) {
        result.clear();
        if (input.empty()) return;
        const auto inside = [plane, keepGreater](
            const CameraVertex& vertex) {
            return keepGreater
                ? vertex.z >= plane : vertex.z <= plane;
        };
        result.reserve(input.size() + 1);
        CameraVertex previous = input.back();
        bool previousInside = inside(previous);
        for (const CameraVertex& current : input) {
            const bool currentInside = inside(current);
            if (currentInside != previousInside) {
                const float denominator = current.z - previous.z;
                if (std::abs(denominator) > 1e-8F) {
                    result.push_back(interpolate(
                        previous, current,
                        std::clamp(
                            (plane - previous.z) / denominator,
                            0.0F, 1.0F)));
                }
            }
            if (currentInside) result.push_back(current);
            previous = current;
            previousInside = currentInside;
        }
    }

    [[nodiscard]] static std::optional<
        std::pair<CameraVertex, CameraVertex>> clipLine(
        CameraVertex first,
        CameraVertex second,
        float nearPlane,
        float farPlane) {
        if ((first.z < nearPlane && second.z < nearPlane)
            || (first.z > farPlane && second.z > farPlane)) {
            return std::nullopt;
        }
        const auto clipEndpoint = [](
            CameraVertex& outside,
            const CameraVertex& inside,
            float plane) {
            const float denominator = inside.z - outside.z;
            if (std::abs(denominator) <= 1e-8F) return false;
            outside = interpolate(
                outside, inside,
                std::clamp(
                    (plane - outside.z) / denominator,
                    0.0F, 1.0F));
            return true;
        };
        if (first.z < nearPlane
            && !clipEndpoint(first, second, nearPlane)) {
            return std::nullopt;
        }
        if (second.z < nearPlane
            && !clipEndpoint(second, first, nearPlane)) {
            return std::nullopt;
        }
        if (first.z > farPlane
            && !clipEndpoint(first, second, farPlane)) {
            return std::nullopt;
        }
        if (second.z > farPlane
            && !clipEndpoint(second, first, farPlane)) {
            return std::nullopt;
        }
        return std::pair{first, second};
    }

    [[nodiscard]] static ProjectedVertex projectCamera(
        const CameraVertex& vertex,
        double focal,
        int width,
        int height) {
        if (vertex.z <= 0.0F) return {};
        const double x =
            static_cast<double>(width) * 0.5
            + static_cast<double>(vertex.x) * focal
                / static_cast<double>(vertex.z);
        const double y =
            static_cast<double>(height) * 0.5
            - static_cast<double>(vertex.y) * focal
                / static_cast<double>(vertex.z);
        constexpr double maximumProjectedCoordinate =
            static_cast<double>(std::numeric_limits<float>::max());
        if (!std::isfinite(x) || !std::isfinite(y)
            || std::abs(x) > maximumProjectedCoordinate
            || std::abs(y) > maximumProjectedCoordinate) {
            return {};
        }
        return {
            static_cast<float>(x),
            static_cast<float>(y),
            vertex.z,
            vertex.color,
            true,
        };
    }

    using Channels = std::array<float, 4>;

    [[nodiscard]] static Channels channels(const lumen::EditorRgba& color) {
        return {static_cast<float>(color.r), static_cast<float>(color.g),
                static_cast<float>(color.b), static_cast<float>(color.a)};
    }

    // Weighted colors are never negative. Adding a half in double precision is
    // exact, so truncation rounds like std::lround without a call per channel.
    [[nodiscard]] static lumen::EditorRgba perspectiveColor(
        const Channels& weighted, float reciprocalDepth) {
        std::array<std::uint8_t, 4> rounded{};
        for (std::size_t channel = 0; channel < rounded.size(); ++channel) {
            const float value = std::min(weighted[channel] / reciprocalDepth, 255.0F);
            rounded[channel] = static_cast<std::uint8_t>(static_cast<double>(value) + 0.5);
        }
        return {rounded[0], rounded[1], rounded[2], rounded[3]};
    }

    static void addWeighted(Channels& sum, float weight, const Channels& color, float depth) {
        for (std::size_t channel = 0; channel < sum.size(); ++channel) {
            sum[channel] += weight * color[channel] / depth;
        }
    }

    struct Edge {
        double originX;
        double originY;
        double dx;
        double dy;
        double sign;

        // The term shared by every sample of a row.
        [[nodiscard]] double row(double y) const { return (y - originY) * dx; }
        [[nodiscard]] double at(double x, double rowTerm) const {
            return sign * ((x - originX) * dy - rowTerm);
        }
    };

    void rasterizeTriangle(
        const std::array<ProjectedVertex, 3>& triangle,
        bool writeDepth) {
        if (triangle[0].color.a == 0 && triangle[1].color.a == 0
            && triangle[2].color.a == 0) return;
        const auto makeEdge = [](
            const ProjectedVertex& first,
            const ProjectedVertex& second) {
            // A shared edge must use identical arithmetic in both directions.
            // Different origins can otherwise round both directed values
            // positive and double-blend even with a half-open coverage rule.
            const bool reversed = first.x > second.x
                || (first.x == second.x && first.y > second.y);
            const auto& start = reversed ? second : first;
            const auto& end = reversed ? first : second;
            const double originX = start.x;
            const double originY = start.y;
            const double dx = static_cast<double>(end.x) - originX;
            const double dy = static_cast<double>(end.y) - originY;
            const double sign = reversed ? -1.0 : 1.0;
            return Edge{originX, originY, dx, dy, sign};
        };
        const std::array edges{
            makeEdge(triangle[1], triangle[2]),
            makeEdge(triangle[2], triangle[0]),
            makeEdge(triangle[0], triangle[1]),
        };
        const double area = edges[2].at(triangle[2].x, edges[2].row(triangle[2].y));
        if (!std::isfinite(area) || std::abs(area) < 1e-6) return;
        // Give each shared edge to exactly one triangle, including when a
        // translucent polygon is split into a fan. Inclusive edges blend
        // the same surface twice along its triangulation seams.
        const auto ownsEdge = [area](
            const ProjectedVertex& first,
            const ProjectedVertex& second) {
            const float dx = area > 0.0F
                ? second.x - first.x : first.x - second.x;
            const float dy = area > 0.0F
                ? second.y - first.y : first.y - second.y;
            return dy > 0.0F || (dy == 0.0F && dx < 0.0F);
        };
        const std::array<bool, 3> inclusiveEdges{
            ownsEdge(triangle[1], triangle[2]),
            ownsEdge(triangle[2], triangle[0]),
            ownsEdge(triangle[0], triangle[1]),
        };
        const float rawMinimumX = std::min({
            triangle[0].x, triangle[1].x, triangle[2].x,
        });
        const float rawMaximumX = std::max({
            triangle[0].x, triangle[1].x, triangle[2].x,
        });
        const float rawMinimumY = std::min({
            triangle[0].y, triangle[1].y, triangle[2].y,
        });
        const float rawMaximumY = std::max({
            triangle[0].y, triangle[1].y, triangle[2].y,
        });
        const float viewportMaximumX =
            static_cast<float>(renderedWidth_ - 1);
        const float viewportMaximumY =
            static_cast<float>(renderedHeight_ - 1);
        if (rawMaximumX < 0.0F
            || rawMinimumX > viewportMaximumX
            || rawMaximumY < 0.0F
            || rawMinimumY > viewportMaximumY) {
            return;
        }
        // Clamp in floating point before converting. A side-frustum-adjacent
        // primitive can project far beyond the integer range even though only
        // a small part of it intersects the viewport.
        const int minimumX = static_cast<int>(std::floor(
            std::clamp(rawMinimumX, 0.0F, viewportMaximumX)));
        const int maximumX = static_cast<int>(std::ceil(
            std::clamp(rawMaximumX, 0.0F, viewportMaximumX)));
        const int minimumY = static_cast<int>(std::floor(
            std::clamp(rawMinimumY, 0.0F, viewportMaximumY)));
        const int maximumY = static_cast<int>(std::ceil(
            std::clamp(rawMaximumY, 0.0F, viewportMaximumY)));
        const bool flat = triangle[0].color == triangle[1].color
            && triangle[0].color == triangle[2].color;
        const bool flatOpaque = flat && writeDepth && triangle[0].color.a == 255;
        const std::uint32_t flatPacked = flatOpaque ? lumen::packEditorRgba(triangle[0].color) : 0U;
        const double inverseArea = 1.0 / area;
        const std::array<float, 3> invDepths{
            1.0F / triangle[0].depth,
            1.0F / triangle[1].depth,
            1.0F / triangle[2].depth,
        };
        std::array<Channels, 3> scaledColors{};
        if (!flat) {
            for (std::size_t i = 0; i < 3; ++i) {
                const Channels c = channels(triangle[i].color);
                const float invD = invDepths[i];
                scaledColors[i] = {c[0] * invD, c[1] * invD, c[2] * invD, c[3] * invD};
            }
        }
        for (int y = minimumY; y <= maximumY; ++y) {
            const float sampleY = static_cast<float>(y) + 0.5F;
            const std::array rows{
                edges[0].row(sampleY), edges[1].row(sampleY), edges[2].row(sampleY),
            };
            // Skip the parts of the bounding box outside each edge. The extra
            // pixel on either side leaves the coverage decision to the exact
            // test below, which shared edges depend on.
            double firstX = minimumX;
            double lastX = maximumX;
            for (std::size_t index = 0; index < edges.size(); ++index) {
                const Edge& edge = edges[index];
                if (edge.dy == 0.0) continue;
                const double crossing = edge.originX + rows[index] / edge.dy;
                if ((edge.sign * edge.dy > 0.0) == (area > 0.0)) {
                    firstX = std::max(firstX, std::floor(crossing) - 1.0);
                } else {
                    lastX = std::min(lastX, std::ceil(crossing) + 1.0);
                }
            }
            if (!(firstX <= lastX)) continue;
            const int startX = std::max(0, static_cast<int>(firstX));
            const int endX = std::min(renderedWidth_ - 1, static_cast<int>(lastX));
            const std::size_t rowOffset =
                static_cast<std::size_t>(y) * static_cast<std::size_t>(renderedWidth_);
            for (int x = startX; x <= endX; ++x) {
                const float sampleX = static_cast<float>(x) + 0.5F;
                const double weight0 = edges[0].at(sampleX, rows[0]) * inverseArea;
                const double weight1 = edges[1].at(sampleX, rows[1]) * inverseArea;
                const double weight2 = edges[2].at(sampleX, rows[2]) * inverseArea;
                if (weight0 < 0.0
                    || weight1 < 0.0
                    || weight2 < 0.0
                    || (weight0 == 0.0 && !inclusiveEdges[0])
                    || (weight1 == 0.0 && !inclusiveEdges[1])
                    || (weight2 == 0.0 && !inclusiveEdges[2])) {
                    continue;
                }
                const float w0 = static_cast<float>(weight0);
                const float w1 = static_cast<float>(weight1);
                const float w2 = static_cast<float>(weight2);
                const float reciprocalDepth =
                    w0 * invDepths[0] + w1 * invDepths[1] + w2 * invDepths[2];
                if (reciprocalDepth <= 0.0F) continue;
                const float pixelDepth = 1.0F / reciprocalDepth;
                if (flatOpaque) {
                    const std::size_t idx = rowOffset + static_cast<std::size_t>(x);
                    if (pixelDepth < depth_[idx]) {
                        depth_[idx] = pixelDepth;
                        pixels_[idx] = flatPacked;
                    }
                    continue;
                }
                writePixel(
                    x, y, pixelDepth, writeDepth,
                    [&] {
                        if (flat) return triangle[0].color;
                        const Channels weighted{
                            w0 * scaledColors[0][0] + w1 * scaledColors[1][0] + w2 * scaledColors[2][0],
                            w0 * scaledColors[0][1] + w1 * scaledColors[1][1] + w2 * scaledColors[2][1],
                            w0 * scaledColors[0][2] + w1 * scaledColors[1][2] + w2 * scaledColors[2][2],
                            w0 * scaledColors[0][3] + w1 * scaledColors[1][3] + w2 * scaledColors[2][3],
                        };
                        return perspectiveColor(weighted, reciprocalDepth);
                    });
            }
        }
    }

    void rasterizeLine(
        const ProjectedVertex& first,
        const ProjectedVertex& second,
        bool writeDepth) {
        if (first.color.a == 0 && second.color.a == 0) return;
        const float spanX = second.x - first.x;
        const float spanY = second.y - first.y;
        if (!std::isfinite(spanX) || !std::isfinite(spanY)) return;
        float startAmount = 0.0F;
        float endAmount = 1.0F;
        const auto clipBoundary =
            [&](float direction, float distance) {
                if (std::abs(direction) <= 1e-8F) {
                    return distance >= 0.0F;
                }
                const float amount = distance / direction;
                if (direction < 0.0F) {
                    startAmount = std::max(startAmount, amount);
                } else {
                    endAmount = std::min(endAmount, amount);
                }
                return startAmount <= endAmount;
            };
        const float maximumX =
            static_cast<float>(renderedWidth_ - 1);
        const float maximumY =
            static_cast<float>(renderedHeight_ - 1);
        if (!clipBoundary(-spanX, first.x)
            || !clipBoundary(spanX, maximumX - first.x)
            || !clipBoundary(-spanY, first.y)
            || !clipBoundary(spanY, maximumY - first.y)) {
            return;
        }
        startAmount = std::clamp(startAmount, 0.0F, 1.0F);
        endAmount = std::clamp(endAmount, startAmount, 1.0F);
        const bool flat = first.color == second.color;
        const Channels firstColor = channels(first.color);
        const Channels secondColor = channels(second.color);
        const float visibleFraction = endAmount - startAmount;
        const int steps = std::max(
            1, static_cast<int>(std::ceil(
                std::max(
                    std::abs(spanX) * visibleFraction,
                    std::abs(spanY) * visibleFraction))));
        for (int step = 0; step <= steps; ++step) {
            const float amount = std::lerp(
                startAmount,
                endAmount,
                static_cast<float>(step)
                    / static_cast<float>(steps));
            const int x = static_cast<int>(std::lround(
                first.x + spanX * amount));
            const int y = static_cast<int>(std::lround(
                first.y + spanY * amount));
            const float reciprocalDepth =
                (1.0F - amount) / first.depth
                + amount / second.depth;
            if (reciprocalDepth <= 0.0F) continue;
            writePixel(
                x, y, 1.0F / reciprocalDepth - 0.0005F, writeDepth,
                [&] {
                    if (flat) return first.color;
                    Channels weighted{};
                    addWeighted(weighted, 1.0F - amount, firstColor, first.depth);
                    addWeighted(weighted, amount, secondColor, second.depth);
                    return perspectiveColor(weighted, reciprocalDepth);
                });
        }
    }

    void writePixel(
        int x,
        int y,
        float depth,
        bool writeDepth,
        auto shade) {
        if (x < 0 || y < 0
            || x >= renderedWidth_ || y >= renderedHeight_) {
            return;
        }
        const std::size_t index =
            static_cast<std::size_t>(y)
                * static_cast<std::size_t>(renderedWidth_)
            + static_cast<std::size_t>(x);
        if (depth >= depth_[index]) return;
        const lumen::EditorRgba color = shade();
        if (color.a == 0) return;
        if (writeDepth) depth_[index] = depth;
        if (color.a == 255) {
            pixels_[index] = lumen::packEditorRgba(color);
            return;
        }
        const std::uint32_t packed = pixels_[index];
        const lumen::EditorRgba destination{
            static_cast<std::uint8_t>(packed & 0xffU),
            static_cast<std::uint8_t>((packed >> 8U) & 0xffU),
            static_cast<std::uint8_t>((packed >> 16U) & 0xffU),
            static_cast<std::uint8_t>((packed >> 24U) & 0xffU),
        };
        // Round to nearest. A sum of whole channel products divided by 255
        // can never land halfway between two values.
        const unsigned alpha = color.a;
        const auto blend = [alpha](unsigned source, unsigned target) {
            return static_cast<std::uint8_t>(
                (source * alpha + target * (255U - alpha) + 127U) / 255U);
        };
        pixels_[index] = lumen::packEditorRgba({
            blend(color.r, destination.r),
            blend(color.g, destination.g),
            blend(color.b, destination.b),
            blend(255U, destination.a),
        });
    }
};

enum class DialogOperation {
    None,
    Open,
    SaveAs,
    ExportDraft,
};

enum class DeferredFileAction {
    None,
    NewLayout,
    NewEmptyLayout,
    OpenLayout,
    RecoverLayout,
    CloseEditor,
};

struct DialogMailbox {
    std::mutex mutex;
    DialogOperation operation{DialogOperation::None};
    bool completed{};
    std::optional<std::filesystem::path> path;
    // SDL's dialogs are asynchronous on some platforms. Keep the storage
    // backing default_location alive until the callback has completed.
    std::string defaultLocation;
    std::string error;
};

std::filesystem::path pathFromUtf8(const char* text) {
    if (!text) return {};
    const auto* first = reinterpret_cast<const char8_t*>(text);
    return std::filesystem::path(std::u8string(first));
}

using lumen::detail::pathToUtf8;

void SDLCALL dialogCallback(
    void* userData,
    const char* const* fileList,
    int) {
    auto& mailbox = *static_cast<DialogMailbox*>(userData);
    std::lock_guard lock(mailbox.mutex);
    mailbox.completed = true;
    mailbox.path.reset();
    mailbox.error.clear();
    if (!fileList) {
        mailbox.error = SDL_GetError();
    } else if (fileList[0]) {
        mailbox.path = pathFromUtf8(fileList[0]);
    }
}

struct CommandLine {
    bool graphicsInfo{};
    bool smokeTest{};
    bool workspaceSmokeTest{};
    bool startupSmokeTest{};
    bool runtimeSmokeTest{};
    bool sightSmokeTest{};
    bool managedSaveSmokeTest{};
    std::optional<lumen::GraphicsBackend> backendOverride;
    std::optional<std::filesystem::path> worldPath;
    std::optional<lumen::EditorManagedTarget> managedTarget;

    [[nodiscard]] bool interactive() const {
        return !graphicsInfo && !smokeTest && !workspaceSmokeTest
            && !runtimeSmokeTest && !managedSaveSmokeTest;
    }
};

CommandLine parseCommandLine(int argc, char** argv) {
    CommandLine result;
    std::optional<std::string> homeId;
    std::optional<std::string> endpoint;
    const auto nextValue = [&](int& index, std::string_view option) {
        if (index + 1 >= argc) {
            throw std::invalid_argument(
                std::string(option) + " requires a value");
        }
        const std::string value(argv[++index]);
        if (value.empty() || value.starts_with("--")) {
            throw std::invalid_argument(
                std::string(option) + " requires a value");
        }
        return value;
    };
    const auto assignOnce = [](
        std::optional<std::string>& destination,
        std::string value,
        std::string_view option) {
        if (destination) {
            throw std::invalid_argument(
                std::string(option) + " may be specified only once");
        }
        destination = std::move(value);
    };
    for (int index = 1; index < argc; ++index) {
        const std::string_view argument(argv[index]);
        if (argument == "--graphics-info") {
            result.graphicsInfo = true;
        } else if (argument == "--smoke-test") {
            result.smokeTest = true;
        } else if (argument == "--workspace-smoke-test" || argument == "--startup-smoke-test") {
            result.workspaceSmokeTest = true;
            result.startupSmokeTest = argument == "--startup-smoke-test";
        } else if (argument == "--runtime-smoke-test" || argument == "--sight-smoke-test") {
            result.runtimeSmokeTest = true;
            result.sightSmokeTest = argument == "--sight-smoke-test";
        } else if (argument == "--managed-save-smoke-test") {
            result.managedSaveSmokeTest = true;
        } else if (argument == "--renderer=portable") {
            result.backendOverride = lumen::GraphicsBackend::Portable;
        } else if (argument == "--renderer=vulkan") {
            result.backendOverride = lumen::GraphicsBackend::Vulkan;
        } else if (argument == "--renderer=auto") {
            result.backendOverride = lumen::GraphicsBackend::Auto;
        } else if (argument == "--home") {
            assignOnce(
                homeId, nextValue(index, "--home"), "--home");
        } else if (argument.starts_with("--home=")) {
            assignOnce(
                homeId,
                std::string(argument.substr(
                    std::string_view("--home=").size())),
                "--home");
        } else if (argument == "--endpoint") {
            assignOnce(
                endpoint, nextValue(index, "--endpoint"), "--endpoint");
        } else if (argument.starts_with("--endpoint=")) {
            assignOnce(
                endpoint,
                std::string(argument.substr(
                    std::string_view("--endpoint=").size())),
                "--endpoint");
        } else if (argument == "--world") {
            if (result.worldPath) {
                throw std::invalid_argument(
                    "--world may be specified only once");
            }
            result.worldPath =
                std::filesystem::path(nextValue(index, "--world"));
        } else if (
            argument.starts_with("--token")
            || argument.starts_with("--password")
            || argument.starts_with("--credential")) {
            throw std::invalid_argument(
                "Credentials must come from secure storage, never argv");
        } else {
            throw std::invalid_argument(
                "Unknown editor option: " + std::string(argument));
        }
    }
    if (homeId.has_value() != endpoint.has_value()) {
        throw std::invalid_argument(
            "--home and --endpoint must be provided together");
    }
    if (homeId) {
        result.managedTarget = lumen::validateEditorManagedTarget(
            std::move(*homeId), std::move(*endpoint));
    }
    if (result.managedTarget && result.worldPath) {
        throw std::invalid_argument(
            "--world cannot be combined with managed --home routing");
    }
    if ((result.runtimeSmokeTest || result.managedSaveSmokeTest)
        && !result.managedTarget) {
        throw std::invalid_argument(
            "managed smoke tests require --home and --endpoint");
    }
    return result;
}

using lumen::detail::JsonValue;
using lumen::detail::JsonParser;

const JsonValue* jsonField(
    const JsonValue& value,
    std::initializer_list<std::string_view> names) {
    const JsonValue::Object* object = value.object();
    if (!object) return nullptr;
    for (const std::string_view name : names) {
        const auto found = object->find(std::string(name));
        if (found != object->end()) return &found->second;
    }
    return nullptr;
}

JsonValue* jsonField(
    JsonValue& value,
    std::initializer_list<std::string_view> names) {
    JsonValue::Object* object = value.object();
    if (!object) return nullptr;
    for (const std::string_view name : names) {
        const auto found = object->find(std::string(name));
        if (found != object->end()) return &found->second;
    }
    return nullptr;
}

std::string jsonString(
    const JsonValue& value,
    std::initializer_list<std::string_view> names,
    std::string fallback = {}) {
    const JsonValue* field = jsonField(value, names);
    if (!field) return fallback;
    if (const auto* text = std::get_if<std::string>(&field->value)) {
        return *text;
    }
    return fallback;
}

bool jsonBool(
    const JsonValue& value,
    std::initializer_list<std::string_view> names,
    bool fallback = false) {
    const JsonValue* field = jsonField(value, names);
    if (!field) return fallback;
    if (const auto* result = std::get_if<bool>(&field->value)) {
        return *result;
    }
    return fallback;
}

double jsonNumber(
    const JsonValue& value,
    std::initializer_list<std::string_view> names,
    double fallback = 0.0) {
    const JsonValue* field = jsonField(value, names);
    if (!field) return fallback;
    if (const auto* result = std::get_if<double>(&field->value)) {
        return *result;
    }
    return fallback;
}

const JsonValue::Array& jsonArray(
    const JsonValue& value,
    std::initializer_list<std::string_view> names) {
    static const JsonValue::Array empty;
    const JsonValue* field = jsonField(value, names);
    if (!field) return empty;
    const JsonValue::Array* result = field->array();
    return result ? *result : empty;
}

std::uint64_t checkedRuntimeCount(double value) {
    if (!std::isfinite(value) || value < 0.0
        || value > 9'007'199'254'740'991.0 || std::floor(value) != value) {
        throw std::runtime_error("Runtime counters must be nonnegative safe integers");
    }
    return static_cast<std::uint64_t>(value);
}

std::optional<bool> jsonFlag(
    const JsonValue& value, std::initializer_list<std::string_view> names) {
    const JsonValue* field = jsonField(value, names);
    if (field) {
        if (const auto* flag = std::get_if<bool>(&field->value)) return *flag;
    }
    return std::nullopt;
}

std::optional<std::uint64_t> jsonCounter(
    const JsonValue& value, std::initializer_list<std::string_view> names) {
    const JsonValue* field = jsonField(value, names);
    if (field) {
        if (const auto* number = std::get_if<double>(&field->value)) {
            return checkedRuntimeCount(*number);
        }
    }
    return std::nullopt;
}

std::optional<std::int64_t> observationUnixMs(
    const JsonValue& value, std::initializer_list<std::string_view> names) {
    if (const auto stamp = jsonCounter(value, names)) return static_cast<std::int64_t>(*stamp);
    // Hosted JSON is UTC ISO-8601 with either whole seconds or three fractional digits.
    const auto text = jsonString(value, names);
    if ((text.size() != 20 && text.size() != 24) || text.back() != 'Z'
        || text[4] != '-' || text[7] != '-' || text[10] != 'T' || text[13] != ':' || text[16] != ':'
        || (text.size() == 24 && text[19] != '.')) return std::nullopt;
    const auto number = [&](std::size_t start, std::size_t width = 2) {
        unsigned result{};
        const auto* end = text.data() + start + width;
        const auto converted = std::from_chars(text.data() + start, end, result);
        return converted.ec == std::errc{} && converted.ptr == end ? result : 10'000U;
    };
    const std::chrono::year_month_day date{
        std::chrono::year{static_cast<int>(number(0, 4))}, std::chrono::month{number(5)}, std::chrono::day{number(8)}};
    const auto hour = number(11), minute = number(14), second = number(17);
    const auto fraction = text.size() == 24 ? number(20, 3) : 0U;
    if (!date.ok() || number(0, 4) > 9999 || number(8) > 31 || hour > 23 || minute > 59 || second > 59
        || fraction > 999) {
        return std::nullopt;
    }
    const auto time = std::chrono::sys_days{date} + std::chrono::hours{hour} + std::chrono::minutes{minute}
        + std::chrono::seconds{second} + std::chrono::milliseconds{fraction};
    return time.time_since_epoch().count();
}

std::string observationTime(
    const JsonValue& value, std::initializer_list<std::string_view> names) {
    // The edge supplies Unix milliseconds. Hosted JSON already carries UTC.
    if (const auto unixMs = jsonCounter(value, names)) {
        return lumen::editorObservationTime(static_cast<std::int64_t>(*unixMs));
    }
    return jsonString(value, names);
}

void appendJsonString(std::ostringstream& output, std::string_view value) {
    constexpr char digits[] = "0123456789ABCDEF";
    output << '"';
    for (const char raw : value) {
        const auto character = static_cast<unsigned char>(raw);
        switch (character) {
        case '"': output << "\\\""; break;
        case '\\': output << "\\\\"; break;
        case '\b': output << "\\b"; break;
        case '\f': output << "\\f"; break;
        case '\n': output << "\\n"; break;
        case '\r': output << "\\r"; break;
        case '\t': output << "\\t"; break;
        default:
            if (character < 0x20U) {
                output << "\\u00"
                       << digits[character >> 4U]
                       << digits[character & 0x0FU];
            } else {
                output << static_cast<char>(character);
            }
        }
    }
    output << '"';
}

void appendJson(std::ostringstream& output, const JsonValue& value) {
    std::visit(
        [&](const auto& typed) {
            using Value = std::decay_t<decltype(typed)>;
            if constexpr (std::is_same_v<Value, std::nullptr_t>) {
                output << "null";
            } else if constexpr (std::is_same_v<Value, bool>) {
                output << (typed ? "true" : "false");
            } else if constexpr (std::is_same_v<Value, double>) {
                output << std::setprecision(17) << typed;
            } else if constexpr (std::is_same_v<Value, std::string>) {
                appendJsonString(output, typed);
            } else if constexpr (
                std::is_same_v<Value, JsonValue::Array>) {
                output << '[';
                for (std::size_t index = 0;
                     index < typed.size(); ++index) {
                    if (index != 0) output << ',';
                    appendJson(output, typed[index]);
                }
                output << ']';
            } else {
                output << '{';
                std::size_t index{};
                for (const auto& [key, member] : typed) {
                    if (index++ != 0) output << ',';
                    appendJsonString(output, key);
                    output << ':';
                    appendJson(output, member);
                }
                output << '}';
            }
        },
        value.value);
}

lumen::EditorCameraHealth decodeCameraHealth(std::string_view value) {
    if (value == "discovering") {
        return lumen::EditorCameraHealth::Discovering;
    }
    if (value == "connecting") {
        return lumen::EditorCameraHealth::Connecting;
    }
    if (value == "online") {
        return lumen::EditorCameraHealth::Online;
    }
    if (value == "degraded") {
        return lumen::EditorCameraHealth::Degraded;
    }
    if (value == "auth_error") {
        return lumen::EditorCameraHealth::AuthenticationError;
    }
    return value == "offline" ? lumen::EditorCameraHealth::Offline
                              : lumen::EditorCameraHealth::Unknown;
}

lumen::LightState decodeZoneTransition(std::string_view value) {
    if (value == "turning_on" || value == "pending_on") {
        return lumen::LightState::PendingOn;
    }
    if (value == "on") return lumen::LightState::On;
    if (value == "pending_off") return lumen::LightState::PendingOff;
    return lumen::LightState::Off;
}

lumen::ActivationReason decodeActivationReason(std::string_view value) {
    if (value == "direct_visibility") {
        return lumen::ActivationReason::DirectVisibility;
    }
    if (value == "blind_occupancy") {
        return lumen::ActivationReason::BlindOccupancy;
    }
    if (value == "manual_override") {
        return lumen::ActivationReason::ManualOverride;
    }
    return lumen::ActivationReason::None;
}

lumen::ReportedLightState decodeReportedLight(std::string_view value) {
    if (value == "on") return lumen::ReportedLightState::On;
    if (value == "off") return lumen::ReportedLightState::Off;
    if (value == "unavailable") {
        return lumen::ReportedLightState::Unavailable;
    }
    return lumen::ReportedLightState::Unknown;
}

lumen::AutomationMode decodeAutomationMode(std::string_view value) {
    if (value == "forced_on") return lumen::AutomationMode::ForcedOn;
    if (value == "forced_off") return lumen::AutomationMode::ForcedOff;
    if (value == "external_override") {
        return lumen::AutomationMode::ExternalOverride;
    }
    return lumen::AutomationMode::Auto;
}

std::shared_ptr<const lumen::EditorLiveRuntimeSnapshot>
decodeRuntimeSnapshot(
    std::string_view payload,
    const std::string& expectedHomeId) {
    const JsonValue envelope = JsonParser(payload).parse();
    const JsonValue* snapshot = jsonField(envelope, {"snapshot"});
    if (!snapshot) snapshot = &envelope;
    const JsonValue* home = jsonField(*snapshot, {"home"});
    auto result =
        std::make_shared<lumen::EditorLiveRuntimeSnapshot>();
    result->homeId = jsonString(
        *snapshot, {"home_id", "homeId"});
    if (result->homeId.empty() && home) {
        result->homeId =
            jsonString(*home, {"id", "home_id", "homeId"});
    }
    if (result->homeId.empty() || result->homeId != expectedHomeId
        || (home && jsonString(*home, {"id", "home_id", "homeId"}, expectedHomeId) != expectedHomeId)) {
        throw std::runtime_error(
            "Runtime snapshot belongs to a different home");
    }
    const auto revision = [&](std::initializer_list<std::string_view>
                                  names) {
        const JsonValue* field = jsonField(*snapshot, names);
        if (!field && home) field = jsonField(*home, names);
        if (!field) return std::uint64_t{0};
        const double* number = std::get_if<double>(&field->value);
        if (!number) throw std::runtime_error("Runtime revision must be numeric");
        const double value = *number;
        return checkedRuntimeCount(value);
    };
    result->worldRevision =
        revision({"world_revision", "worldRevision"});
    result->configRevision =
        revision({"config_revision", "configRevision"});
    result->eventSequence =
        revision({"event_sequence", "eventSequence"});
    result->lifecycle = jsonString(*snapshot, {"lifecycle"});
    if (result->lifecycle.empty() && home) {
        result->lifecycle =
            jsonString(*home, {"lifecycle"}, "draft");
    }
    if (result->lifecycle.empty()) result->lifecycle = "draft";
    const JsonValue& receipt =
        home && !jsonField(*snapshot, {"applied_lifecycle", "appliedLifecycle", "lifecycle_status", "lifecycleStatus"})
            ? *home : *snapshot;
    result->appliedLifecycle = jsonString(receipt, {"applied_lifecycle", "appliedLifecycle"});
    result->appliedConfigRevision = jsonCounter(receipt, {"applied_config_revision", "appliedConfigRevision"});
    result->lifecycleStatus = jsonString(receipt, {"lifecycle_status", "lifecycleStatus"});
    result->lifecycleError = jsonString(receipt, {"lifecycle_error", "lifecycleError"});
    result->cloudReachable = true;
    if (const JsonValue* edge = jsonField(*snapshot, {"edge"})) {
        const std::string state =
            jsonString(*edge, {"state"});
        result->edgeReachable =
            state == "online" || jsonBool(*edge, {"online"});
        result->leaseExpiresAtUnixMs = observationUnixMs(*edge, {"lease_expires_at", "leaseExpiresAt"});
    } else {
        result->cloudReachable = jsonBool(
            *snapshot,
            {"connected_to_cloud", "connectedToCloud"});
        result->edgeReachable = jsonBool(
            *snapshot, {"active_lease", "activeLease"});
        if (result->edgeReachable && result->appliedLifecycle.empty()) {
            // A direct active-writer runtime reports its own effective mode.
            result->appliedLifecycle = result->lifecycle;
            result->appliedConfigRevision = result->configRevision;
            result->lifecycleStatus = "local";
        }
    }
    const auto checkScope = [&](const JsonValue& record) {
        if (jsonString(record, {"home_id", "homeId"}, expectedHomeId) != expectedHomeId) {
            throw std::runtime_error("Runtime record belongs to a different home");
        }
    };

    for (const JsonValue& value :
         jsonArray(*snapshot, {"cameras"})) {
        checkScope(value);
        lumen::EditorLiveCameraState camera;
        camera.id = jsonString(value, {"id"});
        if (camera.id.empty()) continue;
        camera.displayName =
            jsonString(value, {"name", "display_name", "displayName"});
        camera.health = decodeCameraHealth(jsonString(value, {"state"}));
        camera.calibrated =
            jsonBool(value, {"calibrated"});
        if (const JsonValue* error = jsonField(
                value,
                {"reprojection_error", "reprojectionError", "reprojection_error_pixels", "reprojectionErrorPixels"})) {
            if (const auto* number =
                    std::get_if<double>(&error->value)) {
                camera.reprojectionErrorPixels = *number;
            }
        }
        camera.cloudInferenceEnabled = jsonFlag(value, {
            "cloud_inference_enabled", "cloudInferenceEnabled", "cloud_fallback_allowed", "cloudFallbackAllowed"});
        camera.cloudInferenceActive = jsonFlag(value, {
            "cloud_inference_active", "cloudInferenceActive", "cloud_fallback_active", "cloudFallbackActive"});
        camera.eyeCalibrated = jsonFlag(value, {"eye_calibrated", "eyeCalibrated"});
        camera.healthObservedAtUnixMs = observationUnixMs(
            value, {"last_health_at", "lastHealthAt", "observed_at", "observedAt"});
        camera.lastFrameAt = observationTime(value, {"last_frame_at", "lastFrameAt"});
        camera.calibrationStatus = jsonString(value, {"calibration_status", "calibrationStatus"});
        camera.calibrationError = jsonString(value, {"calibration_error", "calibrationError"});
        result->cameras.push_back(std::move(camera));
    }

    for (const JsonValue& value :
         jsonArray(*snapshot, {"occupancy", "sections"})) {
        checkScope(value);
        lumen::EditorLiveSectionState section;
        section.id = jsonString(
            value, {"section_id", "sectionId", "id"});
        if (section.id.empty()) continue;
        section.displayName =
            jsonString(value, {"name", "display_name", "displayName"});
        section.kind = jsonBool(value, {"outdoor"})
                || jsonString(value, {"kind", "classification"}) == "outdoor_property"
            ? lumen::SectionKind::OutdoorProperty : lumen::SectionKind::Indoor;
        section.inferredOccupancyEnabled = jsonFlag(
            value, {"inferred_occupancy_enabled", "inferredOccupancyEnabled"});
        const auto coverage = jsonString(value, {"coverage"});
        if (coverage == "blind") section.coverage = lumen::SectionCoverage::Blind;
        if (coverage == "partial") section.coverage = lumen::SectionCoverage::Partial;
        if (coverage == "covered") section.coverage = lumen::SectionCoverage::Covered;
        section.occupancyCount = static_cast<std::size_t>(checkedRuntimeCount(
            jsonNumber(value, {"count", "occupancy_count", "occupancyCount"})));
        section.uncertainCount = jsonCounter(value, {"uncertain_count", "uncertainCount"});
        if (section.uncertainCount.value_or(0) > section.occupancyCount) {
            throw std::runtime_error("Uncertain occupancy exceeds the section count");
        }
        section.coverageUncertain = jsonFlag(value, {"coverage_uncertain", "coverageUncertain"});
        const auto confidence = jsonString(value, {"confidence"});
        if (confidence == "uncertain") section.uncertain = true;
        if (confidence == "confirmed") section.uncertain = false;
        result->sections.push_back(std::move(section));
    }

    for (const JsonValue& value :
         jsonArray(*snapshot, {"zones"})) {
        checkScope(value);
        lumen::EditorLiveZoneState zone;
        zone.id = jsonString(value, {"id"});
        if (zone.id.empty()) continue;
        zone.transition = decodeZoneTransition(
            jsonString(value, {"transition"}, "off"));
        zone.active = jsonBool(value, {"active"});
        for (const JsonValue& reason :
             jsonArray(value, {"reasons"})) {
            if (const auto* text =
                    std::get_if<std::string>(&reason.value)) {
                const lumen::ActivationReason decoded =
                    decodeActivationReason(*text);
                if (decoded != lumen::ActivationReason::None) {
                    zone.reasons.push_back(decoded);
                }
            }
        }
        result->zones.push_back(std::move(zone));
    }

    for (const JsonValue& value :
         jsonArray(*snapshot, {"lights"})) {
        checkScope(value);
        lumen::EditorLiveLightState light;
        light.id = jsonString(value, {"id"});
        if (light.id.empty()) continue;
        light.displayName =
            jsonString(value, {"display_name", "displayName", "name"});
        light.entityId = jsonString(value, {"entity_id", "entityId"});
        light.desiredOn =
            jsonBool(value, {"desired_on", "desiredOn"});
        light.reported = decodeReportedLight(jsonString(
            value,
            {"reported_state", "reportedState", "reported"},
            "unknown"));
        light.connected = jsonBool(value, {"connected"});
        light.overrideMode = decodeAutomationMode(jsonString(
            value,
            {"override_mode", "overrideMode", "automation_mode",
             "automationMode"},
            "auto"));
        light.lastReason = decodeActivationReason(jsonString(
            value, {"last_reason", "lastReason"}));
        light.observedAt = observationTime(
            value, {"observed_at", "observedAt"});
        result->lights.push_back(std::move(light));
    }

    // Host runtime messages never convey track identities or coordinates.
    // A separate opt-in local feed carries anonymous zone evidence.
    return result;
}

// Keep the desktop, its child editor and all recovery data on one channel.
std::filesystem::path desktopProfile(
    std::filesystem::path root,
    bool nightly = environment("LUMEN_RELEASE_CHANNEL") == "nightly") {
    if (nightly) {
        root /= "nightly";
    }
    return root;
}

std::filesystem::path cliSessionPath() {
    const std::string overridePath =
        environment("LUMEN_SESSION_FILE");
    if (!overridePath.empty()) {
        return std::filesystem::path(overridePath);
    }
#if defined(_WIN32)
    std::string root = environment("APPDATA");
    if (root.empty()) {
        root = environment("USERPROFILE");
        if (!root.empty()) root += "\\AppData\\Roaming";
    }
    return desktopProfile(std::filesystem::path(root)
        / "LumenSight" / "Lumen") / "session.json";
#elif defined(__APPLE__)
    return desktopProfile(std::filesystem::path(environment("HOME"))
        / "Library" / "Application Support"
        / "io.lumensight.lumen") / "session.json";
#else
    std::string root = environment("XDG_CONFIG_HOME");
    if (root.empty()) {
        root = environment("HOME");
        if (!root.empty()) root += "/.config";
    }
    return desktopProfile(std::filesystem::path(root)
        / "lumensight") / "session.json";
#endif
}

struct SessionChanged : std::runtime_error {
    using std::runtime_error::runtime_error;
};

struct RuntimeCredential {
    std::string accessToken;
    std::string refreshToken;
    JsonValue session;
    std::filesystem::path sessionPath;
    std::string protection;
    std::string reference;
    std::string authGeneration;
};

struct LocalEdgeCredential {
    std::string endpoint;
    std::string token;
    bool operator==(const LocalEdgeCredential&) const = default;
};

std::string platformSessionProtection();
std::string newSessionReference();
std::string unprotectRuntimeSession(
    const std::string& protection,
    const std::string& reference,
    const std::string& protectedPayload);
std::optional<std::string> protectRuntimeSession(
    const std::string& protection,
    const std::string& reference,
    std::string_view plaintext);
void saveRuntimeCredentialUnlocked(const RuntimeCredential& credential);
std::string curlQuoted(std::string_view value);

std::optional<LocalEdgeCredential> localEdgeCredential(
    const RuntimeCredential& credential,
    const std::string& homeId) {
    const JsonValue* localEdges =
        jsonField(credential.session, {"localEdges", "local_edges"});
    const JsonValue::Object* bindings =
        localEdges ? localEdges->object() : nullptr;
    if (!bindings) return std::nullopt;
    const auto found = bindings->find(homeId);
    if (found == bindings->end()) return std::nullopt;
    const std::string endpoint =
        jsonString(found->second, {"endpoint"});
    const std::string token =
        jsonString(found->second, {"token"});
    lumen::EditorManagedTarget validated;
    try {
        validated = lumen::validateEditorManagedTarget(
            homeId, endpoint);
    } catch (const std::exception&) {
        throw std::runtime_error(
            "The selected home's protected local-edge binding has "
            "an invalid endpoint; bind the edge again in Property edge");
    }
    while (!validated.endpoint.empty()
           && validated.endpoint.back() == '/') {
        validated.endpoint.pop_back();
    }
    if (!validated.endpoint.starts_with("https://")
        || validated.endpoint.find('/', 8) != std::string::npos) {
        throw std::runtime_error(
            "The selected home's protected local-edge binding must "
            "be an HTTPS origin; bind the edge again in Property edge");
    }
    if (token.size() < 16 || token.size() > 4'096
        || std::any_of(
            token.begin(), token.end(),
            [](unsigned char value) {
                return std::iscntrl(value) != 0
                    || std::isspace(value) != 0;
            })) {
        throw std::runtime_error(
            "The selected home's protected local-edge token is "
            "invalid; bind the edge again in Property edge");
    }
    return LocalEdgeCredential{
        std::move(validated.endpoint), token};
}


RuntimeCredential loadRuntimeCredentialUnlocked(
    const std::string& expectedEndpoint,
    std::optional<std::string_view> expectedGeneration = std::nullopt) {
    const std::filesystem::path path = cliSessionPath();
    if (path.empty() || !std::filesystem::exists(path)) {
        throw std::runtime_error(
            "Sign in from Account in the desktop workspace.");
    }
    const auto metadataSize = std::filesystem::file_size(path);
    if (metadataSize > 8U * 1024U * 1024U) {
        throw std::runtime_error(
            "The protected desktop session metadata is too large");
    }
#if !defined(_WIN32)
    const std::filesystem::perms permissions =
        std::filesystem::status(path).permissions();
    constexpr std::filesystem::perms exposed =
        std::filesystem::perms::group_read
        | std::filesystem::perms::group_write
        | std::filesystem::perms::group_exec
        | std::filesystem::perms::others_read
        | std::filesystem::perms::others_write
        | std::filesystem::perms::others_exec;
    if ((permissions & exposed) != std::filesystem::perms::none) {
        throw std::runtime_error(
            "Desktop session permissions are too broad. Sign in again from Account.");
    }
#endif
    std::ifstream stream(path, std::ios::binary);
    if (!stream) {
        throw std::runtime_error(
            "Sign in from Account in the desktop workspace.");
    }
    const auto contents = lumen::detail::readFileBytes(stream, metadataSize);
    stream.close();
    if (!contents || stream.fail()) {
        throw std::runtime_error(
            "Could not read the protected desktop session");
    }
    JsonValue stored = JsonParser(*contents).parse();
    const bool protectedEnvelope =
        jsonNumber(stored, {"version"}, 0.0) == 2.0;
    std::string protection;
    std::string reference;
    JsonValue session;
    if (protectedEnvelope) {
        protection = jsonString(stored, {"protection"});
        reference = jsonString(stored, {"reference"});
        const std::string protectedPayload =
            jsonString(
                stored,
                {"protected_payload", "protectedPayload"});
        if (protection != platformSessionProtection()) {
            throw std::runtime_error(
                "The desktop session is protected for another operating "
                "system; sign in from Account on this device");
        }
        if (reference.size() < 16 || reference.size() > 128
            || !std::all_of(
                reference.begin(), reference.end(),
                [](unsigned char value) {
                    return std::isxdigit(value) != 0
                        || value == '-';
                })) {
            throw std::runtime_error(
                "The protected desktop session reference is malformed");
        }
        const std::string plaintext =
            unprotectRuntimeSession(
                protection, reference, protectedPayload);
        session = JsonParser(plaintext).parse();
    } else {
        // Match the CLI's one-time migration behavior. The old plaintext is
        // replaced only after the platform provider successfully seals it.
        session = std::move(stored);
        protection = platformSessionProtection();
        reference = newSessionReference();
    }
    if (lumen::canonicalEditorEndpoint(jsonString(session, {"endpoint"}))
        != lumen::canonicalEditorEndpoint(expectedEndpoint)) {
        throw SessionChanged(
            "The session belongs to another control-plane endpoint; "
            "sign in from Account for the requested endpoint");
    }
    const auto generation = jsonString(session, {"authGeneration"});
    if (expectedGeneration && *expectedGeneration != generation) {
        throw SessionChanged("The account has changed. Sign in and reopen the property.");
    }
    const JsonValue* tokens = jsonField(session, {"tokens"});
    if (!tokens) {
        throw SessionChanged(
            "Sign in from Account in the desktop workspace.");
    }
    RuntimeCredential result{
        jsonString(*tokens, {"accessToken", "access_token"}),
        jsonString(*tokens, {"refreshToken", "refresh_token"}),
        std::move(session),
        path,
        std::move(protection),
        std::move(reference),
        generation,
    };
    const bool safeToken =
        !result.accessToken.empty()
        && std::all_of(
            result.accessToken.begin(), result.accessToken.end(),
            [](unsigned char value) {
                return std::isalnum(value) != 0
                    || value == '-' || value == '_'
                    || value == '.' || value == '~'
                    || value == '=';
            });
    if (!safeToken) {
        throw std::runtime_error(
            "Desktop session access token is missing or malformed");
    }
    const bool safeRefreshToken =
        !result.refreshToken.empty()
        && std::all_of(
            result.refreshToken.begin(), result.refreshToken.end(),
            [](unsigned char value) {
                return std::isalnum(value) != 0
                    || value == '-' || value == '_'
                    || value == '.' || value == '~'
                    || value == '=';
            });
    if (!safeRefreshToken) {
        throw std::runtime_error(
            "Desktop session refresh token is missing or malformed");
    }
    if (!protectedEnvelope) {
        saveRuntimeCredentialUnlocked(result);
    }
    return result;
}

RuntimeCredential loadRuntimeCredential(
    const std::string& expectedEndpoint,
    std::optional<std::string_view> expectedGeneration = std::nullopt) {
    const lumen::detail::SessionFileLock lock(cliSessionPath(), newSessionReference());
    return loadRuntimeCredentialUnlocked(expectedEndpoint, expectedGeneration);
}

std::string bearerCurlConfiguration(
    std::string_view bearerToken,
    int maximumSeconds) {
    std::ostringstream config;
    config
        << "header = "
        << curlQuoted(
            "Authorization: Bearer " + std::string(bearerToken))
        << '\n'
        << "connect-timeout = 5\n"
        << "max-time = " << maximumSeconds << "\n"
        << "fail-with-body\n";
    if (const auto certificateBundle = environment("CURL_CA_BUNDLE");
        !certificateBundle.empty()) {
        config << "cacert = "
               << curlQuoted(certificateBundle) << '\n';
    }
    return config.str();
}

std::string curlConfiguration(
    const RuntimeCredential& credential,
    int maximumSeconds) {
    return bearerCurlConfiguration(
        credential.accessToken, maximumSeconds);
}

using lumen::detail::ProcessResult;
using lumen::detail::RunningProcess;

SDL_Process* startCurl(
    const std::vector<std::string>& arguments,
    const std::string& configuration) {
    std::vector<const char*> processArguments;
    processArguments.reserve(arguments.size() + 3);
    processArguments.push_back("curl");
    processArguments.push_back("--disable");
    for (const std::string& argument : arguments) {
        processArguments.push_back(argument.c_str());
    }
    processArguments.push_back(nullptr);
    SDL_Process* process =
        SDL_CreateProcess(processArguments.data(), true);
    if (!process) {
        throw std::runtime_error(
            std::string("Could not launch HTTPS client: ")
            + SDL_GetError());
    }
    RunningProcess owned(process);
    SDL_IOStream* input = SDL_GetProcessInput(process);
    if (!input) {
        throw std::runtime_error(
            "Could not securely pass authentication to HTTPS client");
    }
    std::size_t written{};
    while (written < configuration.size()) {
        const std::size_t count = SDL_WriteIO(
            input,
            configuration.data() + written,
            configuration.size() - written);
        if (count == 0) {
            SDL_CloseIO(input);
            throw std::runtime_error(
                "Could not securely pass authentication to HTTPS client");
        }
        written += count;
    }
    SDL_CloseIO(input);
    return owned.release();
}

ProcessResult runCurl(
    const std::vector<std::string>& arguments,
    const std::string& configuration,
    std::size_t maximumBytes = lumen::kEditorLiveMaximumMessageBytes,
    std::stop_token stop = {}) {
    if (stop.stop_requested()) throw std::runtime_error("HTTPS request cancelled");
    return lumen::detail::readBoundedProcess(
        startCurl(arguments, configuration), maximumBytes, stop);
}

#if !defined(_WIN32)
ProcessResult runSecretProvider(
    const std::string& executable,
    const std::vector<std::string>& arguments,
    const std::string& input) {
    std::vector<const char*> processArguments;
    processArguments.reserve(arguments.size() + 2);
    processArguments.push_back(executable.c_str());
    for (const std::string& argument : arguments) {
        processArguments.push_back(argument.c_str());
    }
    processArguments.push_back(nullptr);
    SDL_Process* process =
        SDL_CreateProcess(processArguments.data(), true);
    if (!process) {
        throw std::runtime_error(
            "The operating-system credential provider could not be "
            "started");
    }
    SDL_IOStream* processInput = SDL_GetProcessInput(process);
    if (!processInput) {
        SDL_KillProcess(process, true);
        SDL_DestroyProcess(process);
        throw std::runtime_error(
            "Could not open a private credential-provider pipe");
    }
    std::size_t written{};
    while (written < input.size()) {
        const std::size_t count = SDL_WriteIO(
            processInput, input.data() + written,
            input.size() - written);
        if (count == 0) {
            SDL_CloseIO(processInput);
            SDL_KillProcess(process, true);
            SDL_DestroyProcess(process);
            throw std::runtime_error(
                "Could not pipe the protected session to its "
                "credential provider");
        }
        written += count;
    }
    SDL_CloseIO(processInput);
    std::size_t size{};
    int exitCode{-1};
    void* bytes = SDL_ReadProcess(process, &size, &exitCode);
    ProcessResult result;
    result.exitCode = exitCode;
    if (size > 8U * 1024U * 1024U) {
        if (bytes) SDL_free(bytes);
        SDL_DestroyProcess(process);
        throw std::runtime_error(
            "The credential provider returned too much data");
    }
    if (bytes) {
        result.output.assign(
            static_cast<const char*>(bytes), size);
        SDL_free(bytes);
    }
    SDL_DestroyProcess(process);
    return result;
}
#endif

#if defined(__APPLE__)
ProcessResult runKeychainProvider(
    const std::string& operation,
    const std::string& reference,
    const std::string& input = {}) {
    // SDL's base path can point at the enclosing .app's Resources directory.
    // Use the helper beside the actual editor executable in both distributions.
    std::uint32_t size{};
    _NSGetExecutablePath(nullptr, &size);
    std::vector<char> path(size);
    if (size == 0 || _NSGetExecutablePath(path.data(), &size) != 0) {
        throw std::runtime_error("Could not locate the macOS Keychain helper");
    }
    const auto directory = std::filesystem::canonical(path.data()).parent_path();
    return runSecretProvider(
        (directory / "lumen_session_keychain").string(),
        {operation, reference}, input);
}
#endif

std::string platformSessionProtection() {
#if defined(_WIN32)
    return "windows-dpapi-current-user";
#elif defined(__APPLE__)
    return "macos-keychain";
#elif defined(__linux__)
    return "linux-secret-service";
#else
    throw std::runtime_error(
        "No secure desktop session provider exists for this platform");
#endif
}

std::string newSessionReference() {
    std::array<unsigned char, 16> bytes{};
    std::random_device random;
    for (unsigned char& value : bytes) {
        value = static_cast<unsigned char>(random());
    }
    bytes[6] = static_cast<unsigned char>(
        (bytes[6] & 0x0fU) | 0x40U);
    bytes[8] = static_cast<unsigned char>(
        (bytes[8] & 0x3fU) | 0x80U);
    static constexpr char digits[] = "0123456789abcdef";
    std::string result;
    result.reserve(36);
    for (std::size_t index = 0; index < bytes.size(); ++index) {
        if (index == 4 || index == 6 || index == 8 || index == 10) {
            result.push_back('-');
        }
        result.push_back(digits[bytes[index] >> 4U]);
        result.push_back(digits[bytes[index] & 0x0fU]);
    }
    return result;
}

#if defined(_WIN32)
std::vector<unsigned char> decodeSessionBase64(
    std::string_view encoded) {
    if (encoded.empty() || encoded.size() % 4 != 0) {
        throw std::runtime_error(
            "The DPAPI session payload is malformed");
    }
    const auto value = [](unsigned char character) -> int {
        if (character >= 'A' && character <= 'Z') {
            return character - 'A';
        }
        if (character >= 'a' && character <= 'z') {
            return character - 'a' + 26;
        }
        if (character >= '0' && character <= '9') {
            return character - '0' + 52;
        }
        if (character == '+') return 62;
        if (character == '/') return 63;
        return -1;
    };
    std::vector<unsigned char> result;
    result.reserve(encoded.size() / 4 * 3);
    for (std::size_t offset = 0; offset < encoded.size();
         offset += 4) {
        const bool final = offset + 4 == encoded.size();
        const int first = value(
            static_cast<unsigned char>(encoded[offset]));
        const int second = value(
            static_cast<unsigned char>(encoded[offset + 1]));
        const bool thirdPadding = encoded[offset + 2] == '=';
        const bool fourthPadding = encoded[offset + 3] == '=';
        const int third = thirdPadding
            ? 0 : value(static_cast<unsigned char>(
                encoded[offset + 2]));
        const int fourth = fourthPadding
            ? 0 : value(static_cast<unsigned char>(
                encoded[offset + 3]));
        if (first < 0 || second < 0 || third < 0 || fourth < 0
            || (!final && (thirdPadding || fourthPadding))
            || (thirdPadding && !fourthPadding)) {
            throw std::runtime_error(
                "The DPAPI session payload is malformed");
        }
        const std::uint32_t combined =
            static_cast<std::uint32_t>(first) << 18U
            | static_cast<std::uint32_t>(second) << 12U
            | static_cast<std::uint32_t>(third) << 6U
            | static_cast<std::uint32_t>(fourth);
        result.push_back(
            static_cast<unsigned char>(combined >> 16U));
        if (!thirdPadding) {
            result.push_back(
                static_cast<unsigned char>(combined >> 8U));
        }
        if (!fourthPadding) {
            result.push_back(
                static_cast<unsigned char>(combined));
        }
    }
    return result;
}
#endif

std::string unprotectRuntimeSession(
    const std::string& protection,
    const std::string& reference,
    const std::string& protectedPayload) {
#if defined(_WIN32)
    static_cast<void>(reference);
    if (protection != "windows-dpapi-current-user") {
        throw std::runtime_error(
            "The protected desktop session provider does not match Windows");
    }
    std::vector<unsigned char> sealed =
        decodeSessionBase64(protectedPayload);
    if (sealed.size() > std::numeric_limits<DWORD>::max()) {
        throw std::runtime_error(
            "The DPAPI session payload is too large");
    }
    DATA_BLOB input{
        static_cast<DWORD>(sealed.size()), sealed.data()};
    DATA_BLOB output{};
    if (!CryptUnprotectData(
            &input, nullptr, nullptr, nullptr, nullptr,
            CRYPTPROTECT_UI_FORBIDDEN, &output)) {
        throw std::runtime_error(
            "Windows DPAPI could not unlock the desktop session. Sign in again with this Windows profile.");
    }
    std::string plaintext(
        reinterpret_cast<const char*>(output.pbData),
        output.cbData);
    SecureZeroMemory(output.pbData, output.cbData);
    LocalFree(output.pbData);
    return plaintext;
#elif defined(__APPLE__)
    if (protection != "macos-keychain"
        || !protectedPayload.empty()) {
        throw std::runtime_error(
            "The protected desktop session provider does not match macOS");
    }
    ProcessResult result = runKeychainProvider("lookup", reference);
    if (result.exitCode != 0) {
        throw std::runtime_error(
            "macOS Keychain could not unlock the desktop session; unlock "
            "the login keychain and retry");
    }
    return result.output;
#elif defined(__linux__)
    if (protection != "linux-secret-service"
        || !protectedPayload.empty()) {
        throw std::runtime_error(
            "The protected desktop session provider does not match Linux");
    }
    ProcessResult result = runSecretProvider(
        "secret-tool",
        {
            "lookup",
            "application", "lumensight",
            "kind", "cli-session",
            "reference", reference,
        },
        "");
    if (result.exitCode != 0) {
        throw std::runtime_error(
            "Secret Service could not unlock the desktop session; install "
            "secret-tool/libsecret and unlock the desktop keyring");
    }
    while (!result.output.empty()
           && (result.output.back() == '\r'
               || result.output.back() == '\n')) {
        result.output.pop_back();
    }
    return result.output;
#else
    static_cast<void>(protection);
    static_cast<void>(reference);
    static_cast<void>(protectedPayload);
    throw std::runtime_error(
        "No secure desktop session provider exists for this platform");
#endif
}

std::optional<std::string> protectRuntimeSession(
    const std::string& protection,
    const std::string& reference,
    std::string_view plaintext) {
#if defined(_WIN32)
    static_cast<void>(reference);
    if (protection != "windows-dpapi-current-user") {
        throw std::runtime_error(
            "The protected desktop session provider does not match Windows");
    }
    if (plaintext.size() > std::numeric_limits<DWORD>::max()) {
        throw std::runtime_error(
            "The desktop session is too large for Windows DPAPI");
    }
    DATA_BLOB input{
        static_cast<DWORD>(plaintext.size()),
        reinterpret_cast<BYTE*>(
            const_cast<char*>(plaintext.data()))};
    DATA_BLOB output{};
    if (!CryptProtectData(
            &input, L"LumenSight desktop session", nullptr, nullptr,
            nullptr, CRYPTPROTECT_UI_FORBIDDEN, &output)) {
        throw std::runtime_error(
            "Windows DPAPI could not protect the desktop session");
    }
    const auto protectedBytes =
        std::span<const std::byte>(
            reinterpret_cast<const std::byte*>(output.pbData),
            output.cbData);
    std::string encoded =
        lumen::managedWorldBase64(protectedBytes);
    LocalFree(output.pbData);
    return encoded;
#elif defined(__APPLE__)
    if (protection != "macos-keychain") {
        throw std::runtime_error(
            "The protected desktop session provider does not match macOS");
    }
    ProcessResult result = runKeychainProvider(
        "store", reference, std::string(plaintext));
    if (result.exitCode != 0) {
        throw std::runtime_error(
            "macOS Keychain could not protect the desktop session; unlock "
            "the login keychain and retry");
    }
    return std::nullopt;
#elif defined(__linux__)
    if (protection != "linux-secret-service") {
        throw std::runtime_error(
            "The protected desktop session provider does not match Linux");
    }
    ProcessResult result = runSecretProvider(
        "secret-tool",
        {
            "store",
            "--label=LumenSight desktop session",
            "application", "lumensight",
            "kind", "cli-session",
            "reference", reference,
        },
        std::string(plaintext));
    if (result.exitCode != 0) {
        throw std::runtime_error(
            "Secret Service could not protect the desktop session; install "
            "secret-tool/libsecret and unlock the desktop keyring");
    }
    return std::nullopt;
#else
    static_cast<void>(protection);
    static_cast<void>(reference);
    static_cast<void>(plaintext);
    throw std::runtime_error(
        "No secure desktop session provider exists for this platform");
#endif
}

std::string endpointApiBase(std::string endpoint);

void removeRuntimeSecret(
    const std::string& protection,
    const std::string& reference) noexcept {
    if (reference.empty()) return;
    // Cleanup cannot turn an already-published account update into a failure.
    // A crashed provider can leave an inert orphan, but each published save
    // uses a fresh reference that such a process cannot overwrite.
    try {
#if defined(__APPLE__)
        if (protection == "macos-keychain") {
            static_cast<void>(runKeychainProvider("delete", reference));
        }
#elif defined(__linux__)
        if (protection == "linux-secret-service") {
            static_cast<void>(runSecretProvider("secret-tool", {
                "clear", "application", "lumensight", "kind", "cli-session",
                "reference", reference,
            }, ""));
        }
#else
        static_cast<void>(protection);
        static_cast<void>(reference);
#endif
    } catch (...) {
        // Failed cleanup leaves only an unreferenced platform secret.
    }
}

struct RuntimeSecretPublication {
    std::string protection;
    std::string previousReference;
    std::string reference{newSessionReference()};
    bool published{};

    ~RuntimeSecretPublication() {
        removeRuntimeSecret(
            protection, published ? previousReference : reference);
    }
};

void saveRuntimeCredentialUnlocked(const RuntimeCredential& credential) {
    RuntimeSecretPublication publication{
        credential.protection, credential.reference};
    std::ostringstream plaintextStream;
    plaintextStream.exceptions(std::ios::badbit | std::ios::failbit);
    appendJson(plaintextStream, credential.session);
    const std::string plaintext = plaintextStream.str();
    const std::optional<std::string> protectedPayload =
        protectRuntimeSession(
            credential.protection,
            publication.reference,
            plaintext);
    std::ostringstream serialized;
    serialized.exceptions(std::ios::badbit | std::ios::failbit);
    serialized
        << "{\n  \"version\": 2,\n"
        << "  \"protection\": \""
        << credential.protection << "\",\n"
        << "  \"reference\": \""
        << publication.reference << "\"";
    if (protectedPayload) {
        serialized << ",\n  \"protected_payload\": \""
                   << *protectedPayload << "\"";
    }
    serialized << "\n}\n";
    const std::string suffix =
        ".editor-"
        + newSessionReference()
        + ".tmp";
    const std::filesystem::path temporary =
        lumen::detail::withSuffix(credential.sessionPath, suffix);
    {
        std::ofstream stream(
            temporary,
            std::ios::binary | std::ios::trunc);
        if (!stream) {
            throw std::runtime_error(
                "Could not update the protected desktop session");
        }
        std::error_code permissionError;
        std::filesystem::permissions(
            temporary,
            std::filesystem::perms::owner_read
                | std::filesystem::perms::owner_write,
            std::filesystem::perm_options::replace,
            permissionError);
#if !defined(_WIN32)
        if (permissionError) {
            stream.close();
            std::filesystem::remove(temporary);
            throw std::runtime_error(
                "Could not protect the refreshed desktop session");
        }
#endif
        stream << serialized.str();
        stream.close();
        if (!stream) {
            std::filesystem::remove(temporary);
            throw std::runtime_error(
                "Could not write the refreshed desktop session");
        }
    }
#if defined(_WIN32)
    const bool replaced = MoveFileExW(
        temporary.c_str(),
        credential.sessionPath.c_str(),
        MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)
        != 0;
#else
    std::error_code renameError;
    std::filesystem::rename(
        temporary, credential.sessionPath, renameError);
    const bool replaced = !renameError;
#endif
    if (!replaced) {
        std::filesystem::remove(temporary);
        throw std::runtime_error(
            "Could not atomically rotate the desktop session");
    }
    publication.published = true;
}

RuntimeCredential refreshRuntimeCredential(
    RuntimeCredential credential,
    const std::string& endpoint) {
    std::ostringstream config;
    config << curlConfiguration(credential, 20)
           << "header = \"Content-Type: application/json\"\n"
           << "request = \"POST\"\n"
           << "data = \"{\\\"refresh_token\\\":\\\""
           << credential.refreshToken
           << "\\\"}\"\n";
    const ProcessResult refreshed = runCurl(
        {
            "--silent",
            "--show-error",
            "--config",
            "-",
            endpointApiBase(endpoint) + "/auth/refresh",
        },
        config.str());
    if (refreshed.exitCode != 0) {
        throw std::runtime_error(
            "Editor session refresh failed; sign in from Account");
    }
    const JsonValue response =
        JsonParser(refreshed.output).parse();
    const std::string accessToken = jsonString(
        response, {"access_token", "accessToken"});
    const std::string accessExpires = jsonString(
        response,
        {"access_token_expires_at", "accessTokenExpiresAt"});
    const std::string refreshToken = jsonString(
        response, {"refresh_token", "refreshToken"});
    const std::string refreshExpires = jsonString(
        response,
        {"refresh_token_expires_at", "refreshTokenExpiresAt"});
    if (accessToken.empty() || accessExpires.empty()
        || refreshToken.empty() || refreshExpires.empty()) {
        throw std::runtime_error(
            "Editor session refresh returned incomplete credentials");
    }
    // Network requests must not hold the cross-process storage lock. Recheck
    // identity afterwards and merge current bindings/home selection so an old
    // refresh cannot restore a signed-out or replaced account.
    const lumen::detail::SessionFileLock lock(credential.sessionPath, newSessionReference());
    RuntimeCredential current = loadRuntimeCredentialUnlocked(endpoint, credential.authGeneration);
    if (current.refreshToken != credential.refreshToken) {
        throw std::runtime_error("The desktop session changed while refreshing; retry the editor");
    }
    credential = std::move(current);
    JsonValue* tokens = jsonField(credential.session, {"tokens"});
    JsonValue::Object* tokenObject =
        tokens ? tokens->object() : nullptr;
    if (!tokenObject) {
        throw std::runtime_error(
            "The protected desktop session is malformed");
    }
    tokenObject->insert_or_assign(
        "accessToken", JsonValue{accessToken});
    tokenObject->insert_or_assign(
        "accessTokenExpiresAt", JsonValue{accessExpires});
    tokenObject->insert_or_assign(
        "refreshToken", JsonValue{refreshToken});
    tokenObject->insert_or_assign(
        "refreshTokenExpiresAt", JsonValue{refreshExpires});
    credential.accessToken = accessToken;
    credential.refreshToken = refreshToken;
    saveRuntimeCredentialUnlocked(credential);
    return credential;
}

std::string endpointApiBase(std::string endpoint) {
    if (endpoint.starts_with("wss://")) {
        endpoint.replace(0, 6, "https://");
    } else if (endpoint.starts_with("ws://")) {
        endpoint.replace(0, 5, "http://");
    }
    while (!endpoint.empty() && endpoint.back() == '/') {
        endpoint.pop_back();
    }
    if (!endpoint.ends_with("/api/v2")) endpoint += "/api/v2";
    return endpoint;
}

std::string websocketApiBase(std::string endpoint) {
    endpoint = endpointApiBase(std::move(endpoint));
    if (endpoint.starts_with("https://")) {
        endpoint.replace(0, 8, "wss://");
    } else if (endpoint.starts_with("http://")) {
        endpoint.replace(0, 7, "ws://");
    }
    return endpoint;
}

std::string percentEncodePath(std::string_view value) {
    constexpr char digits[] = "0123456789ABCDEF";
    std::string result;
    for (const char raw : value) {
        const auto character = static_cast<unsigned char>(raw);
        if (std::isalnum(character) != 0
            || character == '-' || character == '_'
            || character == '.' || character == '~') {
            result.push_back(static_cast<char>(character));
        } else {
            result.push_back('%');
            result.push_back(digits[character >> 4U]);
            result.push_back(digits[character & 0x0FU]);
        }
    }
    return result;
}

std::filesystem::path managedWorldCacheRoot(bool nightly) {
#if defined(_WIN32)
    std::string root = environment("LOCALAPPDATA");
    if (root.empty()) {
        root = environment("USERPROFILE");
        if (!root.empty()) root += "\\AppData\\Local";
    }
    if (root.empty()) return {};
    return desktopProfile(std::filesystem::path(root)
        / "LumenSight" / "Lumen", nightly) / "editor-cache";
#elif defined(__APPLE__)
    const std::string home = environment("HOME");
    if (home.empty()) return {};
    return desktopProfile(std::filesystem::path(home)
        / "Library" / "Caches" / "io.lumensight.lumen", nightly) / "editor";
#else
    std::string root = environment("XDG_CACHE_HOME");
    if (root.empty()) {
        root = environment("HOME");
        if (!root.empty()) root += "/.cache";
    }
    if (root.empty()) return {};
    return desktopProfile(std::filesystem::path(root)
        / "lumensight", nightly) / "editor";
#endif
}

void protectManagedDirectory(const std::filesystem::path& path) {
    std::filesystem::create_directories(path);
    std::error_code error;
    std::filesystem::permissions(
        path,
        std::filesystem::perms::owner_all,
        std::filesystem::perm_options::replace,
        error);
#if !defined(_WIN32)
    if (error) {
        throw std::runtime_error(
            "Could not restrict managed editor cache permissions");
    }
#endif
}

void protectManagedFile(const std::filesystem::path& path) {
    std::error_code error;
    std::filesystem::permissions(
        path,
        std::filesystem::perms::owner_read
            | std::filesystem::perms::owner_write,
        std::filesystem::perm_options::replace,
        error);
#if !defined(_WIN32)
    if (error) {
        throw std::runtime_error(
            "Could not restrict managed editor cache file permissions");
    }
#endif
}

// Only the newly allocated child belongs to us. The parent can be a
// system temporary directory whose permissions must remain untouched.
std::filesystem::path createPrivateChildDirectory(
    const std::filesystem::path& parent, std::string_view prefix) {
    const auto tick =
        std::chrono::steady_clock::now().time_since_epoch().count();
    const auto thread =
        std::hash<std::thread::id>{}(std::this_thread::get_id());
    for (std::uint32_t attempt = 0; attempt < 128; ++attempt) {
        const std::filesystem::path candidate =
            parent
            / (std::string(prefix)
               + std::to_string(tick) + '-'
               + std::to_string(thread) + '-'
               + std::to_string(attempt));
        std::error_code error;
        if (std::filesystem::create_directory(candidate, error)) {
            protectManagedDirectory(candidate);
            return candidate;
        }
        if (error
            && error != std::errc::file_exists) {
            throw std::runtime_error(
                "Could not create the managed editor transfer cache");
        }
    }
    throw std::runtime_error(
        "Could not allocate a unique managed editor transfer cache");
}

std::filesystem::path createManagedTransferDirectory(
    const std::filesystem::path& homeCache, std::string_view prefix = ".transfer-") {
    protectManagedDirectory(homeCache);
    return createPrivateChildDirectory(homeCache, prefix);
}

std::filesystem::path createRendererSmokeDirectory() {
    return createPrivateChildDirectory(
        std::filesystem::temp_directory_path(), "lumensight-renderer-smoke-");
}

std::string curlQuoted(std::string_view value) {
    if (std::any_of(
            value.begin(), value.end(),
            [](unsigned char character) {
                return character == 0 || character == '\r'
                    || character == '\n';
            })) {
        throw std::runtime_error(
            "Managed editor transport value contains unsafe characters");
    }
    std::string result{"\""};
    result.reserve(value.size() + 2);
    for (const char character : value) {
        if (character == '\\' || character == '"') {
            result.push_back('\\');
        }
        result.push_back(character);
    }
    result.push_back('"');
    return result;
}

std::string readManagedHeaders(const std::filesystem::path& path) {
    const auto size = std::filesystem::file_size(path);
    if (size == 0 || size > 1024U * 1024U) {
        throw std::runtime_error("Managed world response headers have an invalid size");
    }
    std::ifstream stream(path, std::ios::binary);
    auto bytes = lumen::detail::readFileBytes(stream, size);
    if (!bytes) {
        throw std::runtime_error("Could not read the managed world response headers");
    }
    return std::move(*bytes);
}

struct WorldVersion {
    std::string digest;
    std::uint64_t revision{};

    [[nodiscard]] bool operator==(const WorldVersion&) const = default;
};

WorldVersion responseWorldVersion(std::string_view headers, std::optional<std::uint64_t> hostedRevision = {}) {
    std::optional<std::string> result;
    std::optional<std::uint64_t> revision;
    std::size_t start{};
    while (start <= headers.size()) {
        const std::size_t newline = headers.find('\n', start);
        const std::size_t end =
            newline == std::string_view::npos
            ? headers.size() : newline;
        std::string line(headers.substr(start, end - start));
        if (!line.empty() && line.back() == '\r') line.pop_back();
        std::string lower = line;
        std::transform(
            lower.begin(), lower.end(), lower.begin(),
            [](unsigned char value) {
                return static_cast<char>(std::tolower(value));
            });
        if (lower.starts_with("http/")) {
            // A forward proxy can emit its own response headers first.
            result.reset();
            revision.reset();
        }
        constexpr std::string_view revisionHeader = "x-lumen-world-revision:";
        if (lower.starts_with(revisionHeader)) {
            const auto first = lower.find_first_not_of(" \t", revisionHeader.size());
            const auto last = lower.find_last_not_of(" \t");
            if (revision || first == std::string::npos) {
                throw std::runtime_error("Ambiguous world revision");
            }
            std::uint64_t value{};
            const auto* endOfValue = lower.data() + last + 1;
            const auto parsed = std::from_chars(lower.data() + first, endOfValue, value);
            if (parsed.ec != std::errc{} || parsed.ptr != endOfValue || value > 9'007'199'254'740'991ULL) {
                throw std::runtime_error("Invalid world revision");
            }
            revision = value;
        }
        if (lower.starts_with("etag:")) {
            if (result) throw std::runtime_error("Ambiguous world ETag");
            std::string value = line.substr(5);
            const std::size_t first =
                value.find_first_not_of(" \t");
            const std::size_t last =
                value.find_last_not_of(" \t");
            if (first != std::string::npos) {
                value = value.substr(first, last - first + 1);
                if (value.size() == 66 && value.front() == '"'
                    && value.back() == '"') {
                    value = value.substr(1, 64);
                }
                std::transform(
                    value.begin(), value.end(), value.begin(),
                    [](unsigned char character) {
                        return static_cast<char>(
                            std::tolower(character));
                    });
                if (value.size() == 64
                    && std::all_of(
                        value.begin(), value.end(),
                        [](unsigned char character) {
                            return std::isdigit(character) != 0
                                || (character >= 'a'
                                    && character <= 'f');
                        })) {
                    result = std::move(value);
                }
            }
        }
        if (newline == std::string_view::npos) break;
        start = newline + 1;
    }
    if (!result) {
        throw std::runtime_error(
            "Managed world response is missing its SHA-256 ETag");
    }
    if (!revision) revision = hostedRevision;
    if (!revision) throw std::runtime_error("World revision header is missing");
    return {*result, *revision};
}

WorldVersion fetchWriterVersion(
    const lumen::EditorManagedTarget& target, const LocalEdgeCredential& local,
    std::stop_token stop = {}) {
    const auto url = endpointApiBase(local.endpoint)
        + "/homes/" + percentEncodePath(target.homeId) + "/world";
    const auto response = lumen::readEditorHttp(url, local.token,
        {.timeoutSeconds = 4, .maximumBytes = 64U * 1024U, .headersOnly = true}, stop);
    if (!response) {
        throw std::runtime_error("Unable to verify the local writer's current world. Check its connection and version.");
    }
    return responseWorldVersion(*response);
}

std::filesystem::path managedHomeCache(
    const lumen::EditorManagedTarget& target) {
    const auto root = managedWorldCacheRoot(environment("LUMEN_RELEASE_CHANNEL") == "nightly");
    if (root.empty()) {
        throw std::runtime_error("Could not locate the per-user managed editor cache");
    }
    protectManagedDirectory(root);
    const std::filesystem::path home =
        root / percentEncodePath(target.homeId);
    protectManagedDirectory(home);
    return home;
}

// An expanded directory is mutable. Its name cannot establish the identity of
// the archive it came from. Each transfer owns only its newly allocated tree.
struct ManagedWorkingCopy {
    explicit ManagedWorkingCopy(const lumen::EditorManagedTarget& target)
        : directory(createManagedTransferDirectory(managedHomeCache(target))) {}

    ManagedWorkingCopy(const ManagedWorkingCopy&) = delete;
    ManagedWorkingCopy& operator=(const ManagedWorkingCopy&) = delete;

    ~ManagedWorkingCopy() {
        std::error_code ignored;
        std::filesystem::remove_all(directory, ignored);
    }

    [[nodiscard]] std::filesystem::path projectPath() const {
        return directory / "snapshot.lumenworld";
    }

    const std::filesystem::path directory;
};

struct ManagedWorldSession {
    std::unique_ptr<ManagedWorkingCopy> working;
    std::uint64_t worldRevision{};
    std::string digest;
    std::shared_ptr<const lumen::EditorLiveRuntimeSnapshot>
        runtimeSnapshot;
    bool localWriterReachable{};
    std::string authGeneration;
};

struct ManagedPublication {
    std::unique_ptr<ManagedWorkingCopy> working;
    WorldVersion version;
    std::string cloudSync;
};

std::shared_ptr<const lumen::EditorLiveRuntimeSnapshot>
fetchCloudRuntimeSnapshot(
    const lumen::EditorManagedTarget& target,
    RuntimeCredential& credential,
    std::stop_token stop = {}) {
    const std::string runtimeUrl =
        endpointApiBase(target.endpoint)
        + "/homes/" + percentEncodePath(target.homeId)
        + "/runtime";
    const auto request = [&] {
        return lumen::readEditorHttp(runtimeUrl, credential.accessToken, {}, stop);
    };
    auto response = request();
    if (!response) {
        if (stop.stop_requested()) throw std::runtime_error("Runtime request cancelled");
        // An in-flight refresh must finish publishing its rotated credential.
        credential = refreshRuntimeCredential(
            std::move(credential), target.endpoint);
        response = request();
    }
    if (!response) {
        throw std::runtime_error(
            "Could not fetch the selected home's runtime state");
    }
    return decodeRuntimeSnapshot(*response, target.homeId);
}

std::shared_ptr<const lumen::EditorLiveRuntimeSnapshot>
fetchLocalRuntimeSnapshot(
    const lumen::EditorManagedTarget& target,
    const LocalEdgeCredential& credential,
    int maximumSeconds = 20,
    std::stop_token stop = {}) {
    const std::string runtimeUrl =
        endpointApiBase(credential.endpoint)
        + "/homes/" + percentEncodePath(target.homeId)
        + "/runtime";
    const auto response = lumen::readEditorHttp(runtimeUrl, credential.token,
        {.timeoutSeconds = maximumSeconds}, stop);
    if (!response) {
        throw std::runtime_error(
            "Could not fetch runtime state from the bound local edge");
    }
    auto snapshot =
        std::make_shared<lumen::EditorLiveRuntimeSnapshot>(
            *decodeRuntimeSnapshot(*response, target.homeId));
    snapshot->source = lumen::EditorRuntimeSource::LocalEdge;
    snapshot->cloudReachable = false;
    if (!snapshot->edgeReachable) {
        throw std::runtime_error(
            "The bound local edge does not hold the active home lease");
    }
    return snapshot;
}

struct ManagedRuntimeFetch {
    std::shared_ptr<const lumen::EditorLiveRuntimeSnapshot> snapshot;
    bool localEdgeReachable{};
};

ManagedRuntimeFetch fetchPreferredRuntimeSnapshot(
    const lumen::EditorManagedTarget& target,
    RuntimeCredential& credential,
    std::stop_token stop = {}) {
    const std::optional<LocalEdgeCredential> local =
        localEdgeCredential(credential, target.homeId);
    if (local) {
        try {
            return {
                fetchLocalRuntimeSnapshot(target, *local, 20, stop), true};
        } catch (const std::exception&) {
            // Cloud runtime remains a read-only/load fallback. Mutating a
            // world never uses the cloud writer route.
        }
    }
    return {
        fetchCloudRuntimeSnapshot(target, credential, stop), false};
}

ManagedWorldSession loadManagedWorld(
    const lumen::EditorManagedTarget& target, std::stop_token stop = {},
    std::optional<std::string_view> expectedGeneration = std::nullopt) {
    RuntimeCredential credential = loadRuntimeCredential(target.endpoint, expectedGeneration);
    const std::optional<LocalEdgeCredential> local =
        localEdgeCredential(credential, target.homeId);
    auto working = std::make_unique<ManagedWorkingCopy>(target);
    const auto headers = working->directory / "response.headers";
    std::shared_ptr<const lumen::EditorLiveRuntimeSnapshot>
        runtime;
    bool downloadedFromLocal{};
    ProcessResult response;
    const auto requestWorld = [&](const std::string& endpoint,
                                  const std::string& configuration) {
        std::error_code ignored;
        std::filesystem::remove(headers, ignored);
        std::ostringstream config;
        config << configuration
               << "dump-header = "
               << curlQuoted(pathToUtf8(headers)) << '\n';
        return runCurl(
            {
                "--silent",
                "--show-error",
                "--config",
                "-",
                endpointApiBase(endpoint)
                    + "/homes/"
                    + percentEncodePath(target.homeId)
                    + "/world",
            },
            config.str(), lumen::ManagedWorldBundleLimits{}.maxArchiveBytes, stop);
    };
    if (local) {
        try {
            runtime =
                fetchLocalRuntimeSnapshot(target, *local, 20, stop);
            response = requestWorld(
                local->endpoint,
                bearerCurlConfiguration(local->token, 60));
            downloadedFromLocal = response.exitCode == 0;
        } catch (const std::exception&) {
            downloadedFromLocal = false;
        }
    }
    if (!downloadedFromLocal) {
        if (stop.stop_requested()) throw std::runtime_error("World review cancelled");
        runtime =
            fetchCloudRuntimeSnapshot(target, credential, stop);
        const auto cloudRequest = [&]() {
            return requestWorld(
                target.endpoint,
                curlConfiguration(credential, 60));
        };
        response = cloudRequest();
        if (response.exitCode != 0) {
            credential = refreshRuntimeCredential(
                std::move(credential), target.endpoint);
            response = cloudRequest();
        }
        if (response.exitCode != 0) {
            throw std::runtime_error(
                "Could not download the selected home's world "
                "snapshot from its edge or control plane");
        }
    }
    protectManagedFile(headers);
    auto version = responseWorldVersion(readManagedHeaders(headers),
        downloadedFromLocal ? std::nullopt : std::optional{runtime->worldRevision});
    std::filesystem::remove(headers);
    if (version.revision != runtime->worldRevision) {
        throw std::runtime_error("The active world changed during download. Review the new layout.");
    }
    {
        const auto content = std::as_bytes(std::span{response.output});
        if (content.empty() || lumen::managedWorldSha256(content) != version.digest) {
            throw std::runtime_error(
                "Managed world snapshot failed content-addressed "
                "integrity verification");
        }
        lumen::ManagedWorldBundle::extractTar(content, working->projectPath());
    }
    std::string{}.swap(response.output);
    auto confirmedRuntime =
        downloadedFromLocal
            ? fetchLocalRuntimeSnapshot(target, *local, 20, stop)
            : fetchCloudRuntimeSnapshot(target, credential, stop);
    if (confirmedRuntime->worldRevision
        != runtime->worldRevision) {
        throw std::runtime_error(
            "The selected home changed while its world was "
            "downloading; launch the editor again");
    }
    // Never open an old account's download in a replacement session.
    const auto current = loadRuntimeCredential(target.endpoint, credential.authGeneration);
    if (downloadedFromLocal && localEdgeCredential(current, target.homeId) != local) {
        throw std::runtime_error("The local binding changed. Reopen the property.");
    }
    // The consumer validates the extracted project when it opens or reviews it.
    return {
        std::move(working),
        confirmedRuntime->worldRevision,
        std::move(version.digest),
        std::move(confirmedRuntime),
        downloadedFromLocal,
        std::move(credential.authGeneration),
    };
}

struct PublicationNeedsReview : std::runtime_error {
    using std::runtime_error::runtime_error;
};

struct PendingPublication {
    lumen::EditorManagedTarget target;
    lumen::WorldSnapshot snapshot;
    WorldVersion base;
    std::future<ManagedPublication> receipt;
    std::optional<WorldVersion> observedWriter;
    bool closeWhenSaved{};
};

ManagedPublication publishManagedWorld(
    const lumen::EditorManagedTarget& target,
    const std::string& authGeneration,
    const lumen::WorldSnapshot& snapshot,
    const WorldVersion& base,
    lumen::WorldSaveBuffer& buffer,
    std::stop_token stop) {
    const auto expectedWorldRevision = base.revision;
    if (stop.stop_requested()) throw std::runtime_error("Publication cancelled");

    auto working = std::make_unique<ManagedWorkingCopy>(target);
    const auto stagedProject = working->projectPath();
    const auto payload = working->directory / "request.json";
    lumen::WorldProjectStore::save(stagedProject, snapshot, &buffer);
    std::string digest;
    {
        const std::vector<std::byte> bundle =
            lumen::ManagedWorldBundle::packTar(stagedProject);
        digest = lumen::managedWorldSha256(bundle);
        std::ofstream stream(
            payload, std::ios::binary | std::ios::trunc);
        if (!stream) {
            throw std::runtime_error(
                "Could not stage the managed world upload");
        }
        stream << "{\"content_base64\":\""
               << lumen::managedWorldBase64(bundle)
               << "\",\"expected_world_revision\":"
               << expectedWorldRevision << "}\n";
        stream.close();
        if (!stream) {
            throw std::runtime_error(
                "Could not stage the managed world upload");
        }
        protectManagedFile(payload);
    }

    // The selected binding or active revision may have changed during encoding.
    if (stop.stop_requested()) throw std::runtime_error("Publication cancelled");
    const auto credential = loadRuntimeCredential(target.endpoint, authGeneration);
    const std::optional<LocalEdgeCredential> local =
        localEdgeCredential(credential, target.homeId);
    if (!local) {
        throw std::runtime_error(
            "Before publishing, select this property in the workspace "
            "and choose Property edge > Bind local edge.");
    }
    const std::string worldUrl =
        endpointApiBase(local->endpoint)
        + "/homes/" + percentEncodePath(target.homeId)
        + "/world";
    if (fetchWriterVersion(target, *local, stop) != base) {
        throw PublicationNeedsReview(
            "The active layout changed. Review the new world in the File menu before publishing.");
    }
    // HEAD runs outside the session lock and can overlap a sign-out or rebind.
    if (localEdgeCredential(loadRuntimeCredential(target.endpoint, authGeneration), target.homeId) != local) {
        throw PublicationNeedsReview("The local binding changed. Review the active layout before publishing.");
    }
    const std::string idempotencyKey =
        "editor-world-"
        + std::to_string(expectedWorldRevision)
        + '-' + digest;
    const auto request = [&]() {
        std::ostringstream config;
        config << bearerCurlConfiguration(local->token, 90)
               << "header = "
               << curlQuoted("Content-Type: application/json")
               << '\n'
               << "header = "
               << curlQuoted(
                   "Idempotency-Key: " + idempotencyKey)
               << '\n'
               << "request = \"PUT\"\n"
               << "data-binary = "
               << curlQuoted(
                   "@" + pathToUtf8(payload))
               << '\n';
        return runCurl(
            {
                "--silent",
                "--show-error",
                "--config",
                "-",
                worldUrl,
            },
            config.str(), lumen::kEditorLiveMaximumMessageBytes, stop);
    };
    ProcessResult response;
    try {
        response = request();
    } catch (const std::exception&) {
        throw PublicationNeedsReview("The writer did not confirm the upload. Review the active layout.");
    }
    // Never turn a committed receipt into a failed save because of cleanup.
    std::error_code ignored;
    std::filesystem::remove(payload, ignored);
    if (response.exitCode != 0) {
        if (response.output.find("inactive_edge_lease") != std::string::npos) {
            throw std::runtime_error(
                "The bound edge no longer holds this home's active writer lease. Select the active edge.");
        }
        if (response.output.find("revision_conflict") != std::string::npos) {
            throw PublicationNeedsReview("The active layout changed. Review it before publishing.");
        }
        throw PublicationNeedsReview("The writer did not confirm the upload. Review the active layout.");
    }
    JsonValue result;
    try {
        result = JsonParser(response.output).parse();
    } catch (const std::exception&) {
        throw PublicationNeedsReview("The writer returned an unreadable commit receipt. Review the active layout.");
    }
    const std::string storedDigest =
        jsonString(result, {"digest"});
    const double revisionValue =
        jsonNumber(
            result,
            {"world_revision", "worldRevision"},
            -1.0);
    auto cloudSync = jsonString(
        result, {"cloud_sync", "cloudSync"});
    if (storedDigest != digest
        || (cloudSync != "complete" && cloudSync != "queued")
        || revisionValue < 0.0
        || revisionValue > 9'007'199'254'740'991.0
        || std::floor(revisionValue) != revisionValue) {
        throw PublicationNeedsReview(
            "Managed world upload returned an invalid commit receipt. Review the active layout.");
    }
    const auto revision =
        static_cast<std::uint64_t>(revisionValue);
    if (revision != expectedWorldRevision + 1) {
        throw PublicationNeedsReview(
            "Managed world upload did not advance the world revision. Review the active layout.");
    }
    return {std::move(working), {std::move(digest), revision}, std::move(cloudSync)};
}

struct LocalSightSample {
    lumen::EditorSightFrame frame;
    std::chrono::steady_clock::time_point expires;
};

std::optional<lumen::Vec3> sightPoint(const JsonValue& record, std::string_view field) {
    const auto* point = jsonField(record, {field});
    if (!point || std::holds_alternative<std::nullptr_t>(point->value)) return std::nullopt;
    const auto* xyz = point->array();
    if (!xyz || xyz->size() != 3) throw std::runtime_error("Invalid sight coordinates");
    const auto coordinate = [&](std::size_t index) {
        const auto* value = std::get_if<double>(&xyz->at(index).value);
        if (!value || !std::isfinite(*value) || std::abs(*value) > 1'000'000.0) {
            throw std::runtime_error("Invalid sight coordinate");
        }
        return *value;
    };
    return lumen::Vec3{coordinate(0), coordinate(1), coordinate(2)};
}

std::optional<LocalSightSample> decodeLocalSight(
    std::string_view body, const std::string& homeId,
    std::chrono::steady_clock::time_point requestedAt) {
    const auto value = JsonParser(body).parse();
    const auto revision = jsonCounter(value, {"world_revision"});
    const auto age = jsonNumber(value, {"age_ms"}, -1.0);
    const auto* zones = jsonField(value, {"zones"});
    if (jsonString(value, {"home_id"}) != homeId || !revision
        || !std::isfinite(age) || age < 0.0 || age >= 5000.0
        || !zones || !zones->array() || zones->array()->size() > 2048) {
        return std::nullopt;
    }
    // Subtract the full round trip as well as the age at the controller.
    LocalSightSample sample{
        {homeId, *revision, {}},
        requestedAt + std::chrono::milliseconds(static_cast<int>(5000 - age)),
    };
    std::set<std::string> receivedZones;
    for (const auto& zone : *zones->array()) {
        lumen::EditorZoneSight sight;
        sight.zoneId = jsonString(zone, {"zone_id"});
        sight.state = jsonString(zone, {"state"});
        if (sight.zoneId.empty() || (sight.state != "clear" && sight.state != "blocked"
                && sight.state != "uncertain" && sight.state != "empty" && sight.state != "out_of_view")) {
            return std::nullopt;
        }
        sight.policy = jsonString(zone, {"policy"}, "unknown");
        sight.blockerId = jsonString(zone, {"blocker_id"});
        const auto calibrated = jsonFlag(zone, {"calibrated"});
        if (!calibrated || !receivedZones.insert(sight.zoneId).second) return std::nullopt;
        sight.calibrated = *calibrated;
        sight.origin = sightPoint(zone, "origin");
        sight.target = sightPoint(zone, "target");
        sight.reflection = sightPoint(zone, "reflection");
        sample.frame.zones.push_back(std::move(sight));
    }
    return sample;
}

struct RuntimeMailbox {
    struct Connectivity {
        bool cloudReachable{};
        // A cloud transport success cannot attest to local edge connectivity.
        std::optional<bool> edgeReachable;
    };
    std::mutex mutex;
    std::deque<
        std::shared_ptr<const lumen::EditorLiveRuntimeSnapshot>>
        snapshots;
    std::optional<std::string> error;
    std::optional<Connectivity> connectivity;
    std::optional<bool> localWriterReachable;
    struct WriterProof {
        WorldVersion version;
        std::chrono::steady_clock::time_point requestedAt;
    };
    std::optional<WriterProof> writerVersion;
    std::condition_variable_any work;
    std::uint64_t sightGeneration{};
    bool monitorSight{};
    bool sightUpdated{};
    std::optional<LocalSightSample> sight;
    bool authenticatedStreamOpened{};
    std::optional<std::string> sessionChanged;
    bool wakeQueued{};

    // Call with mutex held. One queued event covers every update until the UI drains it.
    void wakeEditor() {
        if (wakeQueued) return;
        SDL_Event wake{};
        wake.user.type = SDL_EVENT_USER;
        wake.user.data1 = this;
        wakeQueued = SDL_PushEvent(&wake);
    }
};

void publishRuntimeSnapshot(
    RuntimeMailbox& mailbox,
    std::shared_ptr<const lumen::EditorLiveRuntimeSnapshot> snapshot,
    bool localEdgeReachable) {
    std::lock_guard lock(mailbox.mutex);
    mailbox.connectivity = RuntimeMailbox::Connectivity{
        snapshot->source == lumen::EditorRuntimeSource::ControlPlane,
        localEdgeReachable ? std::optional{true} : std::nullopt,
    };
    // The protocol already validated each event and expanded it into a
    // replacement snapshot. Retain only the newest complete view per source.
    std::erase_if(mailbox.snapshots, [&](const auto& old) {
        return old->source == snapshot->source;
    });
    mailbox.snapshots.push_back(std::move(snapshot));
    mailbox.error.reset();
    mailbox.wakeEditor();
}

void publishRuntimeError(
    RuntimeMailbox& mailbox,
    std::string error,
    bool localEdgeReachable = false) {
    std::lock_guard lock(mailbox.mutex);
    mailbox.connectivity = RuntimeMailbox::Connectivity{
        false, localEdgeReachable};
    mailbox.error = std::move(error);
    mailbox.wakeEditor();
}

class ManagedRuntimeClient {
public:
    ManagedRuntimeClient(
        lumen::EditorManagedTarget target,
        std::string authGeneration,
        RuntimeMailbox& mailbox)
        : target_(std::move(target)),
          authGeneration_(std::move(authGeneration)),
          mailbox_(mailbox),
          worker_([this](std::stop_token stop) { run(stop); }),
          probe_([this](std::stop_token stop) { probe(stop); }) {}

    ~ManagedRuntimeClient() { stop(); }

    void stop() {
        worker_.request_stop();
        probe_.request_stop();
    }

private:
    lumen::EditorManagedTarget target_;
    std::string authGeneration_;
    RuntimeMailbox& mailbox_;
    std::atomic_bool writerReachable_{};
    std::jthread worker_;
    std::jthread probe_;

    // Local probes never block WebSocket reads. A foreground sight request
    // shares the bounded credential lifetime of the existing writer probe.
    void probe(std::stop_token stop) {
        using Clock = std::chrono::steady_clock;
        auto checkAt = Clock::now() + std::chrono::seconds(5);
        auto sightAt = Clock::time_point::max();
        std::uint64_t generation{};
        std::optional<LocalEdgeCredential> binding;
        while (!stop.stop_requested()) {
            bool monitor{};
            {
                std::unique_lock lock(mailbox_.mutex);
                const bool changed = mailbox_.work.wait_until(
                    lock, stop, std::min(checkAt, sightAt),
                    [&] { return generation != mailbox_.sightGeneration; });
                if (stop.stop_requested()) break;
                generation = mailbox_.sightGeneration;
                monitor = mailbox_.monitorSight;
                if (changed && monitor) checkAt = Clock::now();
            }
            if (Clock::now() >= checkAt) {
                const auto requestedAt = Clock::now();
                std::optional<RuntimeMailbox::WriterProof> proof;
                bool currentWriter = false;
                try {
                    const auto credential = loadRuntimeCredential(target_.endpoint, authGeneration_);
                    binding = localEdgeCredential(credential, target_.homeId);
                    if (binding) {
                        const auto current = fetchLocalRuntimeSnapshot(target_, *binding, 4, stop);
                        const auto version = fetchWriterVersion(target_, *binding, stop);
                        proof = RuntimeMailbox::WriterProof{version, requestedAt};
                        currentWriter = current->worldRevision == version.revision;
                    }
                } catch (const SessionChanged& error) {
                    std::lock_guard lock(mailbox_.mutex);
                    mailbox_.sessionChanged = error.what();
                    mailbox_.wakeEditor();
                    return;
                } catch (const std::exception&) {
                    // Missing, inactive and unreachable writers are read-only.
                }
                if (stop.stop_requested()) break;
                if (!currentWriter) binding.reset();
                writerReachable_ = currentWriter;
                {
                    std::lock_guard lock(mailbox_.mutex);
                    mailbox_.localWriterReachable = currentWriter;
                    if (proof) mailbox_.writerVersion = std::move(proof);
                    mailbox_.wakeEditor();
                }
                checkAt = Clock::now() + std::chrono::seconds(5);
            }
            sightAt = Clock::time_point::max();
            if (!monitor || !binding) continue;
            {
                std::lock_guard lock(mailbox_.mutex);
                if (!mailbox_.monitorSight || generation != mailbox_.sightGeneration) continue;
            }
            const auto requestedAt = Clock::now();
            std::optional<LocalSightSample> sample;
            try {
                const auto url = endpointApiBase(binding->endpoint)
                    + "/homes/" + percentEncodePath(target_.homeId) + "/sight";
                const auto response = lumen::readEditorHttp(url, binding->token,
                    {.timeoutSeconds = 2, .maximumBytes = 1024U * 1024U}, stop);
                if (response) sample = decodeLocalSight(*response, target_.homeId, requestedAt);
            } catch (const std::exception&) {
                // Unavailable evidence clears the ray without creating a detection.
            }
            if (stop.stop_requested()) break;
            {
                std::lock_guard lock(mailbox_.mutex);
                if (generation == mailbox_.sightGeneration) {
                    mailbox_.sight = std::move(sample);
                    mailbox_.sightUpdated = true;
                    mailbox_.wakeEditor();
                }
            }
            sightAt = Clock::now() + std::chrono::seconds(1);
        }
    }

    static void retryDelay(std::stop_token stop) {
        for (int attempt = 0; attempt < 20 && !stop.stop_requested();
             ++attempt) {
            std::this_thread::sleep_for(
                std::chrono::milliseconds(50));
        }
    }

    void run(std::stop_token stop) {
        bool haveSnapshot = false;
        auto& localEdgeReachable = writerReachable_;
        lumen::EditorLiveProtocolState protocol(target_.homeId);
        while (!stop.stop_requested()) {
            try {
                if (!haveSnapshot) localEdgeReachable = false;
                RuntimeCredential credential =
                    loadRuntimeCredential(target_.endpoint, authGeneration_);
                if (!haveSnapshot) {
                    localEdgeReachable = false;
                    ManagedRuntimeFetch fetched =
                        fetchPreferredRuntimeSnapshot(
                            target_, credential, stop);
                    if (stop.stop_requested()) break;
                    auto snapshot = std::move(fetched.snapshot);
                    localEdgeReachable =
                        fetched.localEdgeReachable;
                    if (!localEdgeReachable) {
                        // Only the version probe may restore write access after disconnect.
                        std::lock_guard lock(mailbox_.mutex);
                        mailbox_.localWriterReachable = false;
                        mailbox_.wakeEditor();
                    }
                    if (snapshot->source == lumen::EditorRuntimeSource::LocalEdge) {
                        publishRuntimeSnapshot(mailbox_, snapshot, localEdgeReachable);
                        // Keep the local view available while the cloud is offline.
                        // A cloud subscription requires a control-plane baseline.
                        snapshot = fetchCloudRuntimeSnapshot(target_, credential, stop);
                        if (stop.stop_requested()) break;
                    }
                    protocol.replaceWith(*snapshot);
                    publishRuntimeSnapshot(mailbox_, snapshot, localEdgeReachable);
                    haveSnapshot = true;
                }

                const std::string eventsUrl =
                    websocketApiBase(target_.endpoint)
                    + "/homes/"
                    + percentEncodePath(target_.homeId)
                    + "/events?after_sequence="
                    + std::to_string(protocol.sequence());
                const auto streamStarted =
                    std::chrono::steady_clock::now();
                // Rotate thirty seconds before the coordinator's 12-minute deadline.
                const auto rotationDeadline =
                    streamStarted + std::chrono::seconds(690);
                if (stop.stop_requested()) break;
                lumen::EditorLiveWebSocket socket(
                    eventsUrl, credential.accessToken,
                    lumen::kEditorLiveMaximumMessageBytes, stop);
                if (stop.stop_requested()) break;
                // A successful authenticated upgrade restores connectivity
                // immediately even when there are no newer events.
                {
                    std::lock_guard lock(mailbox_.mutex);
                    mailbox_.authenticatedStreamOpened = true;
                    mailbox_.connectivity = RuntimeMailbox::Connectivity{
                        true, localEdgeReachable ? std::optional{true} : std::nullopt};
                    mailbox_.wakeEditor();
                }
                bool resyncRequired{};
                lumen::EditorLiveReceiveDisposition terminal =
                    lumen::EditorLiveReceiveDisposition::RotationDue;
                while (!stop.stop_requested()) {
                    lumen::EditorLiveReceiveResult received =
                        socket.receive(stop, rotationDeadline);
                    if (received.disposition
                        != lumen::EditorLiveReceiveDisposition::
                            BinaryMessage) {
                        terminal = received.disposition;
                        break;
                    }
                    if (stop.stop_requested()) break;
                    lumen::EditorLiveDecodedFrame decoded =
                        protocol.accept(received.message);
                    if (decoded.disposition
                        == lumen::EditorLiveFrameDisposition::
                            ResyncRequired) {
                        resyncRequired = true;
                        haveSnapshot = false;
                        publishRuntimeError(
                            mailbox_,
                            "Live event sequence gap detected; "
                            "fetching a complete runtime snapshot",
                            localEdgeReachable);
                        break;
                    }
                    if (decoded.snapshot) {
                        publishRuntimeSnapshot(
                            mailbox_, decoded.snapshot, localEdgeReachable);
                    }
                    if (decoded.disposition
                        == lumen::EditorLiveFrameDisposition::Ignored) {
                        continue;
                    }
                }
                const auto streamDuration =
                    std::chrono::steady_clock::now() - streamStarted;
                if (!stop.stop_requested()
                    && streamDuration >= std::chrono::minutes(10)) {
                    credential = refreshRuntimeCredential(
                        std::move(credential), target_.endpoint);
                }
                if (!stop.stop_requested() && !resyncRequired
                    && terminal
                        == lumen::EditorLiveReceiveDisposition::Closed) {
                    haveSnapshot = false;
                    publishRuntimeError(
                        mailbox_,
                        "Live event stream disconnected; reconnecting "
                        "with sequence resumption",
                        localEdgeReachable);
                }
            } catch (const SessionChanged& error) {
                std::lock_guard lock(mailbox_.mutex);
                mailbox_.sessionChanged = error.what();
                mailbox_.wakeEditor();
                return;
            } catch (const std::exception& error) {
                if (stop.stop_requested()) break;
                if (!localEdgeReachable) {
                    std::lock_guard lock(mailbox_.mutex);
                    mailbox_.localWriterReachable = false;
                }
                publishRuntimeError(
                    mailbox_, error.what(), localEdgeReachable);
                haveSnapshot = false;
            }
            if (!stop.stop_requested()) retryDelay(stop);
        }
    }
};

enum class ViewportInteraction {
    None,
    Creation,
    GizmoTransform,
    Knife,
    Erase,
};

enum class TransformMode {
    Translate,
    Rotate,
    Scale,
};

enum class GizmoAxis {
    X,
    Y,
    Z,
};

enum class SnapStage {
    Inactive,
    PickFrom,
    PickTo,
};

enum class CollectionPromptAction {
    None,
    CreateRoot,
    CreateNested,
    Rename,
};

struct VertexHit {
    std::string entityId;
    std::size_t vertexIndex{};
    lumen::Vec3 point;
    float screenDistance{};
    float depth{};
};

enum class SceneHitKind {
    Voxel,
    Surface,
    Entity,
};

struct SceneHit {
    SceneHitKind kind{SceneHitKind::Entity};
    std::string id;
    std::optional<lumen::VoxelKey> voxel;
    lumen::Vec3 point;
};

struct SceneLabel {
    std::string object;
    std::optional<std::size_t> pathKey;
};

struct KeyframeFields {
    std::int64_t atMs{};
    std::array<double, 3> worldPosition{};
    std::array<double, 3> gazeDirection{};

    bool operator==(const KeyframeFields&) const = default;
};

struct PathEditDraft {
    std::string entityId;
    std::shared_ptr<const lumen::SpatialWorld> world;
    std::size_t keyframeIndex{};
    KeyframeFields initial;
    KeyframeFields fields;
    std::string error{};

    [[nodiscard]] bool pending() const { return fields != initial; }

    [[nodiscard]] lumen::PersonPath editedPath() const {
        const auto& person = world->entities.at(entityId);
        auto path = *person.personPath;
        auto& key = path.keyframes.at(keyframeIndex);
        // A position or gaze edit must not round a sub-millisecond key time.
        if (fields.atMs != initial.atMs) {
            constexpr std::int64_t scale = 1'000'000;
            if (fields.atMs < 0 || fields.atMs > std::numeric_limits<std::int64_t>::max() / scale) {
                throw std::out_of_range("Path time is outside the supported range.");
            }
            key.atNs = fields.atMs * scale;
        }
        if (fields.worldPosition != initial.worldPosition) {
            const auto& p = fields.worldPosition;
            key.positionOffset = lumen::Vec3{p[0], p[1], p[2]} - lumen::detail::personAnchor(person);
        }
        if (fields.gazeDirection != initial.gazeDirection) {
            const auto& g = fields.gazeDirection;
            const lumen::Vec3 gaze{g[0], g[1], g[2]};
            if (!lumen::finite(gaze) || lumen::lengthSquared(gaze) <= 1e-12) {
                throw std::invalid_argument("Path gaze must be finite and non-zero.");
            }
            key.gazeDirection = lumen::normalized(gaze);
        }
        return path;
    }
};

struct DuplicateDraft {
    std::weak_ptr<const lumen::SpatialWorld> world;
    std::string id;
    lumen::EditorMesh outline;
    lumen::Vec3 step;
    int copies{1};
    bool open{true};
    bool cancelled{};
    std::string error;
};

using lumen::ExplorerKind;

struct ExplorerMatch {
    ExplorerKind kind;
    std::string id;
    std::string label;
};

constexpr std::size_t kExplorerResultLimit = 100;

struct OutlinerCache {
    std::shared_ptr<const lumen::SpatialWorld> world;
    std::size_t cameras{};
    std::size_t people{};
    bool hasHiddenPerson{};
    std::optional<bool> hasScanCells;
    bool hasSightBlocker{};
    std::vector<std::string> editablePeople;
    std::size_t paths{};
    bool looping{};
    std::set<std::int64_t> keyframes;
    std::vector<std::string> objectIds;
    std::map<std::string, std::vector<std::string>>
        objectsByCollection;
    std::map<std::string, std::vector<std::string>>
        childCollections;
    bool hasHidden{};
    std::string query;
    std::vector<ExplorerMatch> matches;

    [[nodiscard]] bool needsScanReview() {
        if (!world || hasSightBlocker) return false;
        if (!hasScanCells) {
            hasScanCells = std::any_of(world->voxels.begin(), world->voxels.end(), [](const auto& cell) {
                return cell.second.provenance == lumen::Provenance::Reconstructed;
            });
        }
        return *hasScanCells;
    }
};

class EditorShell {
public:
    explicit EditorShell(CommandLine commandLine)
        : commandLine_(std::move(commandLine)) {}

    ~EditorShell() {
        shutdown();
    }

    [[nodiscard]] bool initialize() {
        showWorkspace_ = commandLine_.workspaceSmokeTest;
        if (!SDL_Init(SDL_INIT_VIDEO | SDL_INIT_GAMEPAD)) {
            std::fprintf(stderr, "SDL_Init failed: %s\n", SDL_GetError());
            return false;
        }
        SDL_SetAppMetadata(
            "LumenSight Editor", LUMEN_VERSION,
            "io.lumensight.lumen.editor");
        loadPreferences();
        if (commandLine_.worldPath
            && !loadLocalLayout(*commandLine_.worldPath, false)) {
            std::fprintf(
                stderr, "Could not open editor world: %s\n",
                application_.lastError().c_str());
            return false;
        }
        if (!commandLine_.worldPath && !commandLine_.managedTarget && commandLine_.interactive()) {
            showDemoView();
            visitedLocalLayout_ = true;
            refreshRecoveryList();
            offerRecovery_ = !recoveryCopies_.empty() && !alreadyOffered(recoveryCopies_.front().second);
        }
        if (commandLine_.managedTarget) {
            try {
                ManagedWorldSession session =
                    loadManagedWorld(*commandLine_.managedTarget);
                if (!application_.openProject(session.working->projectPath())) {
                    throw std::runtime_error(
                        application_.lastError());
                }
                application_.attachManagedHome(
                    *commandLine_.managedTarget, session.worldRevision);
                if (application_.ingestRuntimeSnapshot(
                        session.runtimeSnapshot)
                    != lumen::EditorRuntimeIngestResult::Applied) {
                    throw std::runtime_error(
                        "Could not initialize the selected home's "
                        "runtime state");
                }
                managedWorld_ = std::move(session);
                baseActivatedAt_ = std::chrono::steady_clock::now();
                application_.setLocalWriterReachable(managedWorld_->localWriterReachable);
                notification_ =
                    "Managed home world verified and loaded. "
                    "Connected to the selected property.";
            } catch (const std::exception& error) {
                if (commandLine_.interactive()) {
                    SDL_ShowSimpleMessageBox(SDL_MESSAGEBOX_ERROR, "Could not open property", error.what(), nullptr);
                }
                std::fprintf(
                    stderr,
                    "Could not initialize managed home: %s\n",
                    error.what());
                return false;
            }
        }
        if (commandLine_.managedTarget) {
            runtimeClient_ = std::make_unique<ManagedRuntimeClient>(
                *commandLine_.managedTarget, managedWorld_->authGeneration, runtimeMailbox_);
        }
        if (commandLine_.backendOverride) {
            preferences_.backend = *commandLine_.backendOverride;
        }
        startupPreferences_ = preferences_;
        stagedPreferences_ = preferences_;

        IMGUI_CHECKVERSION();
        ImGui::CreateContext();
        ImGuiIO& io = ImGui::GetIO();
#if defined(_WIN32)
        const auto windowsRoot = environment("WINDIR");
        const auto fontPath = windowsRoot.empty() ? std::filesystem::path{}
            : pathFromUtf8(windowsRoot.c_str()) / "Fonts/segoeui.ttf";
#elif defined(__APPLE__)
        const std::filesystem::path fontPath = "/System/Library/Fonts/Supplemental/Arial.ttf";
#else
        const std::filesystem::path fontPath = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
#endif
        std::error_code fontError;
        if (std::filesystem::is_regular_file(fontPath, fontError)) {
            io.FontDefault = io.Fonts->AddFontFromFileTTF(pathToUtf8(fontPath).c_str(), 15.0F);
        }
        if (!io.FontDefault) io.FontDefault = io.Fonts->AddFontDefaultVector();
        imguiIniPathText_ =
            pathToUtf8(
                preferencesPath_.parent_path()
                / "imgui-layout.ini");
        io.IniFilename = commandLine_.interactive() ? imguiIniPathText_.c_str() : nullptr;
        io.ConfigFlags |= ImGuiConfigFlags_NavEnableKeyboard;
        io.ConfigFlags |= ImGuiConfigFlags_NavEnableGamepad;
#if defined(IMGUI_HAS_DOCK)
        io.ConfigFlags |= ImGuiConfigFlags_DockingEnable;
#endif
        configureStyle();

        if (!initializeGraphics()) return false;
        showEditorWindow();
        updateDisplayRefreshRate();
        updateTitle(true);
        lastFrameTicks_ = SDL_GetTicksNS();
        return true;
    }

    [[nodiscard]] int run() {
        if (commandLine_.graphicsInfo) {
            printGraphicsInfo();
            return 0;
        }
        if (commandLine_.workspaceSmokeTest) {
            workspace_ = std::make_unique<lumen::DesktopWorkspace>();
            workspace_->checkInstallation(commandLine_.startupSmokeTest);
            const auto deadline = SDL_GetTicks() + 15000;
            bool presented = false;
            do {
                pumpEvents();
                if (!running_) return 6;
                beginUiFrame();
                drawEditor();
                // The final result must reach a real window, even if the
                // service finished during a swapchain transition.
                presented = render() && !workspace_->checkingInstallation();
                SDL_Delay(5);
            } while (!presented && SDL_GetTicks() < deadline);
            return presented && workspace_->installationHealthy() ? 0 : 6;
        }
        if (commandLine_.smokeTest) {
            if (!runSmokeTest()) return 3;
            // The writer fixture must observe the worker's request before we cancel it.
            const auto pending = environment("LUMEN_SMOKE_RUNTIME_PENDING");
            if (commandLine_.managedTarget && !pending.empty()) {
                const auto marker = pathFromUtf8(pending.c_str());
                const auto deadline = SDL_GetTicks() + 3'000;
                while (!std::filesystem::exists(marker)) {
                    if (SDL_GetTicks() >= deadline) {
                        std::fputs("Background runtime request did not reach the test server\n", stderr);
                        return 3;
                    }
                    SDL_Delay(10);
                }
            }
            return 0;
        }
        if (commandLine_.runtimeSmokeTest) {
            return runRuntimeSmokeTest() ? 0 : 4;
        }
        if (commandLine_.managedSaveSmokeTest) {
            return runManagedSaveSmokeTest() ? 0 : 5;
        }
        while (running_) {
            pumpEvents();
            if (!running_) break;
            applyPendingGraphicsPreferences();
            if (!running_) break;
            pickCache_.discardIfChanged(application_.snapshot());
            checkDraft(SDL_GetTicks());
            if (!beginInteractiveFrame(SDL_GetWindowFlags(window_))) continue;
            drawEditor();
            render();
            throttleFrameRate();
        }
        if (!graphicsFailed_ && window_ && commandLine_.interactive()) {
            retireCheckpoint();
            rememberEditorWindow();
            if (layout_) {
                layout_->outliner = showOutliner_;
                layout_->inspector = showInspector_;
                layout_->timeline = showTimeline_;
                layout_->liveState = showLiveState_;
                layout_->options = showOptions_;
                try {
                    lumen::saveEditorLayout(layoutPath_, *layout_);
                } catch (const std::exception&) {
                    std::fputs("Could not save window layout. Check access to editor preferences.\n", stderr);
                }
            }
        }
        return graphicsFailed_ ? 7 : 0;
    }

private:
    lumen::EditorApplication application_;
    CommandLine commandLine_;
    RuntimeMailbox runtimeMailbox_;
    std::unique_ptr<ManagedRuntimeClient> runtimeClient_;
    std::optional<ManagedWorldSession> managedWorld_;
    std::future<ManagedWorldSession> reviewing_;
    std::jthread reviewWorker_;
    std::optional<PendingPublication> publishing_;
    std::jthread publishWorker_;
    bool reapplyDraft_{};
    SDL_Window* window_{};
    SDL_Renderer* sdlRenderer_{};
    std::unique_ptr<PortableViewportRenderer> portableViewport_;
#if LUMEN_SDL_HAS_VULKAN
    std::unique_ptr<lumen::IEditorRenderer> gpuRenderer_;
    bool imguiVulkanInitialized_{};
    std::uint64_t rendererGeneration_{};
    lumen::EditorRendererNativeHandles imguiRendererHandles_;
    lumen::detail::EditorBatchBuilder gpuBatch_;
    lumen::EditorRenderFrame workspaceFrame_;
    bool recordedUi_{};
#endif
    bool imguiSdlRendererInitialized_{};
    bool imguiPlatformInitialized_{};
    lumen::GraphicsBackend effectiveBackend_{
        lumen::GraphicsBackend::Portable};
    bool running_{true};
    bool graphicsFailed_{};
    unsigned presentationFailures_{};
    bool middleLook_{};
    bool requestClose_{};
    bool showOptions_{};
    bool showOutliner_{true};
    bool showInspector_{true};
    bool showLiveState_{true};
    bool showSight_{};
    std::chrono::steady_clock::time_point sightDeadline_{};
    std::chrono::steady_clock::time_point baseActivatedAt_{};
    std::int64_t nextRuntimeDeadline_{};
    bool offerRecovery_{};
    bool showWorkspace_{};
    bool visitedLocalLayout_{};
    bool showTimeline_{true};
    std::unique_ptr<lumen::DesktopWorkspace> workspace_;
    bool openViewportContextMenu_{};
    bool resetWorkspaceLayout_{};
    bool viewportVisible_{};
    bool viewportFocused_{};
    bool viewportHovered_{};
    bool graphicsApplyPending_{};
    bool graphicsRestartRequired_{};
    std::optional<lumen::GraphicsPreferences> pendingGraphicsPreferences_;
    std::string notification_;
    DialogMailbox dialog_;
    lumen::GraphicsPreferences preferences_;
    lumen::GraphicsPreferences startupPreferences_;
    lumen::GraphicsPreferences stagedPreferences_;
    std::filesystem::path preferencesPath_;
    bool preferencesReadFailed_{};
    std::filesystem::path layoutPath_;
    std::optional<lumen::EditorLayout> layout_;
    std::filesystem::path recoveryDraft_;
    std::filesystem::path recoveryRoot_;
    std::filesystem::path otherRecoveryRoot_;
    std::filesystem::path recentPath_;
    std::filesystem::path checkpointDirectory_;
    std::future<void> checkpoint_;
    lumen::DraftSchedule schedule_;
    std::uint64_t checkDraftAt_{};
    std::vector<std::filesystem::path> recent_;
    std::vector<std::pair<std::filesystem::file_time_type, std::filesystem::path>> recoveryCopies_;
    std::string imguiIniPathText_;
    std::vector<std::string> preferenceWarnings_;
    lumen::EditorRect viewportRect_;
    std::uint64_t lastFrameTicks_{};
    std::uint64_t activeUntilMs_{};
    bool movingCamera_{};
    std::uint32_t displayRefreshRate_{60};
    std::uint64_t fpsWindowStarted_{};
    std::uint64_t framesInFpsWindow_{};
    double displayedFps_{};
    double accumulatorSeconds_{};
    float dpiScale_{1.0F};
    std::string lastWindowTitle_;
    ViewportInteraction viewportInteraction_{ViewportInteraction::None};
    lumen::EditorPoint interactionStart_;
    lumen::EditorPoint interactionCurrent_;
    std::optional<lumen::Vec3> creationStart_;
    std::optional<lumen::Vec3> creationCurrent_;
    TransformMode transformMode_{TransformMode::Translate};
    std::optional<GizmoAxis> activeGizmoAxis_;
    lumen::Vec3 gizmoPivot_;
    lumen::Vec3 gizmoTranslation_;
    double gizmoRotationRadians_{};
    lumen::Vec3 gizmoScaleFactors_{1.0, 1.0, 1.0};
    std::map<std::string, lumen::EditorMesh> transformOriginalMeshes_;
    std::map<std::string, lumen::EditorMesh> transformPreviewMeshes_;
    std::optional<std::string> lastEraseObject_;
    lumen::EditorPickCache pickCache_;
    lumen::EditorPoint lastSelectMouse_{-10'000.0F, -10'000.0F};
    std::size_t selectThroughIndex_{};
    std::optional<std::string> selectedCollection_;
    CollectionPromptAction collectionPromptAction_{
        CollectionPromptAction::None};
    bool collectionPromptNeedsOpen_{};
    std::string collectionPromptBase_;
    std::array<char, 256> collectionNameBuffer_{};
    std::optional<PathEditDraft> pathEditDraft_;
    bool revealPathKey_{};
    std::optional<DuplicateDraft> duplicate_;
    std::size_t selectedPathKeyframeIndex_{};
    SnapStage snapStage_{SnapStage::Inactive};
    std::optional<std::pair<std::string, std::size_t>> snapFrom_;
    std::optional<lumen::GraphicsCapabilities>
        cachedGraphicsCapabilities_;
    std::uint64_t capabilitiesGeneration_{
        std::numeric_limits<std::uint64_t>::max()};
    std::vector<std::string> cachedAdapterLabels_;
    std::vector<const char*> cachedAdapterLabelPointers_;
    OutlinerCache outlinerCache_;
    std::optional<ExplorerMatch> revealInInspector_;
    std::array<char, 128> findText_{};
    bool focusFind_{};
    bool focusViewport_{};
    bool revealSelection_{};
    DeferredFileAction deferredFileAction_{DeferredFileAction::None};
    std::optional<std::filesystem::path> deferredOpenPath_;

    void invalidateGraphicsCapabilityCache() {
        cachedGraphicsCapabilities_.reset();
        capabilitiesGeneration_ =
            std::numeric_limits<std::uint64_t>::max();
        cachedAdapterLabels_.clear();
        cachedAdapterLabelPointers_.clear();
    }

    void updateDisplayRefreshRate() {
        displayRefreshRate_ = 60;
        if (!window_) return;
        const SDL_DisplayID display = SDL_GetDisplayForWindow(window_);
        const SDL_DisplayMode* mode =
            display == 0
            ? nullptr : SDL_GetCurrentDisplayMode(display);
        if (!mode || !std::isfinite(mode->refresh_rate)
            || mode->refresh_rate < 1.0F) {
            return;
        }
        displayRefreshRate_ = static_cast<std::uint32_t>(
            std::clamp(std::lround(mode->refresh_rate), 1L, 1000L));
    }

    void loadPreferences() {
        char* preferenceDirectory =
            SDL_GetPrefPath("LumenSight", "LightEngine");
        if (preferenceDirectory) {
            auto profile = pathFromUtf8(preferenceDirectory);
            SDL_free(preferenceDirectory);
            const bool nightly = environment("LUMEN_RELEASE_CHANNEL") == "nightly";
            const auto base = profile;
            if (nightly) profile /= "nightly";
            preferencesPath_ = lumen::graphicsPreferencesPath(profile);
            if (commandLine_.interactive()) {
                recoveryRoot_ = profile / "Recovery";
                otherRecoveryRoot_ = (nightly ? base : base / "nightly") / "Recovery";
                recentPath_ = profile / "recent-layouts.txt";
            }
        } else {
            preferencesPath_ = lumen::graphicsPreferencesPath(
                std::filesystem::temp_directory_path()
                / "LumenSight");
        }
        const lumen::GraphicsPreferencesLoadResult loaded =
            lumen::loadGraphicsPreferences(preferencesPath_);
        preferences_ = loaded.preferences;
        preferencesReadFailed_ = loaded.readFailed;
        preferenceWarnings_ = loaded.warnings;
        if (commandLine_.interactive()) {
            layoutPath_ = preferencesPath_.parent_path() / "window.txt";
            layout_ = lumen::loadEditorLayout(layoutPath_);
            if (layout_) {
                showOutliner_ = layout_->outliner;
                showInspector_ = layout_->inspector;
                showTimeline_ = layout_->timeline;
                showLiveState_ = layout_->liveState;
                showOptions_ = layout_->options;
            }
        }
    }

    void configureStyle() {
        float displayScale = window_
            ? SDL_GetWindowDisplayScale(window_)
            : SDL_GetDisplayContentScale(SDL_GetPrimaryDisplay());
        if (!std::isfinite(displayScale) || displayScale <= 0.0F) {
            displayScale = 1.0F;
        }
        dpiScale_ = std::max(0.75F, displayScale);
        if (startupPreferences_.uiScalePercent != 0) {
            dpiScale_ = static_cast<float>(
                startupPreferences_.uiScalePercent) / 100.0F;
        }
        ui::applyStyle(dpiScale_);
    }

    [[nodiscard]] bool initializeGraphics() {
        const bool wantsVulkan =
            preferences_.backend != lumen::GraphicsBackend::Portable
            && !lumen::forceSoftwareRendererFromEnvironment();
#if LUMEN_SDL_HAS_VULKAN
        if (wantsVulkan && lumen::vulkanRendererCompiled()) {
            if (initializeVulkan()) return true;
            if (commandLine_.smokeTest
                && commandLine_.backendOverride
                    == lumen::GraphicsBackend::Vulkan) {
                std::fprintf(
                    stderr,
                    "Strict Vulkan smoke-test initialization failed: %s\n",
                    notification_.c_str());
                return false;
            }
            notification_ =
                "Vulkan unavailable; using the portable renderer. "
                + notification_;
        }
#else
        static_cast<void>(wantsVulkan);
#endif
        return initializePortable();
    }

    [[nodiscard]] SDL_Window* createWindow(SDL_WindowFlags flags) {
        if (commandLine_.interactive()) {
            std::vector<lumen::EditorBounds> areas;
            int count{};
            const std::unique_ptr<SDL_DisplayID[], decltype(&SDL_free)> displays(
                SDL_GetDisplays(&count), SDL_free);
            for (int i = 0; displays && i < count; ++i) {
                SDL_Rect area{};
                if (SDL_GetDisplayUsableBounds(displays[static_cast<std::size_t>(i)], &area)) {
                    areas.push_back({area.x, area.y, area.w, area.h});
                }
            }
            const auto fitted = lumen::fitEditorWindow(
                layout_ ? std::optional{layout_->normal} : std::nullopt, areas);
            if (!layout_) layout_.emplace();
            layout_->normal = fitted;
        }
        return SDL_CreateWindow(
            application_.windowTitle().c_str(),
            layout_ ? layout_->normal.width : kInitialWidth,
            layout_ ? layout_->normal.height : kInitialHeight,
            flags | SDL_WINDOW_RESIZABLE | SDL_WINDOW_HIGH_PIXEL_DENSITY
                | SDL_WINDOW_HIDDEN);
    }

    void showEditorWindow() {
        if (layout_) {
            const auto& window = layout_->normal;
            SDL_SetWindowMinimumSize(window_, std::min(1000, window.width), std::min(650, window.height));
            SDL_SetWindowPosition(window_, window.x, window.y);
        } else {
            SDL_SetWindowMinimumSize(window_, 1000, 650);
            SDL_SetWindowPosition(window_, SDL_WINDOWPOS_CENTERED, SDL_WINDOWPOS_CENTERED);
        }
        SDL_ShowWindow(window_);
        if (layout_ && layout_->maximized) SDL_MaximizeWindow(window_);
        SDL_RaiseWindow(window_);
    }

    void rememberEditorWindow() {
        if (!window_ || !layout_) return;
        const auto flags = SDL_GetWindowFlags(window_);
        if ((flags & (SDL_WINDOW_MINIMIZED | SDL_WINDOW_FULLSCREEN)) != 0) return;
        layout_->maximized = (flags & SDL_WINDOW_MAXIMIZED) != 0;
        if (layout_->maximized) return;
        auto& normal = layout_->normal;
        int width{}, height{}, x{}, y{};
        if (SDL_GetWindowSize(window_, &width, &height) && width > 0 && height > 0) {
            normal.width = width;
            normal.height = height;
        }
        if (SDL_GetWindowPosition(window_, &x, &y)) {
            normal.x = x;
            normal.y = y;
        }
    }

    [[nodiscard]] bool initializePortable() {
        application_.setVoxelInstancing(false);
        if (window_) {
            SDL_DestroyWindow(window_);
            window_ = nullptr;
        }
        window_ = createWindow(0);
        if (!window_) {
            std::fprintf(
                stderr, "SDL_CreateWindow failed: %s\n", SDL_GetError());
            return false;
        }
        // The portable rasterizer can still use a GPU for SDL presentation.
        const auto* driver = lumen::forceSoftwareRendererFromEnvironment()
            ? SDL_SOFTWARE_RENDERER : nullptr;
        sdlRenderer_ = SDL_CreateRenderer(window_, driver);
        if (!sdlRenderer_) {
            std::fprintf(
                stderr, "SDL_CreateRenderer failed: %s\n", SDL_GetError());
            return false;
        }
        SDL_SetRenderVSync(
            sdlRenderer_,
            preferences_.presentation
                    == lumen::GraphicsPresentation::VSync
                ? 1 : 0);
        if (!ImGui_ImplSDL3_InitForSDLRenderer(window_, sdlRenderer_)) {
            std::fprintf(stderr, "ImGui SDL platform initialization failed\n");
            return false;
        }
        imguiPlatformInitialized_ = true;
        if (!ImGui_ImplSDLRenderer3_Init(sdlRenderer_)) {
            std::fprintf(stderr, "ImGui SDL renderer initialization failed\n");
            return false;
        }
        imguiSdlRendererInitialized_ = true;
        portableViewport_ =
            std::make_unique<PortableViewportRenderer>(sdlRenderer_);
        effectiveBackend_ = lumen::GraphicsBackend::Portable;
        invalidateGraphicsCapabilityCache();
        return true;
    }

#if LUMEN_SDL_HAS_VULKAN
    [[nodiscard]] static bool imguiHandlesCompatible(
        const lumen::EditorRendererNativeHandles& first,
        const lumen::EditorRendererNativeHandles& second) {
        return first.instance == second.instance
            && first.physicalDevice == second.physicalDevice
            && first.device == second.device
            && first.queue == second.queue
            && first.renderPass == second.renderPass
            && first.queueFamily == second.queueFamily
            && first.colorFormat == second.colorFormat
            && first.sampleCount == second.sampleCount;
    }

    [[nodiscard]] bool initializeVulkan() {
        window_ = createWindow(SDL_WINDOW_VULKAN);
        if (!window_) {
            notification_ = SDL_GetError();
            return false;
        }
        lumen::EditorRendererCreateInfo createInfo;
        createInfo.window = window_;
        createInfo.shaderDirectory =
            pathToUtf8(pathFromUtf8(SDL_GetBasePath()) / "shaders");
#if !defined(NDEBUG)
        createInfo.enableValidation = true;
#endif
        std::string error;
        gpuRenderer_ = lumen::createEditorRenderer(
            createInfo, preferences_, &error);
        const lumen::EditorRendererNativeHandles handles =
            gpuRenderer_->nativeHandles();
        if (handles.device == 0 || handles.renderPass == 0) {
            notification_ = error.empty()
                ? gpuRenderer_->graphicsInfo() : error;
            gpuRenderer_->shutdown();
            gpuRenderer_.reset();
            SDL_DestroyWindow(window_);
            window_ = nullptr;
            return false;
        }
        if (!initializeImGuiVulkanBackends()) {
            gpuRenderer_->shutdown();
            gpuRenderer_.reset();
            SDL_DestroyWindow(window_);
            window_ = nullptr;
            return false;
        }
        application_.setVoxelInstancing(true);
        effectiveBackend_ = lumen::GraphicsBackend::Vulkan;
        invalidateGraphicsCapabilityCache();
        return true;
    }

    [[nodiscard]] bool initializeImGuiVulkanBackends() {
        if (!ImGui_ImplSDL3_InitForVulkan(window_)) {
            notification_ =
                "ImGui SDL Vulkan platform initialization failed";
            return false;
        }
        imguiPlatformInitialized_ = true;
        if (!initializeImGuiVulkan()) {
            ImGui_ImplSDL3_Shutdown();
            imguiPlatformInitialized_ = false;
            return false;
        }

        // The SDL backend caches mouse capture, focus, and the native window
        // identity. A Vulkan state replacement recreates the SDL surface, so
        // start the replacement backend with no input carried across from the
        // Apply click that initiated the transaction.
        ImGuiIO& io = ImGui::GetIO();
        io.ClearEventsQueue();
        io.ClearInputKeys();
        SDL_CaptureMouse(false);
        SDL_SetWindowMouseGrab(window_, false);
        middleLook_ = false;
        application_.clearInput();
        cancelViewportInteraction();
        return true;
    }

    [[nodiscard]] bool initializeImGuiVulkan() {
        if (!gpuRenderer_) return false;
        const lumen::EditorRendererNativeHandles handles =
            gpuRenderer_->nativeHandles();
        if (handles.device == 0 || handles.renderPass == 0) return false;
        ImGui_ImplVulkan_InitInfo initInfo{};
        initInfo.ApiVersion = VK_API_VERSION_1_1;
        initInfo.Instance = reinterpret_cast<VkInstance>(handles.instance);
        initInfo.PhysicalDevice =
            reinterpret_cast<VkPhysicalDevice>(handles.physicalDevice);
        initInfo.Device = reinterpret_cast<VkDevice>(handles.device);
        initInfo.QueueFamily = handles.queueFamily;
        initInfo.Queue = reinterpret_cast<VkQueue>(handles.queue);
        initInfo.DescriptorPoolSize = 64;
        initInfo.MinImageCount = std::max(2U, handles.minimumImageCount);
        initInfo.ImageCount =
            std::max(initInfo.MinImageCount, handles.imageCount);
        initInfo.PipelineInfoMain.RenderPass =
            reinterpret_cast<VkRenderPass>(handles.renderPass);
        initInfo.PipelineInfoMain.MSAASamples =
            static_cast<VkSampleCountFlagBits>(handles.sampleCount);
        if (!ImGui_ImplVulkan_Init(&initInfo)) {
            notification_ = "ImGui Vulkan renderer initialization failed";
            return false;
        }
        imguiVulkanInitialized_ = true;
        gpuRenderer_->setOverlayRecorder(
            [](void* owner, void* commandBuffer) {
                static_cast<EditorShell*>(owner)->recordedUi_ = true;
                ImGui_ImplVulkan_RenderDrawData(
                    ImGui::GetDrawData(),
                    static_cast<VkCommandBuffer>(commandBuffer));
            },
            this);
        rendererGeneration_ =
            gpuRenderer_->nativeHandles().generation;
        imguiRendererHandles_ = gpuRenderer_->nativeHandles();
        return true;
    }

    void shutdownImGuiVulkan() {
        if (!imguiVulkanInitialized_) return;
        if (gpuRenderer_) {
            gpuRenderer_->setOverlayRecorder(nullptr, nullptr);
            std::string error;
            if (!gpuRenderer_->waitIdle(error)
                && notification_.empty()) {
                notification_ =
                    "Unable to drain Vulkan UI work: " + error;
            }
        }
        ImGui_ImplVulkan_Shutdown();
        imguiVulkanInitialized_ = false;
        imguiRendererHandles_ = {};
    }

    void shutdownImGuiVulkanBackends() {
        shutdownImGuiVulkan();
        if (imguiPlatformInitialized_) {
            ImGui_ImplSDL3_Shutdown();
            imguiPlatformInitialized_ = false;
        }
    }
#endif

    void shutdown() {
        publishWorker_ = {};
        reviewWorker_ = {};
        workspace_.reset();
        runtimeClient_.reset();
#if LUMEN_SDL_HAS_VULKAN
        shutdownImGuiVulkan();
        if (gpuRenderer_) {
            gpuRenderer_->shutdown();
            gpuRenderer_.reset();
        }
#endif
        portableViewport_.reset();
        if (imguiSdlRendererInitialized_) {
            ImGui_ImplSDLRenderer3_Shutdown();
            imguiSdlRendererInitialized_ = false;
        }
        if (imguiPlatformInitialized_) {
            ImGui_ImplSDL3_Shutdown();
            imguiPlatformInitialized_ = false;
        }
        if (ImGui::GetCurrentContext()) ImGui::DestroyContext();
        if (sdlRenderer_) {
            SDL_DestroyRenderer(sdlRenderer_);
            sdlRenderer_ = nullptr;
        }
        if (window_) {
            SDL_DestroyWindow(window_);
            window_ = nullptr;
        }
        SDL_Quit();
    }

    void pumpEvents() {
        pollRuntimeMailbox();
        pollWorldReview();
        pollPublication();
        bool runtimeWake{};
        SDL_Event event;
        while (SDL_PollEvent(&event)) {
            if (event.type == SDL_EVENT_USER && event.user.data1 == &runtimeMailbox_) {
                runtimeWake = true;
                continue;
            }
            activeUntilMs_ = SDL_GetTicks() + 500;
            ImGui_ImplSDL3_ProcessEvent(&event);
            if (event.type == SDL_EVENT_QUIT
                || event.type == SDL_EVENT_WINDOW_CLOSE_REQUESTED) {
                requestClose_ = true;
            } else if (event.type == SDL_EVENT_WINDOW_MOVED || event.type == SDL_EVENT_WINDOW_RESIZED
                || event.type == SDL_EVENT_WINDOW_MAXIMIZED || event.type == SDL_EVENT_WINDOW_RESTORED) {
                if (event.window.windowID == SDL_GetWindowID(window_)) rememberEditorWindow();
            } else if (event.type == SDL_EVENT_WINDOW_FOCUS_LOST) {
                middleLook_ = false;
                application_.clearInput();
                cancelViewportInteraction();
                if (snapStage_ != SnapStage::Inactive) cancelSnap();
            } else if (
                event.type == SDL_EVENT_WINDOW_DISPLAY_CHANGED
                || event.type
                    == SDL_EVENT_WINDOW_DISPLAY_SCALE_CHANGED) {
                updateDisplayRefreshRate();
                if (startupPreferences_.uiScalePercent == 0) configureStyle();
            } else if (event.type == SDL_EVENT_KEY_DOWN
                       && !event.key.repeat) {
                handleShortcut(event.key.key, event.key.mod);
            }
        }
        // A worker may have published after the pre-input check.
        if (runtimeWake) pollRuntimeMailbox(true);
        pollDialog();
        if (requestClose_) {
            requestClose_ = false;
            {
                std::lock_guard lock(dialog_.mutex);
                if (dialog_.operation != DialogOperation::None) {
                    notification_ =
                        "Finish or cancel the open file dialog before "
                        "closing the editor.";
                    return;
                }
            }
            if (publishing_) {
                publishing_->closeWhenSaved = true;
                return;
            }
            if (confirmDiscardOrSave(
                    "closing", DeferredFileAction::CloseEditor)) {
                running_ = false;
            }
        }
    }

    void rejectManagedSession(const std::string& reason) {
        if (runtimeClient_) runtimeClient_->stop();
        reviewWorker_.request_stop();
        application_.rejectManagedAccess();
        showSight_ = false;
        notification_ = reason;
    }

    void pollRuntimeMailbox(bool acknowledgeWake = false) {
        if (!managedWorld_ || application_.managedAccessRejected()) return;
        const auto now = std::chrono::steady_clock::now();
        const auto flags = SDL_GetWindowFlags(window_);
        const bool foreground = (flags & SDL_WINDOW_INPUT_FOCUS)
            && !(flags & (SDL_WINDOW_MINIMIZED | SDL_WINDOW_HIDDEN));
        const bool monitor = showSight_ && showLiveState_ && !showWorkspace_
            && (foreground || commandLine_.sightSmokeTest)
            && !application_.readOnly() && !application_.dirty();
        const bool previouslyConflicted = application_.managedWorldReloadRequired();
        std::optional<RuntimeMailbox::WriterProof> writer;
        std::optional<LocalSightSample> sight;
        bool sightUpdated{};
        std::deque<
            std::shared_ptr<const lumen::EditorLiveRuntimeSnapshot>>
            snapshots;
        std::optional<std::string> error;
        std::optional<RuntimeMailbox::Connectivity> connectivity;
        std::optional<std::string> sessionChanged;
        std::optional<bool> localWriterReachable;
        {
            std::lock_guard lock(runtimeMailbox_.mutex);
            if (acknowledgeWake) runtimeMailbox_.wakeQueued = false;
            sessionChanged = std::move(runtimeMailbox_.sessionChanged);
            if (runtimeMailbox_.monitorSight != monitor) {
                runtimeMailbox_.monitorSight = monitor;
                ++runtimeMailbox_.sightGeneration;
                runtimeMailbox_.sight.reset();
                runtimeMailbox_.sightUpdated = false;
                runtimeMailbox_.work.notify_all();
            }
            sightUpdated = std::exchange(runtimeMailbox_.sightUpdated, false);
            sight = std::exchange(runtimeMailbox_.sight, std::nullopt);
            writer = std::exchange(runtimeMailbox_.writerVersion, std::nullopt);
            snapshots.swap(runtimeMailbox_.snapshots);
            error = std::move(runtimeMailbox_.error);
            runtimeMailbox_.error.reset();
            connectivity = runtimeMailbox_.connectivity;
            runtimeMailbox_.connectivity.reset();
            localWriterReachable = runtimeMailbox_.localWriterReachable;
            runtimeMailbox_.localWriterReachable.reset();
        }
        if (sessionChanged) {
            rejectManagedSession(*sessionChanged);
            return;
        }
        for (const auto& snapshot : snapshots) {
            const lumen::EditorRuntimeIngestResult result =
                application_.ingestRuntimeSnapshot(snapshot);
            if (result == lumen::EditorRuntimeIngestResult::WrongHome) {
                notification_ =
                    "Ignored a runtime snapshot for another home.";
            }
        }
        if (connectivity) {
            application_.setRuntimeConnectivity(
                connectivity->cloudReachable,
                connectivity->edgeReachable.value_or(
                    application_.liveRuntime() && application_.liveRuntime()->edgeReachable));
        }
        if (localWriterReachable) {
            application_.setLocalWriterReachable(*localWriterReachable);
        }
        const auto wallNow = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();
        if (!snapshots.empty() || connectivity || localWriterReachable || wallNow >= nextRuntimeDeadline_) {
            nextRuntimeDeadline_ = application_.expireRuntimeObservations(wallNow)
                .value_or(std::numeric_limits<std::int64_t>::max());
        }
        if (error) notification_ = *error;
        if (writer && writer->requestedAt >= baseActivatedAt_
            && (writer->version.revision != managedWorld_->worldRevision
                || writer->version.digest != managedWorld_->digest)) {
            // The monitor can observe our own commit before the PUT receipt.
            // Keep this proof for comparison with the acknowledged digest.
            if (publishing_) publishing_->observedWriter = std::move(writer->version);
            else application_.requireManagedWorldReload();
        }
        if (!publishing_ && !previouslyConflicted && application_.managedWorldReloadRequired()) {
            notification_ = "The active layout changed. Review it in Live Home.";
            if (application_.dirty() && preserveDraft()) {
                notification_ += " Draft saved in " + pathToUtf8(recoveryDraft_);
            }
        }
        if (monitor && sight && now < sight->expires) {
            sightDeadline_ = sight->expires;
            application_.setLocalSight(std::move(sight->frame));
        } else if (!monitor || sightUpdated || now >= sightDeadline_) {
            application_.setLocalSight(std::nullopt);
        }
    }

    void navigateHistory(bool redo) {
        const auto before = application_.snapshot();
        if (redo) application_.redo();
        else application_.undo();
        if (application_.snapshot().world != before.world) pathEditDraft_.reset();
    }

    void handleShortcut(SDL_Keycode key, SDL_Keymod modifiers) {
        ImGuiIO& io = ImGui::GetIO();
        if (io.WantTextInput) return;
        if (duplicate_) {
            if (key == SDLK_ESCAPE) duplicate_->cancelled = true;
            return;
        }
#if defined(__APPLE__)
        const bool primary = (modifiers & SDL_KMOD_GUI) != 0;
#else
        const bool primary = (modifiers & SDL_KMOD_CTRL) != 0;
#endif
        const bool alternate = (modifiers & SDL_KMOD_ALT) != 0;
        const bool shift = (modifiers & SDL_KMOD_SHIFT) != 0;
        if (showWorkspace_) {
            if (workspace_ && primary && key == SDLK_F) {
                workspace_->focusSearch();
            }
            return;
        }
        const bool viewportReady =
            viewportVisible_ && viewportFocused_
            && !ImGui::IsPopupOpen(
                nullptr, ImGuiPopupFlags_AnyPopup);
        if (primary && key == SDLK_F && !ImGui::IsPopupOpen(nullptr, ImGuiPopupFlags_AnyPopup)) {
            showOutliner_ = focusFind_ = true;
            return;
        }
        if (primary && !alternate && !shift && key == SDLK_J) {
            if (viewportReady && !middleLook_ && viewportInteraction_ == ViewportInteraction::None
                && snapStage_ == SnapStage::Inactive) beginDuplicate();
            return;
        }
        const bool plain = !primary && !alternate && !shift;
        const bool back = alternate && !primary && !shift && key == SDLK_LEFT;
        if (back || (plain && (key == SDLK_HOME || key == SDLK_COMMA || key == SDLK_PERIOD))) {
            if (!viewportReady || middleLook_ || viewportInteraction_ != ViewportInteraction::None
                || snapStage_ != SnapStage::Inactive) return;
            if (back) application_.session().previousView();
            else if (key == SDLK_HOME) application_.session().frameLayout(viewportAspectRatio());
            else {
                refreshOutlinerCache(application_.snapshot());
                if (const auto at = adjacentKeyframe(key == SDLK_PERIOD)) seekKeyframe(*at);
            }
            return;
        }
        if (key == SDLK_APPLICATION || key == SDLK_MENU
            || (key == SDLK_F10 && shift)) {
            if (viewportReady) openViewportContextMenu_ = true;
            return;
        }
        const bool digitKey = key >= SDLK_1 && key <= SDLK_8;
        const bool commandKey =
            (primary
             && (key == SDLK_S || key == SDLK_O || key == SDLK_N
                 || key == SDLK_Z || key == SDLK_Y))
            || (alternate && (key == SDLK_H || digitKey))
            || key == SDLK_H || key == SDLK_ESCAPE
            || key == SDLK_DELETE || key == SDLK_G || key == SDLK_K
            || key == SDLK_R
            || (key == SDLK_S && alternate
                && application_.session().status().tool
                    == lumen::EditorTool::Select)
            || key == SDLK_F || key == SDLK_X || digitKey
            || (key >= SDLK_F1 && key <= SDLK_F4)
            || key == SDLK_P || key == SDLK_LEFTBRACKET
            || key == SDLK_RIGHTBRACKET || key == SDLK_GRAVE;
        const bool globalCommand =
            primary
            && (key == SDLK_S || key == SDLK_O || key == SDLK_N
                || key == SDLK_Z || key == SDLK_Y);
        const bool cancellingViewportAction =
            key == SDLK_ESCAPE
            && (viewportInteraction_ != ViewportInteraction::None
                || snapStage_ != SnapStage::Inactive);
        if (commandKey && !globalCommand && !viewportReady
            && !cancellingViewportAction) {
            return;
        }
        if (commandKey && key != SDLK_ESCAPE) {
            if (snapStage_ != SnapStage::Inactive) cancelSnap();
            cancelViewportInteraction();
        }
        const bool authoredShortcut =
            (primary
             && (key == SDLK_N || key == SDLK_O
                 || key == SDLK_Z || key == SDLK_Y))
            || (alternate && key == SDLK_H)
            || key == SDLK_H || key == SDLK_DELETE
            || key == SDLK_X;
        if (application_.readOnly() && authoredShortcut) {
            notification_ =
                "Managed home is read-only until its bound local writer is reachable.";
            return;
        }
        if (application_.managed() && primary
            && (key == SDLK_N || key == SDLK_O)) {
            notification_ =
                "A managed editor is pinned to its selected home.";
            return;
        }
        if (primary && key == SDLK_S) {
            requestSave(shift);
        } else if (primary && key == SDLK_O) {
            requestOpen();
        } else if (primary && key == SDLK_N) {
            if (confirmDiscardOrSave(
                    "creating a new layout",
                    DeferredFileAction::NewLayout)) {
                newLocalLayout();
            }
        } else if (primary && (key == SDLK_Y || (key == SDLK_Z && shift))) {
            navigateHistory(true);
        } else if (primary && key == SDLK_Z) {
            navigateHistory(false);
        } else if (alternate && key == SDLK_H) {
            application_.showAllHidden();
        } else if (shift && !primary && key == SDLK_H) {
            application_.session().showOnlySelection();
        } else if (key == SDLK_H) {
            application_.hideSelection();
        } else if (key == SDLK_ESCAPE) {
            if (snapStage_ != SnapStage::Inactive) {
                cancelSnap();
            }
            cancelViewportInteraction();
        } else if (key == SDLK_DELETE) {
            if (application_.session().status().selectionMode
                == lumen::EditorSelectionMode::Object) {
                application_.session().handleKey("Delete");
                application_.invalidateRenderFrame();
            }
        } else if (key == SDLK_G) {
            transformMode_ = TransformMode::Translate;
            notification_ =
                "Move gizmo active; drag an X, Y, or Z handle.";
        } else if (key == SDLK_R) {
            transformMode_ = TransformMode::Rotate;
            notification_ =
                "Rotate gizmo active; drag an X, Y, or Z ring.";
        } else if (
            key == SDLK_S && alternate
            && application_.session().status().tool
                == lumen::EditorTool::Select) {
            transformMode_ = TransformMode::Scale;
            notification_ =
                "Scale gizmo active; drag an X, Y, or Z handle.";
        } else if (key == SDLK_K) {
            if (snapStage_ != SnapStage::Inactive) cancelSnap();
            application_.session().handleKey("K");
            cancelViewportInteraction();
        } else if (key == SDLK_F) {
            focusSelection();
        } else if (key == SDLK_X) {
            extrudeSelectedFace();
        } else if (alternate && key >= SDLK_1 && key <= SDLK_6) {
            const int choice = static_cast<int>(key - SDLK_1);
            lumen::EditorSession& editor = application_.session();
            if (editor.status().tool == lumen::EditorTool::Add) {
                editor.setPrimitive(static_cast<lumen::EditorPrimitive>(
                    std::min(choice, 5)));
            } else if (
                editor.status().tool
                == lumen::EditorTool::Components) {
                editor.setComponentPreset(
                    static_cast<lumen::ComponentPreset>(choice));
            }
        } else if (key >= SDLK_1 && key <= SDLK_8 && !alternate) {
            chooseTool(static_cast<std::size_t>(key - SDLK_1));
        } else if (key >= SDLK_F1 && key <= SDLK_F4) {
            const int number =
                1 + static_cast<int>(key - SDLK_F1);
            application_.session().handleKey(
                "F" + std::to_string(number));
            application_.invalidateRenderFrame();
        } else if (key == SDLK_P) {
            application_.session().handleKey("P");
        } else if (key == SDLK_LEFTBRACKET) {
            application_.session().handleKey("[");
        } else if (key == SDLK_RIGHTBRACKET) {
            application_.session().handleKey("]");
        } else if (key == SDLK_GRAVE) {
            application_.session().handleKey("`");
            application_.invalidateRenderFrame();
        }
    }

    void advanceFixedSimulation(bool visible) {
        const std::uint64_t now = SDL_GetTicksNS();
        const double elapsed = std::clamp(
            static_cast<double>(now - lastFrameTicks_) / 1'000'000'000.0,
            0.0, 0.1);
        lastFrameTicks_ = now;
        accumulatorSeconds_ += elapsed;

        ImGuiIO& io = ImGui::GetIO();
        lumen::EditorMovementInput input;
        if (visible && !io.WantTextInput
            && viewportVisible_
            && viewportFocused_
            && !ImGui::IsPopupOpen(
                nullptr, ImGuiPopupFlags_AnyPopup)
            && viewportInteraction_ == ViewportInteraction::None) {
            input.right =
                (ImGui::IsKeyDown(ImGuiKey_D) ? 1.0 : 0.0)
                - (ImGui::IsKeyDown(ImGuiKey_A) ? 1.0 : 0.0);
            input.up =
                (ImGui::IsKeyDown(ImGuiKey_E) ? 1.0 : 0.0)
                - (ImGui::IsKeyDown(ImGuiKey_Q) ? 1.0 : 0.0);
            input.forward =
                (ImGui::IsKeyDown(ImGuiKey_W) ? 1.0 : 0.0)
                - (ImGui::IsKeyDown(ImGuiKey_S) && !io.KeyAlt
                    ? 1.0 : 0.0);
            input.speedMultiplier =
                ImGui::IsKeyDown(ImGuiKey_LeftShift)
                    || ImGui::IsKeyDown(ImGuiKey_RightShift)
                ? 4.0
                : ImGui::IsKeyDown(ImGuiKey_LeftCtrl)
                    || ImGui::IsKeyDown(ImGuiKey_RightCtrl)
                ? 0.25 : 1.0;
        }
        movingCamera_ = input.right != 0 || input.up != 0 || input.forward != 0;
        application_.setMovementInput(input);
        while (accumulatorSeconds_ >= kFixedStepSeconds) {
            application_.fixedUpdate(kFixedStepSeconds);
            accumulatorSeconds_ -= kFixedStepSeconds;
        }

        if (!visible) {
            fpsWindowStarted_ = 0;
            framesInFpsWindow_ = 0;
            return;
        }
        if (fpsWindowStarted_ == 0) fpsWindowStarted_ = now;
        ++framesInFpsWindow_;
        const double fpsWindow = static_cast<double>(
            now - fpsWindowStarted_) / 1'000'000'000.0;
        if (fpsWindow >= 0.5) {
            displayedFps_ =
                static_cast<double>(framesInFpsWindow_) / fpsWindow;
            framesInFpsWindow_ = 0;
            fpsWindowStarted_ = now;
        }
    }

    void beginUiFrame() {
#if LUMEN_SDL_HAS_VULKAN
        if (gpuRenderer_) ImGui_ImplVulkan_NewFrame();
#endif
        if (sdlRenderer_) ImGui_ImplSDLRenderer3_NewFrame();
        ImGui_ImplSDL3_NewFrame();
        ImGui::NewFrame();
    }

    [[nodiscard]] bool beginInteractiveFrame(SDL_WindowFlags flags) {
        const bool visible = (flags & (SDL_WINDOW_MINIMIZED | SDL_WINDOW_HIDDEN)) == 0;
        // Drain queued ImGui input even when we skip building the window contents.
        beginUiFrame();
        if (showWorkspace_) lastFrameTicks_ = SDL_GetTicksNS();
        else advanceFixedSimulation(visible);
        if (visible) return true;

#if defined(IMGUI_HAS_DOCK)
        // Omitting an existing dockspace for a frame can detach its panels.
        const ImGuiID dockspaceId = ImHashStr(kWorkspaceDockspaceName);
        if (ImGui::DockBuilderGetNode(dockspaceId)) {
            ImGui::DockSpaceOverViewport(
                dockspaceId, ImGui::GetMainViewport(), ImGuiDockNodeFlags_KeepAliveOnly);
        }
#endif
        ImGui::EndFrame();
        // Presentation cannot pace a hidden window. Leave events queued for
        // pumpEvents and wake below the simulation's 100 ms elapsed-time cap.
        static_cast<void>(SDL_WaitEventTimeout(nullptr, 50));
        return false;
    }

#if defined(IMGUI_HAS_DOCK)
    void buildDefaultWorkspace(
        ImGuiID dockspaceId,
        const ImGuiViewport& viewport) {
        ImGui::DockBuilderRemoveNode(dockspaceId);
        const ImGuiDockNodeFlags workspaceFlags =
            static_cast<ImGuiDockNodeFlags>(
                ImGuiDockNodeFlags_DockSpace)
            | static_cast<ImGuiDockNodeFlags>(
                ImGuiDockNodeFlags_PassthruCentralNode);
        ImGui::DockBuilderAddNode(
            dockspaceId, workspaceFlags);
        ImGui::DockBuilderSetNodePos(dockspaceId, viewport.WorkPos);
        ImGui::DockBuilderSetNodeSize(dockspaceId, viewport.WorkSize);

        const float timelineShare = std::clamp(
            140.0F * dpiScale_ / viewport.WorkSize.y, 0.12F, 0.26F);
        const float panelShare = std::clamp(
            348.0F * dpiScale_ / viewport.WorkSize.x, 0.20F, 0.36F);
        ImGuiID center = dockspaceId;
        const ImGuiID timeline = ImGui::DockBuilderSplitNode(
            center, ImGuiDir_Down, timelineShare, nullptr, &center);
        const ImGuiID right = ImGui::DockBuilderSplitNode(
            center, ImGuiDir_Right, panelShare, nullptr, &center);
        ImGuiID objectExplorer = right;
        const ImGuiID inspector = ImGui::DockBuilderSplitNode(
            objectExplorer, ImGuiDir_Down, 0.53F,
            nullptr, &objectExplorer);

        // Clear the malformed floating-window settings produced by older
        // shells before assigning the versioned workspace.
        ImGui::ClearWindowSettings("Viewport");
        ImGui::ClearWindowSettings("Object Explorer");
        ImGui::ClearWindowSettings("Inspector");
        ImGui::ClearWindowSettings("Timeline");
        ImGui::ClearWindowSettings("Live Home");
        ImGui::ClearWindowSettings("Graphics Options");
        ImGui::DockBuilderDockWindow("Viewport", center);
        ImGui::DockBuilderDockWindow(
            "Object Explorer", objectExplorer);
        ImGui::DockBuilderDockWindow("Inspector", inspector);
        ImGui::DockBuilderDockWindow("Live Home", inspector);
        ImGui::DockBuilderDockWindow("Timeline", timeline);
        ImGui::DockBuilderFinish(dockspaceId);
    }

    void drawWorkspaceDockspace() {
        const ImGuiViewport* viewport = ImGui::GetMainViewport();
        const ImGuiID dockspaceId =
            ImHashStr(kWorkspaceDockspaceName);
        const bool missing =
            ImGui::DockBuilderGetNode(dockspaceId) == nullptr;
        const bool rebuild = missing || resetWorkspaceLayout_;
        const bool explicitlyReset = resetWorkspaceLayout_;
        resetWorkspaceLayout_ = false;
        // Finish the split nodes before DockSpaceOverViewport lays them out.
        // Rebuilding afterwards leaves the first frame with a tiny viewport.
        if (rebuild) {
            buildDefaultWorkspace(dockspaceId, *viewport);
            if (explicitlyReset) {
                showOutliner_ = showInspector_ = showTimeline_ = true;
                showOptions_ = false;
                notification_ = "Workspace layout reset";
            }
        }

#if LUMEN_SDL_HAS_VULKAN
        const bool transparentGpuWorkspace =
            gpuRenderer_ != nullptr;
        if (transparentGpuWorkspace) {
            // DockSpaceOverViewport records a root WindowBg quad whenever its
            // central node contains a window, even with PassthruCentralNode.
            // Vulkan has already composited the world at this point, so make
            // only that host quad transparent. Docked tool panels draw their
            // normal backgrounds later.
            ImGui::PushStyleColor(
                ImGuiCol_WindowBg,
                ImVec4(0.0F, 0.0F, 0.0F, 0.0F));
        }
#endif
        ImGui::DockSpaceOverViewport(
            dockspaceId, viewport,
            ImGuiDockNodeFlags_PassthruCentralNode);
#if LUMEN_SDL_HAS_VULKAN
        if (transparentGpuWorkspace) {
            ImGui::PopStyleColor();
        }
#endif
    }
#endif

    void drawEditor() {
        if (workspace_ && commandLine_.interactive()) {
            bool ready = showWorkspace_ && !application_.dirty() && !publishing_ && !reviewing_.valid();
            {
                std::lock_guard lock(dialog_.mutex);
                ready = ready && dialog_.operation == DialogOperation::None;
            }
            // Keep the normal save/discard guard even after the updater acknowledges the request.
            if (workspace_->requestUpdateClose(ready)) requestClose_ = true;
        }
        if (showWorkspace_) {
            if (!workspace_) workspace_ = std::make_unique<lumen::DesktopWorkspace>();
            viewportVisible_ = viewportFocused_ = viewportHovered_ = false;
            if (workspace_->draw(dpiScale_, visitedLocalLayout_, !commandLine_.smokeTest)) {
                showWorkspace_ = false;
                visitedLocalLayout_ = true;
                lastFrameTicks_ = SDL_GetTicksNS();
            }
            if (commandLine_.interactive()) static_cast<void>(workspace_->drawNotices(dpiScale_));
            updateTitle(false);
            return;
        }
        drawMainMenu();
#if defined(IMGUI_HAS_DOCK)
        drawWorkspaceDockspace();
#endif
        drawViewport();
        if (showOutliner_) drawOutliner();
        if (showInspector_) drawInspector();
        if (showLiveState_ && application_.managed()) drawLiveState();
        if (showOptions_) drawOptions();
        if (showTimeline_) drawTimeline();
        drawDuplicatePrompt();
        drawRecoveryOffer();
        drawNotifications();
        if (commandLine_.interactive() && !commandLine_.managedTarget) {
            if (!workspace_) workspace_ = std::make_unique<lumen::DesktopWorkspace>();
            if (workspace_->drawNotices(dpiScale_)) {
                cancelViewportInteraction();
                application_.clearInput();
                visitedLocalLayout_ = showWorkspace_ = true;
            }
        }
        updateTitle(false);
    }

    void showDemoView() {
        lumen::EditorCamera camera;
        camera.position = {-6.5, 8.7, -11.5};
        camera.rotationEulerDegrees = {-31.5, 29.5, 0.0};
        camera.horizontalFovDegrees = 57.0;
        application_.session().setCamera(camera);
        application_.setCutawayEnabled(true);
    }

    void toggleCutaway() {
        if (snapStage_ != SnapStage::Inactive) cancelSnap();
        cancelViewportInteraction();
        application_.setCutawayEnabled(!application_.cutawayEnabled());
    }

    void drawMainMenu() {
        ImGui::PushStyleVar(
            ImGuiStyleVar_FramePadding, ImVec2(10.0F * dpiScale_, 12.0F * dpiScale_));
        const bool menu = ImGui::BeginMainMenuBar();
        ImGui::PopStyleVar();
        if (!menu) return;
        const float size = ImGui::GetFontSize();
        ui::drawBrand(dpiScale_);
        const bool canAuthor = !application_.readOnly();
        const bool localFileActions =
            canAuthor && !application_.managed();
        if (!application_.managed() && ImGui::MenuItem("Workspace")) {
            cancelViewportInteraction();
            showWorkspace_ = true;
            visitedLocalLayout_ = true;
            viewportVisible_ = viewportFocused_ = viewportHovered_ = false;
            application_.clearInput();
        }
        if (ImGui::BeginMenu("File")) {
            if (ImGui::MenuItem("New Empty Layout", nullptr, false, localFileActions)
                && confirmDiscardOrSave("creating an empty layout", DeferredFileAction::NewEmptyLayout)) {
                newLocalLayout(true);
            }
            if (ImGui::MenuItem(
                    "New Default Home", kNewShortcut, false,
                    localFileActions)
                && confirmDiscardOrSave(
                    "creating a new layout",
                    DeferredFileAction::NewLayout)) {
                newLocalLayout();
            }
            if (ImGui::MenuItem(
                    "Open Layout...", kOpenShortcut, false,
                    localFileActions)) {
                requestOpen();
            }
            if (localFileActions) drawLayoutHistory();
            ImGui::Separator();
            if (ImGui::MenuItem(
                    application_.managed()
                        ? "Publish Home" : "Save",
                    kSaveShortcut, false,
                    !application_.managed()
                        || (canAuthor && application_.dirty() && !publishing_ && !reviewing_.valid()))) {
                requestSave(false);
            }
            if (ImGui::MenuItem(application_.managed() ? "Export Local Draft..." : "Save As...",
                                kSaveAsShortcut)) {
                requestSave(true);
            }
            if (application_.managed()) {
                if (ImGui::MenuItem("Review Latest and Reapply Draft", nullptr, false, !application_.managedAccessRejected() && !reviewing_.valid() && !publishing_)) {
                    reviewWorld(true);
                }
                if (ImGui::MenuItem("Keep Draft Copy and Reload Latest", nullptr, false, !application_.managedAccessRejected() && !reviewing_.valid() && !publishing_)) {
                    reviewWorld(false);
                }
            }
            ImGui::Separator();
            if (ImGui::MenuItem("Exit")) requestClose_ = true;
            ImGui::EndMenu();
        }
        if (ImGui::BeginMenu("Edit")) {
            if (ImGui::MenuItem(
                    "Undo", kUndoShortcut, false,
                    canAuthor && application_.store().canUndo())) {
                navigateHistory(false);
            }
            if (ImGui::MenuItem(
                    "Redo", kRedoShortcut, false,
                    canAuthor && application_.store().canRedo())) {
                navigateHistory(true);
            }
            ImGui::EndMenu();
        }
        if (ImGui::BeginMenu("View")) {
            if (ImGui::MenuItem(
                    "Cutaway", nullptr, application_.cutawayEnabled())) {
                toggleCutaway();
            }
            ImGui::Separator();
            if (ImGui::MenuItem("Find Object", kFindShortcut)) showOutliner_ = focusFind_ = true;
            if (ImGui::MenuItem("Frame Selection", "F", false,
                                application_.session().status().selection.has_value())) focusSelection();
            if (ImGui::MenuItem("Frame All", "Home")) {
                application_.session().frameLayout(viewportAspectRatio());
            }
            if (ImGui::MenuItem("Previous View", "Alt+Left", false,
                                application_.session().hasPreviousView())) {
                application_.session().previousView();
            }
            ImGui::Separator();
            ImGui::MenuItem("Object Explorer", nullptr, &showOutliner_);
            ImGui::MenuItem("Inspector", nullptr, &showInspector_);
            ImGui::MenuItem("Timeline", nullptr, &showTimeline_);
            if (application_.managed()) {
                ImGui::MenuItem(
                    "Live Home State", nullptr, &showLiveState_);
            }
            ImGui::MenuItem("Graphics Options", nullptr, &showOptions_);
            if (ImGui::MenuItem(
                    "Show Framerate", nullptr,
                    &preferences_.showFps)) {
                stagedPreferences_.showFps = preferences_.showFps;
                persistPreferences();
            }
#if defined(IMGUI_HAS_DOCK)
            ImGui::Separator();
            if (ImGui::MenuItem("Reset Workspace")) {
                resetWorkspaceLayout_ = true;
                showLiveState_ = true;
            }
#endif
            ImGui::EndMenu();
        }
        if (ImGui::BeginMenu("Object")) {
            if (ImGui::MenuItem("Duplicate...", kDuplicateShortcut, false,
                                canAuthor && application_.session().canDuplicateSelection())) {
                beginDuplicate();
            }
            ImGui::Separator();
            if (ImGui::MenuItem(
                    "Hide Selected", "H", false,
                    canAuthor && application_.session().hasObjectSelection())) {
                application_.hideSelection();
            }
            if (ImGui::MenuItem("Isolate Selection", "Shift+H", false,
                                canAuthor && application_.session().hasObjectSelection())) {
                isolateSelection();
            }
            if (ImGui::MenuItem(
                    "Show All Hidden", "Alt+H", false, canAuthor)) {
                application_.showAllHidden();
            }
            ImGui::EndMenu();
        }
        if (ImGui::BeginMenu("Help")) {
            if (ImGui::MenuItem("Navigation controls")) {
                notification_ = "MMB drag to look. WASD to move. Q/E down and up. Wheel changes field of view. F frames the selection, Home frames all, Alt+Left returns.";
            }
            if (ImGui::MenuItem("Graphics Information")) {
                showOptions_ = true;
            }
            ImGui::EndMenu();
        }
        const auto project = application_.layoutName();
        const std::string state = application_.layoutStatus();
        const float right = ImGui::GetWindowWidth() - 16.0F * dpiScale_;
        const float stateX = right - ImGui::CalcTextSize(state.c_str()).x;
        const float projectX = stateX - size * 1.5F
            - ImGui::CalcTextSize(project.c_str()).x;
        if (projectX > ImGui::GetCursorPosX() + size) {
            ImGui::SetCursorPosX(projectX);
            ImGui::TextUnformatted(project.c_str());
        }
        if (stateX > ImGui::GetCursorPosX()) {
            ImGui::SetCursorPosX(stateX);
            ImGui::TextColored(
                ImGui::GetStyleColorVec4(application_.dirty()
                    ? ImGuiCol_CheckMark : ImGuiCol_TextDisabled),
                "%s", state.c_str());
        }
        ImGui::EndMainMenuBar();
    }

    void chooseTool(std::size_t index) {
        if (snapStage_ != SnapStage::Inactive) cancelSnap();
        cancelViewportInteraction();
        application_.session().handleKey(std::to_string(index + 1));
        application_.invalidateRenderFrame();
    }

    void drawViewportHeader() {
        constexpr std::array<const char*, 8> labels{
            "Select", "Add", "Erase", "Paint",
            "Components", "Zones", "Knife", "Path",
        };
        const auto& status = application_.session().status();
        const float space = ImGui::GetContentRegionAvail().x;
        const float gap = ImGui::GetStyle().ItemSpacing.x;
        const float height = ImGui::GetFrameHeight();
        const float toggleWidth = height + ImGui::CalcTextSize("Cutaway").x + gap;
        const float available = space - toggleWidth - 2 * gap;
        const float toolWidth = 38.0F * dpiScale_;
        const float iconsWidth = labels.size() * (toolWidth + gap);
        float fullWidth = iconsWidth;
        for (const char* label : labels) {
            fullWidth += ImGui::CalcTextSize(label).x;
        }
        const auto currentTool = static_cast<std::size_t>(status.tool);
        ImGui::BeginDisabled(application_.readOnly());
        if (available < iconsWidth) {
            int chosen = static_cast<int>(currentTool);
            ImGui::SetNextItemWidth(std::max(88.0F * dpiScale_, available));
            if (ImGui::Combo("##tool", &chosen, labels.data(),
                             static_cast<int>(labels.size()))) {
                chooseTool(static_cast<std::size_t>(chosen));
            }
        } else {
            const bool withText = fullWidth <= available;
            for (std::size_t i = 0; i < labels.size(); ++i) {
                if (i != 0) ImGui::SameLine();
                ImGui::PushID(static_cast<int>(i));
                const bool active = currentTool == i;
                const ImVec2 text = ImGui::CalcTextSize(labels[i]);
                const float width = toolWidth + (withText ? text.x : 0.0F);
                const ImVec2 p = ImGui::GetCursorScreenPos();
                const ImU32 ink = ImGui::GetColorU32(
                    active ? ImGuiCol_WindowBg : ImGuiCol_Text);
                if (active) {
                    for (auto color : {ImGuiCol_Button, ImGuiCol_ButtonHovered,
                                       ImGuiCol_ButtonActive}) {
                        ImGui::PushStyleColor(
                            color, ImGui::GetStyleColorVec4(ImGuiCol_CheckMark));
                    }
                }
                if (ImGui::Button("##tool", {width, height})) chooseTool(i);
                if (active) ImGui::PopStyleColor(3);
                if (ImGui::IsItemHovered()) {
                    ImGui::SetTooltip("%s  [%zu]", labels[i], i + 1);
                }
                ui::drawToolIcon(
                    static_cast<lumen::EditorTool>(i),
                    {p.x + (withText ? 8.0F : 11.0F) * dpiScale_,
                     p.y + height * 0.5F - 8.0F * dpiScale_},
                    ink, dpiScale_);
                if (withText) {
                    ImGui::GetWindowDrawList()->AddText(
                        {p.x + 30.0F * dpiScale_, p.y + (height - text.y) * 0.5F},
                        ink, labels[i]);
                }
                ImGui::PopID();
            }
        }
        ImGui::EndDisabled();
        if (available >= 88.0F * dpiScale_) {
            ImGui::SameLine();
            ImGui::SetCursorPosX(
                ImGui::GetCursorPosX()
                + std::max(0.0F, ImGui::GetContentRegionAvail().x - toggleWidth));
        }
        bool cutaway = application_.cutawayEnabled();
        if (ImGui::Checkbox("Cutaway", &cutaway)) toggleCutaway();
        if (ImGui::IsItemHovered()) {
            ImGui::SetTooltip(
                "Reveal the room through the near walls and ceiling.\n"
                "Requires a single floor. Lighting and saved geometry stay intact.");
        }
    }

    void showPortableImage(SDL_Texture* texture, ImVec2 size) {
        // SDL's software rasterizer can overflow on large textured triangles.
        // Keep ImGui's draw order and clipping but blit this rectangle directly.
        const auto origin = ImGui::GetCursorScreenPos();
        ImGui::Dummy(size);
        struct Image {
            EditorShell* shell;
            SDL_Texture* texture;
            SDL_FRect destination;
        } image{this, texture, {origin.x, origin.y, size.x, size.y}};
        ImGui::GetWindowDrawList()->AddCallback([](const ImDrawList*, const ImDrawCmd* command) {
            const auto& draw = *static_cast<const Image*>(command->UserCallbackData);
            const auto& data = *ImGui::GetDrawData();
            const auto scale = data.FramebufferScale;
            const auto bounds = command->ClipRect;
            const SDL_Rect clip{
                static_cast<int>((bounds.x - data.DisplayPos.x) * scale.x),
                static_cast<int>((bounds.y - data.DisplayPos.y) * scale.y),
                static_cast<int>((bounds.z - bounds.x) * scale.x),
                static_cast<int>((bounds.w - bounds.y) * scale.y)};
            if (clip.w <= 0 || clip.h <= 0) return;
            const SDL_FRect target{
                (draw.destination.x - data.DisplayPos.x) * scale.x,
                (draw.destination.y - data.DisplayPos.y) * scale.y,
                draw.destination.w * scale.x, draw.destination.h * scale.y};
            auto* renderer = draw.shell->sdlRenderer_;
            if (!SDL_SetRenderClipRect(renderer, &clip)
                || !SDL_RenderTexture(renderer, draw.texture, nullptr, &target)) {
                draw.shell->failGraphics(SDL_GetError());
            }
        }, &image, sizeof(image));
    }

    // Read both halves of a large, uniform scene after ImGui composition.
    // Testing only the CPU raster buffer misses failures in the final blit.
    [[nodiscard]] bool checkPortableComposition() {
        PortableViewportRenderer probe(sdlRenderer_);
        lumen::EditorSceneFrame frame;
        frame.version = 1;
        auto* texture = probe.render(frame, 1200, 700, 100);
        if (!texture) return false;
        beginUiFrame();
        ImGui::SetNextWindowPos({0, 0});
        ImGui::SetNextWindowSize({1250, 770});
        ImGui::Begin("##portable-frame-test", nullptr, ImGuiWindowFlags_NoDecoration
            | ImGuiWindowFlags_NoSavedSettings);
        ImGui::TextUnformatted("Viewport");
        showPortableImage(texture, {1200.0F, 700.0F});
        ImGui::End();
        ImGui::Render();
        if (!SDL_SetRenderDrawColor(sdlRenderer_, 200, 0, 0, 255)
            || !SDL_RenderClear(sdlRenderer_)) return false;
        ImGui_ImplSDLRenderer3_RenderDrawData(ImGui::GetDrawData(), sdlRenderer_);
        const auto scenePixel = [&](int x, int y) {
            const SDL_Rect pixel{x, y, 1, 1};
            const std::unique_ptr<SDL_Surface, decltype(&SDL_DestroySurface)> surface(
                SDL_RenderReadPixels(sdlRenderer_, &pixel), SDL_DestroySurface);
            Uint8 r{}, g{}, b{}, a{};
            return surface && SDL_ReadSurfacePixel(surface.get(), 0, 0, &r, &g, &b, &a)
                && r == 22 && g == 24 && b == 28;
        };
        return scenePixel(800, 170) && scenePixel(100, 540);
    }

    void drawViewport() {
        if (std::exchange(focusViewport_, false)) {
            ImGui::SetNextWindowCollapsed(false);
            ImGui::SetNextWindowFocus();
        }
        // Menu actions can invalidate the stored vertices between picks.
        if (snapStage_ != SnapStage::Inactive && !application_.session().status().snapSelectionStored) {
            snapStage_ = SnapStage::Inactive;
            snapFrom_.reset();
        }
        ImGui::SetNextWindowSize(
            ImVec2(900.0F * dpiScale_, 610.0F * dpiScale_),
            ImGuiCond_FirstUseEver);
        ImGuiWindowFlags windowFlags =
            ImGuiWindowFlags_NoScrollbar
            | ImGuiWindowFlags_NoScrollWithMouse;
#if LUMEN_SDL_HAS_VULKAN
        // Vulkan composites the world before recording ImGui. Do not let the
        // viewport's parent background cover that already-rendered image.
        // The portable path still needs its normal background around the
        // viewport texture.
        if (gpuRenderer_) {
            windowFlags |= ImGuiWindowFlags_NoBackground;
        }
#endif
        const bool visible = ImGui::Begin(
            "Viewport", nullptr, windowFlags);
        viewportVisible_ = visible;
        viewportHovered_ = false;
        viewportFocused_ =
            visible
            && ImGui::IsWindowFocused(
                ImGuiFocusedFlags_RootAndChildWindows);
        if (!visible) {
            middleLook_ = false;
            ImGui::End();
            return;
        }
        drawViewportHeader();
        const ImVec2 origin = ImGui::GetCursorScreenPos();
        ImVec2 available = ImGui::GetContentRegionAvail();
        available.x = std::max(1.0F, available.x);
        available.y = std::max(1.0F, available.y);
        viewportRect_ = {origin.x, origin.y, available.x, available.y};
        application_.resizeViewport(
            static_cast<int>(available.x),
            static_cast<int>(available.y));

        if (portableViewport_) {
            float pixelDensity = SDL_GetWindowPixelDensity(window_);
            if (!std::isfinite(pixelDensity)
                || pixelDensity <= 0.0F) {
                pixelDensity = 1.0F;
            }
            SDL_Texture* texture = portableViewport_->render(
                application_.renderFrame(),
                std::max(
                    1, static_cast<int>(std::lround(
                           static_cast<float>(
                               application_.viewportWidth())
                           * pixelDensity))),
                std::max(
                    1, static_cast<int>(std::lround(
                           static_cast<float>(
                               application_.viewportHeight())
                           * pixelDensity))),
                preferences_.renderScalePercent);
            if (texture) {
                showPortableImage(texture, available);
            } else {
                ImGui::Dummy(available);
            }
        } else {
            const ImVec4 transparent{0.0F, 0.0F, 0.0F, 0.0F};
            ImGui::PushStyleColor(ImGuiCol_ChildBg, transparent);
            ImGui::BeginChild(
                "##gpu-viewport", available, false,
                ImGuiWindowFlags_NoInputs);
            ImGui::EndChild();
            ImGui::PopStyleColor();
        }
        const auto tag = drawSceneOverlays(origin, available);
        handleViewportInput(origin, available, tag);
        if (openViewportContextMenu_) {
            ImGui::OpenPopup("Viewport Context");
            openViewportContextMenu_ = false;
        }
        drawViewportContextMenu();
        drawInteractionOverlays(origin, available);
        drawFpsOverlay(origin, available);
        viewportFocused_ =
            ImGui::IsWindowFocused(
                ImGuiFocusedFlags_RootAndChildWindows);
        ImGui::End();
    }

    void handleViewportInput(
        ImVec2 origin, ImVec2 available, const SceneLabel& tag) {
        const bool hovered =
            ImGui::IsItemHovered(ImGuiHoveredFlags_AllowWhenBlockedByActiveItem);
        viewportHovered_ = hovered;
        const ImVec2 mouse = ImGui::GetIO().MousePos;
        const lumen::EditorPoint local{
            mouse.x - origin.x, mouse.y - origin.y,
        };
        if (hovered
            && (ImGui::IsMouseClicked(ImGuiMouseButton_Left)
                || ImGui::IsMouseClicked(ImGuiMouseButton_Right)
                || ImGui::IsMouseClicked(ImGuiMouseButton_Middle))) {
            ImGui::SetWindowFocus();
            viewportFocused_ = true;
        }
        if (hovered && ImGui::IsMouseClicked(ImGuiMouseButton_Left)) {
            try {
                if (tag.pathKey) {
                    selectPathKey(tag.object, *tag.pathKey);
                } else if (!tag.object.empty()) {
                    application_.session().setSelection(tag.object);
                    application_.invalidateRenderFrame();
                } else {
                    beginViewportInteraction(local);
                }
            } catch (const std::exception& error) {
                notification_ =
                    std::string("Editor interaction failed: ")
                    + error.what();
                cancelViewportInteraction();
            }
        }
        if (viewportInteraction_ != ViewportInteraction::None
            && ImGui::IsMouseDown(ImGuiMouseButton_Left)) {
            updateViewportInteraction(local);
        }
        if (viewportInteraction_ != ViewportInteraction::None
            && ImGui::IsMouseReleased(ImGuiMouseButton_Left)) {
            finishViewportInteraction();
        }
        if (hovered
            && ImGui::IsMouseClicked(ImGuiMouseButton_Right)) {
            const bool cancelledAction =
                snapStage_ != SnapStage::Inactive
                || viewportInteraction_ != ViewportInteraction::None;
            if (snapStage_ != SnapStage::Inactive) cancelSnap();
            cancelViewportInteraction();
            if (!cancelledAction) openViewportContextMenu_ = true;
        }
        if (hovered && ImGui::IsMouseClicked(ImGuiMouseButton_Middle)) {
            middleLook_ = true;
        }
        if (!ImGui::IsMouseDown(ImGuiMouseButton_Middle)) {
            middleLook_ = false;
        }
        if (middleLook_) {
            const ImVec2 delta = ImGui::GetIO().MouseDelta;
            application_.addLookDelta(delta.x, delta.y);
            ImGui::SetMouseCursor(ImGuiMouseCursor_ResizeAll);
        }
        if (hovered && std::abs(ImGui::GetIO().MouseWheel) > 0.0F) {
            lumen::EditorCamera camera = application_.session().camera();
            camera.horizontalFovDegrees = std::clamp(
                camera.horizontalFovDegrees
                    - static_cast<double>(ImGui::GetIO().MouseWheel) * 3.0,
                20.0, 140.0);
            application_.session().setCamera(camera);
        }
        static_cast<void>(available);
    }

    void drawViewportContextMenu() {
        if (!ImGui::BeginPopup("Viewport Context")) return;
        lumen::EditorSession& editor = application_.session();
        const lumen::EditorStatus& status = editor.status();
        const bool canAuthor = !application_.readOnly();
        if (ImGui::BeginMenu("Selection mode")) {
            constexpr std::array<const char*, 4> labels{
                "Object", "Vertex", "Edge", "Face",
            };
            for (std::size_t index = 0; index < labels.size(); ++index) {
                const auto mode =
                    static_cast<lumen::EditorSelectionMode>(index);
                if (ImGui::MenuItem(
                        labels[index], nullptr,
                        status.selectionMode == mode)) {
                    editor.setSelectionMode(mode);
                    application_.invalidateRenderFrame();
                }
            }
            ImGui::EndMenu();
        }

        const bool hasEditableVertices =
            !status.selectedVertexRefs.empty();
        if (hasEditableVertices && canAuthor) {
            ImGui::Separator();
            if (ImGui::MenuItem(
                    "Move gizmo", "G",
                    transformMode_ == TransformMode::Translate)) {
                transformMode_ = TransformMode::Translate;
            }
            if (ImGui::MenuItem(
                    "Rotate gizmo", "R",
                    transformMode_ == TransformMode::Rotate)) {
                transformMode_ = TransformMode::Rotate;
            }
            if (ImGui::MenuItem(
                    "Scale gizmo", "Alt+S",
                    transformMode_ == TransformMode::Scale)) {
                transformMode_ = TransformMode::Scale;
            }
            if (ImGui::MenuItem("Snap vertices...")) beginSnap();
            if (status.selectionMode == lumen::EditorSelectionMode::Face
                && status.selectedElement
                && ImGui::MenuItem("Extrude face", "X")) {
                extrudeSelectedFace();
            }
        }

        if (status.selection) {
            const lumen::WorldSnapshot current = application_.snapshot();
            const auto entity =
                current.world->entities.find(*status.selection);
            const auto surface =
                current.world->surfaces.find(*status.selection);
            const bool locked =
                entity != current.world->entities.end()
                    ? entity->second.locked
                    : surface != current.world->surfaces.end()
                        && surface->second.locked;
            const bool door =
                entity != current.world->entities.end()
                && (entity->second.kind
                        == lumen::EntityKind::HingedDoor
                    || entity->second.kind
                        == lumen::EntityKind::SlidingPanel);
            ImGui::Separator();
            if (ImGui::MenuItem("Frame selection", "F")) {
                focusSelection();
            }
            if (ImGui::MenuItem("Duplicate...", kDuplicateShortcut, false,
                                canAuthor && editor.canDuplicateSelection())) beginDuplicate();
            if (ImGui::MenuItem("Isolate selection", "Shift+H", false,
                                canAuthor && editor.hasObjectSelection())) isolateSelection();
            if (door
                && ImGui::MenuItem(
                    entity->second.parameter < 0.5
                        ? "Open door" : "Close door",
                    nullptr, false, canAuthor)) {
                editor.setComponentParameter(
                    entity->first,
                    entity->second.parameter < 0.5 ? 1.0 : 0.0);
                application_.invalidateRenderFrame();
            }
            if (ImGui::MenuItem(
                    "Delete object", "Delete", false,
                    canAuthor
                        && status.selectionMode
                            == lumen::EditorSelectionMode::Object
                        && !locked)) {
                editor.deleteSelection();
                application_.invalidateRenderFrame();
            }
            if (ImGui::MenuItem("Deselect all")) {
                editor.setSelection(std::nullopt);
                application_.invalidateRenderFrame();
            }
        }
        ImGui::EndPopup();
    }

    [[nodiscard]] static lumen::Vec3 axisVector(GizmoAxis axis) {
        switch (axis) {
        case GizmoAxis::X: return {1.0, 0.0, 0.0};
        case GizmoAxis::Y: return {0.0, 1.0, 0.0};
        case GizmoAxis::Z: return {0.0, 0.0, 1.0};
        }
        return {1.0, 0.0, 0.0};
    }

    [[nodiscard]] static ImU32 axisColor(GizmoAxis axis) {
        switch (axis) {
        case GizmoAxis::X: return IM_COL32(244, 104, 116, 255);
        case GizmoAxis::Y: return IM_COL32(103, 232, 174, 255);
        case GizmoAxis::Z: return IM_COL32(90, 150, 255, 255);
        }
        return IM_COL32(244, 104, 116, 255);
    }

    [[nodiscard]] static const char* transformLabel(
        TransformMode mode) {
        switch (mode) {
        case TransformMode::Translate: return "MOVE";
        case TransformMode::Rotate: return "ROTATE";
        case TransformMode::Scale: return "SCALE";
        }
        return "MOVE";
    }

    [[nodiscard]] static std::array<lumen::Vec3, 2> ringBasis(
        GizmoAxis axis) {
        switch (axis) {
        case GizmoAxis::X:
            return {
                lumen::Vec3{0.0, 1.0, 0.0},
                lumen::Vec3{0.0, 0.0, 1.0},
            };
        case GizmoAxis::Y:
            return {
                lumen::Vec3{1.0, 0.0, 0.0},
                lumen::Vec3{0.0, 0.0, 1.0},
            };
        case GizmoAxis::Z:
            return {
                lumen::Vec3{1.0, 0.0, 0.0},
                lumen::Vec3{0.0, 1.0, 0.0},
            };
        }
        return {
            lumen::Vec3{1.0, 0.0, 0.0},
            lumen::Vec3{0.0, 1.0, 0.0},
        };
    }

    [[nodiscard]] static lumen::Vec3 rotatePoint(
        lumen::Vec3 point,
        const lumen::Vec3& radians) {
        point = {
            point.x,
            point.y * std::cos(radians.x)
                - point.z * std::sin(radians.x),
            point.y * std::sin(radians.x)
                + point.z * std::cos(radians.x),
        };
        point = {
            point.x * std::cos(radians.y)
                + point.z * std::sin(radians.y),
            point.y,
            -point.x * std::sin(radians.y)
                + point.z * std::cos(radians.y),
        };
        return {
            point.x * std::cos(radians.z)
                - point.y * std::sin(radians.z),
            point.x * std::sin(radians.z)
                + point.y * std::cos(radians.z),
            point.z,
        };
    }

    // A pick or overlay pass uses one camera and viewport, even for dense meshes.
    struct WorldProjection {
        lumen::EditorCamera camera;
        double width;
        double height;
        lumen::EditorCameraBasis basis = lumen::cameraBasis(camera);
        double focal = lumen::cameraFocalLengthPixels(camera, width);

        [[nodiscard]] std::optional<ProjectedVertex> operator()(
            const lumen::Vec3& point) const {
            const lumen::Vec3 relative = point - camera.position;
            const double depth = lumen::dot(relative, basis.forward);
            if (depth <= camera.nearM || depth >= camera.farM) return std::nullopt;
            const double x =
                width * 0.5 + lumen::dot(relative, basis.right) * focal / depth;
            const double y =
                height * 0.5 - lumen::dot(relative, basis.up) * focal / depth;
            if (!std::isfinite(x) || !std::isfinite(y)) return std::nullopt;
            return ProjectedVertex{
                static_cast<float>(x),
                static_cast<float>(y),
                static_cast<float>(depth),
                {},
                true,
            };
        }

        [[nodiscard]] double gizmoWorldSize(const ProjectedVertex& pivot) const {
            return std::clamp(92.0 * static_cast<double>(pivot.depth) / focal, 0.18, 5.0);
        }
    };

    [[nodiscard]] WorldProjection worldProjector() const {
        return {
            application_.session().camera(),
            static_cast<double>(std::max(1, application_.viewportWidth())),
            static_cast<double>(std::max(1, application_.viewportHeight())),
        };
    }

    [[nodiscard]] static std::span<const std::array<std::uint16_t, 2>> meshEdges(
        const lumen::SpatialEntity& entity) {
        if (entity.controlVertices.empty()) return lumen::detail::boxEdges;
        return entity.controlEdges;
    }

    [[nodiscard]] static float screenSegmentDistance(
        lumen::EditorPoint point,
        lumen::EditorPoint start,
        lumen::EditorPoint end) {
        const float spanX = end.x - start.x;
        const float spanY = end.y - start.y;
        const float lengthSquared =
            spanX * spanX + spanY * spanY;
        const float amount = lengthSquared <= 1e-8F
            ? 0.0F
            : std::clamp(
                ((point.x - start.x) * spanX
                 + (point.y - start.y) * spanY)
                    / lengthSquared,
                0.0F, 1.0F);
        const float dx = point.x - (start.x + spanX * amount);
        const float dy = point.y - (start.y + spanY * amount);
        return std::sqrt(dx * dx + dy * dy);
    }

    [[nodiscard]] static std::optional<double>
    screenSegmentIntersectionAmount(
        lumen::EditorPoint edgeStart,
        lumen::EditorPoint edgeEnd,
        lumen::EditorPoint cutStart,
        lumen::EditorPoint cutEnd) {
        const double rx =
            static_cast<double>(edgeEnd.x - edgeStart.x);
        const double ry =
            static_cast<double>(edgeEnd.y - edgeStart.y);
        const double sx =
            static_cast<double>(cutEnd.x - cutStart.x);
        const double sy =
            static_cast<double>(cutEnd.y - cutStart.y);
        const double denominator = rx * sy - ry * sx;
        if (std::abs(denominator) <= 1e-9) return std::nullopt;
        const double qx =
            static_cast<double>(cutStart.x - edgeStart.x);
        const double qy =
            static_cast<double>(cutStart.y - edgeStart.y);
        const double edgeAmount = (qx * sy - qy * sx) / denominator;
        const double cutAmount = (qx * ry - qy * rx) / denominator;
        constexpr double endpointMargin = 1e-4;
        if (edgeAmount <= endpointMargin
            || edgeAmount >= 1.0 - endpointMargin
            || cutAmount < 0.0 || cutAmount > 1.0) {
            return std::nullopt;
        }
        return edgeAmount;
    }

    [[nodiscard]] std::optional<lumen::Vec3> selectedPivot() const {
        return lumen::selectedEditorVertexPivot(
            *application_.snapshot().world,
            application_.session().status().selectedVertexRefs,
            application_.session().status().playbackTimeNs,
            transformPreviewMeshes_);
    }

    [[nodiscard]] std::optional<GizmoAxis> pickGizmo(
        lumen::EditorPoint mouse,
        const lumen::Vec3& pivot) const {
        const auto projectWorld = worldProjector();
        const auto pivotScreen = projectWorld(pivot);
        if (!pivotScreen) return std::nullopt;
        const double size = projectWorld.gizmoWorldSize(*pivotScreen);
        float best =
            transformMode_ == TransformMode::Rotate
            ? 9.0F : 11.0F;
        std::optional<GizmoAxis> result;
        for (const GizmoAxis axis :
             {GizmoAxis::X, GizmoAxis::Y, GizmoAxis::Z}) {
            if (transformMode_ == TransformMode::Rotate) {
                const auto basis = ringBasis(axis);
                constexpr int segments = 48;
                constexpr double tau =
                    6.28318530717958647692;
                lumen::Vec3 previous =
                    pivot + basis[0] * (size * 0.72);
                for (int segment = 1;
                     segment <= segments; ++segment) {
                    const double angle =
                        tau * static_cast<double>(segment)
                        / static_cast<double>(segments);
                    const lumen::Vec3 current =
                        pivot
                        + basis[0]
                            * (std::cos(angle) * size * 0.72)
                        + basis[1]
                            * (std::sin(angle) * size * 0.72);
                    const auto first = projectWorld(previous);
                    const auto second = projectWorld(current);
                    if (first && second) {
                        const float distance =
                            screenSegmentDistance(
                                mouse,
                                {first->x, first->y},
                                {second->x, second->y});
                        if (distance <= best) {
                            best = distance;
                            result = axis;
                        }
                    }
                    previous = current;
                }
                continue;
            }
            const auto endpoint =
                projectWorld(pivot + axisVector(axis) * size);
            if (!endpoint) continue;
            const float distance = screenSegmentDistance(
                mouse,
                {pivotScreen->x, pivotScreen->y},
                {endpoint->x, endpoint->y});
            if (distance <= best) {
                best = distance;
                result = axis;
            }
        }
        return result;
    }

    [[nodiscard]] std::optional<VertexHit> pickAnyVertex(
        lumen::EditorPoint mouse,
        float maximumPixels = 16.0F) const {
        const lumen::WorldSnapshot current = application_.snapshot();
        const auto projectWorld = worldProjector();
        std::optional<VertexHit> closest;
        const auto cutaway = application_.cutawayObjects();
        for (const auto& [id, entity] : current.world->entities) {
            if (cutaway.contains(id)
                || lumen::editorObjectHidden(*current.world, id)) continue;
            const auto vertices = lumen::evaluatedEntityVertices(
                entity,
                application_.session().status().playbackTimeNs);
            for (std::size_t index = 0;
                 index < vertices.size(); ++index) {
                const auto projected = projectWorld(vertices[index]);
                if (!projected) continue;
                const float dx = projected->x - mouse.x;
                const float dy = projected->y - mouse.y;
                const float pixels = std::sqrt(dx * dx + dy * dy);
                if (pixels > maximumPixels) continue;
                if (!closest
                    || pixels < closest->screenDistance - 0.5F
                    || (std::abs(pixels - closest->screenDistance) <= 0.5F
                        && projected->depth < closest->depth)) {
                    closest = VertexHit{
                        id, index, vertices[index],
                        pixels, projected->depth,
                    };
                }
            }
        }
        return closest;
    }

    [[nodiscard]] std::pair<lumen::Vec3, lumen::Vec3>
    viewportSegment(lumen::EditorPoint point) const {
        const lumen::EditorCamera& camera =
            application_.session().camera();
        const lumen::EditorCameraBasis basis =
            lumen::cameraBasis(camera);
        const double width = static_cast<double>(
            std::max(1, application_.viewportWidth()));
        const double height = static_cast<double>(
            std::max(1, application_.viewportHeight()));
        const double normalizedX =
            2.0 * static_cast<double>(point.x) / width - 1.0;
        const double normalizedY =
            1.0 - 2.0 * static_cast<double>(point.y) / height;
        const double horizontalTangent = std::tan(
            camera.horizontalFovDegrees
            * std::numbers::pi / 360.0);
        const double verticalTangent =
            horizontalTangent * height / width;
        const lumen::Vec3 direction = lumen::normalized(
            basis.forward
            + basis.right * (normalizedX * horizontalTangent)
            + basis.up * (normalizedY * verticalTangent));
        return lumen::editorViewSegment(camera, direction);
    }

    [[nodiscard]] std::optional<SceneHit> pickScene(
        lumen::EditorPoint mouse,
        bool ignoreLockedSurfaces = false,
        std::size_t hitIndex = 0) {
        const auto [start, end] = viewportSegment(mouse);
        const lumen::WorldSnapshot current = application_.snapshot();
        const lumen::SpatialQuery& query = pickCache_.query(current);
        std::vector<std::string> ignored;
        const auto cutaway = application_.cutawayObjects();
        std::optional<SceneHit> zoneFallback;
        double zoneAmount = std::numeric_limits<double>::infinity();
        for (const auto& [id, entity] : current.world->entities) {
            if (cutaway.contains(id)
                || lumen::editorObjectHidden(*current.world, id)) {
                ignored.push_back(id);
                continue;
            }
            if (entity.kind != lumen::EntityKind::LightZone) continue;
            ignored.push_back(id);
            const auto amount = lumen::segmentAabbHit(
                start, end,
                lumen::evaluatedEntityBounds(
                    entity,
                    application_.session().status().playbackTimeNs));
            if (amount && *amount < zoneAmount) {
                zoneAmount = *amount;
                zoneFallback = SceneHit{
                    SceneHitKind::Entity,
                    id,
                    std::nullopt,
                    start + (end - start) * *amount,
                };
            }
        }
        for (const auto& [id, surface] : current.world->surfaces) {
            if (lumen::editorObjectHidden(*current.world, id)
                || (ignoreLockedSurfaces && surface.locked)) {
                ignored.push_back(id);
            }
        }
        std::optional<lumen::SpatialHit> hit;
        for (std::size_t index = 0; index <= hitIndex; ++index) {
            hit = lumen::firstEditorSceneHit(
                query, *current.world, start, end,
                application_.session().status().playbackTimeNs, ignored);
            if (!hit) {
                return index == 0
                    ? zoneFallback : std::nullopt;
            }
            if (index != hitIndex) {
                ignored.push_back(hit->objectId);
            }
        }
        if (current.world->entities.contains(hit->objectId)) {
            return SceneHit{
                SceneHitKind::Entity,
                hit->objectId,
                std::nullopt,
                hit->point,
            };
        }
        if (current.world->surfaces.contains(hit->objectId)) {
            return SceneHit{
                SceneHitKind::Surface,
                hit->objectId,
                std::nullopt,
                hit->point,
            };
        }
        if (hit->voxelKey) {
            return SceneHit{
                SceneHitKind::Voxel,
                hit->objectId,
                hit->voxelKey,
                hit->point,
            };
        }
        return std::nullopt;
    }

    [[nodiscard]] std::optional<SceneHit> pickZoneOutline(
        lumen::EditorPoint mouse) const {
        const lumen::WorldSnapshot current = application_.snapshot();
        const auto projectWorld = worldProjector();
        std::optional<SceneHit> closest;
        float closestPixels = 11.0F;
        for (const auto& [id, entity] : current.world->entities) {
            if (entity.kind != lumen::EntityKind::LightZone
                || lumen::editorObjectHidden(*current.world, id)) {
                continue;
            }
            const auto vertices = lumen::evaluatedEntityVertices(
                entity, application_.session().status().playbackTimeNs);
            for (const auto& edge : meshEdges(entity)) {
                if (edge[0] >= vertices.size()
                    || edge[1] >= vertices.size()) {
                    continue;
                }
                const auto first =
                    projectWorld(vertices[edge[0]]);
                const auto second =
                    projectWorld(vertices[edge[1]]);
                if (!first || !second) continue;
                const float pixels = screenSegmentDistance(
                    mouse,
                    {first->x, first->y},
                    {second->x, second->y});
                if (pixels >= closestPixels) continue;
                closestPixels = pixels;
                closest = SceneHit{
                    SceneHitKind::Entity,
                    id,
                    std::nullopt,
                    lumen::evaluatedEntityBounds(
                        entity,
                        application_.session().status().playbackTimeNs)
                        .center(),
                };
            }
        }
        return closest;
    }

    [[nodiscard]] std::optional<std::size_t> pickEntityElement(
        const lumen::SpatialEntity& entity,
        lumen::EditorSelectionMode mode,
        lumen::EditorPoint mouse) const {
        if (mode == lumen::EditorSelectionMode::Object) return 0;
        const auto projectWorld = worldProjector();
        const auto vertices = lumen::evaluatedEntityVertices(
            entity,
            application_.session().status().playbackTimeNs);
        float best = std::numeric_limits<float>::infinity();
        std::optional<std::size_t> result;
        if (mode == lumen::EditorSelectionMode::Vertex) {
            for (std::size_t index = 0;
                 index < vertices.size(); ++index) {
                const auto point = projectWorld(vertices[index]);
                if (!point) continue;
                const float dx = point->x - mouse.x;
                const float dy = point->y - mouse.y;
                const float pixels = std::sqrt(dx * dx + dy * dy);
                if (pixels < best && pixels <= 14.0F) {
                    best = pixels;
                    result = index;
                }
            }
        } else if (mode == lumen::EditorSelectionMode::Edge) {
            const auto edges = meshEdges(entity);
            for (std::size_t index = 0; index < edges.size(); ++index) {
                const auto& edge = edges[index];
                if (edge[0] >= vertices.size()
                    || edge[1] >= vertices.size()) {
                    continue;
                }
                const auto first = projectWorld(vertices[edge[0]]);
                const auto second = projectWorld(vertices[edge[1]]);
                if (!first || !second) continue;
                const float pixels = screenSegmentDistance(
                    mouse, {first->x, first->y}, {second->x, second->y});
                if (pixels < best && pixels <= 11.0F) {
                    best = pixels;
                    result = index;
                }
            }
        } else if (mode == lumen::EditorSelectionMode::Face) {
            const bool box = entity.controlVertices.empty();
            const auto count = box ? lumen::detail::boxFaces.size() : entity.controlFaces.size();
            std::vector<lumen::EditorPoint> polygon;
            for (std::size_t index = 0; index < count; ++index) {
                const auto face = box
                    ? std::span<const std::uint16_t>(lumen::detail::boxFaces[index])
                    : std::span<const std::uint16_t>(entity.controlFaces[index]);
                if (face.size() < 3) continue;
                polygon.clear();
                polygon.reserve(face.size());
                float depth{};
                bool valid = true;
                for (const std::uint16_t vertexIndex : face) {
                    if (vertexIndex >= vertices.size()) {
                        valid = false;
                        break;
                    }
                    const auto point =
                        projectWorld(vertices[vertexIndex]);
                    if (!point) {
                        valid = false;
                        break;
                    }
                    polygon.push_back({point->x, point->y});
                    depth += point->depth;
                }
                if (!valid) continue;
                bool inside = false;
                for (std::size_t first = 0,
                     second = polygon.size() - 1;
                     first < polygon.size(); second = first++) {
                    const bool crosses =
                        (polygon[first].y > mouse.y)
                            != (polygon[second].y > mouse.y)
                        && mouse.x
                            < (polygon[second].x - polygon[first].x)
                                * (mouse.y - polygon[first].y)
                                / (polygon[second].y - polygon[first].y)
                                + polygon[first].x;
                    if (crosses) inside = !inside;
                }
                const float averageDepth =
                    depth / static_cast<float>(polygon.size());
                if (inside && averageDepth < best) {
                    best = averageDepth;
                    result = index;
                }
            }
        }
        return result;
    }

    void beginViewportInteraction(lumen::EditorPoint mouse) {
        lumen::EditorSession& editor = application_.session();
        const lumen::EditorTool tool = editor.status().tool;
        const bool canAuthor = !application_.readOnly();
        if (snapStage_ != SnapStage::Inactive) {
            if (!canAuthor) {
                cancelSnap();
                notification_ =
                    "Managed home is read-only while its local writer is unreachable.";
                return;
            }
            handleSnapVertex(mouse);
            return;
        }
        if (tool == lumen::EditorTool::Select) {
            const bool selectThrough = ImGui::GetIO().KeyAlt;
            if (canAuthor && !selectThrough) {
                if (const auto pivot = selectedPivot()) {
                    if (const auto axis = pickGizmo(mouse, *pivot)) {
                        viewportInteraction_ =
                            ViewportInteraction::GizmoTransform;
                        interactionStart_ = mouse;
                        interactionCurrent_ = mouse;
                        activeGizmoAxis_ = axis;
                        gizmoPivot_ = *pivot;
                        gizmoTranslation_ = {};
                        gizmoRotationRadians_ = 0.0;
                        gizmoScaleFactors_ = {1.0, 1.0, 1.0};
                        transformOriginalMeshes_.clear();
                        transformPreviewMeshes_.clear();
                        const lumen::WorldSnapshot current =
                            application_.snapshot();
                        for (const lumen::EditorVertexRef& reference :
                             editor.status().selectedVertexRefs) {
                            if (transformOriginalMeshes_.contains(
                                    reference.entityId)) {
                                continue;
                            }
                            const auto found =
                                current.world->entities.find(
                                    reference.entityId);
                            if (found == current.world->entities.end()) {
                                continue;
                            }
                            transformOriginalMeshes_.emplace(
                                reference.entityId,
                                lumen::evaluatedEntityMesh(
                                    found->second,
                                    editor.status().playbackTimeNs));
                        }
                        transformPreviewMeshes_ =
                            transformOriginalMeshes_;
                        return;
                    }
                }
            }
            std::optional<SceneHit> picked;
            if (!selectThrough) {
                picked = pickZoneOutline(mouse);
                if (!picked) picked = pickScene(mouse);
                selectThroughIndex_ = 0;
            } else {
                const bool repeated =
                    std::abs(mouse.x - lastSelectMouse_.x) <= 5.0F
                    && std::abs(mouse.y - lastSelectMouse_.y) <= 5.0F;
                selectThroughIndex_ =
                    repeated ? selectThroughIndex_ + 1 : 1;
                picked = pickScene(
                    mouse, false, selectThroughIndex_);
                if (!picked) {
                    selectThroughIndex_ = 0;
                    picked = pickScene(mouse);
                }
            }
            lastSelectMouse_ = mouse;
            if (canAuthor
                && ImGui::IsMouseDoubleClicked(ImGuiMouseButton_Left)
                && picked
                && picked->kind == SceneHitKind::Entity) {
                const lumen::WorldSnapshot current =
                    application_.snapshot();
                const auto found =
                    current.world->entities.find(picked->id);
                if (found != current.world->entities.end()
                    && (found->second.kind
                            == lumen::EntityKind::HingedDoor
                        || found->second.kind
                            == lumen::EntityKind::SlidingPanel)) {
                    editor.setComponentParameter(
                        found->first,
                        found->second.parameter < 0.5 ? 1.0 : 0.0);
                    application_.invalidateRenderFrame();
                    return;
                }
            }
            selectAt(mouse, ImGui::GetIO().KeyCtrl, picked);
            return;
        }
        if (!canAuthor) {
            notification_ =
                "Managed home is read-only while its local writer is unreachable.";
            return;
        }
        if (tool == lumen::EditorTool::Erase) {
            viewportInteraction_ = ViewportInteraction::Erase;
            interactionStart_ = mouse;
            interactionCurrent_ = mouse;
            lastEraseObject_.reset();
            eraseAt(mouse);
            return;
        }
        if (tool == lumen::EditorTool::Knife) {
            const auto& selection = editor.status().selection;
            const lumen::WorldSnapshot current = application_.snapshot();
            if (!selection
                || !current.world->entities.contains(*selection)
                || lumen::editorObjectHidden(
                    *current.world, *selection)) {
                notification_ =
                    "Select an editable object before using the knife.";
                return;
            }
            viewportInteraction_ = ViewportInteraction::Knife;
            interactionStart_ = mouse;
            interactionCurrent_ = mouse;
            return;
        }
        if (tool == lumen::EditorTool::Add
            || tool == lumen::EditorTool::Components
            || tool == lumen::EditorTool::Zones) {
            const auto ground = application_.groundPoint(mouse);
            if (!ground) return;
            viewportInteraction_ = ViewportInteraction::Creation;
            interactionStart_ = mouse;
            interactionCurrent_ = mouse;
            creationStart_ = ground;
            creationCurrent_ = ground;
            return;
        }
        if (tool == lumen::EditorTool::Path) {
            appendPathPoint(mouse);
            return;
        }
        application_.primaryAction(mouse, ImGui::GetIO().KeyCtrl);
    }

    void selectAt(
        lumen::EditorPoint mouse,
        bool additive,
        const std::optional<SceneHit>& picked) {
        lumen::EditorSession& editor = application_.session();
        const lumen::EditorSelectionMode mode =
            editor.status().selectionMode;
        if (mode == lumen::EditorSelectionMode::Vertex) {
            if (const auto vertex = pickAnyVertex(mouse)) {
                editor.selectEntityElement(
                    vertex->entityId, mode,
                    vertex->vertexIndex, additive);
            } else if (!additive) {
                editor.setSelection(std::nullopt);
            }
            application_.invalidateRenderFrame();
            return;
        }
        if (!picked) {
            if (!additive) editor.setSelection(std::nullopt);
            application_.invalidateRenderFrame();
            return;
        }
        const lumen::WorldSnapshot current = application_.snapshot();
        const auto entity =
            current.world->entities.find(picked->id);
        if (entity == current.world->entities.end()
            || entity->second.locked || current.world->surfaces.contains(picked->id)) {
            const bool same = editor.status().selection
                && *editor.status().selection == picked->id;
            editor.setSelection(
                same
                ? std::nullopt
                : std::optional<std::string>{picked->id});
            application_.invalidateRenderFrame();
            return;
        }
        const auto element =
            pickEntityElement(entity->second, mode, mouse);
        if (element) {
            editor.selectEntityElement(
                entity->first, mode, *element, additive);
        } else if (!additive) {
            editor.setSelection(std::nullopt);
        }
        application_.invalidateRenderFrame();
    }

    void updateViewportInteraction(lumen::EditorPoint mouse) {
        if (application_.readOnly()) {
            cancelViewportInteraction();
            return;
        }
        interactionCurrent_ = mouse;
        if (viewportInteraction_ == ViewportInteraction::Creation) {
            if (const auto ground = application_.groundPoint(mouse)) {
                creationCurrent_ = ground;
            }
        } else if (
            viewportInteraction_
            == ViewportInteraction::GizmoTransform) {
            updateGizmoPreview(mouse);
        } else if (
            viewportInteraction_ == ViewportInteraction::Erase) {
            eraseAt(mouse);
        }
    }

    void updateGizmoPreview(lumen::EditorPoint mouse) {
        if (!activeGizmoAxis_) return;
        for (auto& [id, preview] : transformPreviewMeshes_) {
            preview.vertices = transformOriginalMeshes_.at(id).vertices;
        }
        gizmoTranslation_ = {};
        gizmoRotationRadians_ = 0.0;
        gizmoScaleFactors_ = {1.0, 1.0, 1.0};
        const float pointerDeltaX = mouse.x - interactionStart_.x;
        const float pointerDeltaY = mouse.y - interactionStart_.y;
        if (pointerDeltaX * pointerDeltaX
                + pointerDeltaY * pointerDeltaY < 25.0F) {
            return;
        }
        const GizmoAxis axis = *activeGizmoAxis_;
        const auto projectWorld = worldProjector();
        const auto pivot = projectWorld(gizmoPivot_);
        if (!pivot) return;
        const double size = projectWorld.gizmoWorldSize(*pivot);
        const auto endpoint =
            projectWorld(gizmoPivot_ + axisVector(axis) * size);
        if (!endpoint) return;
        const double precision = ImGui::GetIO().KeyShift ? 0.1 : 1.0;
        if (transformMode_ == TransformMode::Rotate) {
            const double startAngle = std::atan2(
                static_cast<double>(
                    interactionStart_.y - pivot->y),
                static_cast<double>(
                    interactionStart_.x - pivot->x));
            const double currentAngle = std::atan2(
                static_cast<double>(mouse.y - pivot->y),
                static_cast<double>(mouse.x - pivot->x));
            double radians = currentAngle - startAngle;
            while (radians > std::numbers::pi) {
                radians -= 2.0 * std::numbers::pi;
            }
            while (radians < -std::numbers::pi) {
                radians += 2.0 * std::numbers::pi;
            }
            gizmoRotationRadians_ = radians * precision;
        } else {
            const double axisX =
                static_cast<double>(endpoint->x - pivot->x);
            const double axisY =
                static_cast<double>(endpoint->y - pivot->y);
            const double lengthSquared =
                axisX * axisX + axisY * axisY;
            if (lengthSquared <= 1e-6) return;
            const double mouseX =
                static_cast<double>(pointerDeltaX);
            const double mouseY =
                static_cast<double>(pointerDeltaY);
            const double normalizedAmount =
                (mouseX * axisX + mouseY * axisY)
                / lengthSquared * precision;
            if (transformMode_ == TransformMode::Translate) {
                gizmoTranslation_ =
                    axisVector(axis) * (normalizedAmount * size);
            } else {
                const double factor =
                    std::max(0.05, 1.0 + normalizedAmount);
                if (axis == GizmoAxis::X) {
                    gizmoScaleFactors_.x = factor;
                } else if (axis == GizmoAxis::Y) {
                    gizmoScaleFactors_.y = factor;
                } else {
                    gizmoScaleFactors_.z = factor;
                }
            }
        }
        const lumen::Vec3 direction = axisVector(axis);
        for (const lumen::EditorVertexRef& reference :
             application_.session().status().selectedVertexRefs) {
            const auto original =
                transformOriginalMeshes_.find(reference.entityId);
            const auto preview =
                transformPreviewMeshes_.find(reference.entityId);
            if (original == transformOriginalMeshes_.end()
                || preview == transformPreviewMeshes_.end()
                || reference.vertexIndex
                    >= original->second.vertices.size()
                || reference.vertexIndex
                    >= preview->second.vertices.size()) {
                continue;
            }
            const lumen::Vec3 source =
                original->second.vertices[reference.vertexIndex];
            lumen::Vec3 transformed = source;
            if (transformMode_ == TransformMode::Translate) {
                transformed = source + gizmoTranslation_;
            } else if (transformMode_ == TransformMode::Rotate) {
                transformed =
                    gizmoPivot_
                    + rotatePoint(
                        source - gizmoPivot_,
                        direction * gizmoRotationRadians_);
            } else {
                const lumen::Vec3 relative = source - gizmoPivot_;
                transformed = gizmoPivot_ + lumen::Vec3{
                    relative.x * gizmoScaleFactors_.x,
                    relative.y * gizmoScaleFactors_.y,
                    relative.z * gizmoScaleFactors_.z,
                };
            }
            preview->second.vertices[reference.vertexIndex] =
                transformed;
        }
    }

    void finishViewportInteraction() {
        if (application_.readOnly()) {
            cancelViewportInteraction();
            return;
        }
        const float dragX =
            interactionCurrent_.x - interactionStart_.x;
        const float dragY =
            interactionCurrent_.y - interactionStart_.y;
        try {
            if (viewportInteraction_
                    == ViewportInteraction::GizmoTransform
                && dragX * dragX + dragY * dragY >= 25.0F
                && (lumen::length(gizmoTranslation_) > 1e-8
                    || std::abs(gizmoRotationRadians_) > 1e-7
                    || std::abs(gizmoScaleFactors_.x - 1.0) > 1e-7
                    || std::abs(gizmoScaleFactors_.y - 1.0) > 1e-7
                    || std::abs(gizmoScaleFactors_.z - 1.0) > 1e-7)) {
                if (transformMode_ == TransformMode::Translate) {
                    application_.session().transformSelectedVertices(
                        gizmoTranslation_);
                } else if (
                    transformMode_ == TransformMode::Rotate
                    && activeGizmoAxis_) {
                    application_.session().rotateSelectedVertices(
                        axisVector(*activeGizmoAxis_),
                        gizmoRotationRadians_,
                        gizmoPivot_);
                } else {
                    application_.session().scaleSelectedVertices(
                        gizmoScaleFactors_, gizmoPivot_);
                }
                application_.invalidateRenderFrame();
            } else if (
                viewportInteraction_ == ViewportInteraction::Knife) {
                finishKnife();
            } else if (
                viewportInteraction_ == ViewportInteraction::Creation) {
                finishCreation();
            }
        } catch (const std::exception& error) {
            notification_ =
                std::string("Editor interaction failed: ") + error.what();
        }
        cancelViewportInteraction();
    }

    void cancelViewportInteraction() {
        viewportInteraction_ = ViewportInteraction::None;
        creationStart_.reset();
        creationCurrent_.reset();
        activeGizmoAxis_.reset();
        gizmoTranslation_ = {};
        gizmoRotationRadians_ = 0.0;
        gizmoScaleFactors_ = {1.0, 1.0, 1.0};
        transformOriginalMeshes_.clear();
        transformPreviewMeshes_.clear();
        lastEraseObject_.reset();
    }

    [[nodiscard]] static std::pair<double, double> ordered(
        double first,
        double second,
        double minimumSpan) {
        double low = std::min(first, second);
        double high = std::max(first, second);
        if (high - low < minimumSpan) {
            const double center = (low + high) * 0.5;
            low = center - minimumSpan * 0.5;
            high = center + minimumSpan * 0.5;
        }
        return {low, high};
    }

    [[nodiscard]] lumen::Aabb creationBounds() const {
        const lumen::Vec3 start = *creationStart_;
        const lumen::Vec3 current = *creationCurrent_;
        const auto [minimumX, maximumX] =
            ordered(start.x, current.x, 0.3);
        const auto [minimumZ, maximumZ] =
            ordered(start.z, current.z, 0.3);
        const lumen::EditorStatus& status =
            application_.session().status();
        if (status.tool == lumen::EditorTool::Zones) {
            return {
                {minimumX, 0.02, minimumZ},
                {maximumX, 1.5, maximumZ},
            };
        }
        if (status.tool == lumen::EditorTool::Add) {
            if (status.primitive == lumen::EditorPrimitive::Slab) {
                return {
                    {minimumX, 0.0, minimumZ},
                    {maximumX, 0.18, maximumZ},
                };
            }
            if (status.primitive == lumen::EditorPrimitive::Wall) {
                constexpr double thickness = 0.16;
                if (std::abs(current.x - start.x)
                    >= std::abs(current.z - start.z)) {
                    const double centerZ = (start.z + current.z) * 0.5;
                    return {
                        {minimumX, 0.0, centerZ - thickness * 0.5},
                        {maximumX, 2.4, centerZ + thickness * 0.5},
                    };
                }
                const double centerX = (start.x + current.x) * 0.5;
                return {
                    {centerX - thickness * 0.5, 0.0, minimumZ},
                    {centerX + thickness * 0.5, 2.4, maximumZ},
                };
            }
            return {
                {minimumX, 0.0, minimumZ},
                {maximumX, 1.0, maximumZ},
            };
        }
        const lumen::ComponentPreset preset = status.componentPreset;
        if (preset == lumen::ComponentPreset::Camera) {
            return {
                {current.x - 0.18, 1.4, current.z - 0.18},
                {current.x + 0.18, 1.75, current.z + 0.18},
            };
        }
        if (preset == lumen::ComponentPreset::Furniture) {
            return {
                {minimumX, 0.0, minimumZ},
                {maximumX, 1.0, maximumZ},
            };
        }
        if (preset == lumen::ComponentPreset::Person) {
            return {
                {current.x - 0.28, 0.0, current.z - 0.28},
                {current.x + 0.28, 1.78, current.z + 0.28},
            };
        }
        const double centerX = (start.x + current.x) * 0.5;
        const double centerZ = (start.z + current.z) * 0.5;
        if (std::abs(current.x - start.x)
            >= std::abs(current.z - start.z)) {
            return {
                {minimumX, 0.0, centerZ - 0.06},
                {maximumX, 2.1, centerZ + 0.06},
            };
        }
        return {
            {centerX - 0.06, 0.0, minimumZ},
            {centerX + 0.06, 2.1, maximumZ},
        };
    }

    [[nodiscard]] lumen::EditorMesh creationMesh(
        const lumen::Aabb& bounds) const {
        const lumen::EditorStatus& status =
            application_.session().status();
        if (status.tool == lumen::EditorTool::Add) {
            return lumen::primitiveMesh(status.primitive, bounds);
        }
        if (status.tool == lumen::EditorTool::Components
            && status.componentPreset == lumen::ComponentPreset::Person) {
            return lumen::personMesh(bounds);
        }
        return lumen::boxMesh(bounds);
    }

    [[nodiscard]] lumen::SpatialEntity entityForCreation(
        const lumen::Aabb& bounds) {
        const lumen::EditorStatus& status =
            application_.session().status();
        lumen::SpatialEntity entity;
        entity.closedBounds = bounds;
        entity.confidence = 1.0;
        entity.active = true;
        if (status.tool == lumen::EditorTool::Zones) {
            entity.id = application_.session().nextObjectName("zone");
            entity.kind = lumen::EntityKind::LightZone;
            entity.dynamic = false;
            entity.editorType = "zone";
        } else if (status.tool == lumen::EditorTool::Add) {
            entity.id = application_.session().nextObjectName(lumen::toString(status.primitive));
            entity.kind = lumen::EntityKind::Furniture;
            entity.dynamic = false;
            entity.editorType = lumen::toString(status.primitive);
        } else {
            std::string prefix;
            switch (status.componentPreset) {
            case lumen::ComponentPreset::HingedDoor:
                prefix = "hinged-door";
                break;
            case lumen::ComponentPreset::SlidingDoor:
                prefix = "sliding-door";
                break;
            case lumen::ComponentPreset::Window: prefix = "window"; break;
            case lumen::ComponentPreset::Mirror: prefix = "mirror"; break;
            case lumen::ComponentPreset::Furniture:
                prefix = "furniture";
                break;
            case lumen::ComponentPreset::Camera: prefix = "camera"; break;
            case lumen::ComponentPreset::Person: prefix = "person"; break;
            }
            entity.id = application_.session().nextObjectName(prefix);
            entity.editorType =
                lumen::toString(status.componentPreset);
            switch (status.componentPreset) {
            case lumen::ComponentPreset::HingedDoor:
                entity.kind = lumen::EntityKind::HingedDoor;
                entity.openRotationDegrees = {0.0, 90.0, 0.0};
                break;
            case lumen::ComponentPreset::SlidingDoor:
                entity.kind = lumen::EntityKind::SlidingPanel;
                if (bounds.max.x - bounds.min.x
                    >= bounds.max.z - bounds.min.z) {
                    entity.openOffset = {
                        bounds.max.x - bounds.min.x, 0.0, 0.0,
                    };
                } else {
                    entity.openOffset = {
                        0.0, 0.0, bounds.max.z - bounds.min.z,
                    };
                }
                break;
            case lumen::ComponentPreset::Window:
                entity.kind = lumen::EntityKind::Window;
                break;
            case lumen::ComponentPreset::Mirror:
                entity.kind = lumen::EntityKind::Mirror;
                break;
            case lumen::ComponentPreset::Furniture:
                entity.kind = lumen::EntityKind::Furniture;
                break;
            case lumen::ComponentPreset::Camera:
                entity.kind = lumen::EntityKind::Camera;
                break;
            case lumen::ComponentPreset::Person:
                entity.kind = lumen::EntityKind::Person;
                entity.gazeDirection = {0.0, 0.0, 1.0};
                break;
            }
            entity.dynamic =
                entity.kind == lumen::EntityKind::HingedDoor
                || entity.kind == lumen::EntityKind::SlidingPanel;
        }
        const lumen::EditorMesh mesh = creationMesh(bounds);
        entity.controlVertices = mesh.vertices;
        entity.controlEdges = mesh.edges;
        entity.controlFaces = mesh.faces;
        return entity;
    }

    void finishCreation() {
        if (!creationStart_ || !creationCurrent_) return;
        if (application_.readOnly()) return;
        const lumen::Aabb bounds = creationBounds();
        if (application_.placeManagedTool(bounds)) {
            showInspector_ = true;
            notification_ = application_.session().status().message
                + (application_.session().status().tool == lumen::EditorTool::Zones
                    ? ". Assign a section and selected fixtures, then confirm the zone in the Inspector."
                    : ". Review camera geometry and coverage before binding the source.");
            return;
        }
        application_.session().placeComponent(
            entityForCreation(bounds));
        application_.invalidateRenderFrame();
    }

    void finishKnife() {
        const auto& selection =
            application_.session().status().selection;
        if (!selection) return;
        const lumen::WorldSnapshot current = application_.snapshot();
        const auto found = current.world->entities.find(*selection);
        if (found == current.world->entities.end()) return;
        const auto vertices = lumen::evaluatedEntityVertices(
            found->second,
            application_.session().status().playbackTimeNs);
        const auto edges = meshEdges(found->second);
        const auto projectWorld = worldProjector();
        std::vector<lumen::EditorEdgeSplit> splits;
        for (std::size_t index = 0; index < edges.size(); ++index) {
            const auto& edge = edges[index];
            if (edge[0] >= vertices.size()
                || edge[1] >= vertices.size()) {
                continue;
            }
            const auto first = projectWorld(vertices[edge[0]]);
            const auto second = projectWorld(vertices[edge[1]]);
            if (!first || !second) continue;
            const auto amount = screenSegmentIntersectionAmount(
                {first->x, first->y},
                {second->x, second->y},
                interactionStart_, interactionCurrent_);
            if (amount) splits.push_back({index, *amount});
        }
        application_.session().splitEntityEdges(*selection, splits);
        application_.invalidateRenderFrame();
    }

    void eraseAt(lumen::EditorPoint mouse) {
        const auto picked = pickScene(mouse, true);
        if (!picked || lastEraseObject_ == picked->id) return;
        lastEraseObject_ = picked->id;
        if (picked->kind == SceneHitKind::Voxel && picked->voxel) {
            application_.session().eraseVoxel(*picked->voxel);
            application_.invalidateRenderFrame();
        }
    }

    void appendPathPoint(lumen::EditorPoint mouse) {
        if (pendingPathEdit()) {
            showInspector_ = revealPathKey_ = true;
            return;
        }
        const auto& selection =
            application_.session().status().selection;
        const lumen::WorldSnapshot current = application_.snapshot();
        const auto point = application_.groundPoint(mouse);
        if (!selection || !point) {
            notification_ =
                "Select an editable person and click the ground.";
            return;
        }
        const auto found = current.world->entities.find(*selection);
        if (found == current.world->entities.end()
            || found->second.kind != lumen::EntityKind::Person
            || found->second.locked) {
            notification_ =
                "Select an unlocked person before editing a path.";
            return;
        }
        if (found->second.personPath
            && lumen::personPathDuration(*found->second.personPath)
                > std::numeric_limits<std::int64_t>::max() - 1'000'000'000LL) {
            notification_ = "The person path cannot fit another one-second step.";
            return;
        }
        const std::int64_t atNs = found->second.personPath
            ? lumen::personPathDuration(*found->second.personPath)
                + 1'000'000'000LL
            : 1'000'000'000LL;
        const lumen::Vec3 gaze =
            found->second.personPath
                && !found->second.personPath->keyframes.empty()
            ? found->second.personPath->keyframes.back().gazeDirection
            : found->second.gazeDirection;
        application_.session().appendPersonPathKeyframe(
            *selection, atNs, *point, gaze);
        selectedPathKeyframeIndex_ =
            found->second.personPath
            ? found->second.personPath->keyframes.size()
            : 1;
        revealPathKey_ = showInspector_;
        application_.invalidateRenderFrame();
    }

    void beginSnap() {
        try {
            application_.session().storeSnapSelection();
            snapStage_ = SnapStage::PickFrom;
            snapFrom_.reset();
        } catch (const std::exception& error) {
            notification_ = error.what();
        }
    }

    void cancelSnap() {
        if (snapStage_ == SnapStage::Inactive) return;
        application_.session().cancelStoredSnapSelection();
        snapStage_ = SnapStage::Inactive;
        snapFrom_.reset();
    }

    void handleSnapVertex(lumen::EditorPoint mouse) {
        const auto vertex = pickAnyVertex(mouse);
        if (!vertex) {
            notification_ = "Click a visible mesh vertex to continue snapping.";
            return;
        }
        if (snapStage_ == SnapStage::PickFrom) {
            snapFrom_ = std::pair{
                vertex->entityId, vertex->vertexIndex,
            };
            snapStage_ = SnapStage::PickTo;
            return;
        }
        if (!snapFrom_) return;
        try {
            application_.session().snapStoredSelection(
                snapFrom_->first, snapFrom_->second,
                vertex->entityId, vertex->vertexIndex);
            application_.invalidateRenderFrame();
            snapStage_ = SnapStage::Inactive;
            snapFrom_.reset();
        } catch (const std::exception& error) {
            notification_ = error.what();
        }
    }

    [[nodiscard]] double viewportAspectRatio() const {
        return static_cast<double>(application_.viewportWidth()) / application_.viewportHeight();
    }

    void focusSelection() {
        application_.session().frameSelection(viewportAspectRatio());
    }

    void isolateSelection() {
        if (application_.readOnly()) return;
        if (snapStage_ != SnapStage::Inactive) cancelSnap();
        cancelViewportInteraction();
        application_.session().showOnlySelection();
    }

    void beginDuplicate() {
        auto& editor = application_.session();
        if (application_.readOnly() || !editor.canDuplicateSelection()) {
            notification_ = application_.readOnly() ? "The layout is read-only."
                : "In Object mode select one unlocked, visible shape. People, cameras and zones cannot be copied.";
            return;
        }
        if (snapStage_ != SnapStage::Inactive) cancelSnap();
        cancelViewportInteraction();
        const auto current = application_.snapshot();
        const auto& id = *editor.status().selection;
        const auto entity = current.world->entities.find(id);
        const auto bounds = entity == current.world->entities.end()
            ? lumen::boundsForVertices(current.world->surfaces.at(id).vertices)
            : lumen::evaluatedEntityBounds(entity->second, editor.status().playbackTimeNs);
        auto& draft = duplicate_.emplace();
        draft.world = current.world;
        draft.id = id;
        draft.outline = lumen::boxMesh(bounds);
        draft.step.x = bounds.max.x > bounds.min.x ? bounds.max.x - bounds.min.x : 1.0;
    }

    void drawDuplicatePrompt() {
        if (!duplicate_) return;
        auto& draft = *duplicate_;
        if (std::exchange(draft.open, false)) ImGui::OpenPopup("Duplicate object");
        const auto& viewport = *ImGui::GetMainViewport();
        ImGui::SetNextWindowPos({viewport.WorkPos.x + viewport.WorkSize.x - 14 * dpiScale_,
            viewport.WorkPos.y + 14 * dpiScale_}, ImGuiCond_Appearing, {1, 0});
        ImGui::SetNextWindowSize({340 * dpiScale_, 0});
        ImGui::SetNextWindowSizeConstraints({0, 0}, {viewport.WorkSize.x, viewport.WorkSize.y * 0.9F});
        bool open = true;
        if (!ImGui::BeginPopupModal("Duplicate object", &open, ImGuiWindowFlags_AlwaysAutoResize)) {
            duplicate_.reset();
            return;
        }
        auto& editor = application_.session();
        if (application_.readOnly() || draft.world.lock() != application_.snapshot().world
            || editor.status().selection != draft.id || !editor.canDuplicateSelection()) {
            notification_ = "The layout or selection changed. No copies were made.";
            open = false;
        } else if (!draft.cancelled) {
            ImGui::TextWrapped("%s", draft.id.c_str());
            const float width = ImGui::GetContentRegionAvail().x
                - ImGui::GetStyle().ItemInnerSpacing.x - ImGui::CalcTextSize("Copies").x;
            ImGui::SetNextItemWidth(width);
            bool changed = ImGui::SliderInt("Copies", &draft.copies, 1, lumen::EditorSession::kMaxCopies);
            ImGui::SeparatorText("Step between copies (m)");
            ImGui::SetNextItemWidth(width);
            changed |= ImGui::InputDouble("X", &draft.step.x, 0.05, 0.5, "%.6g");
            ImGui::SetNextItemWidth(width);
            changed |= ImGui::InputDouble("Y", &draft.step.y, 0.05, 0.5, "%.6g");
            ImGui::SetNextItemWidth(width);
            changed |= ImGui::InputDouble("Z", &draft.step.z, 0.05, 0.5, "%.6g");
            if (changed) draft.error.clear();
            const bool valid = lumen::EditorSession::validCopySpacing(draft.copies, draft.step);
            if (!valid) ImGui::TextWrapped("Set a valid copy count and at least one nonzero step.");
            else ImGui::TextWrapped("Orange outlines mark each copy's bounds. Undo removes all copies together.");
            if (!draft.error.empty()) ImGui::TextWrapped("%s", draft.error.c_str());
            ImGui::BeginDisabled(!valid);
            if (ui::primaryButton("Duplicate")) {
                try {
                    editor.duplicateSelection(draft.copies, draft.step);
                    revealSelection_ = true;
                    focusViewport_ = true;
                    open = false;
                } catch (const std::exception& error) {
                    draft.error = error.what();
                }
            }
            ImGui::EndDisabled();
            ImGui::SameLine();
            if (ImGui::Button("Cancel")) open = false;
        }
        if (!open || draft.cancelled) {
            ImGui::CloseCurrentPopup();
            duplicate_.reset();
        }
        ImGui::EndPopup();
    }

    void extrudeSelectedFace() {
        const lumen::EditorStatus& status =
            application_.session().status();
        if (status.selection
            && status.selectionMode == lumen::EditorSelectionMode::Face
            && status.selectedElement) {
            try {
                application_.session().extrudeEntityFace(
                    *status.selection, *status.selectedElement, 0.5);
                application_.invalidateRenderFrame();
            } catch (const std::exception& error) {
                notification_ = error.what();
            }
        }
    }

    [[nodiscard]] SceneLabel drawSceneOverlays(ImVec2 origin, ImVec2 available) {
        SceneLabel tag;
        const auto& status = application_.session().status();
        const bool selectable = status.tool == lumen::EditorTool::Select
            && status.selectionMode == lumen::EditorSelectionMode::Object
            && snapStage_ == SnapStage::Inactive && !ImGui::GetIO().KeyAlt;
        const lumen::EditorSceneFrame& frame =
            application_.renderFrame();
        std::vector<ImVec4> occupied;
        const float scaleX =
            available.x
            / static_cast<float>(std::max(1, frame.viewportWidth));
        const float scaleY =
            available.y
            / static_cast<float>(std::max(1, frame.viewportHeight));
        const float radiusScale = (scaleX + scaleY) * 0.5F;
        const auto point = [origin, scaleX, scaleY](
            lumen::EditorPoint value) {
            return ImVec2{
                origin.x + value.x * scaleX,
                origin.y + value.y * scaleY,
            };
        };
        const auto color = [](lumen::EditorRgba value) {
            return IM_COL32(value.r, value.g, value.b, value.a);
        };
        ImDrawList* draw = ImGui::GetWindowDrawList();
        draw->PushClipRect(
            origin,
            {origin.x + available.x, origin.y + available.y},
            true);
        if (available.x > 230 * dpiScale_ && available.y > 180 * dpiScale_) {
            const bool fpsAbove = preferences_.showFps
                && preferences_.fpsCorner == lumen::FpsCorner::TopRight;
            const ImVec2 center{origin.x + available.x - 50 * dpiScale_,
                                origin.y + (fpsAbove ? 104 : 50) * dpiScale_};
            ui::drawViewAxes(*draw, center, frame.camera, dpiScale_);
            occupied.push_back({
                center.x - 40 * dpiScale_, center.y - 40 * dpiScale_,
                center.x + 40 * dpiScale_, center.y + 40 * dpiScale_});
        }
        for (const lumen::EditorOverlayCommand& command :
             frame.overlays) {
            const ImVec2 first = point(command.first);
            const ImVec2 second = point(command.second);
            const float thickness =
                std::max(1.0F, command.thickness * radiusScale);
            switch (command.kind) {
            case lumen::EditorOverlayKind::Line:
                draw->AddLine(
                    first, second, color(command.color), thickness);
                break;
            case lumen::EditorOverlayKind::Rectangle:
                draw->AddRect(
                    first, second, color(command.color),
                    0.0F, ImDrawFlags_None, thickness);
                break;
            case lumen::EditorOverlayKind::Circle:
                draw->AddCircle(
                    first,
                    std::max(1.0F, command.radius * radiusScale),
                    color(command.color), 0, thickness);
                break;
            case lumen::EditorOverlayKind::Text:
                if (command.pathKey) {
                    const bool path = status.tool == lumen::EditorTool::Path;
                    if (ui::drawPathKey(*draw, first, command.text, occupied,
                            path || selectable, path && command.pathKey == selectedPathKeyframeIndex_, dpiScale_)) {
                        tag = {command.anchorObject, command.pathKey};
                    }
                    break;
                }
                if (!command.anchorObject.empty()) {
                    if (ui::drawSceneTag(*draw, first, origin, available,
                                     command.text.c_str(), color(command.color),
                                     occupied, selectable, dpiScale_)) {
                        tag = {command.anchorObject, std::nullopt};
                    }
                    break;
                }
                draw->AddText(
                    first, color(command.color),
                    command.text.c_str());
                break;
            }
        }
        draw->PopClipRect();
        return tag;
    }

    void drawInteractionOverlays(ImVec2 origin, ImVec2 available) {
        const auto projectWorld = worldProjector();
        ImDrawList* draw = ImGui::GetWindowDrawList();
        draw->PushClipRect(
            origin,
            {origin.x + available.x, origin.y + available.y},
            true);
        const auto screen = [origin](float x, float y) {
            return ImVec2{origin.x + x, origin.y + y};
        };
        if (viewportInteraction_
                == ViewportInteraction::GizmoTransform) {
            for (const auto& [id, mesh] :
                 transformPreviewMeshes_) {
                static_cast<void>(id);
                for (const auto& face : mesh.faces) {
                    if (face.size() < 3) continue;
                    const auto first =
                        face[0] < mesh.vertices.size()
                        ? projectWorld(mesh.vertices[face[0]])
                        : std::nullopt;
                    if (!first) continue;
                    for (std::size_t index = 1;
                         index + 1 < face.size(); ++index) {
                        if (face[index] >= mesh.vertices.size()
                            || face[index + 1]
                                >= mesh.vertices.size()) {
                            continue;
                        }
                        const auto second = projectWorld(
                            mesh.vertices[face[index]]);
                        const auto third = projectWorld(
                            mesh.vertices[face[index + 1]]);
                        if (!second || !third) continue;
                        draw->AddTriangleFilled(
                            screen(first->x, first->y),
                            screen(second->x, second->y),
                            screen(third->x, third->y),
                            IM_COL32(255, 174, 94, 72));
                    }
                }
                for (const auto& edge : mesh.edges) {
                    if (edge[0] >= mesh.vertices.size()
                        || edge[1] >= mesh.vertices.size()) {
                        continue;
                    }
                    const auto first =
                        projectWorld(mesh.vertices[edge[0]]);
                    const auto second =
                        projectWorld(mesh.vertices[edge[1]]);
                    if (first && second) {
                        draw->AddLine(
                            screen(first->x, first->y),
                            screen(second->x, second->y),
                            IM_COL32(255, 174, 94, 220),
                            2.0F);
                    }
                }
            }
        }
        if (application_.session().status().tool
                == lumen::EditorTool::Select
            && snapStage_ == SnapStage::Inactive) {
            if (const auto pivot = selectedPivot()) {
                const auto center = projectWorld(*pivot);
                if (center) {
                    const double size = projectWorld.gizmoWorldSize(*center);
                    for (const GizmoAxis axis :
                         {GizmoAxis::X, GizmoAxis::Y, GizmoAxis::Z}) {
                        const bool active =
                            activeGizmoAxis_
                            && *activeGizmoAxis_ == axis;
                        if (transformMode_
                                == TransformMode::Rotate) {
                            const auto basis = ringBasis(axis);
                            constexpr int segments = 48;
                            constexpr double tau =
                                6.28318530717958647692;
                            lumen::Vec3 previous =
                                *pivot
                                + basis[0] * (size * 0.72);
                            for (int segment = 1;
                                 segment <= segments; ++segment) {
                                const double angle =
                                    tau
                                    * static_cast<double>(segment)
                                    / static_cast<double>(segments);
                                const lumen::Vec3 current =
                                    *pivot
                                    + basis[0]
                                        * (std::cos(angle)
                                           * size * 0.72)
                                    + basis[1]
                                        * (std::sin(angle)
                                           * size * 0.72);
                                const auto first =
                                    projectWorld(previous);
                                const auto second =
                                    projectWorld(current);
                                if (first && second) {
                                    draw->AddLine(
                                        screen(first->x, first->y),
                                        screen(second->x, second->y),
                                        axisColor(axis),
                                        active ? 5.0F : 3.0F);
                                }
                                previous = current;
                            }
                            continue;
                        }
                        const auto endpoint = projectWorld(
                            *pivot + axisVector(axis) * size);
                        if (!endpoint) continue;
                        draw->AddLine(
                            screen(center->x, center->y),
                            screen(endpoint->x, endpoint->y),
                            axisColor(axis),
                            active ? 5.0F : 3.0F);
                        if (transformMode_
                                == TransformMode::Translate) {
                            draw->AddCircleFilled(
                                screen(endpoint->x, endpoint->y),
                                active ? 7.0F : 5.0F,
                                axisColor(axis));
                        } else {
                            const float radius =
                                active ? 7.0F : 5.0F;
                            const ImVec2 endpointScreen =
                                screen(endpoint->x, endpoint->y);
                            draw->AddRectFilled(
                                {endpointScreen.x - radius,
                                 endpointScreen.y - radius},
                                {endpointScreen.x + radius,
                                 endpointScreen.y + radius},
                                axisColor(axis));
                        }
                    }
                    draw->AddCircleFilled(
                        screen(center->x, center->y), 4.0F,
                        IM_COL32(225, 236, 244, 255));
                }
            }
        }
        const auto outline = [&](const lumen::EditorMesh& mesh, const lumen::Vec3& offset) {
            for (const auto& edge : mesh.edges) {
                if (edge[0] >= mesh.vertices.size()
                    || edge[1] >= mesh.vertices.size()) {
                    continue;
                }
                const auto first = projectWorld(mesh.vertices[edge[0]] + offset);
                const auto second = projectWorld(mesh.vertices[edge[1]] + offset);
                if (first && second) {
                    draw->AddLine(
                        screen(first->x, first->y),
                        screen(second->x, second->y),
                        IM_COL32(255, 174, 94, 230), 2.0F);
                }
            }
        };
        if (viewportInteraction_ == ViewportInteraction::Creation && creationStart_ && creationCurrent_) {
            outline(creationMesh(creationBounds()), {});
        }
        if (duplicate_ && !duplicate_->cancelled && !application_.readOnly()
            && duplicate_->world.lock() == application_.snapshot().world
            && lumen::EditorSession::validCopySpacing(duplicate_->copies, duplicate_->step)) {
            for (int i = 1; i <= duplicate_->copies; ++i) {
                outline(duplicate_->outline, duplicate_->step * i);
            }
        }
        if (viewportInteraction_ == ViewportInteraction::Knife) {
            draw->AddLine(
                screen(interactionStart_.x, interactionStart_.y),
                screen(interactionCurrent_.x, interactionCurrent_.y),
                IM_COL32(255, 174, 94, 255), 3.0F);
        }
        if (snapStage_ != SnapStage::Inactive) {
            const lumen::WorldSnapshot current = application_.snapshot();
            const auto cutaway = application_.cutawayObjects();
            for (const auto& [id, entity] : current.world->entities) {
                if (cutaway.contains(id)
                    || lumen::editorObjectHidden(*current.world, id)) continue;
                const auto vertices = lumen::evaluatedEntityVertices(
                    entity,
                    application_.session().status().playbackTimeNs);
                for (std::size_t index = 0;
                     index < vertices.size(); ++index) {
                    const auto point = projectWorld(vertices[index]);
                    if (!point) continue;
                    const bool source = snapFrom_
                        && snapFrom_->first == id
                        && snapFrom_->second == index;
                    draw->AddCircle(
                        screen(point->x, point->y),
                        source ? 7.0F : 4.0F,
                        source
                            ? IM_COL32(255, 174, 94, 255)
                            : IM_COL32(99, 216, 255, 210),
                        0, source ? 3.0F : 1.5F);
                }
            }
            draw->AddText(
                screen(14.0F, 42.0F),
                IM_COL32(99, 216, 255, 255),
                snapStage_ == SnapStage::PickFrom
                    ? "SNAP: choose source vertex"
                    : "SNAP: choose target vertex");
        }
        draw->PopClipRect();
    }

    void drawFpsOverlay(ImVec2 origin, ImVec2 available) {
        if (!preferences_.showFps) return;
        char label[64]{};
        std::snprintf(label, sizeof(label), "%.1f FPS", displayedFps_);
        const ImVec2 padding{12.0F, 9.0F};
        const ImVec2 textSize = ImGui::CalcTextSize(label);
        ImVec2 position{
            origin.x + 12.0F, origin.y + 12.0F,
        };
        if (preferences_.fpsCorner == lumen::FpsCorner::TopRight
            || preferences_.fpsCorner == lumen::FpsCorner::BottomRight) {
            position.x =
                origin.x + available.x - textSize.x
                - padding.x * 2.0F - 12.0F;
        }
        if (preferences_.fpsCorner == lumen::FpsCorner::BottomLeft
            || preferences_.fpsCorner == lumen::FpsCorner::BottomRight) {
            position.y =
                origin.y + available.y - textSize.y
                - padding.y * 2.0F - 12.0F;
        }
        ImDrawList* drawList = ImGui::GetWindowDrawList();
        drawList->AddRectFilled(
            position,
            {position.x + textSize.x + padding.x * 2.0F,
             position.y + textSize.y + padding.y * 2.0F},
            IM_COL32(8, 14, 24, 220), 4.0F);
        drawList->AddText(
            {position.x + padding.x, position.y + padding.y},
            IM_COL32(99, 216, 255, 255), label);
    }

    [[nodiscard]] static std::string collectionParent(
        const std::string& path) {
        const std::size_t separator = path.rfind('/');
        return separator == std::string::npos
            ? std::string{} : path.substr(0, separator);
    }

    [[nodiscard]] static std::string collectionLeaf(
        const std::string& path) {
        const std::size_t separator = path.rfind('/');
        return separator == std::string::npos
            ? path : path.substr(separator + 1);
    }

    void beginCollectionPrompt(
        CollectionPromptAction action,
        std::string base = {},
        std::string initial = {}) {
        collectionPromptAction_ = action;
        collectionPromptBase_ = std::move(base);
        collectionNameBuffer_.fill('\0');
        std::snprintf(
            collectionNameBuffer_.data(),
            collectionNameBuffer_.size(),
            "%s", initial.c_str());
        collectionPromptNeedsOpen_ = true;
    }

    void drawCollectionPrompt() {
        if (collectionPromptAction_
            == CollectionPromptAction::None) {
            return;
        }
        if (collectionPromptNeedsOpen_) {
            ImGui::OpenPopup("Collection Editor");
            collectionPromptNeedsOpen_ = false;
        }
        bool open = true;
        if (!ImGui::BeginPopupModal(
                "Collection Editor", &open,
                ImGuiWindowFlags_AlwaysAutoResize)) {
            if (!open) {
                collectionPromptAction_ =
                    CollectionPromptAction::None;
            }
            return;
        }
        const char* instruction =
            collectionPromptAction_
                    == CollectionPromptAction::Rename
            ? "New collection name"
            : "Collection name";
        ImGui::TextUnformatted(instruction);
        if (ImGui::IsWindowAppearing()) {
            ImGui::SetKeyboardFocusHere();
        }
        const bool submitted = ImGui::InputText(
            "##collection-name",
            collectionNameBuffer_.data(),
            collectionNameBuffer_.size(),
            ImGuiInputTextFlags_EnterReturnsTrue);
        if (submitted || ImGui::Button("Apply")) {
            try {
                const std::string name =
                    collectionNameBuffer_.data();
                if (name.empty()) {
                    throw std::invalid_argument(
                        "Collection names cannot be empty");
                }
                if (collectionPromptAction_
                        == CollectionPromptAction::CreateRoot) {
                    application_.session().createCollection(name);
                    selectedCollection_ = name;
                } else if (
                    collectionPromptAction_
                    == CollectionPromptAction::CreateNested) {
                    const std::string path =
                        collectionPromptBase_ + '/' + name;
                    application_.session().createCollection(path);
                    selectedCollection_ = path;
                } else {
                    const std::string parent =
                        collectionParent(collectionPromptBase_);
                    const std::string replacement = parent.empty()
                        ? name : parent + '/' + name;
                    application_.session().renameCollection(
                        collectionPromptBase_, replacement);
                    selectedCollection_ = replacement;
                }
                application_.invalidateRenderFrame();
                collectionPromptAction_ =
                    CollectionPromptAction::None;
                ImGui::CloseCurrentPopup();
            } catch (const std::exception& error) {
                notification_ = error.what();
            }
        }
        ImGui::SameLine();
        if (ImGui::Button("Cancel")) {
            collectionPromptAction_ =
                CollectionPromptAction::None;
            ImGui::CloseCurrentPopup();
        }
        ImGui::EndPopup();
    }

    void drawOutlinerObject(
        const lumen::WorldSnapshot& current,
        const std::string& id,
        const std::string& label) {
        const bool selected =
            application_.session().status().selection
            && *application_.session().status().selection == id;
        const bool hidden =
            lumen::editorObjectHidden(*current.world, id);
        const auto entity = current.world->entities.find(id);
        const bool shared = entity != current.world->entities.end() && current.world->surfaces.contains(id);
        const std::string visibleLabel =
            (hidden ? "[hidden] " : "") + std::string(shared ? "[shared ID] " : "") + label + "##" + id;
        ImU32 marker = ImGui::GetColorU32(ImGuiCol_TextDisabled);
        if (entity != current.world->entities.end() && !hidden) {
            switch (entity->second.kind) {
            case lumen::EntityKind::LightZone:
                marker = ImGui::GetColorU32(ImGuiCol_CheckMark);
                break;
            case lumen::EntityKind::Person:
                marker = IM_COL32(107, 224, 183, 255);
                break;
            case lumen::EntityKind::Camera:
                marker = IM_COL32(138, 191, 255, 255);
                break;
            default: break;
            }
        }
        const auto p = ImGui::GetCursorScreenPos();
        ImGui::GetWindowDrawList()->AddCircleFilled(
            {p.x + 4.0F * dpiScale_, p.y + 0.5F * ImGui::GetTextLineHeight()},
            3.0F * dpiScale_, marker);
        ImGui::SetCursorPosX(ImGui::GetCursorPosX() + 14.0F * dpiScale_);
        if (ImGui::Selectable(visibleLabel.c_str(), selected)) {
            application_.session().setSelection(
                selected
                ? std::nullopt
                : std::optional<std::string>{id});
            application_.invalidateRenderFrame();
        }
        drawObjectMenu(current, id);
    }

    void drawObjectMenu(const lumen::WorldSnapshot& current, const std::string& id) {
        if (ImGui::BeginPopupContextItem()) {
            if (lumen::editorObjectIdShared(*current.world, id)) {
                ImGui::TextDisabled("An entity and a surface share this ID.");
                ImGui::TextUnformatted("This row is read-only.");
                ImGui::EndPopup();
                return;
            }
            const auto entity = current.world->entities.find(id);
            const auto surface = current.world->surfaces.find(id);
            const bool locked = entity != current.world->entities.end()
                ? entity->second.locked : surface != current.world->surfaces.end() && surface->second.locked;
            const bool hidden = lumen::editorObjectHidden(*current.world, id);
            if (ImGui::MenuItem("Frame object")) {
                application_.session().setSelection(id);
                focusSelection();
            }
            if (application_.readOnly()) {
                ImGui::EndPopup();
                return;
            }
            ImGui::Separator();
            if (ImGui::MenuItem("Duplicate object...", nullptr, false,
                                application_.session().canDuplicateObject(id))) {
                application_.session().setSelection(id);
                beginDuplicate();
            }
            if (ImGui::MenuItem(hidden ? "Show" : "Hide")) {
                application_.session().setObjectHidden(id, !hidden);
                application_.invalidateRenderFrame();
            }
            if (ImGui::MenuItem("Isolate object")) {
                application_.session().setSelection(id);
                isolateSelection();
            }
            if (ImGui::MenuItem(
                    "Move to selected collection", nullptr, false,
                    selectedCollection_.has_value())) {
                application_.session().setObjectCollection(
                    id, *selectedCollection_);
                application_.invalidateRenderFrame();
            }
            if (ImGui::MenuItem("Move to scene root")) {
                application_.session().setObjectCollection(id, "");
                application_.invalidateRenderFrame();
            }
            if (ImGui::MenuItem(
                    "Delete", nullptr, false, !locked)) {
                application_.session().setSelection(id);
                application_.session().deleteSelection();
                application_.invalidateRenderFrame();
            }
            ImGui::EndPopup();
        }
    }

    void refreshOutlinerCache(
        const lumen::WorldSnapshot& current) {
        if (outlinerCache_.world == current.world) {
            return;
        }
        if (!outlinerCache_.world || !current.world->voxels.sharesStorageWith(outlinerCache_.world->voxels)) {
            outlinerCache_.hasScanCells.reset();
        }
        outlinerCache_.hasSightBlocker = false;
        outlinerCache_.cameras = 0;
        outlinerCache_.people = 0;
        outlinerCache_.hasHiddenPerson = false;
        outlinerCache_.editablePeople.clear();
        outlinerCache_.paths = 0;
        outlinerCache_.looping = false;
        outlinerCache_.keyframes.clear();
        outlinerCache_.query.clear();
        outlinerCache_.matches.clear();
        outlinerCache_.objectIds.clear();
        outlinerCache_.objectIds.reserve(
            current.world->entities.size()
            + current.world->surfaces.size());
        for (const auto& [id, entity] : current.world->entities) {
            if (entity.active && lumen::sightMaterial(entity.kind)) outlinerCache_.hasSightBlocker = true;
            if (entity.active && entity.kind == lumen::EntityKind::Camera) {
                ++outlinerCache_.cameras;
            }
            if (entity.kind == lumen::EntityKind::Person) {
                if (entity.active) ++outlinerCache_.people;
                if (entity.active && !entity.locked) {
                    if (lumen::editorObjectHidden(*current.world, id)) outlinerCache_.hasHiddenPerson = true;
                    else outlinerCache_.editablePeople.push_back(id);
                }
                if (entity.personPath) {
                    ++outlinerCache_.paths;
                    outlinerCache_.looping |= entity.personPath->loop;
                    for (const auto& key : entity.personPath->keyframes) {
                        outlinerCache_.keyframes.insert(key.atNs);
                    }
                }
            }
            outlinerCache_.objectIds.push_back(id);
        }
        for (const auto& [id, surface] : current.world->surfaces) {
            if (surface.active && !surface.vertices.empty()) outlinerCache_.hasSightBlocker = true;
            outlinerCache_.objectIds.push_back(id);
        }
        auto& ids = outlinerCache_.objectIds;
        std::sort(ids.begin(), ids.end());
        ids.erase(std::unique(ids.begin(), ids.end()), ids.end());

        outlinerCache_.hasHidden = false;
        outlinerCache_.objectsByCollection.clear();
        outlinerCache_.objectsByCollection.try_emplace("");
        for (const std::string& id : outlinerCache_.objectIds) {
            outlinerCache_.hasHidden =
                outlinerCache_.hasHidden
                || lumen::editorObjectHidden(*current.world, id);
            outlinerCache_.objectsByCollection[
                lumen::editorObjectCollection(
                    *current.world, id)].push_back(id);
        }

        outlinerCache_.childCollections.clear();
        outlinerCache_.childCollections.try_emplace("");
        for (const std::string& collection :
             lumen::editorCollections(*current.world)) {
            outlinerCache_.objectsByCollection.try_emplace(
                collection);
            outlinerCache_.childCollections.try_emplace(
                collection);
            outlinerCache_.childCollections[
                collectionParent(collection)].push_back(
                    collection);
        }
        if (selectedCollection_ && !outlinerCache_.childCollections.contains(*selectedCollection_)) {
            selectedCollection_.reset();
        }
        revealInInspector_.reset();
        outlinerCache_.world = current.world;
    }

    bool findObjects(const lumen::WorldSnapshot& current, std::string_view query) {
        refreshOutlinerCache(current);
        constexpr std::string_view space = " \t\n\r";
        query.remove_prefix(std::min(query.size(), query.find_first_not_of(space)));
        if (!query.empty()) query = query.substr(0, query.find_last_not_of(space) + 1);
        if (outlinerCache_.query == query) return false;
        outlinerCache_.query = query;
        auto& matches = outlinerCache_.matches;
        matches.clear();
        if (query.empty()) return true;
        std::vector<std::string_view> words;
        for (auto remaining = query; !remaining.empty();) {
            const auto word = remaining.substr(0, remaining.find_first_of(space));
            words.push_back(word);
            remaining.remove_prefix(word.size());
            remaining.remove_prefix(std::min(remaining.size(), remaining.find_first_not_of(space)));
        }
        const auto equal = [](unsigned char a, unsigned char b) { return std::tolower(a) == std::tolower(b); };
        const auto exact = [&](std::string_view text) {
            return text.size() == query.size() && std::equal(text.begin(), text.end(), query.begin(), equal);
        };
        const auto accepts = [&](std::initializer_list<std::string_view> fields,
                                 std::span<const std::string> links = {}) {
            for (const auto word : words) {
                const auto contains = [&](std::string_view field) {
                    return std::search(field.begin(), field.end(), word.begin(), word.end(), equal) != field.end();
                };
                if (!std::any_of(fields.begin(), fields.end(), contains)
                    && !std::any_of(links.begin(), links.end(), contains)) return false;
            }
            return true;
        };
        // Keep one overflow row for the count hint. Even after a broad match
        // fills the list, a complete ID or name must still reach the top.
        std::size_t exactIds = 0;
        std::size_t exactNames = 0;
        const auto append = [&](ExplorerKind kind, const std::string& id, std::string label, bool name = false) {
            std::size_t index = matches.size();
            if (exact(id)) index = exactIds++;
            else if (name) index = exactIds + exactNames++;
            if (index > kExplorerResultLimit) return;
            if (matches.size() > kExplorerResultLimit) matches.pop_back();
            matches.insert(matches.begin() + static_cast<std::ptrdiff_t>(index), {kind, id, std::move(label)});
        };
        const auto& world = *current.world;
        for (const auto& id : outlinerCache_.objectIds) {
            if (matches.size() > kExplorerResultLimit && !exact(id)) continue;
            const auto entity = world.entities.find(id);
            const auto surface = world.surfaces.find(id);
            const bool hidden = lumen::editorObjectHidden(world, id);
            const auto collection = lumen::editorObjectCollection(world, id);
            const auto acceptsObject = [&](bool locked, std::string_view type, std::string_view detail,
                                           std::string_view material = {}) {
                return accepts({id, collection, type, detail, material, hidden ? "hidden" : "visible",
                                locked ? "locked" : ""});
            };
            if ((entity != world.entities.end()
                    && acceptsObject(entity->second.locked, entity->second.editorType, lumen::toString(entity->second.kind)))
                || (surface != world.surfaces.end() && acceptsObject(surface->second.locked, "surface",
                    lumen::toString(surface->second.semantic), lumen::toString(surface->second.material)))) {
                std::string label = hidden ? "[hidden] " : "";
                if (entity != world.entities.end() && surface != world.surfaces.end()) label += "[shared ID] ";
                else if (entity != world.entities.end() ? entity->second.locked : surface->second.locked) label += "[locked] ";
                append(ExplorerKind::Object, id, label + id);
            }
        }
        // Managed records live in separate ID namespaces. Opening their
        // Inspector rows must never select same-named editable geometry.
        const auto add = [&](ExplorerKind kind, const std::string& id, const char* type,
                             const std::string& name, std::string_view detail, std::string_view extra = {},
                             std::span<const std::string> links = {}) {
            if (matches.size() > kExplorerResultLimit && !exact(id) && !exact(name)) return;
            if (accepts({id, type, name, detail, extra}, links)) {
                auto label = std::string("[") + type + "] " + (name.empty() ? id : name + " (" + id + ")");
                append(kind, id, std::move(label), exact(name));
            }
        };
        if (world.propertyBoundary && accepts({"Property Boundary"})) {
            append(ExplorerKind::Boundary, "Property Boundary", "Property Boundary");
        }
        for (const auto& [id, section] : world.sections) {
            add(ExplorerKind::Section, id, "Section", section.name, lumen::toString(section.kind), section.floorId);
        }
        for (const auto& [id, portal] : world.portals) {
            add(ExplorerKind::Portal, id, "Portal", {}, portal.fromSectionId, portal.toSectionId,
                portal.expectedCameraIds);
        }
        for (const auto& [id, camera] : world.cameraDefinitions) {
            add(ExplorerKind::Camera, id, "Camera", {}, camera.sourceBindingId, {}, camera.coveredSectionIds);
        }
        for (const auto& [id, fixture] : world.lightFixtures) {
            add(ExplorerKind::Fixture, id, "Light fixture", fixture.displayName, fixture.entityBindingId, {},
                fixture.zoneIds);
        }
        for (const auto& [id, zone] : world.lightZones) {
            add(ExplorerKind::Zone, id, "Light zone", {}, lumen::toString(zone.category), zone.sectionId,
                zone.fixtureIds);
        }
        return true;
    }

    void openExplorerMatch(const ExplorerMatch& match) {
        application_.session().focusExplorerItem(match.kind, match.id, viewportAspectRatio());
        const auto& status = application_.session().status();
        focusViewport_ = match.kind == ExplorerKind::Object && status.selection == match.id;
        if (match.kind != ExplorerKind::Object) {
            revealInInspector_ = match;
            showInspector_ = true;
        } else if (!focusViewport_) {
            notification_ = status.message;
        }
        application_.invalidateRenderFrame();
    }

    void drawOutliner() {
        if (focusFind_) {
            ImGui::SetNextWindowCollapsed(false);
            ImGui::SetNextWindowFocus();
        }
        ImGui::SetNextWindowSize(
            ImVec2(360.0F * dpiScale_, 560.0F * dpiScale_),
            ImGuiCond_FirstUseEver);
        if (!ImGui::Begin("Object Explorer", &showOutliner_)) {
            ImGui::End();
            return;
        }
        const bool readOnly = application_.readOnly();
        const lumen::WorldSnapshot current = application_.snapshot();
        refreshOutlinerCache(current);
        const float actionWidth = ImGui::CalcTextSize("Organize").x
            + 2 * ImGui::GetStyle().FramePadding.x;
        const float available = ImGui::GetContentRegionAvail().x;
        const bool row = available > actionWidth + 100.0F * dpiScale_;
        const float searchWidth = row && !readOnly
            ? available - actionWidth - ImGui::GetStyle().ItemSpacing.x : available;
        const auto hint = searchWidth < 160.0F * dpiScale_ ? std::string("Find object")
            : "Find in " + std::to_string(outlinerCache_.objectIds.size()) + " objects";
        if (std::exchange(focusFind_, false)) ImGui::SetKeyboardFocusHere();
        ImGui::SetNextItemWidth(searchWidth);
        const bool submitted = ImGui::InputTextWithHint("##find-object", hint.c_str(),
            findText_.data(), findText_.size(), ImGuiInputTextFlags_EscapeClearsAll
                | ImGuiInputTextFlags_AutoSelectAll | ImGuiInputTextFlags_EnterReturnsTrue);
        if (findText_[0] == '\0' && ImGui::IsItemHovered()) ImGui::SetTooltip(
            "Combine words from names, IDs, collections, linked records or status.\n"
            "Try hidden wall or fixture kitchen. Enter opens the first result.");
        if (!readOnly) {
            if (row) ImGui::SameLine();
            if (ImGui::Button("Organize")) ImGui::OpenPopup("##organize");
            if (ImGui::BeginPopup("##organize")) {
                if (ImGui::MenuItem("New root collection")) {
                    beginCollectionPrompt(CollectionPromptAction::CreateRoot);
                }
                if (ImGui::MenuItem("New nested collection", nullptr, false,
                                    selectedCollection_.has_value())) {
                    beginCollectionPrompt(
                        CollectionPromptAction::CreateNested, *selectedCollection_);
                }
                if (ImGui::MenuItem("Rename collection", nullptr, false,
                                    selectedCollection_.has_value())) {
                    beginCollectionPrompt(
                        CollectionPromptAction::Rename, *selectedCollection_,
                        collectionLeaf(*selectedCollection_));
                }
                const auto& selection = application_.session().status().selection;
                if (ImGui::MenuItem(
                        selectedCollection_ ? "Move selection here" : "Move to root",
                        nullptr, false, application_.session().hasObjectSelection())) {
                    application_.session().setObjectCollection(
                        *selection, selectedCollection_.value_or(""));
                    application_.invalidateRenderFrame();
                }
                ImGui::Separator();
                if (ImGui::MenuItem("Show all hidden", nullptr, false,
                                    outlinerCache_.hasHidden)) {
                    application_.showAllHidden();
                }
                ImGui::EndPopup();
            }
            drawCollectionPrompt();
        }
        ImGui::Separator();
        const bool queryChanged = findObjects(current, findText_.data());
        if (!outlinerCache_.query.empty() && ImGui::Button("Clear")) {
            findText_.fill(0);
            findObjects(current, "");
            revealSelection_ = true;
        }
        const auto reveal = std::exchange(revealSelection_, false)
            ? application_.session().status().selection : std::nullopt;
        if (!outlinerCache_.query.empty()) {
            const auto& matches = outlinerCache_.matches;
            if (available > 155.0F * dpiScale_) ImGui::SameLine();
            if (matches.empty()) ImGui::TextDisabled("No matches");
            else if (matches.size() > kExplorerResultLimit) ImGui::TextDisabled("First %zu results", kExplorerResultLimit);
            else ImGui::TextDisabled("%zu %s", matches.size(), matches.size() == 1 ? "result" : "results");
            ImGui::BeginChild("##matches", {0, 0});
            if (queryChanged) ImGui::SetScrollY(0);
            for (std::size_t i = 0; i < std::min(kExplorerResultLimit, matches.size()); ++i) {
                const auto& match = matches[i];
                const bool selected = match.kind == ExplorerKind::Object
                    && application_.session().status().selection == match.id;
                ImGui::PushID(static_cast<int>(i));
                if (ImGui::Selectable(match.label.c_str(), selected) || (submitted && i == 0)) {
                    openExplorerMatch(match);
                }
                if (selected && reveal) ImGui::SetScrollHereY();
                if (match.kind == ExplorerKind::Object) drawObjectMenu(current, match.id);
                ImGui::PopID();
            }
            ImGui::EndChild();
            ImGui::End();
            return;
        }
        ImGui::BeginChild("##objects", {0, 0});
        if (outlinerCache_.hasHidden
            && ImGui::TreeNodeEx(
                "Hidden Objects",
                ImGuiTreeNodeFlags_DefaultOpen)) {
            for (const std::string& id :
                 outlinerCache_.objectIds) {
                if (!lumen::editorObjectHidden(
                        *current.world, id)) {
                    continue;
                }
                const std::string collection =
                    lumen::editorObjectCollection(
                        *current.world, id);
                drawOutlinerObject(
                    current, id,
                    (collection.empty() ? "Scene" : collection)
                        + '/' + id);
            }
            ImGui::TreePop();
        }

        ImGuiTreeNodeFlags rootFlags =
            ImGuiTreeNodeFlags_DefaultOpen
            | ImGuiTreeNodeFlags_OpenOnArrow
            | ImGuiTreeNodeFlags_SpanAvailWidth;
        if (!selectedCollection_) {
            rootFlags |= ImGuiTreeNodeFlags_Selected;
        }
        const auto revealCollection = reveal ? lumen::editorObjectCollection(*current.world, *reveal) : "";
        if (reveal) ImGui::SetNextItemOpen(true);
        const bool rootOpen = ImGui::TreeNodeEx(
            "Scene Collection##scene-root", rootFlags);
        if (ImGui::IsItemClicked()) selectedCollection_.reset();
        if (rootOpen) {
            for (const std::string& id :
                 outlinerCache_.objectsByCollection[
                     std::string{}]) {
                drawOutlinerObject(current, id, id);
                if (reveal == id) ImGui::SetScrollHereY();
            }
            const auto drawCollection =
                [&](const std::string& path,
                    const auto& self) -> void {
                ImGui::PushID(path.c_str());
                ImGuiTreeNodeFlags flags =
                    ImGuiTreeNodeFlags_OpenOnArrow
                    | ImGuiTreeNodeFlags_SpanAvailWidth;
                if (outlinerCache_.objectsByCollection[path].size() <= 3) {
                    flags |= ImGuiTreeNodeFlags_DefaultOpen;
                }
                if (selectedCollection_
                    && *selectedCollection_ == path) {
                    flags |= ImGuiTreeNodeFlags_Selected;
                }
                if (reveal && (revealCollection == path || revealCollection.starts_with(path + '/'))) {
                    ImGui::SetNextItemOpen(true);
                }
                const bool open = ImGui::TreeNodeEx(
                    collectionLeaf(path).c_str(), flags);
                if (ImGui::IsItemClicked()) {
                    selectedCollection_ = path;
                }
                if (ImGui::BeginPopupContextItem()) {
                    if (ImGui::MenuItem("Frame collection")) {
                        application_.session().frameLayout(viewportAspectRatio(), path);
                    }
                    ImGui::BeginDisabled(readOnly);
                    for (const bool hide : {true, false}) {
                        if (ImGui::MenuItem(hide ? "Hide collection" : "Show collection")) {
                            if (snapStage_ != SnapStage::Inactive) cancelSnap();
                            cancelViewportInteraction();
                            application_.session().setCollectionHidden(path, hide);
                        }
                    }
                    ImGui::Separator();
                    if (ImGui::MenuItem("New nested collection")) {
                        selectedCollection_ = path;
                        beginCollectionPrompt(
                            CollectionPromptAction::CreateNested,
                            path);
                    }
                    if (ImGui::MenuItem("Rename")) {
                        selectedCollection_ = path;
                        beginCollectionPrompt(
                            CollectionPromptAction::Rename,
                            path, collectionLeaf(path));
                    }
                    if (ImGui::MenuItem(
                            "Move selected object here", nullptr,
                            false,
                            application_.session().hasObjectSelection())) {
                        application_.session().setObjectCollection(
                            *application_.session().status().selection,
                            path);
                        application_.invalidateRenderFrame();
                    }
                    ImGui::EndDisabled();
                    ImGui::EndPopup();
                }
                if (open) {
                    for (const std::string& id :
                         outlinerCache_.objectsByCollection[
                             path]) {
                        drawOutlinerObject(current, id, id);
                        if (reveal == id) ImGui::SetScrollHereY();
                    }
                    for (const std::string& child :
                         outlinerCache_.childCollections[path]) {
                        self(child, self);
                    }
                    ImGui::TreePop();
                }
                ImGui::PopID();
            };
            for (const std::string& collection :
                 outlinerCache_.childCollections[
                     std::string{}]) {
                drawCollection(collection, drawCollection);
            }
            ImGui::TreePop();
        }
        ImGui::EndChild();
        ImGui::End();
    }

    [[nodiscard]] bool pendingPathEdit() const {
        return pathEditDraft_ && pathEditDraft_->pending()
            && pathEditDraft_->entityId == application_.session().status().selection;
    }

    void selectPathKey(const std::string& id, std::size_t index) {
        const auto& status = application_.session().status();
        if (status.selection != id) return;
        const auto current = application_.snapshot();
        const auto found = current.world->entities.find(id);
        if (found == current.world->entities.end() || !found->second.personPath
            || index >= found->second.personPath->keyframes.size()) return;
        const bool editing = status.tool == lumen::EditorTool::Path;
        if (editing) showInspector_ = revealPathKey_ = true;
        if (pendingPathEdit() && index != selectedPathKeyframeIndex_) {
            if (!editing) seekKeyframe(found->second.personPath->keyframes[index].atNs);
            return;
        }
        selectedPathKeyframeIndex_ = index;
        seekKeyframe(found->second.personPath->keyframes[index].atNs);
    }

    void applyPathKey() {
        if (!pendingPathEdit() || application_.readOnly()
            || pathEditDraft_->world != application_.snapshot().world) return;
        auto path = pathEditDraft_->editedPath();
        const auto time = path.keyframes.at(pathEditDraft_->keyframeIndex).atNs;
        application_.session().setPersonPath(pathEditDraft_->entityId, std::move(path));
        pathEditDraft_.reset();
        seekKeyframe(time);
    }

    void drawPersonPathControls(bool revealKey) {
        ImGui::SeparatorText("Person Path");
        const lumen::EditorStatus& status =
            application_.session().status();
        if (!status.selection) {
            ImGui::TextDisabled(
                "Select a person, then click the ground to add waypoints.");
            pathEditDraft_.reset();
            return;
        }
        const lumen::WorldSnapshot current = application_.snapshot();
        const auto found =
            current.world->entities.find(*status.selection);
        if (found == current.world->entities.end()
            || found->second.kind != lumen::EntityKind::Person) {
            ImGui::TextDisabled(
                "The Path tool requires a selected person.");
            pathEditDraft_.reset();
            return;
        }
        if (found->second.locked) {
            ImGui::TextDisabled(
                "Unlock this person before editing its path.");
            pathEditDraft_.reset();
            return;
        }
        if (!found->second.personPath
            || found->second.personPath->keyframes.empty()) {
            ImGui::TextWrapped("Click the floor to add the first waypoint.");
            pathEditDraft_.reset();
            return;
        }
        const lumen::PersonPath& livePath =
            *found->second.personPath;
        selectedPathKeyframeIndex_ = std::min(
            selectedPathKeyframeIndex_,
            livePath.keyframes.size() - 1);
        const auto pathAnchor = lumen::detail::personAnchor(found->second);
        const float tableWidth = ImGui::GetContentRegionAvail().x / dpiScale_;
        // Visibility and collection changes can replace the world without
        // changing this person. Recheck the route only on snapshot changes.
        if (pathEditDraft_ && pathEditDraft_->world != current.world && pathEditDraft_->entityId == found->first) {
            const auto& previous = pathEditDraft_->world->entities;
            const auto old = previous.find(found->first);
            if (old != previous.end() && old->second == found->second) pathEditDraft_->world = current.world;
        }
        if (!pathEditDraft_ || pathEditDraft_->entityId != found->first || pathEditDraft_->world != current.world
            || pathEditDraft_->keyframeIndex != selectedPathKeyframeIndex_) {
            const auto& key = livePath.keyframes[selectedPathKeyframeIndex_];
            const auto p = pathAnchor + key.positionOffset;
            const auto& g = key.gazeDirection;
            const KeyframeFields initial{key.atNs / 1'000'000, {p.x, p.y, p.z}, {g.x, g.y, g.z}};
            pathEditDraft_ = PathEditDraft{found->first, current.world, selectedPathKeyframeIndex_, initial, initial};
        }
        auto& draft = *pathEditDraft_;
        ImGui::TextWrapped("Click a K label to edit. Click the floor to extend the path.");
        bool loop = livePath.loop;
        ImGui::BeginDisabled(draft.pending());
        const bool loopChanged = ImGui::Checkbox("Loop Path", &loop);
        ImGui::EndDisabled();
        if (loopChanged) {
            try {
                application_.session().setPersonPathLoop(found->first, loop);
                application_.invalidateRenderFrame();
                pathEditDraft_.reset();
            } catch (const std::exception& error) {
                notification_ = error.what();
            }
            return;
        }
        if (tableWidth >= 264) ImGui::SameLine();
        ImGui::BeginDisabled(draft.pending() || !application_.pathInsertionIndex());
        const bool insert = ImGui::Button("Insert at playhead");
        ImGui::EndDisabled();
        if (ImGui::IsItemHovered(ImGuiHoveredFlags_AllowWhenDisabled)) {
            ImGui::SetTooltip("Pause between two keys to insert the current position and gaze.");
        }
        if (insert) {
            try {
                if (const auto index = application_.insertPathKeyframe()) {
                    selectedPathKeyframeIndex_ = *index;
                    revealPathKey_ = true;
                    pathEditDraft_.reset();
                }
            } catch (const std::exception& error) {
                notification_ = error.what();
            }
            return;
        }
        ImGui::SeparatorText(("Keyframe K" + std::to_string(draft.keyframeIndex + 1)).c_str());
        if (revealKey) ImGui::SetScrollHereY(0.08F);
        // Deactivation can replay a field's text on the frame that a viewport
        // click selects a new key. Keep input state local to the original key.
        ImGui::PushID(draft.entityId.c_str());
        ImGui::PushID(static_cast<int>(draft.keyframeIndex));
        ImGui::BeginDisabled(draft.keyframeIndex == 0);
        if (ImGui::InputScalar("Time (ms)", ImGuiDataType_S64, &draft.fields.atMs)) draft.error.clear();
        ImGui::EndDisabled();
        ImGui::TextUnformatted("World position (m)");
        ImGui::SetNextItemWidth(-1);
        if (ImGui::InputScalarN("##world-position", ImGuiDataType_Double,
                draft.fields.worldPosition.data(), 3, nullptr, nullptr, "%.5g")) draft.error.clear();
        ImGui::TextUnformatted("Gaze direction");
        ImGui::SetNextItemWidth(-1);
        if (ImGui::InputScalarN("##gaze-direction", ImGuiDataType_Double,
                draft.fields.gazeDirection.data(), 3, nullptr, nullptr, "%.5g")) draft.error.clear();
        ImGui::PopID();
        ImGui::PopID();
        ImGui::BeginDisabled(!draft.pending());
        const bool apply = ui::primaryButton("Apply keyframe");
        if (tableWidth >= 208) ImGui::SameLine();
        if (ImGui::Button("Revert")) {
            draft.fields = draft.initial;
            draft.error.clear();
        }
        ImGui::EndDisabled();
        if (apply) {
            try {
                applyPathKey();
            } catch (const std::exception& error) {
                if (pathEditDraft_) pathEditDraft_->error = error.what();
                else notification_ = error.what();
            }
            return;
        }
        if (!draft.error.empty()) ImGui::TextWrapped("%s", draft.error.c_str());
        else if (draft.pending()) ImGui::TextWrapped("Apply or revert these edits before changing waypoints.");
        const bool showPosition = tableWidth >= 278;
        if (ImGui::BeginTable(
                "Path Keyframes", showPosition ? 4 : 3,
                ImGuiTableFlags_Borders
                    | ImGuiTableFlags_RowBg
                    | ImGuiTableFlags_SizingStretchProp)) {
            ImGui::TableSetupColumn(
                "Key", ImGuiTableColumnFlags_WidthFixed, 36.0F * dpiScale_);
            ImGui::TableSetupColumn("Time", ImGuiTableColumnFlags_WidthStretch, 1.0F);
            if (showPosition) {
                ImGui::TableSetupColumn(
                    "X, Y, Z (m)", ImGuiTableColumnFlags_WidthStretch, 1.9F);
            }
            ImGui::TableSetupColumn("m/s", ImGuiTableColumnFlags_WidthStretch, 0.85F);
            ImGui::TableHeadersRow();
            for (std::size_t index = 0;
                 index < livePath.keyframes.size(); ++index) {
                const lumen::PersonPathKeyframe& keyframe =
                    livePath.keyframes[index];
                const lumen::Vec3 position =
                    pathAnchor + keyframe.positionOffset;
                double speed{};
                if (index + 1 < livePath.keyframes.size()) {
                    const auto& next = livePath.keyframes[index + 1];
                    speed = lumen::distance(
                        keyframe.positionOffset,
                        next.positionOffset)
                        / (static_cast<double>(
                               next.atNs - keyframe.atNs)
                           / 1.0e9);
                } else if (index != 0) {
                    const auto& previous =
                        livePath.keyframes[index - 1];
                    speed = lumen::distance(
                        previous.positionOffset,
                        keyframe.positionOffset)
                        / (static_cast<double>(
                               keyframe.atNs - previous.atNs)
                           / 1.0e9);
                }
                ImGui::TableNextRow();
                ImGui::TableSetColumnIndex(0);
                const std::string keyLabel =
                    "K" + std::to_string(index + 1)
                    + "##path-key-" + std::to_string(index);
                if (ImGui::Selectable(
                        keyLabel.c_str(),
                        selectedPathKeyframeIndex_ == index,
                        ImGuiSelectableFlags_SpanAllColumns)) {
                    selectPathKey(found->first, index);
                }
                if (ImGui::IsItemHovered()) {
                    ImGui::SetTooltip(
                        "K%zu   %.3f s\nX %.3f   Y %.3f   Z %.3f m\n%.3f m/s",
                        index + 1, static_cast<double>(keyframe.atNs) / 1.0e9,
                        position.x, position.y, position.z, speed);
                }
                ImGui::TableSetColumnIndex(1);
                ImGui::Text(
                    "%.2fs",
                    static_cast<double>(keyframe.atNs) / 1.0e9);
                if (showPosition) {
                    ImGui::TableSetColumnIndex(2);
                    ImGui::Text(tableWidth < 370 ? "%.1f, %.1f, %.1f" : "%.2f, %.2f, %.2f",
                                position.x, position.y, position.z);
                }
                ImGui::TableSetColumnIndex(showPosition ? 3 : 2);
                ImGui::Text("%.2f", speed);
            }
            ImGui::EndTable();
        }
        ImGui::TextWrapped("Closer, warmer marks show slower movement.");
        ImGui::BeginDisabled(draft.pending());
        const bool clear = ImGui::Button("Clear Path");
        ImGui::EndDisabled();
        if (clear) {
            application_.session().clearPersonPath(found->first);
            application_.invalidateRenderFrame();
            pathEditDraft_.reset();
            selectedPathKeyframeIndex_ = 0;
            return;
        }
        if (tableWidth >= 245) ImGui::SameLine();
        ImGui::BeginDisabled(draft.pending() || selectedPathKeyframeIndex_ == 0);
        if (ImGui::Button("Delete keyframe")) {
            lumen::PersonPath changed = livePath;
            if (changed.keyframes.size() <= 2) {
                application_.session().clearPersonPath(found->first);
                selectedPathKeyframeIndex_ = 0;
            } else {
                changed.keyframes.erase(
                    changed.keyframes.begin()
                    + static_cast<std::ptrdiff_t>(
                        selectedPathKeyframeIndex_));
                selectedPathKeyframeIndex_ = std::min(
                    selectedPathKeyframeIndex_,
                    changed.keyframes.size() - 1);
                application_.session().setPersonPath(
                    found->first, std::move(changed));
            }
            application_.invalidateRenderFrame();
            pathEditDraft_.reset();
            ImGui::EndDisabled();
            return;
        }
        ImGui::EndDisabled();
    }

    [[nodiscard]] static bool inputManagedText(
        const char* label,
        std::string& value,
        std::size_t maximum = 512) {
        const std::size_t capacity =
            std::max(maximum + 1, value.size() + 2);
        std::vector<char> buffer(capacity, '\0');
        std::copy(value.begin(), value.end(), buffer.begin());
        if (!ImGui::InputText(
                label, buffer.data(), buffer.size())) {
            return false;
        }
        value.assign(buffer.data());
        return true;
    }

    template <typename Values>
    [[nodiscard]] static std::string nextManagedId(
        const std::string& prefix,
        const Values& values) {
        for (std::size_t suffix = 1;; ++suffix) {
            const std::string candidate =
                prefix + '-' + std::to_string(suffix);
            if (!values.contains(candidate)) return candidate;
        }
    }

    template <typename Action>
    void applyManagedSchemaEdit(Action&& action) {
        try {
            std::forward<Action>(action)();
            application_.invalidateRenderFrame();
        } catch (const std::exception& error) {
            notification_ = error.what();
        }
    }

    void drawManagedPolygon(
        const char* label,
        std::vector<lumen::Vec3>& polygon,
        const std::function<void()>& commit) {
        if (!ImGui::TreeNode(label)) return;
        for (std::size_t index = 0; index < polygon.size(); ++index) {
            ImGui::PushID(static_cast<int>(index));
            std::array<double, 2> coordinates{
                polygon[index].x, polygon[index].z,
            };
            if (ImGui::DragScalarN(
                    "XZ", ImGuiDataType_Double,
                    coordinates.data(), 2, 0.1F)) {
                polygon[index].x = coordinates[0];
                polygon[index].z = coordinates[1];
                commit();
            }
            if (polygon.size() > 3) {
                ImGui::SameLine();
                if (ImGui::SmallButton("Remove")) {
                    polygon.erase(
                        polygon.begin()
                        + static_cast<std::ptrdiff_t>(index));
                    commit();
                    ImGui::PopID();
                    ImGui::TreePop();
                    return;
                }
            }
            ImGui::PopID();
        }
        if (ImGui::SmallButton("+ Polygon vertex")
            && polygon.size() >= 2) {
            const lumen::Vec3 midpoint =
                (polygon.back() + polygon.front()) * 0.5;
            polygon.push_back(midpoint);
            commit();
        }
        ImGui::TreePop();
    }

    void drawManagedBounds(
        lumen::Aabb& bounds,
        const std::function<void()>& commit) {
        std::array<double, 3> minimum{
            bounds.min.x, bounds.min.y, bounds.min.z,
        };
        std::array<double, 3> maximum{
            bounds.max.x, bounds.max.y, bounds.max.z,
        };
        if (ImGui::DragScalarN(
                "Minimum", ImGuiDataType_Double,
                minimum.data(), 3, 0.05F)) {
            bounds.min = {
                minimum[0], minimum[1], minimum[2],
            };
            commit();
        }
        if (ImGui::DragScalarN(
                "Maximum", ImGuiDataType_Double,
                maximum.data(), 3, 0.05F)) {
            bounds.max = {
                maximum[0], maximum[1], maximum[2],
            };
            commit();
        }
    }

    [[nodiscard]] bool inspectorRecord(ExplorerKind kind, const std::string& id,
                                       ImGuiTreeNodeFlags flags = 0) {
        const bool reveal = revealInInspector_ && revealInInspector_->kind == kind
            && revealInInspector_->id == id;
        if (reveal) ImGui::SetNextItemOpen(true);
        const bool open = ImGui::TreeNodeEx(id.c_str(), flags);
        if (reveal) {
            ImGui::SetScrollHereY(0.1F);
            revealInInspector_.reset();
        }
        return open;
    }

    void drawPropertyLightChoices(const lumen::LightFixture& fixture) {
        if (!application_.managed()) return;
        const auto choices = application_.propertyLightsFor(fixture.id);
        if (!choices) {
            ImGui::TextWrapped("Reconnect to the current property and local writer to verify this binding.");
            return;
        }
        if (const auto runtime = application_.liveRuntime();
            std::any_of(runtime->lights.begin(), runtime->lights.end(),
                [&](const auto& light) { return light.id == fixture.id; })) {
            ImGui::TextWrapped("The fixture ID also links this record to a selected light. "
                "To retire or replace it, delete this record and review its zone mappings.");
        }
        if (!fixture.entityBindingId.empty() && std::none_of(choices->begin(), choices->end(),
                [&](const auto& light) { return light.entityId == fixture.entityBindingId; })) {
            ImGui::TextWrapped("This binding does not uniquely match a selected light. "
                "Check the HA entity and other fixture records.");
        }
        if (choices->empty()) {
            ImGui::TextWrapped("No available property lights. Select a light in Lights or check existing bindings.");
            return;
        }
        if (!ImGui::TreeNode("Selected property light")) return;
        ImGui::TextWrapped("Binding changes only this model. Review its zones before enabling Managed.");
        for (const auto& light : *choices) {
            ImGui::PushID(light.id.c_str());
            ImGui::PushID(light.entityId.c_str());
            ImGui::Separator();
            ImGui::TextWrapped("%s  |  %s", light.displayName.c_str(), light.entityId.c_str());
            ImGui::TextWrapped("Fixture ID %s", light.id.c_str());
            if (fixture.entityBindingId == light.entityId) {
                ImGui::TextDisabled("Bound to this record");
            } else if (ImGui::Button("Bind this light")) {
                applyManagedSchemaEdit([&] {
                    application_.bindPropertyLight(fixture.id, light);
                    notification_ = "Light bound in this model. Review its zones and Managed setting.";
                });
            }
            ImGui::PopID();
            ImGui::PopID();
        }
        ImGui::TreePop();
    }

    void drawManagedHomeSchema() {
        const lumen::WorldSnapshot snapshot =
            application_.snapshot();
        const bool empty =
            !snapshot.world->propertyBoundary
            && snapshot.world->sections.empty()
            && snapshot.world->portals.empty()
            && snapshot.world->cameraDefinitions.empty()
            && snapshot.world->lightZones.empty()
            && snapshot.world->lightFixtures.empty();
        const ImGuiTreeNodeFlags flags =
            (application_.managed() || empty)
            ? ImGuiTreeNodeFlags_DefaultOpen
            : ImGuiTreeNodeFlags_None;
        if (revealInInspector_) ImGui::SetNextItemOpen(true);
        if (!ImGui::CollapsingHeader(
                "Managed Home Schema", flags)) {
            return;
        }

        if (!snapshot.world->propertyBoundary) {
            if (ImGui::Button("Create Property Boundary")) {
                lumen::PropertyBoundary boundary;
                boundary.polygon = {
                    {-5.0, 0.0, -5.0},
                    {5.0, 0.0, -5.0},
                    {5.0, 0.0, 5.0},
                    {-5.0, 0.0, 5.0},
                };
                applyManagedSchemaEdit([&] {
                    application_.session()
                        .setPropertyBoundary(boundary);
                });
            }
        } else if (inspectorRecord(
                       ExplorerKind::Boundary, "Property Boundary",
                       ImGuiTreeNodeFlags_DefaultOpen)) {
            lumen::PropertyBoundary boundary =
                *snapshot.world->propertyBoundary;
            const auto commit = [&] {
                applyManagedSchemaEdit([&] {
                    application_.session()
                        .setPropertyBoundary(boundary);
                });
            };
            if (ImGui::InputDouble("Minimum Y", &boundary.minY)) {
                commit();
            }
            if (ImGui::InputDouble("Maximum Y", &boundary.maxY)) {
                commit();
            }
            if (ImGui::InputDouble(
                    "Off-property buffer (m)",
                    &boundary.offPropertyBufferM)) {
                commit();
            }
            if (ImGui::Checkbox("Confirmed", &boundary.confirmed)) {
                commit();
            }
            drawManagedPolygon(
                "Property polygon", boundary.polygon, commit);
            if (ImGui::Button("Remove Property Boundary")) {
                applyManagedSchemaEdit([&] {
                    application_.session()
                        .setPropertyBoundary(std::nullopt);
                });
            }
            ImGui::TreePop();
        }

        ImGui::SeparatorText("Sections");
        if (ImGui::Button("+ Section")) {
            lumen::Section section;
            section.id = nextManagedId(
                "section", snapshot.world->sections);
            section.name = "New Section";
            section.polygon = {
                {-2.0, 0.0, -2.0},
                {2.0, 0.0, -2.0},
                {2.0, 0.0, 2.0},
                {-2.0, 0.0, 2.0},
            };
            applyManagedSchemaEdit([&] {
                application_.session().setSection(section);
            });
        }
        for (const auto& [id, stored] :
             snapshot.world->sections) {
            ImGui::PushID(("section-" + id).c_str());
            if (inspectorRecord(ExplorerKind::Section, id)) {
                lumen::Section section = stored;
                const auto commit = [&] {
                    applyManagedSchemaEdit([&] {
                        application_.session()
                            .setSection(section);
                    });
                };
                ImGui::TextDisabled(
                    "ID %s (immutable)", id.c_str());
                if (inputManagedText("Name", section.name)) {
                    commit();
                }
                int kind = static_cast<int>(section.kind);
                constexpr std::array<const char*, 2> kinds{
                    "Indoor", "Outdoor property",
                };
                if (ImGui::Combo(
                        "Classification", &kind,
                        kinds.data(),
                        static_cast<int>(kinds.size()))) {
                    section.kind =
                        static_cast<lumen::SectionKind>(kind);
                    commit();
                }
                int coverage =
                    static_cast<int>(section.coverage);
                constexpr std::array<const char*, 3> coverages{
                    "Covered", "Partial", "Blind",
                };
                if (ImGui::Combo(
                        "Camera coverage", &coverage,
                        coverages.data(),
                        static_cast<int>(coverages.size()))) {
                    section.coverage =
                        static_cast<lumen::SectionCoverage>(
                            coverage);
                    commit();
                }
                int policy =
                    static_cast<int>(section.occupancyPolicy);
                constexpr std::array<const char*, 2> policies{
                    "Direct visibility only",
                    "Infer from portals",
                };
                if (ImGui::Combo(
                        "Occupancy policy", &policy,
                        policies.data(),
                        static_cast<int>(policies.size()))) {
                    section.occupancyPolicy =
                        static_cast<lumen::OccupancyPolicy>(
                            policy);
                    commit();
                }
                if (inputManagedText("Floor ID", section.floorId)) {
                    commit();
                }
                if (ImGui::InputDouble(
                        "Minimum Y", &section.minY)) {
                    commit();
                }
                if (ImGui::InputDouble(
                        "Maximum Y", &section.maxY)) {
                    commit();
                }
                if (ImGui::InputScalar(
                        "Outdoor expiry (ms)",
                        ImGuiDataType_S64,
                        &section.outdoorExpiryMs)) {
                    commit();
                }
                if (ImGui::Checkbox(
                        "Confirmed", &section.confirmed)) {
                    commit();
                }
                drawManagedPolygon(
                    "Section polygon", section.polygon, commit);
                if (ImGui::Button(
                        "Delete Section + Clear References")) {
                    applyManagedSchemaEdit([&] {
                        application_.session()
                            .removeSection(id);
                    });
                    ImGui::TreePop();
                    ImGui::PopID();
                    return;
                }
                ImGui::TreePop();
            }
            ImGui::PopID();
        }

        ImGui::SeparatorText("Portals");
        ImGui::BeginDisabled(snapshot.world->sections.empty());
        if (ImGui::Button("+ Portal")) {
            lumen::Portal portal;
            portal.id = nextManagedId(
                "portal", snapshot.world->portals);
            portal.fromSectionId =
                snapshot.world->sections.begin()->first;
            portal.bounds =
                {{-0.5, 0.0, -0.1}, {0.5, 2.2, 0.1}};
            applyManagedSchemaEdit([&] {
                application_.session().setPortal(portal);
            });
        }
        ImGui::EndDisabled();
        for (const auto& [id, stored] :
             snapshot.world->portals) {
            ImGui::PushID(("portal-" + id).c_str());
            if (inspectorRecord(ExplorerKind::Portal, id)) {
                lumen::Portal portal = stored;
                const auto commit = [&] {
                    applyManagedSchemaEdit([&] {
                        application_.session().setPortal(portal);
                    });
                };
                ImGui::TextDisabled(
                    "Directed transition; empty destination is "
                    "off-property.");
                if (ImGui::BeginCombo(
                        "From section",
                        portal.fromSectionId.c_str())) {
                    for (const auto& [sectionId, section] :
                         snapshot.world->sections) {
                        static_cast<void>(section);
                        if (ImGui::Selectable(
                                sectionId.c_str(),
                                portal.fromSectionId
                                    == sectionId)) {
                            portal.fromSectionId = sectionId;
                            commit();
                        }
                    }
                    ImGui::EndCombo();
                }
                const std::string destinationLabel =
                    portal.toSectionId.empty()
                    ? "Off-property"
                    : portal.toSectionId;
                if (ImGui::BeginCombo(
                        "To section",
                        destinationLabel.c_str())) {
                    if (ImGui::Selectable(
                            "Off-property",
                            portal.toSectionId.empty())) {
                        portal.toSectionId.clear();
                        commit();
                    }
                    for (const auto& [sectionId, section] :
                         snapshot.world->sections) {
                        static_cast<void>(section);
                        if (sectionId == portal.fromSectionId) {
                            continue;
                        }
                        if (ImGui::Selectable(
                                sectionId.c_str(),
                                portal.toSectionId
                                    == sectionId)) {
                            portal.toSectionId = sectionId;
                            commit();
                        }
                    }
                    ImGui::EndCombo();
                }
                drawManagedBounds(portal.bounds, commit);
                if (ImGui::Checkbox(
                        "Confirmed", &portal.confirmed)) {
                    commit();
                }
                if (!snapshot.world->cameraDefinitions.empty()
                    && ImGui::TreeNode("Expected cameras")) {
                    for (const auto& [cameraId, camera] :
                         snapshot.world->cameraDefinitions) {
                        static_cast<void>(camera);
                        bool assigned =
                            std::find(
                                portal.expectedCameraIds.begin(),
                                portal.expectedCameraIds.end(),
                                cameraId)
                            != portal.expectedCameraIds.end();
                        if (ImGui::Checkbox(
                                cameraId.c_str(), &assigned)) {
                            if (assigned) {
                                portal.expectedCameraIds
                                    .push_back(cameraId);
                                std::sort(
                                    portal.expectedCameraIds.begin(),
                                    portal.expectedCameraIds.end());
                            } else {
                                std::erase(
                                    portal.expectedCameraIds,
                                    cameraId);
                            }
                            commit();
                        }
                    }
                    ImGui::TreePop();
                }
                if (ImGui::Button("Delete Portal")) {
                    applyManagedSchemaEdit([&] {
                        application_.session()
                            .removePortal(id);
                    });
                    ImGui::TreePop();
                    ImGui::PopID();
                    return;
                }
                ImGui::TreePop();
            }
            ImGui::PopID();
        }

        ImGui::SeparatorText("Authored Cameras");
        if (ImGui::Button("+ Camera Definition")) {
            lumen::CameraDefinition camera;
            camera.id = nextManagedId(
                "camera",
                snapshot.world->cameraDefinitions);
            camera.position = {0.0, 2.5, -3.0};
            camera.frustumBounds =
                {{-3.0, 0.0, -3.0}, {3.0, 3.0, 3.0}};
            applyManagedSchemaEdit([&] {
                application_.session()
                    .setCameraDefinition(camera);
            });
        }
        for (const auto& [id, stored] :
             snapshot.world->cameraDefinitions) {
            ImGui::PushID(("camera-" + id).c_str());
            if (inspectorRecord(ExplorerKind::Camera, id)) {
                lumen::CameraDefinition camera = stored;
                const auto commit = [&] {
                    applyManagedSchemaEdit([&] {
                        application_.session()
                            .setCameraDefinition(camera);
                    });
                };
                std::array<double, 3> position{
                    camera.position.x,
                    camera.position.y,
                    camera.position.z,
                };
                if (ImGui::DragScalarN(
                        "World position",
                        ImGuiDataType_Double,
                        position.data(), 3, 0.05F)) {
                    camera.position = {
                        position[0], position[1], position[2],
                    };
                    commit();
                }
                std::array<double, 3> rotation{
                    camera.rotationEulerDegrees.x,
                    camera.rotationEulerDegrees.y,
                    camera.rotationEulerDegrees.z,
                };
                if (ImGui::DragScalarN(
                        "Rotation (degrees)",
                        ImGuiDataType_Double,
                        rotation.data(), 3, 0.2F)) {
                    camera.rotationEulerDegrees = {
                        rotation[0], rotation[1], rotation[2],
                    };
                    commit();
                }
                if (inputManagedText(
                        "Source binding ID",
                        camera.sourceBindingId)) {
                    commit();
                }
                ImGui::TextDisabled(
                    "Opaque edge binding only; URLs and credentials "
                    "are rejected.");
                if (ImGui::InputScalar(
                        "Image width", ImGuiDataType_U32,
                        &camera.imageWidth)) {
                    commit();
                }
                if (ImGui::InputScalar(
                        "Image height", ImGuiDataType_U32,
                        &camera.imageHeight)) {
                    commit();
                }
                bool intrinsicsChanged = false;
                intrinsicsChanged |= ImGui::InputDouble(
                    "Focal X", &camera.focalX);
                intrinsicsChanged |= ImGui::InputDouble(
                    "Focal Y", &camera.focalY);
                intrinsicsChanged |= ImGui::InputDouble(
                    "Principal X", &camera.principalX);
                intrinsicsChanged |= ImGui::InputDouble(
                    "Principal Y", &camera.principalY);
                if (intrinsicsChanged) {
                    commit();
                }
                int calibration =
                    static_cast<int>(camera.calibration);
                constexpr std::array<const char*, 4> calibrations{
                    "Uncalibrated", "Calibrating",
                    "Calibrated", "Invalid",
                };
                if (ImGui::Combo(
                        "Calibration", &calibration,
                        calibrations.data(),
                        static_cast<int>(
                            calibrations.size()))) {
                    camera.calibration =
                        static_cast<
                            lumen::CameraCalibrationState>(
                            calibration);
                    commit();
                }
                drawManagedBounds(camera.frustumBounds, commit);
                ImGui::TextDisabled("Cloud fallback flag in layout: %s",
                    camera.cloudFallbackEnabled ? "On" : "Off");
                ImGui::TextWrapped(
                    "An Owner controls cloud processing in Cameras. "
                    "Publishing this layout does not change that permission.");
                if (!snapshot.world->sections.empty()
                    && ImGui::TreeNode("Covered sections")) {
                    for (const auto& [sectionId, section] :
                         snapshot.world->sections) {
                        static_cast<void>(section);
                        bool covered =
                            std::find(
                                camera.coveredSectionIds.begin(),
                                camera.coveredSectionIds.end(),
                                sectionId)
                            != camera.coveredSectionIds.end();
                        if (ImGui::Checkbox(
                                sectionId.c_str(), &covered)) {
                            if (covered) {
                                camera.coveredSectionIds
                                    .push_back(sectionId);
                                std::sort(
                                    camera.coveredSectionIds.begin(),
                                    camera.coveredSectionIds.end());
                            } else {
                                std::erase(
                                    camera.coveredSectionIds,
                                    sectionId);
                            }
                            commit();
                        }
                    }
                    ImGui::TreePop();
                }
                if (ImGui::Button(
                        "Delete Camera + Clear Portal Coverage")) {
                    applyManagedSchemaEdit([&] {
                        application_.session()
                            .removeCameraDefinition(id);
                    });
                    ImGui::TreePop();
                    ImGui::PopID();
                    return;
                }
                ImGui::TreePop();
            }
            ImGui::PopID();
        }

        ImGui::SeparatorText("Explicit Lights");
        ImGui::TextWrapped(
            "Select devices in Lights first. Bind each record to its HA entity, such as light.hall. "
            "Changing the binding clears Managed.");
        if (ImGui::Button("+ Light Fixture Record")) {
            lumen::LightFixture fixture;
            fixture.id = application_.nextLightFixtureId();
            fixture.displayName = "Unassigned Light";
            applyManagedSchemaEdit([&] {
                application_.session()
                    .setLightFixture(fixture);
            });
        }
        for (const auto& [id, stored] :
             snapshot.world->lightFixtures) {
            ImGui::PushID(("fixture-" + id).c_str());
            if (inspectorRecord(ExplorerKind::Fixture, id)) {
                lumen::LightFixture fixture = stored;
                const auto commit = [&] {
                    applyManagedSchemaEdit([&] {
                        application_.session()
                            .setLightFixture(fixture);
                    });
                };
                if (inputManagedText(
                        "Display name",
                        fixture.displayName)) {
                    commit();
                }
                drawPropertyLightChoices(fixture);
                if (inputManagedText(
                        "HA entity binding ID",
                        fixture.entityBindingId)) {
                    fixture.managed = false;
                    commit();
                }
                int location =
                    static_cast<int>(fixture.location);
                constexpr std::array<const char*, 2> locations{
                    "Indoor", "Outdoor",
                };
                if (ImGui::Combo(
                        "Location", &location,
                        locations.data(),
                        static_cast<int>(locations.size()))) {
                    fixture.location =
                        static_cast<lumen::FixtureLocation>(
                            location);
                    if (fixture.location
                        == lumen::FixtureLocation::Indoor) {
                        fixture.inferredOccupancyEligible = false;
                    }
                    commit();
                }
                ImGui::BeginDisabled(
                    fixture.location
                    != lumen::FixtureLocation::Outdoor);
                if (ImGui::Checkbox(
                        "Outdoor inferred occupancy eligible",
                        &fixture.inferredOccupancyEligible)) {
                    commit();
                }
                ImGui::EndDisabled();
                if (ImGui::Checkbox(
                        "Managed", &fixture.managed)) {
                    commit();
                }
                int mode =
                    static_cast<int>(fixture.automationMode);
                constexpr std::array<const char*, 4> modes{
                    "Auto", "Forced on", "Forced off",
                    "External override",
                };
                if (ImGui::Combo(
                        "Layout automation mode", &mode,
                        modes.data(),
                        static_cast<int>(modes.size()))) {
                    fixture.automationMode =
                        static_cast<lumen::AutomationMode>(mode);
                    commit();
                }
                ImGui::TextWrapped(
                    "This mode describes the layout. Use Lights to control the fixture.");
                if (ImGui::Button(
                        "Delete Fixture + Clear Zone Mappings")) {
                    applyManagedSchemaEdit([&] {
                        application_.session()
                            .removeLightFixture(id);
                    });
                    ImGui::TreePop();
                    ImGui::PopID();
                    return;
                }
                ImGui::TreePop();
            }
            ImGui::PopID();
        }

        ImGui::SeparatorText("Light Zones");
        if (ImGui::Button("+ Light Zone")) {
            lumen::Zone zone;
            zone.id = nextManagedId(
                "zone", snapshot.world->lightZones);
            zone.bounds =
                {{-1.5, 0.0, -1.5}, {1.5, 2.7, 1.5}};
            applyManagedSchemaEdit([&] {
                application_.session().setLightZone(zone);
            });
        }
        for (const auto& [id, stored] :
             snapshot.world->lightZones) {
            ImGui::PushID(("zone-" + id).c_str());
            if (inspectorRecord(ExplorerKind::Zone, id)) {
                lumen::Zone zone = stored;
                const auto commit = [&] {
                    applyManagedSchemaEdit([&] {
                        application_.session()
                            .setLightZone(zone);
                    });
                };
                drawManagedBounds(zone.bounds, commit);
                int category =
                    static_cast<int>(zone.category);
                constexpr std::array<const char*, 3> categories{
                    "Transit", "Task", "Rest",
                };
                if (ImGui::Combo(
                        "Category", &category,
                        categories.data(),
                        static_cast<int>(categories.size()))) {
                    zone.category =
                        static_cast<lumen::ZoneCategory>(category);
                    commit();
                }
                bool delayChanged = false;
                delayChanged |= ImGui::InputScalar(
                    "On delay (ms)",
                    ImGuiDataType_S64,
                    &zone.onDelayMs);
                delayChanged |= ImGui::InputScalar(
                    "Off delay (ms)",
                    ImGuiDataType_S64,
                    &zone.offDelayMs);
                if (delayChanged) {
                    commit();
                }
                const std::string sectionLabel =
                    zone.sectionId.empty()
                    ? "Unassigned"
                    : zone.sectionId;
                if (ImGui::BeginCombo(
                        "Section", sectionLabel.c_str())) {
                    if (ImGui::Selectable(
                            "Unassigned",
                            zone.sectionId.empty())) {
                        zone.sectionId.clear();
                        zone.confirmed = false;
                        commit();
                    }
                    for (const auto& [sectionId, section] :
                         snapshot.world->sections) {
                        static_cast<void>(section);
                        if (ImGui::Selectable(
                                sectionId.c_str(),
                                zone.sectionId == sectionId)) {
                            zone.sectionId = sectionId;
                            commit();
                        }
                    }
                    ImGui::EndCombo();
                }
                if (ImGui::Checkbox(
                        "Confirmed", &zone.confirmed)) {
                    commit();
                }
                if (!snapshot.world->lightFixtures.empty()
                    && ImGui::TreeNode("Fixture mappings")) {
                    for (const auto& [fixtureId, fixture] :
                         snapshot.world->lightFixtures) {
                        static_cast<void>(fixture);
                        bool assigned =
                            std::find(
                                zone.fixtureIds.begin(),
                                zone.fixtureIds.end(),
                                fixtureId)
                            != zone.fixtureIds.end();
                        if (ImGui::Checkbox(
                                fixtureId.c_str(), &assigned)) {
                            applyManagedSchemaEdit([&] {
                                application_.session()
                                    .setLightAssignment(
                                        id, fixtureId, assigned);
                            });
                        }
                    }
                    ImGui::TreePop();
                }
                if (ImGui::Button(
                        "Delete Zone + Clear Fixture Mappings")) {
                    applyManagedSchemaEdit([&] {
                        application_.session()
                            .removeLightZone(id);
                    });
                    ImGui::TreePop();
                    ImGui::PopID();
                    return;
                }
                ImGui::TreePop();
            }
            ImGui::PopID();
        }
    }

    void drawContextualLegend() const {
        const auto line = [](const char* text) {
            ImGui::TextWrapped("%s", text);
        };
        line("1-8 tools  |  ` view mode");
        line("WASD + QE fly  |  Shift/Ctrl speed");
        line("MMB look  |  wheel FOV  |  P play/pause");
        line("F frame selection  |  Home frame all  |  Alt+Left previous view");
        line("Comma / period: previous / next keyframe");
        const lumen::EditorStatus& status =
            application_.session().status();
        switch (status.tool) {
        case lumen::EditorTool::Select:
            if (snapStage_ == SnapStage::PickFrom) {
                line("LMB vertex: choose snap source");
                line("X/Y/Z options: constrain snap axes");
                line("RMB or Esc: cancel snap");
                break;
            }
            if (snapStage_ == SnapStage::PickTo) {
                line("LMB vertex: choose snap target");
                line("X/Y/Z options: constrain snap axes");
                line("RMB or Esc: cancel snap");
                break;
            }
            line("LMB pick/toggle  |  Alt+LMB select through");
            line("F1-F4 object/vertex/edge/face");
            line("G/R/Alt+S move/rotate/scale");
            line("H hide  |  Shift+H isolate  |  Alt+H reveal all");
            ImGui::TextWrapped("%s duplicate a shape or place a row of copies", kDuplicateShortcut);
            if (!status.selectedVertexRefs.empty()) {
                ImGui::TextDisabled(
                    "Drag X/Y/Z: %s",
                    transformLabel(transformMode_));
                line(
                    "Shift+gizmo precision  |  Snap button vertex snap");
            }
            if (status.selectionMode
                    == lumen::EditorSelectionMode::Face
                && status.selectedElement) {
                line("X: extrude selected face");
            }
            line("K or 7: knife tool");
            break;
        case lumen::EditorTool::Add:
            line("Alt+1..6 primitive  |  LMB drag footprint");
            break;
        case lumen::EditorTool::Erase:
            line("LMB drag: erase exact voxels");
            break;
        case lumen::EditorTool::Paint:
            line("LMB: paint ray-hit voxel");
            break;
        case lumen::EditorTool::Components:
            line("Choose preset  |  LMB drag place component");
            line("Double LMB: toggle a dynamic door");
            break;
        case lumen::EditorTool::Zones:
            line(application_.managed() ? "Drag to author a zone  |  Confirm assignments in Inspector"
                                        : "Drag a simulation zone  |  Edit Selected for handles");
            break;
        case lumen::EditorTool::Knife:
            line(
                "LMB drag cut selected edges  |  1 return to Select");
            break;
        case lumen::EditorTool::Path:
            line("Click K labels to edit  |  Click ground to extend");
            line("Pause between keys to insert at the playhead");
            line("[ / ] playback rate  |  P play/pause");
            break;
        }
        if (viewportInteraction_ != ViewportInteraction::None) {
            line("Esc: cancel current gesture");
        }
    }

    void drawInspector() {
        const bool revealKey = std::exchange(revealPathKey_, false);
        if (revealInInspector_ || revealKey) {
            ImGui::SetNextWindowCollapsed(false);
            // Keep shortcut focus in the viewport when stepping through keys.
            if (revealInInspector_ || pendingPathEdit()) ImGui::SetNextWindowFocus();
        }
        ImGui::SetNextWindowSize(
            ImVec2(350.0F * dpiScale_, 600.0F * dpiScale_),
            ImGuiCond_FirstUseEver);
        if (!ImGui::Begin("Inspector", &showInspector_)) {
            ImGui::End();
            return;
        }
        lumen::EditorSession& editor = application_.session();
        const lumen::EditorStatus& status = editor.status();
        const bool readOnly = application_.readOnly();
        if (application_.managed()) {
            refreshOutlinerCache(application_.snapshot());
            if (outlinerCache_.needsScanReview()) {
                ImGui::TextWrapped("The scan grid is a reference. Its cells do not block live sight. "
                    "Add missing walls with Add > Shape > Wall, then choose File > Publish Home. "
                    "In Shadow, check a blocked and a clear path in Live Home > Show local sight lines.");
                ImGui::Separator();
            }
        }
        if (status.selection) {
            ImGui::TextWrapped("%s", status.selection->c_str());
            if (ImGui::Button("Focus (F)")) focusSelection();
            const auto current = application_.snapshot();
            const auto entity = current.world->entities.find(*status.selection);
            if (entity != current.world->entities.end() && entity->second.personPath) {
                if (ImGui::GetContentRegionAvail().x >= 210 * dpiScale_) ImGui::SameLine();
                if (ImGui::Button("Frame path")) editor.framePath(viewportAspectRatio());
                if (ImGui::IsItemHovered()) ImGui::SetTooltip("Fit the whole route. Alt+Left returns to the previous view.");
            }
        } else if (!application_.managed() && status.tool == lumen::EditorTool::Select) {
            refreshOutlinerCache(application_.snapshot());
            const auto& zones = application_.renderFrame().lightZoneStates;
            const auto active = std::count_if(
                zones.begin(), zones.end(), [](const auto& item) {
                    return item.second == lumen::LightState::On
                        || item.second == lumen::LightState::PendingOff;
                });
            ImGui::SeparatorText("Simulation");
            if (ImGui::BeginTable("##scene-counts", 3, ImGuiTableFlags_SizingStretchSame)) {
                const auto stat = [](const char* name, const std::string& text, ImVec4 color) {
                    ImGui::TableNextColumn();
                    ImGui::TextDisabled("%s", name);
                    ImGui::TextColored(color, "%s", text.c_str());
                };
                stat("People", std::to_string(outlinerCache_.people),
                     {0.42F, 0.88F, 0.72F, 1.0F});
                stat("Cameras", std::to_string(outlinerCache_.cameras),
                     {0.54F, 0.75F, 1.0F, 1.0F});
                stat("Zones on", std::to_string(active) + " / "
                     + std::to_string(zones.size()),
                     ImGui::GetStyleColorVec4(ImGuiCol_CheckMark));
                ImGui::EndTable();
            }
            ImGui::Spacing();
        }
        if (readOnly) ImGui::BeginDisabled();
        ImGui::SeparatorText("Select by");
        constexpr std::array<const char*, 4> selectionLabels{
            "Object", "Vertex", "Edge", "Face",
        };
        const float gap = ImGui::GetStyle().ItemSpacing.x;
        const float width = ImGui::GetContentRegionAvail().x;
        const int columns = width >= 255.0F * dpiScale_ ? 4 : 2;
        const float button = (width + gap) / static_cast<float>(columns) - gap;
        for (int i = 0; i < 4; ++i) {
            if (i % columns != 0) ImGui::SameLine();
            const bool active = static_cast<int>(status.selectionMode) == i;
            if (active) {
                ImGui::PushStyleColor(ImGuiCol_Button,
                                      ImGui::GetStyleColorVec4(ImGuiCol_ButtonActive));
                ImGui::PushStyleColor(ImGuiCol_Text,
                                      ImGui::GetStyleColorVec4(ImGuiCol_CheckMark));
            }
            if (ImGui::Button(selectionLabels[static_cast<std::size_t>(i)],
                              {button, 0.0F})) {
                if (snapStage_ != SnapStage::Inactive) cancelSnap();
                cancelViewportInteraction();
                editor.setSelectionMode(static_cast<lumen::EditorSelectionMode>(i));
            }
            if (active) ImGui::PopStyleColor(2);
        }
        if (!status.selectedVertexRefs.empty()) {
            ImGui::SeparatorText("Transform");
            ImGui::Text(
                "%zu selected vertices",
                status.selectedVertexRefs.size());
            ImGui::PushTextWrapPos(0);
            ImGui::TextDisabled("Drag an X/Y/Z gizmo handle. Hold Shift for precision.");
            ImGui::PopTextWrapPos();
            constexpr std::array<const char*, 3> transformLabels{
                "Move (G)", "Rotate (R)", "Scale (Alt+S)",
            };
            for (std::size_t index = 0;
                 index < transformLabels.size(); ++index) {
                if (index != 0) ImGui::SameLine();
                const bool active =
                    static_cast<std::size_t>(transformMode_)
                    == index;
                if (active) {
                    ImGui::PushStyleColor(
                        ImGuiCol_Button,
                        ImVec4(0.12F, 0.34F, 0.45F, 1.0F));
                }
                if (ImGui::Button(transformLabels[index])) {
                    cancelViewportInteraction();
                    transformMode_ =
                        static_cast<TransformMode>(index);
                }
                if (active) ImGui::PopStyleColor();
            }
            if (snapStage_ == SnapStage::Inactive) {
                if (ImGui::Button("Snap Selection...")) beginSnap();
            } else if (ImGui::Button("Cancel Snap")) {
                cancelSnap();
            }
            ImGui::SameLine();
            ImGui::TextDisabled(
                snapStage_ == SnapStage::PickFrom
                    ? "Pick source vertex"
                    : snapStage_ == SnapStage::PickTo
                        ? "Pick target vertex"
                        : "");
            ImGui::TextUnformatted("Snap axes");
            constexpr std::array<const char*, 3> axisLabels{
                "X##snap-axis", "Y##snap-axis", "Z##snap-axis",
            };
            for (std::size_t index = 0;
                 index < axisLabels.size(); ++index) {
                if (index != 0) ImGui::SameLine();
                bool enabled = editor.status().snapAxes[index];
                if (ImGui::Checkbox(axisLabels[index], &enabled)) {
                    try {
                        editor.setSnapAxisEnabled(index, enabled);
                    } catch (const std::exception& error) {
                        notification_ = error.what();
                    }
                }
            }
        }
        if (status.selection && status.selectionMode == lumen::EditorSelectionMode::Face
            && status.selectedElement && ImGui::Button("Extrude Face +0.5m (X)")) {
            extrudeSelectedFace();
        }
        if (status.tool == lumen::EditorTool::Add) {
            ImGui::SeparatorText("Primitive");
            constexpr std::array<const char*, 6> labels{
                "Box", "Wall", "Slab", "Sphere", "Cylinder", "Cone",
            };
            int selected = static_cast<int>(status.primitive);
            if (ImGui::Combo(
                    "Shape", &selected, labels.data(),
                    static_cast<int>(labels.size()))) {
                editor.setPrimitive(
                    static_cast<lumen::EditorPrimitive>(selected));
            }
            ImGui::TextDisabled(
                "Drag in the viewport to size the footprint.");
        } else if (status.tool == lumen::EditorTool::Components) {
            ImGui::SeparatorText("Component");
            constexpr std::array<const char*, 7> labels{
                "Hinged Door", "Sliding Door", "Window", "Mirror",
                "Furniture", "Camera", "Person",
            };
            int selected = static_cast<int>(status.componentPreset);
            if (ImGui::Combo(
                    "Preset", &selected, labels.data(),
                    static_cast<int>(labels.size()))) {
                editor.setComponentPreset(
                    static_cast<lumen::ComponentPreset>(selected));
            }
            if (status.componentPreset == lumen::ComponentPreset::Window) {
                ImGui::TextWrapped("Windows let sight through. Leave an opening in the wall for each window.");
            }
            ImGui::TextDisabled(
                "Drag in the viewport to size the footprint.");
        } else if (status.tool == lumen::EditorTool::Zones) {
            ImGui::TextWrapped(application_.managed()
                ? "Drag to add an unconfirmed activation volume. Assign real fixtures in Light Zones."
                : "Drag to preview a simulation zone. This cannot control a fixture.");
            if (!application_.managed() && status.selection
                && ImGui::Button("Edit Selected Zone")) {
                editor.handleKey("1");
                application_.invalidateRenderFrame();
            }
        } else if (status.tool == lumen::EditorTool::Knife) {
            ImGui::TextDisabled(
                "Drag a cut line across the selected editable mesh.");
        } else if (status.tool == lumen::EditorTool::Path) {
            ImGui::PushTextWrapPos(0.0F);
            drawPersonPathControls(revealKey);
            ImGui::PopTextWrapPos();
        }
        if (status.selection) drawSelectedObject(*status.selection);
        ImGui::Spacing();
        drawManagedHomeSchema();
        if (readOnly) ImGui::EndDisabled();
        if (ImGui::CollapsingHeader("View camera")) drawCameraControls(editor);
        if (ImGui::CollapsingHeader("Keyboard and mouse")) drawContextualLegend();
        if (!status.message.empty() && status.message != "Camera updated") {
            ImGui::PushTextWrapPos(0.0F);
            ImGui::TextDisabled("%s", status.message.c_str());
            ImGui::PopTextWrapPos();
        }
        ImGui::End();
    }

    void drawCameraControls(lumen::EditorSession& editor) {
        lumen::EditorCamera camera = editor.camera();
        float position[3]{
            static_cast<float>(camera.position.x),
            static_cast<float>(camera.position.y),
            static_cast<float>(camera.position.z),
        };
        if (ImGui::DragFloat3("Position", position, 0.05F)) {
            camera.position = {
                position[0], position[1], position[2],
            };
            editor.setCamera(camera);
            application_.invalidateRenderFrame();
        }
        float fov = static_cast<float>(camera.horizontalFovDegrees);
        if (ImGui::SliderFloat("FOV", &fov, 20.0F, 140.0F, "%.0f deg")) {
            editor.setCameraFov(fov);
        }
    }

    void drawSelectedObject(const std::string& id) {
        const lumen::WorldSnapshot current = application_.snapshot();
        const auto found = current.world->entities.find(id);
        const auto surface = current.world->surfaces.find(id);
        const bool entity = found != current.world->entities.end();
        if (!entity && surface == current.world->surfaces.end()) return;
        ImGui::SeparatorText("Selected Object");
        auto kind = entity ? lumen::toString(found->second.kind) :
            "surface (" + lumen::toString(surface->second.semantic) + ")";
        std::replace(kind.begin(), kind.end(), '_', ' ');
        ImGui::TextWrapped("Kind: %s", kind.c_str());
        const auto collection = lumen::editorObjectCollection(*current.world, id);
        if (!collection.empty()) ImGui::TextWrapped("Collection: %s", collection.c_str());
        bool hidden = lumen::editorObjectHidden(*current.world, id);
        if (ImGui::Checkbox("Hidden", &hidden)) {
            application_.session().setObjectHidden(id, hidden);
            application_.invalidateRenderFrame();
            if (hidden) return;
        }
        if (entity && found->second.dynamic
            && (found->second.kind == lumen::EntityKind::HingedDoor
                || found->second.kind
                    == lumen::EntityKind::SlidingPanel)) {
            float parameter =
                static_cast<float>(found->second.parameter);
            if (ImGui::SliderFloat("Open", &parameter, 0.0F, 1.0F)) {
                application_.session().setComponentParameter(id, parameter);
                application_.invalidateRenderFrame();
            }
        }
        if (ImGui::Button("Isolate")) {
            isolateSelection();
            return;
        }
        if (ImGui::IsItemHovered()) {
            ImGui::SetTooltip("Other objects become translucent references. Undo restores their visibility.");
        }
        if (application_.session().canDuplicateSelection()) {
            if (ImGui::GetContentRegionAvail().x > 185.0F * dpiScale_) ImGui::SameLine();
            if (ImGui::Button("Duplicate...")) beginDuplicate();
        }
        const bool locked = entity ? found->second.locked : surface->second.locked;
        if (!locked && ImGui::Button("Delete Object")) {
            application_.session().deleteSelection();
            application_.invalidateRenderFrame();
        }
    }

    void drawOptions() {
        ImGui::SetNextWindowPos(
            ImGui::GetMainViewport()->GetCenter(),
            ImGuiCond_FirstUseEver, ImVec2(0.5F, 0.5F));
        ImGui::SetNextWindowSize(
            ImVec2(410.0F * dpiScale_, 650.0F * dpiScale_),
            ImGuiCond_FirstUseEver);
        if (!ImGui::Begin("Graphics Options", &showOptions_)) {
            ImGui::End();
            return;
        }
        ImGui::SeparatorText("Quality Preset");
        constexpr std::array<const char*, 4> presetLabels{
            "Custom", "Performance", "Balanced", "Quality",
        };
        int preset = static_cast<int>(stagedPreferences_.preset);
        if (ImGui::Combo(
                "Preset", &preset, presetLabels.data(),
                static_cast<int>(presetLabels.size()))) {
            stagedPreferences_ = lumen::preferencesForPreset(
                static_cast<lumen::GraphicsPreset>(preset),
                stagedPreferences_);
        }
        ImGui::SeparatorText("GPU");
        constexpr std::array<const char*, 3> backendLabels{
            "Auto", "Vulkan", "Portable",
        };
        int backend = static_cast<int>(stagedPreferences_.backend);
        if (ImGui::Combo(
                "Renderer", &backend, backendLabels.data(),
                static_cast<int>(backendLabels.size()))) {
            stagedPreferences_.backend =
                static_cast<lumen::GraphicsBackend>(backend);
            stagedPreferences_.preset = lumen::GraphicsPreset::Custom;
        }

        const lumen::GraphicsCapabilities& capabilities =
            graphicsCapabilities();
        int adapterSelection = 0;
        for (std::size_t index = 0;
             index < capabilities.adapters.size(); ++index) {
            if (capabilities.adapters[index].uuid
                == stagedPreferences_.gpuUuid) {
                adapterSelection = static_cast<int>(index + 1);
            }
        }
        if (ImGui::Combo(
                "GPU Device", &adapterSelection,
                cachedAdapterLabelPointers_.data(),
                static_cast<int>(
                    cachedAdapterLabelPointers_.size()))) {
            stagedPreferences_.gpuUuid =
                adapterSelection == 0
                ? std::string{}
                : capabilities.adapters[
                    static_cast<std::size_t>(adapterSelection - 1)].uuid;
            stagedPreferences_.preset = lumen::GraphicsPreset::Custom;
        }

        constexpr std::array<const char*, 3> presentationLabels{
            "VSync", "Low Latency", "Uncapped",
        };
        int presentation =
            static_cast<int>(stagedPreferences_.presentation);
        if (ImGui::Combo(
                "Presentation", &presentation,
                presentationLabels.data(),
                static_cast<int>(presentationLabels.size()))) {
            stagedPreferences_.presentation =
                static_cast<lumen::GraphicsPresentation>(presentation);
            stagedPreferences_.preset = lumen::GraphicsPreset::Custom;
        }
        constexpr std::array<const char*, 8> capLabels{
            "Display", "30", "60", "120", "144", "240",
            "Custom", "Unlimited",
        };
        int frameCap = static_cast<int>(stagedPreferences_.frameCap);
        if (ImGui::Combo(
                "Frame Cap", &frameCap, capLabels.data(),
                static_cast<int>(capLabels.size()))) {
            stagedPreferences_.frameCap =
                static_cast<lumen::GraphicsFrameCap>(frameCap);
        }
        if (stagedPreferences_.frameCap
            == lumen::GraphicsFrameCap::Custom) {
            int customCap =
                static_cast<int>(stagedPreferences_.customFrameCap);
            if (ImGui::SliderInt(
                    "Custom FPS", &customCap, 30, 360)) {
                stagedPreferences_.customFrameCap =
                    static_cast<std::uint32_t>(customCap);
            }
        }
        int framesInFlight =
            static_cast<int>(stagedPreferences_.framesInFlight);
        if (ImGui::SliderInt(
                "Frames in Flight", &framesInFlight, 1, 3)) {
            stagedPreferences_.framesInFlight =
                static_cast<std::uint32_t>(framesInFlight);
            stagedPreferences_.preset = lumen::GraphicsPreset::Custom;
        }
        int renderScale =
            static_cast<int>(stagedPreferences_.renderScalePercent);
        if (ImGui::SliderInt(
                "Render Scale", &renderScale, 50, 200, "%d%%")) {
            stagedPreferences_.renderScalePercent =
                static_cast<std::uint32_t>(renderScale);
            stagedPreferences_.preset = lumen::GraphicsPreset::Custom;
        }
        constexpr std::array<const char*, 4> msaaLabels{
            "Off", "2x", "4x", "8x",
        };
        constexpr std::array<std::uint32_t, 4> msaaValues{1, 2, 4, 8};
        int msaaIndex = 0;
        for (std::size_t index = 0; index < msaaValues.size(); ++index) {
            if (stagedPreferences_.msaaSamples == msaaValues[index]) {
                msaaIndex = static_cast<int>(index);
            }
        }
        if (ImGui::Combo(
                "MSAA", &msaaIndex, msaaLabels.data(),
                static_cast<int>(msaaLabels.size()))) {
            stagedPreferences_.msaaSamples =
                msaaValues[static_cast<std::size_t>(msaaIndex)];
            stagedPreferences_.preset = lumen::GraphicsPreset::Custom;
        }
        int uiScale = static_cast<int>(
            stagedPreferences_.uiScalePercent);
        if (ImGui::SliderInt(
                "UI Scale (0 = Auto)", &uiScale, 0, 200,
                uiScale == 0 ? "Auto" : "%d%%")) {
            if (uiScale != 0) uiScale = std::max(75, uiScale);
            stagedPreferences_.uiScalePercent =
                static_cast<std::uint32_t>(uiScale);
        }
        bool showFps = preferences_.showFps;
        if (ImGui::Checkbox("Show FPS", &showFps)) {
            preferences_.showFps = showFps;
            stagedPreferences_.showFps = showFps;
            persistPreferences();
        }
        constexpr std::array<const char*, 4> cornerLabels{
            "Top Left", "Top Right", "Bottom Left", "Bottom Right",
        };
        int corner = static_cast<int>(preferences_.fpsCorner);
        if (ImGui::Combo(
                "FPS Corner", &corner, cornerLabels.data(),
                static_cast<int>(cornerLabels.size()))) {
            preferences_.fpsCorner =
                static_cast<lumen::FpsCorner>(corner);
            stagedPreferences_.fpsCorner = preferences_.fpsCorner;
            persistPreferences();
        }

        ImGui::Separator();
        graphicsApplyPending_ = stagedPreferences_ != preferences_;
        if (!graphicsApplyPending_) ImGui::BeginDisabled();
        if (ImGui::Button("Apply")) {
            // Vulkan and ImGui own resources referenced by this frame's draw
            // data. Reconfiguration must happen on the next frame boundary,
            // after the current overlay has been submitted.
            pendingGraphicsPreferences_ = stagedPreferences_;
            notification_ = "Applying graphics preferences...";
        }
        ImGui::SameLine();
        if (ImGui::Button("Revert")) {
            stagedPreferences_ = preferences_;
        }
        if (!graphicsApplyPending_) ImGui::EndDisabled();
        if (ImGui::Button("Restore graphics defaults")) {
            pendingGraphicsPreferences_ = lumen::defaultGraphicsPreferences();
        }
        if (graphicsRestartRequired_) {
            ImGui::TextColored(
                ImVec4(1.0F, 0.68F, 0.37F, 1.0F),
                "Renderer, GPU or UI scale changes apply after restart.");
        }
        drawGraphicsStatus();
        ImGui::End();
    }

    [[nodiscard]] const lumen::GraphicsCapabilities&
    graphicsCapabilities() {
        std::uint64_t generation = 0;
#if LUMEN_SDL_HAS_VULKAN
        if (gpuRenderer_) {
            generation =
                gpuRenderer_->nativeHandles().generation;
        }
#endif
        if (cachedGraphicsCapabilities_
            && capabilitiesGeneration_ == generation) {
            return *cachedGraphicsCapabilities_;
        }
#if LUMEN_SDL_HAS_VULKAN
        if (gpuRenderer_) {
            cachedGraphicsCapabilities_ =
                gpuRenderer_->capabilities();
        } else
#endif
        {
            cachedGraphicsCapabilities_.emplace();
            cachedGraphicsCapabilities_->portableAvailable = true;
        }
        capabilitiesGeneration_ = generation;
        cachedAdapterLabels_.clear();
        cachedAdapterLabels_.reserve(
            cachedGraphicsCapabilities_->adapters.size() + 1);
        cachedAdapterLabels_.push_back(
            "Automatic (high performance)");
        for (const auto& adapter :
             cachedGraphicsCapabilities_->adapters) {
            cachedAdapterLabels_.push_back(adapter.name);
        }
        cachedAdapterLabelPointers_.clear();
        cachedAdapterLabelPointers_.reserve(
            cachedAdapterLabels_.size());
        for (const std::string& label : cachedAdapterLabels_) {
            cachedAdapterLabelPointers_.push_back(label.c_str());
        }
        return *cachedGraphicsCapabilities_;
    }

    void drawGraphicsStatus() {
        ImGui::SeparatorText("Live Telemetry");
#if LUMEN_SDL_HAS_VULKAN
        if (gpuRenderer_) {
            const lumen::GraphicsStatus status = gpuRenderer_->status();
            const lumen::EditorSceneFrame& source =
                application_.renderFrame();
            const std::uint64_t sceneVertices =
                static_cast<std::uint64_t>(source.triangles.size()) * 3U
                + static_cast<std::uint64_t>(source.lines.size()) * 2U
                + (source.voxelInstances ? source.voxelInstances->size() * 60ULL : 0ULL);
            ImGui::Text("Renderer: %s", status.apiVersion.c_str());
            ImGui::Text("GPU: %s", status.effectiveGpuName.c_str());
            ImGui::Text(
                "Frame: CPU %.2f ms / GPU %.2f ms",
                status.cpuFrameTimeMs, status.gpuFrameTimeMs);
            ImGui::Text(
                "Draws %llu  Batch vertices %llu",
                static_cast<unsigned long long>(status.drawCalls),
                static_cast<unsigned long long>(sceneVertices));
            ImGui::Text(
                "Uploaded total: %llu vertices / %.1f KiB",
                static_cast<unsigned long long>(status.uploadedVertices),
                static_cast<double>(status.uploadBytes) / 1024.0);
            if (!status.fallbackReason.empty()) {
                ImGui::TextWrapped(
                    "Fallback: %s", status.fallbackReason.c_str());
            }
            return;
        }
#endif
        ImGui::Text("Renderer: Portable SDL");
        ImGui::Text(
            "Requested: %s / Effective: %s",
            lumen::toString(preferences_.backend).c_str(),
            lumen::toString(effectiveBackend_).c_str());
        ImGui::Text("Frame rate: %.1f FPS", displayedFps_);
        ImGui::Text("World draws: CPU depth-buffered batch");
    }

    bool alreadyOffered(const std::filesystem::path& draft) const {
        try {
            const auto seen = lumen::recentLayouts(recoveryRoot_ / "reviewed.txt");
            return std::find(seen.begin(), seen.end(), draft) != seen.end();
        } catch (const std::ios_base::failure&) {
            // An unreadable dismissal history must not hide a recoverable draft.
            return false;
        }
    }

    void acknowledgeDraft(const std::filesystem::path& draft) {
        offerRecovery_ = false;
        if (recoveryRoot_.empty() || draft.parent_path().parent_path() != recoveryRoot_) return;
        try {
            lumen::rememberLayout(recoveryRoot_ / "reviewed.txt", draft);
        } catch (const std::exception&) {
            notification_ = "Could not dismiss this draft permanently. Check the preferences folder.";
        }
    }

    void drawRecoveryOffer() {
        if (!offerRecovery_ || recoveryCopies_.empty() || application_.managed()) return;
        ImGui::SetNextWindowPos({ImGui::GetMainViewport()->WorkPos.x + 18.0F * dpiScale_,
                                 ImGui::GetMainViewport()->WorkPos.y + 18.0F * dpiScale_});
        ImGui::SetNextWindowBgAlpha(0.98F);
        ImGui::Begin("##recover-layout", nullptr, ImGuiWindowFlags_NoDecoration
            | ImGuiWindowFlags_AlwaysAutoResize | ImGuiWindowFlags_NoSavedSettings
            | ImGuiWindowFlags_NoFocusOnAppearing);
        ImGui::TextUnformatted("A recovery copy is available");
        ImGui::TextDisabled("All saved copies are in File > Recover draft.");
        if (ImGui::Button("Open latest copy")) {
            const auto path = recoveryCopies_.front().second;
            if (confirmDiscardOrSave("recovering a draft", DeferredFileAction::RecoverLayout, path)) {
                openLocalLayout(path, true);
            }
        }
        ImGui::SameLine();
        if (ImGui::Button("Dismiss")) acknowledgeDraft(recoveryCopies_.front().second);
        ImGui::End();
    }

    void noteLocalLayout() {
        if (recentPath_.empty() || application_.managed() || application_.projectPath().empty()) return;
        try {
            lumen::rememberLayout(recentPath_, application_.projectPath());
        } catch (const std::exception&) {
            notification_ = "Could not update recent layouts. Check access to editor preferences.";
        }
    }

    void retireCheckpoint() {
        // Only this editor's private, newly allocated directory is disposable.
        // Never use a path chosen in a dialog or discovered during recovery.
        if (checkpoint_.valid()) checkpoint_.wait();
        checkpoint_ = {};
        schedule_ = {};
        auto directory = std::exchange(checkpointDirectory_, {});
        if (directory.empty() || directory.parent_path() != recoveryRoot_
            || !directory.filename().string().starts_with("Auto-")) return;
        std::error_code error;
        if (std::filesystem::is_directory(std::filesystem::symlink_status(directory, error))) {
            std::filesystem::remove_all(directory / "draft.lumenworld", error);
            if (!error) std::filesystem::remove(directory, error);
        }
        if (error && error != std::errc::no_such_file_or_directory) {
            notification_ = "An old recovery copy remains. Check access to editor preferences.";
        }
    }

    void checkDraft(std::uint64_t now) {
        if (now < checkDraftAt_) return;
        checkDraftAt_ = now + 250;
        try {
            if (checkpoint_.valid()) {
                if (checkpoint_.wait_for(std::chrono::milliseconds{0}) != std::future_status::ready) return;
                checkpoint_.get();
            }
            if (!application_.dirty()) {
                retireCheckpoint();
                return;
            }
            const auto snapshot = application_.snapshot();
            if (!schedule_.due(snapshot, now)) return;
            if (recoveryRoot_.empty()) throw std::runtime_error("No private editor profile");
            if (checkpointDirectory_.empty()) {
                checkpointDirectory_ = createManagedTransferDirectory(recoveryRoot_, "Auto-");
            }
            checkpoint_ = std::async(std::launch::async,
                [dir = checkpointDirectory_, snapshot, buffer = application_.saveBuffer()] {
                    lumen::WorldProjectStore::save(
                        dir / "draft.lumenworld", snapshot, buffer.get());
                });
        } catch (const std::exception&) {
            schedule_ = {};
            checkDraftAt_ = now + 60000;
            notification_ = "Recovery copy failed. Save your work now and check free space and profile access.";
        }
    }

    void resetLayoutTools() {
        findText_.fill(0);
        focusFind_ = false;
        focusViewport_ = false;
        revealSelection_ = false;
        revealInInspector_.reset();
        pathEditDraft_.reset();
        selectedPathKeyframeIndex_ = 0;
        revealPathKey_ = false;
        selectedCollection_.reset();
        cancelViewportInteraction();
    }

    void newLocalLayout(bool empty = false) {
        if (application_.managed()) return;
        if (empty) {
            application_.newEmptyLayout();
            application_.session().setCamera(lumen::EditorCamera{});
        } else {
            application_.newDefaultHome();
            showDemoView();
        }
        offerRecovery_ = false;
        resetLayoutTools();
        retireCheckpoint();
        recoveryDraft_.clear();
    }

    // Opening a private copy via a file picker or the command line must
    // detach it from storage that another editor can retire at any time.
    [[nodiscard]] bool inPrivateStorage(const std::filesystem::path& path) const {
        const auto stableCache = managedWorldCacheRoot(false);
        const auto nightlyCache = managedWorldCacheRoot(true);
        std::error_code error;
        auto directory = std::filesystem::weakly_canonical(path, error);
        if (error) return true;
        // A user can run both channels at once. Neither may overwrite the
        // other's drafts, including via a directory alias on a second volume.
        const auto inside = [&](const std::filesystem::path& root) {
            if (root.empty()) return false;
            return directory == root || std::filesystem::equivalent(directory, root, error);
        };
        while (!directory.empty()) {
            if (inside(recoveryRoot_) || inside(otherRecoveryRoot_)
                || inside(stableCache) || inside(nightlyCache)) return true;
            if (!directory.has_relative_path()) break;
            directory = directory.parent_path();
        }
        return false;
    }

    [[nodiscard]] bool loadLocalLayout(const std::filesystem::path& path, bool recovery) {
        recovery = recovery || inPrivateStorage(path);
        if (!(recovery ? application_.recoverDraft(path) : application_.openProject(path))) return false;
        resetLayoutTools();
        retireCheckpoint();
        recoveryDraft_.clear();
        offerRecovery_ = false;
        if (recovery && commandLine_.interactive()) acknowledgeDraft(path);
        if (recovery) {
            notification_ = "Recovered a local copy. Choose Save As to keep it. No property was changed.";
        } else {
            if (application_.legacyImportSource()) {
                notification_ = "Legacy layout imported into " + pathToUtf8(application_.projectPath())
                    + ". The original was preserved.";
            }
            noteLocalLayout();
        }
        return true;
    }

    void openLocalLayout(const std::filesystem::path& path, bool recovery) {
        if (!application_.managed() && !loadLocalLayout(path, recovery)) {
            showError("Could not open layout", application_.lastError());
        }
    }

    void refreshRecoveryList() {
        recoveryCopies_.clear();
        if (recoveryRoot_.empty()) return;
        std::error_code error;
        std::filesystem::directory_iterator entries(recoveryRoot_, error);
        for (; !error && entries != std::filesystem::directory_iterator{}; entries.increment(error)) {
            const auto& directory = entries->path();
            const auto name = pathToUtf8(directory.filename());
            if ((!name.starts_with("Session-") && !name.starts_with("Auto-"))
                || directory == checkpointDirectory_) continue;
            std::error_code status;
            const auto path = directory / "draft.lumenworld";
            if (!std::filesystem::is_directory(entries->symlink_status(status))
                || !std::filesystem::is_directory(std::filesystem::symlink_status(path, status))) continue;
            const auto when = std::filesystem::last_write_time(path / "manifest.json", status);
            if (!status) {
                recoveryCopies_.emplace_back(when, path);
                // Keep memory bounded even in a long-lived profile.
                if (recoveryCopies_.size() > 32) {
                    recoveryCopies_.erase(std::min_element(recoveryCopies_.begin(), recoveryCopies_.end()));
                }
            }
        }
        std::sort(recoveryCopies_.rbegin(), recoveryCopies_.rend());
        if (error && error != std::errc::no_such_file_or_directory) {
            notification_ = "Could not list saved drafts. Check editor profile access.";
        }
    }

    void drawLayoutHistory() {
        if (ImGui::BeginMenu("Recent layouts")) {
            if (ImGui::IsWindowAppearing()) {
                try {
                    recent_ = lumen::recentLayouts(recentPath_);
                } catch (const std::exception&) {
                    recent_.clear();
                    notification_ = "Could not read recent layouts. Check access to editor preferences.";
                }
            }
            if (recent_.empty()) ImGui::TextDisabled("No recent layouts");
            for (const auto& path : recent_) {
                const auto name = pathToUtf8(path);
                ImGui::PushID(name.c_str());
                if (ImGui::MenuItem(pathToUtf8(path.filename()).c_str())
                    && confirmDiscardOrSave("opening another layout", DeferredFileAction::OpenLayout, path)) {
                    openLocalLayout(path, false);
                }
                if (ImGui::IsItemHovered()) ImGui::SetTooltip("%s", name.c_str());
                ImGui::PopID();
            }
            if (!recent_.empty()) {
                ImGui::Separator();
                if (ImGui::MenuItem("Clear list")) {
                    std::error_code error;
                    std::filesystem::remove(recentPath_, error);
                    if (error) notification_ = "Unable to clear the list. Check access to editor preferences.";
                    else recent_.clear();
                }
            }
            ImGui::EndMenu();
        }
        if (ImGui::BeginMenu("Recover draft")) {
            if (ImGui::IsWindowAppearing()) refreshRecoveryList();
            ImGui::TextDisabled(recoveryCopies_.empty() ? "No saved drafts" : "Open as an unsaved local copy");
            for (const auto& [time, path] : recoveryCopies_) {
                const auto age = std::filesystem::file_time_type::clock::now() - time;
                const auto minutes = std::chrono::duration_cast<std::chrono::minutes>(age).count();
                const std::string label = (pathToUtf8(path.parent_path().filename()).starts_with("Auto-")
                    ? "Autosave  " : "Saved draft  ") + (minutes < 1 ? std::string("just now")
                    : minutes < 60 ? std::to_string(minutes) + " min ago"
                    : minutes < 1440 ? std::to_string(minutes / 60) + " h ago"
                    : std::to_string(minutes / 1440) + " d ago");
                const auto name = pathToUtf8(path);
                ImGui::PushID(name.c_str());
                if (ImGui::MenuItem(label.c_str())
                    && confirmDiscardOrSave("recovering a draft", DeferredFileAction::RecoverLayout, path)) {
                    openLocalLayout(path, true);
                }
                if (ImGui::IsItemHovered()) ImGui::SetTooltip("%s", name.c_str());
                ImGui::PopID();
            }
            ImGui::EndMenu();
        }
    }

    bool preserveDraft() {
        if (!application_.dirty()) return true;
        try {
            if (recoveryDraft_.empty()) {
                if (recoveryRoot_.empty()) throw std::runtime_error("No private editor profile");
                const auto directory = createManagedTransferDirectory(recoveryRoot_, "Session-");
                recoveryDraft_ = directory / "draft.lumenworld";
            }
            if (!application_.saveDraft(recoveryDraft_)) {
                notification_ = "Unable to save a recovery draft. " + application_.lastError();
                return false;
            }
            return true;
        } catch (const std::exception& error) {
            notification_ = std::string("Unable to create a recovery draft. ") + error.what();
            return false;
        }
    }

    void failGraphics(std::string reason) {
        graphicsFailed_ = true;
        running_ = false;
        if (application_.dirty()) {
            if (preserveDraft()) {
                reason += "\nOpen the recovery draft from " + pathToUtf8(recoveryDraft_);
            } else {
                reason += "\n" + notification_;
            }
        }
        std::fprintf(stderr, "Unable to present the editor: %s\n", reason.c_str());
        if (commandLine_.interactive()) {
            showError("Unable to present the editor", reason);
        }
    }

    void applyPendingGraphicsPreferences() {
        if (!pendingGraphicsPreferences_) return;
        const lumen::GraphicsPreferences requested =
            std::move(*pendingGraphicsPreferences_);
        pendingGraphicsPreferences_.reset();
        applyGraphicsPreferencesAtFrameBoundary(requested);
    }

    [[nodiscard]] bool needsGraphicsRestart(const lumen::GraphicsPreferences& requested) const {
        return requested.backend != startupPreferences_.backend
            || requested.gpuUuid != startupPreferences_.gpuUuid
            || requested.uiScalePercent != startupPreferences_.uiScalePercent;
    }

    void applyGraphicsPreferencesAtFrameBoundary(
        const lumen::GraphicsPreferences& requested) {
        const bool needsRestart = needsGraphicsRestart(requested);
#if LUMEN_SDL_HAS_VULKAN
        if (gpuRenderer_ && !needsRestart) {
            std::string error;
            if (!gpuRenderer_->stageConfiguration(
                    requested, error)) {
                gpuRenderer_->discardStagedConfiguration();
                notification_ = "Graphics change rejected: " + error;
                return;
            }
            if (!preserveDraft()) {
                gpuRenderer_->discardStagedConfiguration();
                stagedPreferences_ = preferences_;
                return;
            }
            // A successful apply replaces the Vulkan surface/device state.
            // The SDL platform backend caches native-window input and capture
            // state, so it must be part of the same transaction as ImGui's
            // Vulkan renderer backend.
            shutdownImGuiVulkanBackends();
            if (!gpuRenderer_->applyStagedConfiguration(error)) {
                gpuRenderer_->discardStagedConfiguration();
                if (!initializeImGuiVulkanBackends()) {
                    switchToPortable("Graphics change failed. The UI backends could "
                                     "not be restored. " + error);
                    return;
                }
                notification_ = "Graphics change rejected: " + error;
                return;
            }
            if (!initializeImGuiVulkanBackends()) {
                switchToPortable("The updated Vulkan UI could not be recreated.");
                return;
            }
        }
#endif
        preferences_ = requested;
        stagedPreferences_ = requested;
        if (sdlRenderer_) {
            SDL_SetRenderVSync(
                sdlRenderer_,
                preferences_.presentation
                        == lumen::GraphicsPresentation::VSync
                    ? 1 : 0);
        }
        if (persistPreferences()) {
            notification_ = "Graphics preferences saved";
            graphicsRestartRequired_ = needsRestart;
        }
    }

    bool persistPreferences() {
        if (preferencesReadFailed_) {
            notification_ = "Saved preferences could not be read. Changes apply only to this session.";
            return false;
        }
        try {
            lumen::saveGraphicsPreferences(preferencesPath_, preferences_);
            return true;
        } catch (const std::exception& error) {
            notification_ =
                std::string("Could not save preferences: ") + error.what();
            return false;
        }
    }

    void drawLiveState() {
        ImGui::SetNextWindowSize(
            ImVec2(410.0F * dpiScale_, 620.0F * dpiScale_),
            ImGuiCond_FirstUseEver);
        if (!ImGui::Begin("Live Home", &showLiveState_)) {
            ImGui::End();
            return;
        }
        const auto& target = application_.managedTarget();
        if (target) {
            ImGui::Text("Home: %s", target->homeId.c_str());
        }
        if (application_.managedAccessRejected()) {
            ImGui::TextWrapped("The account changed. Reopen this property from the workspace.");
            if (ImGui::Button("Export local draft...")) requestSave(true);
            ImGui::End();
            return;
        }
        if (application_.managedWorldReloadRequired()) {
            ImGui::TextWrapped("Live overlays are paused until you review the writer's layout.");
            if (publishing_) {
                ImGui::TextDisabled("Waiting for the writer to confirm the saved layout...");
            } else if (reviewing_.valid()) {
                ImGui::TextDisabled("Loading the latest verified layout...");
            } else {
                if (ImGui::Button("Review latest and reapply draft")) reviewWorld(true);
                if (ImGui::Button("Export local draft...")) requestSave(true);
                if (ImGui::Button("Keep a copy and reload latest")) reviewWorld(false);
            }
        } else if (application_.runtimeResyncRequired()) {
            ImGui::TextColored(
                ImVec4(1.0F, 0.42F, 0.45F, 1.0F),
                "Event sequence gap. Full resync required.");
        }
        if (application_.readOnly()) {
            ImGui::TextColored(
                ImVec4(1.0F, 0.68F, 0.37F, 1.0F),
                "READ ONLY - a synchronized local writer is required");
        }

        const std::shared_ptr<const lumen::EditorLiveRuntimeSnapshot>
            runtime = application_.liveRuntime();
        if (!runtime) {
            ImGui::TextDisabled(
                "Waiting for an authenticated runtime snapshot...");
            ImGui::TextWrapped(
                "The runtime adapter reads the account credential from "
                "platform secure storage. No token is accepted through argv.");
            ImGui::End();
            return;
        }

        ImGui::TextDisabled(
            "event %llu  |  world %llu  |  config %llu",
            static_cast<unsigned long long>(runtime->eventSequence),
            static_cast<unsigned long long>(runtime->worldRevision),
            static_cast<unsigned long long>(runtime->configRevision));
        const bool current = application_.runtimeCurrent();
        const char* reading = current ? "" : "Last known  |  ";
        ImGui::TextWrapped("Edge %s  |  Cloud %s",
            current ? "online" : "unconfirmed", runtime->cloudReachable ? "online" : "offline");
        if (!current) {
            ImGui::TextWrapped("Showing last known readings until a fresh controller report arrives.");
        }
        if (ImGui::Checkbox("Show local sight lines", &showSight_) && !showSight_) {
            application_.setLocalSight(std::nullopt);
        }
        if (showSight_) {
            if (application_.readOnly() || application_.dirty()) {
                ImGui::TextWrapped("Paused until this layout matches a connected local writer.");
            } else if (const auto* sight = application_.localSight()) {
                if (sight->zones.empty()) ImGui::TextDisabled("No zone evidence in this frame");
                for (const auto& zone : sight->zones) {
                    ImGui::BulletText("%s  |  %s  |  %s  |  %s", zone.zoneId.c_str(), zone.state.c_str(),
                        zone.policy.c_str(), zone.calibrated ? "calibrated" : "uncalibrated");
                    if (!zone.blockerId.empty()) ImGui::TextWrapped("Obstruction  %s", zone.blockerId.c_str());
                }
            } else {
                ImGui::TextWrapped("Waiting for fresh evidence from this property's local controller.");
            }
            ImGui::TextDisabled("Foreground only. Anonymous rays expire after 5 seconds.");
        }
        ImGui::PushTextWrapPos(0.0F);
        ImGui::TextWrapped("%sController %s  |  %s %s  |  %s", reading,
            runtime->appliedLifecycle.empty() ? "unconfirmed" : runtime->appliedLifecycle.c_str(),
            runtime->source == lumen::EditorRuntimeSource::LocalEdge ? "Local" : "Requested",
            runtime->lifecycle.c_str(),
            runtime->lifecycleStatus.empty() ? "unconfirmed" : runtime->lifecycleStatus.c_str());
        if (!runtime->lifecycleError.empty()) {
            ImGui::TextWrapped("%s", runtime->lifecycleError.c_str());
        }

        if (ImGui::CollapsingHeader(
                "Cameras", ImGuiTreeNodeFlags_DefaultOpen)) {
            if (runtime->cameras.empty()) {
                ImGui::TextDisabled("No fixed cameras configured");
            }
            const auto health = [](lumen::EditorCameraHealth value) {
                switch (value) {
                case lumen::EditorCameraHealth::Unknown:
                    return "unknown";
                case lumen::EditorCameraHealth::Discovering:
                    return "discovering";
                case lumen::EditorCameraHealth::Connecting:
                    return "connecting";
                case lumen::EditorCameraHealth::Online:
                    return "online";
                case lumen::EditorCameraHealth::Degraded:
                    return "degraded";
                case lumen::EditorCameraHealth::Offline:
                    return "offline";
                case lumen::EditorCameraHealth::AuthenticationError:
                    return "auth error";
                }
                return "unknown";
            };
            for (const auto& camera : runtime->cameras) {
                ImGui::TextWrapped(
                    "%s%s  |  %s  |  %s", reading,
                    camera.displayName.empty()
                        ? camera.id.c_str()
                        : camera.displayName.c_str(),
                    health(camera.health),
                    camera.calibrated
                        ? "calibrated" : "uncalibrated");
                ImGui::Indent();
                if (!camera.displayName.empty()) ImGui::TextDisabled("Camera ID %s", camera.id.c_str());
                if (camera.reprojectionErrorPixels) {
                    ImGui::TextDisabled("%sReprojection error %.2f px", reading, *camera.reprojectionErrorPixels);
                }
                ImGui::TextWrapped("%sCloud permission %s  |  Cloud processing %s", reading,
                    !camera.cloudInferenceEnabled ? "unknown"
                        : *camera.cloudInferenceEnabled ? "on" : "off",
                    !camera.cloudInferenceActive ? "unknown"
                        : *camera.cloudInferenceActive ? "active" : "inactive");
                ImGui::TextWrapped("%sLast frame %s  |  Eye fit %s", reading,
                    camera.lastFrameAt.empty() ? "unknown" : camera.lastFrameAt.c_str(),
                    !camera.eyeCalibrated ? "unknown" : *camera.eyeCalibrated ? "yes" : "no");
                if (!camera.calibrationStatus.empty()) {
                    ImGui::TextWrapped("%sCalibration %s  %s", reading,
                        camera.calibrationStatus.c_str(), camera.calibrationError.c_str());
                }
                ImGui::Unindent();
            }
        }

        if (ImGui::CollapsingHeader(
                "Sections & occupancy",
                ImGuiTreeNodeFlags_DefaultOpen)) {
            if (runtime->sections.empty()) {
                ImGui::TextDisabled("No section reports");
            }
            const auto world = application_.snapshot().world;
            for (const auto& section : runtime->sections) {
                auto coverage = section.coverage;
                const auto found = world->sections.find(section.id);
                if (!coverage && found != world->sections.end()) coverage = found->second.coverage;
                ImGui::TextWrapped("%s%s  |  %s  |  %zu people", reading,
                    section.displayName.empty() ? section.id.c_str() : section.displayName.c_str(),
                    coverage ? lumen::toString(*coverage).c_str() : "unknown coverage",
                    section.occupancyCount);
                ImGui::Indent();
                if (section.uncertainCount) {
                    ImGui::TextDisabled("%s%zu uncertain", reading, *section.uncertainCount);
                }
                if (section.coverageUncertain.value_or(false)) {
                    ImGui::TextColored(ImVec4(1.0F, 0.68F, 0.37F, 1.0F), "%sCoverage uncertain", reading);
                } else if (section.uncertain.value_or(false) && section.uncertainCount.value_or(0) == 0) {
                    ImGui::TextColored(ImVec4(1.0F, 0.68F, 0.37F, 1.0F), "%sOccupancy uncertain", reading);
                }
                if (section.inferredOccupancyEnabled) {
                    ImGui::TextDisabled("%sPortal inference %s", reading,
                        *section.inferredOccupancyEnabled ? "enabled" : "disabled");
                }
                ImGui::Unindent();
            }
        }

        if (ImGui::CollapsingHeader(
                "Light zones", ImGuiTreeNodeFlags_DefaultOpen)) {
            if (runtime->zones.empty()) {
                ImGui::TextDisabled("No assigned light zones");
            }
            for (const auto& zone : runtime->zones) {
                std::ostringstream reasons;
                for (std::size_t index = 0;
                     index < zone.reasons.size(); ++index) {
                    if (index != 0) reasons << ", ";
                    reasons << lumen::toString(zone.reasons[index]);
                }
                ImGui::TextWrapped(
                    "%s%s  |  %s  |  %s", reading,
                    zone.id.c_str(),
                    lumen::toString(zone.transition).c_str(),
                    reasons.str().empty()
                        ? "no demand" : reasons.str().c_str());
            }
        }

        if (ImGui::CollapsingHeader(
                "All lights", ImGuiTreeNodeFlags_DefaultOpen)) {
            if (runtime->lights.empty()) {
                ImGui::TextDisabled(
                    "No explicitly selected Home Assistant lights");
            }
            for (const auto& light : runtime->lights) {
                ImGui::PushID(light.id.c_str());
                ImGui::TextWrapped(
                    "%s%s", reading, light.displayName.empty()
                        ? light.id.c_str() : light.displayName.c_str());
                ImGui::Indent();
                ImGui::TextWrapped("Fixture ID %s  |  HA entity %s", light.id.c_str(),
                    light.entityId.empty() ? "unknown" : light.entityId.c_str());
                ImGui::TextWrapped(
                    "%sdesired %s  |  reported %s", reading,
                    light.desiredOn ? "on" : "off",
                    lumen::toString(light.reported).c_str());
                ImGui::TextWrapped(
                    "%smode %s  |  %s", reading,
                    lumen::toString(light.overrideMode).c_str(),
                    light.connected ? "connected" : "disconnected");
                if (light.lastReason
                    != lumen::ActivationReason::None) {
                    ImGui::TextDisabled(
                        "%sreason %s", reading,
                        lumen::toString(light.lastReason).c_str());
                }
                if (!light.observedAt.empty()) {
                    ImGui::TextDisabled(
                        "observed %s", light.observedAt.c_str());
                }
                ImGui::Unindent();
                ImGui::PopID();
            }
        }

        ImGui::PopTextWrapPos();
        ImGui::End();
    }

    void drawEmptyTimeline() {
        auto& editor = application_.session();
        const auto& people = outlinerCache_.editablePeople;
        const auto& selection = editor.status().selection;
        const bool selected = selection
            && std::find(people.begin(), people.end(), *selection) != people.end();
        const bool drawing = selected && editor.status().tool == lumen::EditorTool::Path;
        const bool demo = application_.canAddSampleWalk();
        const auto addPath = [&](const std::string& id) {
            editor.setSelection(id);
            chooseTool(static_cast<std::size_t>(lumen::EditorTool::Path));
        };

        const float width = ImGui::GetContentRegionAvail().x;
        const bool wide = width > 745.0F * dpiScale_;
        const bool shortPanel = ImGui::GetContentRegionAvail().y < 78 * dpiScale_;
        const bool inlineActions = wide || (shortPanel && width >= 440 * dpiScale_);
        if (wide && !shortPanel) {
            ImGui::Spacing();
            ImGui::Spacing();
        }
        ImGui::BeginGroup();
        ImGui::AlignTextToFramePadding();
        ImGui::TextUnformatted(drawing
            ? (shortPanel ? "Click the floor" : "Draw the first waypoint")
            : "No movement yet");
        if (!shortPanel) {
            ImGui::PushTextWrapPos(ImGui::GetCursorPosX()
                + (wide ? width - 340 * dpiScale_ : width));
            if (application_.readOnly()) {
                ImGui::TextDisabled("This home has no programmed paths.");
            } else if (drawing) {
                ImGui::TextDisabled("Click the floor to add one second of movement.");
            } else if (people.empty() && outlinerCache_.hasHiddenPerson) {
                ImGui::TextDisabled("Find 'hidden person' in Object Explorer. Right-click a result and choose Show.");
            } else if (people.empty()) {
                ImGui::TextDisabled("Place an editable person to start a path.");
            } else {
                ImGui::TextDisabled("Add a path to see when the lights turn on and off.");
            }
            ImGui::PopTextWrapPos();
        }
        ImGui::EndGroup();
        if (application_.readOnly()) return;

        if (inlineActions) {
            const float actions = ImGui::CalcTextSize(
                drawing ? "Exit path tool" : people.empty() ? "Place person" : "Draw path").x
                + ImGui::GetStyle().FramePadding.x * 2
                + (demo ? ImGui::CalcTextSize("Add sample walk").x
                    + ImGui::GetStyle().FramePadding.x * 2
                    + ImGui::GetStyle().ItemSpacing.x : 0.0F);
            ImGui::SameLine();
            ImGui::SetCursorPosX(ImGui::GetCursorPosX()
                + std::max(0.0F, ImGui::GetContentRegionAvail().x - actions));
        }
        if (drawing) {
            if (ImGui::Button("Exit path tool")) chooseTool(0);
        } else if (people.empty()) {
            if (ui::primaryButton("Place person")) {
                chooseTool(static_cast<std::size_t>(lumen::EditorTool::Components));
                editor.setComponentPreset(lumen::ComponentPreset::Person);
            }
        } else if (ImGui::Button("Draw path")) {
            if (selected) addPath(*selection);
            else if (people.size() == 1) addPath(people.front());
            else ImGui::OpenPopup("Choose a person");
        }
        if (ImGui::BeginPopup("Choose a person")) {
            for (const auto& id : people) {
                if (ImGui::Selectable(id.c_str())) addPath(id);
            }
            ImGui::EndPopup();
        }
        if (demo) {
            if (width >= 310 * dpiScale_) ImGui::SameLine();
            if (ui::primaryButton("Add sample walk")) {
                chooseTool(0);
                application_.addSampleWalk();
            }
            if (ImGui::IsItemHovered()) {
                ImGui::SetTooltip("Add a 16-second route. Undo removes it in one step.");
            }
        }
    }

    [[nodiscard]] std::optional<std::int64_t> adjacentKeyframe(bool next) const {
        const auto& keys = outlinerCache_.keyframes;
        const auto at = application_.session().status().playbackTimeNs;
        auto key = next ? keys.upper_bound(at) : keys.lower_bound(at);
        if (!next) {
            if (key == keys.begin()) return std::nullopt;
            --key;
        }
        if (key == keys.end()) return std::nullopt;
        return *key;
    }

    // The ruler includes keys from every person. Follow an explicit seek
    // only when it lands on this route, and never replace an edit in progress.
    void followPathKey() {
        const auto& status = application_.session().status();
        if (status.tool != lumen::EditorTool::Path || !status.selection || pendingPathEdit()) return;
        const auto current = application_.snapshot();
        const auto found = current.world->entities.find(*status.selection);
        if (found == current.world->entities.end() || !found->second.personPath) return;
        const auto& keys = found->second.personPath->keyframes;
        const auto key = std::lower_bound(keys.begin(), keys.end(), status.playbackTimeNs,
            [](const auto& item, std::int64_t time) { return item.atNs < time; });
        if (key == keys.end() || key->atNs != status.playbackTimeNs) return;
        const auto index = static_cast<std::size_t>(key - keys.begin());
        if (selectedPathKeyframeIndex_ != index) {
            selectedPathKeyframeIndex_ = index;
            revealPathKey_ = showInspector_;
        }
    }

    void seekKeyframe(std::int64_t at) {
        auto& editor = application_.session();
        editor.pauseSimulation();
        editor.seekSimulation(at);
        followPathKey();
        application_.invalidateRenderFrame();
    }

    void drawTimeline() {
        ImGui::SetNextWindowSize(
            ImVec2(800.0F * dpiScale_, 144.0F * dpiScale_),
            ImGuiCond_FirstUseEver);
        if (!ImGui::Begin("Timeline", &showTimeline_)) {
            ImGui::End();
            return;
        }
        auto& editor = application_.session();
        const auto& status = editor.status();
        refreshOutlinerCache(application_.snapshot());
        if (status.playbackDurationNs <= 0) {
            drawEmptyTimeline();
            ImGui::End();
            return;
        }
        const float right = ImGui::GetCursorScreenPos().x + ImGui::GetContentRegionAvail().x;
        const auto fits = [right](float width) {
            return ImGui::GetItemRectMax().x + ImGui::GetStyle().ItemSpacing.x + width <= right;
        };
        const auto buttonWidth = [](const char* label) {
            return ImGui::CalcTextSize(label).x + 2 * ImGui::GetStyle().FramePadding.x;
        };
        if (ui::primaryButton(status.simulationPlaying ? "Pause" : "Play")) {
            editor.handleKey("P");
            application_.invalidateRenderFrame();
        }
        if (ImGui::IsItemHovered()) ImGui::SetTooltip("Play or pause  [P]");
        if (fits(buttonWidth("Reset"))) ImGui::SameLine();
        if (ImGui::Button("Reset")) {
            editor.resetSimulation();
            followPathKey();
            application_.invalidateRenderFrame();
        }
        for (const int direction : {-1, 1}) {
            if (fits(buttonWidth(">"))) ImGui::SameLine();
            if (ImGui::Button(direction == -1 ? "<" : ">")) {
                editor.pauseSimulation();
                editor.stepSimulation(direction * lumen::TimelineTransport::kStepNs);
                application_.invalidateRenderFrame();
            }
            if (ImGui::IsItemHovered()) {
                ImGui::SetTooltip(direction == -1 ? "Previous frame" : "Next frame");
            }
        }
        if (fits(buttonWidth("Prev key") + ImGui::GetStyle().ItemSpacing.x + buttonWidth("Next key"))) {
            ImGui::SameLine();
        }
        for (const bool next : {false, true}) {
            if (next && fits(buttonWidth("Next key"))) ImGui::SameLine();
            const auto target = adjacentKeyframe(next);
            ImGui::BeginDisabled(!target);
            if (ImGui::Button(next ? "Next key" : "Prev key") && target) seekKeyframe(*target);
            ImGui::EndDisabled();
            if (target && ImGui::IsItemHovered()) {
                ImGui::SetTooltip("%s at %.3f s", next ? "Next keyframe [.]"
                    : "Previous keyframe [,]", static_cast<double>(*target) / 1.0e9);
            }
        }
        if (fits(84.0F * dpiScale_)) ImGui::SameLine();
        constexpr std::array<const char*, 5> rates{
            "0.25x", "0.5x", "1x", "2x", "4x",
        };
        int rate = static_cast<int>(status.playbackRate);
        ImGui::SetNextItemWidth(84.0F * dpiScale_);
        if (ImGui::Combo("##rate", &rate, rates.data(), static_cast<int>(rates.size()))) {
            editor.setSimulationRate(static_cast<lumen::TimelineRate>(rate));
        }
        if (fits(105.0F * dpiScale_)) ImGui::SameLine();
        ImGui::TextColored(
            ImGui::GetStyleColorVec4(ImGuiCol_CheckMark), "  %.3f s",
            static_cast<double>(status.playbackTimeNs) / 1.0e9);
        if (fits(260.0F * dpiScale_)) {
            ImGui::SameLine();
            ImGui::TextDisabled(" /  %.3f s    %zu %s%s",
                static_cast<double>(status.playbackDurationNs) / 1.0e9,
                outlinerCache_.paths, outlinerCache_.paths == 1 ? "path" : "paths",
                outlinerCache_.looping ? "   Looping" : "");
        }
        const auto before = status.playbackTimeNs;
        ui::drawTimeRuler(application_, outlinerCache_.keyframes, dpiScale_);
        if (status.playbackTimeNs != before) followPathKey();
        ImGui::End();
    }

    void drawNotifications() {
        if (!publishing_ && notification_.empty() && preferenceWarnings_.empty()) return;
        ImGui::SetNextWindowBgAlpha(0.92F);
        ImGui::SetNextWindowPos(
            ImVec2(18.0F * dpiScale_, 48.0F * dpiScale_),
            ImGuiCond_Always);
        ImGui::Begin(
            "##notifications", nullptr,
            ImGuiWindowFlags_AlwaysAutoResize
                | ImGuiWindowFlags_NoDecoration
                | ImGuiWindowFlags_NoNav
                | ImGuiWindowFlags_NoSavedSettings);
        if (publishing_) {
            ImGui::TextUnformatted("Publishing the selected layout to the local writer...");
            if (application_.snapshot().world != publishing_->snapshot.world) {
                ImGui::TextUnformatted("Later edits are still in your draft.");
            } else if (publishing_->closeWhenSaved) {
                ImGui::TextUnformatted("This window will close once the writer confirms the save.");
                ImGui::SameLine();
                if (ImGui::SmallButton("Keep open")) publishing_->closeWhenSaved = false;
            }
        }
        if (!notification_.empty()) {
            ImGui::TextWrapped("%s", notification_.c_str());
            ImGui::SameLine();
            if (ImGui::SmallButton("Dismiss")) notification_.clear();
        }
        for (const std::string& warning : preferenceWarnings_) {
            ImGui::TextColored(
                ImVec4(1.0F, 0.68F, 0.37F, 1.0F),
                "%s", warning.c_str());
        }
        if (!preferenceWarnings_.empty()
            && ImGui::SmallButton("Clear warnings")) {
            preferenceWarnings_.clear();
        }
        ImGui::End();
    }

    bool render() {
        ImGui::Render();
        const auto* drawData = ImGui::GetDrawData();
        if (!drawData || drawData->DisplaySize.x <= 0 || drawData->DisplaySize.y <= 0
            || (SDL_GetWindowFlags(window_) & SDL_WINDOW_MINIMIZED) != 0) {
            return false;
        }
        const bool drewUi = drawData->TotalVtxCount > 0;
#if LUMEN_SDL_HAS_VULKAN
        if (gpuRenderer_) {
            recordedUi_ = false;
            const lumen::EditorRenderFrame& frame = gpuFrame();
            const lumen::EditorFrameReport report =
                gpuRenderer_->render(frame);
            if (report.outcome
                == lumen::EditorFrameOutcome::DeviceLost) {
                // ImGui owns objects on the old device. Release them before
                // renderer recovery destroys and replaces that device.
                shutdownImGuiVulkan();
                std::string error;
                if (++presentationFailures_ >= 3 || !gpuRenderer_->recover(error)
                    || !initializeImGuiVulkan()) {
                    switchToPortable(
                        report.message + " Recovery failed: " + error);
                }
                return false;
            }
            if (gpuRenderer_) {
                const lumen::EditorRendererNativeHandles handles =
                    gpuRenderer_->nativeHandles();
                if (handles.generation != rendererGeneration_) {
                    invalidateGraphicsCapabilityCache();
                    if (imguiHandlesCompatible(
                            imguiRendererHandles_, handles)) {
                        ImGui_ImplVulkan_SetMinImageCount(
                            std::max(
                                2U, handles.minimumImageCount));
                        rendererGeneration_ = handles.generation;
                        imguiRendererHandles_ = handles;
                    } else {
                        shutdownImGuiVulkan();
                        if (!initializeImGuiVulkan()) {
                            switchToPortable(
                                "The Vulkan surface changed and the UI "
                                "pipeline could not be recreated");
                        }
                        return false;
                    }
                }
            }
            if (!report.succeeded() || (report.presented && !recordedUi_)) {
                notification_ = report.succeeded()
                    ? "Vulkan did not record the editor UI." : report.message;
                if (report.fallbackRecommended || ++presentationFailures_ >= 3) {
                    switchToPortable(notification_);
                }
                return false;
            }
            if (report.presented) presentationFailures_ = 0;
            return report.presented && drewUi;
        }
#endif
        if (!SDL_SetRenderDrawColor(sdlRenderer_, 22, 24, 28, 255)
            || !SDL_RenderClear(sdlRenderer_)) {
            failGraphics(SDL_GetError());
            return false;
        }
        ImGui_ImplSDLRenderer3_RenderDrawData(
            ImGui::GetDrawData(), sdlRenderer_);
        if (!SDL_RenderPresent(sdlRenderer_)) {
            if (++presentationFailures_ >= 3) failGraphics(SDL_GetError());
            return false;
        }
        presentationFailures_ = 0;
        return drewUi;
    }

#if LUMEN_SDL_HAS_VULKAN
    void switchToPortable(std::string reason) {
        rememberEditorWindow();
        if (!preserveDraft()) reason += " " + notification_;
        shutdownImGuiVulkanBackends();
        if (gpuRenderer_) {
            gpuRenderer_->shutdown();
            gpuRenderer_.reset();
        }
        gpuBatch_ = {};
        presentationFailures_ = 0;
        if (!initializePortable()) {
            failGraphics(std::move(reason) + " Portable renderer initialization also failed.");
            return;
        }
        startupPreferences_.backend = lumen::GraphicsBackend::Portable;
        preferences_.backend = lumen::GraphicsBackend::Portable;
        stagedPreferences_ = preferences_;
        graphicsRestartRequired_ = needsGraphicsRestart(preferences_);
        middleLook_ = false;
        application_.clearInput();
        cancelViewportInteraction();
        updateDisplayRefreshRate();
        showEditorWindow();
        updateTitle(true);
        notification_ =
            std::move(reason) + " Switched to the portable renderer.";
    }

    [[nodiscard]] const lumen::EditorRenderFrame& gpuFrame() {
        int logicalWidth{};
        int logicalHeight{};
        int pixelWidth{};
        int pixelHeight{};
        SDL_GetWindowSize(window_, &logicalWidth, &logicalHeight);
        SDL_GetWindowSizeInPixels(window_, &pixelWidth, &pixelHeight);
        const float scaleX = logicalWidth > 0
            ? static_cast<float>(pixelWidth)
                / static_cast<float>(logicalWidth)
            : 1.0F;
        const float scaleY = logicalHeight > 0
            ? static_cast<float>(pixelHeight)
                / static_cast<float>(logicalHeight)
            : 1.0F;
        if (showWorkspace_ || !viewportVisible_) {
            // The UI still needs a valid batch before its overlay can run.
            // The backend separately skips a zero-size drawable on minimize.
            workspaceFrame_.viewport = {
                0, 0, std::max(1, pixelWidth), std::max(1, pixelHeight),
            };
            return workspaceFrame_;
        }
        return gpuBatch_.prepare(application_.renderFrame(), {
            static_cast<std::int32_t>(std::lround(
                viewportRect_.x * scaleX)),
            static_cast<std::int32_t>(std::lround(
                viewportRect_.y * scaleY)),
            static_cast<std::int32_t>(std::lround(
                viewportRect_.width * scaleX)),
            static_cast<std::int32_t>(std::lround(
                viewportRect_.height * scaleY)),
        });
    }
#endif

    void requestOpen() {
        if (application_.managed()) {
            notification_ =
                "A managed editor is pinned to its selected home.";
            return;
        }
        const char* defaultLocation{};
        {
            std::lock_guard lock(dialog_.mutex);
            if (dialog_.operation != DialogOperation::None) return;
            dialog_.operation = DialogOperation::Open;
            dialog_.completed = false;
            dialog_.defaultLocation = application_.projectPath().empty()
                ? std::string{}
                : pathToUtf8(
                    application_.projectPath().parent_path());
            defaultLocation = dialog_.defaultLocation.empty()
                ? nullptr : dialog_.defaultLocation.c_str();
        }
        SDL_ShowOpenFolderDialog(
            dialogCallback, &dialog_, window_,
            defaultLocation, false);
    }

    void reviewWorld(bool keepDraft) {
        if (application_.managedAccessRejected() || publishing_ || reviewing_.valid() || !managedWorld_ || !application_.managedTarget()) return;
        if (!preserveDraft()) {
            showError("Unable to protect your draft", notification_);
            return;
        }
        application_.requireManagedWorldReload();
        try {
            std::packaged_task<ManagedWorldSession(std::stop_token)> task(
                [target = *application_.managedTarget(), generation = managedWorld_->authGeneration](std::stop_token stop) {
                    return loadManagedWorld(target, stop, generation);
                });
            auto result = task.get_future();
            reviewWorker_ = std::jthread(std::move(task));
            reviewing_ = std::move(result);
            reapplyDraft_ = keepDraft;
            notification_ = "Checking the writer's current layout...";
        } catch (const std::exception& error) {
            notification_ = error.what();
        }
    }

    void pollWorldReview() {
        if (!reviewing_.valid()
            || reviewing_.wait_for(std::chrono::seconds(0)) != std::future_status::ready) return;
        try {
            auto current = reviewing_.get();
            if (application_.managedAccessRejected()) return;
            if (!current.localWriterReachable) {
                throw std::runtime_error("Reconnect to the property's bound writer to review this draft.");
            }
            if (!application_.reviewManagedWorld(
                    current.working->projectPath(), current.runtimeSnapshot, reapplyDraft_)) {
                throw std::runtime_error(application_.lastError());
            }
            managedWorld_ = std::move(current);
            nextRuntimeDeadline_ = 0;
            baseActivatedAt_ = std::chrono::steady_clock::now();
            cancelViewportInteraction();
            pathEditDraft_.reset();
            outlinerCache_ = {};
            notification_ = application_.dirty()
                ? "Draft reapplied. Review your changes before publishing. Undo returns to the writer's layout."
                : "Opened the current layout from the writer.";
            if (!recoveryDraft_.empty()) {
                notification_ += " Previous copy saved in " + pathToUtf8(recoveryDraft_);
                recoveryDraft_.clear();
            }
        } catch (const SessionChanged& error) {
            rejectManagedSession(error.what());
        } catch (const std::exception& error) {
            notification_ = std::string(error.what()) + ". The open layout is unchanged.";
            if (!recoveryDraft_.empty()) notification_ += " Draft saved in " + pathToUtf8(recoveryDraft_);
        }
    }

    [[nodiscard]] bool beginPublication(bool closeWhenSaved = false) {
        if (publishing_ || reviewing_.valid()) return false;
        if (application_.managed() && !application_.dirty()) {
            notification_ = application_.readOnly()
                ? "No changes to publish in this draft. Check Live Home for the current property status."
                : "No changes to publish. This layout is already saved.";
            return false;
        }
        const auto& target = application_.managedTarget();
        if (!target || !managedWorld_) {
            showError("Could not publish home", "The managed world session is not initialized.");
            return false;
        }
        if (application_.readOnly()) {
            showError("Could not publish home",
                "Review the active layout and reconnect to its bound local writer before publishing.");
            return false;
        }
        try {
            PendingPublication pending{
                *target, application_.snapshot(),
                {managedWorld_->digest, managedWorld_->worldRevision}, {}, {}, closeWhenSaved,
            };
            // The worker owns immutable publication inputs and a handle to
            // the same locked encoder as the checkpoint writer.
            std::packaged_task<ManagedPublication(std::stop_token)> task(
                [target = pending.target, snapshot = pending.snapshot, base = pending.base,
                 generation = managedWorld_->authGeneration, buffer = application_.saveBuffer()](std::stop_token stop) {
                    return publishManagedWorld(target, generation, snapshot, base, *buffer, stop);
                });
            pending.receipt = task.get_future();
            publishWorker_ = std::jthread(std::move(task));
            publishing_ = std::move(pending);
            return true;
        } catch (const std::exception& error) {
            showError("Could not start publication", error.what());
            return false;
        }
    }

    void publicationFailed(const char* message, bool review) {
        if (review) {
            application_.requireManagedWorldReload();
            if (preserveDraft() && !recoveryDraft_.empty()) {
                notification_ = "Draft preserved in " + pathToUtf8(recoveryDraft_)
                    + (application_.managedAccessRejected()
                        ? ". Sign in and reopen the property."
                        : ". Review the latest layout in File.");
            }
        }
        showError("Could not publish home", message);
    }

    void pollPublication() {
        if (!publishing_
            || publishing_->receipt.wait_for(std::chrono::seconds(0)) != std::future_status::ready) return;
        auto pending = std::move(*publishing_);
        publishing_.reset();
        bool received = false;
        try {
            auto publication = pending.receipt.get();
            received = true;
            const auto& target = application_.managedTarget();
            if (!target || !managedWorld_ || target->homeId != pending.target.homeId
                || target->endpoint != pending.target.endpoint
                || managedWorld_->worldRevision != pending.base.revision
                || managedWorld_->digest != pending.base.digest) {
                throw PublicationNeedsReview("This save belongs to an earlier session. Review the active layout.");
            }
            const auto revision = publication.version.revision;
            application_.acceptManagedSave(publication.working->projectPath(), pending.snapshot, revision);
            if (pending.observedWriter && *pending.observedWriter != publication.version) {
                application_.requireManagedWorldReload();
            }
            managedWorld_->working = std::move(publication.working);
            managedWorld_->worldRevision = revision;
            managedWorld_->digest = std::move(publication.version.digest);
            baseActivatedAt_ = std::chrono::steady_clock::now();
            notification_ = publication.cloudSync == "queued"
                ? "Managed home saved locally at world revision " + std::to_string(revision)
                    + ". Cloud synchronization is queued."
                : "Managed home published at world revision " + std::to_string(revision) + '.';
            if (application_.dirty()) notification_ += " Further edits are unsaved.";
            if (application_.managedWorldReloadRequired()) {
                notification_ += application_.managedAccessRejected()
                    ? " The account changed. Reopen the property."
                    : " The writer changed again. Review the active layout.";
                if (application_.dirty()) static_cast<void>(preserveDraft());
            }
            if (pending.closeWhenSaved && !application_.dirty()) requestClose_ = true;
        } catch (const SessionChanged& error) {
            rejectManagedSession(error.what());
            publicationFailed(error.what(), true);
        } catch (const PublicationNeedsReview& error) {
            publicationFailed(error.what(), true);
        } catch (const std::exception& error) {
            publicationFailed(error.what(), received || pending.observedWriter.has_value());
        }
    }

    void requestSave(bool choosePath) {
        if (application_.managed() && !choosePath) {
            static_cast<void>(beginPublication());
            return;
        }
        if (!choosePath && !application_.projectPath().empty()) {
            if (!application_.saveProject()) {
                showError(
                    "Could not save layout", application_.lastError());
            } else {
                notification_ = "Layout saved atomically";
                noteLocalLayout();
            }
            return;
        }
        const char* defaultLocation{};
        {
            std::lock_guard lock(dialog_.mutex);
            if (dialog_.operation != DialogOperation::None) return;
            dialog_.operation = application_.managed()
                ? DialogOperation::ExportDraft : DialogOperation::SaveAs;
            dialog_.completed = false;
            dialog_.defaultLocation = application_.managed() ? "property-draft.lumenworld"
                : application_.projectPath().empty()
                ? "home.lumenworld"
                : pathToUtf8(application_.projectPath());
            defaultLocation = dialog_.defaultLocation.c_str();
        }
        static constexpr SDL_DialogFileFilter filter{
            "Light Engine layout", "lumenworld",
        };
        SDL_ShowSaveFileDialog(
            dialogCallback, &dialog_, window_, &filter, 1,
            defaultLocation);
    }

    [[nodiscard]] bool confirmLayoutDestination(const std::filesystem::path& path, bool exporting) {
        if (inPrivateStorage(path)) {
            showError("Choose another folder", "Save outside the editor's private recovery and cache folders.");
            return false;
        }
        std::error_code error;
        const auto status = std::filesystem::symlink_status(path, error);
        if (status.type() == std::filesystem::file_type::not_found) return true;
        if (error || exporting || !std::filesystem::is_directory(status)
            || !std::filesystem::is_regular_file(path / "manifest.json", error)) {
            showError("Choose another name", "Save to a new .lumenworld folder.");
            return false;
        }
        const std::string message = "Replace the existing layout in " + pathToUtf8(path)
            + "? You cannot undo this save.";
        const std::array<SDL_MessageBoxButtonData, 2> buttons{{
            {SDL_MESSAGEBOX_BUTTON_ESCAPEKEY_DEFAULT | SDL_MESSAGEBOX_BUTTON_RETURNKEY_DEFAULT, 0, "Cancel"},
            {0, 1, "Replace layout"},
        }};
        const SDL_MessageBoxData data{
            SDL_MESSAGEBOX_WARNING, window_, "Replace saved layout?", message.c_str(),
            static_cast<int>(buttons.size()), buttons.data(), nullptr,
        };
        int selected = 0;
        return SDL_ShowMessageBox(&data, &selected) && selected == 1;
    }

    void pollDialog() {
        DialogOperation operation = DialogOperation::None;
        std::optional<std::filesystem::path> path;
        std::string error;
        {
            std::lock_guard lock(dialog_.mutex);
            if (!dialog_.completed) return;
            operation = dialog_.operation;
            path = dialog_.path;
            error = dialog_.error;
            dialog_.operation = DialogOperation::None;
            dialog_.completed = false;
            dialog_.path.reset();
            dialog_.defaultLocation.clear();
            dialog_.error.clear();
        }
        if (!error.empty()) {
            if (operation == DialogOperation::SaveAs) {
                clearDeferredFileAction();
            }
            showError("File dialog failed", error);
            return;
        }
        if (!path) {
            if (operation == DialogOperation::SaveAs) {
                clearDeferredFileAction();
            }
            return;
        }
        if (operation == DialogOperation::Open) {
            if (!confirmDiscardOrSave(
                    "opening another layout",
                    DeferredFileAction::OpenLayout,
                    *path)) {
                return;
            }
            openLocalLayout(*path, false);
        } else if (operation == DialogOperation::SaveAs || operation == DialogOperation::ExportDraft) {
            if (path->extension() != ".lumenworld") {
                path->replace_extension(".lumenworld");
            }
            if (!confirmLayoutDestination(*path, operation == DialogOperation::ExportDraft)) {
                clearDeferredFileAction();
                return;
            }
            if (operation == DialogOperation::ExportDraft) {
                if (!application_.saveDraft(*path)) {
                    showError("Could not export draft", application_.lastError());
                } else {
                    notification_ = "Exported a local draft. The property has not changed.";
                }
                return;
            }
            if (!application_.saveProjectAs(*path)) {
                showError(
                    "Could not save layout", application_.lastError());
                clearDeferredFileAction();
            } else {
                notification_ = "Layout saved atomically";
                retireCheckpoint();
                recoveryDraft_.clear();
                noteLocalLayout();
                continueDeferredFileAction();
            }
        }
    }

    [[nodiscard]] bool confirmDiscardOrSave(
        const char* action,
        DeferredFileAction deferredAction = DeferredFileAction::None,
        std::optional<std::filesystem::path> deferredOpenPath =
            std::nullopt) {
        if (!application_.dirty()) return true;
        const std::string message =
            "Save changes before " + std::string(action) + "?";
        const std::array<SDL_MessageBoxButtonData, 3> buttons{{
            {SDL_MESSAGEBOX_BUTTON_ESCAPEKEY_DEFAULT, 0, "Cancel"},
            {0, 1, "Don't Save"},
            {SDL_MESSAGEBOX_BUTTON_RETURNKEY_DEFAULT, 2, "Save"},
        }};
        const SDL_MessageBoxData data{
            SDL_MESSAGEBOX_WARNING,
            window_,
            "Unsaved LumenSight layout",
            message.c_str(),
            static_cast<int>(buttons.size()),
            buttons.data(),
            nullptr,
        };
        int selected = 0;
        if (!SDL_ShowMessageBox(&data, &selected)) return false;
        if (selected == 0 || selected == -1) return false;
        if (selected == 1) return true;
        if (application_.managed()) {
            static_cast<void>(beginPublication(deferredAction == DeferredFileAction::CloseEditor));
            return false;
        }
        if (application_.projectPath().empty()) {
            deferredFileAction_ = deferredAction;
            deferredOpenPath_ = std::move(deferredOpenPath);
            requestSave(true);
            return false;
        }
        if (!application_.saveProject()) {
            showError("Could not save layout", application_.lastError());
            return false;
        }
        return true;
    }

    void clearDeferredFileAction() {
        deferredFileAction_ = DeferredFileAction::None;
        deferredOpenPath_.reset();
    }

    void continueDeferredFileAction() {
        const DeferredFileAction action =
            std::exchange(
                deferredFileAction_, DeferredFileAction::None);
        std::optional<std::filesystem::path> openPath =
            std::exchange(deferredOpenPath_, std::nullopt);
        switch (action) {
        case DeferredFileAction::None:
            break;
        case DeferredFileAction::NewLayout:
            newLocalLayout();
            break;
        case DeferredFileAction::NewEmptyLayout:
            newLocalLayout(true);
            break;
        case DeferredFileAction::OpenLayout:
        case DeferredFileAction::RecoverLayout:
            if (openPath) openLocalLayout(*openPath, action == DeferredFileAction::RecoverLayout);
            else showError("Could not open layout", "Select the layout again.");
            break;
        case DeferredFileAction::CloseEditor:
            running_ = false;
            break;
        }
    }

    void showError(const char* title, const std::string& message) {
        if (!commandLine_.interactive()) {
            std::fprintf(stderr, "%s. %s\n", title, message.c_str());
            return;
        }
        SDL_ShowSimpleMessageBox(
            SDL_MESSAGEBOX_ERROR, title, message.c_str(), window_);
    }

    void updateTitle(bool force) {
        const std::string title = showWorkspace_ ? "LumenSight | Workspace" : application_.windowTitle();
        if (force || title != lastWindowTitle_) {
            SDL_SetWindowTitle(window_, title.c_str());
            lastWindowTitle_ = title;
        }
    }

    [[nodiscard]] int idleTimeoutMs() const {
        const int pausedMs = ImGui::GetIO().WantTextInput ? 150 : 500;
        if (showWorkspace_) return workspace_ && workspace_->needsFrequentRefresh() ? 150 : pausedMs;
        if (!managedWorld_ || application_.managedAccessRejected()) return pausedMs;
        using namespace std::chrono;
        // Publication and review futures have no SDL wake. Keep their responsiveness.
        milliseconds delay{publishing_ || reviewing_.valid() ? 50 : pausedMs};
        if (application_.dirty()) delay = std::min(delay, milliseconds{250});
        const auto wallNow = duration_cast<milliseconds>(system_clock::now().time_since_epoch());
        delay = std::min(delay, milliseconds{nextRuntimeDeadline_} - wallNow);
        if (application_.localSight()) {
            delay = std::min(delay, ceil<milliseconds>(sightDeadline_ - steady_clock::now()));
        }
        return static_cast<int>(std::max(delay, milliseconds::zero()).count());
    }

    void throttleFrameRate() {
        const bool animating = !showWorkspace_ && (movingCamera_ || middleLook_
            || application_.session().status().simulationPlaying);
        // Text fields stay active until focus leaves. Actual typing wakes
        // the loop and extends activeUntilMs_, while a caret only needs to blink.
        const bool editing = ImGui::IsAnyItemActive() && !ImGui::GetIO().WantTextInput;
        if (!animating && SDL_GetTicks() >= activeUntilMs_ && !ImGui::IsAnyMouseDown() && !editing) {
            // Recompose a paused scene only for input or periodic status changes.
            // Leave the wake event queued and do not count idle time as movement.
            // A busy live stream can wake this loop faster than the display.
            if (SDL_WaitEventTimeout(nullptr, idleTimeoutMs())) waitForFrameCap();
            lastFrameTicks_ = SDL_GetTicksNS();
            return;
        }
        waitForFrameCap();
    }

    void waitForFrameCap() const {
        const std::optional<std::uint32_t> frameCap =
            lumen::resolveFrameCap(
                preferences_, displayRefreshRate_);
        if (!frameCap || *frameCap == 0) return;
        const std::uint64_t target =
            1'000'000'000ULL / *frameCap;
        const std::uint64_t elapsed = SDL_GetTicksNS() - lastFrameTicks_;
        if (elapsed + 100'000ULL < target) {
            SDL_DelayNS(target - elapsed - 100'000ULL);
        }
        while (SDL_GetTicksNS() - lastFrameTicks_ < target) {
            std::this_thread::yield();
        }
    }

    void printGraphicsInfo() const {
#if LUMEN_SDL_HAS_VULKAN
        if (gpuRenderer_) {
            std::puts(gpuRenderer_->graphicsInfo().c_str());
            return;
        }
#endif
        std::puts("Renderer: Portable SDL\nGPU: not required");
        if (const auto* driver = SDL_GetRendererName(sdlRenderer_)) {
            std::printf("SDL driver: %s\n", driver);
        }
    }

    [[nodiscard]] static bool flushManagedSmokeResult(int written) {
        // Redirected stdout can stay buffered past the runtime and SDL teardown.
        if (written >= 0 && std::fflush(stdout) == 0 && !std::ferror(stdout)) return true;
        std::fputs("Could not write the managed editor test result.\n", stderr);
        return false;
    }

    [[nodiscard]] bool runRuntimeSmokeTest() {
        showSight_ = commandLine_.sightSmokeTest;
        const auto deadline =
            std::chrono::steady_clock::now()
            + std::chrono::seconds(10);
        while (std::chrono::steady_clock::now() < deadline) {
            pollRuntimeMailbox();
            const auto runtime = application_.liveRuntime();
            bool streamOpened;
            {
                std::lock_guard lock(runtimeMailbox_.mutex);
                streamOpened = runtimeMailbox_.authenticatedStreamOpened;
            }
            if (streamOpened && runtime && runtime->cloudReachable
                && (!commandLine_.sightSmokeTest || application_.localSight())) {
                if (commandLine_.sightSmokeTest) {
                    if (!presentSmokeUi(false) || !application_.localSight()) return false;
                    // Check each expiry independently without depending on scheduler timing.
                    nextRuntimeDeadline_ = std::numeric_limits<std::int64_t>::max();
                    sightDeadline_ = std::chrono::steady_clock::now() + std::chrono::milliseconds(20);
                    if (idleTimeoutMs() > 20) {
                        std::fputs("Idle wait extends past sight expiry\n", stderr);
                        return false;
                    }
                    sightDeadline_ = std::chrono::steady_clock::now() + std::chrono::seconds(1);
                    nextRuntimeDeadline_ = 0;
                    if (idleTimeoutMs() != 0) {
                        std::fputs("Idle wait ignores an expired runtime observation\n", stderr);
                        return false;
                    }
                    const auto* evidence = application_.localSight();
                    const bool hasRay = std::any_of(evidence->zones.begin(), evidence->zones.end(),
                        [](const auto& zone) {
                            return zone.origin && zone.target && zone.state != "empty";
                        });
                    if (hasRay) {
                        const auto withSight = application_.renderFrame().lines.size();
                        application_.setLocalSight(std::nullopt);
                        if (application_.renderFrame().lines.size() >= withSight) return false;
                    }
                    std::puts(hasRay ? "Local sight geometry presented" : "Local sight summary presented");
                }
                const int written = std::printf(
                    "Managed runtime smoke test passed "
                    "(home=%s event=%llu world=%llu config=%llu)\n",
                    runtime->homeId.c_str(),
                    static_cast<unsigned long long>(
                        runtime->eventSequence),
                    static_cast<unsigned long long>(
                        runtime->worldRevision),
                    static_cast<unsigned long long>(
                        runtime->configRevision));
                return flushManagedSmokeResult(written);
            }
            SDL_PumpEvents();
            SDL_Delay(10);
        }
        std::fputs(
            "Managed runtime smoke test failed: no authenticated "
            "snapshot arrived within 10 seconds\n",
            stderr);
        return false;
    }

    [[nodiscard]] bool runManagedSaveSmokeTest() {
        if (!managedWorld_ || !application_.managedTarget()
            || application_.managedTarget()->homeId != "native-edge-world-home"
            || application_.snapshot().world->id != "verified-layout-from-local-writer") {
            std::fputs("Managed save smoke requires the isolated writer fixture.\n", stderr);
            return false;
        }
        const auto base = managedWorld_->worldRevision;
        const auto cleanSave = [&] {
            notification_.clear();
            requestSave(false);
            return !publishing_ && !application_.dirty()
                && notification_.starts_with("No changes to publish");
        };
        if (!cleanSave()) return false;
        static_cast<void>(application_.store().apply({
            "fixture edit", "test", 0, {lumen::SetLabelEdit{"writer-check", "reviewed"}},
        }));
        application_.undo();
        if (!cleanSave()) return false;
        application_.redo();
        // Exercise Save and Close, including duplicate shortcut suppression.
        if (!beginPublication(true) || beginPublication()) return false;
        const auto deadline = SDL_GetTicks() + 15'000;
        unsigned frames = 0;
        while (running_ && publishing_ && SDL_GetTicks() < deadline) {
            pumpEvents();
            if (!running_ || !publishing_) break;
            if (!beginInteractiveFrame(SDL_GetWindowFlags(window_))) continue;
            drawEditor();
            if (render()) ++frames;
            SDL_Delay(5);
        }
        if (publishing_ || managedWorld_->worldRevision != base + 1 || application_.dirty() || running_) {
            if (!publishing_ && running_ && application_.managedWorldReloadRequired()) {
                std::fputs("Publication unconfirmed. Editor open for review.\n", stderr);
            }
            return false;
        }
        if (!cleanSave()) return false;
        const int written = std::printf(
            "Managed world save smoke test passed "
            "(home=%s revision=%llu frames=%u)\n",
            application_.managedTarget()->homeId.c_str(),
            static_cast<unsigned long long>(managedWorld_->worldRevision), frames);
        return flushManagedSmokeResult(written);
    }

    // Real ImGui controls and presentation, without signing into the
    // operator's account in an unattended renderer test.
    [[nodiscard]] bool presentSmokeUi(bool workspace) {
        showWorkspace_ = workspace;
        const auto backend = effectiveBackend_;
        for (int attempt = 0; attempt < 8; ++attempt) {
            pumpEvents();
            if (!running_) break;
            if (!beginInteractiveFrame(SDL_GetWindowFlags(window_))) continue;
            drawEditor();
            const bool presented = render();
            if (!running_ || backend != effectiveBackend_) break;
            if (presented) return true;
            SDL_Delay(5);
        }
        std::fprintf(stderr, "No %s presentation on the requested renderer. %s\n",
                     workspace ? "workspace" : "editor", notification_.c_str());
        return false;
    }

    [[nodiscard]] bool checkNavigationShortcuts() {
        auto& editor = application_.session();
        const auto start = editor.camera().position;
        application_.addSampleWalk();
        const auto original = application_.snapshot();
        const auto& status = editor.status();
        if (!presentSmokeUi(false) || !viewportVisible_ || status.playbackDurationNs <= 0) return false;
        viewportFocused_ = false;
        handleShortcut(SDLK_HOME, SDL_KMOD_NONE);
        handleShortcut(SDLK_PERIOD, SDL_KMOD_NONE);
        viewportFocused_ = true;
        auto& io = ImGui::GetIO();
        io.WantTextInput = true;
        handleShortcut(SDLK_HOME, SDL_KMOD_NONE);
        handleShortcut(SDLK_PERIOD, SDL_KMOD_NONE);
        io.WantTextInput = false;
        if (editor.camera().position != start || status.playbackTimeNs != 0) return false;
        handleShortcut(SDLK_HOME, SDL_KMOD_NONE);
        if (editor.camera().position == start) return false;
        handleShortcut(SDLK_LEFT, SDL_KMOD_ALT);
        if (editor.camera().position != start) return false;
        editor.playSimulation();
        handleShortcut(SDLK_PERIOD, SDL_KMOD_NONE);
        if (status.simulationPlaying || status.playbackTimeNs != 2'000'000'000LL) return false;
        handleShortcut(SDLK_PERIOD, SDL_KMOD_NONE);
        if (status.playbackTimeNs != 7'000'000'000LL) return false;
        editor.seekSimulation(7'000'000'001LL);
        handleShortcut(SDLK_COMMA, SDL_KMOD_NONE);
        if (status.playbackTimeNs != 7'000'000'000LL) return false;
        editor.seekSimulation(status.playbackDurationNs);
        handleShortcut(SDLK_PERIOD, SDL_KMOD_NONE);
        if (status.playbackTimeNs != status.playbackDurationNs) return false;
        editor.resetSimulation();
        handleShortcut(SDLK_COMMA, SDL_KMOD_NONE);
        if (status.playbackTimeNs != 0 || application_.snapshot().world != original.world) return false;
        application_.undo();
        handleShortcut(SDLK_PERIOD, SDL_KMOD_NONE);
        return !application_.dirty() && status.playbackTimeNs == 0 && !adjacentKeyframe(true);
    }

    [[nodiscard]] bool checkKeyframeDraft() {
        application_.addSampleWalk();
        auto& editor = application_.session();
        chooseTool(static_cast<std::size_t>(lumen::EditorTool::Path));
        selectedPathKeyframeIndex_ = 1;
        if (!presentSmokeUi(false) || !pathEditDraft_) return false;
        const auto original = *pathEditDraft_;
        const auto edit = [&] {
            pathEditDraft_->fields.worldPosition[0] += 0.25;
            pathEditDraft_->fields.atMs += 100;
            pathEditDraft_->fields.gazeDirection[1] += 0.5;
        };
        const auto shows = [&](const PathEditDraft& expected) {
            return presentSmokeUi(false) && pathEditDraft_ && pathEditDraft_->fields == expected.fields;
        };
        // Validation must keep the complete draft and avoid partial edits.
        edit();
        const auto corrected = *pathEditDraft_;
        pathEditDraft_->fields.gazeDirection = {};
        try {
            applyPathKey();
            return false;
        } catch (const std::invalid_argument&) {}
        if (!pathEditDraft_ || application_.snapshot().world != original.world
            || pathEditDraft_->fields.worldPosition != corrected.fields.worldPosition
            || pathEditDraft_->fields.atMs != corrected.fields.atMs) return false;
        pathEditDraft_->fields = corrected.fields;
        pathEditDraft_->fields.atMs = std::numeric_limits<std::int64_t>::max();
        try {
            applyPathKey();
            return false;
        } catch (const std::out_of_range&) {}
        if (!pathEditDraft_ || application_.snapshot().world != original.world) return false;
        pathEditDraft_->fields = corrected.fields;
        pathEditDraft_->fields.atMs = 0;
        try {
            applyPathKey();
            return false;
        } catch (const std::invalid_argument&) {}
        if (!pathEditDraft_ || application_.snapshot().world != original.world) return false;
        pathEditDraft_->fields = corrected.fields;
        seekKeyframe(7'000'000'000LL);
        if (selectedPathKeyframeIndex_ != 1 || !shows(corrected)) return false;
        showInspector_ = false;
        selectPathKey(original.entityId, 2);
        if (!showInspector_ || !revealPathKey_ || selectedPathKeyframeIndex_ != 1
            || !shows(corrected) || revealPathKey_) return false;
        applyPathKey();
        const auto applied = application_.snapshot();
        const auto& appliedKey = applied.world->entities.at(original.entityId).personPath->keyframes[1];
        const auto& oldKey = original.world->entities.at(original.entityId).personPath->keyframes[1];
        if (appliedKey.atNs != oldKey.atNs + 100'000'000 || editor.status().playbackTimeNs != appliedKey.atNs
            || appliedKey.positionOffset.x != oldKey.positionOffset.x + 0.25 || appliedKey.gazeDirection.y <= 0
            || pathEditDraft_) return false;
        navigateHistory(false);
        if (application_.snapshot().world != original.world || !shows(original)) return false;
        selectPathKey(original.entityId, 0);
        if (!presentSmokeUi(false) || !pathEditDraft_ || pathEditDraft_->keyframeIndex != 0
            || editor.status().playbackTimeNs != 0 || application_.snapshot().world != original.world) return false;
        seekKeyframe(oldKey.atNs);
        if (!shows(original) || editor.status().playbackTimeNs != oldKey.atNs) return false;
        seekKeyframe(oldKey.atNs + 1);
        if (!shows(original)) return false;
        edit();
        const auto pending = *pathEditDraft_;
        isolateSelection();
        if (!shows(pending) || !lumen::editorObjectHidden(*application_.snapshot().world, "floor")) return false;
        application_.showAllHidden();
        if (!shows(pending) || application_.snapshot().world->entities != original.world->entities) return false;
#if defined(__APPLE__)
        constexpr auto primary = SDL_KMOD_GUI;
#else
        constexpr auto primary = SDL_KMOD_CTRL;
#endif
        handleShortcut(SDLK_Z, primary);
        if (!shows(original)) return false;
        edit();
        handleShortcut(SDLK_Y, primary);
        if (!shows(original)) return false;
        edit();
        auto person = application_.snapshot().world->entities.at(original.entityId);
        person.personPath->keyframes[1].atNs += 250'000'001;
        editor.setPersonPath(person.id, *person.personPath);
        auto changed = original;
        changed.fields.atMs += 250;
        if (!shows(changed)) return false;
        pathEditDraft_->fields.gazeDirection[1] += 0.5;
        if (pathEditDraft_->editedPath().keyframes[1].atNs != person.personPath->keyframes[1].atNs) return false;
        edit();
        person.closedBounds.min.y += 1;
        person.closedBounds.max.y += 1;
        editor.placeComponent(person);
        changed.fields.worldPosition[1] += 1;
        if (!shows(changed)) return false;
        edit();
        newLocalLayout();
        return !pathEditDraft_ && !application_.dirty();
    }

    [[nodiscard]] bool checkObjectCommands() {
        const auto initial = application_.snapshot();
        auto& editor = application_.session();
        editor.setSelectionMode(lumen::EditorSelectionMode::Object);
        editor.setSelection("front-door");
#if defined(__APPLE__)
        constexpr auto primary = SDL_KMOD_GUI;
#else
        constexpr auto primary = SDL_KMOD_CTRL;
#endif
        viewportFocused_ = false;
        handleShortcut(SDLK_H, SDL_KMOD_SHIFT);
        handleShortcut(SDLK_J, primary);
        viewportFocused_ = true;
        ImGui::GetIO().WantTextInput = true;
        handleShortcut(SDLK_H, SDL_KMOD_SHIFT);
        handleShortcut(SDLK_J, primary);
        ImGui::GetIO().WantTextInput = false;
        if (duplicate_ || application_.snapshot().world != initial.world) return false;
        viewportFocused_ = false;
        openExplorerMatch({ExplorerKind::Object, "front-door", "front-door"});
        if (!presentSmokeUi(false) || !viewportFocused_) return false;
        handleShortcut(SDLK_H, SDL_KMOD_SHIFT);
        const auto isolated = application_.snapshot();
        findObjects(isolated, "hidden person");
        if (!lumen::editorObjectHidden(*isolated.world, "floor")
            || lumen::editorObjectHidden(*isolated.world, "front-door")
            || !outlinerCache_.hasHiddenPerson || !outlinerCache_.editablePeople.empty()
            || outlinerCache_.matches.size() != 1 || outlinerCache_.matches[0].id != "detected-person") return false;
        application_.undo();
        handleShortcut(SDLK_J, primary);
        if (!duplicate_ || !presentSmokeUi(false) || !duplicate_) return false;
        duplicate_->copies = 3;
        const auto frame = application_.renderFrame().version;
        if (!presentSmokeUi(false) || !duplicate_ || application_.renderFrame().version != frame) return false;
        handleShortcut(SDLK_ESCAPE, SDL_KMOD_NONE);
        if (!presentSmokeUi(false) || duplicate_) return false;
        beginDuplicate();
        if (!presentSmokeUi(false) || !duplicate_) return false;
        editor.setSelection("back-wall");
        return presentSmokeUi(false) && !duplicate_ && editor.status().selection == "back-wall"
            && application_.snapshot().world == initial.world && !application_.dirty();
    }

    [[nodiscard]] bool checkSnapHistory() {
        auto& editor = application_.session();
        const auto original = application_.snapshot();
        editor.setObjectHidden("detected-person", true);
        application_.undo();
        editor.selectEntityElement("detected-person", lumen::EditorSelectionMode::Vertex, 0);
        beginSnap();
        if (snapStage_ != SnapStage::PickFrom || !editor.status().snapSelectionStored) return false;
        application_.redo();
        if (!presentSmokeUi(false) || snapStage_ != SnapStage::Inactive
            || editor.status().snapSelectionStored || editor.status().selection) return false;
        application_.undo();
        return application_.snapshot().world == original.world && !application_.dirty();
    }

    [[nodiscard]] bool runSmokeTest() {
        beginUiFrame();
        const bool searchPassed = lumen::DesktopWorkspace::checkSearch();
        ImGui::EndFrame();
        if (!searchPassed) {
            std::fputs("Workspace search failed to follow the current property and readings\n", stderr);
            return false;
        }
        if (!lumen::DesktopWorkspace::checkFormRecovery()) {
            std::fputs("Workspace retry lost input or retained another session's fields\n", stderr);
            return false;
        }
        if (!PortableViewportRenderer::checkTriangleCoverage()) {
            std::fputs("Portable triangles have overlapping or missing shared-edge pixels\n", stderr);
            return false;
        }
        if (sdlRenderer_ && !PortableViewportRenderer::checkProjection(sdlRenderer_)) {
            std::fputs("Portable triangle and line projections did not follow scale and FOV\n", stderr);
            return false;
        }
        if (sdlRenderer_ && std::string_view(SDL_GetRendererName(sdlRenderer_)) == "software"
            && !checkPortableComposition()) {
            std::fputs("Portable viewport failed to present the whole image\n", stderr);
            return false;
        }
        for (const std::string value : {"1e30", "-1", "0.5"}) {
            bool rejected = false;
            try {
                static_cast<void>(decodeRuntimeSnapshot(
                    "{\"home_id\":\"test\",\"event_sequence\":" + value + "}", "test"));
            } catch (const std::runtime_error&) {
                rejected = true;
            }
            if (!rejected) {
                std::fputs("Runtime decoder accepted an invalid counter\n", stderr);
                return false;
            }
        }
        if (decodeRuntimeSnapshot(
                "{\"home_id\":\"test\",\"event_sequence\":9007199254740991}", "test")
                ->eventSequence != 9'007'199'254'740'991ULL) {
            return false;
        }
        const auto local = decodeRuntimeSnapshot(R"({
            "home":{"id":"home","lifecycle":"shadow","config_revision":4},
            "active_lease":true,
            "tracks":[{"id":"untrusted","position":{"x":4,"y":5,"z":6}}],
            "cameras":[{"id":"iris","cloud_fallback_allowed":true,"cloud_fallback_active":false,
                "reprojection_error_pixels":0.2,"eye_calibrated":true,"last_frame_at":1710000000123,
                "observed_at":1710000001002}],
            "occupancy":[{"section_id":"hall","count":2,"uncertain_count":1,
                "coverage":"partial","coverage_uncertain":false,"inferred_occupancy_enabled":true},
                {"section_id":"room","count":0,"coverage_uncertain":true,"confidence":"uncertain"},
                {"section_id":"entry","count":3,"confidence":"uncertain"}],
            "lights":[{"id":"wall","entity_id":"light.hall","observed_at":1710000000123}]
        })", "home");
        if (!local->tracks.empty() || local->appliedLifecycle != "shadow" || local->appliedConfigRevision != 4
            || local->cameras.size() != 1 || local->cameras.front().cloudInferenceEnabled != true
            || local->cameras.front().cloudInferenceActive != false
            || local->cameras.front().eyeCalibrated != true
            || local->cameras.front().healthObservedAtUnixMs != 1'710'000'001'002
            || local->cameras.front().reprojectionErrorPixels != 0.2
            || local->cameras.front().lastFrameAt != "2024-03-09T16:00:00.123Z"
            || local->lights.size() != 1 || local->lights.front().entityId != "light.hall"
            || local->lights.front().observedAt != local->cameras.front().lastFrameAt
            || local->sections.size() != 3 || local->sections.front().uncertainCount != 1
            || local->sections.front().coverage != lumen::SectionCoverage::Partial
            || local->sections[1].coverageUncertain != true || local->sections[1].uncertainCount
            || local->sections.back().uncertainCount || local->sections.back().coverage) {
            std::fputs("Local controller observations were not preserved\n", stderr);
            return false;
        }
        const auto hosted = decodeRuntimeSnapshot(R"({
            "home_id":"home","edge":{"state":"online","lease_expires_at":"2024-03-09T16:01:00Z"},
            "lights":[{"id":"desk","entityId":"light.desk","homeId":"home"}],
            "cameras":[{"id":"iris","cloud_inference_enabled":true,"cloud_inference_active":false,
                "last_health_at":"2024-03-09T16:00:01.002Z","last_frame_at":"2024-03-09T16:00:00.123Z"},
                {"id":"offline","last_health_at":"2024-02-31T16:00:00Z"}]
        })", "home");
        if (hosted->leaseExpiresAtUnixMs != 1'710'000'060'000 || hosted->cameras.size() != 2
            || hosted->lights.size() != 1 || hosted->lights.front().entityId != "light.desk"
            || hosted->cameras.front().healthObservedAtUnixMs != local->cameras.front().healthObservedAtUnixMs
            || hosted->cameras.front().lastFrameAt != local->cameras.front().lastFrameAt
            || hosted->cameras.front().cloudInferenceActive != local->cameras.front().cloudInferenceActive
            || hosted->cameras.back().healthObservedAtUnixMs || hosted->cameras.back().cloudInferenceActive) return false;
        const auto requestedAt = std::chrono::steady_clock::now();
        const auto sight = decodeLocalSight(R"({
            "home_id":"home","world_revision":0,"age_ms":4999,
            "zones":[{"zone_id":"desk","state":"blocked","calibrated":true,"policy":"reachable",
                "origin":[2,1.6,0],"target":[0,1,0],"blocker_id":"screen","reflection":[1,1.4,1]}]
        })", "home", requestedAt);
        if (!sight || sight->expires != requestedAt + std::chrono::milliseconds(1)
            || sight->frame.worldRevision != 0 || sight->frame.zones.size() != 1
            || !sight->frame.zones.front().origin || !sight->frame.zones.front().target
            || !sight->frame.zones.front().reflection || sight->frame.zones.front().blockerId != "screen"
            || !sight->frame.zones.front().calibrated) return false;
        for (const auto* body : {
                R"({"home_id":"other","world_revision":0,"age_ms":0,"zones":[]})",
                R"({"home_id":"home","world_revision":0,"age_ms":5000,"zones":[]})",
                R"({"home_id":"home","world_revision":0,"age_ms":null,"zones":[]})",
                R"({"home_id":"home","world_revision":0,"age_ms":-1,"zones":[]})",
                R"({"home_id":"home","age_ms":0,"zones":[]})",
                R"({"home_id":"home","world_revision":0,"age_ms":0,"zones":[{"zone_id":"desk","state":"unknown","calibrated":true}]})",
                R"({"home_id":"home","world_revision":0,"age_ms":0,"zones":[{"zone_id":"desk","state":"clear","calibrated":true,"origin":[1,2]}]})"}) {
            try {
                if (!decodeLocalSight(body, "home", requestedAt)) continue;
            } catch (const std::runtime_error&) {
                continue;
            }
            std::fputs("Local sight decoder accepted stale or invalid evidence\n", stderr);
            return false;
        }
        const std::string digest(64, 'a');
        const auto headers = "ETag: \"" + digest + "\"\r\n";
        if (responseWorldVersion(headers, 12).revision != 12
            || responseWorldVersion(headers + "x-lumen-world-revision: 0\r\n").revision != 0) return false;
        for (const auto* field : {"", "x-lumen-world-revision: -1", "x-lumen-world-revision: 1.0",
                "x-lumen-world-revision: 2\r\nx-lumen-world-revision: 2"}) {
            try {
                static_cast<void>(responseWorldVersion(headers + field));
            } catch (const std::runtime_error&) {
                continue;
            }
            std::fputs("Managed world accepted an ambiguous or absent revision\n", stderr);
            return false;
        }
        auto scan = std::make_shared<lumen::SpatialWorld>();
        const auto needsWalls = [&] {
            refreshOutlinerCache({0, scan});
            return outlinerCache_.needsScanReview();
        };
        if (needsWalls()) return false;
        scan = std::make_shared<lumen::SpatialWorld>(*scan);
        lumen::VoxelCell cell;
        cell.occupancy = 1.0F;
        scan->voxels.emplace(lumen::addressFor({1, 1, 1}).key, cell);
        if (!needsWalls()) {
            std::fputs("A scanned grid needs a cue for reviewed obstructions.\n", stderr);
            return false;
        }
        scan = std::make_shared<lumen::SpatialWorld>(*scan);
        scan->entities["window"].kind = lumen::EntityKind::Window;
        scan->entities["inactive-wall"].active = false;
        if (!needsWalls()) return false;
        scan = std::make_shared<lumen::SpatialWorld>(*scan);
        auto& wall = scan->surfaces["wall"];
        wall.vertices = {{1, 0, 0}, {1, 0, 1}, {1, 2, 1}};
        wall.normal = {1, 0, 0};
        if (needsWalls()) return false;
        scan = std::make_shared<lumen::SpatialWorld>(*scan);
        scan->surfaces.clear();
        if (!needsWalls()) return false;
        scan = std::make_shared<lumen::SpatialWorld>(*scan);
        scan->entities["wall"].editorType = "wall";
        if (needsWalls()) return false;

        // Revisions repeat across undo branches and project loads. Exercise
        // the real shell cache with two different snapshots at revision zero.
        auto first = std::make_shared<lumen::SpatialWorld>();
        first->entities["first"] = lumen::SpatialEntity{};
        auto second = std::make_shared<lumen::SpatialWorld>();
        second->entities["second"] = lumen::SpatialEntity{};
        const auto singleMatch = [&](ExplorerKind kind, std::string_view id) {
            return outlinerCache_.matches.size() == 1 && outlinerCache_.matches.front().kind == kind
                && outlinerCache_.matches.front().id == id;
        };
        findObjects({0, first}, "FIRST");
        if (!singleMatch(ExplorerKind::Object, "first")) return false;
        findObjects({0, second}, "FIRST");
        if (!outlinerCache_.matches.empty()) return false;
        findObjects({0, second}, "fUrNiTuRe");
        if (!singleMatch(ExplorerKind::Object, "second")) return false;
        if (outlinerCache_.objectIds != std::vector<std::string>{"second"}) {
            std::fputs("Outliner cache retained a different world at the same revision\n", stderr);
            return false;
        }
        auto searchable = std::make_shared<lumen::SpatialWorld>();
        searchable->entities["desk"].editorType = "Oak bench";
        searchable->labels["editor.hidden.desk"] = "true";
        searchable->labels["editor.collection_of.desk"] = "Reading nook";
        searchable->surfaces["pane"].semantic = lumen::SemanticClass::Window;
        searchable->surfaces["pane"].locked = true;
        searchable->entities["shared"].editorType = "Sofa";
        searchable->surfaces["shared"].locked = true;
        searchable->sections["desk"].name = "Landing";
        searchable->cameraDefinitions["iris"].sourceBindingId = "lens-1";
        searchable->cameraDefinitions["iris"].coveredSectionIds = {"room-east"};
        searchable->portals["doorway"] = {};
        searchable->lightZones["upper"].fixtureIds = {"lamp"};
        searchable->lightFixtures["lamp"].displayName = "Desk light";
        searchable->lightFixtures["lamp"].zoneIds = {"upper"};
        searchable->propertyBoundary.emplace();
        const auto checkSearch = [&](const char* text, ExplorerKind kind, const char* id) {
            findObjects({0, searchable}, text);
            return singleMatch(kind, id);
        };
        if (!checkSearch("BENCH", ExplorerKind::Object, "desk")
            || !outlinerCache_.matches.front().label.starts_with("[hidden]")
            || !checkSearch("nook", ExplorerKind::Object, "desk")
            || !checkSearch("  hidden nook  BENCH ", ExplorerKind::Object, "desk")
            || !checkSearch("locked pane", ExplorerKind::Object, "pane")
            || !checkSearch("locked surface shared", ExplorerKind::Object, "shared")
            || !outlinerCache_.matches.front().label.starts_with("[shared ID]")
            || !checkSearch("sofa", ExplorerKind::Object, "shared")
            || !outlinerCache_.matches.front().label.starts_with("[shared ID]")
            || !checkSearch("Window", ExplorerKind::Object, "pane")
            || !checkSearch("Landing", ExplorerKind::Section, "desk")
            || !checkSearch("lens-1", ExplorerKind::Camera, "iris")
            || !checkSearch("lens camera east", ExplorerKind::Camera, "iris")
            || !checkSearch("Portal", ExplorerKind::Portal, "doorway")
            || !checkSearch("Light zone", ExplorerKind::Zone, "upper")
            || !checkSearch("desk LIGHT", ExplorerKind::Fixture, "lamp")
            || !checkSearch("fixture upper", ExplorerKind::Fixture, "lamp")
            || !checkSearch("lamp zone", ExplorerKind::Zone, "upper")
            || !checkSearch("Boundary", ExplorerKind::Boundary, "Property Boundary")) return false;
        findObjects({0, searchable}, "hidden pane");
        if (!outlinerCache_.matches.empty()) return false;
        findObjects({0, searchable}, "");
        if (!outlinerCache_.matches.empty()) return false;
        auto many = std::make_shared<lumen::SpatialWorld>();
        for (int i = 0; i < 120; ++i) many->lightFixtures[std::to_string(i)] = {};
        for (int i = 0; i < 120; ++i) many->entities["lamp-stand-" + std::to_string(i)] = {};
        many->lightFixtures["lamp"].displayName = "Desk lamp";
        many->lightFixtures["lamp-2"].displayName = "Lamp";
        findObjects({0, many}, "fixture");
        if (outlinerCache_.matches.size() != kExplorerResultLimit + 1) return false;
        findObjects({0, many}, "LAMP");
        if (outlinerCache_.matches.size() != kExplorerResultLimit + 1
            || outlinerCache_.matches[0].kind != ExplorerKind::Fixture
            || outlinerCache_.matches[0].id != "lamp" || outlinerCache_.matches[1].id != "lamp-2") return false;
        outlinerCache_ = {};
        if (!application_.managed()) {
            recoveryRoot_ = createRendererSmokeDirectory();
            static_cast<void>(application_.store().apply({
                "draft", "test", 0, {lumen::SetLabelEdit{"draft-test", "preserved"}},
            }));
            checkDraft(0);
            checkDraft(3000);
            if (!checkpoint_.valid()) return false;
            const auto saved = checkpointDirectory_;
            checkpoint_.get();
            const auto draft = saved / "draft.lumenworld";
            static_cast<void>(application_.store().apply({
                "update", "test", 0, {lumen::SetLabelEdit{"second-edit", "updated"}},
            }));
            checkDraft(3300);
            checkDraft(6300);
            if (!checkpoint_.valid()) return false;
            checkpoint_.get();
            auto outside = recoveryRoot_;
            outside += ".lumenworld";
            otherRecoveryRoot_ = createRendererSmokeDirectory();
            if (!inPrivateStorage(draft) || !inPrivateStorage(saved / "new.lumenworld")
                || !inPrivateStorage(otherRecoveryRoot_ / "draft.lumenworld")
                || inPrivateStorage(outside) || !confirmLayoutDestination(outside, false)) {
                std::fputs("Recovery destinations are not isolated from local saves\n", stderr);
                return false;
            }
            for (bool nightly : {false, true}) {
                const auto cache = managedWorldCacheRoot(nightly);
                if (!cache.empty() && !inPrivateStorage(
                        cache / "home" / ".transfer-test" / "draft.lumenworld")) {
                    std::fputs("Managed working copies must stay private to the owning editor\n", stderr);
                    return false;
                }
            }
            std::filesystem::remove(otherRecoveryRoot_);
            otherRecoveryRoot_.clear();
            checkpointDirectory_.clear(); // A new editor discovers a previous session's draft.
            refreshRecoveryList();
            if (recoveryCopies_.size() != 1) return false;
            lumen::EditorApplication copy;
            if (!copy.recoverDraft(recoveryCopies_.front().second) || !copy.dirty()
                || !copy.projectPath().empty() || copy.snapshot().world->labels.at("draft-test") != "preserved"
                || copy.snapshot().world->labels.at("second-edit") != "updated") return false;
            // A draft opened via the ordinary picker is still an unsaved copy.
            if (!loadLocalLayout(draft, false) || !application_.dirty()
                || !application_.projectPath().empty() || !std::filesystem::exists(draft)) return false;
            newLocalLayout();
            if (application_.dirty() || !std::filesystem::exists(draft)) return false;
            static_cast<void>(application_.store().apply({
                "undo", "test", 0, {lumen::SetLabelEdit{"undo-test", "not kept"}},
            }));
            checkpointDirectory_ = saved;
#if defined(__APPLE__)
            constexpr SDL_Keymod primary = SDL_KMOD_GUI;
#else
            constexpr SDL_Keymod primary = SDL_KMOD_CTRL;
#endif
            constexpr auto shifted = static_cast<SDL_Keymod>(primary | SDL_KMOD_SHIFT);
            handleShortcut(SDLK_Z, primary);
            if (application_.dirty()) return false;
            handleShortcut(SDLK_Z, shifted);
            if (!application_.dirty()) return false;
            handleShortcut(SDLK_Z, primary);
            handleShortcut(SDLK_Y, primary);
            if (!application_.dirty()) return false;
            handleShortcut(SDLK_Z, primary);
            checkDraft(6600);
            if (application_.dirty() || std::filesystem::exists(saved)) return false;
            const auto destination = recoveryRoot_ / "shortcuts.lumenworld";
            if (!application_.saveProjectAs(destination)) return false;
            application_.attachManagedHome({"home", "https://example.test"}, 0);
            if (application_.ingestRuntimeSnapshot(local) != lumen::EditorRuntimeIngestResult::Applied) return false;
            application_.setLocalWriterReachable(true);
            notification_.clear();
            handleShortcut(SDLK_S, primary);
            if (publishing_ || application_.dirty() || !notification_.starts_with("No changes to publish")) {
                std::fputs("Clean property shortcut did not acknowledge a no-op save.\n", stderr);
                return false;
            }
            application_.detachManagedHome();
            static_cast<void>(application_.store().apply({
                "save-as", "test", 0, {lumen::SetLabelEdit{"shortcut", "saved"}},
            }));
            // A pending dialog suppresses the native chooser. An accidental
            // plain Save would still overwrite this existing layout.
            dialog_.operation = DialogOperation::SaveAs;
            handleShortcut(SDLK_S, shifted);
            dialog_.operation = DialogOperation::None;
            if (!application_.dirty()
                || lumen::WorldProjectStore::load(destination).labels.contains("shortcut")) return false;
            if (sdlRenderer_) {
                const auto edited = application_.snapshot();
                const auto savedPath = std::exchange(preferencesPath_, recoveryRoot_ / "graphics.ini");
                auto changed = preferences_;
                changed.uiScalePercent = changed.uiScalePercent == 150 ? 100 : 150;
                changed.showFps = true;
                changed.fpsCorner = lumen::FpsCorner::BottomLeft;
                applyGraphicsPreferencesAtFrameBoundary(changed);
                if (!graphicsRestartRequired_) return false;
                changed.frameCap = lumen::GraphicsFrameCap::Fps60;
                applyGraphicsPreferencesAtFrameBoundary(changed);
                if (!graphicsRestartRequired_) return false;
                pendingGraphicsPreferences_ = lumen::defaultGraphicsPreferences();
                applyPendingGraphicsPreferences();
                if (preferences_ != lumen::defaultGraphicsPreferences()
                    || stagedPreferences_ != preferences_
                    || lumen::loadGraphicsPreferences(preferencesPath_).preferences != preferences_
                    || !application_.dirty() || application_.snapshot().world != edited.world) return false;
                std::filesystem::remove(preferencesPath_);
                preferencesPath_ = savedPath;
            }
            handleShortcut(SDLK_S, primary);
            if (application_.dirty()
                || lumen::WorldProjectStore::load(destination).labels.at("shortcut") != "saved") return false;
            newLocalLayout();
            std::filesystem::remove_all(destination);
            std::filesystem::remove(recoveryRoot_);
            recoveryRoot_.clear();
            std::puts("Editor search, recovery and undo cleanup passed");
        }
        if (!presentSmokeUi(true)) return false;
        SDL_SetWindowSize(window_, kInitialWidth - 80, kInitialHeight - 50);
        SDL_SyncWindow(window_);
        if (!presentSmokeUi(true) || !presentSmokeUi(false)) return false;
        if (!application_.managed()) {
            const auto camera = application_.session().camera();
            lumen::SurfacePrimitive surface;
            surface.id = "search-panel";
            surface.vertices = {{-18, 0, 0}, {22, 0, 0}, {22, 2, 0}, {-18, 2, 0}};
            surface.normal = {0, 0, 1};
            lumen::Zone zone;
            zone.id = "search-zone";
            zone.bounds = {{0, 0, 0}, {1, 1, 1}};
            const auto edited = application_.store().apply({"find", "test", 0, {
                lumen::SetSurfaceEdit{surface.id, surface}, lumen::SetLightZoneEdit{zone.id, zone}}});
            findObjects(edited, surface.id);
            if (!singleMatch(ExplorerKind::Object, surface.id)) return false;
            openExplorerMatch(outlinerCache_.matches.front());
            const auto focused = application_.session().camera();
            const auto center = lumen::Vec3{2, 1, 0} - focused.position;
            if (lumen::dot(lumen::normalized(center), lumen::cameraBasis(camera).forward) < 0.999999
                || lumen::clipPolygonToCameraFrustum(focused,
                    static_cast<double>(application_.viewportWidth()) / application_.viewportHeight(),
                    surface.vertices) != surface.vertices) {
                std::fputs("Object search did not center and frame the full surface\n", stderr);
                return false;
            }
            findObjects(edited, zone.id);
            if (!singleMatch(ExplorerKind::Zone, zone.id)) return false;
            showInspector_ = false;
            openExplorerMatch(outlinerCache_.matches.front());
            if (!showInspector_ || !revealInInspector_ || !presentSmokeUi(false) || revealInInspector_
                || application_.session().status().selection || application_.snapshot().world != edited.world) return false;
            application_.session().setCamera(camera);
            application_.undo();
            if (application_.dirty()) return false;
            if (!checkNavigationShortcuts()) {
                std::fputs("Viewport framing or keyframe shortcuts changed focus, playback or history\n", stderr);
                return false;
            }
            if (!checkSnapHistory()) {
                std::fputs("Redoing Hide failed to retire the snap prompt and hidden selection\n", stderr);
                return false;
            }
            if (!checkObjectCommands()) {
                std::fputs("Isolate or Duplicate did not preserve selection, preview or history\n", stderr);
                return false;
            }
            if (!checkKeyframeDraft()) {
                std::fputs("Visibility discarded a keyframe draft or a stale edit survived a path change\n", stderr);
                return false;
            }
        }
        visitedLocalLayout_ = true;
        // Exercise both background paths even on compositors that ignore a
        // minimize request. Waiting must leave the wake event for pumpEvents.
        const auto cap = std::exchange(preferences_.frameCap, lumen::GraphicsFrameCap::Unlimited);
        SDL_Event wake{};
        wake.type = SDL_EVENT_USER;
        // A focused search with no typing should sleep until the next caret
        // update or input event, just like other paused editor interactions.
        showOutliner_ = focusFind_ = true;
        if (!presentSmokeUi(false) || !presentSmokeUi(false) || !presentSmokeUi(false)
            || !ImGui::GetIO().WantTextInput || !ImGui::IsAnyItemActive()) {
            std::fputs("Could not focus Object Explorer search for the idle check\n", stderr);
            return false;
        }
        activeUntilMs_ = 0;
        lastFrameTicks_ = std::numeric_limits<std::uint64_t>::max();
        if (!SDL_PushEvent(&wake)) return false;
        throttleFrameRate();
        if (!SDL_HasEvent(SDL_EVENT_USER) || lastFrameTicks_ == std::numeric_limits<std::uint64_t>::max()
            || idleTimeoutMs() > 150) {
            std::fputs("A quiet search field skipped idle pacing or lost its input wake\n", stderr);
            return false;
        }
        pumpEvents();
        if (!SDL_PushEvent(&wake) || beginInteractiveFrame(SDL_WINDOW_MINIMIZED)
            || !SDL_HasEvent(SDL_EVENT_USER)) {
            std::fputs("Minimized editor attempted to draw or lost its wake event\n", stderr);
            return false;
        }
        pumpEvents();
        showWorkspace_ = true;
        lastFrameTicks_ = std::numeric_limits<std::uint64_t>::max();
        if (beginInteractiveFrame(SDL_WINDOW_HIDDEN)
            || lastFrameTicks_ == std::numeric_limits<std::uint64_t>::max()) {
            std::fputs("Hidden workspace attempted to draw or lost its frame clock\n", stderr);
            return false;
        }
        activeUntilMs_ = 0;
        lastFrameTicks_ = std::numeric_limits<std::uint64_t>::max();
        if (!SDL_PushEvent(&wake)) return false;
        throttleFrameRate();
        if (!SDL_HasEvent(SDL_EVENT_USER)
            || lastFrameTicks_ == std::numeric_limits<std::uint64_t>::max()) {
            std::fputs("Paused workspace missed idle pacing or consumed its wake event\n", stderr);
            return false;
        }
        pumpEvents();
        // A burst of background updates needs one wake, even without user input.
        RuntimeMailbox probe;
        std::jthread notifier([&probe] {
            publishRuntimeError(probe, "disconnected");
            publishRuntimeError(probe, "reconnecting");
        });
        notifier.join();
        // With headroom to draw faster, queued wakes must still obey a user cap.
        preferences_.frameCap = lumen::GraphicsFrameCap::Fps30;
        activeUntilMs_ = 0;
        const auto frameStart = SDL_GetTicksNS();
        lastFrameTicks_ = frameStart;
        throttleFrameRate();
        if (SDL_GetTicksNS() - frameStart < 1'000'000'000ULL / 30) {
            std::fputs("A runtime wake bypassed the frame limit\n", stderr);
            return false;
        }
        int notices{};
        SDL_Event notice{};
        while (SDL_PeepEvents(&notice, 1, SDL_GETEVENT, SDL_EVENT_USER, SDL_EVENT_USER) == 1) {
            if (notice.user.data1 == &probe) ++notices;
        }
        if (notices != 1 || probe.error != "reconnecting") {
            std::fputs("Managed updates lost or duplicated their idle wake event\n", stderr);
            return false;
        }
        preferences_.frameCap = cap;
        // Wayland only lets the compositor restore minimized windows.
        // Exercise the equivalent hide/show transition there.
        const char* driver = SDL_GetCurrentVideoDriver();
        if (driver && std::string_view(driver) == "wayland") {
            SDL_HideWindow(window_);
            SDL_ShowWindow(window_);
            SDL_SyncWindow(window_);
        } else if (SDL_MinimizeWindow(window_)) {
            SDL_SyncWindow(window_);
            SDL_RestoreWindow(window_);
            SDL_SyncWindow(window_);
        }
        if (!presentSmokeUi(true)) return false;
        std::puts("Workspace presented before resize and after editing");
        showWorkspace_ = false;
#if LUMEN_SDL_HAS_VULKAN
        if (gpuRenderer_) {
            // DockBuilder assigns the default windows on the first UI frame.
            // ImGui applies their sizes on the next frame, before GPU submission.
            beginUiFrame();
            drawEditor();
            ImGui::EndFrame();
            pumpEvents();
            beginUiFrame();
            drawEditor();
            ImGui::Render();
            if (!viewportVisible_
                || !(viewportRect_.width > 1.0F && viewportRect_.height > 1.0F)) {
                std::fputs(
                    "Vulkan smoke test failed: the 3D viewport has no usable area\n",
                    stderr);
                return false;
            }
            if (!viewportHasUncoveredUiSample(
                    *ImGui::GetDrawData(), viewportRect_)) {
                std::fputs(
                    "Vulkan smoke test failed: an opaque UI layer covers "
                    "the 3D viewport\n",
                    stderr);
                return false;
            }
            if (!application_.managed()) {
                const auto original = application_.session().camera();
                const auto& before = gpuFrame();
                const auto batch = before.batchVersion;
                const auto scene = application_.renderFrame().vertexBatchVersion;
                const auto lines = before.lines;
                const auto triangles = before.triangles.data();
                const auto instances = before.voxelInstances;
                const auto tangent = before.horizontalTangent;
                auto zoom = original;
                zoom.nearM = 0.125;
                zoom.farM = 250.0;
                zoom.horizontalFovDegrees = tangent < 1.0F ? 110.0 : 60.0;
                application_.session().setCamera(zoom);
                const auto& projected = gpuFrame();
                // Only the clipped lines depend on zoom. Keep the scene, sorted
                // triangle buffers and voxel instances while refreshing those lines.
                if (projected.batchVersion == batch || projected.horizontalTangent == tangent
                    || projected.nearM != 0.125F || projected.farM != 250.0F
                    || projected.lines == lines || projected.triangles.data() != triangles
                    || projected.voxelInstances != instances
                    || application_.renderFrame().vertexBatchVersion != scene) {
                    std::fputs("Vulkan zoom failed to reclip lines while retaining scene geometry\n", stderr);
                    return false;
                }
                application_.session().setCamera(original);
            }
            const lumen::EditorRendererSmokeResult result =
                gpuRenderer_->runSmokeTest(gpuFrame(), 3);
            std::puts(result.message.c_str());
            if (!result.passed) return false;
            if (!environment("LUMEN_VULKAN_SMOKE_FAILURE").empty()) {
                // The injected error retired the Vulkan state. Verify that
                // a dirty session survives the actual shell fallback too.
                static_cast<void>(application_.store().apply({
                    "smoke", "editor", 0, {lumen::SetLabelEdit{"test", "preserved"}},
                }));
                const auto snapshot = application_.snapshot();
                const auto folder = createRendererSmokeDirectory();
                recoveryDraft_ = folder / "draft.lumenworld";
                switchToPortable("Injected rendering failure.");
                lumen::EditorApplication reopened;
                bool recovered = running_ && application_.dirty()
                    && application_.snapshot().world == snapshot.world
                    && application_.snapshot().revision == snapshot.revision
                    && reopened.openProject(recoveryDraft_)
                    && reopened.snapshot().world->labels.at("test") == "preserved"
                    && effectiveBackend_ == lumen::GraphicsBackend::Portable
                    && presentSmokeUi(false) && presentSmokeUi(true);
                application_.undo();
                recovered = recovered && !application_.snapshot().world->labels.contains("test");
                application_.redo();
                recovered = recovered && application_.snapshot().world == snapshot.world
                    && application_.snapshot().revision == snapshot.revision;
                std::filesystem::remove_all(folder);
                if (!recovered) return false;
                std::puts("Dirty layout recovered and presented on the portable renderer");
            }
            return true;
        }
#endif
        for (int frame = 0; frame < 3; ++frame) {
            if (!presentSmokeUi(false)) return false;
        }
        std::puts("Portable renderer smoke test passed (3 frames)");
        return true;
    }
};

} // namespace

int main(int argc, char** argv) {
    try {
        // A standalone Nightly starts without Studio to select its profile.
        if (std::string_view(LUMEN_VERSION).find("-nightly.") != std::string_view::npos
            && environment("LUMEN_STUDIO_VERSION").empty()) {
#ifdef _WIN32
            if (_putenv_s("LUMEN_RELEASE_CHANNEL", "nightly") != 0) {
#else
            if (setenv("LUMEN_RELEASE_CHANNEL", "nightly", 1) != 0) {
#endif
                throw std::runtime_error("Could not select the Nightly profile.");
            }
        }
        EditorShell shell(parseCommandLine(argc, argv));
        if (!shell.initialize()) return 2;
        return shell.run();
    } catch (const std::exception& error) {
        std::fprintf(stderr, "lumen_editor_native: %s\n", error.what());
        return 2;
    }
}

#endif
