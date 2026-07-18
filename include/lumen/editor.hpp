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
};

enum class DisplayMode { Voxels, Smooth };
enum class EditorSelectionMode { Object, Vertex, Edge, Face };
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

struct EditorCamera {
    Vec3 position{4.0, 3.0, -6.0};
    Vec3 rotationEulerDegrees{-20.0, -34.0, 0.0};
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
    std::optional<std::string> selection;
    std::optional<std::size_t> selectedElement;
    std::set<EditorVertexRef> selectedVertexRefs;
    std::vector<std::uint16_t> selectedVertices;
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
    void setSelection(std::optional<std::string> id);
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
    void placeComponent(SpatialEntity component);
    void updateEntityMesh(const std::string& id, const EditorMesh& mesh);
    void extrudeEntityFace(
        const std::string& id,
        std::size_t faceIndex,
        double distance);
    void deleteSelection();
    void setComponentParameter(const std::string& id, double parameter);
    void setCameraFov(double horizontalFovDegrees);
    void setObjectHidden(const std::string& id, bool hidden);
    void setObjectCollection(const std::string& id, const std::string& collection);
    void createCollection(const std::string& collection);
    void renameCollection(
        const std::string& collection,
        const std::string& replacement);
    void worldReloaded();
    [[nodiscard]] std::string renderStatus() const;

private:
    IWorldStore& store_;
    EditorCamera camera_;
    EditorStatus status_;
    std::map<std::string, std::string> keyBindings_;
    std::uint64_t nextTransaction_{1};

    struct StoredSnapSelection {
        std::set<EditorVertexRef> vertices;
    };
    std::optional<StoredSnapSelection> storedSnapSelection_;

    void refreshRevision();
    void reconcileSelection();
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
[[nodiscard]] EditorMesh boxMesh(const Aabb& bounds);
[[nodiscard]] EditorMesh sphereMesh(const Aabb& bounds, std::size_t segments = 16);
[[nodiscard]] EditorMesh cylinderMesh(const Aabb& bounds, std::size_t segments = 16);
[[nodiscard]] EditorMesh coneMesh(const Aabb& bounds, std::size_t segments = 16);
[[nodiscard]] EditorMesh primitiveMesh(EditorPrimitive primitive, const Aabb& bounds);
[[nodiscard]] Aabb boundsForVertices(const std::vector<Vec3>& vertices);
[[nodiscard]] SpatialWorld defaultEditorHome();
[[nodiscard]] bool editorObjectHidden(
    const SpatialWorld& world, const std::string& id);
[[nodiscard]] std::string editorObjectCollection(
    const SpatialWorld& world, const std::string& id);
[[nodiscard]] std::set<std::string> editorCollections(const SpatialWorld& world);
[[nodiscard]] World visibilityWorldForSpatial(const SpatialWorld& world);
[[nodiscard]] std::vector<Observation> detectedPersonObservations(
    const SpatialWorld& spatial,
    const World& visibilityWorld);
[[nodiscard]] EditorCameraBasis cameraBasis(const EditorCamera& camera);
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
