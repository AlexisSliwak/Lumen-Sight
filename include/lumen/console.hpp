#pragma once

#include <filesystem>
#include <string>
#include <vector>

namespace lumen::console {

enum class CheckStatus {
    Passed,
    Failed,
    Incomplete,
    Cancelled,
};

struct CatalogEntry {
    std::string name;
    std::string suite;
    std::string displayName;
};

struct CheckResult {
    CatalogEntry check;
    CheckStatus status{CheckStatus::Incomplete};
    long long durationMs{};
    std::string details;
};

[[nodiscard]] bool wildcardMatch(
    const std::string& pattern, const std::string& value);

[[nodiscard]] std::vector<CatalogEntry> loadCatalog(
    const std::filesystem::path& path);

[[nodiscard]] std::string statusText(CheckStatus status);

[[nodiscard]] std::string renderTextReport(
    const std::vector<CheckResult>& results);

int runInteractiveConsole();

} // namespace lumen::console
