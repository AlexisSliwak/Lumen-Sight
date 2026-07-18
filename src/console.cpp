#include "lumen/console.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cctype>
#include <csignal>
#include <cstdlib>
#include <fstream>
#include <iomanip>
#include <iostream>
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
#include <shellapi.h>
#else
#include <cerrno>
#include <fcntl.h>
#include <limits.h>
#include <spawn.h>
#include <sys/select.h>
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

[[nodiscard]] std::optional<std::filesystem::path> findExecutable(
    const std::string& name) {
    const std::filesystem::path requested(name);
    if (requested.has_parent_path() && std::filesystem::exists(requested)) {
        return std::filesystem::absolute(requested);
    }
#ifdef _WIN32
    constexpr char separator = ';';
    const std::vector<std::string> extensions = requested.has_extension()
        ? std::vector<std::string>{""}
        : std::vector<std::string>{".exe", ".com", ".cmd", ".bat"};
#else
    constexpr char separator = ':';
    const std::vector<std::string> extensions{""};
#endif
    std::vector<std::filesystem::path> directories;
    const char* rawPath = std::getenv("PATH");
    if (rawPath != nullptr) {
        std::istringstream paths(rawPath);
        std::string directory;
        while (std::getline(paths, directory, separator)) {
            if (!directory.empty()) directories.emplace_back(directory);
        }
    }
#ifdef _WIN32
    const auto addEnvironmentDirectory =
        [&directories](const char* variable, const std::string& suffix) {
            const char* value = std::getenv(variable);
            if (value != nullptr && *value != '\0') {
                directories.push_back(
                    std::filesystem::path(value) / suffix);
            }
        };
    addEnvironmentDirectory("LOCALAPPDATA", "Microsoft/WindowsApps");
    addEnvironmentDirectory("USERPROFILE", "scoop/shims");
    addEnvironmentDirectory("ProgramFiles", "nodejs");
    const char* chocolatey = std::getenv("ChocolateyInstall");
    directories.push_back(
        chocolatey != nullptr && *chocolatey != '\0'
            ? std::filesystem::path(chocolatey) / "bin"
            : std::filesystem::path("C:/ProgramData/chocolatey/bin"));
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

struct ProcessResult {
    bool launched{};
    bool cancelled{};
    int exitCode{2};
    std::string output;
    std::string error;
};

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
#endif

class ProcessRunner {
public:
    [[nodiscard]] ProcessResult run(
        std::vector<std::string> arguments,
        const std::filesystem::path& workingDirectory,
        bool capture = true) const {
        ProcessResult result;
        if (arguments.empty()) {
            result.error = "No program was supplied.";
            return result;
        }
        const auto outputPath = temporaryFilePath();
#ifdef _WIN32
        const auto executable = findExecutable(arguments.front());
        if (!executable) {
            result.error = "Could not find " + arguments.front() + ".";
            return result;
        }
        arguments.front() = executable->string();
        const std::string extension = lower(executable->extension().string());
        const bool batch = extension == ".cmd" || extension == ".bat";

        std::wstring applicationName;
        std::wstring commandLine;
        if (batch) {
            const auto commandInterpreter = findExecutable("cmd.exe");
            if (!commandInterpreter) {
                result.error = "The Windows command interpreter is unavailable.";
                return result;
            }
            applicationName = commandInterpreter->wstring();
            commandLine = quoteWindows(applicationName) + L" /d /s /c \"";
            for (std::size_t index = 0; index < arguments.size(); ++index) {
                if (index != 0) commandLine.push_back(L' ');
                commandLine += quoteWindows(widen(arguments[index]));
            }
            commandLine.push_back(L'"');
        } else {
            applicationName = executable->wstring();
            for (const auto& argument : arguments) {
                if (!commandLine.empty()) commandLine.push_back(L' ');
                commandLine += quoteWindows(widen(argument));
            }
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
        const std::wstring working = workingDirectory.wstring();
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
            while (WaitForSingleObject(process.hProcess, 50) == WAIT_TIMEOUT) {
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
                std::this_thread::sleep_for(std::chrono::milliseconds(50));
            }
            if (WIFEXITED(status)) result.exitCode = WEXITSTATUS(status);
            else if (WIFSIGNALED(status)) result.exitCode = 128 + WTERMSIG(status);
        }
#endif
        if (capture) {
            result.output = readFileLimited(outputPath);
            std::error_code ignored;
            std::filesystem::remove(outputPath, ignored);
        }
        return result;
    }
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

    void clear() const {
        if (fancy_) {
            std::cout << "\x1b[2J\x1b[H";
        } else {
            std::cout << '\n';
        }
    }

    void suspend() {
        if (!active_) return;
#ifndef _WIN32
        if (hasOriginalInput_) {
            tcsetattr(STDIN_FILENO, TCSANOW, &originalInput_);
        }
#endif
        if (fancy_) std::cout << "\x1b[?25h\x1b[?1049l" << std::flush;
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
        std::cout << "\x1b[?1049h\x1b[?25l" << std::flush;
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
        if (fancy_) {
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

void printHeader(bool styled = false) {
    if (styled) {
        std::cout
            << "\x1b[1;38;5;173mLumenSight\x1b[0m"
            << "  \x1b[2mTEST CONSOLE\x1b[0m\n"
            << "\x1b[2mTest your project and open the spatial editor."
               "\x1b[0m\n\n";
        return;
    }
    std::cout
        << "LumenSight  TEST CONSOLE\n"
        << "Test your project and open the spatial editor.\n\n";
}

[[nodiscard]] int chooseMenu(
    Terminal& terminal,
    const std::string& title,
    const std::vector<MenuOption>& options,
    int initial = 0) {
    if (options.empty()) return -1;
    std::vector<SelectionItem> items;
    items.reserve(options.size());
    for (const auto& option : options) {
        items.push_back({option.label, option.description});
    }
    if (!terminal.fancy()) {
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
            return selected >= 1
                    && selected <= static_cast<int>(options.size())
                ? selected - 1
                : -1;
        } catch (const std::exception&) {
            return -1;
        }
    }

    int selected = std::clamp(
        initial, 0, static_cast<int>(options.size()) - 1);
    while (true) {
        terminal.clear();
        printHeader(terminal.styled());
        std::cout << renderSelectionMenu(
                         title, items, selected, terminal.styled(),
                         "Up/Down navigate   Enter select   "
                         "1-" + std::to_string(options.size())
                             + " shortcut   Esc back")
                  << std::flush;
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
    const pid_t child = fork();
    if (child == 0) {
        execlp(program, program, url.c_str(), static_cast<char*>(nullptr));
        _exit(127);
    }
    return child > 0;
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
        if (findExecutable("winget")) {
            return {{
                        {"winget", "install", "--exact", "--id",
                         "Chocolatey.Chocolatey", "--source", "winget",
                         "--accept-source-agreements",
                         "--accept-package-agreements"},
                    }, {}, "WinGet community catalog", true, false};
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
    RestartRequired,
};

struct GuidedInstallResult {
    GuidedInstallStatus status{GuidedInstallStatus::Declined};
    std::string details;
};

class Application {
public:
    Application()
        : executable_(currentExecutablePath()),
          buildRoot_(findBuildRoot(executable_)),
          sourceRoot_(std::filesystem::path(LUMEN_SOURCE_DIR)),
          configuration_(inferredConfiguration(executable_)) {
        catalog_ = loadCatalog(buildRoot_ / "lumen-tests.tsv");
    }

    int run() {
        std::signal(SIGINT, handleInterrupt);
        while (true) {
            cancelRequested.store(false);
            const int choice = chooseMenu(
                terminal_, "What would you like to do?", {
                    {"Run Everything",
                     "Check C++, scenarios, the operator guide, and the mobile app.",
                     'a'},
                    {"Quick Check",
                     "Run the fast unit, world, smoke, and console checks.",
                     'q'},
                    {"Scenario Tests",
                     "Run every executable spatial behavior requirement.",
                     's'},
                    {"Choose Tests",
                     "Select exactly which checks you want to run.",
                     'c'},
                    {"Open Editor",
                     "Open the best editor available on this computer.",
                     'e'},
                    {"Help",
                     "Learn what each check means and what to do if one fails.",
                     'h'},
                    {"Exit", "Close LumenSight Console.", 'x'},
                });
            switch (choice) {
            case 0: runChecks(allChecks()); break;
            case 1: runChecks(checksForSuite("quick")); break;
            case 2: runChecks(checksForSuite("scenario")); break;
            case 3: chooseTests(); break;
            case 4: openEditor(); break;
            case 5: showHelp(); break;
            case 6:
            case -1:
                terminal_.clear();
                std::cout << "Goodbye.\n";
                return 0;
            default: break;
            }
        }
    }

private:
    [[nodiscard]] ProcessResult runVisibleCommands(
        const std::vector<std::vector<std::string>>& commands,
        const std::string& heading) {
        terminal_.suspend();
        std::cout << "\n" << heading << "\n\n" << std::flush;
        ProcessResult latest;
        for (const auto& command : commands) {
            std::cout << "> " << displayCommand(command) << "\n" << std::flush;
            latest = runner_.run(command, sourceRoot_, false);
            if (!latest.launched || latest.cancelled
                || latest.exitCode != 0) {
                break;
            }
        }
        terminal_.resume();
        return latest;
    }

    [[nodiscard]] GuidedInstallResult installMissingDependency(
        DependencyId dependency, const std::string& dependencyName,
        const std::string& expectedExecutable,
        std::string_view manualSetupUrl) {
        const auto managers =
            packageManagerCatalog(dependency, currentPlatform());
        while (true) {
            std::vector<std::string> installedIds;
            std::vector<MenuOption> options;
            options.reserve(managers.size() + 2);
            for (const auto& manager : managers) {
                const bool installed =
                    findExecutable(manager.executable).has_value();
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
                    return {
                        GuidedInstallStatus::Failed,
                        "The official setup guide could not be opened."};
                }
                return {
                    GuidedInstallStatus::RestartRequired,
                    "Complete the official setup, then restart LumenSight "
                    "Console and run the check again."};
            }

            const auto& manager =
                managers[static_cast<std::size_t>(selected)];
            const bool installed =
                findExecutable(manager.executable).has_value();
            if (manager.installCommands.empty()) {
                terminal_.clear();
                printHeader(terminal_.styled());
                std::cout << manager.displayName << " cannot install "
                          << dependencyName << " directly.\n";
                if (manager.id == "winget"
                    && dependency == DependencyId::Flutter) {
                    std::cout
                        << "Flutter currently has no WinGet SDK package. "
                           "Choose Chocolatey or Scoop instead.\n";
                }
                std::cout << "\nPress any key to return.\n" << std::flush;
                terminal_.waitForKey();
                continue;
            }

            if (!installed) {
                const ManagerSetup setup = managerSetup(manager);
                if (setup.commands.empty() && setup.setupUrl.empty()) {
                    terminal_.clear();
                    printHeader(terminal_.styled());
                    std::cout
                        << manager.displayName
                        << " is part of the operating system and cannot be "
                           "installed safely by this console.\n\n"
                        << "Press any key to return.\n" << std::flush;
                    terminal_.waitForKey();
                    continue;
                }

                std::ostringstream explanation;
                explanation << "Source: " << setup.sourceDescription << ". ";
                if (setup.needsElevation) {
                    explanation
                        << "The installer may request administrator access. ";
                }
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
                        explanation << displayCommand(setup.commands[index]);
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
                        return {
                            GuidedInstallStatus::Failed,
                            "The " + manager.displayName
                                + " setup page could not be opened."};
                    }
                    return {
                        GuidedInstallStatus::RestartRequired,
                        "Finish installing " + manager.displayName
                            + ", then restart LumenSight Console."};
                }
                const ProcessResult setupResult = runVisibleCommands(
                    setup.commands, "Installing " + manager.displayName
                        + ". Follow any prompts shown below.");
                if (setupResult.cancelled || cancelRequested.load()) {
                    return {
                        GuidedInstallStatus::Cancelled,
                        manager.displayName + " setup was cancelled."};
                }
                if (!setupResult.launched || setupResult.exitCode != 0) {
                    return {
                        GuidedInstallStatus::Failed,
                        manager.displayName
                            + " setup did not finish successfully. "
                              "No dependency installation was attempted."};
                }
                if (!findExecutable(manager.executable)) {
                    return {
                        GuidedInstallStatus::RestartRequired,
                        manager.displayName
                            + " was set up, but this running console cannot "
                              "see it yet. Restart the console and try again."};
                }
                continue;
            }

            std::ostringstream explanation;
            explanation
                << "Source: " << manager.sourceDescription << ". ";
            if (manager.needsElevation) {
                explanation
                    << "The manager may request administrator access. ";
            }
            explanation << "This downloads software and runs: ";
            for (std::size_t index = 0;
                 index < manager.installCommands.size(); ++index) {
                if (index != 0) explanation << " then ";
                explanation
                    << displayCommand(manager.installCommands[index]);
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
                    + ". Follow any prompts shown below.");
            if (installResult.cancelled || cancelRequested.load()) {
                return {
                    GuidedInstallStatus::Cancelled,
                    dependencyName + " installation was cancelled."};
            }
            if (!installResult.launched || installResult.exitCode != 0) {
                return {
                    GuidedInstallStatus::Failed,
                    dependencyName + " was not installed successfully by "
                        + manager.displayName + "."};
            }
            if (!findExecutable(expectedExecutable)) {
                return {
                    GuidedInstallStatus::RestartRequired,
                    dependencyName
                        + " appears to be installed, but this running "
                          "console cannot see it yet. Restart the console "
                          "and run the check again."};
            }
            return {
                GuidedInstallStatus::Installed,
                dependencyName + " was installed with "
                    + manager.displayName + "."};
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
            ctest->string(), "--test-dir", buildRoot_.string(),
            "-R", "^" + escapeRegex(check.entry.name) + "$",
            "--output-on-failure"};
        if (!configuration_.empty()) {
            arguments.push_back("-C");
            arguments.push_back(configuration_);
        }
        const auto started = Clock::now();
        const ProcessResult process =
            runner_.run(std::move(arguments), buildRoot_);
        result.durationMs = std::chrono::duration_cast<std::chrono::milliseconds>(
            Clock::now() - started).count();
        result.details = process.output;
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
        auto npm = findExecutable("npm");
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
            npm = findExecutable("npm");
            if (!npm) {
                result.status = CheckStatus::Incomplete;
                return result;
            }
        }
        const auto started = Clock::now();
        const auto guideRoot = sourceRoot_ / "guide-site";
        const ProcessResult tests =
            runner_.run({npm->string(), "test"}, guideRoot);
        result.details = tests.output;
        result.status = tests.cancelled
            ? CheckStatus::Cancelled
            : tests.launched && tests.exitCode == 0
            ? CheckStatus::Passed : CheckStatus::Failed;
        if (!tests.error.empty()) result.details += tests.error;
        result.durationMs = std::chrono::duration_cast<std::chrono::milliseconds>(
            Clock::now() - started).count();
        return result;
    }

    [[nodiscard]] CheckResult runMobile(const CheckSpec& check) {
        CheckResult result;
        result.check = check.entry;
        auto flutter = findExecutable("flutter");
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
            flutter = findExecutable("flutter");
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
            const ProcessResult packages = runner_.run(
                {flutter->string(), "pub", "get"}, mobileRoot);
            result.details = packages.output;
            if (!packages.launched || packages.exitCode != 0) {
                result.status = packages.cancelled
                    ? CheckStatus::Cancelled : CheckStatus::Failed;
                if (!packages.error.empty()) result.details += packages.error;
                return result;
            }
        }
        const auto started = Clock::now();
        const ProcessResult tests =
            runner_.run({flutter->string(), "test", "--no-pub"}, mobileRoot);
        result.durationMs = std::chrono::duration_cast<std::chrono::milliseconds>(
            Clock::now() - started).count();
        result.details += tests.output;
        if (!tests.error.empty()) result.details += tests.error;
        result.status = tests.cancelled
            ? CheckStatus::Cancelled
            : tests.launched && tests.exitCode == 0
            ? CheckStatus::Passed : CheckStatus::Failed;
        return result;
    }

    [[nodiscard]] CheckResult runOne(const CheckSpec& check) {
        if (check.kind == CheckKind::Guide) return runGuide(check);
        if (check.kind == CheckKind::Mobile) return runMobile(check);
        return runCTest(check);
    }

    void runChecks(std::vector<CheckSpec> checks) {
        if (checks.empty()) {
            terminal_.clear();
            printHeader(terminal_.styled());
            std::cout
                << "No tests are available in this build.\n"
                << "Configure the project with BUILD_TESTING=ON and rebuild it.\n\n"
                << "Press Enter to return.\n";
            terminal_.waitForKey();
            return;
        }

        while (!checks.empty()) {
            cancelRequested.store(false);
            std::vector<CheckResult> results;
            for (std::size_t index = 0; index < checks.size(); ++index) {
                renderProgress(checks, results, index);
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
            const bool hasIncomplete = std::any_of(
                results.begin(), results.end(), [](const CheckResult& result) {
                    return result.status == CheckStatus::Incomplete;
                });
            const bool hasFailure = std::any_of(
                results.begin(), results.end(), [](const CheckResult& result) {
                    return result.status == CheckStatus::Failed;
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

            std::string title;
            if (allPassed) {
                title = "Everything looks good.";
            } else if (hasFailure) {
                title = "Some checks need attention.";
            } else if (hasIncomplete) {
                title = "The requested check is incomplete.";
            } else {
                title = "The check was cancelled.";
            }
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
        terminal_.clear();
        printHeader(terminal_.styled());
        std::cout << "Technical details\n\n";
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
        std::cout << "Press any key to return.\n" << std::flush;
        terminal_.waitForKey();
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
        terminal_.clear();
        printHeader(terminal_.styled());
        if (output) {
            std::cout << "Report saved to:\n" << path.string() << "\n";
        } else {
            std::cout << "The report could not be saved.\n";
        }
        std::cout << "\nPress any key to return.\n" << std::flush;
        terminal_.waitForKey();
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
            runChecks(std::move(selected));
            return;
        }

        std::vector<bool> selected(available.size(), false);
        std::size_t active{};
        while (true) {
            terminal_.clear();
            printHeader(terminal_.styled());
            std::vector<SelectionItem> items;
            items.reserve(available.size());
            for (std::size_t index = 0; index < available.size(); ++index) {
                items.push_back({
                    std::string(selected[index] ? "[x] " : "[ ] ")
                        + available[index].entry.displayName + "  ["
                        + available[index].entry.suite + "]",
                    selected[index]
                        ? "Included in the next run."
                        : "Not included in the next run."});
            }
            std::cout << renderSelectionMenu(
                             "Choose Tests\nThe > marker is keyboard focus; "
                             "[x] means selected to run.",
                             items, static_cast<int>(active),
                             terminal_.styled(),
                             "Up/Down navigate   Space toggle   "
                             "A select all   Enter run   Esc back")
                      << std::flush;
            const Key key = terminal_.readKey();
            if (key.kind == KeyKind::Up) {
                active = (active + available.size() - 1) % available.size();
            } else if (key.kind == KeyKind::Down) {
                active = (active + 1) % available.size();
            } else if (key.kind == KeyKind::Space) {
                selected[active] = !selected[active];
            } else if (key.kind == KeyKind::Character
                       && std::tolower(static_cast<unsigned char>(
                              key.character)) == 'a') {
                const bool allSelected =
                    std::all_of(selected.begin(), selected.end(),
                                [](bool value) { return value; });
                std::fill(selected.begin(), selected.end(), !allSelected);
            } else if (key.kind == KeyKind::Enter) {
                std::vector<CheckSpec> checks;
                for (std::size_t index = 0; index < available.size(); ++index) {
                    if (selected[index]) checks.push_back(available[index]);
                }
                runChecks(std::move(checks));
                return;
            } else if (key.kind == KeyKind::Escape
                       || key.kind == KeyKind::EndOfInput) {
                return;
            }
        }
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
        std::optional<std::filesystem::path> editor;
        [[maybe_unused]] bool selectedNative{};
#ifdef _WIN32
        editor = editorPath("lumen_editor_native");
        selectedNative = editor.has_value();
#endif
        if (!editor) editor = editorPath("lumen_editor");
        if (!editor) {
            terminal_.clear();
            printHeader(terminal_.styled());
            std::cout
                << "The editor is not available in this build.\n"
                << "Build the lumen_editor target, then try again.\n\n"
                << "Press any key to return.\n";
            terminal_.waitForKey();
            return;
        }
        terminal_.suspend();
        std::cout << "Opening the Light Engine editor...\n" << std::flush;
        const ProcessResult launched =
            runner_.run({editor->string()}, sourceRoot_, false);
        if (launched.launched) {
            std::cout
                << "The editor has closed. Returning to LumenSight Console.\n";
        } else {
            std::cout << "The editor could not be opened: "
                      << launched.error << "\n";
#ifdef _WIN32
            const auto portable = selectedNative
                ? editorPath("lumen_editor") : std::nullopt;
            if (portable) {
                terminal_.resume();
                if (askYesNo(
                        terminal_, "Open the portable editor?",
                        "The graphical editor did not start. Try the "
                        "portable editor instead?")) {
                    terminal_.suspend();
                    static_cast<void>(
                        runner_.run({portable->string()}, sourceRoot_, false));
                } else {
                    terminal_.suspend();
                }
            }
#endif
        }
        if (!terminal_.fancy()) {
            std::cout << "Press Enter to continue.\n";
            std::string ignored;
            std::getline(std::cin, ignored);
        }
        terminal_.resume();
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
            << "Open Editor\n"
            << "  Opens the graphical Windows editor when available, otherwise "
               "the portable editor.\n\n"
            << "A failed check does not change your project. Open Technical "
               "Details or save a\n"
            << "report if someone helping you needs more information.\n\n"
            << "Press any key to return.\n" << std::flush;
        terminal_.waitForKey();
    }

    Terminal terminal_;
    ProcessRunner runner_;
    std::filesystem::path executable_;
    std::filesystem::path buildRoot_;
    std::filesystem::path sourceRoot_;
    std::string configuration_;
    std::vector<CatalogEntry> catalog_;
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
                 {{"choco", "install", "flutter", "-y", "--no-progress"}},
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
             true, "WinGet community catalog"},
            {"chocolatey", "Chocolatey", "choco", "Node.js LTS",
             {{"choco", "install", "nodejs-lts", "-y", "--no-progress"}},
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
    const std::string& controls) {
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

    for (std::size_t index = 0; index < items.size(); ++index) {
        const bool active = static_cast<int>(index) == selected;
        const std::string number = std::to_string(index + 1);
        if (active) {
            if (useAnsi) {
                output << accent << "  >" << reset << ' '
                       << selectedStyle << "  " << number << "  "
                       << items[index].label << "  " << reset << '\n';
                if (!items[index].description.empty()) {
                    output << accent << "  |" << reset << ' '
                           << dim << items[index].description << reset << '\n';
                }
            } else {
                output << "  > [ " << number << "  "
                       << items[index].label << " ]\n";
                if (!items[index].description.empty()) {
                    output << "    | " << items[index].description << '\n';
                }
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

int runInteractiveConsole() {
    Application application;
    return application.run();
}

} // namespace lumen::console
