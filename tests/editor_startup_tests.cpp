#include "lumen/editor_app.hpp"
#include "../src/detail/filesystem_path.hpp"

#include <exception>
#include <filesystem>
#include <iostream>
#include <stdexcept>

int main(int argc, char** argv) {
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

        // The local-edge integration test needs a fresh, editable demo project.
        if (argc == 2) {
            const std::filesystem::path destination(argv[1]);
            if (std::filesystem::exists(destination)
                || !editor.saveProjectAs(destination)) {
                throw std::runtime_error("Could not create the test project.");
            }
        }
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
