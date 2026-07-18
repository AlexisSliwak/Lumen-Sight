#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <windowsx.h>
#include <dwmapi.h>

#include "lumen/editor.hpp"
#include "lumen/world.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <limits>
#include <map>
#include <memory>
#include <optional>
#include <set>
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
constexpr COLORREF kGreen = RGB(103, 232, 174);
constexpr COLORREF kAxisX = RGB(244, 104, 116);
constexpr COLORREF kAxisY = RGB(103, 232, 174);
constexpr COLORREF kAxisZ = RGB(90, 150, 255);

enum class TransformMode { Translate, Rotate, Scale };
enum class GizmoAxis { X, Y, Z };
enum class SnapStage { Inactive, PickFrom, PickTo };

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

    App()
        : store([] {
            lumen::SpatialWorld world;
            world.id = "native-editor";
            world.surfaces.emplace("thin-divider", lumen::SurfacePrimitive{
                "thin-divider",
                {{-3.0, 1.5, -3.0}, {3.0, 1.5, -3.0},
                 {3.0, 1.5, 3.0}, {-3.0, 1.5, 3.0}},
                {0.0, 1.0, 0.0},
                lumen::Material::Solid,
                lumen::SemanticClass::Structure,
                1.0,
                lumen::Provenance::Authored,
                false, true, true,
            });
            world.entities.emplace("studio-door", lumen::SpatialEntity{
                "studio-door", lumen::EntityKind::HingedDoor,
                {{-0.45, 0.0, 2.8}, {0.45, 2.1, 2.9}},
                {0.9, 0.0, 0.0}, {0.0, 90.0, 0.0},
                0.0, 1.0, true, true, false,
                {}, {}, {}, "hinged door",
            });
            return world;
        }()),
          editor(store) {
        for (int x = -6; x <= 6; ++x) {
            for (int z = -6; z <= 6; ++z) {
                if (std::abs(x) == 6 || std::abs(z) == 6 || ((x + z) % 7 == 0)) {
                    editor.addVoxel({x * 0.25, 0.0, z * 0.25},
                                    lumen::SemanticClass::Structure);
                }
            }
        }
    }
};

std::unique_ptr<App> gApp;

const char* transformLabel(TransformMode mode) {
    switch (mode) {
    case TransformMode::Translate: return "MOVE";
    case TransformMode::Rotate: return "ROTATE";
    case TransformMode::Scale: return "SCALE";
    }
    return "MOVE";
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

void fill(HDC dc, const RECT& rectangle, COLORREF color) {
    HBRUSH brush = CreateSolidBrush(color);
    FillRect(dc, &rectangle, brush);
    DeleteObject(brush);
}

void line(HDC dc, int x1, int y1, int x2, int y2, COLORREF color, int width = 1) {
    HPEN pen = CreatePen(PS_SOLID, width, color);
    HGDIOBJ old = SelectObject(dc, pen);
    MoveToEx(dc, x1, y1, nullptr);
    LineTo(dc, x2, y2);
    SelectObject(dc, old);
    DeleteObject(pen);
}

void text(HDC dc, int x, int y, const std::string& value,
          COLORREF color, int height = 16, int weight = FW_NORMAL) {
    HFONT font = CreateFontA(
        height, 0, 0, 0, weight, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY,
        DEFAULT_PITCH | FF_DONTCARE, "Segoe UI");
    HGDIOBJ old = SelectObject(dc, font);
    SetBkMode(dc, TRANSPARENT);
    SetTextColor(dc, color);
    TextOutA(dc, x, y, value.c_str(), static_cast<int>(value.size()));
    SelectObject(dc, old);
    DeleteObject(font);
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

std::optional<ProjectedPoint> project(const lumen::Vec3& point, const RECT& viewport) {
    const lumen::EditorCamera& camera = gApp->editor.camera();
    const lumen::EditorCameraBasis basis = lumen::cameraBasis(camera);
    const lumen::Vec3 relative = point - camera.position;
    const double depth = lumen::dot(relative, basis.forward);
    constexpr double clippingEpsilon = 1e-8;
    if (depth < camera.nearM - clippingEpsilon
        || depth > camera.farM + clippingEpsilon) {
        return std::nullopt;
    }
    const double projectionDepth =
        std::clamp(depth, camera.nearM, camera.farM);

    constexpr double radians = 3.14159265358979323846 / 180.0;
    const double width = static_cast<double>(viewport.right - viewport.left);
    const double focal = width
        / (2.0 * std::tan(camera.horizontalFovDegrees * radians * 0.5));
    const double centerX = (viewport.left + viewport.right) * 0.5;
    const double centerY = (viewport.top + viewport.bottom) * 0.5;
    const double projectedX =
        centerX + lumen::dot(relative, basis.right) * focal / projectionDepth;
    const double projectedY =
        centerY - lumen::dot(relative, basis.up) * focal / projectionDepth;
    return ProjectedPoint{{
        static_cast<LONG>(std::clamp(projectedX, -1000000.0, 1000000.0)),
        static_cast<LONG>(std::clamp(projectedY, -1000000.0, 1000000.0)),
    }, projectionDepth};
}

void line3d(HDC dc, const lumen::Vec3& start, const lumen::Vec3& end,
            const RECT& viewport, COLORREF color, int width = 1) {
    lumen::Vec3 clippedStart = start;
    lumen::Vec3 clippedEnd = end;
    const double viewportWidth =
        static_cast<double>(viewport.right - viewport.left);
    const double viewportHeight =
        static_cast<double>(viewport.bottom - viewport.top);
    if (viewportWidth <= 0.0 || viewportHeight <= 0.0
        || !lumen::clipSegmentToCameraFrustum(
            gApp->editor.camera(),
            viewportWidth / viewportHeight,
            clippedStart,
            clippedEnd)) {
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
    constexpr double radians = 3.14159265358979323846 / 180.0;
    const double focal = width
        / (2.0 * std::tan(camera.horizontalFovDegrees * radians * 0.5));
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
    HBRUSH brush = CreateSolidBrush(color);
    HPEN pen = CreatePen(PS_SOLID, 1, RGB(11, 20, 31));
    HGDIOBJ oldBrush = SelectObject(dc, brush);
    HGDIOBJ oldPen = SelectObject(dc, pen);
    Polygon(dc, points, 4);
    SelectObject(dc, oldBrush);
    SelectObject(dc, oldPen);
    DeleteObject(brush);
    DeleteObject(pen);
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
        if (entity.kind != lumen::EntityKind::LightZone) continue;
        ignored.push_back(id);
        const auto amount = lumen::segmentAabbHit(
            ray->start, ray->end, entity.currentBounds());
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

lumen::Vec3 entityPointToCurrent(
    const lumen::SpatialEntity& entity,
    lumen::Vec3 point) {
    constexpr double radians = 3.14159265358979323846 / 180.0;
    const double amount = std::clamp(entity.parameter, 0.0, 1.0);
    const lumen::Vec3 pivot = entity.closedBounds.min;
    point = rotateEntityPoint(
        point - pivot, entity.openRotationDegrees * (amount * radians));
    return point + pivot + entity.openOffset * amount;
}

lumen::EditorMesh meshForEntity(const lumen::SpatialEntity& entity) {
    lumen::EditorMesh mesh;
    if (!entity.controlVertices.empty()) {
        mesh = {
            entity.controlVertices,
            entity.controlEdges,
            entity.controlFaces,
        };
    } else {
        mesh = lumen::boxMesh(entity.closedBounds);
    }
    if (entity.parameter > 0.0) {
        for (lumen::Vec3& vertex : mesh.vertices) {
            vertex = entityPointToCurrent(entity, vertex);
        }
    }
    return mesh;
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

double gizmoWorldSize(
    const lumen::Vec3& pivot,
    const RECT& viewport) {
    const auto projected = project(pivot, viewport);
    if (!projected) return 0.8;
    constexpr double radians = 3.14159265358979323846 / 180.0;
    const double viewportWidth =
        static_cast<double>(viewport.right - viewport.left);
    const double focal = viewportWidth
        / (2.0 * std::tan(
            gApp->editor.camera().horizontalFovDegrees * radians * 0.5));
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
                entity.currentBounds().center(),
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
    for (const lumen::EditorVertexRef& reference : selected) {
        const auto found =
            snapshot.world->entities.find(reference.entityId);
        if (found == snapshot.world->entities.end()) continue;
        lumen::EditorMesh mesh = meshForEntity(found->second);
        if (const auto preview =
                gApp->transformPreviewMeshes.find(reference.entityId);
            preview != gApp->transformPreviewMeshes.end()) {
            mesh = preview->second;
        }
        if (reference.vertexIndex >= mesh.vertices.size()) continue;
        total = total + mesh.vertices[reference.vertexIndex];
        ++count;
    }
    return count == 0
        ? std::nullopt
        : std::optional<lumen::Vec3>{
            total / static_cast<double>(count)};
}

void drawEditableMesh(
    HDC dc,
    const lumen::EditorMesh& mesh,
    const RECT& viewport,
    COLORREF color,
    bool selected,
    const std::string& entityId = {}) {
    for (const auto& edge : mesh.edges) {
        if (edge[0] >= mesh.vertices.size() || edge[1] >= mesh.vertices.size()) {
            continue;
        }
        line3d(dc, mesh.vertices[edge[0]], mesh.vertices[edge[1]],
               viewport, color, selected ? 3 : 2);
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
                lumen::clipPolygonToCameraFrustum(
                    gApp->editor.camera(),
                    viewportWidth / viewportHeight,
                    worldFace);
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
    case lumen::EntityKind::HingedDoor: return kOrange;
    case lumen::EntityKind::SlidingPanel: return RGB(255, 198, 94);
    case lumen::EntityKind::Window: return RGB(107, 183, 255);
    case lumen::EntityKind::Camera: return kGreen;
    case lumen::EntityKind::LightZone: return kCyan;
    case lumen::EntityKind::Mirror: return RGB(190, 151, 255);
    case lumen::EntityKind::Furniture: return RGB(139, 224, 160);
    case lumen::EntityKind::Articulated: return RGB(255, 137, 184);
    }
    return kGreen;
}

void drawWorld(HDC dc, const RECT& viewport) {
    const auto snapshot = gApp->store.snapshot();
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
        if (gApp->editor.status().displayMode == lumen::DisplayMode::Voxels) {
            const int radius = std::clamp(
                static_cast<int>(140.0 / point->depth), 3, 9);
            drawDiamond(dc, point->screen, selected ? radius + 4 : radius, color);
        } else {
            HBRUSH brush = CreateSolidBrush(color);
            HGDIOBJ oldBrush = SelectObject(dc, brush);
            Ellipse(dc, point->screen.x - 3, point->screen.y - 3,
                    point->screen.x + 4, point->screen.y + 4);
            SelectObject(dc, oldBrush);
            DeleteObject(brush);
        }
    }

    for (const auto& [id, surface] : snapshot.world->surfaces) {
        static_cast<void>(id);
        if (!surface.active || surface.vertices.size() < 3) continue;
        const double viewportWidth =
            static_cast<double>(viewport.right - viewport.left);
        const double viewportHeight =
            static_cast<double>(viewport.bottom - viewport.top);
        if (viewportWidth <= 0.0 || viewportHeight <= 0.0) continue;
        const std::vector<lumen::Vec3> clipped =
            lumen::clipPolygonToCameraFrustum(
                gApp->editor.camera(),
                viewportWidth / viewportHeight,
                surface.vertices);
        if (clipped.size() < 3) continue;
        std::vector<POINT> points;
        points.reserve(clipped.size());
        for (const lumen::Vec3& vertex : clipped) {
            const auto projected = project(vertex, viewport);
            if (projected) points.push_back(projected->screen);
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
        translucentPolygon(
            dc, points,
            cameraContact ? RGB(76, 151, 162) : RGB(27, 91, 111),
            cameraContact ? static_cast<BYTE>(58) : static_cast<BYTE>(150));

        const bool selected = entityHasSelectedVertices(id)
            || (gApp->editor.status().selection
                && *gApp->editor.status().selection == id);
        HPEN pen = CreatePen(
            PS_SOLID, selected ? 4 : cameraContact ? 3 : 2,
            selected ? kOrange : cameraContact ? kGreen : kCyan);
        HGDIOBJ oldPen = SelectObject(dc, pen);
        Polyline(dc, points.data(), static_cast<int>(points.size()));
        line(dc, points.back().x, points.back().y,
             points.front().x, points.front().y,
             selected ? kOrange : cameraContact ? kGreen : kCyan,
             selected ? 4 : cameraContact ? 3 : 2);
        SelectObject(dc, oldPen);
        DeleteObject(pen);

        if (cameraContact) {
            LONG labelX = 0;
            LONG labelY = 0;
            for (const POINT& point : points) {
                labelX += point.x;
                labelY += point.y;
            }
            labelX /= static_cast<LONG>(points.size());
            labelY /= static_cast<LONG>(points.size());
            labelX = std::clamp(
                labelX, viewport.left + 18L, viewport.right - 230L);
            labelY = std::clamp(
                labelY, viewport.top + 18L, viewport.bottom - 30L);
            text(dc, labelX + 12, labelY + 12,
                 "CAMERA CONTACT / TRANSPARENT", kGreen, 12, FW_SEMIBOLD);
        } else if (selected && surface.locked) {
            text(dc, points.front().x + 12, points.front().y + 12,
                 "LOCKED SURFACE / ALT+LMB SELECT THROUGH",
                 kOrange, 12, FW_SEMIBOLD);
        }
    }

    // The grid is an editor overlay. Drawing it after reconstructed sheets
    // keeps working planes readable while editing dense geometry.
    drawGrid(dc, viewport);

    for (const auto& [id, entity] : snapshot.world->entities) {
        const lumen::Aabb bounds = entity.currentBounds();
        const auto center = project(bounds.center(), viewport);
        if (!center) continue;
        const bool selected = gApp->editor.status().selection
            && *gApp->editor.status().selection == id;
        const COLORREF color = entityColor(entity.kind);
        lumen::EditorMesh mesh = meshForEntity(entity);
        if (const auto preview = gApp->transformPreviewMeshes.find(id);
            preview != gApp->transformPreviewMeshes.end()) {
            mesh = preview->second;
        }
        drawEditableMesh(dc, mesh, viewport, color, selected, id);
        drawDiamond(dc, center->screen, selected ? 7 : 4, color);
        const std::string label = entity.editorType.empty()
            ? id : entity.editorType + " / " + id;
        text(dc, center->screen.x + 10, center->screen.y - 17, label,
             selected ? kText : kMuted, 13, selected ? FW_BOLD : FW_SEMIBOLD);
    }

    if (gApp->snapStage != SnapStage::Inactive) {
        for (const auto& [id, entity] : snapshot.world->entities) {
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
    const char* tools[] = {"1 SELECT", "2 ADD", "3 ERASE", "4 PAINT", "5 COMPONENT", "6 ZONE"};
    const int buttonWidth = 104;
    int x = 310;
    for (int index = 0; index < 6; ++index) {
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
    HPEN pen = CreatePen(PS_SOLID, 1, active ? kCyan : kLine);
    HGDIOBJ oldPen = SelectObject(dc, pen);
    HGDIOBJ oldBrush = SelectObject(dc, GetStockObject(NULL_BRUSH));
    Rectangle(dc, rectangle.left, rectangle.top, rectangle.right, rectangle.bottom);
    SelectObject(dc, oldBrush);
    SelectObject(dc, oldPen);
    DeleteObject(pen);
    text(dc, rectangle.left + 8, rectangle.top + 8, label,
         active ? kText : kMuted, 11, active ? FW_BOLD : FW_SEMIBOLD);
}

enum class PaletteAction {
    PrimitiveBox,
    PrimitiveWall,
    PrimitiveSlab,
    ComponentDoor,
    ComponentSlide,
    ComponentWindow,
    ComponentMirror,
    ComponentFurniture,
    ComponentCamera,
    SelectObject,
    SelectVertex,
    SelectEdge,
    SelectFace,
    TransformMove,
    TransformRotate,
    TransformScale,
    Snap,
    ExtrudeFace,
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
        };
    }
    if (status.tool == lumen::EditorTool::Zones) {
        return {
            {PaletteAction::ZoneCreate, "CREATE BOX", true},
            {PaletteAction::ZoneEdit, "EDIT SELECTED", false},
        };
    }
    if (status.tool != lumen::EditorTool::Select) {
        return {};
    }
    if (gApp->snapStage != SnapStage::Inactive) {
        return {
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
        "1-6 TOOLS          ` VIEW MODE",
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
            keys.push_back("RMB / ESC          CANCEL SNAP");
            break;
        }
        if (gApp->snapStage == SnapStage::PickTo) {
            keys.push_back("LMB VERTEX         CHOOSE SNAP TO");
            keys.push_back("RMB / ESC          CANCEL SNAP");
            break;
        }
        keys.insert(keys.end(), {
            "LMB                PICK / TOGGLE",
            "ALT+LMB            SELECT THROUGH",
            "F1-F4              OBJECT/VERTEX/EDGE/FACE",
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
            "ALT+1..6         CHOOSE PRESET",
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
    }
    return keys;
}

void drawInspector(HDC dc) {
    RECT panel{
        gApp->width - inspectorWidth(), 58, gApp->width, gApp->height};
    fill(dc, panel, kPanel);
    line(dc, panel.left, panel.top, panel.left, panel.bottom, kLine);
    text(dc, panel.left + 22, 84, "WORLD INSPECTOR", kText, 15, FW_BOLD);
    const lumen::EditorStatus& status = gApp->editor.status();
    const auto snapshot = gApp->store.snapshot();
    text(dc, panel.left + 22, 116,
         "REV " + std::to_string(status.worldRevision)
         + "   VOX " + std::to_string(snapshot.world->voxels.size())
         + "   OBJ " + std::to_string(snapshot.world->entities.size()),
         kMuted, 12);
    text(dc, panel.left + 22, 141,
         "TOOL  " + lumen::toString(status.tool), kOrange, 14, FW_BOLD);
    text(dc, panel.left + 22, 166,
         "MODE  " + lumen::toString(status.selectionMode)
         + "   VIEW  " + lumen::toString(status.displayMode),
         kCyan, 12, FW_SEMIBOLD);
    text(dc, panel.left + 22, 191,
         "SELECT  " + (status.selection ? *status.selection : "-"),
         status.selection ? kText : kMuted, 12);
    if (!status.selectedVertexRefs.empty()) {
        text(dc, panel.left + 22, 211,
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
         status.selectedVertexRefs.empty() ? 216 : 229,
         position, kMuted, 12);
    char fov[64]{};
    std::snprintf(fov, sizeof(fov), "CAMERA FOV %.0f deg",
                  camera.horizontalFovDegrees);
    text(dc, panel.left + 22,
         status.selectedVertexRefs.empty() ? 239 : 250,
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

void paint(HWND window) {
    PAINTSTRUCT paint{};
    HDC target = BeginPaint(window, &paint);
    HDC buffer = CreateCompatibleDC(target);
    HBITMAP bitmap = CreateCompatibleBitmap(target, gApp->width, gApp->height);
    HGDIOBJ oldBitmap = SelectObject(buffer, bitmap);
    RECT whole{0, 0, gApp->width, gApp->height};
    fill(buffer, whole, kBackground);
    RECT viewport{0, 58, gApp->width - inspectorWidth(), gApp->height};
    drawWorld(buffer, viewport);
    drawToolbar(buffer);
    drawInspector(buffer);
    BitBlt(target, 0, 0, gApp->width, gApp->height, buffer, 0, 0, SRCCOPY);
    SelectObject(buffer, oldBitmap);
    DeleteObject(bitmap);
    DeleteDC(buffer);
    EndPaint(window, &paint);
}

bool isMovementKey(WPARAM key) {
    return key == 'W' || key == 'A' || key == 'S'
        || key == 'D' || key == 'Q' || key == 'E';
}

void cancelViewportAction(HWND window, bool releaseCapture);
void cancelSnapMode(HWND window);
void beginSnapMode(HWND window);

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
    if (gApp->leftDragging || gApp->snapStage != SnapStage::Inactive) {
        return false;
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
    else if (key >= '1' && key <= '6') binding.assign(1, static_cast<char>(key));
    else if (key == 'P') {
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
    const double centerX = (start.x + current.x) * 0.5;
    const double centerZ = (start.z + current.z) * 0.5;
    if (std::abs(current.x - start.x) >= std::abs(current.z - start.z)) {
        return {{minimumX, 0.0, centerZ - 0.06},
                {maximumX, 2.1, centerZ + 0.06}};
    }
    return {{centerX - 0.06, 0.0, minimumZ},
            {centerX + 0.06, 2.1, maximumZ}};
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
        }
        entity.dynamic = entity.kind == lumen::EntityKind::HingedDoor
            || entity.kind == lumen::EntityKind::SlidingPanel;
    }
    const lumen::EditorMesh mesh = lumen::boxMesh(bounds);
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
        gApp->editor.setComponentPreset(static_cast<lumen::ComponentPreset>(
            static_cast<int>(*clicked)
            - static_cast<int>(PaletteAction::ComponentDoor)));
        break;
    case PaletteAction::SelectObject:
    case PaletteAction::SelectVertex:
    case PaletteAction::SelectEdge:
    case PaletteAction::SelectFace:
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
    case PaletteAction::ZoneCreate:
        break;
    case PaletteAction::ZoneEdit:
        gApp->editor.handleKey("1");
        break;
    }
    InvalidateRect(window, nullptr, FALSE);
    return true;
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
    RECT viewport{0, 58, gApp->width - inspectorWidth(), gApp->height};
    if (mouse.y < viewport.top || mouse.x >= viewport.right) {
        if (mouse.y < 58 && mouse.x >= 302) {
            const int index = (mouse.x - 302) / 104;
            if (index >= 0 && index < 6) {
                gApp->editor.handleKey(std::to_string(index + 1));
                InvalidateRect(window, nullptr, FALSE);
            }
        } else {
            handlePaletteClick(window, mouse);
        }
        return;
    }

    const auto tool = gApp->editor.status().tool;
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
        gApp->previewMesh = lumen::boxMesh(creationBounds(*point, *point, tool));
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
    gApp->previewMesh = lumen::boxMesh(creationBounds(
        *gApp->dragStartWorld,
        *gApp->dragCurrentWorld,
        gApp->editor.status().tool));
    InvalidateRect(window, nullptr, FALSE);
}

void finishViewportAction(HWND window) {
    if (!gApp->leftDragging) return;
    const auto tool = gApp->editor.status().tool;
    if (gApp->gizmoDragging && gApp->dragChanged) {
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
            focus = entity->second.currentBounds().center();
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
        if (wParam == VK_ESCAPE && gApp->leftDragging) {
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
            gApp->editor.rotateCameraView(
                static_cast<double>(current.x - gApp->lastMouse.x),
                static_cast<double>(current.y - gApp->lastMouse.y));
            gApp->lastMouse = current;
        } else if (gApp->leftDragging) {
            updateViewportAction(window, current);
        }
        InvalidateRect(window, nullptr, FALSE);
        return 0;
    }
    case WM_KILLFOCUS:
        gApp->keys.fill(false);
        gApp->rotatingView = false;
        cancelViewportAction(window, true);
        cancelSnapMode(window);
        ReleaseCapture();
        return 0;
    case WM_CANCELMODE:
        gApp->rotatingView = false;
        SetCursor(LoadCursor(nullptr, IDC_ARROW));
        cancelViewportAction(window, true);
        cancelSnapMode(window);
        return 0;
    case WM_CAPTURECHANGED:
        gApp->rotatingView = false;
        SetCursor(LoadCursor(nullptr, IDC_ARROW));
        cancelViewportAction(window, false);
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
    gApp = std::make_unique<App>();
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

        bool cameraMoved = false;
        while (accumulator >= fixedStepSeconds) {
            cameraMoved = updateMovement(fixedStepSeconds) || cameraMoved;
            accumulator -= fixedStepSeconds;
        }
        if (cameraMoved) InvalidateRect(window, nullptr, FALSE);

        if (GetUpdateRect(window, nullptr, FALSE)) {
            UpdateWindow(window);
            DwmFlush();
        } else {
            Sleep(1);
        }
    }
    gApp.reset();
    return exitCode;
}
