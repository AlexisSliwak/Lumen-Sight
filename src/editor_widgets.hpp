#pragma once

#include "lumen/editor_app.hpp"

#include <imgui.h>

#include <cstdint>
#include <set>
#include <string>
#include <vector>

namespace lumen::editor_ui {

void applyStyle(float scale);
void drawBrand(float scale, bool inMenu = true);
void drawToolIcon(EditorTool tool, ImVec2 origin, ImU32 ink, float scale);
[[nodiscard]] bool drawSceneTag(
    ImDrawList& draw, ImVec2 anchor, ImVec2 origin, ImVec2 size,
    const char* text, ImU32 color, std::vector<ImVec4>& occupied,
    bool selectable, float scale);
[[nodiscard]] bool drawPathKey(ImDrawList& draw, ImVec2 point, const std::string& label,
    std::vector<ImVec4>& occupied, bool selectable, bool selected, float scale);
void drawViewAxes(
    ImDrawList& draw, ImVec2 center, const EditorCamera& camera, float scale);
[[nodiscard]] bool primaryButton(const char* label);
void drawTimeRuler(
    EditorApplication& application, const std::set<std::int64_t>& keyframes,
    float scale);

} // namespace lumen::editor_ui
