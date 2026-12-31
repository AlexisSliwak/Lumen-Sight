#pragma once

#include "lumen/editor_app.hpp"
#include "lumen/editor_renderer.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <numbers>
#include <utility>
#include <vector>

namespace lumen::detail {

// One builder belongs to one editor. It reuses conversion buffers between
// changed batches and refreshes the projection for every viewport.
class EditorBatchBuilder {
public:
    [[nodiscard]] const EditorRenderFrame& prepare(
        const EditorSceneFrame& source, EditorViewport viewport) {
        const auto horizontal = static_cast<float>(std::tan(
            source.camera.horizontalFovDegrees * std::numbers::pi / 360.0));
        const auto vertical = horizontal * static_cast<float>(std::max(1, viewport.height))
            / static_cast<float>(std::max(1, viewport.width));
        const auto nearM = static_cast<float>(source.camera.nearM);
        const auto farM = static_cast<float>(source.camera.farM);
        auto& rebuilt = frame_;
        rebuilt.viewport = viewport;
        const EditorCameraBasis basis =
            cameraBasis(source.camera);
        const Vec3 anchorDelta = source.voxelAnchor - source.camera.position;
        const std::array<float, 12> voxelTransform{
            static_cast<float>(basis.right.x),
            static_cast<float>(basis.right.y),
            static_cast<float>(basis.right.z),
            static_cast<float>(anchorDelta.x),
            static_cast<float>(basis.up.x),
            static_cast<float>(basis.up.y),
            static_cast<float>(basis.up.z),
            static_cast<float>(anchorDelta.y),
            static_cast<float>(basis.forward.x),
            static_cast<float>(basis.forward.y),
            static_cast<float>(basis.forward.z),
            static_cast<float>(anchorDelta.z),
        };
        const bool geometryChanged = !rebuilt.batchVersion
            || sourceVersion_ != source.vertexBatchVersion;
        if (!geometryChanged && rebuilt.nearM == nearM && rebuilt.farM == farM
            && rebuilt.horizontalTangent == horizontal && rebuilt.verticalTangent == vertical
            && rebuilt.voxelViewTransform == voxelTransform) {
            return rebuilt;
        }

        // Clipped lines depend on the projection. Keep sorted triangles and
        // compact voxel instances when only the projection changes.
        rebuilt.batchVersion = 0;
        rebuilt.horizontalTangent = horizontal;
        rebuilt.verticalTangent = vertical;
        rebuilt.nearM = nearM;
        rebuilt.farM = farM;
        rebuilt.voxelViewTransform = voxelTransform;
        const auto convert =
            [&](const EditorSceneVertex& vertex) {
                const Vec3 relative{
                    vertex.x, vertex.y, vertex.z,
                };
                constexpr float colorScale = 1.0F / 255.0F;
                return EditorRenderVertex{
                    static_cast<float>(
                        dot(relative, basis.right)),
                    static_cast<float>(
                        dot(relative, basis.up)),
                    static_cast<float>(
                        dot(relative, basis.forward)),
                    static_cast<float>(vertex.color.r) * colorScale,
                    static_cast<float>(vertex.color.g) * colorScale,
                    static_cast<float>(vertex.color.b) * colorScale,
                    static_cast<float>(vertex.color.a) * colorScale,
                };
            };
        if (geometryChanged) {
            rebuilt.voxelInstances = source.voxelInstances;
            rebuilt.voxelBatchVersion = source.voxelBatchVersion;
            rebuilt.triangles.clear();
            rebuilt.translucentTriangles.clear();
            const auto isTranslucent = [](const EditorSceneTriangle& triangle) {
                return std::any_of(
                    triangle.vertices.begin(), triangle.vertices.end(),
                    [](const EditorSceneVertex& vertex) {
                        return vertex.color.a < 255;
                    });
            };
            const auto translucentCount = static_cast<std::size_t>(std::count_if(
                source.triangles.begin(), source.triangles.end(), isTranslucent));
            // Reserve each partition's actual population: reconstructed worlds
            // are mostly opaque and should not also allocate a full translucent copy.
            rebuilt.triangles.reserve((source.triangles.size() - translucentCount) * 3);
            rebuilt.translucentTriangles.reserve(
                translucentCount * 3);
            rebuilt.lines.reserve(source.lines.size() * 2);
            translucentTriangleOrder_.clear();
            translucentTriangleOrder_.reserve(
                translucentCount);
            for (std::size_t triangleIndex = 0;
                 triangleIndex < source.triangles.size();
                 ++triangleIndex) {
                const EditorSceneTriangle& triangle =
                    source.triangles[triangleIndex];
                if (isTranslucent(triangle)) {
                    float depth = 0.0F;
                    for (const EditorSceneVertex& vertex :
                         triangle.vertices) {
                        depth += static_cast<float>(dot(
                            Vec3{vertex.x, vertex.y, vertex.z}, basis.forward));
                    }
                    translucentTriangleOrder_.emplace_back(
                        depth / 3.0F, triangleIndex);
                    continue;
                }
                for (const EditorSceneVertex& vertex :
                     triangle.vertices) {
                    rebuilt.triangles.push_back(convert(vertex));
                }
            }
            // Preserve source order at equal depth without a second triangle buffer.
            std::sort(
                translucentTriangleOrder_.begin(),
                translucentTriangleOrder_.end(),
                [](const auto& left, const auto& right) {
                    return left.first == right.first
                        ? left.second < right.second
                        : left.first > right.first;
                });
            for (const auto& [depth, triangleIndex] :
                 translucentTriangleOrder_) {
                static_cast<void>(depth);
                for (const EditorSceneVertex& vertex :
                     source.triangles[triangleIndex].vertices) {
                    rebuilt.translucentTriangles.push_back(
                        convert(vertex));
                }
            }
        }

        rebuilt.lines.clear();
        rebuilt.gridVertices = 0;
        const auto voxelEnd = source.gridLineCount + source.voxelLineCount;
        for (std::size_t i = 0; i < source.lines.size(); ++i) {
            const auto& line = source.lines[i];
            const auto a = convert(line.vertices[0]);
            const auto b = convert(line.vertices[1]);
            if (i >= source.gridLineCount && i < voxelEnd) {
                // Hardware clips cell edges identically in both voxel representations.
                rebuilt.lines.push_back(a);
                rebuilt.lines.push_back(b);
            } else {
                rebuilt.appendClippedLine(a, b);
            }
            if (source.voxelInstances && i + 1 == source.gridLineCount) {
                rebuilt.gridVertices = rebuilt.lines.size();
            }
        }
        sourceVersion_ = source.vertexBatchVersion;
        rebuilt.batchVersion = sourceVersion_ ? nextBatchVersion_++ : 0;
        return rebuilt;
    }

private:
    std::uint64_t sourceVersion_{};
    std::uint64_t nextBatchVersion_{1};
    EditorRenderFrame frame_;
    std::vector<std::pair<float, std::size_t>> translucentTriangleOrder_;
};

} // namespace lumen::detail
