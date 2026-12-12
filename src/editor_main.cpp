#include "lumen/editor.hpp"
#include "lumen/world.hpp"

#include <algorithm>
#include <cctype>
#include <exception>
#include <filesystem>
#include <iostream>
#include <limits>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>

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

struct ConsoleOptions {
    bool snapshot{};
    std::optional<std::filesystem::path> worldPath;
    std::optional<std::string> homeId;
    std::optional<std::string> endpoint;
};

std::int64_t readTimeNs() {
    lumen::Millis atMs{};
    if (!(std::cin >> atMs) || atMs < 0
        || atMs > std::numeric_limits<std::int64_t>::max() / 1'000'000) {
        throw std::invalid_argument("Time must be non-negative milliseconds within range");
    }
    return atMs * 1'000'000;
}

void validateManagedTarget(
    const std::string& homeId,
    const std::string& endpoint) {
    if (homeId.find_first_not_of('.') == std::string::npos
        || !std::all_of(
            homeId.begin(), homeId.end(),
            [](unsigned char value) {
                return std::isalnum(value) != 0
                    || value == '-' || value == '_'
                    || value == '.' || value == ':';
            })) {
        throw std::invalid_argument(
            "--home requires a valid home identifier");
    }
    const bool validScheme =
        endpoint.starts_with("https://")
        || endpoint.starts_with("http://")
        || endpoint.starts_with("wss://")
        || endpoint.starts_with("ws://");
    const std::size_t schemeEnd = endpoint.find("://");
    const std::size_t authorityEnd =
        schemeEnd == std::string::npos
        ? std::string::npos : endpoint.find('/', schemeEnd + 3);
    const std::string_view authority =
        schemeEnd == std::string::npos
        ? std::string_view{}
        : std::string_view(endpoint).substr(
            schemeEnd + 3,
            (authorityEnd == std::string::npos
                 ? endpoint.size() : authorityEnd)
                - (schemeEnd + 3));
    if (!validScheme || authority.empty()
        || authority.find('@') != std::string_view::npos
        || endpoint.find_first_of("?#\\") != std::string::npos) {
        throw std::invalid_argument(
            "--endpoint must be a credential-free HTTP or WebSocket URL");
    }
}

ConsoleOptions parseOptions(int argc, char** argv) {
    ConsoleOptions options;
    const auto valueAfter = [&](int& index, std::string_view option) {
        if (++index >= argc
            || std::string_view(argv[index]).starts_with("--")) {
            throw std::invalid_argument(
                std::string(option) + " requires a value");
        }
        return std::string(argv[index]);
    };
    for (int index = 1; index < argc; ++index) {
        const std::string_view argument(argv[index]);
        if (argument == "--snapshot") {
            options.snapshot = true;
        } else if (argument == "--world") {
            if (options.worldPath) {
                throw std::invalid_argument(
                    "--world may be specified only once");
            }
            options.worldPath =
                std::filesystem::path(valueAfter(index, "--world"));
        } else if (argument == "--home") {
            if (options.homeId) {
                throw std::invalid_argument(
                    "--home may be specified only once");
            }
            options.homeId = valueAfter(index, "--home");
        } else if (argument == "--endpoint") {
            if (options.endpoint) {
                throw std::invalid_argument(
                    "--endpoint may be specified only once");
            }
            options.endpoint = valueAfter(index, "--endpoint");
        } else if (
            argument.starts_with("--token")
            || argument.starts_with("--password")
            || argument.starts_with("--credential")) {
            throw std::invalid_argument(
                "Credentials must come from secure storage, never argv");
        } else {
            throw std::invalid_argument(
                "Unknown editor option: " + std::string(argument));
        }
    }
    if (options.homeId.has_value() != options.endpoint.has_value()) {
        throw std::invalid_argument(
            "--home and --endpoint must be provided together");
    }
    if (options.homeId) {
        validateManagedTarget(*options.homeId, *options.endpoint);
    }
    return options;
}

} // namespace

int main(int argc, char** argv) {
    try {
        const ConsoleOptions options = parseOptions(argc, argv);
        lumen::SpatialWorld initial = options.homeId
            ? lumen::SpatialWorld{} : demoWorld();
        if (options.worldPath) {
            initial = lumen::WorldProjectStore::load(*options.worldPath);
        }
        lumen::InMemoryWorldStore store(std::move(initial));
        lumen::EditorSession editor(store);
        std::optional<std::string> draftPerson;
        lumen::PersonPath draftPath;

        std::cout << editor.renderStatus();
        if (options.homeId) {
            std::cout
                << "Managed home: " << *options.homeId << '\n'
                << "Mode: read-only; the console has no authenticated local "
                   "writer adapter\n"
                << "Credentials: platform secure storage (never argv)\n";
        }
        printHelp();
        if (options.snapshot) {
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
                if (options.homeId) {
                    std::cout
                        << "Managed home is read-only while offline.\n";
                    continue;
                }
                editor.handleKey(key);
                std::cout << editor.renderStatus();
            } else if (command == "add" || command == "erase") {
                if (options.homeId) {
                    std::cout
                        << "Managed home is read-only while offline.\n";
                    std::string ignored;
                    std::getline(std::cin, ignored);
                    continue;
                }
                lumen::Vec3 point;
                std::cin >> point.x >> point.y >> point.z;
                if (command == "add") editor.addVoxel(point);
                else editor.eraseVoxel(point);
                std::cout << editor.renderStatus();
            } else if (command == "door") {
                if (options.homeId) {
                    std::cout
                        << "Managed home is read-only while offline.\n";
                    std::string ignored;
                    std::getline(std::cin, ignored);
                    continue;
                }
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
                if (options.homeId) {
                    std::cout
                        << "Managed home is read-only while offline.\n";
                    std::string ignored;
                    std::getline(std::cin, ignored);
                    continue;
                }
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
                    const std::int64_t atNs = readTimeNs();
                    lumen::Vec3 position;
                    lumen::Vec3 gaze;
                    std::cin >> position.x >> position.y >> position.z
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
                        atNs,
                        position - anchor,
                        lumen::normalized(gaze),
                    });
                    std::cout << "Keyframe added at " << atNs / 1'000'000 << " ms\n";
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
                editor.seekSimulation(readTimeNs());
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
                if (options.homeId) {
                    std::cout
                        << "Managed home is read-only while offline.\n";
                    std::string ignored;
                    std::getline(std::cin, ignored);
                    continue;
                }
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
