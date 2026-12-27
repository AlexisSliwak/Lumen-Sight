#include "editor_widgets.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <iterator>
#include <limits>
#include <numbers>

namespace lumen::editor_ui {

void applyStyle(float scale) {
    ImGui::GetStyle() = ImGuiStyle{};
    ImGui::StyleColorsDark();
    ImGuiStyle& style = ImGui::GetStyle();
    style.WindowPadding = {14, 12};
    style.FramePadding = {9, 6};
    style.ItemSpacing = {7, 6};
    style.ItemInnerSpacing = {7, 5};
    style.IndentSpacing = 16.0F;
    style.ScrollbarSize = 11.0F;
    style.WindowRounding = 8.0F;
    style.PopupRounding = 7.0F;
    style.FrameRounding = 5.0F;
    style.GrabRounding = 5.0F;
    style.TabRounding = 5.0F;
    style.TabBorderSize = 0.0F;
    style.WindowBorderSize = 1.0F;
    const auto rgb = [](int r, int g, int b) {
        return ImGui::ColorConvertU32ToFloat4(IM_COL32(r, g, b, 255));
    };
    const ImVec4 amber = rgb(255, 184, 85);
    const ImVec4 workspace = rgb(16, 17, 20);
    const ImVec4 panel = rgb(27, 29, 33);
    const ImVec4 field = rgb(41, 44, 50);
    const ImVec4 hover = rgb(58, 62, 70);
    const ImVec4 selected = rgb(77, 58, 36);
    auto& colors = style.Colors;
    colors[ImGuiCol_Text] = rgb(238, 238, 237);
    colors[ImGuiCol_TextDisabled] = rgb(165, 170, 180);
    colors[ImGuiCol_WindowBg] = panel;
    colors[ImGuiCol_PopupBg] = rgb(33, 35, 40);
    colors[ImGuiCol_Border] = rgb(57, 60, 67);
    colors[ImGuiCol_Separator] = colors[ImGuiCol_Border];
    colors[ImGuiCol_TitleBg] = workspace;
    colors[ImGuiCol_TitleBgActive] = workspace;
    colors[ImGuiCol_MenuBarBg] = workspace;
    colors[ImGuiCol_Button] = field;
    colors[ImGuiCol_ButtonHovered] = hover;
    colors[ImGuiCol_ButtonActive] = selected;
    colors[ImGuiCol_FrameBg] = rgb(36, 39, 45);
    colors[ImGuiCol_FrameBgHovered] = hover;
    colors[ImGuiCol_FrameBgActive] = selected;
    colors[ImGuiCol_Header] = field;
    colors[ImGuiCol_HeaderHovered] = hover;
    colors[ImGuiCol_HeaderActive] = selected;
    colors[ImGuiCol_CheckMark] = amber;
#if IMGUI_VERSION_NUM >= 19280
    colors[ImGuiCol_CheckboxSelectedBg] = selected;
#endif
    colors[ImGuiCol_SliderGrab] = amber;
    colors[ImGuiCol_SliderGrabActive] = rgb(255, 210, 142);
    colors[ImGuiCol_SeparatorHovered] = amber;
    colors[ImGuiCol_SeparatorActive] = amber;
    colors[ImGuiCol_Tab] = workspace;
    colors[ImGuiCol_TabHovered] = hover;
    colors[ImGuiCol_TabSelected] = panel;
    colors[ImGuiCol_TabDimmed] = workspace;
    colors[ImGuiCol_TabDimmedSelected] = panel;
    colors[ImGuiCol_TabSelectedOverline] = amber;
    colors[ImGuiCol_TabDimmedSelectedOverline] = rgb(79, 84, 94);
    colors[ImGuiCol_NavCursor] = amber;
    colors[ImGuiCol_TextSelectedBg] = selected;
    colors[ImGuiCol_ScrollbarBg] = panel;
    colors[ImGuiCol_ScrollbarGrab] = rgb(71, 75, 83);
#if defined(IMGUI_HAS_DOCK)
    colors[ImGuiCol_DockingPreview] = {1.0F, 0.72F, 0.34F, 0.35F};
    colors[ImGuiCol_DockingEmptyBg] = workspace;
#endif
    style.ScaleAllSizes(scale);
#if IMGUI_VERSION_NUM >= 19200
    style.FontSizeBase = 17.0F;
    style.FontScaleDpi = scale;
#else
    ImGui::GetIO().FontGlobalScale = scale;
#endif
}

void drawBrand(float scale, bool inMenu) {
    const float size = ImGui::GetFontSize();
    const ImVec2 start = ImGui::GetCursorScreenPos();
    const ImVec2 center{
        start.x + size, start.y + size * 0.5F + (inMenu ? 12.0F * scale : 0.0F)};
    auto* draw = ImGui::GetWindowDrawList();
    for (int i = 0; i < 12; ++i) {
        const float angle = static_cast<float>(i)
            * std::numbers::pi_v<float> / 6;
        const auto radial = [&](float radius) {
            return ImVec2(center.x + radius * size * std::cos(angle),
                          center.y + radius * size * std::sin(angle));
        };
        draw->AddLine(radial(i % 3 == 0 ? 0.24F : 0.42F),
                      radial(0.76F), ImGui::GetColorU32(ImGuiCol_CheckMark),
                      2.1F * scale);
    }
    ImGui::SetCursorPosX(ImGui::GetCursorPosX() + size * 2.25F);
    ImGui::TextUnformatted("LumenSight");
    ImGui::SetCursorPosX(ImGui::GetCursorPosX() + size);
}

void drawToolIcon(EditorTool tool, ImVec2 origin, ImU32 ink, float scale) {
    auto* draw = ImGui::GetWindowDrawList();
    const auto pt = [&](float x, float y) {
        return ImVec2(origin.x + x * scale, origin.y + y * scale);
    };
    const auto line = [&](float a, float b, float x, float y) {
        draw->AddLine(pt(a, b), pt(x, y), ink, 1.6F * scale);
    };
    switch (tool) {
    case EditorTool::Select:
        line(2, 2, 15, 8);
        line(15, 8, 9, 9);
        line(9, 9, 7, 15);
        line(7, 15, 2, 2);
        line(9, 9, 15, 15);
        break;
    case EditorTool::Add:
        line(2, 8, 14, 8);
        line(8, 2, 8, 14);
        break;
    case EditorTool::Erase:
        line(1, 10, 9, 2);
        line(9, 2, 15, 8);
        line(15, 8, 9, 14);
        line(1, 10, 5, 14);
        line(5, 14, 15, 14);
        line(5, 6, 11, 12);
        break;
    case EditorTool::Paint:
        draw->AddRect(pt(1, 2), pt(12, 7), ink, scale);
        line(12, 4, 15, 4);
        line(15, 4, 15, 9);
        line(15, 9, 7, 10);
        line(7, 10, 7, 15);
        break;
    case EditorTool::Components:
        for (float x : {1.0F, 9.0F}) {
            for (float y : {1.0F, 9.0F}) {
                draw->AddRect(pt(x, y), pt(x + 5, y + 5), ink, scale);
            }
        }
        break;
    case EditorTool::Zones:
        line(1, 5, 8, 1);
        line(8, 1, 15, 5);
        line(1, 5, 8, 9);
        line(8, 9, 15, 5);
        line(1, 5, 1, 11);
        line(15, 5, 15, 11);
        line(8, 9, 8, 15);
        line(1, 11, 8, 15);
        line(8, 15, 15, 11);
        break;
    case EditorTool::Knife:
        line(2, 14, 5, 8);
        line(5, 8, 12, 1);
        line(12, 1, 15, 4);
        line(15, 4, 8, 11);
        line(8, 11, 2, 14);
        line(8, 5, 11, 8);
        break;
    case EditorTool::Path:
        line(2, 13, 7, 3);
        line(7, 3, 14, 10);
        for (const auto& p : {pt(2, 13), pt(7, 3), pt(14, 10)}) {
            draw->AddCircleFilled(p, 2.4F * scale, ink);
        }
        break;
    }
}

[[nodiscard]] bool drawSceneTag(
    ImDrawList& draw, ImVec2 anchor, ImVec2 origin, ImVec2 size,
    const char* text, ImU32 color, std::vector<ImVec4>& occupied,
    bool selectable, float scale) {
    if (anchor.x < origin.x || anchor.y < origin.y
        || anchor.x > origin.x + size.x || anchor.y > origin.y + size.y) return false;
    const float u = scale;
    const ImVec2 label = ImGui::CalcTextSize(text);
    const float width = label.x + 32 * u;
    const float height = label.y + 12 * u;
    if (width + 8 * u > size.x) return false;
    const float x = std::clamp(
        anchor.x - width / 2, origin.x + 4 * u,
        origin.x + size.x - width - 4 * u);
    // Try the closest slot first. Keep the pin if the scene is too
    // crowded for text without covering a neighboring label.
    draw.AddCircleFilled(anchor, 3.0F * u, color);
    for (int slot = 0; slot < 3; ++slot) {
        const float y = anchor.y - 22 * u - height
            - static_cast<float>(slot) * (height + 5 * u);
        if (y < origin.y + 4 * u) break;
        const ImVec4 rect{x, y, x + width, y + height};
        if (std::any_of(occupied.begin(), occupied.end(), [&](const ImVec4& r) {
                return rect.x < r.z + 4 * u && rect.z > r.x - 4 * u
                    && rect.y < r.w + 4 * u && rect.w > r.y - 4 * u;
            })) continue;
        occupied.push_back(rect);
        draw.AddLine({anchor.x, rect.w}, anchor, color, 1.5F * u);
        draw.AddRectFilled({x, y}, {rect.z, rect.w},
                           IM_COL32(16, 17, 20, 244), 6 * u);
        const bool hovered = selectable && ImGui::IsWindowHovered()
            && ImGui::IsMouseHoveringRect({x, y}, {rect.z, rect.w});
        if (hovered) ImGui::SetMouseCursor(ImGuiMouseCursor_Hand);
        draw.AddRect({x, y}, {rect.z, rect.w},
                     hovered ? color : IM_COL32(78, 80, 86, 240), 6 * u);
        draw.AddCircleFilled({x + 12 * u, y + height / 2}, 3.3F * u, color);
        draw.AddText({x + 21 * u, y + 6 * u},
                     IM_COL32(247, 246, 243, 255), text);
        return hovered;
    }
    return false;
}

bool drawPathKey(ImDrawList& draw, ImVec2 point, const std::string& label,
    std::vector<ImVec4>& occupied, bool selectable, bool selected, float scale) {
    const auto key = label.substr(0, label.find(' '));
    const auto text = ImGui::CalcTextSize(key.c_str());
    const float width = text.x + 10 * scale;
    const float height = text.y + 4 * scale;
    const float dx = 18 * scale;
    const float dy = height + 3 * scale;
    for (const auto& offset : {ImVec2(dx, 0), ImVec2(-width - dx, 0),
                               ImVec2(dx, dy), ImVec2(dx, -dy),
                               ImVec2(-width - dx, dy), ImVec2(-width - dx, -dy)}) {
        const ImVec2 start{point.x + offset.x, point.y + offset.y - height / 2};
        const ImVec2 end{start.x + width, start.y + height};
        if (start.x < draw.GetClipRectMin().x || end.x > draw.GetClipRectMax().x
            || start.y < draw.GetClipRectMin().y || end.y > draw.GetClipRectMax().y) continue;
        if (std::any_of(occupied.begin(), occupied.end(), [&](const ImVec4& r) {
                return start.x < r.z && end.x > r.x && start.y < r.w && end.y > r.y;
            })) continue;
        occupied.emplace_back(start.x, start.y, end.x, end.y);
        draw.AddLine(point, {offset.x > 0 ? start.x : end.x, point.y + offset.y},
                     IM_COL32(235, 234, 229, 220));
        const bool hovered = ImGui::IsWindowHovered() && ImGui::IsMouseHoveringRect(start, end);
        const auto accent = ImGui::GetColorU32(ImGuiCol_CheckMark);
        draw.AddRectFilled(start, end, selected ? accent : IM_COL32(18, 19, 23, 232), 4 * scale);
        if (hovered && selectable) {
            ImGui::SetMouseCursor(ImGuiMouseCursor_Hand);
            draw.AddRect(start, end, accent, 4 * scale);
        }
        draw.AddText({start.x + 5 * scale, start.y + 2 * scale},
                     selected ? IM_COL32(22, 20, 16, 255) : IM_COL32(248, 247, 242, 255), key.c_str());
        if (hovered) {
            ImGui::SetTooltip("%s%s", label.c_str(), selectable ? "  |  Go to keyframe" : "");
        }
        return hovered && selectable;
    }
    return false;
}

void drawViewAxes(ImDrawList& draw, ImVec2 center,
                  const EditorCamera& camera, float scale) {
    const auto basis = cameraBasis(camera);
    const float radius = 27 * scale;
    const auto axis = [&](Vec3 direction, ImU32 color, const char* label) {
        const ImVec2 tip{
            center.x + radius * static_cast<float>(dot(direction, basis.right)),
            center.y - radius * static_cast<float>(dot(direction, basis.up))};
        draw.AddLine(center, tip, color, 2.0F * scale);
        draw.AddCircleFilled(tip, 9.0F * scale, color);
        const auto text = ImGui::CalcTextSize(label);
        draw.AddText({tip.x - text.x / 2, tip.y - text.y / 2},
                     IM_COL32(16, 17, 20, 255), label);
    };
    axis({1, 0, 0}, IM_COL32(255, 138, 127, 255), "X");
    axis({0, 1, 0}, IM_COL32(107, 224, 183, 255), "Y");
    axis({0, 0, 1}, IM_COL32(138, 191, 255, 255), "Z");
}

bool primaryButton(const char* label) {
    ImGui::PushStyleColor(ImGuiCol_Text, IM_COL32(22, 20, 16, 255));
    ImGui::PushStyleColor(
        ImGuiCol_Button, ImGui::GetStyleColorVec4(ImGuiCol_CheckMark));
    ImGui::PushStyleColor(ImGuiCol_ButtonHovered, IM_COL32(255, 207, 133, 255));
    ImGui::PushStyleColor(ImGuiCol_ButtonActive, IM_COL32(227, 153, 61, 255));
    const bool clicked = ImGui::Button(label);
    ImGui::PopStyleColor(4);
    return clicked;
}

void drawTimeRuler(
    EditorApplication& application, const std::set<std::int64_t>& keyframes,
    float scale) {
    auto& editor = application.session();
    const auto& status = editor.status();
    // A looping path can run beyond its authored keys. Keep the playhead
    // on the absolute timeline when several people have different periods.
    const auto span = std::max(status.playbackDurationNs, status.playbackTimeNs);
    const double seconds = static_cast<double>(span) / 1.0e9;
    const float u = scale;
    const ImVec2 origin = ImGui::GetCursorScreenPos();
    const float width = ImGui::GetContentRegionAvail().x;
    if (width <= 40 * u || span <= 0) return;
    const float left = origin.x + 6 * u;
    const float track = width - 12 * u;
    float fraction = static_cast<float>(
        static_cast<double>(status.playbackTimeNs) / static_cast<double>(span));
    ImGui::SetNextItemWidth(width);
    // Let ImGui handle keyboard navigation, pointer capture and focus.
    // Render a time ruler and keyframes over the interactive slider.
    ImGui::PushStyleVar(ImGuiStyleVar_GrabMinSize, 8 * u);
    for (const auto color : {ImGuiCol_FrameBg, ImGuiCol_FrameBgHovered,
                             ImGuiCol_FrameBgActive, ImGuiCol_SliderGrab,
                             ImGuiCol_SliderGrabActive}) {
        ImGui::PushStyleColor(color, IM_COL32(0, 0, 0, 0));
    }
    if (ImGui::SliderFloat("##seek", &fraction, 0.0F, 1.0F, "",
                           ImGuiSliderFlags_NoInput | ImGuiSliderFlags_NoRoundToFormat)) {
        editor.pauseSimulation();
        std::int64_t target = fraction >= 1.0F ? span
            : static_cast<std::int64_t>(std::llround(
                fraction * static_cast<double>(span)));
        if (ImGui::IsMouseDown(ImGuiMouseButton_Left)
            && !ImGui::GetIO().KeyShift && !keyframes.empty()) {
            const auto& keys = keyframes;
            auto closest = keys.lower_bound(target);
            if (closest == keys.end()
                || (closest != keys.begin()
                    && target - *std::prev(closest) < *closest - target)) {
                --closest;
            }
            const auto distance = static_cast<double>(std::abs(target - *closest))
                / static_cast<double>(span);
            if (distance * track <= 6 * u) target = *closest;
        }
        editor.seekSimulation(target);
        fraction = static_cast<float>(
            static_cast<double>(target) / static_cast<double>(span));
        application.invalidateRenderFrame();
    }
    ImGui::PopStyleColor(5);
    ImGui::PopStyleVar();
    if (ImGui::IsItemHovered()) {
        const float where = std::clamp(
            (ImGui::GetMousePos().x - left) / track, 0.0F, 1.0F);
        ImGui::SetTooltip("%.3f s  |  Shift to skip snapping", where * seconds);
    }

    auto* draw = ImGui::GetWindowDrawList();
    const ImU32 tick = ImGui::GetColorU32(ImGuiCol_TextDisabled);
    const ImU32 accent = ImGui::GetColorU32(ImGuiCol_CheckMark);
    const float y = origin.y + 7 * u;
    const float head = left + track * fraction;
    draw->AddLine({left, y}, {left + track, y},
                  IM_COL32(95, 100, 111, 255), 2 * u);
    draw->AddLine({left, y}, {head, y}, accent, 2 * u);
    const int divisions = std::clamp(static_cast<int>(track / (95 * u)), 1, 14);
    const double interval = seconds / divisions;
    const double base = std::pow(10.0, std::floor(std::log10(interval)));
    const double major = interval <= base ? base
        : interval <= 2 * base ? 2 * base
        : interval <= 5 * base ? 5 * base : 10 * base;
    for (int i = 0; i <= divisions * 5; ++i) {
        const double at = major * i / 5;
        if (at > seconds) break;
        const float t = static_cast<float>(at / seconds);
        const float x = left + track * t;
        const bool labeled = i % 5 == 0;
        draw->AddLine({x, y}, {x, y + (labeled ? 8 : 4) * u}, tick);
        if (!labeled) continue;
        char text[40]{};
        std::snprintf(text, sizeof(text), "%.4gs", at);
        const float textWidth = ImGui::CalcTextSize(text).x;
        if (textWidth * 2 > width) continue;
        draw->AddText(
            {std::clamp(x - textWidth / 2, origin.x, origin.x + width - textWidth),
             y + 10 * u}, tick, text);
    }
    float previous = -std::numeric_limits<float>::infinity();
    for (const auto at : keyframes) {
        const float x = left + track * static_cast<float>(
            static_cast<double>(at) / static_cast<double>(span));
        if (x - previous < 2 * u) continue;
        previous = x;
        const float r = 5 * u;
        draw->AddQuadFilled({x, y - r}, {x + r, y}, {x, y + r}, {x - r, y},
                            IM_COL32(107, 224, 183, 255));
    }
    draw->AddCircleFilled({head, y}, 6 * u, accent);
    draw->AddLine({head, y}, {head, y + 10 * u}, accent, 2 * u);
}

} // namespace lumen::editor_ui
