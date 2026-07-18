#include "lumen/console.hpp"

#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace {

void require(bool condition, const std::string& message) {
    if (!condition) throw std::runtime_error(message);
}

void testWildcardMatching() {
    require(
        lumen::console::wildcardMatch("scenario_*", "scenario_01_hysteresis"),
        "star should match a test-name suffix");
    require(
        lumen::console::wildcardMatch("unit", "unit"),
        "exact names should match");
    require(
        lumen::console::wildcardMatch("sm?ke", "smoke"),
        "question mark should match one character");
    require(
        !lumen::console::wildcardMatch("world", "world_extra"),
        "exact patterns should not match extra text");
}

void testCatalogParsing() {
    const auto path = std::filesystem::temp_directory_path()
        / "lumen-console-catalog-test.tsv";
    {
        std::ofstream output(path);
        output
            << "unit\tunit\tCore behavior\n"
            << "scenario_01\tscenario\tLighting behavior\n"
            << "malformed line\n";
    }
    const auto catalog = lumen::console::loadCatalog(path);
    std::error_code ignored;
    std::filesystem::remove(path, ignored);
    require(catalog.size() == 2, "malformed catalog rows should be ignored");
    require(
        catalog[0].name == "unit"
            && catalog[0].suite == "unit"
            && catalog[0].displayName == "Core behavior",
        "catalog fields should retain their meaning");
}

void testReportRendering() {
    const std::vector<lumen::console::CheckResult> results{
        {{"unit", "unit", "Core behavior"},
         lumen::console::CheckStatus::Passed, 4, "five checks passed"},
        {{"mobile", "mobile", "Mobile capture app"},
         lumen::console::CheckStatus::Incomplete, 0,
         "Flutter is not installed."},
    };
    const std::string report = lumen::console::renderTextReport(results);
    require(
        report.find("[PASS] Core behavior") != std::string::npos,
        "report should contain plain status labels");
    require(
        report.find("1 passed, 0 failed, 1 incomplete") != std::string::npos,
        "report should summarize each status");
    require(
        lumen::console::statusText(
            lumen::console::CheckStatus::Cancelled) == "CANCELLED",
        "cancelled status should be explicit");
}

const lumen::console::PackageManagerInfo& managerById(
    const std::vector<lumen::console::PackageManagerInfo>& managers,
    std::string_view id) {
    for (const auto& manager : managers) {
        if (manager.id == id) return manager;
    }
    throw std::runtime_error(
        "missing package manager: " + std::string(id));
}

void testWindowsFlutterPackageManagers() {
    const auto managers = lumen::console::packageManagerCatalog(
        lumen::console::DependencyId::Flutter,
        lumen::console::HostPlatform::Windows);
    require(managers.size() == 3, "Windows should list all three managers");
    require(
        managerById(managers, "winget").installCommands.empty(),
        "WinGet must not claim to provide a Flutter SDK package");
    const auto& chocolatey = managerById(managers, "chocolatey");
    require(
        chocolatey.installCommands.front()
            == std::vector<std::string>(
                {"choco", "install", "flutter", "-y", "--no-progress"}),
        "Chocolatey should use its fixed Flutter package command");
    const auto& scoop = managerById(managers, "scoop");
    require(
        scoop.installCommands.size() == 2
            && scoop.installCommands.back().back() == "extras/flutter",
        "Scoop should add Extras before installing Flutter");
}

void testDependencyCatalogsStayPlatformSpecific() {
    const auto windowsNode = lumen::console::packageManagerCatalog(
        lumen::console::DependencyId::NodeJs,
        lumen::console::HostPlatform::Windows);
    require(
        managerById(windowsNode, "winget").installCommands.front()[4]
            == "OpenJS.NodeJS.LTS",
        "WinGet should install the exact Node.js LTS package");

    const auto macFlutter = lumen::console::packageManagerCatalog(
        lumen::console::DependencyId::Flutter,
        lumen::console::HostPlatform::MacOS);
    require(
        macFlutter.size() == 1 && macFlutter.front().id == "homebrew",
        "macOS Flutter should use Homebrew Cask");

    const auto linuxFlutter = lumen::console::packageManagerCatalog(
        lumen::console::DependencyId::Flutter,
        lumen::console::HostPlatform::Linux);
    require(
        linuxFlutter.size() == 1 && linuxFlutter.front().id == "snap",
        "Linux Flutter should list the verified Snap route only");
}

void testPackageManagerInventoryIsPlainAndExplicit() {
    const auto managers = lumen::console::packageManagerCatalog(
        lumen::console::DependencyId::Flutter,
        lumen::console::HostPlatform::Windows);
    const std::string inventory =
        lumen::console::renderPackageManagerInventory(
            managers, {"winget", "chocolatey"});
    require(
        inventory.find("WinGet: installed") != std::string::npos
            && inventory.find("Chocolatey: installed") != std::string::npos
            && inventory.find("Scoop: not installed") != std::string::npos,
        "inventory should make installed and missing managers obvious");
    require(
        inventory.find("no package for this dependency") != std::string::npos,
        "inventory should not imply every manager carries every dependency");
}

void testModernSelectionRendering() {
    const std::vector<lumen::console::SelectionItem> items{
        {"Run Everything", "Check the complete project."},
        {"Quick Check", "Run the fast checks."},
        {"Open Editor", "Open the spatial editor."},
    };
    const std::string styled = lumen::console::renderSelectionMenu(
        "What would you like to do?", items, 1, true,
        "Up/Down navigate   Enter select");
    require(
        styled.find("\x1b[1;7m") != std::string::npos,
        "the focused option should use a high-contrast reverse style");
    require(
        styled.find("\x1b[38;5;173m  >") != std::string::npos,
        "the focused option should have a persistent accent marker");
    require(
        styled.find("2  Quick Check") != std::string::npos
            && styled.find("Run the fast checks.") != std::string::npos,
        "the focused label and its explanation should remain together");
    require(
        styled.find("Check the complete project.") == std::string::npos,
        "inactive descriptions should not compete with the focus");

    const std::string monochrome = lumen::console::renderSelectionMenu(
        "Choose", items, 2, false);
    require(
        monochrome.find("\x1b[") == std::string::npos,
        "the monochrome renderer should never emit ANSI escapes");
    require(
        monochrome.find("> [ 3  Open Editor ]") != std::string::npos,
        "focus must remain unmistakable when color is disabled");

    const std::string lineMode = lumen::console::renderSelectionMenu(
        "Choose", items, -1, false, {});
    require(
        lineMode.find("[1] Run Everything") != std::string::npos
            && lineMode.find("[3] Open Editor") != std::string::npos,
        "line-oriented terminals should retain obvious numbered choices");
}

} // namespace

int main() {
    const std::vector<std::pair<std::string, void (*)()>> tests{
        {"wildcard_matching", testWildcardMatching},
        {"catalog_parsing", testCatalogParsing},
        {"report_rendering", testReportRendering},
        {"windows_flutter_package_managers",
         testWindowsFlutterPackageManagers},
        {"platform_specific_dependency_catalogs",
         testDependencyCatalogsStayPlatformSpecific},
        {"package_manager_inventory",
         testPackageManagerInventoryIsPlainAndExplicit},
        {"modern_selection_rendering", testModernSelectionRendering},
    };
    int failures{};
    for (const auto& [name, test] : tests) {
        try {
            test();
            std::cout << "[PASS] " << name << '\n';
        } catch (const std::exception& error) {
            ++failures;
            std::cerr << "[FAIL] " << name << ": " << error.what() << '\n';
        }
    }
    std::cout << tests.size() - static_cast<std::size_t>(failures)
              << '/' << tests.size() << " tests passed\n";
    return failures == 0 ? 0 : 1;
}
