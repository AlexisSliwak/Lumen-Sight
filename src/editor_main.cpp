#include "lumen/editor.hpp"
#include "lumen/world.hpp"

#include <exception>
#include <filesystem>
#include <iostream>
#include <optional>
#include <string>

namespace {

lumen::SpatialWorld demoWorld() {
    return lumen::defaultEditorHome();
}

void printHelp() {
    std::cout
        << "Commands: status, key <binding>, add x y z, erase x y z,\n"
        << "          door <0..1>, fov <degrees>, save <path>,\n"
        << "          path begin <person>, path keyframe <ms> <x y z> <gx gy gz>,\n"
        << "          path commit [loop], path clear <person>,\n"
        << "          play, pause, resume, reset, seek <ms>, rate <0.25..4>,\n"
        << "          step, quit\n";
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
        std::optional<std::string> draftPerson;
        lumen::PersonPath draftPath;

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
                editor.setComponentParameter("front-door", parameter);
                std::cout << editor.renderStatus();
            } else if (command == "fov") {
                double value{};
                std::cin >> value;
                editor.setCameraFov(value);
                std::cout << editor.renderStatus();
            } else if (command == "path") {
                std::string action;
                std::cin >> action;
                if (action == "begin") {
                    std::string id;
                    std::cin >> id;
                    const auto snapshot = store.snapshot();
                    const auto found = snapshot.world->entities.find(id);
                    if (found == snapshot.world->entities.end()
                        || found->second.kind != lumen::EntityKind::Person) {
                        throw std::invalid_argument(
                            "path begin requires a person entity");
                    }
                    draftPerson = id;
                    draftPath = {};
                    std::cout << "Path draft started for " << id << '\n';
                } else if (action == "keyframe") {
                    if (!draftPerson) {
                        throw std::invalid_argument(
                            "path begin is required before keyframes");
                    }
                    lumen::Millis atMs{};
                    lumen::Vec3 position;
                    lumen::Vec3 gaze;
                    std::cin >> atMs
                             >> position.x >> position.y >> position.z
                             >> gaze.x >> gaze.y >> gaze.z;
                    const auto& entity =
                        store.snapshot().world->entities.at(*draftPerson);
                    const lumen::Aabb bounds = entity.currentBounds();
                    const lumen::Vec3 anchor{
                        bounds.center().x,
                        bounds.min.y,
                        bounds.center().z,
                    };
                    draftPath.keyframes.push_back({
                        atMs * 1'000'000,
                        position - anchor,
                        lumen::normalized(gaze),
                    });
                    std::cout << "Keyframe added at " << atMs << " ms\n";
                } else if (action == "commit") {
                    if (!draftPerson) {
                        throw std::invalid_argument(
                            "No person path draft is active");
                    }
                    std::string mode;
                    std::getline(std::cin, mode);
                    draftPath.loop =
                        mode.find("loop") != std::string::npos;
                    editor.setPersonPath(*draftPerson, draftPath);
                    draftPerson.reset();
                    draftPath = {};
                    std::cout << editor.renderStatus();
                } else if (action == "clear") {
                    std::string id;
                    std::cin >> id;
                    editor.clearPersonPath(id);
                    std::cout << editor.renderStatus();
                } else {
                    throw std::invalid_argument(
                        "Unknown path command");
                }
            } else if (command == "play") {
                editor.playSimulation();
                std::cout << editor.renderStatus();
            } else if (command == "pause") {
                editor.pauseSimulation();
                std::cout << editor.renderStatus();
            } else if (command == "resume") {
                editor.resumeSimulation();
                std::cout << editor.renderStatus();
            } else if (command == "reset") {
                editor.resetSimulation();
                std::cout << editor.renderStatus();
            } else if (command == "seek") {
                lumen::Millis atMs{};
                std::cin >> atMs;
                editor.seekSimulation(atMs * 1'000'000);
                std::cout << editor.renderStatus();
            } else if (command == "rate") {
                double rate{};
                std::cin >> rate;
                if (rate == 0.25) {
                    editor.setSimulationRate(lumen::TimelineRate::Quarter);
                } else if (rate == 0.5) {
                    editor.setSimulationRate(lumen::TimelineRate::Half);
                } else if (rate == 1.0) {
                    editor.setSimulationRate(lumen::TimelineRate::Normal);
                } else if (rate == 2.0) {
                    editor.setSimulationRate(lumen::TimelineRate::Double);
                } else if (rate == 4.0) {
                    editor.setSimulationRate(lumen::TimelineRate::Quadruple);
                } else {
                    throw std::invalid_argument(
                        "rate must be 0.25, 0.5, 1, 2, or 4");
                }
                std::cout << editor.renderStatus();
            } else if (command == "step") {
                editor.stepSimulation(1'000'000'000LL / 120LL);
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
