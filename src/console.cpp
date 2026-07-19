#include "lumen/console.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cctype>
#include <csignal>
#include <cwctype>
#include <cstdlib>
#include <fstream>
#include <functional>
#include <iomanip>
#include <iostream>
#include <memory>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string_view>
#include <thread>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <conio.h>
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#include <aclapi.h>
#include <shellapi.h>
#include <shlobj.h>
#else
#include <cerrno>
#include <fcntl.h>
#include <limits.h>
#include <spawn.h>
#include <sys/select.h>
#include <sys/ioctl.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif
extern char** environ;
#endif

#ifndef LUMEN_SOURCE_DIR
#define LUMEN_SOURCE_DIR "."
#endif

#ifndef LUMEN_CTEST_COMMAND
#define LUMEN_CTEST_COMMAND "ctest"
#endif

#ifndef LUMEN_BUILD_CONFIGURATION
#define LUMEN_BUILD_CONFIGURATION ""
#endif

namespace lumen::console {
namespace {

using Clock = std::chrono::steady_clock;

constexpr std::string_view nodeSetupUrl = "https://nodejs.org/en/download/";
constexpr std::string_view flutterSetupUrl =
    "https://docs.flutter.dev/install/manual";
constexpr std::string_view wingetSetupUrl =
    "https://learn.microsoft.com/en-us/windows/package-manager/winget/";
constexpr std::string_view chocolateySetupUrl =
    "https://chocolatey.org/install";
constexpr std::string_view scoopSetupUrl =
    "https://github.com/ScoopInstaller/Scoop";
constexpr std::string_view homebrewSetupUrl = "https://brew.sh/";
constexpr std::string_view snapSetupUrl =
    "https://snapcraft.io/docs/installing-snapd";

std::atomic_bool cancelRequested{};
std::atomic_uint temporaryCounter{};

void handleInterrupt(int) {
    cancelRequested.store(true);
}

[[nodiscard]] std::string trim(std::string value) {
    const auto nonSpace = [](unsigned char character) {
        return !std::isspace(character);
    };
    value.erase(value.begin(), std::find_if(value.begin(), value.end(), nonSpace));
    value.erase(
        std::find_if(value.rbegin(), value.rend(), nonSpace).base(),
        value.end());
    return value;
}

[[nodiscard]] std::string lower(std::string value) {
    std::transform(
        value.begin(), value.end(), value.begin(),
        [](unsigned char character) {
            return static_cast<char>(std::tolower(character));
        });
    return value;
}

[[nodiscard]] std::string escapeRegex(const std::string& value) {
    static constexpr std::string_view special = R"(\.^$|()[]{}*+?)";
    std::string result;
    for (const char character : value) {
        if (special.find(character) != std::string_view::npos) {
            result.push_back('\\');
        }
        result.push_back(character);
    }
    return result;
}

[[nodiscard]] std::filesystem::path currentExecutablePath() {
#ifdef _WIN32
    std::wstring buffer(32768, L'\0');
    const DWORD length = GetModuleFileNameW(
        nullptr, buffer.data(), static_cast<DWORD>(buffer.size()));
    if (length == 0 || length == buffer.size()) {
        return std::filesystem::current_path();
    }
    buffer.resize(length);
    return std::filesystem::path(buffer);
#elif defined(__APPLE__)
    std::uint32_t size{};
    _NSGetExecutablePath(nullptr, &size);
    std::string buffer(size, '\0');
    if (_NSGetExecutablePath(buffer.data(), &size) != 0) {
        return std::filesystem::current_path();
    }
    return std::filesystem::weakly_canonical(buffer.c_str());
#else
    std::string buffer(PATH_MAX, '\0');
    const ssize_t length =
        readlink("/proc/self/exe", buffer.data(), buffer.size() - 1);
    if (length <= 0) return std::filesystem::current_path();
    buffer.resize(static_cast<std::size_t>(length));
    return std::filesystem::path(buffer);
#endif
}

[[nodiscard]] std::filesystem::path findBuildRoot(
    const std::filesystem::path& executable) {
    std::filesystem::path candidate = executable.parent_path();
    for (int depth = 0; depth < 5 && !candidate.empty(); ++depth) {
        if (std::filesystem::exists(candidate / "CTestTestfile.cmake")
            || std::filesystem::exists(candidate / "lumen-tests.tsv")) {
            return candidate;
        }
        const auto parent = candidate.parent_path();
        if (parent == candidate) break;
        candidate = parent;
    }
    return executable.parent_path();
}

#ifdef _WIN32
[[nodiscard]] std::wstring widen(const std::string& value) {
    if (value.empty()) return {};
    const int length = MultiByteToWideChar(
        CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
        nullptr, 0);
    if (length <= 0) {
        return std::filesystem::path(value).wstring();
    }
    std::wstring result(static_cast<std::size_t>(length), L'\0');
    MultiByteToWideChar(
        CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
        result.data(), length);
    return result;
}

[[nodiscard]] std::string narrow(const std::wstring& value) {
    if (value.empty()) return {};
    const int length = WideCharToMultiByte(
        CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
        nullptr, 0, nullptr, nullptr);
    if (length <= 0) return {};
    std::string result(static_cast<std::size_t>(length), '\0');
    WideCharToMultiByte(
        CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
        result.data(), length, nullptr, nullptr);
    return result;
}

[[nodiscard]] std::optional<std::wstring> windowsEnvironmentValue(
    const wchar_t* name) {
    const DWORD required = GetEnvironmentVariableW(name, nullptr, 0);
    if (required == 0) return std::nullopt;
    std::wstring value(required, L'\0');
    const DWORD written =
        GetEnvironmentVariableW(name, value.data(), required);
    if (written == 0 || written >= required) return std::nullopt;
    value.resize(written);
    return value;
}

[[nodiscard]] std::wstring cleanWindowsPathEntry(std::wstring entry) {
    const auto notSpace = [](wchar_t character) {
        return !std::iswspace(character);
    };
    entry.erase(
        entry.begin(), std::find_if(entry.begin(), entry.end(), notSpace));
    entry.erase(
        std::find_if(entry.rbegin(), entry.rend(), notSpace).base(),
        entry.end());
    if (entry.size() >= 2 && entry.front() == L'"'
        && entry.back() == L'"') {
        entry = entry.substr(1, entry.size() - 2);
    }
    return entry;
}

void appendWindowsPathEntries(
    std::vector<std::wstring>& entries,
    const std::wstring& value) {
    std::wistringstream paths(value);
    std::wstring entry;
    while (std::getline(paths, entry, L';')) {
        entry = cleanWindowsPathEntry(std::move(entry));
        if (entry.empty()) continue;
        std::wstring normalized = entry;
        std::replace(normalized.begin(), normalized.end(), L'/', L'\\');
        while (normalized.size() > 3
               && (normalized.back() == L'\\'
                   || normalized.back() == L'/')) {
            normalized.pop_back();
        }
        const bool present = std::any_of(
            entries.begin(), entries.end(),
            [&normalized](const std::wstring& existing) {
                std::wstring comparison = existing;
                std::replace(
                    comparison.begin(), comparison.end(), L'/', L'\\');
                while (comparison.size() > 3
                       && comparison.back() == L'\\') {
                    comparison.pop_back();
                }
                return CompareStringOrdinal(
                           comparison.c_str(),
                           static_cast<int>(comparison.size()),
                           normalized.c_str(),
                           static_cast<int>(normalized.size()), TRUE)
                    == CSTR_EQUAL;
            });
        if (!present) entries.push_back(std::move(entry));
    }
}

[[nodiscard]] std::wstring joinWindowsPathEntries(
    const std::vector<std::wstring>& values) {
    std::vector<std::wstring> entries;
    for (const auto& value : values) {
        appendWindowsPathEntries(entries, value);
    }
    std::wostringstream joined;
    for (std::size_t index = 0; index < entries.size(); ++index) {
        if (index != 0) joined << L';';
        joined << entries[index];
    }
    return joined.str();
}

[[nodiscard]] std::optional<std::wstring> registryEnvironmentValue(
    HKEY root,
    const wchar_t* subkey,
    const wchar_t* name) {
    DWORD type{};
    DWORD bytes{};
    const DWORD flags =
        RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND;
    LSTATUS status = RegGetValueW(
        root, subkey, name, flags, &type, nullptr, &bytes);
    if (status != ERROR_SUCCESS || bytes < sizeof(wchar_t)) {
        return std::nullopt;
    }
    std::vector<wchar_t> buffer(
        static_cast<std::size_t>(bytes / sizeof(wchar_t)) + 1, L'\0');
    status = RegGetValueW(
        root, subkey, name, flags, &type, buffer.data(), &bytes);
    if (status != ERROR_SUCCESS) return std::nullopt;
    std::wstring value(buffer.data());
    if (type != REG_EXPAND_SZ) return value;

    const DWORD required =
        ExpandEnvironmentStringsW(value.c_str(), nullptr, 0);
    if (required == 0) return value;
    std::wstring expanded(required, L'\0');
    const DWORD written = ExpandEnvironmentStringsW(
        value.c_str(), expanded.data(), required);
    if (written == 0 || written > required) return value;
    expanded.resize(written - 1);
    return expanded;
}

[[nodiscard]] bool refreshProcessEnvironment() {
    constexpr const wchar_t* machineEnvironment =
        L"SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment";
    constexpr const wchar_t* userEnvironment = L"Environment";
    bool refreshed = true;

    const auto refreshVariable = [&](const wchar_t* name) {
        const auto machine = registryEnvironmentValue(
            HKEY_LOCAL_MACHINE, machineEnvironment, name);
        const auto user = registryEnvironmentValue(
            HKEY_CURRENT_USER, userEnvironment, name);
        const auto& value = user ? user : machine;
        if (value && !SetEnvironmentVariableW(name, value->c_str())) {
            refreshed = false;
        }
    };

    // Refresh variables commonly introduced by dependency installers before
    // expanding persisted PATH values which may refer to them.
    for (const wchar_t* name : {
             L"ChocolateyInstall",
             L"ChocolateyToolsLocation",
             L"FLUTTER_ROOT",
             L"PUB_CACHE",
         }) {
        refreshVariable(name);
    }

    std::vector<std::wstring> pathValues;
    if (const auto current = windowsEnvironmentValue(L"PATH")) {
        pathValues.push_back(*current);
    }
    if (const auto machine = registryEnvironmentValue(
            HKEY_LOCAL_MACHINE, machineEnvironment, L"Path")) {
        pathValues.push_back(*machine);
    }
    if (const auto user = registryEnvironmentValue(
            HKEY_CURRENT_USER, userEnvironment, L"Path")) {
        pathValues.push_back(*user);
    }
    const std::wstring merged = joinWindowsPathEntries(pathValues);
    if (!merged.empty()
        && !SetEnvironmentVariableW(L"PATH", merged.c_str())) {
        refreshed = false;
    }
    DWORD_PTR notificationResult{};
    SendMessageTimeoutW(
        HWND_BROADCAST, WM_SETTINGCHANGE, 0,
        reinterpret_cast<LPARAM>(L"Environment"),
        SMTO_ABORTIFHUNG, 250, &notificationResult);
    return refreshed;
}

void activateExecutableDirectory(
    const std::filesystem::path& executable) {
    const std::filesystem::path directory = executable.parent_path();
    if (directory.empty()) return;
    std::vector<std::wstring> values;
    if (const auto current = windowsEnvironmentValue(L"PATH")) {
        values.push_back(*current);
    }
    values.push_back(directory.wstring());
    const std::wstring merged = joinWindowsPathEntries(values);
    if (!merged.empty()) {
        SetEnvironmentVariableW(L"PATH", merged.c_str());
    }
}
#else
[[nodiscard]] bool refreshProcessEnvironment() {
    return true;
}
#endif

[[nodiscard]] std::optional<std::filesystem::path> findExecutable(
    const std::string& name) {
#ifdef _WIN32
    const std::filesystem::path requested(widen(name));
#else
    const std::filesystem::path requested(name);
#endif
    if (requested.has_parent_path() && std::filesystem::exists(requested)) {
        return std::filesystem::absolute(requested);
    }
#ifdef _WIN32
    const std::vector<std::string> extensions = requested.has_extension()
        ? std::vector<std::string>{""}
        : std::vector<std::string>{".exe", ".com", ".cmd", ".bat"};
#else
    constexpr char separator = ':';
    const std::vector<std::string> extensions{""};
#endif
    std::vector<std::filesystem::path> directories;
#ifdef _WIN32
    if (const auto rawPath = windowsEnvironmentValue(L"PATH")) {
        std::vector<std::wstring> entries;
        appendWindowsPathEntries(entries, *rawPath);
        for (const auto& entry : entries) directories.emplace_back(entry);
    }
#else
    const char* rawPath = std::getenv("PATH");
    if (rawPath != nullptr) {
        std::istringstream paths(rawPath);
        std::string directory;
        while (std::getline(paths, directory, separator)) {
            if (!directory.empty()) directories.emplace_back(directory);
        }
    }
#endif
#ifdef _WIN32
    const auto addEnvironmentDirectory =
        [&directories](
            const wchar_t* variable, const std::filesystem::path& suffix) {
            if (const auto value = windowsEnvironmentValue(variable)) {
                directories.push_back(
                    std::filesystem::path(*value) / suffix);
            }
        };
    addEnvironmentDirectory(L"LOCALAPPDATA", "Microsoft/WindowsApps");
    addEnvironmentDirectory(L"USERPROFILE", "scoop/shims");
    addEnvironmentDirectory(L"USERPROFILE", "scoop/apps/flutter/current/bin");
    addEnvironmentDirectory(L"ProgramFiles", "nodejs");
    addEnvironmentDirectory(L"FLUTTER_ROOT", "bin");
    addEnvironmentDirectory(
        L"ChocolateyToolsLocation", "flutter/bin");
    const auto chocolatey = windowsEnvironmentValue(L"ChocolateyInstall");
    const std::filesystem::path chocolateyRoot = chocolatey
        ? std::filesystem::path(*chocolatey)
        : std::filesystem::path("C:/ProgramData/chocolatey");
    directories.push_back(chocolateyRoot / "bin");
    directories.push_back(
        chocolateyRoot / "lib/flutter/tools/flutter/bin");
    directories.emplace_back("C:/tools/flutter/bin");
#else
    directories.emplace_back("/opt/homebrew/bin");
    directories.emplace_back("/usr/local/bin");
    directories.emplace_back("/home/linuxbrew/.linuxbrew/bin");
    directories.emplace_back("/snap/bin");
#endif
    for (const auto& directory : directories) {
        for (const auto& extension : extensions) {
            const auto candidate =
                std::filesystem::path(directory) / (name + extension);
            std::error_code error;
            if (!std::filesystem::is_regular_file(candidate, error)) continue;
#ifndef _WIN32
            if (access(candidate.c_str(), X_OK) != 0) continue;
#endif
            return candidate;
        }
    }
    return std::nullopt;
}

[[nodiscard]] std::string pathArgument(
    const std::filesystem::path& path) {
#ifdef _WIN32
    return narrow(path.wstring());
#else
    return path.string();
#endif
}

[[nodiscard]] std::optional<std::filesystem::path>
refreshAndFindExecutable(const std::string& name) {
    static_cast<void>(refreshProcessEnvironment());
    auto executable = findExecutable(name);
#ifdef _WIN32
    if (executable) activateExecutableDirectory(*executable);
#endif
    return executable;
}

[[nodiscard]] std::filesystem::path temporaryFilePath() {
    const auto count = temporaryCounter.fetch_add(1);
#ifdef _WIN32
    const auto process = static_cast<unsigned long>(GetCurrentProcessId());
#else
    const auto process = static_cast<unsigned long>(getpid());
#endif
    return std::filesystem::temp_directory_path()
        / ("lumen-console-" + std::to_string(process) + "-"
           + std::to_string(count) + ".log");
}

[[nodiscard]] std::string readFileLimited(
    const std::filesystem::path& path,
    std::size_t maximum = 1024U * 1024U) {
    std::ifstream input(path, std::ios::binary);
    if (!input) return {};
    std::string result;
    result.resize(maximum);
    input.read(result.data(), static_cast<std::streamsize>(result.size()));
    result.resize(static_cast<std::size_t>(input.gcount()));
    if (input.peek() != std::char_traits<char>::eof()) {
        result += "\n[output truncated]\n";
    }
    return result;
}

[[nodiscard]] std::string readFileFromOffset(
    const std::filesystem::path& path,
    std::uintmax_t offset,
    std::size_t maximum = 256U * 1024U) {
    std::ifstream input(path, std::ios::binary);
    if (!input) return {};
    std::error_code error;
    const std::uintmax_t size = std::filesystem::file_size(path, error);
    if (error) return {};
    if (offset > size) offset = 0;
    if (size - offset > maximum) offset = size - maximum;
    input.seekg(static_cast<std::streamoff>(offset));
    std::string result(static_cast<std::size_t>(size - offset), '\0');
    input.read(result.data(), static_cast<std::streamsize>(result.size()));
    result.resize(static_cast<std::size_t>(input.gcount()));
    return result;
}

[[nodiscard]] std::string readFileTail(
    const std::filesystem::path& path,
    std::size_t maximum = 8192U) {
    std::ifstream input(path, std::ios::binary);
    if (!input) return {};
    std::error_code error;
    const std::uintmax_t size = std::filesystem::file_size(path, error);
    if (error) return {};
    const std::uintmax_t offset = size > maximum ? size - maximum : 0;
    input.seekg(static_cast<std::streamoff>(offset));
    std::string result(
        static_cast<std::size_t>(size - offset), '\0');
    input.read(result.data(), static_cast<std::streamsize>(result.size()));
    result.resize(static_cast<std::size_t>(input.gcount()));
    return result;
}

struct ProcessResult {
    bool launched{};
    bool cancelled{};
    int exitCode{2};
    std::string output;
    std::string error;
    std::filesystem::path diagnosticLog;
};

struct ProcessProgress {
    long long elapsedMs{};
    std::string outputTail;
    bool cancelling{};
};

using ProcessProgressCallback =
    std::function<void(const ProcessProgress&)>;

[[nodiscard]] bool successfulInstallExitCode(int exitCode) {
    return exitCode == 0 || exitCode == 1641 || exitCode == 3010;
}

#ifdef _WIN32
[[nodiscard]] std::string windowsErrorMessage(DWORD errorCode) {
    wchar_t* raw = nullptr;
    const DWORD length = FormatMessageW(
        FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM
            | FORMAT_MESSAGE_IGNORE_INSERTS,
        nullptr, errorCode, 0,
        reinterpret_cast<wchar_t*>(&raw), 0, nullptr);
    if (length == 0 || raw == nullptr) {
        return "Windows error " + std::to_string(errorCode);
    }
    std::wstring message(raw, length);
    LocalFree(raw);
    while (!message.empty()
           && (message.back() == L'\r' || message.back() == L'\n'
               || message.back() == L' ')) {
        message.pop_back();
    }
    return narrow(message) + " (Windows error "
        + std::to_string(errorCode) + ")";
}

[[nodiscard]] std::wstring quoteWindows(const std::wstring& argument) {
    if (argument.empty()) return L"\"\"";
    if (argument.find_first_of(L" \t\n\v\"") == std::wstring::npos) {
        return argument;
    }
    std::wstring result = L"\"";
    std::size_t slashes{};
    for (const wchar_t character : argument) {
        if (character == L'\\') {
            ++slashes;
        } else if (character == L'"') {
            result.append(slashes * 2 + 1, L'\\');
            result.push_back(L'"');
            slashes = 0;
        } else {
            result.append(slashes, L'\\');
            slashes = 0;
            result.push_back(character);
        }
    }
    result.append(slashes * 2, L'\\');
    result.push_back(L'"');
    return result;
}

[[nodiscard]] bool processIsElevated() {
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) {
        return false;
    }
    TOKEN_ELEVATION elevation{};
    DWORD returned{};
    const BOOL read = GetTokenInformation(
        token, TokenElevation, &elevation, sizeof(elevation), &returned);
    CloseHandle(token);
    return read && elevation.TokenIsElevated != 0;
}

[[nodiscard]] std::optional<std::filesystem::path> knownFolderPath(
    REFKNOWNFOLDERID folder) {
    wchar_t* raw = nullptr;
    const HRESULT status =
        SHGetKnownFolderPath(folder, KF_FLAG_DEFAULT, nullptr, &raw);
    if (FAILED(status) || raw == nullptr) return std::nullopt;
    const std::filesystem::path result(raw);
    CoTaskMemFree(raw);
    return result;
}

[[nodiscard]] bool currentTokenCanWrite(
    const std::filesystem::path& path) {
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    PACL discretionaryAcl = nullptr;
    const DWORD securityStatus = GetNamedSecurityInfoW(
        const_cast<wchar_t*>(path.c_str()), SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION, nullptr, nullptr, &discretionaryAcl,
        nullptr, &descriptor);
    if (securityStatus != ERROR_SUCCESS || descriptor == nullptr) {
        return true;
    }

    HANDLE primaryToken = nullptr;
    HANDLE impersonationToken = nullptr;
    bool writable = true;
    if (OpenProcessToken(
            GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE,
            &primaryToken)
        && DuplicateToken(
            primaryToken, SecurityImpersonation, &impersonationToken)) {
        GENERIC_MAPPING mapping{
            FILE_GENERIC_READ,
            FILE_GENERIC_WRITE,
            FILE_GENERIC_EXECUTE,
            FILE_ALL_ACCESS,
        };
        DWORD desiredAccess = FILE_GENERIC_WRITE;
        MapGenericMask(&desiredAccess, &mapping);
        PRIVILEGE_SET privileges{};
        DWORD privilegesSize = sizeof(privileges);
        DWORD grantedAccess{};
        BOOL accessGranted{};
        const BOOL checked = AccessCheck(
            descriptor, impersonationToken, desiredAccess, &mapping,
            &privileges, &privilegesSize, &grantedAccess, &accessGranted);
        writable = !checked || accessGranted != FALSE;
    }
    if (impersonationToken != nullptr) CloseHandle(impersonationToken);
    if (primaryToken != nullptr) CloseHandle(primaryToken);
    LocalFree(descriptor);
    return writable;
}

[[nodiscard]] std::optional<std::filesystem::path>
trustedChocolateyExecutable() {
    constexpr const wchar_t* machineEnvironment =
        L"SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment";
    auto root = registryEnvironmentValue(
        HKEY_LOCAL_MACHINE, machineEnvironment, L"ChocolateyInstall");
    std::filesystem::path installRoot;
    if (root) {
        installRoot = *root;
    } else if (const auto programData =
                   knownFolderPath(FOLDERID_ProgramData)) {
        installRoot = *programData / "chocolatey";
    } else {
        return std::nullopt;
    }

    const std::filesystem::path executable =
        installRoot / "bin/choco.exe";
    std::error_code error;
    if (!std::filesystem::is_regular_file(executable, error)) {
        return std::nullopt;
    }
    if (!processIsElevated()
        && (currentTokenCanWrite(executable)
            || currentTokenCanWrite(executable.parent_path()))) {
        return std::nullopt;
    }
    return executable;
}

[[nodiscard]] std::optional<std::filesystem::path>
standardWingetExecutable() {
    const auto localAppData = knownFolderPath(FOLDERID_LocalAppData);
    if (!localAppData) return std::nullopt;
    const std::filesystem::path executable =
        *localAppData / "Microsoft/WindowsApps/winget.exe";
    std::error_code error;
    if (!std::filesystem::is_regular_file(executable, error)) {
        return std::nullopt;
    }
    return executable;
}

[[nodiscard]] std::optional<std::filesystem::path>
systemCommandInterpreter() {
    std::wstring buffer(32768, L'\0');
    const UINT length = GetSystemDirectoryW(
        buffer.data(), static_cast<UINT>(buffer.size()));
    if (length == 0 || length >= buffer.size()) return std::nullopt;
    buffer.resize(length);
    const std::filesystem::path executable =
        std::filesystem::path(buffer) / "cmd.exe";
    std::error_code error;
    if (!std::filesystem::is_regular_file(executable, error)) {
        return std::nullopt;
    }
    return executable;
}

[[nodiscard]] std::optional<std::filesystem::path>
resolveInstallerExecutable(
    const std::string& name,
    bool needsElevation) {
    const std::string executableName = lower(
        std::filesystem::path(widen(name)).stem().string());
    if (executableName == "choco") {
        return trustedChocolateyExecutable();
    }
    if (executableName == "winget") {
        return standardWingetExecutable();
    }
    if (needsElevation) return std::nullopt;
    return findExecutable(name);
}
#else
[[nodiscard]] bool processIsElevated() {
    return geteuid() == 0;
}
#endif

class ProcessRunner {
public:
    [[nodiscard]] ProcessResult run(
        std::vector<std::string> arguments,
        const std::filesystem::path& workingDirectory,
        bool capture = true,
        bool requestElevation = false,
        ProcessProgressCallback progress = {}) const {
        ProcessResult result;
        if (arguments.empty()) {
            result.error = "No program was supplied.";
            return result;
        }
        const auto outputPath = temporaryFilePath();
        const auto progressStarted = Clock::now();
        auto lastProgress = progressStarted - std::chrono::seconds(1);
        const auto publishProgress = [&](bool force) {
            if (!progress) return;
            const auto now = Clock::now();
            if (!force
                && now - lastProgress < std::chrono::milliseconds(120)) {
                return;
            }
            lastProgress = now;
            progress({
                std::chrono::duration_cast<std::chrono::milliseconds>(
                    now - progressStarted).count(),
                capture ? readFileTail(outputPath) : std::string{},
                cancelRequested.load(),
            });
        };
#ifdef _WIN32
        const auto executable = requestElevation
            ? resolveInstallerExecutable(arguments.front(), true)
            : findExecutable(arguments.front());
        if (!executable) {
            result.error = requestElevation
                ? "Lumen refused to elevate an executable that was not "
                  "verified as a protected machine-level package manager."
                : "Could not find " + arguments.front() + ".";
            return result;
        }
        const std::string extension = lower(executable->extension().string());
        const bool batch = extension == ".cmd" || extension == ".bat";

        std::wstring applicationName;
        std::wstring commandLine;
        std::wstring shellParameters;
        if (batch) {
            const auto commandInterpreter = systemCommandInterpreter();
            if (!commandInterpreter) {
                result.error = "The Windows command interpreter is unavailable.";
                return result;
            }
            applicationName = commandInterpreter->wstring();
            commandLine = quoteWindows(applicationName) + L" /d /s /c \"";
            shellParameters = L"/d /s /c \"";
            for (std::size_t index = 0; index < arguments.size(); ++index) {
                if (index != 0) {
                    commandLine.push_back(L' ');
                    shellParameters.push_back(L' ');
                }
                const std::wstring quoted = quoteWindows(
                    index == 0
                        ? executable->wstring()
                        : widen(arguments[index]));
                commandLine += quoted;
                shellParameters += quoted;
            }
            commandLine.push_back(L'"');
            shellParameters.push_back(L'"');
        } else {
            applicationName = executable->wstring();
            for (std::size_t index = 0; index < arguments.size(); ++index) {
                if (!commandLine.empty()) commandLine.push_back(L' ');
                commandLine += quoteWindows(
                    index == 0
                        ? applicationName
                        : widen(arguments[index]));
                if (index != 0) {
                    if (!shellParameters.empty()) shellParameters.push_back(L' ');
                    shellParameters +=
                        quoteWindows(widen(arguments[index]));
                }
            }
        }

        const std::wstring working = workingDirectory.wstring();
        if (requestElevation && !processIsElevated()) {
            if (capture) {
                result.error =
                    "Elevated programs cannot use captured console output.";
                return result;
            }
            SHELLEXECUTEINFOW launch{};
            launch.cbSize = sizeof(launch);
            launch.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
            launch.lpVerb = L"runas";
            launch.lpFile = applicationName.c_str();
            launch.lpParameters = shellParameters.empty()
                ? nullptr : shellParameters.c_str();
            launch.lpDirectory =
                working.empty() ? nullptr : working.c_str();
            launch.nShow = SW_SHOWNORMAL;
            if (!ShellExecuteExW(&launch)) {
                const DWORD failure = GetLastError();
                if (failure == ERROR_CANCELLED) {
                    result.cancelled = true;
                    result.error =
                        "Administrator permission was declined in the "
                        "Windows security prompt.";
                } else {
                    result.error =
                        "Windows could not start the installer with "
                        "administrator permission: "
                            + windowsErrorMessage(failure) + ".";
                }
                return result;
            }
            if (launch.hProcess == nullptr) {
                result.error =
                    "Windows started the elevated action but did not provide "
                    "a process to monitor.";
                return result;
            }
            result.launched = true;
            publishProgress(true);
            bool cancellationAttempted{};
            while (WaitForSingleObject(
                       launch.hProcess, 50) == WAIT_TIMEOUT) {
                publishProgress(false);
                if (cancelRequested.load() && !cancellationAttempted) {
                    cancellationAttempted = true;
                    if (TerminateProcess(launch.hProcess, 130)) {
                        result.cancelled = true;
                        break;
                    } else {
                        result.error =
                            "Windows could not stop the elevated installer. "
                            "Close its window to finish cancelling.";
                        std::cout << "\n" << result.error << "\n" << std::flush;
                    }
                }
            }
            WaitForSingleObject(launch.hProcess, INFINITE);
            DWORD exitCode{};
            GetExitCodeProcess(launch.hProcess, &exitCode);
            result.exitCode = static_cast<int>(exitCode);
            CloseHandle(launch.hProcess);
            publishProgress(true);
            return result;
        }

        HANDLE output = INVALID_HANDLE_VALUE;
        if (capture) {
            SECURITY_ATTRIBUTES security{
                sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
            output = CreateFileW(
                outputPath.c_str(), GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE, &security,
                CREATE_ALWAYS, FILE_ATTRIBUTE_TEMPORARY, nullptr);
            if (output == INVALID_HANDLE_VALUE) {
                result.error = "Could not create a temporary test log.";
                return result;
            }
        }

        STARTUPINFOW startup{};
        startup.cb = sizeof(startup);
        if (capture) {
            startup.dwFlags |= STARTF_USESTDHANDLES;
            startup.hStdOutput = output;
            startup.hStdError = output;
            startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        }
        PROCESS_INFORMATION process{};
        std::wstring mutableCommand = commandLine;
        const BOOL created = CreateProcessW(
            applicationName.c_str(), mutableCommand.data(), nullptr, nullptr,
            capture ? TRUE : FALSE, CREATE_NEW_PROCESS_GROUP,
            nullptr, working.empty() ? nullptr : working.c_str(),
            &startup, &process);
        if (capture) CloseHandle(output);
        if (!created) {
            result.error = "The program could not be started (Windows error "
                + std::to_string(GetLastError()) + ").";
        } else {
            result.launched = true;
            publishProgress(true);
            while (WaitForSingleObject(process.hProcess, 50) == WAIT_TIMEOUT) {
                publishProgress(false);
                if (cancelRequested.load()) {
                    TerminateProcess(process.hProcess, 130);
                    result.cancelled = true;
                    break;
                }
            }
            WaitForSingleObject(process.hProcess, INFINITE);
            DWORD exitCode{};
            GetExitCodeProcess(process.hProcess, &exitCode);
            result.exitCode = static_cast<int>(exitCode);
            CloseHandle(process.hThread);
            CloseHandle(process.hProcess);
        }
#else
        static_cast<void>(requestElevation);
        const auto executable = findExecutable(arguments.front());
        if (!executable) {
            result.error = "Could not find " + arguments.front() + ".";
            return result;
        }
        arguments.front() = executable->string();
        const int output = capture
            ? open(outputPath.c_str(), O_CREAT | O_TRUNC | O_WRONLY, 0600)
            : -1;
        if (capture && output < 0) {
            result.error = "Could not create a temporary test log.";
            return result;
        }
        const pid_t child = fork();
        if (child == 0) {
            setpgid(0, 0);
            if (!workingDirectory.empty()
                && chdir(workingDirectory.c_str()) != 0) {
                _exit(126);
            }
            if (capture) {
                dup2(output, STDOUT_FILENO);
                dup2(output, STDERR_FILENO);
                close(output);
            }
            std::vector<char*> rawArguments;
            rawArguments.reserve(arguments.size() + 1);
            for (auto& argument : arguments) {
                rawArguments.push_back(argument.data());
            }
            rawArguments.push_back(nullptr);
            execv(executable->c_str(), rawArguments.data());
            _exit(127);
        }
        if (capture) close(output);
        if (child < 0) {
            result.error = "The program could not be started.";
        } else {
            result.launched = true;
            publishProgress(true);
            int status{};
            while (true) {
                const pid_t waited = waitpid(child, &status, WNOHANG);
                if (waited == child) break;
                if (waited < 0 && errno != EINTR) break;
                if (cancelRequested.load()) {
                    kill(-child, SIGTERM);
                    std::this_thread::sleep_for(std::chrono::milliseconds(100));
                    kill(-child, SIGKILL);
                    result.cancelled = true;
                    waitpid(child, &status, 0);
                    break;
                }
                publishProgress(false);
                std::this_thread::sleep_for(std::chrono::milliseconds(50));
            }
            if (WIFEXITED(status)) result.exitCode = WEXITSTATUS(status);
            else if (WIFSIGNALED(status)) result.exitCode = 128 + WTERMSIG(status);
        }
#endif
        publishProgress(true);
        if (capture) {
            result.output = readFileLimited(outputPath);
            std::error_code ignored;
            std::filesystem::remove(outputPath, ignored);
        }
        return result;
    }
};

class BackgroundProcess {
public:
    BackgroundProcess() = default;
    ~BackgroundProcess() { stop(); }

    BackgroundProcess(const BackgroundProcess&) = delete;
    BackgroundProcess& operator=(const BackgroundProcess&) = delete;

    [[nodiscard]] bool start(
        std::vector<std::string> arguments,
        const std::filesystem::path& workingDirectory) {
        stop();
        error_.clear();
        exitCode_.reset();
        outputPath_ = temporaryFilePath();
        if (arguments.empty()) {
            error_ = "No program was supplied.";
            return false;
        }
        const auto executable = findExecutable(arguments.front());
        if (!executable) {
            error_ = "Could not find " + arguments.front() + ".";
            return false;
        }
#ifdef _WIN32
        std::wstring commandLine = quoteWindows(executable->wstring());
        for (std::size_t index = 1; index < arguments.size(); ++index) {
            commandLine.push_back(L' ');
            commandLine += quoteWindows(widen(arguments[index]));
        }
        SECURITY_ATTRIBUTES security{
            sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
        HANDLE output = CreateFileW(
            outputPath_.c_str(), GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE, &security,
            CREATE_ALWAYS, FILE_ATTRIBUTE_TEMPORARY, nullptr);
        if (output == INVALID_HANDLE_VALUE) {
            error_ = "Could not create the background process log.";
            return false;
        }
        STARTUPINFOW startup{};
        startup.cb = sizeof(startup);
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdOutput = output;
        startup.hStdError = output;
        startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        PROCESS_INFORMATION process{};
        std::wstring mutableCommand = commandLine;
        const std::wstring working = workingDirectory.wstring();
        const BOOL created = CreateProcessW(
            executable->c_str(), mutableCommand.data(), nullptr, nullptr,
            TRUE, CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW, nullptr,
            working.empty() ? nullptr : working.c_str(),
            &startup, &process);
        CloseHandle(output);
        if (!created) {
            error_ = "The background process could not start: "
                + windowsErrorMessage(GetLastError()) + ".";
            return false;
        }
        processHandle_ = process.hProcess;
        processId_ = process.dwProcessId;
        CloseHandle(process.hThread);
#else
        const int output = open(
            outputPath_.c_str(), O_CREAT | O_TRUNC | O_WRONLY, 0600);
        if (output < 0) {
            error_ = "Could not create the background process log.";
            return false;
        }
        const pid_t child = fork();
        if (child == 0) {
            setpgid(0, 0);
            if (!workingDirectory.empty()
                && chdir(workingDirectory.c_str()) != 0) {
                _exit(126);
            }
            dup2(output, STDOUT_FILENO);
            dup2(output, STDERR_FILENO);
            close(output);
            arguments.front() = executable->string();
            std::vector<char*> rawArguments;
            rawArguments.reserve(arguments.size() + 1);
            for (auto& argument : arguments) {
                rawArguments.push_back(argument.data());
            }
            rawArguments.push_back(nullptr);
            execv(executable->c_str(), rawArguments.data());
            _exit(127);
        }
        close(output);
        if (child < 0) {
            error_ = "The background process could not start.";
            return false;
        }
        processId_ = child;
#endif
        return true;
    }

    [[nodiscard]] bool running() {
#ifdef _WIN32
        if (processHandle_ == nullptr) return false;
        if (WaitForSingleObject(processHandle_, 0) == WAIT_TIMEOUT) {
            return true;
        }
        DWORD code{};
        GetExitCodeProcess(processHandle_, &code);
        exitCode_ = static_cast<int>(code);
        CloseHandle(processHandle_);
        processHandle_ = nullptr;
        processId_ = 0;
#else
        if (processId_ <= 0) return false;
        int status{};
        const pid_t waited = waitpid(processId_, &status, WNOHANG);
        if (waited == 0) return true;
        if (waited == processId_) {
            if (WIFEXITED(status)) exitCode_ = WEXITSTATUS(status);
            else if (WIFSIGNALED(status)) {
                exitCode_ = 128 + WTERMSIG(status);
            }
        }
        processId_ = -1;
#endif
        return false;
    }

    [[nodiscard]] std::string outputTail() const {
        return readFileTail(outputPath_);
    }

    [[nodiscard]] const std::string& error() const { return error_; }
    [[nodiscard]] std::optional<int> exitCode() const { return exitCode_; }

    void stop() {
        if (!running()) {
            cleanupLog();
            return;
        }
#ifdef _WIN32
        SetConsoleCtrlHandler(nullptr, TRUE);
        const bool signalled =
            GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, processId_) != FALSE;
        if (!signalled
            || WaitForSingleObject(processHandle_, 1000) == WAIT_TIMEOUT) {
            TerminateProcess(processHandle_, 130);
        }
        WaitForSingleObject(processHandle_, INFINITE);
        DWORD code{};
        GetExitCodeProcess(processHandle_, &code);
        exitCode_ = static_cast<int>(code);
        CloseHandle(processHandle_);
        processHandle_ = nullptr;
        processId_ = 0;
        SetConsoleCtrlHandler(nullptr, FALSE);
#else
        kill(-processId_, SIGTERM);
        for (int attempt = 0; attempt < 40; ++attempt) {
            int status{};
            const pid_t waited = waitpid(processId_, &status, WNOHANG);
            if (waited == processId_) {
                if (WIFEXITED(status)) exitCode_ = WEXITSTATUS(status);
                else if (WIFSIGNALED(status)) {
                    exitCode_ = 128 + WTERMSIG(status);
                }
                processId_ = -1;
                cleanupLog();
                return;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(25));
        }
        kill(-processId_, SIGKILL);
        int status{};
        waitpid(processId_, &status, 0);
        exitCode_ = 130;
        processId_ = -1;
#endif
        cleanupLog();
    }

private:
    void cleanupLog() {
        if (outputPath_.empty()) return;
        std::error_code ignored;
        std::filesystem::remove(outputPath_, ignored);
        outputPath_.clear();
    }

    std::filesystem::path outputPath_;
    std::string error_;
    std::optional<int> exitCode_;
#ifdef _WIN32
    HANDLE processHandle_{nullptr};
    DWORD processId_{};
#else
    pid_t processId_{-1};
#endif
};

enum class KeyKind {
    Up,
    Down,
    Enter,
    Escape,
    Space,
    Character,
    EndOfInput,
};

struct Key {
    KeyKind kind{KeyKind::EndOfInput};
    char character{};
};

enum class GuideKeyAction {
    None,
    OpenBrowser,
    Stop,
};

class Terminal {
public:
    Terminal() {
#ifdef _WIN32
        interactive_ =
            _isatty(_fileno(stdin)) != 0 && _isatty(_fileno(stdout)) != 0;
        if (interactive_) {
            outputHandle_ = GetStdHandle(STD_OUTPUT_HANDLE);
            DWORD mode{};
            if (GetConsoleMode(outputHandle_, &mode)) {
                originalOutputMode_ = mode;
                vtEnabled_ = SetConsoleMode(
                    outputHandle_, mode | ENABLE_VIRTUAL_TERMINAL_PROCESSING);
            }
        }
#else
        interactive_ = isatty(STDIN_FILENO) && isatty(STDOUT_FILENO);
        if (interactive_ && tcgetattr(STDIN_FILENO, &originalInput_) == 0) {
            hasOriginalInput_ = true;
        }
#endif
        fancy_ = interactive_ && std::getenv("TERM") != nullptr
            && std::string(std::getenv("TERM")) != "dumb";
#ifdef _WIN32
        fancy_ = interactive_ && vtEnabled_;
#endif
        if (std::getenv("LUMEN_PLAIN") != nullptr) fancy_ = false;
        const char* colorPreference = std::getenv("CLICOLOR");
        styled_ = fancy_
            && std::getenv("NO_COLOR") == nullptr
            && !(colorPreference != nullptr
                 && std::string(colorPreference) == "0");
        if (fancy_) resume();
    }

    ~Terminal() {
        suspend();
#ifdef _WIN32
        if (outputHandle_ != INVALID_HANDLE_VALUE && originalOutputMode_) {
            SetConsoleMode(outputHandle_, *originalOutputMode_);
        }
#endif
    }

    Terminal(const Terminal&) = delete;
    Terminal& operator=(const Terminal&) = delete;

    [[nodiscard]] bool fancy() const { return fancy_; }
    [[nodiscard]] bool styled() const { return styled_; }
    [[nodiscard]] std::size_t rows() const {
        if (!interactive_) return 24;
#ifdef _WIN32
        CONSOLE_SCREEN_BUFFER_INFO info{};
        if (outputHandle_ != INVALID_HANDLE_VALUE
            && GetConsoleScreenBufferInfo(outputHandle_, &info)) {
            return static_cast<std::size_t>(
                info.srWindow.Bottom - info.srWindow.Top + 1);
        }
#else
        winsize size{};
        if (ioctl(STDOUT_FILENO, TIOCGWINSZ, &size) == 0
            && size.ws_row > 0) {
            return size.ws_row;
        }
#endif
        return 24;
    }
    [[nodiscard]] std::string continuePrompt() const {
        return fancy_ && active_
            ? "Press any key to return."
            : "Press Enter to return.";
    }
    [[nodiscard]] GuideKeyAction guideAction() const {
        if (!interactive_) return GuideKeyAction::None;
#ifdef _WIN32
        if (_kbhit() == 0) return GuideKeyAction::None;
        if (!fancy_) {
            int value = _getch();
            if (value == 0 || value == 224) {
                static_cast<void>(_getch());
                return GuideKeyAction::None;
            }
            if (value == 27
                || std::tolower(static_cast<unsigned char>(value)) == 'q') {
                return GuideKeyAction::Stop;
            }
            if (std::tolower(static_cast<unsigned char>(value)) == 'o') {
                return GuideKeyAction::OpenBrowser;
            }
            return GuideKeyAction::None;
        }
#else
        if (!fancy_) return GuideKeyAction::None;
        fd_set descriptors;
        FD_ZERO(&descriptors);
        FD_SET(STDIN_FILENO, &descriptors);
        timeval timeout{0, 0};
        if (select(
                STDIN_FILENO + 1, &descriptors, nullptr, nullptr,
                &timeout) <= 0) {
            return GuideKeyAction::None;
        }
#endif
        const Key key = readKey();
        if (key.kind == KeyKind::Escape
            || (key.kind == KeyKind::Character
                && std::tolower(static_cast<unsigned char>(key.character))
                    == 'q')) {
            return GuideKeyAction::Stop;
        }
        if (key.kind == KeyKind::Character
            && std::tolower(static_cast<unsigned char>(key.character))
                == 'o') {
            return GuideKeyAction::OpenBrowser;
        }
        return GuideKeyAction::None;
    }

    void clear() {
        if (fancy_) {
            present({});
        } else {
            std::cout << '\n';
        }
    }

    void present(const std::string& frame) {
        if (!fancy_) {
            std::cout << frame << std::flush;
            return;
        }
        if (lastFrame_ && *lastFrame_ == frame) return;
        std::cout << renderTerminalUpdate(frame) << std::flush;
        lastFrame_ = frame;
    }

    void suspend() {
        if (!active_) return;
#ifndef _WIN32
        if (hasOriginalInput_) {
            tcsetattr(STDIN_FILENO, TCSANOW, &originalInput_);
        }
#endif
        if (fancy_) std::cout << "\x1b[?25h\x1b[?1049l" << std::flush;
        lastFrame_.reset();
        active_ = false;
    }

    void resume() {
        if (!fancy_ || active_) return;
#ifndef _WIN32
        if (hasOriginalInput_) {
            termios raw = originalInput_;
            raw.c_lflag &= static_cast<tcflag_t>(~(ICANON | ECHO));
            raw.c_cc[VMIN] = 1;
            raw.c_cc[VTIME] = 0;
            tcsetattr(STDIN_FILENO, TCSANOW, &raw);
        }
#endif
        std::cout << "\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l" << std::flush;
        lastFrame_.reset();
        active_ = true;
    }

    [[nodiscard]] Key readKey() const {
        if (!fancy_) return {KeyKind::EndOfInput, 0};
#ifdef _WIN32
        const int value = _getch();
        if (value == 0 || value == 224) {
            const int extended = _getch();
            if (extended == 72) return {KeyKind::Up, 0};
            if (extended == 80) return {KeyKind::Down, 0};
            return {KeyKind::Character, 0};
        }
        if (value == 13) return {KeyKind::Enter, 0};
        if (value == 27) return {KeyKind::Escape, 0};
        if (value == 32) return {KeyKind::Space, ' '};
        return {KeyKind::Character, static_cast<char>(value)};
#else
        unsigned char value{};
        if (read(STDIN_FILENO, &value, 1) != 1) {
            return {KeyKind::EndOfInput, 0};
        }
        if (value == '\r' || value == '\n') return {KeyKind::Enter, 0};
        if (value == ' ') return {KeyKind::Space, ' '};
        if (value == 27) {
            fd_set descriptors;
            FD_ZERO(&descriptors);
            FD_SET(STDIN_FILENO, &descriptors);
            timeval timeout{0, 40'000};
            if (select(
                    STDIN_FILENO + 1, &descriptors, nullptr, nullptr,
                    &timeout) <= 0) {
                return {KeyKind::Escape, 0};
            }
            unsigned char sequence[2]{};
            if (read(STDIN_FILENO, &sequence[0], 1) == 1
                && sequence[0] == '['
                && read(STDIN_FILENO, &sequence[1], 1) == 1) {
                if (sequence[1] == 'A') return {KeyKind::Up, 0};
                if (sequence[1] == 'B') return {KeyKind::Down, 0};
            }
            return {KeyKind::Escape, 0};
        }
        return {KeyKind::Character, static_cast<char>(value)};
#endif
    }

    void waitForKey() const {
        if (fancy_ && active_) {
            static_cast<void>(readKey());
        } else {
            std::string ignored;
            std::getline(std::cin, ignored);
        }
    }

private:
    bool interactive_{};
    bool fancy_{};
    bool styled_{};
    bool active_{};
    std::optional<std::string> lastFrame_;
#ifdef _WIN32
    HANDLE outputHandle_{INVALID_HANDLE_VALUE};
    std::optional<DWORD> originalOutputMode_;
    bool vtEnabled_{};
#else
    termios originalInput_{};
    bool hasOriginalInput_{};
#endif
};

struct MenuOption {
    std::string label;
    std::string description;
    char shortcut{};
};

std::string headerStatusLine;

[[nodiscard]] std::string renderHeader(bool styled = false) {
    std::ostringstream output;
    if (styled) {
        output
            << "\x1b[1;38;5;173mLumenSight\x1b[0m"
            << "  \x1b[2mPROJECT CLI\x1b[0m\n"
            << "\x1b[2mBuild, test, explore, and operate the complete project."
               "\x1b[0m\n";
        if (!headerStatusLine.empty()) {
            output << "\x1b[2m" << headerStatusLine << "\x1b[0m\n";
        }
        output << "\n";
        return output.str();
    }
    output
        << "LumenSight  PROJECT CLI\n"
        << "Build, test, explore, and operate the complete project.\n";
    if (!headerStatusLine.empty()) output << headerStatusLine << '\n';
    output << '\n';
    return output.str();
}

void printHeader(bool styled = false) {
    std::cout << renderHeader(styled);
}

[[nodiscard]] int chooseMenu(
    Terminal& terminal,
    const std::string& title,
    const std::vector<MenuOption>& options,
    int initial = 0,
    const std::string& escapeControl = "Esc back") {
    if (options.empty()) return -1;
    std::vector<SelectionItem> items;
    items.reserve(options.size());
    for (const auto& option : options) {
        items.push_back({option.label, option.description});
    }
    if (!terminal.fancy()) {
        while (true) {
            printHeader(false);
            std::cout << renderSelectionMenu(
                             title, items, -1, false,
                             "Type a number and press Enter.")
                      << "\nSelection [1-" << options.size() << "]: "
                      << std::flush;
            std::string value;
            if (!std::getline(std::cin, value)) return -1;
            try {
                const int selected = std::stoi(trim(value));
                if (selected >= 1
                    && selected <= static_cast<int>(options.size())) {
                    return selected - 1;
                }
            } catch (const std::exception&) {
            }
            std::cout
                << "\nThat selection is not available. Enter a number from "
                << 1 << " to " << options.size() << ".\n\n";
        }
    }

    int selected = std::clamp(
        initial, 0, static_cast<int>(options.size()) - 1);
    while (true) {
        terminal.present(
            renderHeader(terminal.styled())
            + renderSelectionMenu(
                title, items, selected, terminal.styled(),
                "Up/Down navigate   Enter select   "
                "1-" + std::to_string(options.size())
                    + " shortcut   " + escapeControl));
        const Key key = terminal.readKey();
        if (key.kind == KeyKind::Up) {
            selected = (selected - 1 + static_cast<int>(options.size()))
                % static_cast<int>(options.size());
        } else if (key.kind == KeyKind::Down) {
            selected = (selected + 1) % static_cast<int>(options.size());
        } else if (key.kind == KeyKind::Enter) {
            return selected;
        } else if (key.kind == KeyKind::Escape
                   || key.kind == KeyKind::EndOfInput) {
            return -1;
        } else if (key.kind == KeyKind::Character) {
            if (key.character >= '1'
                && key.character
                    < '1' + static_cast<char>(options.size())) {
                return key.character - '1';
            }
            const char requested = static_cast<char>(
                std::tolower(static_cast<unsigned char>(key.character)));
            for (std::size_t index = 0; index < options.size(); ++index) {
                if (requested == options[index].shortcut) {
                    return static_cast<int>(index);
                }
            }
        }
    }
}

[[nodiscard]] bool askYesNo(
    Terminal& terminal, const std::string& title,
    const std::string& message) {
    return chooseMenu(terminal, title, {
        {"Yes", message, 'y'},
        {"Not now", "Continue without making this change.", 'n'},
    }) == 0;
}

[[nodiscard]] bool openUrl(const std::string& url) {
#ifdef _WIN32
    return reinterpret_cast<std::intptr_t>(ShellExecuteW(
               nullptr, L"open", widen(url).c_str(), nullptr, nullptr,
               SW_SHOWNORMAL))
        > 32;
#else
#ifdef __APPLE__
    const char* program = "open";
#else
    const char* program = "xdg-open";
#endif
    int errorPipe[2]{-1, -1};
    if (pipe(errorPipe) != 0) return false;
    fcntl(errorPipe[1], F_SETFD, FD_CLOEXEC);
    const pid_t child = fork();
    if (child == 0) {
        close(errorPipe[0]);
        execlp(program, program, url.c_str(), static_cast<char*>(nullptr));
        const int failure = errno;
        static_cast<void>(write(
            errorPipe[1], &failure, sizeof(failure)));
        _exit(127);
    }
    close(errorPipe[1]);
    if (child < 0) {
        close(errorPipe[0]);
        return false;
    }
    int failure{};
    const ssize_t bytes =
        read(errorPipe[0], &failure, sizeof(failure));
    close(errorPipe[0]);
    if (bytes > 0) {
        waitpid(child, nullptr, 0);
        return false;
    }
    return true;
#endif
}

[[nodiscard]] std::string inferredConfiguration(
    const std::filesystem::path& executable) {
    const std::string configured = LUMEN_BUILD_CONFIGURATION;
    if (!configured.empty()) return configured;
    const std::string parent = executable.parent_path().filename().string();
    for (const char* known :
         {"Debug", "Release", "RelWithDebInfo", "MinSizeRel"}) {
        if (lower(parent) == lower(known)) return known;
    }
    return {};
}

enum class CheckKind {
    CTest,
    Guide,
    Mobile,
};

struct CheckSpec {
    CatalogEntry entry;
    CheckKind kind{CheckKind::CTest};
};

[[nodiscard]] HostPlatform currentPlatform() {
#ifdef _WIN32
    return HostPlatform::Windows;
#elif defined(__APPLE__)
    return HostPlatform::MacOS;
#else
    return HostPlatform::Linux;
#endif
}

[[nodiscard]] std::string displayCommand(
    const std::vector<std::string>& arguments) {
    std::ostringstream output;
    for (const auto& argument : arguments) {
        if (output.tellp() > 0) output << ' ';
        if (argument.empty()
            || argument.find_first_of(" \t\"';&|$()") != std::string::npos) {
            output << '"';
            for (const char character : argument) {
                if (character == '"') output << '\\';
                output << character;
            }
            output << '"';
        } else {
            output << argument;
        }
    }
    return output.str();
}

[[nodiscard]] std::optional<std::filesystem::path>
findPackageManagerExecutable(
    const PackageManagerInfo& manager) {
#ifdef _WIN32
    if (manager.id == "chocolatey") {
        return trustedChocolateyExecutable();
    }
    if (manager.id == "winget") {
        return standardWingetExecutable();
    }
#endif
    return findExecutable(manager.executable);
}

[[nodiscard]] std::string displayInstallCommand(
    const std::vector<std::string>& command,
    bool needsElevation) {
    if (command.empty()) return {};
#ifdef _WIN32
    if (const auto executable =
            resolveInstallerExecutable(command.front(), needsElevation)) {
        auto resolved = command;
        resolved.front() = pathArgument(*executable);
        return displayCommand(resolved);
    }
#else
    static_cast<void>(needsElevation);
#endif
    return displayCommand(command);
}

struct ManagerSetup {
    std::vector<std::vector<std::string>> commands;
    std::string setupUrl;
    std::string sourceDescription;
    bool needsElevation{};
    bool executesRemoteScript{};
};

[[nodiscard]] ManagerSetup managerSetup(
    const PackageManagerInfo& manager) {
    if (manager.id == "winget") {
        return {{}, std::string(wingetSetupUrl),
                "Microsoft App Installer", false, false};
    }
    if (manager.id == "chocolatey") {
        const PackageManagerInfo winget{
            "winget", "WinGet", "winget", {}, {}, false, {}};
        if (findPackageManagerExecutable(winget)) {
            return {{
                        {"winget", "install", "--exact", "--id",
                         "Chocolatey.Chocolatey", "--source", "winget",
                         "--accept-source-agreements",
                         "--accept-package-agreements"},
                    }, {}, "WinGet community catalog", false, false};
        }
        return {{}, std::string(chocolateySetupUrl),
                "Chocolatey's official setup guide", true, false};
    }
    if (manager.id == "scoop") {
        return {{
                    {"powershell", "-NoProfile", "-ExecutionPolicy", "Bypass",
                     "-Command",
                     "Invoke-RestMethod -Uri https://get.scoop.sh | "
                     "Invoke-Expression"},
                }, {}, "Scoop's official get.scoop.sh installer",
                false, true};
    }
    if (manager.id == "homebrew") {
        return {{
                    {"/bin/bash", "-c",
                     "$(curl -fsSL "
                     "https://raw.githubusercontent.com/Homebrew/install/"
                     "HEAD/install.sh)"},
                }, {}, "Homebrew's official installer", true, true};
    }
    if (manager.id == "snap") {
        if (findExecutable("apt-get")) {
            return {{
                        {"sudo", "apt-get", "update"},
                        {"sudo", "apt-get", "install", "-y", "snapd"},
                    }, {}, "your operating system's APT repository",
                    true, false};
        }
        return {{}, std::string(snapSetupUrl),
                "Snap's operating-system setup guide", true, false};
    }
    return {};
}

enum class GuidedInstallStatus {
    Installed,
    Declined,
    Failed,
    Cancelled,
    AwaitingSetup,
};

struct GuidedInstallResult {
    GuidedInstallStatus status{GuidedInstallStatus::Declined};
    std::string details;
};

struct InstallLogCheckpoint {
    std::filesystem::path path;
    std::uintmax_t offset{};
};

[[nodiscard]] std::optional<InstallLogCheckpoint> installLogCheckpoint(
    const std::vector<std::string>& command) {
#ifdef _WIN32
    if (command.empty()) return std::nullopt;
    const std::string executable = lower(
        std::filesystem::path(command.front()).stem().string());
    if (executable != "choco") return std::nullopt;
    const auto configured =
        windowsEnvironmentValue(L"ChocolateyInstall");
    const std::filesystem::path root =
        configured
        ? std::filesystem::path(*configured)
        : std::filesystem::path("C:/ProgramData/chocolatey");
    const std::filesystem::path log = root / "logs/chocolatey.log";
    std::error_code error;
    const std::uintmax_t size = std::filesystem::file_size(log, error);
    return InstallLogCheckpoint{log, error ? 0 : size};
#else
    static_cast<void>(command);
    return std::nullopt;
#endif
}

class Application {
public:
    Application()
        : executable_(currentExecutablePath()),
          buildRoot_(findBuildRoot(executable_)),
          sourceRoot_(std::filesystem::path(LUMEN_SOURCE_DIR)),
          configuration_(inferredConfiguration(executable_)) {
        catalog_ = loadCatalog(buildRoot_ / "lumen-tests.tsv");
    }

    ~Application() {
        if (guideProcess_) guideProcess_->stop();
    }

    int run() {
        std::signal(SIGINT, handleInterrupt);
        while (true) {
            cancelRequested.store(false);
            updateHeaderStatus();
            const std::string guideLabel = guideRunning()
                ? "Guide [running]" : "Guide";
            const int choice = chooseMenu(
                terminal_, "What would you like to do?", {
                    {"Open Editor",
                     "Open the complete graphical spatial editor.",
                     'e'},
                    {"Quick Check",
                     "Run the fast unit, world, smoke, and console checks.",
                     'q'},
                    {"Run Everything",
                     "Check C++, scenarios, the operator guide, and the mobile app.",
                     'a'},
                    {"Scenario Tests",
                     "Run every executable spatial behavior requirement.",
                     's'},
                    {"Choose Tests",
                     "Select exactly which checks you want to run.",
                     'c'},
                    {guideLabel,
                     guideRunning()
                         ? "Reopen, refresh, or stop the background guide."
                         : "Start the illustrated guide and keep navigating.",
                     'g'},
                    {"Build & Update",
                     "Ask CMake to compile only missing or stale project work.",
                     'b'},
                    {"Diagnostics",
                     "Inspect the managed build, tools, editor, and help.",
                     'd'},
                    {"Exit", "Close LumenSight Console.", 'x'},
                }, 0, "Esc exit");
            switch (choice) {
            case 0: openEditor(); break;
            case 1: runChecks(checksForSuite("quick")); break;
            case 2: runChecks(allChecks()); break;
            case 3: runChecks(checksForSuite("scenario")); break;
            case 4: chooseTests(); break;
            case 5: openGuide(); break;
            case 6: buildProject(); break;
            case 7: showDiagnostics(); break;
            case 8:
            case -1:
                stopGuide();
                terminal_.suspend();
                std::cout << "Goodbye.\n" << std::flush;
                return 0;
            default: break;
            }
        }
    }

private:
    [[nodiscard]] bool guideRunning() {
        if (!guideProcess_) return false;
        if (guideProcess_->running()) return true;
        const auto code = guideProcess_->exitCode();
        guideNotice_ = "Guide stopped"
            + (code ? " (exit " + std::to_string(*code) + ")" : "")
            + ".";
        guideProcess_.reset();
        guideUrl_.reset();
        return false;
    }

    void updateHeaderStatus() {
        const bool managed =
            std::getenv("LUMEN_MANAGED_BUILD") != nullptr;
        const bool running = guideRunning();
        headerStatusLine = renderWorkspaceStatus(
            managed,
            configuration_.empty() ? "Default" : configuration_,
            running ? guideUrl_ : std::nullopt,
            running ? std::string{} : guideNotice_);
    }

    void stopGuide() {
        if (guideProcess_) guideProcess_->stop();
        guideProcess_.reset();
        guideUrl_.reset();
        guideNotice_.clear();
        updateHeaderStatus();
    }

    void buildProject() {
        const auto cmake = refreshAndFindExecutable("cmake");
        if (!cmake) {
            showStateMessage(
                ActivityState::NeedsAttention,
                "CMake is unavailable",
                "The project CLI could not locate CMake after refreshing "
                "the current environment.",
                "Launch the project through scripts/activate.ps1 or "
                "scripts/activate.sh for guided setup.");
            return;
        }
        std::vector<std::string> command{
            pathArgument(*cmake), "--build", pathArgument(buildRoot_)};
        if (!configuration_.empty()) {
            command.insert(
                command.end(), {"--config", configuration_});
        }
        command.insert(
            command.end(), {"--target", "lumen_ready", "--parallel"});
        totalSteps_ = 1;
        activeStep_ = 0;
        const ProcessResult build = runCapturedActivity(
            command, sourceRoot_, "Checking and building the project",
            displayCommand(command),
            "CMake will compile only work that is missing or stale.");
        if (!build.launched || build.cancelled || build.exitCode != 0) {
            showStateMessage(
                build.cancelled
                    ? ActivityState::Cancelled
                    : ActivityState::NeedsAttention,
                build.cancelled
                    ? "The build was stopped"
                    : "The build needs attention",
                processResultDetails("Managed build", build),
                "Review Diagnostics, then retry Build & Update.");
            return;
        }
        showStateMessage(
            ActivityState::Done,
            "The project is ready",
            "All missing or stale build work completed successfully.",
            "Open the editor, run checks, or continue exploring the CLI.");
    }

    void showDiagnostics() {
        updateHeaderStatus();
        std::ostringstream page;
        page
            << renderHeader(terminal_.styled())
            << "Workspace\n"
            << "  Source: " << pathArgument(sourceRoot_) << "\n"
            << "  Build:  " << pathArgument(buildRoot_) << "\n"
            << "  Mode:   "
            << (std::getenv("LUMEN_MANAGED_BUILD")
                    ? "managed full graphical build"
                    : "legacy/direct build")
            << "\n"
            << "  Config: "
            << (configuration_.empty() ? "generator default" : configuration_)
            << "\n\n"
            << "Detected tools\n"
            << "  CMake:  "
            << (findExecutable("cmake") ? "available" : "missing") << "\n"
            << "  Git:    "
            << (findExecutable("git") ? "available" : "missing") << "\n"
            << "  Node:   "
            << (findExecutable("node") ? "available" : "missing") << "\n"
            << "  npm:    "
            << (findExecutable("npm") ? "available" : "missing") << "\n\n"
            << "Editor\n"
            << "  Native: "
            << (editorPath("lumen_editor_native")
                    ? "ready" : "not present") << "\n"
            << "  CLI:    "
            << (editorPath("lumen_editor") ? "ready" : "not present")
            << "\n\n"
            << "Guide\n"
            << "  State:  "
            << (guideRunning() ? "running" : "stopped") << "\n";
        if (guideUrl_) page << "  URL:    " << *guideUrl_ << "\n";
        page
            << "\nBuild & Update uses CMake's dependency graph and does not "
               "recompile current targets.\n"
            << "Launch through scripts/activate.ps1 or scripts/activate.sh "
               "to manage vcpkg automatically.\n\n"
            << terminal_.continuePrompt() << "\n";
        terminal_.present(page.str());
        terminal_.waitForKey();
    }

    void showStateMessage(
        ActivityState state,
        const std::string& title,
        const std::string& message,
        const std::string& nextStep = {}) {
        std::ostringstream page;
        page << renderHeader(terminal_.styled());
        ActivityView view;
        view.state = state;
        view.title = title;
        view.detail = message;
        view.cancellable = false;
        page << renderActivityView(view, 0, terminal_.styled());
        if (!nextStep.empty()) {
            page << "\n  Next: " << nextStep << "\n";
        }
        page << "\n" << terminal_.continuePrompt() << "\n";
        terminal_.present(page.str());
        terminal_.waitForKey();
    }

    void renderActivityFrame(
        const ActivityView& activity,
        std::size_t animationFrame) {
        terminal_.present(
            renderHeader(terminal_.styled())
            + renderActivityView(
                activity, animationFrame, terminal_.styled()));
    }

    [[nodiscard]] ProcessResult runCapturedActivity(
        std::vector<std::string> arguments,
        const std::filesystem::path& workingDirectory,
        std::string title,
        std::string command,
        std::string detail) {
        ActivityView activity;
        activity.state = ActivityState::Running;
        activity.title = std::move(title);
        activity.command = std::move(command);
        activity.detail = std::move(detail);
        activity.completedSteps = activeStep_;
        activity.totalSteps = totalSteps_;
        activity.cancellable = true;

        std::size_t animationFrame{};
        long long lastPlainBucket{-1};
        long long lastFancyRender{};
        long long lastElapsed{};
        if (terminal_.fancy()) {
            renderActivityFrame(activity, animationFrame);
        } else {
            std::cout << "\n"
                      << renderActivityView(activity, 0, false)
                      << std::flush;
            lastPlainBucket = 0;
        }

        const auto progress = [&](const ProcessProgress& update) {
            lastElapsed = update.elapsedMs;
            activity.elapsedMs = update.elapsedMs;
            activity.latestOutput =
                latestActivityLine(update.outputTail);
            if (update.cancelling) {
                activity.state = ActivityState::Waiting;
                activity.detail =
                    "Stopping safely. Waiting for the active process to exit.";
            }
            if (terminal_.fancy()) {
                const bool stateChanged =
                    activity.state == ActivityState::Waiting;
                if (stateChanged
                    || update.elapsedMs - lastFancyRender >= 250) {
                    lastFancyRender = update.elapsedMs;
                    renderActivityFrame(activity, ++animationFrame);
                }
                return;
            }
            const long long bucket = update.elapsedMs / 5000;
            if (bucket > lastPlainBucket) {
                lastPlainBucket = bucket;
                std::cout << "  [STILL WORKING] " << activity.title
                          << " — " << update.elapsedMs / 1000
                          << "s elapsed";
                if (!activity.latestOutput.empty()) {
                    std::cout << " — " << activity.latestOutput;
                }
                std::cout << "\n" << std::flush;
            }
        };

        const ProcessResult result = runner_.run(
            std::move(arguments), workingDirectory, true, false, progress);
        activity.elapsedMs = lastElapsed;
        activity.latestOutput.clear();
        activity.cancellable = false;
        if (result.cancelled) {
            activity.state = ActivityState::Cancelled;
            activity.detail = "The step was cancelled safely.";
        } else if (!result.launched || result.exitCode != 0) {
            activity.state = ActivityState::NeedsAttention;
            activity.detail =
                "The step did not finish successfully. Clear next actions "
                "are available on the results screen.";
        } else {
            activity.state = ActivityState::Done;
            activity.detail = "Finished successfully.";
        }
        if (terminal_.fancy()) {
            renderActivityFrame(activity, animationFrame);
        } else {
            std::cout
                << "  [" << (activity.state == ActivityState::Done
                        ? "DONE"
                        : activity.state == ActivityState::Cancelled
                        ? "CANCELLED" : "NEEDS ATTENTION")
                << "] " << activity.title << "\n" << std::flush;
        }
        return result;
    }

    [[nodiscard]] std::string processResultDetails(
        const std::string& phase,
        const ProcessResult& process) const {
        std::ostringstream details;
        if (!process.launched) {
            details << phase << " could not start.";
            if (!process.error.empty()) {
                details << "\nReason: " << process.error;
            }
            details
                << "\nNext: verify that the required tool is installed, "
                   "then choose Rerun Checks Needing Attention.";
            return details.str();
        }
        if (process.cancelled) {
            details << phase << " was cancelled.";
            if (!process.error.empty()) {
                details << "\n" << process.error;
            }
            details << "\nNext: rerun the check when you are ready.";
            return details.str();
        }
        if (process.exitCode != 0) {
            details << phase << " exited with code "
                    << process.exitCode << '.';
            if (!process.output.empty()) {
                details << "\n\n" << process.output;
            }
            if (!process.error.empty()) {
                details << "\n" << process.error;
            }
            details
                << "\nNext: review the last error above, then rerun the "
                   "check.";
            return details.str();
        }
        return process.output;
    }

    [[nodiscard]] ProcessResult runVisibleCommands(
        const std::vector<std::vector<std::string>>& commands,
        const std::string& heading,
        bool needsElevation = false) {
        terminal_.suspend();
        std::cout
            << "\n[WAITING FOR YOU] " << heading << "\n"
            << "Installer output and prompts appear below. This console "
               "continues automatically when the installer finishes.\n"
            << "Press Ctrl+C to cancel the active installer safely.\n\n"
            << std::flush;
        ProcessResult latest;
        for (const auto& command : commands) {
            auto executableCommand = command;
#ifdef _WIN32
            const auto executable = command.empty()
                ? std::optional<std::filesystem::path>{}
                : resolveInstallerExecutable(
                      command.front(), needsElevation);
            if (!executable) {
                latest.error = needsElevation
                    ? "Lumen could not verify a protected machine-level "
                      "package manager, so administrator permission was not "
                      "requested. Repair the manager or use its official "
                      "setup guide."
                    : "Lumen could not locate the selected installer.";
                break;
            }
            executableCommand.front() = pathArgument(*executable);
#endif
            const auto log = installLogCheckpoint(executableCommand);
            std::cout << "> " << displayCommand(executableCommand) << "\n"
                      << std::flush;
#ifdef _WIN32
            const bool requestElevation = shouldRequestAdministrator(
                needsElevation, processIsElevated());
            if (requestElevation) {
                std::cout
                    << "Windows will now ask for administrator permission. "
                       "Download progress will appear in the administrator "
                       "window; this console will return when it finishes.\n"
                    << std::flush;
            }
#else
            const bool requestElevation = false;
#endif
            long long heartbeatBucket{-1};
            const auto progress = [&](const ProcessProgress& update) {
                const long long bucket = update.elapsedMs / 5000;
                if (bucket <= heartbeatBucket) return;
                heartbeatBucket = bucket;
                if (bucket == 0) return;
                std::cout
                    << "\n[STILL WORKING] Installer active — "
                    << update.elapsedMs / 1000 << "s elapsed";
                if (update.cancelling) {
                    std::cout << " — stopping safely";
                }
                std::cout << "\n" << std::flush;
            };
            latest = runner_.run(
                executableCommand, sourceRoot_, false, requestElevation,
                progress);
            if (log
                && (!latest.launched
                    || !successfulInstallExitCode(latest.exitCode))) {
                latest.output = readFileFromOffset(log->path, log->offset);
                latest.diagnosticLog = log->path;
            }
            if (!latest.launched || latest.cancelled
                || !successfulInstallExitCode(latest.exitCode)) {
                break;
            }
        }
#ifdef _WIN32
        if (latest.launched && !latest.cancelled
            && successfulInstallExitCode(latest.exitCode)) {
            std::cout << "\nInstaller finished. Refreshing this console's "
                         "environment...\n";
            const bool refreshed = refreshProcessEnvironment();
            std::cout
                << (refreshed
                        ? "Environment refreshed. Continuing in this "
                          "console.\n"
                        : "Some environment values could not be reloaded. "
                          "Lumen will also check standard install "
                          "locations.\n")
                << std::flush;
        }
#endif
        terminal_.resume();
        return latest;
    }

    [[nodiscard]] std::string showInstallFailure(
        const std::string& title,
        const ProcessResult& process) {
        const std::string details = summarizeInstallFailure(
            process.output, process.error, process.exitCode);
        const std::string logDetails = process.diagnosticLog.empty()
            ? std::string{}
            : "\n\nFull installer log:\n"
                + pathArgument(process.diagnosticLog);
        showStateMessage(
            ActivityState::NeedsAttention,
            title,
            details + logDetails,
            "Choose another installation method or try again after fixing "
            "the reason above.");
        return details + logDetails;
    }

    [[nodiscard]] std::string showExecutableNotFound(
        const std::string& displayName,
        const std::string& executableName) {
#ifdef _WIN32
        const std::string details =
            displayName
            + " setup finished, but Lumen could not locate '"
            + executableName
            + "' after reloading the machine and user PATH and checking "
              "standard package-manager locations.";
        const std::string guidance =
            "You do not need to restart Codex. Lumen will check again when "
            "you rerun this test. If you want to use the tool from a "
            "separate, already-running terminal too, refresh that shell's "
            "environment.";
#else
        const std::string details =
            displayName
            + " setup finished, but Lumen could not locate '"
            + executableName
            + "' on PATH or in standard package-manager locations.";
        const std::string guidance =
            "Finish any remaining installer prompts, then start a new "
            "console session and rerun this test.";
#endif
        showStateMessage(
            ActivityState::NeedsAttention,
            "One setup step still needs attention",
            details,
            guidance);
        return details + "\n" + guidance;
    }

    [[nodiscard]] GuidedInstallResult installMissingDependency(
        DependencyId dependency, const std::string& dependencyName,
        const std::string& expectedExecutable,
        std::string_view manualSetupUrl) {
        const auto managers =
            packageManagerCatalog(dependency, currentPlatform());
        std::string setupNotice;
        while (true) {
            static_cast<void>(refreshProcessEnvironment());
            std::vector<std::string> installedIds;
            std::vector<MenuOption> options;
            options.reserve(managers.size() + 2);
            for (const auto& manager : managers) {
                const bool installed =
                    findPackageManagerExecutable(manager).has_value();
                if (installed) installedIds.push_back(manager.id);
                std::string label = manager.displayName
                    + (installed ? " [installed]" : " [not installed]");
                std::string description;
                if (manager.installCommands.empty()) {
                    description = "No " + dependencyName
                        + " package is available from this manager.";
                } else if (installed) {
                    description = "Install " + manager.packageName
                        + " from " + manager.sourceDescription + ".";
                } else {
                    const ManagerSetup setup = managerSetup(manager);
                    description = setup.commands.empty()
                            && setup.setupUrl.empty()
                        ? "This operating-system manager is unavailable."
                        : "Set up this manager first, with your permission.";
                }
                options.push_back({
                    std::move(label), std::move(description),
                    static_cast<char>('1' + options.size())});
            }
            options.push_back({
                "Official manual setup",
                "Open the official " + dependencyName
                    + " installation guide in your browser.",
                'g'});
            options.push_back({
                "Not now",
                "Leave this check incomplete without changing your computer.",
                'n'});

            const std::string inventory =
                renderPackageManagerInventory(managers, installedIds);
            const int selected = chooseMenu(
                terminal_, dependencyName + " is needed\n\n"
                    + inventory
                    + (setupNotice.empty()
                           ? std::string{}
                           : "\n+ DONE  " + setupNotice + "\n")
                    + "\nChoose how you would like to continue:",
                options);
            if (selected < 0
                || selected == static_cast<int>(managers.size()) + 1) {
                return {
                    GuidedInstallStatus::Declined,
                    dependencyName + " installation was declined."};
            }
            if (selected == static_cast<int>(managers.size())) {
                if (!askYesNo(
                        terminal_, "Open the official setup guide?",
                        "This opens the " + dependencyName
                            + " website. It does not install anything "
                              "automatically.")) {
                    continue;
                }
                if (!openUrl(std::string(manualSetupUrl))) {
                    showStateMessage(
                        ActivityState::NeedsAttention,
                        "The setup guide could not be opened",
                        "Lumen asked the operating system to open the "
                        "official setup page, but no browser accepted it.",
                        "Open the official URL manually, then rerun this "
                        "check.");
                    return {
                        GuidedInstallStatus::Failed,
                        "The official setup guide could not be opened."};
                }
                showStateMessage(
                    ActivityState::Waiting,
                    "Finish setup in your browser",
                    "The official " + dependencyName
                        + " setup guide is open. Complete its steps, then "
                          "return here.",
                    "Rerun this check. Lumen will detect the new tool "
                    "automatically.");
                return {
                    GuidedInstallStatus::AwaitingSetup,
                    "Complete the official setup, then return to this "
                    "console and run the check again."
#ifdef _WIN32
                    " Lumen will refresh its environment automatically."
#else
                    " Start a new console session if the installer changes "
                    "your shell environment."
#endif
                };
            }

            const auto& manager =
                managers[static_cast<std::size_t>(selected)];
            const bool installed =
                findPackageManagerExecutable(manager).has_value();
            if (manager.installCommands.empty()) {
                std::string explanation = manager.displayName
                    + " cannot install " + dependencyName + " directly.";
                if (manager.id == "winget"
                    && dependency == DependencyId::Flutter) {
                    explanation +=
                        "\nFlutter currently has no WinGet SDK package.";
                }
                showStateMessage(
                    ActivityState::NeedsAttention,
                    "That route is not available",
                    explanation,
                    "Choose Chocolatey, Scoop, or the official setup guide.");
                continue;
            }

            if (!installed) {
                const ManagerSetup setup = managerSetup(manager);
                if (setup.commands.empty() && setup.setupUrl.empty()) {
                    showStateMessage(
                        ActivityState::NeedsAttention,
                        manager.displayName + " is unavailable",
                        "This operating-system package manager cannot be "
                        "installed safely by Lumen.",
                        "Choose another manager or the official setup guide.");
                    continue;
                }

                std::ostringstream explanation;
                explanation << "Source: " << setup.sourceDescription << ". ";
                if (setup.needsElevation) {
#ifdef _WIN32
                    explanation << (processIsElevated()
                        ? "Administrator permission is already active. "
                        : "Windows will ask for administrator permission. ");
#else
                    explanation
                        << "The installer may request administrator access. ";
#endif
                }
#ifdef _WIN32
                if (!setup.commands.empty()
                    && !setup.commands.front().empty()
                    && lower(setup.commands.front().front()) == "winget") {
                    explanation
                        << "WinGet stays at normal permission and lets the "
                           "selected installer ask Windows for administrator "
                           "permission if it is actually needed. ";
                }
#endif
                if (setup.executesRemoteScript) {
                    explanation
                        << "This downloads and runs the manager's official "
                           "installation script. ";
                }
                if (!setup.commands.empty()) {
                    explanation << "Command: ";
                    for (std::size_t index = 0;
                         index < setup.commands.size(); ++index) {
                        if (index != 0) explanation << " then ";
                        explanation << displayInstallCommand(
                            setup.commands[index], setup.needsElevation);
                    }
                } else {
                    explanation
                        << "The official setup page will open in your browser.";
                }
                if (!askYesNo(
                        terminal_, "Install " + manager.displayName + "?",
                        explanation.str())) {
                    continue;
                }
                if (!setup.setupUrl.empty()) {
                    if (!openUrl(setup.setupUrl)) {
                        showStateMessage(
                            ActivityState::NeedsAttention,
                            manager.displayName
                                + " setup page could not be opened",
                            "No browser accepted the official setup page.",
                            "Open the manager's official site manually or "
                            "choose another route.");
                        return {
                            GuidedInstallStatus::Failed,
                            "The " + manager.displayName
                                + " setup page could not be opened."};
                    }
                    showStateMessage(
                        ActivityState::Waiting,
                        "Finish " + manager.displayName
                            + " setup in your browser",
                        "The official setup page is open. Complete its "
                        "instructions, then return here.",
                        "Rerun this check; Lumen will refresh and detect the "
                        "manager automatically.");
                    return {
                        GuidedInstallStatus::AwaitingSetup,
                        "Finish installing " + manager.displayName
                            + ", then rerun the check."
#ifdef _WIN32
                            + " No Codex restart is needed."
#else
                            + " Start a new console session if the installer "
                              "changes your shell environment."
#endif
                    };
                }
                const ProcessResult setupResult = runVisibleCommands(
                    setup.commands, "Installing " + manager.displayName
                        + ". Follow any prompts shown below.",
                    setup.needsElevation);
                if (setupResult.cancelled) {
                    showStateMessage(
                        ActivityState::Cancelled,
                        manager.displayName + " setup was cancelled",
                        setupResult.error.empty()
                            ? "No dependency was installed."
                            : setupResult.error,
                        "Try again whenever you are ready.");
                    return {
                        GuidedInstallStatus::Cancelled,
                        setupResult.error.empty()
                            ? manager.displayName + " setup was cancelled."
                            : setupResult.error};
                }
                if (!setupResult.launched
                    || !successfulInstallExitCode(setupResult.exitCode)) {
                    const std::string failure = showInstallFailure(
                        manager.displayName + " setup failed.",
                        setupResult);
                    return {
                        GuidedInstallStatus::Failed,
                        manager.displayName
                            + " setup did not finish successfully. "
                              "No dependency installation was attempted.\n"
                            + failure};
                }
                if (!refreshAndFindExecutable(manager.executable)) {
                    const std::string details = showExecutableNotFound(
                        manager.displayName, manager.executable);
                    return {
                        GuidedInstallStatus::AwaitingSetup,
                        details};
                }
                setupNotice = manager.displayName
                    + " is ready. Select it below to review and confirm the "
                      "dependency installation.";
                continue;
            }

            std::ostringstream explanation;
            explanation
                << "Source: " << manager.sourceDescription << ". ";
            if (manager.needsElevation) {
#ifdef _WIN32
                explanation << (processIsElevated()
                    ? "Administrator permission is already active. "
                    : "Windows will ask for administrator permission. ");
#else
                explanation
                    << "The manager may request administrator access. ";
#endif
            }
#ifdef _WIN32
            if (manager.id == "winget") {
                explanation
                    << "WinGet stays at normal permission and lets the "
                       "selected installer ask Windows for administrator "
                       "permission if it is actually needed. ";
            }
#endif
            explanation << "This downloads software and runs: ";
            for (std::size_t index = 0;
                 index < manager.installCommands.size(); ++index) {
                if (index != 0) explanation << " then ";
                explanation
                    << displayInstallCommand(
                        manager.installCommands[index],
                        manager.needsElevation);
            }
            if (!askYesNo(
                    terminal_, "Install " + dependencyName + " with "
                        + manager.displayName + "?",
                    explanation.str())) {
                continue;
            }

            const ProcessResult installResult = runVisibleCommands(
                manager.installCommands,
                "Installing " + dependencyName + " with "
                    + manager.displayName
                    + ". Follow any prompts shown below.",
                manager.needsElevation);
            if (installResult.cancelled) {
                showStateMessage(
                    ActivityState::Cancelled,
                    dependencyName + " installation was cancelled",
                    installResult.error.empty()
                        ? "The dependency setup did not finish."
                        : installResult.error,
                    "Choose Rerun Checks Needing Attention when you are "
                    "ready.");
                return {
                    GuidedInstallStatus::Cancelled,
                    installResult.error.empty()
                        ? dependencyName + " installation was cancelled."
                        : installResult.error};
            }
            if (!installResult.launched
                || !successfulInstallExitCode(installResult.exitCode)) {
                const std::string failure = showInstallFailure(
                    dependencyName + " installation failed.",
                    installResult);
                return {
                    GuidedInstallStatus::Failed,
                    dependencyName + " was not installed successfully by "
                        + manager.displayName + ".\n" + failure};
            }
            if (!refreshAndFindExecutable(expectedExecutable)) {
                const std::string details = showExecutableNotFound(
                    dependencyName, expectedExecutable);
                return {
                    GuidedInstallStatus::AwaitingSetup,
                    details};
            }
            return {
                GuidedInstallStatus::Installed,
                dependencyName + " was installed with "
                    + manager.displayName
#ifdef _WIN32
                    + ". This console's environment was refreshed and the "
                      "pending check can continue."
#else
                    + ". The pending check can continue."
#endif
            };
        }
    }

    [[nodiscard]] std::vector<CheckSpec> ctestChecks() const {
        std::vector<CheckSpec> result;
        for (const auto& entry : catalog_) {
            result.push_back({entry, CheckKind::CTest});
        }
        return result;
    }

    [[nodiscard]] std::vector<CheckSpec> allChecks() const {
        std::vector<CheckSpec> result = ctestChecks();
        result.push_back({
            {"guide", "guide", "Operator guide"}, CheckKind::Guide});
        result.push_back({
            {"mobile", "mobile", "Mobile capture app"}, CheckKind::Mobile});
        return result;
    }

    [[nodiscard]] std::vector<CheckSpec> checksForSuite(
        const std::string& suite) const {
        std::vector<CheckSpec> result;
        for (const auto& entry : catalog_) {
            const bool quick = suite == "quick"
                && (entry.suite == "unit"
                    || entry.suite == "world"
                    || entry.suite == "smoke"
                    || entry.suite == "cli");
            if (entry.suite == suite || quick) {
                result.push_back({entry, CheckKind::CTest});
            }
        }
        return result;
    }

    void renderProgress(
        const std::vector<CheckSpec>& checks,
        const std::vector<CheckResult>& results,
        std::size_t active) {
        if (!terminal_.fancy()) {
            std::cout
                << "\n[STARTING " << active + 1 << '/' << checks.size()
                << "] " << checks[active].entry.displayName << "\n"
                << std::flush;
            return;
        }
        terminal_.clear();
        printHeader(terminal_.styled());
        std::cout << "Running checks\n\n";
        for (std::size_t index = 0; index < checks.size(); ++index) {
            if (index < results.size()) {
                std::cout << "  " << std::left << std::setw(10)
                          << statusText(results[index].status) << " "
                          << checks[index].entry.displayName << "  "
                          << results[index].durationMs << " ms\n";
            } else if (index == active) {
                std::cout << "  RUNNING    "
                          << checks[index].entry.displayName << "\n";
            } else {
                std::cout << "  WAITING    "
                          << checks[index].entry.displayName << "\n";
            }
        }
        std::cout << "\nPress Ctrl+C to cancel the active run.\n" << std::flush;
    }

    [[nodiscard]] CheckResult runCTest(const CheckSpec& check) {
        CheckResult result;
        result.check = check.entry;
        auto ctest = findExecutable(LUMEN_CTEST_COMMAND);
        if (!ctest) ctest = findExecutable("ctest");
        if (!ctest) {
            result.status = CheckStatus::Incomplete;
            result.details =
                "CTest is not available. Reinstall CMake, then try again.";
            return result;
        }
        std::vector<std::string> arguments{
            pathArgument(*ctest), "--test-dir", pathArgument(buildRoot_),
            "-R", "^" + escapeRegex(check.entry.name) + "$",
            "--output-on-failure"};
        if (!configuration_.empty()) {
            arguments.push_back("-C");
            arguments.push_back(configuration_);
        }
        const auto started = Clock::now();
        const ProcessResult process = runCapturedActivity(
            std::move(arguments), buildRoot_,
            check.entry.displayName,
            "ctest -R " + check.entry.name,
            "Running the selected compiled project check.");
        result.durationMs = std::chrono::duration_cast<std::chrono::milliseconds>(
            Clock::now() - started).count();
        result.details = processResultDetails(
            check.entry.displayName, process);
        if (!process.launched) {
            result.status = CheckStatus::Incomplete;
            result.details = process.error;
        } else if (process.cancelled || cancelRequested.load()) {
            result.status = CheckStatus::Cancelled;
        } else {
            result.status = process.exitCode == 0
                ? CheckStatus::Passed : CheckStatus::Failed;
        }
        return result;
    }

    [[nodiscard]] CheckResult runGuide(const CheckSpec& check) {
        CheckResult result;
        result.check = check.entry;
        auto npm = refreshAndFindExecutable("npm");
        if (!npm) {
            const GuidedInstallResult installation =
                installMissingDependency(
                    DependencyId::NodeJs, "Node.js and npm", "npm",
                    nodeSetupUrl);
            result.details = installation.details;
            if (installation.status == GuidedInstallStatus::Cancelled) {
                result.status = CheckStatus::Cancelled;
                return result;
            }
            npm = refreshAndFindExecutable("npm");
            if (!npm) {
                result.status = CheckStatus::Incomplete;
                return result;
            }
        }
        const auto started = Clock::now();
        const auto guideRoot = sourceRoot_ / "guide-site";
        const ProcessResult tests = runCapturedActivity(
            {pathArgument(*npm), "test"}, guideRoot,
            "Operator guide tests", "npm test",
            "Building and validating the operator guide.");
        result.details =
            processResultDetails("Operator guide tests", tests);
        result.status = !tests.launched
            ? CheckStatus::Incomplete
            : tests.cancelled ? CheckStatus::Cancelled
            : tests.exitCode == 0 ? CheckStatus::Passed
            : CheckStatus::Failed;
        result.durationMs = std::chrono::duration_cast<std::chrono::milliseconds>(
            Clock::now() - started).count();
        return result;
    }

    [[nodiscard]] CheckResult runMobile(const CheckSpec& check) {
        CheckResult result;
        result.check = check.entry;
        auto flutter = refreshAndFindExecutable("flutter");
        if (!flutter) {
            const GuidedInstallResult installation =
                installMissingDependency(
                    DependencyId::Flutter, "Flutter", "flutter",
                    flutterSetupUrl);
            result.details = installation.details;
            if (installation.status == GuidedInstallStatus::Cancelled) {
                result.status = CheckStatus::Cancelled;
                return result;
            }
            flutter = refreshAndFindExecutable("flutter");
            if (!flutter) {
                result.status = CheckStatus::Incomplete;
                return result;
            }
        }
        const auto mobileRoot = sourceRoot_ / "mobile";
        if (!std::filesystem::exists(
                mobileRoot / ".dart_tool/package_config.json")) {
            if (!askYesNo(
                    terminal_, "Prepare mobile packages?",
                    "This runs 'flutter pub get'. It may use the network and "
                    "create local package files.")) {
                result.status = CheckStatus::Incomplete;
                result.details =
                    "Mobile package preparation was declined.";
                return result;
            }
            const ProcessResult packages = runCapturedActivity(
                {pathArgument(*flutter), "pub", "get"}, mobileRoot,
                "Preparing mobile packages", "flutter pub get",
                "Resolving and downloading the packages required by the "
                "mobile app. The first run can take several minutes.");
            result.details = processResultDetails(
                "Mobile package preparation", packages);
            if (!packages.launched || packages.exitCode != 0) {
                result.status = !packages.launched
                    ? CheckStatus::Incomplete
                    : packages.cancelled
                    ? CheckStatus::Cancelled : CheckStatus::Failed;
                return result;
            }
        }
        const auto started = Clock::now();
        const ProcessResult tests = runCapturedActivity(
            {pathArgument(*flutter), "test", "--no-pub"}, mobileRoot,
            "Mobile capture app tests", "flutter test --no-pub",
            "Running the Flutter test suite with the prepared packages.");
        result.durationMs = std::chrono::duration_cast<std::chrono::milliseconds>(
            Clock::now() - started).count();
        const std::string testDetails =
            processResultDetails("Mobile capture app tests", tests);
        if (!result.details.empty() && !testDetails.empty()) {
            result.details += "\n\n";
        }
        result.details += testDetails;
        result.status = !tests.launched
            ? CheckStatus::Incomplete
            : tests.cancelled ? CheckStatus::Cancelled
            : tests.exitCode == 0 ? CheckStatus::Passed
            : CheckStatus::Failed;
        return result;
    }

    [[nodiscard]] CheckResult runOne(const CheckSpec& check) {
        if (check.kind == CheckKind::Guide) return runGuide(check);
        if (check.kind == CheckKind::Mobile) return runMobile(check);
        return runCTest(check);
    }

    [[nodiscard]] std::string resultMenuTitle(
        const std::vector<CheckResult>& results) const {
        std::size_t passed{};
        std::size_t failed{};
        std::size_t incomplete{};
        std::size_t cancelled{};
        for (const auto& result : results) {
            switch (result.status) {
            case CheckStatus::Passed: ++passed; break;
            case CheckStatus::Failed: ++failed; break;
            case CheckStatus::Incomplete: ++incomplete; break;
            case CheckStatus::Cancelled: ++cancelled; break;
            }
        }
        std::ostringstream title;
        if (failed > 0) {
            title << "Some checks need attention.";
        } else if (incomplete > 0) {
            title << "Some checks still need a setup step.";
        } else if (cancelled > 0) {
            title << "The run was cancelled safely.";
        } else {
            title << "Everything looks good.";
        }
        title << "\n\n  " << passed << " passed";
        if (failed > 0) title << "  |  " << failed << " failed";
        if (incomplete > 0) {
            title << "  |  " << incomplete << " incomplete";
        }
        if (cancelled > 0) {
            title << "  |  " << cancelled << " cancelled";
        }
        std::size_t shown{};
        for (const auto& result : results) {
            if (result.status == CheckStatus::Passed) continue;
            if (shown++ == 0) title << '\n';
            if (shown > 4) {
                title << "\n  ...and more. Open Technical Details.";
                break;
            }
            title << "\n  " << statusText(result.status) << "  "
                  << result.check.displayName;
        }
        return title.str();
    }

    [[nodiscard]] bool prepareCompiledChecks(
        const std::vector<CheckSpec>& checks) {
        std::vector<std::string> targets;
        const auto addTarget = [&](std::string target) {
            if (std::find(targets.begin(), targets.end(), target)
                == targets.end()) {
                targets.push_back(std::move(target));
            }
        };
        for (const CheckSpec& check : checks) {
            if (check.kind != CheckKind::CTest) continue;
            const std::string& name = check.entry.name;
            if (name == "unit") {
                addTarget("lumen_unit_tests");
            } else if (name == "world") {
                addTarget("lumen_world_tests");
            } else if (name == "editor_app") {
                addTarget("lumen_editor_app_tests");
            } else if (name == "editor_graphics") {
                addTarget("lumen_editor_graphics_tests");
            } else if (name == "editor_renderer") {
                addTarget("lumen_editor_renderer_tests");
            } else if (name == "console_unit") {
                addTarget("lumen_console_tests");
            } else if (name == "editor_smoke") {
                addTarget("lumen_editor");
            } else if (name == "reconstruction_smoke") {
                addTarget("lumen_reconstruct");
            } else if (name == "mobile_capture_smoke") {
                addTarget("lumen_mobile_sim");
            } else if (name == "console_smoke") {
                addTarget("lumen");
            } else if (name.starts_with("scenario_")) {
                addTarget("lumen_sim");
            } else {
                addTarget("lumen_checks");
            }
        }
        if (targets.empty()) return true;

        const auto cmake = refreshAndFindExecutable("cmake");
        if (!cmake) {
            showStateMessage(
                ActivityState::NeedsAttention,
                "The compiled checks are not ready",
                "CMake is unavailable, so the selected test programs could "
                "not be synchronized.",
                "Launch through scripts/activate.ps1 or scripts/activate.sh, "
                "then try the checks again.");
            return false;
        }

        std::vector<std::string> command{
            pathArgument(*cmake), "--build", pathArgument(buildRoot_)};
        if (!configuration_.empty()) {
            command.insert(
                command.end(), {"--config", configuration_});
        }
        command.push_back("--target");
        command.insert(command.end(), targets.begin(), targets.end());
        command.push_back("--parallel");

        totalSteps_ = checks.size() + 1;
        activeStep_ = 0;
        const ProcessResult build = runCapturedActivity(
            command, sourceRoot_, "Preparing the selected checks",
            displayCommand(command),
            "CMake will compile only test programs that are missing or stale.");
        if (build.launched && !build.cancelled && build.exitCode == 0) {
            return true;
        }
        showStateMessage(
            build.cancelled
                ? ActivityState::Cancelled
                : ActivityState::NeedsAttention,
            build.cancelled
                ? "Check preparation was stopped"
                : "The selected checks could not be prepared",
            processResultDetails("Compiled check preparation", build),
            "Review Diagnostics, then select the checks again.");
        return false;
    }

    void runChecks(std::vector<CheckSpec> checks) {
        if (checks.empty()) {
            showStateMessage(
                ActivityState::NeedsAttention,
                "No checks were selected",
                "Choose one or more checks before starting a run.",
                "Return to Choose Tests and select at least one item.");
            return;
        }

        if (!prepareCompiledChecks(checks)) return;

        while (!checks.empty()) {
            cancelRequested.store(false);
            std::vector<CheckResult> results;
            totalSteps_ = checks.size();
            for (std::size_t index = 0; index < checks.size(); ++index) {
                activeStep_ = index;
                if (!terminal_.fancy()) {
                    renderProgress(checks, results, index);
                }
                results.push_back(runOne(checks[index]));
                if (results.back().status == CheckStatus::Cancelled
                    || cancelRequested.load()) {
                    for (std::size_t pending = index + 1;
                         pending < checks.size(); ++pending) {
                        results.push_back({
                            checks[pending].entry, CheckStatus::Cancelled, 0,
                            "Not run because the check was cancelled."});
                    }
                    break;
                }
            }

            const bool allPassed = std::all_of(
                results.begin(), results.end(), [](const CheckResult& result) {
                    return result.status == CheckStatus::Passed;
                });

            std::vector<MenuOption> actions{
                {"Back to Dashboard", "Return to the main menu.", 'b'},
                {"Technical Details",
                 "View the captured output for checks that need attention.", 'd'},
            };
            if (!allPassed) {
                actions.push_back({
                    "Rerun Checks Needing Attention",
                    "Try failed, incomplete, or cancelled checks again.", 'r'});
            }
            actions.push_back({
                "Save Report",
                "Write a text report into the project's work folder.", 's'});

            const std::string title = resultMenuTitle(results);
            bool rerun{};
            while (true) {
                const int action = chooseMenu(terminal_, title, actions);
                if (action <= 0) return;
                if (action == 1) {
                    showDetails(results);
                    continue;
                }
                const bool rerunAction = !allPassed && action == 2;
                if (rerunAction) {
                    std::vector<CheckSpec> retry;
                    for (std::size_t index = 0;
                         index < results.size(); ++index) {
                        if (results[index].status != CheckStatus::Passed) {
                            retry.push_back(checks[index]);
                        }
                    }
                    checks = std::move(retry);
                    rerun = true;
                    break;
                }
                saveReport(results);
            }
            if (rerun) {
                continue;
            }
            return;
        }
    }

    void showDetails(const std::vector<CheckResult>& results) {
        terminal_.suspend();
        std::cout << "\n";
        printHeader(terminal_.styled());
        std::cout
            << "TECHNICAL DETAILS\n"
            << "Scroll to review the complete captured output.\n\n";
        bool printed{};
        for (const auto& result : results) {
            if (result.status == CheckStatus::Passed) continue;
            printed = true;
            std::cout << "[" << statusText(result.status) << "] "
                      << result.check.displayName << "\n";
            std::cout << (result.details.empty()
                    ? "No additional output was provided."
                    : result.details)
                      << "\n\n";
        }
        if (!printed) {
            std::cout << "All checks passed; there are no errors to show.\n";
        }
        std::cout << terminal_.continuePrompt() << "\n" << std::flush;
        terminal_.waitForKey();
        terminal_.resume();
    }

    void saveReport(const std::vector<CheckResult>& results) {
        const auto now = std::chrono::system_clock::now();
        const std::time_t raw = std::chrono::system_clock::to_time_t(now);
        std::tm local{};
#ifdef _WIN32
        localtime_s(&local, &raw);
#else
        localtime_r(&raw, &local);
#endif
        std::ostringstream filename;
        filename << "lumen-report-" << std::put_time(&local, "%Y%m%d-%H%M%S")
                 << ".txt";
        const auto work = sourceRoot_ / "work";
        std::error_code error;
        std::filesystem::create_directories(work, error);
        const auto path = work / filename.str();
        std::ofstream output(path);
        if (output) output << renderTextReport(results);
        const bool saved = output.good();
        output.close();
        if (saved) {
            showStateMessage(
                ActivityState::Done,
                "Report saved",
                pathArgument(path),
                "Share this file with anyone helping investigate a check.");
        } else {
            std::string reason = error
                ? error.message()
                : "The destination could not be written.";
            showStateMessage(
                ActivityState::NeedsAttention,
                "Report could not be saved",
                "Reason: " + reason,
                "Check that the project work folder is writable, then try "
                "again.");
        }
    }

    void chooseTests() {
        const std::vector<CheckSpec> available = allChecks();
        if (available.empty()) return;
        if (!terminal_.fancy()) {
            terminal_.clear();
            printHeader(false);
            std::vector<SelectionItem> items;
            items.reserve(available.size());
            for (std::size_t index = 0; index < available.size(); ++index) {
                items.push_back({
                    available[index].entry.displayName + "  ["
                        + available[index].entry.suite + "]",
                    {}});
            }
            std::cout << renderSelectionMenu(
                "Choose Tests\nEnter numbers separated by commas, or type "
                "'all'.",
                items, -1, false, {});
            std::cout << "\nSelection: " << std::flush;
            std::string selection;
            if (!std::getline(std::cin, selection)) return;
            std::vector<CheckSpec> selected;
            if (lower(trim(selection)) == "all") {
                selected = available;
            } else {
                std::istringstream values(selection);
                std::string value;
                while (std::getline(values, value, ',')) {
                    try {
                        const int index = std::stoi(trim(value));
                        if (index >= 1
                            && index <= static_cast<int>(available.size())) {
                            selected.push_back(
                                available[static_cast<std::size_t>(index - 1)]);
                        }
                    } catch (const std::exception&) {
                    }
                }
            }
            if (selected.empty()) {
                showStateMessage(
                    ActivityState::NeedsAttention,
                    "No checks were selected",
                    "No valid check numbers were found in that selection.",
                    "Return to Choose Tests and enter numbers such as 1,3,5, "
                    "or type all.");
                return;
            }
            runChecks(std::move(selected));
            return;
        }

        std::vector<bool> selected(available.size(), false);
        std::size_t active{};
        std::string selectionNotice;
        while (true) {
            std::vector<SelectionItem> items;
            items.reserve(available.size());
            std::size_t selectedCount{};
            for (std::size_t index = 0; index < available.size(); ++index) {
                if (selected[index]) ++selectedCount;
                items.push_back({
                    std::string(selected[index] ? "[x] " : "[ ] ")
                        + available[index].entry.displayName + "  ["
                        + available[index].entry.suite + "]",
                    selected[index]
                        ? "Included in the next run."
                        : "Not included in the next run."});
            }
            const std::string status = selectionNotice.empty()
                ? std::to_string(selectedCount) + " of "
                    + std::to_string(available.size()) + " selected."
                : "! " + selectionNotice;
            const std::size_t rows = terminal_.rows();
            const std::size_t maximumVisible = std::clamp<std::size_t>(
                rows > 13 ? rows - 13 : 3, 3, 12);
            terminal_.present(
                renderHeader(terminal_.styled())
                + renderSelectionMenu(
                    "Choose Tests\n"
                    "The > marker is focus; [x] means selected.\n"
                    "Status: " + status,
                    items, static_cast<int>(active),
                    terminal_.styled(),
                    "Up/Down move   Space toggle   A all   "
                    "Enter run   Esc back",
                    maximumVisible));
            const Key key = terminal_.readKey();
            if (key.kind == KeyKind::Up) {
                active = (active + available.size() - 1) % available.size();
            } else if (key.kind == KeyKind::Down) {
                active = (active + 1) % available.size();
            } else if (key.kind == KeyKind::Space) {
                selected[active] = !selected[active];
                selectionNotice.clear();
            } else if (key.kind == KeyKind::Character
                       && std::tolower(static_cast<unsigned char>(
                              key.character)) == 'a') {
                const bool allSelected =
                    std::all_of(selected.begin(), selected.end(),
                                [](bool value) { return value; });
                std::fill(selected.begin(), selected.end(), !allSelected);
                selectionNotice.clear();
            } else if (key.kind == KeyKind::Enter) {
                std::vector<CheckSpec> checks;
                for (std::size_t index = 0; index < available.size(); ++index) {
                    if (selected[index]) checks.push_back(available[index]);
                }
                if (checks.empty()) {
                    selectionNotice =
                        "Select at least one check before starting.";
                    continue;
                }
                runChecks(std::move(checks));
                return;
            } else if (key.kind == KeyKind::Escape
                       || key.kind == KeyKind::EndOfInput) {
                return;
            }
        }
    }

    void openGuide() {
        if (guideRunning()) {
            const int action = chooseMenu(
                terminal_, "Guide is running\n\n"
                    + guideUrl_.value_or("Address is becoming available."),
                {
                    {"Reopen Browser",
                     "Open the current guide address again.", 'o'},
                    {"Refresh Guide",
                     "Rebuild the reviewed files and restart the preview.", 'r'},
                    {"Stop Guide",
                     "Close the private preview while keeping the CLI open.", 's'},
                    {"Back", "Return to the project command center.", 'b'},
                });
            if (action == 0 && guideUrl_) {
                if (!openUrl(*guideUrl_)) {
                    guideNotice_ =
                        "Browser handoff failed; copy the visible URL.";
                }
                return;
            }
            if (action == 2) {
                stopGuide();
                guideNotice_ = "Guide stopped safely.";
                return;
            }
            if (action != 1) return;
            stopGuide();
        }
        startGuideInBackground();
    }

    void startGuideInBackground() {
        totalSteps_ = 2;
        activeStep_ = 0;
        auto npm = refreshAndFindExecutable("npm");
        if (!npm) {
            const GuidedInstallResult installation =
                installMissingDependency(
                    DependencyId::NodeJs, "Node.js and npm", "npm",
                    nodeSetupUrl);
            if (installation.status == GuidedInstallStatus::Declined) {
                showStateMessage(
                    ActivityState::Cancelled,
                    "The guide was not opened",
                    "Node.js setup was skipped. No changes were made.",
                    "Choose Guide whenever you are ready.");
                return;
            }
            if (installation.status != GuidedInstallStatus::Installed) return;
            npm = refreshAndFindExecutable("npm");
        }
        const auto node = refreshAndFindExecutable("node");
        if (!npm || !node) {
            showStateMessage(
                ActivityState::NeedsAttention,
                "Node.js is still needed",
                "Lumen could not locate both Node.js and npm after "
                "refreshing this console.",
                "Finish Node.js setup, then choose Guide again.");
            return;
        }

        const std::filesystem::path guideRoot = sourceRoot_ / "guide-site";
        const std::filesystem::path serverScript =
            guideRoot / "scripts/serve.mjs";
        if (!std::filesystem::is_regular_file(guideRoot / "package.json")
            || !std::filesystem::is_regular_file(serverScript)) {
            showStateMessage(
                ActivityState::NeedsAttention,
                "The guide files are incomplete",
                "Lumen could not find the guide build or preview files.",
                "Restore guide-site, then choose Guide again.");
            return;
        }

        const ProcessResult build = runCapturedActivity(
            {pathArgument(*npm), "run", "build"}, guideRoot,
            "Preparing the visual guide", "npm run build",
            "Creating the latest local copy. Nothing is uploaded.");
        if (!build.launched || build.cancelled || build.exitCode != 0) {
            showStateMessage(
                build.cancelled
                    ? ActivityState::Cancelled
                    : ActivityState::NeedsAttention,
                build.cancelled
                    ? "Guide preparation was stopped"
                    : "The guide could not be prepared",
                processResultDetails("Guide preparation", build),
                "Review the reason above, then choose Guide to retry.");
            return;
        }

        activeStep_ = 1;
        ActivityView activity;
        activity.state = ActivityState::Running;
        activity.title = "Starting the visual guide";
        activity.command = "Private local preview";
        activity.detail =
            "Waiting for the loopback-only preview address.";
        activity.completedSteps = activeStep_;
        activity.totalSteps = totalSteps_;
        activity.cancellable = true;
        renderActivityFrame(activity, 0);

        guideProcess_ = std::make_unique<BackgroundProcess>();
        if (!guideProcess_->start(
                {
                    pathArgument(*node),
                    pathArgument(serverScript),
                    "dist",
                },
                guideRoot)) {
            const std::string error = guideProcess_->error();
            guideProcess_.reset();
            showStateMessage(
                ActivityState::NeedsAttention,
                "The guide could not start", error,
                "Choose Guide to try again.");
            return;
        }

        const auto started = Clock::now();
        auto lastRendered = started - std::chrono::seconds(1);
        std::size_t animationFrame{};
        while (guideProcess_->running()) {
            const auto now = Clock::now();
            const std::string output = guideProcess_->outputTail();
            guideUrl_ = guideSiteUrlFromOutput(output);
            if (guideUrl_) break;
            if (cancelRequested.load()
                || now - started > std::chrono::seconds(15)) {
                break;
            }
            activity.elapsedMs =
                std::chrono::duration_cast<std::chrono::milliseconds>(
                    now - started).count();
            activity.latestOutput = latestActivityLine(output);
            if (terminal_.fancy()
                && now - lastRendered > std::chrono::milliseconds(120)) {
                lastRendered = now;
                renderActivityFrame(activity, ++animationFrame);
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(40));
        }
        cancelRequested.store(false);

        if (!guideUrl_) {
            const std::string output = guideProcess_->outputTail();
            const auto exitCode = guideProcess_->exitCode();
            stopGuide();
            showStateMessage(
                ActivityState::NeedsAttention,
                "The guide could not start",
                !output.empty()
                    ? output
                    : exitCode
                    ? "The preview exited with code "
                        + std::to_string(*exitCode) + "."
                    : "The preview did not publish a local address in time.",
                "Choose Guide to retry; a free private port is selected "
                "automatically.");
            return;
        }

        const bool browserOpened = openUrl(*guideUrl_);
        guideNotice_ = browserOpened
            ? "Browser opened; preview remains available."
            : "Browser handoff failed; use the visible URL.";
        updateHeaderStatus();
    }

    void openGuideLegacy() {
        totalSteps_ = 2;
        activeStep_ = 0;
        auto npm = refreshAndFindExecutable("npm");
        if (!npm) {
            const GuidedInstallResult installation =
                installMissingDependency(
                    DependencyId::NodeJs, "Node.js and npm", "npm",
                    nodeSetupUrl);
            if (installation.status == GuidedInstallStatus::Declined) {
                showStateMessage(
                    ActivityState::Cancelled,
                    "The guide was not opened",
                    "Node.js setup was skipped. No changes were made.",
                    "Choose Open Guide whenever you are ready.");
                return;
            }
            if (installation.status != GuidedInstallStatus::Installed) {
                return;
            }
            npm = refreshAndFindExecutable("npm");
        }
        const auto node = refreshAndFindExecutable("node");
        if (!npm || !node) {
            showStateMessage(
                ActivityState::NeedsAttention,
                "Node.js is still needed",
                "Lumen could not locate both Node.js and npm after "
                "refreshing this console.",
                "Finish Node.js setup, then choose Open Guide again.");
            return;
        }

        const std::filesystem::path guideRoot =
            sourceRoot_ / "guide-site";
        const std::filesystem::path serverScript =
            guideRoot / "scripts/serve.mjs";
        if (!std::filesystem::is_regular_file(
                guideRoot / "package.json")
            || !std::filesystem::is_regular_file(serverScript)) {
            showStateMessage(
                ActivityState::NeedsAttention,
                "The guide files are incomplete",
                "Lumen could not find the guide build or preview files.",
                "Restore the guide-site folder, then choose Open Guide "
                "again.");
            return;
        }

        const ProcessResult build = runCapturedActivity(
            {pathArgument(*npm), "run", "build"}, guideRoot,
            "Preparing the visual guide", "npm run build",
            "Creating the latest local copy. Nothing is uploaded.");
        if (!build.launched || build.cancelled || build.exitCode != 0) {
            showStateMessage(
                build.cancelled
                    ? ActivityState::Cancelled
                    : ActivityState::NeedsAttention,
                build.cancelled
                    ? "Guide preparation was stopped"
                    : "The guide could not be prepared",
                processResultDetails("Guide preparation", build),
                build.cancelled
                    ? "Choose Open Guide to try again."
                    : "Review the reason above, then try again.");
            return;
        }

        activeStep_ = 1;
        ActivityView activity;
        activity.state = ActivityState::Running;
        activity.title = "Starting the visual guide";
        activity.command = "Private local preview";
        activity.detail =
            "Making the guide available only on this computer.";
        activity.completedSteps = activeStep_;
        activity.totalSteps = totalSteps_;
        activity.cancellable = true;

        std::optional<std::string> guideUrl;
        bool browserOpened{};
        bool stopRequested{};
        bool readyPrinted{};
        std::size_t animationFrame{};
        long long lastPlainBucket{-1};
        if (terminal_.fancy()) {
            renderActivityFrame(activity, animationFrame);
        } else {
            std::cout << "\n"
                      << renderActivityView(activity, 0, false)
                      << std::flush;
            lastPlainBucket = 0;
        }

        const auto progress = [&](const ProcessProgress& update) {
            bool visibleStateChanged{};
            activity.elapsedMs = update.elapsedMs;
            activity.latestOutput =
                latestActivityLine(update.outputTail);
            if (!guideUrl) {
                guideUrl = guideSiteUrlFromOutput(update.outputTail);
                if (guideUrl) {
                    browserOpened = openUrl(*guideUrl);
                    activity.state = ActivityState::Waiting;
                    activity.title = browserOpened
                        ? "The guide is open in your browser"
                        : "The guide is ready";
                    activity.command = *guideUrl;
                    activity.detail = browserOpened
                        ? "Explore the guide at your own pace. Press O to "
                          "open it again, or Q / Esc to close the local "
                          "preview and return."
                        : "The browser did not open automatically. Press O "
                          "to try again, or copy the address above. Press "
                          "Q / Esc to close the preview.";
                    activity.cancellable = false;
                    visibleStateChanged = true;
                }
            }

            const GuideKeyAction action = terminal_.guideAction();
            if (action == GuideKeyAction::OpenBrowser && guideUrl) {
                browserOpened = openUrl(*guideUrl);
                activity.title = browserOpened
                    ? "The guide is open in your browser"
                    : "The guide is ready";
                activity.detail = browserOpened
                    ? "The guide was opened again. Press O to reopen it, "
                      "or Q / Esc to close the local preview and return."
                    : "The browser still could not open automatically. "
                      "Copy the address above into any browser, or press "
                      "Q / Esc to return.";
                visibleStateChanged = true;
            } else if (action == GuideKeyAction::Stop) {
                stopRequested = true;
                cancelRequested.store(true);
                activity.state = ActivityState::Running;
                activity.title = "Closing the visual guide";
                activity.command.clear();
                activity.detail =
                    "Stopping the private local preview safely.";
                activity.cancellable = false;
                visibleStateChanged = true;
            }

            if (terminal_.fancy()) {
                if (guideActivityRefreshRequired(
                        activity.state, visibleStateChanged)) {
                    renderActivityFrame(activity, ++animationFrame);
                }
                return;
            }
            if (guideUrl && !readyPrinted) {
                readyPrinted = true;
                std::cout
                    << "\n[WAITING FOR YOU] The guide is ready at "
                    << *guideUrl << "\n"
                    << (browserOpened
                            ? "The browser was opened automatically. "
                            : "Copy this address into a browser. ")
                    << "Press Ctrl+C to close the guide and return.\n"
                    << std::flush;
            }
            const long long bucket = update.elapsedMs / 5000;
            if (bucket > lastPlainBucket) {
                lastPlainBucket = bucket;
                std::cout
                    << "[STILL RUNNING] Local guide preview — "
                    << update.elapsedMs / 1000 << "s elapsed\n"
                    << std::flush;
            }
        };

        const ProcessResult server = runner_.run(
            {
                pathArgument(*node),
                pathArgument(serverScript),
                "dist",
            },
            guideRoot, true, false, progress);
        const bool stoppedNormally =
            (stopRequested || (guideUrl && server.cancelled));
        cancelRequested.store(false);

        if (stoppedNormally) {
            showStateMessage(
                ActivityState::Done,
                "Guide closed",
                "The private local preview was stopped. Nothing remains "
                "running in the background.",
                "Return to the dashboard or open the guide again later.");
            return;
        }
        if (!guideUrl || !server.launched || server.exitCode != 0) {
            showStateMessage(
                server.cancelled
                    ? ActivityState::Cancelled
                    : ActivityState::NeedsAttention,
                server.cancelled
                    ? "Guide startup was stopped"
                    : "The guide could not start",
                processResultDetails("Local guide preview", server),
                "Choose Open Guide to try again. Lumen will select another "
                "private port automatically if the usual one is busy.");
            return;
        }
        showStateMessage(
            ActivityState::Done,
            "Guide preview finished",
            "The local guide server closed normally.",
            "Choose Open Guide to launch it again.");
    }
    [[nodiscard]] std::optional<std::filesystem::path> editorPath(
        const std::string& baseName) const {
#ifdef _WIN32
        const std::string filename = baseName + ".exe";
#else
        const std::string filename = baseName;
#endif
        for (const auto& directory :
             {executable_.parent_path(), buildRoot_}) {
            const auto candidate = directory / filename;
            if (std::filesystem::exists(candidate)) return candidate;
        }
        return std::nullopt;
    }

    void openEditor() {
        std::optional<std::filesystem::path> editor =
            editorPath("lumen_editor_native");
        const bool selectedNative = editor.has_value();
        if (!editor) editor = editorPath("lumen_editor");
        if (!editor) {
            showStateMessage(
                ActivityState::NeedsAttention,
                "The editor is not available",
                "This build does not contain the native or portable editor.",
                "Build the lumen_editor target, then choose Open Editor "
                "again.");
            return;
        }

        const auto launchEditor =
            [&](const std::filesystem::path& executable,
                const std::string& displayName) {
                terminal_.suspend();
                std::cout
                    << "\n[WAITING FOR YOU] Opening " << displayName << "\n"
                    << "The editor will appear in its own window. Close it "
                       "to return to LumenSight Console.\n"
                    << "Press Ctrl+C here to stop the editor process.\n"
                    << std::flush;
                long long heartbeatBucket{-1};
                const auto progress =
                    [&](const ProcessProgress& update) {
                        const long long bucket = update.elapsedMs / 15000;
                        if (bucket <= heartbeatBucket) return;
                        heartbeatBucket = bucket;
                        if (bucket == 0) return;
                        std::cout
                            << "[STILL OPEN] " << displayName << " — "
                            << update.elapsedMs / 1000 << "s elapsed";
                        if (update.cancelling) {
                            std::cout << " — stopping safely";
                        }
                        std::cout << "\n" << std::flush;
                    };
                ProcessResult result = runner_.run(
                    {pathArgument(executable)}, sourceRoot_, false, false,
                    progress);
                terminal_.resume();
                return result;
            };

        ProcessResult launched = launchEditor(
            *editor,
            selectedNative
                ? "the Light Engine editor"
                : "the portable Light Engine editor");
        if (launched.cancelled) {
            showStateMessage(
                ActivityState::Cancelled,
                "The editor was closed",
                "The editor process was stopped safely.",
                "Choose Open Editor whenever you want to return.");
            return;
        }
        if (launched.launched && launched.exitCode == 0) {
            return;
        }

        std::string failure = launched.launched
            ? "The editor closed with exit code "
                + std::to_string(launched.exitCode) + "."
            : "The editor could not be started. "
                + (launched.error.empty()
                       ? std::string{"No additional reason was provided."}
                       : launched.error);
        const auto portable = selectedNative
            ? editorPath("lumen_editor") : std::nullopt;
        if (portable
            && askYesNo(
                terminal_, "Open the portable editor instead?",
                failure
                    + " The portable editor is available as a fallback.")) {
            launched = launchEditor(
                *portable, "the portable Light Engine editor");
            if (launched.launched && launched.exitCode == 0) return;
            if (launched.cancelled) {
                showStateMessage(
                    ActivityState::Cancelled,
                    "The portable editor was closed",
                    "The editor process was stopped safely.");
                return;
            }
            failure = launched.launched
                ? "The portable editor closed with exit code "
                    + std::to_string(launched.exitCode) + "."
                : "The portable editor could not be started. "
                    + launched.error;
        }
        showStateMessage(
            ActivityState::NeedsAttention,
            "The editor could not stay open",
            failure,
            "Rebuild the editor target or open Technical Details from the "
            "build system.");
    }

    void showHelp() {
        terminal_.clear();
        printHeader(terminal_.styled());
        std::cout
            << "Quick Check\n"
            << "  Confirms the compiled engine, world model, demonstrations, "
               "and this console work.\n\n"
            << "Scenario Tests\n"
            << "  Replays deterministic room, camera, person, door, mirror, "
               "and lighting requirements.\n\n"
            << "Run Everything\n"
            << "  Adds the operator guide and Flutter mobile app checks. If a "
               "tool is missing,\n"
            << "  Lumen shows which package managers are installed and can "
               "install the tool\n"
            << "  after showing the exact command and asking permission.\n\n"
            << "  Required Windows administrator access is requested through "
               "the normal security\n"
            << "  prompt. Download progress remains visible, and a failed "
               "install shows its reason.\n\n"
            << "Activity states\n"
            << "  RUNNING shows an animated heartbeat, elapsed time, the "
               "current step, and recent\n"
            << "  output. WAITING FOR YOU means a browser, installer, or "
               "editor may need you.\n"
            << "  DONE, NEEDS ATTENTION, and CANCELLED always explain what "
               "happened and what\n"
            << "  to do next. Ctrl+C safely cancels an active command.\n\n"
            << "Open Editor\n"
            << "  Opens the graphical desktop editor when available, otherwise "
               "the command-line editor.\n\n"
            << "Open Guide\n"
            << "  Builds the latest illustrated guide, opens it privately in "
               "your browser, and\n"
            << "  keeps its address visible. Press O to reopen the browser or "
               "Q / Esc to close\n"
            << "  the preview and return; nothing is left running afterward.\n\n"
            << "A failed check does not change your project. Open Technical "
               "Details or save a\n"
            << "report if someone helping you needs more information.\n\n"
            << terminal_.continuePrompt() << "\n" << std::flush;
        terminal_.waitForKey();
    }

    Terminal terminal_;
    ProcessRunner runner_;
    std::filesystem::path executable_;
    std::filesystem::path buildRoot_;
    std::filesystem::path sourceRoot_;
    std::string configuration_;
    std::vector<CatalogEntry> catalog_;
    std::unique_ptr<BackgroundProcess> guideProcess_;
    std::optional<std::string> guideUrl_;
    std::string guideNotice_;
    std::size_t activeStep_{};
    std::size_t totalSteps_{};
};

} // namespace

bool wildcardMatch(const std::string& pattern, const std::string& value) {
    std::size_t patternIndex{};
    std::size_t valueIndex{};
    std::size_t star = std::string::npos;
    std::size_t retry{};
    while (valueIndex < value.size()) {
        if (patternIndex < pattern.size()
            && (pattern[patternIndex] == '?'
                || pattern[patternIndex] == value[valueIndex])) {
            ++patternIndex;
            ++valueIndex;
        } else if (patternIndex < pattern.size()
                   && pattern[patternIndex] == '*') {
            star = patternIndex++;
            retry = valueIndex;
        } else if (star != std::string::npos) {
            patternIndex = star + 1;
            valueIndex = ++retry;
        } else {
            return false;
        }
    }
    while (patternIndex < pattern.size() && pattern[patternIndex] == '*') {
        ++patternIndex;
    }
    return patternIndex == pattern.size();
}

std::vector<CatalogEntry> loadCatalog(const std::filesystem::path& path) {
    std::ifstream input(path);
    if (!input) return {};
    std::vector<CatalogEntry> result;
    std::string line;
    while (std::getline(input, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (trim(line).empty()) continue;
        const std::size_t first = line.find('\t');
        const std::size_t second =
            first == std::string::npos ? first : line.find('\t', first + 1);
        if (first == std::string::npos || second == std::string::npos) {
            continue;
        }
        CatalogEntry entry{
            trim(line.substr(0, first)),
            trim(line.substr(first + 1, second - first - 1)),
            trim(line.substr(second + 1)),
        };
        if (!entry.name.empty() && !entry.suite.empty()) {
            if (entry.displayName.empty()) entry.displayName = entry.name;
            result.push_back(std::move(entry));
        }
    }
    return result;
}

std::string statusText(CheckStatus status) {
    switch (status) {
    case CheckStatus::Passed: return "PASS";
    case CheckStatus::Failed: return "FAIL";
    case CheckStatus::Incomplete: return "INCOMPLETE";
    case CheckStatus::Cancelled: return "CANCELLED";
    }
    return "UNKNOWN";
}

std::string renderTextReport(const std::vector<CheckResult>& results) {
    std::ostringstream output;
    output << "LumenSight Console report\n\n";
    int passed{};
    int failed{};
    int incomplete{};
    int cancelled{};
    for (const auto& result : results) {
        output << "[" << statusText(result.status) << "] "
               << result.check.displayName << " (" << result.durationMs
               << " ms)\n";
        if (!result.details.empty()) output << result.details << '\n';
        output << '\n';
        switch (result.status) {
        case CheckStatus::Passed: ++passed; break;
        case CheckStatus::Failed: ++failed; break;
        case CheckStatus::Incomplete: ++incomplete; break;
        case CheckStatus::Cancelled: ++cancelled; break;
        }
    }
    output << "Summary: " << passed << " passed, " << failed << " failed, "
           << incomplete << " incomplete, " << cancelled << " cancelled.\n";
    return output.str();
}

std::vector<PackageManagerInfo> packageManagerCatalog(
    DependencyId dependency, HostPlatform platform) {
    if (platform == HostPlatform::Windows) {
        if (dependency == DependencyId::Flutter) {
            return {
                {"winget", "WinGet", "winget", "", {}, false,
                 "WinGet community catalog"},
                {"chocolatey", "Chocolatey", "choco", "Flutter SDK",
                 {{"choco", "install", "flutter", "-y"}},
                 true, "Chocolatey Community Repository"},
                {"scoop", "Scoop", "scoop", "Flutter SDK",
                 {{"scoop", "bucket", "add", "extras"},
                  {"scoop", "install", "extras/flutter"}},
                 false, "Scoop Extras community bucket"},
            };
        }
        return {
            {"winget", "WinGet", "winget", "Node.js LTS",
             {{"winget", "install", "--exact", "--id",
               "OpenJS.NodeJS.LTS", "--source", "winget",
               "--accept-source-agreements",
               "--accept-package-agreements"}},
             false, "WinGet community catalog"},
            {"chocolatey", "Chocolatey", "choco", "Node.js LTS",
             {{"choco", "install", "nodejs-lts", "-y"}},
             true, "Chocolatey Community Repository"},
            {"scoop", "Scoop", "scoop", "Node.js LTS",
             {{"scoop", "install", "nodejs-lts"}},
             false, "Scoop Main community bucket"},
        };
    }

    if (platform == HostPlatform::MacOS) {
        if (dependency == DependencyId::Flutter) {
            return {
                {"homebrew", "Homebrew", "brew", "Flutter SDK",
                 {{"brew", "install", "--cask", "flutter"}},
                 false, "Homebrew Cask repository"},
            };
        }
        return {
            {"homebrew", "Homebrew", "brew", "Node.js and npm",
             {{"brew", "install", "node"}},
             false, "Homebrew formula repository"},
        };
    }

    if (dependency == DependencyId::Flutter) {
        return {
            {"snap", "Snap", "snap", "Flutter SDK",
             {{"sudo", "snap", "install", "flutter", "--classic"}},
             true, "Flutter Team's verified Snap package"},
        };
    }
    return {
        {"apt", "APT", "apt-get", "Node.js and npm",
         {{"sudo", "apt-get", "update"},
          {"sudo", "apt-get", "install", "-y", "nodejs", "npm"}},
         true, "your operating system's APT repository"},
        {"dnf", "DNF", "dnf", "Node.js and npm",
         {{"sudo", "dnf", "install", "-y", "nodejs", "npm"}},
         true, "your operating system's DNF repository"},
        {"pacman", "Pacman", "pacman", "Node.js LTS and npm",
         {{"sudo", "pacman", "-S", "--needed", "nodejs-lts-krypton", "npm"}},
         true, "the Arch Linux package repository"},
        {"zypper", "Zypper", "zypper", "Node.js 24 and npm",
         {{"sudo", "zypper", "install", "-y", "nodejs24", "npm24"}},
         true, "the openSUSE package repository"},
        {"snap", "Snap", "snap", "Node.js and npm",
         {{"sudo", "snap", "install", "node", "--classic"}},
         true, "OpenJS Foundation's verified Snap package"},
        {"homebrew", "Homebrew", "brew", "Node.js and npm",
         {{"brew", "install", "node"}},
         false, "Homebrew formula repository"},
    };
}

std::string renderPackageManagerInventory(
    const std::vector<PackageManagerInfo>& managers,
    const std::vector<std::string>& installedManagerIds) {
    std::ostringstream output;
    output << "Package managers on this computer:\n";
    for (const auto& manager : managers) {
        const bool installed =
            std::find(
                installedManagerIds.begin(), installedManagerIds.end(),
                manager.id)
            != installedManagerIds.end();
        output << "  - " << manager.displayName << ": "
               << (installed ? "installed" : "not installed");
        if (manager.installCommands.empty()) {
            output << " (no package for this dependency)";
        }
        output << '\n';
    }
    return output.str();
}

std::string renderSelectionMenu(
    const std::string& title,
    const std::vector<SelectionItem>& items,
    int selected,
    bool useAnsi,
    const std::string& controls,
    std::size_t maximumVisibleItems) {
    constexpr std::string_view reset = "\x1b[0m";
    constexpr std::string_view accent = "\x1b[38;5;173m";
    constexpr std::string_view bold = "\x1b[1m";
    constexpr std::string_view dim = "\x1b[2m";
    constexpr std::string_view selectedStyle = "\x1b[1;7m";

    std::ostringstream output;
    if (useAnsi) {
        const std::size_t firstBreak = title.find('\n');
        const std::string firstLine = title.substr(0, firstBreak);
        output << bold << firstLine << reset << '\n';
        if (firstBreak != std::string::npos) {
            output << title.substr(firstBreak + 1);
            if (title.back() != '\n') output << '\n';
        }
    } else {
        output << title << '\n';
    }
    output << '\n';

    std::size_t firstVisible{};
    std::size_t visibleCount = items.size();
    if (selected >= 0 && maximumVisibleItems > 0
        && items.size() > maximumVisibleItems) {
        visibleCount = maximumVisibleItems;
        const std::size_t focused = std::min(
            static_cast<std::size_t>(selected), items.size() - 1);
        const std::size_t half = visibleCount / 2;
        firstVisible = focused > half ? focused - half : 0;
        firstVisible = std::min(firstVisible, items.size() - visibleCount);
        if (useAnsi) output << dim;
        output << "  Showing " << firstVisible + 1 << '-'
               << firstVisible + visibleCount << " of " << items.size();
        if (useAnsi) output << reset;
        output << '\n';
    }

    const std::size_t lastVisible = firstVisible + visibleCount;
    for (std::size_t index = firstVisible; index < lastVisible; ++index) {
        const bool active = static_cast<int>(index) == selected;
        const std::string number = std::to_string(index + 1);
        if (active) {
            if (useAnsi) {
                output << accent << "  >" << reset << ' '
                       << selectedStyle << "  " << number << "  "
                       << items[index].label << "  " << reset << '\n';
            } else {
                output << "  > [ " << number << "  "
                       << items[index].label << " ]\n";
            }
            continue;
        }

        if (selected < 0) {
            output << "  [" << number << "] " << items[index].label;
            if (!items[index].description.empty()) {
                output << "\n      " << items[index].description;
            }
            output << '\n';
        } else if (useAnsi) {
            output << dim << "    " << number << reset << "  "
                   << items[index].label << '\n';
        } else {
            output << "    " << number << "  " << items[index].label << '\n';
        }
    }

    if (selected >= 0 && !items.empty()) {
        const std::size_t focused = std::min(
            static_cast<std::size_t>(selected), items.size() - 1);
        output << '\n';
        if (useAnsi) {
            output << accent << "  |" << reset << ' ' << dim;
        } else {
            output << "    | ";
        }
        output << (items[focused].description.empty()
                ? "No additional details."
                : items[focused].description);
        if (useAnsi) output << reset;
        output << '\n';
    }

    if (!controls.empty()) {
        output << '\n';
        if (useAnsi) {
            output << dim << controls << reset << '\n';
        } else {
            output << controls << '\n';
        }
    }
    return output.str();
}

std::string renderTerminalUpdate(const std::string& frame) {
    std::string content = frame;
    while (!content.empty()
           && (content.back() == '\n' || content.back() == '\r')) {
        content.pop_back();
    }
    return "\x1b[?2026h\x1b[H" + content
        + "\x1b[J\x1b[?2026l";
}

std::string latestActivityLine(
    const std::string& processOutput,
    std::size_t maximumLength) {
    std::string cleaned;
    cleaned.reserve(processOutput.size());
    int escapeState{};
    for (std::size_t index = 0; index < processOutput.size(); ++index) {
        const unsigned char character =
            static_cast<unsigned char>(processOutput[index]);
        if (escapeState == 1) {
            escapeState = character == '[' ? 2 : 0;
            continue;
        }
        if (escapeState == 2) {
            if (character >= 0x40 && character <= 0x7e) {
                escapeState = 0;
            }
            continue;
        }
        if (character == 0x1b) {
            escapeState = 1;
            continue;
        }
        if (character == '\r') {
            cleaned.push_back('\n');
        } else if (character == '\n' || character == '\t'
                   || character >= 0x20) {
            cleaned.push_back(static_cast<char>(character));
        }
    }

    std::istringstream lines(cleaned);
    std::string line;
    std::string latest;
    while (std::getline(lines, line)) {
        line = trim(std::move(line));
        if (!line.empty()) latest = std::move(line);
    }
    if (maximumLength == 0) return {};
    if (latest.size() > maximumLength) {
        if (maximumLength <= 3) return latest.substr(0, maximumLength);
        latest.resize(maximumLength - 3);
        latest += "...";
    }
    return latest;
}

std::optional<std::string> guideSiteUrlFromOutput(
    const std::string& processOutput) {
    constexpr std::string_view marker = "LUMEN_GUIDE_READY ";
    const std::size_t markerPosition = processOutput.rfind(marker);
    if (markerPosition == std::string::npos) return std::nullopt;
    const std::size_t urlStart = markerPosition + marker.size();
    const std::size_t urlEnd =
        processOutput.find_first_of(" \t\r\n", urlStart);
    const std::string url = processOutput.substr(
        urlStart,
        urlEnd == std::string::npos
            ? std::string::npos : urlEnd - urlStart);
    constexpr std::string_view localPrefix = "http://127.0.0.1:";
    if (url.rfind(localPrefix, 0) != 0) return std::nullopt;
    const std::string port = url.substr(localPrefix.size());
    if (port.empty() || port.size() > 5
        || !std::all_of(
            port.begin(), port.end(),
            [](unsigned char character) {
                return std::isdigit(character) != 0;
            })) {
        return std::nullopt;
    }
    const int numericPort = std::stoi(port);
    if (numericPort < 1 || numericPort > 65535) return std::nullopt;
    return url;
}

bool guideActivityRefreshRequired(
    ActivityState state,
    bool visibleStateChanged) {
    return state != ActivityState::Waiting || visibleStateChanged;
}

std::string renderActivityView(
    const ActivityView& activity,
    std::size_t animationFrame,
    bool useAnsi) {
    constexpr std::array<char, 4> spinner{'|', '/', '-', '\\'};
    const char* label = "RUNNING";
    switch (activity.state) {
    case ActivityState::Running: label = "RUNNING"; break;
    case ActivityState::Waiting: label = "WAITING FOR YOU"; break;
    case ActivityState::Done: label = "DONE"; break;
    case ActivityState::NeedsAttention: label = "NEEDS ATTENTION"; break;
    case ActivityState::Cancelled: label = "CANCELLED"; break;
    }

    const long long totalSeconds =
        std::max<long long>(0, activity.elapsedMs) / 1000;
    std::ostringstream elapsed;
    elapsed << std::setfill('0') << std::setw(2) << totalSeconds / 60
            << ':' << std::setw(2) << totalSeconds % 60;

    constexpr std::string_view reset = "\x1b[0m";
    constexpr std::string_view accent = "\x1b[38;5;173m";
    constexpr std::string_view bold = "\x1b[1m";
    constexpr std::string_view dim = "\x1b[2m";
    std::ostringstream output;
    if (useAnsi) output << accent;
    char marker = spinner[animationFrame % spinner.size()];
    if (activity.state == ActivityState::Waiting
        && !activity.cancellable) {
        marker = '>';
    }
    if (activity.state == ActivityState::Done) marker = '+';
    if (activity.state == ActivityState::NeedsAttention) marker = '!';
    if (activity.state == ActivityState::Cancelled) marker = 'x';
    output << marker << ' ' << label;
    if (useAnsi) output << reset;
    output << "  ";
    if (useAnsi) output << bold;
    output << activity.title;
    if (useAnsi) output << reset;
    output << '\n';

    if (!activity.command.empty()) {
        output << "  ";
        if (useAnsi) output << dim;
        output << activity.command;
        if (useAnsi) output << reset;
        output << '\n';
    }
    if (!activity.detail.empty()) {
        output << "\n  " << activity.detail << '\n';
    }
    const bool showTiming =
        activity.state == ActivityState::Running
        || (activity.state == ActivityState::Waiting
            && activity.cancellable)
        || activity.elapsedMs > 0 || activity.totalSteps > 0;
    if (showTiming) {
        output << "\n  " << elapsed.str() << " elapsed";
        if (activity.totalSteps > 0) {
            output << "  |  Step "
                   << std::min(
                          activity.completedSteps + 1,
                          activity.totalSteps)
                   << " of " << activity.totalSteps;
        }
        output << '\n';
    }
    if (!activity.latestOutput.empty()) {
        output << "  Latest: " << activity.latestOutput << '\n';
    } else if (activity.state == ActivityState::Running) {
        output << "  The process is active; output is being captured.\n";
    }
    if (activity.cancellable
        && (activity.state == ActivityState::Running
            || activity.state == ActivityState::Waiting)) {
        output << "\n  Ctrl+C cancels this step safely.\n";
    }
    return output.str();
}

std::string renderWorkspaceStatus(
    bool managedBuild,
    const std::string& configuration,
    const std::optional<std::string>& guideUrl,
    const std::string& notice) {
    std::ostringstream status;
    status << (managedBuild ? "+ BUILD READY" : "! LEGACY BUILD")
           << "  |  "
           << (configuration.empty() ? "Default" : configuration);
    if (guideUrl) {
        status << "  |  + GUIDE RUNNING  " << *guideUrl;
    } else {
        status << "  |  GUIDE STOPPED";
        if (!notice.empty()) status << " - " << notice;
    }
    return status.str();
}

std::string summarizeInstallFailure(
    const std::string& installerOutput,
    const std::string& launchError,
    int exitCode) {
    std::ostringstream summary;
    if (!launchError.empty()) {
        summary << "Reason: " << launchError;
        if (exitCode != 2) {
            summary << "\nInstaller exit code: " << exitCode << '.';
        }
        return summary.str();
    }

    struct Candidate {
        int priority{};
        std::size_t order{};
        std::string text;
    };
    std::vector<Candidate> candidates;
    bool permissionIssue{};
    bool lockIssue{};
    bool networkIssue{};
    bool packageMissing{};
    std::istringstream lines(installerOutput);
    std::string line;
    std::size_t order{};
    while (std::getline(lines, line)) {
        ++order;
        if (!line.empty() && line.back() == '\r') line.pop_back();
        line = trim(std::move(line));
        if (line.empty()) continue;
        const std::string normalized = lower(line);
        permissionIssue = permissionIssue
            || normalized.find("access to the path") != std::string::npos
            || normalized.find("unauthorizedaccess") != std::string::npos
            || normalized.find("access is denied") != std::string::npos
            || normalized.find("not running from an elevated")
                != std::string::npos;
        lockIssue = lockIssue
            || normalized.find("unable to obtain lock") != std::string::npos
            || normalized.find("lock file") != std::string::npos;
        networkIssue = networkIssue
            || normalized.find("unable to connect") != std::string::npos
            || normalized.find("timed out") != std::string::npos
            || normalized.find("tls") != std::string::npos
            || normalized.find("download failed") != std::string::npos;
        packageMissing = packageMissing
            || normalized.find("package was not found") != std::string::npos
            || normalized.find("could not find a version")
                != std::string::npos;
        if (normalized.rfind("at ", 0) == 0
            || normalized.find("[debug]") != std::string::npos
            || normalized.find("retrying after") != std::string::npos) {
            continue;
        }
        const std::size_t logPrefix = line.find("] - ");
        if (logPrefix != std::string::npos) {
            line = trim(line.substr(logPrefix + 4));
        }
        if (line.size() > 280) {
            line.resize(277);
            line += "...";
        }

        const std::string searchable = lower(line);
        int priority{};
        if (searchable.find("unable to obtain lock") != std::string::npos
            || searchable.find("access to the path") != std::string::npos
            || searchable.find("unauthorizedaccess") != std::string::npos
            || searchable.find("permission") != std::string::npos
            || searchable.find("administrator") != std::string::npos) {
            priority = 4;
        } else if (searchable.find("not successful") != std::string::npos
                   || searchable.find("not installed") != std::string::npos
                   || searchable.find("cannot create") != std::string::npos) {
            priority = 3;
        } else if (searchable.find("error") != std::string::npos
                   || searchable.find("failed") != std::string::npos
                   || searchable.find("unable") != std::string::npos) {
            priority = 2;
        } else if (searchable.find("timeout") != std::string::npos
                   || searchable.find("invalid") != std::string::npos) {
            priority = 1;
        }
        if (priority == 0) continue;
        const bool duplicate = std::any_of(
            candidates.begin(), candidates.end(),
            [&line](const Candidate& candidate) {
                return candidate.text == line;
            });
        if (!duplicate) {
            candidates.push_back({priority, order, std::move(line)});
        }
    }
    std::stable_sort(
        candidates.begin(), candidates.end(),
        [](const Candidate& left, const Candidate& right) {
            if (left.priority != right.priority) {
                return left.priority > right.priority;
            }
            return left.order > right.order;
        });

    if (permissionIssue) {
        summary
            << "Reason: the installer could not write to a protected system "
               "location. Administrator permission or folder access was "
               "unavailable.";
    } else if (lockIssue) {
        summary
            << "Reason: the package manager could not obtain its install "
               "lock. Another package operation may still be running, or an "
               "earlier attempt may have left a stale lock.";
    } else if (networkIssue) {
        summary
            << "Reason: the package download could not complete because of a "
               "network, TLS, or timeout error.";
    } else if (packageMissing) {
        summary
            << "Reason: the requested package or version was not available "
               "from the configured source.";
    } else {
        summary
            << "Reason: the installer exited before reporting a specific "
               "cause.";
    }
    if (!candidates.empty()) {
        summary << "\nDetails:";
        const std::size_t count =
            std::min<std::size_t>(3, candidates.size());
        for (std::size_t index = 0; index < count; ++index) {
            summary << "\n  - " << candidates[index].text;
        }
    }
    summary << "\nInstaller exit code: " << exitCode << '.';
    return summary.str();
}

bool shouldRequestAdministrator(
    bool needsAdministrator,
    bool alreadyElevated) {
    return needsAdministrator && !alreadyElevated;
}

std::string mergeSearchPathValues(
    const std::vector<std::string>& values,
    char separator,
    bool caseInsensitive) {
    std::vector<std::string> entries;
    std::vector<std::string> comparisons;
    for (const auto& value : values) {
        std::istringstream paths(value);
        std::string entry;
        while (std::getline(paths, entry, separator)) {
            entry = trim(std::move(entry));
            if (entry.size() >= 2 && entry.front() == '"'
                && entry.back() == '"') {
                entry = entry.substr(1, entry.size() - 2);
            }
            if (entry.empty()) continue;
            std::string comparison = entry;
            std::replace(
                comparison.begin(), comparison.end(), '\\', '/');
            while (comparison.size() > 1 && comparison.back() == '/') {
                comparison.pop_back();
            }
            if (caseInsensitive) comparison = lower(std::move(comparison));
            if (std::find(
                    comparisons.begin(), comparisons.end(), comparison)
                != comparisons.end()) {
                continue;
            }
            comparisons.push_back(std::move(comparison));
            entries.push_back(std::move(entry));
        }
    }

    std::ostringstream merged;
    for (std::size_t index = 0; index < entries.size(); ++index) {
        if (index != 0) merged << separator;
        merged << entries[index];
    }
    return merged.str();
}

int runInteractiveConsole() {
    Application application;
    return application.run();
}

int runConsoleCommand(const std::string& command) {
    const std::filesystem::path executable = currentExecutablePath();
    const std::filesystem::path buildRoot = findBuildRoot(executable);
    const std::filesystem::path sourceRoot =
        std::filesystem::path(LUMEN_SOURCE_DIR);
    const std::string configuration = inferredConfiguration(executable);
    const bool managed = std::getenv("LUMEN_MANAGED_BUILD") != nullptr;

    if (command == "status" || command == "doctor") {
        std::cout
            << "LumenSight  PROJECT STATUS\n"
            << (managed ? "[READY] Managed build\n"
                        : "[ATTENTION] Legacy/direct build\n")
            << "Source: " << pathArgument(sourceRoot) << "\n"
            << "Build:  " << pathArgument(buildRoot) << "\n"
            << "Config: "
            << (configuration.empty() ? "default" : configuration) << "\n"
            << "CMake:  "
            << (findExecutable("cmake") ? "available" : "missing") << "\n"
            << "Git:    "
            << (findExecutable("git") ? "available" : "missing") << "\n"
            << "Node:   "
            << (findExecutable("node") ? "available" : "missing") << "\n";
        if (command == "doctor") {
            std::cout
                << "Native editor: "
                << (std::filesystem::exists(
#ifdef _WIN32
                        executable.parent_path() / "lumen_editor_native.exe")
#else
                        executable.parent_path() / "lumen_editor_native")
#endif
                        ? "ready" : "not present")
                << "\n"
                << "Activation: "
                << (std::getenv("LUMEN_ACTIVATION_SCRIPT")
                        ? std::getenv("LUMEN_ACTIVATION_SCRIPT")
                        : "not recorded")
                << "\n";
        }
        return managed ? 0 : 1;
    }

    const auto cmake = refreshAndFindExecutable("cmake");
    if (!cmake) {
        std::cerr
            << "lumen: CMake is missing. Launch through scripts/activate.ps1 "
               "or scripts/activate.sh.\n";
        return 2;
    }
    ProcessRunner runner;
    std::vector<std::string> buildCommand{
        pathArgument(*cmake), "--build", pathArgument(buildRoot)};
    if (!configuration.empty()) {
        buildCommand.insert(
            buildCommand.end(), {"--config", configuration});
    }
    buildCommand.insert(
        buildCommand.end(),
        {"--target", command == "verify" ? "lumen_checks" : "lumen_ready",
         "--parallel"});
    std::cout << "[CHECKING] Compiling only missing or stale work.\n";
    ProcessResult result =
        runner.run(buildCommand, sourceRoot, false);
    if (!result.launched || result.exitCode != 0) {
        std::cerr << "lumen: managed build failed";
        if (!result.error.empty()) std::cerr << ": " << result.error;
        std::cerr << "\n";
        return result.exitCode;
    }
    std::cout << "[READY] Managed build is current.\n";
    if (command == "build") return 0;

    std::vector<std::string> ctestCommand{
        std::string(LUMEN_CTEST_COMMAND),
        "--test-dir", pathArgument(buildRoot),
        "--output-on-failure"};
    if (!configuration.empty()) {
        ctestCommand.insert(
            ctestCommand.end(), {"-C", configuration});
    }
    std::cout << "[RUNNING] Native and scenario checks.\n";
    result = runner.run(ctestCommand, sourceRoot, false);
    if (!result.launched || result.exitCode != 0) return result.exitCode;

    if (const auto npm = refreshAndFindExecutable("npm")) {
        std::cout << "[RUNNING] Operator guide checks.\n";
        result = runner.run(
            {pathArgument(*npm), "test"},
            sourceRoot / "guide-site", false);
        if (!result.launched || result.exitCode != 0) return result.exitCode;
    } else {
        std::cout << "[INCOMPLETE] npm is unavailable; guide checks skipped.\n";
    }
    if (const auto flutter = refreshAndFindExecutable("flutter")) {
        std::cout << "[RUNNING] Mobile application checks.\n";
        result = runner.run(
            {pathArgument(*flutter), "test"},
            sourceRoot / "mobile", false);
        if (!result.launched || result.exitCode != 0) return result.exitCode;
    } else {
        std::cout
            << "[INCOMPLETE] Flutter is unavailable; mobile checks skipped.\n";
    }
    std::cout << "[READY] LumenSight verification passed.\n";
    return 0;
}

} // namespace lumen::console
