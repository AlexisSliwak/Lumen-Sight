// One request per process. Private binary pipes keep all session bytes out of argv.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <dpapi.h>
#include <fcntl.h>
#include <io.h>

#include <array>
#include <cstdio>
#include <string_view>
#include <vector>

namespace {
constexpr std::size_t maxSessionBytes = 8U * 1024U * 1024U;

struct SessionBytes final {
    std::vector<BYTE> bytes;
    ~SessionBytes() {
        if (!bytes.empty()) SecureZeroMemory(bytes.data(), bytes.size());
    }
};

struct DpapiResult final {
    DATA_BLOB data{};
    ~DpapiResult() {
        if (data.pbData != nullptr) {
            SecureZeroMemory(data.pbData, data.cbData);
            LocalFree(data.pbData);
        }
    }
};
} // namespace

int main(int argc, char** argv) {
    if (argc != 2) return 2;
    const std::string_view operation{argv[1]};
    if (operation != "protect" && operation != "unprotect") return 2;
    if (_setmode(_fileno(stdin), _O_BINARY) == -1 ||
        _setmode(_fileno(stdout), _O_BINARY) == -1) return 1;

    SessionBytes input;
    input.bytes.reserve(maxSessionBytes);
    std::array<BYTE, 8192> buffer{};
    while (const auto count = std::fread(buffer.data(), 1, buffer.size(), stdin)) {
        if (count > maxSessionBytes - input.bytes.size()) {
            SecureZeroMemory(buffer.data(), buffer.size());
            return 1;
        }
        input.bytes.insert(input.bytes.end(), buffer.data(), buffer.data() + count);
        SecureZeroMemory(buffer.data(), count);
    }
    if (std::ferror(stdin) != 0 || input.bytes.empty()) return 1;
    DATA_BLOB source{static_cast<DWORD>(input.bytes.size()), input.bytes.data()};
    DpapiResult result;
    // Keep the existing CurrentUser, no-entropy format shared with the editor.
    const BOOL ok = operation == "protect"
        ? CryptProtectData(&source, nullptr, nullptr, nullptr, nullptr,
                           CRYPTPROTECT_UI_FORBIDDEN, &result.data)
        : CryptUnprotectData(&source, nullptr, nullptr, nullptr, nullptr,
                             CRYPTPROTECT_UI_FORBIDDEN, &result.data);
    if (!ok || result.data.cbData > maxSessionBytes) return 1;
    const auto written = std::fwrite(result.data.pbData, 1, result.data.cbData, stdout);
    return written == result.data.cbData && std::fflush(stdout) == 0 ? 0 : 1;
}
