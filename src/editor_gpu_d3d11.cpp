#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include "editor_gpu_d3d11.hpp"

#include <d3d11.h>
#include <d3dcompiler.h>
#include <dxgi.h>

#include <algorithm>
#include <array>
#include <bit>
#include <cstring>
#include <limits>
#include <string>

namespace lumen::editor_native {
namespace {

template <typename Interface>
void release(Interface*& value) {
    if (value) {
        value->Release();
        value = nullptr;
    }
}

bool forceSoftwareRenderer() {
    std::array<char, 16> value{};
    const DWORD length = GetEnvironmentVariableA(
        "LUMEN_FORCE_SOFTWARE_RENDERER",
        value.data(),
        static_cast<DWORD>(value.size()));
    if (length == 0 || length >= value.size()) return false;
    return value[0] == '1'
        || value[0] == 'Y' || value[0] == 'y'
        || value[0] == 'T' || value[0] == 't';
}

std::string adapterName(ID3D11Device* device) {
    IDXGIDevice* dxgiDevice = nullptr;
    IDXGIAdapter* adapter = nullptr;
    DXGI_ADAPTER_DESC description{};
    if (FAILED(device->QueryInterface(
            IID_IDXGIDevice,
            reinterpret_cast<void**>(&dxgiDevice)))
        || !dxgiDevice
        || FAILED(dxgiDevice->GetAdapter(&adapter))
        || !adapter
        || FAILED(adapter->GetDesc(&description))) {
        release(adapter);
        release(dxgiDevice);
        return "Direct3D 11 hardware";
    }

    const int required = WideCharToMultiByte(
        CP_UTF8, 0, description.Description, -1,
        nullptr, 0, nullptr, nullptr);
    std::string result = "Direct3D 11 hardware";
    if (required > 1) {
        std::string utf8(
            static_cast<std::size_t>(required), '\0');
        WideCharToMultiByte(
            CP_UTF8, 0, description.Description, -1,
            utf8.data(), required, nullptr, nullptr);
        utf8.pop_back();
        result = "Direct3D 11 / " + utf8;
    }
    release(adapter);
    release(dxgiDevice);
    return result;
}

constexpr const char* kVertexShader = R"(
cbuffer Projection : register(b0) {
    float4 projection;
};

struct VertexInput {
    float3 position : POSITION;
    float4 color : COLOR0;
};

struct VertexOutput {
    float4 position : SV_POSITION;
    float4 color : COLOR0;
};

VertexOutput main(VertexInput input) {
    VertexOutput output;
    output.position = float4(
        input.position.x * projection.x,
        input.position.y * projection.y,
        input.position.z * projection.w + projection.z,
        input.position.z);
    output.color = input.color;
    return output;
}
)";

constexpr const char* kPixelShader = R"(
struct PixelInput {
    float4 position : SV_POSITION;
    float4 color : COLOR0;
};

float4 main(PixelInput input) : SV_TARGET {
    return input.color;
}
)";

} // namespace

class D3d11EditorRenderer::Implementation {
public:
    ~Implementation() {
        reset();
    }

    [[nodiscard]] bool render(
        HWND window,
        int width,
        int height,
        const GpuViewportFrame& frame) {
        if (forceSoftwareRenderer()) {
            backendName_ = "Software / GDI (forced)";
            return false;
        }
        if (width <= 0 || height <= 0
            || frame.viewport.right <= frame.viewport.left
            || frame.viewport.bottom <= frame.viewport.top
            || frame.horizontalTangent <= 0.0F
            || frame.verticalTangent <= 0.0F
            || frame.nearM <= 0.0F
            || frame.farM <= frame.nearM) {
            return false;
        }
        if ((!device_ || window_ != window)
            && !initialize(window, width, height)) {
            return false;
        }
        if ((width_ != width || height_ != height)
            && !resize(width, height)) {
            resetForFailure("Software / GDI (GPU resize failed)");
            return false;
        }

        const std::size_t triangleCount = frame.triangles.size();
        const std::size_t lineCount = frame.lines.size();
        if (triangleCount > std::numeric_limits<UINT>::max()
            || lineCount > std::numeric_limits<UINT>::max()
            || triangleCount + lineCount
                > std::numeric_limits<UINT>::max()) {
            return false;
        }
        const std::size_t vertexCount = triangleCount + lineCount;
        const bool uploadRequired =
            frame.batchVersion == 0
            || frame.batchVersion != uploadedBatchVersion_;
        if (uploadRequired) {
            if (vertexCount > 0 && !upload(frame)) {
                resetForFailure(
                    "Software / GDI (GPU upload failed)");
                return false;
            }
            uploadedBatchVersion_ = frame.batchVersion;
        }

        constexpr std::array<float, 4> clear{
            10.0F / 255.0F,
            16.0F / 255.0F,
            27.0F / 255.0F,
            1.0F,
        };
        context_->OMSetRenderTargets(1, &renderTarget_, depthView_);
        context_->ClearRenderTargetView(renderTarget_, clear.data());
        context_->ClearDepthStencilView(
            depthView_, D3D11_CLEAR_DEPTH, 1.0F, 0);

        D3D11_VIEWPORT viewport{};
        viewport.TopLeftX =
            static_cast<float>(frame.viewport.left);
        viewport.TopLeftY =
            static_cast<float>(frame.viewport.top);
        viewport.Width = static_cast<float>(
            frame.viewport.right - frame.viewport.left);
        viewport.Height = static_cast<float>(
            frame.viewport.bottom - frame.viewport.top);
        viewport.MinDepth = 0.0F;
        viewport.MaxDepth = 1.0F;
        context_->RSSetViewports(1, &viewport);

        const float ratio =
            frame.farM / (frame.farM - frame.nearM);
        const std::array<float, 4> projection{
            1.0F / frame.horizontalTangent,
            1.0F / frame.verticalTangent,
            -frame.nearM * ratio,
            ratio,
        };
        context_->UpdateSubresource(
            projectionBuffer_, 0, nullptr,
            projection.data(), 0, 0);

        const UINT stride = sizeof(GpuVertex);
        const UINT offset = 0;
        context_->IASetVertexBuffers(
            0, 1, &vertexBuffer_, &stride, &offset);
        context_->IASetInputLayout(inputLayout_);
        context_->VSSetShader(vertexShader_, nullptr, 0);
        context_->VSSetConstantBuffers(
            0, 1, &projectionBuffer_);
        context_->PSSetShader(pixelShader_, nullptr, 0);
        context_->OMSetDepthStencilState(depthState_, 0);
        context_->RSSetState(rasterizerState_);

        // Submit the one-pixel working grid first. Opaque triangles then win
        // equal-depth tests, matching the editor's background-grid contract.
        if (lineCount > 0) {
            context_->IASetPrimitiveTopology(
                D3D11_PRIMITIVE_TOPOLOGY_LINELIST);
            context_->Draw(
                static_cast<UINT>(lineCount),
                static_cast<UINT>(triangleCount));
        }
        if (triangleCount > 0) {
            context_->IASetPrimitiveTopology(
                D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
            context_->Draw(
                static_cast<UINT>(triangleCount), 0);
        }
        return true;
    }

    [[nodiscard]] HDC acquireOverlayDc() {
        if (!surface_ || overlayDc_) return nullptr;
        if (FAILED(surface_->GetDC(FALSE, &overlayDc_))) {
            overlayDc_ = nullptr;
        }
        return overlayDc_;
    }

    void releaseOverlayDc() {
        if (!surface_ || !overlayDc_) return;
        surface_->ReleaseDC(nullptr);
        overlayDc_ = nullptr;
    }

    [[nodiscard]] bool present() {
        if (!swapChain_ || overlayDc_) return false;
        const HRESULT result = swapChain_->Present(1, 0);
        if (result == DXGI_ERROR_DEVICE_REMOVED
            || result == DXGI_ERROR_DEVICE_RESET) {
            resetForFailure("Software / GDI (GPU device lost)");
            return false;
        }
        if (FAILED(result)) {
            resetForFailure("Software / GDI (GPU present failed)");
            return false;
        }
        return true;
    }

    void reset() {
        releaseOverlayDc();
        if (context_) {
            context_->OMSetRenderTargets(0, nullptr, nullptr);
            context_->ClearState();
            context_->Flush();
        }
        release(vertexBuffer_);
        release(projectionBuffer_);
        release(depthState_);
        release(rasterizerState_);
        release(inputLayout_);
        release(pixelShader_);
        release(vertexShader_);
        release(surface_);
        release(depthView_);
        release(depthTexture_);
        release(renderTarget_);
        release(swapChain_);
        release(context_);
        release(device_);
        window_ = nullptr;
        width_ = 0;
        height_ = 0;
        vertexCapacity_ = 0;
        uploadedBatchVersion_ = 0;
        backendName_ = "Software / GDI";
    }

    [[nodiscard]] bool hardwareActive() const {
        return device_ && swapChain_;
    }

    [[nodiscard]] const std::string& backendName() const {
        return backendName_;
    }

private:
    HWND window_{};
    int width_{};
    int height_{};
    ID3D11Device* device_{};
    ID3D11DeviceContext* context_{};
    IDXGISwapChain* swapChain_{};
    ID3D11RenderTargetView* renderTarget_{};
    ID3D11Texture2D* depthTexture_{};
    ID3D11DepthStencilView* depthView_{};
    IDXGISurface1* surface_{};
    ID3D11VertexShader* vertexShader_{};
    ID3D11PixelShader* pixelShader_{};
    ID3D11InputLayout* inputLayout_{};
    ID3D11RasterizerState* rasterizerState_{};
    ID3D11DepthStencilState* depthState_{};
    ID3D11Buffer* projectionBuffer_{};
    ID3D11Buffer* vertexBuffer_{};
    std::size_t vertexCapacity_{};
    std::uint64_t uploadedBatchVersion_{};
    HDC overlayDc_{};
    std::string backendName_{"Software / GDI"};

    [[nodiscard]] bool initialize(
        HWND window,
        int width,
        int height) {
        reset();

        DXGI_SWAP_CHAIN_DESC swapDescription{};
        swapDescription.BufferDesc.Width =
            static_cast<UINT>(width);
        swapDescription.BufferDesc.Height =
            static_cast<UINT>(height);
        swapDescription.BufferDesc.Format =
            DXGI_FORMAT_B8G8R8A8_UNORM;
        swapDescription.SampleDesc.Count = 1;
        swapDescription.BufferUsage =
            DXGI_USAGE_RENDER_TARGET_OUTPUT;
        swapDescription.BufferCount = 2;
        swapDescription.OutputWindow = window;
        swapDescription.Windowed = TRUE;
        swapDescription.SwapEffect =
            DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL;
        swapDescription.Flags =
            DXGI_SWAP_CHAIN_FLAG_GDI_COMPATIBLE;

        constexpr std::array<D3D_FEATURE_LEVEL, 3> featureLevels{
            D3D_FEATURE_LEVEL_11_0,
            D3D_FEATURE_LEVEL_10_1,
            D3D_FEATURE_LEVEL_10_0,
        };
        D3D_FEATURE_LEVEL selectedLevel{};
        const HRESULT created = D3D11CreateDeviceAndSwapChain(
            nullptr,
            D3D_DRIVER_TYPE_HARDWARE,
            nullptr,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            featureLevels.data(),
            static_cast<UINT>(featureLevels.size()),
            D3D11_SDK_VERSION,
            &swapDescription,
            &swapChain_,
            &device_,
            &selectedLevel,
            &context_);
        static_cast<void>(selectedLevel);
        if (FAILED(created)) {
            resetForFailure(
                "Software / GDI (no Direct3D hardware)");
            return false;
        }
        window_ = window;
        width_ = width;
        height_ = height;
        backendName_ = adapterName(device_);

        if (!createTargets()
            || !createPipeline()) {
            resetForFailure(
                "Software / GDI (GPU setup failed)");
            return false;
        }
        return true;
    }

    [[nodiscard]] bool createTargets() {
        ID3D11Texture2D* backBuffer = nullptr;
        if (FAILED(swapChain_->GetBuffer(
                0, IID_ID3D11Texture2D,
                reinterpret_cast<void**>(&backBuffer)))
            || !backBuffer) {
            return false;
        }
        const HRESULT targetResult =
            device_->CreateRenderTargetView(
                backBuffer, nullptr, &renderTarget_);
        const HRESULT surfaceResult =
            backBuffer->QueryInterface(
                IID_IDXGISurface1,
                reinterpret_cast<void**>(&surface_));
        release(backBuffer);
        if (FAILED(targetResult)
            || FAILED(surfaceResult)) {
            return false;
        }

        D3D11_TEXTURE2D_DESC depthDescription{};
        depthDescription.Width = static_cast<UINT>(width_);
        depthDescription.Height = static_cast<UINT>(height_);
        depthDescription.MipLevels = 1;
        depthDescription.ArraySize = 1;
        depthDescription.Format = DXGI_FORMAT_D24_UNORM_S8_UINT;
        depthDescription.SampleDesc.Count = 1;
        depthDescription.Usage = D3D11_USAGE_DEFAULT;
        depthDescription.BindFlags =
            D3D11_BIND_DEPTH_STENCIL;
        if (FAILED(device_->CreateTexture2D(
                &depthDescription, nullptr, &depthTexture_))
            || FAILED(device_->CreateDepthStencilView(
                depthTexture_, nullptr, &depthView_))) {
            return false;
        }
        return true;
    }

    [[nodiscard]] bool createPipeline() {
        ID3DBlob* vertexBytecode = nullptr;
        ID3DBlob* pixelBytecode = nullptr;
        ID3DBlob* errors = nullptr;
        HRESULT result = D3DCompile(
            kVertexShader, std::strlen(kVertexShader),
            "editor_gpu_vertex", nullptr, nullptr,
            "main", "vs_4_0",
            D3DCOMPILE_ENABLE_STRICTNESS, 0,
            &vertexBytecode, &errors);
        release(errors);
        if (FAILED(result) || !vertexBytecode) {
            release(vertexBytecode);
            return false;
        }
        result = D3DCompile(
            kPixelShader, std::strlen(kPixelShader),
            "editor_gpu_pixel", nullptr, nullptr,
            "main", "ps_4_0",
            D3DCOMPILE_ENABLE_STRICTNESS, 0,
            &pixelBytecode, &errors);
        release(errors);
        if (FAILED(result) || !pixelBytecode) {
            release(vertexBytecode);
            release(pixelBytecode);
            return false;
        }

        result = device_->CreateVertexShader(
            vertexBytecode->GetBufferPointer(),
            vertexBytecode->GetBufferSize(),
            nullptr, &vertexShader_);
        if (SUCCEEDED(result)) {
            result = device_->CreatePixelShader(
                pixelBytecode->GetBufferPointer(),
                pixelBytecode->GetBufferSize(),
                nullptr, &pixelShader_);
        }
        constexpr std::array<D3D11_INPUT_ELEMENT_DESC, 2> layout{{
            {
                "POSITION", 0, DXGI_FORMAT_R32G32B32_FLOAT,
                0, 0, D3D11_INPUT_PER_VERTEX_DATA, 0,
            },
            {
                "COLOR", 0, DXGI_FORMAT_R32G32B32A32_FLOAT,
                0, 12, D3D11_INPUT_PER_VERTEX_DATA, 0,
            },
        }};
        if (SUCCEEDED(result)) {
            result = device_->CreateInputLayout(
                layout.data(),
                static_cast<UINT>(layout.size()),
                vertexBytecode->GetBufferPointer(),
                vertexBytecode->GetBufferSize(),
                &inputLayout_);
        }
        release(vertexBytecode);
        release(pixelBytecode);
        if (FAILED(result)) return false;

        D3D11_RASTERIZER_DESC rasterizerDescription{};
        rasterizerDescription.FillMode = D3D11_FILL_SOLID;
        rasterizerDescription.CullMode = D3D11_CULL_NONE;
        rasterizerDescription.DepthClipEnable = TRUE;
        rasterizerDescription.AntialiasedLineEnable = TRUE;
        if (FAILED(device_->CreateRasterizerState(
                &rasterizerDescription,
                &rasterizerState_))) {
            return false;
        }

        D3D11_DEPTH_STENCIL_DESC depthDescription{};
        depthDescription.DepthEnable = TRUE;
        depthDescription.DepthWriteMask =
            D3D11_DEPTH_WRITE_MASK_ALL;
        depthDescription.DepthFunc =
            D3D11_COMPARISON_LESS_EQUAL;
        if (FAILED(device_->CreateDepthStencilState(
                &depthDescription, &depthState_))) {
            return false;
        }

        D3D11_BUFFER_DESC constantDescription{};
        constantDescription.ByteWidth = 16;
        constantDescription.Usage = D3D11_USAGE_DEFAULT;
        constantDescription.BindFlags =
            D3D11_BIND_CONSTANT_BUFFER;
        return SUCCEEDED(device_->CreateBuffer(
            &constantDescription, nullptr,
            &projectionBuffer_));
    }

    [[nodiscard]] bool resize(int width, int height) {
        releaseOverlayDc();
        context_->OMSetRenderTargets(0, nullptr, nullptr);
        release(surface_);
        release(depthView_);
        release(depthTexture_);
        release(renderTarget_);
        const HRESULT result = swapChain_->ResizeBuffers(
            2,
            static_cast<UINT>(width),
            static_cast<UINT>(height),
            DXGI_FORMAT_B8G8R8A8_UNORM,
            DXGI_SWAP_CHAIN_FLAG_GDI_COMPATIBLE);
        if (FAILED(result)) return false;
        width_ = width;
        height_ = height;
        return createTargets();
    }

    [[nodiscard]] bool upload(
        const GpuViewportFrame& frame) {
        const std::size_t wanted =
            frame.triangles.size() + frame.lines.size();
        if (wanted > vertexCapacity_) {
            release(vertexBuffer_);
            std::size_t capacity = std::max<std::size_t>(4096, wanted);
            capacity = std::bit_ceil(capacity);
            if (capacity
                > std::numeric_limits<UINT>::max()
                    / sizeof(GpuVertex)) {
                return false;
            }
            D3D11_BUFFER_DESC description{};
            description.ByteWidth = static_cast<UINT>(
                capacity * sizeof(GpuVertex));
            description.Usage = D3D11_USAGE_DYNAMIC;
            description.BindFlags =
                D3D11_BIND_VERTEX_BUFFER;
            description.CPUAccessFlags =
                D3D11_CPU_ACCESS_WRITE;
            if (FAILED(device_->CreateBuffer(
                    &description, nullptr,
                    &vertexBuffer_))) {
                return false;
            }
            vertexCapacity_ = capacity;
        }

        D3D11_MAPPED_SUBRESOURCE mapped{};
        if (FAILED(context_->Map(
                vertexBuffer_, 0,
                D3D11_MAP_WRITE_DISCARD, 0,
                &mapped))) {
            return false;
        }
        auto* destination =
            static_cast<GpuVertex*>(mapped.pData);
        if (!frame.triangles.empty()) {
            std::memcpy(
                destination,
                frame.triangles.data(),
                frame.triangles.size() * sizeof(GpuVertex));
            destination += frame.triangles.size();
        }
        if (!frame.lines.empty()) {
            std::memcpy(
                destination,
                frame.lines.data(),
                frame.lines.size() * sizeof(GpuVertex));
        }
        context_->Unmap(vertexBuffer_, 0);
        return true;
    }

    void resetForFailure(std::string message) {
        reset();
        backendName_ = std::move(message);
    }
};

D3d11EditorRenderer::D3d11EditorRenderer()
    : implementation_(std::make_unique<Implementation>()) {}

D3d11EditorRenderer::~D3d11EditorRenderer() = default;

bool D3d11EditorRenderer::render(
    HWND window,
    int width,
    int height,
    const GpuViewportFrame& frame) {
    return implementation_->render(
        window, width, height, frame);
}

HDC D3d11EditorRenderer::acquireOverlayDc() {
    return implementation_->acquireOverlayDc();
}

void D3d11EditorRenderer::releaseOverlayDc() {
    implementation_->releaseOverlayDc();
}

bool D3d11EditorRenderer::present() {
    return implementation_->present();
}

void D3d11EditorRenderer::reset() {
    implementation_->reset();
}

bool D3d11EditorRenderer::hardwareActive() const {
    return implementation_->hardwareActive();
}

const std::string& D3d11EditorRenderer::backendName() const {
    return implementation_->backendName();
}

} // namespace lumen::editor_native
