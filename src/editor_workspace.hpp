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
    bool draw(float scale);
    // Runs on the editing canvas too, so consent and updates never depend on opening Settings.
    bool drawNotices(float scale);

private:
    struct State;
    std::unique_ptr<State> state_;
};

} // namespace lumen
