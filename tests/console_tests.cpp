#include "lumen/console.hpp"

#include <algorithm>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <tuple>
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
                {"choco", "install", "flutter", "-y"}),
        "Chocolatey should keep download progress visible");
    require(
        chocolatey.needsElevation
            && !managerById(managers, "winget").needsElevation,
        "Lumen should elevate only protected Chocolatey; WinGet should "
        "manage installer UAC itself");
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
    const auto& chocolateyNode = managerById(windowsNode, "chocolatey");
    require(
        std::find(
            chocolateyNode.installCommands.front().begin(),
            chocolateyNode.installCommands.front().end(),
            "--no-progress")
            == chocolateyNode.installCommands.front().end(),
        "Chocolatey Node downloads should keep progress visible");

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

void testSelectionViewportStaysStable() {
    std::vector<lumen::console::SelectionItem> items;
    for (int index = 1; index <= 22; ++index) {
        items.push_back({
            "Check " + std::to_string(index),
            "Details for check " + std::to_string(index) + "."});
    }

    const auto render = [&](int selected) {
        return lumen::console::renderSelectionMenu(
            "Choose Tests\nStatus: 0 of 22 selected.",
            items, selected, false, "Up/Down move   Enter run", 7);
    };
    const std::string first = render(0);
    const std::string middle = render(10);
    const std::string last = render(21);
    const auto lineCount = [](const std::string& value) {
        return static_cast<std::size_t>(
            std::count(value.begin(), value.end(), '\n'));
    };

    require(
        lineCount(first) == lineCount(middle)
            && lineCount(middle) == lineCount(last),
        "moving through a windowed picker must not change its frame height");
    require(
        first.find("> [ 1  Check 1 ]") != std::string::npos
            && middle.find("> [ 11  Check 11 ]") != std::string::npos
            && last.find("> [ 22  Check 22 ]") != std::string::npos,
        "the picker viewport must keep the focused item visible");
    require(
        first.find("Showing 1-7 of 22") != std::string::npos
            && middle.find("of 22") != std::string::npos
            && last.find("Showing 16-22 of 22") != std::string::npos,
        "a long picker should make its visible range explicit");
}

void testTerminalUpdatesPaintAtomically() {
    const std::string update =
        lumen::console::renderTerminalUpdate("Header\nBody\n");
    require(
        update.rfind("\x1b[?2026h\x1b[HHeader\nBody", 0) == 0,
        "a rich refresh should begin synchronized at the home position");
    require(
        update.find("\x1b[2J") == std::string::npos,
        "refreshes must not erase the screen before drawing the next frame");
    require(
        update.find("\n\x1b[J") == std::string::npos
            && update.find("Body\x1b[J\x1b[?2026l")
                != std::string::npos,
        "a refresh should avoid a scrolling trailing newline and erase only "
        "stale content after painting");
}

void testInstallFailureSummary() {
    const std::string chocolateyOutput =
        "flutter not installed. An error occurred during installation:\n"
        " Unable to obtain lock file access on "
        "'C:\\ProgramData\\chocolatey\\lib\\abc' for operations on flutter.\n"
        "2026-07-18 [ERROR] - Cannot create directory "
        "\"C:\\ProgramData\\chocolatey\\lib-bad\".\n"
        "System.UnauthorizedAccessException: Access to the path "
        "'C:\\ProgramData\\chocolatey\\lib-bad' is denied.\n"
        "   at Chocolatey.InternalCall()\n";
    const std::string summary = lumen::console::summarizeInstallFailure(
        chocolateyOutput, {}, 1);
    require(
        summary.find("Reason:") != std::string::npos
            && summary.find("Administrator permission or folder access")
                != std::string::npos
            && summary.find("Unable to obtain lock") != std::string::npos
            && summary.find("Access to the path") != std::string::npos,
        "failure summaries should surface actionable Chocolatey causes");
    require(
        summary.find("Chocolatey.InternalCall") == std::string::npos
            && summary.find("exit code: 1") != std::string::npos,
        "failure summaries should omit stack noise and retain the exit code");

    const std::string permission = lumen::console::summarizeInstallFailure(
        {}, "Administrator permission was declined.", 2);
    require(
        permission.find("Administrator permission was declined.")
            != std::string::npos,
        "launch and UAC errors should be shown directly");

    const std::string lockOnly = lumen::console::summarizeInstallFailure(
        "Unable to obtain lock file for package flutter.", {}, 1);
    require(
        lockOnly.find("Another package operation may still be running")
            != std::string::npos,
        "lock-only failures should explain contention without deleting files");

    const std::string network = lumen::console::summarizeInstallFailure(
        "Download failed: TLS connection timed out.", {}, 1);
    require(
        network.find("network, TLS, or timeout") != std::string::npos,
        "download failures should identify the network class of problem");

    const std::string unexplained =
        lumen::console::summarizeInstallFailure({}, {}, 9);
    require(
        unexplained.find("before reporting a specific cause")
                != std::string::npos
            && unexplained.find("exit code: 9") != std::string::npos,
        "empty installer output should still produce an actionable fallback");

    require(
        lumen::console::shouldRequestAdministrator(true, false)
            && !lumen::console::shouldRequestAdministrator(true, true)
            && !lumen::console::shouldRequestAdministrator(false, false),
        "UAC should be requested only when required and not already active");
}

void testSearchPathMerge() {
    const std::string merged = lumen::console::mergeSearchPathValues(
        {
            R"(C:\Codex\bin; "C:\Program Files\NodeJS" ;C:\Existing\)",
            R"(c:/program files/nodejs;C:\Tools\Flutter\bin;C:\Existing)",
        },
        ';', true);
    require(
        merged
            == R"(C:\Codex\bin;C:\Program Files\NodeJS;C:\Existing\;C:\Tools\Flutter\bin)",
        "Windows PATH refresh should preserve inherited order and append only "
        "new persisted entries");

    const std::string posix = lumen::console::mergeSearchPathValues(
        {"/session/bin:/usr/bin", "/usr/bin:/opt/flutter/bin"},
        ':', false);
    require(
        posix == "/session/bin:/usr/bin:/opt/flutter/bin",
        "case-sensitive PATH merging should retain unique entries in order");
}

void testActivityRendering() {
    lumen::console::ActivityView running;
    running.state = lumen::console::ActivityState::Running;
    running.title = "Preparing mobile packages";
    running.command = "flutter pub get";
    running.detail =
        "Resolving and downloading the packages required by the mobile app.";
    running.latestOutput = "Resolving dependencies...";
    running.elapsedMs = 12'400;
    running.completedSteps = 3;
    running.totalSteps = 5;

    const std::string plain =
        lumen::console::renderActivityView(running, 1, false);
    require(
        plain.find("/ RUNNING  Preparing mobile packages")
                != std::string::npos
            && plain.find("flutter pub get") != std::string::npos
            && plain.find("00:12 elapsed  |  Step 4 of 5")
                != std::string::npos
            && plain.find("Latest: Resolving dependencies...")
                != std::string::npos
            && plain.find("Ctrl+C cancels this step safely")
                != std::string::npos,
        "long mobile setup should have an unmistakable live loading state");
    require(
        plain.find("\x1b[") == std::string::npos,
        "plain activity views must not emit terminal styling");

    const std::string styled =
        lumen::console::renderActivityView(running, 2, true);
    require(
        styled.find("\x1b[38;5;173m- RUNNING")
            != std::string::npos,
        "rich activity views should animate with the console accent");

    for (const auto [state, label, marker] : {
             std::tuple{
                 lumen::console::ActivityState::Waiting,
                 std::string_view{"WAITING FOR YOU"}, '|'},
             std::tuple{
                 lumen::console::ActivityState::Done,
                 std::string_view{"DONE"}, '+'},
             std::tuple{
                 lumen::console::ActivityState::NeedsAttention,
                 std::string_view{"NEEDS ATTENTION"}, '!'},
             std::tuple{
                 lumen::console::ActivityState::Cancelled,
                 std::string_view{"CANCELLED"}, 'x'},
         }) {
        running.state = state;
        const std::string rendered =
            lumen::console::renderActivityView(running, 0, false);
        require(
            rendered.find(
                std::string(1, marker) + " " + std::string(label))
                != std::string::npos,
            "every dialogue state should have a persistent text label");
    }
}

void testLatestActivityLine() {
    const std::string output =
        "\x1b[32mResolving dependencies...\x1b[0m\r"
        "Downloading package archive\r\n"
        "  Building package graph  \n";
    require(
        lumen::console::latestActivityLine(output)
            == "Building package graph",
        "activity output should show the latest useful line without ANSI");
    require(
        lumen::console::latestActivityLine(
            "Downloading an exceptionally long package filename", 20)
            == "Downloading an ex...",
        "activity output should remain compact when a tool prints long lines");
    require(
        lumen::console::latestActivityLine("", 100).empty(),
        "quiet processes should keep the explicit captured-output fallback");
}

void testGuideSiteReadinessParsing() {
    require(
        lumen::console::guideSiteUrlFromOutput(
            "Building guide...\n"
            "LUMEN_GUIDE_READY http://127.0.0.1:4173\n")
            == std::optional<std::string>{
                "http://127.0.0.1:4173"},
        "the console should recognize the guide server readiness marker");
    require(
        lumen::console::guideSiteUrlFromOutput(
            "LUMEN_GUIDE_READY http://127.0.0.1:4173\n"
            "LUMEN_GUIDE_PORT_BUSY 4173\n"
            "LUMEN_GUIDE_READY http://127.0.0.1:53123\n")
            == std::optional<std::string>{
                "http://127.0.0.1:53123"},
        "the most recent ready marker should win after a port retry");

    for (const char* output : {
             "No marker here",
             "LUMEN_GUIDE_READY https://127.0.0.1:4173",
             "LUMEN_GUIDE_READY http://localhost:4173",
             "LUMEN_GUIDE_READY http://0.0.0.0:4173",
             "LUMEN_GUIDE_READY http://127.0.0.1:0",
             "LUMEN_GUIDE_READY http://127.0.0.1:65536",
             "LUMEN_GUIDE_READY http://127.0.0.1:not-a-port",
         }) {
        require(
            !lumen::console::guideSiteUrlFromOutput(output),
            "the console should reject an unsafe or malformed guide URL");
    }

    lumen::console::ActivityView waiting;
    waiting.state = lumen::console::ActivityState::Waiting;
    waiting.title = "The guide is open in your browser";
    waiting.command = "http://127.0.0.1:53123";
    waiting.detail =
        "Press O to open it again, or Q / Esc to close the local preview.";
    waiting.cancellable = false;
    const std::string rendered =
        lumen::console::renderActivityView(waiting, 0, false);
    require(
        rendered.find("> WAITING FOR YOU")
                != std::string::npos
            && rendered.find("http://127.0.0.1:53123")
                != std::string::npos
            && rendered.find("Q / Esc")
                != std::string::npos,
        "the live guide state should keep its URL and simple controls visible");

    require(
        lumen::console::guideActivityRefreshRequired(
            lumen::console::ActivityState::Running, false),
        "guide startup should keep its bounded activity animation");
    require(
        lumen::console::guideActivityRefreshRequired(
            lumen::console::ActivityState::Waiting, true),
        "a visible guide state transition should redraw once");
    require(
        !lumen::console::guideActivityRefreshRequired(
            lumen::console::ActivityState::Waiting, false),
        "an unchanged ready guide must not continuously repaint the terminal");
}

void testWorkspaceStatusRendering() {
    const std::string ready = lumen::console::renderWorkspaceStatus(
        true, "Debug",
        std::optional<std::string>{"http://127.0.0.1:53123"});
    require(
        ready.find("+ BUILD READY") != std::string::npos
            && ready.find("Debug") != std::string::npos
            && ready.find("+ GUIDE RUNNING") != std::string::npos
            && ready.find("http://127.0.0.1:53123")
                != std::string::npos,
        "the command center should keep build and background guide readiness "
        "visible together");

    const std::string stopped = lumen::console::renderWorkspaceStatus(
        false, {}, std::nullopt, "Guide stopped safely.");
    require(
        stopped.find("! LEGACY BUILD") != std::string::npos
            && stopped.find("GUIDE STOPPED - Guide stopped safely.")
                != std::string::npos,
        "legacy builds and guide shutdowns should remain explicit without "
        "depending on color");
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
        {"selection_viewport_stability", testSelectionViewportStaysStable},
        {"atomic_terminal_updates", testTerminalUpdatesPaintAtomically},
        {"install_failure_summary", testInstallFailureSummary},
        {"search_path_merge", testSearchPathMerge},
        {"activity_rendering", testActivityRendering},
        {"activity_latest_output", testLatestActivityLine},
        {"guide_site_readiness", testGuideSiteReadinessParsing},
        {"workspace_status", testWorkspaceStatusRendering},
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
