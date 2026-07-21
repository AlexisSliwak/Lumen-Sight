#pragma once

#include "lumen/protocol.hpp"

#include <cstdint>
#include <deque>
#include <map>
#include <optional>
#include <string>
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

class SparseTsdfFusion {
public:
    explicit SparseTsdfFusion(
        double truncationDistanceM = 0.10,
        PrecisionLevel precision = PrecisionLevel::Base);

    void integrate(
        const SyntheticFrame& frame,
        const Pose& camera,
        const CameraIntrinsics& intrinsics,
        std::uint64_t observedRevision);
    void clear();
    [[nodiscard]] std::map<VoxelKey, VoxelCell> voxels() const;
    [[nodiscard]] std::vector<WorldEdit> edits() const;

private:
    struct Accumulator {
        double tsdfSum{};
        std::uint32_t samples{};
        std::uint64_t lastObservedRevision{};
        bool surfaceObserved{};
    };

    double truncationDistanceM_{};
    PrecisionLevel precision_{PrecisionLevel::Base};
    std::map<VoxelKey, Accumulator> accumulators_;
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
    std::vector<std::uint64_t> automaticRevisions_;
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
