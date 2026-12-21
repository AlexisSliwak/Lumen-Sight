#pragma once

#include <filesystem>
#include <string>
#include <string_view>

namespace lumen::detail {

struct EditorDirectories {
    std::filesystem::path native;
    std::filesystem::path resources;
};

// SDL returns Contents/Resources for the Mac bundle and the executable
// directory for an unpackaged editor. Preserve the installation it came from.
[[nodiscard]] inline EditorDirectories editorDirectories(std::filesystem::path base) {
    if (!base.has_filename()) base = base.parent_path();
    const auto parent = base.parent_path();
    if (parent.filename() == "Contents" && parent.parent_path().extension() == ".app"
        && (base.filename() == "Resources" || base.filename() == "MacOS")) {
        return {parent / "MacOS", parent / "Resources"};
    }
    return {base, parent};
}

// Keep the original native path intact, including Windows names that cannot
// round-trip through the current code page. Staging suffixes are ASCII.
[[nodiscard]] inline std::filesystem::path withSuffix(
    std::filesystem::path path, std::string_view suffix) {
    path += suffix;
    return path;
}

[[nodiscard]] inline std::string utf8Bytes(const std::u8string& text) {
    return {reinterpret_cast<const char*>(text.data()), text.size()};
}

[[nodiscard]] inline std::string pathToUtf8(const std::filesystem::path& path) {
    return utf8Bytes(path.u8string());
}

} // namespace lumen::detail
