#pragma once

#include "lumen/engine.hpp"

#include <filesystem>
#include <iosfwd>
#include <optional>
#include <string>
#include <vector>

namespace lumen {

struct ScenarioRunOptions {
    bool quiet{};
    bool ascii{};
    std::optional<std::filesystem::path> tracePath;
};

struct ScenarioRunResult {
    int assertions{};
    int failures{};
    Millis finalTimeMs{};
};

[[nodiscard]] ScenarioRunResult runScenario(
    const std::filesystem::path& path,
    const ScenarioRunOptions& options,
    std::ostream& output,
    std::ostream& errors);

} // namespace lumen

