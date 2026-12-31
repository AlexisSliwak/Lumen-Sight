#include "lumen/editor_renderer.hpp"
#include "shaders/embedded_spirv.hpp"

#if defined(LUMEN_ENABLE_VULKAN_EDITOR) && LUMEN_ENABLE_VULKAN_EDITOR

#include "detail/box_topology.hpp"
#include "detail/environment.hpp"

#define VK_NO_PROTOTYPES
#define VOLK_NAMESPACE
#define VOLK_IMPLEMENTATION
#include <volk.h>

#if defined(__GNUC__) || defined(__clang__)
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wmissing-field-initializers"
#pragma GCC diagnostic ignored "-Wunused-parameter"
#pragma GCC diagnostic ignored "-Wunused-variable"
#endif
#define VMA_IMPLEMENTATION
#define VMA_STATIC_VULKAN_FUNCTIONS 0
#define VMA_DYNAMIC_VULKAN_FUNCTIONS 1
#include <vk_mem_alloc.h>
#if defined(__GNUC__) || defined(__clang__)
#pragma GCC diagnostic pop
// Vulkan structure initialization convention is zero-initialization followed
// by assigning sType. GCC's aggregate warning treats that idiom as partial.
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wmissing-field-initializers"
#endif

#include <SDL3/SDL.h>
#include <SDL3/SDL_vulkan.h>

#include <algorithm>
#include <array>
#include <bit>
#include <chrono>
#include <cmath>
#include <cstddef>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <limits>
#include <memory>
#include <optional>
#include <set>
#include <sstream>
#include <string_view>
#include <type_traits>
#include <utility>
#include <vector>

namespace lumen::editor_renderer_detail {
namespace {

constexpr std::uint32_t kMinimumVulkanVersion = VK_API_VERSION_1_1;
constexpr std::uint64_t kFenceTimeoutNs =
    std::numeric_limits<std::uint64_t>::max();

[[nodiscard]] std::string vkResultName(VkResult result) {
    switch (result) {
    case VK_SUCCESS: return "success";
    case VK_NOT_READY: return "not ready";
    case VK_TIMEOUT: return "timeout";
    case VK_EVENT_SET: return "event set";
    case VK_EVENT_RESET: return "event reset";
    case VK_INCOMPLETE: return "incomplete";
    case VK_ERROR_OUT_OF_HOST_MEMORY: return "out of host memory";
    case VK_ERROR_OUT_OF_DEVICE_MEMORY: return "out of device memory";
    case VK_ERROR_INITIALIZATION_FAILED: return "initialization failed";
    case VK_ERROR_DEVICE_LOST: return "device lost";
    case VK_ERROR_MEMORY_MAP_FAILED: return "memory map failed";
    case VK_ERROR_LAYER_NOT_PRESENT: return "layer not present";
    case VK_ERROR_EXTENSION_NOT_PRESENT: return "extension not present";
    case VK_ERROR_FEATURE_NOT_PRESENT: return "feature not present";
    case VK_ERROR_INCOMPATIBLE_DRIVER: return "incompatible driver";
    case VK_ERROR_TOO_MANY_OBJECTS: return "too many objects";
    case VK_ERROR_FORMAT_NOT_SUPPORTED: return "format not supported";
    case VK_ERROR_SURFACE_LOST_KHR: return "surface lost";
    case VK_ERROR_NATIVE_WINDOW_IN_USE_KHR:
        return "native window already in use";
    case VK_SUBOPTIMAL_KHR: return "swap chain suboptimal";
    case VK_ERROR_OUT_OF_DATE_KHR: return "swap chain out of date";
    default:
        return "Vulkan error " + std::to_string(
            static_cast<std::int32_t>(result));
    }
}

[[nodiscard]] bool vkFailed(
    VkResult result,
    std::string_view operation,
    std::string& error) {
    if (result == VK_SUCCESS) return false;
    error = std::string(operation) + ": " + vkResultName(result);
    return true;
}

[[nodiscard]] std::string uuidString(
    const std::uint8_t* uuid,
    std::size_t size) {
    std::ostringstream stream;
    stream << std::hex << std::setfill('0');
    for (std::size_t index = 0; index < size; ++index) {
        if (index == 4 || index == 6
            || index == 8 || index == 10) {
            stream << '-';
        }
        stream << std::setw(2)
               << static_cast<unsigned>(uuid[index]);
    }
    return stream.str();
}

[[nodiscard]] std::string versionString(std::uint32_t version) {
    return std::to_string(VK_API_VERSION_MAJOR(version))
        + "." + std::to_string(VK_API_VERSION_MINOR(version))
        + "." + std::to_string(VK_API_VERSION_PATCH(version));
}

[[nodiscard]] bool hasName(
    const std::vector<VkExtensionProperties>& properties,
    std::string_view wanted) {
    return std::any_of(
        properties.begin(), properties.end(),
        [&](const VkExtensionProperties& property) {
            return wanted == property.extensionName;
        });
}

[[nodiscard]] bool hasLayer(
    const std::vector<VkLayerProperties>& properties,
    std::string_view wanted) {
    return std::any_of(
        properties.begin(), properties.end(),
        [&](const VkLayerProperties& property) {
            return wanted == property.layerName;
        });
}

[[nodiscard]] std::vector<std::uint32_t> readSpirv(
    const std::filesystem::path& path,
    std::string& error) {
    std::ifstream input(path, std::ios::binary | std::ios::ate);
    if (!input) {
        const auto embedded =
            embedded_shaders::find(path.filename().string());
        if (!embedded.empty()) {
            return {embedded.begin(), embedded.end()};
        }
        error = "Unable to open shader " + path.string();
        return {};
    }
    const std::streamoff length = input.tellg();
    if (length <= 0
        || length % static_cast<std::streamoff>(
            sizeof(std::uint32_t)) != 0) {
        error = "Invalid SPIR-V byte length in " + path.string();
        return {};
    }
    if (static_cast<std::uint64_t>(length)
        > static_cast<std::uint64_t>(
            std::numeric_limits<std::size_t>::max())) {
        error = "Shader is too large: " + path.string();
        return {};
    }
    std::vector<std::uint32_t> words(
        static_cast<std::size_t>(length)
            / sizeof(std::uint32_t));
    input.seekg(0, std::ios::beg);
    input.read(
        reinterpret_cast<char*>(words.data()),
        length);
    if (!input) {
        error = "Unable to read shader " + path.string();
        return {};
    }
    return words;
}

[[nodiscard]] std::filesystem::path shaderPath(
    const EditorRendererCreateInfo& createInfo,
    std::string_view filename) {
    if (!createInfo.shaderDirectory.empty()) {
        return std::filesystem::path(createInfo.shaderDirectory)
            / filename;
    }
    const char* base = SDL_GetBasePath();
    return std::filesystem::path(base ? base : "")
        / "shaders" / filename;
}

VKAPI_ATTR VkBool32 VKAPI_CALL debugCallback(
    VkDebugUtilsMessageSeverityFlagBitsEXT severity,
    VkDebugUtilsMessageTypeFlagsEXT,
    const VkDebugUtilsMessengerCallbackDataEXT* data,
    void*) {
    if (severity >= VK_DEBUG_UTILS_MESSAGE_SEVERITY_WARNING_BIT_EXT
        && data && data->pMessage) {
        SDL_LogWarn(
            SDL_LOG_CATEGORY_RENDER,
            "Vulkan validation: %s",
            data->pMessage);
    }
    return VK_FALSE;
}

[[nodiscard]] GraphicsAdapterType adapterType(
    VkPhysicalDeviceType type) {
    switch (type) {
    case VK_PHYSICAL_DEVICE_TYPE_DISCRETE_GPU:
        return GraphicsAdapterType::Discrete;
    case VK_PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU:
        return GraphicsAdapterType::Integrated;
    case VK_PHYSICAL_DEVICE_TYPE_VIRTUAL_GPU:
        return GraphicsAdapterType::Virtual;
    case VK_PHYSICAL_DEVICE_TYPE_CPU:
        return GraphicsAdapterType::Cpu;
    default:
        return GraphicsAdapterType::Other;
    }
}

[[nodiscard]] std::uint64_t deviceLocalBytes(
    const VkPhysicalDeviceMemoryProperties& memory) {
    std::uint64_t bytes = 0;
    for (std::uint32_t index = 0;
         index < memory.memoryHeapCount; ++index) {
        if ((memory.memoryHeaps[index].flags
             & VK_MEMORY_HEAP_DEVICE_LOCAL_BIT) != 0) {
            const std::uint64_t heap =
                memory.memoryHeaps[index].size;
            if (bytes > std::numeric_limits<std::uint64_t>::max()
                    - heap) {
                return std::numeric_limits<std::uint64_t>::max();
            }
            bytes += heap;
        }
    }
    return bytes;
}

[[nodiscard]] std::vector<GraphicsPresentation>
supportedPresentations(
    const std::vector<VkPresentModeKHR>& modes) {
    std::vector<GraphicsPresentation> result{
        GraphicsPresentation::VSync,
    };
    if (std::find(
            modes.begin(), modes.end(),
            VK_PRESENT_MODE_MAILBOX_KHR) != modes.end()) {
        result.push_back(GraphicsPresentation::LowLatency);
    }
    if (std::find(
            modes.begin(), modes.end(),
            VK_PRESENT_MODE_IMMEDIATE_KHR) != modes.end()) {
        result.push_back(GraphicsPresentation::Uncapped);
    }
    return result;
}

[[nodiscard]] std::vector<std::uint32_t> supportedSampleCounts(
    const VkPhysicalDeviceProperties& properties) {
    const VkSampleCountFlags common =
        properties.limits.framebufferColorSampleCounts
        & properties.limits.framebufferDepthSampleCounts;
    std::vector<std::uint32_t> counts{1};
    for (const auto& [flag, count] :
         std::array<std::pair<VkSampleCountFlagBits, std::uint32_t>, 3>{{
             {VK_SAMPLE_COUNT_2_BIT, 2},
             {VK_SAMPLE_COUNT_4_BIT, 4},
             {VK_SAMPLE_COUNT_8_BIT, 8},
         }}) {
        if ((common & flag) != 0) counts.push_back(count);
    }
    return counts;
}

[[nodiscard]] VkSampleCountFlagBits sampleCount(
    std::uint32_t samples) {
    switch (samples) {
    case 8: return VK_SAMPLE_COUNT_8_BIT;
    case 4: return VK_SAMPLE_COUNT_4_BIT;
    case 2: return VK_SAMPLE_COUNT_2_BIT;
    default: return VK_SAMPLE_COUNT_1_BIT;
    }
}

[[nodiscard]] VkRect2D clippedViewportRect(
    const EditorViewport& viewport,
    std::uint32_t targetWidth,
    std::uint32_t targetHeight) {
    const std::int64_t rawLeft = viewport.x;
    const std::int64_t rawTop = viewport.y;
    const std::int64_t rawRight =
        rawLeft + static_cast<std::int64_t>(viewport.width);
    const std::int64_t rawBottom =
        rawTop + static_cast<std::int64_t>(viewport.height);
    const std::int64_t left = std::clamp<std::int64_t>(
        rawLeft, 0, targetWidth);
    const std::int64_t top = std::clamp<std::int64_t>(
        rawTop, 0, targetHeight);
    const std::int64_t right = std::clamp<std::int64_t>(
        rawRight, left, targetWidth);
    const std::int64_t bottom = std::clamp<std::int64_t>(
        rawBottom, top, targetHeight);
    return {
        {
            static_cast<std::int32_t>(left),
            static_cast<std::int32_t>(top),
        },
        {
            static_cast<std::uint32_t>(right - left),
            static_cast<std::uint32_t>(bottom - top),
        },
    };
}

[[nodiscard]] std::uintptr_t handleBits(auto handle) {
    using Handle = decltype(handle);
    if constexpr (std::is_pointer_v<Handle>) {
        return reinterpret_cast<std::uintptr_t>(handle);
    } else {
        return static_cast<std::uintptr_t>(handle);
    }
}

struct ImageResource {
    VkImage image{VK_NULL_HANDLE};
    VmaAllocation allocation{};
    VkImageView view{VK_NULL_HANDLE};
};

struct BufferResource {
    VkBuffer buffer{VK_NULL_HANDLE};
    VmaAllocation allocation{};
    void* mapped{};
    VkDeviceSize capacityBytes{};
};

struct FrameResources {
    VkCommandPool commandPool{VK_NULL_HANDLE};
    VkCommandBuffer commandBuffer{VK_NULL_HANDLE};
    VkFence fence{VK_NULL_HANDLE};
    VkSemaphore imageAvailable{VK_NULL_HANDLE};
    VkQueryPool timestampQueries{VK_NULL_HANDLE};
    bool timestampSubmitted{};
    BufferResource staging;
    BufferResource vertices;
    UploadedBatch uploaded;
};

struct SwapImageResources {
    VkImage image{VK_NULL_HANDLE};
    VkImageView swapView{VK_NULL_HANDLE};
    ImageResource worldColor;
    ImageResource worldResolve;
    RenderedWorld renderedWorld;
    ImageResource depth;
    VkFramebuffer worldFramebuffer{VK_NULL_HANDLE};
    VkFramebuffer compositeFramebuffer{VK_NULL_HANDLE};
    VkDescriptorSet compositeDescriptor{VK_NULL_HANDLE};
    // Presentation waits can outlive the submission fence, so this semaphore
    // follows the acquired swap-chain image rather than a frame slot.
    VkSemaphore renderFinished{VK_NULL_HANDLE};
};

struct DeviceCandidate {
    VkPhysicalDevice device{VK_NULL_HANDLE};
    VkPhysicalDeviceProperties properties{};
    VkPhysicalDeviceMemoryProperties memory{};
    VkPhysicalDeviceIDProperties id{
        VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_ID_PROPERTIES};
    std::uint32_t queueFamily{};
    bool portabilitySubset{};
    std::vector<VkSurfaceFormatKHR> formats;
    std::vector<VkPresentModeKHR> presentModes;
    GraphicsAdapterCapabilities publicCapabilities;
};

class VulkanState {
public:
    VulkanState() = default;
    ~VulkanState() { shutdown(); }

    VulkanState(const VulkanState&) = delete;
    VulkanState& operator=(const VulkanState&) = delete;

    [[nodiscard]] bool initialize(
        const EditorRendererCreateInfo& createInfo,
        const GraphicsPreferences& requested,
        std::uint64_t generation,
        std::string& error);
    void shutdown();

    [[nodiscard]] EditorFrameReport render(
        const EditorRenderFrame& frame,
        EditorOverlayRecorder overlayRecorder,
        void* overlayUserData);
    [[nodiscard]] bool recreateSurfaceAndSwapchain(
        std::string& error);
    [[nodiscard]] bool recreateSwapchain(std::string& error);
    [[nodiscard]] bool waitIdle(std::string& error) {
        return waitForOutstandingWork(error);
    }

    [[nodiscard]] const GraphicsCapabilities& capabilities() const {
        return capabilities_;
    }
    [[nodiscard]] const GraphicsStatus& status() const {
        return status_;
    }
    [[nodiscard]] GraphicsStatus& status() { return status_; }
    [[nodiscard]] EditorRendererNativeHandles nativeHandles() const;
    [[nodiscard]] std::string graphicsInfo() const;

private:
    EditorRendererCreateInfo createInfo_;
    GraphicsCapabilities capabilities_;
    GraphicsStatus status_;
    std::uint64_t generation_{};
    bool sdlVulkanLoaded_{};
    bool validationEnabled_{};
    bool deviceLost_{};
    bool frameFailed_{};
    bool minimized_{};

    VkInstance instance_{VK_NULL_HANDLE};
    VkDebugUtilsMessengerEXT debugMessenger_{VK_NULL_HANDLE};
    VkSurfaceKHR surface_{VK_NULL_HANDLE};
    VkPhysicalDevice physicalDevice_{VK_NULL_HANDLE};
    VkPhysicalDeviceProperties physicalProperties_{};
    VkDevice device_{VK_NULL_HANDLE};
    std::uint32_t queueFamily_{};
    VkQueue queue_{VK_NULL_HANDLE};
    VmaAllocator allocator_{};

    VkSwapchainKHR swapchain_{VK_NULL_HANDLE};
    VkFormat swapFormat_{VK_FORMAT_UNDEFINED};
    VkColorSpaceKHR swapColorSpace_{
        VK_COLOR_SPACE_SRGB_NONLINEAR_KHR};
    VkExtent2D swapExtent_{};
    VkExtent2D worldExtent_{};
    VkExtent2D targetViewportExtent_{};
    VkPresentModeKHR presentMode_{VK_PRESENT_MODE_FIFO_KHR};
    VkSampleCountFlagBits samples_{VK_SAMPLE_COUNT_1_BIT};
    std::uint32_t configuredRenderScalePercent_{100};
    std::string configurationFallbackReason_;

    VkRenderPass worldRenderPass_{VK_NULL_HANDLE};
    VkRenderPass compositeRenderPass_{VK_NULL_HANDLE};
    VkDescriptorSetLayout compositeSetLayout_{VK_NULL_HANDLE};
    VkDescriptorPool descriptorPool_{VK_NULL_HANDLE};
    VkSampler compositeSampler_{VK_NULL_HANDLE};
    VkPipelineLayout worldPipelineLayout_{VK_NULL_HANDLE};
    VkPipelineLayout compositePipelineLayout_{VK_NULL_HANDLE};
    VkPipeline trianglePipeline_{VK_NULL_HANDLE};
    VkPipeline translucentTrianglePipeline_{VK_NULL_HANDLE};
    VkPipeline linePipeline_{VK_NULL_HANDLE};
    VkPipeline voxelFacePipeline_{VK_NULL_HANDLE};
    VkPipeline voxelEdgePipeline_{VK_NULL_HANDLE};
    VkPipeline compositePipeline_{VK_NULL_HANDLE};
    VkFormat pipelineFormat_{VK_FORMAT_UNDEFINED};
    VkSampleCountFlagBits pipelineSamples_{
        VK_SAMPLE_COUNT_1_BIT};

    std::vector<SwapImageResources> swapImages_;
    std::vector<FrameResources> frames_;
    std::vector<VkFence> imageInFlight_;
    std::size_t currentFrame_{};
    std::uint64_t allocationCount_{};
    std::chrono::steady_clock::time_point lastPresentedAt_{};

    [[nodiscard]] bool failed(
        VkResult result, std::string_view operation, std::string& error) {
        if (result == VK_ERROR_DEVICE_LOST) deviceLost_ = true;
        return vkFailed(result, operation, error);
    }

    [[nodiscard]] EditorFrameReport frameError(
        std::string error, bool rendered = false) {
        frameFailed_ = true;
        return {
            deviceLost_ ? EditorFrameOutcome::DeviceLost
                        : EditorFrameOutcome::Error,
            rendered, false, true, std::move(error),
        };
    }

    [[nodiscard]] bool createInstance(std::string& error);
    [[nodiscard]] bool createSurface(std::string& error);
    [[nodiscard]] bool enumerateCandidates(
        std::vector<DeviceCandidate>& candidates,
        std::string& error);
    [[nodiscard]] bool selectAndCreateDevice(
        const GraphicsPreferences& requested,
        std::string& error);
    [[nodiscard]] bool createAllocator(std::string& error);
    [[nodiscard]] bool createFrameResources(std::string& error);
    [[nodiscard]] bool createSwapchain(std::string& error);
    [[nodiscard]] bool createRenderPasses(std::string& error);
    [[nodiscard]] bool createSwapImages(std::string& error);
    [[nodiscard]] bool createPipelines(std::string& error);
    [[nodiscard]] bool createDescriptorResources(std::string& error);
    [[nodiscard]] bool updateCompositeDescriptors(std::string& error);

    void destroySwapchainResources();
    void destroyPipelinesAndRenderPasses();
    void destroyFrameResources();
    void destroyBuffer(BufferResource& buffer);
    void destroyImage(ImageResource& image);
    [[nodiscard]] bool createImage(
        std::uint32_t width,
        std::uint32_t height,
        VkSampleCountFlagBits samples,
        VkFormat format,
        VkImageUsageFlags usage,
        VkImageAspectFlags aspect,
        ImageResource& result,
        std::string& error);
    [[nodiscard]] bool growFrameBuffers(
        FrameResources& frame,
        VkDeviceSize wantedBytes,
        std::string& error);
    [[nodiscard]] bool uploadRequired(
        FrameResources& resources,
        const EditorRenderFrame& frame,
        VkCommandBuffer commandBuffer,
        std::string& error);
    [[nodiscard]] std::uint64_t recordWorld(
        const FrameResources& resources,
        std::uint32_t imageIndex,
        const EditorRenderFrame& frame);
    [[nodiscard]] bool recordCommands(
        FrameResources& resources,
        std::uint32_t imageIndex,
        const EditorRenderFrame& frame,
        EditorOverlayRecorder overlayRecorder,
        void* overlayUserData,
        std::string& error);
    [[nodiscard]] VkFormat findDepthFormat() const;
    [[nodiscard]] VkSurfaceFormatKHR chooseSurfaceFormat(
        const std::vector<VkSurfaceFormatKHR>& formats) const;
    [[nodiscard]] VkPresentModeKHR choosePresentMode(
        const std::vector<VkPresentModeKHR>& modes) const;
    [[nodiscard]] bool waitForOutstandingWork(std::string& error);
    [[nodiscard]] EditorFrameReport frameFailure(
        VkResult result,
        std::string operation);
};

bool VulkanState::initialize(
    const EditorRendererCreateInfo& createInfo,
    const GraphicsPreferences& requested,
    std::uint64_t generation,
    std::string& error) {
    createInfo_ = createInfo;
    generation_ = generation;
    status_.requested = requested;

    if (!createInfo_.window) {
        error = "Vulkan renderer requires an SDL window";
        return false;
    }
    if (!SDL_Vulkan_LoadLibrary(nullptr)) {
        error = std::string("Unable to load Vulkan: ")
            + SDL_GetError();
        return false;
    }
    sdlVulkanLoaded_ = true;

    if (failed(
            volkInitialize(),
            "Unable to initialize the Vulkan loader",
            error)) {
        return false;
    }
    capabilities_.vulkanLoaderAvailable = true;
    capabilities_.portableAvailable = true;

    if (!createInstance(error)
        || !createSurface(error)
        || !selectAndCreateDevice(requested, error)
        || !createAllocator(error)
        || !createDescriptorResources(error)
        || !createFrameResources(error)
        || !createSwapchain(error)) {
        return false;
    }

    deviceLost_ = false;
    lastPresentedAt_ = std::chrono::steady_clock::now();
    status_.apiVersion = "Vulkan "
        + versionString(physicalProperties_.apiVersion);
    status_.driverVersion =
        versionString(physicalProperties_.driverVersion);
    status_.allocationCount = allocationCount_;
    return true;
}

bool VulkanState::createInstance(std::string& error) {
    std::uint32_t loaderVersion = VK_API_VERSION_1_0;
    if (vkEnumerateInstanceVersion) {
        const VkResult versionResult =
            vkEnumerateInstanceVersion(&loaderVersion);
        if (failed(
                versionResult,
                "Unable to query the Vulkan loader version",
                error)) {
            return false;
        }
    }
    if (loaderVersion < kMinimumVulkanVersion) {
        error = "Vulkan 1.1 or newer is required; loader reports "
            + versionString(loaderVersion);
        return false;
    }

    std::uint32_t instanceExtensionCount = 0;
    if (failed(
            vkEnumerateInstanceExtensionProperties(
                nullptr, &instanceExtensionCount, nullptr),
            "Unable to enumerate Vulkan instance extensions",
            error)) {
        return false;
    }
    std::vector<VkExtensionProperties> availableExtensions(
        instanceExtensionCount);
    if (instanceExtensionCount != 0
        && failed(
            vkEnumerateInstanceExtensionProperties(
                nullptr, &instanceExtensionCount,
                availableExtensions.data()),
            "Unable to enumerate Vulkan instance extensions",
            error)) {
        return false;
    }

    std::uint32_t sdlExtensionCount = 0;
    const char* const* sdlExtensions =
        SDL_Vulkan_GetInstanceExtensions(&sdlExtensionCount);
    if (!sdlExtensions || sdlExtensionCount == 0) {
        error = std::string(
            "SDL did not provide Vulkan surface extensions: ")
            + SDL_GetError();
        return false;
    }
    std::vector<const char*> extensions(
        sdlExtensions,
        sdlExtensions + sdlExtensionCount);

    VkInstanceCreateFlags flags = 0;
#ifdef VK_KHR_PORTABILITY_ENUMERATION_EXTENSION_NAME
    if (hasName(
            availableExtensions,
            VK_KHR_PORTABILITY_ENUMERATION_EXTENSION_NAME)) {
        extensions.push_back(
            VK_KHR_PORTABILITY_ENUMERATION_EXTENSION_NAME);
        flags |= VK_INSTANCE_CREATE_ENUMERATE_PORTABILITY_BIT_KHR;
    }
#endif

    std::vector<const char*> layers;
    if (createInfo_.enableValidation
        && hasName(
            availableExtensions,
            VK_EXT_DEBUG_UTILS_EXTENSION_NAME)) {
        std::uint32_t layerCount = 0;
        vkEnumerateInstanceLayerProperties(&layerCount, nullptr);
        std::vector<VkLayerProperties> availableLayers(layerCount);
        if (layerCount != 0) {
            vkEnumerateInstanceLayerProperties(
                &layerCount, availableLayers.data());
        }
        if (hasLayer(
                availableLayers,
                "VK_LAYER_KHRONOS_validation")) {
            layers.push_back("VK_LAYER_KHRONOS_validation");
            extensions.push_back(
                VK_EXT_DEBUG_UTILS_EXTENSION_NAME);
            validationEnabled_ = true;
        }
    }

    VkApplicationInfo application{
        VK_STRUCTURE_TYPE_APPLICATION_INFO};
    application.pApplicationName =
        createInfo_.applicationName.c_str();
    application.applicationVersion =
        createInfo_.applicationVersion;
    application.pEngineName = "LumenSight";
    application.engineVersion =
        createInfo_.applicationVersion;
    application.apiVersion = kMinimumVulkanVersion;

    VkDebugUtilsMessengerCreateInfoEXT debugInfo{
        VK_STRUCTURE_TYPE_DEBUG_UTILS_MESSENGER_CREATE_INFO_EXT};
    debugInfo.messageSeverity =
        VK_DEBUG_UTILS_MESSAGE_SEVERITY_WARNING_BIT_EXT
        | VK_DEBUG_UTILS_MESSAGE_SEVERITY_ERROR_BIT_EXT;
    debugInfo.messageType =
        VK_DEBUG_UTILS_MESSAGE_TYPE_GENERAL_BIT_EXT
        | VK_DEBUG_UTILS_MESSAGE_TYPE_VALIDATION_BIT_EXT
        | VK_DEBUG_UTILS_MESSAGE_TYPE_PERFORMANCE_BIT_EXT;
    debugInfo.pfnUserCallback = debugCallback;

    VkInstanceCreateInfo instanceInfo{
        VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO};
    instanceInfo.flags = flags;
    instanceInfo.pApplicationInfo = &application;
    instanceInfo.enabledExtensionCount =
        static_cast<std::uint32_t>(extensions.size());
    instanceInfo.ppEnabledExtensionNames = extensions.data();
    instanceInfo.enabledLayerCount =
        static_cast<std::uint32_t>(layers.size());
    instanceInfo.ppEnabledLayerNames = layers.data();
    if (validationEnabled_) instanceInfo.pNext = &debugInfo;

    if (failed(
            vkCreateInstance(
                &instanceInfo, nullptr, &instance_),
            "Unable to create Vulkan instance",
            error)) {
        return false;
    }
    volkLoadInstance(instance_);

    if (validationEnabled_
        && vkCreateDebugUtilsMessengerEXT
        && failed(
            vkCreateDebugUtilsMessengerEXT(
                instance_, &debugInfo, nullptr,
                &debugMessenger_),
            "Unable to create Vulkan validation messenger",
            error)) {
        return false;
    }
    return true;
}

bool VulkanState::createSurface(std::string& error) {
    if (!SDL_Vulkan_CreateSurface(
            createInfo_.window,
            instance_,
            nullptr,
            &surface_)) {
        error = std::string(
            "Unable to create SDL Vulkan surface: ")
            + SDL_GetError();
        return false;
    }
    return true;
}

bool VulkanState::enumerateCandidates(
    std::vector<DeviceCandidate>& candidates,
    std::string& error) {
    std::uint32_t physicalCount = 0;
    if (failed(
            vkEnumeratePhysicalDevices(
                instance_, &physicalCount, nullptr),
            "Unable to enumerate Vulkan devices",
            error)) {
        return false;
    }
    if (physicalCount == 0) {
        error = "No Vulkan physical devices were found";
        return false;
    }
    std::vector<VkPhysicalDevice> physicalDevices(physicalCount);
    if (failed(
            vkEnumeratePhysicalDevices(
                instance_, &physicalCount,
                physicalDevices.data()),
            "Unable to enumerate Vulkan devices",
            error)) {
        return false;
    }

    for (VkPhysicalDevice physical : physicalDevices) {
        DeviceCandidate candidate;
        candidate.device = physical;

        VkPhysicalDeviceProperties2 properties2{
            VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2};
        properties2.pNext = &candidate.id;
        vkGetPhysicalDeviceProperties2(physical, &properties2);
        candidate.properties = properties2.properties;
        vkGetPhysicalDeviceMemoryProperties(
            physical, &candidate.memory);
        if (candidate.properties.apiVersion
            < kMinimumVulkanVersion) {
            continue;
        }

        std::uint32_t extensionCount = 0;
        if (vkEnumerateDeviceExtensionProperties(
                physical, nullptr, &extensionCount, nullptr)
            != VK_SUCCESS) {
            continue;
        }
        std::vector<VkExtensionProperties> extensions(
            extensionCount);
        if (extensionCount != 0
            && vkEnumerateDeviceExtensionProperties(
                physical, nullptr, &extensionCount,
                extensions.data()) != VK_SUCCESS) {
            continue;
        }
        if (!hasName(
                extensions,
                VK_KHR_SWAPCHAIN_EXTENSION_NAME)) {
            continue;
        }
#ifdef VK_KHR_PORTABILITY_SUBSET_EXTENSION_NAME
        candidate.portabilitySubset = hasName(
            extensions,
            VK_KHR_PORTABILITY_SUBSET_EXTENSION_NAME);
#endif

        std::uint32_t queueCount = 0;
        vkGetPhysicalDeviceQueueFamilyProperties(
            physical, &queueCount, nullptr);
        std::vector<VkQueueFamilyProperties> queues(queueCount);
        vkGetPhysicalDeviceQueueFamilyProperties(
            physical, &queueCount, queues.data());
        bool foundQueue = false;
        for (std::uint32_t queueIndex = 0;
             queueIndex < queueCount; ++queueIndex) {
            VkBool32 supportsSurface = VK_FALSE;
            if (vkGetPhysicalDeviceSurfaceSupportKHR(
                    physical, queueIndex, surface_,
                    &supportsSurface) == VK_SUCCESS
                && supportsSurface == VK_TRUE
                && (queues[queueIndex].queueFlags
                    & VK_QUEUE_GRAPHICS_BIT) != 0) {
                candidate.queueFamily = queueIndex;
                foundQueue = true;
                break;
            }
        }
        if (!foundQueue) continue;

        std::uint32_t formatCount = 0;
        if (vkGetPhysicalDeviceSurfaceFormatsKHR(
                physical, surface_, &formatCount, nullptr)
                != VK_SUCCESS
            || formatCount == 0) {
            continue;
        }
        candidate.formats.resize(formatCount);
        if (vkGetPhysicalDeviceSurfaceFormatsKHR(
                physical, surface_, &formatCount,
                candidate.formats.data()) != VK_SUCCESS) {
            continue;
        }

        std::uint32_t presentCount = 0;
        if (vkGetPhysicalDeviceSurfacePresentModesKHR(
                physical, surface_, &presentCount, nullptr)
                != VK_SUCCESS
            || presentCount == 0) {
            continue;
        }
        candidate.presentModes.resize(presentCount);
        if (vkGetPhysicalDeviceSurfacePresentModesKHR(
                physical, surface_, &presentCount,
                candidate.presentModes.data()) != VK_SUCCESS) {
            continue;
        }

        candidate.publicCapabilities.uuid =
            uuidString(candidate.id.deviceUUID, VK_UUID_SIZE);
        candidate.publicCapabilities.name =
            candidate.properties.deviceName;
        candidate.publicCapabilities.type =
            adapterType(candidate.properties.deviceType);
        candidate.publicCapabilities.dedicatedVideoMemoryBytes =
            deviceLocalBytes(candidate.memory);
        candidate.publicCapabilities.supportsVulkan = true;
        candidate.publicCapabilities.supportsPresentation = true;
        candidate.publicCapabilities.portabilitySubset =
            candidate.portabilitySubset;
        candidate.publicCapabilities.presentationModes =
            supportedPresentations(candidate.presentModes);
        candidate.publicCapabilities.msaaSampleCounts =
            supportedSampleCounts(candidate.properties);
        candidate.publicCapabilities.maxFramesInFlight = 3;
        candidates.push_back(std::move(candidate));
    }

    if (candidates.empty()) {
        error =
            "No Vulkan device supports graphics and presentation "
            "for this window";
        return false;
    }
    return true;
}

bool VulkanState::selectAndCreateDevice(
    const GraphicsPreferences& requested,
    std::string& error) {
    std::vector<DeviceCandidate> candidates;
    if (!enumerateCandidates(candidates, error)) return false;

    capabilities_.adapters.clear();
    capabilities_.adapters.reserve(candidates.size());
    for (const DeviceCandidate& candidate : candidates) {
        capabilities_.adapters.push_back(
            candidate.publicCapabilities);
    }

    const GraphicsNormalization normalized =
        normalizeGraphicsPreferences(
            requested, capabilities_, false);
    if (!normalized.adapterIndex
        || *normalized.adapterIndex >= candidates.size()) {
        error = normalized.warnings.empty()
            ? "No eligible Vulkan adapter was selected"
            : normalized.warnings.front();
        return false;
    }
    status_.requested = normalized.requested;
    status_.effective = normalized.effective;
    configuredRenderScalePercent_ =
        normalized.effective.renderScalePercent;
    if (!normalized.warnings.empty()) {
        std::ostringstream warning;
        for (std::size_t index = 0;
             index < normalized.warnings.size(); ++index) {
            if (index != 0) warning << "; ";
            warning << normalized.warnings[index];
        }
        status_.fallbackReason = warning.str();
    }
    configurationFallbackReason_ = status_.fallbackReason;

    const DeviceCandidate& selected =
        candidates[*normalized.adapterIndex];
    physicalDevice_ = selected.device;
    physicalProperties_ = selected.properties;
    queueFamily_ = selected.queueFamily;
    status_.effectiveGpuName =
        selected.publicCapabilities.name;
    status_.dedicatedVideoMemoryBytes =
        selected.publicCapabilities.dedicatedVideoMemoryBytes;

    const float queuePriority = 1.0F;
    VkDeviceQueueCreateInfo queueInfo{
        VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO};
    queueInfo.queueFamilyIndex = queueFamily_;
    queueInfo.queueCount = 1;
    queueInfo.pQueuePriorities = &queuePriority;

    std::vector<const char*> extensions{
        VK_KHR_SWAPCHAIN_EXTENSION_NAME,
    };
#ifdef VK_KHR_PORTABILITY_SUBSET_EXTENSION_NAME
    if (selected.portabilitySubset) {
        extensions.push_back(
            VK_KHR_PORTABILITY_SUBSET_EXTENSION_NAME);
    }
#endif

    VkDeviceCreateInfo deviceInfo{
        VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO};
    deviceInfo.queueCreateInfoCount = 1;
    deviceInfo.pQueueCreateInfos = &queueInfo;
    deviceInfo.enabledExtensionCount =
        static_cast<std::uint32_t>(extensions.size());
    deviceInfo.ppEnabledExtensionNames = extensions.data();

    if (failed(
            vkCreateDevice(
                physicalDevice_, &deviceInfo,
                nullptr, &device_),
            "Unable to create Vulkan device",
            error)) {
        return false;
    }
    volkLoadDevice(device_);
    vkGetDeviceQueue(device_, queueFamily_, 0, &queue_);
    return true;
}

bool VulkanState::createAllocator(std::string& error) {
    VmaVulkanFunctions functions{};
    functions.vkGetInstanceProcAddr = vkGetInstanceProcAddr;
    functions.vkGetDeviceProcAddr = vkGetDeviceProcAddr;

    VmaAllocatorCreateInfo allocatorInfo{};
    allocatorInfo.physicalDevice = physicalDevice_;
    allocatorInfo.device = device_;
    allocatorInfo.instance = instance_;
    allocatorInfo.vulkanApiVersion = kMinimumVulkanVersion;
    allocatorInfo.pVulkanFunctions = &functions;
    const VkResult result =
        vmaCreateAllocator(&allocatorInfo, &allocator_);
    return !failed(
        result, "Unable to create Vulkan memory allocator", error);
}

bool VulkanState::createDescriptorResources(std::string& error) {
    VkDescriptorSetLayoutBinding sampledImage{};
    sampledImage.binding = 0;
    sampledImage.descriptorType =
        VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
    sampledImage.descriptorCount = 1;
    sampledImage.stageFlags = VK_SHADER_STAGE_FRAGMENT_BIT;

    VkDescriptorSetLayoutCreateInfo setInfo{
        VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO};
    setInfo.bindingCount = 1;
    setInfo.pBindings = &sampledImage;
    if (failed(
            vkCreateDescriptorSetLayout(
                device_, &setInfo, nullptr,
                &compositeSetLayout_),
            "Unable to create Vulkan descriptor set layout",
            error)) {
        return false;
    }

    // This pool intentionally has headroom for Dear ImGui. The application
    // can use the exposed native descriptor pool without another large pool.
    constexpr std::uint32_t descriptorsPerType = 256;
    constexpr std::array<VkDescriptorPoolSize, 11> poolSizes{{
        {VK_DESCRIPTOR_TYPE_SAMPLER, descriptorsPerType},
        {VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER,
         descriptorsPerType},
        {VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE, descriptorsPerType},
        {VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, descriptorsPerType},
        {VK_DESCRIPTOR_TYPE_UNIFORM_TEXEL_BUFFER,
         descriptorsPerType},
        {VK_DESCRIPTOR_TYPE_STORAGE_TEXEL_BUFFER,
         descriptorsPerType},
        {VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, descriptorsPerType},
        {VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, descriptorsPerType},
        {VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER_DYNAMIC,
         descriptorsPerType},
        {VK_DESCRIPTOR_TYPE_STORAGE_BUFFER_DYNAMIC,
         descriptorsPerType},
        {VK_DESCRIPTOR_TYPE_INPUT_ATTACHMENT, descriptorsPerType},
    }};
    VkDescriptorPoolCreateInfo poolInfo{
        VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO};
    poolInfo.flags =
        VK_DESCRIPTOR_POOL_CREATE_FREE_DESCRIPTOR_SET_BIT;
    poolInfo.maxSets = 1024;
    poolInfo.poolSizeCount =
        static_cast<std::uint32_t>(poolSizes.size());
    poolInfo.pPoolSizes = poolSizes.data();
    if (failed(
            vkCreateDescriptorPool(
                device_, &poolInfo, nullptr,
                &descriptorPool_),
            "Unable to create Vulkan descriptor pool",
            error)) {
        return false;
    }

    VkSamplerCreateInfo samplerInfo{
        VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO};
    samplerInfo.magFilter = VK_FILTER_LINEAR;
    samplerInfo.minFilter = VK_FILTER_LINEAR;
    samplerInfo.mipmapMode = VK_SAMPLER_MIPMAP_MODE_NEAREST;
    samplerInfo.addressModeU =
        VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE;
    samplerInfo.addressModeV =
        VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE;
    samplerInfo.addressModeW =
        VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE;
    samplerInfo.maxLod = 0.0F;
    if (failed(
            vkCreateSampler(
                device_, &samplerInfo, nullptr,
                &compositeSampler_),
            "Unable to create Vulkan composite sampler",
            error)) {
        return false;
    }

    VkPushConstantRange projection{};
    projection.stageFlags = VK_SHADER_STAGE_VERTEX_BIT;
    projection.offset = 0;
    projection.size = sizeof(float) * 16;
    VkPipelineLayoutCreateInfo worldLayoutInfo{
        VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO};
    worldLayoutInfo.pushConstantRangeCount = 1;
    worldLayoutInfo.pPushConstantRanges = &projection;
    if (failed(
            vkCreatePipelineLayout(
                device_, &worldLayoutInfo, nullptr,
                &worldPipelineLayout_),
            "Unable to create Vulkan world pipeline layout",
            error)) {
        return false;
    }

    VkPipelineLayoutCreateInfo compositeLayoutInfo{
        VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO};
    compositeLayoutInfo.setLayoutCount = 1;
    compositeLayoutInfo.pSetLayouts = &compositeSetLayout_;
    if (failed(
            vkCreatePipelineLayout(
                device_, &compositeLayoutInfo, nullptr,
                &compositePipelineLayout_),
            "Unable to create Vulkan composite pipeline layout",
            error)) {
        return false;
    }
    return true;
}

bool VulkanState::createFrameResources(std::string& error) {
    const std::uint32_t frameCount = std::clamp(
        status_.effective.framesInFlight,
        std::uint32_t{1},
        std::uint32_t{3});
    frames_.resize(frameCount);

    for (FrameResources& frame : frames_) {
        VkCommandPoolCreateInfo poolInfo{
            VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO};
        poolInfo.flags =
            VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT
            | VK_COMMAND_POOL_CREATE_TRANSIENT_BIT;
        poolInfo.queueFamilyIndex = queueFamily_;
        if (failed(
                vkCreateCommandPool(
                    device_, &poolInfo, nullptr,
                    &frame.commandPool),
                "Unable to create Vulkan command pool",
                error)) {
            return false;
        }

        VkCommandBufferAllocateInfo commandInfo{
            VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO};
        commandInfo.commandPool = frame.commandPool;
        commandInfo.level =
            VK_COMMAND_BUFFER_LEVEL_PRIMARY;
        commandInfo.commandBufferCount = 1;
        if (failed(
                vkAllocateCommandBuffers(
                    device_, &commandInfo,
                    &frame.commandBuffer),
                "Unable to allocate Vulkan command buffer",
                error)) {
            return false;
        }

        VkFenceCreateInfo fenceInfo{
            VK_STRUCTURE_TYPE_FENCE_CREATE_INFO};
        fenceInfo.flags = VK_FENCE_CREATE_SIGNALED_BIT;
        if (failed(
                vkCreateFence(
                    device_, &fenceInfo, nullptr,
                    &frame.fence),
                "Unable to create Vulkan frame fence",
                error)) {
            return false;
        }

        VkSemaphoreCreateInfo semaphoreInfo{
            VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO};
        if (failed(
                vkCreateSemaphore(
                    device_, &semaphoreInfo, nullptr,
                    &frame.imageAvailable),
                "Unable to create Vulkan acquire semaphore",
                error)) {
            return false;
        }

        if (physicalProperties_.limits
                .timestampComputeAndGraphics == VK_TRUE) {
            VkQueryPoolCreateInfo queryInfo{
                VK_STRUCTURE_TYPE_QUERY_POOL_CREATE_INFO};
            queryInfo.queryType = VK_QUERY_TYPE_TIMESTAMP;
            queryInfo.queryCount = 2;
            if (failed(
                    vkCreateQueryPool(
                        device_, &queryInfo, nullptr,
                        &frame.timestampQueries),
                    "Unable to create Vulkan timestamp query pool",
                    error)) {
                return false;
            }
        }
    }
    return true;
}

VkSurfaceFormatKHR VulkanState::chooseSurfaceFormat(
    const std::vector<VkSurfaceFormatKHR>& formats) const {
    // EditorRgba and Dear ImGui vertex colors are authored in display space.
    // UNORM preserves those values; an SRGB attachment would encode them a
    // second time and wash out the editor palette.
    constexpr std::array<VkFormat, 4> preferred{{
        VK_FORMAT_B8G8R8A8_UNORM,
        VK_FORMAT_R8G8B8A8_UNORM,
        VK_FORMAT_B8G8R8A8_SRGB,
        VK_FORMAT_R8G8B8A8_SRGB,
    }};
    for (VkFormat wanted : preferred) {
        const auto match = std::find_if(
            formats.begin(), formats.end(),
            [&](const VkSurfaceFormatKHR& format) {
                return format.format == wanted
                    && format.colorSpace
                        == VK_COLOR_SPACE_SRGB_NONLINEAR_KHR;
            });
        if (match != formats.end()) return *match;
    }
    return formats.front();
}

VkPresentModeKHR VulkanState::choosePresentMode(
    const std::vector<VkPresentModeKHR>& modes) const {
    const auto supports = [&](VkPresentModeKHR mode) {
        return std::find(modes.begin(), modes.end(), mode)
            != modes.end();
    };
    switch (status_.effective.presentation) {
    case GraphicsPresentation::LowLatency:
        if (supports(VK_PRESENT_MODE_MAILBOX_KHR)) {
            return VK_PRESENT_MODE_MAILBOX_KHR;
        }
        break;
    case GraphicsPresentation::Uncapped:
        if (supports(VK_PRESENT_MODE_IMMEDIATE_KHR)) {
            return VK_PRESENT_MODE_IMMEDIATE_KHR;
        }
        if (supports(VK_PRESENT_MODE_MAILBOX_KHR)) {
            return VK_PRESENT_MODE_MAILBOX_KHR;
        }
        break;
    case GraphicsPresentation::VSync:
        break;
    }
    return VK_PRESENT_MODE_FIFO_KHR;
}

bool VulkanState::createSwapchain(std::string& error) {
    VkSurfaceCapabilitiesKHR surfaceCapabilities{};
    if (failed(
            vkGetPhysicalDeviceSurfaceCapabilitiesKHR(
                physicalDevice_, surface_,
                &surfaceCapabilities),
            "Unable to query Vulkan surface capabilities",
            error)) {
        return false;
    }

    std::uint32_t formatCount = 0;
    if (failed(
            vkGetPhysicalDeviceSurfaceFormatsKHR(
                physicalDevice_, surface_,
                &formatCount, nullptr),
            "Unable to query Vulkan surface formats",
            error)
        || formatCount == 0) {
        if (error.empty()) error = "Vulkan surface has no formats";
        return false;
    }
    std::vector<VkSurfaceFormatKHR> formats(formatCount);
    if (failed(
            vkGetPhysicalDeviceSurfaceFormatsKHR(
                physicalDevice_, surface_,
                &formatCount, formats.data()),
            "Unable to query Vulkan surface formats",
            error)) {
        return false;
    }

    std::uint32_t modeCount = 0;
    if (failed(
            vkGetPhysicalDeviceSurfacePresentModesKHR(
                physicalDevice_, surface_,
                &modeCount, nullptr),
            "Unable to query Vulkan present modes",
            error)
        || modeCount == 0) {
        if (error.empty()) {
            error = "Vulkan surface has no presentation modes";
        }
        return false;
    }
    std::vector<VkPresentModeKHR> modes(modeCount);
    if (failed(
            vkGetPhysicalDeviceSurfacePresentModesKHR(
                physicalDevice_, surface_,
                &modeCount, modes.data()),
            "Unable to query Vulkan present modes",
            error)) {
        return false;
    }

    const VkSurfaceFormatKHR surfaceFormat =
        chooseSurfaceFormat(formats);
    swapFormat_ = surfaceFormat.format;
    swapColorSpace_ = surfaceFormat.colorSpace;
    presentMode_ = choosePresentMode(modes);
    samples_ = sampleCount(status_.effective.msaaSamples);
    if (worldRenderPass_
        && (swapFormat_ != pipelineFormat_
            || samples_ != pipelineSamples_)) {
        error =
            "Vulkan surface format or MSAA compatibility changed; "
            "restart the renderer before recording another frame";
        return false;
    }

    if (surfaceCapabilities.currentExtent.width
        != std::numeric_limits<std::uint32_t>::max()) {
        swapExtent_ = surfaceCapabilities.currentExtent;
    } else {
        int pixelWidth = 0;
        int pixelHeight = 0;
        SDL_GetWindowSizeInPixels(
            createInfo_.window, &pixelWidth, &pixelHeight);
        minimized_ = pixelWidth <= 0 || pixelHeight <= 0;
        const auto wantedWidth = static_cast<std::uint32_t>(
            std::max(pixelWidth, 1));
        const auto wantedHeight = static_cast<std::uint32_t>(
            std::max(pixelHeight, 1));
        swapExtent_.width = std::clamp(
            wantedWidth,
            surfaceCapabilities.minImageExtent.width,
            surfaceCapabilities.maxImageExtent.width);
        swapExtent_.height = std::clamp(
            wantedHeight,
            surfaceCapabilities.minImageExtent.height,
            surfaceCapabilities.maxImageExtent.height);
    }

    std::uint32_t imageCount =
        std::max(
            surfaceCapabilities.minImageCount + 1,
            status_.effective.framesInFlight + 1);
    if (surfaceCapabilities.maxImageCount != 0) {
        imageCount = std::min(
            imageCount,
            surfaceCapabilities.maxImageCount);
    }

    VkSwapchainCreateInfoKHR swapInfo{
        VK_STRUCTURE_TYPE_SWAPCHAIN_CREATE_INFO_KHR};
    swapInfo.surface = surface_;
    swapInfo.minImageCount = imageCount;
    swapInfo.imageFormat = swapFormat_;
    swapInfo.imageColorSpace = swapColorSpace_;
    swapInfo.imageExtent = swapExtent_;
    swapInfo.imageArrayLayers = 1;
    swapInfo.imageUsage = VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT;
    swapInfo.imageSharingMode = VK_SHARING_MODE_EXCLUSIVE;
    swapInfo.preTransform = surfaceCapabilities.currentTransform;
    swapInfo.compositeAlpha =
        (surfaceCapabilities.supportedCompositeAlpha
             & VK_COMPOSITE_ALPHA_OPAQUE_BIT_KHR) != 0
        ? VK_COMPOSITE_ALPHA_OPAQUE_BIT_KHR
        : static_cast<VkCompositeAlphaFlagBitsKHR>(
            std::bit_floor(
                surfaceCapabilities.supportedCompositeAlpha));
    swapInfo.presentMode = presentMode_;
    swapInfo.clipped = VK_TRUE;

    if (failed(
            vkCreateSwapchainKHR(
                device_, &swapInfo, nullptr,
                &swapchain_),
            "Unable to create Vulkan swap chain",
            error)) {
        return false;
    }

    std::uint32_t actualCount = 0;
    if (failed(
            vkGetSwapchainImagesKHR(
                device_, swapchain_,
                &actualCount, nullptr),
            "Unable to query Vulkan swap-chain images",
            error)
        || actualCount == 0) {
        if (error.empty()) {
            error = "Vulkan swap chain contains no images";
        }
        return false;
    }
    std::vector<VkImage> images(actualCount);
    if (failed(
            vkGetSwapchainImagesKHR(
                device_, swapchain_,
                &actualCount, images.data()),
            "Unable to query Vulkan swap-chain images",
            error)) {
        return false;
    }

    if (targetViewportExtent_.width == 0
        || targetViewportExtent_.height == 0) {
        targetViewportExtent_ = swapExtent_;
    }
    const EditorOffscreenTargetPlan targetPlan =
        planEditorOffscreenTarget(
            targetViewportExtent_.width,
            targetViewportExtent_.height,
            configuredRenderScalePercent_,
            status_.effective.msaaSamples,
            actualCount,
            physicalProperties_.limits.maxImageDimension2D,
            status_.dedicatedVideoMemoryBytes);
    worldExtent_ = {targetPlan.width, targetPlan.height};
    status_.effective.renderScalePercent =
        targetPlan.effectiveRenderScalePercent;
    status_.fallbackReason = configurationFallbackReason_;
    if (targetPlan.limited) {
        if (!status_.fallbackReason.empty()) {
            status_.fallbackReason += "; ";
        }
        status_.fallbackReason +=
            "Offscreen resolution was bounded to "
            + std::to_string(targetPlan.width) + "x"
            + std::to_string(targetPlan.height)
            + " to stay within the renderer memory budget";
    }

    swapImages_.resize(actualCount);
    for (std::size_t index = 0;
         index < swapImages_.size(); ++index) {
        swapImages_[index].image = images[index];
    }
    imageInFlight_.assign(actualCount, VK_NULL_HANDLE);

    if ((!worldRenderPass_ && !createRenderPasses(error))
        || !createSwapImages(error)
        || (!trianglePipeline_ && !createPipelines(error))
        || !updateCompositeDescriptors(error)) {
        return false;
    }
    pipelineFormat_ = swapFormat_;
    pipelineSamples_ = samples_;

    status_.renderWidth = worldExtent_.width;
    status_.renderHeight = worldExtent_.height;
    status_.allocationCount = allocationCount_;
    return true;
}

VkFormat VulkanState::findDepthFormat() const {
    constexpr std::array<VkFormat, 3> formats{{
        VK_FORMAT_D32_SFLOAT,
        VK_FORMAT_D24_UNORM_S8_UINT,
        VK_FORMAT_D16_UNORM,
    }};
    for (VkFormat format : formats) {
        VkFormatProperties properties{};
        vkGetPhysicalDeviceFormatProperties(
            physicalDevice_, format, &properties);
        if ((properties.optimalTilingFeatures
             & VK_FORMAT_FEATURE_DEPTH_STENCIL_ATTACHMENT_BIT)
            != 0) {
            return format;
        }
    }
    return VK_FORMAT_UNDEFINED;
}

bool VulkanState::createRenderPasses(std::string& error) {
    const VkFormat depthFormat = findDepthFormat();
    if (depthFormat == VK_FORMAT_UNDEFINED) {
        error = "No supported Vulkan depth format was found";
        return false;
    }

    std::vector<VkAttachmentDescription> worldAttachments;
    VkAttachmentDescription color{};
    color.format = swapFormat_;
    color.samples = samples_;
    color.loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR;
    color.storeOp = samples_ == VK_SAMPLE_COUNT_1_BIT
        ? VK_ATTACHMENT_STORE_OP_STORE
        : VK_ATTACHMENT_STORE_OP_DONT_CARE;
    color.stencilLoadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE;
    color.stencilStoreOp = VK_ATTACHMENT_STORE_OP_DONT_CARE;
    color.initialLayout = VK_IMAGE_LAYOUT_UNDEFINED;
    color.finalLayout = samples_ == VK_SAMPLE_COUNT_1_BIT
        ? VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL
        : VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL;
    worldAttachments.push_back(color);

    VkAttachmentDescription depth{};
    depth.format = depthFormat;
    depth.samples = samples_;
    depth.loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR;
    depth.storeOp = VK_ATTACHMENT_STORE_OP_DONT_CARE;
    depth.stencilLoadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE;
    depth.stencilStoreOp = VK_ATTACHMENT_STORE_OP_DONT_CARE;
    depth.initialLayout = VK_IMAGE_LAYOUT_UNDEFINED;
    depth.finalLayout =
        VK_IMAGE_LAYOUT_DEPTH_STENCIL_ATTACHMENT_OPTIMAL;
    worldAttachments.push_back(depth);

    VkAttachmentReference colorReference{
        0, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL};
    VkAttachmentReference depthReference{
        1, VK_IMAGE_LAYOUT_DEPTH_STENCIL_ATTACHMENT_OPTIMAL};
    VkAttachmentReference resolveReference{
        VK_ATTACHMENT_UNUSED,
        VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL};
    if (samples_ != VK_SAMPLE_COUNT_1_BIT) {
        VkAttachmentDescription resolve{};
        resolve.format = swapFormat_;
        resolve.samples = VK_SAMPLE_COUNT_1_BIT;
        resolve.loadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE;
        resolve.storeOp = VK_ATTACHMENT_STORE_OP_STORE;
        resolve.stencilLoadOp =
            VK_ATTACHMENT_LOAD_OP_DONT_CARE;
        resolve.stencilStoreOp =
            VK_ATTACHMENT_STORE_OP_DONT_CARE;
        resolve.initialLayout = VK_IMAGE_LAYOUT_UNDEFINED;
        resolve.finalLayout =
            VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL;
        worldAttachments.push_back(resolve);
        resolveReference.attachment = 2;
    }

    VkSubpassDescription worldSubpass{};
    worldSubpass.pipelineBindPoint =
        VK_PIPELINE_BIND_POINT_GRAPHICS;
    worldSubpass.colorAttachmentCount = 1;
    worldSubpass.pColorAttachments = &colorReference;
    worldSubpass.pDepthStencilAttachment = &depthReference;
    if (samples_ != VK_SAMPLE_COUNT_1_BIT) {
        worldSubpass.pResolveAttachments = &resolveReference;
    }

    constexpr std::array<VkSubpassDependency, 2> dependencies{{
        {
            VK_SUBPASS_EXTERNAL,
            0,
            VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT,
            VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT,
            VK_ACCESS_SHADER_READ_BIT,
            VK_ACCESS_COLOR_ATTACHMENT_WRITE_BIT,
            0,
        },
        {
            0,
            VK_SUBPASS_EXTERNAL,
            VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT,
            VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT,
            VK_ACCESS_COLOR_ATTACHMENT_WRITE_BIT,
            VK_ACCESS_SHADER_READ_BIT,
            // The composite pass samples scaled/translated texels, including
            // linear-filter neighbors, rather than matching framebuffer pixels.
            // Make all world attachment writes visible before those reads.
            0,
        },
    }};

    VkRenderPassCreateInfo worldInfo{
        VK_STRUCTURE_TYPE_RENDER_PASS_CREATE_INFO};
    worldInfo.attachmentCount =
        static_cast<std::uint32_t>(worldAttachments.size());
    worldInfo.pAttachments = worldAttachments.data();
    worldInfo.subpassCount = 1;
    worldInfo.pSubpasses = &worldSubpass;
    worldInfo.dependencyCount =
        static_cast<std::uint32_t>(dependencies.size());
    worldInfo.pDependencies = dependencies.data();
    if (failed(
            vkCreateRenderPass(
                device_, &worldInfo, nullptr,
                &worldRenderPass_),
            "Unable to create Vulkan world render pass",
            error)) {
        return false;
    }

    VkAttachmentDescription compositeColor{};
    compositeColor.format = swapFormat_;
    compositeColor.samples = VK_SAMPLE_COUNT_1_BIT;
    compositeColor.loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR;
    compositeColor.storeOp = VK_ATTACHMENT_STORE_OP_STORE;
    compositeColor.stencilLoadOp =
        VK_ATTACHMENT_LOAD_OP_DONT_CARE;
    compositeColor.stencilStoreOp =
        VK_ATTACHMENT_STORE_OP_DONT_CARE;
    compositeColor.initialLayout = VK_IMAGE_LAYOUT_UNDEFINED;
    compositeColor.finalLayout = VK_IMAGE_LAYOUT_PRESENT_SRC_KHR;
    VkAttachmentReference compositeReference{
        0, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL};
    VkSubpassDescription compositeSubpass{};
    compositeSubpass.pipelineBindPoint =
        VK_PIPELINE_BIND_POINT_GRAPHICS;
    compositeSubpass.colorAttachmentCount = 1;
    compositeSubpass.pColorAttachments = &compositeReference;
    constexpr VkSubpassDependency compositeDependency{
        VK_SUBPASS_EXTERNAL,
        0,
        VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT,
        VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT,
        0,
        VK_ACCESS_COLOR_ATTACHMENT_WRITE_BIT,
        VK_DEPENDENCY_BY_REGION_BIT,
    };
    VkRenderPassCreateInfo compositeInfo{
        VK_STRUCTURE_TYPE_RENDER_PASS_CREATE_INFO};
    compositeInfo.attachmentCount = 1;
    compositeInfo.pAttachments = &compositeColor;
    compositeInfo.subpassCount = 1;
    compositeInfo.pSubpasses = &compositeSubpass;
    compositeInfo.dependencyCount = 1;
    compositeInfo.pDependencies = &compositeDependency;
    return !failed(
        vkCreateRenderPass(
            device_, &compositeInfo, nullptr,
            &compositeRenderPass_),
        "Unable to create Vulkan composite render pass",
        error);
}

bool VulkanState::createImage(
    std::uint32_t width,
    std::uint32_t height,
    VkSampleCountFlagBits imageSamples,
    VkFormat format,
    VkImageUsageFlags usage,
    VkImageAspectFlags aspect,
    ImageResource& result,
    std::string& error) {
    VkImageCreateInfo imageInfo{
        VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO};
    imageInfo.imageType = VK_IMAGE_TYPE_2D;
    imageInfo.format = format;
    imageInfo.extent = {width, height, 1};
    imageInfo.mipLevels = 1;
    imageInfo.arrayLayers = 1;
    imageInfo.samples = imageSamples;
    imageInfo.tiling = VK_IMAGE_TILING_OPTIMAL;
    imageInfo.usage = usage;
    imageInfo.sharingMode = VK_SHARING_MODE_EXCLUSIVE;
    imageInfo.initialLayout = VK_IMAGE_LAYOUT_UNDEFINED;

    VmaAllocationCreateInfo allocationInfo{};
    allocationInfo.usage = VMA_MEMORY_USAGE_AUTO_PREFER_DEVICE;
    const VkResult allocationResult = vmaCreateImage(
        allocator_,
        &imageInfo,
        &allocationInfo,
        &result.image,
        &result.allocation,
        nullptr);
    if (failed(
            allocationResult,
            "Unable to allocate Vulkan image",
            error)) {
        result = {};
        return false;
    }
    ++allocationCount_;

    VkImageViewCreateInfo viewInfo{
        VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO};
    viewInfo.image = result.image;
    viewInfo.viewType = VK_IMAGE_VIEW_TYPE_2D;
    viewInfo.format = format;
    viewInfo.subresourceRange.aspectMask = aspect;
    viewInfo.subresourceRange.baseMipLevel = 0;
    viewInfo.subresourceRange.levelCount = 1;
    viewInfo.subresourceRange.baseArrayLayer = 0;
    viewInfo.subresourceRange.layerCount = 1;
    if (failed(
            vkCreateImageView(
                device_, &viewInfo, nullptr,
                &result.view),
            "Unable to create Vulkan image view",
            error)) {
        destroyImage(result);
        return false;
    }
    return true;
}

bool VulkanState::createSwapImages(std::string& error) {
    const VkFormat depthFormat = findDepthFormat();
    for (SwapImageResources& image : swapImages_) {
        VkSemaphoreCreateInfo semaphoreInfo{
            VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO};
        if (failed(
                vkCreateSemaphore(
                    device_, &semaphoreInfo, nullptr,
                    &image.renderFinished),
                "Unable to create Vulkan present semaphore",
                error)) {
            return false;
        }

        VkImageViewCreateInfo swapViewInfo{
            VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO};
        swapViewInfo.image = image.image;
        swapViewInfo.viewType = VK_IMAGE_VIEW_TYPE_2D;
        swapViewInfo.format = swapFormat_;
        swapViewInfo.subresourceRange.aspectMask =
            VK_IMAGE_ASPECT_COLOR_BIT;
        swapViewInfo.subresourceRange.levelCount = 1;
        swapViewInfo.subresourceRange.layerCount = 1;
        if (failed(
                vkCreateImageView(
                    device_, &swapViewInfo, nullptr,
                    &image.swapView),
                "Unable to create Vulkan swap-chain image view",
                error)) {
            return false;
        }

        if (!createImage(
                worldExtent_.width,
                worldExtent_.height,
                samples_,
                swapFormat_,
                VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT
                    | (samples_ == VK_SAMPLE_COUNT_1_BIT
                        ? VkImageUsageFlags{
                            VK_IMAGE_USAGE_SAMPLED_BIT}
                        : VkImageUsageFlags{0}),
                VK_IMAGE_ASPECT_COLOR_BIT,
                image.worldColor,
                error)) {
            return false;
        }
        if (samples_ != VK_SAMPLE_COUNT_1_BIT
            && !createImage(
                worldExtent_.width,
                worldExtent_.height,
                VK_SAMPLE_COUNT_1_BIT,
                swapFormat_,
                VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT
                    | VK_IMAGE_USAGE_SAMPLED_BIT,
                VK_IMAGE_ASPECT_COLOR_BIT,
                image.worldResolve,
                error)) {
            return false;
        }
        if (!createImage(
                worldExtent_.width,
                worldExtent_.height,
                samples_,
                depthFormat,
                VK_IMAGE_USAGE_DEPTH_STENCIL_ATTACHMENT_BIT,
                VK_IMAGE_ASPECT_DEPTH_BIT,
                image.depth,
                error)) {
            return false;
        }

        std::array<VkImageView, 3> worldViews{
            image.worldColor.view,
            image.depth.view,
            image.worldResolve.view,
        };
        VkFramebufferCreateInfo worldFramebufferInfo{
            VK_STRUCTURE_TYPE_FRAMEBUFFER_CREATE_INFO};
        worldFramebufferInfo.renderPass = worldRenderPass_;
        worldFramebufferInfo.attachmentCount =
            samples_ == VK_SAMPLE_COUNT_1_BIT ? 2U : 3U;
        worldFramebufferInfo.pAttachments = worldViews.data();
        worldFramebufferInfo.width = worldExtent_.width;
        worldFramebufferInfo.height = worldExtent_.height;
        worldFramebufferInfo.layers = 1;
        if (failed(
                vkCreateFramebuffer(
                    device_, &worldFramebufferInfo, nullptr,
                    &image.worldFramebuffer),
                "Unable to create Vulkan world framebuffer",
                error)) {
            return false;
        }

        VkFramebufferCreateInfo compositeFramebufferInfo{
            VK_STRUCTURE_TYPE_FRAMEBUFFER_CREATE_INFO};
        compositeFramebufferInfo.renderPass =
            compositeRenderPass_;
        compositeFramebufferInfo.attachmentCount = 1;
        compositeFramebufferInfo.pAttachments =
            &image.swapView;
        compositeFramebufferInfo.width = swapExtent_.width;
        compositeFramebufferInfo.height = swapExtent_.height;
        compositeFramebufferInfo.layers = 1;
        if (failed(
                vkCreateFramebuffer(
                    device_, &compositeFramebufferInfo,
                    nullptr,
                    &image.compositeFramebuffer),
                "Unable to create Vulkan composite framebuffer",
                error)) {
            return false;
        }
    }
    return true;
}

bool VulkanState::createPipelines(std::string& error) {
    const auto makeShader =
        [&](std::string_view name, VkShaderModule& module) {
            const std::vector<std::uint32_t> code =
                readSpirv(shaderPath(createInfo_, name), error);
            if (code.empty()) return false;
            VkShaderModuleCreateInfo moduleInfo{
                VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO};
            moduleInfo.codeSize =
                code.size() * sizeof(std::uint32_t);
            moduleInfo.pCode = code.data();
            return !failed(
                vkCreateShaderModule(
                    device_, &moduleInfo, nullptr, &module),
                "Unable to create Vulkan shader module",
                error);
        };

    VkShaderModule worldVertex = VK_NULL_HANDLE;
    VkShaderModule voxelVertex = VK_NULL_HANDLE;
    VkShaderModule worldFragment = VK_NULL_HANDLE;
    VkShaderModule compositeVertex = VK_NULL_HANDLE;
    VkShaderModule compositeFragment = VK_NULL_HANDLE;
    struct ModuleCleanup {
        VkDevice device;
        std::array<VkShaderModule*, 5> modules;
        ~ModuleCleanup() {
            for (const VkShaderModule* module : modules) {
                if (*module) vkDestroyShaderModule(device, *module, nullptr);
            }
        }
    } cleanup{device_, {&worldVertex, &voxelVertex, &worldFragment,
                       &compositeVertex, &compositeFragment}};

    if (!makeShader("editor_world.vert.spv", worldVertex)
        || !makeShader("editor_voxel.vert.spv", voxelVertex)
        || !makeShader("editor_world.frag.spv", worldFragment)
        || !makeShader(
            "editor_composite.vert.spv", compositeVertex)
        || !makeShader(
            "editor_composite.frag.spv",
            compositeFragment)) {
        return false;
    }

    const auto shaderStage =
        [](VkShaderStageFlagBits stage, VkShaderModule module) {
            VkPipelineShaderStageCreateInfo result{
                VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO};
            result.stage = stage;
            result.module = module;
            result.pName = "main";
            return result;
        };
    std::array<VkPipelineShaderStageCreateInfo, 2>
        worldStages{{
            shaderStage(
                VK_SHADER_STAGE_VERTEX_BIT, worldVertex),
            shaderStage(
                VK_SHADER_STAGE_FRAGMENT_BIT, worldFragment),
        }};

    VkVertexInputBindingDescription binding{};
    binding.binding = 0;
    binding.stride = sizeof(EditorRenderVertex);
    binding.inputRate = VK_VERTEX_INPUT_RATE_VERTEX;
    constexpr std::array<VkVertexInputAttributeDescription, 2>
        attributes{{
            {
                0, 0, VK_FORMAT_R32G32B32_SFLOAT,
                static_cast<std::uint32_t>(
                    offsetof(EditorRenderVertex, x)),
            },
            {
                1, 0, VK_FORMAT_R32G32B32A32_SFLOAT,
                static_cast<std::uint32_t>(
                    offsetof(EditorRenderVertex, red)),
            },
        }};
    VkPipelineVertexInputStateCreateInfo vertexInput{
        VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO};
    vertexInput.vertexBindingDescriptionCount = 1;
    vertexInput.pVertexBindingDescriptions = &binding;
    vertexInput.vertexAttributeDescriptionCount =
        static_cast<std::uint32_t>(attributes.size());
    vertexInput.pVertexAttributeDescriptions = attributes.data();

    VkPipelineInputAssemblyStateCreateInfo assembly{
        VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO};
    VkPipelineViewportStateCreateInfo viewport{
        VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO};
    viewport.viewportCount = 1;
    viewport.scissorCount = 1;
    VkPipelineRasterizationStateCreateInfo rasterizer{
        VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO};
    rasterizer.polygonMode = VK_POLYGON_MODE_FILL;
    rasterizer.cullMode = VK_CULL_MODE_NONE;
    rasterizer.frontFace = VK_FRONT_FACE_COUNTER_CLOCKWISE;
    rasterizer.lineWidth = 1.0F;
    VkPipelineMultisampleStateCreateInfo multisample{
        VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO};
    multisample.rasterizationSamples = samples_;
    VkPipelineDepthStencilStateCreateInfo depth{
        VK_STRUCTURE_TYPE_PIPELINE_DEPTH_STENCIL_STATE_CREATE_INFO};
    depth.depthTestEnable = VK_TRUE;
    depth.depthWriteEnable = VK_TRUE;
    depth.depthCompareOp = VK_COMPARE_OP_LESS_OR_EQUAL;
    VkPipelineColorBlendAttachmentState blendAttachment{};
    blendAttachment.colorWriteMask =
        VK_COLOR_COMPONENT_R_BIT
        | VK_COLOR_COMPONENT_G_BIT
        | VK_COLOR_COMPONENT_B_BIT
        | VK_COLOR_COMPONENT_A_BIT;
    blendAttachment.blendEnable = VK_TRUE;
    blendAttachment.srcColorBlendFactor =
        VK_BLEND_FACTOR_SRC_ALPHA;
    blendAttachment.dstColorBlendFactor =
        VK_BLEND_FACTOR_ONE_MINUS_SRC_ALPHA;
    blendAttachment.colorBlendOp = VK_BLEND_OP_ADD;
    blendAttachment.srcAlphaBlendFactor = VK_BLEND_FACTOR_ONE;
    blendAttachment.dstAlphaBlendFactor =
        VK_BLEND_FACTOR_ONE_MINUS_SRC_ALPHA;
    blendAttachment.alphaBlendOp = VK_BLEND_OP_ADD;
    VkPipelineColorBlendStateCreateInfo blend{
        VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO};
    blend.attachmentCount = 1;
    blend.pAttachments = &blendAttachment;
    constexpr std::array<VkDynamicState, 2> dynamicStates{{
        VK_DYNAMIC_STATE_VIEWPORT,
        VK_DYNAMIC_STATE_SCISSOR,
    }};
    VkPipelineDynamicStateCreateInfo dynamic{
        VK_STRUCTURE_TYPE_PIPELINE_DYNAMIC_STATE_CREATE_INFO};
    dynamic.dynamicStateCount =
        static_cast<std::uint32_t>(dynamicStates.size());
    dynamic.pDynamicStates = dynamicStates.data();

    const auto makeWorldPipeline =
        [&](VkPrimitiveTopology topology,
            bool depthWrite,
            bool blendEnabled,
            VkPipeline& pipeline) {
            assembly.topology = topology;
            VkPipelineDepthStencilStateCreateInfo pipelineDepth = depth;
            // Lines still depth-test against filled geometry, but must not
            // modify depth and hide later edges within this line batch.
            pipelineDepth.depthWriteEnable =
                depthWrite ? VK_TRUE : VK_FALSE;
            VkPipelineColorBlendAttachmentState pipelineBlendAttachment =
                blendAttachment;
            pipelineBlendAttachment.blendEnable =
                blendEnabled ? VK_TRUE : VK_FALSE;
            VkPipelineColorBlendStateCreateInfo pipelineBlend = blend;
            pipelineBlend.pAttachments = &pipelineBlendAttachment;
            VkGraphicsPipelineCreateInfo pipelineInfo{
                VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO};
            pipelineInfo.stageCount =
                static_cast<std::uint32_t>(worldStages.size());
            pipelineInfo.pStages = worldStages.data();
            pipelineInfo.pVertexInputState = &vertexInput;
            pipelineInfo.pInputAssemblyState = &assembly;
            pipelineInfo.pViewportState = &viewport;
            pipelineInfo.pRasterizationState = &rasterizer;
            pipelineInfo.pMultisampleState = &multisample;
            pipelineInfo.pDepthStencilState = &pipelineDepth;
            pipelineInfo.pColorBlendState = &pipelineBlend;
            pipelineInfo.pDynamicState = &dynamic;
            pipelineInfo.layout = worldPipelineLayout_;
            pipelineInfo.renderPass = worldRenderPass_;
            pipelineInfo.subpass = 0;
            return !failed(
                vkCreateGraphicsPipelines(
                    device_, VK_NULL_HANDLE, 1,
                    &pipelineInfo, nullptr, &pipeline),
                "Unable to create Vulkan world pipeline",
                error);
        };
    if (!makeWorldPipeline(
            VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST,
            true,
            false,
            trianglePipeline_)
        || !makeWorldPipeline(
            VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST,
            false,
            true,
            translucentTrianglePipeline_)
        || !makeWorldPipeline(
            VK_PRIMITIVE_TOPOLOGY_LINE_LIST,
            false,
            true,
            linePipeline_)) {
        return false;
    }

    // Each instance supplies anchor-relative (min, size) and two packed color
    // vectors. The vertex shader expands corners and applies the camera view
    // transform from push constants using the fixed box index table.
    worldStages[0].module = voxelVertex;
    binding.stride = sizeof(EditorVoxelInstance);
    binding.inputRate = VK_VERTEX_INPUT_RATE_INSTANCE;
    std::array<VkVertexInputAttributeDescription, 3> instanceAttributes{{
        {0, 0, VK_FORMAT_R32G32B32A32_SFLOAT,
         static_cast<std::uint32_t>(offsetof(EditorVoxelInstance, min))},
        {1, 0, VK_FORMAT_R32G32B32A32_UINT,
         static_cast<std::uint32_t>(offsetof(EditorVoxelInstance, colors))},
        {2, 0, VK_FORMAT_R32G32B32A32_UINT,
         static_cast<std::uint32_t>(offsetof(EditorVoxelInstance, colors) + 4 * sizeof(std::uint32_t))},
    }};
    vertexInput.vertexAttributeDescriptionCount = static_cast<std::uint32_t>(instanceAttributes.size());
    vertexInput.pVertexAttributeDescriptions = instanceAttributes.data();
    if (!makeWorldPipeline(VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST, true, false, voxelFacePipeline_)
        || !makeWorldPipeline(VK_PRIMITIVE_TOPOLOGY_LINE_LIST, false, true, voxelEdgePipeline_)) {
        return false;
    }

    const std::array<VkPipelineShaderStageCreateInfo, 2>
        compositeStages{{
            shaderStage(
                VK_SHADER_STAGE_VERTEX_BIT, compositeVertex),
            shaderStage(
                VK_SHADER_STAGE_FRAGMENT_BIT, compositeFragment),
        }};
    VkPipelineVertexInputStateCreateInfo noVertexInput{
        VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO};
    VkPipelineInputAssemblyStateCreateInfo triangleAssembly{
        VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO};
    triangleAssembly.topology =
        VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST;
    VkPipelineRasterizationStateCreateInfo compositeRasterizer =
        rasterizer;
    VkPipelineMultisampleStateCreateInfo oneSample = multisample;
    oneSample.rasterizationSamples = VK_SAMPLE_COUNT_1_BIT;
    VkPipelineColorBlendAttachmentState opaqueBlend =
        blendAttachment;
    opaqueBlend.blendEnable = VK_FALSE;
    VkPipelineColorBlendStateCreateInfo opaqueBlendState = blend;
    opaqueBlendState.pAttachments = &opaqueBlend;

    VkGraphicsPipelineCreateInfo compositeInfo{
        VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO};
    compositeInfo.stageCount =
        static_cast<std::uint32_t>(compositeStages.size());
    compositeInfo.pStages = compositeStages.data();
    compositeInfo.pVertexInputState = &noVertexInput;
    compositeInfo.pInputAssemblyState = &triangleAssembly;
    compositeInfo.pViewportState = &viewport;
    compositeInfo.pRasterizationState = &compositeRasterizer;
    compositeInfo.pMultisampleState = &oneSample;
    compositeInfo.pColorBlendState = &opaqueBlendState;
    compositeInfo.pDynamicState = &dynamic;
    compositeInfo.layout = compositePipelineLayout_;
    compositeInfo.renderPass = compositeRenderPass_;
    compositeInfo.subpass = 0;
    const bool compositeCreated = !failed(
        vkCreateGraphicsPipelines(
            device_, VK_NULL_HANDLE, 1,
            &compositeInfo, nullptr,
            &compositePipeline_),
        "Unable to create Vulkan composite pipeline",
        error);
    return compositeCreated;
}

bool VulkanState::updateCompositeDescriptors(std::string& error) {
    std::vector<VkDescriptorSetLayout> layouts(
        swapImages_.size(), compositeSetLayout_);
    VkDescriptorSetAllocateInfo allocationInfo{
        VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO};
    allocationInfo.descriptorPool = descriptorPool_;
    allocationInfo.descriptorSetCount =
        static_cast<std::uint32_t>(layouts.size());
    allocationInfo.pSetLayouts = layouts.data();
    std::vector<VkDescriptorSet> descriptorSets(
        swapImages_.size());
    if (failed(
            vkAllocateDescriptorSets(
                device_, &allocationInfo,
                descriptorSets.data()),
            "Unable to allocate Vulkan composite descriptors",
            error)) {
        return false;
    }

    for (std::size_t index = 0;
         index < swapImages_.size(); ++index) {
        SwapImageResources& image = swapImages_[index];
        image.compositeDescriptor = descriptorSets[index];
        VkDescriptorImageInfo imageInfo{};
        imageInfo.sampler = compositeSampler_;
        imageInfo.imageView =
            samples_ == VK_SAMPLE_COUNT_1_BIT
            ? image.worldColor.view
            : image.worldResolve.view;
        imageInfo.imageLayout =
            VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL;
        VkWriteDescriptorSet write{
            VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET};
        write.dstSet = image.compositeDescriptor;
        write.dstBinding = 0;
        write.descriptorCount = 1;
        write.descriptorType =
            VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
        write.pImageInfo = &imageInfo;
        vkUpdateDescriptorSets(
            device_, 1, &write, 0, nullptr);
    }
    return true;
}

void VulkanState::destroyBuffer(BufferResource& buffer) {
    if (allocator_ && buffer.buffer) {
        vmaDestroyBuffer(
            allocator_, buffer.buffer, buffer.allocation);
        if (allocationCount_ != 0) --allocationCount_;
    }
    buffer = {};
}

void VulkanState::destroyImage(ImageResource& image) {
    if (device_ && image.view) {
        vkDestroyImageView(device_, image.view, nullptr);
    }
    if (allocator_ && image.image) {
        vmaDestroyImage(
            allocator_, image.image, image.allocation);
        if (allocationCount_ != 0) --allocationCount_;
    }
    image = {};
}

bool VulkanState::growFrameBuffers(
    FrameResources& frame,
    VkDeviceSize wantedBytes,
    std::string& error) {
    if (wantedBytes <= frame.vertices.capacityBytes
        && wantedBytes <= frame.staging.capacityBytes) {
        return true;
    }

    const VkDeviceSize minimum =
        4096U * sizeof(EditorRenderVertex);
    const VkDeviceSize wanted = std::max(minimum, wantedBytes);
    if (wanted > static_cast<VkDeviceSize>(
            std::numeric_limits<std::size_t>::max())) {
        error = "Editor vertex batch exceeds addressable memory";
        return false;
    }
    constexpr std::size_t maximumPowerOfTwo =
        std::size_t{1}
        << (std::numeric_limits<std::size_t>::digits - 1);
    if (wanted > maximumPowerOfTwo) {
        error = "Editor vertex batch exceeds buffer growth limits";
        return false;
    }
    const std::size_t capacity =
        std::bit_ceil(static_cast<std::size_t>(wanted));

    BufferResource newStaging;
    VkBufferCreateInfo stagingInfo{
        VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO};
    stagingInfo.size = capacity;
    stagingInfo.usage = VK_BUFFER_USAGE_TRANSFER_SRC_BIT;
    stagingInfo.sharingMode = VK_SHARING_MODE_EXCLUSIVE;
    VmaAllocationCreateInfo stagingAllocation{};
    stagingAllocation.flags =
        VMA_ALLOCATION_CREATE_HOST_ACCESS_SEQUENTIAL_WRITE_BIT
        | VMA_ALLOCATION_CREATE_MAPPED_BIT;
    stagingAllocation.usage =
        VMA_MEMORY_USAGE_AUTO_PREFER_HOST;
    VmaAllocationInfo mappedInfo{};
    VkResult result = vmaCreateBuffer(
        allocator_,
        &stagingInfo,
        &stagingAllocation,
        &newStaging.buffer,
        &newStaging.allocation,
        &mappedInfo);
    if (failed(
            result,
            "Unable to allocate Vulkan staging buffer",
            error)) {
        return false;
    }
    ++allocationCount_;
    newStaging.mapped = mappedInfo.pMappedData;
    newStaging.capacityBytes = capacity;
    if (!newStaging.mapped) {
        error = "Vulkan staging buffer was not mapped";
        destroyBuffer(newStaging);
        return false;
    }

    BufferResource newVertices;
    VkBufferCreateInfo vertexInfo{
        VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO};
    vertexInfo.size = capacity;
    vertexInfo.usage =
        VK_BUFFER_USAGE_TRANSFER_DST_BIT
        | VK_BUFFER_USAGE_VERTEX_BUFFER_BIT | VK_BUFFER_USAGE_INDEX_BUFFER_BIT;
    vertexInfo.sharingMode = VK_SHARING_MODE_EXCLUSIVE;
    VmaAllocationCreateInfo vertexAllocation{};
    vertexAllocation.usage =
        VMA_MEMORY_USAGE_AUTO_PREFER_DEVICE;
    result = vmaCreateBuffer(
        allocator_,
        &vertexInfo,
        &vertexAllocation,
        &newVertices.buffer,
        &newVertices.allocation,
        nullptr);
    if (failed(
            result,
            "Unable to allocate Vulkan vertex buffer",
            error)) {
        destroyBuffer(newStaging);
        return false;
    }
    ++allocationCount_;
    newVertices.capacityBytes = capacity;

    destroyBuffer(frame.staging);
    destroyBuffer(frame.vertices);
    frame.staging = newStaging;
    frame.vertices = newVertices;
    frame.uploaded = {};
    status_.allocationCount = allocationCount_;
    return true;
}

bool VulkanState::uploadRequired(
    FrameResources& resources,
    const EditorRenderFrame& frame,
    VkCommandBuffer commandBuffer,
    std::string& error) {
    if (resources.uploaded.matches(frame)) return true;

    const VkDeviceSize bytes = frame.uploadBytes();
    if (bytes > std::numeric_limits<std::size_t>::max()
        || bytes == std::numeric_limits<VkDeviceSize>::max()) {
        error = "Editor vertex batch is too large";
        return false;
    }
    if (bytes != 0) {
        if (!growFrameBuffers(resources, bytes, error)) {
            return false;
        }
        // Growth replaces both buffers and invalidates the slot. Decide
        // which bytes survive only after the allocation has succeeded.
        const VkDeviceSize offset = resources.uploaded.retainedVoxelBytes(frame);
        if (offset == bytes) return true;
        const VkDeviceSize changed = bytes - offset;
        auto* mapped = static_cast<std::byte*>(resources.staging.mapped);
        if (frame.voxelCount() != 0 && !offset) {
            std::memcpy(mapped, detail::voxelIndices.data(), sizeof(detail::voxelIndices));
            mapped += sizeof(detail::voxelIndices);
            const auto instanceBytes = frame.voxelCount() * sizeof(EditorVoxelInstance);
            std::memcpy(mapped, frame.voxelInstances->data(), instanceBytes);
            mapped += instanceBytes;
        }
        auto* destination = reinterpret_cast<EditorRenderVertex*>(mapped);
        if (!frame.triangles.empty()) {
            std::memcpy(
                destination,
                frame.triangles.data(),
                frame.triangles.size()
                    * sizeof(EditorRenderVertex));
            destination += frame.triangles.size();
        }
        if (!frame.translucentTriangles.empty()) {
            std::memcpy(
                destination,
                frame.translucentTriangles.data(),
                frame.translucentTriangles.size()
                    * sizeof(EditorRenderVertex));
            destination += frame.translucentTriangles.size();
        }
        if (!frame.lines.empty()) {
            std::memcpy(
                destination,
                frame.lines.data(),
                frame.lines.size()
                    * sizeof(EditorRenderVertex));
        }
        if (failed(
                vmaFlushAllocation(
                    allocator_,
                    resources.staging.allocation,
                    0,
                    changed),
                "Unable to flush Vulkan staging memory",
                error)) {
            return false;
        }

        const VkBufferCopy copy{0, offset, changed};
        vkCmdCopyBuffer(
            commandBuffer,
            resources.staging.buffer,
            resources.vertices.buffer,
            1,
            &copy);
        VkBufferMemoryBarrier barrier{
            VK_STRUCTURE_TYPE_BUFFER_MEMORY_BARRIER};
        barrier.srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT;
        barrier.dstAccessMask =
            VK_ACCESS_VERTEX_ATTRIBUTE_READ_BIT | VK_ACCESS_INDEX_READ_BIT;
        barrier.srcQueueFamilyIndex =
            VK_QUEUE_FAMILY_IGNORED;
        barrier.dstQueueFamilyIndex =
            VK_QUEUE_FAMILY_IGNORED;
        barrier.buffer = resources.vertices.buffer;
        barrier.offset = offset;
        barrier.size = changed;
        vkCmdPipelineBarrier(
            commandBuffer,
            VK_PIPELINE_STAGE_TRANSFER_BIT,
            VK_PIPELINE_STAGE_VERTEX_INPUT_BIT,
            0,
            0, nullptr,
            1, &barrier,
            0, nullptr);
    }

    return true;
}

std::uint64_t VulkanState::recordWorld(
    const FrameResources& resources,
    std::uint32_t imageIndex,
    const EditorRenderFrame& frame) {
    std::array<VkClearValue, 2> worldClear{};
    worldClear[0].color.float32[0] = frame.clearRed;
    worldClear[0].color.float32[1] = frame.clearGreen;
    worldClear[0].color.float32[2] = frame.clearBlue;
    worldClear[0].color.float32[3] = frame.clearAlpha;
    worldClear[1].depthStencil = {1.0F, 0};
    VkRenderPassBeginInfo worldBegin{
        VK_STRUCTURE_TYPE_RENDER_PASS_BEGIN_INFO};
    worldBegin.renderPass = worldRenderPass_;
    worldBegin.framebuffer =
        swapImages_[imageIndex].worldFramebuffer;
    worldBegin.renderArea.extent = worldExtent_;
    worldBegin.clearValueCount =
        static_cast<std::uint32_t>(worldClear.size());
    worldBegin.pClearValues = worldClear.data();
    vkCmdBeginRenderPass(
        resources.commandBuffer,
        &worldBegin,
        VK_SUBPASS_CONTENTS_INLINE);

    VkViewport worldViewport{};
    worldViewport.width = static_cast<float>(worldExtent_.width);
    worldViewport.height = static_cast<float>(worldExtent_.height);
    worldViewport.minDepth = 0.0F;
    worldViewport.maxDepth = 1.0F;
    const VkRect2D worldScissor{{0, 0}, worldExtent_};
    vkCmdSetViewport(
        resources.commandBuffer, 0, 1, &worldViewport);
    vkCmdSetScissor(
        resources.commandBuffer, 0, 1, &worldScissor);

    const float ratio =
        frame.farM / (frame.farM - frame.nearM);
    const std::array<float, 16> viewProjection{
        1.0F / frame.horizontalTangent,
        1.0F / frame.verticalTangent,
        -frame.nearM * ratio,
        ratio,
        frame.voxelViewTransform[0], frame.voxelViewTransform[1],
        frame.voxelViewTransform[2], frame.voxelViewTransform[3],
        frame.voxelViewTransform[4], frame.voxelViewTransform[5],
        frame.voxelViewTransform[6], frame.voxelViewTransform[7],
        frame.voxelViewTransform[8], frame.voxelViewTransform[9],
        frame.voxelViewTransform[10], frame.voxelViewTransform[11],
    };
    vkCmdPushConstants(
        resources.commandBuffer,
        worldPipelineLayout_,
        VK_SHADER_STAGE_VERTEX_BIT,
        0,
        sizeof(viewProjection),
        viewProjection.data());

    const auto instances = static_cast<std::uint32_t>(frame.voxelCount());
    const VkDeviceSize instanceOffset = instances ? sizeof(detail::voxelIndices) : 0;
    const VkDeviceSize vertexOffset = frame.voxelBytes();
    const auto bind = [&](VkDeviceSize offset) {
        vkCmdBindVertexBuffers(resources.commandBuffer, 0, 1, &resources.vertices.buffer, &offset);
    };
    std::uint64_t drawCalls = 0;
    if (instances != 0) {
        vkCmdBindIndexBuffer(resources.commandBuffer, resources.vertices.buffer, 0, VK_INDEX_TYPE_UINT16);
        bind(instanceOffset);
        vkCmdBindPipeline(resources.commandBuffer, VK_PIPELINE_BIND_POINT_GRAPHICS, voxelFacePipeline_);
        vkCmdDrawIndexed(resources.commandBuffer, 36, instances, 0, 0, 0);
        ++drawCalls;
    }
    if (!frame.triangles.empty() || !frame.translucentTriangles.empty() || !frame.lines.empty()) {
        bind(vertexOffset);
    }
    if (!frame.triangles.empty()) {
        vkCmdBindPipeline(
            resources.commandBuffer,
            VK_PIPELINE_BIND_POINT_GRAPHICS,
            trianglePipeline_);
        vkCmdDraw(
            resources.commandBuffer,
            static_cast<std::uint32_t>(
                frame.triangles.size()),
            1, 0, 0);
        ++drawCalls;
    }
    if (!frame.translucentTriangles.empty()) {
        vkCmdBindPipeline(
            resources.commandBuffer,
            VK_PIPELINE_BIND_POINT_GRAPHICS,
            translucentTrianglePipeline_);
        vkCmdDraw(
            resources.commandBuffer,
            static_cast<std::uint32_t>(
                frame.translucentTriangles.size()),
            1,
            static_cast<std::uint32_t>(
                frame.triangles.size()),
            0);
        ++drawCalls;
    }
    const auto drawLines = [&](std::size_t start, std::size_t count) {
        if (count == 0) return;
        vkCmdBindPipeline(resources.commandBuffer, VK_PIPELINE_BIND_POINT_GRAPHICS, linePipeline_);
        const auto first = frame.triangles.size() + frame.translucentTriangles.size() + start;
        vkCmdDraw(resources.commandBuffer, static_cast<std::uint32_t>(count), 1,
                  static_cast<std::uint32_t>(first), 0);
        ++drawCalls;
    };
    if (instances != 0) {
        // Preserve blending order between the grid, voxel edges and authored lines.
        drawLines(0, frame.gridVertices);
        bind(instanceOffset);
        vkCmdBindPipeline(resources.commandBuffer, VK_PIPELINE_BIND_POINT_GRAPHICS, voxelEdgePipeline_);
        vkCmdDrawIndexed(resources.commandBuffer, 24, instances, 36, 0, 0);
        ++drawCalls;
        if (frame.gridVertices < frame.lines.size()) {
            bind(vertexOffset);
            drawLines(frame.gridVertices, frame.lines.size() - frame.gridVertices);
        }
    } else {
        drawLines(0, frame.lines.size());
    }
    vkCmdEndRenderPass(resources.commandBuffer);
    return drawCalls;
}

bool VulkanState::recordCommands(
    FrameResources& resources,
    std::uint32_t imageIndex,
    const EditorRenderFrame& frame,
    EditorOverlayRecorder overlayRecorder,
    void* overlayUserData,
    std::string& error) {
    VkCommandBufferBeginInfo beginInfo{
        VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO};
    beginInfo.flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT;
    if (failed(
            vkBeginCommandBuffer(
                resources.commandBuffer, &beginInfo),
            "Unable to begin Vulkan command recording",
            error)) {
        return false;
    }
    if (resources.timestampQueries) {
        vkCmdResetQueryPool(
            resources.commandBuffer,
            resources.timestampQueries,
            0, 2);
        vkCmdWriteTimestamp(
            resources.commandBuffer,
            VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT,
            resources.timestampQueries,
            0);
    }

    if (!uploadRequired(
            resources, frame,
            resources.commandBuffer, error)) {
        vkEndCommandBuffer(resources.commandBuffer);
        return false;
    }

    // Reacquisition and the image fence protect this stored attachment.
    // Its last world pass made the result visible to subsequent shader reads.
    // The swap-chain composite and UI overlay are still recorded every time.
    std::uint64_t drawCalls = 0;
    if (!swapImages_[imageIndex].renderedWorld.matches(
            frame, worldExtent_.width, worldExtent_.height)) {
        drawCalls = recordWorld(resources, imageIndex, frame);
    }

    VkClearValue compositeClear{};
    compositeClear.color.float32[0] = frame.clearRed;
    compositeClear.color.float32[1] = frame.clearGreen;
    compositeClear.color.float32[2] = frame.clearBlue;
    compositeClear.color.float32[3] = frame.clearAlpha;
    VkRenderPassBeginInfo compositeBegin{
        VK_STRUCTURE_TYPE_RENDER_PASS_BEGIN_INFO};
    compositeBegin.renderPass = compositeRenderPass_;
    compositeBegin.framebuffer =
        swapImages_[imageIndex].compositeFramebuffer;
    compositeBegin.renderArea.extent = swapExtent_;
    compositeBegin.clearValueCount = 1;
    compositeBegin.pClearValues = &compositeClear;
    vkCmdBeginRenderPass(
        resources.commandBuffer,
        &compositeBegin,
        VK_SUBPASS_CONTENTS_INLINE);

    const VkRect2D compositeScissor = clippedViewportRect(
        frame.viewport, swapExtent_.width, swapExtent_.height);
    VkViewport compositeViewport{};
    compositeViewport.x =
        static_cast<float>(compositeScissor.offset.x);
    compositeViewport.y =
        static_cast<float>(compositeScissor.offset.y);
    compositeViewport.width =
        static_cast<float>(std::max(
            compositeScissor.extent.width, 1U));
    compositeViewport.height =
        static_cast<float>(std::max(
            compositeScissor.extent.height, 1U));
    compositeViewport.minDepth = 0.0F;
    compositeViewport.maxDepth = 1.0F;
    vkCmdSetViewport(
        resources.commandBuffer,
        0, 1, &compositeViewport);
    vkCmdSetScissor(
        resources.commandBuffer,
        0, 1, &compositeScissor);
    if (compositeScissor.extent.width != 0
        && compositeScissor.extent.height != 0) {
        vkCmdBindPipeline(
            resources.commandBuffer,
            VK_PIPELINE_BIND_POINT_GRAPHICS,
            compositePipeline_);
        vkCmdBindDescriptorSets(
            resources.commandBuffer,
            VK_PIPELINE_BIND_POINT_GRAPHICS,
            compositePipelineLayout_,
            0, 1,
            &swapImages_[imageIndex].compositeDescriptor,
            0, nullptr);
        vkCmdDraw(resources.commandBuffer, 3, 1, 0, 0);
        ++drawCalls;
    }

    if (overlayRecorder) {
        overlayRecorder(
            overlayUserData,
            reinterpret_cast<void*>(
                resources.commandBuffer));
        ++drawCalls;
    }
    vkCmdEndRenderPass(resources.commandBuffer);

    if (resources.timestampQueries) {
        vkCmdWriteTimestamp(
            resources.commandBuffer,
            VK_PIPELINE_STAGE_BOTTOM_OF_PIPE_BIT,
            resources.timestampQueries,
            1);
    }
    if (failed(
            vkEndCommandBuffer(resources.commandBuffer),
            "Unable to finish Vulkan command recording",
            error)) {
        return false;
    }
    status_.drawCalls = drawCalls;
    return true;
}

EditorFrameReport VulkanState::frameFailure(
    VkResult result,
    std::string operation) {
    if (result == VK_ERROR_DEVICE_LOST) deviceLost_ = true;
    return frameError(std::move(operation) + ": " + vkResultName(result));
}

EditorFrameReport VulkanState::render(
    const EditorRenderFrame& frame,
    EditorOverlayRecorder overlayRecorder,
    void* overlayUserData) {
    const auto cpuStart = std::chrono::steady_clock::now();
    if (deviceLost_) {
        return {
            EditorFrameOutcome::DeviceLost,
            false, false, true,
            "Vulkan device is lost; recovery is required",
        };
    }
    if (frameFailed_) {
        return {
            EditorFrameOutcome::Error,
            false, false, true,
            "Vulkan frame failed; renderer replacement is required",
        };
    }
    if (!frames_[currentFrame_].uploaded.valid(frame)) {
        return {
            EditorFrameOutcome::Error,
            false, false, false,
            "Invalid editor render frame",
        };
    }

    int pixelWidth = 0;
    int pixelHeight = 0;
    SDL_GetWindowSizeInPixels(
        createInfo_.window, &pixelWidth, &pixelHeight);
    if (pixelWidth <= 0 || pixelHeight <= 0) {
        minimized_ = true;
        return {
            EditorFrameOutcome::SkippedMinimized,
            false, false, false,
            "Window is minimized",
        };
    }
    const VkRect2D visibleViewport = clippedViewportRect(
        frame.viewport,
        static_cast<std::uint32_t>(pixelWidth),
        static_cast<std::uint32_t>(pixelHeight));
    targetViewportExtent_ = {
        std::max(visibleViewport.extent.width, 1U),
        std::max(visibleViewport.extent.height, 1U),
    };
    const EditorOffscreenTargetPlan targetPlan =
        planEditorOffscreenTarget(
            targetViewportExtent_.width,
            targetViewportExtent_.height,
            configuredRenderScalePercent_,
            status_.effective.msaaSamples,
            static_cast<std::uint32_t>(
                std::max<std::size_t>(swapImages_.size(), 1)),
            physicalProperties_.limits.maxImageDimension2D,
            status_.dedicatedVideoMemoryBytes);
    const bool windowExtentChanged =
        static_cast<std::uint32_t>(pixelWidth) != swapExtent_.width
        || static_cast<std::uint32_t>(pixelHeight) != swapExtent_.height;
    const bool worldExtentChanged =
        targetPlan.width != worldExtent_.width
        || targetPlan.height != worldExtent_.height;
    if (minimized_ || windowExtentChanged || worldExtentChanged) {
        minimized_ = false;
        std::string resizeError;
        if (!recreateSwapchain(resizeError)) {
            return frameError(std::move(resizeError));
        }
    }

    FrameResources& resources = frames_[currentFrame_];
    VkResult result = vkWaitForFences(
        device_, 1, &resources.fence,
        VK_TRUE, kFenceTimeoutNs);
    if (result != VK_SUCCESS) {
        return frameFailure(
            result, "Unable to wait for Vulkan frame");
    }
    if (resources.timestampQueries
        && resources.timestampSubmitted) {
        std::array<std::uint64_t, 2> timestamps{};
        const VkResult queryResult = vkGetQueryPoolResults(
            device_,
            resources.timestampQueries,
            0, 2,
            sizeof(timestamps),
            timestamps.data(),
            sizeof(std::uint64_t),
            VK_QUERY_RESULT_64_BIT);
        if (queryResult == VK_SUCCESS
            && timestamps[1] >= timestamps[0]) {
            const double nanoseconds =
                static_cast<double>(
                    timestamps[1] - timestamps[0])
                * static_cast<double>(
                    physicalProperties_.limits.timestampPeriod);
            status_.gpuFrameTimeMs =
                nanoseconds / 1'000'000.0;
        }
    }

    std::uint32_t imageIndex = 0;
    result = vkAcquireNextImageKHR(
        device_, swapchain_, kFenceTimeoutNs,
        resources.imageAvailable,
        VK_NULL_HANDLE,
        &imageIndex);
    if (result == VK_ERROR_OUT_OF_DATE_KHR) {
        std::string recreateError;
        if (!recreateSwapchain(recreateError)) {
            return frameError(std::move(recreateError));
        }
        return {
            EditorFrameOutcome::Reconfigured,
            false, false, false,
            "Swap chain recreated",
        };
    }
    if (result == VK_ERROR_SURFACE_LOST_KHR) {
        std::string surfaceError;
        if (!recreateSurfaceAndSwapchain(surfaceError)) {
            return frameError(std::move(surfaceError));
        }
        return {
            EditorFrameOutcome::Reconfigured,
            false, false, false,
            "Vulkan surface recreated",
        };
    }
    const bool suboptimal = result == VK_SUBOPTIMAL_KHR;
    if (result != VK_SUCCESS && !suboptimal) {
        return frameFailure(
            result, "Unable to acquire Vulkan swap-chain image");
    }
    if (imageIndex >= swapImages_.size()) {
        return frameError("Vulkan returned an invalid swap-chain image");
    }

    if (imageInFlight_[imageIndex]
        && imageInFlight_[imageIndex] != resources.fence) {
        result = vkWaitForFences(
            device_, 1, &imageInFlight_[imageIndex],
            VK_TRUE, kFenceTimeoutNs);
        if (result != VK_SUCCESS) {
            return frameFailure(
                result,
                "Unable to wait for Vulkan swap-chain image");
        }
    }

    result = vkResetCommandPool(
        device_, resources.commandPool, 0);
    if (result != VK_SUCCESS) {
        return frameFailure(
            result, "Unable to reset Vulkan command pool");
    }
    std::string recordError;
    if (!recordCommands(
            resources, imageIndex, frame,
            overlayRecorder, overlayUserData,
            recordError)) {
        return frameError(std::move(recordError));
    }

    result = vkResetFences(device_, 1, &resources.fence);
    if (result != VK_SUCCESS) {
        return frameFailure(
            result, "Unable to reset Vulkan frame fence");
    }

    const VkPipelineStageFlags waitStage =
        VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT;
    VkSubmitInfo submitInfo{
        VK_STRUCTURE_TYPE_SUBMIT_INFO};
    submitInfo.waitSemaphoreCount = 1;
    submitInfo.pWaitSemaphores = &resources.imageAvailable;
    submitInfo.pWaitDstStageMask = &waitStage;
    submitInfo.commandBufferCount = 1;
    submitInfo.pCommandBuffers = &resources.commandBuffer;
    submitInfo.signalSemaphoreCount = 1;
    submitInfo.pSignalSemaphores =
        &swapImages_[imageIndex].renderFinished;
    result = vkQueueSubmit(
        queue_, 1, &submitInfo, resources.fence);
    if (result != VK_SUCCESS) {
        // A failed submit leaves the reset fence unsignalled. Stop frame reuse,
        // but only actual device loss permits skipping the outstanding queue
        // drain: other frame slots can still be executing after submission OOM.
        return frameFailure(
            result, "Unable to submit Vulkan frame");
    }
    imageInFlight_[imageIndex] = resources.fence;
    swapImages_[imageIndex].renderedWorld.submitted(
        frame, worldExtent_.width, worldExtent_.height);
    // A resize can change the active frame slot. Publish only the upload
    // belonging to the slot whose commands were successfully submitted.
    if (!resources.uploaded.matches(frame)) {
        const auto retained = resources.uploaded.retainedVoxelBytes(frame);
        status_.uploadedVertices += frame.vertexCount() - (retained ? frame.voxelCount() * 8ULL : 0ULL);
        status_.uploadBytes += frame.uploadBytes() - retained;
        resources.uploaded.submitted(frame);
    }
    resources.timestampSubmitted =
        resources.timestampQueries != VK_NULL_HANDLE;

    VkPresentInfoKHR presentInfo{
        VK_STRUCTURE_TYPE_PRESENT_INFO_KHR};
    presentInfo.waitSemaphoreCount = 1;
    presentInfo.pWaitSemaphores =
        &swapImages_[imageIndex].renderFinished;
    presentInfo.swapchainCount = 1;
    presentInfo.pSwapchains = &swapchain_;
    presentInfo.pImageIndices = &imageIndex;
    result = vkQueuePresentKHR(queue_, &presentInfo);
    currentFrame_ = (currentFrame_ + 1) % frames_.size();

    if (result == VK_ERROR_DEVICE_LOST) {
        return frameFailure(
            result, "Unable to present Vulkan frame");
    }
    if (result == VK_ERROR_SURFACE_LOST_KHR) {
        std::string surfaceError;
        if (!recreateSurfaceAndSwapchain(surfaceError)) {
            return frameError(std::move(surfaceError), true);
        }
        return {
            EditorFrameOutcome::Reconfigured,
            true, false, false,
            "Vulkan surface recreated",
        };
    }
    if (result != VK_SUCCESS
        && result != VK_ERROR_OUT_OF_DATE_KHR
        && result != VK_SUBOPTIMAL_KHR) {
        return frameFailure(
            result, "Unable to present Vulkan frame");
    }
    if (result == VK_ERROR_OUT_OF_DATE_KHR
        || result == VK_SUBOPTIMAL_KHR
        || suboptimal) {
        std::string recreateError;
        if (!recreateSwapchain(recreateError)) {
            return frameError(std::move(recreateError), true);
        }
        return {
            EditorFrameOutcome::Reconfigured,
            true,
            result == VK_SUCCESS || result == VK_SUBOPTIMAL_KHR,
            false,
            "Swap chain recreated after presentation",
        };
    }
    const auto cpuEnd = std::chrono::steady_clock::now();
    const double cpuMilliseconds =
        std::chrono::duration<double, std::milli>(
            cpuEnd - cpuStart).count();
    status_.cpuFrameTimeMs = cpuMilliseconds;
    const double presentationInterval =
        std::chrono::duration<double>(
            cpuEnd - lastPresentedAt_).count();
    if (presentationInterval > 0.0) {
        status_.framesPerSecond =
            1.0 / presentationInterval;
    }
    lastPresentedAt_ = cpuEnd;
    status_.allocationCount = allocationCount_;
    return {
        EditorFrameOutcome::Presented,
        true, true, false, {},
    };
}

bool VulkanState::waitForOutstandingWork(std::string& error) {
    if (!device_ || deviceLost_) {
        error = deviceLost_
            ? "Vulkan device was lost"
            : "Vulkan device is unavailable";
        return false;
    }
    // All rendering and presentation use this queue. Its idle wait drains
    // successfully submitted work without waiting on a reset frame fence whose
    // submission failed, and also covers presentation's semaphore lifetime.
    const VkResult queueResult = vkQueueWaitIdle(queue_);
    if (failed(
            queueResult,
            "Unable to drain Vulkan presentation work",
            error)) {
        return false;
    }
    error.clear();
    return true;
}

void VulkanState::destroySwapchainResources() {
    if (!device_) return;

    // Teardown also runs during allocation-failure unwinding. Do not allocate
    // a temporary collection before releasing the already-owned resources.
    for (const SwapImageResources& image : swapImages_) {
        if (descriptorPool_ && image.compositeDescriptor) {
            vkFreeDescriptorSets(
                device_, descriptorPool_, 1, &image.compositeDescriptor);
        }
    }

    for (SwapImageResources& image : swapImages_) {
        if (image.compositeFramebuffer) {
            vkDestroyFramebuffer(
                device_, image.compositeFramebuffer, nullptr);
        }
        if (image.worldFramebuffer) {
            vkDestroyFramebuffer(
                device_, image.worldFramebuffer, nullptr);
        }
        if (image.renderFinished) {
            vkDestroySemaphore(
                device_, image.renderFinished, nullptr);
        }
        destroyImage(image.depth);
        destroyImage(image.worldResolve);
        destroyImage(image.worldColor);
        if (image.swapView) {
            vkDestroyImageView(
                device_, image.swapView, nullptr);
        }
        image = {};
    }
    swapImages_.clear();
    imageInFlight_.clear();

    if (swapchain_) {
        vkDestroySwapchainKHR(device_, swapchain_, nullptr);
        swapchain_ = VK_NULL_HANDLE;
    }
    swapExtent_ = {};
    worldExtent_ = {};
    currentFrame_ = 0;
    status_.allocationCount = allocationCount_;
}

void VulkanState::destroyPipelinesAndRenderPasses() {
    if (!device_) return;
    if (compositePipeline_) {
        vkDestroyPipeline(
            device_, compositePipeline_, nullptr);
        compositePipeline_ = VK_NULL_HANDLE;
    }
    if (voxelEdgePipeline_) {
        vkDestroyPipeline(device_, voxelEdgePipeline_, nullptr);
        voxelEdgePipeline_ = VK_NULL_HANDLE;
    }
    if (voxelFacePipeline_) {
        vkDestroyPipeline(device_, voxelFacePipeline_, nullptr);
        voxelFacePipeline_ = VK_NULL_HANDLE;
    }
    if (linePipeline_) {
        vkDestroyPipeline(device_, linePipeline_, nullptr);
        linePipeline_ = VK_NULL_HANDLE;
    }
    if (translucentTrianglePipeline_) {
        vkDestroyPipeline(
            device_, translucentTrianglePipeline_, nullptr);
        translucentTrianglePipeline_ = VK_NULL_HANDLE;
    }
    if (trianglePipeline_) {
        vkDestroyPipeline(
            device_, trianglePipeline_, nullptr);
        trianglePipeline_ = VK_NULL_HANDLE;
    }
    if (compositeRenderPass_) {
        vkDestroyRenderPass(
            device_, compositeRenderPass_, nullptr);
        compositeRenderPass_ = VK_NULL_HANDLE;
    }
    if (worldRenderPass_) {
        vkDestroyRenderPass(
            device_, worldRenderPass_, nullptr);
        worldRenderPass_ = VK_NULL_HANDLE;
    }
    pipelineFormat_ = VK_FORMAT_UNDEFINED;
    pipelineSamples_ = VK_SAMPLE_COUNT_1_BIT;
}

void VulkanState::destroyFrameResources() {
    if (!device_) {
        frames_.clear();
        return;
    }
    for (FrameResources& frame : frames_) {
        destroyBuffer(frame.vertices);
        destroyBuffer(frame.staging);
        if (frame.imageAvailable) {
            vkDestroySemaphore(
                device_, frame.imageAvailable, nullptr);
        }
        if (frame.timestampQueries) {
            vkDestroyQueryPool(
                device_, frame.timestampQueries, nullptr);
        }
        if (frame.fence) {
            vkDestroyFence(device_, frame.fence, nullptr);
        }
        if (frame.commandPool) {
            vkDestroyCommandPool(
                device_, frame.commandPool, nullptr);
        }
        frame = {};
    }
    frames_.clear();
}

bool VulkanState::recreateSwapchain(std::string& error) {
    if (!waitForOutstandingWork(error)) return false;
    destroySwapchainResources();
    ++generation_;
    return createSwapchain(error);
}

bool VulkanState::recreateSurfaceAndSwapchain(
    std::string& error) {
    if (!waitForOutstandingWork(error)) return false;
    destroySwapchainResources();
    if (surface_) {
        SDL_Vulkan_DestroySurface(
            instance_, surface_, nullptr);
        surface_ = VK_NULL_HANDLE;
    }
    if (!createSurface(error)) return false;

    VkBool32 supported = VK_FALSE;
    const VkResult supportResult =
        vkGetPhysicalDeviceSurfaceSupportKHR(
            physicalDevice_, queueFamily_,
            surface_, &supported);
    if (failed(
            supportResult,
            "Unable to validate the recreated Vulkan surface",
            error)
        || supported != VK_TRUE) {
        if (error.empty()) {
            error =
                "Selected Vulkan queue cannot present to "
                "the recreated surface";
        }
        return false;
    }
    ++generation_;
    return createSwapchain(error);
}

void VulkanState::shutdown() {
    if (device_ && !deviceLost_) {
        // Destruction must not allocate an error message that nobody reads.
        // Keep the same queue drain and actual device-loss bookkeeping.
        if (vkQueueWaitIdle(queue_) == VK_ERROR_DEVICE_LOST) deviceLost_ = true;
    }
    destroySwapchainResources();
    destroyPipelinesAndRenderPasses();
    destroyFrameResources();

    if (device_) {
        if (compositePipelineLayout_) {
            vkDestroyPipelineLayout(
                device_, compositePipelineLayout_, nullptr);
        }
        if (worldPipelineLayout_) {
            vkDestroyPipelineLayout(
                device_, worldPipelineLayout_, nullptr);
        }
        if (compositeSampler_) {
            vkDestroySampler(
                device_, compositeSampler_, nullptr);
        }
        if (descriptorPool_) {
            vkDestroyDescriptorPool(
                device_, descriptorPool_, nullptr);
        }
        if (compositeSetLayout_) {
            vkDestroyDescriptorSetLayout(
                device_, compositeSetLayout_, nullptr);
        }
    }
    compositePipelineLayout_ = VK_NULL_HANDLE;
    worldPipelineLayout_ = VK_NULL_HANDLE;
    compositeSampler_ = VK_NULL_HANDLE;
    descriptorPool_ = VK_NULL_HANDLE;
    compositeSetLayout_ = VK_NULL_HANDLE;

    if (allocator_) {
        vmaDestroyAllocator(allocator_);
        allocator_ = {};
    }
    allocationCount_ = 0;
    if (device_) {
        vkDestroyDevice(device_, nullptr);
        device_ = VK_NULL_HANDLE;
    }
    queue_ = VK_NULL_HANDLE;
    physicalDevice_ = VK_NULL_HANDLE;

    if (surface_) {
        SDL_Vulkan_DestroySurface(
            instance_, surface_, nullptr);
        surface_ = VK_NULL_HANDLE;
    }
    if (debugMessenger_ && vkDestroyDebugUtilsMessengerEXT) {
        vkDestroyDebugUtilsMessengerEXT(
            instance_, debugMessenger_, nullptr);
        debugMessenger_ = VK_NULL_HANDLE;
    }
    if (instance_) {
        vkDestroyInstance(instance_, nullptr);
        instance_ = VK_NULL_HANDLE;
    }
    if (sdlVulkanLoaded_) {
        SDL_Vulkan_UnloadLibrary();
        sdlVulkanLoaded_ = false;
    }
}

EditorRendererNativeHandles VulkanState::nativeHandles() const {
    EditorRendererNativeHandles handles;
    handles.instance = handleBits(instance_);
    handles.physicalDevice = handleBits(physicalDevice_);
    handles.device = handleBits(device_);
    handles.queue = handleBits(queue_);
    handles.renderPass = handleBits(compositeRenderPass_);
    handles.descriptorPool = handleBits(descriptorPool_);
    handles.queueFamily = queueFamily_;
    handles.colorFormat =
        static_cast<std::uint32_t>(swapFormat_);
    handles.sampleCount = 1;
    handles.minimumImageCount = std::max<std::uint32_t>(
        2, static_cast<std::uint32_t>(frames_.size()));
    handles.imageCount =
        static_cast<std::uint32_t>(swapImages_.size());
    handles.generation = generation_;
    return handles;
}

std::string VulkanState::graphicsInfo() const {
    std::ostringstream info;
    info << "Renderer: Vulkan\n"
         << "Adapter: " << status_.effectiveGpuName << '\n'
         << "API: " << status_.apiVersion << '\n'
         << "Driver: " << status_.driverVersion << '\n'
         << "Dedicated VRAM: "
         << status_.dedicatedVideoMemoryBytes << " bytes\n"
         << "Render extent: " << status_.renderWidth
         << 'x' << status_.renderHeight << '\n'
         << "Swap-chain images: " << swapImages_.size() << '\n'
         << "Frames in flight: " << frames_.size() << '\n'
         << "MSAA: " << status_.effective.msaaSamples << "x\n"
         << "Uploads: " << status_.uploadBytes
         << " bytes / " << status_.uploadedVertices
         << " vertices\n"
         << "Live allocations: " << allocationCount_;
    if (validationEnabled_) {
        info << "\nValidation: enabled";
    }
    if (!status_.fallbackReason.empty()) {
        info << "\nFallbacks: " << status_.fallbackReason;
    }
    return info.str();
}

// Fault injection is confined to an explicitly requested smoke-test process.
// The original dispatch is restored and the real queue is drained even when
// a regression is detected, so externally owned ImGui resources remain safe.
class SmokeFailureInjection {
public:
    explicit SmokeFailureInjection(std::string_view operation, VkQueue queue)
        : operation_(operation), queue_(queue) {
        active_ = this;
        vkResetCommandPool = resetCommandPool;
        vkResetFences = resetFences;
        vkEndCommandBuffer = endCommandBuffer;
        vkQueueSubmit = queueSubmit;
        vkQueuePresentKHR = queuePresent;
        vkAcquireNextImageKHR = acquireNextImage;
        vkWaitForFences = waitForFences;
        vkQueueWaitIdle = queueWaitIdle;
    }

    ~SmokeFailureInjection() {
        vkResetCommandPool = originalResetCommandPool_;
        vkResetFences = originalResetFences_;
        vkEndCommandBuffer = originalEndCommandBuffer_;
        vkQueueSubmit = originalQueueSubmit_;
        vkQueuePresentKHR = originalQueuePresent_;
        vkAcquireNextImageKHR = originalAcquireNextImage_;
        vkWaitForFences = originalWaitForFences_;
        vkQueueWaitIdle = originalQueueWaitIdle_;
        active_ = nullptr;
        // In particular, the unfixed submit-OOM path falsely labels the real
        // device lost and skips this drain during ordinary teardown.
        static_cast<void>(originalQueueWaitIdle_(queue_));
    }

    SmokeFailureInjection(const SmokeFailureInjection&) = delete;
    SmokeFailureInjection& operator=(const SmokeFailureInjection&) = delete;

    [[nodiscard]] bool injected() const { return injected_; }
    [[nodiscard]] bool drained() const { return drained_; }
    [[nodiscard]] bool waitedOnUnsubmittedFence() const {
        return waitedOnUnsubmittedFence_;
    }
    [[nodiscard]] std::uint32_t submissionAttempts() const {
        return submissionAttempts_;
    }

private:
    std::string_view operation_;
    VkQueue queue_;
    bool injected_{};
    bool drained_{};
    bool waitedOnUnsubmittedFence_{};
    std::uint32_t submissionAttempts_{};
    VkFence unsubmittedFence_{VK_NULL_HANDLE};
    PFN_vkResetCommandPool originalResetCommandPool_{vkResetCommandPool};
    PFN_vkResetFences originalResetFences_{vkResetFences};
    PFN_vkEndCommandBuffer originalEndCommandBuffer_{vkEndCommandBuffer};
    PFN_vkQueueSubmit originalQueueSubmit_{vkQueueSubmit};
    PFN_vkQueuePresentKHR originalQueuePresent_{vkQueuePresentKHR};
    PFN_vkAcquireNextImageKHR originalAcquireNextImage_{vkAcquireNextImageKHR};
    PFN_vkWaitForFences originalWaitForFences_{vkWaitForFences};
    PFN_vkQueueWaitIdle originalQueueWaitIdle_{vkQueueWaitIdle};
    inline static SmokeFailureInjection* active_{};

    bool fail(std::string_view operation) {
        if (injected_ || operation_ != operation) return false;
        injected_ = true;
        return true;
    }

    static VKAPI_ATTR VkResult VKAPI_CALL resetCommandPool(
        VkDevice device, VkCommandPool pool, VkCommandPoolResetFlags flags) {
        if (active_->fail("reset-pool")) return VK_ERROR_OUT_OF_HOST_MEMORY;
        return active_->originalResetCommandPool_(device, pool, flags);
    }
    static VKAPI_ATTR VkResult VKAPI_CALL resetFences(
        VkDevice device, std::uint32_t count, const VkFence* fences) {
        if (active_->fail("reset-fence")) return VK_ERROR_OUT_OF_HOST_MEMORY;
        return active_->originalResetFences_(device, count, fences);
    }
    static VKAPI_ATTR VkResult VKAPI_CALL endCommandBuffer(
        VkCommandBuffer commandBuffer) {
        if (active_->fail("record-end")) return VK_ERROR_OUT_OF_HOST_MEMORY;
        return active_->originalEndCommandBuffer_(commandBuffer);
    }
    static VKAPI_ATTR VkResult VKAPI_CALL queueSubmit(
        VkQueue queue, std::uint32_t count, const VkSubmitInfo* submits,
        VkFence fence) {
        ++active_->submissionAttempts_;
        if (active_->fail("submit")) {
            active_->unsubmittedFence_ = fence;
            return VK_ERROR_OUT_OF_HOST_MEMORY;
        }
        return active_->originalQueueSubmit_(queue, count, submits, fence);
    }
    static VKAPI_ATTR VkResult VKAPI_CALL queuePresent(
        VkQueue queue, const VkPresentInfoKHR* present) {
        if (active_->fail("present") || active_->fail("present-suboptimal")) {
            return VK_ERROR_OUT_OF_HOST_MEMORY;
        }
        return active_->originalQueuePresent_(queue, present);
    }
    static VKAPI_ATTR VkResult VKAPI_CALL acquireNextImage(
        VkDevice device, VkSwapchainKHR swapchain, std::uint64_t timeout,
        VkSemaphore semaphore, VkFence fence, std::uint32_t* imageIndex) {
        const VkResult result = active_->originalAcquireNextImage_(
            device, swapchain, timeout, semaphore, fence, imageIndex);
        return result == VK_SUCCESS && active_->operation_ == "present-suboptimal"
            ? VK_SUBOPTIMAL_KHR : result;
    }
    static VKAPI_ATTR VkResult VKAPI_CALL waitForFences(
        VkDevice device, std::uint32_t count, const VkFence* fences,
        VkBool32 waitAll, std::uint64_t timeout) {
        if (active_->unsubmittedFence_) {
            for (std::uint32_t index = 0; index < count; ++index) {
                if (fences[index] == active_->unsubmittedFence_) {
                    active_->waitedOnUnsubmittedFence_ = true;
                    return VK_TIMEOUT;
                }
            }
        }
        return active_->originalWaitForFences_(
            device, count, fences, waitAll, timeout);
    }
    static VKAPI_ATTR VkResult VKAPI_CALL queueWaitIdle(VkQueue queue) {
        const VkResult result = active_->originalQueueWaitIdle_(queue);
        if (result == VK_SUCCESS) active_->drained_ = true;
        return result;
    }
};

class VulkanEditorRenderer final : public IEditorRenderer {
public:
    [[nodiscard]] bool initialize(
        const EditorRendererCreateInfo& createInfo,
        const GraphicsPreferences& preferences,
        std::string& error) {
        createInfo_ = createInfo;
        auto initial = std::make_unique<VulkanState>();
        if (!initial->initialize(
                createInfo_, preferences, 1, error)) {
            return false;
        }
        state_ = std::move(initial);
        generation_ = 1;
        return true;
    }

    [[nodiscard]] GraphicsCapabilities capabilities()
        const override {
        return state_ ? state_->capabilities()
                      : GraphicsCapabilities{};
    }

    [[nodiscard]] GraphicsStatus status() const override {
        return state_ ? state_->status() : GraphicsStatus{};
    }

    [[nodiscard]] bool stageConfiguration(
        const GraphicsPreferences& preferences,
        std::string& error) override {
        if (!state_) {
            error = "Vulkan renderer is shut down";
            return false;
        }
        if (preferences.backend == GraphicsBackend::Portable
            || forceSoftwareRendererFromEnvironment()) {
            error =
                "Switching to the portable renderer is handled "
                "by the SDL editor shell";
            return false;
        }
        const GraphicsNormalization normalized =
            normalizeGraphicsPreferences(
                preferences, state_->capabilities(), false);
        if (!normalized.adapterIndex) {
            error = normalized.warnings.empty()
                ? "No eligible Vulkan adapter is available"
                : normalized.warnings.front();
            return false;
        }
        staged_ = preferences;
        error.clear();
        return true;
    }

    [[nodiscard]] bool applyStagedConfiguration(
        std::string& error) override {
        if (!staged_) {
            error.clear();
            return true;
        }
        if (!state_) {
            error = "Vulkan renderer is shut down";
            return false;
        }

        // volk's default dispatch table is process-global. Never initialize a
        // second instance/device while the old state is alive: doing so would
        // redirect old-state destruction through the new device's entry
        // points, which is unsafe when adapters or ICDs differ.
        const GraphicsPreferences previous =
            state_->status().requested;
        state_->shutdown();
        state_.reset();

        const std::uint64_t nextGeneration = generation_ + 1;
        auto replacement = std::make_unique<VulkanState>();
        if (!replacement->initialize(
                createInfo_, *staged_,
                nextGeneration, error)) {
            const std::string applyError = error;
            replacement.reset();

            auto rollback = std::make_unique<VulkanState>();
            std::string rollbackError;
            if (rollback->initialize(
                    createInfo_, previous,
                    nextGeneration, rollbackError)) {
                state_ = std::move(rollback);
                generation_ = nextGeneration;
                error = applyError;
            } else {
                rollback.reset();
                error = applyError
                    + "; restoring the previous Vulkan configuration "
                      "also failed: "
                    + rollbackError;
            }
            return false;
        }
        state_ = std::move(replacement);
        generation_ = nextGeneration;
        staged_.reset();
        return true;
    }

    void discardStagedConfiguration() override {
        staged_.reset();
    }

    [[nodiscard]] EditorFrameReport render(
        const EditorRenderFrame& frame) override {
        if (!state_) {
            return {
                EditorFrameOutcome::BackendUnavailable,
                false, false, true,
                "Vulkan renderer is shut down",
            };
        }
        return state_->render(
            frame, overlayRecorder_, overlayUserData_);
    }

    [[nodiscard]] bool waitIdle(std::string& error) override {
        if (!state_) {
            error = "Vulkan renderer is shut down";
            return false;
        }
        return state_->waitIdle(error);
    }

    [[nodiscard]] bool recover(std::string& error) override {
        if (!state_) {
            error = "Vulkan renderer is shut down";
            return false;
        }
        const GraphicsPreferences requested =
            state_->status().requested;
        state_->shutdown();
        state_.reset();

        const std::uint64_t nextGeneration = generation_ + 1;
        auto replacement = std::make_unique<VulkanState>();
        if (!replacement->initialize(
                createInfo_, requested,
                nextGeneration, error)) {
            replacement.reset();
            return false;
        }
        state_ = std::move(replacement);
        generation_ = nextGeneration;
        return true;
    }

    void shutdown() override {
        staged_.reset();
        state_.reset();
    }

    [[nodiscard]] std::string graphicsInfo() const override {
        return state_
            ? state_->graphicsInfo()
            : "Renderer: Vulkan (shut down)";
    }

    [[nodiscard]] EditorRendererSmokeResult runSmokeTest(
        const EditorRenderFrame& frame,
        std::uint32_t frameCount) override {
        EditorRendererSmokeResult result;
        result.framesRequested = frameCount;
        const std::uint32_t maximumAttempts =
            frameCount > std::numeric_limits<std::uint32_t>::max()
                    / 4
            ? std::numeric_limits<std::uint32_t>::max()
            : std::max<std::uint32_t>(frameCount, 1) * 4;
        for (std::uint32_t attempt = 0;
             attempt < maximumAttempts
             && result.framesPresented < frameCount;
             ++attempt) {
            const EditorFrameReport report = render(frame);
            if (report.outcome
                == EditorFrameOutcome::Presented) {
                ++result.framesPresented;
            } else if (!report.succeeded()) {
                result.message = report.message;
                return result;
            }
        }
        result.passed =
            result.framesPresented == frameCount;
        result.message = result.passed
            ? "Vulkan smoke test passed"
            : "Vulkan smoke test did not present every frame";
        const auto operation = detail::environment("LUMEN_VULKAN_SMOKE_FAILURE");
        if (result.passed && !operation.empty()) {
            if (operation != "reset-pool" && operation != "reset-fence"
                && operation != "record-end" && operation != "submit"
                && operation != "present" && operation != "present-suboptimal") {
                result.passed = false;
                result.message = "Unknown Vulkan smoke failure operation";
                return result;
            }
            SmokeFailureInjection injection(
                operation,
                reinterpret_cast<VkQueue>(state_->nativeHandles().queue));
            const EditorFrameReport failedFrame = render(frame);
            std::string drainError;
            const bool drained = state_->waitIdle(drainError);
            if (!injection.injected() || failedFrame.succeeded()
                || !failedFrame.fallbackRecommended || !drained
                || !injection.drained()
                || injection.waitedOnUnsubmittedFence()) {
                result.passed = false;
                result.message = "Vulkan failure smoke test failed ("
                    + std::string(operation)
                    + "): failed frame must require fallback and safely drain "
                      "submitted work: " + failedFrame.message
                    + (drainError.empty() ? "" : "; " + drainError);
                return result;
            }
            const std::uint32_t submissions = injection.submissionAttempts();
            const EditorFrameReport retry = render(frame);
            result.passed = !retry.succeeded()
                && retry.fallbackRecommended
                && injection.submissionAttempts() == submissions;
            result.message = result.passed
                ? "Vulkan failure smoke test passed (" + std::string(operation)
                    + "): failed state fenced off and submitted work drained"
                : "Vulkan failure smoke test failed: poisoned frame was reused";
        }
        return result;
    }

    void setOverlayRecorder(
        EditorOverlayRecorder recorder,
        void* userData) override {
        overlayRecorder_ = recorder;
        overlayUserData_ = userData;
    }

    [[nodiscard]] EditorRendererNativeHandles nativeHandles()
        const override {
        return state_
            ? state_->nativeHandles()
            : EditorRendererNativeHandles{};
    }

private:
    EditorRendererCreateInfo createInfo_;
    std::unique_ptr<VulkanState> state_;
    std::optional<GraphicsPreferences> staged_;
    EditorOverlayRecorder overlayRecorder_{};
    void* overlayUserData_{};
    std::uint64_t generation_{};
};

} // namespace

std::unique_ptr<IEditorRenderer> createVulkanEditorRenderer(
    const EditorRendererCreateInfo& createInfo,
    const GraphicsPreferences& preferences,
    std::string& error) {
    auto renderer = std::make_unique<VulkanEditorRenderer>();
    if (!renderer->initialize(
            createInfo, preferences, error)) {
        return nullptr;
    }
    return renderer;
}

} // namespace lumen::editor_renderer_detail

namespace lumen {

bool vulkanRendererCompiled() {
    return true;
}

} // namespace lumen

#if defined(__GNUC__) || defined(__clang__)
#pragma GCC diagnostic pop
#endif

#else

namespace lumen::editor_renderer_detail {

std::unique_ptr<IEditorRenderer> createVulkanEditorRenderer(
    const EditorRendererCreateInfo&,
    const GraphicsPreferences&,
    std::string& error) {
    error = "The editor was built without Vulkan support";
    return nullptr;
}

} // namespace lumen::editor_renderer_detail

namespace lumen {

bool vulkanRendererCompiled() {
    return false;
}

} // namespace lumen

#endif
