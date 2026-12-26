#pragma once

#include <array>
#include <cstdint>
#include <memory>
#include <vector>

namespace lumen {

// Positions use the same camera basis and rounding as ordinary uploaded
// vertices. RGBA occupies one word, red in the low byte. The shader selects
// six faces and one outline in box_topology order. The last word pads the
// second four-component input.
struct EditorVoxelInstance {
    std::array<std::array<float, 3>, 8> corners;
    std::array<std::uint32_t, 8> colors{};
};

static_assert(sizeof(EditorVoxelInstance) == 128);
using EditorVoxelBatch = std::shared_ptr<const std::vector<EditorVoxelInstance>>;

} // namespace lumen
