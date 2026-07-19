#include "lumen/console.hpp"

#include <exception>
#include <iostream>
#include <string>

int main(int argc, char** argv) {
    try {
        if (argc > 1) {
            const std::string argument = argv[1];
            if (argument == "--help" || argument == "-h") {
                std::cout
                    << "LumenSight Project CLI\n\n"
                    << "  lumen             Open the interactive command center\n"
                    << "  lumen --status    Show managed workspace readiness\n"
                    << "  lumen --build     Compile missing or stale work\n"
                    << "  lumen --verify    Build and run the complete checks\n"
                    << "  lumen --doctor    Show tool and build diagnostics\n";
                return 0;
            }
            if (argument == "--status"
                || argument == "--build"
                || argument == "--verify"
                || argument == "--doctor") {
                return lumen::console::runConsoleCommand(argument.substr(2));
            }
            std::cerr << "lumen: unknown option '" << argument << "'\n";
            return 2;
        }
        return lumen::console::runInteractiveConsole();
    } catch (const std::exception& error) {
        std::cerr << "lumen: " << error.what() << '\n';
        return 2;
    }
}
