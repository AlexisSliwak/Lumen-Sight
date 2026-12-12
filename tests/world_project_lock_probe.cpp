#include "lumen/world.hpp"
#include "../src/detail/project_file_lock.hpp"

#include <filesystem>
#include <iostream>
#include <stdexcept>
#include <string>

int main(int argc, char** argv) {
    try {
        if (argc != 3) throw std::invalid_argument("Expected operation and project path");
        const std::string operation = argv[1];
        const std::filesystem::path project = argv[2];
        std::cout << "started\n" << std::flush;
        if (operation == "hold") {
            const lumen::detail::ProjectFileLock lock(project);
            std::filesystem::create_directory(project / ".save-journal");
            std::cout << "held\n" << std::flush;
            std::cin.get();
        } else if (operation == "save") {
            lumen::SpatialWorld world;
            world.id = "lock-test";
            world.labels.emplace("note", "preserved");
            lumen::InMemoryWorldStore store(std::move(world));
            lumen::WorldProjectStore::save(project, store.snapshot());
        } else if (operation == "load") {
            const auto world = lumen::WorldProjectStore::load(project);
            if (world.id != "lock-test" || world.labels.at("note") != "preserved") {
                throw std::runtime_error("World contents changed");
            }
        } else if (operation == "schema") {
            if (lumen::WorldProjectStore::schemaVersion(project) != 3) {
                throw std::runtime_error("World schema changed");
            }
        } else {
            throw std::invalid_argument("Unknown operation");
        }
        std::cout << "completed\n" << std::flush;
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
