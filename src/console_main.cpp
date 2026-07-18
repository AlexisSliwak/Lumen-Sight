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
                    << "LumenSight Console\n\n"
                    << "Run lumen without arguments to open the interactive "
                       "testing and editor dashboard.\n";
                return 0;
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
