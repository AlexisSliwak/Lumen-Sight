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
#include <memory>
#include <optional>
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
    bool editingMesh{};
    bool dragChanged{};
    POINT dragStartMouse{};
    std::optional<lumen::Vec3> dragStartWorld;
    std::optional<lumen::Vec3> dragCurrentWorld;
    std::optional<std::string> editingEntity;
    std::vector<std::uint16_t> editingVertices;
    lumen::EditorMesh originalMesh;
    lumen::EditorMesh previewMesh;
    std::optional<std::string> lastEraseObject;
    POINT lastSelectMouse{-10'000, -10'000};
    std::size_t selectThroughIndex{};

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

lumen::Vec3 entityPointToClosed(
    const lumen::SpatialEntity& entity,
    lumen::Vec3 point) {
    constexpr double radians = 3.14159265358979323846 / 180.0;
    const double amount = std::clamp(entity.parameter, 0.0, 1.0);
    const lumen::Vec3 pivot = entity.closedBounds.min;
    point = point - pivot - entity.openOffset * amount;
    const lumen::Vec3 angles =
        entity.openRotationDegrees * (amount * radians);
    point = rotateEntityPoint(
        point, {0.0, 0.0, -angles.z});
    point = rotateEntityPoint(
        point, {0.0, -angles.y, 0.0});
    point = rotateEntityPoint(
        point, {-angles.x, 0.0, 0.0});
    return point + pivot;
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

bool pointInScreenPolygon(
    const POINT& point,
    const std::vector<POINT>& polygon) {
    bool inside = false;
    for (std::size_t first = 0, second = polygon.size() - 1;
         first < polygon.size(); second = first++) {
        const POINT& a = polygon[first];
        const POINT& b = polygon[second];
        const bool crosses = (a.y > point.y) != (b.y > point.y);
        if (!crosses) continue;
        const double edgeX = static_cast<double>(b.x - a.x)
            * static_cast<double>(point.y - a.y)
            / static_cast<double>(b.y - a.y)
            + static_cast<double>(a.x);
        if (static_cast<double>(point.x) < edgeX) inside = !inside;
    }
    return inside;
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
        for (std::size_t index = 0; index < mesh.faces.size(); ++index) {
            const auto& face = mesh.faces[index];
            if (face.size() < 3) continue;
            lumen::Vec3 center{};
            std::vector<POINT> polygon;
            polygon.reserve(face.size());
            bool valid = true;
            for (const std::uint16_t vertex : face) {
                if (vertex >= mesh.vertices.size()) {
                    valid = false;
                    break;
                }
                center = center + mesh.vertices[vertex];
                const auto screen = project(mesh.vertices[vertex], viewport);
                if (!screen) {
                    valid = false;
                    break;
                }
                polygon.push_back(screen->screen);
            }
            if (!valid) continue;
            center = center / static_cast<double>(face.size());
            const auto screen = project(center, viewport);
            if (!screen) continue;
            const double dx = screen->screen.x - mouse.x;
            const double dy = screen->screen.y - mouse.y;
            const double distance = std::sqrt(dx * dx + dy * dy);
            if ((pointInScreenPolygon(mouse, polygon) || distance <= 24.0)
                && screen->depth < best) {
                best = screen->depth;
                result = index;
            }
        }
    }
    return result;
}

void drawEditableMesh(
    HDC dc,
    const lumen::EditorMesh& mesh,
    const RECT& viewport,
    COLORREF color,
    bool selected) {
    for (const auto& edge : mesh.edges) {
        if (edge[0] >= mesh.vertices.size() || edge[1] >= mesh.vertices.size()) {
            continue;
        }
        line3d(dc, mesh.vertices[edge[0]], mesh.vertices[edge[1]],
               viewport, color, selected ? 3 : 2);
    }
    if (!selected) return;
    const auto mode = gApp->editor.status().selectionMode;
    const auto selectedElement = gApp->editor.status().selectedElement;
    if (mode == lumen::EditorSelectionMode::Vertex) {
        for (std::size_t index = 0; index < mesh.vertices.size(); ++index) {
            const auto screen = project(mesh.vertices[index], viewport);
            if (!screen) continue;
            const bool active = selectedElement && *selectedElement == index;
            drawDiamond(dc, screen->screen, active ? 8 : 5,
                        active ? kOrange : kCyan);
        }
    } else if (mode == lumen::EditorSelectionMode::Edge) {
        for (std::size_t index = 0; index < mesh.edges.size(); ++index) {
            const auto& edge = mesh.edges[index];
            if (edge[0] >= mesh.vertices.size() || edge[1] >= mesh.vertices.size()) {
                continue;
            }
            const bool active = selectedElement && *selectedElement == index;
            line3d(dc, mesh.vertices[edge[0]], mesh.vertices[edge[1]],
                   viewport, active ? kOrange : kCyan, active ? 6 : 3);
        }
    } else if (mode == lumen::EditorSelectionMode::Face) {
        for (std::size_t index = 0; index < mesh.faces.size(); ++index) {
            const auto& face = mesh.faces[index];
            if (face.size() < 3) continue;
            lumen::Vec3 center{};
            std::vector<POINT> polygon;
            polygon.reserve(face.size());
            bool valid = true;
            for (const std::uint16_t vertex : face) {
                if (vertex >= mesh.vertices.size()) {
                    valid = false;
                    break;
                }
                center = center + mesh.vertices[vertex];
                const auto projected = project(mesh.vertices[vertex], viewport);
                if (!projected) {
                    valid = false;
                    break;
                }
                polygon.push_back(projected->screen);
            }
            if (!valid) continue;
            center = center / static_cast<double>(face.size());
            const auto screen = project(center, viewport);
            if (!screen) continue;
            const bool active = selectedElement && *selectedElement == index;
            if (active) {
                translucentPolygon(
                    dc, polygon, RGB(255, 142, 72), static_cast<BYTE>(72));
                for (std::size_t vertex = 0;
                     vertex < polygon.size(); ++vertex) {
                    const POINT& start = polygon[vertex];
                    const POINT& end = polygon[(vertex + 1) % polygon.size()];
                    line(dc, start.x, start.y, end.x, end.y, kOrange, 3);
                }
            }
            RECT handle{
                screen->screen.x - (active ? 8 : 6),
                screen->screen.y - (active ? 8 : 6),
                screen->screen.x + (active ? 9 : 7),
                screen->screen.y + (active ? 9 : 7),
            };
            fill(dc, handle, active ? kOrange : kCyan);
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

        const bool selected = gApp->editor.status().selection
            && *gApp->editor.status().selection == id;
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
        if (gApp->editingMesh && gApp->editingEntity
            && *gApp->editingEntity == id) {
            mesh = gApp->previewMesh;
        }
        drawEditableMesh(dc, mesh, viewport, color, selected);
        drawDiamond(dc, center->screen, selected ? 7 : 4, color);
        const std::string label = entity.editorType.empty()
            ? id : entity.editorType + " / " + id;
        text(dc, center->screen.x + 10, center->screen.y - 17, label,
             selected ? kText : kMuted, 13, selected ? FW_BOLD : FW_SEMIBOLD);
    }

    if (gApp->leftDragging && !gApp->editingMesh
        && !gApp->previewMesh.vertices.empty()) {
        drawEditableMesh(dc, gApp->previewMesh, viewport, kGreen, true);
    }

    if (gApp->mouseInViewport && !gApp->rotatingView) {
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

std::vector<std::string> contextualKeyLegend() {
    std::vector<std::string> keys{
        "1-6 TOOLS       ` VIEW MODE",
        "WASD+QE FLY     SHIFT/CTRL SPEED",
        "MMB ROTATE      WHEEL FOV",
        "P PLAY/PAUSE    CTRL+Z/Y HISTORY",
    };
    switch (gApp->editor.status().tool) {
    case lumen::EditorTool::Select:
        keys.insert(keys.end(), {
            "LMB              RAY PICK OBJECT",
            "ALT+LMB          SELECT THROUGH",
            "F1/F2/F3/F4      OBJECT/VERTEX/EDGE/FACE",
            "LMB DRAG         MOVE ELEMENT",
            "SHIFT+LMB DRAG   MOVE VERTICALLY",
            "X                EXTRUDE FACE",
            "DELETE           DELETE OBJECT",
            "ESC              CANCEL DRAG",
        });
        break;
    case lumen::EditorTool::Add:
        keys.insert(keys.end(), {
            "ALT+1/2/3        BOX / WALL / SLAB",
            "LMB DRAG         DRAW FOOTPRINT",
            "ESC              CANCEL PREVIEW",
        });
        break;
    case lumen::EditorTool::Erase:
        keys.insert(keys.end(), {
            "LMB / DRAG       ERASE EXACT VOXEL",
            "ESC              CANCEL DRAG",
        });
        break;
    case lumen::EditorTool::Paint:
        keys.push_back("LMB              PAINT RAY-HIT VOXEL");
        break;
    case lumen::EditorTool::Components:
        keys.insert(keys.end(), {
            "ALT+1..6         CHOOSE PRESET",
            "LMB DRAG         PLACE COMPONENT",
            "DOUBLE LMB       TOGGLE DOOR",
            "ESC              CANCEL PREVIEW",
        });
        break;
    case lumen::EditorTool::Zones:
        keys.insert(keys.end(), {
            "LMB DRAG         CREATE ZONE BOX",
            "EDIT SELECTED    OPEN MESH HANDLES",
            "ESC              CANCEL PREVIEW",
        });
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
    char position[128]{};
    const lumen::EditorCamera& camera = gApp->editor.camera();
    std::snprintf(position, sizeof(position), "X %.2f   Y %.2f   Z %.2f",
                  camera.position.x, camera.position.y, camera.position.z);
    text(dc, panel.left + 22, 216, position, kMuted, 12);
    char fov[64]{};
    std::snprintf(fov, sizeof(fov), "CAMERA FOV %.0f deg",
                  camera.horizontalFovDegrees);
    text(dc, panel.left + 22, 239, fov, kCyan, 12, FW_SEMIBOLD);

    line(dc, panel.left + 18, 272, panel.right - 18, 272, kLine);
    text(dc, panel.left + 18, 290, "TOOL OPTIONS", kText, 12, FW_BOLD);
    std::vector<std::string> choices;
    int activeChoice = -1;
    if (status.tool == lumen::EditorTool::Add) {
        choices = {"BOX", "WALL", "SLAB"};
        activeChoice = static_cast<int>(status.primitive);
    } else if (status.tool == lumen::EditorTool::Components) {
        choices = {"DOOR", "SLIDE", "WINDOW", "MIRROR", "FURN", "CAMERA"};
        activeChoice = static_cast<int>(status.componentPreset);
    } else if (status.tool == lumen::EditorTool::Select) {
        choices = {"OBJECT", "VERTEX", "EDGE", "FACE", "+ FACE"};
        activeChoice = static_cast<int>(status.selectionMode);
    } else if (status.tool == lumen::EditorTool::Zones) {
        choices = {"CREATE BOX", "EDIT SELECTED"};
        activeChoice = 0;
    } else {
        choices = {"NO OPTIONS"};
    }
    for (std::size_t index = 0; index < choices.size(); ++index) {
        const int column = static_cast<int>(index % 3);
        const int row = static_cast<int>(index / 3);
        RECT choice{
            panel.left + 18 + column * 82,
            318 + row * 34,
            panel.left + 92 + column * 82,
            346 + row * 34,
        };
        drawChoiceButton(
            dc, choice, choices[index], static_cast<int>(index) == activeChoice);
    }

    line(dc, panel.left + 18, 392, panel.right - 18, 392, kLine);
    text(dc, panel.left + 18, 410,
         "KEYS / " + lumen::toString(status.tool), kText, 12, FW_BOLD);
    const std::vector<std::string> keys = contextualKeyLegend();
    int keyY = 432;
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
               && gApp->editor.status().selection
               && gApp->editor.status().selectionMode
                    == lumen::EditorSelectionMode::Face
               && gApp->editor.status().selectedElement) {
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
             && gApp->editor.status().tool == lumen::EditorTool::Select) {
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

std::vector<std::uint16_t> verticesForElement(
    const lumen::EditorMesh& mesh,
    lumen::EditorSelectionMode mode,
    std::size_t index) {
    if (mode == lumen::EditorSelectionMode::Vertex
        && index < mesh.vertices.size()) {
        return {static_cast<std::uint16_t>(index)};
    }
    if (mode == lumen::EditorSelectionMode::Edge
        && index < mesh.edges.size()) {
        return {mesh.edges[index][0], mesh.edges[index][1]};
    }
    if (mode == lumen::EditorSelectionMode::Face
        && index < mesh.faces.size()) {
        return mesh.faces[index];
    }
    return {};
}

bool handlePaletteClick(HWND window, const POINT& mouse) {
    const int panelLeft = gApp->width - inspectorWidth();
    if (mouse.x < panelLeft + 18 || mouse.y < 318 || mouse.y > 380) return false;
    const int column = (mouse.x - (panelLeft + 18)) / 82;
    const int row = (mouse.y - 318) / 34;
    if (column < 0 || column >= 3 || row < 0 || row >= 2) return false;
    const int choice = row * 3 + column;
    const auto tool = gApp->editor.status().tool;
    if (tool == lumen::EditorTool::Add && choice < 3) {
        gApp->editor.setPrimitive(static_cast<lumen::EditorPrimitive>(choice));
    } else if (tool == lumen::EditorTool::Components && choice < 6) {
        gApp->editor.setComponentPreset(
            static_cast<lumen::ComponentPreset>(choice));
    } else if (tool == lumen::EditorTool::Zones && choice < 2) {
        if (choice == 1) {
            gApp->editor.handleKey("1");
        }
    } else if (tool == lumen::EditorTool::Select && choice < 5) {
        if (choice < 4) {
            gApp->editor.setSelectionMode(
                static_cast<lumen::EditorSelectionMode>(choice));
        } else if (gApp->editor.status().selection
                   && gApp->editor.status().selectionMode
                        == lumen::EditorSelectionMode::Face
                   && gApp->editor.status().selectedElement) {
            const std::string id = *gApp->editor.status().selection;
            const auto snapshot = gApp->store.snapshot();
            if (snapshot.world->entities.contains(id)) {
                gApp->editor.extrudeEntityFace(
                    id, *gApp->editor.status().selectedElement, 0.5);
            }
        }
    } else {
        return false;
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
        const bool selectThrough =
            (GetAsyncKeyState(VK_MENU) & 0x8000) != 0;
        const auto snapshot = gApp->store.snapshot();
        if (!selectThrough && gApp->editor.status().selection) {
            const auto found = snapshot.world->entities.find(
                *gApp->editor.status().selection);
            if (found != snapshot.world->entities.end()
                && !found->second.locked) {
                std::optional<std::size_t> element;
                if (gApp->editor.status().selectionMode
                    == lumen::EditorSelectionMode::Object) {
                    if (pickMeshElement(
                            found->second,
                            lumen::EditorSelectionMode::Face,
                            viewport, mouse)) {
                        element = 0;
                    }
                } else {
                    element = pickMeshElement(
                        found->second,
                        gApp->editor.status().selectionMode,
                        viewport, mouse);
                }
                if (element) {
                    if (gApp->editor.status().selectionMode
                        != lumen::EditorSelectionMode::Object) {
                        gApp->editor.setSelectedElement(element);
                    }
                    gApp->editingMesh = true;
                    gApp->leftDragging = true;
                    gApp->dragChanged = false;
                    gApp->editingEntity = found->first;
                    gApp->previewMesh = meshForEntity(found->second);
                    gApp->originalMesh = gApp->previewMesh;
                    if (gApp->editor.status().selectionMode
                        == lumen::EditorSelectionMode::Object) {
                        gApp->editingVertices.resize(
                            gApp->previewMesh.vertices.size());
                        for (std::size_t index = 0;
                             index < gApp->editingVertices.size(); ++index) {
                            gApp->editingVertices[index] =
                                static_cast<std::uint16_t>(index);
                        }
                    } else {
                        gApp->editingVertices = verticesForElement(
                            gApp->previewMesh,
                            gApp->editor.status().selectionMode,
                            *element);
                    }
                    gApp->dragStartWorld = mouseGroundPoint(viewport, mouse);
                    gApp->dragStartMouse = mouse;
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
        gApp->editor.setSelection(picked
            ? std::optional<std::string>(picked->id)
            : std::nullopt);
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
        gApp->editingMesh = false;
        gApp->dragStartWorld = point;
        gApp->dragCurrentWorld = point;
        gApp->dragStartMouse = mouse;
        gApp->previewMesh = lumen::boxMesh(creationBounds(*point, *point, tool));
        SetCapture(window);
    }
    InvalidateRect(window, nullptr, FALSE);
}

void updateViewportAction(HWND window, const POINT& mouse) {
    if (!gApp->leftDragging) return;
    RECT viewport{0, 58, gApp->width - inspectorWidth(), gApp->height};
    if (gApp->editor.status().tool == lumen::EditorTool::Erase) {
        eraseAt(window, mouse);
        return;
    }
    if (gApp->editingMesh) {
        gApp->previewMesh = gApp->originalMesh;
        lumen::Vec3 delta{};
        if ((GetKeyState(VK_SHIFT) & 0x8000) != 0) {
            delta.y = static_cast<double>(gApp->dragStartMouse.y - mouse.y) * 0.01;
        } else {
            const auto current = mouseGroundPoint(viewport, mouse);
            if (current && gApp->dragStartWorld) {
                delta = *current - *gApp->dragStartWorld;
            }
        }
        for (const std::uint16_t index : gApp->editingVertices) {
            if (index < gApp->previewMesh.vertices.size()
                && index < gApp->originalMesh.vertices.size()) {
                gApp->previewMesh.vertices[index] =
                    gApp->originalMesh.vertices[index] + delta;
            }
        }
        gApp->dragChanged = lumen::lengthSquared(delta) > 1e-10;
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
    if (gApp->editingMesh && gApp->editingEntity && gApp->dragChanged) {
        lumen::EditorMesh committed = gApp->previewMesh;
        const auto snapshot = gApp->store.snapshot();
        const auto entity = snapshot.world->entities.find(*gApp->editingEntity);
        if (entity != snapshot.world->entities.end()) {
            if (entity->second.parameter > 0.0) {
                for (lumen::Vec3& vertex : committed.vertices) {
                    vertex = entityPointToClosed(entity->second, vertex);
                }
            }
            gApp->editor.updateEntityMesh(*gApp->editingEntity, committed);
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
    gApp->editingMesh = false;
    gApp->dragChanged = false;
    gApp->editingEntity.reset();
    gApp->editingVertices.clear();
    gApp->dragStartWorld.reset();
    gApp->dragCurrentWorld.reset();
    gApp->originalMesh = {};
    gApp->previewMesh = {};
    gApp->lastEraseObject.reset();
    ReleaseCapture();
    InvalidateRect(window, nullptr, FALSE);
}

void cancelViewportAction(HWND window, bool releaseCapture) {
    if (!gApp->leftDragging) return;
    gApp->leftDragging = false;
    gApp->editingMesh = false;
    gApp->dragChanged = false;
    gApp->editingEntity.reset();
    gApp->editingVertices.clear();
    gApp->dragStartWorld.reset();
    gApp->dragCurrentWorld.reset();
    gApp->originalMesh = {};
    gApp->previewMesh = {};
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
        ReleaseCapture();
        return 0;
    case WM_CANCELMODE:
        gApp->rotatingView = false;
        SetCursor(LoadCursor(nullptr, IDC_ARROW));
        cancelViewportAction(window, true);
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
