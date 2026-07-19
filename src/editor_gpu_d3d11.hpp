#pragma once

#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace lumen::editor_native {

struct GpuVertex {
    float x{};
    float y{};
    float z{};
    float red{};
    float green{};
    float blue{};
    float alpha{1.0F};
};

struct GpuViewportFrame {
    RECT viewport{};
    std::uint64_t batchVersion{};
    float horizontalTangent{1.0F};
    float verticalTangent{1.0F};
    float nearM{0.01F};
    float farM{1000.0F};
    std::vector<GpuVertex> triangles;
    std::vector<GpuVertex> lines;
};

class D3d11EditorRenderer {
public:
    D3d11EditorRenderer();
    ~D3d11EditorRenderer();

    D3d11EditorRenderer(const D3d11EditorRenderer&) = delete;
    D3d11EditorRenderer& operator=(const D3d11EditorRenderer&) = delete;

    [[nodiscard]] bool render(
        HWND window,
        int width,
        int height,
        const GpuViewportFrame& frame);
    [[nodiscard]] HDC acquireOverlayDc();
    void releaseOverlayDc();
    [[nodiscard]] bool present();
    void reset();

    [[nodiscard]] bool hardwareActive() const;
    [[nodiscard]] const std::string& backendName() const;

private:
    class Implementation;
    std::unique_ptr<Implementation> implementation_;
};

} // namespace lumen::editor_native
