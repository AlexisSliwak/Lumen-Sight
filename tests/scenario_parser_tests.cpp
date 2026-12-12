#include "lumen/scenario.hpp"
#include "../src/detail/json.hpp"

#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

int main() {
    const auto path = std::filesystem::temp_directory_path()
        / ("lumen-scenario-parser-" + std::to_string(
            std::chrono::steady_clock::now().time_since_epoch().count()) + ".sim");
    const auto tracePath = std::filesystem::path(path).replace_extension(".jsonl");
    const std::string declarations =
        "world min=0,0,0 max=10,3,10\n"
        "camera id=cam pos=1,2,5\n"
        "zone id=desk min=6,0,4 max=7,2,6 category=task on_ms=0 off_ms=1s\n";
    try {
        const auto run = [&](const std::string& events) {
            { std::ofstream file(path); file << declarations << events; }
            std::ostringstream output;
            std::ostringstream errors;
            return lumen::runScenario(path, {true, false, std::nullopt}, output, errors);
        };
        for (const std::string& events : std::vector<std::string>{
                "at 10junk frame\n", "at nanms frame\n", "at infs frame\n",
                "at 1e30s frame\n", "at -1 frame\n", "at -0.1ms frame\n",
                "at 0 frame missing=maybe\n",
                "config sight_hold=-1s\nat 0 frame\n",
                "at 0 restore_occupancy elapsed=-1s\n",
                "at 0 observe camera=cam pos=2,0,5 gaze=1,0,0 eye=2,1.5,5\n",
                "at 0 observe camera=cam pos=2,0,5 sight=unknown error_m=0.1\n",
                "at 0 observe camera=cam pos=2,0,5 sight=reachable error_m=0.1\n",
                "at 0 observe camera=cam pos=2,0,5 sight=reachable eye=2,1.5,5\n",
                "at 0 observe camera=cam pos=2,0,5 sight=in_view eye=2,1.5,5 error_m=0\n",
                "at 0 observe camera=cam pos=2,0,5 sight=solve_for_me\n",
                "surface id=bad normal=0,1,0 polygon=0,0,0;5,1,0;0,0,5\nat 0 frame\n",
                "at 9223372036854775807 frame\nat +1 frame\n",
                "at 0 patch id=overflow confidence=1 frames=4 span=9223372036854775807\n",
                "person_path id=person anchor=2,0,2\n"
                "waypoint person=person time=0 position=2,0,2 gaze=1,0,0\n"
                "waypoint person=person time=1s position=3,0,2 gaze=1,0,0\n"
                "at 9223372036854775807 frame\n",
            }) {
            bool rejected{};
            try { static_cast<void>(run(events)); }
            catch (const std::exception&) { rejected = true; }
            if (!rejected) throw std::runtime_error("Accepted invalid scenario: " + events);
        }
        const auto result = run("at 0 frame\nat +0.5s frame\nat +1.5ms frame\n");
        if (result.failures != 0 || result.finalTimeMs != 502) {
            throw std::runtime_error("Valid fractional and relative durations changed");
        }
        for (const std::string& field : {std::string{"frames"}, std::string{"viewpoints"}}) {
            for (const std::string& value : {std::string{"-1"}, std::string{"-2147483648"},
                     std::string{"2147483648"}, std::string{"1junk"}}) {
                const std::string frames = field == "frames" ? value : "30";
                const std::string viewpoints = field == "viewpoints" ? value : "2";
                bool rejected{};
                try {
                    static_cast<void>(run("at 0 patch id=invalid confidence=0.99 frames="
                        + frames + " span=3s viewpoints=" + viewpoints + "\n"));
                } catch (const std::exception&) { rejected = true; }
                if (!rejected) {
                    throw std::runtime_error("Accepted invalid patch count: " + field + "=" + value);
                }
            }
        }
        for (const std::string& counts : {std::string{"frames=0 viewpoints=2"},
                 std::string{"frames=30 viewpoints=0"}}) {
            if (run("at 0 patch id=zero confidence=0.99 span=3s " + counts
                    + "\nat 0 expect patch=pending revision=0\n").failures != 0) {
                throw std::runtime_error("Zero patch counts must remain valid pending evidence");
            }
        }
        for (const std::string& counts : {std::string{"frames=30 viewpoints=2"},
                 std::string{"frames=2147483647 viewpoints=2147483647"}}) {
            if (run("at 0 patch id=valid confidence=0.99 span=3s " + counts
                    + "\nat 0 expect patch=committed revision=1\n").failures != 0) {
                throw std::runtime_error("Valid patch counts must retain their commit behavior");
            }
        }
        {
            std::ofstream file(path);
            file << declarations
                 << "at 0 observe camera=cam pos=2,0,5 sight=reachable eye=2,1.5,5 error_m=0.05\n"
                 << "at 1 frame missing=true\nat 2 frame\n"
                 << "at 3 observe camera=cam pos=2,0,5 sight=in_view eye=2,1.5,5 gaze=1,0,0 error_m=0\n";
        }
        std::ostringstream output;
        std::ostringstream errors;
        static_cast<void>(lumen::runScenario(
            path, {true, false, tracePath}, output, errors));
        {
            using Object = lumen::detail::JsonValue::Object;
            std::ifstream trace(tracePath);
            const auto readSight = [&trace] {
                std::string line;
                std::getline(trace, line);
                const auto row = lumen::detail::JsonParser(line).parse();
                const auto& zones = std::get<Object>(std::get<Object>(row.value).at("sight").value);
                return std::get<Object>(zones.at("desk").value);
            };
            for (const std::string& state : std::vector<std::string>{"clear", "uncertain", "empty"}) {
                const auto sight = readSight();
                if (std::get<std::string>(sight.at("state").value) != state
                    || sight.contains("origin") != (state == "clear")
                    || sight.contains("target") != (state == "clear")
                    || sight.contains("error_m") != (state == "clear")) {
                    throw std::runtime_error("Scenario trace published incorrect or stale eye evidence");
                }
            }
            const auto exact = readSight();
            if (!exact.contains("origin") || std::get<double>(exact.at("error_m").value) != 0.0) {
                throw std::runtime_error("An explicitly supplied zero eye error must survive serialization");
            }
        }
        std::filesystem::remove(path);
        std::filesystem::remove(tracePath);
        std::cout << "Scenario duration, patch, eye and trace validation passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::error_code ignored;
        std::filesystem::remove(path, ignored);
        std::filesystem::remove(tracePath, ignored);
        std::cerr << error.what() << '\n';
        return 1;
    }
}
