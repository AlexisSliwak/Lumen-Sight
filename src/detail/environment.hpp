#pragma once

#include <cstdlib>
#include <memory>
#include <string>

namespace lumen::detail {

// Empty values and missing overrides both select the application default.
[[nodiscard]] inline std::string environment(const char* name) {
#ifdef _MSC_VER
    char* value = nullptr;
    std::size_t size = 0;
    if (_dupenv_s(&value, &size, name) != 0 || !value) return {};
    const std::unique_ptr<char, decltype(&std::free)> owned(value, &std::free);
    return std::string(owned.get(), size - 1);
#else
    const char* value = std::getenv(name);
    return value ? std::string(value) : std::string{};
#endif
}

} // namespace lumen::detail
