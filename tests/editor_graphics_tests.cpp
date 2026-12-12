#include "lumen/editor_graphics.hpp"

#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <string>
#include <vector>

namespace {

void require(bool condition, const std::string& message) {
    if (!condition) throw std::runtime_error(message);
}

lumen::GraphicsAdapterCapabilities adapter(
    std::string uuid,
    lumen::GraphicsAdapterType type,
    std::uint64_t memory,
    std::vector<lumen::GraphicsPresentation> presentationModes =
        {lumen::GraphicsPresentation::VSync,
         lumen::GraphicsPresentation::LowLatency,
         lumen::GraphicsPresentation::Uncapped},
    std::vector<std::uint32_t> samples = {1, 2, 4, 8}) {
    lumen::GraphicsAdapterCapabilities result;
    result.uuid = std::move(uuid);
    result.name = result.uuid;
    result.type = type;
    result.dedicatedVideoMemoryBytes = memory;
    result.presentationModes = std::move(presentationModes);
    result.msaaSampleCounts = std::move(samples);
    result.maxFramesInFlight = 3;
    return result;
}

void testPresets() {
    const auto performance =
        lumen::preferencesForPreset(lumen::GraphicsPreset::Performance);
    require(
        performance.renderScalePercent == 75
            && performance.msaaSamples == 1,
        "performance should reduce fill and sample cost");
    const auto balanced =
        lumen::preferencesForPreset(lumen::GraphicsPreset::Balanced);
    require(
        balanced.renderScalePercent == 100
            && balanced.msaaSamples == 2,
        "balanced should be the default native-resolution preset");
    const auto quality =
        lumen::preferencesForPreset(lumen::GraphicsPreset::Quality);
    require(
        quality.renderScalePercent == 125
            && quality.msaaSamples == 4,
        "quality should supersample with 4x MSAA");

    lumen::GraphicsPreferences custom;
    custom.renderScalePercent = 173;
    custom.msaaSamples = 8;
    custom = lumen::preferencesForPreset(
        lumen::GraphicsPreset::Custom, custom);
    require(
        custom.renderScalePercent == 173 && custom.msaaSamples == 8,
        "custom should retain individual values");
}

void testAdapterRankingAndSelection() {
    lumen::GraphicsCapabilities capabilities;
    capabilities.vulkanLoaderAvailable = true;
    capabilities.adapters = {
        adapter("integrated", lumen::GraphicsAdapterType::Integrated, 8),
        adapter("discrete-small", lumen::GraphicsAdapterType::Discrete, 8),
        adapter("discrete-large", lumen::GraphicsAdapterType::Discrete, 16),
        adapter("cpu", lumen::GraphicsAdapterType::Cpu, 64),
        adapter("ineligible", lumen::GraphicsAdapterType::Discrete, 128),
    };
    capabilities.adapters.back().supportsPresentation = false;

    const auto ranked = lumen::rankGraphicsAdapters(capabilities);
    require(
        ranked == std::vector<std::size_t>({2, 1, 0, 3}),
        "ranking should prefer type, memory, then stable identity");
    require(
        lumen::selectGraphicsAdapter(capabilities, "integrated") == 0U,
        "an eligible explicit UUID should win");
    require(
        lumen::selectGraphicsAdapter(capabilities, "missing") == 2U,
        "a missing UUID should fall back to the best device");

    const auto sameDevice = capabilities.adapters[2];
    capabilities.adapters.assign(64, sameDevice);
    const auto tied = lumen::rankGraphicsAdapters(capabilities);
    require(tied.size() == 64, "ranking should retain every eligible adapter");
    for (std::size_t index = 0; index < tied.size(); ++index) {
        require(tied[index] == index, "identical adapters should retain enumeration order");
    }
}

void testNormalizationAndFallbacks() {
    lumen::GraphicsCapabilities capabilities;
    capabilities.vulkanLoaderAvailable = true;
    capabilities.adapters = {
        adapter(
            "gpu",
            lumen::GraphicsAdapterType::Discrete,
            24,
            {lumen::GraphicsPresentation::VSync},
            {1, 4}),
    };
    capabilities.adapters.front().maxFramesInFlight = 2;

    auto automaticRequest = lumen::defaultGraphicsPreferences();
    automaticRequest.msaaSamples = 4;
    const auto automatic = lumen::normalizeGraphicsPreferences(
        automaticRequest, capabilities);
    require(
        automatic.effective.backend == lumen::GraphicsBackend::Vulkan
            && automatic.effective.gpuUuid == "gpu"
            && !automatic.fellBack,
        "automatic high-performance selection should not be reported as a fallback");

    lumen::GraphicsPreferences requested;
    requested.backend = lumen::GraphicsBackend::Vulkan;
    requested.gpuUuid = "gone";
    requested.presentation = lumen::GraphicsPresentation::LowLatency;
    requested.customFrameCap = 999;
    requested.framesInFlight = 9;
    requested.renderScalePercent = 10;
    requested.msaaSamples = 8;
    requested.uiScalePercent = 201;

    const auto normalized =
        lumen::normalizeGraphicsPreferences(requested, capabilities);
    require(
        normalized.effective.backend == lumen::GraphicsBackend::Vulkan
            && normalized.effective.gpuUuid == "gpu"
            && normalized.adapterIndex == 0U,
        "normalization should recover a missing saved GPU");
    require(
        normalized.effective.presentation
                == lumen::GraphicsPresentation::VSync
            && normalized.effective.msaaSamples == 4
            && normalized.effective.framesInFlight == 2,
        "unsupported presentation and GPU limits should fall back");
    require(
        normalized.effective.customFrameCap == 360
            && normalized.effective.renderScalePercent == 50
            && normalized.effective.uiScalePercent == 200,
        "numeric settings should stay within editor limits");
    require(
        normalized.fellBack && normalized.warnings.size() >= 4,
        "effective substitutions should be reported");

    const auto forced =
        lumen::normalizeGraphicsPreferences(requested, capabilities, true);
    require(
        forced.effective.backend == lumen::GraphicsBackend::Portable
            && forced.effective.gpuUuid.empty()
            && forced.effective.msaaSamples == 1
            && forced.effective.framesInFlight == 1,
        "software override should bypass all GPUs");

    capabilities.vulkanLoaderAvailable = false;
    const auto unavailable =
        lumen::normalizeGraphicsPreferences(requested, capabilities);
    require(
        unavailable.effective.backend == lumen::GraphicsBackend::Portable
            && unavailable.fellBack,
        "explicit Vulkan should fall back when its loader is absent");
}

void testFrameCapResolution() {
    lumen::GraphicsPreferences preferences;
    preferences.frameCap = lumen::GraphicsFrameCap::Display;
    require(
        lumen::resolveFrameCap(preferences, 165) == 165U,
        "display cap should follow the current monitor");
    require(
        lumen::resolveFrameCap(preferences, 0) == 60U,
        "unknown display rate should have a safe pacing default");
    preferences.frameCap = lumen::GraphicsFrameCap::Custom;
    preferences.customFrameCap = 500;
    require(
        lumen::resolveFrameCap(preferences, 60) == 360U,
        "custom caps should be clamped");
    preferences.frameCap = lumen::GraphicsFrameCap::Unlimited;
    require(
        !lumen::resolveFrameCap(preferences, 60),
        "unlimited should not emit a frame deadline");
}

void testPersistenceRoundTrip() {
    lumen::GraphicsPreferences expected;
    expected.backend = lumen::GraphicsBackend::Vulkan;
    expected.gpuUuid = "001122";
    expected.presentation = lumen::GraphicsPresentation::Uncapped;
    expected.frameCap = lumen::GraphicsFrameCap::Fps144;
    expected.customFrameCap = 180;
    expected.framesInFlight = 3;
    expected.renderScalePercent = 125;
    expected.msaaSamples = 4;
    expected.uiScalePercent = 150;
    expected.showFps = true;
    expected.fpsCorner = lumen::FpsCorner::BottomLeft;
    expected.preset = lumen::GraphicsPreset::Quality;

    const auto parsed =
        lumen::parseGraphicsPreferences(
            lumen::serializeGraphicsPreferences(expected));
    require(
        parsed.preferences == expected && parsed.warnings.empty()
            && !parsed.migrated,
        "the versioned INI form should round-trip exactly");

    const auto directory = std::filesystem::temp_directory_path()
        / u8"lumen-editor-graphics-tests-\u706f";
    const auto path = lumen::graphicsPreferencesPath(directory);
    std::error_code ignored;
    std::filesystem::remove_all(directory, ignored);
    lumen::saveGraphicsPreferences(path, expected);
    const auto loaded = lumen::loadGraphicsPreferences(path);
    require(
        loaded.fileFound && !loaded.readFailed && loaded.preferences == expected,
        "atomic persistence should load the last complete preferences");
    const auto unreadable = lumen::loadGraphicsPreferences(directory, expected);
    require(unreadable.fileFound && unreadable.readFailed && !unreadable.migrated
                && unreadable.preferences == expected && !unreadable.warnings.empty(),
            "an unreadable file must preserve defaults and prevent automatic overwrite");
    auto temporary = path;
    temporary += ".tmp";
    require(
        !std::filesystem::exists(temporary),
        "atomic persistence should not leave a staging file");
    std::filesystem::remove_all(directory, ignored);
}

void testEditorLayout() {
    const auto file = std::filesystem::temp_directory_path()
        / u8"lumen-editor-window-灯" / "window.txt";
    std::error_code ignored;
    std::filesystem::remove(file, ignored);
    require(!lumen::loadEditorLayout(file), "missing layout should use defaults");
    const lumen::EditorLayout saved{{-1200, 130, 1100, 750}, true, false, true, false, true, false};
    lumen::saveEditorLayout(file, saved);
    require(lumen::loadEditorLayout(file) == saved, "window and panel choices should survive restart");
    const lumen::EditorBounds primary{0, 25, 1680, 950};
    const lumen::EditorBounds left{-1350, -20, 1350, 795};
    require(lumen::fitEditorWindow(saved.normal, {primary, left})
        == lumen::EditorBounds{-1200, 25, 1100, 750}, "normal bounds must fit the most visible screen");
    require(lumen::fitEditorWindow(saved.normal, {primary})
        == lumen::EditorBounds{290, 125, 1100, 750}, "unplugged display must fall back to the primary");
    const lumen::EditorBounds small{-50, 7, 800, 600};
    require(lumen::fitEditorWindow({}, {small}) == small, "fit a small display below the usual minimum");
    const int large = std::numeric_limits<int>::max();
    require(lumen::fitEditorWindow(lumen::EditorBounds{large, large, large, large}, {primary}) == primary,
        "overflowing saved coordinates must not escape the work area");
    for (const auto* invalid : {"broken", "LumenSight-window-v1 0 0 0 1 0 0 0 0 0 0",
             "LumenSight-window-v1 0 0 1 1 0 0 0 0 0 0 extra", "LumenSight-window-v1 0 0 1 1 9 0 0 0 0 0"}) {
        std::ofstream(file) << invalid;
        require(!lumen::loadEditorLayout(file), "invalid geometry must not be reused");
    }
    std::filesystem::remove(file, ignored);
    for (int i = 0; i < 13; ++i) {
        lumen::rememberLayout(file, file.parent_path() / ("project " + std::to_string(i) + ".lumenworld"));
    }
    const auto recent = file.parent_path() / "project 4.lumenworld";
    lumen::rememberLayout(file, recent);
    lumen::rememberLayout(file, file.parent_path() / "private.json");
    const auto projects = lumen::recentLayouts(file);
    require(projects.size() == 10 && projects.front() == recent
        && projects.back().filename() == "project 3.lumenworld"
        && projects[1].filename() == "project 12.lumenworld",
        "the recent list must deduplicate, retain Unicode paths, and only record local projects");
    std::ofstream(file) << "relative.lumenworld\nnot a file\n";
    require(lumen::recentLayouts(file).empty(), "never reinterpret a relative project in another directory");
    std::filesystem::remove(file, ignored);
    std::filesystem::remove(file.parent_path(), ignored);
}

void testInvalidFieldsRecoverIndividually() {
    lumen::GraphicsPreferences defaults;
    defaults.backend = lumen::GraphicsBackend::Portable;
    defaults.framesInFlight = 2;
    defaults.msaaSamples = 4;
    const auto result = lumen::parseGraphicsPreferences(
        "schema_version=99\n"
        "[graphics]\n"
        "backend=definitely-not-a-backend\n"
        "frames_in_flight=3\n"
        "msaa_samples=not-a-number\n"
        "render_scale_percent=999\n"
        "unknown_future_setting=preserved-by-its-owner\n"
        "[telemetry]\n"
        "show_fps=yes\n"
        "fps_corner=sideways\n",
        defaults);
    require(
        result.preferences.backend == lumen::GraphicsBackend::Portable
            && result.preferences.framesInFlight == 3
            && result.preferences.msaaSamples == 4
            && result.preferences.renderScalePercent == 100
            && result.preferences.showFps,
        "each invalid value should fall back without discarding valid fields");
    require(
        result.migrated && result.warnings.size() == 5,
        "invalid values and schema recovery should be visible");

    const auto missing = lumen::loadGraphicsPreferences(
        std::filesystem::temp_directory_path()
            / "lumen-preferences-definitely-missing.ini",
        defaults);
    require(
        !missing.fileFound && !missing.readFailed && missing.preferences == defaults,
        "a missing preference file should quietly return defaults");
}

void testSoftwareEnvironmentOverride() {
#ifdef _WIN32
    _putenv_s("LUMEN_FORCE_SOFTWARE_RENDERER", "YeS");
#else
    setenv("LUMEN_FORCE_SOFTWARE_RENDERER", "YeS", 1);
#endif
    require(
        lumen::forceSoftwareRendererFromEnvironment(),
        "truthy software override should be recognized portably");
#ifdef _WIN32
    _putenv_s("LUMEN_FORCE_SOFTWARE_RENDERER", "0");
#else
    setenv("LUMEN_FORCE_SOFTWARE_RENDERER", "0", 1);
#endif
    require(
        !lumen::forceSoftwareRendererFromEnvironment(),
        "false software override should leave hardware available");
#ifdef _WIN32
    _putenv_s("LUMEN_FORCE_SOFTWARE_RENDERER", "");
#else
    setenv("LUMEN_FORCE_SOFTWARE_RENDERER", "", 1);
    require(
        !lumen::forceSoftwareRendererFromEnvironment(),
        "empty software override should leave hardware available");
    unsetenv("LUMEN_FORCE_SOFTWARE_RENDERER");
#endif
    require(
        !lumen::forceSoftwareRendererFromEnvironment(),
        "absent software override should leave hardware available");
}

} // namespace

int main() {
    try {
        testPresets();
        testAdapterRankingAndSelection();
        testNormalizationAndFallbacks();
        testFrameCapResolution();
        testPersistenceRoundTrip();
        testEditorLayout();
        testInvalidFieldsRecoverIndividually();
        testSoftwareEnvironmentOverride();
        std::cout << "editor graphics tests passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "editor graphics tests failed: " << error.what() << '\n';
        return 1;
    }
}
