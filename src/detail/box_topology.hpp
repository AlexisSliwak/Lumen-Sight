#pragma once

#include <array>
#include <cstddef>
#include <cstdint>

namespace lumen::detail {

// Corner index bits select max X/Y/Z respectively, otherwise min.
inline constexpr std::array<std::array<std::uint16_t, 2>, 12> boxEdges{{
    {0, 1}, {0, 2}, {0, 4}, {1, 3}, {1, 5}, {2, 3},
    {2, 6}, {3, 7}, {4, 5}, {4, 6}, {5, 7}, {6, 7},
}};
inline constexpr std::array<std::array<std::uint16_t, 4>, 6> boxFaces{{
    {0, 2, 6, 4}, {1, 5, 7, 3}, {0, 4, 5, 1},
    {2, 3, 7, 6}, {0, 1, 3, 2}, {4, 6, 7, 5},
}};

// One immutable index block serves every voxel. Each 16-bit index names
// the corner in its low three bits and the face or edge color above them.
inline constexpr auto voxelIndices = [] {
    std::array<std::uint16_t, 60> indices{};
    std::size_t next{};
    for (std::size_t side = 0; side < boxFaces.size(); ++side) {
        for (const auto vertex : {0U, 1U, 2U, 0U, 2U, 3U}) {
            indices[next++] = static_cast<std::uint16_t>(side * 8U + boxFaces[side][vertex]);
        }
    }
    for (const auto& edge : boxEdges) {
        for (const auto corner : edge) {
            indices[next++] = static_cast<std::uint16_t>(6U * 8U + corner);
        }
    }
    return indices;
}();
static_assert(sizeof(voxelIndices) == 120);

} // namespace lumen::detail
