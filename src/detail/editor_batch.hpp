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
        if (source.vertexBatchVersion == 0
            || frame_.batchVersion != source.vertexBatchVersion) {
            // Preserve capacity while navigating. Publish the version only
            // after conversion and translucent sorting have both succeeded.
            EditorRenderFrame& rebuilt = frame_;
            rebuilt.batchVersion = 0;
            rebuilt.voxelInstances = source.voxelInstances;
            rebuilt.voxelBatchVersion = source.voxelBatchVersion;
            rebuilt.gridVertices = source.voxelInstances ? source.gridLineCount * 2 : 0;
            rebuilt.triangles.clear();
            rebuilt.translucentTriangles.clear();
            rebuilt.lines.clear();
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
            const EditorCameraBasis basis =
                cameraBasis(source.camera);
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
                        depth += convert(vertex).z;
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
            for (const EditorSceneLine& line : source.lines) {
                rebuilt.lines.push_back(convert(line.vertices[0]));
                rebuilt.lines.push_back(convert(line.vertices[1]));
            }
            rebuilt.batchVersion = source.vertexBatchVersion;
        }
        EditorRenderFrame& result = frame_;
        result.nearM = static_cast<float>(source.camera.nearM);
        result.farM = static_cast<float>(source.camera.farM);
        result.viewport = viewport;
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

private:
    EditorRenderFrame frame_;
    std::vector<std::pair<float, std::size_t>> translucentTriangleOrder_;
};

} // namespace lumen::detail
