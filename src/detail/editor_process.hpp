#pragma once
#include <SDL3/SDL.h>
#include <array>
#include <cstddef>
#include <stdexcept>
#include <stop_token>
#include <string>

namespace lumen::detail {
struct ProcessResult {
    int exitCode{-1};
    std::string output;
};

class RunningProcess {
public:
    explicit RunningProcess(SDL_Process* process)
        : process_(process) {}
    RunningProcess(const RunningProcess&) = delete;
    RunningProcess& operator=(const RunningProcess&) = delete;
    ~RunningProcess() {
        if (!process_) return;
        SDL_KillProcess(process_, true);
        int exitCode{};
        SDL_WaitProcess(process_, true, &exitCode);
        SDL_DestroyProcess(process_);
    }

    [[nodiscard]] SDL_Process* get() const {
        return process_;
    }

    [[nodiscard]] SDL_Process* release() {
        SDL_Process* result = process_;
        process_ = nullptr;
        return result;
    }

private:
    SDL_Process* process_{};
};

// The editor is a Windows GUI application. Let SDL use CREATE_NO_WINDOW for
// its long-lived Node service while keeping both pipes under editor control.
// Background mode discards exit codes, so only use it for this pipe protocol.
inline SDL_Process* startWorkspaceService(const char* args[]) {
#if defined(_WIN32)
    const auto properties = SDL_CreateProperties();
    if (!properties) return nullptr;
    const bool ready =
        SDL_SetPointerProperty(properties, SDL_PROP_PROCESS_CREATE_ARGS_POINTER, args)
        && SDL_SetBooleanProperty(properties, SDL_PROP_PROCESS_CREATE_BACKGROUND_BOOLEAN, true)
        && SDL_SetNumberProperty(properties, SDL_PROP_PROCESS_CREATE_STDIN_NUMBER, SDL_PROCESS_STDIO_APP)
        && SDL_SetNumberProperty(properties, SDL_PROP_PROCESS_CREATE_STDOUT_NUMBER, SDL_PROCESS_STDIO_APP);
    SDL_Process* child = ready ? SDL_CreateProcessWithProperties(properties) : nullptr;
    SDL_DestroyProperties(properties);
    return child;
#else
    return SDL_CreateProcess(args, true);
#endif
}

// Takes ownership, including on allocation, stream, and limit failures.
inline ProcessResult readBoundedProcess(
    SDL_Process* child, std::size_t maximumBytes, std::stop_token stop = {}) {
    RunningProcess process(child);
    SDL_IOStream* output = SDL_GetProcessOutput(process.get());
    if (!output) {
        throw std::runtime_error("Could not read the helper's response");
    }
    ProcessResult result;
    std::array<char, 64U * 1024U> buffer{};
    for (;;) {
        if (stop.stop_requested()) throw std::runtime_error("Helper request cancelled");
        const std::size_t count = SDL_ReadIO(output, buffer.data(), buffer.size());
        if (count > maximumBytes - result.output.size()) {
            throw std::runtime_error("Helper response exceeded the client byte limit");
        }
        result.output.append(buffer.data(), count);
        if (count != 0) continue;
        const SDL_IOStatus status = SDL_GetIOStatus(output);
        if (status == SDL_IO_STATUS_EOF) break;
        if (status != SDL_IO_STATUS_NOT_READY) {
            throw std::runtime_error("Could not read the helper's response");
        }
        SDL_Delay(1);
    }
    for (;;) {
        SDL_ClearError();
        if (SDL_WaitProcess(process.get(), false, &result.exitCode)) break;
        // SDL clears the error for a pending process, but sets it when the
        // underlying wait fails. Do not turn a wait failure into endless polling.
        if (*SDL_GetError() != '\0') {
            throw std::runtime_error("Could not finish the helper request");
        }
        if (stop.stop_requested()) throw std::runtime_error("Helper request cancelled");
        SDL_Delay(1);
    }
    SDL_DestroyProcess(process.release());
    return result;
}

} // namespace lumen::detail
