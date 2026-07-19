#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <windowsx.h>
#include <dwmapi.h>
#include <shobjidl.h>

#include "editor_gpu_d3d11.hpp"
#include "lumen/editor.hpp"
#include "lumen/engine.hpp"
#include "lumen/world.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <filesystem>
#include <limits>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <sstream>
#include <string>
#include <vector>

namespace {

constexpr COLORREF kBackground = RGB(10, 16, 27);
constexpr COLORREF kPanel = RGB(18, 27, 43);
constexpr COLORREF kLine = RGB(44, 61, 82);
constexpr COLORREF kText = RGB(225, 236, 244);
constexpr COLORREF kMuted = RGB(132, 151, 171);
constexpr COLORREF kCyan = RGB(99, 216, 255);
constexpr COLORREF kOrange = RGB(255, 174, 94);
constexpr COLORREF kDoor = RGB(64, 190, 184);
constexpr COLORREF kZoneOn = RGB(255, 222, 104);
constexpr COLORREF kZoneOff = RGB(57, 113, 137);
constexpr COLORREF kGreen = RGB(103, 232, 174);
constexpr COLORREF kAxisX = RGB(244, 104, 116);
constexpr COLORREF kAxisY = RGB(103, 232, 174);
constexpr COLORREF kAxisZ = RGB(90, 150, 255);

enum class TransformMode { Translate, Rotate, Scale };
enum class GizmoAxis { X, Y, Z };
enum class SnapStage { Inactive, PickFrom, PickTo };
enum class InspectorTab { Tools, Outliner, Options };
enum class FpsCorner { TopLeft, TopRight, BottomLeft, BottomRight };

struct App {
    lumen::InMemoryWorldStore store;
    lumen::EditorSession editor;
    int width{1280};
    int height{760};
    POINT lastMouse{};
    POINT mouse{};
    bool rotatingView{};
    bool mouseInViewport{};
    std::uint64_t nextComponent{1};
    std::uint64_t nextZone{1};
    std::uint64_t nextPrimitive{1};
    std::array<bool, 256> keys{};
    bool leftDragging{};
    bool dragChanged{};
    std::optional<lumen::Vec3> dragStartWorld;
    std::optional<lumen::Vec3> dragCurrentWorld;
    lumen::EditorMesh previewMesh;
    std::optional<std::string> lastEraseObject;
    POINT lastSelectMouse{-10'000, -10'000};
    std::size_t selectThroughIndex{};
    TransformMode transformMode{TransformMode::Translate};
    std::optional<GizmoAxis> activeGizmoAxis;
    bool gizmoDragging{};
    lumen::Vec3 gizmoPivot{};
    POINT gizmoStartMouse{};
    lumen::Vec3 gizmoTranslation{};
    double gizmoRotationRadians{};
    lumen::Vec3 gizmoScaleFactors{1.0, 1.0, 1.0};
    std::map<std::string, lumen::EditorMesh> transformOriginalMeshes;
    std::map<std::string, lumen::EditorMesh> transformPreviewMeshes;
    SnapStage snapStage{SnapStage::Inactive};
    std::optional<std::pair<std::string, std::size_t>> snapFrom;
    InspectorTab inspectorTab{InspectorTab::Tools};
    bool showFramerate{};
    FpsCorner fpsCorner{FpsCorner::TopRight};
    double displayedFps{};
    std::uint64_t renderedFrames{};
    double fpsWindowSeconds{};
    std::size_t gpuTriangleVertices{};
    std::size_t gpuLineVertices{};
    double pendingLookX{};
    double pendingLookY{};
    std::set<std::string> collapsedCollections;
    std::optional<std::string> selectedCollection;
    int outlinerScroll{};
    std::filesystem::path projectPath;
    std::uint64_t savedRevision{};
    std::uint64_t titleRevision{
        std::numeric_limits<std::uint64_t>::max()};
    std::unique_ptr<lumen::SpatialEngine> lightingEngine;
    std::uint64_t lightingRevision{
        std::numeric_limits<std::uint64_t>::max()};
    std::set<std::string> visibleZones;
    std::map<std::string, std::map<std::string, lumen::Vec3>>
        directSightLines;
    std::map<std::string, lumen::LightState> lightStates;
    std::size_t detectedTracks{};
    lumen::Millis simulationTimeMs{};
    double simulationTimeExactMs{};
    double simulationStepBudget{};
    POINT knifeStartScreen{};
    POINT knifeCurrentScreen{};

    App()
        : store(lumen::defaultEditorHome()),
          editor(store) {}
};

std::unique_ptr<App> gApp;
std::unique_ptr<lumen::editor_native::D3d11EditorRenderer>
    gGpuRenderer;

lumen::EditorMesh meshForEntity(
    const lumen::SpatialEntity& entity);
lumen::Aabb boundsForEntityDisplay(
    const lumen::SpatialEntity& entity);

void refreshLighting(bool force = false) {
    const auto snapshot = gApp->store.snapshot();
    if (force || !gApp->lightingEngine
        || gApp->lightingRevision != snapshot.revision) {
        lumen::World visibility =
            lumen::visibilityWorldForSpatial(*snapshot.world);
        gApp->lightingEngine =
            std::make_unique<lumen::SpatialEngine>(
                std::move(visibility));
        gApp->lightingRevision = snapshot.revision;
    }
    const std::vector<lumen::Observation> observations =
        lumen::detectedPersonObservations(
            *snapshot.world,
            gApp->lightingEngine->world(),
            gApp->editor.status().playbackTimeNs);
    const lumen::FrameResult result =
        gApp->lightingEngine->processFrame(
            gApp->editor.status().playbackTimeNs / 1'000'000,
            observations);
    gApp->detectedTracks = result.tracks.size();
    gApp->visibleZones.clear();
    gApp->visibleZones.insert(
        result.visibleZones.begin(), result.visibleZones.end());
    gApp->directSightLines.clear();
    for (const lumen::Track& track : result.tracks) {
        gApp->directSightLines[track.actorHint] =
            gApp->lightingEngine->directVisibleZoneTargets(track);
    }
    gApp->lightStates = gApp->lightingEngine->lightStates();
}

const char* transformLabel(TransformMode mode) {
    switch (mode) {
    case TransformMode::Translate: return "MOVE";
    case TransformMode::Rotate: return "ROTATE";
    case TransformMode::Scale: return "SCALE";
    }
    return "MOVE";
}

double timelineRateFactor(lumen::TimelineRate rate) {
    switch (rate) {
    case lumen::TimelineRate::Quarter: return 0.25;
    case lumen::TimelineRate::Half: return 0.5;
    case lumen::TimelineRate::Normal: return 1.0;
    case lumen::TimelineRate::Double: return 2.0;
    case lumen::TimelineRate::Quadruple: return 4.0;
    }
    return 1.0;
}

const char* axisLabel(GizmoAxis axis) {
    switch (axis) {
    case GizmoAxis::X: return "X";
    case GizmoAxis::Y: return "Y";
    case GizmoAxis::Z: return "Z";
    }
    return "X";
}

lumen::Vec3 axisVector(GizmoAxis axis) {
    switch (axis) {
    case GizmoAxis::X: return {1.0, 0.0, 0.0};
    case GizmoAxis::Y: return {0.0, 1.0, 0.0};
    case GizmoAxis::Z: return {0.0, 0.0, 1.0};
    }
    return {1.0, 0.0, 0.0};
}

COLORREF axisColor(GizmoAxis axis) {
    switch (axis) {
    case GizmoAxis::X: return kAxisX;
    case GizmoAxis::Y: return kAxisY;
    case GizmoAxis::Z: return kAxisZ;
    }
    return kAxisX;
}

int inspectorWidth() {
    return std::clamp(gApp->width / 4, 286, 420);
}

class GdiResourceCache {
public:
    GdiResourceCache() = default;

    ~GdiResourceCache() {
        for (const auto& [key, handle] : brushes_) {
            static_cast<void>(key);
            DeleteObject(handle);
        }
        for (const auto& [key, handle] : pens_) {
            static_cast<void>(key);
            DeleteObject(handle);
        }
        for (const auto& [key, handle] : fonts_) {
            static_cast<void>(key);
            DeleteObject(handle);
        }
    }

    GdiResourceCache(const GdiResourceCache&) = delete;
    GdiResourceCache& operator=(const GdiResourceCache&) = delete;

    [[nodiscard]] HBRUSH brush(COLORREF color) {
        const auto found = brushes_.find(color);
        if (found != brushes_.end()) return found->second;
        HBRUSH handle = CreateSolidBrush(color);
        brushes_.emplace(color, handle);
        return handle;
    }

    [[nodiscard]] HPEN pen(COLORREF color, int width) {
        const std::pair<COLORREF, int> key{color, width};
        const auto found = pens_.find(key);
        if (found != pens_.end()) return found->second;
        HPEN handle = CreatePen(PS_SOLID, width, color);
        pens_.emplace(key, handle);
        return handle;
    }

    [[nodiscard]] HFONT font(int height, int weight) {
        const std::pair<int, int> key{height, weight};
        const auto found = fonts_.find(key);
        if (found != fonts_.end()) return found->second;
        HFONT handle = CreateFontA(
            height, 0, 0, 0, weight, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
            OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY,
            DEFAULT_PITCH | FF_DONTCARE, "Segoe UI");
        fonts_.emplace(key, handle);
        return handle;
    }

private:
    std::map<COLORREF, HBRUSH> brushes_;
    std::map<std::pair<COLORREF, int>, HPEN> pens_;
    std::map<std::pair<int, int>, HFONT> fonts_;
};

GdiResourceCache& gdiResources() {
    static GdiResourceCache resources;
    return resources;
}

void fill(HDC dc, const RECT& rectangle, COLORREF color) {
    FillRect(dc, &rectangle, gdiResources().brush(color));
}

void line(HDC dc, int x1, int y1, int x2, int y2, COLORREF color, int width = 1) {
    HPEN pen = gdiResources().pen(color, width);
    HGDIOBJ old = SelectObject(dc, pen);
    MoveToEx(dc, x1, y1, nullptr);
    LineTo(dc, x2, y2);
    SelectObject(dc, old);
}

void text(HDC dc, int x, int y, const std::string& value,
          COLORREF color, int height = 16, int weight = FW_NORMAL) {
    HFONT font = gdiResources().font(height, weight);
    HGDIOBJ old = SelectObject(dc, font);
    SetBkMode(dc, TRANSPARENT);
    SetTextColor(dc, color);
    TextOutA(dc, x, y, value.c_str(), static_cast<int>(value.size()));
    SelectObject(dc, old);
}

void translucentPolygon(
    HDC dc,
    const std::vector<POINT>& points,
    COLORREF color,
    BYTE opacity) {
    if (points.size() < 3) return;
    LONG left = points.front().x;
    LONG top = points.front().y;
    LONG right = points.front().x;
    LONG bottom = points.front().y;
    for (const POINT& point : points) {
        left = std::min(left, point.x);
        top = std::min(top, point.y);
        right = std::max(right, point.x);
        bottom = std::max(bottom, point.y);
    }
    left = std::clamp(left, 0L, static_cast<LONG>(gApp->width));
    top = std::clamp(top, 0L, static_cast<LONG>(gApp->height));
    right = std::clamp(right, 0L, static_cast<LONG>(gApp->width));
    bottom = std::clamp(bottom, 0L, static_cast<LONG>(gApp->height));
    const int width = right - left + 1;
    const int height = bottom - top + 1;
    if (width <= 1 || height <= 1) return;

    HDC overlay = CreateCompatibleDC(dc);
    HBITMAP bitmap = CreateCompatibleBitmap(dc, width, height);
    HGDIOBJ oldBitmap = SelectObject(overlay, bitmap);
    BitBlt(overlay, 0, 0, width, height, dc, left, top, SRCCOPY);

    std::vector<POINT> localPoints = points;
    for (POINT& point : localPoints) {
        point.x -= left;
        point.y -= top;
    }
    HRGN region = CreatePolygonRgn(
        localPoints.data(), static_cast<int>(localPoints.size()), WINDING);
    SelectClipRgn(overlay, region);
    RECT localBounds{0, 0, width, height};
    fill(overlay, localBounds, color);
    SelectClipRgn(overlay, nullptr);

    BLENDFUNCTION blend{AC_SRC_OVER, 0, opacity, 0};
    AlphaBlend(dc, left, top, width, height,
               overlay, 0, 0, width, height, blend);

    DeleteObject(region);
    SelectObject(overlay, oldBitmap);
    DeleteObject(bitmap);
    DeleteDC(overlay);
}

COLORREF shade(COLORREF color, double amount) {
    return RGB(
        static_cast<BYTE>(std::clamp(
            GetRValue(color) * amount, 0.0, 255.0)),
        static_cast<BYTE>(std::clamp(
            GetGValue(color) * amount, 0.0, 255.0)),
        static_cast<BYTE>(std::clamp(
            GetBValue(color) * amount, 0.0, 255.0)));
}

bool pointInConvexSurface(
    const lumen::Vec3& point,
    const lumen::SurfacePrimitive& surface,
    const lumen::Vec3& normal) {
    bool positive = false;
    bool negative = false;
    for (std::size_t index = 0; index < surface.vertices.size(); ++index) {
        const lumen::Vec3 start = surface.vertices[index];
        const lumen::Vec3 end =
            surface.vertices[(index + 1) % surface.vertices.size()];
        const lumen::Vec3 edge = end - start;
        const lumen::Vec3 offset = point - start;
        const lumen::Vec3 cross{
            edge.y * offset.z - edge.z * offset.y,
            edge.z * offset.x - edge.x * offset.z,
            edge.x * offset.y - edge.y * offset.x,
        };
        const double side = lumen::dot(cross, normal);
        positive = positive || side > 1e-8;
        negative = negative || side < -1e-8;
        if (positive && negative) return false;
    }
    return true;
}

struct ProjectedPoint {
    POINT screen{};
    double depth{};
};

struct ProjectionCache {
    RECT viewport{};
    lumen::EditorCamera camera{};
    lumen::EditorCameraBasis basis{};
    double focal{};
    double centerX{};
    double centerY{};
    double horizontalTangent{};
    double verticalTangent{};
    bool valid{};
};

ProjectionCache gProjection;

bool sameVector(const lumen::Vec3& first, const lumen::Vec3& second) {
    return first.x == second.x
        && first.y == second.y
        && first.z == second.z;
}

const ProjectionCache& projectionFor(const RECT& viewport) {
    const lumen::EditorCamera& camera = gApp->editor.camera();
    const bool sameViewport = gProjection.valid
        && EqualRect(&gProjection.viewport, &viewport);
    const bool sameCamera = gProjection.valid
        && sameVector(gProjection.camera.position, camera.position)
        && sameVector(
            gProjection.camera.rotationEulerDegrees,
            camera.rotationEulerDegrees)
        && gProjection.camera.horizontalFovDegrees
            == camera.horizontalFovDegrees
        && gProjection.camera.nearM == camera.nearM
        && gProjection.camera.farM == camera.farM;
    if (sameViewport && sameCamera) return gProjection;

    const double width =
        static_cast<double>(viewport.right - viewport.left);
    const double height =
        static_cast<double>(viewport.bottom - viewport.top);
    gProjection.viewport = viewport;
    gProjection.camera = camera;
    gProjection.basis = lumen::cameraBasis(camera);
    gProjection.focal = width > 0.0
        ? lumen::cameraFocalLengthPixels(camera, width)
        : 1.0;
    gProjection.centerX = (viewport.left + viewport.right) * 0.5;
    gProjection.centerY = (viewport.top + viewport.bottom) * 0.5;
    gProjection.horizontalTangent =
        width > 0.0 ? width * 0.5 / gProjection.focal : 1.0;
    gProjection.verticalTangent =
        height > 0.0
        ? height * 0.5 / gProjection.focal : 1.0;
    gProjection.valid = width > 0.0 && height > 0.0;
    return gProjection;
}

bool clipSegmentToProjectionFrustum(
    const RECT& viewport,
    lumen::Vec3& start,
    lumen::Vec3& end) {
    const ProjectionCache& projection = projectionFor(viewport);
    if (!projection.valid) return false;
    const auto cameraPoint = [&](const lumen::Vec3& point) {
        const lumen::Vec3 relative =
            point - projection.camera.position;
        return lumen::Vec3{
            lumen::dot(relative, projection.basis.right),
            lumen::dot(relative, projection.basis.up),
            lumen::dot(relative, projection.basis.forward),
        };
    };
    const lumen::Vec3 first = cameraPoint(start);
    const lumen::Vec3 second = cameraPoint(end);
    const std::array<std::pair<double, double>, 6> planes{{
        {first.z - projection.camera.nearM,
         second.z - projection.camera.nearM},
        {projection.camera.farM - first.z,
         projection.camera.farM - second.z},
        {first.x + first.z * projection.horizontalTangent,
         second.x + second.z * projection.horizontalTangent},
        {-first.x + first.z * projection.horizontalTangent,
         -second.x + second.z * projection.horizontalTangent},
        {first.y + first.z * projection.verticalTangent,
         second.y + second.z * projection.verticalTangent},
        {-first.y + first.z * projection.verticalTangent,
         -second.y + second.z * projection.verticalTangent},
    }};

    double enter = 0.0;
    double exit = 1.0;
    for (const auto& [atStart, atEnd] : planes) {
        constexpr double boundaryEpsilon = 1e-9;
        const double startValue = std::abs(atStart) <= boundaryEpsilon
            ? 0.0 : atStart;
        const double endValue = std::abs(atEnd) <= boundaryEpsilon
            ? 0.0 : atEnd;
        const bool startOutside = startValue < 0.0;
        const bool endOutside = endValue < 0.0;
        if (startOutside && endOutside) return false;
        if (startOutside == endOutside) continue;
        const double amount =
            startValue / (startValue - endValue);
        if (startOutside) enter = std::max(enter, amount);
        else exit = std::min(exit, amount);
        if (enter > exit) return false;
    }

    const lumen::Vec3 originalStart = start;
    const lumen::Vec3 span = end - start;
    start = originalStart + span * enter;
    end = originalStart + span * exit;
    return true;
}

std::vector<lumen::Vec3> clipPolygonToProjectionFrustum(
    const RECT& viewport,
    const std::vector<lumen::Vec3>& vertices) {
    const ProjectionCache& projection = projectionFor(viewport);
    if (!projection.valid) return {};
    const auto cameraPoint = [&](const lumen::Vec3& point) {
        const lumen::Vec3 relative =
            point - projection.camera.position;
        return lumen::Vec3{
            lumen::dot(relative, projection.basis.right),
            lumen::dot(relative, projection.basis.up),
            lumen::dot(relative, projection.basis.forward),
        };
    };
    const auto clipPlane = [&](const std::vector<lumen::Vec3>& input,
                               const auto& planeValue) {
        std::vector<lumen::Vec3> output;
        if (input.empty()) return output;
        output.reserve(input.size() + 2);
        lumen::Vec3 previous = input.back();
        double previousValue = planeValue(cameraPoint(previous));
        if (std::abs(previousValue) <= 1e-9) previousValue = 0.0;
        bool previousInside = previousValue >= 0.0;
        for (const lumen::Vec3& current : input) {
            double currentValue = planeValue(cameraPoint(current));
            if (std::abs(currentValue) <= 1e-9) currentValue = 0.0;
            const bool currentInside = currentValue >= 0.0;
            if (currentInside != previousInside) {
                const double denominator =
                    previousValue - currentValue;
                if (std::abs(denominator) > 1e-12) {
                    const double amount =
                        previousValue / denominator;
                    output.push_back(
                        previous + (current - previous) * amount);
                }
            }
            if (currentInside) output.push_back(current);
            previous = current;
            previousValue = currentValue;
            previousInside = currentInside;
        }
        return output;
    };

    std::vector<lumen::Vec3> clipped = vertices;
    clipped = clipPlane(clipped, [&](const lumen::Vec3& point) {
        return point.z - projection.camera.nearM;
    });
    clipped = clipPlane(clipped, [&](const lumen::Vec3& point) {
        return projection.camera.farM - point.z;
    });
    clipped = clipPlane(clipped, [&](const lumen::Vec3& point) {
        return point.x + point.z * projection.horizontalTangent;
    });
    clipped = clipPlane(clipped, [&](const lumen::Vec3& point) {
        return -point.x + point.z * projection.horizontalTangent;
    });
    clipped = clipPlane(clipped, [&](const lumen::Vec3& point) {
        return point.y + point.z * projection.verticalTangent;
    });
    return clipPlane(clipped, [&](const lumen::Vec3& point) {
        return -point.y + point.z * projection.verticalTangent;
    });
}

bool meshIntersectsProjectionFrustum(
    const RECT& viewport,
    const lumen::EditorMesh& mesh) {
    if (mesh.vertices.empty()) return false;
    const ProjectionCache& projection = projectionFor(viewport);
    if (!projection.valid) return false;
    std::array<bool, 6> hasInside{};
    for (const lumen::Vec3& vertex : mesh.vertices) {
        const lumen::Vec3 relative =
            vertex - projection.camera.position;
        const lumen::Vec3 point{
            lumen::dot(relative, projection.basis.right),
            lumen::dot(relative, projection.basis.up),
            lumen::dot(relative, projection.basis.forward),
        };
        hasInside[0] = hasInside[0]
            || point.z >= projection.camera.nearM;
        hasInside[1] = hasInside[1]
            || point.z <= projection.camera.farM;
        hasInside[2] = hasInside[2]
            || point.x + point.z * projection.horizontalTangent >= 0.0;
        hasInside[3] = hasInside[3]
            || -point.x + point.z * projection.horizontalTangent >= 0.0;
        hasInside[4] = hasInside[4]
            || point.y + point.z * projection.verticalTangent >= 0.0;
        hasInside[5] = hasInside[5]
            || -point.y + point.z * projection.verticalTangent >= 0.0;
    }
    return std::all_of(
        hasInside.begin(), hasInside.end(),
        [](bool inside) { return inside; });
}

lumen::Vec3 crossProduct(
    const lumen::Vec3& first,
    const lumen::Vec3& second) {
    return {
        first.y * second.z - first.z * second.y,
        first.z * second.x - first.x * second.z,
        first.x * second.y - first.y * second.x,
    };
}

int closedMeshWinding(
    const lumen::EditorMesh& mesh,
    const lumen::Vec3& cameraPosition) {
    if (mesh.vertices.size() < 4 || mesh.faces.size() < 4) return 0;
    lumen::Vec3 minimum = mesh.vertices.front();
    lumen::Vec3 maximum = minimum;
    std::map<std::array<std::uint16_t, 2>, std::size_t> uses;
    double signedVolumeTimesSix = 0.0;
    for (const lumen::Vec3& vertex : mesh.vertices) {
        minimum = {
            std::min(minimum.x, vertex.x),
            std::min(minimum.y, vertex.y),
            std::min(minimum.z, vertex.z),
        };
        maximum = {
            std::max(maximum.x, vertex.x),
            std::max(maximum.y, vertex.y),
            std::max(maximum.z, vertex.z),
        };
    }
    if (lumen::Aabb{minimum, maximum}.contains(cameraPosition)) {
        return 0;
    }
    for (const auto& face : mesh.faces) {
        if (face.size() < 3) return 0;
        for (std::size_t index = 0; index < face.size(); ++index) {
            const std::uint16_t first = face[index];
            const std::uint16_t second =
                face[(index + 1) % face.size()];
            if (first >= mesh.vertices.size()
                || second >= mesh.vertices.size()) {
                return 0;
            }
            uses[{
                std::min(first, second),
                std::max(first, second),
            }] += 1;
        }
        const lumen::Vec3& first = mesh.vertices[face[0]];
        for (std::size_t index = 1;
             index + 1 < face.size(); ++index) {
            signedVolumeTimesSix += lumen::dot(
                first,
                crossProduct(
                    mesh.vertices[face[index]],
                    mesh.vertices[face[index + 1]]));
        }
    }
    if (std::any_of(
            uses.begin(), uses.end(),
            [](const auto& edge) { return edge.second != 2; })) {
        return 0;
    }
    constexpr double minimumVolume = 1e-10;
    if (std::abs(signedVolumeTimesSix) <= minimumVolume) return 0;
    return signedVolumeTimesSix > 0.0 ? 1 : -1;
}

bool faceFrontFacing(
    const lumen::EditorMesh& mesh,
    const std::vector<std::uint16_t>& face,
    const lumen::Vec3& cameraPosition,
    int winding) {
    if (winding == 0 || face.size() < 3) return true;
    const lumen::Vec3& first = mesh.vertices[face[0]];
    const lumen::Vec3 normal = crossProduct(
        mesh.vertices[face[1]] - first,
        mesh.vertices[face[2]] - first);
    return lumen::dot(normal, cameraPosition - first)
        * static_cast<double>(winding) >= 0.0;
}

std::optional<ProjectedPoint> project(const lumen::Vec3& point, const RECT& viewport) {
    const ProjectionCache& projection = projectionFor(viewport);
    if (!projection.valid) return std::nullopt;
    const lumen::Vec3 relative = point - projection.camera.position;
    const double depth =
        lumen::dot(relative, projection.basis.forward);
    constexpr double clippingEpsilon = 1e-8;
    if (depth < projection.camera.nearM - clippingEpsilon
        || depth > projection.camera.farM + clippingEpsilon) {
        return std::nullopt;
    }
    const double projectionDepth =
        std::clamp(
            depth, projection.camera.nearM,
            projection.camera.farM);
    const double projectedX =
        projection.centerX
        + lumen::dot(relative, projection.basis.right)
            * projection.focal / projectionDepth;
    const double projectedY =
        projection.centerY
        - lumen::dot(relative, projection.basis.up)
            * projection.focal / projectionDepth;
    return ProjectedPoint{{
        static_cast<LONG>(std::clamp(projectedX, -1000000.0, 1000000.0)),
        static_cast<LONG>(std::clamp(projectedY, -1000000.0, 1000000.0)),
    }, projectionDepth};
}

void line3d(HDC dc, const lumen::Vec3& start, const lumen::Vec3& end,
            const RECT& viewport, COLORREF color, int width = 1) {
    lumen::Vec3 clippedStart = start;
    lumen::Vec3 clippedEnd = end;
    if (!clipSegmentToProjectionFrustum(
            viewport, clippedStart, clippedEnd)) {
        return;
    }
    const auto projectedStart = project(clippedStart, viewport);
    const auto projectedEnd = project(clippedEnd, viewport);
    if (!projectedStart || !projectedEnd) return;
    const LONG firstX = std::clamp(
        projectedStart->screen.x, viewport.left, viewport.right);
    const LONG firstY = std::clamp(
        projectedStart->screen.y, viewport.top, viewport.bottom);
    const LONG secondX = std::clamp(
        projectedEnd->screen.x, viewport.left, viewport.right);
    const LONG secondY = std::clamp(
        projectedEnd->screen.y, viewport.top, viewport.bottom);
    line(dc, firstX, firstY, secondX, secondY, color, width);
}

struct EditorRay {
    lumen::Vec3 start;
    lumen::Vec3 end;
};

std::optional<EditorRay> screenRay(const RECT& viewport, const POINT& mouse) {
    const double width = static_cast<double>(viewport.right - viewport.left);
    const double height = static_cast<double>(viewport.bottom - viewport.top);
    if (width <= 0.0 || height <= 0.0) return std::nullopt;
    const lumen::EditorCamera& camera = gApp->editor.camera();
    const lumen::EditorCameraBasis basis = lumen::cameraBasis(camera);
    const double focal =
        lumen::cameraFocalLengthPixels(camera, width);
    const double centerX = (viewport.left + viewport.right) * 0.5;
    const double centerY = (viewport.top + viewport.bottom) * 0.5;
    const double cameraX = (static_cast<double>(mouse.x) - centerX) / focal;
    const double cameraY = -(static_cast<double>(mouse.y) - centerY) / focal;
    const lumen::Vec3 direction = lumen::normalized(
        basis.forward + basis.right * cameraX + basis.up * cameraY);
    return EditorRay{
        camera.position,
        camera.position + direction * camera.farM,
    };
}

std::optional<lumen::Vec3> mouseGroundPoint(const RECT& viewport, const POINT& mouse) {
    const auto ray = screenRay(viewport, mouse);
    if (!ray) return std::nullopt;
    const lumen::Vec3 direction = lumen::normalized(ray->end - ray->start);
    if (std::abs(direction.y) < 1e-8) return std::nullopt;
    const lumen::EditorCamera& camera = gApp->editor.camera();
    const double distance = -ray->start.y / direction.y;
    if (distance <= camera.nearM || distance >= camera.farM) return std::nullopt;
    return ray->start + direction * distance;
}

void drawDiamond(HDC dc, const POINT& center, int radius, COLORREF color) {
    POINT points[4]{
        {center.x, center.y - radius / 2},
        {center.x + radius, center.y},
        {center.x, center.y + radius / 2},
        {center.x - radius, center.y},
    };
    HBRUSH brush = gdiResources().brush(color);
    HPEN pen = gdiResources().pen(RGB(11, 20, 31), 1);
    HGDIOBJ oldBrush = SelectObject(dc, brush);
    HGDIOBJ oldPen = SelectObject(dc, pen);
    Polygon(dc, points, 4);
    SelectObject(dc, oldBrush);
    SelectObject(dc, oldPen);
}

void drawGrid(HDC dc, const RECT& viewport) {
    constexpr double spacing = 1.0;
    constexpr double radius = 32.0;
    constexpr double windowStep = 16.0;
    const lumen::Vec3 camera = gApp->editor.camera().position;
    const auto stableCenter = [=](double coordinate) {
        return std::floor(coordinate / windowStep) * windowStep;
    };
    const lumen::Vec3 center{
        stableCenter(camera.x),
        stableCenter(camera.y),
        stableCenter(camera.z),
    };
    const auto first = [=](double coordinate) {
        return static_cast<int>(std::floor((coordinate - radius) / spacing));
    };
    const auto last = [=](double coordinate) {
        return static_cast<int>(std::ceil((coordinate + radius) / spacing));
    };
    const int firstX = first(center.x);
    const int lastX = last(center.x);
    const int firstY = first(center.y);
    const int lastY = last(center.y);
    const int firstZ = first(center.z);
    const int lastZ = last(center.z);
    const double minimumX = firstX * spacing;
    const double maximumX = lastX * spacing;
    const double minimumY = firstY * spacing;
    const double maximumY = lastY * spacing;
    const double minimumZ = firstZ * spacing;
    const double maximumZ = lastZ * spacing;

    // XZ plane (Y = 0).
    for (int x = firstX; x <= lastX; ++x) {
        line3d(dc, {x * spacing, 0.0, minimumZ},
               {x * spacing, 0.0, maximumZ},
               viewport, RGB(38, 57, 78));
    }
    for (int z = firstZ; z <= lastZ; ++z) {
        line3d(dc, {minimumX, 0.0, z * spacing},
               {maximumX, 0.0, z * spacing},
               viewport, RGB(38, 57, 78));
    }

    // XY plane (Z = 0).
    for (int x = firstX; x <= lastX; ++x) {
        line3d(dc, {x * spacing, minimumY, 0.0},
               {x * spacing, maximumY, 0.0},
               viewport, RGB(37, 52, 68));
    }
    for (int y = firstY; y <= lastY; ++y) {
        line3d(dc, {minimumX, y * spacing, 0.0},
               {maximumX, y * spacing, 0.0},
               viewport, RGB(37, 52, 68));
    }

    // YZ plane (X = 0).
    for (int y = firstY; y <= lastY; ++y) {
        line3d(dc, {0.0, y * spacing, minimumZ},
               {0.0, y * spacing, maximumZ},
               viewport, RGB(34, 55, 70));
    }
    for (int z = firstZ; z <= lastZ; ++z) {
        line3d(dc, {0.0, minimumY, z * spacing},
               {0.0, maximumY, z * spacing},
               viewport, RGB(34, 55, 70));
    }

    const double axisExtent = std::max({
        std::abs(center.x), std::abs(center.y), std::abs(center.z)}) + radius;
    line3d(dc, {-axisExtent, 0.0, 0.0}, {axisExtent, 0.0, 0.0},
           viewport, kAxisX, 3);
    line3d(dc, {0.0, -axisExtent, 0.0}, {0.0, axisExtent, 0.0},
           viewport, kAxisY, 3);
    line3d(dc, {0.0, 0.0, -axisExtent}, {0.0, 0.0, axisExtent},
           viewport, kAxisZ, 3);

    const auto xLabel = project({axisExtent, 0.0, 0.0}, viewport);
    const auto yLabel = project({0.0, axisExtent, 0.0}, viewport);
    const auto zLabel = project({0.0, 0.0, axisExtent}, viewport);
    if (xLabel) text(dc, xLabel->screen.x + 6, xLabel->screen.y, "X", kAxisX, 14, FW_BOLD);
    if (yLabel) text(dc, yLabel->screen.x + 6, yLabel->screen.y, "Y", kAxisY, 14, FW_BOLD);
    if (zLabel) text(dc, zLabel->screen.x + 6, zLabel->screen.y, "Z", kAxisZ, 14, FW_BOLD);
}

std::string voxelId(const lumen::VoxelKey& key) {
    return "voxel:" + std::to_string(key.chunk.x) + ','
        + std::to_string(key.chunk.y) + ','
        + std::to_string(key.chunk.z) + ':'
        + std::to_string(key.localIndex);
}

enum class PickKind { Voxel, Surface, Entity };

struct PickResult {
    PickKind kind{PickKind::Entity};
    std::string id;
    std::optional<lumen::VoxelKey> voxel;
    lumen::Vec3 point;
};

std::optional<PickResult> pickScene(
    const RECT& viewport,
    const POINT& mouse,
    bool ignoreLockedSurfaces = false,
    std::size_t hitIndex = 0) {
    const auto ray = screenRay(viewport, mouse);
    if (!ray) return std::nullopt;
    const auto snapshot = gApp->store.snapshot();
    const lumen::SpatialQuery query(snapshot);
    std::vector<std::string> ignored;
    std::optional<PickResult> zoneFallback;
    for (const auto& [id, entity] : snapshot.world->entities) {
        if (lumen::editorObjectHidden(*snapshot.world, id)) {
            ignored.push_back(id);
            continue;
        }
        if (entity.kind != lumen::EntityKind::LightZone) continue;
        ignored.push_back(id);
        const auto amount = lumen::segmentAabbHit(
            ray->start, ray->end, boundsForEntityDisplay(entity));
        if (amount && (!zoneFallback
                       || *amount < lumen::distance(
                           ray->start, zoneFallback->point)
                           / lumen::distance(ray->start, ray->end))) {
            zoneFallback = PickResult{
                PickKind::Entity,
                id,
                std::nullopt,
                ray->start + (ray->end - ray->start) * *amount,
            };
        }
    }
    if (ignoreLockedSurfaces) {
        for (const auto& [id, surface] : snapshot.world->surfaces) {
            if (surface.locked) ignored.push_back(id);
        }
    }
    for (const auto& [id, surface] : snapshot.world->surfaces) {
        static_cast<void>(surface);
        if (lumen::editorObjectHidden(*snapshot.world, id)
            && std::find(ignored.begin(), ignored.end(), id)
                == ignored.end()) {
            ignored.push_back(id);
        }
    }
    std::optional<lumen::SpatialHit> hit;
    for (std::size_t index = 0; index <= hitIndex; ++index) {
        hit = query.firstHit(ray->start, ray->end, ignored);
        if (!hit) return index == 0 ? zoneFallback : std::nullopt;
        if (index != hitIndex) ignored.push_back(hit->objectId);
    }
    if (snapshot.world->entities.contains(hit->objectId)) {
        return PickResult{PickKind::Entity, hit->objectId, std::nullopt, hit->point};
    }
    if (snapshot.world->surfaces.contains(hit->objectId)) {
        return PickResult{PickKind::Surface, hit->objectId, std::nullopt, hit->point};
    }
    for (const auto& [key, cell] : snapshot.world->voxels) {
        static_cast<void>(cell);
        if (voxelId(key) == hit->objectId) {
            return PickResult{PickKind::Voxel, hit->objectId, key, hit->point};
        }
    }
    return std::nullopt;
}

lumen::Vec3 rotateEntityPoint(
    lumen::Vec3 point,
    const lumen::Vec3& radians) {
    point = {
        point.x,
        point.y * std::cos(radians.x) - point.z * std::sin(radians.x),
        point.y * std::sin(radians.x) + point.z * std::cos(radians.x),
    };
    point = {
        point.x * std::cos(radians.y) + point.z * std::sin(radians.y),
        point.y,
        -point.x * std::sin(radians.y) + point.z * std::cos(radians.y),
    };
    return {
        point.x * std::cos(radians.z) - point.y * std::sin(radians.z),
        point.x * std::sin(radians.z) + point.y * std::cos(radians.z),
        point.z,
    };
}

lumen::EditorMesh meshForEntity(const lumen::SpatialEntity& entity) {
    return lumen::evaluatedEntityMesh(
        entity,
        gApp ? gApp->editor.status().playbackTimeNs : 0);
}

lumen::Aabb boundsForEntityDisplay(
    const lumen::SpatialEntity& entity) {
    return lumen::evaluatedEntityBounds(
        entity,
        gApp ? gApp->editor.status().playbackTimeNs : 0);
}

double screenSegmentDistance(
    const POINT& point,
    const POINT& start,
    const POINT& end) {
    const double x = static_cast<double>(point.x);
    const double y = static_cast<double>(point.y);
    const double startX = static_cast<double>(start.x);
    const double startY = static_cast<double>(start.y);
    const double spanX = static_cast<double>(end.x - start.x);
    const double spanY = static_cast<double>(end.y - start.y);
    const double lengthSquared = spanX * spanX + spanY * spanY;
    const double amount = lengthSquared <= 1e-9 ? 0.0 : std::clamp(
        ((x - startX) * spanX + (y - startY) * spanY) / lengthSquared,
        0.0, 1.0);
    const double dx = x - (startX + spanX * amount);
    const double dy = y - (startY + spanY * amount);
    return std::sqrt(dx * dx + dy * dy);
}

std::optional<double> screenSegmentIntersectionAmount(
    const POINT& edgeStart,
    const POINT& edgeEnd,
    const POINT& cutStart,
    const POINT& cutEnd) {
    const double rx = static_cast<double>(edgeEnd.x - edgeStart.x);
    const double ry = static_cast<double>(edgeEnd.y - edgeStart.y);
    const double sx = static_cast<double>(cutEnd.x - cutStart.x);
    const double sy = static_cast<double>(cutEnd.y - cutStart.y);
    const double denominator = rx * sy - ry * sx;
    if (std::abs(denominator) <= 1e-9) return std::nullopt;
    const double qx =
        static_cast<double>(cutStart.x - edgeStart.x);
    const double qy =
        static_cast<double>(cutStart.y - edgeStart.y);
    const double edgeAmount = (qx * sy - qy * sx) / denominator;
    const double cutAmount = (qx * ry - qy * rx) / denominator;
    constexpr double endpointMargin = 1e-4;
    if (edgeAmount <= endpointMargin
        || edgeAmount >= 1.0 - endpointMargin
        || cutAmount < 0.0 || cutAmount > 1.0) {
        return std::nullopt;
    }
    return edgeAmount;
}

std::vector<lumen::EditorEdgeSplit> knifeSplitsForSelection(
    const RECT& viewport) {
    std::vector<lumen::EditorEdgeSplit> result;
    const auto& selection = gApp->editor.status().selection;
    if (!selection
        || screenSegmentDistance(
            gApp->knifeCurrentScreen,
            gApp->knifeStartScreen,
            gApp->knifeStartScreen) < 2.0) {
        return result;
    }
    const auto snapshot = gApp->store.snapshot();
    const auto found =
        snapshot.world->entities.find(*selection);
    if (found == snapshot.world->entities.end()
        || lumen::editorObjectHidden(
            *snapshot.world, *selection)) {
        return result;
    }
    const lumen::EditorMesh mesh = meshForEntity(found->second);
    for (std::size_t index = 0; index < mesh.edges.size(); ++index) {
        const auto& edge = mesh.edges[index];
        if (edge[0] >= mesh.vertices.size()
            || edge[1] >= mesh.vertices.size()) {
            continue;
        }
        const auto start = project(mesh.vertices[edge[0]], viewport);
        const auto end = project(mesh.vertices[edge[1]], viewport);
        if (!start || !end) continue;
        if (const auto amount = screenSegmentIntersectionAmount(
                start->screen, end->screen,
                gApp->knifeStartScreen,
                gApp->knifeCurrentScreen)) {
            result.push_back({index, *amount});
        }
    }
    return result;
}

double gizmoWorldSize(
    const lumen::Vec3& pivot,
    const RECT& viewport) {
    const auto projected = project(pivot, viewport);
    if (!projected) return 0.8;
    const double viewportWidth =
        static_cast<double>(viewport.right - viewport.left);
    const double focal = lumen::cameraFocalLengthPixels(
        gApp->editor.camera(), viewportWidth);
    return std::clamp(92.0 * projected->depth / focal, 0.18, 5.0);
}

std::array<lumen::Vec3, 2> ringBasis(GizmoAxis axis) {
    switch (axis) {
    case GizmoAxis::X:
        return {lumen::Vec3{0.0, 1.0, 0.0},
                lumen::Vec3{0.0, 0.0, 1.0}};
    case GizmoAxis::Y:
        return {lumen::Vec3{1.0, 0.0, 0.0},
                lumen::Vec3{0.0, 0.0, 1.0}};
    case GizmoAxis::Z:
        return {lumen::Vec3{1.0, 0.0, 0.0},
                lumen::Vec3{0.0, 1.0, 0.0}};
    }
    return {lumen::Vec3{1.0, 0.0, 0.0},
            lumen::Vec3{0.0, 1.0, 0.0}};
}

void drawTransformGizmo(
    HDC dc,
    const RECT& viewport,
    const lumen::Vec3& pivot) {
    const double size = gizmoWorldSize(pivot, viewport);
    constexpr std::array<GizmoAxis, 3> axes{
        GizmoAxis::X, GizmoAxis::Y, GizmoAxis::Z};
    const auto pivotScreen = project(pivot, viewport);
    if (!pivotScreen) return;

    for (const GizmoAxis axis : axes) {
        const COLORREF color = axisColor(axis);
        const bool active =
            gApp->gizmoDragging && gApp->activeGizmoAxis == axis;
        if (gApp->transformMode == TransformMode::Rotate) {
            const auto basis = ringBasis(axis);
            constexpr int segments = 48;
            lumen::Vec3 previous =
                pivot + basis[0] * (size * 0.72);
            for (int segment = 1; segment <= segments; ++segment) {
                constexpr double tau = 6.28318530717958647692;
                const double angle =
                    tau * static_cast<double>(segment)
                    / static_cast<double>(segments);
                const lumen::Vec3 current = pivot
                    + basis[0] * (std::cos(angle) * size * 0.72)
                    + basis[1] * (std::sin(angle) * size * 0.72);
                line3d(dc, previous, current, viewport, color, active ? 5 : 3);
                previous = current;
            }
            const auto labelPoint =
                project(pivot + basis[0] * (size * 0.72), viewport);
            if (labelPoint) {
                text(dc, labelPoint->screen.x + 5, labelPoint->screen.y - 14,
                     axisLabel(axis), color, 12, FW_BOLD);
            }
            continue;
        }

        const lumen::Vec3 end = pivot + axisVector(axis) * size;
        line3d(dc, pivot, end, viewport, color, active ? 6 : 4);
        const auto endpoint = project(end, viewport);
        if (!endpoint) continue;
        if (gApp->transformMode == TransformMode::Translate) {
            drawDiamond(dc, endpoint->screen, active ? 10 : 8, color);
        } else {
            const int radius = active ? 7 : 6;
            RECT box{
                endpoint->screen.x - radius,
                endpoint->screen.y - radius,
                endpoint->screen.x + radius + 1,
                endpoint->screen.y + radius + 1,
            };
            fill(dc, box, color);
        }
        text(dc, endpoint->screen.x + 9, endpoint->screen.y - 15,
             axisLabel(axis), color, 12, FW_BOLD);
    }
    drawDiamond(dc, pivotScreen->screen, 6, kText);
}

std::optional<GizmoAxis> pickTransformGizmo(
    const RECT& viewport,
    const POINT& mouse,
    const lumen::Vec3& pivot) {
    const double size = gizmoWorldSize(pivot, viewport);
    constexpr std::array<GizmoAxis, 3> axes{
        GizmoAxis::X, GizmoAxis::Y, GizmoAxis::Z};
    double best = std::numeric_limits<double>::infinity();
    std::optional<GizmoAxis> result;
    for (const GizmoAxis axis : axes) {
        if (gApp->transformMode == TransformMode::Rotate) {
            const auto basis = ringBasis(axis);
            constexpr int segments = 48;
            lumen::Vec3 previous =
                pivot + basis[0] * (size * 0.72);
            for (int segment = 1; segment <= segments; ++segment) {
                constexpr double tau = 6.28318530717958647692;
                const double angle =
                    tau * static_cast<double>(segment)
                    / static_cast<double>(segments);
                const lumen::Vec3 current = pivot
                    + basis[0] * (std::cos(angle) * size * 0.72)
                    + basis[1] * (std::sin(angle) * size * 0.72);
                const auto start = project(previous, viewport);
                const auto end = project(current, viewport);
                if (start && end) {
                    const double distance = screenSegmentDistance(
                        mouse, start->screen, end->screen);
                    if (distance < best && distance <= 9.0) {
                        best = distance;
                        result = axis;
                    }
                }
                previous = current;
            }
            continue;
        }
        const auto start = project(pivot, viewport);
        const auto end =
            project(pivot + axisVector(axis) * size, viewport);
        if (!start || !end) continue;
        const double distance =
            screenSegmentDistance(mouse, start->screen, end->screen);
        if (distance < best && distance <= 11.0) {
            best = distance;
            result = axis;
        }
    }
    return result;
}

std::optional<PickResult> pickZoneOutline(
    const RECT& viewport,
    const POINT& mouse) {
    const auto snapshot = gApp->store.snapshot();
    std::optional<PickResult> closest;
    double closestPixels = 11.0;
    for (const auto& [id, entity] : snapshot.world->entities) {
        if (entity.kind != lumen::EntityKind::LightZone) continue;
        if (lumen::editorObjectHidden(*snapshot.world, id)) continue;
        const lumen::EditorMesh mesh = meshForEntity(entity);
        for (const auto& edge : mesh.edges) {
            if (edge[0] >= mesh.vertices.size()
                || edge[1] >= mesh.vertices.size()) {
                continue;
            }
            const auto start = project(mesh.vertices[edge[0]], viewport);
            const auto end = project(mesh.vertices[edge[1]], viewport);
            if (!start || !end) continue;
            const double pixels = screenSegmentDistance(
                mouse, start->screen, end->screen);
            if (pixels >= closestPixels) continue;
            closestPixels = pixels;
            closest = PickResult{
                PickKind::Entity,
                id,
                std::nullopt,
                boundsForEntityDisplay(entity).center(),
            };
        }
    }
    return closest;
}

std::optional<double> rayFaceDistance(
    const EditorRay& ray,
    const lumen::EditorMesh& mesh,
    const std::vector<std::uint16_t>& face) {
    if (face.size() < 3) return std::nullopt;
    for (const std::uint16_t index : face) {
        if (index >= mesh.vertices.size()) return std::nullopt;
    }
    const lumen::Vec3 a = mesh.vertices[face[0]];
    const lumen::Vec3 firstEdge = mesh.vertices[face[1]] - a;
    const lumen::Vec3 secondEdge = mesh.vertices[face[2]] - a;
    lumen::Vec3 normal{
        firstEdge.y * secondEdge.z - firstEdge.z * secondEdge.y,
        firstEdge.z * secondEdge.x - firstEdge.x * secondEdge.z,
        firstEdge.x * secondEdge.y - firstEdge.y * secondEdge.x,
    };
    const double normalLength = lumen::length(normal);
    if (normalLength <= 1e-10) return std::nullopt;
    normal = normal / normalLength;
    const lumen::Vec3 direction = lumen::normalized(ray.end - ray.start);
    const double denominator = lumen::dot(direction, normal);
    if (std::abs(denominator) <= 1e-10) return std::nullopt;
    const double distance =
        lumen::dot(a - ray.start, normal) / denominator;
    if (distance < gApp->editor.camera().nearM
        || distance > gApp->editor.camera().farM) {
        return std::nullopt;
    }
    const lumen::Vec3 point = ray.start + direction * distance;
    bool positive = false;
    bool negative = false;
    for (std::size_t index = 0; index < face.size(); ++index) {
        const lumen::Vec3 start = mesh.vertices[face[index]];
        const lumen::Vec3 end =
            mesh.vertices[face[(index + 1) % face.size()]];
        const lumen::Vec3 edge = end - start;
        const lumen::Vec3 offset = point - start;
        const lumen::Vec3 crossed{
            edge.y * offset.z - edge.z * offset.y,
            edge.z * offset.x - edge.x * offset.z,
            edge.x * offset.y - edge.y * offset.x,
        };
        const double side = lumen::dot(crossed, normal);
        positive = positive || side > 1e-8;
        negative = negative || side < -1e-8;
        if (positive && negative) return std::nullopt;
    }
    return distance;
}

std::optional<std::size_t> pickMeshElement(
    const lumen::SpatialEntity& entity,
    lumen::EditorSelectionMode mode,
    const RECT& viewport,
    const POINT& mouse) {
    const lumen::EditorMesh mesh = meshForEntity(entity);
    double best = std::numeric_limits<double>::infinity();
    std::optional<std::size_t> result;
    if (mode == lumen::EditorSelectionMode::Vertex) {
        for (std::size_t index = 0; index < mesh.vertices.size(); ++index) {
            const auto screen = project(mesh.vertices[index], viewport);
            if (!screen) continue;
            const double dx = screen->screen.x - mouse.x;
            const double dy = screen->screen.y - mouse.y;
            const double distance = std::sqrt(dx * dx + dy * dy);
            if (distance < best && distance <= 14.0) {
                best = distance;
                result = index;
            }
        }
    } else if (mode == lumen::EditorSelectionMode::Edge) {
        for (std::size_t index = 0; index < mesh.edges.size(); ++index) {
            const auto& edge = mesh.edges[index];
            if (edge[0] >= mesh.vertices.size() || edge[1] >= mesh.vertices.size()) {
                continue;
            }
            const auto start = project(mesh.vertices[edge[0]], viewport);
            const auto end = project(mesh.vertices[edge[1]], viewport);
            if (!start || !end) continue;
            const double distance = screenSegmentDistance(
                mouse, start->screen, end->screen);
            if (distance < best && distance <= 11.0) {
                best = distance;
                result = index;
            }
        }
    } else if (mode == lumen::EditorSelectionMode::Face) {
        const auto ray = screenRay(viewport, mouse);
        if (!ray) return std::nullopt;
        for (std::size_t index = 0; index < mesh.faces.size(); ++index) {
            const auto& face = mesh.faces[index];
            const auto distance = rayFaceDistance(*ray, mesh, face);
            if (distance && *distance < best) {
                best = *distance;
                result = index;
            }
        }
    }
    return result;
}

struct VertexPick {
    std::string entityId;
    std::size_t vertexIndex{};
    lumen::Vec3 point;
    double screenDistance{};
    double depth{};
};

std::optional<VertexPick> pickAnyVertex(
    const RECT& viewport,
    const POINT& mouse,
    double maximumPixels = 16.0) {
    const auto snapshot = gApp->store.snapshot();
    std::optional<VertexPick> closest;
    for (const auto& [id, entity] : snapshot.world->entities) {
        if (lumen::editorObjectHidden(*snapshot.world, id)) continue;
        const lumen::EditorMesh mesh = meshForEntity(entity);
        for (std::size_t index = 0; index < mesh.vertices.size(); ++index) {
            const auto projected = project(mesh.vertices[index], viewport);
            if (!projected) continue;
            const double dx =
                static_cast<double>(projected->screen.x - mouse.x);
            const double dy =
                static_cast<double>(projected->screen.y - mouse.y);
            const double pixels = std::sqrt(dx * dx + dy * dy);
            if (pixels > maximumPixels) continue;
            if (!closest
                || pixels < closest->screenDistance - 0.5
                || (std::abs(pixels - closest->screenDistance) <= 0.5
                    && projected->depth < closest->depth)) {
                closest = VertexPick{
                    id, index, mesh.vertices[index],
                    pixels, projected->depth,
                };
            }
        }
    }
    return closest;
}

bool vertexSelected(
    const std::string& entityId,
    std::size_t vertexIndex) {
    if (vertexIndex >
        static_cast<std::size_t>(
            std::numeric_limits<std::uint16_t>::max())) {
        return false;
    }
    return gApp->editor.status().selectedVertexRefs.contains({
        entityId, static_cast<std::uint16_t>(vertexIndex)});
}

bool entityHasSelectedVertices(const std::string& entityId) {
    return std::any_of(
        gApp->editor.status().selectedVertexRefs.begin(),
        gApp->editor.status().selectedVertexRefs.end(),
        [&](const lumen::EditorVertexRef& selected) {
            return selected.entityId == entityId;
        });
}

std::optional<lumen::Vec3> selectedVertexPivot() {
    const auto& selected = gApp->editor.status().selectedVertexRefs;
    if (selected.empty()) return std::nullopt;
    const auto snapshot = gApp->store.snapshot();
    lumen::Vec3 total{};
    std::size_t count{};
    std::string cachedEntityId;
    lumen::EditorMesh evaluatedMesh;
    const lumen::EditorMesh* cachedMesh = nullptr;
    for (const lumen::EditorVertexRef& reference : selected) {
        if (!cachedMesh || cachedEntityId != reference.entityId) {
            cachedEntityId = reference.entityId;
            if (const auto preview =
                    gApp->transformPreviewMeshes.find(reference.entityId);
                preview != gApp->transformPreviewMeshes.end()) {
                cachedMesh = &preview->second;
            } else {
                const auto found =
                    snapshot.world->entities.find(reference.entityId);
                if (found == snapshot.world->entities.end()) {
                    cachedMesh = nullptr;
                    continue;
                }
                evaluatedMesh = meshForEntity(found->second);
                cachedMesh = &evaluatedMesh;
            }
        }
        if (!cachedMesh
            || reference.vertexIndex >= cachedMesh->vertices.size()) {
            continue;
        }
        total = total + cachedMesh->vertices[reference.vertexIndex];
        ++count;
    }
    return count == 0
        ? std::nullopt
        : std::optional<lumen::Vec3>{
            total / static_cast<double>(count)};
}

class DepthCanvas {
public:
    DepthCanvas() = default;

    ~DepthCanvas() {
        cleanup();
    }

    void begin(HDC target, const RECT& viewport) {
        target_ = target;
        viewport_ = viewport;
        const int wantedWidth = viewport.right - viewport.left;
        const int wantedHeight = viewport.bottom - viewport.top;
        if (wantedWidth <= 0 || wantedHeight <= 0) {
            cleanup();
            return;
        }
        if (!memory_ || !bitmap_ || !pixels_
            || width_ != wantedWidth || height_ != wantedHeight) {
            cleanup();
            width_ = wantedWidth;
            height_ = wantedHeight;
            createStorage();
        }
        if (!valid()) return;
        std::fill(inverseDepth_.begin(), inverseDepth_.end(), 0.0F);
        std::fill(owner_.begin(), owner_.end(), 0U);
        BitBlt(
            memory_, 0, 0, width_, height_,
            target_, viewport_.left, viewport_.top, SRCCOPY);
    }

    DepthCanvas(const DepthCanvas&) = delete;
    DepthCanvas& operator=(const DepthCanvas&) = delete;

    [[nodiscard]] bool valid() const {
        return memory_ && bitmap_ && pixels_
            && !inverseDepth_.empty();
    }

    void fillWorldPolygon(
        const std::vector<lumen::Vec3>& vertices,
        COLORREF color,
        std::size_t owner) {
        if (!valid() || vertices.size() < 3) return;
        const std::vector<lumen::Vec3> clipped =
            clipPolygonToProjectionFrustum(viewport_, vertices);
        if (clipped.size() < 3) return;
        std::vector<RasterVertex> projected;
        projected.reserve(clipped.size());
        for (const lumen::Vec3& vertex : clipped) {
            const auto point = project(vertex, viewport_);
            if (!point || point->depth <= 0.0) return;
            projected.push_back({
                static_cast<double>(
                    point->screen.x - viewport_.left),
                static_cast<double>(
                    point->screen.y - viewport_.top),
                1.0 / point->depth,
            });
        }
        const std::uint32_t packedColor = pixelColor(color);
        const std::uint32_t packedOwner =
            static_cast<std::uint32_t>(owner);
        for (std::size_t index = 1;
             index + 1 < projected.size(); ++index) {
            fillTriangle(
                projected[0], projected[index],
                projected[index + 1],
                packedColor, packedOwner);
        }
    }

    void drawWorldLine(
        lumen::Vec3 start,
        lumen::Vec3 end,
        COLORREF color,
        int thickness,
        std::size_t owner) {
        if (!valid()) return;
        if (!clipSegmentToProjectionFrustum(
                viewport_, start, end)) {
            return;
        }
        const auto first = project(start, viewport_);
        const auto second = project(end, viewport_);
        if (!first || !second
            || first->depth <= 0.0 || second->depth <= 0.0) {
            return;
        }
        const double firstX =
            static_cast<double>(first->screen.x - viewport_.left);
        const double firstY =
            static_cast<double>(first->screen.y - viewport_.top);
        const double secondX =
            static_cast<double>(second->screen.x - viewport_.left);
        const double secondY =
            static_cast<double>(second->screen.y - viewport_.top);
        const int steps = std::max(
            1, static_cast<int>(std::ceil(std::max(
                std::abs(secondX - firstX),
                std::abs(secondY - firstY)))));
        const int radius = std::max(0, (thickness - 1) / 2);
        const double firstInverseDepth = 1.0 / first->depth;
        const double secondInverseDepth = 1.0 / second->depth;
        const std::uint32_t packedColor = pixelColor(color);
        const std::uint32_t packedOwner =
            static_cast<std::uint32_t>(owner);
        for (int step = 0; step <= steps; ++step) {
            const double amount =
                static_cast<double>(step)
                / static_cast<double>(steps);
            const int x = static_cast<int>(std::lround(
                firstX + (secondX - firstX) * amount));
            const int y = static_cast<int>(std::lround(
                firstY + (secondY - firstY) * amount));
            const float inverseDepth = static_cast<float>(
                firstInverseDepth
                + (secondInverseDepth - firstInverseDepth) * amount);
            if (inverseDepth <= 0.0F) continue;
            for (int offsetY = -radius; offsetY <= radius; ++offsetY) {
                for (int offsetX = -radius; offsetX <= radius; ++offsetX) {
                    writePixel(
                        x + offsetX, y + offsetY,
                        inverseDepth, packedColor,
                        packedOwner, true);
                }
            }
        }
    }

    [[nodiscard]] bool owns(
        const ProjectedPoint& point,
        std::size_t owner) const {
        if (!valid()) return true;
        const int x =
            static_cast<int>(point.screen.x - viewport_.left);
        const int y =
            static_cast<int>(point.screen.y - viewport_.top);
        if (x < 0 || x >= width_ || y < 0 || y >= height_) {
            return false;
        }
        const std::size_t index =
            static_cast<std::size_t>(y * width_ + x);
        return owner_[index] == static_cast<std::uint32_t>(owner);
    }

    void present() const {
        if (!valid()) return;
        BitBlt(
            target_, viewport_.left, viewport_.top,
            width_, height_, memory_, 0, 0, SRCCOPY);
    }

private:
    struct RasterVertex {
        double x{};
        double y{};
        double inverseDepth{};
    };

    HDC target_{};
    RECT viewport_{};
    int width_{};
    int height_{};
    HDC memory_{};
    HBITMAP bitmap_{};
    HGDIOBJ oldBitmap_{};
    std::uint32_t* pixels_{};
    std::vector<float> inverseDepth_;
    std::vector<std::uint32_t> owner_;

    void createStorage() {
        BITMAPINFO information{};
        information.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        information.bmiHeader.biWidth = width_;
        information.bmiHeader.biHeight = -height_;
        information.bmiHeader.biPlanes = 1;
        information.bmiHeader.biBitCount = 32;
        information.bmiHeader.biCompression = BI_RGB;
        memory_ = CreateCompatibleDC(target_);
        bitmap_ = CreateDIBSection(
            target_, &information, DIB_RGB_COLORS,
            reinterpret_cast<void**>(&pixels_), nullptr, 0);
        if (!memory_ || !bitmap_ || !pixels_) {
            cleanup();
            return;
        }
        oldBitmap_ = SelectObject(memory_, bitmap_);
        const std::size_t pixelCount =
            static_cast<std::size_t>(width_)
            * static_cast<std::size_t>(height_);
        inverseDepth_.resize(pixelCount);
        owner_.resize(pixelCount);
    }

    static double edge(
        const RasterVertex& first,
        const RasterVertex& second,
        double x,
        double y) {
        return (x - first.x) * (second.y - first.y)
            - (y - first.y) * (second.x - first.x);
    }

    static std::uint32_t pixelColor(COLORREF color) {
        return static_cast<std::uint32_t>(GetBValue(color))
            | (static_cast<std::uint32_t>(GetGValue(color)) << 8U)
            | (static_cast<std::uint32_t>(GetRValue(color)) << 16U);
    }

    void fillTriangle(
        const RasterVertex& first,
        const RasterVertex& second,
        const RasterVertex& third,
        std::uint32_t color,
        std::uint32_t owner) {
        const double area = edge(first, second, third.x, third.y);
        if (std::abs(area) <= 1e-9) return;
        const int minimumX = std::clamp(
            static_cast<int>(std::floor(std::min({
                first.x, second.x, third.x}))),
            0, width_ - 1);
        const int maximumX = std::clamp(
            static_cast<int>(std::ceil(std::max({
                first.x, second.x, third.x}))),
            0, width_ - 1);
        const int minimumY = std::clamp(
            static_cast<int>(std::floor(std::min({
                first.y, second.y, third.y}))),
            0, height_ - 1);
        const int maximumY = std::clamp(
            static_cast<int>(std::ceil(std::max({
                first.y, second.y, third.y}))),
            0, height_ - 1);
        const double sign = area < 0.0 ? -1.0 : 1.0;
        const double absoluteArea = std::abs(area);
        const double reciprocalArea = 1.0 / absoluteArea;
        const double startX = static_cast<double>(minimumX) + 0.5;
        const double startY = static_cast<double>(minimumY) + 0.5;
        double firstRow =
            sign * edge(second, third, startX, startY);
        double secondRow =
            sign * edge(third, first, startX, startY);
        double thirdRow =
            sign * edge(first, second, startX, startY);
        const double firstStepX =
            sign * (third.y - second.y);
        const double secondStepX =
            sign * (first.y - third.y);
        const double thirdStepX =
            sign * (second.y - first.y);
        const double firstStepY =
            sign * (second.x - third.x);
        const double secondStepY =
            sign * (third.x - first.x);
        const double thirdStepY =
            sign * (first.x - second.x);
        const double inverseDepthRow =
            (firstRow * first.inverseDepth
             + secondRow * second.inverseDepth
             + thirdRow * third.inverseDepth)
            * reciprocalArea;
        const double inverseDepthStepX =
            (firstStepX * first.inverseDepth
             + secondStepX * second.inverseDepth
             + thirdStepX * third.inverseDepth)
            * reciprocalArea;
        const double inverseDepthStepY =
            (firstStepY * first.inverseDepth
             + secondStepY * second.inverseDepth
             + thirdStepY * third.inverseDepth)
            * reciprocalArea;
        double currentInverseDepthRow = inverseDepthRow;
        for (int y = minimumY; y <= maximumY; ++y) {
            const double sampleY = static_cast<double>(y) + 0.5;
            std::array<double, 3> intersections{};
            std::size_t intersectionCount = 0;
            const auto intersectEdge = [&](
                const RasterVertex& start,
                const RasterVertex& end) {
                const double spanY = end.y - start.y;
                if (std::abs(spanY) <= 1e-12) return;
                const double low = std::min(start.y, end.y);
                const double high = std::max(start.y, end.y);
                if (sampleY < low - 1e-9
                    || sampleY > high + 1e-9
                    || intersectionCount >= intersections.size()) {
                    return;
                }
                const double amount =
                    (sampleY - start.y) / spanY;
                intersections[intersectionCount++] =
                    start.x + (end.x - start.x) * amount;
            };
            intersectEdge(first, second);
            intersectEdge(second, third);
            intersectEdge(third, first);
            if (intersectionCount < 2) {
                firstRow += firstStepY;
                secondRow += secondStepY;
                thirdRow += thirdStepY;
                currentInverseDepthRow += inverseDepthStepY;
                continue;
            }
            const auto [left, right] = std::minmax_element(
                intersections.begin(),
                intersections.begin()
                    + static_cast<std::ptrdiff_t>(
                        intersectionCount));
            const int rowMinimumX = std::clamp(
                static_cast<int>(std::ceil(*left - 0.5 - 1e-9)),
                minimumX, maximumX);
            const int rowMaximumX = std::clamp(
                static_cast<int>(std::floor(*right - 0.5 + 1e-9)),
                minimumX, maximumX);
            const double rowOffset =
                static_cast<double>(rowMinimumX - minimumX);
            double firstWeight =
                firstRow + firstStepX * rowOffset;
            double secondWeight =
                secondRow + secondStepX * rowOffset;
            double thirdWeight =
                thirdRow + thirdStepX * rowOffset;
            double inverseDepth =
                currentInverseDepthRow
                + inverseDepthStepX * rowOffset;
            std::size_t pixelIndex =
                static_cast<std::size_t>(y * width_ + rowMinimumX);
            for (int x = rowMinimumX; x <= rowMaximumX; ++x) {
                constexpr double insideTolerance = -1e-7;
                if (firstWeight >= insideTolerance
                    && secondWeight >= insideTolerance
                    && thirdWeight >= insideTolerance
                    && inverseDepth > 0.0) {
                    const float candidate =
                        static_cast<float>(inverseDepth);
                    const float stored = inverseDepth_[pixelIndex];
                    if (candidate > stored
                        || (candidate == stored
                            && (owner_[pixelIndex] == 0
                                || owner_[pixelIndex] >= owner))) {
                        if (candidate > stored) {
                            inverseDepth_[pixelIndex] = candidate;
                        }
                        owner_[pixelIndex] = owner;
                        pixels_[pixelIndex] = color;
                    }
                }
                firstWeight += firstStepX;
                secondWeight += secondStepX;
                thirdWeight += thirdStepX;
                inverseDepth += inverseDepthStepX;
                ++pixelIndex;
            }
            firstRow += firstStepY;
            secondRow += secondStepY;
            thirdRow += thirdStepY;
            currentInverseDepthRow += inverseDepthStepY;
        }
    }

    void writePixel(
        int x,
        int y,
        float inverseDepth,
        std::uint32_t color,
        std::uint32_t owner,
        bool allowEqualDepth) {
        if (x < 0 || x >= width_ || y < 0 || y >= height_) return;
        const std::size_t index =
            static_cast<std::size_t>(y * width_ + x);
        const float stored = inverseDepth_[index];
        const float tolerance = allowEqualDepth
            ? 1e-4F * std::max(
                inverseDepth, inverseDepth * inverseDepth)
            : 0.0F;
        if (inverseDepth + tolerance < stored) {
            return;
        }
        if (!allowEqualDepth
            && inverseDepth == stored
            && owner_[index] != 0
            && owner_[index] < owner) {
            return;
        }
        if (inverseDepth > stored) {
            inverseDepth_[index] = inverseDepth;
        }
        owner_[index] = owner;
        pixels_[index] = color;
    }

    void cleanup() {
        if (memory_ && oldBitmap_) {
            SelectObject(memory_, oldBitmap_);
            oldBitmap_ = nullptr;
        }
        if (bitmap_) {
            DeleteObject(bitmap_);
            bitmap_ = nullptr;
        }
        if (memory_) {
            DeleteDC(memory_);
            memory_ = nullptr;
        }
        pixels_ = nullptr;
        inverseDepth_.clear();
        owner_.clear();
        width_ = 0;
        height_ = 0;
    }
};

class PaintBuffer {
public:
    ~PaintBuffer() {
        cleanup();
    }

    HDC begin(HDC target, int width, int height) {
        if (width <= 0 || height <= 0) return target;
        if (!memory_ || !bitmap_
            || width_ != width || height_ != height) {
            cleanup();
            memory_ = CreateCompatibleDC(target);
            bitmap_ = CreateCompatibleBitmap(target, width, height);
            if (!memory_ || !bitmap_) {
                cleanup();
                return target;
            }
            oldBitmap_ = SelectObject(memory_, bitmap_);
            width_ = width;
            height_ = height;
        }
        return memory_;
    }

    void present(HDC target) const {
        if (!memory_ || !bitmap_) return;
        BitBlt(
            target, 0, 0, width_, height_,
            memory_, 0, 0, SRCCOPY);
    }

    [[nodiscard]] bool active(HDC renderTarget) const {
        return memory_ && renderTarget == memory_;
    }

private:
    HDC memory_{};
    HBITMAP bitmap_{};
    HGDIOBJ oldBitmap_{};
    int width_{};
    int height_{};

    void cleanup() {
        if (memory_ && oldBitmap_) {
            SelectObject(memory_, oldBitmap_);
            oldBitmap_ = nullptr;
        }
        if (bitmap_) {
            DeleteObject(bitmap_);
            bitmap_ = nullptr;
        }
        if (memory_) {
            DeleteDC(memory_);
            memory_ = nullptr;
        }
        width_ = 0;
        height_ = 0;
    }
};

void drawTranslucentMeshFaces(
    HDC dc,
    const lumen::EditorMesh& mesh,
    const RECT& viewport,
    COLORREF color,
    BYTE opacity = 48,
    double shadeAmount = 0.72) {
    const double viewportWidth =
        static_cast<double>(viewport.right - viewport.left);
    const double viewportHeight =
        static_cast<double>(viewport.bottom - viewport.top);
    if (viewportWidth <= 0.0 || viewportHeight <= 0.0) return;
    for (const auto& face : mesh.faces) {
        std::vector<lumen::Vec3> vertices;
        vertices.reserve(face.size());
        for (const std::uint16_t index : face) {
            if (index >= mesh.vertices.size()) {
                vertices.clear();
                break;
            }
            vertices.push_back(mesh.vertices[index]);
        }
        const std::vector<lumen::Vec3> clipped =
            clipPolygonToProjectionFrustum(viewport, vertices);
        std::vector<POINT> points;
        points.reserve(clipped.size());
        for (const lumen::Vec3& vertex : clipped) {
            if (const auto projected = project(vertex, viewport)) {
                points.push_back(projected->screen);
            }
        }
        if (points.size() >= 3) {
            translucentPolygon(
                dc, points, shade(color, shadeAmount), opacity);
        }
    }
}

void drawEditableMesh(
    HDC dc,
    const lumen::EditorMesh& mesh,
    const RECT& viewport,
    COLORREF color,
    bool selected,
    const std::string& entityId = {},
    bool drawBaseEdges = true) {
    if (drawBaseEdges) {
        for (const auto& edge : mesh.edges) {
            if (edge[0] >= mesh.vertices.size()
                || edge[1] >= mesh.vertices.size()) {
                continue;
            }
            line3d(dc, mesh.vertices[edge[0]], mesh.vertices[edge[1]],
                   viewport, color, selected ? 3 : 2);
        }
    }
    if (!selected) return;
    const auto mode = gApp->editor.status().selectionMode;
    if (mode == lumen::EditorSelectionMode::Vertex) {
        for (std::size_t index = 0; index < mesh.vertices.size(); ++index) {
            const auto screen = project(mesh.vertices[index], viewport);
            if (!screen) continue;
            const bool active = vertexSelected(entityId, index);
            const bool primary = active
                && gApp->editor.status().selection
                && *gApp->editor.status().selection == entityId
                && gApp->editor.status().selectedElement == index;
            drawDiamond(dc, screen->screen, primary ? 9 : active ? 8 : 5,
                        primary ? kText : active ? kOrange : kCyan);
        }
    } else if (mode == lumen::EditorSelectionMode::Edge) {
        for (std::size_t index = 0; index < mesh.edges.size(); ++index) {
            const auto& edge = mesh.edges[index];
            if (edge[0] >= mesh.vertices.size() || edge[1] >= mesh.vertices.size()) {
                continue;
            }
            const bool active = vertexSelected(entityId, edge[0])
                && vertexSelected(entityId, edge[1]);
            const bool primary = active
                && gApp->editor.status().selection
                && *gApp->editor.status().selection == entityId
                && gApp->editor.status().selectedElement == index;
            line3d(dc, mesh.vertices[edge[0]], mesh.vertices[edge[1]],
                   viewport, primary ? kText : active ? kOrange : kCyan,
                   primary ? 7 : active ? 6 : 3);
        }
    } else if (mode == lumen::EditorSelectionMode::Face) {
        for (std::size_t index = 0; index < mesh.faces.size(); ++index) {
            const auto& face = mesh.faces[index];
            if (face.size() < 3) continue;
            lumen::Vec3 center{};
            std::vector<lumen::Vec3> worldFace;
            worldFace.reserve(face.size());
            bool valid = true;
            for (const std::uint16_t vertex : face) {
                if (vertex >= mesh.vertices.size()) {
                    valid = false;
                    break;
                }
                center = center + mesh.vertices[vertex];
                worldFace.push_back(mesh.vertices[vertex]);
            }
            if (!valid) continue;
            center = center / static_cast<double>(face.size());
            const double viewportWidth =
                static_cast<double>(viewport.right - viewport.left);
            const double viewportHeight =
                static_cast<double>(viewport.bottom - viewport.top);
            if (viewportWidth <= 0.0 || viewportHeight <= 0.0) continue;
            const std::vector<lumen::Vec3> clipped =
                clipPolygonToProjectionFrustum(
                    viewport, worldFace);
            std::vector<POINT> polygon;
            polygon.reserve(clipped.size());
            for (const lumen::Vec3& vertex : clipped) {
                const auto projected = project(vertex, viewport);
                if (projected) polygon.push_back(projected->screen);
            }
            if (polygon.size() < 3) continue;
            POINT handlePoint{};
            if (const auto screen = project(center, viewport)) {
                handlePoint = screen->screen;
            } else {
                for (const POINT& point : polygon) {
                    handlePoint.x += point.x;
                    handlePoint.y += point.y;
                }
                handlePoint.x /= static_cast<LONG>(polygon.size());
                handlePoint.y /= static_cast<LONG>(polygon.size());
            }
            const bool active = std::all_of(
                face.begin(), face.end(),
                [&](std::uint16_t vertex) {
                    return vertexSelected(entityId, vertex);
                });
            const bool primary = active
                && gApp->editor.status().selection
                && *gApp->editor.status().selection == entityId
                && gApp->editor.status().selectedElement == index;
            if (active) {
                translucentPolygon(
                    dc, polygon, RGB(255, 142, 72), static_cast<BYTE>(72));
                for (std::size_t vertex = 0;
                     vertex < polygon.size(); ++vertex) {
                    const POINT& start = polygon[vertex];
                    const POINT& end = polygon[(vertex + 1) % polygon.size()];
                    line(dc, start.x, start.y, end.x, end.y,
                         primary ? kText : kOrange, primary ? 4 : 3);
                }
            }
            RECT handle{
                handlePoint.x - (primary ? 9 : active ? 8 : 6),
                handlePoint.y - (primary ? 9 : active ? 8 : 6),
                handlePoint.x + (primary ? 10 : active ? 9 : 7),
                handlePoint.y + (primary ? 10 : active ? 9 : 7),
            };
            fill(dc, handle, primary ? kText : active ? kOrange : kCyan);
        }
    }
}

COLORREF entityColor(lumen::EntityKind kind) {
    switch (kind) {
    case lumen::EntityKind::HingedDoor: return kDoor;
    case lumen::EntityKind::SlidingPanel: return RGB(83, 173, 204);
    case lumen::EntityKind::Window: return RGB(107, 183, 255);
    case lumen::EntityKind::Camera: return kGreen;
    case lumen::EntityKind::LightZone: return kCyan;
    case lumen::EntityKind::Mirror: return RGB(190, 151, 255);
    case lumen::EntityKind::Furniture: return RGB(139, 224, 160);
    case lumen::EntityKind::Articulated: return RGB(255, 137, 184);
    case lumen::EntityKind::Person: return RGB(238, 119, 210);
    }
    return kGreen;
}

lumen::editor_native::GpuViewportFrame buildGpuViewportFrame(
    const RECT& viewport) {
    using lumen::editor_native::GpuVertex;
    using lumen::editor_native::GpuViewportFrame;

    const ProjectionCache& projection = projectionFor(viewport);
    GpuViewportFrame frame;
    frame.viewport = viewport;
    frame.horizontalTangent =
        static_cast<float>(projection.horizontalTangent);
    frame.verticalTangent =
        static_cast<float>(projection.verticalTangent);
    frame.nearM =
        static_cast<float>(projection.camera.nearM);
    frame.farM =
        static_cast<float>(projection.camera.farM);
    frame.triangles.reserve(4096);
    frame.lines.reserve(2048);

    const auto cameraPoint =
        [&](const lumen::Vec3& point) {
            const lumen::Vec3 relative =
                point - projection.camera.position;
            return lumen::Vec3{
                lumen::dot(relative, projection.basis.right),
                lumen::dot(relative, projection.basis.up),
                lumen::dot(relative, projection.basis.forward),
            };
        };
    const auto vertex =
        [](const lumen::Vec3& point, COLORREF color) {
            constexpr float scale = 1.0F / 255.0F;
            return GpuVertex{
                static_cast<float>(point.x),
                static_cast<float>(point.y),
                static_cast<float>(point.z),
                static_cast<float>(GetRValue(color)) * scale,
                static_cast<float>(GetGValue(color)) * scale,
                static_cast<float>(GetBValue(color)) * scale,
                1.0F,
            };
        };
    const auto addCameraTriangle =
        [&](const lumen::Vec3& first,
            const lumen::Vec3& second,
            const lumen::Vec3& third,
            COLORREF color) {
            frame.triangles.push_back(vertex(first, color));
            frame.triangles.push_back(vertex(second, color));
            frame.triangles.push_back(vertex(third, color));
        };
    const auto addWorldTriangle =
        [&](const lumen::Vec3& first,
            const lumen::Vec3& second,
            const lumen::Vec3& third,
            COLORREF color) {
            addCameraTriangle(
                cameraPoint(first),
                cameraPoint(second),
                cameraPoint(third),
                color);
        };
    const auto addWorldPolygon =
        [&](const std::vector<lumen::Vec3>& points,
            COLORREF color) {
            if (points.size() < 3) return;
            for (std::size_t index = 1;
                 index + 1 < points.size(); ++index) {
                addWorldTriangle(
                    points.front(), points[index],
                    points[index + 1], color);
            }
        };
    const auto addWorldStroke =
        [&](lumen::Vec3 first,
            lumen::Vec3 second,
            COLORREF color,
            int width) {
            if (!clipSegmentToProjectionFrustum(
                    viewport, first, second)) {
                return;
            }
            const lumen::Vec3 firstCamera = cameraPoint(first);
            const lumen::Vec3 secondCamera = cameraPoint(second);
            if (width <= 1) {
                frame.lines.push_back(vertex(firstCamera, color));
                frame.lines.push_back(vertex(secondCamera, color));
                return;
            }
            const double firstX =
                firstCamera.x * projection.focal / firstCamera.z;
            const double firstY =
                -firstCamera.y * projection.focal / firstCamera.z;
            const double secondX =
                secondCamera.x * projection.focal / secondCamera.z;
            const double secondY =
                -secondCamera.y * projection.focal / secondCamera.z;
            const double deltaX = secondX - firstX;
            const double deltaY = secondY - firstY;
            const double length =
                std::hypot(deltaX, deltaY);
            if (length <= 1e-8) return;
            const double halfWidth =
                static_cast<double>(width) * 0.5;
            const double offsetX =
                -deltaY / length * halfWidth;
            const double offsetY =
                deltaX / length * halfWidth;
            const auto offsetCamera =
                [&](const lumen::Vec3& point, double sign) {
                    return lumen::Vec3{
                        point.x
                            + sign * offsetX
                                * point.z / projection.focal,
                        point.y
                            - sign * offsetY
                                * point.z / projection.focal,
                        point.z,
                    };
                };
            const lumen::Vec3 firstPositive =
                offsetCamera(firstCamera, 1.0);
            const lumen::Vec3 firstNegative =
                offsetCamera(firstCamera, -1.0);
            const lumen::Vec3 secondPositive =
                offsetCamera(secondCamera, 1.0);
            const lumen::Vec3 secondNegative =
                offsetCamera(secondCamera, -1.0);
            addCameraTriangle(
                firstPositive, secondPositive,
                secondNegative, color);
            addCameraTriangle(
                firstPositive, secondNegative,
                firstNegative, color);
        };

    constexpr double spacing = 1.0;
    constexpr double radius = 32.0;
    constexpr double windowStep = 16.0;
    const lumen::Vec3 camera = projection.camera.position;
    const auto stableCenter = [](double coordinate) {
        return std::floor(coordinate / windowStep) * windowStep;
    };
    const lumen::Vec3 center{
        stableCenter(camera.x),
        stableCenter(camera.y),
        stableCenter(camera.z),
    };
    const auto firstGrid = [](double coordinate) {
        return static_cast<int>(
            std::floor((coordinate - radius) / spacing));
    };
    const auto lastGrid = [](double coordinate) {
        return static_cast<int>(
            std::ceil((coordinate + radius) / spacing));
    };
    const int firstX = firstGrid(center.x);
    const int lastX = lastGrid(center.x);
    const int firstY = firstGrid(center.y);
    const int lastY = lastGrid(center.y);
    const int firstZ = firstGrid(center.z);
    const int lastZ = lastGrid(center.z);
    const double minimumX = firstX * spacing;
    const double maximumX = lastX * spacing;
    const double minimumY = firstY * spacing;
    const double maximumY = lastY * spacing;
    const double minimumZ = firstZ * spacing;
    const double maximumZ = lastZ * spacing;
    for (int x = firstX; x <= lastX; ++x) {
        addWorldStroke(
            {x * spacing, 0.0, minimumZ},
            {x * spacing, 0.0, maximumZ},
            RGB(38, 57, 78), 1);
        addWorldStroke(
            {x * spacing, minimumY, 0.0},
            {x * spacing, maximumY, 0.0},
            RGB(37, 52, 68), 1);
    }
    for (int y = firstY; y <= lastY; ++y) {
        addWorldStroke(
            {minimumX, y * spacing, 0.0},
            {maximumX, y * spacing, 0.0},
            RGB(37, 52, 68), 1);
        addWorldStroke(
            {0.0, y * spacing, minimumZ},
            {0.0, y * spacing, maximumZ},
            RGB(34, 55, 70), 1);
    }
    for (int z = firstZ; z <= lastZ; ++z) {
        addWorldStroke(
            {minimumX, 0.0, z * spacing},
            {maximumX, 0.0, z * spacing},
            RGB(38, 57, 78), 1);
        addWorldStroke(
            {0.0, minimumY, z * spacing},
            {0.0, maximumY, z * spacing},
            RGB(34, 55, 70), 1);
    }
    const double axisExtent = std::max({
        std::abs(center.x),
        std::abs(center.y),
        std::abs(center.z),
    }) + radius;
    addWorldStroke(
        {-axisExtent, 0.0, 0.0},
        {axisExtent, 0.0, 0.0},
        kAxisX, 3);
    addWorldStroke(
        {0.0, -axisExtent, 0.0},
        {0.0, axisExtent, 0.0},
        kAxisY, 3);
    addWorldStroke(
        {0.0, 0.0, -axisExtent},
        {0.0, 0.0, axisExtent},
        kAxisZ, 3);

    const auto snapshot = gApp->store.snapshot();
    for (const auto& [key, cell] : snapshot.world->voxels) {
        if (cell.occupancy < 0.5F) continue;
        const lumen::Vec3 point =
            lumen::voxelBounds(key).center();
        const lumen::Vec3 cameraCenter = cameraPoint(point);
        if (cameraCenter.z < projection.camera.nearM
            || cameraCenter.z > projection.camera.farM) {
            continue;
        }
        const bool selected = gApp->editor.status().selection
            && *gApp->editor.status().selection == voxelId(key);
        const COLORREF color = selected ? kOrange
            : cell.semantic == lumen::SemanticClass::Structure
            ? kCyan : kOrange;
        const int pixelRadius =
            gApp->editor.status().displayMode
                == lumen::DisplayMode::Voxels
            ? std::clamp(
                static_cast<int>(140.0 / cameraCenter.z),
                3, 9)
            : 3;
        const double horizontal =
            static_cast<double>(
                selected ? pixelRadius + 4 : pixelRadius)
            * cameraCenter.z / projection.focal;
        const double vertical = horizontal * 0.5;
        const lumen::Vec3 top =
            cameraCenter + lumen::Vec3{0.0, vertical, 0.0};
        const lumen::Vec3 right =
            cameraCenter + lumen::Vec3{horizontal, 0.0, 0.0};
        const lumen::Vec3 bottom =
            cameraCenter - lumen::Vec3{0.0, vertical, 0.0};
        const lumen::Vec3 left =
            cameraCenter - lumen::Vec3{horizontal, 0.0, 0.0};
        addCameraTriangle(top, right, bottom, color);
        addCameraTriangle(top, bottom, left, color);
    }

    for (const auto& [id, surface] : snapshot.world->surfaces) {
        if (!surface.active || surface.vertices.size() < 3
            || lumen::editorObjectHidden(*snapshot.world, id)) {
            continue;
        }
        const lumen::Vec3 normal =
            lumen::normalized(surface.normal);
        const double signedPlaneDistance = lumen::dot(
            projection.camera.position
                - surface.vertices.front(),
            normal);
        const lumen::Vec3 contactPoint =
            projection.camera.position
            - normal * signedPlaneDistance;
        const bool cameraContact =
            std::abs(signedPlaneDistance) <= 0.3
            && pointInConvexSurface(
                contactPoint, surface, normal);
        if (cameraContact) continue;
        const bool selected =
            entityHasSelectedVertices(id)
            || (gApp->editor.status().selection
                && *gApp->editor.status().selection == id);
        addWorldPolygon(
            surface.vertices, RGB(27, 91, 111));
        for (std::size_t index = 0;
             index < surface.vertices.size(); ++index) {
            addWorldStroke(
                surface.vertices[index],
                surface.vertices[
                    (index + 1) % surface.vertices.size()],
                selected ? kOrange : kCyan,
                selected ? 4 : 2);
        }
    }

    for (const auto& [id, entity] : snapshot.world->entities) {
        if (lumen::editorObjectHidden(*snapshot.world, id)) {
            continue;
        }
        const bool selected =
            gApp->editor.status().selection
            && *gApp->editor.status().selection == id;
        const bool zoneOn =
            entity.kind == lumen::EntityKind::LightZone
            && gApp->visibleZones.contains(id);
        const COLORREF color =
            entity.kind == lumen::EntityKind::LightZone
            ? (zoneOn ? kZoneOn : kZoneOff)
            : entityColor(entity.kind);
        lumen::EditorMesh mesh = meshForEntity(entity);
        if (const auto preview =
                gApp->transformPreviewMeshes.find(id);
            preview != gApp->transformPreviewMeshes.end()) {
            mesh = preview->second;
        }
        if (!meshIntersectsProjectionFrustum(
                viewport, mesh)) {
            continue;
        }
        const int winding = closedMeshWinding(
            mesh, projection.camera.position);
        for (const auto& face : mesh.faces) {
            if (!faceFrontFacing(
                    mesh, face,
                    projection.camera.position,
                    winding)) {
                continue;
            }
            std::vector<lumen::Vec3> vertices;
            vertices.reserve(face.size());
            for (const std::uint16_t index : face) {
                if (index >= mesh.vertices.size()) {
                    vertices.clear();
                    break;
                }
                vertices.push_back(mesh.vertices[index]);
            }
            addWorldPolygon(vertices, shade(color, 0.42));
        }
        for (const auto& edge : mesh.edges) {
            if (edge[0] >= mesh.vertices.size()
                || edge[1] >= mesh.vertices.size()) {
                continue;
            }
            addWorldStroke(
                mesh.vertices[edge[0]],
                mesh.vertices[edge[1]],
                color, selected ? 3 : 2);
        }
    }
    return frame;
}

void drawGpuGridLabels(HDC dc, const RECT& viewport) {
    constexpr double radius = 32.0;
    constexpr double windowStep = 16.0;
    const lumen::Vec3 camera =
        gApp->editor.camera().position;
    const auto stableCenter = [](double coordinate) {
        return std::floor(coordinate / windowStep) * windowStep;
    };
    const lumen::Vec3 center{
        stableCenter(camera.x),
        stableCenter(camera.y),
        stableCenter(camera.z),
    };
    const double axisExtent = std::max({
        std::abs(center.x),
        std::abs(center.y),
        std::abs(center.z),
    }) + radius;
    const auto xLabel =
        project({axisExtent, 0.0, 0.0}, viewport);
    const auto yLabel =
        project({0.0, axisExtent, 0.0}, viewport);
    const auto zLabel =
        project({0.0, 0.0, axisExtent}, viewport);
    if (xLabel) {
        text(
            dc, xLabel->screen.x + 6,
            xLabel->screen.y,
            "X", kAxisX, 14, FW_BOLD);
    }
    if (yLabel) {
        text(
            dc, yLabel->screen.x + 6,
            yLabel->screen.y,
            "Y", kAxisY, 14, FW_BOLD);
    }
    if (zLabel) {
        text(
            dc, zLabel->screen.x + 6,
            zLabel->screen.y,
            "Z", kAxisZ, 14, FW_BOLD);
    }
}

void drawWorld(
    HDC dc,
    const RECT& viewport,
    bool gpuBase = false) {
    const auto snapshot = gApp->store.snapshot();
    if (!gpuBase) {
        for (const auto& [key, cell] : snapshot.world->voxels) {
            if (cell.occupancy < 0.5F) continue;
            const lumen::Aabb bounds = lumen::voxelBounds(key);
            const auto point = project(bounds.center(), viewport);
            if (!point) continue;
            const bool selected = gApp->editor.status().selection
                && *gApp->editor.status().selection == voxelId(key);
            const COLORREF color = selected ? kOrange
                : cell.semantic == lumen::SemanticClass::Structure
                ? kCyan : kOrange;
            if (gApp->editor.status().displayMode
                == lumen::DisplayMode::Voxels) {
                const int radius = std::clamp(
                    static_cast<int>(140.0 / point->depth), 3, 9);
                drawDiamond(
                    dc, point->screen,
                    selected ? radius + 4 : radius, color);
            } else {
                HBRUSH brush = gdiResources().brush(color);
                HGDIOBJ oldBrush = SelectObject(dc, brush);
                Ellipse(
                    dc, point->screen.x - 3,
                    point->screen.y - 3,
                    point->screen.x + 4,
                    point->screen.y + 4);
                SelectObject(dc, oldBrush);
            }
        }
    }

    // The working grid is background geometry. Opaque authored faces cover it
    // just as they cover other objects.
    if (gpuBase) drawGpuGridLabels(dc, viewport);
    else drawGrid(dc, viewport);

    struct SurfaceDraw {
        std::string id;
        std::vector<POINT> points;
        bool hidden{};
        bool cameraContact{};
        bool selected{};
        bool locked{};
        std::size_t owner{};
    };
    struct EntityDraw {
        std::string id;
        lumen::EntityKind kind{lumen::EntityKind::Furniture};
        std::string editorType;
        lumen::EditorMesh mesh;
        lumen::Aabb bounds;
        std::optional<ProjectedPoint> center;
        COLORREF color{};
        bool hidden{};
        bool selected{};
        bool zoneOn{};
        std::size_t owner{};
    };

    static DepthCanvas depthCanvas;
    if (!gpuBase) depthCanvas.begin(dc, viewport);
    std::size_t nextOwner = 1;
    std::vector<SurfaceDraw> surfaceDraws;
    std::vector<EntityDraw> entityDraws;

    for (const auto& [id, surface] : snapshot.world->surfaces) {
        if (!surface.active || surface.vertices.size() < 3) continue;
        const bool hidden =
            lumen::editorObjectHidden(*snapshot.world, id);
        const std::vector<lumen::Vec3> clipped =
            clipPolygonToProjectionFrustum(
                viewport, surface.vertices);
        std::vector<POINT> points;
        points.reserve(clipped.size());
        for (const lumen::Vec3& vertex : clipped) {
            if (const auto projected = project(vertex, viewport)) {
                points.push_back(projected->screen);
            }
        }
        if (points.size() < 3) continue;

        const lumen::Vec3 normal = lumen::normalized(surface.normal);
        const lumen::Vec3 cameraPosition = gApp->editor.camera().position;
        const double signedPlaneDistance = lumen::dot(
            cameraPosition - surface.vertices.front(), normal);
        const lumen::Vec3 contactPoint =
            cameraPosition - normal * signedPlaneDistance;
        const bool cameraContact =
            std::abs(signedPlaneDistance) <= 0.3
            && pointInConvexSurface(contactPoint, surface, normal);
        const bool selected = !hidden
            && (entityHasSelectedVertices(id)
                || (gApp->editor.status().selection
                    && *gApp->editor.status().selection == id));
        const std::size_t owner = nextOwner++;
        surfaceDraws.push_back({
            id, std::move(points), hidden, cameraContact,
            selected, surface.locked, owner,
        });
        if (hidden || cameraContact) continue;
        if (!gpuBase) {
            if (depthCanvas.valid()) {
                depthCanvas.fillWorldPolygon(
                    surface.vertices, RGB(27, 91, 111), owner);
                for (std::size_t index = 0;
                     index < surface.vertices.size(); ++index) {
                    depthCanvas.drawWorldLine(
                        surface.vertices[index],
                        surface.vertices[
                            (index + 1) % surface.vertices.size()],
                        selected ? kOrange : kCyan,
                        selected ? 4 : 2,
                        owner);
                }
            } else {
                translucentPolygon(
                    dc, surfaceDraws.back().points,
                    RGB(27, 91, 111), static_cast<BYTE>(255));
            }
        }
    }

    for (const auto& [id, entity] : snapshot.world->entities) {
        const bool hidden =
            lumen::editorObjectHidden(*snapshot.world, id);
        const lumen::Aabb bounds = boundsForEntityDisplay(entity);
        const bool selected = !hidden
            && gApp->editor.status().selection
            && *gApp->editor.status().selection == id;
        const bool zoneOn =
            entity.kind == lumen::EntityKind::LightZone
            && gApp->visibleZones.contains(id);
        const COLORREF color = entity.kind == lumen::EntityKind::LightZone
            ? (zoneOn ? kZoneOn : kZoneOff)
            : entityColor(entity.kind);
        lumen::EditorMesh mesh;
        if (!gpuBase || hidden || selected) {
            mesh = meshForEntity(entity);
            if (const auto preview =
                    gApp->transformPreviewMeshes.find(id);
                preview != gApp->transformPreviewMeshes.end()) {
                mesh = preview->second;
            }
        }
        const std::size_t owner = nextOwner++;
        entityDraws.push_back({
            id, entity.kind, entity.editorType, std::move(mesh), bounds,
            project(bounds.center(), viewport), color,
            hidden, selected, zoneOn, owner,
        });
        if (hidden || gpuBase) continue;
        const lumen::EditorMesh& renderMesh =
            entityDraws.back().mesh;
        if (!meshIntersectsProjectionFrustum(
                viewport, renderMesh)) {
            continue;
        }
        if (!gpuBase) {
            if (depthCanvas.valid()) {
                const int winding = closedMeshWinding(
                    renderMesh, gApp->editor.camera().position);
                for (const auto& face : renderMesh.faces) {
                    if (!faceFrontFacing(
                            renderMesh, face,
                            gApp->editor.camera().position,
                            winding)) {
                        continue;
                    }
                    std::vector<lumen::Vec3> vertices;
                    vertices.reserve(face.size());
                    for (const std::uint16_t index : face) {
                        if (index >= renderMesh.vertices.size()) {
                            vertices.clear();
                            break;
                        }
                        vertices.push_back(
                            renderMesh.vertices[index]);
                    }
                    depthCanvas.fillWorldPolygon(
                        vertices, shade(color, 0.42), owner);
                }
                for (const auto& edge : renderMesh.edges) {
                    if (edge[0] >= renderMesh.vertices.size()
                        || edge[1] >= renderMesh.vertices.size()) {
                        continue;
                    }
                    depthCanvas.drawWorldLine(
                        renderMesh.vertices[edge[0]],
                        renderMesh.vertices[edge[1]],
                        color, selected ? 3 : 2, owner);
                }
            } else {
                drawTranslucentMeshFaces(
                    dc, renderMesh, viewport, color,
                    static_cast<BYTE>(255), 0.42);
            }
        }
    }

    if (!gpuBase) depthCanvas.present();

    for (const SurfaceDraw& surface : surfaceDraws) {
        if (surface.hidden || surface.cameraContact) {
            translucentPolygon(
                dc, surface.points,
                surface.hidden ? RGB(76, 100, 111)
                               : RGB(76, 151, 162),
                surface.hidden ? static_cast<BYTE>(42)
                               : static_cast<BYTE>(58));
            HPEN pen = gdiResources().pen(
                surface.hidden ? kMuted : kGreen,
                surface.cameraContact ? 3 : 2);
            HGDIOBJ oldPen = SelectObject(dc, pen);
            Polyline(
                dc, surface.points.data(),
                static_cast<int>(surface.points.size()));
            line(
                dc,
                surface.points.back().x, surface.points.back().y,
                surface.points.front().x, surface.points.front().y,
                surface.hidden ? kMuted : kGreen,
                surface.cameraContact ? 3 : 2);
            SelectObject(dc, oldPen);
        }
        if (surface.cameraContact) {
            LONG labelX = 0;
            LONG labelY = 0;
            for (const POINT& point : surface.points) {
                labelX += point.x;
                labelY += point.y;
            }
            labelX /= static_cast<LONG>(surface.points.size());
            labelY /= static_cast<LONG>(surface.points.size());
            labelX = std::clamp(
                labelX, viewport.left + 18L, viewport.right - 230L);
            labelY = std::clamp(
                labelY, viewport.top + 18L, viewport.bottom - 30L);
            text(
                dc, labelX + 12, labelY + 12,
                "CAMERA CONTACT / TRANSPARENT",
                kGreen, 12, FW_SEMIBOLD);
        } else if (surface.selected && surface.locked) {
            text(
                dc,
                surface.points.front().x + 12,
                surface.points.front().y + 12,
                "LOCKED SURFACE / ALT+LMB SELECT THROUGH",
                kOrange, 12, FW_SEMIBOLD);
        }
    }

    if (gApp->editor.status().selection) {
        const auto selected = snapshot.world->entities.find(
            *gApp->editor.status().selection);
        if (selected != snapshot.world->entities.end()
            && selected->second.kind == lumen::EntityKind::Person
            && selected->second.personPath) {
            const lumen::SpatialEntity& person = selected->second;
            const lumen::Aabb base = person.currentBounds();
            const lumen::Vec3 anchor{
                base.center().x, base.min.y, base.center().z,
            };
            const auto& keyframes = person.personPath->keyframes;
            for (std::size_t index = 0; index < keyframes.size(); ++index) {
                const lumen::Vec3 point =
                    anchor + keyframes[index].positionOffset;
                if (index > 0) {
                    line3d(
                        dc,
                        anchor + keyframes[index - 1].positionOffset,
                        point, viewport, kOrange, 2);
                }
                line3d(
                    dc, point,
                    point + keyframes[index].gazeDirection * 0.65,
                    viewport, kCyan, 2);
                if (const auto marker = project(point, viewport)) {
                    drawDiamond(dc, marker->screen, 6, kOrange);
                    text(
                        dc, marker->screen.x + 8,
                        marker->screen.y - 16,
                        std::to_string(index + 1) + " / "
                            + std::to_string(
                                keyframes[index].atNs / 1'000'000)
                            + " ms",
                        kOrange, 10, FW_BOLD);
                }
            }
        }
    }

    for (const EntityDraw& draw : entityDraws) {
        if (draw.hidden) {
            drawTranslucentMeshFaces(
                dc, draw.mesh, viewport, draw.color);
            drawEditableMesh(
                dc, draw.mesh, viewport,
                kMuted, false, draw.id);
        } else {
            // Base edges are already depth-tested by the active viewport
            // renderer. Selection handles remain an editor overlay.
            drawEditableMesh(
                dc, draw.mesh, viewport,
                draw.color, draw.selected, draw.id, false);
        }
        if (draw.center
            && (draw.hidden
                || gpuBase
                || depthCanvas.owns(*draw.center, draw.owner))) {
            drawDiamond(
                dc, draw.center->screen,
                draw.selected ? 7 : draw.hidden ? 3 : 4,
                draw.hidden ? kMuted : draw.color);
            std::string label = draw.editorType.empty()
                ? draw.id : draw.editorType + " / " + draw.id;
            if (draw.kind == lumen::EntityKind::LightZone) {
                label += draw.zoneOn ? " / LIGHT ON" : " / OFF";
            }
            text(
                dc,
                draw.center->screen.x + 10,
                draw.center->screen.y - 17,
                label, draw.selected ? kText : kMuted, 13,
                draw.selected ? FW_BOLD : FW_SEMIBOLD);
        }
        if (!draw.hidden && draw.kind == lumen::EntityKind::Person) {
            const lumen::Vec3 head{
                draw.bounds.center().x,
                draw.bounds.max.y - 0.12,
                draw.bounds.center().z,
            };
            if (const auto lines =
                    gApp->directSightLines.find(draw.id);
                lines != gApp->directSightLines.end()) {
                for (const auto& [zoneId, target] : lines->second) {
                    static_cast<void>(zoneId);
                    line3d(
                        dc, head, target, viewport,
                        kZoneOn, 3);
                }
            }
        }
    }

    if (gApp->snapStage != SnapStage::Inactive) {
        for (const auto& [id, entity] : snapshot.world->entities) {
            if (lumen::editorObjectHidden(*snapshot.world, id)) continue;
            const lumen::EditorMesh mesh = meshForEntity(entity);
            for (std::size_t index = 0;
                 index < mesh.vertices.size(); ++index) {
                const auto projected = project(mesh.vertices[index], viewport);
                if (!projected) continue;
                const bool from = gApp->snapFrom
                    && gApp->snapFrom->first == id
                    && gApp->snapFrom->second == index;
                drawDiamond(
                    dc, projected->screen, from ? 10 : 6,
                    from ? kOrange : kGreen);
                if (from) {
                    text(dc, projected->screen.x + 10,
                         projected->screen.y - 17,
                         "FROM", kOrange, 11, FW_BOLD);
                }
            }
        }
        text(dc, viewport.left + 22, viewport.top + 20,
             gApp->snapStage == SnapStage::PickFrom
                 ? "SNAP / PICK FROM VERTEX"
                 : "SNAP / PICK TO VERTEX",
             kGreen, 14, FW_BOLD);
    } else if (gApp->editor.status().tool == lumen::EditorTool::Select) {
        const auto pivot = selectedVertexPivot();
        if (pivot) drawTransformGizmo(dc, viewport, *pivot);
    }

    if (gApp->leftDragging && !gApp->gizmoDragging
        && !gApp->previewMesh.vertices.empty()) {
        drawEditableMesh(dc, gApp->previewMesh, viewport, kGreen, true);
    }

    if (gApp->leftDragging
        && gApp->editor.status().tool == lumen::EditorTool::Knife) {
        line(
            dc,
            gApp->knifeStartScreen.x, gApp->knifeStartScreen.y,
            gApp->knifeCurrentScreen.x, gApp->knifeCurrentScreen.y,
            kOrange, 2);
        text(
            dc, gApp->knifeCurrentScreen.x + 10,
            gApp->knifeCurrentScreen.y + 8,
            "KNIFE CUT", kOrange, 11, FW_BOLD);
    }

    if (gApp->mouseInViewport
        && !gApp->rotatingView
        && !gApp->leftDragging
        && gApp->snapStage == SnapStage::Inactive) {
        const auto point = mouseGroundPoint(viewport, gApp->mouse);
        if (point) {
            COLORREF color = kCyan;
            std::string label = "SELECT";
            const lumen::EditorTool tool = gApp->editor.status().tool;
            if (tool == lumen::EditorTool::Add) {
                color = kGreen;
                label = "DRAG " + lumen::toString(
                    gApp->editor.status().primitive);
            } else if (tool == lumen::EditorTool::Erase) {
                color = RGB(255, 103, 120);
                label = "ERASE EXACT VOXEL";
            } else if (tool == lumen::EditorTool::Paint) {
                color = kOrange;
                label = "PAINT VOXEL";
            } else if (tool == lumen::EditorTool::Components) {
                color = kOrange;
                label = "DRAG " + lumen::toString(
                    gApp->editor.status().componentPreset);
            } else if (tool == lumen::EditorTool::Zones) {
                label = "DRAG ZONE BOX";
            } else if (tool == lumen::EditorTool::Knife) {
                color = kOrange;
                label = "DRAG CUT LINE";
            } else if (tool == lumen::EditorTool::Path) {
                color = kOrange;
                label = "APPEND TIMED WAYPOINT";
            } else {
                label = "SELECT " + lumen::toString(
                    gApp->editor.status().selectionMode);
            }
            const double radius = std::max(0.08, gApp->editor.status().brushSizeM * 0.5);
            line3d(dc, *point + lumen::Vec3{-radius, 0.01, 0.0},
                   *point + lumen::Vec3{radius, 0.01, 0.0}, viewport, color, 3);
            line3d(dc, *point + lumen::Vec3{0.0, 0.01, -radius},
                   *point + lumen::Vec3{0.0, 0.01, radius}, viewport, color, 3);
            const auto cursor = project(*point, viewport);
            if (cursor) {
                text(dc, cursor->screen.x + 12, cursor->screen.y + 10,
                     label + " / LEFT CLICK", color, 12, FW_SEMIBOLD);
            }
        }
    }
}

void drawToolbar(HDC dc) {
    RECT top{0, 0, gApp->width, 58};
    fill(dc, top, RGB(13, 21, 34));
    text(dc, 22, 16, "LIGHT ENGINE", kText, 20, FW_BOLD);
    text(dc, 165, 18, "CREATIVE EDITOR", kMuted, 13, FW_SEMIBOLD);
    const char* tools[] = {
        "1 SELECT", "2 ADD", "3 ERASE", "4 PAINT",
        "5 COMP", "6 ZONE", "7 KNIFE", "8 PATH"};
    const int available =
        std::max(448, gApp->width - inspectorWidth() - 302);
    const int buttonWidth = std::clamp(available / 8, 56, 104);
    int x = 310;
    for (int index = 0; index < 8; ++index) {
        const bool active = static_cast<int>(gApp->editor.status().tool) == index;
        if (active) {
            RECT button{x - 8, 8, x + buttonWidth - 8, 50};
            fill(dc, button, RGB(24, 57, 73));
            line(dc, button.left, button.bottom - 2, button.right,
                 button.bottom - 2, kCyan, 2);
        }
        text(dc, x, 20, tools[index], active ? kText : kMuted,
             12, active ? FW_BOLD : FW_SEMIBOLD);
        x += buttonWidth;
    }
}

void drawChoiceButton(
    HDC dc,
    const RECT& rectangle,
    const std::string& label,
    bool active) {
    fill(dc, rectangle, active ? RGB(31, 73, 91) : RGB(14, 23, 37));
    HPEN pen = gdiResources().pen(active ? kCyan : kLine, 1);
    HGDIOBJ oldPen = SelectObject(dc, pen);
    HGDIOBJ oldBrush = SelectObject(dc, GetStockObject(NULL_BRUSH));
    Rectangle(dc, rectangle.left, rectangle.top, rectangle.right, rectangle.bottom);
    SelectObject(dc, oldBrush);
    SelectObject(dc, oldPen);
    text(dc, rectangle.left + 8, rectangle.top + 8, label,
         active ? kText : kMuted, 11, active ? FW_BOLD : FW_SEMIBOLD);
}

RECT inspectorTabRect(int panelLeft, std::size_t index) {
    constexpr int gap = 5;
    constexpr int width = 82;
    const int left =
        panelLeft + 18 + static_cast<int>(index) * (width + gap);
    return {left, 65, left + width, 91};
}

const char* inspectorTabLabel(InspectorTab tab) {
    switch (tab) {
    case InspectorTab::Tools: return "TOOLS";
    case InspectorTab::Outliner: return "OUTLINER";
    case InspectorTab::Options: return "OPTIONS";
    }
    return "TOOLS";
}

struct PromptState {
    HWND edit{};
    bool done{};
    bool accepted{};
    std::string value;
};

LRESULT CALLBACK promptProcedure(
    HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
    PromptState* state = reinterpret_cast<PromptState*>(
        GetWindowLongPtr(window, GWLP_USERDATA));
    if (message == WM_NCCREATE) {
        const auto* create =
            reinterpret_cast<CREATESTRUCT*>(lParam);
        state = static_cast<PromptState*>(create->lpCreateParams);
        SetWindowLongPtr(
            window, GWLP_USERDATA,
            reinterpret_cast<LONG_PTR>(state));
    }
    if (!state) {
        return DefWindowProc(window, message, wParam, lParam);
    }
    switch (message) {
    case WM_COMMAND:
        if (LOWORD(wParam) == IDOK) {
            const int length = GetWindowTextLengthA(state->edit);
            std::string value(
                static_cast<std::size_t>(std::max(0, length)), '\0');
            GetWindowTextA(
                state->edit, value.data(), length + 1);
            const auto first = value.find_first_not_of(" \t\r\n");
            const auto last = value.find_last_not_of(" \t\r\n");
            state->value = first == std::string::npos
                ? std::string{}
                : value.substr(first, last - first + 1);
            state->accepted = !state->value.empty()
                && state->value.find('/') == std::string::npos;
            if (state->accepted) DestroyWindow(window);
            else MessageBeep(MB_ICONWARNING);
            return 0;
        }
        if (LOWORD(wParam) == IDCANCEL) {
            DestroyWindow(window);
            return 0;
        }
        break;
    case WM_CLOSE:
        DestroyWindow(window);
        return 0;
    case WM_NCDESTROY:
        state->done = true;
        return 0;
    default:
        break;
    }
    return DefWindowProc(window, message, wParam, lParam);
}

std::optional<std::string> promptForName(
    HWND owner,
    const char* title,
    const char* label,
    const std::string& initial = {}) {
    static bool registered{};
    if (!registered) {
        WNDCLASSA windowClass{};
        windowClass.lpfnWndProc = promptProcedure;
        windowClass.hInstance =
            reinterpret_cast<HINSTANCE>(
                GetWindowLongPtr(owner, GWLP_HINSTANCE));
        windowClass.lpszClassName = "LightEngineNamePrompt";
        windowClass.hCursor = LoadCursor(nullptr, IDC_ARROW);
        windowClass.hbrBackground =
            reinterpret_cast<HBRUSH>(COLOR_WINDOW + 1);
        if (!RegisterClassA(&windowClass)
            && GetLastError() != ERROR_CLASS_ALREADY_EXISTS) {
            return std::nullopt;
        }
        registered = true;
    }
    PromptState state;
    RECT ownerRect{};
    GetWindowRect(owner, &ownerRect);
    constexpr int promptWidth = 430;
    constexpr int promptHeight = 170;
    const int x = ownerRect.left
        + ((ownerRect.right - ownerRect.left) - promptWidth) / 2;
    const int y = ownerRect.top
        + ((ownerRect.bottom - ownerRect.top) - promptHeight) / 2;
    HWND prompt = CreateWindowExA(
        WS_EX_DLGMODALFRAME,
        "LightEngineNamePrompt", title,
        WS_CAPTION | WS_SYSMENU | WS_POPUP,
        x, y, promptWidth, promptHeight,
        owner, nullptr,
        reinterpret_cast<HINSTANCE>(
            GetWindowLongPtr(owner, GWLP_HINSTANCE)),
        &state);
    if (!prompt) return std::nullopt;
    CreateWindowExA(
        0, "STATIC", label,
        WS_CHILD | WS_VISIBLE,
        18, 18, 390, 22,
        prompt, nullptr, nullptr, nullptr);
    state.edit = CreateWindowExA(
        WS_EX_CLIENTEDGE, "EDIT", initial.c_str(),
        WS_CHILD | WS_VISIBLE | WS_TABSTOP | ES_AUTOHSCROLL,
        18, 45, 390, 28,
        prompt, reinterpret_cast<HMENU>(1001), nullptr, nullptr);
    CreateWindowExA(
        0, "BUTTON", "OK",
        WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_DEFPUSHBUTTON,
        235, 92, 80, 28,
        prompt, reinterpret_cast<HMENU>(IDOK), nullptr, nullptr);
    CreateWindowExA(
        0, "BUTTON", "Cancel",
        WS_CHILD | WS_VISIBLE | WS_TABSTOP,
        328, 92, 80, 28,
        prompt, reinterpret_cast<HMENU>(IDCANCEL), nullptr, nullptr);
    SendMessage(
        state.edit, EM_SETSEL, 0,
        static_cast<LPARAM>(-1));
    EnableWindow(owner, FALSE);
    ShowWindow(prompt, SW_SHOW);
    SetForegroundWindow(prompt);
    SetFocus(state.edit);
    MSG message{};
    while (!state.done && GetMessage(&message, nullptr, 0, 0) > 0) {
        if (!IsDialogMessage(prompt, &message)) {
            TranslateMessage(&message);
            DispatchMessage(&message);
        }
    }
    EnableWindow(owner, TRUE);
    SetForegroundWindow(owner);
    return state.accepted
        ? std::optional<std::string>{state.value}
        : std::nullopt;
}

enum class OutlinerRowKind { Section, Collection, Object };

struct OutlinerRow {
    OutlinerRowKind kind{OutlinerRowKind::Object};
    std::string id;
    std::string label;
    int depth{};
    bool hidden{};
    bool expanded{};
    RECT bounds{};
};

std::string collectionParent(const std::string& path) {
    const std::size_t separator = path.rfind('/');
    return separator == std::string::npos
        ? std::string{} : path.substr(0, separator);
}

std::string collectionLeaf(const std::string& path) {
    const std::size_t separator = path.rfind('/');
    return separator == std::string::npos
        ? path : path.substr(separator + 1);
}

std::vector<OutlinerRow> outlinerRows(int panelLeft) {
    const auto snapshot = gApp->store.snapshot();
    const int panelRight = gApp->width;
    std::vector<std::string> objectIds;
    objectIds.reserve(
        snapshot.world->entities.size()
        + snapshot.world->surfaces.size());
    for (const auto& [id, entity] : snapshot.world->entities) {
        static_cast<void>(entity);
        objectIds.push_back(id);
    }
    for (const auto& [id, surface] : snapshot.world->surfaces) {
        static_cast<void>(surface);
        objectIds.push_back(id);
    }
    std::sort(objectIds.begin(), objectIds.end());

    std::vector<OutlinerRow> rows;
    int y = 224 - gApp->outlinerScroll;
    const auto append = [&](OutlinerRow row) {
        row.bounds = {
            panelLeft + 14, y, panelRight - 14, y + 23};
        y += 24;
        rows.push_back(std::move(row));
    };
    const bool hasHidden = std::any_of(
        objectIds.begin(), objectIds.end(),
        [&](const std::string& id) {
            return lumen::editorObjectHidden(
                *snapshot.world, id);
        });
    if (hasHidden) {
        append({
            OutlinerRowKind::Section, {}, "HIDDEN OBJECTS",
            0, false, true, {},
        });
        for (const std::string& id : objectIds) {
            if (lumen::editorObjectHidden(*snapshot.world, id)) {
                const std::string collection =
                    lumen::editorObjectCollection(
                        *snapshot.world, id);
                append({
                    OutlinerRowKind::Object, id,
                    (collection.empty() ? std::string{"Scene"}
                                        : collection)
                        + '/' + id,
                    0, true, false, {},
                });
            }
        }
    }
    append({
        OutlinerRowKind::Section, {}, "SCENE COLLECTION",
        0, false, true, {},
    });
    for (const std::string& id : objectIds) {
        if (lumen::editorObjectCollection(
                *snapshot.world, id).empty()) {
            append({
                OutlinerRowKind::Object, id, id,
                0,
                lumen::editorObjectHidden(*snapshot.world, id),
                false, {},
            });
        }
    }

    const std::set<std::string> collections =
        lumen::editorCollections(*snapshot.world);
    std::map<std::string, std::vector<std::string>> children;
    for (const std::string& path : collections) {
        children[collectionParent(path)].push_back(path);
    }
    const auto appendCollection = [&](const std::string& path,
                                      int depth,
                                      const auto& self) -> void {
        const bool expanded =
            !gApp->collapsedCollections.contains(path);
        append({
            OutlinerRowKind::Collection,
            path,
            collectionLeaf(path),
            depth,
            false,
            expanded,
            {},
        });
        if (!expanded) return;
        for (const std::string& id : objectIds) {
            if (lumen::editorObjectCollection(
                    *snapshot.world, id) == path) {
                append({
                    OutlinerRowKind::Object, id, id,
                    depth + 1,
                    lumen::editorObjectHidden(*snapshot.world, id),
                    false, {},
                });
            }
        }
        for (const std::string& child : children[path]) {
            self(child, depth + 1, self);
        }
    };
    for (const std::string& root : children[std::string{}]) {
        appendCollection(root, 0, appendCollection);
    }
    return rows;
}

enum class PaletteAction {
    PrimitiveBox,
    PrimitiveWall,
    PrimitiveSlab,
    PrimitiveSphere,
    PrimitiveCylinder,
    PrimitiveCone,
    ComponentDoor,
    ComponentSlide,
    ComponentWindow,
    ComponentMirror,
    ComponentFurniture,
    ComponentCamera,
    ComponentPerson,
    SelectObject,
    SelectVertex,
    SelectEdge,
    SelectFace,
    TransformMove,
    TransformRotate,
    TransformScale,
    Snap,
    SnapAxisX,
    SnapAxisY,
    SnapAxisZ,
    ExtrudeFace,
    Knife,
    PathLoop,
    PathClear,
    PathTime,
    PathPosition,
    PathGaze,
    PathDeleteLast,
    ZoneCreate,
    ZoneEdit,
};

struct PaletteItem {
    PaletteAction action;
    std::string label;
    bool active{};
};

bool hasEditableSelection() {
    const auto& status = gApp->editor.status();
    return !status.selectedVertexRefs.empty();
}

bool canExtrudeSelection() {
    const auto& status = gApp->editor.status();
    return hasEditableSelection()
        && status.selectionMode == lumen::EditorSelectionMode::Face
        && status.selectedElement.has_value();
}

bool canDeleteObjectSelection() {
    const auto& status = gApp->editor.status();
    if (!status.selection
        || status.selectionMode != lumen::EditorSelectionMode::Object) {
        return false;
    }
    const auto snapshot = gApp->store.snapshot();
    if (const auto entity =
            snapshot.world->entities.find(*status.selection);
        entity != snapshot.world->entities.end()) {
        return !entity->second.locked;
    }
    if (const auto surface =
            snapshot.world->surfaces.find(*status.selection);
        surface != snapshot.world->surfaces.end()) {
        return !surface->second.locked;
    }
    return status.selection->starts_with("voxel:");
}

std::vector<PaletteItem> paletteItems() {
    const lumen::EditorStatus& status = gApp->editor.status();
    if (status.tool == lumen::EditorTool::Add) {
        return {
            {PaletteAction::PrimitiveBox, "BOX",
             status.primitive == lumen::EditorPrimitive::Box},
            {PaletteAction::PrimitiveWall, "WALL",
             status.primitive == lumen::EditorPrimitive::Wall},
            {PaletteAction::PrimitiveSlab, "SLAB",
             status.primitive == lumen::EditorPrimitive::Slab},
            {PaletteAction::PrimitiveSphere, "SPHERE",
             status.primitive == lumen::EditorPrimitive::Sphere},
            {PaletteAction::PrimitiveCylinder, "CYLINDER",
             status.primitive == lumen::EditorPrimitive::Cylinder},
            {PaletteAction::PrimitiveCone, "CONE",
             status.primitive == lumen::EditorPrimitive::Cone},
        };
    }
    if (status.tool == lumen::EditorTool::Components) {
        return {
            {PaletteAction::ComponentDoor, "DOOR",
             status.componentPreset == lumen::ComponentPreset::HingedDoor},
            {PaletteAction::ComponentSlide, "SLIDE",
             status.componentPreset == lumen::ComponentPreset::SlidingDoor},
            {PaletteAction::ComponentWindow, "WINDOW",
             status.componentPreset == lumen::ComponentPreset::Window},
            {PaletteAction::ComponentMirror, "MIRROR",
             status.componentPreset == lumen::ComponentPreset::Mirror},
            {PaletteAction::ComponentFurniture, "FURN",
             status.componentPreset == lumen::ComponentPreset::Furniture},
            {PaletteAction::ComponentCamera, "CAMERA",
             status.componentPreset == lumen::ComponentPreset::Camera},
            {PaletteAction::ComponentPerson, "PERSON",
             status.componentPreset == lumen::ComponentPreset::Person},
        };
    }
    if (status.tool == lumen::EditorTool::Zones) {
        return {
            {PaletteAction::ZoneCreate, "CREATE BOX", true},
            {PaletteAction::ZoneEdit, "EDIT SELECTED", false},
        };
    }
    if (status.tool == lumen::EditorTool::Knife) {
        return {
            {PaletteAction::Knife, "KNIFE ACTIVE", true},
            {PaletteAction::SelectObject, "BACK SELECT", false},
        };
    }
    if (status.tool == lumen::EditorTool::Path) {
        bool hasPath = false;
        bool loops = false;
        if (status.selection) {
            const auto snapshot = gApp->store.snapshot();
            const auto found =
                snapshot.world->entities.find(*status.selection);
            hasPath = found != snapshot.world->entities.end()
                && found->second.personPath.has_value();
            loops = hasPath && found->second.personPath->loop;
        }
        return {
            {PaletteAction::PathLoop,
             loops ? "LOOP ON" : "HOLD END", loops},
            {PaletteAction::PathClear, "CLEAR PATH", false},
            {PaletteAction::PathTime, "EDIT TIME", false},
            {PaletteAction::PathPosition, "EDIT POS", false},
            {PaletteAction::PathGaze, "EDIT GAZE", false},
            {PaletteAction::PathDeleteLast, "DELETE LAST", false},
        };
    }
    if (status.tool != lumen::EditorTool::Select) {
        return {};
    }
    if (gApp->snapStage != SnapStage::Inactive) {
        return {
            {PaletteAction::SnapAxisX, "X AXIS",
             status.snapAxes[0]},
            {PaletteAction::SnapAxisY, "Y AXIS",
             status.snapAxes[1]},
            {PaletteAction::SnapAxisZ, "Z AXIS",
             status.snapAxes[2]},
            {PaletteAction::Snap, "CANCEL", true},
        };
    }

    std::vector<PaletteItem> items{
        {PaletteAction::SelectObject, "OBJECT",
         status.selectionMode == lumen::EditorSelectionMode::Object},
        {PaletteAction::SelectVertex, "VERTEX",
         status.selectionMode == lumen::EditorSelectionMode::Vertex},
        {PaletteAction::SelectEdge, "EDGE",
         status.selectionMode == lumen::EditorSelectionMode::Edge},
        {PaletteAction::SelectFace, "FACE",
         status.selectionMode == lumen::EditorSelectionMode::Face},
    };
    if (hasEditableSelection()) {
        items.insert(items.end(), {
            {PaletteAction::TransformMove, "MOVE",
             gApp->transformMode == TransformMode::Translate},
            {PaletteAction::TransformRotate, "ROTATE",
             gApp->transformMode == TransformMode::Rotate},
            {PaletteAction::TransformScale, "SCALE",
             gApp->transformMode == TransformMode::Scale},
            {PaletteAction::Snap,
             gApp->snapStage == SnapStage::Inactive ? "SNAP" : "CANCEL",
             gApp->snapStage != SnapStage::Inactive},
        });
        if (canExtrudeSelection()) {
            items.push_back({
                PaletteAction::ExtrudeFace, "+ FACE", false});
        }
        if (status.selection) {
            items.push_back({
                PaletteAction::Knife, "KNIFE", false});
        }
    }
    return items;
}

RECT paletteItemRect(int panelLeft, std::size_t index) {
    constexpr int columns = 3;
    constexpr int columnStep = 82;
    constexpr int rowStep = 34;
    const int column = static_cast<int>(index % columns);
    const int row = static_cast<int>(index / columns);
    return {
        panelLeft + 18 + column * columnStep,
        318 + row * rowStep,
        panelLeft + 92 + column * columnStep,
        346 + row * rowStep,
    };
}

bool pointInRectangle(const POINT& point, const RECT& rectangle) {
    return point.x >= rectangle.left && point.x < rectangle.right
        && point.y >= rectangle.top && point.y < rectangle.bottom;
}

std::vector<std::string> contextualKeyLegend() {
    std::vector<std::string> keys{
        "1-7 TOOLS          ` VIEW MODE",
        "WASD+QE FLY        SHIFT/CTRL SPEED",
        "MMB ORBIT          WHEEL FOV",
        "P PLAY/PAUSE",
    };
    if (gApp->store.canUndo() || gApp->store.canRedo()) {
        keys.push_back("CTRL+Z/Y           UNDO / REDO");
    }
    switch (gApp->editor.status().tool) {
    case lumen::EditorTool::Select:
        if (gApp->snapStage == SnapStage::PickFrom) {
            keys.push_back("LMB VERTEX         CHOOSE SNAP FROM");
            keys.push_back("WASD+QE            MOVE WHILE SNAPPING");
            keys.push_back("X/Y/Z OPTIONS      CONSTRAIN AXES");
            keys.push_back("RMB / ESC          CANCEL SNAP");
            break;
        }
        if (gApp->snapStage == SnapStage::PickTo) {
            keys.push_back("LMB VERTEX         CHOOSE SNAP TO");
            keys.push_back("WASD+QE            MOVE WHILE SNAPPING");
            keys.push_back("X/Y/Z OPTIONS      CONSTRAIN AXES");
            keys.push_back("RMB / ESC          CANCEL SNAP");
            break;
        }
        keys.insert(keys.end(), {
            "LMB                PICK / TOGGLE",
            "ALT+LMB            SELECT THROUGH",
            "F1-F4              OBJECT/VERTEX/EDGE/FACE",
            "G / R              MOVE / ROTATE GIZMO",
            "F                  FRAME SELECTION",
            "K / 7              KNIFE TOOL",
            "RMB / SHIFT+F10    CONTEXT MENU",
        });
        if (hasEditableSelection()) {
            keys.push_back("CTRL+LMB           ADD / REMOVE");
            keys.push_back("DRAG X/Y/Z         " + std::string(
                transformLabel(gApp->transformMode)));
            keys.push_back("SHIFT+GIZMO        PRECISION");
            keys.push_back("SNAP BUTTON        VERTEX SNAP");
            if (canExtrudeSelection()) {
                keys.push_back("X / + FACE         EXTRUDE FACE");
            }
            if (canDeleteObjectSelection()) {
                keys.push_back("DELETE             DELETE OBJECT");
            }
        }
        if (gApp->gizmoDragging) {
            keys.push_back("ESC                CANCEL TRANSFORM");
        }
        break;
    case lumen::EditorTool::Add:
        keys.insert(keys.end(), {
            "ALT+1/2/3        BOX / WALL / SLAB",
            "OPTIONS          SPHERE / CYLINDER / CONE",
            "LMB DRAG         DRAW FOOTPRINT",
        });
        if (gApp->leftDragging) keys.push_back("ESC              CANCEL PREVIEW");
        break;
    case lumen::EditorTool::Erase:
        keys.push_back("LMB / DRAG       ERASE EXACT VOXEL");
        if (gApp->leftDragging) keys.push_back("ESC              CANCEL DRAG");
        break;
    case lumen::EditorTool::Paint:
        keys.push_back("LMB              PAINT RAY-HIT VOXEL");
        break;
    case lumen::EditorTool::Components:
        keys.insert(keys.end(), {
            "OPTIONS          CHOOSE PRESET",
            "LMB DRAG         PLACE COMPONENT",
            "DOUBLE LMB       TOGGLE DOOR",
        });
        if (gApp->leftDragging) keys.push_back("ESC              CANCEL PREVIEW");
        break;
    case lumen::EditorTool::Zones:
        keys.insert(keys.end(), {
            "LMB DRAG         CREATE ZONE BOX",
            "EDIT SELECTED    OPEN MESH HANDLES",
        });
        if (gApp->leftDragging) keys.push_back("ESC              CANCEL PREVIEW");
        break;
    case lumen::EditorTool::Knife:
        keys.insert(keys.end(), {
            "LMB DRAG         CUT SELECTED EDGES",
            "K / 7            KNIFE TOOL",
            "1                RETURN TO SELECT",
        });
        if (gApp->leftDragging) keys.push_back("ESC              CANCEL CUT");
        break;
    case lumen::EditorTool::Path:
        keys.insert(keys.end(), {
            "LMB              APPEND WAYPOINT",
            "P                PLAY / PAUSE",
            "[ / ]            SLOWER / FASTER",
            "8                PATH TOOL",
        });
        break;
    }
    return keys;
}

void drawInspectorTabs(HDC dc, const RECT& panel) {
    constexpr std::array<InspectorTab, 3> tabs{
        InspectorTab::Tools,
        InspectorTab::Outliner,
        InspectorTab::Options,
    };
    for (std::size_t index = 0; index < tabs.size(); ++index) {
        drawChoiceButton(
            dc, inspectorTabRect(panel.left, index),
            inspectorTabLabel(tabs[index]),
            gApp->inspectorTab == tabs[index]);
    }
}

RECT outlinerActionRect(int panelLeft, std::size_t index) {
    constexpr int width = 62;
    constexpr int gap = 4;
    const int left = panelLeft + 18
        + static_cast<int>(index) * (width + gap);
    return {left, 146, left + width, 176};
}

RECT outlinerShowAllRect(int panelLeft) {
    return {panelLeft + 18, 182, panelLeft + 282, 212};
}

void drawOutliner(HDC dc, const RECT& panel) {
    const auto snapshot = gApp->store.snapshot();
    text(dc, panel.left + 18, 108, "OBJECT EXPLORER",
         kText, 15, FW_BOLD);
    text(
        dc, panel.left + 18, 127,
        std::to_string(snapshot.world->entities.size()
            + snapshot.world->surfaces.size())
            + " OBJECTS  /  NESTED COLLECTIONS",
        kMuted, 10, FW_SEMIBOLD);
    const std::array<std::string, 4> actions{
        "+ ROOT", "+ CHILD", "MOVE", "RENAME"};
    for (std::size_t index = 0; index < actions.size(); ++index) {
        const bool active =
            (index == 1 || index == 3)
                ? gApp->selectedCollection.has_value()
                : index != 2
                    || gApp->editor.status().selection.has_value();
        drawChoiceButton(
            dc, outlinerActionRect(panel.left, index),
            actions[index], active);
    }
    const bool hasHidden = std::any_of(
        snapshot.world->entities.begin(),
        snapshot.world->entities.end(),
        [&](const auto& item) {
            return lumen::editorObjectHidden(
                *snapshot.world, item.first);
        })
        || std::any_of(
            snapshot.world->surfaces.begin(),
            snapshot.world->surfaces.end(),
            [&](const auto& item) {
                return lumen::editorObjectHidden(
                    *snapshot.world, item.first);
            });
    drawChoiceButton(
        dc, outlinerShowAllRect(panel.left),
        "SHOW ALL HIDDEN", hasHidden);
    const std::vector<OutlinerRow> rows =
        outlinerRows(panel.left);
    for (const OutlinerRow& row : rows) {
        if (row.bounds.bottom < 216
            || row.bounds.top > panel.bottom - 32) {
            continue;
        }
        if (row.kind == OutlinerRowKind::Section) {
            fill(dc, row.bounds, RGB(13, 22, 36));
            text(
                dc, row.bounds.left + 8, row.bounds.top + 6,
                row.label, row.label == "HIDDEN OBJECTS"
                    ? kOrange : kCyan,
                10, FW_BOLD);
            continue;
        }
        const bool selectedObject =
            row.kind == OutlinerRowKind::Object
            && gApp->editor.status().selection
            && *gApp->editor.status().selection == row.id;
        const bool selectedCollection =
            row.kind == OutlinerRowKind::Collection
            && gApp->selectedCollection
            && *gApp->selectedCollection == row.id;
        if (selectedObject || selectedCollection) {
            fill(dc, row.bounds, RGB(27, 57, 72));
        }
        const int indent = row.depth * 16;
        if (row.kind == OutlinerRowKind::Collection) {
            text(
                dc, row.bounds.left + 7 + indent,
                row.bounds.top + 5,
                row.expanded ? "v" : ">",
                kCyan, 11, FW_BOLD);
            text(
                dc, row.bounds.left + 23 + indent,
                row.bounds.top + 5,
                row.label, kText, 11,
                selectedCollection ? FW_BOLD : FW_SEMIBOLD);
        } else {
            const auto entity =
                snapshot.world->entities.find(row.id);
            std::string kind = "SURFACE";
            if (entity != snapshot.world->entities.end()) {
                kind = lumen::toString(entity->second.kind);
            }
            text(
                dc, row.bounds.left + 23 + indent,
                row.bounds.top + 4,
                row.label,
                row.hidden ? kMuted
                           : selectedObject ? kText : kMuted,
                11, selectedObject ? FW_BOLD : FW_NORMAL);
            text(
                dc, row.bounds.right - 92,
                row.bounds.top + 6,
                kind, kMuted, 9);
            text(
                dc, row.bounds.right - 41,
                row.bounds.top + 5,
                row.hidden ? "SHOW" : "HIDE",
                row.hidden ? kOrange : kCyan, 9, FW_BOLD);
        }
        line(
            dc, row.bounds.left, row.bounds.bottom - 1,
            row.bounds.right, row.bounds.bottom - 1,
            RGB(30, 43, 59));
    }
    text(
        dc, panel.left + 18, panel.bottom - 27,
        "WHEEL SCROLL  /  CLICK HIDE  /  RMB ACTIONS",
        kMuted, 9, FW_SEMIBOLD);
}

RECT optionToggleRect(int panelLeft) {
    return {panelLeft + 18, 145, panelLeft + 248, 177};
}

RECT fpsCornerRect(int panelLeft, std::size_t index) {
    constexpr int width = 112;
    constexpr int height = 31;
    const int column = static_cast<int>(index % 2);
    const int row = static_cast<int>(index / 2);
    return {
        panelLeft + 18 + column * 120,
        215 + row * 39,
        panelLeft + 18 + column * 120 + width,
        215 + row * 39 + height,
    };
}

void drawOptions(HDC dc, const RECT& panel) {
    text(dc, panel.left + 18, 108, "EDITOR OPTIONS",
         kText, 15, FW_BOLD);
    text(dc, panel.left + 18, 126,
         "VIEWPORT TELEMETRY AND PRESENTATION",
         kMuted, 10, FW_SEMIBOLD);
    drawChoiceButton(
        dc, optionToggleRect(panel.left),
        gApp->showFramerate
            ? "FRAMERATE  ON" : "FRAMERATE  OFF",
        gApp->showFramerate);
    text(dc, panel.left + 18, 192,
         "FRAMERATE POSITION", kText, 11, FW_BOLD);
    constexpr std::array<const char*, 4> labels{
        "TOP LEFT", "TOP RIGHT", "BOTTOM LEFT", "BOTTOM RIGHT"};
    for (std::size_t index = 0; index < labels.size(); ++index) {
        drawChoiceButton(
            dc, fpsCornerRect(panel.left, index),
            labels[index],
            static_cast<std::size_t>(gApp->fpsCorner) == index);
    }
    std::string backend = gGpuRenderer
        ? gGpuRenderer->backendName()
        : "Software / GDI";
    if (backend.size() > 37) {
        backend.resize(34);
        backend += "...";
    }
    text(
        dc, panel.left + 18, 304,
        "RENDERER  " + backend,
        gGpuRenderer && gGpuRenderer->hardwareActive()
            ? kGreen : kMuted,
        9, FW_SEMIBOLD);
    const bool hardware =
        gGpuRenderer && gGpuRenderer->hardwareActive();
    text(
        dc, panel.left + 18, 319,
        hardware
            ? "GPU BATCH  2 DRAWS / "
                + std::to_string(
                    gApp->gpuTriangleVertices
                    + gApp->gpuLineVertices)
                + " VERTICES"
            : "SOFTWARE DEPTH BUFFER",
        hardware ? kCyan : kMuted,
        9, FW_SEMIBOLD);
    line(dc, panel.left + 18, 338,
         panel.right - 18, 338, kLine);
    text(dc, panel.left + 18, 358,
         "LIVE VISIBILITY", kText, 11, FW_BOLD);
    text(
        dc, panel.left + 18, 381,
        "DETECTED PEOPLE  " + std::to_string(gApp->detectedTracks),
        gApp->detectedTracks > 0 ? kGreen : kMuted,
        11, FW_SEMIBOLD);
    text(
        dc, panel.left + 18, 403,
        "VISIBLE ZONES    " + std::to_string(gApp->visibleZones.size()),
        gApp->visibleZones.empty() ? kMuted : kZoneOn,
        11, FW_SEMIBOLD);
    int y = 431;
    for (const auto& [id, state] : gApp->lightStates) {
        if (y > panel.bottom - 45) break;
        const bool on = state == lumen::LightState::On
            || state == lumen::LightState::PendingOff;
        text(
            dc, panel.left + 18, y,
            id + "  " + lumen::toString(state),
            on ? kZoneOn : kMuted, 10,
            on ? FW_BOLD : FW_NORMAL);
        y += 19;
    }
}

void drawInspector(HDC dc) {
    RECT panel{
        gApp->width - inspectorWidth(), 58, gApp->width, gApp->height};
    fill(dc, panel, kPanel);
    line(dc, panel.left, panel.top, panel.left, panel.bottom, kLine);
    drawInspectorTabs(dc, panel);
    if (gApp->inspectorTab == InspectorTab::Outliner) {
        drawOutliner(dc, panel);
        return;
    }
    if (gApp->inspectorTab == InspectorTab::Options) {
        drawOptions(dc, panel);
        return;
    }
    text(dc, panel.left + 22, 100, "WORLD INSPECTOR", kText, 15, FW_BOLD);
    const lumen::EditorStatus& status = gApp->editor.status();
    const auto snapshot = gApp->store.snapshot();
    text(dc, panel.left + 22, 124,
         "REV " + std::to_string(status.worldRevision)
         + "   VOX " + std::to_string(snapshot.world->voxels.size())
         + "   OBJ " + std::to_string(snapshot.world->entities.size()),
         kMuted, 12);
    text(dc, panel.left + 22, 149,
         "TOOL  " + lumen::toString(status.tool), kOrange, 14, FW_BOLD);
    text(dc, panel.left + 22, 174,
         "MODE  " + lumen::toString(status.selectionMode)
         + "   VIEW  " + lumen::toString(status.displayMode),
         kCyan, 12, FW_SEMIBOLD);
    text(dc, panel.left + 22, 199,
         "SELECT  " + (status.selection ? *status.selection : "-"),
         status.selection ? kText : kMuted, 12);
    if (!status.selectedVertexRefs.empty()) {
        text(dc, panel.left + 22, 217,
             std::to_string(status.selectedVertexRefs.size())
                 + " VERTICES   "
                 + transformLabel(gApp->transformMode),
             kOrange, 11, FW_SEMIBOLD);
    }
    char position[128]{};
    const lumen::EditorCamera& camera = gApp->editor.camera();
    std::snprintf(position, sizeof(position), "X %.2f   Y %.2f   Z %.2f",
                  camera.position.x, camera.position.y, camera.position.z);
    text(dc, panel.left + 22,
         status.selectedVertexRefs.empty() ? 224 : 237,
         position, kMuted, 12);
    char fov[64]{};
    std::snprintf(fov, sizeof(fov), "CAMERA FOV %.0f deg",
                  camera.horizontalFovDegrees);
    text(dc, panel.left + 22,
         status.selectedVertexRefs.empty() ? 247 : 258,
         fov, kCyan, 12, FW_SEMIBOLD);

    line(dc, panel.left + 18, 272, panel.right - 18, 272, kLine);
    text(dc, panel.left + 18, 290, "TOOL OPTIONS", kText, 12, FW_BOLD);
    const std::vector<PaletteItem> choices = paletteItems();
    if (choices.empty()) {
        text(dc, panel.left + 18, 322, "NO OPTIONS FOR THIS TOOL", kMuted, 11);
    }
    for (std::size_t index = 0; index < choices.size(); ++index) {
        drawChoiceButton(
            dc, paletteItemRect(panel.left, index),
            choices[index].label, choices[index].active);
    }

    const int paletteRows = std::max(
        1, static_cast<int>((choices.size() + 2) / 3));
    const int keyDividerY = std::max(392, 326 + paletteRows * 34);
    line(dc, panel.left + 18, keyDividerY,
         panel.right - 18, keyDividerY, kLine);
    text(dc, panel.left + 18, keyDividerY + 18,
         "KEYS / " + lumen::toString(status.tool), kText, 12, FW_BOLD);
    const std::vector<std::string> keys = contextualKeyLegend();
    int keyY = keyDividerY + 40;
    for (const std::string& binding : keys) {
        if (keyY > panel.bottom - 42) break;
        text(dc, panel.left + 18, keyY, binding, kMuted, 10);
        keyY += 16;
    }
    text(dc, panel.left + 18, panel.bottom - 29,
         status.message, kGreen, 11, FW_SEMIBOLD);
}

void drawFramerate(HDC dc, const RECT& viewport) {
    if (!gApp->showFramerate) return;
    char value[48]{};
    std::snprintf(
        value, sizeof(value), "%.1f FPS", gApp->displayedFps);
    constexpr int width = 94;
    constexpr int height = 30;
    constexpr int margin = 14;
    int left = viewport.left + margin;
    int top = viewport.top + margin;
    if (gApp->fpsCorner == FpsCorner::TopRight
        || gApp->fpsCorner == FpsCorner::BottomRight) {
        left = viewport.right - width - margin;
    }
    if (gApp->fpsCorner == FpsCorner::BottomLeft
        || gApp->fpsCorner == FpsCorner::BottomRight) {
        top = viewport.bottom - height - margin;
    }
    RECT background{left, top, left + width, top + height};
    fill(dc, background, RGB(12, 22, 34));
    line(
        dc, background.left, background.bottom - 1,
        background.right, background.bottom - 1, kCyan, 2);
    text(dc, left + 11, top + 8, value, kText, 12, FW_BOLD);
}

RECT timelineRect() {
    return {
        0,
        std::max(58, gApp->height - 62),
        gApp->width - inspectorWidth(),
        gApp->height,
    };
}

RECT timelineCommandRect(std::size_t index) {
    const RECT dock = timelineRect();
    constexpr int width = 68;
    constexpr int gap = 6;
    const int left =
        dock.left + 14 + static_cast<int>(index) * (width + gap);
    return {left, dock.top + 9, left + width, dock.top + 39};
}

RECT timelineRateRect(std::size_t index) {
    const RECT dock = timelineRect();
    constexpr int width = 48;
    constexpr int gap = 4;
    const int left =
        dock.right - 14
        - static_cast<int>(5 - index) * (width + gap);
    return {left, dock.top + 9, left + width, dock.top + 39};
}

RECT timelineScrubRect() {
    const RECT dock = timelineRect();
    return {
        dock.left + 242, dock.top + 13,
        std::max(dock.left + 262, dock.right - 300),
        dock.top + 35,
    };
}

void drawTimeline(HDC dc) {
    const RECT dock = timelineRect();
    fill(dc, dock, RGB(10, 17, 28));
    line(dc, dock.left, dock.top, dock.right, dock.top, kLine);
    const auto& status = gApp->editor.status();
    drawChoiceButton(
        dc, timelineCommandRect(0), "RESET", false);
    drawChoiceButton(
        dc, timelineCommandRect(1),
        status.simulationPlaying ? "PAUSE" : "PLAY",
        status.simulationPlaying);
    drawChoiceButton(
        dc, timelineCommandRect(2), "+1 STEP", false);

    const RECT scrub = timelineScrubRect();
    line(
        dc, scrub.left, (scrub.top + scrub.bottom) / 2,
        scrub.right, (scrub.top + scrub.bottom) / 2,
        kMuted, 3);
    double amount = 0.0;
    if (status.playbackDurationNs > 0) {
        amount = std::clamp(
            static_cast<double>(status.playbackTimeNs)
                / static_cast<double>(status.playbackDurationNs),
            0.0, 1.0);
    }
    const int cursorX = scrub.left + static_cast<int>(
        std::llround((scrub.right - scrub.left) * amount));
    line(
        dc, cursorX, scrub.top, cursorX, scrub.bottom,
        kOrange, 3);
    char timeText[96]{};
    std::snprintf(
        timeText, sizeof(timeText),
        "%lld / %lld ms",
        static_cast<long long>(
            status.playbackTimeNs / 1'000'000),
        static_cast<long long>(
            status.playbackDurationNs / 1'000'000));
    text(
        dc, scrub.left, dock.top + 42,
        timeText, kMuted, 10, FW_SEMIBOLD);

    constexpr std::array<const char*, 5> labels{
        ".25x", ".5x", "1x", "2x", "4x"};
    constexpr std::array<lumen::TimelineRate, 5> rates{
        lumen::TimelineRate::Quarter,
        lumen::TimelineRate::Half,
        lumen::TimelineRate::Normal,
        lumen::TimelineRate::Double,
        lumen::TimelineRate::Quadruple,
    };
    for (std::size_t index = 0; index < labels.size(); ++index) {
        drawChoiceButton(
            dc, timelineRateRect(index), labels[index],
            status.playbackRate == rates[index]);
    }
}

void rebuildLightingAt(
    std::int64_t targetNs,
    bool preservePlaying = true) {
    const bool wasPlaying =
        gApp->editor.status().simulationPlaying;
    gApp->editor.resetSimulation();
    gApp->lightingEngine.reset();
    gApp->lightingRevision =
        std::numeric_limits<std::uint64_t>::max();
    refreshLighting(true);
    constexpr std::int64_t stepNs = 1'000'000'000LL / 120LL;
    while (gApp->editor.status().playbackTimeNs + stepNs < targetNs) {
        gApp->editor.stepSimulation(stepNs);
        refreshLighting();
    }
    gApp->editor.seekSimulation(targetNs);
    refreshLighting();
    if (preservePlaying && wasPlaying) {
        gApp->editor.resumeSimulation();
    }
}

bool handleTimelineClick(HWND window, const POINT& mouse) {
    if (!pointInRectangle(mouse, timelineRect())) return false;
    if (pointInRectangle(mouse, timelineCommandRect(0))) {
        rebuildLightingAt(0, false);
    } else if (pointInRectangle(mouse, timelineCommandRect(1))) {
        if (gApp->editor.status().playbackState
            == lumen::TimelinePlaybackState::Completed) {
            rebuildLightingAt(0, false);
            gApp->editor.playSimulation();
        } else {
            gApp->editor.handleKey("P");
        }
    } else if (pointInRectangle(mouse, timelineCommandRect(2))) {
        gApp->editor.stepSimulation(1'000'000'000LL / 120LL);
        refreshLighting();
    } else {
        constexpr std::array<lumen::TimelineRate, 5> rates{
            lumen::TimelineRate::Quarter,
            lumen::TimelineRate::Half,
            lumen::TimelineRate::Normal,
            lumen::TimelineRate::Double,
            lumen::TimelineRate::Quadruple,
        };
        for (std::size_t index = 0; index < rates.size(); ++index) {
            if (pointInRectangle(mouse, timelineRateRect(index))) {
                gApp->editor.setSimulationRate(rates[index]);
                InvalidateRect(window, nullptr, FALSE);
                return true;
            }
        }
        const RECT scrub = timelineScrubRect();
        if (pointInRectangle(mouse, scrub)
            && gApp->editor.status().playbackDurationNs > 0) {
            const double amount = std::clamp(
                static_cast<double>(mouse.x - scrub.left)
                    / static_cast<double>(scrub.right - scrub.left),
                0.0, 1.0);
            rebuildLightingAt(static_cast<std::int64_t>(
                std::llround(
                    static_cast<double>(
                        gApp->editor.status().playbackDurationNs)
                    * amount)));
        }
    }
    InvalidateRect(window, nullptr, FALSE);
    return true;
}

const lumen::editor_native::GpuViewportFrame&
cachedGpuViewportFrame(const RECT& viewport) {
    struct Cache {
        bool valid{};
        RECT viewport{};
        std::uint64_t worldRevision{};
        lumen::EditorCamera camera;
        lumen::DisplayMode displayMode{
            lumen::DisplayMode::Voxels};
        std::int64_t playbackTimeNs{};
        std::optional<std::string> selection;
        std::set<lumen::EditorVertexRef> selectedVertexRefs;
        std::set<std::string> visibleZones;
        lumen::editor_native::GpuViewportFrame frame;
        std::uint64_t nextBatchVersion{1};
    };
    static Cache cache;
    const lumen::EditorStatus& status =
        gApp->editor.status();
    const lumen::EditorCamera& camera =
        gApp->editor.camera();
    const bool cacheable =
        gApp->transformPreviewMeshes.empty();
    const bool sameCamera = cache.valid
        && sameVector(cache.camera.position, camera.position)
        && sameVector(
            cache.camera.rotationEulerDegrees,
            camera.rotationEulerDegrees)
        && cache.camera.horizontalFovDegrees
            == camera.horizontalFovDegrees
        && cache.camera.nearM == camera.nearM
        && cache.camera.farM == camera.farM;
    if (cacheable
        && cache.valid
        && EqualRect(&cache.viewport, &viewport)
        && cache.worldRevision == status.worldRevision
        && sameCamera
        && cache.displayMode == status.displayMode
        && cache.playbackTimeNs == status.playbackTimeNs
        && cache.selection == status.selection
        && cache.selectedVertexRefs
            == status.selectedVertexRefs
        && cache.visibleZones == gApp->visibleZones) {
        return cache.frame;
    }

    cache.frame = buildGpuViewportFrame(viewport);
    cache.frame.batchVersion = cache.nextBatchVersion++;
    if (cache.nextBatchVersion == 0) {
        cache.nextBatchVersion = 1;
    }
    cache.valid = cacheable;
    cache.viewport = viewport;
    cache.worldRevision = status.worldRevision;
    cache.camera = camera;
    cache.displayMode = status.displayMode;
    cache.playbackTimeNs = status.playbackTimeNs;
    cache.selection = status.selection;
    cache.selectedVertexRefs =
        status.selectedVertexRefs;
    cache.visibleZones = gApp->visibleZones;
    return cache.frame;
}

void paint(HWND window) {
    PAINTSTRUCT paint{};
    HDC target = BeginPaint(window, &paint);
    RECT viewport{
        0, 58,
        gApp->width - inspectorWidth(),
        gApp->height,
    };
    bool presented = false;
    if (gGpuRenderer) {
        const lumen::editor_native::GpuViewportFrame& frame =
            cachedGpuViewportFrame(viewport);
        gApp->gpuTriangleVertices = frame.triangles.size();
        gApp->gpuLineVertices = frame.lines.size();
        if (gGpuRenderer->render(
                window, gApp->width, gApp->height, frame)) {
            if (HDC overlay = gGpuRenderer->acquireOverlayDc()) {
                drawWorld(overlay, viewport, true);
                drawFramerate(overlay, viewport);
                drawToolbar(overlay);
                drawInspector(overlay);
                drawTimeline(overlay);
                gGpuRenderer->releaseOverlayDc();
                presented = gGpuRenderer->present();
            }
        }
        if (!presented && gGpuRenderer->hardwareActive()) {
            gGpuRenderer->reset();
        }
    }
    if (presented) {
        EndPaint(window, &paint);
        ++gApp->renderedFrames;
        return;
    }

    static PaintBuffer paintBuffer;
    HDC buffer =
        paintBuffer.begin(target, gApp->width, gApp->height);
    RECT whole{0, 0, gApp->width, gApp->height};
    fill(buffer, whole, kBackground);
    drawWorld(buffer, viewport);
    drawFramerate(buffer, viewport);
    drawToolbar(buffer);
    drawInspector(buffer);
    drawTimeline(buffer);
    if (paintBuffer.active(buffer)) {
        paintBuffer.present(target);
    }
    EndPaint(window, &paint);
    ++gApp->renderedFrames;
}

bool isMovementKey(WPARAM key) {
    return key == 'W' || key == 'A' || key == 'S'
        || key == 'D' || key == 'Q' || key == 'E';
}

void cancelViewportAction(HWND window, bool releaseCapture);
void cancelSnapMode(HWND window);
void beginSnapMode(HWND window);
void focusSelection(HWND window);

void reconcileEditorSelection() {
    const auto& status = gApp->editor.status();
    if (!status.selection) return;
    const auto snapshot = gApp->store.snapshot();
    const std::string& id = *status.selection;
    const auto entity = snapshot.world->entities.find(id);
    if (entity != snapshot.world->entities.end()) {
        if (!status.selectedElement) return;
        const lumen::EditorMesh mesh = meshForEntity(entity->second);
        std::size_t count{};
        switch (status.selectionMode) {
        case lumen::EditorSelectionMode::Object: count = 1; break;
        case lumen::EditorSelectionMode::Vertex: count = mesh.vertices.size(); break;
        case lumen::EditorSelectionMode::Edge: count = mesh.edges.size(); break;
        case lumen::EditorSelectionMode::Face: count = mesh.faces.size(); break;
        }
        if (*status.selectedElement >= count) {
            gApp->editor.setSelectedElement(std::nullopt);
        }
        return;
    }
    if (snapshot.world->surfaces.contains(id)) return;
    for (const auto& [key, cell] : snapshot.world->voxels) {
        static_cast<void>(cell);
        if (voxelId(key) == id) return;
    }
    gApp->editor.setSelection(std::nullopt);
}

bool updateMovement(double elapsed) {
    if (gApp->leftDragging) {
        return false;
    }
    // Native menus can consume WM_KEYUP. Reconcile the cached movement state
    // with the physical keys every fixed step so motion always stops.
    for (const WPARAM key : {'W', 'A', 'S', 'D', 'Q', 'E'}) {
        gApp->keys[static_cast<std::size_t>(key)] =
            (GetAsyncKeyState(static_cast<int>(key)) & 0x8000) != 0;
    }
    lumen::Vec3 localDirection{
        (gApp->keys['D'] ? 1.0 : 0.0) - (gApp->keys['A'] ? 1.0 : 0.0),
        (gApp->keys['E'] ? 1.0 : 0.0) - (gApp->keys['Q'] ? 1.0 : 0.0),
        (gApp->keys['W'] ? 1.0 : 0.0) - (gApp->keys['S'] ? 1.0 : 0.0),
    };
    if (lumen::lengthSquared(localDirection) <= 1e-12) return false;

    double speedMultiplier = 1.0;
    if ((GetKeyState(VK_SHIFT) & 0x8000) != 0) speedMultiplier = 4.0;
    else if ((GetKeyState(VK_CONTROL) & 0x8000) != 0) speedMultiplier = 0.25;
    gApp->editor.moveCameraLocal(
        localDirection, elapsed, speedMultiplier);
    return true;
}

bool updateLookInput() {
    if (std::abs(gApp->pendingLookX) <= 1e-9
        && std::abs(gApp->pendingLookY) <= 1e-9) {
        return false;
    }
    const double horizontal =
        std::clamp(gApp->pendingLookX, -240.0, 240.0);
    const double vertical =
        std::clamp(gApp->pendingLookY, -240.0, 240.0);
    gApp->pendingLookX = 0.0;
    gApp->pendingLookY = 0.0;
    gApp->editor.rotateCameraView(horizontal, vertical);
    return true;
}

void handleCommandKey(HWND window, WPARAM key) {
    if (key == VK_SHIFT || key == VK_CONTROL || key == VK_MENU) {
        return;
    }
    if (gApp->snapStage != SnapStage::Inactive) {
        cancelSnapMode(window);
    }
    if (gApp->leftDragging) {
        cancelViewportAction(window, true);
    }
    const bool control = (GetKeyState(VK_CONTROL) & 0x8000) != 0;
    const bool alt = (GetKeyState(VK_MENU) & 0x8000) != 0;
    std::string binding;
    if (alt && key >= '1' && key <= '6') {
        const int choice = static_cast<int>(key - '1');
        if (gApp->editor.status().tool == lumen::EditorTool::Add && choice < 3) {
            gApp->editor.setPrimitive(
                static_cast<lumen::EditorPrimitive>(choice));
        } else if (gApp->editor.status().tool == lumen::EditorTool::Components) {
            gApp->editor.setComponentPreset(
                static_cast<lumen::ComponentPreset>(choice));
        }
        InvalidateRect(window, nullptr, FALSE);
        return;
    }
    if (control && key == 'Z') binding = "Ctrl+Z";
    else if (control && key == 'Y') binding = "Ctrl+Y";
    else if (key >= '1' && key <= '8') {
        binding.assign(1, static_cast<char>(key));
    }
    else if (key == 'K') binding = "K";
    else if (key == 'G') {
        gApp->transformMode = TransformMode::Translate;
        InvalidateRect(window, nullptr, FALSE);
        return;
    } else if (key == 'R') {
        gApp->transformMode = TransformMode::Rotate;
        InvalidateRect(window, nullptr, FALSE);
        return;
    } else if (key == 'S'
               && gApp->editor.status().tool
                   == lumen::EditorTool::Select) {
        gApp->transformMode = TransformMode::Scale;
        InvalidateRect(window, nullptr, FALSE);
        return;
    } else if (key == 'F' && gApp->editor.status().selection) {
        focusSelection(window);
        return;
    }
    else if (key == 'P') {
        if (gApp->editor.status().playbackState
            == lumen::TimelinePlaybackState::Completed) {
            rebuildLightingAt(0, false);
            gApp->editor.playSimulation();
            InvalidateRect(window, nullptr, FALSE);
            return;
        }
        binding.assign(1, static_cast<char>(key));
    } else if (key == VK_OEM_3) binding = "`";
    else if (key >= VK_F1 && key <= VK_F4
             && gApp->editor.status().tool == lumen::EditorTool::Select) {
        binding = "F" + std::to_string(key - VK_F1 + 1);
    } else if (key == 'X'
               && gApp->editor.status().tool == lumen::EditorTool::Select
               && canExtrudeSelection()) {
        const auto snapshot = gApp->store.snapshot();
        const std::string id = *gApp->editor.status().selection;
        if (snapshot.world->entities.contains(id)) {
            gApp->editor.extrudeEntityFace(
                id, *gApp->editor.status().selectedElement, 0.5);
            InvalidateRect(window, nullptr, FALSE);
        }
        return;
    }
    else if (key == VK_DELETE
             && gApp->editor.status().tool == lumen::EditorTool::Select
             && canDeleteObjectSelection()) {
        binding = "Delete";
    }
    if (!binding.empty()) {
        gApp->editor.handleKey(binding);
        reconcileEditorSelection();
        InvalidateRect(window, nullptr, FALSE);
    }
}

std::pair<double, double> ordered(double first, double second, double minimumSpan) {
    double low = std::min(first, second);
    double high = std::max(first, second);
    if (high - low < minimumSpan) {
        const double center = (low + high) * 0.5;
        low = center - minimumSpan * 0.5;
        high = center + minimumSpan * 0.5;
    }
    return {low, high};
}

lumen::Aabb creationBounds(
    const lumen::Vec3& start,
    const lumen::Vec3& current,
    lumen::EditorTool tool) {
    const auto [minimumX, maximumX] = ordered(start.x, current.x, 0.3);
    const auto [minimumZ, maximumZ] = ordered(start.z, current.z, 0.3);
    if (tool == lumen::EditorTool::Zones) {
        return {{minimumX, 0.02, minimumZ}, {maximumX, 1.5, maximumZ}};
    }
    if (tool == lumen::EditorTool::Add) {
        if (gApp->editor.status().primitive == lumen::EditorPrimitive::Slab) {
            return {{minimumX, 0.0, minimumZ}, {maximumX, 0.18, maximumZ}};
        }
        if (gApp->editor.status().primitive == lumen::EditorPrimitive::Wall) {
            constexpr double thickness = 0.16;
            if (std::abs(current.x - start.x) >= std::abs(current.z - start.z)) {
                const double centerZ = (start.z + current.z) * 0.5;
                return {{minimumX, 0.0, centerZ - thickness * 0.5},
                        {maximumX, 2.4, centerZ + thickness * 0.5}};
            }
            const double centerX = (start.x + current.x) * 0.5;
            return {{centerX - thickness * 0.5, 0.0, minimumZ},
                    {centerX + thickness * 0.5, 2.4, maximumZ}};
        }
        return {{minimumX, 0.0, minimumZ}, {maximumX, 1.0, maximumZ}};
    }

    const auto preset = gApp->editor.status().componentPreset;
    if (preset == lumen::ComponentPreset::Camera) {
        const lumen::Vec3 center = current;
        return {{center.x - 0.18, 1.4, center.z - 0.18},
                {center.x + 0.18, 1.75, center.z + 0.18}};
    }
    if (preset == lumen::ComponentPreset::Furniture) {
        return {{minimumX, 0.0, minimumZ}, {maximumX, 1.0, maximumZ}};
    }
    if (preset == lumen::ComponentPreset::Person) {
        const lumen::Vec3 center = current;
        return {{center.x - 0.28, 0.0, center.z - 0.28},
                {center.x + 0.28, 1.78, center.z + 0.28}};
    }
    const double centerX = (start.x + current.x) * 0.5;
    const double centerZ = (start.z + current.z) * 0.5;
    if (std::abs(current.x - start.x) >= std::abs(current.z - start.z)) {
        return {{minimumX, 0.0, centerZ - 0.06},
                {maximumX, 2.1, centerZ + 0.06}};
    }
    return {{centerX - 0.06, 0.0, minimumZ},
            {centerX + 0.06, 2.1, maximumZ}};
}

lumen::EditorMesh creationMesh(
    const lumen::Aabb& bounds,
    lumen::EditorTool tool) {
    if (tool == lumen::EditorTool::Add) {
        return lumen::primitiveMesh(
            gApp->editor.status().primitive, bounds);
    }
    if (tool == lumen::EditorTool::Components
        && gApp->editor.status().componentPreset
            == lumen::ComponentPreset::Person) {
        return lumen::personMesh(bounds);
    }
    return lumen::boxMesh(bounds);
}

lumen::SpatialEntity entityForCreation(
    const std::string& id,
    const lumen::Aabb& bounds,
    lumen::EditorTool tool) {
    lumen::SpatialEntity entity;
    entity.id = id;
    entity.closedBounds = bounds;
    entity.confidence = 1.0;
    entity.active = true;
    entity.editorType = tool == lumen::EditorTool::Zones
        ? "zone" : tool == lumen::EditorTool::Add
        ? lumen::toString(gApp->editor.status().primitive)
        : lumen::toString(gApp->editor.status().componentPreset);
    if (tool == lumen::EditorTool::Zones) {
        entity.kind = lumen::EntityKind::LightZone;
        entity.dynamic = false;
    } else if (tool == lumen::EditorTool::Add) {
        entity.kind = lumen::EntityKind::Furniture;
        entity.dynamic = false;
    } else {
        switch (gApp->editor.status().componentPreset) {
        case lumen::ComponentPreset::HingedDoor:
            entity.kind = lumen::EntityKind::HingedDoor;
            entity.openRotationDegrees = {0.0, 90.0, 0.0};
            break;
        case lumen::ComponentPreset::SlidingDoor:
            entity.kind = lumen::EntityKind::SlidingPanel;
            if ((bounds.max.x - bounds.min.x)
                >= (bounds.max.z - bounds.min.z)) {
                entity.openOffset = {
                    bounds.max.x - bounds.min.x, 0.0, 0.0};
            } else {
                entity.openOffset = {
                    0.0, 0.0, bounds.max.z - bounds.min.z};
            }
            break;
        case lumen::ComponentPreset::Window:
            entity.kind = lumen::EntityKind::Window;
            break;
        case lumen::ComponentPreset::Mirror:
            entity.kind = lumen::EntityKind::Mirror;
            break;
        case lumen::ComponentPreset::Furniture:
            entity.kind = lumen::EntityKind::Furniture;
            break;
        case lumen::ComponentPreset::Camera:
            entity.kind = lumen::EntityKind::Camera;
            break;
        case lumen::ComponentPreset::Person:
            entity.kind = lumen::EntityKind::Person;
            entity.gazeDirection = {0.0, 0.0, 1.0};
            break;
        }
        entity.dynamic = entity.kind == lumen::EntityKind::HingedDoor
            || entity.kind == lumen::EntityKind::SlidingPanel;
    }
    const lumen::EditorMesh mesh = creationMesh(bounds, tool);
    entity.controlVertices = mesh.vertices;
    entity.controlEdges = mesh.edges;
    entity.controlFaces = mesh.faces;
    return entity;
}

bool handlePaletteClick(HWND window, const POINT& mouse) {
    const int panelLeft = gApp->width - inspectorWidth();
    const std::vector<PaletteItem> items = paletteItems();
    std::optional<PaletteAction> clicked;
    for (std::size_t index = 0; index < items.size(); ++index) {
        if (pointInRectangle(mouse, paletteItemRect(panelLeft, index))) {
            clicked = items[index].action;
            break;
        }
    }
    if (!clicked) return false;

    switch (*clicked) {
    case PaletteAction::PrimitiveBox:
    case PaletteAction::PrimitiveWall:
    case PaletteAction::PrimitiveSlab:
    case PaletteAction::PrimitiveSphere:
    case PaletteAction::PrimitiveCylinder:
    case PaletteAction::PrimitiveCone:
        gApp->editor.setPrimitive(static_cast<lumen::EditorPrimitive>(
            static_cast<int>(*clicked)
            - static_cast<int>(PaletteAction::PrimitiveBox)));
        break;
    case PaletteAction::ComponentDoor:
    case PaletteAction::ComponentSlide:
    case PaletteAction::ComponentWindow:
    case PaletteAction::ComponentMirror:
    case PaletteAction::ComponentFurniture:
    case PaletteAction::ComponentCamera:
    case PaletteAction::ComponentPerson:
        gApp->editor.setComponentPreset(static_cast<lumen::ComponentPreset>(
            static_cast<int>(*clicked)
            - static_cast<int>(PaletteAction::ComponentDoor)));
        break;
    case PaletteAction::SelectObject:
    case PaletteAction::SelectVertex:
    case PaletteAction::SelectEdge:
    case PaletteAction::SelectFace:
        if (gApp->editor.status().tool == lumen::EditorTool::Knife) {
            gApp->editor.handleKey("1");
        }
        gApp->editor.setSelectionMode(static_cast<lumen::EditorSelectionMode>(
            static_cast<int>(*clicked)
            - static_cast<int>(PaletteAction::SelectObject)));
        break;
    case PaletteAction::TransformMove:
        gApp->transformMode = TransformMode::Translate;
        break;
    case PaletteAction::TransformRotate:
        gApp->transformMode = TransformMode::Rotate;
        break;
    case PaletteAction::TransformScale:
        gApp->transformMode = TransformMode::Scale;
        break;
    case PaletteAction::Snap:
        if (gApp->snapStage == SnapStage::Inactive) {
            beginSnapMode(window);
            return true;
        } else {
            cancelSnapMode(window);
            return true;
        }
    case PaletteAction::SnapAxisX:
    case PaletteAction::SnapAxisY:
    case PaletteAction::SnapAxisZ: {
        const std::size_t axis = static_cast<std::size_t>(
            static_cast<int>(*clicked)
            - static_cast<int>(PaletteAction::SnapAxisX));
        const bool enabled =
            gApp->editor.status().snapAxes[axis];
        const std::size_t activeCount = static_cast<std::size_t>(
            std::count(
                gApp->editor.status().snapAxes.begin(),
                gApp->editor.status().snapAxes.end(), true));
        if (!enabled || activeCount > 1) {
            gApp->editor.setSnapAxisEnabled(axis, !enabled);
        } else {
            MessageBeep(MB_ICONINFORMATION);
        }
        break;
    }
    case PaletteAction::ExtrudeFace:
        if (canExtrudeSelection()) {
            const std::string id = *gApp->editor.status().selection;
            const auto snapshot = gApp->store.snapshot();
            if (snapshot.world->entities.contains(id)) {
                gApp->editor.extrudeEntityFace(
                    id, *gApp->editor.status().selectedElement, 0.5);
            }
        }
        break;
    case PaletteAction::Knife:
        gApp->editor.handleKey("K");
        break;
    case PaletteAction::PathLoop:
        if (gApp->editor.status().selection) {
            const auto snapshot = gApp->store.snapshot();
            const auto found = snapshot.world->entities.find(
                *gApp->editor.status().selection);
            if (found != snapshot.world->entities.end()
                && found->second.personPath) {
                gApp->editor.setPersonPathLoop(
                    found->first, !found->second.personPath->loop);
            }
        }
        break;
    case PaletteAction::PathClear:
        if (gApp->editor.status().selection) {
            const auto snapshot = gApp->store.snapshot();
            const auto found = snapshot.world->entities.find(
                *gApp->editor.status().selection);
            if (found != snapshot.world->entities.end()
                && found->second.personPath) {
                gApp->editor.clearPersonPath(found->first);
            }
        }
        break;
    case PaletteAction::PathTime:
        if (gApp->editor.status().selection) {
            const auto snapshot = gApp->store.snapshot();
            const auto found = snapshot.world->entities.find(
                *gApp->editor.status().selection);
            if (found != snapshot.world->entities.end()
                && found->second.personPath) {
                lumen::PersonPath path = *found->second.personPath;
                const auto value = promptForName(
                    window, "Edit Path Time",
                    "Last keyframe time in milliseconds:",
                    std::to_string(
                        path.keyframes.back().atNs / 1'000'000));
                if (value) {
                    const std::int64_t atMs = std::stoll(*value);
                    path.keyframes.back().atNs = atMs * 1'000'000;
                    gApp->editor.setPersonPath(
                        found->first, std::move(path));
                }
            }
        }
        break;
    case PaletteAction::PathPosition:
        if (gApp->editor.status().selection) {
            const auto snapshot = gApp->store.snapshot();
            const auto found = snapshot.world->entities.find(
                *gApp->editor.status().selection);
            if (found != snapshot.world->entities.end()
                && found->second.personPath) {
                lumen::PersonPath path = *found->second.personPath;
                const lumen::Aabb bounds =
                    found->second.currentBounds();
                const lumen::Vec3 anchor{
                    bounds.center().x,
                    bounds.min.y,
                    bounds.center().z,
                };
                const lumen::Vec3 current =
                    anchor + path.keyframes.back().positionOffset;
                char initial[128]{};
                std::snprintf(
                    initial, sizeof(initial), "%.6g,%.6g,%.6g",
                    current.x, current.y, current.z);
                const auto value = promptForName(
                    window, "Edit Path Position",
                    "Last keyframe world position x,y,z:",
                    initial);
                if (value) {
                    std::string normalizedText = *value;
                    std::replace(
                        normalizedText.begin(), normalizedText.end(),
                        ',', ' ');
                    std::istringstream input(normalizedText);
                    lumen::Vec3 changed;
                    if (!(input >> changed.x >> changed.y >> changed.z)
                        || !lumen::finite(changed)) {
                        throw std::invalid_argument(
                            "Path position must be finite x,y,z");
                    }
                    path.keyframes.back().positionOffset =
                        changed - anchor;
                    gApp->editor.setPersonPath(
                        found->first, std::move(path));
                }
            }
        }
        break;
    case PaletteAction::PathGaze:
        if (gApp->editor.status().selection) {
            const auto snapshot = gApp->store.snapshot();
            const auto found = snapshot.world->entities.find(
                *gApp->editor.status().selection);
            if (found != snapshot.world->entities.end()
                && found->second.personPath) {
                lumen::PersonPath path = *found->second.personPath;
                const lumen::Vec3 current =
                    path.keyframes.back().gazeDirection;
                char initial[128]{};
                std::snprintf(
                    initial, sizeof(initial), "%.6g,%.6g,%.6g",
                    current.x, current.y, current.z);
                const auto value = promptForName(
                    window, "Edit Path Gaze",
                    "Last keyframe gaze direction x,y,z:",
                    initial);
                if (value) {
                    std::string normalizedText = *value;
                    std::replace(
                        normalizedText.begin(), normalizedText.end(),
                        ',', ' ');
                    std::istringstream input(normalizedText);
                    lumen::Vec3 changed;
                    if (!(input >> changed.x >> changed.y >> changed.z)
                        || !lumen::finite(changed)
                        || lumen::lengthSquared(changed) <= 1e-12) {
                        throw std::invalid_argument(
                            "Path gaze must be finite and non-zero");
                    }
                    path.keyframes.back().gazeDirection =
                        lumen::normalized(changed);
                    gApp->editor.setPersonPath(
                        found->first, std::move(path));
                }
            }
        }
        break;
    case PaletteAction::PathDeleteLast:
        if (gApp->editor.status().selection) {
            const auto snapshot = gApp->store.snapshot();
            const auto found = snapshot.world->entities.find(
                *gApp->editor.status().selection);
            if (found != snapshot.world->entities.end()
                && found->second.personPath) {
                lumen::PersonPath path = *found->second.personPath;
                if (path.keyframes.size() <= 2) {
                    gApp->editor.clearPersonPath(found->first);
                } else {
                    path.keyframes.pop_back();
                    gApp->editor.setPersonPath(
                        found->first, std::move(path));
                }
            }
        }
        break;
    case PaletteAction::ZoneCreate:
        break;
    case PaletteAction::ZoneEdit:
        gApp->editor.handleKey("1");
        break;
    }
    InvalidateRect(window, nullptr, FALSE);
    return true;
}

bool handleInspectorTabClick(HWND window, const POINT& mouse) {
    const int panelLeft = gApp->width - inspectorWidth();
    constexpr std::array<InspectorTab, 3> tabs{
        InspectorTab::Tools,
        InspectorTab::Outliner,
        InspectorTab::Options,
    };
    for (std::size_t index = 0; index < tabs.size(); ++index) {
        if (!pointInRectangle(
                mouse, inspectorTabRect(panelLeft, index))) {
            continue;
        }
        gApp->inspectorTab = tabs[index];
        InvalidateRect(window, nullptr, FALSE);
        return true;
    }
    return false;
}

bool handleOptionsClick(HWND window, const POINT& mouse) {
    const int panelLeft = gApp->width - inspectorWidth();
    if (pointInRectangle(mouse, optionToggleRect(panelLeft))) {
        gApp->showFramerate = !gApp->showFramerate;
        InvalidateRect(window, nullptr, FALSE);
        return true;
    }
    for (std::size_t index = 0; index < 4; ++index) {
        if (!pointInRectangle(
                mouse, fpsCornerRect(panelLeft, index))) {
            continue;
        }
        gApp->fpsCorner = static_cast<FpsCorner>(index);
        gApp->showFramerate = true;
        InvalidateRect(window, nullptr, FALSE);
        return true;
    }
    return false;
}

bool handleOutlinerClick(HWND window, const POINT& mouse) {
    const int panelLeft = gApp->width - inspectorWidth();
    if (pointInRectangle(mouse, outlinerShowAllRect(panelLeft))) {
        const auto snapshot = gApp->store.snapshot();
        std::vector<std::string> hidden;
        for (const auto& [id, entity] : snapshot.world->entities) {
            static_cast<void>(entity);
            if (lumen::editorObjectHidden(*snapshot.world, id)) {
                hidden.push_back(id);
            }
        }
        for (const auto& [id, surface] : snapshot.world->surfaces) {
            static_cast<void>(surface);
            if (lumen::editorObjectHidden(*snapshot.world, id)) {
                hidden.push_back(id);
            }
        }
        for (const std::string& id : hidden) {
            gApp->editor.setObjectHidden(id, false);
        }
        InvalidateRect(window, nullptr, FALSE);
        return true;
    }
    for (std::size_t index = 0; index < 4; ++index) {
        if (!pointInRectangle(
                mouse, outlinerActionRect(panelLeft, index))) {
            continue;
        }
        if (index == 0 || index == 1) {
            if (index == 1 && !gApp->selectedCollection) {
                MessageBeep(MB_ICONINFORMATION);
                return true;
            }
            const auto name = promptForName(
                window,
                index == 0 ? "New Collection" : "New Nested Collection",
                "Collection name:");
            if (!name) return true;
            const std::string path =
                index == 1 && gApp->selectedCollection
                ? *gApp->selectedCollection + '/' + *name
                : *name;
            gApp->editor.createCollection(path);
            gApp->selectedCollection = path;
        } else if (index == 2) {
            if (!gApp->editor.status().selection) {
                MessageBeep(MB_ICONINFORMATION);
                return true;
            }
            gApp->editor.setObjectCollection(
                *gApp->editor.status().selection,
                gApp->selectedCollection.value_or(""));
        } else {
            if (!gApp->selectedCollection) {
                MessageBeep(MB_ICONINFORMATION);
                return true;
            }
            const std::string oldPath =
                *gApp->selectedCollection;
            const auto name = promptForName(
                window, "Rename Collection",
                "New collection name:",
                collectionLeaf(oldPath));
            if (!name) return true;
            const std::string parent =
                collectionParent(oldPath);
            const std::string replacement = parent.empty()
                ? *name : parent + '/' + *name;
            gApp->editor.renameCollection(
                oldPath, replacement);
            gApp->selectedCollection = replacement;
        }
        InvalidateRect(window, nullptr, FALSE);
        return true;
    }

    for (const OutlinerRow& row : outlinerRows(panelLeft)) {
        if (!pointInRectangle(mouse, row.bounds)
            || row.kind == OutlinerRowKind::Section) {
            continue;
        }
        if (row.kind == OutlinerRowKind::Collection) {
            // Treat the complete row as the disclosure target. This matches
            // the visual affordance and avoids tiny, easy-to-miss hit boxes.
            if (row.expanded) {
                gApp->collapsedCollections.insert(row.id);
            } else {
                gApp->collapsedCollections.erase(row.id);
            }
            gApp->selectedCollection = row.id;
        } else {
            if (mouse.x >= row.bounds.right - 50) {
                gApp->editor.setObjectHidden(
                    row.id, !row.hidden);
            } else {
                const bool same =
                    gApp->editor.status().selection
                    && *gApp->editor.status().selection == row.id;
                gApp->editor.setSelection(
                    same ? std::nullopt
                         : std::optional<std::string>{row.id});
            }
        }
        InvalidateRect(window, nullptr, FALSE);
        return true;
    }
    return false;
}

void eraseAt(HWND window, const POINT& mouse) {
    RECT viewport{0, 58, gApp->width - inspectorWidth(), gApp->height};
    const auto picked = pickScene(viewport, mouse, true);
    if (!picked || gApp->lastEraseObject == picked->id) return;
    gApp->lastEraseObject = picked->id;
    if (picked->kind == PickKind::Voxel && picked->voxel) {
        gApp->editor.eraseVoxel(*picked->voxel);
    }
    InvalidateRect(window, nullptr, FALSE);
}

void beginViewportAction(HWND window, const POINT& mouse) {
    if (handleTimelineClick(window, mouse)) return;
    RECT viewport{0, 58, gApp->width - inspectorWidth(), gApp->height};
    if (mouse.y < viewport.top || mouse.x >= viewport.right) {
        if (mouse.y < 58 && mouse.x >= 302) {
            const int available =
                std::max(
                    448,
                    static_cast<int>(viewport.right) - 302);
            const int buttonWidth =
                std::clamp(available / 8, 56, 104);
            const int index = (mouse.x - 302) / buttonWidth;
            if (index >= 0 && index < 8) {
                gApp->editor.handleKey(std::to_string(index + 1));
                InvalidateRect(window, nullptr, FALSE);
            }
        } else if (!handleInspectorTabClick(window, mouse)) {
            try {
                const std::uint64_t beforeRevision =
                    gApp->store.snapshot().revision;
                if (gApp->inspectorTab == InspectorTab::Tools) {
                    handlePaletteClick(window, mouse);
                } else if (gApp->inspectorTab == InspectorTab::Outliner) {
                    handleOutlinerClick(window, mouse);
                } else {
                    handleOptionsClick(window, mouse);
                }
                if (gApp->editor.status().tool
                        == lumen::EditorTool::Path
                    && gApp->store.snapshot().revision
                        != beforeRevision) {
                    rebuildLightingAt(
                        gApp->editor.status().playbackTimeNs,
                        false);
                }
            } catch (const std::exception& error) {
                MessageBoxA(
                    window, error.what(), "Could not apply editor action",
                    MB_OK | MB_ICONERROR);
            }
        }
        return;
    }

    const auto tool = gApp->editor.status().tool;
    if (tool == lumen::EditorTool::Path) {
        const auto selection = gApp->editor.status().selection;
        const auto snapshot = gApp->store.snapshot();
        if (!selection) {
            MessageBeep(MB_ICONINFORMATION);
            return;
        }
        const auto found = snapshot.world->entities.find(*selection);
        const auto point = mouseGroundPoint(viewport, mouse);
        if (found == snapshot.world->entities.end()
            || found->second.kind != lumen::EntityKind::Person
            || found->second.locked || !point) {
            MessageBeep(MB_ICONINFORMATION);
            return;
        }
        const std::int64_t atNs = found->second.personPath
            ? lumen::personPathDuration(*found->second.personPath)
                + 1'000'000'000LL
            : 1'000'000'000LL;
        const lumen::Vec3 gaze =
            found->second.personPath
            && !found->second.personPath->keyframes.empty()
            ? found->second.personPath->keyframes.back().gazeDirection
            : found->second.gazeDirection;
        gApp->editor.appendPersonPathKeyframe(
            *selection, atNs, *point, gaze);
        rebuildLightingAt(
            gApp->editor.status().playbackTimeNs,
            false);
        InvalidateRect(window, nullptr, FALSE);
        return;
    }
    if (tool == lumen::EditorTool::Erase) {
        gApp->leftDragging = true;
        gApp->lastEraseObject.reset();
        SetCapture(window);
        eraseAt(window, mouse);
        return;
    }
    if (tool == lumen::EditorTool::Paint) {
        const auto picked = pickScene(viewport, mouse);
        if (picked && picked->voxel) {
            gApp->editor.paintVoxel(
                *picked->voxel, lumen::SemanticClass::Fixture);
            InvalidateRect(window, nullptr, FALSE);
        }
        return;
    }
    if (tool == lumen::EditorTool::Knife) {
        const auto selection = gApp->editor.status().selection;
        const auto snapshot = gApp->store.snapshot();
        if (!selection
            || !snapshot.world->entities.contains(*selection)
            || lumen::editorObjectHidden(
                *snapshot.world, *selection)) {
            MessageBeep(MB_ICONINFORMATION);
            return;
        }
        gApp->leftDragging = true;
        gApp->dragChanged = false;
        gApp->knifeStartScreen = mouse;
        gApp->knifeCurrentScreen = mouse;
        SetCapture(window);
        InvalidateRect(window, nullptr, FALSE);
        return;
    }
    if (tool == lumen::EditorTool::Select) {
        if (gApp->snapStage != SnapStage::Inactive) {
            const auto vertex = pickAnyVertex(viewport, mouse);
            if (!vertex) {
                MessageBeep(MB_ICONINFORMATION);
                return;
            }
            if (gApp->snapStage == SnapStage::PickFrom) {
                gApp->snapFrom = std::pair{
                    vertex->entityId, vertex->vertexIndex};
                gApp->snapStage = SnapStage::PickTo;
            } else if (gApp->snapFrom) {
                gApp->editor.snapStoredSelection(
                    gApp->snapFrom->first,
                    gApp->snapFrom->second,
                    vertex->entityId,
                    vertex->vertexIndex);
                gApp->snapStage = SnapStage::Inactive;
                gApp->snapFrom.reset();
            }
            InvalidateRect(window, nullptr, FALSE);
            return;
        }
        const bool selectThrough =
            (GetAsyncKeyState(VK_MENU) & 0x8000) != 0;
        const bool additive =
            (GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0;
        const auto snapshot = gApp->store.snapshot();
        if (!selectThrough) {
            const auto pivot = selectedVertexPivot();
            if (pivot) {
                const auto axis =
                    pickTransformGizmo(viewport, mouse, *pivot);
                if (axis) {
                    gApp->activeGizmoAxis = axis;
                    gApp->gizmoDragging = true;
                    gApp->leftDragging = true;
                    gApp->dragChanged = false;
                    gApp->gizmoPivot = *pivot;
                    gApp->gizmoStartMouse = mouse;
                    gApp->transformOriginalMeshes.clear();
                    gApp->transformPreviewMeshes.clear();
                    for (const lumen::EditorVertexRef& reference :
                         gApp->editor.status().selectedVertexRefs) {
                        if (gApp->transformOriginalMeshes.contains(
                                reference.entityId)) {
                            continue;
                        }
                        const auto entity =
                            snapshot.world->entities.find(reference.entityId);
                        if (entity != snapshot.world->entities.end()) {
                            gApp->transformOriginalMeshes.emplace(
                                reference.entityId,
                                meshForEntity(entity->second));
                        }
                    }
                    gApp->transformPreviewMeshes =
                        gApp->transformOriginalMeshes;
                    SetCapture(window);
                    return;
                }
            }
        }

        std::optional<PickResult> picked;
        if (!selectThrough) {
            picked = pickZoneOutline(viewport, mouse);
            if (!picked) picked = pickScene(viewport, mouse);
            gApp->selectThroughIndex = 0;
        } else {
            const bool repeated =
                std::abs(mouse.x - gApp->lastSelectMouse.x) <= 5
                && std::abs(mouse.y - gApp->lastSelectMouse.y) <= 5;
            gApp->selectThroughIndex =
                repeated ? gApp->selectThroughIndex + 1 : 1;
            picked = pickScene(
                viewport, mouse, false, gApp->selectThroughIndex);
            if (!picked) {
                gApp->selectThroughIndex = 0;
                picked = pickScene(viewport, mouse);
            }
        }
        gApp->lastSelectMouse = mouse;
        const auto mode = gApp->editor.status().selectionMode;
        if (mode == lumen::EditorSelectionMode::Vertex) {
            const auto vertex = pickAnyVertex(viewport, mouse);
            if (vertex) {
                gApp->editor.selectEntityElement(
                    vertex->entityId, mode,
                    vertex->vertexIndex, additive);
            } else if (!additive) {
                gApp->editor.setSelection(std::nullopt);
            }
        } else if (mode != lumen::EditorSelectionMode::Object) {
            std::optional<std::size_t> element;
            if (picked && picked->kind == PickKind::Entity) {
                const auto entity =
                    snapshot.world->entities.find(picked->id);
                if (entity != snapshot.world->entities.end()
                    && !entity->second.locked) {
                    element = pickMeshElement(
                        entity->second, mode, viewport, mouse);
                    if (element) {
                        gApp->editor.selectEntityElement(
                            entity->first, mode, *element, additive);
                    }
                }
            }
            if (!element && !additive) {
                gApp->editor.setSelection(std::nullopt);
            }
        } else if (picked && picked->kind == PickKind::Entity) {
            const auto entity =
                snapshot.world->entities.find(picked->id);
            if (entity != snapshot.world->entities.end()
                && !entity->second.locked) {
                gApp->editor.selectEntityElement(
                    entity->first, mode, 0, additive);
            } else {
                const bool same = gApp->editor.status().selection
                    && *gApp->editor.status().selection == picked->id;
                gApp->editor.setSelection(
                    same ? std::nullopt
                         : std::optional<std::string>{picked->id});
            }
        } else {
            const bool same = picked && gApp->editor.status().selection
                && *gApp->editor.status().selection == picked->id;
            gApp->editor.setSelection(
                picked && !same
                    ? std::optional<std::string>{picked->id}
                    : std::nullopt);
        }
        InvalidateRect(window, nullptr, FALSE);
        return;
    }
    if (tool == lumen::EditorTool::Add
        || tool == lumen::EditorTool::Components
        || tool == lumen::EditorTool::Zones) {
        const auto point = mouseGroundPoint(viewport, mouse);
        if (!point) return;
        gApp->leftDragging = true;
        gApp->dragChanged = false;
        gApp->dragStartWorld = point;
        gApp->dragCurrentWorld = point;
        const lumen::Aabb bounds =
            creationBounds(*point, *point, tool);
        gApp->previewMesh = creationMesh(bounds, tool);
        SetCapture(window);
    }
    InvalidateRect(window, nullptr, FALSE);
}

void updateGizmoPreview(
    const RECT& viewport,
    const POINT& mouse) {
    if (!gApp->gizmoDragging || !gApp->activeGizmoAxis) return;
    gApp->transformPreviewMeshes = gApp->transformOriginalMeshes;
    gApp->gizmoTranslation = {};
    gApp->gizmoRotationRadians = 0.0;
    gApp->gizmoScaleFactors = {1.0, 1.0, 1.0};
    const LONG pointerDeltaX = mouse.x - gApp->gizmoStartMouse.x;
    const LONG pointerDeltaY = mouse.y - gApp->gizmoStartMouse.y;
    if (pointerDeltaX * pointerDeltaX
        + pointerDeltaY * pointerDeltaY < 25) {
        gApp->dragChanged = false;
        return;
    }

    const GizmoAxis axis = *gApp->activeGizmoAxis;
    const lumen::Vec3 direction = axisVector(axis);
    const auto pivotScreen = project(gApp->gizmoPivot, viewport);
    const double size = gizmoWorldSize(gApp->gizmoPivot, viewport);
    const auto endpointScreen =
        project(gApp->gizmoPivot + direction * size, viewport);
    if (!pivotScreen || !endpointScreen) return;
    const double precision =
        (GetKeyState(VK_SHIFT) & 0x8000) != 0 ? 0.1 : 1.0;

    if (gApp->transformMode == TransformMode::Rotate) {
        const double startAngle = std::atan2(
            static_cast<double>(
                gApp->gizmoStartMouse.y - pivotScreen->screen.y),
            static_cast<double>(
                gApp->gizmoStartMouse.x - pivotScreen->screen.x));
        const double currentAngle = std::atan2(
            static_cast<double>(mouse.y - pivotScreen->screen.y),
            static_cast<double>(mouse.x - pivotScreen->screen.x));
        double radians = currentAngle - startAngle;
        constexpr double pi = 3.14159265358979323846;
        while (radians > pi) radians -= 2.0 * pi;
        while (radians < -pi) radians += 2.0 * pi;
        gApp->gizmoRotationRadians = radians * precision;
    } else {
        const double axisX = static_cast<double>(
            endpointScreen->screen.x - pivotScreen->screen.x);
        const double axisY = static_cast<double>(
            endpointScreen->screen.y - pivotScreen->screen.y);
        const double screenLengthSquared = axisX * axisX + axisY * axisY;
        if (screenLengthSquared <= 1e-6) return;
        const double mouseX =
            static_cast<double>(mouse.x - gApp->gizmoStartMouse.x);
        const double mouseY =
            static_cast<double>(mouse.y - gApp->gizmoStartMouse.y);
        const double normalizedAmount =
            (mouseX * axisX + mouseY * axisY)
            / screenLengthSquared * precision;
        if (gApp->transformMode == TransformMode::Translate) {
            gApp->gizmoTranslation =
                direction * (normalizedAmount * size);
        } else {
            const double factor =
                std::max(0.05, 1.0 + normalizedAmount);
            if (axis == GizmoAxis::X) gApp->gizmoScaleFactors.x = factor;
            else if (axis == GizmoAxis::Y) gApp->gizmoScaleFactors.y = factor;
            else gApp->gizmoScaleFactors.z = factor;
        }
    }

    for (const lumen::EditorVertexRef& reference :
         gApp->editor.status().selectedVertexRefs) {
        const auto original =
            gApp->transformOriginalMeshes.find(reference.entityId);
        const auto preview =
            gApp->transformPreviewMeshes.find(reference.entityId);
        if (original == gApp->transformOriginalMeshes.end()
            || preview == gApp->transformPreviewMeshes.end()
            || reference.vertexIndex >= original->second.vertices.size()
            || reference.vertexIndex >= preview->second.vertices.size()) {
            continue;
        }
        const lumen::Vec3 source =
            original->second.vertices[reference.vertexIndex];
        lumen::Vec3 transformed = source;
        if (gApp->transformMode == TransformMode::Translate) {
            transformed = source + gApp->gizmoTranslation;
        } else if (gApp->transformMode == TransformMode::Rotate) {
            transformed = gApp->gizmoPivot + rotateEntityPoint(
                source - gApp->gizmoPivot,
                direction * gApp->gizmoRotationRadians);
        } else {
            const lumen::Vec3 relative = source - gApp->gizmoPivot;
            transformed = gApp->gizmoPivot + lumen::Vec3{
                relative.x * gApp->gizmoScaleFactors.x,
                relative.y * gApp->gizmoScaleFactors.y,
                relative.z * gApp->gizmoScaleFactors.z,
            };
        }
        preview->second.vertices[reference.vertexIndex] = transformed;
    }
    gApp->dragChanged =
        lumen::lengthSquared(gApp->gizmoTranslation) > 1e-10
        || std::abs(gApp->gizmoRotationRadians) > 1e-7
        || std::abs(gApp->gizmoScaleFactors.x - 1.0) > 1e-7
        || std::abs(gApp->gizmoScaleFactors.y - 1.0) > 1e-7
        || std::abs(gApp->gizmoScaleFactors.z - 1.0) > 1e-7;
}

void updateViewportAction(HWND window, const POINT& mouse) {
    if (!gApp->leftDragging) return;
    RECT viewport{0, 58, gApp->width - inspectorWidth(), gApp->height};
    if (gApp->editor.status().tool == lumen::EditorTool::Erase) {
        eraseAt(window, mouse);
        return;
    }
    if (gApp->editor.status().tool == lumen::EditorTool::Knife) {
        gApp->knifeCurrentScreen = mouse;
        gApp->dragChanged =
            screenSegmentDistance(
                mouse,
                gApp->knifeStartScreen,
                gApp->knifeStartScreen) > 2.0;
        InvalidateRect(window, nullptr, FALSE);
        return;
    }
    if (gApp->gizmoDragging) {
        updateGizmoPreview(viewport, mouse);
        InvalidateRect(window, nullptr, FALSE);
        return;
    }
    const auto current = mouseGroundPoint(viewport, mouse);
    if (!current || !gApp->dragStartWorld) return;
    gApp->dragCurrentWorld = current;
    gApp->dragChanged = lumen::distance(
        *gApp->dragStartWorld, *gApp->dragCurrentWorld) > 0.01;
    const lumen::Aabb bounds = creationBounds(
        *gApp->dragStartWorld,
        *gApp->dragCurrentWorld,
        gApp->editor.status().tool);
    gApp->previewMesh =
        creationMesh(bounds, gApp->editor.status().tool);
    InvalidateRect(window, nullptr, FALSE);
}

void finishViewportAction(HWND window) {
    if (!gApp->leftDragging) return;
    const auto tool = gApp->editor.status().tool;
    if (tool == lumen::EditorTool::Knife && gApp->dragChanged
        && gApp->editor.status().selection) {
        RECT viewport{
            0, 58, gApp->width - inspectorWidth(), gApp->height};
        gApp->editor.splitEntityEdges(
            *gApp->editor.status().selection,
            knifeSplitsForSelection(viewport));
    } else if (gApp->gizmoDragging && gApp->dragChanged) {
        if (gApp->transformMode == TransformMode::Translate) {
            gApp->editor.transformSelectedVertices(
                gApp->gizmoTranslation);
        } else if (gApp->transformMode == TransformMode::Rotate
                   && gApp->activeGizmoAxis) {
            gApp->editor.rotateSelectedVertices(
                axisVector(*gApp->activeGizmoAxis),
                gApp->gizmoRotationRadians,
                gApp->gizmoPivot);
        } else if (gApp->transformMode == TransformMode::Scale) {
            gApp->editor.scaleSelectedVertices(
                gApp->gizmoScaleFactors,
                gApp->gizmoPivot);
        }
    } else if (gApp->dragStartWorld && gApp->dragCurrentWorld
               && (tool == lumen::EditorTool::Add
                   || tool == lumen::EditorTool::Components
                   || tool == lumen::EditorTool::Zones)) {
        std::string id;
        if (tool == lumen::EditorTool::Add) {
            id = lumen::toString(gApp->editor.status().primitive)
                + "-" + std::to_string(gApp->nextPrimitive++);
        } else if (tool == lumen::EditorTool::Components) {
            switch (gApp->editor.status().componentPreset) {
            case lumen::ComponentPreset::HingedDoor: id = "hinged-door-"; break;
            case lumen::ComponentPreset::SlidingDoor: id = "sliding-door-"; break;
            case lumen::ComponentPreset::Window: id = "window-"; break;
            case lumen::ComponentPreset::Mirror: id = "mirror-"; break;
            case lumen::ComponentPreset::Furniture: id = "furniture-"; break;
            case lumen::ComponentPreset::Camera: id = "camera-"; break;
            case lumen::ComponentPreset::Person: id = "person-"; break;
            }
            id += std::to_string(gApp->nextComponent++);
        } else {
            id = "zone-" + std::to_string(gApp->nextZone++);
        }
        const lumen::Aabb bounds = lumen::boundsForVertices(
            gApp->previewMesh.vertices);
        gApp->editor.placeComponent(entityForCreation(id, bounds, tool));
    }
    gApp->leftDragging = false;
    gApp->gizmoDragging = false;
    gApp->activeGizmoAxis.reset();
    gApp->dragChanged = false;
    gApp->dragStartWorld.reset();
    gApp->dragCurrentWorld.reset();
    gApp->previewMesh = {};
    gApp->transformOriginalMeshes.clear();
    gApp->transformPreviewMeshes.clear();
    gApp->gizmoTranslation = {};
    gApp->gizmoRotationRadians = 0.0;
    gApp->gizmoScaleFactors = {1.0, 1.0, 1.0};
    gApp->lastEraseObject.reset();
    gApp->knifeStartScreen = {};
    gApp->knifeCurrentScreen = {};
    ReleaseCapture();
    InvalidateRect(window, nullptr, FALSE);
}

void cancelViewportAction(HWND window, bool releaseCapture) {
    if (!gApp->leftDragging) return;
    gApp->leftDragging = false;
    gApp->gizmoDragging = false;
    gApp->activeGizmoAxis.reset();
    gApp->dragChanged = false;
    gApp->dragStartWorld.reset();
    gApp->dragCurrentWorld.reset();
    gApp->previewMesh = {};
    gApp->transformOriginalMeshes.clear();
    gApp->transformPreviewMeshes.clear();
    gApp->gizmoTranslation = {};
    gApp->gizmoRotationRadians = 0.0;
    gApp->gizmoScaleFactors = {1.0, 1.0, 1.0};
    gApp->lastEraseObject.reset();
    gApp->knifeStartScreen = {};
    gApp->knifeCurrentScreen = {};
    if (releaseCapture) ReleaseCapture();
    InvalidateRect(window, nullptr, FALSE);
}

void activatePickedComponent(HWND window, const POINT& mouse) {
    RECT viewport{0, 58, gApp->width - inspectorWidth(), gApp->height};
    const auto picked = pickScene(viewport, mouse);
    if (!picked || picked->kind != PickKind::Entity) return;
    const auto snapshot = gApp->store.snapshot();
    const auto found = snapshot.world->entities.find(picked->id);
    if (found == snapshot.world->entities.end()) return;
    if (found->second.kind == lumen::EntityKind::HingedDoor
        || found->second.kind == lumen::EntityKind::SlidingPanel) {
        gApp->editor.setComponentParameter(
            found->first, found->second.parameter < 0.5 ? 1.0 : 0.0);
        InvalidateRect(window, nullptr, FALSE);
    }
}

void cancelSnapMode(HWND window) {
    if (gApp->snapStage == SnapStage::Inactive) return;
    gApp->editor.cancelStoredSnapSelection();
    gApp->snapStage = SnapStage::Inactive;
    gApp->snapFrom.reset();
    InvalidateRect(window, nullptr, FALSE);
}

void beginSnapMode(HWND window) {
    if (!hasEditableSelection()) return;
    gApp->editor.storeSnapSelection();
    gApp->snapStage = SnapStage::PickFrom;
    gApp->snapFrom.reset();
    InvalidateRect(window, nullptr, FALSE);
}

void focusSelection(HWND window) {
    std::optional<lumen::Vec3> focus = selectedVertexPivot();
    const auto snapshot = gApp->store.snapshot();
    const auto& status = gApp->editor.status();
    if (!focus && status.selection) {
        if (const auto entity =
                snapshot.world->entities.find(*status.selection);
            entity != snapshot.world->entities.end()) {
            focus = boundsForEntityDisplay(entity->second).center();
        } else if (const auto surface =
                       snapshot.world->surfaces.find(*status.selection);
                   surface != snapshot.world->surfaces.end()
                   && !surface->second.vertices.empty()) {
            lumen::Vec3 center{};
            for (const lumen::Vec3& vertex : surface->second.vertices) {
                center = center + vertex;
            }
            focus = center / static_cast<double>(
                surface->second.vertices.size());
        }
    }
    if (!focus) return;
    lumen::EditorCamera camera = gApp->editor.camera();
    camera.position = *focus
        - lumen::cameraBasis(camera).forward * 5.0;
    gApp->editor.setCamera(camera);
    InvalidateRect(window, nullptr, FALSE);
}

enum ContextCommand : UINT {
    ContextMove = 4101,
    ContextRotate,
    ContextScale,
    ContextSnap,
    ContextExtrude,
    ContextFocus,
    ContextToggleDoor,
    ContextDelete,
    ContextClear,
    ContextObjectMode,
    ContextVertexMode,
    ContextEdgeMode,
    ContextFaceMode,
};

enum MenuCommand : UINT {
    MenuFileNew = 5101,
    MenuFileOpen,
    MenuFileSave,
    MenuFileSaveAs,
    MenuFileExit,
    MenuEditUndo,
    MenuEditRedo,
    MenuViewTools,
    MenuViewOutliner,
    MenuViewOptions,
    MenuViewFramerate,
    MenuObjectHide,
    MenuObjectShowAll,
    MenuHelpAbout,
};

HMENU createEditorMenu() {
    HMENU menuBar = CreateMenu();
    HMENU file = CreatePopupMenu();
    AppendMenuA(file, MF_STRING, MenuFileNew, "&New Default Home\tCtrl+N");
    AppendMenuA(file, MF_STRING, MenuFileOpen, "&Open Layout...\tCtrl+O");
    AppendMenuA(file, MF_SEPARATOR, 0, nullptr);
    AppendMenuA(file, MF_STRING, MenuFileSave, "&Save\tCtrl+S");
    AppendMenuA(file, MF_STRING, MenuFileSaveAs, "Save &As...");
    AppendMenuA(file, MF_SEPARATOR, 0, nullptr);
    AppendMenuA(file, MF_STRING, MenuFileExit, "E&xit");
    AppendMenuA(
        menuBar, MF_POPUP,
        reinterpret_cast<UINT_PTR>(file), "&File");

    HMENU edit = CreatePopupMenu();
    AppendMenuA(edit, MF_STRING, MenuEditUndo, "&Undo\tCtrl+Z");
    AppendMenuA(edit, MF_STRING, MenuEditRedo, "&Redo\tCtrl+Y");
    AppendMenuA(
        menuBar, MF_POPUP,
        reinterpret_cast<UINT_PTR>(edit), "&Edit");

    HMENU view = CreatePopupMenu();
    AppendMenuA(view, MF_STRING, MenuViewTools, "&Tools");
    AppendMenuA(view, MF_STRING, MenuViewOutliner, "&Object Explorer");
    AppendMenuA(view, MF_STRING, MenuViewOptions, "&Options");
    AppendMenuA(view, MF_SEPARATOR, 0, nullptr);
    AppendMenuA(
        view, MF_STRING, MenuViewFramerate,
        "Show &Framerate");
    AppendMenuA(
        menuBar, MF_POPUP,
        reinterpret_cast<UINT_PTR>(view), "&View");

    HMENU object = CreatePopupMenu();
    AppendMenuA(
        object, MF_STRING, MenuObjectHide,
        "&Hide Selected\tH");
    AppendMenuA(
        object, MF_STRING, MenuObjectShowAll,
        "Show &All Hidden\tAlt+H");
    AppendMenuA(
        menuBar, MF_POPUP,
        reinterpret_cast<UINT_PTR>(object), "&Object");

    HMENU help = CreatePopupMenu();
    AppendMenuA(
        help, MF_STRING, MenuHelpAbout,
        "&About Light Engine");
    AppendMenuA(
        menuBar, MF_POPUP,
        reinterpret_cast<UINT_PTR>(help), "&Help");
    return menuBar;
}

std::optional<std::filesystem::path> chooseProjectFolder(
    HWND owner,
    const wchar_t* title) {
    IFileOpenDialog* dialog{};
    const HRESULT created = CoCreateInstance(
        CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER,
        IID_PPV_ARGS(&dialog));
    if (FAILED(created)) return std::nullopt;
    DWORD options{};
    dialog->GetOptions(&options);
    dialog->SetOptions(
        options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM
        | FOS_PATHMUSTEXIST);
    dialog->SetTitle(title);
    const HRESULT shown = dialog->Show(owner);
    if (FAILED(shown)) {
        dialog->Release();
        return std::nullopt;
    }
    IShellItem* item{};
    const HRESULT result = dialog->GetResult(&item);
    if (FAILED(result)) {
        dialog->Release();
        return std::nullopt;
    }
    PWSTR pathText{};
    const HRESULT named =
        item->GetDisplayName(SIGDN_FILESYSPATH, &pathText);
    std::optional<std::filesystem::path> path;
    if (SUCCEEDED(named) && pathText) {
        path = std::filesystem::path(pathText);
    }
    CoTaskMemFree(pathText);
    item->Release();
    dialog->Release();
    return path;
}

std::optional<std::filesystem::path> chooseSaveProjectFolder(
    HWND owner) {
    IFileSaveDialog* dialog{};
    const HRESULT created = CoCreateInstance(
        CLSID_FileSaveDialog, nullptr, CLSCTX_INPROC_SERVER,
        IID_PPV_ARGS(&dialog));
    if (FAILED(created)) return std::nullopt;
    const COMDLG_FILTERSPEC fileTypes[] = {
        {L"Light Engine layout (*.lumenworld)", L"*.lumenworld"},
    };
    dialog->SetFileTypes(1, fileTypes);
    dialog->SetFileTypeIndex(1);
    dialog->SetDefaultExtension(L"lumenworld");
    dialog->SetFileName(L"home.lumenworld");
    dialog->SetTitle(L"Save Light Engine layout");
    const HRESULT shown = dialog->Show(owner);
    if (FAILED(shown)) {
        dialog->Release();
        return std::nullopt;
    }
    IShellItem* item{};
    const HRESULT result = dialog->GetResult(&item);
    if (FAILED(result)) {
        dialog->Release();
        return std::nullopt;
    }
    PWSTR pathText{};
    const HRESULT named =
        item->GetDisplayName(SIGDN_FILESYSPATH, &pathText);
    std::optional<std::filesystem::path> path;
    if (SUCCEEDED(named) && pathText) {
        std::filesystem::path selected(pathText);
        if (selected.extension() != L".lumenworld") {
            selected.replace_extension(L".lumenworld");
        }
        path = std::move(selected);
    }
    CoTaskMemFree(pathText);
    item->Release();
    dialog->Release();
    return path;
}

void updateWindowTitle(HWND window) {
    std::string title = "Light Engine - Spatial Twin Editor";
    if (!gApp->projectPath.empty()) {
        title += " - "
            + gApp->projectPath.filename().string();
    } else {
        title += " - Default Home";
    }
    if (gApp->store.snapshot().revision != gApp->savedRevision) {
        title += " *";
    }
    SetWindowTextA(window, title.c_str());
    gApp->titleRevision = gApp->store.snapshot().revision;
}

void resetTransientEditorState(HWND window) {
    cancelViewportAction(window, true);
    cancelSnapMode(window);
    gApp->collapsedCollections.clear();
    gApp->selectedCollection.reset();
    gApp->outlinerScroll = 0;
    gApp->lightingEngine.reset();
    gApp->lightingRevision =
        std::numeric_limits<std::uint64_t>::max();
    gApp->simulationTimeMs = 0;
    gApp->simulationTimeExactMs = 0.0;
    gApp->simulationStepBudget = 0.0;
    refreshLighting(true);
    updateWindowTitle(window);
    InvalidateRect(window, nullptr, FALSE);
}

bool saveLayout(HWND window, bool chooseFolder) {
    try {
        if (chooseFolder || gApp->projectPath.empty()) {
            const auto selected = chooseSaveProjectFolder(window);
            if (!selected) return false;
            gApp->projectPath = *selected;
        }
        lumen::WorldProjectStore::save(
            gApp->projectPath, gApp->store.snapshot());
        gApp->savedRevision = gApp->store.snapshot().revision;
        updateWindowTitle(window);
        MessageBoxA(
            window,
            "The complete layout was saved atomically.",
            "Light Engine", MB_OK | MB_ICONINFORMATION);
        return true;
    } catch (const std::exception& error) {
        MessageBoxA(
            window, error.what(), "Could not save layout",
            MB_OK | MB_ICONERROR);
        return false;
    }
}

bool confirmSaveBeforeReplacing(HWND window) {
    if (gApp->store.snapshot().revision == gApp->savedRevision) {
        return true;
    }
    const int decision = MessageBoxA(
        window,
        "Save changes to the current layout before continuing?",
        "Unsaved Light Engine layout",
        MB_YESNOCANCEL | MB_ICONWARNING);
    if (decision == IDCANCEL) return false;
    if (decision == IDYES) return saveLayout(window, false);
    return decision == IDNO;
}

void openLayout(HWND window) {
    const auto selected = chooseProjectFolder(
        window, L"Open a .lumenworld layout folder");
    if (!selected) return;
    if (!confirmSaveBeforeReplacing(window)) return;
    try {
        lumen::SpatialWorld world =
            lumen::WorldProjectStore::load(*selected);
        gApp->store.reset(std::move(world));
        gApp->editor.worldReloaded();
        gApp->projectPath = *selected;
        gApp->savedRevision = 0;
        resetTransientEditorState(window);
    } catch (const std::exception& error) {
        MessageBoxA(
            window, error.what(), "Could not open layout",
            MB_OK | MB_ICONERROR);
    }
}

void executeMenuCommand(HWND window, UINT command) {
    switch (command) {
    case MenuFileNew:
        if (!confirmSaveBeforeReplacing(window)) break;
        gApp->store.reset(lumen::defaultEditorHome());
        gApp->editor.worldReloaded();
        gApp->projectPath.clear();
        gApp->savedRevision = 0;
        resetTransientEditorState(window);
        break;
    case MenuFileOpen:
        openLayout(window);
        break;
    case MenuFileSave:
        saveLayout(window, false);
        break;
    case MenuFileSaveAs:
        saveLayout(window, true);
        break;
    case MenuFileExit:
        PostMessage(window, WM_CLOSE, 0, 0);
        break;
    case MenuEditUndo:
        gApp->editor.handleKey("Ctrl+Z");
        refreshLighting(true);
        InvalidateRect(window, nullptr, FALSE);
        break;
    case MenuEditRedo:
        gApp->editor.handleKey("Ctrl+Y");
        refreshLighting(true);
        InvalidateRect(window, nullptr, FALSE);
        break;
    case MenuViewTools:
        gApp->inspectorTab = InspectorTab::Tools;
        InvalidateRect(window, nullptr, FALSE);
        break;
    case MenuViewOutliner:
        gApp->inspectorTab = InspectorTab::Outliner;
        InvalidateRect(window, nullptr, FALSE);
        break;
    case MenuViewOptions:
        gApp->inspectorTab = InspectorTab::Options;
        InvalidateRect(window, nullptr, FALSE);
        break;
    case MenuViewFramerate:
        gApp->showFramerate = !gApp->showFramerate;
        InvalidateRect(window, nullptr, FALSE);
        break;
    case MenuObjectHide:
        if (gApp->editor.status().selection) {
            gApp->editor.setObjectHidden(
                *gApp->editor.status().selection, true);
            gApp->inspectorTab = InspectorTab::Outliner;
            InvalidateRect(window, nullptr, FALSE);
        }
        break;
    case MenuObjectShowAll: {
        const auto snapshot = gApp->store.snapshot();
        std::vector<std::string> hidden;
        for (const auto& [id, entity] : snapshot.world->entities) {
            static_cast<void>(entity);
            if (lumen::editorObjectHidden(*snapshot.world, id)) {
                hidden.push_back(id);
            }
        }
        for (const auto& [id, surface] : snapshot.world->surfaces) {
            static_cast<void>(surface);
            if (lumen::editorObjectHidden(*snapshot.world, id)) {
                hidden.push_back(id);
            }
        }
        for (const std::string& id : hidden) {
            gApp->editor.setObjectHidden(id, false);
        }
        InvalidateRect(window, nullptr, FALSE);
        break;
    }
    case MenuHelpAbout:
        MessageBoxA(
            window,
            "Light Engine 0.7\n\nContinuous spatial twin editor\n"
            "with deterministic gaze-driven lighting.",
            "About Light Engine",
            MB_OK | MB_ICONINFORMATION);
        break;
    default:
        break;
    }
}

void executeContextCommand(
    HWND window,
    UINT command) {
    switch (command) {
    case ContextMove:
        gApp->transformMode = TransformMode::Translate;
        break;
    case ContextRotate:
        gApp->transformMode = TransformMode::Rotate;
        break;
    case ContextScale:
        gApp->transformMode = TransformMode::Scale;
        break;
    case ContextSnap:
        beginSnapMode(window);
        return;
    case ContextExtrude:
        handleCommandKey(window, 'X');
        return;
    case ContextFocus:
        focusSelection(window);
        return;
    case ContextToggleDoor:
        if (gApp->editor.status().selection) {
            const auto snapshot = gApp->store.snapshot();
            const auto entity = snapshot.world->entities.find(
                *gApp->editor.status().selection);
            if (entity != snapshot.world->entities.end()
                && (entity->second.kind == lumen::EntityKind::HingedDoor
                    || entity->second.kind
                        == lumen::EntityKind::SlidingPanel)) {
                gApp->editor.setComponentParameter(
                    entity->first,
                    entity->second.parameter < 0.5 ? 1.0 : 0.0);
            }
        }
        break;
    case ContextDelete:
        if (canDeleteObjectSelection()) {
            gApp->editor.deleteSelection();
        }
        break;
    case ContextClear:
        gApp->editor.setSelection(std::nullopt);
        break;
    case ContextObjectMode:
    case ContextVertexMode:
    case ContextEdgeMode:
    case ContextFaceMode:
        gApp->editor.setSelectionMode(
            static_cast<lumen::EditorSelectionMode>(
                command - ContextObjectMode));
        break;
    default:
        return;
    }
    InvalidateRect(window, nullptr, FALSE);
}

void showViewportContextMenu(
    HWND window,
    POINT clientPoint) {
    HMENU menu = CreatePopupMenu();
    HMENU selectionModes = CreatePopupMenu();
    const auto activeMode = gApp->editor.status().selectionMode;
    const auto appendMode = [&](UINT command,
                                const char* label,
                                lumen::EditorSelectionMode mode) {
        AppendMenuA(
            selectionModes,
            MF_STRING | (activeMode == mode ? MF_CHECKED : 0),
            command, label);
    };
    appendMode(ContextObjectMode, "Object", lumen::EditorSelectionMode::Object);
    appendMode(ContextVertexMode, "Vertex", lumen::EditorSelectionMode::Vertex);
    appendMode(ContextEdgeMode, "Edge", lumen::EditorSelectionMode::Edge);
    appendMode(ContextFaceMode, "Face", lumen::EditorSelectionMode::Face);
    AppendMenuA(
        menu, MF_POPUP, reinterpret_cast<UINT_PTR>(selectionModes),
        "Selection mode");

    if (hasEditableSelection()) {
        AppendMenuA(menu, MF_SEPARATOR, 0, nullptr);
        AppendMenuA(
            menu,
            MF_STRING | (gApp->transformMode == TransformMode::Translate
                ? MF_CHECKED : 0),
            ContextMove, "Move gizmo");
        AppendMenuA(
            menu,
            MF_STRING | (gApp->transformMode == TransformMode::Rotate
                ? MF_CHECKED : 0),
            ContextRotate, "Rotate gizmo");
        AppendMenuA(
            menu,
            MF_STRING | (gApp->transformMode == TransformMode::Scale
                ? MF_CHECKED : 0),
            ContextScale, "Scale gizmo");
        AppendMenuA(menu, MF_STRING, ContextSnap, "Snap vertices...");
        if (canExtrudeSelection()) {
            AppendMenuA(menu, MF_STRING, ContextExtrude, "Extrude face");
        }
    }

    const auto& status = gApp->editor.status();
    if (status.selection) {
        AppendMenuA(menu, MF_SEPARATOR, 0, nullptr);
        AppendMenuA(menu, MF_STRING, ContextFocus, "Frame selection");
        const auto snapshot = gApp->store.snapshot();
        const auto entity =
            snapshot.world->entities.find(*status.selection);
        if (entity != snapshot.world->entities.end()
            && (entity->second.kind == lumen::EntityKind::HingedDoor
                || entity->second.kind
                    == lumen::EntityKind::SlidingPanel)) {
            AppendMenuA(menu, MF_STRING, ContextToggleDoor,
                        entity->second.parameter < 0.5
                            ? "Open door" : "Close door");
        }
        if (canDeleteObjectSelection()) {
            AppendMenuA(menu, MF_STRING, ContextDelete, "Delete object");
        }
        AppendMenuA(menu, MF_STRING, ContextClear, "Deselect all");
    }

    POINT screenPoint = clientPoint;
    ClientToScreen(window, &screenPoint);
    const UINT command = TrackPopupMenu(
        menu,
        TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY,
        screenPoint.x, screenPoint.y, 0, window, nullptr);
    DestroyMenu(menu);
    if (command != 0) executeContextCommand(window, command);
}

enum OutlinerContextCommand : UINT {
    OutlinerShowHide = 5301,
    OutlinerFrame,
    OutlinerMove,
    OutlinerNewRoot,
    OutlinerNewChild,
    OutlinerRename,
};

void showOutlinerContextMenu(
    HWND window,
    POINT clientPoint) {
    const int panelLeft = gApp->width - inspectorWidth();
    std::optional<OutlinerRow> hit;
    for (const OutlinerRow& row : outlinerRows(panelLeft)) {
        if (row.kind != OutlinerRowKind::Section
            && pointInRectangle(clientPoint, row.bounds)) {
            hit = row;
            break;
        }
    }
    if (hit && hit->kind == OutlinerRowKind::Object) {
        gApp->editor.setSelection(hit->id);
    } else if (hit
               && hit->kind == OutlinerRowKind::Collection) {
        gApp->selectedCollection = hit->id;
    }

    HMENU menu = CreatePopupMenu();
    if (hit && hit->kind == OutlinerRowKind::Object) {
        AppendMenuA(
            menu, MF_STRING, OutlinerShowHide,
            hit->hidden ? "Show in viewport" : "Hide in viewport");
        if (!hit->hidden) {
            AppendMenuA(
                menu, MF_STRING, OutlinerFrame,
                "Frame object");
        }
        if (gApp->selectedCollection) {
            AppendMenuA(
                menu, MF_STRING, OutlinerMove,
                ("Move to " + *gApp->selectedCollection).c_str());
        }
        AppendMenuA(menu, MF_SEPARATOR, 0, nullptr);
    }
    AppendMenuA(
        menu, MF_STRING, OutlinerNewRoot,
        "New root collection...");
    if (gApp->selectedCollection) {
        AppendMenuA(
            menu, MF_STRING, OutlinerNewChild,
            "New nested collection...");
        AppendMenuA(
            menu, MF_STRING, OutlinerRename,
            "Rename collection...");
    }
    POINT screenPoint = clientPoint;
    ClientToScreen(window, &screenPoint);
    const UINT command = TrackPopupMenu(
        menu,
        TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY,
        screenPoint.x, screenPoint.y, 0, window, nullptr);
    DestroyMenu(menu);
    if (command == 0) return;
    if (command == OutlinerShowHide && hit) {
        gApp->editor.setObjectHidden(hit->id, !hit->hidden);
    } else if (command == OutlinerFrame) {
        focusSelection(window);
    } else if (command == OutlinerMove
               && hit && gApp->selectedCollection) {
        gApp->editor.setObjectCollection(
            hit->id, *gApp->selectedCollection);
    } else if (command == OutlinerNewRoot
               || command == OutlinerNewChild) {
        const auto name = promptForName(
            window,
            command == OutlinerNewRoot
                ? "New Collection" : "New Nested Collection",
            "Collection name:");
        if (name) {
            const std::string path =
                command == OutlinerNewChild
                    && gApp->selectedCollection
                ? *gApp->selectedCollection + '/' + *name
                : *name;
            gApp->editor.createCollection(path);
            gApp->selectedCollection = path;
        }
    } else if (
        command == OutlinerRename
        && gApp->selectedCollection) {
        const std::string oldPath = *gApp->selectedCollection;
        const auto name = promptForName(
            window, "Rename Collection",
            "New collection name:", collectionLeaf(oldPath));
        if (name) {
            const std::string parent =
                collectionParent(oldPath);
            const std::string replacement =
                parent.empty() ? *name : parent + '/' + *name;
            gApp->editor.renameCollection(
                oldPath, replacement);
            gApp->selectedCollection = replacement;
        }
    }
    InvalidateRect(window, nullptr, FALSE);
}

LRESULT CALLBACK windowProcedure(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
    switch (message) {
    case WM_GETMINMAXINFO: {
        auto* limits = reinterpret_cast<MINMAXINFO*>(lParam);
        limits->ptMinTrackSize = {1100, 700};
        return 0;
    }
    case WM_SIZE:
        gApp->width = LOWORD(lParam);
        gApp->height = HIWORD(lParam);
        return 0;
    case WM_PAINT:
        paint(window);
        return 0;
    case WM_COMMAND:
        executeMenuCommand(window, LOWORD(wParam));
        return 0;
    case WM_ERASEBKGND:
        return 1;
    case WM_SYSKEYDOWN:
        if (wParam >= '1' && wParam <= '6'
            && (GetKeyState(VK_MENU) & 0x8000) != 0) {
            handleCommandKey(window, wParam);
            return 0;
        }
        return DefWindowProc(window, message, wParam, lParam);
    case WM_KEYDOWN:
        if ((GetKeyState(VK_CONTROL) & 0x8000) != 0
            && wParam == 'S') {
            executeMenuCommand(window, MenuFileSave);
        } else if ((GetKeyState(VK_CONTROL) & 0x8000) != 0
                   && wParam == 'O') {
            executeMenuCommand(window, MenuFileOpen);
        } else if ((GetKeyState(VK_CONTROL) & 0x8000) != 0
                   && wParam == 'N') {
            executeMenuCommand(window, MenuFileNew);
        } else if ((GetKeyState(VK_MENU) & 0x8000) != 0
                   && wParam == 'H') {
            executeMenuCommand(window, MenuObjectShowAll);
        } else if (wParam == 'H'
                   && gApp->editor.status().selection) {
            executeMenuCommand(window, MenuObjectHide);
        } else if (wParam == VK_ESCAPE && gApp->leftDragging) {
            cancelViewportAction(window, true);
        } else if (wParam == VK_ESCAPE
                   && gApp->snapStage != SnapStage::Inactive) {
            cancelSnapMode(window);
        } else if (wParam == VK_APPS
                   || (wParam == VK_F10
                       && (GetKeyState(VK_SHIFT) & 0x8000) != 0)) {
            POINT point = gApp->mouse;
            if (!gApp->mouseInViewport) {
                point = {
                    (gApp->width - inspectorWidth()) / 2,
                    gApp->height / 2,
                };
            }
            showViewportContextMenu(window, point);
        } else if (isMovementKey(wParam)) {
            gApp->keys[static_cast<std::size_t>(wParam)] = true;
        } else if ((lParam & (1L << 30)) == 0) {
            handleCommandKey(window, wParam);
        }
        return 0;
    case WM_KEYUP:
        if (isMovementKey(wParam)) {
            gApp->keys[static_cast<std::size_t>(wParam)] = false;
        }
        return 0;
    case WM_LBUTTONDOWN:
        beginViewportAction(window, {GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)});
        return 0;
    case WM_LBUTTONUP:
        finishViewportAction(window);
        return 0;
    case WM_LBUTTONDBLCLK:
        activatePickedComponent(
            window, {GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)});
        return 0;
    case WM_RBUTTONUP: {
        if (gApp->leftDragging) {
            cancelViewportAction(window, true);
        } else if (gApp->snapStage != SnapStage::Inactive) {
            cancelSnapMode(window);
        } else if (
            GET_X_LPARAM(lParam)
                >= gApp->width - inspectorWidth()
            && gApp->inspectorTab == InspectorTab::Outliner) {
            showOutlinerContextMenu(
                window,
                {GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)});
        } else {
            showViewportContextMenu(
                window,
                {GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)});
        }
        return 0;
    }
    case WM_CONTEXTMENU:
        return 0;
    case WM_MOUSEWHEEL: {
        POINT client{
            GET_X_LPARAM(lParam),
            GET_Y_LPARAM(lParam),
        };
        ScreenToClient(window, &client);
        if (client.x >= gApp->width - inspectorWidth()
            && gApp->inspectorTab == InspectorTab::Outliner) {
            const int direction =
                GET_WHEEL_DELTA_WPARAM(wParam) > 0 ? -72 : 72;
            const std::size_t rowCount =
                outlinerRows(
                    gApp->width - inspectorWidth()).size();
            const int contentBottom =
                224 + static_cast<int>(rowCount) * 24;
            const int maximumScroll = std::max(
                0, contentBottom - (gApp->height - 34));
            gApp->outlinerScroll = std::clamp(
                gApp->outlinerScroll + direction,
                0, maximumScroll);
            InvalidateRect(window, nullptr, FALSE);
            return 0;
        }
        const double delta = GET_WHEEL_DELTA_WPARAM(wParam) > 0 ? -3.0 : 3.0;
        const double current = gApp->editor.camera().horizontalFovDegrees;
        gApp->editor.setCameraFov(std::clamp(current + delta, 20.0, 140.0));
        InvalidateRect(window, nullptr, FALSE);
        return 0;
    }
    case WM_MBUTTONDOWN:
        gApp->rotatingView = true;
        gApp->lastMouse = {GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
        SetCapture(window);
        SetCursor(LoadCursor(nullptr, IDC_SIZEALL));
        return 0;
    case WM_MBUTTONUP:
        gApp->rotatingView = false;
        ReleaseCapture();
        SetCursor(LoadCursor(nullptr, IDC_ARROW));
        return 0;
    case WM_MOUSEMOVE: {
        const POINT current{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
        gApp->mouse = current;
        gApp->mouseInViewport = current.x >= 0
            && current.x < gApp->width - inspectorWidth()
            && current.y >= 58 && current.y < gApp->height;
        if (gApp->rotatingView) {
            gApp->pendingLookX +=
                static_cast<double>(current.x - gApp->lastMouse.x);
            gApp->pendingLookY +=
                static_cast<double>(current.y - gApp->lastMouse.y);
            gApp->lastMouse = current;
            return 0;
        } else if (gApp->leftDragging) {
            updateViewportAction(window, current);
        }
        InvalidateRect(window, nullptr, FALSE);
        return 0;
    }
    case WM_KILLFOCUS:
        gApp->keys.fill(false);
        gApp->rotatingView = false;
        gApp->pendingLookX = 0.0;
        gApp->pendingLookY = 0.0;
        cancelViewportAction(window, true);
        cancelSnapMode(window);
        ReleaseCapture();
        return 0;
    case WM_ACTIVATEAPP:
        if (wParam == FALSE) {
            gApp->keys.fill(false);
            gApp->pendingLookX = 0.0;
            gApp->pendingLookY = 0.0;
        }
        return 0;
    case WM_CANCELMODE:
        gApp->rotatingView = false;
        gApp->pendingLookX = 0.0;
        gApp->pendingLookY = 0.0;
        SetCursor(LoadCursor(nullptr, IDC_ARROW));
        cancelViewportAction(window, true);
        cancelSnapMode(window);
        return 0;
    case WM_CAPTURECHANGED:
        gApp->rotatingView = false;
        gApp->pendingLookX = 0.0;
        gApp->pendingLookY = 0.0;
        SetCursor(LoadCursor(nullptr, IDC_ARROW));
        cancelViewportAction(window, false);
        return 0;
    case WM_CLOSE:
        if (gApp->store.snapshot().revision
            != gApp->savedRevision) {
            const int choice = MessageBoxA(
                window,
                "Save changes to the current layout before closing?",
                "Light Engine",
                MB_YESNOCANCEL | MB_ICONQUESTION);
            if (choice == IDCANCEL) return 0;
            if (choice == IDYES
                && !saveLayout(window, false)) {
                return 0;
            }
        }
        DestroyWindow(window);
        return 0;
    case WM_DESTROY:
        PostQuitMessage(0);
        return 0;
    default:
        return DefWindowProc(window, message, wParam, lParam);
    }
}

} // namespace

int WINAPI WinMain(HINSTANCE instance, HINSTANCE, LPSTR, int showCommand) {
    SetProcessDPIAware();
    const HRESULT comResult =
        CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    gApp = std::make_unique<App>();
    gGpuRenderer = std::make_unique<
        lumen::editor_native::D3d11EditorRenderer>();
    const char* className = "LightEngineSpatialEditor";
    WNDCLASSA windowClass{};
    windowClass.style = CS_DBLCLKS;
    windowClass.lpfnWndProc = windowProcedure;
    windowClass.hInstance = instance;
    windowClass.lpszClassName = className;
    windowClass.hCursor = LoadCursor(nullptr, IDC_ARROW);
    windowClass.hbrBackground = nullptr;
    if (!RegisterClassA(&windowClass)) return 2;

    HWND window = CreateWindowExA(
        0, className, "Light Engine - Spatial Twin Editor",
        WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT,
        gApp->width, gApp->height, nullptr, nullptr, instance, nullptr);
    if (!window) return 2;
    SetMenu(window, createEditorMenu());
    updateWindowTitle(window);
    refreshLighting(true);
    ShowWindow(window, showCommand);
    UpdateWindow(window);

    LARGE_INTEGER frequency{};
    LARGE_INTEGER previous{};
    QueryPerformanceFrequency(&frequency);
    QueryPerformanceCounter(&previous);
    constexpr double fixedStepSeconds = 1.0 / 120.0;
    double accumulator = 0.0;
    bool running = true;
    int exitCode = 0;
    while (running) {
        MSG message{};
        while (PeekMessage(&message, nullptr, 0, 0, PM_REMOVE)) {
            if (message.message == WM_QUIT) {
                running = false;
                exitCode = static_cast<int>(message.wParam);
                break;
            }
            TranslateMessage(&message);
            DispatchMessage(&message);
        }
        if (!running) break;

        LARGE_INTEGER now{};
        QueryPerformanceCounter(&now);
        const double elapsed = std::clamp(
            static_cast<double>(now.QuadPart - previous.QuadPart)
                / static_cast<double>(frequency.QuadPart),
            0.0, 0.1);
        previous = now;
        accumulator += elapsed;
        gApp->fpsWindowSeconds += elapsed;
        if (gApp->fpsWindowSeconds >= 0.5) {
            gApp->displayedFps =
                static_cast<double>(gApp->renderedFrames)
                / gApp->fpsWindowSeconds;
            gApp->renderedFrames = 0;
            gApp->fpsWindowSeconds = 0.0;
        }

        bool sceneChanged = false;
        while (accumulator >= fixedStepSeconds) {
            const bool lookChanged = updateLookInput();
            const bool movementChanged =
                updateMovement(fixedStepSeconds);
            sceneChanged = lookChanged
                || movementChanged || sceneChanged;
            if (gApp->editor.status().simulationPlaying) {
                const double rate = timelineRateFactor(
                    gApp->editor.status().playbackRate);
                gApp->simulationStepBudget += rate;
                while (gApp->simulationStepBudget >= 1.0) {
                    const std::int64_t driverStepNs =
                        static_cast<std::int64_t>(std::llround(
                            fixedStepSeconds * 1'000'000'000.0
                            / rate));
                    gApp->editor.advanceSimulation(driverStepNs);
                    refreshLighting();
                    sceneChanged = true;
                    gApp->simulationStepBudget -= 1.0;
                }
            } else if (
                gApp->lightingRevision
                != gApp->store.snapshot().revision) {
                refreshLighting(true);
                sceneChanged = true;
            }
            accumulator -= fixedStepSeconds;
        }
        if (sceneChanged || gApp->showFramerate) {
            InvalidateRect(window, nullptr, FALSE);
        }
        if (gApp->titleRevision
            != gApp->store.snapshot().revision) {
            updateWindowTitle(window);
        }

        if (GetUpdateRect(window, nullptr, FALSE)) {
            UpdateWindow(window);
        } else {
            Sleep(1);
        }
    }
    gGpuRenderer.reset();
    gApp.reset();
    if (SUCCEEDED(comResult)) CoUninitialize();
    return exitCode;
}
