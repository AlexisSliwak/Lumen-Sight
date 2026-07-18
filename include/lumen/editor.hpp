#pragma once

#include "lumen/world.hpp"

#include <map>
#include <optional>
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

struct EditorStatus {
    std::uint64_t worldRevision{};
    EditorTool tool{EditorTool::Select};
    DisplayMode displayMode{DisplayMode::Voxels};
    PrecisionLevel precision{PrecisionLevel::Base};
    double brushSizeM{0.25};
    bool simulationPlaying{};
    std::optional<std::string> selection;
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
    void addVoxel(const Vec3& point, SemanticClass semantic = SemanticClass::Structure);
    void eraseVoxel(const Vec3& point);
    void placeComponent(SpatialEntity component);
    void setComponentParameter(const std::string& id, double parameter);
    void setCameraFov(double horizontalFovDegrees);
    [[nodiscard]] std::string renderStatus() const;

private:
    IWorldStore& store_;
    EditorCamera camera_;
    EditorStatus status_;
    std::map<std::string, std::string> keyBindings_;
    std::uint64_t nextTransaction_{1};

    void refreshRevision();
    [[nodiscard]] std::string transactionId();
};

[[nodiscard]] std::string toString(EditorTool value);
[[nodiscard]] std::string toString(DisplayMode value);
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
