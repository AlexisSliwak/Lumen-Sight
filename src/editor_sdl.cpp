#include "lumen/editor_app.hpp"
#include "lumen/editor_graphics.hpp"

#if !defined(LUMEN_ENABLE_CROSS_PLATFORM_EDITOR)

#include <cstdio>

int main() {
    std::fputs(
        "lumen_editor_native was built without cross-platform editor support\n",
        stderr);
    return 2;
}

#else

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
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <filesystem>
#include <functional>
#include <limits>
#include <map>
#include <memory>
#include <mutex>
#include <numbers>
#include <optional>
#include <set>
#include <sstream>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

namespace {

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
constexpr char kRedoShortcut[] = "Cmd+Y";
#else
constexpr char kNewShortcut[] = "Ctrl+N";
constexpr char kOpenShortcut[] = "Ctrl+O";
constexpr char kSaveShortcut[] = "Ctrl+S";
constexpr char kUndoShortcut[] = "Ctrl+Z";
constexpr char kRedoShortcut[] = "Ctrl+Y";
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
            lumen::packEditorRgba({10, 16, 27, 255}));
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
};

enum class DeferredFileAction {
    None,
    NewLayout,
    OpenLayout,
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

std::string pathToUtf8(const std::filesystem::path& path) {
    const std::u8string text = path.u8string();
    return {
        reinterpret_cast<const char*>(text.data()),
        text.size(),
    };
}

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
    std::optional<lumen::GraphicsBackend> backendOverride;
};

CommandLine parseCommandLine(int argc, char** argv) {
    CommandLine result;
    for (int index = 1; index < argc; ++index) {
        const std::string_view argument(argv[index]);
        if (argument == "--graphics-info") {
            result.graphicsInfo = true;
        } else if (argument == "--smoke-test") {
            result.smokeTest = true;
        } else if (argument == "--renderer=portable") {
            result.backendOverride = lumen::GraphicsBackend::Portable;
        } else if (argument == "--renderer=vulkan") {
            result.backendOverride = lumen::GraphicsBackend::Vulkan;
        } else if (argument == "--renderer=auto") {
            result.backendOverride = lumen::GraphicsBackend::Auto;
        }
    }
    return result;
}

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
    std::uint64_t worldRevision{
        std::numeric_limits<std::uint64_t>::max()};
    std::vector<std::string> objectIds;
    std::map<std::string, std::vector<std::string>>
        objectsByCollection;
    std::map<std::string, std::vector<std::string>>
        childCollections;
    bool hasHidden{};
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
        SDL_SetAppMetadata(
            "LumenSight Editor", LUMEN_VERSION,
            "io.lumensight.lumen.editor");
        loadPreferences();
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
        io.IniFilename = imguiIniPathText_.c_str();
        io.ConfigFlags |= ImGuiConfigFlags_NavEnableKeyboard;
        io.ConfigFlags |= ImGuiConfigFlags_NavEnableGamepad;
#if defined(IMGUI_HAS_DOCK)
        io.ConfigFlags |= ImGuiConfigFlags_DockingEnable;
#endif
        configureStyle();

        if (!initializeGraphics()) return false;
        SDL_SetWindowMinimumSize(window_, 1000, 650);
        SDL_SetWindowPosition(
            window_, SDL_WINDOWPOS_CENTERED, SDL_WINDOWPOS_CENTERED);
        SDL_ShowWindow(window_);
        SDL_RaiseWindow(window_);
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
        while (running_) {
            pumpEvents();
            if (!running_) break;
            applyPendingGraphicsPreferences();
            if (!running_) break;
            beginUiFrame();
            advanceFixedSimulation();
            drawEditor();
            render();
            throttleFrameRate();
        }
        return 0;
    }

private:
    lumen::EditorApplication application_;
    CommandLine commandLine_;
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
    bool showOutliner_{true};
    bool showInspector_{true};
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
            preferencesPath_ = lumen::graphicsPreferencesPath(
                pathFromUtf8(preferenceDirectory));
            SDL_free(preferenceDirectory);
        } else {
            preferencesPath_ = lumen::graphicsPreferencesPath(
                std::filesystem::temp_directory_path()
                / "LumenSight");
        }
        const lumen::GraphicsPreferencesLoadResult loaded =
            lumen::loadGraphicsPreferences(preferencesPath_);
        preferences_ = loaded.preferences;
        preferenceWarnings_ = loaded.warnings;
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
        ImGui::GetStyle() = ImGuiStyle{};
        ImGui::StyleColorsDark();
        ImGuiStyle& style = ImGui::GetStyle();
        style.WindowRounding = 4.0F;
        style.FrameRounding = 3.0F;
        style.GrabRounding = 3.0F;
        style.WindowBorderSize = 1.0F;
        style.Colors[ImGuiCol_WindowBg] =
            ImVec4(18.0F / 255.0F, 27.0F / 255.0F, 43.0F / 255.0F, 1.0F);
        style.Colors[ImGuiCol_Header] =
            ImVec4(31.0F / 255.0F, 73.0F / 255.0F, 91.0F / 255.0F, 1.0F);
        style.Colors[ImGuiCol_Button] =
            ImVec4(23.0F / 255.0F, 42.0F / 255.0F, 59.0F / 255.0F, 1.0F);
        style.Colors[ImGuiCol_ButtonHovered] =
            ImVec4(31.0F / 255.0F, 73.0F / 255.0F, 91.0F / 255.0F, 1.0F);
        style.Colors[ImGuiCol_CheckMark] =
            ImVec4(99.0F / 255.0F, 216.0F / 255.0F, 1.0F, 1.0F);
        style.ScaleAllSizes(dpiScale_);
        ImGui::GetIO().FontGlobalScale = dpiScale_;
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
        return SDL_CreateWindow(
            application_.windowTitle().c_str(),
            kInitialWidth,
            kInitialHeight,
            flags | SDL_WINDOW_RESIZABLE | SDL_WINDOW_HIGH_PIXEL_DENSITY
                | SDL_WINDOW_HIDDEN);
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
        SDL_Event event;
        while (SDL_PollEvent(&event)) {
            ImGui_ImplSDL3_ProcessEvent(&event);
            if (event.type == SDL_EVENT_QUIT
                || event.type == SDL_EVENT_WINDOW_CLOSE_REQUESTED) {
                requestClose_ = true;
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

    void handleShortcut(SDL_Keycode key, SDL_Keymod modifiers) {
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
        if (primary && key == SDLK_S) {
            requestSave(false);
        } else if (primary && key == SDLK_O) {
            requestOpen();
        } else if (primary && key == SDLK_N) {
            if (confirmDiscardOrSave(
                    "creating a new layout",
                    DeferredFileAction::NewLayout)) {
                application_.newDefaultHome();
            }
        } else if (primary && key == SDLK_Z) {
            application_.undo();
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
            if (snapStage_ != SnapStage::Inactive) cancelSnap();
            cancelViewportInteraction();
            const char digit = static_cast<char>(
                '1' + static_cast<int>(key - SDLK_1));
            application_.session().handleKey(std::string(1, digit));
            application_.invalidateRenderFrame();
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

        ImGuiID center = dockspaceId;
        const ImGuiID timeline = ImGui::DockBuilderSplitNode(
            center, ImGuiDir_Down, 0.20F, nullptr, &center);
        const ImGuiID right = ImGui::DockBuilderSplitNode(
            center, ImGuiDir_Right, 0.25F, nullptr, &center);
        ImGuiID objectExplorer = right;
        const ImGuiID inspector = ImGui::DockBuilderSplitNode(
            objectExplorer, ImGuiDir_Down, 0.58F,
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

        showOutliner_ = true;
        showInspector_ = true;
        showOptions_ = false;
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
        if (rebuild) {
            buildDefaultWorkspace(dockspaceId, *viewport);
            if (explicitlyReset) {
                notification_ = "Workspace layout reset";
            }
        }
    }
#endif

    void drawEditor() {
        drawMainMenu();
#if defined(IMGUI_HAS_DOCK)
        drawWorkspaceDockspace();
#endif
        drawViewport();
        if (showOutliner_) drawOutliner();
        if (showInspector_) drawInspector();
        if (showOptions_) drawOptions();
        drawTimeline();
        drawNotifications();
        if (showDemo_) ImGui::ShowDemoWindow(&showDemo_);
        updateTitle(false);
    }

    void drawMainMenu() {
        if (!ImGui::BeginMainMenuBar()) return;
        if (ImGui::BeginMenu("File")) {
            if (ImGui::MenuItem("New Default Home", kNewShortcut)
                && confirmDiscardOrSave(
                    "creating a new layout",
                    DeferredFileAction::NewLayout)) {
                application_.newDefaultHome();
            }
            if (ImGui::MenuItem("Open Layout...", kOpenShortcut)) {
                requestOpen();
            }
            ImGui::Separator();
            if (ImGui::MenuItem("Save", kSaveShortcut)) {
                requestSave(false);
            }
            if (ImGui::MenuItem("Save As...")) requestSave(true);
            ImGui::Separator();
            if (ImGui::MenuItem("Exit")) requestClose_ = true;
            ImGui::EndMenu();
        }
        if (ImGui::BeginMenu("Edit")) {
            if (ImGui::MenuItem(
                    "Undo", kUndoShortcut, false,
                    application_.store().canUndo())) {
                application_.undo();
            }
            if (ImGui::MenuItem(
                    "Redo", kRedoShortcut, false,
                    application_.store().canRedo())) {
                application_.redo();
            }
            ImGui::EndMenu();
        }
        if (ImGui::BeginMenu("View")) {
            ImGui::MenuItem("Object Explorer", nullptr, &showOutliner_);
            ImGui::MenuItem("Inspector", nullptr, &showInspector_);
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
            }
#endif
            ImGui::EndMenu();
        }
        if (ImGui::BeginMenu("Object")) {
            if (ImGui::MenuItem(
                    "Hide Selected", "H", false,
                    application_.session().status().selection.has_value())) {
                application_.hideSelection();
            }
            if (ImGui::MenuItem("Show All Hidden", "Alt+H")) {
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
        ImGui::EndMainMenuBar();
    }

    void drawViewportHeader() {
        const lumen::EditorStatus& status =
            application_.session().status();
        const std::string tool = lumen::toString(status.tool);
        const std::string selectionMode =
            lumen::toString(status.selectionMode);
        const std::string displayMode =
            lumen::toString(status.displayMode);
        constexpr ImGuiTableFlags flags =
            ImGuiTableFlags_SizingStretchProp
            | ImGuiTableFlags_NoSavedSettings
            | ImGuiTableFlags_NoPadOuterX;
        if (ImGui::BeginTable("##viewport-header", 3, flags)) {
            ImGui::TableSetupColumn(
                "View", ImGuiTableColumnFlags_WidthFixed,
                92.0F * dpiScale_);
            ImGui::TableSetupColumn(
                "State", ImGuiTableColumnFlags_WidthStretch);
            ImGui::TableSetupColumn(
                "Navigation", ImGuiTableColumnFlags_WidthFixed,
                202.0F * dpiScale_);
            ImGui::TableNextColumn();
            ImGui::TextColored(
                ImVec4(0.32F, 0.68F, 0.92F, 1.0F),
                "3D VIEWPORT");
            ImGui::TableNextColumn();
            ImGui::TextDisabled(
                "%s / %s / %s",
                tool.c_str(), selectionMode.c_str(),
                displayMode.c_str());
            ImGui::TableNextColumn();
            ImGui::TextDisabled("MMB Look  |  Wheel FOV  |  F Frame");
            ImGui::EndTable();
        }
        ImGui::Separator();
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
        handleViewportInput(origin, available);
        if (openViewportContextMenu_) {
            ImGui::OpenPopup("Viewport Context");
            openViewportContextMenu_ = false;
        }
        drawViewportContextMenu();
        drawSceneOverlays(origin, available);
        drawInteractionOverlays(origin, available);
        drawFpsOverlay(origin, available);
        viewportFocused_ =
            ImGui::IsWindowFocused(
                ImGuiFocusedFlags_RootAndChildWindows);
        ImGui::End();
    }

    void handleViewportInput(ImVec2 origin, ImVec2 available) {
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
                beginViewportInteraction(local);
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
        if (hasEditableVertices) {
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
                        ? "Open door" : "Close door")) {
                editor.setComponentParameter(
                    entity->first,
                    entity->second.parameter < 0.5 ? 1.0 : 0.0);
                application_.invalidateRenderFrame();
            }
            if (ImGui::MenuItem(
                    "Delete object", "Delete", false,
                    status.selectionMode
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
        for (const auto& [id, entity] : current.world->entities) {
            if (lumen::editorObjectHidden(*current.world, id)) continue;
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
        std::optional<SceneHit> zoneFallback;
        double zoneAmount = std::numeric_limits<double>::infinity();
        for (const auto& [id, entity] : current.world->entities) {
            if (lumen::editorObjectHidden(*current.world, id)) {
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
        if (snapStage_ != SnapStage::Inactive) {
            handleSnapVertex(mouse);
            return;
        }
        if (tool == lumen::EditorTool::Select) {
            const bool selectThrough = ImGui::GetIO().KeyAlt;
            if (!selectThrough) {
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
            if (ImGui::IsMouseDoubleClicked(ImGuiMouseButton_Left)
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

    void drawSceneOverlays(ImVec2 origin, ImVec2 available) {
        const lumen::EditorSceneFrame& frame =
            application_.renderFrame();
        if (frame.overlays.empty()) return;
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
                draw->AddText(
                    first, color(command.color),
                    command.text.c_str());
                break;
            }
        }
        draw->PopClipRect();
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
            for (const auto& [id, entity] : current.world->entities) {
                if (lumen::editorObjectHidden(*current.world, id)) continue;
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
        if (ImGui::Selectable(visibleLabel.c_str(), selected)) {
            application_.session().setSelection(
                selected
                ? std::nullopt
                : std::optional<std::string>{id});
            application_.invalidateRenderFrame();
        }
        if (ImGui::BeginPopupContextItem()) {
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
        if (outlinerCache_.worldRevision == current.revision) {
            return;
        }
        outlinerCache_.objectIds.clear();
        outlinerCache_.objectIds.reserve(
            current.world->entities.size()
            + current.world->surfaces.size());
        for (const auto& [id, entity] : current.world->entities) {
            static_cast<void>(entity);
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
        outlinerCache_.worldRevision = current.revision;
    }

    void drawOutliner() {
        ImGui::SetNextWindowSize(
            ImVec2(360.0F * dpiScale_, 560.0F * dpiScale_),
            ImGuiCond_FirstUseEver);
        if (!ImGui::Begin("Object Explorer", &showOutliner_)) {
            ImGui::End();
            return;
        }
        const lumen::WorldSnapshot current = application_.snapshot();
        const std::size_t objectCount =
            current.world->entities.size()
            + current.world->surfaces.size();
        ImGui::TextDisabled("%zu objects", objectCount);
        if (ImGui::Button("+ Root")) {
            beginCollectionPrompt(
                CollectionPromptAction::CreateRoot);
        }
        ImGui::SameLine();
        if (!selectedCollection_) ImGui::BeginDisabled();
        if (ImGui::Button("+ Nested")) {
            beginCollectionPrompt(
                CollectionPromptAction::CreateNested,
                *selectedCollection_);
        }
        if (!selectedCollection_) ImGui::EndDisabled();
        ImGui::SameLine();
        if (ImGui::Button("Show All")) {
            application_.showAllHidden();
            application_.invalidateRenderFrame();
        }
        if (application_.session().status().selection) {
            const std::string destination =
                selectedCollection_.value_or("");
            if (ImGui::Button(
                    selectedCollection_
                    ? "Move Selection Here"
                    : "Move Selection to Root")) {
                application_.session().setObjectCollection(
                    *application_.session().status().selection,
                    destination);
                application_.invalidateRenderFrame();
            }
        }
        if (selectedCollection_) {
            ImGui::SameLine();
            if (ImGui::Button("Rename Collection")) {
                beginCollectionPrompt(
                    CollectionPromptAction::Rename,
                    *selectedCollection_,
                    collectionLeaf(*selectedCollection_));
            }
        }
        ImGui::Separator();

        refreshOutlinerCache(current);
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
                    | ImGuiTreeNodeFlags_DefaultOpen
                    | ImGuiTreeNodeFlags_SpanAvailWidth;
                if (selectedCollection_
                    && *selectedCollection_ == path) {
                    flags |= ImGuiTreeNodeFlags_Selected;
                }
                const bool open = ImGui::TreeNodeEx(
                    collectionLeaf(path).c_str(), flags);
                if (ImGui::IsItemClicked()) {
                    selectedCollection_ = path;
                }
                if (ImGui::BeginPopupContextItem()) {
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
        drawCollectionPrompt();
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
        ImGui::TextDisabled(
            "Click the ground to append a waypoint. "
            "Edits apply as one transaction.");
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
        if (ImGui::BeginTable(
                "Path Keyframes", 4,
                ImGuiTableFlags_Borders
                    | ImGuiTableFlags_RowBg
                    | ImGuiTableFlags_SizingStretchProp)) {
            ImGui::TableSetupColumn(
                "Key", ImGuiTableColumnFlags_WidthFixed, 42.0F);
            ImGui::TableSetupColumn(
                "Time", ImGuiTableColumnFlags_WidthFixed, 72.0F);
            ImGui::TableSetupColumn("World Position");
            ImGui::TableSetupColumn(
                "Speed", ImGuiTableColumnFlags_WidthFixed, 68.0F);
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
                }
                ImGui::TableSetColumnIndex(1);
                ImGui::Text(
                    "%.2fs",
                    static_cast<double>(keyframe.atNs) / 1.0e9);
                ImGui::TableSetColumnIndex(2);
                ImGui::Text(
                    "%.2f, %.2f, %.2f",
                    position.x, position.y, position.z);
                ImGui::TableSetColumnIndex(3);
                ImGui::Text("%.2fm/s", speed);
            }
            ImGui::EndTable();
        }
        ImGui::TextDisabled(
            "Viewport density marks are fixed-time samples: "
            "closer, warmer marks mean slower movement.");
        if (ImGui::Button("Clear Path")) {
            application_.session().clearPersonPath(found->first);
            application_.invalidateRenderFrame();
            pathEditDraft_.reset();
            selectedPathKeyframeIndex_ = 0;
            return;
        }
        ImGui::SameLine();
        ImGui::BeginDisabled(selectedPathKeyframeIndex_ == 0);
        if (ImGui::Button("Delete Selected Keyframe")) {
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
        ImGui::InputScalarN(
            "World Position", ImGuiDataType_Double,
            draft.worldPosition.data(), 3);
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
        ImGui::InputScalarN(
            "Gaze Direction", ImGuiDataType_Double,
            draft.gazeDirection.data(), 3);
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

    void drawContextualLegend() const {
        ImGui::SeparatorText("Context");
        const auto line = [](const char* text) {
            ImGui::TextDisabled("%s", text);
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
        ImGui::Text(
            "Revision %llu",
            static_cast<unsigned long long>(status.worldRevision));
        ImGui::TextColored(
            ImVec4(1.0F, 0.68F, 0.37F, 1.0F),
            "Tool: %s", lumen::toString(status.tool).c_str());
        ImGui::Text(
            "Selection: %s",
            status.selection ? status.selection->c_str() : "-");
        ImGui::TextDisabled("%s", status.message.c_str());
        ImGui::SeparatorText("Tools");
        constexpr std::array<const char*, 8> toolLabels{
            "Select", "Add", "Erase", "Paint",
            "Components", "Zones", "Knife", "Path",
        };
        for (std::size_t index = 0; index < toolLabels.size(); ++index) {
            if (index != 0) ImGui::SameLine();
            if (ImGui::SmallButton(toolLabels[index])) {
                if (snapStage_ != SnapStage::Inactive) cancelSnap();
                cancelViewportInteraction();
                editor.handleKey(std::to_string(index + 1));
                application_.invalidateRenderFrame();
            }
            if (index == 3) ImGui::NewLine();
        }
        ImGui::SeparatorText("Selection Mode");
        constexpr std::array<const char*, 4> selectionLabels{
            "Object", "Vertex", "Edge", "Face",
        };
        for (std::size_t index = 0;
             index < selectionLabels.size(); ++index) {
            if (index != 0) ImGui::SameLine();
            const bool active =
                static_cast<std::size_t>(status.selectionMode) == index;
            if (active) {
                ImGui::PushStyleColor(
                    ImGuiCol_Button,
                    ImVec4(0.12F, 0.34F, 0.45F, 1.0F));
            }
            if (ImGui::Button(selectionLabels[index])) {
                if (snapStage_ != SnapStage::Inactive) cancelSnap();
                cancelViewportInteraction();
                editor.setSelectionMode(
                    static_cast<lumen::EditorSelectionMode>(index));
            }
            if (active) ImGui::PopStyleColor();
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
            drawPersonPathControls();
        }
        drawContextualLegend();
        ImGui::SeparatorText("Camera");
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
        if (ImGui::SliderFloat("Horizontal FOV", &fov, 20.0F, 140.0F)) {
            editor.setCameraFov(fov);
            application_.invalidateRenderFrame();
        }
        if (status.selection) drawSelectedObject(*status.selection);
        ImGui::End();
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
        bool showFps = preferences_.showFps;
        if (ImGui::Checkbox("Show FPS", &showFps)) {
            preferences_.showFps = showFps;
            stagedPreferences_.showFps = showFps;
            persistPreferencesQuietly();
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

    void drawTimeline() {
        ImGui::SetNextWindowSize(
            ImVec2(800.0F * dpiScale_, 110.0F * dpiScale_),
            ImGuiCond_FirstUseEver);
        if (!ImGui::Begin(
                "Timeline", nullptr,
                ImGuiWindowFlags_NoScrollbar)) {
            ImGui::End();
            return;
        }
        lumen::EditorSession& editor = application_.session();
        const lumen::EditorStatus& status = editor.status();
        if (ImGui::Button(
                status.simulationPlaying ? "Pause" : "Play")) {
            editor.handleKey("P");
        }
        ImGui::SameLine();
        if (ImGui::Button("Reset")) {
            editor.resetSimulation();
            application_.invalidateRenderFrame();
        }
        ImGui::SameLine();
        constexpr std::array<const char*, 5> rateLabels{
            "0.25x", "0.5x", "1x", "2x", "4x",
        };
        int rate = static_cast<int>(status.playbackRate);
        ImGui::SetNextItemWidth(100.0F * dpiScale_);
        if (ImGui::Combo(
                "##rate", &rate, rateLabels.data(),
                static_cast<int>(rateLabels.size()))) {
            editor.setSimulationRate(
                static_cast<lumen::TimelineRate>(rate));
        }
        const double seconds =
            static_cast<double>(status.playbackTimeNs) / 1'000'000'000.0;
        const double duration = std::max(
            0.001,
            static_cast<double>(status.playbackDurationNs)
                / 1'000'000'000.0);
        float playhead = static_cast<float>(seconds);
        if (ImGui::SliderFloat(
                "Playhead", &playhead, 0.0F,
                static_cast<float>(duration), "%.2f s")) {
            editor.seekSimulation(static_cast<std::int64_t>(
                std::llround(
                    static_cast<double>(playhead)
                    * 1'000'000'000.0)));
            application_.invalidateRenderFrame();
        }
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
        SDL_SetRenderDrawColor(sdlRenderer_, 10, 16, 27, 255);
        SDL_RenderClear(sdlRenderer_);
        ImGui_ImplSDLRenderer3_RenderDrawData(
            ImGui::GetDrawData(), sdlRenderer_);
        SDL_RenderPresent(sdlRenderer_);
    }

#if LUMEN_SDL_HAS_VULKAN
    void switchToPortable(std::string reason) {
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
            running_ = false;
            return;
        }
        SDL_SetWindowMinimumSize(window_, 1000, 650);
        SDL_SetWindowPosition(
            window_, SDL_WINDOWPOS_CENTERED, SDL_WINDOWPOS_CENTERED);
        SDL_ShowWindow(window_);
        SDL_RaiseWindow(window_);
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
        if (!cachedGpuFrame_
            || cachedGpuFrame_->batchVersion != source.version) {
            // Preserve batch capacity across camera updates. Camera-relative
            // vertices change while navigating, but their count usually does
            // not, so rebuilding should not churn host allocations.
            if (!cachedGpuFrame_) cachedGpuFrame_.emplace();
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
                rebuilt.lines.push_back(convert(line.vertices[0]));
                rebuilt.lines.push_back(convert(line.vertices[1]));
            }
        }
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
        return result;
    }
#endif

    void requestOpen() {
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

    void requestSave(bool choosePath) {
        if (!choosePath && !application_.projectPath().empty()) {
            if (!application_.saveProject()) {
                showError(
                    "Could not save layout", application_.lastError());
            } else {
                notification_ = "Layout saved atomically";
            }
            return;
        }
        const char* defaultLocation{};
        {
            std::lock_guard lock(dialog_.mutex);
            if (dialog_.operation != DialogOperation::None) return;
            dialog_.operation = DialogOperation::SaveAs;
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
            if (!application_.openProject(*path)) {
                showError(
                    "Could not open layout", application_.lastError());
            }
        } else if (operation == DialogOperation::SaveAs) {
            if (path->extension() != ".lumenworld") {
                path->replace_extension(".lumenworld");
            }
            if (!application_.saveProjectAs(*path)) {
                showError(
                    "Could not save layout", application_.lastError());
                clearDeferredFileAction();
            } else {
                notification_ = "Layout saved atomically";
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
            "Unsaved Light Engine layout",
            message.c_str(),
            static_cast<int>(buttons.size()),
            buttons.data(),
            nullptr,
        };
        int selected = 0;
        if (!SDL_ShowMessageBox(&data, &selected)) return false;
        if (selected == 0 || selected == -1) return false;
        if (selected == 1) return true;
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
            application_.newDefaultHome();
            break;
        case DeferredFileAction::OpenLayout:
            if (!openPath
                || !application_.openProject(*openPath)) {
                showError(
                    "Could not open layout",
                    openPath
                        ? application_.lastError()
                        : "The selected layout path was lost");
            }
            break;
        case DeferredFileAction::CloseEditor:
            running_ = false;
            break;
        }
    }

    void showError(const char* title, const std::string& message) {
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
    EditorShell shell(parseCommandLine(argc, argv));
    if (!shell.initialize()) return 2;
    return shell.run();
}

#endif
