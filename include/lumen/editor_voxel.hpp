#pragma once

#include <array>
#include <cstdint>
#include <memory>
#include <vector>

namespace lumen {

// Anchor-relative minimum corner and cube edge length, plus packed RGBA
// colors (six faces in box_topology order, one outline, one pad word).
// The vertex shader expands the eight corners and applies the camera view
// transform from push constants, so camera rotation and local movement reuse
// the uploaded GPU instance buffer.
struct EditorVoxelInstance {
    std::array<float, 3> min{};
    float size{};
    std::array<std::uint32_t, 8> colors{};
};

static_assert(sizeof(EditorVoxelInstance) == 48);
using EditorVoxelBatch = std::shared_ptr<const std::vector<EditorVoxelInstance>>;

} // namespace lumen
