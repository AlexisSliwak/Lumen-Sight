#pragma once

#include "lumen/protocol.hpp"

#include <array>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <map>
#include <optional>
#include <span>
#include <string>
#include <unordered_map>
#include <vector>

namespace lumen {

enum class PatchDecision { Pending, Commit, Reject };

struct PatchPolicy {
    double minimumConfidence{0.95};
    std::uint32_t minimumQualifiedFrames{30};
    std::int64_t minimumEvidenceSpanNs{3'000'000'000LL};
    std::uint32_t minimumViewpoints{2};
};

struct PatchAssessment {
    PatchDecision decision{PatchDecision::Pending};
    std::vector<std::string> reasons;
};

[[nodiscard]] PatchAssessment assessPatch(
    const WorldPatchPacket& patch, const PatchPolicy& policy = {});
// A depth pass carries the same evidence as a generic patch, but all its
// replacements are already available in sorted grid order.
[[nodiscard]] PatchAssessment assessVoxelPatch(
    const WorldPatchPacket& evidence, const VoxelGrid& cells,
    const SpatialWorld& current, const PatchPolicy& policy = {});
[[nodiscard]] bool reconstructionEditAllowed(
    const WorldEdit& edit,
    const SpatialWorld& current,
    std::string& reason);

struct DetectedObject {
    std::string id;
    Aabb bounds;
    SemanticClass semantic{SemanticClass::Unknown};
    double confidence{};
    bool persistent{};
    bool userLocked{};
};

[[nodiscard]] bool suppressAsClutter(const DetectedObject& object);

struct SyntheticFrame {
    std::uint32_t width{};
    std::uint32_t height{};
    std::vector<std::uint8_t> rgb;
    // Euclidean range along each +Z-forward calibrated ray, in meters.
    std::vector<float> depthM;
};

class SyntheticRenderer {
public:
    [[nodiscard]] static SyntheticFrame render(
        const ISpatialQuery& world,
        const Pose& camera,
        const CameraIntrinsics& intrinsics,
        std::uint32_t sampleWidth = 160,
        std::uint32_t sampleHeight = 90);
};

// Sampling is in calibrated image coordinates. The CLI converts only these
// ranges, while synthetic callers can still supply a dense depth image.
struct DepthSampleGrid {
    std::uint32_t stepX{};
    std::uint32_t stepY{};
    std::uint32_t columns{};
    std::uint32_t rows{};
    [[nodiscard]] std::size_t size() const { return static_cast<std::size_t>(columns) * rows; }
};
[[nodiscard]] DepthSampleGrid depthSampleGrid(std::uint32_t width, std::uint32_t height);

class SparseTsdfFusion {
public:
    explicit SparseTsdfFusion(
        double truncationDistanceM = 0.10,
        PrecisionLevel precision = PrecisionLevel::Base);

    // Returns the number of sampled, in-range depth rays integrated. Empty or
    // invalid depth frames contribute no reconstruction evidence.
    std::size_t integrate(
        const SyntheticFrame& frame,
        const Pose& camera,
        const CameraIntrinsics& intrinsics,
        std::uint64_t observedRevision);
    // Row-major ranges at depthSampleGrid(intrinsics.width, intrinsics.height).
    // Calibration and the original image dimensions are unchanged.
    std::size_t integrateSamples(
        std::span<const float> ranges,
        const Pose& camera,
        const CameraIntrinsics& intrinsics,
        std::uint64_t observedRevision);
    void clear();
    // Deterministically merge another fusion accumulator with identical
    // precision and truncation parameters into this one.
    void mergeFrom(const SparseTsdfFusion& other);
    [[nodiscard]] VoxelGrid voxels() const;
    [[nodiscard]] std::vector<WorldEdit> edits() const;

private:
    enum class Layout { Dense, Sampled };
    std::size_t integrateRanges(
        std::span<const float> ranges, Layout layout, const Pose& camera,
        const CameraIntrinsics& intrinsics, std::uint64_t observedRevision);

    struct Accumulator {
        double tsdfSum{};
        std::uint64_t lastObservedRevision{};
        std::uint32_t samples{};
        bool surfaceObserved{};
    };

    // A ray stays in one chunk for many samples, and a surface fills only a
    // thin part of it. Allocate a chunk's cells in 4x4x4 bricks on first use.
    static constexpr std::int32_t kBrickSize = 4;
    static constexpr std::int32_t kBricksPerChunk =
        static_cast<std::int32_t>(kVoxelsPerChunk) / kBrickSize;
    struct Chunk {
        using Brick = std::array<Accumulator, kBrickSize * kBrickSize * kBrickSize>;
        // One-based positions in bricks, in local voxel order. Zero is empty.
        std::array<std::uint16_t, kBricksPerChunk * kBricksPerChunk * kBricksPerChunk> slots{};
        std::vector<Brick> bricks;

        [[nodiscard]] Accumulator& at(std::int32_t x, std::int32_t y, std::int32_t z);
    };

    struct ChunkKeyHash {
        [[nodiscard]] std::size_t operator()(const ChunkKey& key) const noexcept {
            auto mix = [](std::uint64_t h) noexcept {
                h ^= h >> 33;
                h *= 0xff51afd7ed558ccdULL;
                h ^= h >> 33;
                h *= 0xc4ceb9fe1a85ec53ULL;
                return h ^ (h >> 33);
            };
            std::uint64_t h = mix(static_cast<std::uint64_t>(key.x));
            h = mix(h ^ (static_cast<std::uint64_t>(key.y) * 0x9e3779b97f4a7c15ULL));
            h = mix(h ^ (static_cast<std::uint64_t>(key.z) * 0xbf58476d1ce4e5b9ULL));
            h ^= static_cast<std::uint64_t>(key.precision);
            return static_cast<std::size_t>(h);
        }
    };

    struct RayCacheKey {
        std::uint32_t width{};
        std::uint32_t height{};
        double focalX{};
        double focalY{};
        double principalX{};
        double principalY{};
        bool operator==(const RayCacheKey&) const = default;
    };

    double truncationDistanceM_{};
    PrecisionLevel precision_{PrecisionLevel::Base};
    // Samples accumulate in O(1) hash buckets; voxels() sorts chunks into deterministic key order.
    std::unordered_map<ChunkKey, Chunk, ChunkKeyHash> chunks_;
    RayCacheKey rayCacheKey_{};
    std::vector<Vec3> rayCache_;
};

class ReconstructionCoordinator {
public:
    ReconstructionCoordinator(IWorldStore& store, PatchPolicy policy = {});

    [[nodiscard]] PatchAssessment submit(const WorldPatchPacket& patch);
    [[nodiscard]] const std::map<std::string, WorldPatchPacket>& pending() const {
        return pending_;
    }
    [[nodiscard]] std::optional<WorldSnapshot> undoAutomaticPatch();

private:
    IWorldStore& store_;
    PatchPolicy policy_;
    std::map<std::string, WorldPatchPacket> pending_;
    // The editor can undo, redo or branch independently of this coordinator.
    // Check snapshot identity because different branches reuse revision numbers.
    std::map<std::uint64_t, std::weak_ptr<const SpatialWorld>> automaticWorlds_;
};

class SimulatedReconstructionWorker final : public IReconstructionWorker {
public:
    explicit SimulatedReconstructionWorker(std::uint64_t baseRevision = 0);

    void submit(FramePacket frame) override;
    [[nodiscard]] std::optional<WorldPatchPacket> pollPatch() override;
    [[nodiscard]] std::optional<PreviewChunk> pollPreview() override;

private:
    std::uint64_t baseRevision_{};
    std::uint64_t nextPreviewRevision_{1};
    std::size_t submittedFrames_{};
    std::int64_t firstTimestampNs_{};
    std::deque<WorldPatchPacket> patches_;
    std::deque<PreviewChunk> previews_;
};

} // namespace lumen
