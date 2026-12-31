#include "lumen/reconstruction.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <cctype>
#include <charconv>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <exception>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <limits>
#include <memory>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>
#include <vector>

namespace {

struct Options {
    std::filesystem::path world;
    std::filesystem::path frames;
    std::string captureId;
    std::uint64_t worldRevision{};
};

constexpr std::uint32_t maxDepthStride = 64U * 1024U;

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
    if (!input || std::filesystem::is_directory(path)) {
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
            || frame.depthStrideBytes > maxDepthStride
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
    if (input.bad() || !input.eof()) {
        throw std::runtime_error("Unable to read capture frame manifest");
    }
    return result;
}

struct RangeScaleCache {
    std::uint32_t width{};
    std::uint32_t height{};
    double focalX{};
    double focalY{};
    double principalX{};
    double principalY{};
    std::vector<double> scales;

    [[nodiscard]] const std::vector<double>& get(
        std::uint32_t w, std::uint32_t h,
        const lumen::CameraIntrinsics& calibration,
        const lumen::DepthSampleGrid& grid) {
        if (scales.size() == grid.size()
            && width == w && height == h
            && focalX == calibration.focalX && focalY == calibration.focalY
            && principalX == calibration.principalX && principalY == calibration.principalY) {
            return scales;
        }
        width = w;
        height = h;
        focalX = calibration.focalX;
        focalY = calibration.focalY;
        principalX = calibration.principalX;
        principalY = calibration.principalY;
        scales.resize(grid.size());
        const double invFx = 1.0 / calibration.focalX;
        const double invFy = 1.0 / calibration.focalY;
        for (std::uint32_t row = 0; row < grid.rows; ++row) {
            const auto nextRow = row * grid.stepY;
            const double y = (calibration.principalY - static_cast<double>(nextRow) - 0.5) * invFy;
            const double y2 = 1.0 + y * y;
            const std::size_t base = static_cast<std::size_t>(row) * grid.columns;
            for (std::uint32_t sample = 0; sample < grid.columns; ++sample) {
                const auto column = w - 1U - sample * grid.stepX;
                const double x = (static_cast<double>(column) + 0.5 - calibration.principalX) * invFx;
                scales[base + sample] = std::sqrt(y2 + x * x);
            }
        }
        return scales;
    }
};

[[nodiscard]] std::vector<float> readDepthSamples(
    const MappingFrame& source,
    const lumen::CameraIntrinsics& calibration,
    RangeScaleCache& scaleCache) {
    const std::uint64_t byteCount =
        static_cast<std::uint64_t>(source.depthStrideBytes) * source.depthHeight;
    if (byteCount > 512ULL * 1024ULL * 1024ULL) {
        throw std::runtime_error("Capture depth frame exceeds the size limit");
    }
    std::ifstream input(source.depthPath, std::ios::binary);
    if (!input) throw std::runtime_error("Capture depth frame is unavailable");

    // Read and validate every row, including padding and unsampled rows.
    // Only convert the original calibrated rays that fusion will consume.
    const auto grid = lumen::depthSampleGrid(source.depthWidth, source.depthHeight);
    const auto& scales = scaleCache.get(source.depthWidth, source.depthHeight, calibration, grid);
    std::vector<float> samples;
    samples.reserve(grid.size());
    std::array<std::uint8_t, maxDepthStride> block;
    const auto rowsPerBlock = maxDepthStride / source.depthStrideBytes;
    std::uint32_t nextRow{};
    std::uint32_t gridRow{};
    for (std::uint32_t start = 0; start < source.depthHeight;) {
        const auto rows = std::min(rowsPerBlock, source.depthHeight - start);
        const auto length = static_cast<std::streamsize>(rows * source.depthStrideBytes);
        if (!input.read(reinterpret_cast<char*>(block.data()), length)) {
            throw std::runtime_error("Capture depth frame size does not match metadata");
        }
        while (nextRow < start + rows) {
            const auto* row = block.data() + (nextRow - start) * source.depthStrideBytes;
            const std::size_t scaleBase = static_cast<std::size_t>(gridRow) * grid.columns;
            // X is mirrored for the camera's +Z-forward convention. Sample
            // from the final pixel so an odd width never shifts the lattice.
            for (std::uint32_t sample = 0; sample < grid.columns; ++sample) {
                const auto column = source.depthWidth - 1U - sample * grid.stepX;
                float axialDepth{};
                std::memcpy(&axialDepth, row + column * sizeof(float), sizeof(float));
                samples.push_back(static_cast<float>(
                    static_cast<double>(axialDepth) * scales[scaleBase + sample]));
            }
            nextRow += grid.stepY;
            ++gridRow;
        }
        start += rows;
    }
    if (input.peek() != std::ifstream::traits_type::eof() || input.bad()) {
        throw std::runtime_error("Capture depth frame size does not match metadata");
    }
    return samples;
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

struct FusedCapture {
    lumen::WorldPatchPacket evidence;
    lumen::VoxelGrid voxels;
};

FusedCapture integrateCapture(const Options& options) {
    const std::vector<MappingFrame> frames =
        loadFrames(options.frames);
    std::size_t poseQualifiedFrames{};
    std::uint32_t qualifiedFrames{};
    double confidenceSum{};
    std::int64_t firstTimestamp =
        std::numeric_limits<std::int64_t>::max();
    std::int64_t lastTimestamp =
        std::numeric_limits<std::int64_t>::min();

    // Fixed block size guarantees identical merge order and bit-exact TSDF
    // sums regardless of the host CPU core count.
    constexpr std::size_t kFramesPerBlock = 8U;
    const unsigned int hwThreads = std::thread::hardware_concurrency();
    const std::size_t blockCount = (frames.size() + kFramesPerBlock - 1U) / kFramesPerBlock;
    const std::size_t workerCount =
        (frames.size() >= kFramesPerBlock * 2U && hwThreads > 1U)
            ? std::min<std::size_t>(blockCount, hwThreads)
            : 1U;

    lumen::SparseTsdfFusion fusion;
    if (workerCount <= 1U) {
        RangeScaleCache scaleCache;
        for (const MappingFrame& source : frames) {
            if (!source.metricDepth || source.poseConfidence < 0.80) continue;
            const lumen::Pose pose = cameraPose(source.transform);
            ++poseQualifiedFrames;
            lumen::CameraIntrinsics calibration = intrinsics(source);
            const auto depth = readDepthSamples(source, calibration, scaleCache);
            calibration.principalX =
                static_cast<double>(source.depthWidth) - calibration.principalX;
            const std::size_t integratedRays = fusion.integrateSamples(
                depth, pose, calibration, options.worldRevision);
            if (integratedRays == 0U) continue;
            ++qualifiedFrames;
            confidenceSum += source.poseConfidence;
            firstTimestamp = std::min(firstTimestamp, source.timestampNs);
            lastTimestamp = std::max(lastTimestamp, source.timestampNs);
        }
    } else {
        struct BlockOutput {
            lumen::SparseTsdfFusion fusion;
            std::size_t poseQualified{};
            std::uint32_t qualified{};
            double confidenceSum{};
            std::int64_t firstTimestamp{std::numeric_limits<std::int64_t>::max()};
            std::int64_t lastTimestamp{std::numeric_limits<std::int64_t>::min()};
            std::exception_ptr failure;
        };
        std::vector<BlockOutput> blocks(blockCount);
        std::atomic<std::size_t> nextBlock{0U};
        std::vector<std::thread> workers;
        workers.reserve(workerCount);
        for (std::size_t w = 0; w < workerCount; ++w) {
            workers.emplace_back([&]() {
                RangeScaleCache scaleCache;
                for (;;) {
                    const std::size_t b = nextBlock.fetch_add(1U, std::memory_order_relaxed);
                    if (b >= blockCount) break;
                    auto& out = blocks[b];
                    const std::size_t begin = b * kFramesPerBlock;
                    const std::size_t end = std::min(frames.size(), begin + kFramesPerBlock);
                    try {
                        for (std::size_t idx = begin; idx < end; ++idx) {
                            const MappingFrame& source = frames[idx];
                            if (!source.metricDepth || source.poseConfidence < 0.80) continue;
                            const lumen::Pose pose = cameraPose(source.transform);
                            ++out.poseQualified;
                            lumen::CameraIntrinsics calibration = intrinsics(source);
                            const auto depth = readDepthSamples(source, calibration, scaleCache);
                            calibration.principalX =
                                static_cast<double>(source.depthWidth) - calibration.principalX;
                            const std::size_t integratedRays = out.fusion.integrateSamples(
                                depth, pose, calibration, options.worldRevision);
                            if (integratedRays == 0U) continue;
                            ++out.qualified;
                            out.confidenceSum += source.poseConfidence;
                            out.firstTimestamp = std::min(out.firstTimestamp, source.timestampNs);
                            out.lastTimestamp = std::max(out.lastTimestamp, source.timestampNs);
                        }
                    } catch (...) {
                        out.failure = std::current_exception();
                    }
                }
            });
        }
        for (auto& worker : workers) worker.join();
        for (const auto& block : blocks) {
            if (block.failure) std::rethrow_exception(block.failure);
        }
        for (const auto& block : blocks) {
            fusion.mergeFrom(block.fusion);
            poseQualifiedFrames += block.poseQualified;
            qualifiedFrames += block.qualified;
            confidenceSum += block.confidenceSum;
            if (block.qualified > 0U) {
                firstTimestamp = std::min(firstTimestamp, block.firstTimestamp);
                lastTimestamp = std::max(lastTimestamp, block.lastTimestamp);
            }
        }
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
    return {std::move(patch), fusion.voxels()};
}

int reconstruct(const Options& options) {
    // Drop depth frames and the accumulator before loading the private
    // candidate. Never publish a partial merge or change protected geometry.
    const auto [patch, voxels] = integrateCapture(options);
    auto world = std::make_shared<lumen::SpatialWorld>(
        lumen::WorldProjectStore::load(options.world));
    const auto assessment = lumen::assessVoxelPatch(patch, voxels, *world);
    std::uint64_t resultingRevision = options.worldRevision;
    if (assessment.decision == lumen::PatchDecision::Commit) {
        world->voxels.merge(voxels);
        ++resultingRevision;
        // The project writer validates every voxel, the scale and managed
        // configuration before taking the publication lock.
        lumen::WorldProjectStore::save(options.world, {resultingRevision, world});
    }

    std::cout << "{\"decision\":\""
              << decisionName(assessment.decision)
              << "\",\"world_revision\":" << resultingRevision
              << ",\"qualified_frames\":" << patch.qualifiedFrames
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
