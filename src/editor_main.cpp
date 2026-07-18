#include "lumen/editor.hpp"
#include "lumen/world.hpp"

#include <exception>
#include <filesystem>
#include <iostream>
#include <string>

namespace {

lumen::SpatialWorld demoWorld() {
    lumen::SpatialWorld world;
    world.id = "creative-mode-demo";
    world.surfaces.emplace("thin-divider", lumen::SurfacePrimitive{
        "thin-divider",
        {
            {-3.0, 1.5, -3.0},
            {3.0, 1.5, -3.0},
            {3.0, 1.5, 3.0},
            {-3.0, 1.5, 3.0},
        },
        {0.0, 1.0, 0.0},
        lumen::Material::Solid,
        lumen::SemanticClass::Structure,
        1.0,
        lumen::Provenance::Authored,
        false,
        true,
        true,
    });
    world.entities.emplace("studio-door", lumen::SpatialEntity{
        "studio-door",
        lumen::EntityKind::HingedDoor,
        {{-0.45, 0.0, 2.8}, {0.45, 2.1, 2.9}},
        {0.9, 0.0, 0.0},
        {0.0, 90.0, 0.0},
        0.0,
        1.0,
        true,
        true,
        false,
        {}, {}, {}, "hinged door",
    });
    return world;
}

void printHelp() {
    std::cout
        << "Commands: status, key <binding>, add x y z, erase x y z,\n"
        << "          door <0..1>, fov <degrees>, save <path>, quit\n";
}

} // namespace

int main(int argc, char** argv) {
    try {
        lumen::SpatialWorld initial = demoWorld();
        if (argc == 3 && std::string(argv[1]) == "--world") {
            initial = lumen::WorldProjectStore::load(argv[2]);
        }
        lumen::InMemoryWorldStore store(std::move(initial));
        lumen::EditorSession editor(store);

        std::cout << editor.renderStatus();
        printHelp();
        if (argc > 1 && std::string(argv[1]) == "--snapshot") {
            return 0;
        }

        std::string command;
        while (std::cout << "editor> " && std::cin >> command) {
            if (command == "quit" || command == "exit") break;
            if (command == "help") {
                printHelp();
            } else if (command == "status") {
                std::cout << editor.renderStatus();
            } else if (command == "key") {
                std::string key;
                std::cin >> key;
                editor.handleKey(key);
                std::cout << editor.renderStatus();
            } else if (command == "add" || command == "erase") {
                lumen::Vec3 point;
                std::cin >> point.x >> point.y >> point.z;
                if (command == "add") editor.addVoxel(point);
                else editor.eraseVoxel(point);
                std::cout << editor.renderStatus();
            } else if (command == "door") {
                double parameter{};
                std::cin >> parameter;
                editor.setComponentParameter("studio-door", parameter);
                std::cout << editor.renderStatus();
            } else if (command == "fov") {
                double value{};
                std::cin >> value;
                editor.setCameraFov(value);
                std::cout << editor.renderStatus();
            } else if (command == "save") {
                std::filesystem::path path;
                std::cin >> path;
                lumen::WorldProjectStore::save(path, store.snapshot());
                std::cout << "Saved " << path.string() << '\n';
            } else {
                std::cout << "Unknown command. Type help.\n";
            }
        }
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "lumen_editor: " << error.what() << '\n';
        return 2;
    }
}
