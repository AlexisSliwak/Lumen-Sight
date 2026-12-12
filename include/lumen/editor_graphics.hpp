#pragma once

#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace lumen {

// These types describe editor presentation policy only. They deliberately do
// not expose SDL or Vulkan handles, so preference parsing and device selection
// remain testable on machines without a graphical runtime.
enum class GraphicsBackend {
    Auto,
    Vulkan,
    Portable,
};

enum class GraphicsPresentation {
    VSync,
    LowLatency,
    Uncapped,
};

enum class GraphicsPreset {
    Custom,
    Performance,
    Balanced,
    Quality,
};

enum class GraphicsAdapterType {
    Other,
    Discrete,
    Integrated,
    Virtual,
    Cpu,
};

enum class GraphicsFrameCap {
    Display,
    Fps30,
    Fps60,
    Fps120,
    Fps144,
    Fps240,
    Custom,
    Unlimited,
};

enum class FpsCorner {
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
};

struct GraphicsPreferences {
    GraphicsBackend backend{GraphicsBackend::Auto};
    std::string gpuUuid;
    GraphicsPresentation presentation{GraphicsPresentation::VSync};
    GraphicsFrameCap frameCap{GraphicsFrameCap::Display};
    std::uint32_t customFrameCap{120};
    std::uint32_t framesInFlight{2};
    std::uint32_t renderScalePercent{100};
    std::uint32_t msaaSamples{2};
    // Zero selects the platform-reported automatic UI scale.
    std::uint32_t uiScalePercent{};
    bool showFps{};
    FpsCorner fpsCorner{FpsCorner::TopRight};
    GraphicsPreset preset{GraphicsPreset::Balanced};

    bool operator==(const GraphicsPreferences&) const = default;
};

struct GraphicsAdapterCapabilities {
    std::string uuid;
    std::string name;
    GraphicsAdapterType type{GraphicsAdapterType::Other};
    std::uint64_t dedicatedVideoMemoryBytes{};
    bool supportsVulkan{true};
    bool supportsPresentation{true};
    bool portabilitySubset{};
    std::vector<GraphicsPresentation> presentationModes;
    std::vector<std::uint32_t> msaaSampleCounts{1};
    std::uint32_t maxFramesInFlight{2};

    bool operator==(const GraphicsAdapterCapabilities&) const = default;
};

struct GraphicsCapabilities {
    bool vulkanLoaderAvailable{};
    bool portableAvailable{true};
    std::vector<GraphicsAdapterCapabilities> adapters;

    bool operator==(const GraphicsCapabilities&) const = default;
};

struct GraphicsNormalization {
    GraphicsPreferences requested;
    GraphicsPreferences effective;
    std::optional<std::size_t> adapterIndex;
    std::vector<std::string> warnings;
    bool fellBack{};
};

struct GraphicsStatus {
    GraphicsPreferences requested;
    GraphicsPreferences effective;
    std::string effectiveGpuName;
    std::string fallbackReason;
    std::string apiVersion;
    std::string driverVersion;
    std::uint64_t dedicatedVideoMemoryBytes{};
    std::uint32_t renderWidth{};
    std::uint32_t renderHeight{};
    double cpuFrameTimeMs{};
    double gpuFrameTimeMs{};
    double framesPerSecond{};
    std::uint64_t allocationCount{};
    std::uint64_t uploadBytes{};
    std::uint64_t uploadedVertices{};
    std::uint64_t drawCalls{};

    bool operator==(const GraphicsStatus&) const = default;
};

struct GraphicsPreferencesLoadResult {
    GraphicsPreferences preferences;
    std::vector<std::string> warnings;
    bool fileFound{};
    bool migrated{};
    bool readFailed{}; // Never overwrite unreadable preferences with fallback values.
};

inline constexpr std::uint32_t graphicsPreferencesSchemaVersion = 1;
inline constexpr std::string_view graphicsPreferencesFileName =
    "editor-preferences.ini";

[[nodiscard]] GraphicsPreferences defaultGraphicsPreferences();
[[nodiscard]] GraphicsPreferences preferencesForPreset(
    GraphicsPreset preset,
    GraphicsPreferences base = {});

// Returns eligible Vulkan adapters in deterministic best-to-worst order.
// Type wins first, followed by dedicated memory, stable UUID, name, and index.
[[nodiscard]] std::vector<std::size_t> rankGraphicsAdapters(
    const GraphicsCapabilities& capabilities);
[[nodiscard]] std::optional<std::size_t> selectGraphicsAdapter(
    const GraphicsCapabilities& capabilities,
    std::string_view requestedUuid = {});

// forcePortable is primarily a dependency-injection seam for tests. Production
// startup should pass forceSoftwareRendererFromEnvironment().
[[nodiscard]] GraphicsNormalization normalizeGraphicsPreferences(
    const GraphicsPreferences& requested,
    const GraphicsCapabilities& capabilities,
    bool forcePortable = false);
[[nodiscard]] bool forceSoftwareRendererFromEnvironment();

// nullopt represents Unlimited. Display resolves to at least 60 Hz when the
// host cannot report a refresh rate.
[[nodiscard]] std::optional<std::uint32_t> resolveFrameCap(
    const GraphicsPreferences& preferences,
    std::uint32_t displayRefreshHz);

struct EditorBounds {
    int x{};
    int y{};
    int width{1440};
    int height{900};

    bool operator==(const EditorBounds&) const = default;
};

// Store the normal rectangle even when the user exits from a maximized window.
struct EditorLayout {
    EditorBounds normal;
    bool maximized{};
    bool outliner{true};
    bool inspector{true};
    bool timeline{true};
    bool liveState{true};
    bool options{};

    bool operator==(const EditorLayout&) const = default;
};

// Usable display bounds in screen coordinates, primary first.
[[nodiscard]] EditorBounds fitEditorWindow(
    const std::optional<EditorBounds>& saved,
    const std::vector<EditorBounds>& areas);
[[nodiscard]] std::optional<EditorLayout> loadEditorLayout(
    const std::filesystem::path& path);
void saveEditorLayout(
    const std::filesystem::path& path, const EditorLayout& layout);

// Records paths only for explicitly opened or saved local layouts. Listing does
// not contact network locations or read the referenced projects.
[[nodiscard]] std::vector<std::filesystem::path> recentLayouts(const std::filesystem::path& list);
void rememberLayout(const std::filesystem::path& list, const std::filesystem::path& layout);

[[nodiscard]] std::filesystem::path graphicsPreferencesPath(
    const std::filesystem::path& preferenceDirectory);
[[nodiscard]] std::string serializeGraphicsPreferences(
    const GraphicsPreferences& preferences);
[[nodiscard]] GraphicsPreferencesLoadResult parseGraphicsPreferences(
    std::string_view text,
    GraphicsPreferences defaults = {});
[[nodiscard]] GraphicsPreferencesLoadResult loadGraphicsPreferences(
    const std::filesystem::path& path,
    GraphicsPreferences defaults = {});
void saveGraphicsPreferences(
    const std::filesystem::path& path,
    const GraphicsPreferences& preferences);

[[nodiscard]] std::string toString(GraphicsBackend value);
[[nodiscard]] std::string toString(GraphicsPresentation value);
[[nodiscard]] std::string toString(GraphicsPreset value);
[[nodiscard]] std::string toString(GraphicsAdapterType value);
[[nodiscard]] std::string toString(GraphicsFrameCap value);
[[nodiscard]] std::string toString(FpsCorner value);

} // namespace lumen
