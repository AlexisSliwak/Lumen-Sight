#pragma once

#include "lumen/world.hpp"

#include <functional>
#include <array>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <vector>

namespace lumen {

enum class EditorTool {
    Select,
    Add,
    Erase,
    Paint,
    Components,
    Zones,
    Knife,
    Path,
};

enum class DisplayMode { Voxels, Smooth };
enum class EditorSelectionMode { Object, Vertex, Edge, Face };
enum class ExplorerKind { Object, Boundary, Section, Portal, Camera, Fixture, Zone };
enum class EditorPrimitive { Box, Wall, Slab, Sphere, Cylinder, Cone };
enum class ComponentPreset {
    HingedDoor,
    SlidingDoor,
    Window,
    Mirror,
    Furniture,
    Camera,
    Person,
};

struct EditorMesh {
    std::vector<Vec3> vertices;
    std::vector<std::array<std::uint16_t, 2>> edges;
    std::vector<std::vector<std::uint16_t>> faces;
};

struct EditorEdgeSplit {
    std::size_t edgeIndex{};
    double amount{};
};

struct EditorDerivedSelection {
    std::vector<std::size_t> edges;
    std::vector<std::size_t> faces;
};

struct EditorPathPlotPoint {
    std::int64_t atNs{};
    Vec3 position;
    double speedMps{};
    double relativeDensity{};
};

struct EditorPathPlot {
    std::vector<EditorPathPlotPoint> keyframes;
    std::vector<EditorPathPlotPoint> densitySamples;
};

struct EditorCamera {
    // Set through EditorSession: finite pose/FOV, 0 < near < far, and finite
    // non-negative movement speed. FOV remains within [10, 170] degrees.
    // Start outside the authored home and frame its center. The previous
    // position sat on the right-wall boundary, so the first viewport was
    // dominated by a clipped wall instead of presenting the scene.
    Vec3 position{7.5, 5.0, -9.0};
    Vec3 rotationEulerDegrees{-17.0, -40.0, 0.0};
    double horizontalFovDegrees{70.0};
    double nearM{0.05};
    double farM{500.0};
    double moveSpeedMps{3.0};
};

struct EditorCameraBasis {
    Vec3 right;
    Vec3 up;
    Vec3 forward;
};

struct EditorVertexRef {
    std::string entityId;
    std::uint16_t vertexIndex{};

    auto operator<=>(const EditorVertexRef&) const = default;
};

struct EditorStatus {
    std::uint64_t worldRevision{};
    EditorTool tool{EditorTool::Select};
    DisplayMode displayMode{DisplayMode::Voxels};
    PrecisionLevel precision{PrecisionLevel::Base};
    double brushSizeM{0.25};
    bool simulationPlaying{};
    TimelinePlaybackState playbackState{TimelinePlaybackState::Paused};
    TimelineRate playbackRate{TimelineRate::Normal};
    std::int64_t playbackTimeNs{};
    std::int64_t playbackDurationNs{};
    std::optional<std::string> selection;
    std::optional<std::size_t> selectedElement;
    std::set<EditorVertexRef> selectedVertexRefs;
    std::vector<std::uint16_t> selectedVertices;
    std::vector<std::size_t> selectedEdges;
    std::vector<std::size_t> selectedFaces;
    bool snapSelectionStored{};
    std::array<bool, 3> snapAxes{true, true, true};
    EditorSelectionMode selectionMode{EditorSelectionMode::Object};
    EditorPrimitive primitive{EditorPrimitive::Box};
    ComponentPreset componentPreset{ComponentPreset::HingedDoor};
    std::string message;
};

class EditorSession {
public:
    explicit EditorSession(IWorldStore& store);

    [[nodiscard]] const EditorCamera& camera() const { return camera_; }
    [[nodiscard]] const EditorStatus& status() const { return status_; }
    [[nodiscard]] const std::map<std::string, std::string>& keyBindings() const {
        return keyBindings_;
    }

    void handleKey(const std::string& key, double deltaSeconds = 1.0 / 60.0);
    void moveCameraLocal(
        const Vec3& localDirection,
        double deltaSeconds,
        double speedMultiplier = 1.0);
    void rotateCameraView(
        double horizontalPixels,
        double verticalPixels,
        double degreesPerPixel = 0.25);
    void setCamera(EditorCamera camera);
    // Framing and returning to the previous view never enter the edit history.
    void frameSelection(double viewportAspectRatio);
    void framePath(double viewportAspectRatio);
    void frameLayout(double viewportAspectRatio, const std::string& collection = {});
    void focusExplorerItem(ExplorerKind kind, const std::string& id, double viewportAspectRatio);
    [[nodiscard]] bool hasPreviousView() const { return previousView_.has_value(); }
    void previousView();
    void setSelection(std::optional<std::string> id);
    [[nodiscard]] bool hasObjectSelection() const;
    void setSelectedElement(std::optional<std::size_t> index);
    void setSelectionMode(EditorSelectionMode mode);
    void selectEntityElement(
        const std::string& id,
        EditorSelectionMode mode,
        std::size_t elementIndex = 0,
        bool additive = false);
    void transformSelectedVertices(const Vec3& translation);
    void rotateSelectedVertices(
        const Vec3& axis,
        double radians,
        const Vec3& pivot);
    void scaleSelectedVertices(
        const Vec3& factors,
        const Vec3& pivot);
    void storeSnapSelection();
    void cancelStoredSnapSelection();
    void snapStoredSelection(
        const std::string& fromEntityId,
        std::size_t fromVertexIndex,
        const std::string& toEntityId,
        std::size_t toVertexIndex);
    void setSnapAxisEnabled(std::size_t axisIndex, bool enabled);
    void setPrimitive(EditorPrimitive primitive);
    void setComponentPreset(ComponentPreset preset);
    void addVoxel(const Vec3& point, SemanticClass semantic = SemanticClass::Structure);
    void eraseVoxel(const Vec3& point);
    void eraseVoxel(const VoxelKey& key);
    void paintVoxel(const VoxelKey& key, SemanticClass semantic);
    [[nodiscard]] std::string nextObjectName(const std::string& prefix);
    void placeComponent(SpatialEntity component);
    static constexpr int kMaxCopies = 32;
    [[nodiscard]] bool canDuplicateObject(const std::string& id) const;
    [[nodiscard]] bool canDuplicateSelection() const;
    [[nodiscard]] static bool validCopySpacing(int copies, const Vec3& step);
    void duplicateSelection(int copies, const Vec3& step);
    void updateEntityMesh(const std::string& id, const EditorMesh& mesh);
    void extrudeEntityFace(
        const std::string& id,
        std::size_t faceIndex,
        double distance);
    void splitEntityEdges(
        const std::string& id,
        const std::vector<EditorEdgeSplit>& splits);
    void deleteSelection();
    void setComponentParameter(const std::string& id, double parameter);
    void setCameraFov(double horizontalFovDegrees);
    void setObjectHidden(std::string id, bool hidden);
    void setCollectionHidden(std::string collection, bool hidden);
    void showOnlySelection();
    void showAllHidden();
    void setObjectCollection(const std::string& id, const std::string& collection);
    void setPersonPath(const std::string& id, PersonPath path);
    void clearPersonPath(const std::string& id);
    void appendPersonPathKeyframe(
        const std::string& id,
        std::int64_t atNs,
        const Vec3& worldPosition,
        const Vec3& gazeDirection);
    void setPersonPathLoop(const std::string& id, bool loop);
    // Managed-home records are authored as first-class world transactions.
    // Relationship-aware removals keep the remaining configuration valid,
    // while zone/fixture assignment updates both sides atomically.
    void setPropertyBoundary(std::optional<PropertyBoundary> boundary);
    void setSection(Section section);
    void removeSection(const std::string& id);
    void setPortal(Portal portal);
    void removePortal(const std::string& id);
    void setCameraDefinition(CameraDefinition camera);
    void removeCameraDefinition(const std::string& id);
    void setLightZone(Zone zone);
    void removeLightZone(const std::string& id);
    void setLightFixture(LightFixture fixture);
    void removeLightFixture(const std::string& id);
    void setLightAssignment(
        const std::string& zoneId,
        const std::string& fixtureId,
        bool assigned);
    void playSimulation();
    void pauseSimulation();
    void resumeSimulation();
    void resetSimulation();
    void seekSimulation(std::int64_t atNs);
    void setSimulationRate(TimelineRate rate);
    void advanceSimulation(std::int64_t elapsedNs);
    void stepSimulation(std::int64_t durationNs);
    void createCollection(const std::string& collection);
    void renameCollection(
        const std::string& collection,
        const std::string& replacement);
    void worldReloaded();
    [[nodiscard]] std::string renderStatus() const;

private:
    IWorldStore& store_;
    EditorCamera camera_;
    std::optional<EditorCamera> previousView_;
    EditorStatus status_;
    std::map<std::string, std::string> keyBindings_;
    std::uint64_t nextTransaction_{1};
    std::uint64_t nextObjectId_{1};

    struct StoredSnapSelection {
        std::set<EditorVertexRef> vertices;
    };
    std::optional<StoredSnapSelection> storedSnapSelection_;
    TimelineTransport transport_;
    mutable std::shared_ptr<const SpatialWorld> pathMetadataWorld_;
    mutable std::int64_t cachedPlaybackDurationNs_{};
    mutable bool cachedLoopingPersonPath_{};

    void refreshRevision(const SpatialWorld* beforeVisibilityChange = nullptr);
    void frameBounds(const Aabb& bounds, double viewportAspectRatio);
    void refreshPlaybackStatus();
    void refreshPathMetadata() const;
    [[nodiscard]] std::int64_t playbackDurationNs() const;
    [[nodiscard]] bool hasLoopingPersonPath() const;
    void reconcileSelection(const SpatialWorld* beforeVisibilityChange = nullptr);
    void validateVertexSelection(
        const std::set<EditorVertexRef>& vertices) const;
    void applyVertexTransform(
        const std::set<EditorVertexRef>& vertices,
        const std::string& message,
        const std::function<Vec3(const EditorVertexRef&, const Vec3&)>& transform);
    void applyCurrentSpaceTransform(
        const std::set<EditorVertexRef>& vertices,
        const std::string& message,
        const std::function<Vec3(const Vec3&)>& transform);
    [[nodiscard]] std::string transactionId();
};

[[nodiscard]] std::string toString(EditorTool value);
[[nodiscard]] std::string toString(DisplayMode value);
[[nodiscard]] std::string toString(EditorSelectionMode value);
[[nodiscard]] std::string toString(EditorPrimitive value);
[[nodiscard]] std::string toString(ComponentPreset value);
[[nodiscard]] EditorDerivedSelection deriveMeshSelection(
    const EditorMesh& mesh,
    const std::vector<std::uint16_t>& selectedVertices);
[[nodiscard]] EditorPathPlot buildEditorPathPlot(
    const SpatialEntity& person,
    std::int64_t preferredSampleIntervalNs = 250'000'000LL,
    std::size_t maximumSamples = 512);
[[nodiscard]] EditorMesh boxMesh(const Aabb& bounds);
[[nodiscard]] EditorMesh sphereMesh(const Aabb& bounds, std::size_t segments = 16);
[[nodiscard]] EditorMesh cylinderMesh(const Aabb& bounds, std::size_t segments = 16);
[[nodiscard]] EditorMesh coneMesh(const Aabb& bounds, std::size_t segments = 16);
[[nodiscard]] EditorMesh personMesh(const Aabb& bounds);
[[nodiscard]] std::vector<Vec3> evaluatedEntityVertices(
    const SpatialEntity& entity,
    std::int64_t playbackTimeNs);
[[nodiscard]] EditorMesh evaluatedEntityMesh(
    const SpatialEntity& entity,
    std::int64_t playbackTimeNs);
// Preview meshes already contain evaluated positions and take precedence.
[[nodiscard]] std::optional<Vec3> selectedEditorVertexPivot(
    const SpatialWorld& world,
    const std::set<EditorVertexRef>& selected,
    std::int64_t playbackTimeNs,
    const std::map<std::string, EditorMesh>& previewMeshes = {});
[[nodiscard]] Aabb evaluatedEntityBounds(
    const SpatialEntity& entity,
    std::int64_t playbackTimeNs);

// The geometry query must belong to this immutable world. Entity positions
// are evaluated at the current playhead without copying or editing the world.
[[nodiscard]] std::optional<SpatialHit> firstEditorSceneHit(
    const SpatialQuery& geometry, const SpatialWorld& world,
    const Vec3& start, const Vec3& end, std::int64_t playbackTimeNs,
    const std::vector<std::string>& ignoredObjects = {});
[[nodiscard]] EditorMesh primitiveMesh(EditorPrimitive primitive, const Aabb& bounds);
[[nodiscard]] Aabb boundsForVertices(const std::vector<Vec3>& vertices);
[[nodiscard]] SpatialWorld defaultEditorHome();
[[nodiscard]] bool editorObjectIdShared(
    const SpatialWorld& world, const std::string& id);
[[nodiscard]] bool editorObjectHidden(
    const SpatialWorld& world, const std::string& id);
[[nodiscard]] std::string editorObjectCollection(
    const SpatialWorld& world, const std::string& id);
[[nodiscard]] std::set<std::string> editorCollections(const SpatialWorld& world);
[[nodiscard]] World visibilityWorldForSpatial(
    const SpatialWorld& world, bool includeVoxels = true);
[[nodiscard]] std::vector<Observation> detectedPersonObservations(
    const SpatialWorld& spatial,
    const World& visibilityWorld,
    std::int64_t playbackTimeNs = 0);
[[nodiscard]] EditorCameraBasis cameraBasis(const EditorCamera& camera);
[[nodiscard]] double cameraVerticalFovDegrees(
    const EditorCamera& camera,
    double viewportAspectRatio);
[[nodiscard]] double cameraFocalLengthPixels(
    const EditorCamera& camera,
    double viewportWidthPixels);
[[nodiscard]] bool clipSegmentToCameraDepth(
    const EditorCamera& camera,
    Vec3& start,
    Vec3& end);
[[nodiscard]] bool clipSegmentToCameraFrustum(
    const EditorCamera& camera,
    double viewportAspectRatio,
    Vec3& start,
    Vec3& end);
[[nodiscard]] std::vector<Vec3> clipPolygonToCameraDepth(
    const EditorCamera& camera,
    const std::vector<Vec3>& vertices);
[[nodiscard]] std::vector<Vec3> clipPolygonToCameraFrustum(
    const EditorCamera& camera,
    double viewportAspectRatio,
    const std::vector<Vec3>& vertices);

} // namespace lumen
