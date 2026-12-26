#pragma once

#include "filesystem_path.hpp"

#include <filesystem>
#include <stdexcept>
#include <string>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#else
#include <cerrno>
#include <fcntl.h>
#include <sys/file.h>
#include <unistd.h>
#endif

namespace lumen::detail {

// Recovery is a write operation even when invoked by a reader. Keep it and
// publication under one OS-owned lock, released automatically after a crash.
// Directory identity avoids path aliases and adds no files to a read-only
// project or to its transport archive.
class ProjectFileLock {
public:
    explicit ProjectFileLock(const std::filesystem::path& project) {
#ifdef _WIN32
        const HANDLE directory = CreateFileW(
            project.c_str(), FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr);
        if (directory == INVALID_HANDLE_VALUE) {
            throw std::runtime_error("Could not open world project for locking: "
                + pathToUtf8(project.filename()));
        }
        BY_HANDLE_FILE_INFORMATION identity{};
        const bool identified = GetFileInformationByHandle(directory, &identity) != 0;
        CloseHandle(directory);
        if (!identified || (identity.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
            throw std::runtime_error("Could not identify world project directory");
        }
        const std::wstring name = L"Global\\LumenSightWorld-"
            + std::to_wstring(identity.dwVolumeSerialNumber) + L"-"
            + std::to_wstring(identity.nFileIndexHigh) + L"-"
            + std::to_wstring(identity.nFileIndexLow);
        mutex_ = CreateMutexW(nullptr, FALSE, name.c_str());
        if (!mutex_) throw std::runtime_error("Could not create world project lock");
        const DWORD acquired = WaitForSingleObject(mutex_, INFINITE);
        if (acquired != WAIT_OBJECT_0 && acquired != WAIT_ABANDONED) {
            CloseHandle(mutex_);
            mutex_ = nullptr;
            throw std::runtime_error("Could not acquire world project lock");
        }
#else
        descriptor_ = open(project.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC);
        if (descriptor_ < 0) {
            throw std::runtime_error("Could not open world project for locking: "
                + pathToUtf8(project.filename()));
        }
        while (flock(descriptor_, LOCK_EX) != 0) {
            if (errno == EINTR) continue;
            close(descriptor_);
            descriptor_ = -1;
            throw std::runtime_error("Could not acquire world project lock");
        }
#endif
    }

    ProjectFileLock(const ProjectFileLock&) = delete;
    ProjectFileLock& operator=(const ProjectFileLock&) = delete;

    ~ProjectFileLock() {
#ifdef _WIN32
        ReleaseMutex(mutex_);
        CloseHandle(mutex_);
#else
        close(descriptor_);
#endif
    }

private:
#ifdef _WIN32
    HANDLE mutex_{};
#else
    int descriptor_{-1};
#endif
};

} // namespace lumen::detail
