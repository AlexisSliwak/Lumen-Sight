#include "detail/filesystem_path.hpp"
#include "lumen/editor_graphics.hpp"
#include "detail/environment.hpp"
#include "detail/read_file.hpp"

#include <algorithm>
#include <array>
#include <charconv>
#include <cctype>
#include <fstream>
#include <limits>
#include <random>
#include <sstream>
#include <stdexcept>
#include <system_error>
#include <tuple>
#include <utility>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif

namespace lumen {
namespace {

[[nodiscard]] std::string_view takeLine(std::string_view& remaining) {
    const auto newline = remaining.find('\n');
    const auto line = remaining.substr(0, newline);
    remaining.remove_prefix(newline == std::string_view::npos ? remaining.size() : newline + 1);
    return line;
}

[[nodiscard]] std::string_view trim(std::string_view value) {
    while (!value.empty()
        && std::isspace(static_cast<unsigned char>(value.front())) != 0) {
        value.remove_prefix(1);
    }
    while (!value.empty()
        && std::isspace(static_cast<unsigned char>(value.back())) != 0) {
        value.remove_suffix(1);
    }
    return value;
}

[[nodiscard]] std::string lower(std::string_view value) {
    std::string result(value);
    std::transform(
        result.begin(), result.end(), result.begin(),
        [](unsigned char character) {
            return static_cast<char>(std::tolower(character));
        });
    return result;
}

template <typename Value>
[[nodiscard]] std::optional<Value> parseUnsigned(std::string_view text) {
    const auto value = trim(text);
    if (value.empty()) return std::nullopt;
    Value result{};
    const auto parsed = std::from_chars(
        value.data(), value.data() + value.size(), result);
    if (parsed.ec != std::errc{}
        || parsed.ptr != value.data() + value.size()) {
        return std::nullopt;
    }
    return result;
}

[[nodiscard]] std::optional<bool> parseBool(std::string_view text) {
    const std::string value = lower(trim(text));
    if (value == "1" || value == "true" || value == "yes" || value == "on") {
        return true;
    }
    if (value == "0" || value == "false" || value == "no" || value == "off") {
        return false;
    }
    return std::nullopt;
}

template <typename Value>
[[nodiscard]] bool contains(const std::vector<Value>& values, Value value) {
    return std::find(values.begin(), values.end(), value) != values.end();
}

[[nodiscard]] int adapterTypeRank(GraphicsAdapterType type) {
    switch (type) {
    case GraphicsAdapterType::Discrete: return 0;
    case GraphicsAdapterType::Integrated: return 1;
    case GraphicsAdapterType::Virtual: return 2;
    case GraphicsAdapterType::Cpu: return 3;
    case GraphicsAdapterType::Other: return 4;
    }
    return 4;
}

[[nodiscard]] bool eligible(const GraphicsAdapterCapabilities& adapter) {
    return adapter.supportsVulkan && adapter.supportsPresentation;
}

[[nodiscard]] std::uint32_t sanitizedSampleRequest(std::uint32_t requested) {
    constexpr std::array<std::uint32_t, 4> allowed{1, 2, 4, 8};
    if (std::find(allowed.begin(), allowed.end(), requested) != allowed.end()) {
        return requested;
    }
    return 2;
}

[[nodiscard]] std::uint32_t selectSampleCount(
    std::uint32_t requested,
    const std::vector<std::uint32_t>& supported) {
    std::uint32_t result{};
    for (const std::uint32_t count : supported) {
        if ((count == 1 || count == 2 || count == 4 || count == 8)
            && count <= requested) {
            result = std::max(result, count);
        }
    }
    return result == 0 ? 1 : result;
}

[[nodiscard]] GraphicsPresentation selectPresentation(
    GraphicsPresentation requested,
    const std::vector<GraphicsPresentation>& supported) {
    if (supported.empty() || contains(supported, requested)) return requested;
    constexpr std::array<GraphicsPresentation, 3> fallbackOrder{
        GraphicsPresentation::VSync,
        GraphicsPresentation::LowLatency,
        GraphicsPresentation::Uncapped,
    };
    for (const GraphicsPresentation fallback : fallbackOrder) {
        if (contains(supported, fallback)) return fallback;
    }
    return requested;
}

template <typename Enum>
[[nodiscard]] std::optional<Enum> parseEnum(
    std::string_view text,
    const std::initializer_list<std::pair<std::string_view, Enum>>& values) {
    const std::string normalized = lower(trim(text));
    for (const auto& [name, value] : values) {
        if (normalized == name) return value;
    }
    return std::nullopt;
}

void invalidField(
    GraphicsPreferencesLoadResult& result,
    std::string_view key,
    std::string_view value) {
    result.warnings.push_back(
        "Ignored invalid " + std::string(key) + " value '" + std::string(trim(value)) + "'");
}

void replaceFileAtomically(
    const std::filesystem::path& temporary,
    const std::filesystem::path& destination) {
#ifdef _WIN32
    if (MoveFileExW(
            temporary.c_str(),
            destination.c_str(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) == 0) {
        throw std::runtime_error(
            "Could not atomically replace " + detail::pathToUtf8(destination)
            + " (Windows error "
            + std::to_string(static_cast<unsigned long>(GetLastError())) + ")");
    }
#else
    std::error_code error;
    std::filesystem::rename(temporary, destination, error);
    if (error) {
        throw std::runtime_error(
            "Could not atomically replace " + detail::pathToUtf8(destination)
            + ": " + error.message());
    }
#endif
}

} // namespace

GraphicsPreferences defaultGraphicsPreferences() {
    return GraphicsPreferences{};
}

GraphicsPreferences preferencesForPreset(
    GraphicsPreset preset,
    GraphicsPreferences base) {
    base.preset = preset;
    switch (preset) {
    case GraphicsPreset::Performance:
        base.renderScalePercent = 75;
        base.msaaSamples = 1;
        break;
    case GraphicsPreset::Balanced:
        base.renderScalePercent = 100;
        base.msaaSamples = 2;
        break;
    case GraphicsPreset::Quality:
        base.renderScalePercent = 125;
        base.msaaSamples = 4;
        break;
    case GraphicsPreset::Custom:
        break;
    }
    return base;
}

std::vector<std::size_t> rankGraphicsAdapters(
    const GraphicsCapabilities& capabilities) {
    std::vector<std::size_t> result;
    result.reserve(capabilities.adapters.size());
    for (std::size_t index = 0; index < capabilities.adapters.size(); ++index) {
        if (eligible(capabilities.adapters[index])) result.push_back(index);
    }
    std::sort(
        result.begin(), result.end(),
        [&capabilities](std::size_t lhsIndex, std::size_t rhsIndex) {
            const auto& lhs = capabilities.adapters[lhsIndex];
            const auto& rhs = capabilities.adapters[rhsIndex];
            return std::tuple{
                adapterTypeRank(lhs.type),
                std::numeric_limits<std::uint64_t>::max()
                    - lhs.dedicatedVideoMemoryBytes,
                lhs.uuid,
                lhs.name,
                lhsIndex,
            } < std::tuple{
                adapterTypeRank(rhs.type),
                std::numeric_limits<std::uint64_t>::max()
                    - rhs.dedicatedVideoMemoryBytes,
                rhs.uuid,
                rhs.name,
                rhsIndex,
            };
        });
    return result;
}

std::optional<std::size_t> selectGraphicsAdapter(
    const GraphicsCapabilities& capabilities,
    std::string_view requestedUuid) {
    if (!requestedUuid.empty()) {
        for (std::size_t index = 0; index < capabilities.adapters.size(); ++index) {
            if (capabilities.adapters[index].uuid == requestedUuid
                && eligible(capabilities.adapters[index])) {
                return index;
            }
        }
    }
    const std::vector<std::size_t> ranked = rankGraphicsAdapters(capabilities);
    if (ranked.empty()) return std::nullopt;
    return ranked.front();
}

GraphicsNormalization normalizeGraphicsPreferences(
    const GraphicsPreferences& requested,
    const GraphicsCapabilities& capabilities,
    bool forcePortable) {
    GraphicsNormalization result;
    result.requested = requested;
    result.effective = requested;

    result.effective.customFrameCap =
        std::clamp(requested.customFrameCap, 30U, 360U);
    result.effective.framesInFlight =
        std::clamp(requested.framesInFlight, 1U, 3U);
    result.effective.renderScalePercent =
        std::clamp(requested.renderScalePercent, 50U, 200U);
    if (requested.uiScalePercent != 0) {
        result.effective.uiScalePercent =
            std::clamp(requested.uiScalePercent, 75U, 200U);
    }
    result.effective.msaaSamples =
        sanitizedSampleRequest(requested.msaaSamples);

    const bool requestedSpecificGpu = !requested.gpuUuid.empty();
    const std::optional<std::size_t> selected =
        capabilities.vulkanLoaderAvailable
        ? selectGraphicsAdapter(capabilities, requested.gpuUuid)
        : std::nullopt;
    const bool canUseVulkan = selected.has_value();

    if (forcePortable) {
        result.effective.backend = GraphicsBackend::Portable;
        result.warnings.emplace_back(
            "Portable rendering was forced by LUMEN_FORCE_SOFTWARE_RENDERER");
    } else if (requested.backend == GraphicsBackend::Portable) {
        result.effective.backend = GraphicsBackend::Portable;
    } else if (canUseVulkan) {
        result.effective.backend = GraphicsBackend::Vulkan;
    } else {
        result.effective.backend = GraphicsBackend::Portable;
        result.warnings.emplace_back(
            capabilities.vulkanLoaderAvailable
                ? "No presentation-capable Vulkan adapter was available"
                : "The Vulkan loader was unavailable");
    }

    if (result.effective.backend == GraphicsBackend::Vulkan) {
        result.adapterIndex = selected;
        const auto& adapter = capabilities.adapters[*selected];
        result.effective.gpuUuid = adapter.uuid;
        if (requestedSpecificGpu && adapter.uuid != requested.gpuUuid) {
            result.warnings.push_back(
                "The saved GPU '" + requested.gpuUuid
                + "' was unavailable; automatic GPU selection was used");
        }
        const GraphicsPresentation selectedPresentation =
            selectPresentation(requested.presentation, adapter.presentationModes);
        if (selectedPresentation != requested.presentation) {
            result.warnings.push_back(
                "The requested presentation mode was unsupported by "
                + adapter.name);
        }
        result.effective.presentation = selectedPresentation;

        const std::uint32_t selectedSamples =
            selectSampleCount(result.effective.msaaSamples, adapter.msaaSampleCounts);
        if (selectedSamples != requested.msaaSamples) {
            result.warnings.push_back(
                "The requested MSAA level was unsupported by " + adapter.name);
        }
        result.effective.msaaSamples = selectedSamples;
        const std::uint32_t maxFrames =
            std::clamp(adapter.maxFramesInFlight, 1U, 3U);
        if (result.effective.framesInFlight > maxFrames) {
            result.effective.framesInFlight = maxFrames;
            result.warnings.push_back(
                "Frames in flight were limited by " + adapter.name);
        }
    } else {
        result.effective.gpuUuid.clear();
        result.effective.msaaSamples = 1;
        result.effective.framesInFlight = 1;
        if (requested.presentation == GraphicsPresentation::LowLatency) {
            result.effective.presentation = GraphicsPresentation::VSync;
        }
        if (!capabilities.portableAvailable) {
            result.warnings.emplace_back(
                "The portable renderer was unavailable");
        }
    }

    const bool backendFellBack =
        (requested.backend == GraphicsBackend::Auto
            && result.effective.backend != GraphicsBackend::Vulkan)
        || (requested.backend != GraphicsBackend::Auto
            && result.effective.backend != requested.backend);
    result.fellBack =
        backendFellBack
        || (requestedSpecificGpu
            && result.effective.gpuUuid != requested.gpuUuid)
        || result.effective.presentation != requested.presentation
        || result.effective.customFrameCap != requested.customFrameCap
        || result.effective.framesInFlight != requested.framesInFlight
        || result.effective.renderScalePercent != requested.renderScalePercent
        || result.effective.msaaSamples != requested.msaaSamples
        || result.effective.uiScalePercent != requested.uiScalePercent;
    return result;
}

bool forceSoftwareRendererFromEnvironment() {
    return parseBool(detail::environment("LUMEN_FORCE_SOFTWARE_RENDERER"))
        .value_or(false);
}

std::optional<std::uint32_t> resolveFrameCap(
    const GraphicsPreferences& preferences,
    std::uint32_t displayRefreshHz) {
    switch (preferences.frameCap) {
    case GraphicsFrameCap::Display:
        return displayRefreshHz == 0 ? 60U : displayRefreshHz;
    case GraphicsFrameCap::Fps30: return 30;
    case GraphicsFrameCap::Fps60: return 60;
    case GraphicsFrameCap::Fps120: return 120;
    case GraphicsFrameCap::Fps144: return 144;
    case GraphicsFrameCap::Fps240: return 240;
    case GraphicsFrameCap::Custom:
        return std::clamp(preferences.customFrameCap, 30U, 360U);
    case GraphicsFrameCap::Unlimited:
        return std::nullopt;
    }
    return 60;
}

std::filesystem::path graphicsPreferencesPath(
    const std::filesystem::path& preferenceDirectory) {
    return preferenceDirectory / graphicsPreferencesFileName;
}

std::string serializeGraphicsPreferences(
    const GraphicsPreferences& preferences) {
    std::ostringstream output;
    output.exceptions(std::ios::badbit | std::ios::failbit);
    output
        << "; LumenSight editor preferences\n"
        << "schema_version=" << graphicsPreferencesSchemaVersion << "\n\n"
        << "[graphics]\n"
        << "backend=" << toString(preferences.backend) << '\n'
        << "gpu_uuid=" << preferences.gpuUuid << '\n'
        << "presentation=" << toString(preferences.presentation) << '\n'
        << "frame_cap=" << toString(preferences.frameCap) << '\n'
        << "custom_frame_cap=" << preferences.customFrameCap << '\n'
        << "frames_in_flight=" << preferences.framesInFlight << '\n'
        << "render_scale_percent=" << preferences.renderScalePercent << '\n'
        << "msaa_samples=" << preferences.msaaSamples << '\n'
        << "ui_scale_percent=" << preferences.uiScalePercent << '\n'
        << "preset=" << toString(preferences.preset) << "\n\n"
        << "[telemetry]\n"
        << "show_fps=" << (preferences.showFps ? "true" : "false") << '\n'
        << "fps_corner=" << toString(preferences.fpsCorner) << '\n';
    return output.str();
}

GraphicsPreferencesLoadResult parseGraphicsPreferences(
    std::string_view text,
    GraphicsPreferences defaults) {
    GraphicsPreferencesLoadResult result;
    result.preferences = std::move(defaults);
    result.fileFound = true;

    std::optional<std::uint32_t> version;
    std::string section;
    std::size_t lineNumber{};
    while (!text.empty()) {
        ++lineNumber;
        const auto stripped = trim(takeLine(text));
        if (stripped.empty() || stripped.front() == ';'
            || stripped.front() == '#') {
            continue;
        }
        if (stripped.front() == '[' && stripped.back() == ']') {
            section = lower(trim(stripped.substr(1, stripped.size() - 2)));
            continue;
        }
        const std::size_t separator = stripped.find('=');
        if (separator == std::string::npos) {
            result.warnings.push_back(
                "Ignored malformed preference line "
                + std::to_string(lineNumber));
            continue;
        }
        const auto key = lower(trim(stripped.substr(0, separator)));
        const auto value = trim(stripped.substr(separator + 1));

        if (section.empty() && key == "schema_version") {
            version = parseUnsigned<std::uint32_t>(value);
            if (!version) invalidField(result, key, value);
            continue;
        }
        if (section == "graphics" && key == "backend") {
            const auto parsed = parseEnum<GraphicsBackend>(value, {
                {"auto", GraphicsBackend::Auto},
                {"vulkan", GraphicsBackend::Vulkan},
                {"portable", GraphicsBackend::Portable},
            });
            if (parsed) result.preferences.backend = *parsed;
            else invalidField(result, key, value);
        } else if (section == "graphics" && key == "gpu_uuid") {
            result.preferences.gpuUuid = value;
        } else if (section == "graphics" && key == "presentation") {
            const auto parsed = parseEnum<GraphicsPresentation>(value, {
                {"vsync", GraphicsPresentation::VSync},
                {"low-latency", GraphicsPresentation::LowLatency},
                {"uncapped", GraphicsPresentation::Uncapped},
            });
            if (parsed) result.preferences.presentation = *parsed;
            else invalidField(result, key, value);
        } else if (section == "graphics" && key == "frame_cap") {
            const auto parsed = parseEnum<GraphicsFrameCap>(value, {
                {"display", GraphicsFrameCap::Display},
                {"30", GraphicsFrameCap::Fps30},
                {"60", GraphicsFrameCap::Fps60},
                {"120", GraphicsFrameCap::Fps120},
                {"144", GraphicsFrameCap::Fps144},
                {"240", GraphicsFrameCap::Fps240},
                {"custom", GraphicsFrameCap::Custom},
                {"unlimited", GraphicsFrameCap::Unlimited},
            });
            if (parsed) result.preferences.frameCap = *parsed;
            else invalidField(result, key, value);
        } else if (section == "graphics" && key == "custom_frame_cap") {
            const auto parsed = parseUnsigned<std::uint32_t>(value);
            if (parsed && *parsed >= 30 && *parsed <= 360) {
                result.preferences.customFrameCap = *parsed;
            } else {
                invalidField(result, key, value);
            }
        } else if (section == "graphics" && key == "frames_in_flight") {
            const auto parsed = parseUnsigned<std::uint32_t>(value);
            if (parsed && *parsed >= 1 && *parsed <= 3) {
                result.preferences.framesInFlight = *parsed;
            } else {
                invalidField(result, key, value);
            }
        } else if (section == "graphics" && key == "render_scale_percent") {
            const auto parsed = parseUnsigned<std::uint32_t>(value);
            if (parsed && *parsed >= 50 && *parsed <= 200) {
                result.preferences.renderScalePercent = *parsed;
            } else {
                invalidField(result, key, value);
            }
        } else if (section == "graphics" && key == "msaa_samples") {
            const auto parsed = parseUnsigned<std::uint32_t>(value);
            if (parsed
                && (*parsed == 1 || *parsed == 2
                    || *parsed == 4 || *parsed == 8)) {
                result.preferences.msaaSamples = *parsed;
            } else {
                invalidField(result, key, value);
            }
        } else if (section == "graphics" && key == "ui_scale_percent") {
            const auto parsed = parseUnsigned<std::uint32_t>(value);
            if (parsed
                && (*parsed == 0 || (*parsed >= 75 && *parsed <= 200))) {
                result.preferences.uiScalePercent = *parsed;
            } else {
                invalidField(result, key, value);
            }
        } else if (section == "graphics" && key == "preset") {
            const auto parsed = parseEnum<GraphicsPreset>(value, {
                {"custom", GraphicsPreset::Custom},
                {"performance", GraphicsPreset::Performance},
                {"balanced", GraphicsPreset::Balanced},
                {"quality", GraphicsPreset::Quality},
            });
            if (parsed) result.preferences.preset = *parsed;
            else invalidField(result, key, value);
        } else if (section == "telemetry" && key == "show_fps") {
            const auto parsed = parseBool(value);
            if (parsed) result.preferences.showFps = *parsed;
            else invalidField(result, key, value);
        } else if (section == "telemetry" && key == "fps_corner") {
            const auto parsed = parseEnum<FpsCorner>(value, {
                {"top-left", FpsCorner::TopLeft},
                {"top-right", FpsCorner::TopRight},
                {"bottom-left", FpsCorner::BottomLeft},
                {"bottom-right", FpsCorner::BottomRight},
            });
            if (parsed) result.preferences.fpsCorner = *parsed;
            else invalidField(result, key, value);
        }
        // Unknown keys and sections are deliberately ignored for forward
        // compatibility.
    }

    if (!version) {
        result.migrated = true;
        result.warnings.emplace_back(
            "Preferences had no schema version; recognized values were migrated");
    } else if (*version != graphicsPreferencesSchemaVersion) {
        result.migrated = true;
        result.warnings.push_back(
            "Preferences schema " + std::to_string(*version)
            + " was read using schema "
            + std::to_string(graphicsPreferencesSchemaVersion));
    }
    return result;
}

GraphicsPreferencesLoadResult loadGraphicsPreferences(
    const std::filesystem::path& path,
    GraphicsPreferences defaults) {
    std::error_code error;
    const auto size = std::filesystem::file_size(path, error);
    if (!error) {
        std::ifstream input(path, std::ios::binary);
        if (const auto bytes = detail::readFileBytes(input, size)) {
            return parseGraphicsPreferences(*bytes, std::move(defaults));
        }
    }
    GraphicsPreferencesLoadResult result;
    result.preferences = std::move(defaults);
    result.fileFound = std::filesystem::exists(path, error);
    result.readFailed = result.fileFound || static_cast<bool>(error);
    if (result.readFailed) {
        result.warnings.push_back(
            "Could not completely read preferences from " + detail::pathToUtf8(path)
            + ". Changes will apply only to this session.");
    }
    return result;
}

namespace {

void savePreferenceText(
    const std::filesystem::path& path, const std::string& content) {
    const std::filesystem::path parent = path.parent_path();
    if (!parent.empty()) {
        std::error_code error;
        std::filesystem::create_directories(parent, error);
        if (error) {
            throw std::runtime_error(
                "Could not create preference directory " + detail::pathToUtf8(parent)
                + ": " + error.message());
        }
    }
    // Different properties may have editors open in the same profile.
    std::random_device random;
    std::ostringstream suffix;
    suffix << '.' << random() << '.' << random() << ".tmp";
    const auto temporary = detail::withSuffix(path, suffix.str());
    {
        std::ofstream output(temporary, std::ios::binary | std::ios::trunc);
        if (!output) {
            throw std::runtime_error(
                "Could not write preferences to " + detail::pathToUtf8(temporary));
        }
        output.write(content.data(), static_cast<std::streamsize>(content.size()));
        output.flush();
        if (!output) {
            std::error_code ignored;
            std::filesystem::remove(temporary, ignored);
            throw std::runtime_error(
                "Could not finish writing preferences to " + detail::pathToUtf8(temporary));
        }
    }
    try {
        replaceFileAtomically(temporary, path);
    } catch (...) {
        std::error_code ignored;
        std::filesystem::remove(temporary, ignored);
        throw;
    }
}

} // namespace

void saveGraphicsPreferences(
    const std::filesystem::path& path,
    const GraphicsPreferences& preferences) {
    savePreferenceText(path, serializeGraphicsPreferences(preferences));
}

EditorBounds fitEditorWindow(
    const std::optional<EditorBounds>& saved,
    const std::vector<EditorBounds>& areas) {
    using Wide = std::int64_t;
    const EditorBounds bounds = saved.value_or(EditorBounds{});
    const EditorBounds* screen = nullptr;
    Wide coverage{};
    for (const auto& area : areas) {
        if (area.width <= 0 || area.height <= 0
            || Wide{area.x} + area.width > std::numeric_limits<int>::max()
            || Wide{area.y} + area.height > std::numeric_limits<int>::max()) continue;
        if (!screen) screen = &area;
        if (!saved) continue;
        const Wide dx = std::min(Wide{bounds.x} + bounds.width, Wide{area.x} + area.width)
            - std::max(bounds.x, area.x);
        const Wide dy = std::min(Wide{bounds.y} + bounds.height, Wide{area.y} + area.height)
            - std::max(bounds.y, area.y);
        if (dx > 0 && dy > 0 && dx * dy > coverage) {
            coverage = dx * dy;
            screen = &area;
        }
    }
    if (!screen) return {};
    const int width = std::min(screen->width, std::max(1000, bounds.width));
    const int height = std::min(screen->height, std::max(650, bounds.height));
    return {
        coverage > 0 ? std::clamp(bounds.x, screen->x, screen->x + screen->width - width)
                     : screen->x + (screen->width - width) / 2,
        coverage > 0 ? std::clamp(bounds.y, screen->y, screen->y + screen->height - height)
                     : screen->y + (screen->height - height) / 2,
        width, height,
    };
}

std::optional<EditorLayout> loadEditorLayout(const std::filesystem::path& path) {
    std::error_code error;
    if (!std::filesystem::is_regular_file(path, error)
        || std::filesystem::file_size(path, error) > 512 || error) return {};
    std::ifstream input(path, std::ios::binary);
    EditorLayout result;
    auto& bounds = result.normal;
    std::string header;
    if (!(input >> header >> bounds.x >> bounds.y >> bounds.width >> bounds.height
            >> result.maximized >> result.outliner >> result.inspector >> result.timeline
            >> result.liveState >> result.options)
        || header != "LumenSight-window-v1" || bounds.width <= 0 || bounds.height <= 0
        || !(input >> std::ws).eof()) return {};
    return result;
}

void saveEditorLayout(const std::filesystem::path& path, const EditorLayout& layout) {
    std::ostringstream text;
    text.exceptions(std::ios::badbit | std::ios::failbit);
    const auto& bounds = layout.normal;
    text << "LumenSight-window-v1 " << bounds.x << ' ' << bounds.y << ' '
         << bounds.width << ' ' << bounds.height << ' ' << layout.maximized << ' '
         << layout.outliner << ' ' << layout.inspector << ' ' << layout.timeline << ' '
         << layout.liveState << ' ' << layout.options << '\n';
    savePreferenceText(path, text.str());
}

std::vector<std::filesystem::path> recentLayouts(const std::filesystem::path& list) {
    std::error_code error;
    if (!std::filesystem::is_regular_file(list, error)
        || std::filesystem::file_size(list, error) > 64 * 1024 || error) return {};
    std::ifstream input(list, std::ios::binary);
    input.exceptions(std::ios::badbit);
    std::vector<std::filesystem::path> result;
    for (std::string line; result.size() < 10 && std::getline(input, line);) {
        if (line.size() > 4096 || line.find_first_of("\r\0", 0, 2) != std::string::npos) continue;
        try {
            const auto* first = reinterpret_cast<const char8_t*>(line.data());
            const std::filesystem::path path{std::u8string(first, line.size())};
            if (path.is_absolute() && path.extension() == ".lumenworld"
                && std::find(result.begin(), result.end(), path) == result.end()) result.push_back(path);
        } catch (const std::filesystem::filesystem_error&) {
            // Ignore a path that cannot be represented on this device.
        }
    }
    return result;
}

void rememberLayout(const std::filesystem::path& list, const std::filesystem::path& layout) {
    const auto path = std::filesystem::absolute(layout).lexically_normal();
    auto text = detail::pathToUtf8(path);
    if (path.extension() != ".lumenworld" || text.size() > 4096
        || text.find_first_of("\r\n\0", 0, 3) != std::string::npos) return;
    text += '\n';
    std::size_t count = 1;
    for (const auto& previous : recentLayouts(list)) {
        if (previous == path) continue;
        text += detail::pathToUtf8(previous) + '\n';
        if (++count == 10) break;
    }
    savePreferenceText(list, text);
}

std::string toString(GraphicsBackend value) {
    switch (value) {
    case GraphicsBackend::Auto: return "auto";
    case GraphicsBackend::Vulkan: return "vulkan";
    case GraphicsBackend::Portable: return "portable";
    }
    return "auto";
}

std::string toString(GraphicsPresentation value) {
    switch (value) {
    case GraphicsPresentation::VSync: return "vsync";
    case GraphicsPresentation::LowLatency: return "low-latency";
    case GraphicsPresentation::Uncapped: return "uncapped";
    }
    return "vsync";
}

std::string toString(GraphicsPreset value) {
    switch (value) {
    case GraphicsPreset::Custom: return "custom";
    case GraphicsPreset::Performance: return "performance";
    case GraphicsPreset::Balanced: return "balanced";
    case GraphicsPreset::Quality: return "quality";
    }
    return "custom";
}

std::string toString(GraphicsAdapterType value) {
    switch (value) {
    case GraphicsAdapterType::Other: return "other";
    case GraphicsAdapterType::Discrete: return "discrete";
    case GraphicsAdapterType::Integrated: return "integrated";
    case GraphicsAdapterType::Virtual: return "virtual";
    case GraphicsAdapterType::Cpu: return "cpu";
    }
    return "other";
}

std::string toString(GraphicsFrameCap value) {
    switch (value) {
    case GraphicsFrameCap::Display: return "display";
    case GraphicsFrameCap::Fps30: return "30";
    case GraphicsFrameCap::Fps60: return "60";
    case GraphicsFrameCap::Fps120: return "120";
    case GraphicsFrameCap::Fps144: return "144";
    case GraphicsFrameCap::Fps240: return "240";
    case GraphicsFrameCap::Custom: return "custom";
    case GraphicsFrameCap::Unlimited: return "unlimited";
    }
    return "display";
}

std::string toString(FpsCorner value) {
    switch (value) {
    case FpsCorner::TopLeft: return "top-left";
    case FpsCorner::TopRight: return "top-right";
    case FpsCorner::BottomLeft: return "bottom-left";
    case FpsCorner::BottomRight: return "bottom-right";
    }
    return "top-right";
}

} // namespace lumen
