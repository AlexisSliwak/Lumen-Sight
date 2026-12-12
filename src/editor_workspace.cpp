#include "editor_workspace.hpp"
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
std::string utf8(const std::filesystem::path& path) {
    const auto text = path.u8string();
    return {text.begin(), text.end()};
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
        const auto directory = std::filesystem::path(reinterpret_cast<const char8_t*>(base));
#ifdef _WIN32
        const auto editor = directory / "lumen_editor_native.exe";
        constexpr auto bundledNode = "runtime/node.exe";
#else
        const auto editor = directory / "lumen_editor_native";
        constexpr auto bundledNode = "runtime/bin/node";
#endif
        const auto root = editor.parent_path().parent_path();
        std::string node = utf8(root / bundledNode);
        auto script = root / "app/dist/cli/desktop-service.js";
#ifdef LUMEN_DESKTOP_SOURCE_ROOT
        if (!std::filesystem::is_regular_file(script)) {
            node = LUMEN_DESKTOP_DEV_NODE;
            script = std::filesystem::path(reinterpret_cast<const char8_t*>(LUMEN_DESKTOP_SOURCE_ROOT)) / "dist/cli/desktop-service.js";
        }
#endif
        if (!std::filesystem::is_regular_file(script))
            throw std::runtime_error("Desktop services are missing. Reinstall LumenSight, or build the desktop services in your source checkout.");
        const auto entry = utf8(script);
        const auto executable = utf8(editor);
        const char* args[] = {node.c_str(), entry.c_str(), executable.c_str(), nullptr};
        child_ = std::make_unique<detail::RunningProcess>(SDL_CreateProcess(args, true));
        if (!child_->get()) {
            child_.reset();
            throw std::runtime_error("Could not start the desktop runtime.");
        }
    }
};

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
    std::jthread worker;
    JsonValue page;
    std::string home;
    std::string currentSection;
    std::string error;
    std::optional<JsonValue> form;
    using Inputs = std::map<std::string, std::vector<char>>;
    Inputs values;
    Inputs signIn;
    bool started{};
    bool openForm{};

    void send(const std::string& key, const std::string& target = "", bool inlineLogin = false) {
        if (result.valid()) return;
        std::string request = "{\"key\":" + quoteJsonString(key) + ",\"target\":" + quoteJsonString(target)
            + ",\"home\":" + quoteJsonString(home) + ",\"fields\":{";
        bool first = true;
        for (const auto& [name, data] : (inlineLogin ? signIn : values)) {
            if (!first) request += ',';
            request += quoteJsonString(name) + ":" + quoteJsonString(data.data());
            first = false;
        }
        request += "}}\n";
        clearForm();
        wipe(signIn);
        error.clear();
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
            if (flag(response, "failed") && !str(page, "title").empty()
                && str(response, "home") == home && flag(response, "signedIn") == flag(page, "signedIn")) {
                error = str(response, "description");
            } else {
                page = std::move(response);
                home = str(page, "home");
                if (str(page, "title") == "Account") currentSection = "account";
                if (str(page, "title") == "Properties") currentSection = "homes";
                if (!home.empty() && currentSection == "homes") currentSection = "overview";
            }
        } catch (const std::exception& failure) {
            error = failure.what();
            page = {};
            home.clear();
            currentSection.clear();
        }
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
            if (kind != "toggle") ImGui::TextUnformatted(str(f, "label").c_str());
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
        paragraph(str(*form, "confirm"));
        const bool valid = drawFields(*form, values, scale, -1);
        ImGui::Spacing();
        ImGui::BeginDisabled(!valid);
        const bool submit = ImGui::Button(title.c_str());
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

    bool draw(float scale, bool resumeLayout, bool connect) {
        if (!started && connect) { started = true; send("start"); }
        poll();
        const bool busy = result.valid();
        const auto* viewport = ImGui::GetMainViewport();
        ImGui::SetNextWindowPos(viewport->WorkPos);
        ImGui::SetNextWindowSize(viewport->WorkSize);
        ImGui::PushStyleVar(ImGuiStyleVar_WindowPadding, {26 * scale, 24 * scale});
        ImGui::PushStyleVar(ImGuiStyleVar_FramePadding, {12 * scale, 8 * scale});
        ImGui::PushStyleVar(ImGuiStyleVar_ItemSpacing, {10 * scale, 9 * scale});
        ImGui::PushStyleVar(ImGuiStyleVar_FrameRounding, 5 * scale);
        ImGui::PushFont(nullptr, 16.0F);
        ImGui::PushStyleColor(ImGuiCol_WindowBg, {0.075F, 0.105F, 0.15F, 1.0F});
        ImGui::Begin("LumenSight###workspace", nullptr, ImGuiWindowFlags_NoDecoration | ImGuiWindowFlags_NoSavedSettings
            | ImGuiWindowFlags_NoMove | ImGuiWindowFlags_NoBringToFrontOnFocus);
        ImGui::PushStyleColor(ImGuiCol_ChildBg, {0.055F, 0.08F, 0.115F, 1.0F});
        ImGui::BeginChild("Navigation", {215 * scale, 0}, ImGuiChildFlags_AlwaysUseWindowPadding);
        ImGui::PushFont(nullptr, 21.0F);
        ImGui::TextColored({0.47F, 0.83F, 0.84F, 1.0F}, "LumenSight");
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
        const bool local = ImGui::Button(resumeLayout ? "Resume local layout" : "Open local editor", {-1, 38 * scale});
        if (local) wipe(signIn);
        ImGui::EndChild();
        ImGui::PopStyleColor();
        ImGui::SameLine();
        ImGui::BeginChild("Workspace content", {0, 0}, ImGuiChildFlags_AlwaysUseWindowPadding);
        const auto& buttons = list(page, "actions");
        const auto login = std::find_if(buttons.begin(), buttons.end(), [](const JsonValue& a) { return str(a, "key") == "login"; });
        if (!str(page, "homeName").empty()) ImGui::TextDisabled("%s", str(page, "homeName").c_str());
        auto title = str(page, "title");
        if (title.empty()) title = "Workspace";
        if (login != buttons.end()) title = "Sign in";
        ImGui::PushFont(nullptr, 30.0F);
        ImGui::TextUnformatted(title.c_str());
        ImGui::PopFont();
        ImGui::Spacing();
        ImGui::Separator();
        ImGui::Spacing();
        if (busy) ImGui::TextDisabled("Working...");
        if (!error.empty()) {
            paragraph(error);
            if (str(page, "title").empty() && ImGui::Button("Retry connection")) send("start");
        }
        paragraph(str(page, "description"));
        ImGui::Spacing();
        ImGui::BeginDisabled(busy);
        if (login != buttons.end()) {
            const float width = std::min(410 * scale, ImGui::GetContentRegionAvail().x);
            const bool valid = drawFields(*login, signIn, scale, width);
            ImGui::BeginDisabled(!valid);
            ImGui::PushStyleColor(ImGuiCol_Button, {0.08F, 0.38F, 0.41F, 1.0F});
            if (ImGui::Button("Sign in", {width, 38 * scale})) send("login", "", true);
            ImGui::PopStyleColor();
            ImGui::EndDisabled();
            ImGui::Spacing();
        }
        actions(page, scale, login != buttons.end());
        int index = 0;
        for (const auto& row : list(page, "rows")) {
            ImGui::PushID(index++);
            ImGui::Spacing();
            ImGui::Separator();
            ImGui::Spacing();
            ImGui::TextUnformatted(str(row, "title").c_str());
            paragraph(str(row, "detail"));
            actions(row, scale);
            ImGui::PopID();
        }
        ImGui::EndDisabled();
        ImGui::EndChild();
        dialog(scale);
        ImGui::End();
        ImGui::PopStyleColor();
        ImGui::PopFont();
        ImGui::PopStyleVar(4);
        return local;
    }
};

DesktopWorkspace::DesktopWorkspace() : state_(std::make_unique<State>()) {}
DesktopWorkspace::~DesktopWorkspace() = default;
void DesktopWorkspace::checkInstallation() { state_->started = true; state_->send("doctor"); }
bool DesktopWorkspace::checkingInstallation() const { return state_->result.valid(); }
bool DesktopWorkspace::installationHealthy() const { return flag(state_->page, "healthy"); }
bool DesktopWorkspace::draw(float scale, bool resumeLayout, bool connect) {
    return state_->draw(scale, resumeLayout, connect);
}
} // namespace lumen
