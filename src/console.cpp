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
    const char* rawPath = std::getenv("PATH");
    if (rawPath == nullptr) return std::nullopt;
#ifdef _WIN32
    constexpr char separator = ';';
    const std::vector<std::string> extensions = requested.has_extension()
        ? std::vector<std::string>{""}
        : std::vector<std::string>{".exe", ".com", ".cmd", ".bat"};
#else
    constexpr char separator = ':';
    const std::vector<std::string> extensions{""};
#endif
    std::istringstream paths(rawPath);
    std::string directory;
    while (std::getline(paths, directory, separator)) {
        if (directory.empty()) continue;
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

void printHeader() {
    std::cout
        << "LumenSight Console\n"
        << "Test your project and open the spatial editor.\n\n";
}

[[nodiscard]] int chooseMenu(
    Terminal& terminal,
    const std::string& title,
    const std::vector<MenuOption>& options,
    int initial = 0) {
    if (options.empty()) return -1;
    if (!terminal.fancy()) {
        printHeader();
        std::cout << title << "\n\n";
        for (std::size_t index = 0; index < options.size(); ++index) {
            std::cout << "  " << index + 1 << ". " << options[index].label;
            if (!options[index].description.empty()) {
                std::cout << " - " << options[index].description;
            }
            std::cout << '\n';
        }
        std::cout << "\nChoose 1-" << options.size() << ": " << std::flush;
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
        printHeader();
        std::cout << title << "\n\n";
        for (std::size_t index = 0; index < options.size(); ++index) {
            const bool active = static_cast<int>(index) == selected;
            std::cout << (active ? " > " : "   ")
                      << options[index].label << '\n';
            if (active && !options[index].description.empty()) {
                std::cout << "     " << options[index].description << '\n';
            }
        }
        std::cout
            << "\nUse Up/Down and Enter. Number shortcuts also work; "
               "Esc goes back.\n"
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
        printHeader();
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
        const auto npm = findExecutable("npm");
        if (!npm) {
            result.status = CheckStatus::Incomplete;
            result.details =
                "Node.js and npm are not installed, so the operator guide "
                "was not checked.";
            if (askYesNo(
                    terminal_, "Node.js is needed",
                    "Open the official Node.js setup page in your browser?")) {
                if (!openUrl(std::string(nodeSetupUrl))) {
                    result.details += "\nThe setup page could not be opened.";
                }
            }
            return result;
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
        const auto flutter = findExecutable("flutter");
        if (!flutter) {
            result.status = CheckStatus::Incomplete;
            result.details =
                "Flutter is not installed, so the mobile app was not checked.";
            if (askYesNo(
                    terminal_, "Flutter is needed",
                    "Open the official Flutter setup page in your browser?")) {
                if (!openUrl(std::string(flutterSetupUrl))) {
                    result.details += "\nThe setup page could not be opened.";
                }
            }
            return result;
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
            printHeader();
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
        printHeader();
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
        printHeader();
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
            printHeader();
            std::cout
                << "Choose Tests\n"
                << "Enter test numbers separated by commas, or type 'all'.\n\n";
            for (std::size_t index = 0; index < available.size(); ++index) {
                std::cout << "  " << index + 1 << ". "
                          << available[index].entry.displayName << " ["
                          << available[index].entry.suite << "]\n";
            }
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
            printHeader();
            std::cout
                << "Choose Tests\n"
                << "Space toggles a check. A selects all. Enter runs the "
                   "selection. Esc goes back.\n\n";
            for (std::size_t index = 0; index < available.size(); ++index) {
                std::cout << (index == active ? " > " : "   ")
                          << (selected[index] ? "[x] " : "[ ] ")
                          << available[index].entry.displayName << "  ["
                          << available[index].entry.suite << "]\n";
            }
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
            printHeader();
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
        printHeader();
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
            << "  Lumen explains what is needed and can open its official "
               "setup page.\n\n"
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

int runInteractiveConsole() {
    Application application;
    return application.run();
}

} // namespace lumen::console
