#pragma once

#include "lumen/model.hpp"
#include "lumen/world.hpp"

#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>
#include <vector>

namespace lumen {

struct CameraIntrinsics {
    std::uint32_t width{};
    std::uint32_t height{};
    double focalX{};
    double focalY{};
    double principalX{};
    double principalY{};
    double nearM{0.05};
    double farM{30.0};

    [[nodiscard]] double horizontalFovDegrees() const;
    [[nodiscard]] double verticalFovDegrees() const;
};

struct Pose {
    Vec3 position;
    Vec3 rotationEulerDegrees;
};

struct FramePacket {
    std::string sessionId;
    std::string captureId;
    std::string cameraId;
    std::int64_t monotonicTimestampNs{};
    std::filesystem::path rgbPath;
    std::optional<std::filesystem::path> depthPath;
    CameraIntrinsics intrinsics;
    std::optional<Pose> worldPoseHint;
    Vec3 linearAcceleration;
    Vec3 angularVelocity;
    double poseConfidence{};
    bool metricDepth{};
};

struct PersonObservationPacket {
    std::string cameraId;
    std::string trackHint;
    std::int64_t monotonicTimestampNs{};
    Vec3 headPositionCamera;
    Vec3 headPositionWorld;
    Vec3 gazeWorld;
    Posture posture{Posture::Standing};
    double faceConfidence{};
    double poseConfidence{};
};

struct WorldPatchPacket {
    std::string transactionId;
    std::uint64_t baseRevision{};
    Aabb affectedBounds;
    double confidence{};
    std::uint32_t qualifiedFrames{};
    std::int64_t evidenceSpanNs{};
    std::uint32_t distinctViewpoints{};
    bool metricDepth{};
    bool poseStable{};
    std::vector<WorldEdit> edits;
};

struct PreviewVertex {
    float x{};
    float y{};
    float z{};
    std::uint32_t rgba{};
};

struct PreviewChunk {
    std::uint64_t worldRevision{};
    std::uint64_t previewRevision{};
    ChunkKey chunk;
    std::uint8_t lod{};
    std::vector<PreviewVertex> vertices;
    std::vector<std::uint32_t> indices;
};

struct VisibilityResultPacket {
    std::int64_t monotonicTimestampNs{};
    std::string zoneId;
    std::vector<std::string> observerIds;
    double probability{};
    bool visible{};
};

struct LightCommandPacket {
    std::string idempotencyKey;
    std::int64_t monotonicTimestampNs{};
    std::string zoneId;
    bool on{};
    std::string reason;
};

struct InferenceResult {
    std::vector<PersonObservationPacket> people;
    std::optional<WorldPatchPacket> worldPatch;
    std::vector<std::string> diagnostics;
};

class IFrameSource {
public:
    virtual ~IFrameSource() = default;
    [[nodiscard]] virtual std::optional<FramePacket> nextFrame() = 0;
};

class IInferenceBackend {
public:
    virtual ~IInferenceBackend() = default;
    [[nodiscard]] virtual InferenceResult infer(const FramePacket& frame) = 0;
};

class IReconstructionWorker {
public:
    virtual ~IReconstructionWorker() = default;
    virtual void submit(FramePacket frame) = 0;
    [[nodiscard]] virtual std::optional<WorldPatchPacket> pollPatch() = 0;
    [[nodiscard]] virtual std::optional<PreviewChunk> pollPreview() = 0;
};

class IOutputAdapter {
public:
    virtual ~IOutputAdapter() = default;
    [[nodiscard]] virtual bool send(const LightCommandPacket& command) = 0;
};

[[nodiscard]] std::string serializeJson(const FramePacket& frame);
[[nodiscard]] std::string serializeJson(const WorldPatchPacket& patch);
[[nodiscard]] std::string serializeJson(const LightCommandPacket& command);

} // namespace lumen
