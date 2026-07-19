#pragma once

#include <cstddef>
#include <filesystem>
#include <optional>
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

enum class ActivityState {
    Running,
    Waiting,
    Done,
    NeedsAttention,
    Cancelled,
};

struct ActivityView {
    ActivityState state{ActivityState::Running};
    std::string title;
    std::string command;
    std::string detail;
    std::string latestOutput;
    long long elapsedMs{};
    std::size_t completedSteps{};
    std::size_t totalSteps{};
    bool cancellable{true};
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
        "Up/Down navigate   Enter select   Esc back",
    std::size_t maximumVisibleItems = 0);

[[nodiscard]] std::string renderTerminalUpdate(
    const std::string& frame);

[[nodiscard]] std::string renderActivityView(
    const ActivityView& activity,
    std::size_t animationFrame,
    bool useAnsi);

[[nodiscard]] std::string renderWorkspaceStatus(
    bool managedBuild,
    const std::string& configuration,
    const std::optional<std::string>& guideUrl,
    const std::string& notice = {});

[[nodiscard]] std::string latestActivityLine(
    const std::string& processOutput,
    std::size_t maximumLength = 100);

[[nodiscard]] std::optional<std::string> guideSiteUrlFromOutput(
    const std::string& processOutput);

[[nodiscard]] bool guideActivityRefreshRequired(
    ActivityState state,
    bool visibleStateChanged);

[[nodiscard]] std::string summarizeInstallFailure(
    const std::string& installerOutput,
    const std::string& launchError,
    int exitCode);

[[nodiscard]] bool shouldRequestAdministrator(
    bool needsAdministrator,
    bool alreadyElevated);

[[nodiscard]] std::string mergeSearchPathValues(
    const std::vector<std::string>& values,
    char separator,
    bool caseInsensitive);

int runConsoleCommand(const std::string& command);
int runInteractiveConsole();

} // namespace lumen::console
