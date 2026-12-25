#include "detail/filesystem_path.hpp"
#include "editor_workspace.hpp"
#include "editor_widgets.hpp"
#include "detail/editor_process.hpp"
#include "detail/json.hpp"

#include <SDL3/SDL.h>
#include <imgui.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <filesystem>
#include <future>
#include <map>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>
#include <vector>

namespace lumen {
namespace {
using detail::JsonValue;
using detail::quoteJsonString;
using Clock = std::chrono::steady_clock;

const JsonValue* member(const JsonValue& value, const char* name) {
    const auto* object = value.object();
    if (!object) return nullptr;
    const auto it = object->find(name);
    return it == object->end() ? nullptr : &it->second;
}
std::string str(const JsonValue& v, const char* key) {
    const auto* field = member(v, key);
    const auto* text = field ? std::get_if<std::string>(&field->value) : nullptr;
    return text ? *text : "";
}
bool flag(const JsonValue& v, const char* key) {
    const auto* field = member(v, key);
    const auto* b = field ? std::get_if<bool>(&field->value) : nullptr;
    return b && *b;
}
const JsonValue::Array& list(const JsonValue& v, const char* key) {
    static const JsonValue::Array empty;
    const auto* field = member(v, key);
    return field && field->array() ? *field->array() : empty;
}

// A single sequential worker owns the child's pipes. The UI never waits for
// network I/O and never starts a second mutation while one is outstanding.
class Service {
public:
    JsonValue exchange(const std::string& request, std::stop_token stop) {
        if (!child_) start();
        try {
            auto* input = SDL_GetProcessInput(child_->get());
            auto* output = SDL_GetProcessOutput(child_->get());
            if (!input || !output) throw std::runtime_error("Application pipes are unavailable.");
            const auto deadline = Clock::now() + std::chrono::minutes(5);
            auto wait = [&]() {
                if (stop.stop_requested() || Clock::now() >= deadline)
                    throw std::runtime_error("The operation was interrupted. Refresh before retrying.");
                SDL_Delay(5);
            };
            std::size_t sent = 0;
            while (sent < request.size()) {
                const auto n = SDL_WriteIO(input, request.data() + sent, request.size() - sent);
                if (n == 0 && SDL_GetIOStatus(input) != SDL_IO_STATUS_NOT_READY)
                    throw std::runtime_error("The application service closed its input.");
                sent += n;
                if (!n) wait();
            }
            std::string response;
            std::array<char, 16384> buffer{};
            for (;;) {
                const auto n = SDL_ReadIO(output, buffer.data(), buffer.size());
                if (n) {
                    response.append(buffer.data(), n);
                    if (response.size() > 8 * 1024 * 1024 + 1)
                        throw std::runtime_error("The application response was too large.");
                    if (response.back() == '\n') return detail::JsonParser(response).parse();
                } else {
                    if (SDL_GetIOStatus(output) != SDL_IO_STATUS_NOT_READY)
                        throw std::runtime_error("The desktop service stopped. Check the application installation.");
                    wait();
                }
            }
        } catch (...) { child_.reset(); throw; }
    }

private:
    std::unique_ptr<detail::RunningProcess> child_;
    void start() {
        const char* base = SDL_GetBasePath();
        if (!base) throw std::runtime_error("Could not locate the installed editor.");
        const auto [directory, root] = detail::editorDirectories(
            std::filesystem::path(reinterpret_cast<const char8_t*>(base)));
#ifdef _WIN32
        const auto editor = directory / "lumen_editor_native.exe";
        constexpr auto bundledNode = "runtime/node.exe";
#else
        const auto editor = directory / "lumen_editor_native";
        constexpr auto bundledNode = "runtime/bin/node";
#endif
        std::string node = detail::pathToUtf8(root / bundledNode);
        auto script = root / "app/dist/desktop/desktop-service.js";
#ifdef LUMEN_DESKTOP_SOURCE_ROOT
        if (!std::filesystem::is_regular_file(script)) {
            node = LUMEN_DESKTOP_DEV_NODE;
            script = std::filesystem::path(reinterpret_cast<const char8_t*>(LUMEN_DESKTOP_SOURCE_ROOT)) / "dist/desktop/desktop-service.js";
        }
#endif
        if (!std::filesystem::is_regular_file(script))
            throw std::runtime_error("Desktop services are missing. Reinstall LumenSight, or build the desktop services in your source checkout.");
        const auto entry = detail::pathToUtf8(script);
        const auto executable = detail::pathToUtf8(editor);
        const char* args[] = {node.c_str(), entry.c_str(), executable.c_str(), nullptr};
        child_ = std::make_unique<detail::RunningProcess>(SDL_CreateProcess(args, true));
        if (!child_->get()) {
            child_.reset();
            throw std::runtime_error("Could not start the desktop runtime.");
        }
    }
};

const char* plainText(const JsonValue& value) {
    const auto* text = std::get_if<std::string>(&value.value);
    return text ? text->c_str() : "";
}

void paragraph(const std::string& text) {
    if (text.empty()) return;
    ImGui::PushTextWrapPos(0);
    ImGui::TextUnformatted(text.c_str());
    ImGui::PopTextWrapPos();
}
} // namespace

struct DesktopWorkspace::State {
    Service service;
    std::future<JsonValue> result;
    JsonValue page;
    JsonValue settings;
    bool launched{};
    bool refreshing{};
    std::optional<std::string> queued;
    std::optional<JsonValue> submitted;
    Clock::time_point refreshAt{};
    std::string backgroundError;
    bool visible{};
    Clock::time_point nextLiveRefresh{};
    std::string lastSection;
    std::array<char, 128> filter{};
    std::string home;
    std::string currentSection;
    std::string error;
    std::optional<JsonValue> form;
    using Inputs = std::map<std::string, std::vector<char>>;
    Inputs values;
    Inputs signIn;
    bool started{};
    bool openForm{};
    // Join before destroying any state the pipe worker can touch.
    std::jthread worker;

    void send(const std::string& key, const std::string& target = "", bool inlineLogin = false,
              bool background = false) {
        if (result.valid() && (background || !refreshing || queued)) return;
        std::string request = "{\"key\":" + quoteJsonString(key) + ",\"target\":" + quoteJsonString(target)
            + ",\"home\":" + quoteJsonString(home) + ",\"fields\":{";
        bool first = true;
        if (!background) for (const auto& [name, data] : (inlineLogin ? signIn : values)) {
            if (!first) request += ',';
            request += quoteJsonString(name) + ":" + quoteJsonString(data.data());
            first = false;
        }
        request += "}}\n";
        if (!background) {
            submitted = std::exchange(form, std::nullopt);
            // Keep editable fields after a rejected request, never credentials.
            if (submitted) {
                for (const auto& f : list(*submitted, "fields")) {
                    if (str(f, "kind") == "secret") eraseInput(values, str(f, "key"));
                }
            }
            if (inlineLogin) {
                eraseInput(signIn, "password");
                eraseInput(signIn, "code");
            } else if (!submitted) wipe(signIn);
            error.clear();
        }
        // A click during an automatic refresh must not disappear or disturb a text field.
        if (result.valid()) {
            queued = std::move(request);
            return;
        }
        dispatch(std::move(request), background);
    }

    void dispatch(std::string request, bool background) {
        refreshing = background;
        backgroundError.clear();
        std::promise<JsonValue> next;
        result = next.get_future();
        worker = std::jthread([this, request = std::move(request), pending = std::move(next)](std::stop_token stop) mutable {
            try { pending.set_value(service.exchange(request, stop)); }
            catch (...) { pending.set_exception(std::current_exception()); }
        });
    }

    void poll() {
        if (!result.valid() || result.wait_for(std::chrono::seconds(0)) != std::future_status::ready) return;
        try {
            auto response = result.get();
            if (const auto* preferences = member(response, "settings")) {
                settings = *preferences;
                refreshAt = Clock::now() + (flag(settings, "checking")
                    ? std::chrono::seconds(1) : std::chrono::seconds(30));
            }
            if (flag(response, "background")) {
                if (const auto* live = member(response, "live"); str(page, "title") == "Live status"
                    && live && live->object() && page.object()) {
                    for (const auto& [name, value] : *live->object()) page.object()->insert_or_assign(name, value);
                }
                if (const auto* rows = member(response, "settingsRows"); str(page, "title") == "Settings"
                    && rows && rows->array() && page.object()) {
                    page.object()->insert_or_assign("rows", *rows);
                }
                if (queued) {
                    auto next = std::move(*queued);
                    queued.reset();
                    dispatch(std::move(next), false);
                }
                return;
            }
            if (flag(response, "failed") && !str(page, "title").empty()
                && str(response, "home") == home && flag(response, "signedIn") == flag(page, "signedIn")) {
                error = str(response, "description");
                if (submitted && !list(*submitted, "fields").empty()) {
                    form = std::exchange(submitted, std::nullopt);
                    openForm = true;
                } else {
                    submitted.reset();
                    wipe(values);
                }
            } else {
                submitted.reset();
                wipe(signIn);
                wipe(values);
                const auto previous = str(page, "title");
                page = std::move(response);
                if (str(page, "title") != previous) filter.fill(0);
                home = str(page, "home");
                for (const auto& nav : list(page, "navigation")) {
                    if (str(page, "title") == str(nav, "label")) currentSection = str(nav, "key");
                }
                if (!home.empty() && currentSection == "homes") currentSection = "overview";
            }
        } catch (const std::exception& failure) {
            queued.reset();
            submitted.reset();
            clearForm();
            error = failure.what();
            backgroundError = error;
            page = {};
            home.clear();
            currentSection.clear();
        }
    }
    static void eraseInput(Inputs& inputs, const std::string& name) {
        auto it = inputs.find(name);
        if (it == inputs.end()) return;
        std::fill(it->second.begin(), it->second.end(), '\0');
        inputs.erase(it);
    }

    static void wipe(Inputs& inputs) {
        for (auto& item : inputs) std::fill(item.second.begin(), item.second.end(), '\0');
        inputs.clear();
    }
    void clearForm() {
        wipe(values);
        form.reset();
    }

    void choose(const JsonValue& a) {
        if (list(a, "fields").empty() && str(a, "confirm").empty()) {
            send(str(a, "key"), str(a, "target"));
            return;
        }
        clearForm();
        error.clear();
        form = a;
        openForm = true;
    }

    void actions(const JsonValue& v, float scale, bool omitLogin = false) {
        int index = 0;
        float lastRight = 0;
        for (const auto& a : list(v, "actions")) {
            if (omitLogin && str(a, "key") == "login") continue;
            ImGui::PushID(index++);
            const auto label = str(a, "label");
            const float width = ImGui::CalcTextSize(label.c_str()).x + 2 * ImGui::GetStyle().FramePadding.x;
            if (index > 1 && lastRight + ImGui::GetStyle().ItemSpacing.x + width < ImGui::GetCursorScreenPos().x + ImGui::GetContentRegionAvail().x)
                ImGui::SameLine();
            if (ImGui::Button(label.c_str(), {0, 32 * scale})) choose(a);
            lastRight = ImGui::GetItemRectMax().x;
            ImGui::PopID();
        }
    }

    bool drawFields(const JsonValue& a, Inputs& inputs, float scale, float width) {
        bool valid = true;
        for (const auto& f : list(a, "fields")) {
            const auto key = str(f, "key");
            auto& buffer = inputs[key];
            if (buffer.empty()) {
                const auto initial = str(f, "initial");
                const auto kind = str(f, "kind");
                const std::size_t capacity = kind == "toggle" ? 4U : kind == "multiline" ? 16384U : 4097U;
                buffer.resize(std::max(initial.size() + 1, capacity));
                std::copy(initial.begin(), initial.end(), buffer.begin());
            }
            const auto kind = str(f, "kind");
            ImGui::PushID(key.c_str());
            if (kind != "toggle") paragraph(str(f, "label"));
            ImGui::SetNextItemWidth(width);
            if (kind == "toggle") {
                bool checked = std::string_view(buffer.data()) == "Yes";
                if (ImGui::Checkbox("##checked", &checked)) SDL_strlcpy(buffer.data(), checked ? "Yes" : "No", buffer.size());
                ImGui::SameLine();
                ImGui::TextUnformatted(str(f, "label").c_str());
            } else if (kind == "multiline") {
                ImGui::InputTextMultiline("##value", buffer.data(), buffer.size(), {-1, 90 * scale});
            } else if (kind == "choice") {
                if (ImGui::BeginCombo("##value", buffer.data())) {
                    for (const auto& item : list(f, "choices")) {
                        const auto* option = std::get_if<std::string>(&item.value);
                        if (option && ImGui::Selectable(option->c_str(), *option == buffer.data())) {
                            SDL_strlcpy(buffer.data(), option->c_str(), buffer.size());
                        }
                    }
                    ImGui::EndCombo();
                }
            } else {
                const int flags = kind == "secret" ? ImGuiInputTextFlags_Password | ImGuiInputTextFlags_NoUndoRedo : 0;
                ImGui::InputText("##value", buffer.data(), buffer.size(), flags);
            }
            valid = valid && (buffer.front() || flag(f, "optional"));
            ImGui::PopID();
        }
        return valid;
    }

    void dialog(float scale) {
        if (!form) return;
        const auto title = str(*form, "label");
        const auto popup = title + "###workspace-form";
        const char* id = popup.c_str();
        if (openForm) { ImGui::OpenPopup(id); openForm = false; }
        ImGui::SetNextWindowSize({460 * scale, 0}, ImGuiCond_Appearing);
        ImGui::SetNextWindowSizeConstraints({0, 0}, {ImGui::GetMainViewport()->WorkSize.x, ImGui::GetMainViewport()->WorkSize.y * 0.90F});
        if (!ImGui::BeginPopupModal(id, nullptr, ImGuiWindowFlags_AlwaysAutoResize)) return;
        paragraph(error);
        paragraph(str(*form, "confirm"));
        const bool valid = drawFields(*form, values, scale, -1);
        ImGui::Spacing();
        ImGui::BeginDisabled(!valid);
        const auto submitLabel = str(*form, "submit");
        const bool submit = ImGui::Button(submitLabel.empty() ? title.c_str() : submitLabel.c_str());
        ImGui::EndDisabled();
        ImGui::SameLine();
        if (ImGui::Button("Cancel")) { clearForm(); ImGui::CloseCurrentPopup(); }
        if (submit && form) {
            const auto key = str(*form, "key");
            const auto target = str(*form, "target");
            ImGui::CloseCurrentPopup();
            send(key, target);
        }
        ImGui::EndPopup();
    }

    bool notices(float scale) {
        poll();
        if (!launched && !result.valid()) {
            launched = true;
            send("launch", "", false, true);
        }
        if (!result.valid() && backgroundError.empty() &&
            (flag(settings, "checking") || flag(settings, "automatic")) && Clock::now() >= refreshAt) {
            send("notice", "", false, true);
        }
        if (visible && !result.valid() && !form && str(page, "title") == "Live status" &&
            Clock::now() >= nextLiveRefresh) {
            nextLiveRefresh = Clock::now() + std::chrono::seconds(2);
            send("notice", "", false, true);
        }
        const bool ask = flag(settings, "ask");
        if (visible && !ask && str(page, "title") == "Settings") return false;
        const auto notice = str(settings, "notice");
        const auto warning = str(settings, "warning");
        if (form || (!ask && notice.empty() && warning.empty())) return false;
        const ImGuiViewport* display = ImGui::GetMainViewport();
        ImGui::SetNextWindowPos({display->WorkPos.x + display->WorkSize.x - 16 * scale,
            display->WorkPos.y + 16 * scale}, ImGuiCond_Always, {1, 0});
        ImGui::SetNextWindowSize({std::min(415 * scale, display->WorkSize.x - 32 * scale), 0});
        ImGui::PushStyleVar(ImGuiStyleVar_WindowPadding, {18 * scale, 16 * scale});
        ImGui::Begin("Updates###release-notice", nullptr, ImGuiWindowFlags_NoDecoration |
            ImGuiWindowFlags_AlwaysAutoResize | ImGuiWindowFlags_NoSavedSettings |
            ImGuiWindowFlags_NoMove | ImGuiWindowFlags_NoFocusOnAppearing);
        ImGui::TextColored(ImGui::GetStyleColorVec4(ImGuiCol_CheckMark), "%s",
            ask ? "Check for updates automatically?" : notice.c_str());
        paragraph(warning);
        ImGui::BeginDisabled(result.valid());
        bool review = false;
        if (ask) {
            paragraph("Check " + str(settings, "source") +
                " at launch and daily while open. You choose when to install. Change this in Settings.");
            ImGui::Spacing();
            if (editor_ui::primaryButton("Allow checks")) send("allow", "", false, true);
            ImGui::SameLine();
            if (ImGui::Button("Only check manually")) send("decline", "", false, true);
        } else {
            if (editor_ui::primaryButton("Review update")) {
                started = true;
                send("settings");
                review = true;
            }
            if (!notice.empty()) {
                ImGui::SameLine();
                if (ImGui::Button("Dismiss")) send("dismiss", "", false, true);
            }
        }
        ImGui::EndDisabled();
        ImGui::End();
        ImGui::PopStyleVar();
        return review;
    }

    void liveSummary(const JsonValue& status, float scale) {
        const auto accent = ImGui::GetStyleColorVec4(ImGuiCol_CheckMark);
        const auto quiet = ImGui::GetStyleColorVec4(ImGuiCol_TextDisabled);
        const ImVec4 good{0.44F, 0.86F, 0.73F, 1.0F};
        const float width = ImGui::GetContentRegionAvail().x;
        const float right = ImGui::GetCursorPosX() + width;
        const auto connection = str(page, "description");
        const auto revisions = str(status, "revisions");
        const auto mode = str(status, "mode");
        const auto automation = str(status, "automation");
        const auto edge = str(status, "edge");
        auto alignEnd = [&](const std::string& label) {
            const float x = right - ImGui::CalcTextSize(label.c_str()).x;
            if (x > ImGui::GetItemRectMax().x - ImGui::GetWindowPos().x + 24 * scale) {
                ImGui::SameLine(x);
            }
        };
        ImGui::TextColored(accent, "%s", mode.c_str());
        ImGui::SameLine(0, 16 * scale);
        ImGui::TextUnformatted(automation.c_str());
        alignEnd(connection);
        ImGui::TextColored(flag(status, "current") ? good : accent, "%s", connection.c_str());
        ImGui::TextColored(flag(status, "edgeOnline") ? good : accent, "%s", edge.c_str());
        alignEnd(revisions);
        ImGui::TextColored(quiet, "%s", revisions.c_str());
        paragraph(str(status, "alert"));
        ImGui::Spacing();
        ImGui::AlignTextToFramePadding();
        const bool issues = flag(status, "issues");
        ImGui::TextColored(issues ? accent : quiet, "%s", str(status, "review").c_str());
        if (width > 555 * scale) ImGui::SameLine(0, 20 * scale);
        actions(page, scale);
        if (width > 880 * scale) {
            ImGui::SameLine(0, 20 * scale);
            ImGui::TextDisabled("Select a device or room for details");
        }
        ImGui::Spacing();
    }

    void readings(const JsonValue& group, float scale) {
        const auto& columns = list(group, "columns");
        const auto& records = list(group, "readings");
        if (columns.empty()) return;
        // A new snapshot must keep keyboard focus on the same device.
        ImGui::PushID(plainText(columns.front()));
        ImGui::Spacing();
        ImGui::PushFont(nullptr, 20.0F);
        ImGui::TextUnformatted(str(group, "title").c_str());
        ImGui::PopFont();
        if (records.empty()) {
            ImGui::PushStyleColor(ImGuiCol_Text, ImGui::GetStyleColorVec4(ImGuiCol_TextDisabled));
            paragraph(str(group, "detail"));
            ImGui::PopStyleColor();
        } else if (ImGui::BeginTable("Readings", static_cast<int>(columns.size()),
                       ImGuiTableFlags_SizingStretchProp | ImGuiTableFlags_NoSavedSettings
                       | ImGuiTableFlags_BordersInnerH | ImGuiTableFlags_PadOuterX)) {
            for (std::size_t i = 0; i < columns.size(); ++i) {
                const float weight = i == 0 ? 1.65F : i == columns.size() - 1 ? 1.24F : 1.0F;
                ImGui::TableSetupColumn(plainText(columns[i]), ImGuiTableColumnFlags_WidthStretch, weight);
            }
            ImGui::TableHeadersRow();
            const auto accent = ImGui::GetStyleColorVec4(ImGuiCol_CheckMark);
            const auto muted = ImGui::GetStyleColorVec4(ImGuiCol_TextDisabled);
            for (const auto& record : records) {
                const auto issue = str(record, "issue");
                const bool flagged = !issue.empty();
                ImGui::TableNextRow();
                ImGui::TableNextColumn();
                const auto name = str(record, "name");
                if (const auto* open = member(record, "open")) {
                    ImGui::PushID(str(*open, "target").c_str());
                    const auto position = ImGui::GetCursorScreenPos();
                    const float width = std::max(1.0F, ImGui::GetContentRegionAvail().x - (flagged ? 18 * scale : 0));
                    const float height = std::max(ImGui::GetTextLineHeight(),
                        ImGui::CalcTextSize(name.c_str(), nullptr, false, width).y);
                    if (ImGui::Selectable("##inspect", false, ImGuiSelectableFlags_SpanAllColumns, {0, height})) {
                        choose(*open);
                    }
                    if (ImGui::IsItemHovered()) {
                        ImGui::SetMouseCursor(ImGuiMouseCursor_Hand);
                        const auto label = str(*open, "label");
                        ImGui::SetTooltip("%s", (flagged ? issue + " · " + label : label).c_str());
                    }
                    ImGui::SetCursorScreenPos(position);
                    ImGui::PopID();
                }
                if (flagged) {
                    ImGui::TableSetBgColor(ImGuiTableBgTarget_RowBg0, ImGui::GetColorU32(ImGuiCol_CheckMark, 0.08F));
                    ImGui::TextColored(accent, "!");
                    ImGui::SameLine(0, 10 * scale);
                }
                paragraph(name);
                for (const auto& value : list(record, "values")) {
                    ImGui::TableNextColumn();
                    const std::string text = plainText(value);
                    const bool caution = flagged && (text == issue || text == "Needed" || text == "uncertain"
                        || text == "degraded" || text == "offline" || text == "unavailable" || text == "unknown");
                    const auto color = caution || text == "on" ? accent : text == "online"
                        ? ImVec4{0.44F, 0.86F, 0.73F, 1.0F}
                        : text == "off" || text == "—" ? muted : ImGui::GetStyleColorVec4(ImGuiCol_Text);
                    ImGui::PushStyleColor(ImGuiCol_Text, color);
                    paragraph(text);
                    ImGui::PopStyleColor();
                }
            }
            ImGui::EndTable();
        }
        ImGui::Spacing();
        ImGui::PopID();
    }

    void liveReadings(float scale) {
        const auto& groups = list(page, "rows");
        ImGui::PushStyleVar(ImGuiStyleVar_CellPadding, {9 * scale, 5 * scale});
        std::size_t first = 0;
        if (groups.size() >= 2 && ImGui::GetContentRegionAvail().x >= 870 * scale
            && list(groups[0], "columns").size() == 3 && list(groups[1], "columns").size() == 3
            && ImGui::BeginTable("Devices and rooms", 2, ImGuiTableFlags_SizingStretchSame
                | ImGuiTableFlags_NoSavedSettings)) {
            for (; first < 2; ++first) {
                ImGui::TableNextColumn();
                readings(groups[first], scale);
            }
            ImGui::EndTable();
        }
        for (; first < groups.size(); ++first) readings(groups[first], scale);
        ImGui::PopStyleVar();
    }

    bool draw(float scale) {
        poll();
        if (!started && !result.valid()) { started = true; send("start"); }
        visible = true;
        const bool busy = result.valid() && (!refreshing || queued);
        const auto* viewport = ImGui::GetMainViewport();
        ImGui::SetNextWindowPos(viewport->WorkPos);
        ImGui::SetNextWindowSize(viewport->WorkSize);
        ImGui::PushStyleVar(ImGuiStyleVar_WindowPadding, {26 * scale, 24 * scale});
        ImGui::PushStyleVar(ImGuiStyleVar_FramePadding, {12 * scale, 8 * scale});
        ImGui::PushStyleVar(ImGuiStyleVar_ItemSpacing, {10 * scale, 9 * scale});
        ImGui::PushStyleVar(ImGuiStyleVar_FrameRounding, 5 * scale);
        ImGui::PushFont(nullptr, 16.0F);
        ImGui::PushStyleColor(ImGuiCol_WindowBg, ImGui::GetStyleColorVec4(ImGuiCol_WindowBg));
        ImGui::Begin("LumenSight###workspace", nullptr, ImGuiWindowFlags_NoDecoration | ImGuiWindowFlags_NoSavedSettings
            | ImGuiWindowFlags_NoMove | ImGuiWindowFlags_NoBringToFrontOnFocus);
        ImGui::PushStyleColor(ImGuiCol_ChildBg, ImGui::GetStyleColorVec4(ImGuiCol_MenuBarBg));
        ImGui::BeginChild("Navigation", {215 * scale, 0}, ImGuiChildFlags_AlwaysUseWindowPadding);
        ImGui::PushFont(nullptr, 21.0F);
        editor_ui::drawBrand(scale, false);
        ImGui::NewLine();
        ImGui::PopFont();
        ImGui::Spacing();
        ImGui::Separator();
        ImGui::Spacing();
        ImGui::BeginDisabled(busy);
        for (const auto& nav : list(page, "navigation")) {
            const auto key = str(nav, "key");
            if (ImGui::Selectable(str(nav, "label").c_str(), key == currentSection, 0, {0, 28 * scale})) {
                currentSection = key;
                choose(nav);
            }
        }
        ImGui::EndDisabled();
        ImGui::Spacing();
        ImGui::Separator();
        ImGui::Spacing();
        ImGui::SetCursorPosY(std::max(ImGui::GetCursorPosY(), ImGui::GetWindowHeight() - 70 * scale));
        const bool local = ImGui::Button("Back to editor", {-1, 38 * scale});
        if (local) {
            visible = false;
            wipe(signIn);
            if (str(page, "title") == "Live status") send("overview");
        }
        ImGui::EndChild();
        ImGui::PopStyleColor();
        ImGui::SameLine();
        ImGui::BeginChild("Workspace content", {0, 0}, ImGuiChildFlags_AlwaysUseWindowPadding);
        if (lastSection != str(page, "title")) {
            lastSection = str(page, "title");
            ImGui::SetScrollY(0);
        }
        const auto& buttons = list(page, "actions");
        const auto login = std::find_if(buttons.begin(), buttons.end(), [](const JsonValue& a) { return str(a, "key") == "login"; });
        if (!str(page, "homeName").empty()) ImGui::TextDisabled("%s", str(page, "homeName").c_str());
        auto title = str(page, "title");
        if (title.empty()) title = "Home controls";
        if (login != buttons.end()) title = "Sign in";
        ImGui::PushFont(nullptr, 30.0F);
        ImGui::TextUnformatted(title.c_str());
        ImGui::PopFont();
        ImGui::Spacing();
        ImGui::Separator();
        ImGui::Spacing();
        if (busy && str(page, "title") != "Live status") ImGui::TextDisabled("Working...");
        const bool signInPage = login != buttons.end();
        const bool sideBySide = signInPage && ImGui::GetContentRegionAvail().x >= 860 * scale;
        if (sideBySide) {
            ImGui::BeginChild("Account form", {478 * scale, 0}, ImGuiChildFlags_AlwaysUseWindowPadding);
        }
        if (signInPage) {
            ImGui::TextColored(ImGui::GetStyleColorVec4(ImGuiCol_CheckMark), "Control plane");
        }
        if (!error.empty()) {
            paragraph(error);
            if (str(page, "title").empty() && ImGui::Button("Retry connection")) send("start");
        }
        const auto* telemetry = member(page, "telemetry");
        if (!telemetry) {
            paragraph(str(page, "description"));
            ImGui::Spacing();
        }
        ImGui::BeginDisabled(busy);
        if (login != buttons.end()) {
            const float width = std::min(446 * scale, ImGui::GetContentRegionAvail().x);
            const bool valid = drawFields(*login, signIn, scale, width);
            ImGui::BeginDisabled(!valid);
            ImGui::Spacing();
            if (editor_ui::primaryButton("Sign in")) send("login", "", true);
            ImGui::EndDisabled();
            ImGui::Spacing();
        }
        if (telemetry) liveSummary(*telemetry, scale);
        else actions(page, scale, signInPage);
        ImGui::EndDisabled();
        if (signInPage) {
            if (sideBySide) {
                ImGui::EndChild();
                ImGui::SameLine();
                ImGui::BeginChild("First steps", {0, 0}, ImGuiChildFlags_AlwaysUseWindowPadding);
            }
            ImGui::Spacing();
            ImGui::PushFont(nullptr, 21.0F);
            ImGui::TextUnformatted("Connect a home");
            ImGui::PopFont();
            ImGui::Spacing();
            const auto step = [](const char* label, const char* detail) {
                ImGui::TextColored(ImGui::GetStyleColorVec4(ImGuiCol_CheckMark), "%s", label);
                paragraph(detail);
                ImGui::Spacing();
            };
            step("01   Account", "Use your household account or create one and enroll your authenticator.");
            step("02   Property", "Choose a property or create a draft, then pair its local edge.");
            step("03   Devices", "Connect cameras and lights. Check the live view in Shadow before activation.");
            if (ImGui::Button("Open operator guide")) send("guide");
            if (sideBySide) ImGui::EndChild();
        }
        ImGui::BeginDisabled(busy);
        if (telemetry) liveReadings(scale);
        else drawRows(scale);
        ImGui::EndDisabled();
        ImGui::EndChild();
        dialog(scale);
        ImGui::End();
        ImGui::PopStyleColor();
        ImGui::PopFont();
        ImGui::PopStyleVar(4);
        return local;
    }

    void drawRows(float scale) {
        const auto& rows = list(page, "rows");
        if (rows.size() >= 5) {
            ImGui::SetNextItemWidth(std::min(425 * scale, ImGui::GetContentRegionAvail().x));
            ImGui::InputTextWithHint("##filter", "Filter by name or details", filter.data(), filter.size());
        }
        int index = 0;
        for (const auto& row : rows) {
            if (rows.size() >= 5 && filter[0] != 0 &&
                !SDL_strcasestr(str(row, "title").c_str(), filter.data()) &&
                !SDL_strcasestr(str(row, "detail").c_str(), filter.data())) continue;
            ImGui::PushID(index++);
            ImGui::Spacing();
            ImGui::Separator();
            ImGui::Spacing();
            ImGui::PushFont(nullptr, 20.0F);
            ImGui::PushStyleColor(ImGuiCol_Text, ImGui::GetStyleColorVec4(ImGuiCol_CheckMark));
            paragraph(str(row, "title"));
            ImGui::PopStyleColor();
            ImGui::PopFont();
            paragraph(str(row, "detail"));
            actions(row, scale);
            ImGui::PopID();
        }
    }
};

DesktopWorkspace::DesktopWorkspace() : state_(std::make_unique<State>()) {}
DesktopWorkspace::~DesktopWorkspace() = default;
bool DesktopWorkspace::drawNotices(float scale) { return state_->notices(scale); }
bool DesktopWorkspace::draw(float scale) {
    return state_->draw(scale);
}
} // namespace lumen
