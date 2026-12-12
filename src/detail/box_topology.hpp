#pragma once

#include <array>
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

} // namespace lumen::detail
