#include "detail/filesystem_path.hpp"
#include "lumen/managed_world.hpp"

#include <algorithm>
#include <array>
#include <bit>
#include <cstring>
#include <fstream>
#include <limits>
#include <set>
#include <stdexcept>
#include <string_view>
#include <system_error>
#include <utility>

namespace lumen {
namespace {

constexpr std::size_t kTarBlockSize = 512;

struct TarEntry {
    std::string path;
    std::uint64_t size{};
    std::size_t dataOffset{};
    bool directory{};
};

[[nodiscard]] unsigned char byteValue(std::byte value) {
    return std::to_integer<unsigned char>(value);
}

[[nodiscard]] bool zeroBlock(
    std::span<const std::byte, kTarBlockSize> block) {
    return std::all_of(
        block.begin(), block.end(),
        [](std::byte value) {
            return value == std::byte{};
        });
}

[[nodiscard]] std::string tarString(
    std::span<const std::byte> field) {
    const auto end = std::find(field.begin(), field.end(), std::byte{});
    std::string result;
    result.reserve(static_cast<std::size_t>(end - field.begin()));
    for (auto current = field.begin(); current != end; ++current) {
        result.push_back(static_cast<char>(byteValue(*current)));
    }
    return result;
}

[[nodiscard]] std::uint64_t tarOctal(
    std::span<const std::byte> field,
    std::string_view label) {
    std::uint64_t result{};
    bool sawDigit = false;
    for (const std::byte raw : field) {
        const unsigned char value = byteValue(raw);
        if (value == 0 || value == ' ') {
            if (sawDigit) break;
            continue;
        }
        if (value < '0' || value > '7') {
            throw std::runtime_error(
                "World snapshot tar has an invalid "
                + std::string(label) + " field");
        }
        sawDigit = true;
        if (result
            > (std::numeric_limits<std::uint64_t>::max()
               - static_cast<std::uint64_t>(value - '0'))
                / 8ULL) {
            throw std::runtime_error(
                "World snapshot tar " + std::string(label)
                + " field overflows");
        }
        result = result * 8ULL
            + static_cast<std::uint64_t>(value - '0');
    }
    return result;
}

[[nodiscard]] std::string validateArchivePath(
    std::string path) {
    if (path.empty() || path.front() == '/'
        || path.find('\0') != std::string::npos
        || path.find('\\') != std::string::npos) {
        throw std::runtime_error(
            "World snapshot archive contains an unsafe path");
    }
    std::vector<std::string_view> parts;
    std::size_t start{};
    while (start <= path.size()) {
        const std::size_t slash = path.find('/', start);
        const std::size_t end =
            slash == std::string::npos ? path.size() : slash;
        const std::string_view part(path.data() + start, end - start);
        if (!part.empty() && part != ".") {
            if (part == ".."
                || part.find(':') != std::string_view::npos) {
                throw std::runtime_error(
                    "World snapshot archive contains an unsafe path");
            }
            parts.push_back(part);
        }
        if (slash == std::string::npos) break;
        start = slash + 1;
    }
    if (parts.empty() || parts.size() > 64) {
        throw std::runtime_error(
            "World snapshot archive contains an unsafe path");
    }
    std::string canonical;
    for (const std::string_view part : parts) {
        if (!canonical.empty()) canonical.push_back('/');
        canonical.append(part);
    }
    if (canonical.size() > 1024) {
        throw std::runtime_error(
            "World snapshot archive path is too long");
    }
    return canonical;
}

[[nodiscard]] std::vector<TarEntry> inspectTar(
    std::span<const std::byte> archive,
    const ManagedWorldBundleLimits& limits) {
    if (limits.maxEntries == 0 || limits.maxExpandedBytes == 0
        || limits.maxArchiveBytes == 0) {
        throw std::invalid_argument(
            "Managed world bundle limits must be positive");
    }
    if (archive.empty()
        || archive.size() > limits.maxArchiveBytes
        || archive.size() % kTarBlockSize != 0) {
        throw std::runtime_error(
            "World snapshot tar size is invalid");
    }

    std::vector<TarEntry> entries;
    std::set<std::string> paths;
    std::uint64_t expandedBytes{};
    std::size_t offset{};
    std::size_t zeroBlocks{};
    while (offset + kTarBlockSize <= archive.size()) {
        const auto header =
            std::span<const std::byte, kTarBlockSize>(
                archive.data() + offset, kTarBlockSize);
        if (zeroBlock(header)) {
            ++zeroBlocks;
            offset += kTarBlockSize;
            if (zeroBlocks >= 2) break;
            continue;
        }
        if (zeroBlocks != 0) {
            throw std::runtime_error(
                "World snapshot tar contains data after its end marker");
        }

        const std::uint64_t expectedChecksum =
            tarOctal(header.subspan(148, 8), "checksum");
        std::uint64_t actualChecksum{};
        for (std::size_t index = 0; index < header.size(); ++index) {
            actualChecksum += index >= 148 && index < 156
                ? static_cast<std::uint64_t>(' ')
                : static_cast<std::uint64_t>(
                    byteValue(header[index]));
        }
        if (actualChecksum != expectedChecksum) {
            throw std::runtime_error(
                "World snapshot tar checksum mismatch");
        }
        if (tarString(header.subspan(257, 6)) != "ustar") {
            throw std::runtime_error(
                "World snapshot must use the POSIX ustar bundle format");
        }

        std::string name = tarString(header.subspan(0, 100));
        const std::string prefix =
            tarString(header.subspan(345, 155));
        if (!prefix.empty()) name = prefix + '/' + name;
        const std::string canonical =
            validateArchivePath(std::move(name));
        if (!paths.insert(canonical).second) {
            throw std::runtime_error(
                "World snapshot archive contains duplicate paths");
        }
        if (entries.size() >= limits.maxEntries) {
            throw std::runtime_error(
                "World snapshot exceeds the entry limit");
        }

        const char type =
            static_cast<char>(byteValue(header[156]));
        const bool directory = type == '5';
        if (!(type == '\0' || type == '0' || directory)) {
            throw std::runtime_error(
                "World snapshot archives may contain only regular files "
                "and directories");
        }
        const std::uint64_t size =
            tarOctal(header.subspan(124, 12), "size");
        if (directory && size != 0) {
            throw std::runtime_error(
                "World snapshot tar directory has file content");
        }
        if (!directory) {
            if (expandedBytes
                > limits.maxExpandedBytes - std::min(
                    limits.maxExpandedBytes, size)) {
                throw std::runtime_error(
                    "World snapshot exceeds the expansion limit");
            }
            expandedBytes += size;
            if (expandedBytes > limits.maxExpandedBytes) {
                throw std::runtime_error(
                    "World snapshot exceeds the expansion limit");
            }
        }
        const std::uint64_t padded =
            (size + kTarBlockSize - 1ULL)
            / kTarBlockSize * kTarBlockSize;
        if (padded > std::numeric_limits<std::size_t>::max()
            || offset + kTarBlockSize > archive.size()
            || static_cast<std::uint64_t>(
                   archive.size() - offset - kTarBlockSize)
                < padded) {
            throw std::runtime_error(
                "World snapshot tar entry is truncated");
        }
        entries.push_back({
            canonical,
            size,
            offset + kTarBlockSize,
            directory,
        });
        offset += kTarBlockSize
            + static_cast<std::size_t>(padded);
    }
    if (zeroBlocks < 2 || entries.empty()) {
        throw std::runtime_error(
            "World snapshot tar is empty or missing its end marker");
    }
    const auto manifest = std::find_if(
        entries.begin(), entries.end(),
        [](const TarEntry& entry) {
            return entry.path == "manifest.json" && !entry.directory;
        });
    if (manifest == entries.end()) {
        throw std::runtime_error(
            "World snapshot must have manifest.json at its archive root");
    }
    return entries;
}

void protectDirectory(const std::filesystem::path& path) {
    std::error_code error;
    std::filesystem::permissions(
        path,
        std::filesystem::perms::owner_all,
        std::filesystem::perm_options::replace,
        error);
#if !defined(_WIN32)
    if (error) {
        throw std::runtime_error(
            "Could not restrict managed world cache directory permissions");
    }
#endif
}

void protectFile(const std::filesystem::path& path) {
    std::error_code error;
    std::filesystem::permissions(
        path,
        std::filesystem::perms::owner_read
            | std::filesystem::perms::owner_write,
        std::filesystem::perm_options::replace,
        error);
#if !defined(_WIN32)
    if (error) {
        throw std::runtime_error(
            "Could not restrict managed world cache file permissions");
    }
#endif
}

[[nodiscard]] std::pair<std::string, std::string>
splitUstarPath(const std::string& path) {
    if (path.size() <= 100) return {"", path};
    for (std::size_t slash = path.rfind('/');
         slash != std::string::npos;
         slash = slash == 0
             ? std::string::npos
             : path.rfind('/', slash - 1)) {
        const std::string prefix = path.substr(0, slash);
        const std::string name = path.substr(slash + 1);
        if (prefix.size() <= 155 && name.size() <= 100) {
            return {prefix, name};
        }
    }
    throw std::runtime_error(
        "World project path does not fit the POSIX ustar format: "
        + path);
}

void writeOctal(
    std::span<std::byte> field,
    std::uint64_t value) {
    if (field.size() < 2) {
        throw std::logic_error("Tar numeric field is too short");
    }
    std::fill(field.begin(), field.end(), std::byte{'0'});
    field.back() = std::byte{};
    std::size_t index = field.size() - 2;
    do {
        field[index] = static_cast<std::byte>(
            static_cast<unsigned char>('0' + value % 8ULL));
        value /= 8ULL;
        if (index == 0 && value != 0) {
            throw std::runtime_error(
                "World project file is too large for POSIX ustar");
        }
        if (index != 0) --index;
    } while (value != 0);
}

void copyTarText(
    std::span<std::byte> field,
    std::string_view text) {
    if (text.size() > field.size()) {
        throw std::logic_error("Tar text field overflow");
    }
    for (std::size_t index = 0; index < text.size(); ++index) {
        field[index] = static_cast<std::byte>(
            static_cast<unsigned char>(text[index]));
    }
}

[[nodiscard]] std::array<std::byte, kTarBlockSize> tarHeader(
    const std::string& path,
    std::uint64_t size) {
    std::array<std::byte, kTarBlockSize> header{};
    const auto [prefix, name] = splitUstarPath(path);
    copyTarText(std::span(header).subspan(0, 100), name);
    writeOctal(std::span(header).subspan(100, 8), 0600);
    writeOctal(std::span(header).subspan(108, 8), 0);
    writeOctal(std::span(header).subspan(116, 8), 0);
    writeOctal(std::span(header).subspan(124, 12), size);
    writeOctal(std::span(header).subspan(136, 12), 0);
    std::fill(
        header.begin() + 148, header.begin() + 156,
        std::byte{' '});
    header[156] = std::byte{'0'};
    copyTarText(std::span(header).subspan(257, 6), "ustar");
    copyTarText(std::span(header).subspan(263, 2), "00");
    copyTarText(std::span(header).subspan(345, 155), prefix);
    std::uint64_t checksum{};
    for (const std::byte value : header) checksum += byteValue(value);
    writeOctal(std::span(header).subspan(148, 7), checksum);
    header[155] = std::byte{' '};
    return header;
}

void appendBytes(
    std::vector<std::byte>& output,
    std::span<const std::byte> bytes,
    const ManagedWorldBundleLimits& limits) {
    if (bytes.size() > limits.maxArchiveBytes - std::min(
            limits.maxArchiveBytes,
            static_cast<std::uint64_t>(output.size()))) {
        throw std::runtime_error(
            "Managed world bundle exceeds the 64 MiB upload limit");
    }
    output.insert(output.end(), bytes.begin(), bytes.end());
    if (output.size() > limits.maxArchiveBytes) {
        throw std::runtime_error(
            "Managed world bundle exceeds the 64 MiB upload limit");
    }
}

class Sha256 {
public:
    void update(std::span<const std::byte> input) {
        for (const std::byte value : input) {
            buffer_[bufferSize_++] = byteValue(value);
            bitLength_ += 8ULL;
            if (bufferSize_ == buffer_.size()) {
                transform(buffer_);
                bufferSize_ = 0;
            }
        }
    }

    [[nodiscard]] std::array<unsigned char, 32> finish() {
        const std::uint64_t originalBitLength = bitLength_;
        buffer_[bufferSize_++] = 0x80U;
        if (bufferSize_ > 56) {
            while (bufferSize_ < buffer_.size()) {
                buffer_[bufferSize_++] = 0;
            }
            transform(buffer_);
            bufferSize_ = 0;
        }
        while (bufferSize_ < 56) buffer_[bufferSize_++] = 0;
        for (int shift = 56; shift >= 0; shift -= 8) {
            buffer_[bufferSize_++] = static_cast<unsigned char>(
                originalBitLength >> shift);
        }
        transform(buffer_);
        std::array<unsigned char, 32> digest{};
        for (std::size_t index = 0; index < state_.size(); ++index) {
            digest[index * 4] =
                static_cast<unsigned char>(state_[index] >> 24U);
            digest[index * 4 + 1] =
                static_cast<unsigned char>(state_[index] >> 16U);
            digest[index * 4 + 2] =
                static_cast<unsigned char>(state_[index] >> 8U);
            digest[index * 4 + 3] =
                static_cast<unsigned char>(state_[index]);
        }
        return digest;
    }

private:
    static constexpr std::array<std::uint32_t, 64> constants_{{
        0x428a2f98U, 0x71374491U, 0xb5c0fbcfU, 0xe9b5dba5U,
        0x3956c25bU, 0x59f111f1U, 0x923f82a4U, 0xab1c5ed5U,
        0xd807aa98U, 0x12835b01U, 0x243185beU, 0x550c7dc3U,
        0x72be5d74U, 0x80deb1feU, 0x9bdc06a7U, 0xc19bf174U,
        0xe49b69c1U, 0xefbe4786U, 0x0fc19dc6U, 0x240ca1ccU,
        0x2de92c6fU, 0x4a7484aaU, 0x5cb0a9dcU, 0x76f988daU,
        0x983e5152U, 0xa831c66dU, 0xb00327c8U, 0xbf597fc7U,
        0xc6e00bf3U, 0xd5a79147U, 0x06ca6351U, 0x14292967U,
        0x27b70a85U, 0x2e1b2138U, 0x4d2c6dfcU, 0x53380d13U,
        0x650a7354U, 0x766a0abbU, 0x81c2c92eU, 0x92722c85U,
        0xa2bfe8a1U, 0xa81a664bU, 0xc24b8b70U, 0xc76c51a3U,
        0xd192e819U, 0xd6990624U, 0xf40e3585U, 0x106aa070U,
        0x19a4c116U, 0x1e376c08U, 0x2748774cU, 0x34b0bcb5U,
        0x391c0cb3U, 0x4ed8aa4aU, 0x5b9cca4fU, 0x682e6ff3U,
        0x748f82eeU, 0x78a5636fU, 0x84c87814U, 0x8cc70208U,
        0x90befffaU, 0xa4506cebU, 0xbef9a3f7U, 0xc67178f2U,
    }};

    std::array<std::uint32_t, 8> state_{{
        0x6a09e667U, 0xbb67ae85U, 0x3c6ef372U, 0xa54ff53aU,
        0x510e527fU, 0x9b05688cU, 0x1f83d9abU, 0x5be0cd19U,
    }};
    std::array<unsigned char, 64> buffer_{};
    std::size_t bufferSize_{};
    std::uint64_t bitLength_{};

    void transform(const std::array<unsigned char, 64>& block) {
        std::array<std::uint32_t, 64> words{};
        for (std::size_t index = 0; index < 16; ++index) {
            words[index] =
                static_cast<std::uint32_t>(block[index * 4]) << 24U
                | static_cast<std::uint32_t>(block[index * 4 + 1])
                    << 16U
                | static_cast<std::uint32_t>(block[index * 4 + 2])
                    << 8U
                | static_cast<std::uint32_t>(block[index * 4 + 3]);
        }
        for (std::size_t index = 16; index < words.size(); ++index) {
            const std::uint32_t first =
                std::rotr(words[index - 15], 7)
                ^ std::rotr(words[index - 15], 18)
                ^ (words[index - 15] >> 3U);
            const std::uint32_t second =
                std::rotr(words[index - 2], 17)
                ^ std::rotr(words[index - 2], 19)
                ^ (words[index - 2] >> 10U);
            words[index] =
                words[index - 16] + first + words[index - 7] + second;
        }
        std::uint32_t a = state_[0];
        std::uint32_t b = state_[1];
        std::uint32_t c = state_[2];
        std::uint32_t d = state_[3];
        std::uint32_t e = state_[4];
        std::uint32_t f = state_[5];
        std::uint32_t g = state_[6];
        std::uint32_t h = state_[7];
        for (std::size_t index = 0; index < words.size(); ++index) {
            const std::uint32_t sigmaOne =
                std::rotr(e, 6) ^ std::rotr(e, 11)
                ^ std::rotr(e, 25);
            const std::uint32_t choose =
                (e & f) ^ (~e & g);
            const std::uint32_t first =
                h + sigmaOne + choose + constants_[index]
                + words[index];
            const std::uint32_t sigmaZero =
                std::rotr(a, 2) ^ std::rotr(a, 13)
                ^ std::rotr(a, 22);
            const std::uint32_t majority =
                (a & b) ^ (a & c) ^ (b & c);
            const std::uint32_t second = sigmaZero + majority;
            h = g;
            g = f;
            f = e;
            e = d + first;
            d = c;
            c = b;
            b = a;
            a = first + second;
        }
        state_[0] += a;
        state_[1] += b;
        state_[2] += c;
        state_[3] += d;
        state_[4] += e;
        state_[5] += f;
        state_[6] += g;
        state_[7] += h;
    }
};

} // namespace

std::vector<std::byte> ManagedWorldBundle::packTar(
    const std::filesystem::path& projectDirectory,
    ManagedWorldBundleLimits limits) {
    if (limits.maxEntries == 0 || limits.maxExpandedBytes == 0
        || limits.maxArchiveBytes == 0) {
        throw std::invalid_argument(
            "Managed world bundle limits must be positive");
    }
    const std::filesystem::path root =
        std::filesystem::weakly_canonical(projectDirectory);
    if (std::filesystem::exists(root / ".save-journal")) {
        throw std::runtime_error(
            "Managed world has an unfinished save; reopen it before packaging");
    }
    if (!std::filesystem::is_directory(root)
        || !std::filesystem::is_regular_file(
            root / "manifest.json")) {
        throw std::runtime_error(
            "Managed world project requires a regular root manifest.json");
    }
    const auto readManifest = [&]() {
        std::ifstream stream(root / "manifest.json", std::ios::binary);
        if (!stream) {
            throw std::runtime_error("Could not read managed world manifest");
        }
        std::string result{
            std::istreambuf_iterator<char>(stream),
            std::istreambuf_iterator<char>(),
        };
        if (stream.bad()) {
            throw std::runtime_error("Could not read managed world manifest");
        }
        return result;
    };
    const std::string originalManifest = readManifest();

    std::vector<std::pair<std::string, std::filesystem::path>> files;
    std::uint64_t expandedBytes{};
    for (const auto& entry :
         std::filesystem::recursive_directory_iterator(root)) {
        if (std::filesystem::exists(root / ".save-journal")) {
            throw std::runtime_error(
                "Managed world changed while packaging");
        }
        const std::filesystem::file_status status =
            entry.symlink_status();
        if (std::filesystem::is_symlink(status)) {
            throw std::runtime_error(
                "Managed world projects may not contain symbolic links");
        }
        if (std::filesystem::is_directory(status)) continue;
        if (!std::filesystem::is_regular_file(status)) {
            throw std::runtime_error(
                "Managed world projects may contain only regular files");
        }
        std::error_code linkError;
        const std::uintmax_t links =
            std::filesystem::hard_link_count(entry.path(), linkError);
        if (!linkError && links != 1) {
            throw std::runtime_error(
                "Managed world projects may not contain hard links");
        }
        const std::uintmax_t fileSize =
            std::filesystem::file_size(entry.path());
        if (fileSize > limits.maxExpandedBytes
            || expandedBytes > limits.maxExpandedBytes - fileSize) {
            throw std::runtime_error(
                "Managed world project exceeds the expansion limit");
        }
        expandedBytes += fileSize;
        const std::string relative = validateArchivePath(
            detail::utf8Bytes(
                entry.path().lexically_relative(root).generic_u8string()));
        files.emplace_back(relative, entry.path());
    }
    if (files.empty() || files.size() > limits.maxEntries) {
        throw std::runtime_error(
            "Managed world project has an invalid number of files");
    }
    std::sort(
        files.begin(), files.end(),
        [](const auto& first, const auto& second) {
            return first.first < second.first;
        });

    std::vector<std::byte> archive;
    archive.reserve(static_cast<std::size_t>(
        std::min<std::uint64_t>(
            limits.maxArchiveBytes,
            expandedBytes + files.size() * 1024ULL + 1024ULL)));
    std::array<std::byte, kTarBlockSize> padding{};
    std::array<char, 64 * 1024> readBuffer{};
    for (const auto& [relative, path] : files) {
        const std::uint64_t fileSize =
            std::filesystem::file_size(path);
        const auto header = tarHeader(relative, fileSize);
        appendBytes(archive, header, limits);
        std::ifstream input(path, std::ios::binary);
        if (!input) {
            throw std::runtime_error(
                "Could not read managed world project file: "
                + detail::pathToUtf8(path));
        }
        std::uint64_t remaining = fileSize;
        while (remaining != 0) {
            const std::size_t wanted = static_cast<std::size_t>(
                std::min<std::uint64_t>(
                    remaining, readBuffer.size()));
            input.read(
                readBuffer.data(),
                static_cast<std::streamsize>(wanted));
            if (input.gcount()
                != static_cast<std::streamsize>(wanted)) {
                throw std::runtime_error(
                    "Managed world project changed while packaging");
            }
            appendBytes(
                archive,
                std::as_bytes(std::span(
                    readBuffer.data(), wanted)),
                limits);
            remaining -= wanted;
        }
        const std::size_t remainder =
            static_cast<std::size_t>(fileSize % kTarBlockSize);
        if (remainder != 0) {
            appendBytes(
                archive,
                std::span<const std::byte>(
                    padding.data(), kTarBlockSize - remainder),
                limits);
        }
    }
    appendBytes(archive, padding, limits);
    appendBytes(archive, padding, limits);
    if (std::filesystem::exists(root / ".save-journal")
        || readManifest() != originalManifest) {
        throw std::runtime_error("Managed world changed while packaging");
    }
    static_cast<void>(inspectTar(archive, limits));
    return archive;
}

void ManagedWorldBundle::extractTar(
    std::span<const std::byte> archive,
    const std::filesystem::path& destination,
    ManagedWorldBundleLimits limits) {
    const std::vector<TarEntry> entries =
        inspectTar(archive, limits);
    if (std::filesystem::exists(destination)) {
        throw std::runtime_error(
            "Managed world extraction destination already exists");
    }
    std::filesystem::create_directories(destination);
    protectDirectory(destination);
    try {
        const std::filesystem::path root =
            std::filesystem::weakly_canonical(destination);
        for (const TarEntry& entry : entries) {
            const auto output = root / std::filesystem::path(
                std::u8string(entry.path.begin(), entry.path.end()));
            const auto relative = output.lexically_normal().lexically_relative(root);
            if (relative.empty() || *relative.begin() == "..") {
                throw std::runtime_error(
                    "World snapshot extraction escaped its cache root");
            }
            if (entry.directory) {
                std::filesystem::create_directories(output);
                protectDirectory(output);
                continue;
            }
            std::filesystem::create_directories(
                output.parent_path());
            for (std::filesystem::path current =
                     output.parent_path();
                 current != root
                 && current.native().size() >= root.native().size();
                 current = current.parent_path()) {
                protectDirectory(current);
            }
            std::ofstream stream(
                output, std::ios::binary | std::ios::trunc);
            if (!stream) {
                throw std::runtime_error(
                    "Could not create managed world cache file");
            }
            if (entry.size != 0) {
                stream.write(
                    reinterpret_cast<const char*>(
                        archive.data() + entry.dataOffset),
                    static_cast<std::streamsize>(entry.size));
            }
            stream.close();
            if (!stream) {
                throw std::runtime_error(
                    "Could not write managed world cache file");
            }
            protectFile(output);
        }
    } catch (...) {
        std::error_code ignored;
        std::filesystem::remove_all(destination, ignored);
        throw;
    }
}

namespace {

// Encode directly into the final request to avoid a second full archive copy.
std::string encodeBase64(std::span<const std::byte> content,
                         std::string_view prefix, std::string_view suffix) {
    static constexpr char alphabet[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
        "abcdefghijklmnopqrstuvwxyz"
        "0123456789+/";
    std::string result;
    result.reserve(prefix.size() + (content.size() + 2U) / 3U * 4U + suffix.size());
    result.append(prefix);
    for (std::size_t offset = 0; offset < content.size();
         offset += 3) {
        const std::uint32_t first = byteValue(content[offset]);
        const std::uint32_t second =
            offset + 1 < content.size()
            ? byteValue(content[offset + 1]) : 0U;
        const std::uint32_t third =
            offset + 2 < content.size()
            ? byteValue(content[offset + 2]) : 0U;
        const std::uint32_t value =
            first << 16U | second << 8U | third;
        result.push_back(alphabet[(value >> 18U) & 0x3fU]);
        result.push_back(alphabet[(value >> 12U) & 0x3fU]);
        result.push_back(
            offset + 1 < content.size()
            ? alphabet[(value >> 6U) & 0x3fU] : '=');
        result.push_back(
            offset + 2 < content.size()
            ? alphabet[value & 0x3fU] : '=');
    }
    result.append(suffix);
    return result;
}

} // namespace

std::string managedWorldBase64(std::span<const std::byte> content) {
    return encodeBase64(content, {}, {});
}

std::string managedWorldUploadJson(
    std::span<const std::byte> archive, std::uint64_t expectedRevision) {
    return encodeBase64(archive, R"({"content_base64":")",
        R"(","expected_world_revision":)" + std::to_string(expectedRevision) + "}\n");
}

std::string managedWorldSha256(
    std::span<const std::byte> content) {
    Sha256 hash;
    hash.update(content);
    const auto digest = hash.finish();
    static constexpr char digits[] = "0123456789abcdef";
    std::string result;
    result.reserve(64);
    for (const unsigned char value : digest) {
        result.push_back(digits[value >> 4U]);
        result.push_back(digits[value & 0x0fU]);
    }
    return result;
}

} // namespace lumen
