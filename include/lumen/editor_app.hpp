#pragma once

#include "lumen/editor.hpp"
#include "lumen/editor_voxel.hpp"
#include "lumen/engine.hpp"

#include <array>
#include <cstdint>
#include <filesystem>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <vector>

namespace lumen {

struct EditorPoint {
    float x{};
    float y{};
};

struct EditorRect {
    float x{};
    float y{};
    float width{};
    float height{};

    [[nodiscard]] bool contains(EditorPoint point) const;
};

struct EditorRgba {
    std::uint8_t r{};
    std::uint8_t g{};
    std::uint8_t b{};
    std::uint8_t a{255};

    auto operator<=>(const EditorRgba&) const = default;
};

struct EditorSceneVertex {
    // Scene vertices are relative to cameraOrigin. Keeping the values near zero
    // protects viewport precision in both the portable and GPU renderers.
    float x{};
    float y{};
    float z{};
    EditorRgba color;
};

struct EditorSceneLine {
    std::array<EditorSceneVertex, 2> vertices;
};

struct EditorSceneTriangle {
    std::array<EditorSceneVertex, 3> vertices;
};

enum class EditorCameraHealth {
    Unknown,
    Discovering,
    Connecting,
    Online,
    Degraded,
    Offline,
    AuthenticationError,
};

struct EditorLiveTrack {
    std::string id;
    Vec3 position;
    Vec3 gaze{0.0, 0.0, 1.0};
    Posture posture{Posture::Standing};
    double confidence{};
    std::vector<std::string> sourceCameraIds;
};

// Anonymous, local-only evidence. The shell expires it independently of
// WebSocket activity and never writes it into a project or session.
struct EditorZoneSight {
    std::string zoneId;
    std::string state;
    std::string policy;
    std::string blockerId;
    bool calibrated{};
    std::optional<Vec3> origin;
    std::optional<Vec3> target;
    std::optional<Vec3> reflection;
    [[nodiscard]] bool operator==(const EditorZoneSight&) const = default;
};

struct EditorSightFrame {
    std::string homeId;
    std::uint64_t worldRevision{};
    std::vector<EditorZoneSight> zones;
    [[nodiscard]] bool operator==(const EditorSightFrame&) const = default;
};

struct EditorLiveCameraState {
    std::string id;
    std::string displayName;
    EditorCameraHealth health{EditorCameraHealth::Unknown};
    bool calibrated{};
    std::optional<double> reprojectionErrorPixels;
    std::optional<bool> cloudInferenceEnabled;
    std::optional<bool> cloudInferenceActive;
    std::optional<std::int64_t> healthObservedAtUnixMs;
    std::optional<bool> eyeCalibrated;
    std::string lastFrameAt;
    std::string calibrationStatus;
    std::string calibrationError;
};

struct EditorLiveSectionState {
    std::string id;
    std::string displayName;
    SectionKind kind{SectionKind::Indoor};
    std::optional<SectionCoverage> coverage;
    std::size_t occupancyCount{};
    std::optional<std::size_t> uncertainCount;
    std::optional<bool> coverageUncertain;
    std::optional<bool> inferredOccupancyEnabled;
    // Older controllers may have only the aggregate confidence.
    std::optional<bool> uncertain;
};

struct EditorLiveZoneState {
    std::string id;
    LightState transition{LightState::Off};
    bool active{};
    std::vector<ActivationReason> reasons;
};

struct EditorLiveLightState {
    std::string id;
    std::string displayName;
    bool desiredOn{};
    ReportedLightState reported{ReportedLightState::Unknown};
    bool connected{};
    AutomationMode overrideMode{AutomationMode::Auto};
    ActivationReason lastReason{ActivationReason::None};
    // Transport supplied display value. The editor never reads wall-clock time.
    std::string observedAt;
    std::string entityId{};
};

struct EditorPropertyLight {
    std::string homeId;
    std::uint64_t configRevision{};
    std::string id;
    std::string entityId;
    std::string displayName;

    bool operator==(const EditorPropertyLight&) const = default;
};

// Runtime state is intentionally separate from SpatialWorld. Instances are
// replaced as whole immutable values on the editor event thread, so transient
// tracks, device telemetry, and occupancy never dirty an authored project.
enum class EditorRuntimeSource { ControlPlane, LocalEdge };

struct EditorLiveRuntimeSnapshot {
    std::string homeId;
    std::uint64_t worldRevision{};
    std::uint64_t configRevision{};
    std::uint64_t eventSequence{};
    std::string lifecycle{"draft"};
    std::string appliedLifecycle;
    std::string lifecycleStatus;
    std::string lifecycleError;
    std::optional<std::uint64_t> appliedConfigRevision;
    std::optional<std::int64_t> leaseExpiresAtUnixMs;
    bool cloudReachable{};
    bool edgeReachable{};
    std::vector<EditorLiveTrack> tracks;
    std::vector<EditorLiveCameraState> cameras;
    std::vector<EditorLiveSectionState> sections;
    std::vector<EditorLiveZoneState> zones;
    std::vector<EditorLiveLightState> lights;
    EditorRuntimeSource source{EditorRuntimeSource::ControlPlane};
};

struct EditorRuntimeEvent {
    std::string homeId;
    std::uint64_t sequence{};
    // Protocol-v2 events are immutable replacement views. A sequence gap is
    // rejected and requires a complete snapshot before more events are used.
    std::shared_ptr<const EditorLiveRuntimeSnapshot> state;
};

enum class EditorRuntimeIngestResult {
    Applied,
    IgnoredStale,
    WrongHome,
    NeedsResync,
};

struct EditorManagedTarget {
    std::string homeId;
    std::string endpoint;
};

// Validates non-secret launch routing. Userinfo, query parameters, fragments,
// and unsupported schemes are rejected so credentials cannot leak via argv.
[[nodiscard]] EditorManagedTarget validateEditorManagedTarget(
    std::string homeId,
    std::string endpoint);

enum class EditorOverlayKind {
    Line,
    Rectangle,
    Circle,
    Text,
};

struct EditorOverlayCommand {
    EditorOverlayKind kind{EditorOverlayKind::Line};
    EditorPoint first;
    EditorPoint second;
    float radius{};
    float thickness{1.0F};
    EditorRgba color;
    std::string text;
    std::string anchorObject{};
    std::optional<std::size_t> pathKey{};
};

struct EditorSceneFrame {
    std::uint64_t version{};
    // Camera-space vertex data has its own lifetime. Projection and text
    // updates still advance version so the portable viewport redraws.
    std::uint64_t vertexBatchVersion{};
    std::uint64_t worldRevision{};
    std::int64_t playbackTimeNs{};
    int viewportWidth{};
    int viewportHeight{};
    EditorCamera camera;
    Vec3 cameraOrigin;
    std::vector<EditorSceneTriangle> triangles;
    std::vector<EditorSceneLine> lines;
    // When requested by a capable backend, solid voxel faces and all voxel
    // outlines are represented once here relative to voxelAnchor. Other
    // geometry remains relative to cameraOrigin.
    EditorVoxelBatch voxelInstances;
    Vec3 voxelAnchor{};
    std::uint64_t voxelBatchVersion{};
    std::size_t voxelLineCount{};
    std::size_t gridLineCount{};
    std::vector<EditorOverlayCommand> overlays;
    std::map<std::string, LightState> lightZoneStates;
    std::shared_ptr<const EditorLiveRuntimeSnapshot> liveRuntime;
    bool managedReadOnly{};
    bool runtimeResyncRequired{};
};

struct EditorMovementInput {
    double right{};
    double up{};
    double forward{};
    double speedMultiplier{1.0};
};

struct EditorPickResult {
    std::string objectId;
    Vec3 worldPoint;
    double distance{};
    std::optional<VoxelKey> voxel;
};

// Undo branches and project loads can reuse revision numbers. The immutable
// world identifies the static geometry. Entity poses are evaluated per ray.
class EditorPickCache {
public:
    [[nodiscard]] const SpatialQuery& query(const WorldSnapshot& current) {
        discardIfChanged(current);
        if (!geometry_) {
            geometry_.emplace(current);
            world_ = current.world;
        }
        return *geometry_;
    }

    void discardIfChanged(const WorldSnapshot& current) {
        if (geometry_ && world_ != current.world) {
            geometry_.reset();
            world_.reset();
        }
    }

private:
    std::optional<SpatialQuery> geometry_;
    std::shared_ptr<const SpatialWorld> world_;
};

// The adapter supplies monotonic milliseconds and owns the single background writer.
// Identity matters because an undo followed by a different edit can reuse a revision.
class DraftSchedule {
public:
    [[nodiscard]] bool due(const WorldSnapshot& snapshot, std::uint64_t nowMs);

private:
    std::weak_ptr<const SpatialWorld> observed_;
    std::weak_ptr<const SpatialWorld> submitted_;
    std::optional<std::uint64_t> firstChange_;
    std::uint64_t changedAt_{};
};

// Platform-neutral state and command boundary for the graphical editor. It is
// intentionally outside lumen_core: timing, windows, devices, and dialogs stay
// in the shell, while this class only consumes explicit elapsed time and input.
class EditorApplication {
public:
    EditorApplication();
    explicit EditorApplication(SpatialWorld initialWorld);
    ~EditorApplication();

    [[nodiscard]] EditorSession& session();
    [[nodiscard]] const EditorSession& session() const;
    [[nodiscard]] InMemoryWorldStore& store();
    [[nodiscard]] const InMemoryWorldStore& store() const;
    [[nodiscard]] WorldSnapshot snapshot() const;

    [[nodiscard]] const std::filesystem::path& projectPath() const;
    // Set only when openProject imported a legacy source into a separate v3
    // sibling. The source project is never modified.
    [[nodiscard]] const std::optional<std::filesystem::path>&
        legacyImportSource() const;
    [[nodiscard]] bool dirty() const;
    [[nodiscard]] bool isRecoveredDraft() const { return !savedWorld_; }
    [[nodiscard]] std::string layoutName() const;
    [[nodiscard]] std::string layoutStatus() const;
    [[nodiscard]] std::string windowTitle() const;
    [[nodiscard]] const std::string& lastError() const;

    void attachManagedHome(EditorManagedTarget target,
                           std::optional<std::uint64_t> worldRevision = std::nullopt);
    void detachManagedHome();
    [[nodiscard]] bool managed() const;
    [[nodiscard]] const std::optional<EditorManagedTarget>&
        managedTarget() const;
    [[nodiscard]] bool readOnly() const;
    [[nodiscard]] bool runtimeResyncRequired() const;
    // A retained snapshot can remain readable after its source goes away.
    [[nodiscard]] bool runtimeCurrent() const;
    [[nodiscard]] std::string nextLightFixtureId() const;
    [[nodiscard]] std::optional<std::vector<EditorPropertyLight>> propertyLightsFor(
        const std::string& fixtureId) const;
    void bindPropertyLight(const std::string& fixtureId, const EditorPropertyLight& choice);
    [[nodiscard]] std::shared_ptr<const EditorLiveRuntimeSnapshot>
        liveRuntime() const;
    // Transport adapters enqueue decoded protocol-v2 messages onto the editor
    // event thread before calling these methods. No network or credential API
    // crosses into the portable editor model.
    EditorRuntimeIngestResult ingestRuntimeSnapshot(
        std::shared_ptr<const EditorLiveRuntimeSnapshot> snapshot);
    EditorRuntimeIngestResult ingestRuntimeEvent(
        const EditorRuntimeEvent& event);
    void setRuntimeConnectivity(bool cloudReachable, bool edgeReachable);
    // Called by the adapter when evidence changes or the returned deadline is reached.
    [[nodiscard]] std::optional<std::int64_t> expireRuntimeObservations(std::int64_t nowUnixMs);
    // Only the local transport can establish writer reachability. Cloud edge
    // telemetry is not evidence that this editor can reach its bound writer.
    void setLocalWriterReachable(bool reachable);
    void setLocalSight(std::optional<EditorSightFrame> frame);
    [[nodiscard]] const EditorSightFrame* localSight() const;

    void newEmptyLayout();
    void newDefaultHome();
    [[nodiscard]] bool canAddSampleWalk() const;
    void addSampleWalk();
    [[nodiscard]] bool openProject(const std::filesystem::path& path);
    // Acquire on the editor thread and capture with the immutable snapshot.
    // Only WorldProjectStore may read or change the encoding, under its lock.
    [[nodiscard]] std::shared_ptr<WorldSaveBuffer> saveBuffer();
    [[nodiscard]] bool saveProject();
    // A managed Save As exports a local draft without changing the bound home.
    [[nodiscard]] bool saveProjectAs(const std::filesystem::path& path);
    // A recovery copy never changes the open project, clears dirty state or
    // acknowledges a managed publication. The caller chooses a private path.
    [[nodiscard]] bool saveDraft(const std::filesystem::path& path);
    // Recovery always starts a separate, unsaved local layout.
    [[nodiscard]] bool recoverDraft(const std::filesystem::path& path);
    // A receipt acknowledges exactly the snapshot sent to the writer.
    // The user may have continued editing while the upload was in flight.
    void acceptManagedSave(const std::filesystem::path& verifiedProject,
                           const WorldSnapshot& published, std::uint64_t worldRevision);
    void rejectManagedAccess();
    [[nodiscard]] bool managedAccessRejected() const { return managedAccessRejected_; }
    void requireManagedWorldReload();
    [[nodiscard]] bool managedWorldReloadRequired() const;
    // Reapply only edits whose authored record is unchanged on the writer.
    // A rejected merge leaves the old world, draft and history untouched.
    [[nodiscard]] bool reviewManagedWorld(
        const std::filesystem::path& verifiedProject,
        std::shared_ptr<const EditorLiveRuntimeSnapshot> writer,
        bool keepDraft);

    void undo();
    void redo();
    void hideSelection();
    void showAllHidden();

    void setMovementInput(EditorMovementInput input);
    void addLookDelta(double horizontalPixels, double verticalPixels);
    void clearInput();
    void fixedUpdate(double deltaSeconds);

    // Transient viewport state. Visibility for lighting and saved geometry
    // always comes from the unmodified world.
    void setCutawayEnabled(bool enabled);
    [[nodiscard]] bool cutawayEnabled() const;
    [[nodiscard]] std::set<std::string> cutawayObjects() const;

    void resizeViewport(int width, int height);
    [[nodiscard]] int viewportWidth() const;
    [[nodiscard]] int viewportHeight() const;
    [[nodiscard]] std::optional<EditorPickResult> pick(
        EditorPoint viewportPoint) const;
    [[nodiscard]] std::optional<Vec3> groundPoint(
        EditorPoint viewportPoint) const;
    void primaryAction(EditorPoint viewportPoint, bool additive = false);
    // A paused playhead can split one segment of the selected person's authored path.
    [[nodiscard]] std::optional<std::size_t> pathInsertionIndex() const;
    [[nodiscard]] std::optional<std::size_t> insertPathKeyframe();
    // Click and drag both route managed tools through schema transactions.
    [[nodiscard]] bool placeManagedTool(const Aabb& bounds);

    void setVoxelInstancing(bool enabled);
    [[nodiscard]] const EditorSceneFrame& renderFrame();
    void invalidateRenderFrame();

private:
    InMemoryWorldStore store_;
    EditorSession editor_;
    std::filesystem::path projectPath_;
    WorldProjectVersion projectVersion_;
    std::optional<std::filesystem::path> legacyImportSource_;
    std::shared_ptr<const SpatialWorld> savedWorld_;
    std::shared_ptr<WorldSaveBuffer> saveBuffer_;
    std::string lastError_;
    EditorMovementInput movement_;
    double pendingLookX_{};
    double pendingLookY_{};
    int viewportWidth_{1280};
    int viewportHeight_{720};
    std::uint64_t nextFrameVersion_{1};
    std::optional<EditorSceneFrame> cachedFrame_;
    std::shared_ptr<const SpatialWorld> renderedWorld_;
    // Map keys in the immutable world distinguish surfaces and entities
    // even when their textual IDs coincide.
    using Triangles = std::vector<std::array<std::uint16_t, 3>>;
    std::map<const std::string*, std::map<std::size_t, Triangles>> faceTriangles_;
    // An index costs more than one scan, and painting changes the grid between
    // picks. Compile it when a second pick meets the same voxels.
    mutable VoxelGrid pickedVoxels_;
    mutable std::optional<SpatialQuery> voxelIndex_;
    bool voxelInstancing_{};
    bool hasTranslucentVoxels_{};
    std::size_t gridAndVoxelLines_{};
    std::size_t voxelTriangles_{};
    bool renderFrameDirty_{true};
    bool cutawayEnabled_{};
    std::weak_ptr<const SpatialWorld> demoWorld_;
    std::optional<std::string> cachedSelection_;
    std::optional<std::size_t> cachedSelectedElement_;
    std::size_t cachedSelectedVertexCount_{};
    EditorSelectionMode cachedSelectionMode_{EditorSelectionMode::Object};
    struct LightingPreview;
    std::unique_ptr<LightingPreview> lighting_;
    std::optional<EditorManagedTarget> managedTarget_;
    std::shared_ptr<const EditorLiveRuntimeSnapshot> liveRuntime_;
    std::optional<std::uint64_t> cloudSequence_;
    std::optional<std::uint64_t> edgeSequence_;
    bool runtimeResyncRequired_{};
    bool runtimeTransportInterrupted_{};
    bool managedWorldReloadRequired_{};
    bool managedAccessRejected_{};
    std::optional<std::uint64_t> managedBaseRevision_;
    std::optional<EditorSightFrame> localSight_;
    bool localWriterReachable_{};

    [[nodiscard]] bool writeProject(const std::filesystem::path& path,
                                    WorldProjectVersion* version);
    [[nodiscard]] std::pair<Vec3, Vec3> viewportRay(
        EditorPoint viewportPoint) const;
    [[nodiscard]] std::optional<SpatialQuery::VoxelHit> pickVoxel(
        const VoxelGrid& voxels, const Vec3& origin, const Vec3& direction,
        double minimum, double maximum) const;
    void placePrimitive(const Vec3& point);
    void placeComponent(const Vec3& point);
    void appendPathPoint(const Vec3& point);
    void newLocalLayout(bool demo);
    void resetLighting();
    void refreshLighting(const WorldSnapshot& current);
    void appendMesh(EditorSceneFrame& frame,
                    const std::vector<Vec3>& vertices,
                    const std::vector<std::array<std::uint16_t, 2>>& edges,
                    const std::vector<std::vector<std::uint16_t>>& faces,
                    const std::string* staticKey, EditorRgba color, bool objectSelected,
                    bool fillDerivedFaces, const std::vector<std::uint16_t>& selectedVertices,
                    const SpatialEntity* material = nullptr);
    void rebuildRenderFrame(const WorldSnapshot& current, bool projectionOnly);
};

[[nodiscard]] std::uint32_t packEditorRgba(EditorRgba color);

// Ray endpoints lie on the camera's axial near/far planes. The supplied
// direction must be finite, nonzero and point forward through the viewport.
[[nodiscard]] std::pair<Vec3, Vec3> editorViewSegment(
    const EditorCamera& camera,
    const Vec3& direction);

} // namespace lumen
