#include "lumen/world.hpp"

#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <sstream>
#include <stdexcept>
#include <string>
#include <utility>

namespace {

class TemporaryDirectory {
public:
    TemporaryDirectory() {
        const auto nonce = std::chrono::steady_clock::now()
                               .time_since_epoch()
                               .count();
        path = std::filesystem::temp_directory_path()
            / ("lumensight-reconstruct-smoke-" + std::to_string(nonce));
        std::filesystem::create_directories(path);
    }

    ~TemporaryDirectory() {
        std::error_code ignored;
        std::filesystem::remove_all(path, ignored);
    }

    std::filesystem::path path;
};

[[nodiscard]] std::string shellQuote(const std::filesystem::path& path) {
    std::string value = path.string();
#ifdef _WIN32
    if (value.find('"') != std::string::npos) {
        throw std::runtime_error("Temporary path contains an unsupported quote");
    }
    return '"' + value + '"';
#else
    std::string quoted{"'"};
    for (const char character : value) {
        if (character == '\'') quoted += "'\\''";
        else quoted += character;
    }
    return quoted + '\'';
#endif
}

void writeDepth(const std::filesystem::path& path) {
    std::ofstream output(path, std::ios::binary | std::ios::trunc);
    if (!output) throw std::runtime_error("Unable to create smoke depth frame");
    for (int pixel = 0; pixel < 64; ++pixel) {
        const float depth = 2.0F;
        output.write(
            reinterpret_cast<const char*>(&depth),
            static_cast<std::streamsize>(sizeof(depth)));
    }
    if (!output) throw std::runtime_error("Unable to write smoke depth frame");
}

void writeManifest(
    const std::filesystem::path& path,
    const std::filesystem::path& depthPath) {
    std::ofstream output(path, std::ios::trunc);
    if (!output) throw std::runtime_error("Unable to create frame manifest");
    for (int frame = 0; frame < 30; ++frame) {
        const std::int64_t timestamp =
            frame == 29
                ? 3'000'000'000LL
                : static_cast<std::int64_t>(frame) * 100'000'000LL;
        output
            << "FRAME " << timestamp
            << " 1 1 8 8 32 8 8 8 8 3.5 3.5 "
            << "1 0 0 0 "
            << "0 1 0 0 "
            << "0 0 1 0 "
            << "0 0 0 1 "
            << std::quoted(depthPath.string()) << '\n';
    }
    if (!output) throw std::runtime_error("Unable to write frame manifest");
}

[[nodiscard]] std::string readText(const std::filesystem::path& path) {
    std::ifstream input(path);
    if (!input) throw std::runtime_error("Reconstruction produced no output");
    std::ostringstream contents;
    contents << input.rdbuf();
    return contents.str();
}

} // namespace

int main(int argc, char** argv) {
    try {
        if (argc != 2) {
            throw std::invalid_argument(
                "Expected the lumen_reconstruct executable path");
        }
        TemporaryDirectory temporary;
        const std::filesystem::path world =
            temporary.path / "smoke.lumenworld";
        const std::filesystem::path depth =
            temporary.path / "depth.float32";
        const std::filesystem::path manifest =
            temporary.path / "frames.lumen-capture";
        const std::filesystem::path result =
            temporary.path / "result.json";
        const std::filesystem::path errors =
            temporary.path / "errors.txt";

        lumen::SpatialWorld initial;
        initial.id = "reconstruct-cli-smoke";
        lumen::InMemoryWorldStore store(std::move(initial));
        lumen::WorldProjectStore::save(world, store.snapshot());
        writeDepth(depth);
        writeManifest(manifest, depth);

        std::string command =
            shellQuote(argv[1])
            + " --world " + shellQuote(world)
            + " --frames " + shellQuote(manifest)
            + " --capture native-smoke"
            + " --world-revision 0"
            + " > " + shellQuote(result)
            + " 2> " + shellQuote(errors);
#ifdef _WIN32
        // cmd.exe removes the first quote when a /C command starts with a
        // quoted executable. A second outer pair preserves executable and
        // redirection paths containing spaces.
        command = '"' + command + '"';
#endif
        const int exitCode = std::system(command.c_str());
        if (exitCode != 0) {
            throw std::runtime_error(
                "lumen_reconstruct failed: " + readText(errors));
        }

        const std::string response = readText(result);
        if (response.find("\"decision\":\"commit\"") == std::string::npos
            || response.find("\"world_revision\":1") == std::string::npos) {
            throw std::runtime_error(
                "lumen_reconstruct did not commit a contiguous revision: "
                + response);
        }
        const lumen::SpatialWorld reconstructed =
            lumen::WorldProjectStore::load(world);
        if (reconstructed.voxels.empty()) {
            throw std::runtime_error(
                "lumen_reconstruct committed no reconstructed voxels");
        }
        for (const auto& [key, voxel] : reconstructed.voxels) {
            static_cast<void>(key);
            if (voxel.provenance != lumen::Provenance::Reconstructed) {
                throw std::runtime_error(
                    "lumen_reconstruct persisted non-reconstructed provenance");
            }
        }
        std::cout << "Native reconstruction CLI smoke test passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
