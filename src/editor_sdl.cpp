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

#include "editor_widgets.hpp"
#include "editor_workspace.hpp"
#include "detail/editor_process.hpp"
#include "detail/environment.hpp"
#include "detail/filesystem_path.hpp"
#include "detail/json.hpp"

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
#include <chrono>
#include <cmath>
#include <cctype>
#include <cstdlib>
#include <cstdint>
#include <cstdio>
#include <deque>
#include <filesystem>
#include <fstream>
#include <future>
#include <functional>
#include <limits>
#include <map>
#include <memory>
#include <mutex>
#include <numbers>
#include <optional>
#include <random>
#include <set>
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
#else
#include <unistd.h>
#endif

namespace {

namespace ui = lumen::editor_ui;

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
constexpr char kUndoShortcut[] = "Cmd+Z";
constexpr char kRedoShortcut[] = "Cmd+Shift+Z";
constexpr char kFindShortcut[] = "Cmd+F";
#else
constexpr char kNewShortcut[] = "Ctrl+N";
constexpr char kOpenShortcut[] = "Ctrl+O";
constexpr char kSaveShortcut[] = "Ctrl+S";
constexpr char kUndoShortcut[] = "Ctrl+Z";
constexpr char kRedoShortcut[] = "Ctrl+Y";
constexpr char kFindShortcut[] = "Ctrl+F";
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
    if (viewport.width <= 1.0F || viewport.height <= 1.0F) {
        return false;
    }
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
                        clipInput_[0], frame.camera, width, height),
                    projectCamera(
                        clipInput_[index], frame.camera, width, height),
                    projectCamera(
                        clipInput_[index + 1],
                        frame.camera, width, height),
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
                clipped->first, frame.camera, width, height);
            const ProjectedVertex second = projectCamera(
                clipped->second, frame.camera, width, height);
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
        const lumen::EditorCamera& camera,
        int width,
        int height) {
        if (vertex.z <= 0.0F) return {};
        const double focal =
            lumen::cameraFocalLengthPixels(
                camera, static_cast<double>(width));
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

    [[nodiscard]] static lumen::EditorRgba perspectiveColor(
        const std::array<ProjectedVertex, 3>& triangle,
        const std::array<float, 3>& weights,
        float reciprocalDepth) {
        const auto channel = [&](auto member) {
            float weighted{};
            for (std::size_t index = 0;
                 index < triangle.size(); ++index) {
                weighted += weights[index]
                    * static_cast<float>(
                        triangle[index].color.*member)
                    / triangle[index].depth;
            }
            return static_cast<std::uint8_t>(std::clamp(
                std::lround(weighted / reciprocalDepth),
                0L, 255L));
        };
        return {
            channel(&lumen::EditorRgba::r),
            channel(&lumen::EditorRgba::g),
            channel(&lumen::EditorRgba::b),
            channel(&lumen::EditorRgba::a),
        };
    }

    [[nodiscard]] static lumen::EditorRgba perspectiveColor(
        const ProjectedVertex& first,
        const ProjectedVertex& second,
        float amount,
        float reciprocalDepth) {
        const auto channel = [&](auto member) {
            const float weighted =
                (1.0F - amount)
                    * static_cast<float>(first.color.*member)
                    / first.depth
                + amount
                    * static_cast<float>(second.color.*member)
                    / second.depth;
            return static_cast<std::uint8_t>(std::clamp(
                std::lround(weighted / reciprocalDepth),
                0L, 255L));
        };
        return {
            channel(&lumen::EditorRgba::r),
            channel(&lumen::EditorRgba::g),
            channel(&lumen::EditorRgba::b),
            channel(&lumen::EditorRgba::a),
        };
    }

    void rasterizeTriangle(
        const std::array<ProjectedVertex, 3>& triangle,
        bool writeDepth) {
        const auto edge = [](
            const ProjectedVertex& first,
            const ProjectedVertex& second,
            float x,
            float y) {
            return (x - first.x) * (second.y - first.y)
                - (y - first.y) * (second.x - first.x);
        };
        const float area = edge(
            triangle[0], triangle[1],
            triangle[2].x, triangle[2].y);
        if (!std::isfinite(area) || std::abs(area) < 1e-6F) return;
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
        const float inverseArea = 1.0F / area;
        for (int y = minimumY; y <= maximumY; ++y) {
            for (int x = minimumX; x <= maximumX; ++x) {
                const float sampleX = static_cast<float>(x) + 0.5F;
                const float sampleY = static_cast<float>(y) + 0.5F;
                const float weight0 =
                    edge(triangle[1], triangle[2], sampleX, sampleY)
                    * inverseArea;
                const float weight1 =
                    edge(triangle[2], triangle[0], sampleX, sampleY)
                    * inverseArea;
                const float weight2 = 1.0F - weight0 - weight1;
                if (weight0 < 0.0F
                    || weight1 < 0.0F
                    || weight2 < 0.0F) {
                    continue;
                }
                const std::array<float, 3> weights{
                    weight0, weight1, weight2,
                };
                const float reciprocalDepth =
                    weight0 / triangle[0].depth
                    + weight1 / triangle[1].depth
                    + weight2 / triangle[2].depth;
                if (reciprocalDepth <= 0.0F) continue;
                writePixel(
                    x, y, 1.0F / reciprocalDepth,
                    perspectiveColor(
                        triangle, weights, reciprocalDepth),
                    writeDepth);
            }
        }
    }

    void rasterizeLine(
        const ProjectedVertex& first,
        const ProjectedVertex& second,
        bool writeDepth) {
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
                x, y, 1.0F / reciprocalDepth - 0.0005F,
                perspectiveColor(
                    first, second, amount, reciprocalDepth),
                writeDepth);
        }
    }

    void writePixel(
        int x,
        int y,
        float depth,
        lumen::EditorRgba color,
        bool writeDepth) {
        if (x < 0 || y < 0
            || x >= renderedWidth_ || y >= renderedHeight_) {
            return;
        }
        const std::size_t index =
            static_cast<std::size_t>(y)
                * static_cast<std::size_t>(renderedWidth_)
            + static_cast<std::size_t>(x);
        if (depth >= depth_[index] || color.a == 0) return;
        if (writeDepth) depth_[index] = depth;
        const std::uint32_t packed = pixels_[index];
        const lumen::EditorRgba destination{
            static_cast<std::uint8_t>(packed & 0xffU),
            static_cast<std::uint8_t>((packed >> 8U) & 0xffU),
            static_cast<std::uint8_t>((packed >> 16U) & 0xffU),
            static_cast<std::uint8_t>((packed >> 24U) & 0xffU),
        };
        const float alpha =
            static_cast<float>(color.a) / 255.0F;
        const auto blend = [alpha](
            std::uint8_t source,
            std::uint8_t target) {
            return static_cast<std::uint8_t>(std::clamp(
                std::lround(
                    static_cast<float>(source) * alpha
                    + static_cast<float>(target) * (1.0F - alpha)),
                0L, 255L));
        };
        const std::uint8_t outputAlpha =
            static_cast<std::uint8_t>(std::clamp(
                std::lround(
                    static_cast<float>(color.a)
                    + static_cast<float>(destination.a)
                        * (1.0F - alpha)),
                0L, 255L));
        pixels_[index] = lumen::packEditorRgba({
            blend(color.r, destination.r),
            blend(color.g, destination.g),
            blend(color.b, destination.b),
            outputAlpha,
        });
    }
};

enum class DialogOperation {
    None,
    Open,
    SaveAs,
    Export,
};

enum class DeferredFileAction {
    None,
    NewLayout,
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
    bool runtimeSmokeTest{};
    bool managedSaveSmokeTest{};
    std::optional<lumen::GraphicsBackend> backendOverride;
    std::optional<std::filesystem::path> worldPath;
    std::optional<lumen::EditorManagedTarget> managedTarget;

    [[nodiscard]] bool interactive() const {
        return !graphicsInfo && !smokeTest && !runtimeSmokeTest && !managedSaveSmokeTest;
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
        } else if (argument == "--runtime-smoke-test") {
            result.runtimeSmokeTest = true;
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

void appendJsonString(std::ostringstream& output, std::string_view value) {
    output << lumen::detail::quoteJsonString(value);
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
    return lumen::EditorCameraHealth::Offline;
}

lumen::Posture decodePosture(std::string_view value) {
    if (value == "walking") return lumen::Posture::Walking;
    if (value == "sitting") return lumen::Posture::Sitting;
    if (value == "lying") return lumen::Posture::Lying;
    return lumen::Posture::Standing;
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
    if (result->homeId.empty()) result->homeId = expectedHomeId;
    if (result->homeId != expectedHomeId) {
        throw std::runtime_error(
            "Runtime snapshot belongs to a different home");
    }
    const auto revision = [&](std::initializer_list<std::string_view>
                                  names) {
        double value = jsonNumber(*snapshot, names, -1.0);
        if (value < 0.0 && home) {
            value = jsonNumber(*home, names, 0.0);
        }
        return static_cast<std::uint64_t>(std::max(0.0, value));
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
    result->cloudReachable = true;
    if (const JsonValue* edge = jsonField(*snapshot, {"edge"})) {
        const std::string state =
            jsonString(*edge, {"state"});
        result->edgeReachable =
            state == "online" || jsonBool(*edge, {"online"});
    } else {
        result->cloudReachable = jsonBool(
            *snapshot,
            {"connected_to_cloud", "connectedToCloud"});
        result->edgeReachable = jsonBool(
            *snapshot, {"active_lease", "activeLease"});
    }

    for (const JsonValue& value :
         jsonArray(*snapshot, {"cameras"})) {
        lumen::EditorLiveCameraState camera;
        camera.id = jsonString(value, {"id"});
        if (camera.id.empty()) continue;
        camera.displayName =
            jsonString(value, {"name", "display_name", "displayName"});
        camera.health = decodeCameraHealth(
            jsonString(value, {"state"}, "offline"));
        camera.calibrated =
            jsonBool(value, {"calibrated"});
        if (const JsonValue* error = jsonField(
                value,
                {"reprojection_error", "reprojectionError"})) {
            if (const auto* number =
                    std::get_if<double>(&error->value)) {
                camera.reprojectionErrorPixels = *number;
            }
        }
        camera.cloudInferenceEnabled = jsonBool(
            value,
            {"cloud_inference_enabled", "cloudInferenceEnabled"});
        result->cameras.push_back(std::move(camera));
    }

    for (const JsonValue& value :
         jsonArray(*snapshot, {"occupancy", "sections"})) {
        lumen::EditorLiveSectionState section;
        section.id = jsonString(
            value, {"section_id", "sectionId", "id"});
        if (section.id.empty()) continue;
        section.displayName =
            jsonString(value, {"name", "display_name", "displayName"});
        section.kind =
            jsonString(value, {"kind", "classification"})
                    == "outdoor_property"
                ? lumen::SectionKind::OutdoorProperty
                : lumen::SectionKind::Indoor;
        const bool inferred = jsonBool(
            value,
            {"inferred_occupancy_enabled",
             "inferredOccupancyEnabled"});
        const std::string coverage =
            jsonString(value, {"coverage"});
        section.coverage =
            inferred || coverage == "blind"
                ? lumen::SectionCoverage::Blind
                : coverage == "partial"
                    ? lumen::SectionCoverage::Partial
                    : lumen::SectionCoverage::Covered;
        section.occupancyCount = static_cast<std::size_t>(std::max(
            0.0, jsonNumber(
                value, {"count", "occupancy_count", "occupancyCount"})));
        section.uncertainCount =
            static_cast<std::size_t>(std::max(
                0.0, jsonNumber(
                    value,
                    {"uncertain_count", "uncertainCount"})));
        const std::string confidence =
            jsonString(value, {"confidence"}, "confirmed");
        if (confidence == "uncertain"
            && section.uncertainCount == 0
            && section.occupancyCount != 0) {
            section.uncertainCount = section.occupancyCount;
        }
        section.confirmed =
            confidence != "unconfirmed"
            && jsonBool(value, {"confirmed"}, true);
        result->sections.push_back(std::move(section));
    }

    for (const JsonValue& value :
         jsonArray(*snapshot, {"zones"})) {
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
        lumen::EditorLiveLightState light;
        light.id = jsonString(value, {"id"});
        if (light.id.empty()) continue;
        light.displayName =
            jsonString(value, {"display_name", "displayName", "name"});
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
        light.observedAt = jsonString(
            value, {"observed_at", "observedAt"});
        result->lights.push_back(std::move(light));
    }

    for (const JsonValue& value :
         jsonArray(*snapshot, {"tracks"})) {
        lumen::EditorLiveTrack track;
        track.id = jsonString(value, {"id"});
        if (track.id.empty()) continue;
        const JsonValue* position = jsonField(value, {"position"});
        const JsonValue& coordinates =
            position ? *position : value;
        track.position = {
            jsonNumber(coordinates, {"x"}),
            jsonNumber(coordinates, {"y"}),
            jsonNumber(coordinates, {"z"}),
        };
        const JsonValue* gaze = jsonField(value, {"gaze"});
        if (gaze) {
            track.gaze = {
                jsonNumber(*gaze, {"x"}),
                jsonNumber(*gaze, {"y"}),
                jsonNumber(*gaze, {"z"}, 1.0),
            };
        }
        track.posture = decodePosture(
            jsonString(value, {"posture"}, "standing"));
        track.confidence =
            jsonNumber(value, {"confidence"});
        for (const JsonValue& camera :
             jsonArray(
                 value, {"source_camera_ids", "sourceCameraIds"})) {
            if (const auto* text =
                    std::get_if<std::string>(&camera.value)) {
                track.sourceCameraIds.push_back(*text);
            }
        }
        result->tracks.push_back(std::move(track));
    }
    return result;
}

std::filesystem::path desktopSessionPath() {
    const auto environment = [](const char* name) {
        return pathFromUtf8(SDL_GetEnvironmentVariable(SDL_GetEnvironment(), name));
    };
    const auto overridePath = environment("LUMEN_SESSION_FILE");
    if (!overridePath.empty()) return overridePath;
#if defined(_WIN32)
    auto root = environment("APPDATA");
    if (root.empty()) root = environment("USERPROFILE") / "AppData" / "Roaming";
    return root / "LumenSight" / "Lumen" / "session.json";
#elif defined(__APPLE__)
    return environment("HOME") / "Library" / "Application Support"
        / "io.lumensight.lumen" / "session.json";
#else
    auto root = environment("XDG_CONFIG_HOME");
    if (root.empty()) root = environment("HOME") / ".config";
    return root / "lumensight" / "session.json";
#endif
}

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
void saveRuntimeCredential(const RuntimeCredential& credential);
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
            "an invalid endpoint; reconnect in Home controls > Property edge");
    }
    while (!validated.endpoint.empty()
           && validated.endpoint.back() == '/') {
        validated.endpoint.pop_back();
    }
    if (!validated.endpoint.starts_with("https://")
        || validated.endpoint.find('/', 8) != std::string::npos) {
        throw std::runtime_error(
            "The selected home's protected local-edge binding must "
            "be an HTTPS origin; reconnect in Home controls > Property edge");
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
            "invalid; reconnect in Home controls > Property edge");
    }
    return LocalEdgeCredential{
        std::move(validated.endpoint), token};
}


std::string endpointApiBase(std::string endpoint);

// Share SessionStore's directory protocol. Home controls can recover a marker
// left by a dead editor process. Never hold this lock across a network call.
class SessionFileLock {
public:
    explicit SessionFileLock(const std::filesystem::path& path)
        : directory_(lumen::detail::withSuffix(path, ".lock")) {
#if defined(_WIN32)
        const auto pid = GetCurrentProcessId();
#else
        const auto pid = getpid();
#endif
        marker_ = "owner-" + std::to_string(pid) + "-" + newSessionReference();
        const auto staging = lumen::detail::withSuffix(
            directory_, "-" + marker_ + ".tmp");
        if (!std::filesystem::create_directory(staging)) {
            throw std::runtime_error("Could not lock the desktop session.");
        }
        try {
            std::ofstream owner(staging / marker_);
            owner.close();
            if (!owner) throw std::runtime_error("Could not prepare the session lock.");
            const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(10);
            for (;;) {
                std::error_code error;
                std::filesystem::rename(staging, directory_, error);
                if (!error) return;
                if (std::chrono::steady_clock::now() >= deadline) {
                    throw std::runtime_error(
                        "The session is busy. Reopen Home controls and try again.");
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(25));
            }
        } catch (...) {
            std::error_code ignored;
            std::filesystem::remove(staging / marker_, ignored);
            std::filesystem::remove(staging, ignored);
            throw;
        }
    }

    SessionFileLock(const SessionFileLock&) = delete;
    SessionFileLock& operator=(const SessionFileLock&) = delete;
    ~SessionFileLock() {
        std::error_code ignored;
        if (std::filesystem::remove(directory_ / marker_, ignored)) {
            std::filesystem::remove(directory_, ignored);
        }
    }

private:
    std::filesystem::path directory_;
    std::string marker_;
};

RuntimeCredential readRuntimeCredential(
    const std::filesystem::path& path,
    const std::string& endpoint,
    std::optional<std::string_view> expectedGeneration) {
    if (path.empty() || !std::filesystem::exists(path)) {
        throw std::runtime_error(
            "No desktop session is available; sign in through Home controls");
    }
    if (std::filesystem::file_size(path) > 8U * 1024U * 1024U) {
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
            "desktop session permissions are too broad; sign in through Home controls");
    }
#endif
    std::ifstream stream(path, std::ios::binary);
    if (!stream) {
        throw std::runtime_error(
            "No desktop session is available; sign in through Home controls");
    }
    std::ostringstream contents;
    contents << stream.rdbuf();
    stream.close();
    if (!stream) {
        throw std::runtime_error(
            "Could not read the protected desktop session");
    }
    JsonValue stored = JsonParser(contents.str()).parse();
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
                "system; sign in through Home controls on this device");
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
        // Match the desktop's one-time migration behavior. The old plaintext is
        // replaced only after the platform provider successfully seals it.
        session = std::move(stored);
        protection = platformSessionProtection();
    }
    if (endpointApiBase(jsonString(session, {"endpoint"})) != endpointApiBase(endpoint)) {
        throw std::runtime_error(
            "The server has changed. Select the property again in Home controls.");
    }
    const auto generation = jsonString(session, {"authGeneration"});
    if (expectedGeneration && *expectedGeneration != generation) {
        throw std::runtime_error(
            "The account has changed. Sign in and reopen the property.");
    }
    const JsonValue* tokens = jsonField(session, {"tokens"});
    if (!tokens) {
        throw std::runtime_error(
            "The desktop is signed out; sign in through Home controls");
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
            "desktop session access token is missing or malformed");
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
            "desktop session refresh token is missing or malformed");
    }
    if (!protectedEnvelope) {
        saveRuntimeCredential(result);
    }
    return result;
}

RuntimeCredential loadRuntimeCredential(
    const std::string& endpoint,
    std::optional<std::string_view> expectedGeneration = std::nullopt) {
    const auto path = desktopSessionPath();
    if (!std::filesystem::is_regular_file(path)) {
        throw std::runtime_error("Sign in through Home controls before opening a property.");
    }
    const SessionFileLock lock(path);
    return readRuntimeCredential(path, endpoint, expectedGeneration);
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
    if (const auto certificateBundle = lumen::detail::environment("CURL_CA_BUNDLE");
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

SDL_Process* startCurl(
    const std::vector<std::string>& arguments,
    const std::string& configuration) {
    std::vector<const char*> processArguments;
    processArguments.reserve(arguments.size() + 2);
    processArguments.push_back("curl");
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
    SDL_IOStream* input = SDL_GetProcessInput(process);
    if (!input) {
        SDL_KillProcess(process, true);
        SDL_DestroyProcess(process);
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
            SDL_KillProcess(process, true);
            SDL_DestroyProcess(process);
            throw std::runtime_error(
                "Could not securely pass authentication to HTTPS client");
        }
        written += count;
    }
    SDL_CloseIO(input);
    return process;
}

ProcessResult runCurl(
    const std::vector<std::string>& arguments,
    const std::string& configuration) {
    // World bodies stream to disk. Only status, receipts and runtime JSON
    // should ever be returned through the process pipe.
    return lumen::detail::readBoundedProcess(
        startCurl(arguments, configuration), 8U * 1024U * 1024U);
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
    return lumen::detail::readBoundedProcess(process, 8U * 1024U * 1024U);
}
#endif

#if defined(__APPLE__)
std::string keychainHelper() {
    const char* base = SDL_GetBasePath();
    if (!base) throw std::runtime_error("Could not locate the Keychain helper.");
    return pathToUtf8(lumen::detail::editorDirectories(pathFromUtf8(base)).native / "lumen_session_keychain");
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
            "Windows could not unlock the desktop session. Sign in "
            "through Home controls in this Windows profile");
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
    ProcessResult result = runSecretProvider(
        keychainHelper(), {"lookup", reference}, "");
    if (result.exitCode != 0) {
        throw std::runtime_error(
            "macOS Keychain could not unlock the desktop session; unlock "
            "the login keychain and retry");
    }
    while (!result.output.empty()
           && (result.output.back() == '\r'
               || result.output.back() == '\n')) {
        result.output.pop_back();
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
    ProcessResult result = runSecretProvider(
        keychainHelper(), {"store", reference}, std::string(plaintext));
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

void forgetSessionReference(const std::string& reference) noexcept {
    if (reference.empty()) return;
    try {
#if defined(__APPLE__)
        runSecretProvider(keychainHelper(), {"delete", reference}, "");
#elif defined(__linux__)
        runSecretProvider("secret-tool", {"clear", "application", "lumensight",
            "kind", "cli-session", "reference", reference}, "");
#endif
    } catch (...) {
        // The committed reference must remain usable if cleanup is unavailable.
    }
}

void publishRuntimeCredential(
    const RuntimeCredential& credential, const std::string& reference) {
    std::ostringstream plaintextStream;
    appendJson(plaintextStream, credential.session);
    const std::string plaintext = plaintextStream.str();
    const std::optional<std::string> protectedPayload =
        protectRuntimeSession(
            credential.protection,
            reference,
            plaintext);
    std::ostringstream serialized;
    serialized
        << "{\n  \"version\": 2,\n"
        << "  \"protection\": \""
        << credential.protection << "\",\n"
        << "  \"reference\": \""
        << reference << "\"";
    if (protectedPayload) {
        serialized << ",\n  \"protected_payload\": \""
                   << *protectedPayload << "\"";
    }
    serialized << "\n}\n";
    const std::string suffix = ".editor-" + newSessionReference() + ".tmp";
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
}

void saveRuntimeCredential(const RuntimeCredential& credential) {
    const std::string reference = newSessionReference();
    try {
        publishRuntimeCredential(credential, reference);
    } catch (...) {
        forgetSessionReference(reference);
        throw;
    }
    forgetSessionReference(credential.reference);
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
            "Editor session refresh failed; sign in through Home controls");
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
    // A different window may have signed out, completed another refresh, or
    // changed a local binding during the request. Merge into the latest data.
    const SessionFileLock lock(credential.sessionPath);
    auto latest = readRuntimeCredential(
        credential.sessionPath, endpoint, credential.authGeneration);
    if (latest.refreshToken != credential.refreshToken) return latest;
    credential = std::move(latest);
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
    saveRuntimeCredential(credential);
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
    for (const char byte : value) {
        const auto character = static_cast<unsigned char>(byte);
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

std::filesystem::path managedWorldCacheRoot() {
    using lumen::detail::environment;
#if defined(_WIN32)
    std::string root = environment("LOCALAPPDATA");
    if (root.empty()) {
        root = environment("USERPROFILE");
        if (!root.empty()) root += "\\AppData\\Local";
    }
    if (root.empty()) {
        throw std::runtime_error(
            "Could not locate the per-user managed editor cache");
    }
    return std::filesystem::path(root)
        / "LumenSight" / "Lumen" / "editor-cache";
#elif defined(__APPLE__)
    const std::string home = environment("HOME");
    if (home.empty()) {
        throw std::runtime_error(
            "Could not locate the per-user managed editor cache");
    }
    return std::filesystem::path(home)
        / "Library" / "Caches" / "io.lumensight.lumen"
        / "editor";
#else
    std::string root = environment("XDG_CACHE_HOME");
    if (root.empty()) {
        root = environment("HOME");
        if (!root.empty()) root += "/.cache";
    }
    if (root.empty()) {
        throw std::runtime_error(
            "Could not locate the per-user managed editor cache");
    }
    return std::filesystem::path(root)
        / "lumensight" / "editor";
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

std::filesystem::path createManagedTransferDirectory(
    const std::filesystem::path& homeCache,
    const std::string& prefix = ".transfer-") {
    protectManagedDirectory(homeCache);
    const auto tick =
        std::chrono::steady_clock::now().time_since_epoch().count();
    const auto thread =
        std::hash<std::thread::id>{}(std::this_thread::get_id());
    for (std::uint32_t attempt = 0; attempt < 128; ++attempt) {
        const std::filesystem::path candidate =
            homeCache
            / (prefix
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

std::vector<std::byte> readManagedBytes(
    const std::filesystem::path& path,
    std::uint64_t maximumBytes) {
    const std::uintmax_t size = std::filesystem::file_size(path);
    if (size == 0 || size > maximumBytes
        || size > static_cast<std::uintmax_t>(
            std::numeric_limits<std::size_t>::max())) {
        throw std::runtime_error(
            "Managed world snapshot size is invalid");
    }
    std::vector<std::byte> result(
        static_cast<std::size_t>(size));
    std::ifstream stream(path, std::ios::binary);
    if (!stream) {
        throw std::runtime_error(
            "Could not read the managed world snapshot");
    }
    stream.read(
        reinterpret_cast<char*>(result.data()),
        static_cast<std::streamsize>(result.size()));
    if (stream.gcount()
        != static_cast<std::streamsize>(result.size())) {
        throw std::runtime_error(
            "Managed world snapshot download is incomplete");
    }
    return result;
}

std::string readManagedText(
    const std::filesystem::path& path,
    std::uint64_t maximumBytes = 1024ULL * 1024ULL) {
    const std::vector<std::byte> bytes =
        readManagedBytes(path, maximumBytes);
    return {
        reinterpret_cast<const char*>(bytes.data()),
        bytes.size(),
    };
}

std::string responseEtagDigest(std::string_view headers) {
    std::optional<std::string> result;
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
        if (lower.starts_with("etag:")) {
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
    return *result;
}

struct ManagedWorldSession {
    std::filesystem::path projectPath;
    std::uint64_t worldRevision{};
    std::string digest;
    std::shared_ptr<const lumen::EditorLiveRuntimeSnapshot>
        runtimeSnapshot;
    std::string authGeneration;
};

std::filesystem::path managedHomeCache(
    const lumen::EditorManagedTarget& target) {
    const std::filesystem::path root = managedWorldCacheRoot();
    protectManagedDirectory(root);
    const std::filesystem::path home =
        root / percentEncodePath(target.homeId);
    protectManagedDirectory(home);
    return home;
}

std::filesystem::path installManagedProject(
    const std::filesystem::path& homeCache,
    const std::string& digest,
    const std::filesystem::path& stagedProject) {
    const std::filesystem::path target =
        homeCache / (digest + ".lumenworld");
    if (target.parent_path() != homeCache) {
        throw std::runtime_error(
            "Managed editor cache target escaped its home");
    }
    if (std::filesystem::exists(target)) {
        try {
            static_cast<void>(
                lumen::WorldProjectStore::load(target));
            std::filesystem::remove_all(stagedProject);
            return target;
        } catch (const std::exception&) {
            std::filesystem::remove_all(target);
        }
    }
    std::error_code error;
    std::filesystem::rename(stagedProject, target, error);
    if (error) {
        if (std::filesystem::exists(target)) {
            static_cast<void>(
                lumen::WorldProjectStore::load(target));
            std::filesystem::remove_all(stagedProject);
            return target;
        }
        throw std::runtime_error(
            "Could not atomically install the managed world cache");
    }
    return target;
}

std::shared_ptr<const lumen::EditorLiveRuntimeSnapshot>
fetchCloudRuntimeSnapshot(
    const lumen::EditorManagedTarget& target,
    RuntimeCredential& credential) {
    const std::string runtimeUrl =
        endpointApiBase(target.endpoint)
        + "/homes/" + percentEncodePath(target.homeId)
        + "/runtime";
    const auto request = [&]() {
        return runCurl(
            {
                "--silent",
                "--show-error",
                "--config",
                "-",
                runtimeUrl,
            },
            curlConfiguration(credential, 20));
    };
    ProcessResult response = request();
    if (response.exitCode != 0) {
        credential = refreshRuntimeCredential(
            std::move(credential), target.endpoint);
        response = request();
    }
    if (response.exitCode != 0) {
        throw std::runtime_error(
            "Could not fetch the selected home's runtime state");
    }
    return decodeRuntimeSnapshot(response.output, target.homeId);
}

std::shared_ptr<const lumen::EditorLiveRuntimeSnapshot>
fetchLocalRuntimeSnapshot(
    const lumen::EditorManagedTarget& target,
    const LocalEdgeCredential& credential) {
    const std::string runtimeUrl =
        endpointApiBase(credential.endpoint)
        + "/homes/" + percentEncodePath(target.homeId)
        + "/runtime";
    const ProcessResult response = runCurl(
        {
            "--silent",
            "--show-error",
            "--config",
            "-",
            runtimeUrl,
        },
        bearerCurlConfiguration(credential.token, 20));
    if (response.exitCode != 0) {
        throw std::runtime_error(
            "Could not fetch runtime state from the bound local edge");
    }
    auto snapshot =
        std::make_shared<lumen::EditorLiveRuntimeSnapshot>(
            *decodeRuntimeSnapshot(response.output, target.homeId));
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
    RuntimeCredential& credential) {
    const std::optional<LocalEdgeCredential> local =
        localEdgeCredential(credential, target.homeId);
    if (local) {
        try {
            return {
                fetchLocalRuntimeSnapshot(target, *local), true};
        } catch (const std::exception&) {
            // Cloud runtime remains a read-only/load fallback. Mutating a
            // world never uses the cloud writer route.
        }
    }
    return {
        fetchCloudRuntimeSnapshot(target, credential), false};
}

ManagedWorldSession loadManagedWorld(
    const lumen::EditorManagedTarget& target) {
    RuntimeCredential credential = loadRuntimeCredential(target.endpoint);
    const std::optional<LocalEdgeCredential> local =
        localEdgeCredential(credential, target.homeId);
    const std::filesystem::path homeCache =
        managedHomeCache(target);
    const std::filesystem::path transfer =
        createManagedTransferDirectory(homeCache);
    const std::filesystem::path bundle =
        transfer / "snapshot.bundle";
    const std::filesystem::path headers =
        transfer / "response.headers";
    const std::filesystem::path extracted =
        transfer / "snapshot.lumenworld";
    try {
        std::shared_ptr<const lumen::EditorLiveRuntimeSnapshot>
            runtime;
        bool downloadedFromLocal{};
        ProcessResult response;
        const auto requestWorld = [&](
                                      const std::string& endpoint,
                                      std::string configuration) {
            std::error_code ignored;
            std::filesystem::remove(bundle, ignored);
            std::filesystem::remove(headers, ignored);
            std::ostringstream config;
            config << configuration
                   << "output = "
                   << curlQuoted(pathToUtf8(bundle)) << '\n'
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
                config.str());
        };
        if (local) {
            try {
                runtime =
                    fetchLocalRuntimeSnapshot(target, *local);
                response = requestWorld(
                    local->endpoint,
                    bearerCurlConfiguration(local->token, 60));
                downloadedFromLocal = response.exitCode == 0;
            } catch (const std::exception&) {
                downloadedFromLocal = false;
            }
        }
        if (!downloadedFromLocal) {
            runtime =
                fetchCloudRuntimeSnapshot(target, credential);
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
        protectManagedFile(bundle);
        protectManagedFile(headers);
        const std::string expectedDigest =
            responseEtagDigest(readManagedText(headers));
        const std::vector<std::byte> content =
            readManagedBytes(bundle, 64ULL * 1024ULL * 1024ULL);
        const std::string actualDigest =
            lumen::managedWorldSha256(content);
        if (actualDigest != expectedDigest) {
            throw std::runtime_error(
                "Managed world snapshot failed content-addressed "
                "integrity verification");
        }
        lumen::ManagedWorldBundle::extractTar(
            content, extracted);
        static_cast<void>(
            lumen::WorldProjectStore::load(extracted));
        auto confirmedRuntime =
            downloadedFromLocal
                ? fetchLocalRuntimeSnapshot(target, *local)
                : fetchCloudRuntimeSnapshot(target, credential);
        if (confirmedRuntime->worldRevision
            != runtime->worldRevision) {
            throw std::runtime_error(
                "The selected home changed while its world was "
                "downloading; launch the editor again");
        }
        const std::filesystem::path project =
            installManagedProject(
                homeCache, actualDigest, extracted);
        std::filesystem::remove_all(transfer);
        return {
            project,
            confirmedRuntime->worldRevision,
            actualDigest,
            std::move(confirmedRuntime),
            credential.authGeneration,
        };
    } catch (...) {
        std::error_code ignored;
        std::filesystem::remove_all(transfer, ignored);
        throw;
    }
}

std::uint64_t publishManagedWorld(
    const lumen::EditorManagedTarget& target,
    const std::string& authGeneration,
    const lumen::WorldSnapshot& snapshot,
    std::uint64_t expectedWorldRevision,
    std::filesystem::path& installedProject,
    bool& revisionConflict,
    std::string& cloudSync) {
    revisionConflict = false;
    cloudSync.clear();
    const std::filesystem::path homeCache =
        managedHomeCache(target);
    const std::filesystem::path transfer =
        createManagedTransferDirectory(homeCache);
    const std::filesystem::path stagedProject =
        transfer / "snapshot.lumenworld";
    const std::filesystem::path payload =
        transfer / "request.json";
    try {
        lumen::WorldProjectStore::save(
            stagedProject, snapshot);
        const std::vector<std::byte> bundle =
            lumen::ManagedWorldBundle::packTar(stagedProject);
        const std::string digest =
            lumen::managedWorldSha256(bundle);
        {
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

        RuntimeCredential credential = loadRuntimeCredential(target.endpoint, authGeneration);
        const std::optional<LocalEdgeCredential> local =
            localEdgeCredential(credential, target.homeId);
        if (!local) {
            throw std::runtime_error(
                "Open Home controls, select this property and use "
                "Property edge to connect its local HTTPS address before publishing.");
        }
        const std::string worldUrl =
            endpointApiBase(local->endpoint)
            + "/homes/" + percentEncodePath(target.homeId)
            + "/world";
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
                config.str());
        };
        ProcessResult response = request();
        revisionConflict =
            response.output.find("revision_conflict")
            != std::string::npos;
        const bool inactiveLease =
            response.output.find("inactive_edge_lease")
            != std::string::npos;
        if (response.exitCode != 0) {
            throw std::runtime_error(
                revisionConflict
                ? "The home changed after this editor loaded it; "
                  "reopen the managed home before saving"
                : inactiveLease
                    ? "The bound edge no longer holds this home's "
                      "active writer lease; pair or select the active "
                      "edge before saving"
                    : "Could not publish the managed world snapshot "
                      "through the bound local edge");
        }
        const JsonValue result =
            JsonParser(response.output).parse();
        const std::string storedDigest =
            jsonString(result, {"digest"});
        const double revisionValue =
            jsonNumber(
                result,
                {"world_revision", "worldRevision"},
                -1.0);
        cloudSync = jsonString(
            result, {"cloud_sync", "cloudSync"});
        if (storedDigest != digest
            || (cloudSync != "complete" && cloudSync != "queued")
            || revisionValue < 0.0
            || revisionValue > 9'007'199'254'740'991.0
            || std::floor(revisionValue) != revisionValue) {
            throw std::runtime_error(
                "Managed world upload returned an invalid commit receipt");
        }
        const auto revision =
            static_cast<std::uint64_t>(revisionValue);
        if (revision <= expectedWorldRevision) {
            throw std::runtime_error(
                "Managed world upload did not advance the world revision");
        }
        installedProject = installManagedProject(
            homeCache, digest, stagedProject);
        std::filesystem::remove_all(transfer);
        return revision;
    } catch (...) {
        std::error_code ignored;
        std::filesystem::remove_all(transfer, ignored);
        throw;
    }
}

struct RuntimeMailbox {
    struct Connectivity {
        bool cloudReachable{};
        bool edgeReachable{};
    };
    std::mutex mutex;
    std::deque<
        std::shared_ptr<const lumen::EditorLiveRuntimeSnapshot>>
        snapshots;
    std::optional<std::string> error;
    std::optional<Connectivity> connectivity;
};

void publishRuntimeSnapshot(
    RuntimeMailbox& mailbox,
    std::shared_ptr<const lumen::EditorLiveRuntimeSnapshot> snapshot) {
    std::lock_guard lock(mailbox.mutex);
    mailbox.connectivity = RuntimeMailbox::Connectivity{
        snapshot->cloudReachable,
        snapshot->edgeReachable,
    };
    mailbox.snapshots.push_back(std::move(snapshot));
    while (mailbox.snapshots.size() > 32) {
        mailbox.snapshots.pop_front();
    }
    mailbox.error.reset();
}

void publishRuntimeError(
    RuntimeMailbox& mailbox,
    std::string error,
    bool localEdgeReachable = false) {
    std::lock_guard lock(mailbox.mutex);
    mailbox.connectivity = RuntimeMailbox::Connectivity{
        false, localEdgeReachable};
    mailbox.error = std::move(error);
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
          worker_([this](std::stop_token stop) {
              run(stop);
          }) {}

    ~ManagedRuntimeClient() = default;

private:
    lumen::EditorManagedTarget target_;
    std::string authGeneration_;
    RuntimeMailbox& mailbox_;
    std::jthread worker_;

    static void retryDelay(std::stop_token stop) {
        for (int attempt = 0; attempt < 20 && !stop.stop_requested();
             ++attempt) {
            std::this_thread::sleep_for(
                std::chrono::milliseconds(50));
        }
    }

    void run(std::stop_token stop) {
        std::uint64_t latestSequence{};
        bool haveSnapshot = false;
        bool localEdgeReachable{};
        std::shared_ptr<const lumen::EditorLiveRuntimeSnapshot>
            currentSnapshot;
        lumen::EditorLiveProtocolState protocol(target_.homeId);
        while (!stop.stop_requested()) {
            try {
                RuntimeCredential credential =
                    loadRuntimeCredential(target_.endpoint, authGeneration_);
                if (!haveSnapshot) {
                    localEdgeReachable = false;
                    ManagedRuntimeFetch fetched =
                        fetchPreferredRuntimeSnapshot(
                            target_, credential);
                    auto snapshot = std::move(fetched.snapshot);
                    localEdgeReachable =
                        fetched.localEdgeReachable;
                    latestSequence = snapshot->eventSequence;
                    protocol.replaceWith(*snapshot);
                    currentSnapshot = snapshot;
                    publishRuntimeSnapshot(mailbox_, snapshot);
                    haveSnapshot = true;
                }

                const std::string eventsUrl =
                    websocketApiBase(target_.endpoint)
                    + "/homes/"
                    + percentEncodePath(target_.homeId)
                    + "/events?after_sequence="
                    + std::to_string(latestSequence);
                const auto streamStarted =
                    std::chrono::steady_clock::now();
                // Rotate thirty seconds before the server's 12-minute
                // deadline and well before Railway's 15-minute limit.
                const auto rotationDeadline =
                    streamStarted + std::chrono::seconds(690);
                lumen::EditorLiveWebSocket socket(
                    eventsUrl, credential.accessToken);
                // A successful authenticated upgrade restores connectivity
                // immediately even when there are no newer events.
                if (currentSnapshot) {
                    auto connectedSnapshot = std::make_shared<
                        lumen::EditorLiveRuntimeSnapshot>(
                            *currentSnapshot);
                    connectedSnapshot->cloudReachable = true;
                    currentSnapshot = connectedSnapshot;
                    publishRuntimeSnapshot(
                        mailbox_, currentSnapshot);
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
                        latestSequence =
                            decoded.snapshot->eventSequence;
                        currentSnapshot = decoded.snapshot;
                        publishRuntimeSnapshot(
                            mailbox_,
                            decoded.snapshot);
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
                    publishRuntimeError(
                        mailbox_,
                        "Live event stream disconnected; reconnecting "
                        "with sequence resumption",
                        localEdgeReachable);
                }
            } catch (const std::exception& error) {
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

struct PathEditDraft {
    std::string entityId;
    std::uint64_t worldRevision{};
    std::size_t keyframeIndex{};
    std::int64_t atMs{};
    std::array<double, 3> worldPosition{};
    std::array<double, 3> gazeDirection{};
};

struct OutlinerCache {
    std::weak_ptr<const lumen::SpatialWorld> source;
    std::size_t cameras{};
    std::size_t people{};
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
    std::vector<std::string> matches;
};

class EditorShell {
public:
    explicit EditorShell(CommandLine commandLine)
        : commandLine_(std::move(commandLine)) {}

    ~EditorShell() {
        shutdown();
    }

    [[nodiscard]] bool initialize() {
        if (!SDL_Init(SDL_INIT_VIDEO | SDL_INIT_GAMEPAD)) {
            std::fprintf(stderr, "SDL_Init failed: %s\n", SDL_GetError());
            return false;
        }
        SDL_SetAppMetadata("LumenSight Editor", LUMEN_VERSION, "io.lumensight.lumen.editor");
        loadPreferences();
        if (commandLine_.worldPath && !loadLocalLayout(*commandLine_.worldPath, false)) {
            std::fprintf(stderr, "Could not open layout: %s\n", application_.lastError().c_str());
            return false;
        }
        if (!commandLine_.worldPath && !commandLine_.managedTarget) {
            showDemoView();
            refreshRecoveryList();
            offerRecovery_ = !recoveryCopies_.empty() && !alreadyOffered(recoveryCopies_.front().second);
        }
        if (commandLine_.managedTarget) {
            try {
                ManagedWorldSession session =
                    loadManagedWorld(*commandLine_.managedTarget);
                if (!application_.openProject(session.projectPath)) {
                    throw std::runtime_error(
                        application_.lastError());
                }
                application_.attachManagedHome(
                    *commandLine_.managedTarget);
                if (application_.ingestRuntimeSnapshot(
                        session.runtimeSnapshot)
                    != lumen::EditorRuntimeIngestResult::Applied) {
                    throw std::runtime_error(
                        "Could not initialize the selected home's "
                        "runtime state");
                }
                managedWorld_ = std::move(session);
                notification_ =
                    "Managed home world verified and loaded. "
                    "Authentication came from protected desktop storage.";
            } catch (const std::exception& error) {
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
        stagedPreferences_ = preferences_;

        IMGUI_CHECKVERSION();
        ImGui::CreateContext();
        ImGuiIO& io = ImGui::GetIO();
        imguiIniPathText_ =
            pathToUtf8(
                preferencesPath_.parent_path()
                / "imgui-layout.ini");
        io.IniFilename = commandLine_.interactive() && !preferencesPath_.empty()
            ? imguiIniPathText_.c_str() : nullptr;
        io.ConfigFlags |= ImGuiConfigFlags_NavEnableKeyboard;
        io.ConfigFlags |= ImGuiConfigFlags_NavEnableGamepad;
#if defined(IMGUI_HAS_DOCK)
        io.ConfigFlags |= ImGuiConfigFlags_DockingEnable;
#endif
        configureStyle();
        // Prefer the platform's UI face. A portable installation still
        // works with Dear ImGui's embedded font.
#if defined(_WIN32)
        std::array<wchar_t, MAX_PATH> directory{};
        const auto length = GetWindowsDirectoryW(
            directory.data(), static_cast<UINT>(directory.size()));
        const std::filesystem::path fontPath =
            length && length < directory.size()
            ? std::filesystem::path(directory.data()) / "Fonts" / "segoeui.ttf"
            : std::filesystem::path{};
#elif defined(__APPLE__)
        const std::filesystem::path fontPath =
            "/System/Library/Fonts/Supplemental/Arial.ttf";
#else
        const std::filesystem::path fontPath =
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
#endif
        std::error_code fontError;
        if (std::filesystem::is_regular_file(fontPath, fontError)) {
            io.Fonts->AddFontFromFileTTF(pathToUtf8(fontPath).c_str(), 17.0F);
        }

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
        if (commandLine_.smokeTest) {
            return runSmokeTest() ? 0 : 3;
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
            checkDraft(SDL_GetTicks());
            beginUiFrame();
            if (!showControls_) advanceFixedSimulation();
            drawEditor();
            render();
            throttleFrameRate();
        }
        if (graphicsFailed_) {
            saveEmergencyDraft();
            return 7;
        }
        retireCheckpoint();
        rememberEditorWindow();
        if (layout_ && !layoutPath_.empty()) {
            layout_->outliner = showOutliner_;
            layout_->inspector = showInspector_;
            layout_->timeline = showTimeline_;
            layout_->liveState = showLiveState_;
            layout_->options = showOptions_;
            try {
                lumen::saveEditorLayout(layoutPath_, *layout_);
            } catch (const std::exception&) {
                showError("Window layout not saved", "Check access to your preferences folder.");
            }
        }
        return 0;
    }

private:
    lumen::EditorApplication application_;
    CommandLine commandLine_;
    std::unique_ptr<lumen::DesktopWorkspace> workspace_;
    bool showControls_{};
    RuntimeMailbox runtimeMailbox_;
    std::unique_ptr<ManagedRuntimeClient> runtimeClient_;
    std::optional<ManagedWorldSession> managedWorld_;
    SDL_Window* window_{};
    SDL_Renderer* sdlRenderer_{};
    std::unique_ptr<PortableViewportRenderer> portableViewport_;
#if LUMEN_SDL_HAS_VULKAN
    std::unique_ptr<lumen::IEditorRenderer> gpuRenderer_;
    bool imguiVulkanInitialized_{};
    std::uint64_t rendererGeneration_{};
    lumen::EditorRendererNativeHandles imguiRendererHandles_;
    std::optional<lumen::EditorRenderFrame> cachedGpuFrame_;
    std::vector<std::pair<float, std::size_t>>
        translucentTriangleOrder_;
#endif
    bool imguiSdlRendererInitialized_{};
    bool imguiPlatformInitialized_{};
    lumen::GraphicsBackend effectiveBackend_{
        lumen::GraphicsBackend::Portable};
    bool running_{true};
    bool middleLook_{};
    bool requestClose_{};
    bool showOptions_{};
    bool showTimeline_{true};
    bool graphicsFailed_{};
    bool offerRecovery_{};
    bool showOutliner_{true};
    bool showInspector_{true};
    bool showLiveState_{true};
    bool showDemo_{};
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
    lumen::GraphicsPreferences stagedPreferences_;
    std::filesystem::path preferencesPath_;
    std::filesystem::path layoutPath_;
    std::optional<lumen::EditorLayout> layout_;
    std::filesystem::path recoveryRoot_;
    std::filesystem::path recentPath_;
    std::filesystem::path checkpointDirectory_;
    std::future<std::filesystem::path> checkpoint_;
    lumen::DraftSchedule schedule_;
    std::uint64_t checkDraftAt_{};
    std::vector<std::filesystem::path> recent_;
    std::vector<std::pair<std::filesystem::file_time_type, std::filesystem::path>> recoveryCopies_;
    std::string imguiIniPathText_;
    std::vector<std::string> preferenceWarnings_;
    lumen::EditorRect viewportRect_;
    std::uint64_t lastFrameTicks_{};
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
    lumen::EditorPoint lastSelectMouse_{-10'000.0F, -10'000.0F};
    std::size_t selectThroughIndex_{};
    std::optional<std::string> selectedCollection_;
    std::array<char, 128> objectFilter_{};
    CollectionPromptAction collectionPromptAction_{
        CollectionPromptAction::None};
    bool collectionPromptNeedsOpen_{};
    std::string collectionPromptBase_;
    std::array<char, 256> collectionNameBuffer_{};
    std::optional<PathEditDraft> pathEditDraft_;
    std::size_t selectedPathKeyframeIndex_{};
    SnapStage snapStage_{SnapStage::Inactive};
    std::optional<std::pair<std::string, std::size_t>> snapFrom_;
    std::uint64_t nextCreatedObject_{1};
    std::optional<lumen::GraphicsCapabilities>
        cachedGraphicsCapabilities_;
    std::uint64_t capabilitiesGeneration_{
        std::numeric_limits<std::uint64_t>::max()};
    std::vector<std::string> cachedAdapterLabels_;
    std::vector<const char*> cachedAdapterLabelPointers_;
    OutlinerCache outlinerCache_;
    bool focusFind_{};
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
            preferencesPath_ = lumen::graphicsPreferencesPath(profile);
            if (commandLine_.interactive()) {
                recoveryRoot_ = profile / "Recovery";
                recentPath_ = profile / "recent-layouts.txt";
            }
        } else {
            preferenceWarnings_.push_back(
                "Private profile unavailable. Save your work manually and check folder permissions.");
            return;
        }
        const lumen::GraphicsPreferencesLoadResult loaded =
            lumen::loadGraphicsPreferences(preferencesPath_);
        preferences_ = loaded.preferences;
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
        if (preferences_.uiScalePercent != 0) {
            dpiScale_ = static_cast<float>(
                preferences_.uiScalePercent) / 100.0F;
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
        sdlRenderer_ = SDL_CreateRenderer(window_, nullptr);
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
            [](void*, void* commandBuffer) {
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
        SDL_Event event;
        while (SDL_PollEvent(&event)) {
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
                if (preferences_.uiScalePercent == 0) configureStyle();
            } else if (event.type == SDL_EVENT_KEY_DOWN
                       && !event.key.repeat) {
                handleShortcut(event.key.key, event.key.mod);
            }
        }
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
            if (confirmDiscardOrSave(
                    "closing", DeferredFileAction::CloseEditor)) {
                running_ = false;
            }
        }
    }

    void pollRuntimeMailbox() {
        std::deque<
            std::shared_ptr<const lumen::EditorLiveRuntimeSnapshot>>
            snapshots;
        std::optional<std::string> error;
        std::optional<RuntimeMailbox::Connectivity> connectivity;
        {
            std::lock_guard lock(runtimeMailbox_.mutex);
            snapshots.swap(runtimeMailbox_.snapshots);
            error = std::move(runtimeMailbox_.error);
            runtimeMailbox_.error.reset();
            connectivity = runtimeMailbox_.connectivity;
            runtimeMailbox_.connectivity.reset();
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
                connectivity->edgeReachable);
        }
        if (error) notification_ = *error;
    }

    void handleShortcut(SDL_Keycode key, SDL_Keymod modifiers) {
        if (showControls_) return;
        ImGuiIO& io = ImGui::GetIO();
        if (io.WantTextInput) return;
#if defined(__APPLE__)
        const bool primary = (modifiers & SDL_KMOD_GUI) != 0;
#else
        const bool primary = (modifiers & SDL_KMOD_CTRL) != 0;
#endif
        const bool alternate = (modifiers & SDL_KMOD_ALT) != 0;
        const bool shift = (modifiers & SDL_KMOD_SHIFT) != 0;
        const bool viewportReady =
            viewportVisible_ && viewportFocused_
            && !ImGui::IsPopupOpen(
                nullptr, ImGuiPopupFlags_AnyPopup);
        if (primary && key == SDLK_F && !ImGui::IsPopupOpen(nullptr, ImGuiPopupFlags_AnyPopup)) {
            showOutliner_ = focusFind_ = true;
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
                "Managed home is read-only while cloud and edge are "
                "unreachable.";
            return;
        }
        if (application_.managed() && primary
            && (key == SDLK_N || key == SDLK_O)) {
            notification_ =
                "A managed editor is pinned to its selected home.";
            return;
        }
        if (primary && key == SDLK_S) {
            requestSave(false);
        } else if (primary && key == SDLK_O) {
            requestOpen();
        } else if (primary && key == SDLK_N) {
            if (confirmDiscardOrSave(
                    "creating a new layout",
                    DeferredFileAction::NewLayout)) {
                newLocalLayout();
            }
        } else if (primary && key == SDLK_Z) {
            if (shift) application_.redo();
            else application_.undo();
        } else if (primary && key == SDLK_Y) {
            application_.redo();
        } else if (alternate && key == SDLK_H) {
            application_.showAllHidden();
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

    void advanceFixedSimulation() {
        const std::uint64_t now = SDL_GetTicksNS();
        const double elapsed = std::clamp(
            static_cast<double>(now - lastFrameTicks_) / 1'000'000'000.0,
            0.0, 0.1);
        lastFrameTicks_ = now;
        accumulatorSeconds_ += elapsed;

        ImGuiIO& io = ImGui::GetIO();
        lumen::EditorMovementInput input;
        if (!io.WantTextInput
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
        application_.setMovementInput(input);
        while (accumulatorSeconds_ >= kFixedStepSeconds) {
            application_.fixedUpdate(kFixedStepSeconds);
            accumulatorSeconds_ -= kFixedStepSeconds;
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
        ImGui::ClearWindowSettings("Graphics Options");
        ImGui::DockBuilderDockWindow("Viewport", center);
        ImGui::DockBuilderDockWindow(
            "Object Explorer", objectExplorer);
        ImGui::DockBuilderDockWindow("Inspector", inspector);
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
        if (showControls_) {
            viewportVisible_ = false;
            viewportFocused_ = false;
            if (!workspace_) workspace_ = std::make_unique<lumen::DesktopWorkspace>();
            if (workspace_->draw(dpiScale_)) showControls_ = false;
            if (workspace_->drawNotices(dpiScale_)) showControls_ = true;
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
        drawRecoveryOffer();
        drawNotifications();
        if (!commandLine_.smokeTest && !commandLine_.managedTarget) {
            if (!workspace_) workspace_ = std::make_unique<lumen::DesktopWorkspace>();
            if (workspace_->drawNotices(dpiScale_)) showControls_ = true;
        }
        if (showDemo_) ImGui::ShowDemoWindow(&showDemo_);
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
        if (ImGui::BeginMenu("File")) {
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
                    !application_.managed() || canAuthor)) {
                requestSave(false);
            }
            if (!application_.managed()
                && ImGui::MenuItem("Save As...")) {
                requestSave(true);
            }
            ImGui::Separator();
            if (application_.managed()
                && ImGui::MenuItem("Save Local Copy...", nullptr, false, canAuthor || application_.dirty())) {
                requestSave(true);
            }
            if (ImGui::MenuItem("Exit")) requestClose_ = true;
            ImGui::EndMenu();
        }
        if (ImGui::BeginMenu("Edit")) {
            if (ImGui::MenuItem(
                    "Undo", kUndoShortcut, false,
                    canAuthor && application_.store().canUndo())) {
                application_.undo();
            }
            if (ImGui::MenuItem(
                    "Redo", kRedoShortcut, false,
                    canAuthor && application_.store().canRedo())) {
                application_.redo();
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
            ImGui::MenuItem("Object Explorer", nullptr, &showOutliner_);
            ImGui::MenuItem("Timeline", nullptr, &showTimeline_);
            ImGui::MenuItem("Inspector", nullptr, &showInspector_);
            if (application_.managed()) {
                ImGui::MenuItem(
                    "Live Home State", nullptr, &showLiveState_);
            }
            ImGui::MenuItem("Graphics Options", nullptr, &showOptions_);
            if (ImGui::MenuItem(
                    "Show Framerate", nullptr,
                    &preferences_.showFps)) {
                stagedPreferences_.showFps = preferences_.showFps;
                persistPreferencesQuietly();
            }
#if defined(IMGUI_HAS_DOCK)
            ImGui::Separator();
            if (ImGui::MenuItem("Reset Workspace")) {
                resetWorkspaceLayout_ = true;
                showOutliner_ = showInspector_ = showTimeline_ = showLiveState_ = true;
                showOptions_ = false;
            }
#endif
            ImGui::EndMenu();
        }
        if (ImGui::BeginMenu("Object")) {
            if (ImGui::MenuItem(
                    "Hide Selected", "H", false,
                    canAuthor
                        && application_.session()
                            .status().selection.has_value())) {
                application_.hideSelection();
            }
            if (ImGui::MenuItem(
                    "Show All Hidden", "Alt+H", false, canAuthor)) {
                application_.showAllHidden();
            }
            ImGui::EndMenu();
        }
        if (ImGui::BeginMenu("Help")) {
            if (ImGui::MenuItem("Dear ImGui Metrics")) showDemo_ = true;
            if (ImGui::MenuItem("Graphics Information")) {
                showOptions_ = true;
            }
            ImGui::EndMenu();
        }
        if (ImGui::MenuItem("Home controls")) {
            cancelViewportInteraction();
            showControls_ = true;
        }
        const std::string project = application_.managed()
            ? application_.managedTarget()->homeId
            : application_.projectPath().empty()
                ? (application_.isRecoveredDraft() ? "Recovered draft" : "Demo home")
                : pathToUtf8(application_.projectPath().filename());
        const std::string state = application_.readOnly()
            ? "Read only" : application_.dirty()
            ? "Unsaved changes" : "Rev " + std::to_string(
                application_.snapshot().revision);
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

    void drawViewport() {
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
        // ImGui::Image texture.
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
                ImGui::Image(
                    static_cast<ImTextureID>(
                        reinterpret_cast<std::uintptr_t>(texture)),
                    available);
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
        ImVec2 origin, ImVec2 available, const std::string& tag) {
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
                if (!tag.empty()) {
                    application_.session().setSelection(tag);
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
            application_.invalidateRenderFrame();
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

    [[nodiscard]] std::optional<ProjectedVertex> projectWorld(
        const lumen::Vec3& point) const {
        const lumen::EditorCamera& camera =
            application_.session().camera();
        const lumen::EditorCameraBasis basis =
            lumen::cameraBasis(camera);
        const lumen::Vec3 relative = point - camera.position;
        const double depth = lumen::dot(relative, basis.forward);
        if (depth <= camera.nearM || depth >= camera.farM) {
            return std::nullopt;
        }
        const double width =
            static_cast<double>(std::max(1, application_.viewportWidth()));
        const double height =
            static_cast<double>(std::max(1, application_.viewportHeight()));
        const double focal =
            lumen::cameraFocalLengthPixels(camera, width);
        const double x =
            width * 0.5 + lumen::dot(relative, basis.right) * focal / depth;
        const double y =
            height * 0.5 - lumen::dot(relative, basis.up) * focal / depth;
        if (!std::isfinite(x) || !std::isfinite(y)) {
            return std::nullopt;
        }
        return ProjectedVertex{
            static_cast<float>(x),
            static_cast<float>(y),
            static_cast<float>(depth),
            {},
            true,
        };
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
        const auto& selected =
            application_.session().status().selectedVertexRefs;
        if (selected.empty()) return std::nullopt;
        const lumen::WorldSnapshot current = application_.snapshot();
        lumen::Vec3 total{};
        std::size_t count{};
        for (const lumen::EditorVertexRef& reference : selected) {
            if (const auto preview =
                    transformPreviewMeshes_.find(reference.entityId);
                preview != transformPreviewMeshes_.end()) {
                if (reference.vertexIndex
                    < preview->second.vertices.size()) {
                    total = total
                        + preview->second.vertices[
                            reference.vertexIndex];
                    ++count;
                }
                continue;
            }
            const auto found =
                current.world->entities.find(reference.entityId);
            if (found == current.world->entities.end()) continue;
            const lumen::EditorMesh mesh =
                lumen::evaluatedEntityMesh(
                    found->second,
                    application_.session().status().playbackTimeNs);
            if (reference.vertexIndex >= mesh.vertices.size()) continue;
            total = total + mesh.vertices[reference.vertexIndex];
            ++count;
        }
        if (count == 0) return std::nullopt;
        return total / static_cast<double>(count);
    }

    [[nodiscard]] double gizmoWorldSize(
        const lumen::Vec3& pivot) const {
        const auto projected = projectWorld(pivot);
        if (!projected) return 0.8;
        const double focal = lumen::cameraFocalLengthPixels(
            application_.session().camera(),
            static_cast<double>(
                std::max(1, application_.viewportWidth())));
        return std::clamp(
            92.0 * static_cast<double>(projected->depth) / focal,
            0.18, 5.0);
    }

    [[nodiscard]] std::optional<GizmoAxis> pickGizmo(
        lumen::EditorPoint mouse,
        const lumen::Vec3& pivot) const {
        const auto pivotScreen = projectWorld(pivot);
        if (!pivotScreen) return std::nullopt;
        const double size = gizmoWorldSize(pivot);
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
        std::optional<VertexHit> closest;
        const auto cutaway = application_.cutawayObjects();
        for (const auto& [id, entity] : current.world->entities) {
            if (cutaway.contains(id)
                || lumen::editorObjectHidden(*current.world, id)) continue;
            const lumen::EditorMesh mesh = lumen::evaluatedEntityMesh(
                entity,
                application_.session().status().playbackTimeNs);
            for (std::size_t index = 0;
                 index < mesh.vertices.size(); ++index) {
                const auto projected = projectWorld(mesh.vertices[index]);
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
                        id, index, mesh.vertices[index],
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
        return {
            camera.position,
            camera.position + direction * camera.farM,
        };
    }

    [[nodiscard]] static std::string voxelId(
        const lumen::VoxelKey& key) {
        return "voxel:" + std::to_string(key.chunk.x) + ','
            + std::to_string(key.chunk.y) + ','
            + std::to_string(key.chunk.z) + ':'
            + std::to_string(key.localIndex);
    }

    [[nodiscard]] std::optional<SceneHit> pickScene(
        lumen::EditorPoint mouse,
        bool ignoreLockedSurfaces = false,
        std::size_t hitIndex = 0) const {
        const auto [start, end] = viewportSegment(mouse);
        const lumen::WorldSnapshot current = application_.snapshot();
        const lumen::SpatialQuery query(current);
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
            hit = query.firstHit(start, end, ignored);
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
        for (const auto& [key, cell] : current.world->voxels) {
            static_cast<void>(cell);
            if (voxelId(key) == hit->objectId) {
                return SceneHit{
                    SceneHitKind::Voxel,
                    hit->objectId,
                    key,
                    hit->point,
                };
            }
        }
        return std::nullopt;
    }

    [[nodiscard]] std::optional<SceneHit> pickZoneOutline(
        lumen::EditorPoint mouse) const {
        const lumen::WorldSnapshot current = application_.snapshot();
        std::optional<SceneHit> closest;
        float closestPixels = 11.0F;
        for (const auto& [id, entity] : current.world->entities) {
            if (entity.kind != lumen::EntityKind::LightZone
                || lumen::editorObjectHidden(*current.world, id)) {
                continue;
            }
            const lumen::EditorMesh mesh =
                lumen::evaluatedEntityMesh(
                    entity,
                    application_.session().status().playbackTimeNs);
            for (const auto& edge : mesh.edges) {
                if (edge[0] >= mesh.vertices.size()
                    || edge[1] >= mesh.vertices.size()) {
                    continue;
                }
                const auto first =
                    projectWorld(mesh.vertices[edge[0]]);
                const auto second =
                    projectWorld(mesh.vertices[edge[1]]);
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
        const lumen::EditorMesh mesh = lumen::evaluatedEntityMesh(
            entity,
            application_.session().status().playbackTimeNs);
        if (mode == lumen::EditorSelectionMode::Object) return 0;
        float best = std::numeric_limits<float>::infinity();
        std::optional<std::size_t> result;
        if (mode == lumen::EditorSelectionMode::Vertex) {
            for (std::size_t index = 0;
                 index < mesh.vertices.size(); ++index) {
                const auto point = projectWorld(mesh.vertices[index]);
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
            for (std::size_t index = 0;
                 index < mesh.edges.size(); ++index) {
                const auto& edge = mesh.edges[index];
                if (edge[0] >= mesh.vertices.size()
                    || edge[1] >= mesh.vertices.size()) {
                    continue;
                }
                const auto first = projectWorld(mesh.vertices[edge[0]]);
                const auto second = projectWorld(mesh.vertices[edge[1]]);
                if (!first || !second) continue;
                const float pixels = screenSegmentDistance(
                    mouse, {first->x, first->y}, {second->x, second->y});
                if (pixels < best && pixels <= 11.0F) {
                    best = pixels;
                    result = index;
                }
            }
        } else if (mode == lumen::EditorSelectionMode::Face) {
            for (std::size_t index = 0;
                 index < mesh.faces.size(); ++index) {
                const auto& face = mesh.faces[index];
                if (face.size() < 3) continue;
                std::vector<lumen::EditorPoint> polygon;
                polygon.reserve(face.size());
                float depth{};
                bool valid = true;
                for (const std::uint16_t vertexIndex : face) {
                    if (vertexIndex >= mesh.vertices.size()) {
                        valid = false;
                        break;
                    }
                    const auto point =
                        projectWorld(mesh.vertices[vertexIndex]);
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
                    "Managed home is read-only while cloud and edge are "
                    "unreachable.";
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
                "Managed home is read-only while cloud and edge are "
                "unreachable.";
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
            || entity->second.locked) {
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
        transformPreviewMeshes_ = transformOriginalMeshes_;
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
        const double size = gizmoWorldSize(gizmoPivot_);
        const auto pivot = projectWorld(gizmoPivot_);
        const auto endpoint =
            projectWorld(gizmoPivot_ + axisVector(axis) * size);
        if (!pivot || !endpoint) return;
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

    [[nodiscard]] std::string nextObjectName(
        const std::string& prefix) {
        const lumen::WorldSnapshot current = application_.snapshot();
        for (;;) {
            const std::string candidate =
                prefix + '-' + std::to_string(nextCreatedObject_++);
            if (!current.world->entities.contains(candidate)
                && !current.world->surfaces.contains(candidate)) {
                return candidate;
            }
        }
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
            entity.id = nextObjectName("zone");
            entity.kind = lumen::EntityKind::LightZone;
            entity.dynamic = false;
            entity.editorType = "zone";
        } else if (status.tool == lumen::EditorTool::Add) {
            entity.id = nextObjectName(lumen::toString(status.primitive));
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
            entity.id = nextObjectName(prefix);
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
        const lumen::Aabb bounds = creationBounds();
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
        const lumen::EditorMesh mesh = lumen::evaluatedEntityMesh(
            found->second,
            application_.session().status().playbackTimeNs);
        std::vector<lumen::EditorEdgeSplit> splits;
        for (std::size_t index = 0; index < mesh.edges.size(); ++index) {
            const auto& edge = mesh.edges[index];
            if (edge[0] >= mesh.vertices.size()
                || edge[1] >= mesh.vertices.size()) {
                continue;
            }
            const auto first = projectWorld(mesh.vertices[edge[0]]);
            const auto second = projectWorld(mesh.vertices[edge[1]]);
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

    void focusSelection() {
        std::optional<lumen::Vec3> focus = selectedPivot();
        const lumen::WorldSnapshot current = application_.snapshot();
        const auto& selection =
            application_.session().status().selection;
        if (!focus && selection) {
            const auto entity =
                current.world->entities.find(*selection);
            if (entity != current.world->entities.end()) {
                focus = lumen::evaluatedEntityBounds(
                    entity->second,
                    application_.session().status().playbackTimeNs).center();
            }
        }
        if (!focus) return;
        lumen::EditorCamera camera = application_.session().camera();
        camera.position =
            *focus - lumen::cameraBasis(camera).forward * 5.0;
        application_.session().setCamera(camera);
        application_.invalidateRenderFrame();
    }

    void extrudeSelectedFace() {
        const lumen::EditorStatus& status =
            application_.session().status();
        if (status.selection
            && status.selectionMode == lumen::EditorSelectionMode::Face
            && status.selectedElement) {
            application_.session().extrudeEntityFace(
                *status.selection, *status.selectedElement, 0.5);
            application_.invalidateRenderFrame();
        }
    }

    [[nodiscard]] std::string drawSceneOverlays(ImVec2 origin, ImVec2 available) {
        std::string tag;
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
                    ui::drawPathKey(*draw, first, command.text, occupied, dpiScale_);
                    break;
                }
                if (!command.anchorObject.empty()) {
                    if (ui::drawSceneTag(*draw, first, origin, available,
                                     command.text.c_str(), color(command.color),
                                     occupied, selectable, dpiScale_)) {
                        tag = command.anchorObject;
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
                    const double size = gizmoWorldSize(*pivot);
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
        if (viewportInteraction_ == ViewportInteraction::Creation
            && creationStart_ && creationCurrent_) {
            const lumen::EditorMesh mesh =
                creationMesh(creationBounds());
            for (const auto& edge : mesh.edges) {
                if (edge[0] >= mesh.vertices.size()
                    || edge[1] >= mesh.vertices.size()) {
                    continue;
                }
                const auto first = projectWorld(mesh.vertices[edge[0]]);
                const auto second = projectWorld(mesh.vertices[edge[1]]);
                if (first && second) {
                    draw->AddLine(
                        screen(first->x, first->y),
                        screen(second->x, second->y),
                        IM_COL32(255, 174, 94, 230), 2.0F);
                }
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
                const lumen::EditorMesh mesh = lumen::evaluatedEntityMesh(
                    entity,
                    application_.session().status().playbackTimeNs);
                for (std::size_t index = 0;
                     index < mesh.vertices.size(); ++index) {
                    const auto point = projectWorld(mesh.vertices[index]);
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
        const auto surface = current.world->surfaces.find(id);
        const bool locked =
            entity != current.world->entities.end()
                ? entity->second.locked
                : surface != current.world->surfaces.end()
                    && surface->second.locked;
        const std::string visibleLabel =
            (hidden ? "[hidden] " : "") + label + "##" + id;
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
        if (!application_.readOnly() && ImGui::BeginPopupContextItem()) {
            if (ImGui::MenuItem(hidden ? "Show" : "Hide")) {
                application_.session().setObjectHidden(id, !hidden);
                application_.invalidateRenderFrame();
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
        if (outlinerCache_.source.lock() == current.world) return;
        outlinerCache_.cameras = 0;
        outlinerCache_.people = 0;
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
            if (entity.active && entity.kind == lumen::EntityKind::Camera) {
                ++outlinerCache_.cameras;
            }
            if (entity.kind == lumen::EntityKind::Person) {
                if (entity.active) ++outlinerCache_.people;
                if (entity.active && !entity.locked
                    && !lumen::editorObjectHidden(*current.world, id)) {
                    outlinerCache_.editablePeople.push_back(id);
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
            static_cast<void>(surface);
            outlinerCache_.objectIds.push_back(id);
        }
        std::sort(
            outlinerCache_.objectIds.begin(),
            outlinerCache_.objectIds.end());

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
        outlinerCache_.source = current.world;
    }

    void findObjects(const lumen::WorldSnapshot& current, std::string_view query) {
        refreshOutlinerCache(current);
        if (outlinerCache_.query == query) return;
        outlinerCache_.query = query;
        auto& matches = outlinerCache_.matches;
        matches.clear();
        if (query.empty()) return;
        const auto contains = [query](std::string_view text) {
            return std::search(text.begin(), text.end(), query.begin(), query.end(),
                [](unsigned char a, unsigned char b) { return std::tolower(a) == std::tolower(b); }) != text.end();
        };
        for (const auto& id : outlinerCache_.objectIds) {
            const auto entity = current.world->entities.find(id);
            if (contains(id) || contains(lumen::editorObjectCollection(*current.world, id))
                || (entity != current.world->entities.end() && contains(lumen::toString(entity->second.kind)))) {
                matches.push_back(id);
            }
        }
    }

    void drawOutliner() {
        if (focusFind_) ImGui::SetNextWindowFocus();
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
        ImGui::InputTextWithHint(
            "##object-search", hint.c_str(), objectFilter_.data(), objectFilter_.size());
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
                        nullptr, false, selection.has_value())) {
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
        if (objectFilter_[0] != '\0') {
            findObjects(current, objectFilter_.data());
            if (outlinerCache_.matches.empty()) ImGui::TextDisabled("No matching objects");
            for (const auto& id : outlinerCache_.matches) {
                drawOutlinerObject(current, id, id);
            }
            ImGui::End();
            return;
        }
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
        const bool rootOpen = ImGui::TreeNodeEx(
            "Scene Collection##scene-root", rootFlags);
        if (ImGui::IsItemClicked()) selectedCollection_.reset();
        if (rootOpen) {
            for (const std::string& id :
                 outlinerCache_.objectsByCollection[
                     std::string{}]) {
                drawOutlinerObject(current, id, id);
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
                const bool open = ImGui::TreeNodeEx(
                    collectionLeaf(path).c_str(), flags);
                if (ImGui::IsItemClicked()) {
                    selectedCollection_ = path;
                }
                if (!readOnly && ImGui::BeginPopupContextItem()) {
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
                            application_.session().status().selection
                                .has_value())) {
                        application_.session().setObjectCollection(
                            *application_.session().status().selection,
                            path);
                        application_.invalidateRenderFrame();
                    }
                    ImGui::EndPopup();
                }
                if (open) {
                    for (const std::string& id :
                         outlinerCache_.objectsByCollection[
                             path]) {
                        drawOutlinerObject(current, id, id);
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
        ImGui::End();
    }

    void drawPersonPathControls() {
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
        ImGui::TextWrapped("Click the floor to add a waypoint.");
        if (!found->second.personPath
            || found->second.personPath->keyframes.empty()) {
            ImGui::TextUnformatted("No programmed path yet.");
            pathEditDraft_.reset();
            return;
        }
        const lumen::PersonPath& livePath =
            *found->second.personPath;
        selectedPathKeyframeIndex_ = std::min(
            selectedPathKeyframeIndex_,
            livePath.keyframes.size() - 1);
        bool loop = livePath.loop;
        if (ImGui::Checkbox("Loop Path", &loop)) {
            try {
                application_.session().setPersonPathLoop(
                    found->first, loop);
                application_.invalidateRenderFrame();
                pathEditDraft_.reset();
            } catch (const std::exception& error) {
                notification_ = error.what();
            }
            return;
        }
        const lumen::Aabb pathBounds =
            found->second.currentBounds();
        const lumen::Vec3 pathAnchor{
            pathBounds.center().x,
            pathBounds.min.y,
            pathBounds.center().z,
        };
        const float tableWidth = ImGui::GetContentRegionAvail().x / dpiScale_;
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
                    selectedPathKeyframeIndex_ = index;
                    pathEditDraft_.reset();
                    application_.session().pauseSimulation();
                    application_.session().seekSimulation(keyframe.atNs);
                    application_.invalidateRenderFrame();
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
        if (ImGui::Button("Clear Path")) {
            application_.session().clearPersonPath(found->first);
            application_.invalidateRenderFrame();
            pathEditDraft_.reset();
            selectedPathKeyframeIndex_ = 0;
            return;
        }
        if (tableWidth >= 245) ImGui::SameLine();
        ImGui::BeginDisabled(selectedPathKeyframeIndex_ == 0);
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
        if (!pathEditDraft_
            || pathEditDraft_->entityId != found->first
            || pathEditDraft_->worldRevision != current.revision
            || pathEditDraft_->keyframeIndex
                != selectedPathKeyframeIndex_) {
            const lumen::PersonPathKeyframe& keyframe =
                livePath.keyframes[selectedPathKeyframeIndex_];
            const lumen::Vec3 position =
                pathAnchor + keyframe.positionOffset;
            pathEditDraft_ = PathEditDraft{
                found->first,
                current.revision,
                selectedPathKeyframeIndex_,
                keyframe.atNs / 1'000'000,
                {position.x, position.y, position.z},
                {
                    keyframe.gazeDirection.x,
                    keyframe.gazeDirection.y,
                    keyframe.gazeDirection.z,
                },
            };
        }
        PathEditDraft& draft = *pathEditDraft_;
        const std::string keyframeHeading =
            "Keyframe K"
            + std::to_string(draft.keyframeIndex + 1);
        ImGui::SeparatorText(keyframeHeading.c_str());
        ImGui::BeginDisabled(draft.keyframeIndex == 0);
        ImGui::InputScalar(
            "Time (ms)", ImGuiDataType_S64, &draft.atMs);
        if (ImGui::Button("Apply Time")) {
            try {
                constexpr std::int64_t scale = 1'000'000;
                if (draft.atMs
                        > std::numeric_limits<std::int64_t>::max()
                            / scale
                    || draft.atMs
                        < std::numeric_limits<std::int64_t>::min()
                            / scale) {
                    throw std::out_of_range(
                        "Path time is outside the supported range");
                }
                lumen::PersonPath changed = livePath;
                changed.keyframes[draft.keyframeIndex].atNs =
                    draft.atMs * scale;
                application_.session().setPersonPath(
                    found->first, std::move(changed));
                application_.invalidateRenderFrame();
                pathEditDraft_.reset();
            } catch (const std::exception& error) {
                notification_ = error.what();
            }
            ImGui::EndDisabled();
            return;
        }
        ImGui::EndDisabled();
        ImGui::TextUnformatted("World position (m)");
        ImGui::SetNextItemWidth(-1);
        ImGui::InputScalarN(
            "##world-position", ImGuiDataType_Double,
            draft.worldPosition.data(), 3, nullptr, nullptr, "%.5g");
        if (ImGui::Button("Apply Position")) {
            try {
                const lumen::Vec3 position{
                    draft.worldPosition[0],
                    draft.worldPosition[1],
                    draft.worldPosition[2],
                };
                if (!lumen::finite(position)) {
                    throw std::invalid_argument(
                        "Path position must be finite");
                }
                lumen::PersonPath changed = livePath;
                changed.keyframes[draft.keyframeIndex].positionOffset =
                    position - pathAnchor;
                application_.session().setPersonPath(
                    found->first, std::move(changed));
                application_.invalidateRenderFrame();
                pathEditDraft_.reset();
            } catch (const std::exception& error) {
                notification_ = error.what();
            }
            return;
        }
        ImGui::TextUnformatted("Gaze direction");
        ImGui::SetNextItemWidth(-1);
        ImGui::InputScalarN(
            "##gaze-direction", ImGuiDataType_Double,
            draft.gazeDirection.data(), 3, nullptr, nullptr, "%.5g");
        if (ImGui::Button("Apply Gaze")) {
            try {
                const lumen::Vec3 gaze{
                    draft.gazeDirection[0],
                    draft.gazeDirection[1],
                    draft.gazeDirection[2],
                };
                if (!lumen::finite(gaze)
                    || lumen::lengthSquared(gaze) <= 1e-12) {
                    throw std::invalid_argument(
                        "Path gaze must be finite and non-zero");
                }
                lumen::PersonPath changed = livePath;
                changed.keyframes[draft.keyframeIndex].gazeDirection =
                    lumen::normalized(gaze);
                application_.session().setPersonPath(
                    found->first, std::move(changed));
                application_.invalidateRenderFrame();
                pathEditDraft_.reset();
            } catch (const std::exception& error) {
                notification_ = error.what();
            }
        }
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

    void drawManagedHomeSchema() {
        const lumen::WorldSnapshot snapshot =
            application_.snapshot();
        const ImGuiTreeNodeFlags flags = application_.managed()
            ? ImGuiTreeNodeFlags_DefaultOpen
            : ImGuiTreeNodeFlags_None;
        if (!ImGui::CollapsingHeader(
                "Managed Home Schema", flags)) {
            return;
        }
        ImGui::TextWrapped(
            "Set up the property, camera coverage and Home Assistant lights.");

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
        } else if (ImGui::TreeNodeEx(
                       "Property Boundary",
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
            if (ImGui::TreeNode(id.c_str())) {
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
            if (ImGui::TreeNode(id.c_str())) {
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
            if (ImGui::TreeNode(id.c_str())) {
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
                if (ImGui::Checkbox(
                        "Owner cloud fallback opt-in",
                        &camera.cloudFallbackEnabled)) {
                    commit();
                }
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
        ImGui::TextDisabled(
            "Fixtures are created only from a Home Assistant picker "
            "binding. Cameras never create lights or zones.");
        if (ImGui::Button("+ Light Fixture Record")) {
            lumen::LightFixture fixture;
            fixture.id = nextManagedId(
                "fixture", snapshot.world->lightFixtures);
            fixture.displayName = "Unassigned Light";
            applyManagedSchemaEdit([&] {
                application_.session()
                    .setLightFixture(fixture);
            });
        }
        for (const auto& [id, stored] :
             snapshot.world->lightFixtures) {
            ImGui::PushID(("fixture-" + id).c_str());
            if (ImGui::TreeNode(id.c_str())) {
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
                if (inputManagedText(
                        "HA entity binding ID",
                        fixture.entityBindingId)) {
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
                        "Automation mode", &mode,
                        modes.data(),
                        static_cast<int>(modes.size()))) {
                    fixture.automationMode =
                        static_cast<lumen::AutomationMode>(mode);
                    commit();
                }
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
            if (ImGui::TreeNode(id.c_str())) {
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
            line("G/R/Alt+S move/rotate/scale  |  F focus");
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
            line(
                "LMB drag create zone  |  Edit Selected for handles");
            break;
        case lumen::EditorTool::Knife:
            line(
                "LMB drag cut selected edges  |  1 return to Select");
            break;
        case lumen::EditorTool::Path:
            line("LMB ground append waypoint  |  8 Path tool");
            line("[ / ] playback rate  |  P play/pause");
            break;
        }
        if (viewportInteraction_ != ViewportInteraction::None) {
            line("Esc: cancel current gesture");
        }
    }

    void drawInspector() {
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
        if (status.selection) {
            ImGui::TextWrapped("%s", status.selection->c_str());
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
                application_.invalidateRenderFrame();
            }
            if (active) ImGui::PopStyleColor(2);
        }
        if (!status.selectedVertexRefs.empty()) {
            ImGui::SeparatorText("Transform");
            ImGui::Text(
                "%zu selected vertices",
                status.selectedVertexRefs.size());
            ImGui::TextDisabled(
                "Drag an X/Y/Z gizmo handle. "
                "Hold Shift for precision.");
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
        if (status.selection) {
            if (status.selectionMode
                    == lumen::EditorSelectionMode::Face
                && status.selectedElement) {
                if (ImGui::Button("Extrude Face +0.5m (X)")) {
                    extrudeSelectedFace();
                }
                ImGui::SameLine();
            }
            if (ImGui::Button("Focus (F)")) focusSelection();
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
            ImGui::TextDisabled(
                "Drag in the viewport to size the footprint.");
        } else if (status.tool == lumen::EditorTool::Zones) {
            ImGui::TextDisabled(
                "Drag in the viewport to size the zone footprint.");
            if (status.selection
                && ImGui::Button("Edit Selected Zone")) {
                editor.handleKey("1");
                application_.invalidateRenderFrame();
            }
        } else if (status.tool == lumen::EditorTool::Knife) {
            ImGui::TextDisabled(
                "Drag a cut line across the selected editable mesh.");
        } else if (status.tool == lumen::EditorTool::Path) {
            ImGui::PushTextWrapPos(0.0F);
            drawPersonPathControls();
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
            application_.invalidateRenderFrame();
        }
    }

    void drawSelectedObject(const std::string& id) {
        const lumen::WorldSnapshot current = application_.snapshot();
        const auto found = current.world->entities.find(id);
        if (found == current.world->entities.end()) return;
        ImGui::SeparatorText("Selected Object");
        ImGui::Text("Kind: %s", lumen::toString(found->second.kind).c_str());
        bool hidden = lumen::editorObjectHidden(*current.world, id);
        if (ImGui::Checkbox("Hidden", &hidden)) {
            application_.session().setObjectHidden(id, hidden);
            application_.invalidateRenderFrame();
            if (hidden) return;
        }
        if (found->second.dynamic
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
        if (!found->second.locked && ImGui::Button("Delete Object")) {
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
        bool showFps = stagedPreferences_.showFps;
        if (ImGui::Checkbox("Show FPS", &showFps)) {
            preferences_.showFps = showFps;
            stagedPreferences_.showFps = showFps;
            persistPreferencesQuietly();
        }
        constexpr std::array<const char*, 4> cornerLabels{
            "Top Left", "Top Right", "Bottom Left", "Bottom Right",
        };
        int corner = static_cast<int>(stagedPreferences_.fpsCorner);
        if (ImGui::Combo(
                "FPS Corner", &corner, cornerLabels.data(),
                static_cast<int>(cornerLabels.size()))) {
            preferences_.fpsCorner =
                static_cast<lumen::FpsCorner>(corner);
            stagedPreferences_.fpsCorner = preferences_.fpsCorner;
            persistPreferencesQuietly();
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
        ImGui::SameLine();
        if (ImGui::Button("Restore defaults")) stagedPreferences_ = {};
        ImGui::SetItemTooltip("Review the default graphics options, then choose Apply.");
        if (graphicsRestartRequired_) {
            ImGui::TextColored(
                ImVec4(1.0F, 0.68F, 0.37F, 1.0F),
                "Backend or UI scale change applies after restart.");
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
                + static_cast<std::uint64_t>(source.lines.size()) * 2U;
            ImGui::Text("Renderer: %s", status.apiVersion.c_str());
            ImGui::Text("GPU: %s", status.effectiveGpuName.c_str());
            ImGui::Text(
                "Frame: CPU %.2f ms / GPU %.2f ms",
                status.cpuFrameTimeMs, status.gpuFrameTimeMs);
            ImGui::Text(
                "Draws %llu  Scene vertices %llu",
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

    static std::filesystem::path writeCheckpoint(
        const std::filesystem::path& root, const lumen::WorldSnapshot& snapshot) {
        if (root.empty()) throw std::runtime_error("Private profile is unavailable.");
        const auto directory = createManagedTransferDirectory(root, "Auto-");
        const auto staged = directory / "writing.lumenworld";
        try {
            lumen::WorldProjectStore::save(staged, snapshot);
            // A previous checkpoint remains intact until this whole project is readable.
            std::filesystem::rename(staged, directory / "draft.lumenworld");
            return directory;
        } catch (...) {
            std::error_code ignored;
            std::filesystem::remove_all(staged, ignored);
            std::filesystem::remove(directory, ignored);
            throw;
        }
    }

    void removeCheckpoint(const std::filesystem::path& directory) {
        // The only input is an allocation returned to this running editor. Never
        // retire paths discovered through the file chooser or recovery list.
        if (directory.empty() || directory.parent_path() != recoveryRoot_
            || !directory.filename().string().starts_with("Auto-")) return;
        std::error_code error;
        if (std::filesystem::is_directory(std::filesystem::symlink_status(directory, error))) {
            std::filesystem::remove_all(directory / "draft.lumenworld", error);
            if (!error) std::filesystem::remove(directory, error);
        }
        if (error && error != std::errc::no_such_file_or_directory) {
            notification_ = "An older recovery copy remains. Check access to the preferences folder.";
        }
    }

    void retireCheckpoint() {
        if (checkpoint_.valid()) {
            try {
                removeCheckpoint(checkpoint_.get());
            } catch (const std::exception&) {
                // The user has saved or explicitly discarded this work.
            }
        }
        removeCheckpoint(std::exchange(checkpointDirectory_, {}));
        schedule_ = {};
        checkDraftAt_ = 0;
    }

    void checkDraft(std::uint64_t now) {
        if (now < checkDraftAt_) return;
        checkDraftAt_ = now + 250;
        try {
            if (checkpoint_.valid()) {
                if (checkpoint_.wait_for(std::chrono::milliseconds{0}) != std::future_status::ready) return;
                removeCheckpoint(std::exchange(checkpointDirectory_, checkpoint_.get()));
            }
            if (!application_.dirty()) {
                if (!checkpointDirectory_.empty()) retireCheckpoint();
                schedule_ = {};
                return;
            }
            const auto snapshot = application_.snapshot();
            if (!schedule_.due(snapshot, now)) return;
            checkpoint_ = std::async(std::launch::async, writeCheckpoint, recoveryRoot_, snapshot);
        } catch (const std::exception&) {
            schedule_ = {};
            checkDraftAt_ = now + 60000;
            notification_ = "Recovery copy failed. Save now and check profile permissions and free space.";
        }
    }

    void saveEmergencyDraft() {
        if (application_.dirty()) {
            try {
                const auto directory = writeCheckpoint(recoveryRoot_, application_.snapshot());
                retireCheckpoint();
                notification_ += "\nUse File > Recover draft after reopening LumenSight.\n"
                    + pathToUtf8(directory / "draft.lumenworld");
            } catch (const std::exception&) {
                notification_ += "\nThe latest changes could not be saved. Check File > Recover draft on restart.";
            }
        }
        showError("Graphics unavailable", notification_);
    }

    bool alreadyOffered(const std::filesystem::path& draft) const {
        const auto seen = lumen::recentLayouts(recoveryRoot_ / "reviewed.txt");
        return std::find(seen.begin(), seen.end(), draft) != seen.end();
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

    void newLocalLayout() {
        application_.newDefaultHome();
        showDemoView();
        retireCheckpoint();
        offerRecovery_ = false;
    }

    // The normal file picker and command line can also reach a private draft.
    // Resolve aliases before deciding whether it can become a writable project.
    [[nodiscard]] bool inRecovery(const std::filesystem::path& path) const {
        std::filesystem::path managedCache;
        try { managedCache = managedWorldCacheRoot(); }
        catch (const std::exception&) { return true; }
        std::error_code error;
        auto directory = std::filesystem::weakly_canonical(path, error);
        if (error) return true;
        // Protect managed caches as well as autosaves, including through directory aliases.
        const auto inside = [&](const std::filesystem::path& root) {
            if (root.empty()) return false;
            return directory == root || std::filesystem::equivalent(directory, root, error);
        };
        while (!directory.empty()) {
            if (inside(recoveryRoot_) || inside(managedCache)) return true;
            if (!directory.has_relative_path()) break;
            directory = directory.parent_path();
        }
        return false;
    }

    [[nodiscard]] bool loadLocalLayout(const std::filesystem::path& path, bool recovery) {
        recovery = recovery || inRecovery(path);
        if (!(recovery ? application_.recoverDraft(path) : application_.openProject(path))) return false;
        retireCheckpoint();
        offerRecovery_ = false;
        if (recovery) {
            acknowledgeDraft(path);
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
            if (ImGui::IsWindowAppearing()) recent_ = lumen::recentLayouts(recentPath_);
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


    void applyPendingGraphicsPreferences() {
        if (!pendingGraphicsPreferences_) return;
        const lumen::GraphicsPreferences requested =
            std::move(*pendingGraphicsPreferences_);
        pendingGraphicsPreferences_.reset();
        applyGraphicsPreferencesAtFrameBoundary(requested);
    }

    void applyGraphicsPreferencesAtFrameBoundary(
        const lumen::GraphicsPreferences& requested) {
        const bool needsRestart =
            requested.backend != preferences_.backend
            || requested.gpuUuid != preferences_.gpuUuid
            || requested.uiScalePercent
                != preferences_.uiScalePercent;
#if LUMEN_SDL_HAS_VULKAN
        if (gpuRenderer_ && !needsRestart) {
            std::string error;
            if (!gpuRenderer_->stageConfiguration(
                    requested, error)) {
                gpuRenderer_->discardStagedConfiguration();
                notification_ = "Graphics change rejected: " + error;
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
                    notification_ =
                        "Graphics change failed and the UI backends could "
                        "not be restored: " + error;
                    graphicsFailed_ = true;
                    running_ = false;
                    return;
                }
                notification_ = "Graphics change rejected: " + error;
                return;
            }
            if (!initializeImGuiVulkanBackends()) {
                notification_ =
                    "Graphics applied, but the SDL/Vulkan UI backends "
                    "could not be recreated";
                graphicsFailed_ = true;
                running_ = false;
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
        try {
            lumen::saveGraphicsPreferences(
                preferencesPath_, preferences_);
            notification_ = "Graphics preferences saved";
            graphicsRestartRequired_ = needsRestart;
        } catch (const std::exception& error) {
            notification_ =
                std::string("Could not save preferences: ") + error.what();
        }
    }

    void persistPreferencesQuietly() {
        try {
            lumen::saveGraphicsPreferences(
                preferencesPath_, preferences_);
        } catch (const std::exception& error) {
            notification_ =
                std::string("Could not save preferences: ") + error.what();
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
        if (application_.runtimeResyncRequired()) {
            ImGui::TextColored(
                ImVec4(1.0F, 0.42F, 0.45F, 1.0F),
                "Event sequence gap. Full resync required.");
        }
        if (application_.readOnly()) {
            ImGui::TextColored(
                ImVec4(1.0F, 0.68F, 0.37F, 1.0F),
                "READ ONLY - cloud and local edge are unreachable");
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
        ImGui::Text(
            "Edge %s  |  Cloud %s  |  %s",
            runtime->edgeReachable ? "online" : "offline",
            runtime->cloudReachable ? "online" : "offline",
            runtime->lifecycle.c_str());

        if (ImGui::CollapsingHeader(
                "Cameras", ImGuiTreeNodeFlags_DefaultOpen)) {
            if (runtime->cameras.empty()) {
                ImGui::TextDisabled("No fixed cameras configured");
            }
            const auto health = [](lumen::EditorCameraHealth value) {
                switch (value) {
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
                return "offline";
            };
            for (const auto& camera : runtime->cameras) {
                ImGui::BulletText(
                    "%s  |  %s  |  %s",
                    camera.displayName.empty()
                        ? camera.id.c_str()
                        : camera.displayName.c_str(),
                    health(camera.health),
                    camera.calibrated
                        ? "calibrated" : "uncalibrated");
                if (camera.reprojectionErrorPixels) {
                    ImGui::SameLine();
                    ImGui::TextDisabled(
                        "%.2f px", *camera.reprojectionErrorPixels);
                }
                if (camera.cloudInferenceEnabled) {
                    ImGui::Indent();
                    ImGui::TextColored(
                        ImVec4(1.0F, 0.68F, 0.37F, 1.0F),
                        "Encrypted cloud inference fallback enabled");
                    ImGui::Unindent();
                }
            }
        }

        if (ImGui::CollapsingHeader(
                "Sections & occupancy",
                ImGuiTreeNodeFlags_DefaultOpen)) {
            if (runtime->sections.empty()) {
                ImGui::TextDisabled("No confirmed sections");
            }
            for (const auto& section : runtime->sections) {
                ImGui::BulletText(
                    "%s  |  %s  |  %zu people%s",
                    section.displayName.empty()
                        ? section.id.c_str()
                        : section.displayName.c_str(),
                    section.coverage == lumen::SectionCoverage::Blind
                        ? "blind" : lumen::toString(
                            section.coverage).c_str(),
                    section.occupancyCount,
                    section.confirmed ? "" : "  |  unconfirmed");
                if (section.uncertainCount != 0) {
                    ImGui::Indent();
                    ImGui::TextColored(
                        ImVec4(1.0F, 0.68F, 0.37F, 1.0F),
                        "%zu uncertain token%s",
                        section.uncertainCount,
                        section.uncertainCount == 1 ? "" : "s");
                    ImGui::Unindent();
                }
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
                ImGui::BulletText(
                    "%s  |  %s  |  %s",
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
                ImGui::BulletText(
                    "%s", light.displayName.empty()
                        ? light.id.c_str() : light.displayName.c_str());
                ImGui::Indent();
                ImGui::Text(
                    "desired %s  |  reported %s",
                    light.desiredOn ? "on" : "off",
                    lumen::toString(light.reported).c_str());
                ImGui::Text(
                    "mode %s  |  %s",
                    lumen::toString(light.overrideMode).c_str(),
                    light.connected ? "connected" : "disconnected");
                if (light.lastReason
                    != lumen::ActivationReason::None) {
                    ImGui::TextDisabled(
                        "reason %s",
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

        if (ImGui::CollapsingHeader("Anonymous live tracks")) {
            if (runtime->tracks.empty()) {
                ImGui::TextDisabled("No current tracks");
            }
            for (const auto& track : runtime->tracks) {
                ImGui::BulletText(
                    "%s  |  %s  |  %.0f%%",
                    track.id.c_str(),
                    lumen::toString(track.posture).c_str(),
                    track.confidence * 100.0);
            }
        }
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

    void drawTimeline() {
        ImGui::SetNextWindowSize(
            ImVec2(800.0F * dpiScale_, 144.0F * dpiScale_),
            ImGuiCond_FirstUseEver);
        if (!ImGui::Begin("Timeline")) {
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
        const float width = ImGui::GetContentRegionAvail().x;
        if (ui::primaryButton(status.simulationPlaying ? "Pause" : "Play")) {
            editor.handleKey("P");
            application_.invalidateRenderFrame();
        }
        if (ImGui::IsItemHovered()) ImGui::SetTooltip("Play or pause  [P]");
        ImGui::SameLine();
        if (ImGui::Button("Reset")) {
            editor.resetSimulation();
            application_.invalidateRenderFrame();
        }
        for (const int direction : {-1, 1}) {
            ImGui::SameLine();
            if (ImGui::Button(direction == -1 ? "<" : ">")) {
                editor.pauseSimulation();
                editor.stepSimulation(direction * lumen::TimelineTransport::kStepNs);
                application_.invalidateRenderFrame();
            }
            if (ImGui::IsItemHovered()) {
                ImGui::SetTooltip(direction == -1 ? "Previous frame" : "Next frame");
            }
        }
        if (width > 300.0F * dpiScale_) ImGui::SameLine();
        constexpr std::array<const char*, 5> rates{
            "0.25x", "0.5x", "1x", "2x", "4x",
        };
        int rate = static_cast<int>(status.playbackRate);
        ImGui::SetNextItemWidth(84.0F * dpiScale_);
        if (ImGui::Combo("##rate", &rate, rates.data(), static_cast<int>(rates.size()))) {
            editor.setSimulationRate(static_cast<lumen::TimelineRate>(rate));
        }
        if (width > 405.0F * dpiScale_) ImGui::SameLine();
        ImGui::TextColored(
            ImGui::GetStyleColorVec4(ImGuiCol_CheckMark), "  %.3f s",
            static_cast<double>(status.playbackTimeNs) / 1.0e9);
        if (width > 740.0F * dpiScale_) {
            ImGui::SameLine();
            ImGui::TextDisabled(" /  %.3f s    %zu %s%s",
                static_cast<double>(status.playbackDurationNs) / 1.0e9,
                outlinerCache_.paths, outlinerCache_.paths == 1 ? "path" : "paths",
                outlinerCache_.looping ? "   Looping" : "");
        }
        ui::drawTimeRuler(application_, outlinerCache_.keyframes, dpiScale_);
        ImGui::End();
    }

    void drawNotifications() {
        if (notification_.empty() && preferenceWarnings_.empty()) return;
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

    void render() {
        ImGui::Render();
#if LUMEN_SDL_HAS_VULKAN
        if (gpuRenderer_) {
            const lumen::EditorRenderFrame& frame = gpuFrame();
            const lumen::EditorFrameReport report =
                gpuRenderer_->render(frame);
            if (report.outcome
                == lumen::EditorFrameOutcome::DeviceLost) {
                // ImGui owns objects on the old device. Release them before
                // renderer recovery destroys and replaces that device.
                shutdownImGuiVulkan();
                std::string error;
                if (!gpuRenderer_->recover(error)
                    || !initializeImGuiVulkan()) {
                    switchToPortable(
                        report.message + " Recovery failed: " + error);
                }
                return;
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
                        return;
                    }
                }
            }
            if (!report.succeeded()) {
                notification_ = report.message;
                if (report.fallbackRecommended) {
                    switchToPortable(report.message);
                }
            }
            return;
        }
#endif
        SDL_SetRenderDrawColor(sdlRenderer_, 22, 24, 28, 255);
        SDL_RenderClear(sdlRenderer_);
        ImGui_ImplSDLRenderer3_RenderDrawData(
            ImGui::GetDrawData(), sdlRenderer_);
        SDL_RenderPresent(sdlRenderer_);
    }

#if LUMEN_SDL_HAS_VULKAN
    void switchToPortable(std::string reason) {
        rememberEditorWindow();
        shutdownImGuiVulkan();
        if (gpuRenderer_) {
            gpuRenderer_->shutdown();
            gpuRenderer_.reset();
        }
        if (imguiPlatformInitialized_) {
            ImGui_ImplSDL3_Shutdown();
            imguiPlatformInitialized_ = false;
        }
        if (!initializePortable()) {
            notification_ =
                std::move(reason)
                + " Portable renderer initialization also failed.";
            graphicsFailed_ = true;
            running_ = false;
            return;
        }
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
        const lumen::EditorSceneFrame& source =
            application_.renderFrame();
        if (!cachedGpuFrame_) cachedGpuFrame_.emplace();
        lumen::EditorRenderFrame& result = *cachedGpuFrame_;
        result.viewport = {
            static_cast<std::int32_t>(std::lround(
                viewportRect_.x * scaleX)),
            static_cast<std::int32_t>(std::lround(
                viewportRect_.y * scaleY)),
            static_cast<std::int32_t>(std::lround(
                viewportRect_.width * scaleX)),
            static_cast<std::int32_t>(std::lround(
                viewportRect_.height * scaleY)),
        };
        const float horizontalTangent = std::tan(
            static_cast<float>(
                source.camera.horizontalFovDegrees
                * std::numbers::pi / 360.0));
        result.horizontalTangent = horizontalTangent;
        result.verticalTangent =
            horizontalTangent
            * static_cast<float>(std::max(1, result.viewport.height))
            / static_cast<float>(std::max(1, result.viewport.width));
        if (result.batchVersion != source.version) {
            // Preserve batch capacity across camera updates. Camera-relative
            // vertices change while navigating, but their count usually does
            // not, so rebuilding should not churn host allocations.
            lumen::EditorRenderFrame& rebuilt = *cachedGpuFrame_;
            rebuilt.batchVersion = source.version;
            rebuilt.nearM = static_cast<float>(source.camera.nearM);
            rebuilt.farM = static_cast<float>(source.camera.farM);
            rebuilt.triangles.clear();
            rebuilt.translucentTriangles.clear();
            rebuilt.lines.clear();
            rebuilt.triangles.reserve(source.triangles.size() * 3);
            rebuilt.translucentTriangles.reserve(
                source.triangles.size() * 3);
            rebuilt.lines.reserve(source.lines.size() * 2);
            const lumen::EditorCameraBasis basis =
                lumen::cameraBasis(source.camera);
            const auto convert =
                [&](const lumen::EditorSceneVertex& vertex) {
                    const lumen::Vec3 relative{
                        vertex.x, vertex.y, vertex.z,
                    };
                    constexpr float colorScale = 1.0F / 255.0F;
                    return lumen::EditorRenderVertex{
                        static_cast<float>(
                            lumen::dot(relative, basis.right)),
                        static_cast<float>(
                            lumen::dot(relative, basis.up)),
                        static_cast<float>(
                            lumen::dot(relative, basis.forward)),
                        static_cast<float>(vertex.color.r) * colorScale,
                        static_cast<float>(vertex.color.g) * colorScale,
                        static_cast<float>(vertex.color.b) * colorScale,
                        static_cast<float>(vertex.color.a) * colorScale,
                    };
                };
            translucentTriangleOrder_.clear();
            translucentTriangleOrder_.reserve(
                source.triangles.size());
            for (std::size_t triangleIndex = 0;
                 triangleIndex < source.triangles.size();
                 ++triangleIndex) {
                const lumen::EditorSceneTriangle& triangle =
                    source.triangles[triangleIndex];
                const bool translucent = std::any_of(
                    triangle.vertices.begin(),
                    triangle.vertices.end(),
                    [](const lumen::EditorSceneVertex& vertex) {
                        return vertex.color.a < 255;
                    });
                if (translucent) {
                    float depth = 0.0F;
                    for (const lumen::EditorSceneVertex& vertex :
                         triangle.vertices) {
                        depth += convert(vertex).z;
                    }
                    translucentTriangleOrder_.emplace_back(
                        depth / 3.0F, triangleIndex);
                    continue;
                }
                for (const lumen::EditorSceneVertex& vertex :
                     triangle.vertices) {
                    rebuilt.triangles.push_back(convert(vertex));
                }
            }
            std::stable_sort(
                translucentTriangleOrder_.begin(),
                translucentTriangleOrder_.end(),
                [](const auto& left, const auto& right) {
                    return left.first > right.first;
                });
            for (const auto& [depth, triangleIndex] :
                 translucentTriangleOrder_) {
                static_cast<void>(depth);
                for (const lumen::EditorSceneVertex& vertex :
                     source.triangles[triangleIndex].vertices) {
                    rebuilt.translucentTriangles.push_back(
                        convert(vertex));
                }
            }
            for (const lumen::EditorSceneLine& line : source.lines) {
                rebuilt.appendClippedLine(
                    convert(line.vertices[0]), convert(line.vertices[1]));
            }
        }
        return result;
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
            dialog_.defaultLocation = application_.managed() || application_.projectPath().empty()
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

    [[nodiscard]] bool saveManagedWorld() {
        const auto& target = application_.managedTarget();
        if (!target || !managedWorld_) {
            showError(
                "Could not publish home",
                "The managed world session is not initialized.");
            return false;
        }
        if (application_.readOnly()) {
            showError(
                "Could not publish home",
                "The managed home is read-only until a complete "
                "cloud or local-edge runtime is reachable.");
            return false;
        }
        bool revisionConflict = false;
        std::string cloudSync;
        std::filesystem::path installedProject;
        try {
            const std::uint64_t revision =
                publishManagedWorld(
                    *target,
                    managedWorld_->authGeneration,
                    application_.snapshot(),
                    managedWorld_->worldRevision,
                    installedProject,
                    revisionConflict,
                    cloudSync);
            managedWorld_->projectPath = installedProject;
            managedWorld_->worldRevision = revision;
            managedWorld_->digest =
                installedProject.stem().string();
            application_.acceptManagedSave(installedProject);
            notification_ = cloudSync == "queued"
                ? "Managed home saved locally at world revision "
                    + std::to_string(revision)
                    + "; cloud synchronization is queued."
                : "Managed home published at world revision "
                    + std::to_string(revision) + '.';
            return true;
        } catch (const std::exception& error) {
            if (revisionConflict) {
                application_.requireManagedWorldReload();
            }
            showError("Could not publish home", error.what());
            return false;
        }
    }

    void requestSave(bool choosePath) {
        if (application_.managed() && !choosePath) {
            static_cast<void>(saveManagedWorld());
            return;
        }
        if (!choosePath && !application_.projectPath().empty()) {
            if (!application_.saveProject()) {
                showError(
                    "Could not save layout", application_.lastError());
            } else {
                notification_ = "Layout saved";
                retireCheckpoint();
                noteLocalLayout();
            }
            return;
        }
        const char* defaultLocation{};
        {
            std::lock_guard lock(dialog_.mutex);
            if (dialog_.operation != DialogOperation::None) return;
            dialog_.operation = application_.managed() ? DialogOperation::Export : DialogOperation::SaveAs;
            dialog_.completed = false;
            dialog_.defaultLocation = application_.projectPath().empty()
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
        if (inRecovery(path)) {
            showError("Choose another folder", "Save outside the editor’s recovery and managed cache folders.");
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
        } else if (operation == DialogOperation::SaveAs || operation == DialogOperation::Export) {
            if (path->extension() != ".lumenworld") {
                path->replace_extension(".lumenworld");
            }
            const bool exporting = operation == DialogOperation::Export;
            if (!confirmLayoutDestination(*path, exporting)) {
                clearDeferredFileAction();
                return;
            }
            if (exporting) {
                if (application_.saveDraft(*path)) {
                    notification_ = "Saved a local copy. The managed property is unchanged.";
                    try {
                        if (!recentPath_.empty()) lumen::rememberLayout(recentPath_, *path);
                    } catch (const std::exception&) {
                        notification_ = "Local copy saved. Could not update the recent list.";
                    }
                } else {
                    showError("Could not save a local copy", application_.lastError());
                }
            } else if (!application_.saveProjectAs(*path)) {
                showError(
                    "Could not save layout", application_.lastError());
                clearDeferredFileAction();
            } else {
                notification_ = "Layout saved";
                retireCheckpoint();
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
            return saveManagedWorld();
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
        case DeferredFileAction::OpenLayout:
        case DeferredFileAction::RecoverLayout:
            if (openPath) {
                openLocalLayout(*openPath, action == DeferredFileAction::RecoverLayout);
            } else {
                showError("Could not open layout", "Choose the layout again.");
            }
            break;
        case DeferredFileAction::CloseEditor:
            running_ = false;
            break;
        }
    }

    void showError(const char* title, const std::string& message) {
        if (!commandLine_.interactive()) {
            std::fprintf(stderr, "%s: %s\n", title, message.c_str());
            return;
        }
        SDL_ShowSimpleMessageBox(
            SDL_MESSAGEBOX_ERROR, title, message.c_str(), window_);
    }

    void updateTitle(bool force) {
        const std::string title = application_.windowTitle();
        if (force || title != lastWindowTitle_) {
            SDL_SetWindowTitle(window_, title.c_str());
            lastWindowTitle_ = title;
        }
    }

    void throttleFrameRate() {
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
    }

    [[nodiscard]] bool runRuntimeSmokeTest() {
        const auto deadline =
            std::chrono::steady_clock::now()
            + std::chrono::seconds(10);
        while (std::chrono::steady_clock::now() < deadline) {
            pollRuntimeMailbox();
            const auto runtime = application_.liveRuntime();
            if (runtime && runtime->cloudReachable) {
                std::printf(
                    "Managed runtime smoke test passed "
                    "(home=%s event=%llu world=%llu config=%llu)\n",
                    runtime->homeId.c_str(),
                    static_cast<unsigned long long>(
                        runtime->eventSequence),
                    static_cast<unsigned long long>(
                        runtime->worldRevision),
                    static_cast<unsigned long long>(
                        runtime->configRevision));
                return true;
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
        if (!saveManagedWorld()) return false;
        std::printf(
            "Managed world save smoke test passed "
            "(home=%s revision=%llu)\n",
            application_.managedTarget()->homeId.c_str(),
            static_cast<unsigned long long>(
                managedWorld_->worldRevision));
        return true;
    }

    [[nodiscard]] bool runSmokeTest() {
#if LUMEN_SDL_HAS_VULKAN
        if (gpuRenderer_) {
            beginUiFrame();
            drawEditor();
            ImGui::Render();
            if (!viewportHasUncoveredUiSample(
                    *ImGui::GetDrawData(), viewportRect_)) {
                std::fputs(
                    "Vulkan smoke test failed: an opaque UI layer covers "
                    "the 3D viewport\n",
                    stderr);
                return false;
            }
            const lumen::EditorRendererSmokeResult result =
                gpuRenderer_->runSmokeTest(gpuFrame(), 3);
            std::puts(result.message.c_str());
            return result.passed;
        }
#endif
        for (int frame = 0; frame < 3; ++frame) {
            beginUiFrame();
            drawEditor();
            render();
        }
        std::puts("Portable renderer smoke test passed (3 frames)");
        return true;
    }
};

} // namespace

int main(int argc, char** argv) {
    try {
        EditorShell shell(parseCommandLine(argc, argv));
        if (!shell.initialize()) return 2;
        return shell.run();
    } catch (const std::exception& error) {
        std::fprintf(stderr, "lumen_editor_native: %s\n", error.what());
        return 2;
    }
}

#endif
