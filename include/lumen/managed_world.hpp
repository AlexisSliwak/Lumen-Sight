#pragma once

#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <span>
#include <string>
#include <vector>

namespace lumen {

struct ManagedWorldBundleLimits {
    std::size_t maxEntries{10'000};
    std::uint64_t maxExpandedBytes{512ULL * 1024ULL * 1024ULL};
    std::uint64_t maxArchiveBytes{64ULL * 1024ULL * 1024ULL};
};

// Adapter-side transport packaging for managed editor snapshots. The portable
// world remains an inspectable directory; the cloud and edge exchange a
// canonical POSIX ustar bundle containing that directory's regular files.
class ManagedWorldBundle {
public:
    [[nodiscard]] static std::vector<std::byte> packTar(
        const std::filesystem::path& projectDirectory,
        ManagedWorldBundleLimits limits = {});

    static void extractTar(
        std::span<const std::byte> archive,
        const std::filesystem::path& destination,
        ManagedWorldBundleLimits limits = {});
};

[[nodiscard]] std::string managedWorldBase64(
    std::span<const std::byte> content);

[[nodiscard]] std::string managedWorldUploadJson(
    std::span<const std::byte> archive, std::uint64_t expectedRevision);

[[nodiscard]] std::string managedWorldSha256(
    std::span<const std::byte> content);

} // namespace lumen
