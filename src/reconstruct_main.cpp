#include "lumen/reconstruction.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <limits>
#include <memory>
#include <map>
#include <set>
#include <stdexcept>
#include <string>
#include <vector>

namespace {

struct Options {
    std::filesystem::path world;
    std::filesystem::path frames;
    std::string captureId;
    std::uint64_t worldRevision{};
};

struct MappingFrame {
    std::int64_t timestampNs{};
    double poseConfidence{};
    bool metricDepth{};
    std::uint32_t depthWidth{};
    std::uint32_t depthHeight{};
    std::uint32_t depthStrideBytes{};
    std::uint32_t rgbWidth{};
    std::uint32_t rgbHeight{};
    double focalX{};
    double focalY{};
    double principalX{};
    double principalY{};
    std::array<double, 16> transform{};
    std::filesystem::path depthPath;
};

[[nodiscard]] Options parseOptions(int argc, char** argv) {
    Options result;
    for (int index = 1; index < argc; ++index) {
        const std::string argument = argv[index];
        const auto value = [&]() -> std::string {
            if (index + 1 >= argc) {
                throw std::invalid_argument(
                    "Missing value for " + argument);
            }
            return argv[++index];
        };
        if (argument == "--world") result.world = value();
        else if (argument == "--frames") result.frames = value();
        else if (argument == "--capture") result.captureId = value();
        else if (argument == "--world-revision") {
            result.worldRevision = std::stoull(value());
        } else {
            throw std::invalid_argument(
                "Unknown reconstruction argument: " + argument);
        }
    }
    if (result.world.empty() || result.frames.empty()
        || result.captureId.empty()) {
        throw std::invalid_argument(
            "--world, --frames, and --capture are required");
    }
    if (result.captureId.size() > 128U
        || !std::all_of(
            result.captureId.begin(), result.captureId.end(),
            [](const unsigned char character) {
                return std::isalnum(character)
                    || character == '-' || character == '_'
                    || character == '.';
            })) {
        throw std::invalid_argument("Capture ID is invalid");
    }
    return result;
}

[[nodiscard]] std::vector<MappingFrame> loadFrames(
    const std::filesystem::path& path) {
    std::ifstream input(path);
    if (!input) {
        throw std::runtime_error("Unable to open capture frame manifest");
    }
    std::vector<MappingFrame> result;
    std::string marker;
    while (input >> marker) {
        if (marker != "FRAME") {
            throw std::runtime_error(
                "Capture frame manifest contains an unknown record");
        }
        MappingFrame frame;
        int metricDepth{};
        std::string depthPath;
        if (!(input >> frame.timestampNs
                  >> frame.poseConfidence
                  >> metricDepth
                  >> frame.depthWidth
                  >> frame.depthHeight
                  >> frame.depthStrideBytes
                  >> frame.rgbWidth
                  >> frame.rgbHeight
                  >> frame.focalX
                  >> frame.focalY
                  >> frame.principalX
                  >> frame.principalY)) {
            throw std::runtime_error(
                "Capture frame manifest record is truncated");
        }
        for (double& value : frame.transform) {
            if (!(input >> value)) {
                throw std::runtime_error(
                    "Capture pose transform is truncated");
            }
        }
        if (!(input >> std::quoted(depthPath))) {
            throw std::runtime_error(
                "Capture depth path is missing");
        }
        frame.metricDepth = metricDepth != 0;
        frame.depthPath = depthPath;
        const std::uint64_t minimumStride =
            static_cast<std::uint64_t>(frame.depthWidth) * sizeof(float);
        if (!frame.metricDepth
            || frame.depthWidth == 0U || frame.depthHeight == 0U
            || frame.depthStrideBytes < minimumStride
            || frame.depthStrideBytes > 64U * 1024U
            || !std::isfinite(frame.poseConfidence)
            || frame.poseConfidence < 0.0
            || frame.poseConfidence > 1.0) {
            throw std::runtime_error(
                "Capture depth or pose metadata is invalid");
        }
        result.push_back(std::move(frame));
        if (result.size() > 20'000U) {
            throw std::runtime_error(
                "Capture frame manifest exceeds the bounded frame count");
        }
    }
    return result;
}

[[nodiscard]] lumen::SyntheticFrame readDepth(
    const MappingFrame& source) {
    const std::uint64_t byteCount =
        static_cast<std::uint64_t>(source.depthStrideBytes)
        * source.depthHeight;
    if (byteCount > 512ULL * 1024ULL * 1024ULL) {
        throw std::runtime_error("Capture depth frame exceeds the size limit");
    }
    std::ifstream input(source.depthPath, std::ios::binary);
    if (!input) throw std::runtime_error("Capture depth frame is unavailable");
    std::vector<std::uint8_t> bytes(static_cast<std::size_t>(byteCount));
    input.read(
        reinterpret_cast<char*>(bytes.data()),
        static_cast<std::streamsize>(bytes.size()));
    if (input.gcount() != static_cast<std::streamsize>(bytes.size())
        || input.peek() != std::ifstream::traits_type::eof()) {
        throw std::runtime_error(
            "Capture depth frame size does not match metadata");
    }
    lumen::SyntheticFrame frame;
    frame.width = source.depthWidth;
    frame.height = source.depthHeight;
    frame.depthM.resize(
        static_cast<std::size_t>(source.depthWidth)
        * source.depthHeight);
    for (std::uint32_t row = 0; row < source.depthHeight; ++row) {
        const std::uint8_t* sourceRow =
            bytes.data()
            + static_cast<std::size_t>(row)
                * source.depthStrideBytes;
        std::memcpy(
            frame.depthM.data()
                + static_cast<std::size_t>(row)
                    * source.depthWidth,
            sourceRow,
            static_cast<std::size_t>(source.depthWidth)
                * sizeof(float));
    }
    return frame;
}

[[nodiscard]] lumen::Pose cameraPose(
    const std::array<double, 16>& matrix) {
    for (const double value : matrix) {
        if (!std::isfinite(value)) {
            throw std::runtime_error(
                "Capture pose contains a non-finite value");
        }
    }
    // ARKit supplies a column-major camera transform. SparseTsdfFusion uses
    // X/Y/Z Euler rotations with +Z forward, so compose the ARKit rotation
    // with a 180-degree Y turn before extracting Rz * Ry * Rx angles.
    const auto element = [&](const std::size_t row, const std::size_t column) {
        return matrix[column * 4U + row];
    };
    std::array<std::array<double, 3>, 3> rotation{};
    for (std::size_t row = 0; row < 3U; ++row) {
        rotation[row][0] = -element(row, 0);
        rotation[row][1] = element(row, 1);
        rotation[row][2] = -element(row, 2);
    }
    const double yaw = std::asin(std::clamp(
        -rotation[2][0], -1.0, 1.0));
    const double cosineYaw = std::cos(yaw);
    double pitch{};
    double roll{};
    if (std::abs(cosineYaw) > 1e-7) {
        pitch = std::atan2(rotation[2][1], rotation[2][2]);
        roll = std::atan2(rotation[1][0], rotation[0][0]);
    } else {
        pitch = std::atan2(-rotation[1][2], rotation[1][1]);
    }
    constexpr double degrees = 180.0 / 3.14159265358979323846;
    return {
        {matrix[12], matrix[13], matrix[14]},
        {pitch * degrees, yaw * degrees, roll * degrees},
    };
}

[[nodiscard]] lumen::CameraIntrinsics intrinsics(
    const MappingFrame& frame) {
    const double scaleX =
        frame.rgbWidth > 0U
            ? static_cast<double>(frame.depthWidth) / frame.rgbWidth
            : 1.0;
    const double scaleY =
        frame.rgbHeight > 0U
            ? static_cast<double>(frame.depthHeight) / frame.rgbHeight
            : 1.0;
    return {
        frame.depthWidth,
        frame.depthHeight,
        frame.focalX * scaleX,
        frame.focalY * scaleY,
        frame.principalX * scaleX,
        frame.principalY * scaleY,
        0.05,
        30.0,
    };
}

[[nodiscard]] std::size_t distinctViewpoints(
    const std::vector<lumen::Vec3>& positions) {
    std::vector<lumen::Vec3> selected;
    for (const lumen::Vec3& position : positions) {
        if (std::none_of(
                selected.begin(), selected.end(),
                [&](const lumen::Vec3& prior) {
                    return lumen::distance(position, prior) < 0.25;
                })) {
            selected.push_back(position);
        }
    }
    return selected.size();
}

void atomicSave(
    const std::filesystem::path& worldPath,
    const lumen::WorldSnapshot& snapshot,
    const std::string& captureId) {
    const std::filesystem::path staging =
        worldPath.parent_path()
        / ("." + worldPath.filename().string()
           + ".reconstruct-" + captureId);
    const std::filesystem::path backup =
        worldPath.parent_path()
        / ("." + worldPath.filename().string()
           + ".backup-" + captureId);
    std::filesystem::remove_all(staging);
    std::filesystem::remove_all(backup);
    std::filesystem::copy(
        worldPath, staging,
        std::filesystem::copy_options::recursive);
    lumen::WorldProjectStore::save(staging, snapshot);
    try {
        std::filesystem::rename(worldPath, backup);
        try {
            std::filesystem::rename(staging, worldPath);
        } catch (...) {
            std::filesystem::rename(backup, worldPath);
            throw;
        }
        std::filesystem::remove_all(backup);
    } catch (...) {
        std::filesystem::remove_all(staging);
        throw;
    }
}

[[nodiscard]] const char* decisionName(
    const lumen::PatchDecision decision) {
    switch (decision) {
    case lumen::PatchDecision::Commit: return "commit";
    case lumen::PatchDecision::Pending: return "pending";
    case lumen::PatchDecision::Reject: return "reject";
    }
    return "reject";
}

int reconstruct(const Options& options) {
    const std::vector<MappingFrame> frames =
        loadFrames(options.frames);
    lumen::SparseTsdfFusion fusion;
    std::vector<lumen::Vec3> positions;
    std::uint32_t qualifiedFrames{};
    double confidenceSum{};
    std::int64_t firstTimestamp =
        std::numeric_limits<std::int64_t>::max();
    std::int64_t lastTimestamp =
        std::numeric_limits<std::int64_t>::min();
    for (const MappingFrame& source : frames) {
        if (!source.metricDepth || source.poseConfidence < 0.80) continue;
        const lumen::Pose pose = cameraPose(source.transform);
        fusion.integrate(
            readDepth(source), pose, intrinsics(source),
            options.worldRevision);
        positions.push_back(pose.position);
        ++qualifiedFrames;
        confidenceSum += source.poseConfidence;
        firstTimestamp = std::min(firstTimestamp, source.timestampNs);
        lastTimestamp = std::max(lastTimestamp, source.timestampNs);
    }

    lumen::WorldPatchPacket patch;
    patch.transactionId =
        "capture-reconstruction-" + options.captureId;
    patch.baseRevision = options.worldRevision;
    patch.confidence =
        qualifiedFrames == 0U
            ? 0.0 : confidenceSum / qualifiedFrames;
    patch.qualifiedFrames = qualifiedFrames;
    patch.evidenceSpanNs =
        qualifiedFrames > 1U
            ? std::max<std::int64_t>(
                0, lastTimestamp - firstTimestamp)
            : 0;
    patch.distinctViewpoints = static_cast<std::uint32_t>(
        distinctViewpoints(positions));
    patch.metricDepth = qualifiedFrames > 0U;
    patch.poseStable = qualifiedFrames == frames.size()
        && qualifiedFrames > 0U;
    patch.edits = fusion.edits();
    if (!patch.edits.empty()) {
        const auto voxels = fusion.voxels();
        bool first = true;
        for (const auto& [key, cell] : voxels) {
            static_cast<void>(cell);
            const lumen::Aabb bounds = lumen::voxelBounds(key);
            if (first) {
                patch.affectedBounds = bounds;
                first = false;
            } else {
                patch.affectedBounds.min.x = std::min(
                    patch.affectedBounds.min.x, bounds.min.x);
                patch.affectedBounds.min.y = std::min(
                    patch.affectedBounds.min.y, bounds.min.y);
                patch.affectedBounds.min.z = std::min(
                    patch.affectedBounds.min.z, bounds.min.z);
                patch.affectedBounds.max.x = std::max(
                    patch.affectedBounds.max.x, bounds.max.x);
                patch.affectedBounds.max.y = std::max(
                    patch.affectedBounds.max.y, bounds.max.y);
                patch.affectedBounds.max.z = std::max(
                    patch.affectedBounds.max.z, bounds.max.z);
            }
        }
    }

    lumen::PatchAssessment assessment = lumen::assessPatch(patch);
    lumen::SpatialWorld world =
        lumen::WorldProjectStore::load(options.world);
    if (assessment.decision == lumen::PatchDecision::Commit) {
        for (const lumen::WorldEdit& edit : patch.edits) {
            std::string reason;
            if (!lumen::reconstructionEditAllowed(
                    edit, world, reason)) {
                assessment = {
                    lumen::PatchDecision::Reject,
                    {"protected_world_edit", std::move(reason)},
                };
                break;
            }
        }
    }
    std::uint64_t resultingRevision = options.worldRevision;
    if (assessment.decision == lumen::PatchDecision::Commit) {
        lumen::InMemoryWorldStore store(std::move(world));
        const lumen::WorldSnapshot applied = store.apply({
            patch.transactionId,
            "reconstruction",
            lastTimestamp,
            patch.edits,
        });
        resultingRevision = options.worldRevision + 1U;
        atomicSave(
            options.world,
            {
                resultingRevision,
                applied.world,
            },
            options.captureId);
    }

    const std::map<lumen::VoxelKey, lumen::VoxelCell> voxels =
        fusion.voxels();
    std::cout << "{\"decision\":\""
              << decisionName(assessment.decision)
              << "\",\"world_revision\":" << resultingRevision
              << ",\"qualified_frames\":" << qualifiedFrames
              << ",\"voxel_count\":" << voxels.size()
              << ",\"preview_revision\":1"
              << ",\"reasons\":[";
    bool first = true;
    for (const std::string& reason : assessment.reasons) {
        if (!first) std::cout << ',';
        first = false;
        std::cout << std::quoted(reason);
    }
    std::cout << "],\"preview_points\":[";
    first = true;
    std::size_t previewCount{};
    for (const auto& [key, cell] : voxels) {
        if (cell.occupancy < 0.5F || previewCount >= 512U) continue;
        const lumen::Aabb bounds = lumen::voxelBounds(key);
        const lumen::Vec3 center{
            (bounds.min.x + bounds.max.x) * 0.5,
            (bounds.min.y + bounds.max.y) * 0.5,
            (bounds.min.z + bounds.max.z) * 0.5,
        };
        if (!first) std::cout << ',';
        first = false;
        std::cout << '[' << center.x << ',' << center.y
                  << ',' << center.z << ']';
        ++previewCount;
    }
    std::cout << "]}\n";
    return assessment.decision == lumen::PatchDecision::Reject ? 2 : 0;
}

} // namespace

int main(int argc, char** argv) {
    try {
        return reconstruct(parseOptions(argc, argv));
    } catch (const std::exception& error) {
        std::cerr << "LumenSight reconstruction failed: "
                  << error.what() << '\n';
        return 1;
    }
}
