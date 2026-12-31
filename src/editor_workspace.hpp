#pragma once

#include <memory>

namespace lumen {

class DesktopWorkspace {
public:
    DesktopWorkspace();
    ~DesktopWorkspace();
    DesktopWorkspace(const DesktopWorkspace&) = delete;
    DesktopWorkspace& operator=(const DesktopWorkspace&) = delete;

    // Returns true when the operator chooses the local layout editor.
    bool draw(float scale, bool resumeLayout, bool connect = true);
    bool drawNotices(float scale);
    bool requestUpdateClose(bool layoutReady);
    [[nodiscard]] bool needsFrequentRefresh() const;
    void focusSearch();
    [[nodiscard]] static bool checkSearch();
    [[nodiscard]] static bool checkFormRecovery();
    void checkInstallation(bool startupOnly);
    [[nodiscard]] bool checkingInstallation() const;
    [[nodiscard]] bool installationHealthy() const;

private:
    struct State;
    std::unique_ptr<State> state_;
};

} // namespace lumen
