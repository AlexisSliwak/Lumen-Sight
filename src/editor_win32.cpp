#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <windowsx.h>

#include "lumen/editor.hpp"
#include "lumen/world.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <memory>
#include <string>

namespace {

constexpr COLORREF kBackground = RGB(10, 16, 27);
constexpr COLORREF kPanel = RGB(18, 27, 43);
constexpr COLORREF kLine = RGB(44, 61, 82);
constexpr COLORREF kText = RGB(225, 236, 244);
constexpr COLORREF kMuted = RGB(132, 151, 171);
constexpr COLORREF kCyan = RGB(99, 216, 255);
constexpr COLORREF kOrange = RGB(255, 174, 94);
constexpr COLORREF kGreen = RGB(103, 232, 174);

struct App {
    lumen::InMemoryWorldStore store;
    lumen::EditorSession editor;
    int width{1280};
    int height{760};
    POINT lastMouse{};
    bool looking{};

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

POINT project(const lumen::Vec3& point, const RECT& viewport) {
    const double scale = std::min(
        static_cast<double>(viewport.right - viewport.left) / 12.0,
        static_cast<double>(viewport.bottom - viewport.top) / 8.0);
    const double centerX = (viewport.left + viewport.right) * 0.5;
    const double centerY = (viewport.top + viewport.bottom) * 0.57;
    return {
        static_cast<LONG>(centerX + (point.x - point.z) * scale * 0.72),
        static_cast<LONG>(centerY + (point.x + point.z) * scale * 0.34
                          - point.y * scale),
    };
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

void drawWorld(HDC dc, const RECT& viewport) {
    const auto snapshot = gApp->store.snapshot();
    for (int grid = -10; grid <= 10; ++grid) {
        const POINT xStart = project({grid * 0.5, 0.0, -5.0}, viewport);
        const POINT xEnd = project({grid * 0.5, 0.0, 5.0}, viewport);
        const POINT zStart = project({-5.0, 0.0, grid * 0.5}, viewport);
        const POINT zEnd = project({5.0, 0.0, grid * 0.5}, viewport);
        line(dc, xStart.x, xStart.y, xEnd.x, xEnd.y, kLine);
        line(dc, zStart.x, zStart.y, zEnd.x, zEnd.y, kLine);
    }

    for (const auto& [key, cell] : snapshot.world->voxels) {
        if (cell.occupancy < 0.5F) continue;
        const POINT point = project(lumen::voxelBounds(key).center(), viewport);
        drawDiamond(dc, point, 5,
                    cell.semantic == lumen::SemanticClass::Structure ? kCyan : kOrange);
    }

    for (const auto& [id, surface] : snapshot.world->surfaces) {
        static_cast<void>(id);
        if (!surface.active || surface.vertices.size() < 3) continue;
        POINT points[16]{};
        const std::size_t count = std::min<std::size_t>(surface.vertices.size(), 16);
        for (std::size_t index = 0; index < count; ++index) {
            points[index] = project(surface.vertices[index], viewport);
        }
        HBRUSH brush = CreateSolidBrush(RGB(27, 73, 91));
        HPEN pen = CreatePen(PS_SOLID, 2, kCyan);
        HGDIOBJ oldBrush = SelectObject(dc, brush);
        HGDIOBJ oldPen = SelectObject(dc, pen);
        Polygon(dc, points, static_cast<int>(count));
        SelectObject(dc, oldBrush);
        SelectObject(dc, oldPen);
        DeleteObject(brush);
        DeleteObject(pen);
    }

    for (const auto& [id, entity] : snapshot.world->entities) {
        const lumen::Aabb bounds = entity.currentBounds();
        const POINT center = project(bounds.center(), viewport);
        drawDiamond(dc, center, 12, entity.kind == lumen::EntityKind::HingedDoor
                                  ? kOrange : kGreen);
        text(dc, center.x + 14, center.y - 10, id, kText, 14, FW_SEMIBOLD);
    }
}

void drawToolbar(HDC dc) {
    RECT top{0, 0, gApp->width, 58};
    fill(dc, top, RGB(13, 21, 34));
    text(dc, 22, 16, "LIGHT ENGINE", kText, 20, FW_BOLD);
    text(dc, 170, 18, "SPATIAL TWIN / CREATIVE EDITOR", kMuted, 14, FW_SEMIBOLD);
    const char* tools[] = {"1 SELECT", "2 ADD", "3 ERASE", "4 PAINT", "5 COMPONENT", "6 ZONE"};
    int x = 480;
    for (const char* tool : tools) {
        text(dc, x, 20, tool, kMuted, 13, FW_SEMIBOLD);
        x += 112;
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
    text(dc, panel.left + 22, 466, "WASD + Q/E     MOVE", kMuted, 12);
    text(dc, panel.left + 22, 489, "RIGHT DRAG     LOOK", kMuted, 12);
    text(dc, panel.left + 22, 512, "`              VOXEL / SMOOTH", kMuted, 12);
    text(dc, panel.left + 22, 535, "P              PLAY / PAUSE", kMuted, 12);
    text(dc, panel.left + 22, 558, "CTRL+Z / Y     HISTORY", kMuted, 12);
    text(dc, panel.left + 22, 581, "MOUSE WHEEL    FOV", kMuted, 12);
    text(dc, panel.left + 22, 630, status.message, kGreen, 12);
}

void paint(HWND window) {
    PAINTSTRUCT paint{};
    HDC target = BeginPaint(window, &paint);
    HDC buffer = CreateCompatibleDC(target);
    HBITMAP bitmap = CreateCompatibleBitmap(target, gApp->width, gApp->height);
    HGDIOBJ oldBitmap = SelectObject(buffer, bitmap);
    RECT whole{0, 0, gApp->width, gApp->height};
    fill(buffer, whole, kBackground);
    drawToolbar(buffer);
    RECT viewport{0, 58, gApp->width - 286, gApp->height};
    drawWorld(buffer, viewport);
    drawInspector(buffer);
    BitBlt(target, 0, 0, gApp->width, gApp->height, buffer, 0, 0, SRCCOPY);
    SelectObject(buffer, oldBitmap);
    DeleteObject(bitmap);
    DeleteDC(buffer);
    EndPaint(window, &paint);
}

void handleKey(HWND window, WPARAM key) {
    const bool control = (GetKeyState(VK_CONTROL) & 0x8000) != 0;
    std::string binding;
    if (control && key == 'Z') binding = "Ctrl+Z";
    else if (control && key == 'Y') binding = "Ctrl+Y";
    else if (key >= '1' && key <= '6') binding.assign(1, static_cast<char>(key));
    else if (key == 'W' || key == 'A' || key == 'S' || key == 'D'
             || key == 'Q' || key == 'E' || key == 'P') {
        binding.assign(1, static_cast<char>(key));
    } else if (key == VK_OEM_3) binding = "`";
    else if (key == VK_DELETE) binding = "Delete";
    if (!binding.empty()) {
        gApp->editor.handleKey(binding, 0.12);
        InvalidateRect(window, nullptr, FALSE);
    }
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
    case WM_KEYDOWN:
        handleKey(window, wParam);
        return 0;
    case WM_MOUSEWHEEL: {
        const double delta = GET_WHEEL_DELTA_WPARAM(wParam) > 0 ? -3.0 : 3.0;
        const double current = gApp->editor.camera().horizontalFovDegrees;
        gApp->editor.setCameraFov(std::clamp(current + delta, 20.0, 140.0));
        InvalidateRect(window, nullptr, FALSE);
        return 0;
    }
    case WM_RBUTTONDOWN:
        gApp->looking = true;
        gApp->lastMouse = {GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
        SetCapture(window);
        return 0;
    case WM_RBUTTONUP:
        gApp->looking = false;
        ReleaseCapture();
        return 0;
    case WM_MOUSEMOVE:
        if (gApp->looking) {
            const POINT current{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
            lumen::EditorCamera camera = gApp->editor.camera();
            camera.rotationEulerDegrees.y += (current.x - gApp->lastMouse.x) * 0.25;
            camera.rotationEulerDegrees.x += (current.y - gApp->lastMouse.y) * 0.25;
            gApp->editor.setCamera(camera);
            gApp->lastMouse = current;
            InvalidateRect(window, nullptr, FALSE);
        }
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

    MSG message{};
    while (GetMessage(&message, nullptr, 0, 0) > 0) {
        TranslateMessage(&message);
        DispatchMessage(&message);
    }
    gApp.reset();
    return static_cast<int>(message.wParam);
}
