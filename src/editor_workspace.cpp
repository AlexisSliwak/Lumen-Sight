#include "detail/filesystem_path.hpp"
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
        std::string node = detail::pathToUtf8(root / bundledNode);
        auto script = root / "app/dist/cli/desktop-service.js";
#ifdef LUMEN_DESKTOP_SOURCE_ROOT
        if (!std::filesystem::is_regular_file(script)) {
            node = LUMEN_DESKTOP_DEV_NODE;
            script = std::filesystem::path(reinterpret_cast<const char8_t*>(LUMEN_DESKTOP_SOURCE_ROOT)) / "dist/cli/desktop-service.js";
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
    std::optional<JsonValue> retry;
    using Inputs = std::map<std::string, std::vector<char>>;
    Inputs values;
    Inputs signIn;
    bool started{};
    bool openForm{};
    bool dismissModal{};
    bool leftWhileBusy{};
    std::optional<Clock::time_point> setupDeadline;

    // Keep editable text only for the action currently awaiting a response.
    // Secret buffers are cleared before the background worker starts.
    void prepareRetry(const JsonValue* inlineLogin) {
        if (inlineLogin) {
            clearForm();
        } else {
            wipe(signIn);
            if (!form || list(*form, "fields").empty()) {
                clearForm();
                return;
            }
        }
        const auto& action = inlineLogin ? *inlineLogin : *form;
        auto& inputs = inlineLogin ? signIn : values;
        for (const auto& field : list(action, "fields")) {
            if (str(field, "kind") != "secret") continue;
            const auto input = inputs.find(str(field, "key"));
            if (input != inputs.end()) std::fill(input->second.begin(), input->second.end(), '\0');
        }
    }

    void send(const std::string& key, const std::string& target = "", const JsonValue* inlineLogin = nullptr) {
        if (result.valid()) return;
        leftWhileBusy = false;
        std::string request = "{\"key\":" + quoteJsonString(key) + ",\"target\":" + quoteJsonString(target)
            + ",\"home\":" + quoteJsonString(home) + ",\"fields\":{";
        bool first = true;
        for (const auto& [name, data] : (inlineLogin ? signIn : values)) {
            if (!first) request += ',';
            request += quoteJsonString(name) + ":" + quoteJsonString(data.data());
            first = false;
        }
        request += "}}\n";
        prepareRetry(inlineLogin);
        retry.reset();
        error.clear();
        std::promise<JsonValue> next;
        result = next.get_future();
        worker = std::jthread([this, request = std::move(request), pending = std::move(next)](std::stop_token stop) mutable {
            try { pending.set_value(service.exchange(request, stop)); }
            catch (...) { pending.set_exception(std::current_exception()); }
        });
    }

    void receive(JsonValue response) {
        const auto revision = [](const JsonValue& value) -> std::optional<double> {
            const auto* field = member(value, "revision");
            const auto* number = field ? std::get_if<double>(&field->value) : nullptr;
            return number ? std::optional{*number} : std::nullopt;
        };
        if (flag(response, "failed") && !str(page, "title").empty()
            && str(response, "home") == home && flag(response, "signedIn") == flag(page, "signedIn")
            && str(response, "endpoint") == str(page, "endpoint")
            && str(response, "role") == str(page, "role") && revision(response) == revision(page)) {
            error = str(response, "description");
            if (const auto* action = member(response, "retry")) retry = *action;
            openForm = form.has_value();
            return;
        }
        clearForm();
        wipe(signIn);
        page = std::move(response);
        setupDeadline.reset();
        if (const auto* field = member(page, "expiresAtMs")) {
            // Translate the server deadline once, then limit private display time monotonically.
            const auto* until = std::get_if<double>(&field->value);
            const std::chrono::duration<double, std::milli> now = std::chrono::system_clock::now().time_since_epoch();
            const auto remaining = std::clamp(until ? *until - now.count() : 0.0, 0.0, 600'000.0);
            setupDeadline = Clock::now() + std::chrono::milliseconds(static_cast<long long>(remaining));
            if (leftWhileBusy) closeSetup();
        }
        home = str(page, "home");
        if (str(page, "title") == "Account") currentSection = "account";
        if (str(page, "title") == "Properties") currentSection = "homes";
        if (!home.empty() && currentSection == "homes") currentSection = "overview";
    }

    void closeSetup() {
        if (!setupDeadline) return;
        setupDeadline.reset();
        dismissModal = form.has_value() && !openForm;
        clearForm();
        auto& content = *page.object();
        content.erase("actions");
        content.erase("expiresAtMs");
        content["title"].value = std::string("Replacement setup closed");
        content["description"].value = std::string(
            "Wait for any pending confirmation. To start again, open Account and choose Account details.");
    }

    void leaveWorkspace() {
        leftWhileBusy = result.valid();
        closeSetup();
        clearForm();
        wipe(signIn);
    }

    void poll() {
        if (result.valid() && result.wait_for(std::chrono::seconds(0)) == std::future_status::ready) {
            try {
                receive(result.get());
            } catch (const std::exception& failure) {
                clearForm();
                wipe(signIn);
                error = failure.what();
                setupDeadline.reset();
                page = {};
                home.clear();
                currentSection.clear();
            }
        }
        if (setupDeadline && Clock::now() >= *setupDeadline) closeSetup();
    }
    static void wipe(Inputs& inputs) {
        for (auto& item : inputs) std::fill(item.second.begin(), item.second.end(), '\0');
        inputs.clear();
    }
    void clearForm() {
        wipe(values);
        form.reset();
        openForm = false;
    }

    void choose(const JsonValue& a) {
        if (list(a, "fields").empty() && str(a, "confirm").empty()) {
            send(str(a, "key"), str(a, "target"));
            return;
        }
        clearForm();
        wipe(signIn);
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
        if (dismissModal) {
            dismissModal = false;
            if (ImGui::BeginPopupModal("###workspace-form")) {
                ImGui::CloseCurrentPopup();
                ImGui::EndPopup();
            }
        }
        if (!form || result.valid()) return;
        const auto title = str(*form, "label");
        const auto popup = title + "###workspace-form";
        const char* id = popup.c_str();
        if (openForm) { ImGui::OpenPopup(id); openForm = false; }
        ImGui::SetNextWindowSize({460 * scale, 0}, ImGuiCond_Appearing);
        ImGui::SetNextWindowSizeConstraints({0, 0}, {ImGui::GetMainViewport()->WorkSize.x, ImGui::GetMainViewport()->WorkSize.y * 0.90F});
        if (!ImGui::BeginPopupModal(id, nullptr, ImGuiWindowFlags_AlwaysAutoResize)) return;
        paragraph(str(*form, "confirm"));
        paragraph(error);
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
        if (local) leaveWorkspace();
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
            if (retry && ImGui::Button(str(*retry, "label").c_str())) choose(*retry);
        }
        paragraph(str(page, "description"));
        ImGui::Spacing();
        ImGui::BeginDisabled(busy);
        if (login != buttons.end()) {
            const float width = std::min(410 * scale, ImGui::GetContentRegionAvail().x);
            const bool valid = drawFields(*login, signIn, scale, width);
            ImGui::BeginDisabled(!valid);
            ImGui::PushStyleColor(ImGuiCol_Button, {0.08F, 0.38F, 0.41F, 1.0F});
            if (ImGui::Button("Sign in", {width, 38 * scale})) send("login", "", &*login);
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

bool DesktopWorkspace::checkFormRecovery() {
    const auto parse = [](const char* json) { return detail::JsonParser(json).parse(); };
    const auto page = parse(R"({"title":"Cameras","endpoint":"local","signedIn":true,"home":"a","role":"owner","revision":2})");
    const auto failure = parse(R"({"failed":true,"description":"Check point 3","endpoint":"local","signedIn":true,"home":"a","role":"owner","revision":2})");
    const auto action = parse(R"({"key":"calibrate","target":"iris","fields":[{"key":"points","kind":"multiline"},{"key":"token","kind":"secret"}]})");
    State state;
    const auto submit = [&] {
        state.receive(page);
        state.choose(action);
        state.openForm = false;
        state.values["points"] = {'1', '\n', '2', '\0'};
        state.values["token"] = {'x', '\0'};
        state.prepareRetry(nullptr);
    };
    submit();
    if (state.values.at("token").front()) return false;
    state.receive(failure);
    if (!state.openForm || !state.form || str(*state.form, "target") != "iris"
        || state.error != "Check point 3" || std::string_view(state.values.at("points").data()) != "1\n2") return false;
    state.clearForm();
    if (state.form || state.openForm || !state.values.empty()) return false;
    submit();
    state.receive(page);
    if (state.form || state.openForm || !state.values.empty()) return false;
    for (const auto* key : {"endpoint", "home", "role", "revision", "signedIn"}) {
        submit();
        auto changed = failure;
        changed.object()->erase(key);
        state.receive(std::move(changed));
        if (state.form || state.openForm || !state.values.empty()) return false;
    }
    state.receive(page);
    state.choose(parse(R"({"key":"on","target":"fixture","confirm":"Change the light?"})"));
    state.prepareRetry(nullptr);
    state.receive(failure);
    if (state.form || state.openForm || state.retry || state.result.valid()) return false;
    auto retryable = failure;
    retryable.object()->emplace("retry", parse(R"({"key":"cameras","label":"Try again"})"));
    state.receive(std::move(retryable));
    if (!state.retry || str(*state.retry, "key") != "cameras" || state.result.valid()) return false;
    const auto login = parse(R"({"key":"login","fields":[{"key":"email"},{"key":"password","kind":"secret"},{"key":"code","kind":"secret"}]})");
    state.receive(parse(R"({"title":"Account","endpoint":"local"})"));
    state.signIn["email"] = {'a', '\0'};
    state.signIn["password"] = {'b', '\0'};
    state.signIn["code"] = {'c', '\0'};
    state.prepareRetry(&login);
    state.receive(parse(R"({"failed":true,"endpoint":"local"})"));
    if (state.signIn.at("email").front() != 'a' || state.signIn.at("password").front()
        || state.signIn.at("code").front() || state.openForm) return false;
    state.receive(page);
    if (!state.signIn.empty()) return false;

    const auto setup = parse(R"({"title":"Authenticator","description":"private setup","expiresAtMs":1,"actions":[{"key":"confirmReplacement"}]})");
    state.receive(setup);
    state.choose(action);
    state.openForm = false;
    state.values["token"] = {'x', '\0'};
    state.poll();
    const auto hidden = [&] {
        return str(state.page, "description").find("private setup") == std::string::npos
            && list(state.page, "actions").empty() && !state.form && state.values.empty();
    };
    if (!hidden() || !state.dismissModal) return false;
    const auto fresh = parse(R"({"title":"Authenticator","description":"private setup","expiresAtMs":4102444800000})");
    state.receive(fresh);
    state.poll();
    if (hidden()) return false;
    state.leaveWorkspace();
    if (!hidden()) return false;
    state.leftWhileBusy = true;
    state.receive(fresh);
    return hidden();
}

DesktopWorkspace::DesktopWorkspace() : state_(std::make_unique<State>()) {}
DesktopWorkspace::~DesktopWorkspace() = default;
void DesktopWorkspace::checkInstallation() { state_->started = true; state_->send("doctor"); }
bool DesktopWorkspace::checkingInstallation() const { return state_->result.valid(); }
bool DesktopWorkspace::installationHealthy() const { return flag(state_->page, "healthy"); }
bool DesktopWorkspace::draw(float scale, bool resumeLayout, bool connect) {
    return state_->draw(scale, resumeLayout, connect);
}
} // namespace lumen
