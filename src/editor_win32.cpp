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
    std::array<bool, 256> keys{};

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

void drawAabb(HDC dc, const lumen::Aabb& bounds, const RECT& viewport,
              COLORREF color, int width = 1) {
    lumen::Vec3 corners[8]{};
    for (int index = 0; index < 8; ++index) {
        corners[index] = {
            (index & 1) != 0 ? bounds.max.x : bounds.min.x,
            (index & 2) != 0 ? bounds.max.y : bounds.min.y,
            (index & 4) != 0 ? bounds.max.z : bounds.min.z,
        };
    }
    constexpr int edges[12][2]{
        {0, 1}, {0, 2}, {0, 4}, {1, 3}, {1, 5}, {2, 3},
        {2, 6}, {3, 7}, {4, 5}, {4, 6}, {5, 7}, {6, 7},
    };
    for (const auto& edge : edges) {
        line3d(dc, corners[edge[0]], corners[edge[1]], viewport, color, width);
    }
}

std::optional<lumen::Vec3> mouseGroundPoint(const RECT& viewport, const POINT& mouse) {
    const lumen::EditorCamera& camera = gApp->editor.camera();
    const lumen::EditorCameraBasis basis = lumen::cameraBasis(camera);
    constexpr double radians = 3.14159265358979323846 / 180.0;
    const double width = static_cast<double>(viewport.right - viewport.left);
    const double focal = width
        / (2.0 * std::tan(camera.horizontalFovDegrees * radians * 0.5));
    const double centerX = (viewport.left + viewport.right) * 0.5;
    const double centerY = (viewport.top + viewport.bottom) * 0.5;
    const double cameraX = (static_cast<double>(mouse.x) - centerX) / focal;
    const double cameraY = -(static_cast<double>(mouse.y) - centerY) / focal;
    const lumen::Vec3 direction = lumen::normalized(
        basis.forward + basis.right * cameraX + basis.up * cameraY);
    if (std::abs(direction.y) < 1e-8) return std::nullopt;
    const double distance = -camera.position.y / direction.y;
    if (distance <= camera.nearM || distance >= camera.farM) return std::nullopt;
    return camera.position + direction * distance;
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

void drawWorld(HDC dc, const RECT& viewport) {
    const auto snapshot = gApp->store.snapshot();
    for (const auto& [key, cell] : snapshot.world->voxels) {
        if (cell.occupancy < 0.5F) continue;
        const lumen::Aabb bounds = lumen::voxelBounds(key);
        const auto point = project(bounds.center(), viewport);
        if (!point) continue;
        const COLORREF color = cell.semantic == lumen::SemanticClass::Structure
            ? kCyan : kOrange;
        if (gApp->editor.status().displayMode == lumen::DisplayMode::Voxels) {
            const int radius = std::clamp(
                static_cast<int>(140.0 / point->depth), 3, 9);
            drawDiamond(dc, point->screen, radius, color);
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

        HPEN pen = CreatePen(
            PS_SOLID, cameraContact ? 3 : 2,
            cameraContact ? kGreen : kCyan);
        HGDIOBJ oldPen = SelectObject(dc, pen);
        Polyline(dc, points.data(), static_cast<int>(points.size()));
        line(dc, points.back().x, points.back().y,
             points.front().x, points.front().y,
             cameraContact ? kGreen : kCyan, cameraContact ? 3 : 2);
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
        const COLORREF color = entity.kind == lumen::EntityKind::HingedDoor
            ? kOrange : entity.kind == lumen::EntityKind::LightZone
            ? kCyan : kGreen;
        drawAabb(dc, bounds, viewport, color, selected ? 4 : 2);
        drawDiamond(dc, center->screen, selected ? 7 : 4, color);
        text(dc, center->screen.x + 10, center->screen.y - 17, id,
             selected ? kText : kMuted, 13, selected ? FW_BOLD : FW_SEMIBOLD);
    }

    if (gApp->mouseInViewport && !gApp->rotatingView) {
        const auto point = mouseGroundPoint(viewport, gApp->mouse);
        if (point) {
            COLORREF color = kCyan;
            std::string label = "SELECT";
            const lumen::EditorTool tool = gApp->editor.status().tool;
            if (tool == lumen::EditorTool::Add) {
                color = kGreen;
                label = "ADD VOXEL";
            } else if (tool == lumen::EditorTool::Erase) {
                color = RGB(255, 103, 120);
                label = "ERASE VOXEL";
            } else if (tool == lumen::EditorTool::Paint) {
                color = kOrange;
                label = "PAINT MATERIAL";
            } else if (tool == lumen::EditorTool::Components) {
                color = kOrange;
                label = "PLACE COMPONENT";
            } else if (tool == lumen::EditorTool::Zones) {
                label = "PLACE LIGHT ZONE";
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

void drawInspector(HDC dc) {
    RECT panel{gApp->width - 286, 58, gApp->width, gApp->height};
    fill(dc, panel, kPanel);
    line(dc, panel.left, panel.top, panel.left, panel.bottom, kLine);
    text(dc, panel.left + 22, 84, "WORLD INSPECTOR", kText, 15, FW_BOLD);
    const lumen::EditorStatus& status = gApp->editor.status();
    const auto snapshot = gApp->store.snapshot();
    text(dc, panel.left + 22, 121,
         "REVISION  " + std::to_string(status.worldRevision), kMuted, 13);
    text(dc, panel.left + 22, 148,
         "VIEW  " + lumen::toString(status.displayMode), kCyan, 14, FW_SEMIBOLD);
    text(dc, panel.left + 22, 175,
         "TOOL  " + lumen::toString(status.tool), kOrange, 14, FW_SEMIBOLD);
    text(dc, panel.left + 22, 202,
         "VOXELS  " + std::to_string(snapshot.world->voxels.size()), kMuted, 13);
    text(dc, panel.left + 22, 229,
         "SURFACES  " + std::to_string(snapshot.world->surfaces.size()), kMuted, 13);
    text(dc, panel.left + 22, 256,
         "COMPONENTS  " + std::to_string(snapshot.world->entities.size()), kMuted, 13);
    line(dc, panel.left + 22, 291, panel.right - 22, 291, kLine);
    text(dc, panel.left + 22, 316, "CAMERA", kText, 14, FW_BOLD);
    char position[128]{};
    const lumen::EditorCamera& camera = gApp->editor.camera();
    std::snprintf(position, sizeof(position), "X %.2f   Y %.2f   Z %.2f",
                  camera.position.x, camera.position.y, camera.position.z);
    text(dc, panel.left + 22, 345, position, kMuted, 13);
    char fov[64]{};
    std::snprintf(fov, sizeof(fov), "FIELD OF VIEW  %.0f deg",
                  camera.horizontalFovDegrees);
    text(dc, panel.left + 22, 372, fov, kCyan, 13, FW_SEMIBOLD);
    line(dc, panel.left + 22, 410, panel.right - 22, 410, kLine);
    text(dc, panel.left + 22, 435, "KEYS", kText, 14, FW_BOLD);
    text(dc, panel.left + 22, 466, "HOLD WASD + Q/E  MOVE / COMBINE", kMuted, 12);
    text(dc, panel.left + 22, 489, "MIDDLE DRAG    ROTATE VIEW", kMuted, 12);
    text(dc, panel.left + 22, 512, "`              VOXEL / SMOOTH", kMuted, 12);
    text(dc, panel.left + 22, 535, "P              PLAY / PAUSE", kMuted, 12);
    text(dc, panel.left + 22, 558, "CTRL+Z / Y     HISTORY", kMuted, 12);
    text(dc, panel.left + 22, 581, "MOUSE WHEEL    FOV", kMuted, 12);
    text(dc, panel.left + 22, 604, "LEFT CLICK     USE ACTIVE TOOL", kMuted, 12);
    text(dc, panel.left + 22, 641, status.message, kGreen, 12);
}

void paint(HWND window) {
    PAINTSTRUCT paint{};
    HDC target = BeginPaint(window, &paint);
    HDC buffer = CreateCompatibleDC(target);
    HBITMAP bitmap = CreateCompatibleBitmap(target, gApp->width, gApp->height);
    HGDIOBJ oldBitmap = SelectObject(buffer, bitmap);
    RECT whole{0, 0, gApp->width, gApp->height};
    fill(buffer, whole, kBackground);
    RECT viewport{0, 58, gApp->width - 286, gApp->height};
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
    const bool control = (GetKeyState(VK_CONTROL) & 0x8000) != 0;
    std::string binding;
    if (control && key == 'Z') binding = "Ctrl+Z";
    else if (control && key == 'Y') binding = "Ctrl+Y";
    else if (key >= '1' && key <= '6') binding.assign(1, static_cast<char>(key));
    else if (key == 'P') {
        binding.assign(1, static_cast<char>(key));
    } else if (key == VK_OEM_3) binding = "`";
    else if (key == VK_OEM_4) binding = "[";
    else if (key == VK_OEM_6) binding = "]";
    else if (key == VK_DELETE) binding = "Delete";
    if (!binding.empty()) {
        gApp->editor.handleKey(binding);
        InvalidateRect(window, nullptr, FALSE);
    }
}

void useActiveTool(HWND window, const POINT& mouse) {
    RECT viewport{0, 58, gApp->width - 286, gApp->height};
    if (mouse.y < viewport.top || mouse.x >= viewport.right) {
        if (mouse.y < 58 && mouse.x >= 302) {
            const int index = (mouse.x - 302) / 104;
            if (index >= 0 && index < 6) {
                gApp->editor.handleKey(std::to_string(index + 1));
                InvalidateRect(window, nullptr, FALSE);
            }
        }
        return;
    }

    const lumen::EditorTool tool = gApp->editor.status().tool;
    if (tool == lumen::EditorTool::Select) {
        const auto snapshot = gApp->store.snapshot();
        std::optional<std::string> nearest;
        long long nearestDistance = std::numeric_limits<long long>::max();
        for (const auto& [id, entity] : snapshot.world->entities) {
            const auto center = project(entity.currentBounds().center(), viewport);
            if (!center) continue;
            const long long dx = static_cast<long long>(center->screen.x - mouse.x);
            const long long dy = static_cast<long long>(center->screen.y - mouse.y);
            const long long distanceSquared = dx * dx + dy * dy;
            if (distanceSquared < nearestDistance && distanceSquared <= 45LL * 45LL) {
                nearest = id;
                nearestDistance = distanceSquared;
            }
        }
        if (nearest && gApp->editor.status().selection == nearest) {
            const auto& entity = snapshot.world->entities.at(*nearest);
            if (entity.kind == lumen::EntityKind::HingedDoor
                || entity.kind == lumen::EntityKind::SlidingPanel) {
                gApp->editor.setComponentParameter(
                    *nearest, entity.parameter < 0.5 ? 1.0 : 0.0);
            }
        } else {
            gApp->editor.setSelection(nearest);
        }
        InvalidateRect(window, nullptr, FALSE);
        return;
    }

    const auto point = mouseGroundPoint(viewport, mouse);
    if (!point) return;
    if (tool == lumen::EditorTool::Add) {
        gApp->editor.addVoxel(*point, lumen::SemanticClass::Structure);
    } else if (tool == lumen::EditorTool::Erase) {
        gApp->editor.eraseVoxel(*point);
    } else if (tool == lumen::EditorTool::Paint) {
        gApp->editor.addVoxel(*point, lumen::SemanticClass::Fixture);
    } else if (tool == lumen::EditorTool::Components) {
        const std::string id = "component-" + std::to_string(gApp->nextComponent++);
        gApp->editor.placeComponent({
            id,
            lumen::EntityKind::Furniture,
            {{point->x - 0.4, 0.0, point->z - 0.4},
             {point->x + 0.4, 1.0, point->z + 0.4}},
            {}, {}, 0.0, 1.0, true, true, false,
        });
    } else if (tool == lumen::EditorTool::Zones) {
        const std::string id = "zone-" + std::to_string(gApp->nextZone++);
        gApp->editor.placeComponent({
            id,
            lumen::EntityKind::LightZone,
            {{point->x - 0.75, 0.02, point->z - 0.75},
             {point->x + 0.75, 0.12, point->z + 0.75}},
            {}, {}, 0.0, 1.0, false, true, false,
        });
    }
    InvalidateRect(window, nullptr, FALSE);
}

LRESULT CALLBACK windowProcedure(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
    switch (message) {
    case WM_SIZE:
        gApp->width = LOWORD(lParam);
        gApp->height = HIWORD(lParam);
        return 0;
    case WM_PAINT:
        paint(window);
        return 0;
    case WM_ERASEBKGND:
        return 1;
    case WM_KEYDOWN:
        if (isMovementKey(wParam)) {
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
        useActiveTool(window, {GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)});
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
        gApp->mouseInViewport = current.x >= 0 && current.x < gApp->width - 286
            && current.y >= 58 && current.y < gApp->height;
        if (gApp->rotatingView) {
            gApp->editor.rotateCameraView(
                static_cast<double>(current.x - gApp->lastMouse.x),
                static_cast<double>(current.y - gApp->lastMouse.y));
            gApp->lastMouse = current;
        }
        InvalidateRect(window, nullptr, FALSE);
        return 0;
    }
    case WM_KILLFOCUS:
        gApp->keys.fill(false);
        gApp->rotatingView = false;
        ReleaseCapture();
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
    gApp = std::make_unique<App>();
    const char* className = "LightEngineSpatialEditor";
    WNDCLASSA windowClass{};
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
