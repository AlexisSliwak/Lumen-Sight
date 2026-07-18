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

enum class HostPlatform {
    Windows,
    MacOS,
    Linux,
};

enum class DependencyId {
    NodeJs,
    Flutter,
};

struct PackageManagerInfo {
    std::string id;
    std::string displayName;
    std::string executable;
    std::string packageName;
    std::vector<std::vector<std::string>> installCommands;
    bool needsElevation{};
    std::string sourceDescription;
};

struct SelectionItem {
    std::string label;
    std::string description;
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

[[nodiscard]] std::vector<PackageManagerInfo> packageManagerCatalog(
    DependencyId dependency, HostPlatform platform);

[[nodiscard]] std::string renderPackageManagerInventory(
    const std::vector<PackageManagerInfo>& managers,
    const std::vector<std::string>& installedManagerIds);

[[nodiscard]] std::string renderSelectionMenu(
    const std::string& title,
    const std::vector<SelectionItem>& items,
    int selected,
    bool useAnsi,
    const std::string& controls =
        "Up/Down navigate   Enter select   Esc back");

int runInteractiveConsole();

} // namespace lumen::console
