#include "lumen/reconstruction.hpp"

#include <algorithm>
#include <array>
#include <bit>
#include <cmath>
#include <limits>
#include <stdexcept>
#include <type_traits>

namespace lumen {
namespace {

struct EulerRotation {
    double pitchCosine{};
    double pitchSine{};
    double yawCosine{};
    double yawSine{};
    double rollCosine{};
    double rollSine{};
};

[[nodiscard]] EulerRotation eulerRotation(const Vec3& degrees) {
    constexpr double radians = 3.14159265358979323846 / 180.0;
    const double pitch = degrees.x * radians;
    const double yaw = degrees.y * radians;
    const double roll = degrees.z * radians;
    return {
        std::cos(pitch),
        std::sin(pitch),
        std::cos(yaw),
        std::sin(yaw),
        std::cos(roll),
        std::sin(roll),
    };
}

[[nodiscard]] Vec3 rotateEuler(
    const Vec3& value,
    const EulerRotation& rotation) {
    Vec3 result = value;
    result = {
        result.x,
        result.y * rotation.pitchCosine
            - result.z * rotation.pitchSine,
        result.y * rotation.pitchSine
            + result.z * rotation.pitchCosine,
    };
    result = {
        result.x * rotation.yawCosine
            + result.z * rotation.yawSine,
        result.y,
        -result.x * rotation.yawSine
            + result.z * rotation.yawCosine,
    };
    result = {
        result.x * rotation.rollCosine
            - result.y * rotation.rollSine,
        result.x * rotation.rollSine
            + result.y * rotation.rollCosine,
        result.z,
    };
    return result;
}

[[nodiscard]] bool protectedVoxel(const VoxelCell& cell) {
    return cell.provenance != Provenance::Reconstructed || cell.locked;
}

PatchAssessment assessEvidence(
    const WorldPatchPacket& patch, const PatchPolicy& policy, bool empty) {
    PatchAssessment result;
    bool reject = false;
    if (patch.transactionId.empty()) {
        result.reasons.push_back("missing_transaction_id");
        reject = true;
    }
    if (empty) {
        result.reasons.push_back("empty_patch");
        reject = true;
    }
    if (!std::isfinite(patch.confidence)
        || patch.confidence < 0.0 || patch.confidence > 1.0) {
        result.reasons.push_back("invalid_confidence");
        reject = true;
    } else if (patch.confidence < policy.minimumConfidence) {
        result.reasons.push_back("confidence_below_threshold");
    }
    if (patch.qualifiedFrames < policy.minimumQualifiedFrames) {
        result.reasons.push_back("insufficient_frames");
    }
    if (patch.evidenceSpanNs < policy.minimumEvidenceSpanNs) {
        result.reasons.push_back("insufficient_evidence_span");
    }
    if (!patch.poseStable) result.reasons.push_back("unstable_pose");
    if (!patch.metricDepth && patch.distinctViewpoints < policy.minimumViewpoints) {
        result.reasons.push_back("needs_multiple_viewpoints_or_metric_depth");
    }
    if (patch.baseRevision == std::numeric_limits<std::uint64_t>::max()) {
        result.reasons.push_back("invalid_base_revision");
        reject = true;
    }
    if (std::any_of(
            patch.edits.begin(), patch.edits.end(),
            [](const WorldEdit& edit) {
                return !std::holds_alternative<SetVoxelEdit>(edit)
                    && !std::holds_alternative<SetSurfaceEdit>(edit);
            })) {
        result.reasons.push_back("protected_world_edit");
        reject = true;
    }

    if (reject) {
        result.decision = PatchDecision::Reject;
    } else if (result.reasons.empty()) {
        result.decision = PatchDecision::Commit;
    } else {
        result.decision = PatchDecision::Pending;
    }
    return result;
}

} // namespace

PatchAssessment assessPatch(const WorldPatchPacket& patch, const PatchPolicy& policy) {
    return assessEvidence(patch, policy, patch.edits.empty());
}

PatchAssessment assessVoxelPatch(
    const WorldPatchPacket& evidence, const VoxelGrid& cells,
    const SpatialWorld& current, const PatchPolicy& policy) {
    if (!evidence.edits.empty()) {
        throw std::invalid_argument("A fused depth pass cannot include additional edits");
    }
    auto result = assessEvidence(evidence, policy, cells.empty());
    if (result.decision != PatchDecision::Commit) return result;
    // Both grids are in key order, so one pass finds every replaced cell.
    auto existing = current.voxels.begin();
    const auto last = current.voxels.end();
    for (const auto& [key, cell] : cells) {
        while (existing != last && existing->first < key) ++existing;
        if (protectedVoxel(cell)
            || (existing != last && existing->first == key && protectedVoxel(existing->second))) {
            return {PatchDecision::Reject, {"protected_world_edit", "protected_voxel"}};
        }
    }
    return result;
}

bool reconstructionEditAllowed(
    const WorldEdit& edit,
    const SpatialWorld& current,
    std::string& reason) {
    return std::visit(
        [&](const auto& typed) {
            using Edit = std::decay_t<decltype(typed)>;
            if constexpr (std::is_same_v<Edit, SetVoxelEdit>) {
                const auto existing = current.voxels.find(typed.key);
                const bool found = existing != current.voxels.end();
                // An erase must name an existing cell.
                if ((found && protectedVoxel(existing->second))
                    || (typed.value ? protectedVoxel(*typed.value) : !found)) {
                    reason = "protected_voxel";
                    return false;
                }
                reason.clear();
                return true;
            } else if constexpr (
                std::is_same_v<Edit, SetSurfaceEdit>) {
                const auto existing = current.surfaces.find(typed.id);
                if (existing != current.surfaces.end()
                    && (existing->second.provenance
                            != Provenance::Reconstructed
                        || existing->second.semantic
                            != SemanticClass::Structure
                        || existing->second.locked
                        || existing->second.dynamic)) {
                    reason = "protected_surface";
                    return false;
                }
                if (typed.value) {
                    std::string surfaceReason;
                    if (typed.id != typed.value->id
                        || typed.value->provenance
                            != Provenance::Reconstructed
                        || typed.value->semantic
                            != SemanticClass::Structure
                        || typed.value->locked
                        || typed.value->dynamic
                        || !validateSurface(
                            *typed.value, surfaceReason)) {
                        reason = "protected_or_invalid_surface";
                        return false;
                    }
                    reason.clear();
                    return true;
                }
                if (existing == current.surfaces.end()
                    || existing->second.provenance
                        != Provenance::Reconstructed
                    || existing->second.semantic
                        != SemanticClass::Structure
                    || existing->second.locked
                    || existing->second.dynamic) {
                    reason = "protected_surface";
                    return false;
                }
                reason.clear();
                return true;
            } else {
                reason = "protected_world_edit";
                return false;
            }
        },
        edit);
}

bool suppressAsClutter(const DetectedObject& object) {
    if (object.userLocked || object.persistent
        || object.semantic == SemanticClass::Structure
        || object.semantic == SemanticClass::Door
        || object.semantic == SemanticClass::Window
        || object.semantic == SemanticClass::Fixture) {
        return false;
    }
    const Vec3 size = object.bounds.max - object.bounds.min;
    std::array<double, 3> dimensions{std::abs(size.x), std::abs(size.y), std::abs(size.z)};
    std::sort(dimensions.begin(), dimensions.end());
    const double volume = dimensions[0] * dimensions[1] * dimensions[2];
    return (dimensions[0] < 0.05 && dimensions[1] < 0.05) || volume < 0.003;
}

SyntheticFrame SyntheticRenderer::render(
    const ISpatialQuery& world,
    const Pose& camera,
    const CameraIntrinsics& intrinsics,
    std::uint32_t sampleWidth,
    std::uint32_t sampleHeight) {
    if (sampleWidth == 0 || sampleHeight == 0) {
        throw std::invalid_argument("Synthetic render dimensions must be positive");
    }
    SyntheticFrame frame;
    frame.width = sampleWidth;
    frame.height = sampleHeight;
    frame.rgb.resize(static_cast<std::size_t>(sampleWidth) * sampleHeight * 3U);
    frame.depthM.resize(static_cast<std::size_t>(sampleWidth) * sampleHeight,
                        std::numeric_limits<float>::infinity());

    const double aspect = static_cast<double>(sampleWidth) / sampleHeight;
    const double calibratedVerticalFov =
        intrinsics.verticalFovDegrees();
    const double verticalFov = calibratedVerticalFov > 0.0
        ? calibratedVerticalFov : 60.0;
    const double tangent = std::tan(verticalFov * 0.5 * 3.14159265358979323846 / 180.0);
    const double farM = intrinsics.farM > 0.0 ? intrinsics.farM : 30.0;
    const EulerRotation rotation =
        eulerRotation(camera.rotationEulerDegrees);
    const double horizontalScale = aspect * tangent;

    for (std::uint32_t y = 0; y < sampleHeight; ++y) {
        for (std::uint32_t x = 0; x < sampleWidth; ++x) {
            const double normalizedX =
                (2.0 * (static_cast<double>(x) + 0.5) / sampleWidth - 1.0)
                * horizontalScale;
            const double normalizedY =
                (1.0 - 2.0 * (static_cast<double>(y) + 0.5) / sampleHeight)
                * tangent;
            const Vec3 direction = normalized(rotateEuler(
                {normalizedX, normalizedY, 1.0}, rotation));
            const Vec3 end = camera.position + direction * farM;
            const std::optional<SpatialSample> hit = world.sample(camera.position, end);
            const std::size_t pixel =
                static_cast<std::size_t>(y) * sampleWidth + x;
            if (hit) {
                const double depth = distance(camera.position, hit->point);
                frame.depthM[pixel] = static_cast<float>(depth);
                const std::uint8_t shade = static_cast<std::uint8_t>(
                    std::clamp(230.0 - depth * 6.0, 35.0, 230.0));
                frame.rgb[pixel * 3U] = hit->material == Material::Mirror ? 90U : shade;
                frame.rgb[pixel * 3U + 1U] =
                    hit->material == Material::Mirror ? 170U : shade;
                frame.rgb[pixel * 3U + 2U] =
                    hit->material == Material::Mirror ? 220U : shade;
            } else {
                frame.rgb[pixel * 3U] = 14U;
                frame.rgb[pixel * 3U + 1U] = 20U;
                frame.rgb[pixel * 3U + 2U] = 30U;
            }
        }
    }
    return frame;
}

SparseTsdfFusion::SparseTsdfFusion(
    double truncationDistanceM,
    PrecisionLevel precision)
    : truncationDistanceM_(truncationDistanceM),
      precision_(precision) {
    if (!std::isfinite(truncationDistanceM_)
        || truncationDistanceM_ <= 0.0) {
        throw std::invalid_argument(
            "TSDF truncation distance must be positive");
    }
}

DepthSampleGrid depthSampleGrid(std::uint32_t width, std::uint32_t height) {
    const auto stepX = std::max(1U, width / 160U);
    const auto stepY = std::max(1U, height / 90U);
    return {stepX, stepY,
            width == 0U ? 0U : (width - 1U) / stepX + 1U,
            height == 0U ? 0U : (height - 1U) / stepY + 1U};
}

std::size_t SparseTsdfFusion::integrate(
    const SyntheticFrame& frame,
    const Pose& camera,
    const CameraIntrinsics& intrinsics,
    std::uint64_t observedRevision) {
    auto calibration = intrinsics;
    calibration.width = frame.width;
    calibration.height = frame.height;
    return integrateRanges(frame.depthM, Layout::Dense, camera, calibration, observedRevision);
}

std::size_t SparseTsdfFusion::integrateSamples(
    std::span<const float> ranges, const Pose& camera,
    const CameraIntrinsics& intrinsics, std::uint64_t observedRevision) {
    return integrateRanges(ranges, Layout::Sampled, camera, intrinsics, observedRevision);
}

std::size_t SparseTsdfFusion::integrateRanges(
    std::span<const float> ranges, Layout layout, const Pose& camera,
    const CameraIntrinsics& intrinsics, std::uint64_t observedRevision) {
    const auto grid = depthSampleGrid(intrinsics.width, intrinsics.height);
    const auto pixelCount = layout == Layout::Sampled ? grid.size()
        : static_cast<std::uint64_t>(intrinsics.width) * intrinsics.height;
    if (pixelCount == 0U || ranges.size() != pixelCount) {
        throw std::invalid_argument(
            "TSDF depth dimensions do not match the frame");
    }
    if (!finite(camera.position)
        || !finite(camera.rotationEulerDegrees)) {
        throw std::invalid_argument(
            "TSDF camera pose must be finite");
    }

    const bool calibrated =
        std::isfinite(intrinsics.focalX)
        && std::isfinite(intrinsics.focalY)
        && intrinsics.focalX > 0.0
        && intrinsics.focalY > 0.0;
    const double principalX =
        calibrated ? intrinsics.principalX
                   : static_cast<double>(intrinsics.width) * 0.5;
    const double principalY =
        calibrated ? intrinsics.principalY
                   : static_cast<double>(intrinsics.height) * 0.5;
    const double fallbackFocal =
        static_cast<double>(intrinsics.height)
        / (2.0 * std::tan(
            60.0 * 0.5 * 3.14159265358979323846 / 180.0));
    const double focalX =
        calibrated ? intrinsics.focalX : fallbackFocal;
    const double focalY =
        calibrated ? intrinsics.focalY : fallbackFocal;
    const double nearM =
        intrinsics.nearM > 0.0 ? intrinsics.nearM : 0.05;
    const double farM =
        intrinsics.farM > nearM ? intrinsics.farM : 30.0;
    const double stepM = voxelSize(precision_);
    const double invStepM = 1.0 / stepM;
    const double invTruncation = 1.0 / truncationDistanceM_;
    const EulerRotation rotation =
        eulerRotation(camera.rotationEulerDegrees);
    // Precompute the 3x3 orthogonal rotation matrix once per frame.
    const Vec3 rotCol0 = rotateEuler({1.0, 0.0, 0.0}, rotation);
    const Vec3 rotCol1 = rotateEuler({0.0, 1.0, 0.0}, rotation);
    const Vec3 rotCol2 = rotateEuler({0.0, 0.0, 1.0}, rotation);

    // Cache unit camera-space ray directions across frames sharing intrinsics
    // (rotation preserves length, eliminating per-pixel sqrt + division).
    const RayCacheKey cacheKey{
        intrinsics.width, intrinsics.height, focalX, focalY, principalX, principalY,
    };
    if (rayCache_.size() != grid.size() || !(rayCacheKey_ == cacheKey)) {
        rayCache_.resize(grid.size());
        const double invFocalX = 1.0 / focalX;
        const double invFocalY = 1.0 / focalY;
        for (std::uint32_t row = 0; row < grid.rows; ++row) {
            const double ry = (principalY - static_cast<double>(row * grid.stepY) - 0.5) * invFocalY;
            const std::size_t rowBase = static_cast<std::size_t>(row) * grid.columns;
            for (std::uint32_t col = 0; col < grid.columns; ++col) {
                const double rx = (static_cast<double>(col * grid.stepX) + 0.5 - principalX) * invFocalX;
                const double invLen = 1.0 / std::sqrt(rx * rx + ry * ry + 1.0);
                rayCache_[rowBase + col] = {rx * invLen, ry * invLen, invLen};
            }
        }
        rayCacheKey_ = cacheKey;
    }

    const std::size_t rowStride = layout == Layout::Sampled ? grid.columns
        : static_cast<std::size_t>(grid.stepY) * intrinsics.width;
    const std::size_t colStride = layout == Layout::Sampled ? 1U : grid.stepX;
    std::size_t integratedRays{};
    // 1-entry fast path + 4-way direct-mapped chunk cache + last brick cache
    // avoids repeated hash/slot lookups as consecutive steps along a ray stay
    // in the same chunk and 4x4x4 brick.
    struct ChunkSlot {
        ChunkKey key{};
        Chunk* chunk{};
    };
    std::array<ChunkSlot, 4> chunkCache{};
    ChunkKey lastChunkKey{};
    Chunk* lastChunk{};
    std::size_t lastBrickSlot{std::numeric_limits<std::size_t>::max()};
    Chunk::Brick* lastBrick{};
    const auto cellAt = [&](const ChunkKey& key, std::int32_t localX,
                            std::int32_t localY, std::int32_t localZ) -> Accumulator& {
        static_assert(kBrickSize == 4 && kBricksPerChunk == 8);
        const auto ux = static_cast<std::uint32_t>(localX);
        const auto uy = static_cast<std::uint32_t>(localY);
        const auto uz = static_cast<std::uint32_t>(localZ);
        const std::size_t slotIndex = ((ux >> 2) << 6) | ((uy >> 2) << 3) | (uz >> 2);
        const std::size_t cellIndex = ((ux & 3U) << 4) | ((uy & 3U) << 2) | (uz & 3U);
        if (lastChunk && lastChunkKey == key) {
            if (lastBrick && lastBrickSlot == slotIndex) {
                return (*lastBrick)[cellIndex];
            }
        } else {
            const std::size_t cacheIdx = static_cast<std::size_t>(
                (static_cast<std::uint64_t>(key.x)
                 ^ (static_cast<std::uint64_t>(key.y) << 1)
                 ^ (static_cast<std::uint64_t>(key.z) << 2)) & 3ULL);
            auto& slot = chunkCache[cacheIdx];
            if (!slot.chunk || slot.key != key) {
                auto& bucket = chunks_[key];
                slot.key = key;
                slot.chunk = &bucket;
            }
            lastChunkKey = key;
            lastChunk = slot.chunk;
            lastBrick = nullptr;
        }
        auto& brickId = lastChunk->slots[slotIndex];
        if (brickId == 0) {
            lastChunk->bricks.emplace_back();
            brickId = static_cast<std::uint16_t>(lastChunk->bricks.size());
        }
        lastBrickSlot = slotIndex;
        lastBrick = &lastChunk->bricks[brickId - 1U];
        return (*lastBrick)[cellIndex];
    };
    const double farthest = std::max({std::abs(camera.position.x),
        std::abs(camera.position.y), std::abs(camera.position.z)});
    const double stepMargin = stepM * 0.25;
    const double surfaceMargin = stepM * 0.75;
    constexpr auto shift = std::countr_zero(static_cast<std::uint64_t>(kVoxelsPerChunk));
    constexpr auto mask = kVoxelsPerChunk - 1;
    static_assert((kVoxelsPerChunk & mask) == 0);

    for (std::uint32_t row = 0; row < grid.rows; ++row) {
        const std::size_t rayRowBase = static_cast<std::size_t>(row) * grid.columns;
        const std::size_t rangeRowBase = static_cast<std::size_t>(row) * rowStride;
        for (std::uint32_t col = 0; col < grid.columns; ++col) {
            const float measured = ranges[rangeRowBase + static_cast<std::size_t>(col) * colStride];
            const double depth = static_cast<double>(measured);
            if (!std::isfinite(depth)
                || depth < nearM || depth > farM) {
                continue;
            }
            const Vec3& camRay = rayCache_[rayRowBase + col];
            const Vec3 direction{
                rotCol0.x * camRay.x + rotCol1.x * camRay.y + rotCol2.x * camRay.z,
                rotCol0.y * camRay.x + rotCol1.y * camRay.y + rotCol2.y * camRay.z,
                rotCol0.z * camRay.x + rotCol1.z * camRay.y + rotCol2.z * camRay.z,
            };
            const double first =
                std::max(nearM, depth - truncationDistanceM_);
            const double last =
                std::min(farM, depth + truncationDistanceM_);
            // Well inside the coordinate range every quotient converts exactly
            // as in addressFor, which also rejects points outside the range.
            const bool inRange = (farthest + last + stepM) * invStepM < 1e15;
            const double limit = last + stepMargin;
            if (inRange) {
                for (double distanceM = first; distanceM <= limit; distanceM += stepM) {
                    const double px = camera.position.x + direction.x * distanceM;
                    const double py = camera.position.y + direction.y * distanceM;
                    const double pz = camera.position.z + direction.z * distanceM;
                    const auto floorCell = [invStepM](double value) {
                        const double quotient = value * invStepM;
                        const auto truncated = static_cast<std::int64_t>(quotient);
                        return truncated - (static_cast<double>(truncated) > quotient ? 1 : 0);
                    };
                    const std::int64_t cellX = floorCell(px);
                    const std::int64_t cellY = floorCell(py);
                    const std::int64_t cellZ = floorCell(pz);
                    Accumulator& accumulator = cellAt(
                        {cellX >> shift, cellY >> shift, cellZ >> shift, precision_},
                        static_cast<std::int32_t>(cellX & mask),
                        static_cast<std::int32_t>(cellY & mask),
                        static_cast<std::int32_t>(cellZ & mask));
                    const double diff = depth - distanceM;
                    accumulator.tsdfSum += std::clamp(diff * invTruncation, -1.0, 1.0);
                    ++accumulator.samples;
                    if (observedRevision > accumulator.lastObservedRevision) {
                        accumulator.lastObservedRevision = observedRevision;
                    }
                    if (std::abs(diff) <= surfaceMargin) {
                        accumulator.surfaceObserved = true;
                    }
                }
            } else {
                for (double distanceM = first; distanceM <= limit; distanceM += stepM) {
                    const VoxelAddress address = addressFor(
                        camera.position + direction * distanceM, precision_);
                    Accumulator& accumulator = cellAt(
                        address.key.chunk, address.localX, address.localY, address.localZ);
                    const double diff = depth - distanceM;
                    accumulator.tsdfSum += std::clamp(diff * invTruncation, -1.0, 1.0);
                    ++accumulator.samples;
                    if (observedRevision > accumulator.lastObservedRevision) {
                        accumulator.lastObservedRevision = observedRevision;
                    }
                    if (std::abs(diff) <= surfaceMargin) {
                        accumulator.surfaceObserved = true;
                    }
                }
            }
            ++integratedRays;
        }
    }
    return integratedRays;
}

SparseTsdfFusion::Accumulator& SparseTsdfFusion::Chunk::at(
    std::int32_t x, std::int32_t y, std::int32_t z) {
    static_assert(kBrickSize == 4 && kBricksPerChunk == 8);
    const auto ux = static_cast<std::uint32_t>(x);
    const auto uy = static_cast<std::uint32_t>(y);
    const auto uz = static_cast<std::uint32_t>(z);
    const std::size_t slotIndex = ((ux >> 2) << 6) | ((uy >> 2) << 3) | (uz >> 2);
    auto& slot = slots[slotIndex];
    if (slot == 0) {
        bricks.emplace_back();
        slot = static_cast<std::uint16_t>(bricks.size());
    }
    const std::size_t cellIndex = ((ux & 3U) << 4) | ((uy & 3U) << 2) | (uz & 3U);
    return bricks[slot - 1U][cellIndex];
}

void SparseTsdfFusion::clear() {
    chunks_.clear();
}

void SparseTsdfFusion::mergeFrom(const SparseTsdfFusion& other) {
    if (precision_ != other.precision_ || truncationDistanceM_ != other.truncationDistanceM_) {
        throw std::invalid_argument("Cannot merge TSDF accumulators with differing parameters");
    }
    if (this == &other || other.chunks_.empty()) return;
    chunks_.reserve(chunks_.size() + other.chunks_.size());
    for (const auto& [chunkKey, srcChunk] : other.chunks_) {
        auto [it, inserted] = chunks_.try_emplace(chunkKey);
        if (inserted) {
            it->second = srcChunk;
            continue;
        }
        Chunk& dstChunk = it->second;
        for (std::size_t s = 0; s < srcChunk.slots.size(); ++s) {
            const auto srcSlot = srcChunk.slots[s];
            if (srcSlot == 0U) continue;
            const auto& srcBrick = srcChunk.bricks[srcSlot - 1U];
            auto& dstSlot = dstChunk.slots[s];
            if (dstSlot == 0U) {
                dstChunk.bricks.push_back(srcBrick);
                dstSlot = static_cast<std::uint16_t>(dstChunk.bricks.size());
                continue;
            }
            auto& dstBrick = dstChunk.bricks[dstSlot - 1U];
            for (std::size_t i = 0; i < dstBrick.size(); ++i) {
                const Accumulator& a = srcBrick[i];
                if (a.samples == 0U) continue;
                Accumulator& d = dstBrick[i];
                d.tsdfSum += a.tsdfSum;
                d.samples += a.samples;
                if (a.lastObservedRevision > d.lastObservedRevision) {
                    d.lastObservedRevision = a.lastObservedRevision;
                }
                d.surfaceObserved = d.surfaceObserved || a.surfaceObserved;
            }
        }
    }
}

VoxelGrid SparseTsdfFusion::voxels() const {
    constexpr std::size_t chunkSize = kVoxelsPerChunk;
    constexpr std::size_t brickSize = kBrickSize;
    constexpr std::size_t rowSize = kBricksPerChunk;
    using Entry = std::pair<const ChunkKey, Chunk>;
    std::vector<const Entry*> ordered;
    ordered.reserve(chunks_.size());
    for (const auto& entry : chunks_) ordered.push_back(&entry);
    std::sort(ordered.begin(), ordered.end(), [](const Entry* a, const Entry* b) {
        return a->first < b->first;
    });
    VoxelGrid::Builder result;
    // Chunks are sorted into key order, and rows along Z within a chunk follow
    // local index order, so no individual cell needs sorting.
    for (const Entry* entry : ordered) {
        const ChunkKey& chunkKey = entry->first;
        const Chunk& chunk = entry->second;
        for (std::size_t row = 0; row < chunkSize * chunkSize; ++row) {
            const std::size_t x = row / chunkSize;
            const std::size_t y = row % chunkSize;
            const std::size_t slotRow =
                (x / brickSize * rowSize + y / brickSize) * rowSize;
            const std::size_t cellRow =
                (x % brickSize * brickSize + y % brickSize) * brickSize;
            for (std::size_t z = 0; z < chunkSize; ++z) {
                const auto slot = chunk.slots[slotRow + z / brickSize];
                if (slot == 0) {
                    z += brickSize - 1U;
                    continue;
                }
                const Accumulator& accumulator =
                    chunk.bricks[slot - 1U][cellRow + z % brickSize];
                if (accumulator.samples == 0U) continue;
                VoxelCell cell;
                cell.tsdf = static_cast<float>(
                    accumulator.tsdfSum
                    / static_cast<double>(accumulator.samples));
                cell.occupancy =
                    accumulator.surfaceObserved ? 0.98F : 0.0F;
                cell.confidence = static_cast<float>(std::min(
                    1.0,
                    static_cast<double>(accumulator.samples) / 30.0));
                cell.semantic = accumulator.surfaceObserved
                    ? SemanticClass::Structure
                    : SemanticClass::Unknown;
                cell.lastObservedRevision =
                    accumulator.lastObservedRevision;
                cell.provenance = Provenance::Reconstructed;
                if (!result.append({chunkKey, static_cast<std::uint16_t>(
                        row * chunkSize + z)}, cell)) {
                    throw std::logic_error("Fused voxels must be extracted in key order");
                }
            }
        }
    }
    return result.finish();
}

std::vector<WorldEdit> SparseTsdfFusion::edits() const {
    const auto fused = voxels();
    std::vector<WorldEdit> result;
    result.reserve(fused.size());
    for (const auto& [key, cell] : fused) {
        result.emplace_back(SetVoxelEdit{key, cell});
    }
    return result;
}

ReconstructionCoordinator::ReconstructionCoordinator(
    IWorldStore& store, PatchPolicy policy)
    : store_(store), policy_(policy) {}

PatchAssessment ReconstructionCoordinator::submit(const WorldPatchPacket& patch) {
    const WorldSnapshot snapshot = store_.snapshot();
    if (patch.baseRevision != snapshot.revision) {
        return {PatchDecision::Reject, {"stale_base_revision"}};
    }
    for (const WorldEdit& edit : patch.edits) {
        std::string reason;
        if (!reconstructionEditAllowed(
                edit, *snapshot.world, reason)) {
            return {
                PatchDecision::Reject,
                {"protected_world_edit", std::move(reason)},
            };
        }
    }
    PatchAssessment assessment = assessPatch(patch, policy_);
    if (assessment.decision == PatchDecision::Commit) {
        const WorldSnapshot committed = store_.apply({
            patch.transactionId,
            "reconstruction",
            0,
            patch.edits,
        });
        automaticWorlds_[committed.revision] = committed.world;
        automaticWorlds_.erase(automaticWorlds_.upper_bound(committed.revision),
                               automaticWorlds_.end());
        pending_.erase(patch.transactionId);
    } else if (assessment.decision == PatchDecision::Pending) {
        pending_[patch.transactionId] = patch;
    }
    return assessment;
}

std::optional<WorldSnapshot> ReconstructionCoordinator::undoAutomaticPatch() {
    const WorldSnapshot current = store_.snapshot();
    const auto automatic = automaticWorlds_.find(current.revision);
    if (automatic == automaticWorlds_.end()
        || current.world != automatic->second.lock()
        || !store_.canUndo()) {
        return std::nullopt;
    }
    return store_.undo();
}

SimulatedReconstructionWorker::SimulatedReconstructionWorker(std::uint64_t baseRevision)
    : baseRevision_(baseRevision) {}

void SimulatedReconstructionWorker::submit(FramePacket frame) {
    ++submittedFrames_;
    if (submittedFrames_ == 1U) {
        firstTimestampNs_ = frame.monotonicTimestampNs;
    }

    PreviewChunk preview;
    preview.worldRevision = baseRevision_;
    preview.previewRevision = nextPreviewRevision_++;
    preview.chunk = addressFor({0.0, 0.0, 0.0}).key.chunk;
    preview.lod = 2;
    preview.vertices = {
        {-0.5F, 0.0F, 0.0F, 0x64d8ffffU},
        {0.5F, 0.0F, 0.0F, 0x64d8ffffU},
        {0.0F, 1.0F, 0.0F, 0x64d8ffffU},
    };
    preview.indices = {0, 1, 2};
    previews_.push_back(std::move(preview));

    if (submittedFrames_ == 30U) {
        VoxelCell cell;
        cell.tsdf = -0.1F;
        cell.occupancy = 0.98F;
        cell.confidence = 0.97F;
        cell.semantic = SemanticClass::Structure;
        cell.lastObservedRevision = baseRevision_;
        WorldPatchPacket patch;
        patch.transactionId = "simulated-patch-" + frame.captureId;
        patch.baseRevision = baseRevision_;
        patch.affectedBounds = {{0.0, 0.0, 0.0}, {0.05, 0.05, 0.05}};
        patch.confidence = 0.97;
        patch.qualifiedFrames = 30;
        patch.evidenceSpanNs =
            frame.monotonicTimestampNs - firstTimestampNs_;
        patch.distinctViewpoints = frame.metricDepth ? 1U : 2U;
        patch.metricDepth = frame.metricDepth;
        patch.poseStable = true;
        patch.edits.push_back(SetVoxelEdit{
            addressFor({0.0, 0.0, 0.0}).key, cell,
        });
        patches_.push_back(std::move(patch));
    }
}

std::optional<WorldPatchPacket> SimulatedReconstructionWorker::pollPatch() {
    if (patches_.empty()) return std::nullopt;
    WorldPatchPacket result = std::move(patches_.front());
    patches_.pop_front();
    return result;
}

std::optional<PreviewChunk> SimulatedReconstructionWorker::pollPreview() {
    if (previews_.empty()) return std::nullopt;
    PreviewChunk result = std::move(previews_.front());
    previews_.pop_front();
    return result;
}

} // namespace lumen
