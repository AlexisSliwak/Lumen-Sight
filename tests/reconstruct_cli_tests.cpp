#include "lumen/world.hpp"

#include <chrono>
#include <array>
#include <cstdint>
#include <cstdlib>
#include <filesystem>
#include <cmath>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <limits>
#include <memory>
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
        const float depth = pixel % 8 >= 4
            ? 2.0F : std::numeric_limits<float>::quiet_NaN();
        output.write(
            reinterpret_cast<const char*>(&depth),
            static_cast<std::streamsize>(sizeof(depth)));
    }
    if (!output) throw std::runtime_error("Unable to write smoke depth frame");
}

void writeManifest(
    const std::filesystem::path& path,
    const std::filesystem::path& depthPath,
    bool rotated = false,
    const std::array<double, 16>* transform = nullptr,
    const std::filesystem::path& emptyDepthPath = {},
    int usefulFrames = 30,
    int totalFrames = 30,
    bool moving = false,
    int stride = 32) {
    std::ofstream output(path, std::ios::trunc);
    if (!output) throw std::runtime_error("Unable to create frame manifest");
    output << std::setprecision(17);
    for (int frame = 0; frame < totalFrames; ++frame) {
        const std::int64_t timestamp =
            frame == 29
                ? 3'000'000'000LL
                : static_cast<std::int64_t>(frame) * 100'000'000LL;
        output
            << "FRAME " << timestamp
            << " 1 1 8 8 " << stride << " 8 8 8 8 3.5 3.5 ";
        if (transform) {
            for (const double value : *transform) output << value << ' ';
        } else if (moving) {
            output << "1 0 0 0 0 1 0 0 0 0 1 0 "
                   << static_cast<double>(frame) * 0.3 << " 0 0 1 ";
        } else {
            output << (rotated
                ? "0 0 -1 0 0 1 0 0 1 0 0 0 1 2 3 1 "
                : "1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 ");
        }
        output << std::quoted(
            (frame < usefulFrames ? depthPath : emptyDepthPath).string()) << '\n';
    }
    if (!output) throw std::runtime_error("Unable to write frame manifest");
}

void replaceTimestamp(
    const std::filesystem::path& path, int frameIndex, std::int64_t timestamp) {
    std::ifstream input(path);
    std::ostringstream changed;
    std::string line;
    int index{};
    while (std::getline(input, line)) {
        if (index++ == frameIndex) {
            const auto end = line.find(' ', 6);
            line.replace(6, end - 6, std::to_string(timestamp));
        }
        changed << line << '\n';
    }
    input.close();
    std::ofstream output(path, std::ios::trunc);
    output << changed.str();
    if (!output) throw std::runtime_error("Unable to change capture timestamp");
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
        const auto retainedAsset = world / "captures" / "retained.txt";
        { std::ofstream asset(retainedAsset); asset << "retained capture asset"; }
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
        const std::string initialManifest = readText(world / "manifest.json");
        const std::string revisionOption = "--world-revision ";
        for (const char* revision : {"-2", "0junk", "18446744073709551616"}) {
            std::string invalidCommand = command;
            invalidCommand.replace(
                invalidCommand.find(revisionOption) + revisionOption.size(), 1, revision);
            if (std::system(invalidCommand.c_str()) == 0
                || readText(errors).find("--world-revision") == std::string::npos
                || readText(world / "manifest.json") != initialManifest
                || !lumen::WorldProjectStore::load(world).voxels.empty()) {
                throw std::runtime_error("Malformed revision must fail without changing the world");
            }
        }

        const auto requireInputFailure = [&](const std::string& message) {
            if (std::system(command.c_str()) == 0
                || !readText(result).empty() || readText(errors).find(message) == std::string::npos
                || readText(world / "manifest.json") != initialManifest
                || !lumen::WorldProjectStore::load(world).voxels.empty()) {
                throw std::runtime_error("Failed capture input yielded a decision or changed the world: "
                    + message);
            }
        };
        // A read failure is not evidence for an empty patch. A malformed final
        // frame must reject even when its prefix could have committed.
        std::filesystem::remove(manifest);
        std::filesystem::create_directory(manifest);
        requireInputFailure("capture frame manifest");
        std::filesystem::remove(manifest);
        writeManifest(manifest, depth);
        std::ofstream(manifest, std::ios::app) << "FRAME 123 ";
        requireInputFailure("record is truncated");
        writeManifest(manifest, depth);
        std::filesystem::resize_file(depth, 255);
        requireInputFailure("size does not match metadata");
        writeDepth(depth);
        std::ofstream(depth, std::ios::binary | std::ios::app).put('x');
        requireInputFailure("size does not match metadata");
        writeDepth(depth);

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
        if (readText(retainedAsset) != "retained capture asset") {
            throw std::runtime_error("Reconstruction must preserve noncanonical capture assets");
        }
        if (reconstructed.voxels.empty()) {
            throw std::runtime_error(
                "lumen_reconstruct committed no reconstructed voxels");
        }
        if (response.find("\"voxel_count\":"
                + std::to_string(reconstructed.voxels.size()) + ',')
                == std::string::npos
            || response.find("\"preview_points\":[[") == std::string::npos) {
            throw std::runtime_error(
                "Reconstruction count and preview must describe the fused world");
        }
        for (const auto& [key, voxel] : reconstructed.voxels) {
            if (voxel.provenance != lumen::Provenance::Reconstructed) {
                throw std::runtime_error(
                    "lumen_reconstruct persisted non-reconstructed provenance");
            }
            if (voxel.occupancy >= 0.5F) {
                const lumen::Vec3 point = lumen::voxelBounds(key).center();
                if (point.x < 0.2 || std::abs(point.z + 2.0) > 0.075) {
                    throw std::runtime_error(
                        "Axial capture depth must preserve a flat plane and image X");
                }
            }
        }

        // Protect the last cell so a streaming merge would encounter the
        // conflict only after it had processed the rest of the pass.
        lumen::VoxelKey last{};
        for (const auto& entry : reconstructed.voxels) last = entry.first;
        lumen::VoxelCell locked;
        locked.locked = true;
        auto protectedWorld = std::make_shared<lumen::SpatialWorld>();
        protectedWorld->id = "protected";
        protectedWorld->voxels.emplace(last, locked);
        lumen::WorldProjectStore::save(world, {0, protectedWorld});
        const auto beforeConflict = readText(world / "manifest.json");
        if (std::system(command.c_str()) == 0 ||
            readText(result).find("\"protected_world_edit\",\"protected_voxel\"") == std::string::npos ||
            readText(world / "manifest.json") != beforeConflict) {
            throw std::runtime_error("A late protected voxel must reject the whole pass");
        }
        const auto afterConflict = lumen::WorldProjectStore::load(world);
        if (afterConflict.voxels.size() != 1 || afterConflict.voxels.at(last) != locked) {
            throw std::runtime_error("A rejected pass partially changed the saved world");
        }

        // Updating an existing reconstructed cell preserves unrelated records.
        const auto outside = lumen::addressFor({35.0, 5.0, 15.0}).key;
        protectedWorld->voxels.set(last, {});
        protectedWorld->voxels.set(outside, locked);
        lumen::WorldProjectStore::save(world, {0, protectedWorld});
        if (std::system(command.c_str()) != 0 || readText(result) != response) {
            throw std::runtime_error("A valid merge changed the capture count or preview");
        }
        const auto merged = lumen::WorldProjectStore::load(world);
        if (merged.voxels.size() != reconstructed.voxels.size() + 1 ||
            merged.voxels.at(outside) != locked || merged.voxels.at(last) != reconstructed.voxels.at(last)) {
            throw std::runtime_error("Merge must update observed cells and preserve unrelated cells");
        }

        const auto padded = temporary.path / "padded.float32";
        {
            std::ifstream input(depth, std::ios::binary);
            std::ofstream output(padded, std::ios::binary);
            std::array<char, 32> row{};
            for (int y = 0; y < 8; ++y) {
                input.read(row.data(), 32);
                output.write(row.data(), 32);
                output.write("pad", 3);
            }
            if (!input || !output) throw std::runtime_error("Could not create padded depth frame");
        }
        lumen::WorldProjectStore::save(world, store.snapshot());
        writeManifest(manifest, padded, false, nullptr, {}, 30, 30, false, 35);
        if (std::system(command.c_str()) != 0 || readText(result) != response) {
            throw std::runtime_error("Non-aligned row padding changed reconstructed rays");
        }
        lumen::WorldProjectStore::save(world, store.snapshot());
        std::filesystem::resize_file(padded, 279);
        requireInputFailure("size does not match metadata");

        writeManifest(manifest, depth, true);
        if (std::system(command.c_str()) != 0) {
            throw std::runtime_error("Rotated reconstruction failed: " + readText(errors));
        }
        const auto rotated = lumen::WorldProjectStore::load(world);
        if (rotated.voxels.empty()) throw std::runtime_error("Rotated reconstruction is empty");
        for (const auto& [key, voxel] : rotated.voxels) {
            if (voxel.occupancy < 0.5F) continue;
            const lumen::Vec3 point = lumen::voxelBounds(key).center();
            if (std::abs(point.x + 1.0) > 0.075 || point.z > 2.8) {
                throw std::runtime_error(
                    "Capture depth must follow the translated, rotated camera pose");
            }
        }
        lumen::WorldProjectStore::save(world, store.snapshot());
        writeManifest(manifest, depth, false, nullptr, {}, 30, 30, true);
        if (std::system(command.c_str()) != 0
            || readText(result).find("\"decision\":\"commit\"") == std::string::npos
            || readText(result).find("\"qualified_frames\":30,") == std::string::npos) {
            throw std::runtime_error("Moving metric-depth frames must retain the stationary acceptance policy");
        }
        const auto movingWorld = lumen::WorldProjectStore::load(world);
        bool sawLastPosition = false;
        for (const auto& [key, voxel] : movingWorld.voxels) {
            if (voxel.occupancy >= 0.5F && lumen::voxelBounds(key).center().x > 8.7) {
                sawLastPosition = true;
            }
        }
        if (!sawLastPosition) {
            throw std::runtime_error("Viewpoint optimization must retain integration of all moving frames");
        }
        const std::array<double, 16> identity{
            1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1};
        for (int invalidCase = 0; invalidCase < 5; ++invalidCase) {
            auto transform = identity;
            if (invalidCase == 0) transform.fill(0.0);
            if (invalidCase == 1) transform[0] = 2.0; // Scaled basis.
            if (invalidCase == 2) transform[4] = 0.25; // Sheared basis.
            if (invalidCase == 3) transform[0] = -1.0; // Reflection.
            if (invalidCase == 4) transform[3] = 0.25; // Projective transform.
            lumen::WorldProjectStore::save(world, store.snapshot());
            const auto before = readText(world / "manifest.json");
            writeManifest(manifest, depth, false, &transform);
            if (std::system(command.c_str()) == 0
                || readText(errors).find("rigid") == std::string::npos) {
                throw std::runtime_error(
                    "Nonrigid capture pose must be rejected: case "
                    + std::to_string(invalidCase));
            }
            if (readText(world / "manifest.json") != before
                || !lumen::WorldProjectStore::load(world).voxels.empty()) {
                throw std::runtime_error("Invalid pose must not change the saved world");
            }
        }
        auto rounded = identity;
        rounded[0] += 1e-6;
        writeManifest(manifest, depth, false, &rounded);
        if (std::system(command.c_str()) != 0) {
            throw std::runtime_error("Sensor rounding must not reject a valid rigid pose");
        }

        for (const auto timestamp : {std::int64_t{-1},
                                    std::numeric_limits<std::int64_t>::min()}) {
            lumen::WorldProjectStore::save(world, store.snapshot());
            const auto before = readText(world / "manifest.json");
            writeManifest(manifest, depth);
            replaceTimestamp(manifest, 0, timestamp);
            if (std::system(command.c_str()) == 0
                || readText(errors).find("timestamp must be non-negative") == std::string::npos
                || readText(world / "manifest.json") != before
                || !lumen::WorldProjectStore::load(world).voxels.empty()) {
                throw std::runtime_error("Negative capture time must reject without changing the world");
            }
        }
        // Zero is valid, and the largest nonnegative timestamp keeps the span
        // subtraction representable even when the first timestamp is zero.
        writeManifest(manifest, depth);
        replaceTimestamp(manifest, 29, std::numeric_limits<std::int64_t>::max());
        if (std::system(command.c_str()) != 0
            || readText(result).find("\"decision\":\"commit\"") == std::string::npos) {
            throw std::runtime_error("Nonnegative boundary timestamps must remain valid");
        }

        const auto emptyDepth = temporary.path / "empty.float32";
        {
            std::ofstream output(emptyDepth, std::ios::binary);
            const std::array<float, 4> invalidSamples{
                0.0F, -1.0F, 100.0F, std::numeric_limits<float>::quiet_NaN()};
            for (int pixel = 0; pixel < 64; ++pixel) {
                const float sample = invalidSamples[static_cast<std::size_t>(pixel) % 4U];
                output.write(reinterpret_cast<const char*>(&sample), sizeof(sample));
            }
        }
        for (const int usefulFrames : {0, 1, 29}) {
            lumen::WorldProjectStore::save(world, store.snapshot());
            const auto before = readText(world / "manifest.json");
            writeManifest(manifest, depth, false, nullptr, emptyDepth, usefulFrames);
            const bool succeeded = std::system(command.c_str()) == 0;
            if (succeeded != (usefulFrames > 0)) {
                throw std::runtime_error("Empty depth must reject; insufficient useful depth must remain pending");
            }
            const auto pending = readText(result);
            const std::string expectedDecision = usefulFrames == 0
                ? "reject" : "pending";
            if (pending.find("\"decision\":\"" + expectedDecision + "\"") == std::string::npos
                || pending.find("\"qualified_frames\":" + std::to_string(usefulFrames) + ',')
                    == std::string::npos
                || pending.find("insufficient_frames") == std::string::npos
                || readText(world / "manifest.json") != before
                || !lumen::WorldProjectStore::load(world).voxels.empty()) {
                throw std::runtime_error("Empty depth must not qualify as reconstruction evidence");
            }
            if (usefulFrames == 0
                && (pending.find("\"voxel_count\":0,") == std::string::npos
                    || pending.find("\"preview_points\":[]") == std::string::npos)) {
                throw std::runtime_error("Empty fusion must return an empty count and preview");
            }
        }
        writeManifest(manifest, depth, false, nullptr, emptyDepth, 30, 31);
        if (std::system(command.c_str()) != 0
            || readText(result).find("\"decision\":\"commit\"") == std::string::npos
            || readText(result).find("\"qualified_frames\":30,") == std::string::npos) {
            throw std::runtime_error(
                "Extra empty depth must not invalidate sufficient evidence with stable poses");
        }
        // Many empty blocks after a valid prefix must not keep votes or
        // evidence from a previous use of the same worker's accumulator.
        const auto committed = readText(world / "chunks" / "voxels.lvx");
        const auto firstResponse = readText(result);
        lumen::WorldProjectStore::save(world, store.snapshot());
        writeManifest(manifest, depth, false, nullptr, emptyDepth, 30, 1027);
        if (std::system(command.c_str()) != 0 || readText(result) != firstResponse
            || readText(world / "chunks" / "voxels.lvx") != committed) {
            throw std::runtime_error("Reused blocks must preserve evidence and exact voxel output");
        }

        // Every slot first sees a different size and calibration. A cached
        // ray or range scale from those empty frames must not affect the next block.
        lumen::WorldProjectStore::save(world, store.snapshot());
        {
            std::ofstream frames(manifest, std::ios::trunc);
            for (int frame = 0; frame < 286; ++frame) {
                const bool warmup = frame < 256;
                // Match the original capture's three-second span across its 30 useful samples.
                const auto tick = frame == 285 ? 286 : frame;
                frames << "FRAME " << static_cast<std::int64_t>(tick) * 100'000'000LL
                       << (warmup ? " 1 1 4 16 16 4 16 5 12 1.5 7.5 " : " 1 1 8 8 32 8 8 8 8 3.5 3.5 ")
                       << "1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 "
                       << std::quoted((warmup ? emptyDepth : depth).string()) << '\n';
            }
        }
        if (std::system(command.c_str()) != 0 || readText(result) != firstResponse
            || readText(world / "chunks" / "voxels.lvx") != committed) {
            throw std::runtime_error("A calibration change must invalidate worker sampling caches");
        }

        // A late error must wake blocked producers and discard the partial merge.
        lumen::WorldProjectStore::save(world, store.snapshot());
        const auto missing = temporary.path / "missing.float32";
        writeManifest(manifest, depth, false, nullptr, missing, 519, 1027);
        requireInputFailure("depth frame is unavailable");
        // The first frame of the last block has an invalid pose. The earlier
        // missing file must win even if the later worker finishes first.
        writeManifest(manifest, depth, false, nullptr, missing, 519, 520);
        std::ofstream(manifest, std::ios::app)
            << "FRAME 52000000000 1 1 8 8 32 8 8 8 8 3.5 3.5 "
            << "0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 " << std::quoted(depth.string()) << '\n';
        requireInputFailure("depth frame is unavailable");
        std::cout << "Native reconstruction CLI smoke test passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
