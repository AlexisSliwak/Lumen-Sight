#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <unistd.h>

#include <cstdio>
#include <memory>
#include <string_view>
#include <type_traits>

namespace {

constexpr std::size_t maxSessionBytes = 8U * 1024U * 1024U;

template<typename T>
auto adopt(T value) {
    return std::unique_ptr<std::remove_pointer_t<T>, decltype(&CFRelease)>(
        value, &CFRelease);
}

bool validReference(std::string_view reference) {
    if (reference.starts_with("check-")) reference.remove_prefix(6);
    return reference.size() >= 16 && reference.size() <= 128
        && reference.find_first_not_of("0123456789abcdefABCDEF-")
            == std::string_view::npos;
}

auto lookup(CFMutableDictionaryRef query) {
    CFDictionarySetValue(query, kSecMatchLimit, kSecMatchLimitOne);
    CFDictionarySetValue(query, kSecReturnData, kCFBooleanTrue);
    CFTypeRef result{};
    const auto status = SecItemCopyMatching(query, &result);
    CFDictionaryRemoveValue(query, kSecReturnData);
    CFDictionaryRemoveValue(query, kSecMatchLimit);
    auto value = adopt(result);
    if (status != errSecSuccess || !value
        || CFGetTypeID(value.get()) != CFDataGetTypeID()) {
        value.reset();
    }
    return value;
}

struct SessionBytes {
    std::unique_ptr<UInt8[]> data =
        std::make_unique_for_overwrite<UInt8[]>(maxSessionBytes + 1);
    std::size_t size{};

    ~SessionBytes() {
        volatile UInt8* bytes = data.get();
        for (std::size_t index = 0; index < size; ++index) bytes[index] = 0;
    }
};

bool store(CFMutableDictionaryRef query) {
    SessionBytes input;
    input.size = std::fread(input.data.get(), 1, maxSessionBytes + 1, stdin);
    if (std::ferror(stdin) || input.size == 0 || input.size > maxSessionBytes) {
        return false;
    }
    const auto data = adopt(CFDataCreateWithBytesNoCopy(
        kCFAllocatorDefault, input.data.get(), static_cast<CFIndex>(input.size),
        kCFAllocatorNull));
    if (!data) return false;
    CFDictionarySetValue(query, kSecValueData, data.get());
    const auto status = SecItemAdd(query, nullptr);
    CFDictionaryRemoveValue(query, kSecValueData);
    if (status != errSecSuccess) return false;

    // The caller may replace its last good reference only after exact readback.
    const auto saved = lookup(query);
    if (saved && CFEqual(saved.get(), data.get())) return true;
    SecItemDelete(query);
    return false;
}

} // namespace

int main(int argc, char** argv) {
    // Only an operation and the public envelope reference travel in argv.
    if (argc != 3 || !validReference(argv[2])) return 2;
    const std::string_view operation{argv[1]};
    if (operation != "store" && operation != "lookup" && operation != "delete") {
        return 2;
    }
    if (isatty(STDIN_FILENO) || isatty(STDOUT_FILENO)) return 1;
    alarm(12);
    if (operation != "store" && (std::fgetc(stdin) != EOF || std::ferror(stdin))) {
        return 2;
    }

    // Existing sessions use the file-based login keychain. Its interaction
    // switch is process-wide and has no replacement for that keychain. Keep it
    // isolated here so the service and editor share one noninteractive client.
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wdeprecated-declarations"
    const auto interaction = SecKeychainSetUserInteractionAllowed(false);
#pragma GCC diagnostic pop
    if (interaction != errSecSuccess) return 1;

    const auto account = adopt(CFStringCreateWithCString(
        kCFAllocatorDefault, argv[2], kCFStringEncodingASCII));
    const auto query = adopt(CFDictionaryCreateMutable(
        kCFAllocatorDefault, 0,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks));
    if (!account || !query) return 1;
    CFDictionarySetValue(query.get(), kSecUseDataProtectionKeychain, kCFBooleanFalse);
    CFDictionarySetValue(query.get(), kSecClass, kSecClassGenericPassword);
    CFDictionarySetValue(query.get(), kSecAttrService,
                         CFSTR("io.lumensight.lumen.cli-session"));
    CFDictionarySetValue(query.get(), kSecAttrAccount, account.get());
    if (operation == "store") return store(query.get()) ? 0 : 1;
    if (operation == "delete") {
        const auto status = SecItemDelete(query.get());
        return status == errSecSuccess || status == errSecItemNotFound ? 0 : 1;
    }

    const auto result = lookup(query.get());
    if (!result) return 1;
    const auto data = static_cast<CFDataRef>(result.get());
    const auto size = static_cast<std::size_t>(CFDataGetLength(data));
    if (size == 0 || size > maxSessionBytes) return 1;
    const auto written = std::fwrite(CFDataGetBytePtr(data), 1, size, stdout);
    return written == size && std::fflush(stdout) == 0 ? 0 : 1;
}
