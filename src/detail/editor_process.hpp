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

// Takes ownership, including on allocation, stream, and limit failures.
inline ProcessResult readBoundedProcess(
    SDL_Process* child, std::size_t maximumBytes, std::stop_token stop = {}) {
    RunningProcess process(child);
    SDL_IOStream* output = SDL_GetProcessOutput(process.get());
    if (!output) {
        throw std::runtime_error("Could not read HTTPS client response");
    }
    ProcessResult result;
    std::array<char, 64U * 1024U> buffer{};
    for (;;) {
        if (stop.stop_requested()) throw std::runtime_error("HTTPS request cancelled");
        const std::size_t count = SDL_ReadIO(output, buffer.data(), buffer.size());
        if (count > maximumBytes - result.output.size()) {
            throw std::runtime_error("HTTPS response exceeded the client byte limit");
        }
        result.output.append(buffer.data(), count);
        if (count != 0) continue;
        const SDL_IOStatus status = SDL_GetIOStatus(output);
        if (status == SDL_IO_STATUS_EOF) break;
        if (status != SDL_IO_STATUS_NOT_READY) {
            throw std::runtime_error("Could not read HTTPS client response");
        }
        SDL_Delay(1);
    }
    for (;;) {
        SDL_ClearError();
        if (SDL_WaitProcess(process.get(), false, &result.exitCode)) break;
        // SDL clears the error for a pending process, but sets it when the
        // underlying wait fails. Do not turn a wait failure into endless polling.
        if (*SDL_GetError() != '\0') {
            throw std::runtime_error("Could not finish HTTPS client request");
        }
        if (stop.stop_requested()) throw std::runtime_error("HTTPS request cancelled");
        SDL_Delay(1);
    }
    SDL_DestroyProcess(process.release());
    return result;
}

} // namespace lumen::detail
