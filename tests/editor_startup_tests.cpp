#include "lumen/editor_app.hpp"
#include "../src/detail/filesystem_path.hpp"

#include <exception>
#include <filesystem>
#include <iostream>
#include <stdexcept>

int main() {
    try {
        const std::filesystem::path app("Custom path/LumenSight Editor.app/Contents");
        for (const auto& base : {app / "Resources/", app / "MacOS"}) {
            const auto directories = lumen::detail::editorDirectories(base);
            if (directories.native != app / "MacOS" || directories.resources != app / "Resources") {
                throw std::runtime_error("The editor must use its own application bundle.");
            }
        }
        const auto installed = lumen::detail::editorDirectories("LumenSight/native/");
        if (installed.native != "LumenSight/native" || installed.resources != "LumenSight") {
            throw std::runtime_error("Incorrect installed desktop paths.");
        }

        lumen::EditorApplication editor;
        editor.resizeViewport(1280, 720);
        const auto& scene = editor.renderFrame();
        if (scene.triangles.empty() || scene.lines.empty()) {
            throw std::runtime_error("The demo has no visible geometry.");
        }

        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
