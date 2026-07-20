#pragma once

#include "lumen/editor.hpp"
#include "lumen/engine.hpp"

#include <array>
#include <cstdint>
#include <filesystem>
#include <limits>
#include <map>
#include <memory>
#include <optional>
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
};

struct EditorSceneFrame {
    std::uint64_t version{};
    std::uint64_t worldRevision{};
    std::int64_t playbackTimeNs{};
    int viewportWidth{};
    int viewportHeight{};
    EditorCamera camera;
    Vec3 cameraOrigin;
    std::vector<EditorSceneTriangle> triangles;
    std::vector<EditorSceneLine> lines;
    std::vector<EditorOverlayCommand> overlays;
    std::map<std::string, LightState> lightZoneStates;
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
};

// Platform-neutral state and command boundary for the graphical editor. It is
// intentionally outside lumen_core: timing, windows, devices, and dialogs stay
// in the shell, while this class only consumes explicit elapsed time and input.
class EditorApplication {
public:
    EditorApplication();
    explicit EditorApplication(SpatialWorld initialWorld);

    [[nodiscard]] EditorSession& session();
    [[nodiscard]] const EditorSession& session() const;
    [[nodiscard]] InMemoryWorldStore& store();
    [[nodiscard]] const InMemoryWorldStore& store() const;
    [[nodiscard]] WorldSnapshot snapshot() const;

    [[nodiscard]] const std::filesystem::path& projectPath() const;
    [[nodiscard]] bool dirty() const;
    [[nodiscard]] std::string windowTitle() const;
    [[nodiscard]] const std::string& lastError() const;

    void newDefaultHome();
    [[nodiscard]] bool openProject(const std::filesystem::path& path);
    [[nodiscard]] bool saveProject();
    [[nodiscard]] bool saveProjectAs(const std::filesystem::path& path);

    void undo();
    void redo();
    void hideSelection();
    void showAllHidden();

    void setMovementInput(EditorMovementInput input);
    void addLookDelta(double horizontalPixels, double verticalPixels);
    void clearInput();
    void fixedUpdate(double deltaSeconds);

    void resizeViewport(int width, int height);
    [[nodiscard]] int viewportWidth() const;
    [[nodiscard]] int viewportHeight() const;
    [[nodiscard]] std::optional<EditorPickResult> pick(
        EditorPoint viewportPoint) const;
    [[nodiscard]] std::optional<Vec3> groundPoint(
        EditorPoint viewportPoint) const;
    void primaryAction(EditorPoint viewportPoint, bool additive = false);

    [[nodiscard]] const EditorSceneFrame& renderFrame();
    void invalidateRenderFrame();

private:
    InMemoryWorldStore store_;
    EditorSession editor_;
    std::filesystem::path projectPath_;
    std::uint64_t savedRevision_{};
    std::string lastError_;
    EditorMovementInput movement_;
    double pendingLookX_{};
    double pendingLookY_{};
    int viewportWidth_{1280};
    int viewportHeight_{720};
    std::uint64_t nextObjectId_{1};
    std::uint64_t nextFrameVersion_{1};
    std::optional<EditorSceneFrame> cachedFrame_;
    bool renderFrameDirty_{true};
    std::uint64_t cachedCameraHash_{};
    std::unique_ptr<SpatialEngine> lightingEngine_;
    std::uint64_t lightingWorldRevision_{
        std::numeric_limits<std::uint64_t>::max()};
    std::int64_t lightingTimeNs_{-1};
    std::map<std::string, LightState> lightingStates_;

    [[nodiscard]] std::uint64_t cameraHash() const;
    [[nodiscard]] std::pair<Vec3, Vec3> viewportRay(
        EditorPoint viewportPoint) const;
    [[nodiscard]] std::string nextObjectName(const std::string& prefix);
    void placePrimitive(const Vec3& point);
    void placeComponent(const Vec3& point);
    void appendPathPoint(const Vec3& point);
    void refreshLighting(const WorldSnapshot& current);
    void rebuildRenderFrame();
};

[[nodiscard]] std::uint32_t packEditorRgba(EditorRgba color);

} // namespace lumen
