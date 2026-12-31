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
#include <cmath>
#include <cstdint>
#include <filesystem>
#include <future>
#include <map>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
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
std::string reviewNumber(const JsonValue& object, const char* key) {
    const auto* field = member(object, key);
    const auto* number = field ? std::get_if<double>(&field->value) : nullptr;
    if (!number || !std::isfinite(*number) || *number < 0 || *number > 9007199254740991.0
        || std::trunc(*number) != *number) return {};
    return std::to_string(static_cast<std::uint64_t>(*number));
}
std::optional<int> occupancyCount(std::string_view text) {
    constexpr std::string_view whitespace = " \t\r\n";
    const auto start = text.find_first_not_of(whitespace);
    if (start == text.npos) return {};
    int count = 0;
    for (const char c : text.substr(start, text.find_last_not_of(whitespace) - start + 1)) {
        if (c < '0' || c > '9') return {};
        count = 10 * count + (c - '0');
        if (count > 10'000) return {};
    }
    return count;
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

const char* plainText(const JsonValue& value) {
    const auto* text = std::get_if<std::string>(&value.value);
    return text ? text->c_str() : "";
}

// Keep indices into the received page, never a second copy of its actions or
// readings. Ordinary pages have one list, live status has one per table.
struct WorkspaceMatches {
    std::vector<std::vector<std::size_t>> indices;
    std::size_t shown{};
    std::size_t total{};
};

std::string groupName(const JsonValue& group) {
    // The service appends a count. Searching for two people should only
    // match a reading, not every row in a group of two.
    const auto title = str(group, "title");
    return title.substr(0, title.find("  ·  "));
}

std::vector<std::string> searchTerms(const char* query) {
    std::istringstream input(query);
    std::vector<std::string> words;
    for (std::string word; input >> word;) words.push_back(std::move(word));
    return words;
}

bool containsTerms(const std::string& text, const std::vector<std::string>& words) {
    return std::all_of(words.begin(), words.end(), [&](const std::string& word) {
        return SDL_strcasestr(text.c_str(), word.c_str()) != nullptr;
    });
}

std::optional<WorkspaceMatches> matchRows(const JsonValue& page, const char* query) {
    if (!*query) return std::nullopt;
    const auto words = searchTerms(query);
    if (words.empty()) return std::nullopt;
    WorkspaceMatches result;
    const auto test = [&](std::size_t index, const std::string& text) {
        ++result.total;
        if (containsTerms(text, words)) {
            result.indices.back().push_back(index);
            ++result.shown;
        }
    };
    const auto& rows = list(page, "rows");
    if (!member(page, "telemetry")) {
        result.indices.emplace_back();
        for (std::size_t i = 0; i < rows.size(); ++i) {
            test(i, str(rows[i], "title") + " " + str(rows[i], "detail") + " " + str(rows[i], "id"));
        }
    } else {
        for (const auto& group : rows) {
            result.indices.emplace_back();
            const auto& columns = list(group, "columns");
            const auto& records = list(group, "readings");
            auto prefix = groupName(group) + " ";
            if (!columns.empty()) prefix += std::string(plainText(columns.front())) + " ";
            for (std::size_t i = 0; i < records.size(); ++i) {
                const auto& record = records[i];
                auto text = prefix + str(record, "name") + " " + str(record, "issue")
                    + " " + str(record, "entityId") + " " + str(record, "zoneId");
                if (const auto* open = member(record, "open")) text += " " + str(*open, "target");
                for (const auto& value : list(record, "values")) {
                    text += ' ';
                    text += plainText(value);
                }
                test(i, text);
            }
        }
    }
    return result;
}

void paragraph(const std::string& text) {
    if (text.empty()) return;
    ImGui::PushTextWrapPos(0);
    ImGui::TextUnformatted(text.c_str());
    ImGui::PopTextWrapPos();
}

struct ZonePicker {
    struct Zone {
        std::string key, label;
        bool initial{}, selected{};
    };
    std::vector<Zone> zones;
    std::array<char, 128> query{};
    bool onlySelected{}, focus{}, managed{}, initialManaged{};
    std::vector<std::size_t> visible, changed;
    std::size_t selected{}, visibleSelected{};
    bool searching{};

    explicit ZonePicker(const JsonValue& action) {
        for (const auto& field : list(action, "fields")) {
            const auto key = str(field, "key");
            const bool checked = str(field, "initial") == "Yes";
            if (key.starts_with("zone/")) zones.push_back({key, str(field, "label"), checked, checked});
            if (key == "managed") managed = initialManaged = checked;
        }
        refresh();
    }

    // Hidden rows remain part of the draft, including previously assigned
    // zones that the controller no longer reports.
    void refresh() {
        const auto terms = searchTerms(query.data());
        searching = !terms.empty();
        visible.clear();
        changed.clear();
        selected = visibleSelected = 0;
        for (std::size_t i = 0; i < zones.size(); ++i) {
            const auto& zone = zones[i];
            if (zone.selected) ++selected;
            if (zone.selected != zone.initial) changed.push_back(i);
            if ((onlySelected && !zone.selected) || !containsTerms(zone.label, terms)) continue;
            visible.push_back(i);
            if (zone.selected) ++visibleSelected;
        }
    }

    void toggleMatches() {
        if (!searching || visible.size() < 2) return;
        const bool select = visibleSelected != visible.size();
        for (const auto index : visible) zones[index].selected = select;
        refresh();
    }

    void reset() {
        managed = initialManaged;
        for (auto& zone : zones) zone.selected = zone.initial;
        query.fill(0);
        onlySelected = false;
        refresh();
    }

    [[nodiscard]] bool valid() const { return !managed || selected > 0; }
};
} // namespace

struct DesktopWorkspace::State {
    Service service;
    std::future<JsonValue> result;
    JsonValue page;
    JsonValue settings;
    bool launched{};
    bool confirmingRestart{};
    bool restartAccepted{};
    bool refreshing{};
    std::optional<std::string> queued;
    Clock::time_point refreshAt{};
    std::string backgroundError;
    bool visible{};
    Clock::time_point nextLiveRefresh{};
    std::string lastSection;
    std::array<char, 128> filter{}, liveFilter{};
    std::optional<WorkspaceMatches> matches;
    bool focusFilter{};
    unsigned filterGeneration{};
    std::string home;
    std::string currentSection;
    std::string error;
    std::optional<JsonValue> form;
    std::optional<ZonePicker> zonePicker;
    std::optional<JsonValue> retry;
    using Inputs = std::map<std::string, std::vector<char>>;
    Inputs values;
    Inputs signIn;
    bool started{};
    bool openForm{};
    bool dismissModal{};
    bool leftWhileBusy{};
    std::optional<Clock::time_point> setupDeadline;

    // Join before destroying any state the service worker can touch.
    std::jthread worker;

    bool canFilter() const {
        return member(page, "telemetry") || list(page, "rows").size() >= 5 || filter[0];
    }

    void refreshFilter() {
        matches = matchRows(page, member(page, "telemetry") ? liveFilter.data() : filter.data());
    }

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

    void send(const std::string& key, const std::string& target = "",
              const JsonValue* inlineLogin = nullptr, bool background = false) {
        if (confirmingRestart || (result.valid() && (background || !refreshing || queued))) return;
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
            leftWhileBusy = false;
            prepareRetry(inlineLogin);
            retry.reset();
            error.clear();
        }
        // One explicit action may follow a background read. Never replay it on failure.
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

    void dropQueued() {
        if (queued) std::fill(queued->begin(), queued->end(), '\0');
        queued.reset();
    }

    void receive(JsonValue response) {
        if (confirmingRestart) {
            confirmingRestart = false;
            restartAccepted = flag(response, "background") && flag(response, "restart");
        }
        if (const auto* preferences = member(response, "settings")) {
            settings = *preferences;
            refreshAt = Clock::now() + (flag(settings, "checking")
                ? std::chrono::seconds(1) : std::chrono::seconds(30));
        }
        if (flag(response, "background")) {
            if (const auto* live = member(response, "live"); str(page, "title") == "Live status"
                && live && live->object() && page.object()
                && (str(*live, "home").empty() || str(*live, "home") == home)) {
                for (const auto& [name, value] : *live->object()) page.object()->insert_or_assign(name, value);
                refreshFilter();
            }
            if (const auto* rows = member(response, "settingsRows"); str(page, "title") == "Settings"
                && rows && rows->array() && page.object()) {
                page.object()->insert_or_assign("rows", *rows);
                refreshFilter();
            }
            if (queued) {
                auto next = std::move(*queued);
                queued.reset();
                dispatch(std::move(next), false);
            }
            return;
        }
        dropQueued();
        if (refreshing) {
            // A confirmed access loss replaces Live status with a foreground page.
            // A form opened while the read was in flight belongs to the old home.
            dismissModal = form.has_value() && !openForm;
            retry.reset();
            error.clear();
            currentSection.clear();
        }
        const auto revision = [](const JsonValue& value) -> std::optional<double> {
            const auto* field = member(value, "revision");
            const auto* number = field ? std::get_if<double>(&field->value) : nullptr;
            return number ? std::optional{*number} : std::nullopt;
        };
        // A terminal approval error retires the displayed code and Finish action.
        const auto& actions = list(page, "actions");
        const bool approvalEnded = !member(response, "retry")
            && std::any_of(actions.begin(), actions.end(), [](const JsonValue& item) {
                return str(item, "key") == "deviceComplete";
            });
        if (flag(response, "failed") && !approvalEnded && !str(page, "title").empty()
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
        const bool changedScope = home != str(response, "home")
            || str(response, "endpoint") != str(page, "endpoint")
            || flag(response, "signedIn") != flag(page, "signedIn")
            || str(response, "role") != str(page, "role");
        if (changedScope || str(page, "title") != str(response, "title")) {
            filter.fill(0);
            focusFilter = false;
            ++filterGeneration;
        }
        if (changedScope || !flag(response, "signedIn")) liveFilter.fill(0);
        page = std::move(response);
        refreshFilter();
        setupDeadline.reset();
        if (const auto* field = member(page, "expiresAtMs"); field || member(page, "invitationFor")) {
            // Translate the server deadline once, then limit private display time monotonically.
            const auto* until = field ? std::get_if<double>(&field->value) : nullptr;
            const std::chrono::duration<double, std::milli> now = std::chrono::system_clock::now().time_since_epoch();
            const auto remaining = std::clamp(until ? *until - now.count() : 0.0, 0.0, 600'000.0);
            setupDeadline = Clock::now() + std::chrono::milliseconds(static_cast<long long>(remaining));
            if (leftWhileBusy) closeSetup();
        }
        home = str(page, "home");
        for (const auto& nav : list(page, "navigation")) {
            if (str(page, "title") == str(nav, "label")) currentSection = str(nav, "key");
        }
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
        if (member(page, "invitationFor")) {
            const auto household = str(page, "invitationFor");
            content.erase("invitationFor");
            retry.reset();
            content["title"].value = std::string("Invitation code closed");
            content["description"].value = std::string(
                "Check household access before sending a new invitation. Closing this page does not withdraw an offer.");
            JsonValue::Object link;
            link["key"].value = std::string(household.empty() ? "identity" : "householdAccess");
            link["label"].value = std::string(household.empty() ? "Account details" : "Manage access");
            if (!household.empty()) link["target"].value = household;
            content["actions"].value = JsonValue::Array{{std::move(link)}};
            return;
        }
        if (content.erase("pairingFor")) {
            content["title"].value = std::string("Pairing code closed");
            content["description"].value = std::string(
                "Check Property edge before requesting a new code. Existing pairings stay active.");
            return;
        }
        content["title"].value = std::string("Replacement setup closed");
        content["description"].value = std::string(
            "Wait for any pending confirmation. To start again, open Account and choose Account details.");
    }

    void leaveWorkspace() {
        visible = false;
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
                confirmingRestart = false;
                if (queued && form) openForm = true;
                dropQueued();
                if (refreshing) {
                    backgroundError = failure.what();
                    nextLiveRefresh = Clock::now() + std::chrono::seconds(10);
                    if (setupDeadline && Clock::now() >= *setupDeadline) closeSetup();
                    return;
                }
                clearForm();
                wipe(signIn);
                error = failure.what();
                setupDeadline.reset();
                page = {};
                filter.fill(0);
                liveFilter.fill(0);
                matches.reset();
                focusFilter = false;
                ++filterGeneration;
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
        zonePicker.reset();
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
        // Freeze the review when the dialog opens. Empty evidence must fail
        // validation in the service instead of opting into a legacy request.
        const auto key = str(a, "key");
        if (key == "assign") zonePicker.emplace(a);
        const bool countReview = key == "clear" || key == "reconcile";
        if (countReview || key == "active") {
            const auto store = [&](const char* name, const std::string& text) {
                values[name].assign(text.c_str(), text.c_str() + text.size() + 1);
            };
            const auto* review = member(a, countReview ? "countReview" : "activationReview");
            store("reviewedRevision", reviewNumber(page, "revision"));
            store("reviewedWorldRevision", review ? reviewNumber(*review, "worldRevision") : "");
            if (countReview) store("reviewedCount", review ? reviewNumber(*review, "count") : "");
            else store("reviewedEdgeId", review ? str(*review, "edgeId") : "");
        }
        openForm = true;
    }

    void collectAssignment() {
        const auto store = [&](const std::string& name, bool checked) {
            auto& buffer = values[name];
            buffer.resize(4);
            SDL_strlcpy(buffer.data(), checked ? "Yes" : "No", buffer.size());
        };
        for (const auto& zone : zonePicker->zones) store(zone.key, zone.selected);
        store("managed", zonePicker->managed);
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
            } else if (key == "count" && str(a, "key") == "reconcile") {
                ImGui::InputText("##value", buffer.data(), buffer.size(), ImGuiInputTextFlags_AutoSelectAll);
                const auto count = occupancyCount(buffer.data());
                const auto step = [&](const char* label, int delta) {
                    ImGui::BeginDisabled(!count || *count + delta < 0 || *count + delta > 10'000);
                    if (ImGui::Button(label) && count)
                        SDL_strlcpy(buffer.data(), std::to_string(*count + delta).c_str(), buffer.size());
                    ImGui::EndDisabled();
                    ImGui::SameLine();
                };
                step("-1", -1);
                step("+1", 1);
                if (ImGui::Button("Reset count")) SDL_strlcpy(buffer.data(), str(f, "initial").c_str(), buffer.size());
                if (!count) {
                    paragraph("Enter a whole number from 0 to 10000.");
                    valid = false;
                }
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

    bool drawAssignments(float scale, float maxHeight) {
        auto& picker = *zonePicker;
        if (!picker.zones.empty()) {
            if (std::exchange(picker.focus, false)) ImGui::SetKeyboardFocusHere();
            ImGui::SetNextItemWidth(-1);
            bool refilter = ImGui::InputTextWithHint("##zone-search", "Find zones by name or ID",
                picker.query.data(), picker.query.size(), ImGuiInputTextFlags_EscapeClearsAll
                    | ImGuiInputTextFlags_AutoSelectAll);
            if (ImGui::Checkbox("Selected only", &picker.onlySelected)) refilter = true;
            if (picker.query[0]) {
                if (ImGui::GetContentRegionAvail().x >= 310 * scale) ImGui::SameLine();
                if (ImGui::Button("Clear search")) {
                    picker.query.fill(0);
                    picker.focus = refilter = true;
                }
            }
            if (refilter) picker.refresh();
            const float right = ImGui::GetCursorScreenPos().x + ImGui::GetContentRegionAvail().x;
            ImGui::AlignTextToFramePadding();
            ImGui::TextDisabled("%zu of %zu selected", picker.selected, picker.zones.size());
            if (picker.visibleSelected < picker.selected) {
                ImGui::SameLine();
                ImGui::TextDisabled("· %zu hidden", picker.selected - picker.visibleSelected);
            }
            if (picker.searching && picker.visible.size() > 1) {
                const std::string label = (picker.visibleSelected == picker.visible.size() ? "Clear " : "Select ")
                    + std::to_string(picker.visible.size()) + " matches";
                const auto& style = ImGui::GetStyle();
                const float width = ImGui::CalcTextSize(label.c_str()).x + 2 * style.FramePadding.x;
                if (ImGui::GetItemRectMax().x + style.ItemSpacing.x + width < right) ImGui::SameLine();
                if (ImGui::Button(label.c_str())) picker.toggleMatches();
            }
            // Leave room for management, review, reset and confirmation on
            // short screens. The list scrolls independently of the form.
            const float row = ImGui::GetFrameHeightWithSpacing();
            const float room = maxHeight - ImGui::GetCursorPosY() - 5 * row;
            const float rows = static_cast<float>(std::clamp<std::size_t>(picker.visible.size(), 2, 5));
            ImGui::BeginChild("Assignment zones", {0, std::clamp(room, 2 * row, rows * row)});
            if (refilter) ImGui::SetScrollY(0);
            if (picker.visible.empty()) ImGui::TextDisabled("No matching zones.");
            bool edited = false;
            for (const auto index : picker.visible) {
                auto& zone = picker.zones[index];
                ImGui::PushID(static_cast<int>(index));
                if (ImGui::Checkbox("##zone", &zone.selected)) edited = true;
                ImGui::SameLine();
                paragraph(zone.label);
                if (ImGui::IsItemHovered()) ImGui::SetMouseCursor(ImGuiMouseCursor_Hand);
                if (ImGui::IsItemClicked()) {
                    zone.selected = !zone.selected;
                    edited = true;
                }
                ImGui::PopID();
            }
            ImGui::EndChild();
            if (edited) picker.refresh();
        }
        ImGui::Checkbox("Enable management", &picker.managed);
        if (!picker.valid()) paragraph(picker.zones.empty()
            ? "Turn off management or publish a zone first."
            : "Select at least one zone or turn off management.");
        const auto changes = picker.changed.size() + (picker.managed != picker.initialManaged ? 1U : 0U);
        if (changes) {
            const auto title = "Review changes (" + std::to_string(changes) + ")###assignment-review";
            if (ImGui::CollapsingHeader(title.c_str())) {
                for (const auto index : picker.changed) {
                    const auto& zone = picker.zones[index];
                    paragraph((zone.selected ? "Add · " : "Remove · ") + zone.label);
                }
                if (picker.managed != picker.initialManaged) {
                    paragraph(picker.managed ? "Enable management" : "Disable management");
                }
            }
            if (ImGui::Button("Reset changes")) picker.reset();
        }
        return picker.valid();
    }

    void dialog(float scale) {
        if (dismissModal) {
            dismissModal = false;
            if (ImGui::BeginPopupModal("###workspace-form")) {
                ImGui::CloseCurrentPopup();
                ImGui::EndPopup();
            }
        }
        if (!form || (result.valid() && (!refreshing || queued))) return;
        const auto title = str(*form, "label");
        const auto popup = title + "###workspace-form";
        const char* id = popup.c_str();
        if (openForm) { ImGui::OpenPopup(id); openForm = false; }
        const auto* viewport = ImGui::GetMainViewport();
        const float maxHeight = viewport->WorkSize.y * 0.90F;
        // Expanded reviews and retry messages can otherwise push the
        // confirmation row below the bottom of a small window.
        if (zonePicker) ImGui::SetNextWindowPos(viewport->GetCenter(), ImGuiCond_Always, {0.5F, 0.5F});
        ImGui::SetNextWindowSize({460 * scale, 0}, zonePicker ? ImGuiCond_Always : ImGuiCond_Appearing);
        ImGui::SetNextWindowSizeConstraints({0, 0}, {viewport->WorkSize.x, maxHeight});
        if (!ImGui::BeginPopupModal(id, nullptr, ImGuiWindowFlags_AlwaysAutoResize)) return;
        paragraph(str(*form, "confirm"));
        paragraph(error);
        const bool valid = zonePicker ? drawAssignments(scale, maxHeight) : drawFields(*form, values, scale, -1);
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
            if (zonePicker) collectAssignment();
            ImGui::CloseCurrentPopup();
            send(key, target);
        }
        ImGui::EndPopup();
    }

    [[nodiscard]] bool watchingLiveStatus() const {
        return visible && !form && str(page, "title") == "Live status";
    }

    [[nodiscard]] bool liveRefreshDue() const {
        return !result.valid() && watchingLiveStatus() && Clock::now() >= nextLiveRefresh;
    }

    [[nodiscard]] bool restartSafe(bool layoutReady) const {
        return layoutReady && visible && str(page, "title") == "Settings"
            && !form && !openForm && !retry && !queued && !setupDeadline;
    }

    bool requestUpdateClose(bool layoutReady) {
        if (restartAccepted) {
            restartAccepted = false;
            return true;
        }
        if (!result.valid() && !confirmingRestart && backgroundError.empty() && flag(settings, "restartReady")) {
            // The operator may have edited a layout or opened a form during the download.
            const bool ready = restartSafe(layoutReady);
            send(ready ? "restartReady" : "restartLater", "", nullptr, true);
            confirmingRestart = ready;
        }
        return false;
    }

    bool notices(float scale) {
        poll();
        if (!launched && !result.valid()) {
            launched = true;
            send("launch", "", nullptr, true);
        }
        if (!result.valid() && backgroundError.empty() &&
            (flag(settings, "checking") || flag(settings, "automatic")) && Clock::now() >= refreshAt) {
            send("notice", "", nullptr, true);
        }
        if (liveRefreshDue()) {
            nextLiveRefresh = Clock::now() + std::chrono::seconds(2);
            send("notice", "", nullptr, true);
        }
        const bool ask = flag(settings, "ask");
        if (visible && !ask && str(page, "title") == "Settings") return false;
        const auto outcome = str(settings, "outcome");
        const auto notice = outcome.empty() ? str(settings, "notice") : outcome;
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
            ask ? "Check for updates automatically?" : "Software update");
        if (!ask) paragraph(notice);
        paragraph(warning);
        ImGui::BeginDisabled(result.valid());
        bool review = false;
        if (ask) {
            paragraph("Check " + str(settings, "source") +
                " at launch and daily while open. You choose when to install. Change this in Settings.");
            ImGui::Spacing();
            if (editor_ui::primaryButton("Allow checks")) send("allow", "", nullptr, true);
            ImGui::SameLine();
            if (ImGui::Button("Only check manually")) send("decline", "", nullptr, true);
        } else {
            if (editor_ui::primaryButton(notice.empty() || !outcome.empty() ? "Open Settings" : "Review update")) {
                started = true;
                send("settings");
                review = true;
            }
            ImGui::SameLine();
            if (ImGui::Button("Dismiss")) send("dismiss", "", nullptr, true);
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

    void drawFilter(float scale, bool live) {
        auto& query = live ? liveFilter : filter;
        const float clearWidth = ImGui::CalcTextSize("Clear").x
            + 2 * ImGui::GetStyle().FramePadding.x + ImGui::GetStyle().ItemSpacing.x;
        const float width = ImGui::GetContentRegionAvail().x;
        const bool inlineClear = width > clearWidth + 160 * scale;
        // Do not reuse an active input's private buffer after a scope change.
        ImGui::PushID(static_cast<int>(filterGeneration));
        if (std::exchange(focusFilter, false)) ImGui::SetKeyboardFocusHere();
        ImGui::SetNextItemWidth(std::min(425 * scale, inlineClear ? width - clearWidth : width));
        if (ImGui::InputTextWithHint(live ? "##live-filter" : "##filter",
                live ? "Find a name, ID, state or issue" : "Filter by name, ID or details",
                query.data(), query.size(), ImGuiInputTextFlags_EscapeClearsAll
                | ImGuiInputTextFlags_AutoSelectAll)) {
            refreshFilter();
        }
        if (query[0]) {
            if (inlineClear) ImGui::SameLine();
            if (ImGui::Button("Clear")) {
                query.fill(0);
                matches.reset();
            }
        }
        if (matches) {
            if (width > 700 * scale) ImGui::SameLine();
            if (matches->shown) ImGui::TextDisabled("%zu of %zu shown", matches->shown, matches->total);
            else ImGui::TextDisabled("No matches in this view.");
        }
        ImGui::PopID();
    }

    void readings(const JsonValue& group, float scale, const std::vector<std::size_t>* visibleRows) {
        const auto& columns = list(group, "columns");
        const auto& records = list(group, "readings");
        if (columns.empty() || (visibleRows && visibleRows->empty())) return;
        // A new snapshot must keep keyboard focus on the same device.
        ImGui::PushID(plainText(columns.front()));
        ImGui::Spacing();
        ImGui::PushFont(nullptr, 20.0F);
        if (visibleRows) ImGui::Text("%s  ·  %zu", groupName(group).c_str(), visibleRows->size());
        else ImGui::TextUnformatted(str(group, "title").c_str());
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
            const auto count = visibleRows ? visibleRows->size() : records.size();
            for (std::size_t i = 0; i < count; ++i) {
                const auto& record = records[visibleRows ? (*visibleRows)[i] : i];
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
        const auto drawGroup = [&](std::size_t index) {
            readings(groups[index], scale, matches ? &matches->indices[index] : nullptr);
        };
        ImGui::PushStyleVar(ImGuiStyleVar_CellPadding, {9 * scale, 5 * scale});
        std::size_t first = 0;
        if (groups.size() >= 2 && ImGui::GetContentRegionAvail().x >= 870 * scale
            && (!matches || (!matches->indices[0].empty() && !matches->indices[1].empty()))
            && list(groups[0], "columns").size() == 3 && list(groups[1], "columns").size() == 3
            && ImGui::BeginTable("Devices and rooms", 2, ImGuiTableFlags_SizingStretchSame
                | ImGuiTableFlags_NoSavedSettings)) {
            for (; first < 2; ++first) {
                ImGui::TableNextColumn();
                drawGroup(first);
            }
            ImGui::EndTable();
        }
        for (; first < groups.size(); ++first) drawGroup(first);
        ImGui::PopStyleVar();
    }

    bool draw(float scale, bool resumeLayout, bool connect) {
        poll();
        if (!started && !result.valid() && connect) { started = true; send("start"); }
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
        const bool local = ImGui::Button(resumeLayout ? "Resume local layout" : "Open local editor", {-1, 38 * scale});
        if (local) {
            leaveWorkspace();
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
        if (title.empty()) title = "Workspace";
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
            if (retry && ImGui::Button(str(*retry, "label").c_str())) choose(*retry);
        }
        if (!backgroundError.empty()) paragraph(backgroundError);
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
            if (editor_ui::primaryButton("Sign in")) send("login", "", &*login);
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
        if (canFilter()) drawFilter(scale, telemetry != nullptr);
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
        const auto count = matches ? matches->indices.front().size() : rows.size();
        for (std::size_t i = 0; i < count; ++i) {
            const auto index = matches ? matches->indices.front()[i] : i;
            const auto& row = rows[index];
            ImGui::PushID(static_cast<int>(index));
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

bool DesktopWorkspace::checkSearch() {
    const auto parse = [](const char* json) { return detail::JsonParser(json).parse(); };
    const auto live = parse(R"({
        "title":"Live status","home":"a","signedIn":true,"role":"owner","telemetry":{},
        "rows":[{"title":"Lights  ·  2","columns":["Fixture","Reported"],"readings":[
            {"name":"Porch","values":["on"],"open":{"target":"door"}},
            {"name":"Kitchen","issue":"Mismatch","entityId":"light.island","values":["off"],
                "open":{"target":"pendant"}}]},
            {"title":"Zones  ·  1","columns":["Zone","Transition"],"readings":[
            {"name":"Kitchen","zoneId":"breakfast","values":["pending off"]}]}]
    })");
    if (matchRows(live, "   ")) return false;
    const auto fixture = matchRows(live, "  LIGHTS   fixture Pendant light.isLand mismatch OFF ");
    if (!fixture || fixture->shown != 1 || fixture->total != 3
        || fixture->indices[0] != std::vector<std::size_t>{1} || !fixture->indices[1].empty()) return false;
    const auto zone = matchRows(live, "pending kitchen BREAKFAST");
    if (!zone || zone->shown != 1 || !zone->indices[0].empty() || zone->indices[1].size() != 1) return false;
    const auto none = matchRows(live, "2");
    if (!none || none->shown) return false;
    DesktopWorkspace workspace;
    auto& state = *workspace.state_;
    state.receive(live);
    state.liveFilter = {'k', 'i', 't'};
    state.refreshFilter();
    workspace.focusSearch();
    if (!state.focusFilter || !state.matches || state.matches->shown != 2) return false;
    state.draw(1.0F, false, false);
    if (state.focusFilter || state.result.valid() || !workspace.needsFrequentRefresh()) return false;
    state.receive(parse(R"({"background":true,"live":{"home":"b","rows":[]}})"));
    if (!state.matches || state.matches->shown != 2) return false;
    state.receive(parse(R"({"background":true,"live":{"home":"a","rows":[]}})"));
    if (!state.matches || state.matches->shown || !state.matches->indices.empty()) return false;
    state.receive(parse(R"({"title":"Lights","home":"a","signedIn":true,"role":"owner","rows":[
        {"title":"Porch","id":"porch"},{"title":"Kitchen","id":"here","detail":"Reported off"}]})"));
    if (state.matches || workspace.needsFrequentRefresh()) return false;
    const auto row = matchRows(state.page, "here OFF");
    if (!row || row->indices.front() != std::vector<std::size_t>{1}) return false;
    state.receive(live);
    if (!state.matches || state.matches->shown != 2) return false;
    state.receive(parse(R"({"title":"Live status","home":"b","signedIn":true,"role":"owner","telemetry":{}})"));
    if (state.matches || state.liveFilter[0]) return false;
    state.liveFilter = {'x'};
    state.receive(parse(R"({"title":"Session ended","signedIn":false})"));
    return !state.matches && !state.liveFilter[0] && !state.result.valid();
}

bool DesktopWorkspace::checkFormRecovery() {
    const auto parse = [](const char* json) { return detail::JsonParser(json).parse(); };
    const auto page = parse(R"({"title":"Cameras","endpoint":"local","signedIn":true,"home":"a","role":"owner","revision":2})");
    const auto failure = parse(R"({"failed":true,"description":"Check point 3","endpoint":"local","signedIn":true,"home":"a","role":"owner","revision":2})");
    const auto action = parse(R"({"key":"calibrate","target":"iris","fields":[{"key":"points","kind":"multiline"},{"key":"token","kind":"secret"}]})");
    State state;
    state.visible = true;
    state.receive(parse(R"({"title":"Settings","restart":true})"));
    if (state.requestUpdateClose(true) || !state.restartSafe(true) || state.restartSafe(false)) return false;
    state.form = action;
    if (state.restartSafe(true)) return false;
    state.form.reset();
    state.confirmingRestart = true;
    state.receive(parse(R"({"background":true,"restart":true})"));
    if (!state.requestUpdateClose(true) || state.requestUpdateClose(true)) return false;
    state.visible = false;
    state.receive(parse(R"({"title":"Approve this computer","description":"CODE","actions":[{"key":"deviceComplete"}],"endpoint":"local"})"));
    state.receive(parse(R"({"failed":true,"description":"Pending","retry":{"key":"deviceComplete"},"endpoint":"local"})"));
    if (str(state.page, "description") != "CODE" || !state.retry || state.error != "Pending") return false;
    state.retry.reset();
    state.error.clear();
    state.receive(parse(R"({"failed":true,"title":"Action needs attention","description":"Request a fresh code","endpoint":"local"})"));
    if (str(state.page, "description") != "Request a fresh code" || !list(state.page, "actions").empty()) return false;
    state.receive(page);
    state.choose(parse(R"({"key":"clear","confirm":"Clear?","countReview":{"worldRevision":3,"count":0}})"));
    const auto reviewed = [&](const char* name, const char* expected) {
        const auto field = state.values.find(name);
        return field != state.values.end() && !field->second.empty()
            && std::string_view(field->second.data()) == expected;
    };
    if (!reviewed("reviewedRevision", "2") || !reviewed("reviewedWorldRevision", "3")
        || !reviewed("reviewedCount", "0")) return false;
    state.choose(parse(R"({"key":"assign","target":"entry","fields":[
        {"key":"zone/a","label":"Upper hall · a","initial":"Yes","kind":"toggle"},
        {"key":"zone/b","label":"Hall · upper-b","initial":"No","kind":"toggle"},
        {"key":"zone/c","label":"No reading · c","initial":"Yes","kind":"toggle"},
        {"key":"managed","initial":"Yes","kind":"choice"}]})"));
    if (!state.zonePicker || !state.values.empty()) return false;
    auto& picker = *state.zonePicker;
    if (picker.selected != 2 || !picker.valid()) return false;
    const auto search = [&](const char* query) {
        SDL_strlcpy(picker.query.data(), query, picker.query.size());
        picker.refresh();
    };
    search("  ");
    picker.toggleMatches();
    if (!picker.changed.empty()) return false;
    search("HALL  upper");
    if (picker.visible.size() != 2 || picker.visibleSelected != 1) return false;
    picker.toggleMatches();
    if (picker.selected != 3 || picker.changed != std::vector<std::size_t>{1}) return false;
    picker.toggleMatches();
    if (picker.selected != 1 || picker.changed != std::vector<std::size_t>{0}) return false;
    picker.onlySelected = true;
    picker.refresh();
    if (!picker.visible.empty() || picker.selected != 1) return false;
    state.collectAssignment();
    if (!reviewed("zone/a", "No") || !reviewed("zone/b", "No")
        || !reviewed("zone/c", "Yes") || !reviewed("managed", "Yes")) return false;
    state.prepareRetry(nullptr);
    state.receive(failure);
    if (!state.zonePicker || !state.openForm || state.zonePicker->selected != 1) return false;
    search("");
    if (picker.visible != std::vector<std::size_t>{2}) return false;
    picker.zones[2].selected = false;
    picker.refresh();
    if (picker.valid()) return false;
    picker.managed = false;
    if (!picker.valid()) return false;
    picker.reset();
    state.collectAssignment();
    if (picker.onlySelected || picker.query[0] || !picker.changed.empty()
        || !reviewed("zone/a", "Yes") || !reviewed("zone/c", "Yes") || !reviewed("managed", "Yes")) return false;
    state.receive(parse(R"({"title":"Lights","home":"b","signedIn":true,"role":"owner"})"));
    if (state.zonePicker || !state.values.empty()) return false;
    state.receive(page);
    state.choose(parse(R"({"key":"reconcile","fields":[{"key":"count","initial":"3"}],"countReview":{"worldRevision":4,"count":3}})"));
    if (!reviewed("reviewedWorldRevision", "4") || !reviewed("reviewedCount", "3")
        || occupancyCount(" 0 ") != 0 || occupancyCount("010000") != 10'000 || occupancyCount(" 12 ") != 12) return false;
    for (const auto* bad : {"", " ", "-1", "1e2", "4.2", "1 2", "+3", "10001", "9999999999999"})
        if (occupancyCount(bad)) return false;
    state.choose(parse(R"({"key":"active","confirm":"Activate?","activationReview":{"worldRevision":4,"edgeId":"writer"}})"));
    if (!reviewed("reviewedRevision", "2") || !reviewed("reviewedWorldRevision", "4")
        || !reviewed("reviewedEdgeId", "writer") || state.values.contains("reviewedCount")) return false;
    state.choose(parse(R"({"key":"clear","confirm":"Clear?","countReview":{"worldRevision":-1,"count":1.2}})"));
    if (!reviewed("reviewedWorldRevision", "") || !reviewed("reviewedCount", "")
        || state.values.contains("reviewedEdgeId")) return false;
    state.clearForm();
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

    state.receive(parse(R"({"title":"Live status","home":"a","signedIn":true,"description":"Opening"})"));
    state.visible = true;
    state.refreshing = true;
    state.receive(parse(R"({"background":true,"settings":{"automatic":false,"ask":false},"live":{"home":"b","description":"Other home"}})"));
    if (str(state.page, "description") != "Opening" || !state.liveRefreshDue()) return false;
    state.receive(parse(R"({"background":true,"live":{"home":"a","description":"Live","telemetry":{"edgeOnline":true}}})"));
    if (str(state.page, "description") != "Live" || state.home != "a") return false;
    state.choose(action);
    state.openForm = false;
    state.values["points"] = {'1', '\0'};
    state.receive(parse(R"({"background":true,"settings":{"checking":true}})"));
    if (!state.form || state.liveRefreshDue() || state.values.at("points").front() != '1'
        || !flag(state.settings, "checking")) return false;
    std::promise<JsonValue> failedRefresh;
    state.result = failedRefresh.get_future();
    state.queued = "unsent form";
    failedRefresh.set_exception(std::make_exception_ptr(std::runtime_error("offline")));
    state.poll();
    if (state.queued || !state.openForm || state.backgroundError != "offline"
        || state.values.at("points").front() != '1') return false;
    state.openForm = false;
    state.queued = "pending user action";
    state.receive(parse(R"({"title":"Account","signedIn":false})"));
    if (state.queued || state.result.valid() || state.form || !state.values.empty()
        || !state.home.empty() || member(state.page, "telemetry") || !state.dismissModal) return false;
    state.dismissModal = false;
    state.receive(parse(R"({"title":"Settings"})"));
    state.receive(parse(R"({"background":true,"settingsRows":[{"label":"Check now"}]})"));
    if (list(state.page, "rows").size() != 1) return false;
    state.refreshing = false;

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
    for (const auto kind : {"controller", "phone"}) {
        auto pairing = setup;
        (*pairing.object())["pairingFor"].value = std::string(kind);
        state.receive(pairing);
        state.poll();
        if (!hidden() || str(state.page, "title") != "Pairing code closed"
            || member(state.page, "pairingFor") || member(state.page, "expiresAtMs")) return false;
    }
    auto invitation = parse(R"({"title":"Invitation","description":"private offer","expiresAtMs":4102444800000,
        "invitationFor":"family","home":"house","actions":[{"key":"inviteOwner"}]})");
    const auto offerClosed = [&](const char* key, const char* label, const char* target) {
        const auto& links = list(state.page, "actions");
        return str(state.page, "title") == "Invitation code closed"
            && str(state.page, "description").find("private offer") == std::string::npos
            && !member(state.page, "invitationFor") && !member(state.page, "expiresAtMs")
            && links.size() == 1 && str(links.front(), "key") == key
            && str(links.front(), "label") == label && str(links.front(), "target") == target;
    };
    state.receive(invitation);
    state.poll();
    if (str(state.page, "description") != "private offer" || !state.setupDeadline) return false;
    state.setupDeadline = Clock::now();
    state.poll();
    if (!offerClosed("householdAccess", "Manage access", "family")) return false;
    state.receive(invitation);
    state.leaveWorkspace();
    if (!offerClosed("householdAccess", "Manage access", "family")) return false;
    (*invitation.object())["expiresAtMs"].value = 1.0;
    state.receive(invitation);
    state.poll();
    if (!offerClosed("householdAccess", "Manage access", "family")) return false;
    (*invitation.object())["invitationFor"].value = std::string{};
    invitation.object()->erase("expiresAtMs");
    state.receive(invitation);
    state.poll();
    if (!offerClosed("identity", "Account details", "")) return false;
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
bool DesktopWorkspace::needsFrequentRefresh() const {
    return state_->result.valid() || state_->watchingLiveStatus();
}
void DesktopWorkspace::focusSearch() {
    if (state_->zonePicker) state_->zonePicker->focus = true;
    else if (!state_->form && state_->canFilter() &&
             !ImGui::IsPopupOpen(nullptr, ImGuiPopupFlags_AnyPopup)) state_->focusFilter = true;
}
void DesktopWorkspace::checkInstallation(bool startupOnly) {
    state_->started = true;
    state_->send(startupOnly ? "checkStartup" : "doctor");
}
bool DesktopWorkspace::checkingInstallation() const { return state_->result.valid(); }
bool DesktopWorkspace::installationHealthy() const { return flag(state_->page, "healthy"); }
bool DesktopWorkspace::drawNotices(float scale) { return state_->notices(scale); }
bool DesktopWorkspace::requestUpdateClose(bool layoutReady) { return state_->requestUpdateClose(layoutReady); }
bool DesktopWorkspace::draw(float scale, bool resumeLayout, bool connect) {
    return state_->draw(scale, resumeLayout, connect);
}
} // namespace lumen
