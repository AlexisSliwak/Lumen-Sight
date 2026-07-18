#include "lumen/scenario.hpp"

#include <exception>
#include <filesystem>
#include <iostream>
#include <string>

namespace {

void printUsage(std::ostream& output) {
    output
        << "Usage: lumen_sim <scenario.sim> [options]\n\n"
        << "Options:\n"
        << "  --trace <file.jsonl>  Write a machine-readable event trace\n"
        << "  --ascii               Render a final top-down world slice\n"
        << "  --quiet               Print only errors\n"
        << "  --help                Show this help\n";
}

} // namespace

int main(int argc, char** argv) {
    try {
        if (argc < 2) {
            printUsage(std::cerr);
            return 2;
        }

        std::filesystem::path scenarioPath;
        lumen::ScenarioRunOptions options;
        for (int index = 1; index < argc; ++index) {
            const std::string argument = argv[index];
            if (argument == "--help" || argument == "-h") {
                printUsage(std::cout);
                return 0;
            }
            if (argument == "--quiet") {
                options.quiet = true;
            } else if (argument == "--ascii") {
                options.ascii = true;
            } else if (argument == "--trace") {
                if (index + 1 >= argc) {
                    throw std::runtime_error("--trace requires a file path");
                }
                options.tracePath = std::filesystem::path(argv[++index]);
            } else if (argument.starts_with('-')) {
                throw std::runtime_error("Unknown option: " + argument);
            } else if (scenarioPath.empty()) {
                scenarioPath = argument;
            } else {
                throw std::runtime_error("Only one scenario file may be supplied");
            }
        }

        if (scenarioPath.empty()) {
            throw std::runtime_error("A scenario file is required");
        }
        const lumen::ScenarioRunResult result =
            lumen::runScenario(scenarioPath, options, std::cout, std::cerr);
        return result.failures == 0 ? 0 : 1;
    } catch (const std::exception& error) {
        std::cerr << "lumen_sim: " << error.what() << '\n';
        return 2;
    }
}

