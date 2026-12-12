#include "lumen/reconstruction.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <charconv>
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
#include <utility>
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
            const std::string revision = value();
            const char* end = revision.data() + revision.size();
            const auto parsed = std::from_chars(
                revision.data(), end, result.worldRevision);
            if (parsed.ec != std::errc{} || parsed.ptr != end) {
                throw std::invalid_argument(
                    "--world-revision must be an unsigned decimal integer");
            }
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
        if (frame.timestampNs < 0) {
            throw std::runtime_error("Capture timestamp must be non-negative");
        }
        if (!frame.metricDepth
            || frame.depthWidth == 0U || frame.depthHeight == 0U
            || frame.depthStrideBytes < minimumStride
            || frame.depthStrideBytes > 64U * 1024U
            || !std::isfinite(frame.focalX) || frame.focalX <= 0.0
            || !std::isfinite(frame.focalY) || frame.focalY <= 0.0
            || !std::isfinite(frame.principalX)
            || !std::isfinite(frame.principalY)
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
    const MappingFrame& source,
    const lumen::CameraIntrinsics& calibration) {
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
        const double y =
            (calibration.principalY - static_cast<double>(row) - 0.5)
            / calibration.focalY;
        for (std::uint32_t column = 0; column < source.depthWidth; ++column) {
            float axialDepth{};
            std::memcpy(&axialDepth, sourceRow + column * sizeof(float), sizeof(float));
            const double x =
                (static_cast<double>(column) + 0.5 - calibration.principalX)
                / calibration.focalX;
            // Capture depth is camera-plane Z distance. Fusion expects ray
            // range; mirroring X compensates cameraPose's +Z-forward Y turn.
            frame.depthM[static_cast<std::size_t>(row) * source.depthWidth
                + source.depthWidth - 1U - column] = static_cast<float>(
                    static_cast<double>(axialDepth) * std::sqrt(1.0 + x * x + y * y));
        }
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
    // Phone transforms are rigid camera poses. Euler extraction must not turn
    // a missing basis, scale, reflection or projective matrix into valid pose
    // evidence. Allow the rounding present in float sensor matrices.
    constexpr double tolerance = 1e-4;
    const lumen::Vec3 x{matrix[0], matrix[1], matrix[2]};
    const lumen::Vec3 y{matrix[4], matrix[5], matrix[6]};
    const lumen::Vec3 z{matrix[8], matrix[9], matrix[10]};
    const double determinant = x.x * (y.y * z.z - y.z * z.y)
        - y.x * (x.y * z.z - x.z * z.y)
        + z.x * (x.y * y.z - x.z * y.y);
    if (std::abs(matrix[3]) > tolerance
        || std::abs(matrix[7]) > tolerance
        || std::abs(matrix[11]) > tolerance
        || std::abs(matrix[15] - 1.0) > tolerance
        || std::abs(lumen::lengthSquared(x) - 1.0) > tolerance
        || std::abs(lumen::lengthSquared(y) - 1.0) > tolerance
        || std::abs(lumen::lengthSquared(z) - 1.0) > tolerance
        || std::abs(lumen::dot(x, y)) > tolerance
        || std::abs(lumen::dot(x, z)) > tolerance
        || std::abs(lumen::dot(y, z)) > tolerance
        || std::abs(determinant - 1.0) > tolerance) {
        throw std::runtime_error("Capture pose must be a rigid transform");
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
    std::size_t poseQualifiedFrames{};
    std::uint32_t qualifiedFrames{};
    double confidenceSum{};
    std::int64_t firstTimestamp =
        std::numeric_limits<std::int64_t>::max();
    std::int64_t lastTimestamp =
        std::numeric_limits<std::int64_t>::min();
    for (const MappingFrame& source : frames) {
        if (!source.metricDepth || source.poseConfidence < 0.80) continue;
        const lumen::Pose pose = cameraPose(source.transform);
        ++poseQualifiedFrames;
        lumen::CameraIntrinsics calibration = intrinsics(source);
        const lumen::SyntheticFrame depth = readDepth(source, calibration);
        calibration.principalX =
            static_cast<double>(source.depthWidth) - calibration.principalX;
        const std::size_t integratedRays = fusion.integrate(
            depth, pose, calibration, options.worldRevision);
        if (integratedRays == 0U) continue;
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
    // This adapter accepts metric depth only. Viewpoint counting is required
    // by the generic policy for monocular evidence, not for these frames.
    patch.metricDepth = qualifiedFrames > 0U;
    patch.poseStable = poseQualifiedFrames == frames.size()
        && poseQualifiedFrames > 0U;
    const std::map<lumen::VoxelKey, lumen::VoxelCell> voxels =
        fusion.voxels();
    patch.edits.reserve(voxels.size());
    for (const auto& [key, cell] : voxels) {
        patch.edits.emplace_back(lumen::SetVoxelEdit{key, cell});
    }
    if (!patch.edits.empty()) {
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
            std::move(patch.edits),
        });
        resultingRevision = options.worldRevision + 1U;
        lumen::WorldProjectStore::save(
            options.world,
            {
                resultingRevision,
                applied.world,
            });
    }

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
        if (previewCount >= 512U) break;
        if (cell.occupancy < 0.5F) continue;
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
