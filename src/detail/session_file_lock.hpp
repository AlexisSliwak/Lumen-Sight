#pragma once

#include <algorithm>
#include <charconv>
#include <chrono>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <limits>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>

#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <cerrno>
#include <csignal>
#include <unistd.h>
#endif

namespace lumen::detail {

// Shared with cli/services/session-store.ts. Publish a nonempty directory,
// never an empty lock followed by an owner record. Unique owner names make
// cleanup safe when several processes observe the same dead owner.
class SessionFileLock {
public:
    SessionFileLock(
        const std::filesystem::path& sessionPath,
        const std::string& nonce,
        std::chrono::milliseconds timeout = std::chrono::seconds(10)) {
        const auto session = std::filesystem::absolute(sessionPath);
        std::filesystem::create_directories(session.parent_path());
        lock_ = session;
        lock_ += ".lock";
        const std::string owner = "owner-" + std::to_string(processId())
            + '-' + nonce;
        if (!ownerProcess(owner)) {
            throw std::invalid_argument("Invalid session lock nonce");
        }
        auto stage = session;
        stage += ".lock-" + owner + ".tmp";
        if (!std::filesystem::create_directory(stage)) {
            throw std::runtime_error("Could not stage the session lock");
        }
        try {
            std::filesystem::permissions(stage, std::filesystem::perms::owner_all);
            std::ofstream marker(stage / owner, std::ios::binary);
            marker.close();
            if (!marker) throw std::runtime_error("Could not write session lock owner");
            const auto deadline = std::chrono::steady_clock::now() + timeout;
            for (;;) {
                std::error_code error;
                std::filesystem::rename(stage, lock_, error);
                if (!error) {
                    owner_ = lock_ / owner;
                    return;
                }
                const auto status = std::filesystem::status(lock_, error);
                if (std::filesystem::exists(status) && !std::filesystem::is_directory(status)) {
                    throw std::runtime_error("Could not acquire the session lock");
                }
                recoverDeadOwner();
                if (std::chrono::steady_clock::now() >= deadline) {
                    throw std::runtime_error("Timed out waiting for the protected session lock");
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(25));
            }
        } catch (...) {
            std::error_code ignored;
            std::filesystem::remove(stage / owner, ignored);
            std::filesystem::remove(stage, ignored);
            throw;
        }
    }

    SessionFileLock(const SessionFileLock&) = delete;
    SessionFileLock& operator=(const SessionFileLock&) = delete;
    ~SessionFileLock() {
        std::error_code ignored;
        if (!owner_.empty() && std::filesystem::remove(owner_, ignored)) {
            std::filesystem::remove(lock_, ignored);
        }
    }

private:
    std::filesystem::path lock_;
    std::filesystem::path owner_;

    static std::uint64_t processId() {
#if defined(_WIN32)
        return GetCurrentProcessId();
#else
        return static_cast<std::uint64_t>(getpid());
#endif
    }

    static std::optional<std::uint64_t> ownerProcess(const std::string& name) {
        if (!name.starts_with("owner-")) return std::nullopt;
        const auto separator = name.find('-', 6);
        if (separator == std::string::npos || name.size() != separator + 37) return std::nullopt;
        const auto nonce = name.substr(separator + 1);
        for (std::size_t index = 0; index < nonce.size(); ++index) {
            const char value = nonce[index];
            if (index == 8 || index == 13 || index == 18 || index == 23) {
                if (value != '-') return std::nullopt;
            } else if (!((value >= '0' && value <= '9') || (value >= 'a' && value <= 'f'))) {
                return std::nullopt;
            }
        }
        std::uint64_t pid{};
        const auto parsed = std::from_chars(name.data() + 6, name.data() + separator, pid);
        if (parsed.ec != std::errc{} || parsed.ptr != name.data() + separator
            || pid == 0 || pid > std::numeric_limits<std::int32_t>::max()) return std::nullopt;
        return pid;
    }

    static bool processIsDead(std::uint64_t pid) {
#if defined(_WIN32)
        HANDLE process = OpenProcess(SYNCHRONIZE, FALSE, static_cast<DWORD>(pid));
        if (!process) return GetLastError() == ERROR_INVALID_PARAMETER;
        const bool exited = WaitForSingleObject(process, 0) == WAIT_OBJECT_0;
        CloseHandle(process);
        return exited;
#else
        return kill(static_cast<pid_t>(pid), 0) != 0 && errno == ESRCH;
#endif
    }

    void recoverDeadOwner() {
        std::error_code error;
        std::filesystem::directory_iterator entry(lock_, error);
        if (error) return;
        const std::filesystem::directory_iterator end;
        if (entry == end) {
            // A process can die after removing its marker. rmdir is atomic
            // and cannot remove a subsequently published nonempty lock.
            std::filesystem::remove(lock_, error);
            return;
        }
        const auto owner = entry->path();
        const bool regular = entry->is_regular_file(error);
        entry.increment(error);
        if (error || !regular || entry != end) return;
        const auto pid = ownerProcess(owner.filename().string());
        if (!pid || !processIsDead(*pid)) return;
        if (std::filesystem::remove(owner, error)) {
            std::filesystem::remove(lock_, error);
        }
    }
};

} // namespace lumen::detail
