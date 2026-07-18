#include "lumen/console.hpp"

#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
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

} // namespace

int main() {
    const std::vector<std::pair<std::string, void (*)()>> tests{
        {"wildcard_matching", testWildcardMatching},
        {"catalog_parsing", testCatalogParsing},
        {"report_rendering", testReportRendering},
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
