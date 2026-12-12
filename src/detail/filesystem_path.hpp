#pragma once

#include <filesystem>
#include <string>
#include <string_view>

namespace lumen::detail {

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
