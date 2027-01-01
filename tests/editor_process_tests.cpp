#include "../src/detail/editor_process.hpp"
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <iostream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#if defined(_WIN32)
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#endif

void require(bool condition, const char* message) {
    if (!condition) throw std::runtime_error(message);
}

int main(int argc, char** argv) {
    try {
        if (argc == 2 && std::string_view(argv[1]) == "--service-probe") {
#if defined(_WIN32)
            // A console client may have an invisible message-only window.
            if (const auto window = GetConsoleWindow(); window && IsWindowVisible(window)) return 3;
#endif
            if (std::cin.get() != 'q') return 4;
            std::cout << "ready" << std::flush;
            return 0;
        }
        if (argc == 3) {
#if defined(_WIN32)
            _setmode(_fileno(stdout), _O_BINARY);
#endif
            const std::string mode(argv[1]);
            const auto count = static_cast<std::size_t>(std::stoull(argv[2]));
            if (mode == "slow") SDL_Delay(25);
            std::array<unsigned char, 65536> bytes{};
            for (std::size_t index = 0; index < bytes.size(); ++index) {
                bytes[index] = static_cast<unsigned char>(index % 256);
            }
            for (std::size_t written = 0; written < count;) {
                const auto amount = std::min(bytes.size(), count - written);
                if (std::fwrite(bytes.data(), 1, amount, stdout) != amount) return 2;
                written += amount;
            }
            std::fflush(stdout);
            if (mode == "closed") std::fclose(stdout);
            if (mode == "overflow" || mode == "closed") SDL_Delay(10000);
            return mode == "error" ? 7 : 0;
        }
        {
            const char* args[]{argv[0], "--service-probe", nullptr};
            lumen::detail::RunningProcess service(lumen::detail::startWorkspaceService(args));
            require(service.get(), "workspace service must start");
            auto* input = SDL_GetProcessInput(service.get());
            require(input && SDL_WriteIO(input, "q", 1) == 1, "workspace service input failed");
            SDL_CloseIO(input);
            const auto reply = lumen::detail::readBoundedProcess(service.release(), 5);
            require(reply.output == "ready", "workspace service needs working pipes without a console");
        }
        const auto run = [&](const char* mode, std::size_t count, std::size_t maximum,
                             std::stop_token stop = {}) {
            const std::string size = std::to_string(count);
            const char* arguments[]{argv[0], mode, size.c_str(), nullptr};
            SDL_Process* process = SDL_CreateProcess(arguments, true);
            require(process != nullptr, "child creation failed");
            SDL_CloseIO(SDL_GetProcessInput(process));
            return lumen::detail::readBoundedProcess(process, maximum, stop);
        };
        for (const auto size : {std::size_t{0}, std::size_t{1}, std::size_t{65536},
                                std::size_t{8 * 1024 * 1024}, std::size_t{64 * 1024 * 1024}}) {
            const auto result = run("normal", size, size);
            require(result.exitCode == 0 && result.output.size() == size,
                    "exact-cap response or empty output changed");
            for (std::size_t index = 0; index < size; ++index) {
                require(static_cast<unsigned char>(result.output[index]) == index % 256,
                        "binary response changed");
            }
        }
        require(run("slow", 100, 100).output.size() == 100,
                "not-ready stream lost output");
        require(run("error", 17, 20).exitCode == 7,
                "nonzero process status lost");
        const auto start = std::chrono::steady_clock::now();
        bool rejected = false;
        try { static_cast<void>(run("overflow", 65537, 65536)); }
        catch (const std::runtime_error& error) {
            rejected = std::string(error.what()).find("byte limit") != std::string::npos;
        }
        require(rejected, "over-cap output was accepted");
        require(std::chrono::steady_clock::now() - start < std::chrono::seconds(5),
                "overflow did not terminate and reap sleeping child promptly");
        require(run("normal", 13, 13).output.size() == 13,
                "subprocess reader did not recover after rejection");
        for (const char* mode : {"overflow", "closed"}) {
            std::stop_source stop;
            std::jthread cancel([&] {
                SDL_Delay(100);
                stop.request_stop();
            });
            const auto cancelledAt = std::chrono::steady_clock::now();
            bool cancelled = false;
            try { static_cast<void>(run(mode, 0, 100, stop.get_token())); }
            catch (const std::runtime_error& error) {
                cancelled = std::string(error.what()).find("cancelled") != std::string::npos;
            }
            require(cancelled, "pending subprocess did not observe cancellation");
            require(std::chrono::steady_clock::now() - cancelledAt < std::chrono::seconds(3),
                    "cancellation must kill and reap both open and closed stdout children");
        }
        std::cout << "Bounded subprocess tests passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
