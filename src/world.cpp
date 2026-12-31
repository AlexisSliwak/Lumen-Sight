#include "detail/filesystem_path.hpp"
#include "lumen/world.hpp"
#include "detail/json.hpp"
#include "detail/person_playback.hpp"
#include "detail/project_file_lock.hpp"
#include "detail/read_file.hpp"
#include "detail/spatial_ray.hpp"
#include "detail/surface_intersection.hpp"

#include <algorithm>
#include <array>
#include <bit>
#include <charconv>
#include <cmath>
#include <cstring>
#include <fstream>
#include <iomanip>
#include <limits>
#include <locale>
#include <mutex>
#include <set>
#include <sstream>
#include <stdexcept>
#include <string_view>
#include <system_error>
#include <type_traits>
#include <utility>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif

namespace lumen {
namespace {

std::mutex projectStorageMutex;

// Keep the manifest last: it is the commit record for these fixed schema-v3
// paths. A journal protects every replaced record until publication finishes.
constexpr std::array<const char*, 7> kWorldFileNames{
    "chunks/voxels.lvx", "surfaces.lvs", "entities.lve", "labels.lvl",
    "paths.lvp", "managed.lmc", "manifest.json",
};
struct WorldRecord {
    std::string_view bytes;
    std::uint64_t checksum{};
};
using WorldRecords = std::array<WorldRecord, kWorldFileNames.size()>;

// std::quoted inserters can use an unchecked temporary stream internally.
// Build the same record encoding with string operations that propagate OOM.
[[nodiscard]] std::string quotedRecordString(std::string_view value) {
    std::string result;
    result.reserve(value.size());
    result.push_back('"');
    for (char character : value) {
        if (character == '"' || character == '\\') result.push_back('\\');
        result.push_back(character);
    }
    result.push_back('"');
    return result;
}

// std::quoted escapes quotes and backslashes, but preserves embedded newlines.
// Read a logical record so every quoted field round-trips without changing the
// on-disk format; ordinary unquoted newlines still delimit records.
bool readQuotedRecord(std::istream& input, std::string& record) {
    record.clear();
    bool quoted{};
    bool escaped{};
    char character{};
    while (input.get(character)) {
        if (character == '\n' && !quoted) return true;
        record.push_back(character);
        if (escaped) {
            escaped = false;
        } else if (quoted && character == '\\') {
            escaped = true;
        } else if (character == '"') {
            quoted = !quoted;
        }
    }
    return !record.empty();
}

[[nodiscard]] std::int64_t floorDiv(std::int64_t value, std::int64_t divisor) {
    std::int64_t result = value / divisor;
    const std::int64_t remainder = value % divisor;
    if (remainder != 0 && ((remainder < 0) != (divisor < 0))) {
        --result;
    }
    return result;
}

[[nodiscard]] std::int64_t positiveMod(std::int64_t value, std::int64_t divisor) {
    const std::int64_t result = value % divisor;
    return result < 0 ? result + std::abs(divisor) : result;
}

[[nodiscard]] std::string lower(std::string value) {
    std::transform(value.begin(), value.end(), value.begin(), [](unsigned char character) {
        return static_cast<char>(std::tolower(character));
    });
    return value;
}

template <typename Value>
[[nodiscard]] Value invalid(const std::string& kind, const std::string& value) {
    throw std::invalid_argument("Unknown " + kind + ": " + value);
}

[[nodiscard]] Vec3 cross(const Vec3& lhs, const Vec3& rhs) {
    return {
        lhs.y * rhs.z - lhs.z * rhs.y,
        lhs.z * rhs.x - lhs.x * rhs.z,
        lhs.x * rhs.y - lhs.y * rhs.x,
    };
}

[[nodiscard]] Vec3 interpolateDirection(
    const Vec3& firstValue, const Vec3& secondValue, double amount) {
    constexpr double pi = 3.14159265358979323846;
    const Vec3 first = normalized(firstValue);
    const Vec3 second = normalized(secondValue);
    const double cosine = std::clamp(dot(first, second), -1.0, 1.0);
    if (cosine > 1.0 - 1e-10) {
        return normalized(first * (1.0 - amount) + second * amount);
    }
    if (cosine < -1.0 + 1e-10) {
        Vec3 reference = std::abs(first.x) <= std::abs(first.y)
            && std::abs(first.x) <= std::abs(first.z)
            ? Vec3{1.0, 0.0, 0.0}
            : (std::abs(first.y) <= std::abs(first.z)
                ? Vec3{0.0, 1.0, 0.0}
                : Vec3{0.0, 0.0, 1.0});
        const Vec3 orthogonal = normalized(cross(first, reference));
        return normalized(
            first * std::cos(pi * amount)
            + orthogonal * std::sin(pi * amount));
    }
    const double angle = std::acos(cosine);
    const double sine = std::sin(angle);
    return normalized(
        first * (std::sin((1.0 - amount) * angle) / sine)
        + second * (std::sin(amount * angle) / sine));
}

[[nodiscard]] std::pair<std::int64_t, std::int64_t> timelineRateRatio(
    TimelineRate rate) {
    switch (rate) {
    case TimelineRate::Quarter: return {1, 4};
    case TimelineRate::Half: return {1, 2};
    case TimelineRate::Normal: return {1, 1};
    case TimelineRate::Double: return {2, 1};
    case TimelineRate::Quadruple: return {4, 1};
    }
    return {1, 1};
}

// A surface hit is a point of the segment that lies on the plane and projects
// into the outline along the dominant normal axis. Enclose the outline as
// projected onto the plane, because a snapshot's vertices need not be planar.
// Surfaces without a usable plane get infinite bounds, which are never indexed.
[[nodiscard]] Aabb surfaceSearchBounds(const SurfacePrimitive& surface, const Vec3& normal) {
    const auto& vertices = surface.vertices;
    constexpr double infinity = std::numeric_limits<double>::infinity();
    constexpr Aabb unbounded{{-infinity, -infinity, -infinity}, {infinity, infinity, infinity}};
    Aabb bounds{vertices.front(), vertices.front()};
    bool usable = false;
    for (const Vec3& vertex : vertices) {
        if (!finite(vertex)) return unbounded;
        detail::include(bounds, vertex);
        for (const auto axis : {&Vec3::x, &Vec3::y, &Vec3::z}) {
            // The dominant component of a unit normal is at least 1/sqrt(3).
            if (!(std::abs(normal.*axis) >= 0.5)) continue;
            usable = true;
            Vec3 projected = vertex;
            projected.*axis -= dot(normal, vertex - vertices.front()) / normal.*axis;
            detail::include(bounds, projected);
        }
    }
    if (!usable) return unbounded;
    for (const auto axis : {&Vec3::x, &Vec3::y, &Vec3::z}) {
        // Covers the plane and outline tolerances of hits and occupancy.
        const double padding = 2e-5 + 16 * std::numeric_limits<double>::epsilon()
            * std::max(std::abs(bounds.min.*axis), std::abs(bounds.max.*axis));
        bounds.min.*axis -= padding;
        bounds.max.*axis += padding;
    }
    return bounds;
}

constexpr std::uint64_t kFnv1aOffset = 14695981039346656037ULL;

inline void fnv1aUpdate(std::uint64_t& hash, std::string_view text) {
    std::uint64_t result = hash;
    for (const char character : text) {
        result ^= static_cast<unsigned char>(character);
        result *= 1099511628211ULL;
    }
    hash = result;
}

[[nodiscard]] std::uint64_t fnv1a(std::string_view text) {
    std::uint64_t result = kFnv1aOffset;
    fnv1aUpdate(result, text);
    return result;
}

[[nodiscard]] std::uint64_t streamFnv1a(const std::filesystem::path& path) {
    std::ifstream input(path, std::ios::binary);
    if (!input) {
        throw std::runtime_error("Could not read " + detail::pathToUtf8(path));
    }
    std::vector<char> buffer(64U * 1024U);
    std::uint64_t hash = kFnv1aOffset;
    while (input) {
        input.read(buffer.data(), static_cast<std::streamsize>(buffer.size()));
        const auto got = input.gcount();
        if (got > 0) {
            fnv1aUpdate(hash, std::string_view(buffer.data(), static_cast<std::size_t>(got)));
        }
    }
    if (input.bad()) {
        throw std::runtime_error("Read failed for " + detail::pathToUtf8(path));
    }
    return hash;
}

void copyFileAtomic(const std::filesystem::path& source, const std::filesystem::path& target) {
    std::filesystem::create_directories(target.parent_path());
    const std::filesystem::path temporary = detail::withSuffix(target, ".tmp");
    {
        std::ifstream input(source, std::ios::binary);
        if (!input) throw std::runtime_error("Could not read " + detail::pathToUtf8(source));
        std::ofstream output(temporary, std::ios::binary | std::ios::trunc);
        if (!output) throw std::runtime_error("Could not write " + detail::pathToUtf8(temporary));
        std::vector<char> buffer(64U * 1024U);
        while (input) {
            input.read(buffer.data(), static_cast<std::streamsize>(buffer.size()));
            const auto got = input.gcount();
            if (got > 0) {
                output.write(buffer.data(), got);
                if (!output) throw std::runtime_error("Write failed for " + detail::pathToUtf8(temporary));
            }
        }
        if (input.bad()) throw std::runtime_error("Read failed for " + detail::pathToUtf8(source));
        output.close();
        if (!output) throw std::runtime_error("Write failed for " + detail::pathToUtf8(temporary));
    }
#ifdef _WIN32
    if (MoveFileExW(
            temporary.c_str(), target.c_str(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) == 0) {
        throw std::runtime_error("Could not atomically replace " + detail::pathToUtf8(target)
            + " (Windows error "
            + std::to_string(static_cast<unsigned long>(GetLastError())) + ")");
    }
#else
    std::error_code error;
    std::filesystem::rename(temporary, target, error);
    if (error) {
        throw std::runtime_error("Could not atomically replace " + detail::pathToUtf8(target)
            + ": " + error.message());
    }
#endif
}

void atomicWrite(const std::filesystem::path& path, std::string_view content) {
    std::filesystem::create_directories(path.parent_path());
    const std::filesystem::path temporary = detail::withSuffix(path, ".tmp");
    {
        std::ofstream output(temporary, std::ios::binary | std::ios::trunc);
        if (!output) {
            throw std::runtime_error("Could not write " + detail::pathToUtf8(temporary));
        }
        if (!content.empty()) {
            output.write(content.data(), static_cast<std::streamsize>(content.size()));
        }
        output.close();
        if (!output) {
            throw std::runtime_error("Write failed for " + detail::pathToUtf8(temporary));
        }
    }
#ifdef _WIN32
    if (MoveFileExW(
            temporary.c_str(), path.c_str(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) == 0) {
        throw std::runtime_error("Could not atomically replace " + detail::pathToUtf8(path)
            + " (Windows error "
            + std::to_string(static_cast<unsigned long>(GetLastError())) + ")");
    }
#else
    std::error_code error;
    std::filesystem::rename(temporary, path, error);
    if (error) {
        throw std::runtime_error("Could not atomically replace " + detail::pathToUtf8(path)
            + ": " + error.message());
    }
#endif
}

[[nodiscard]] std::string readText(const std::filesystem::path& path) {
    std::ifstream input(path, std::ios::binary);
    if (!input) {
        throw std::runtime_error("Could not read " + detail::pathToUtf8(path));
    }
    auto bytes = detail::readFileBytes(input, std::filesystem::file_size(path));
    if (!bytes) throw std::runtime_error("Read failed for " + detail::pathToUtf8(path));
    return std::move(*bytes);
}

// A warm save normally compares a large unchanged voxel file. Compare in
// bounded pieces instead of materializing another serialized grid in memory.
[[nodiscard]] bool matchesRecord(
    const std::filesystem::path& path, std::string_view expected) {
    if (std::filesystem::file_size(path) != expected.size()) return false;
    std::ifstream input(path, std::ios::binary);
    if (!input) throw std::runtime_error("Could not read " + detail::pathToUtf8(path));
    std::array<char, 32 * 1024> block;
    while (!expected.empty()) {
        const auto n = std::min(block.size(), expected.size());
        if (!input.read(block.data(), static_cast<std::streamsize>(n))) {
            throw std::runtime_error("Read failed for " + detail::pathToUtf8(path));
        }
        if (expected.substr(0, n) != std::string_view(block.data(), n)) return false;
        expected.remove_prefix(n);
    }
    return input.peek() == std::char_traits<char>::eof() && !input.bad();
}

[[nodiscard]] bool fileHasChecksum(
    const std::filesystem::path& path, std::uint64_t checksum) {
    return std::filesystem::is_regular_file(std::filesystem::symlink_status(path))
        && streamFnv1a(path) == checksum;
}

void removeSaveJournal(const std::filesystem::path& journal) {
    std::error_code ignored;
    // A completed rollback no longer needs its backups. Retire the marker
    // first so a crash during cleanup cannot leave an armed partial rollback.
    std::filesystem::remove(journal / "ready", ignored);
    if (!ignored) std::filesystem::remove_all(journal, ignored);
}

void recoverInterruptedSave(const std::filesystem::path& projectDirectory) {
    const std::filesystem::path journal = projectDirectory / ".save-journal";
    if (!std::filesystem::exists(journal)) return;
    if (!std::filesystem::is_directory(journal)
        || std::filesystem::is_symlink(journal)) {
        throw std::runtime_error("World save journal is not a regular directory");
    }
    const std::filesystem::path ready = journal / "ready";
    const auto readyStatus = std::filesystem::symlink_status(ready);
    if (!std::filesystem::exists(readyStatus)) {
        // Publication never begins until the complete backup has a marker.
        removeSaveJournal(journal);
        return;
    }

    if (!std::filesystem::is_regular_file(readyStatus)) {
        throw std::runtime_error("World save journal marker is not a regular file");
    }
    std::istringstream metadata(readText(ready));
    std::string magic;
    int version{};
    if (!(metadata >> magic >> version)
        || magic != "LUMEN_SAVE_JOURNAL" || (version != 1 && version != 2)) {
        throw std::runtime_error("World save journal metadata is invalid");
    }
    std::array<bool, kWorldFileNames.size()> existed{};
    std::array<bool, kWorldFileNames.size()> unchanged{};
    std::array<std::uint64_t, kWorldFileNames.size()> previousChecksums{};
    std::array<std::uint64_t, kWorldFileNames.size()> nextChecksums{};
    for (std::size_t index = 0; index < kWorldFileNames.size(); ++index) {
        if (!(metadata >> existed[index] >> std::hex
              >> previousChecksums[index] >> nextChecksums[index] >> std::dec)
            || (version == 2 && !(metadata >> unchanged[index]))) {
            throw std::runtime_error("World save journal records are truncated");
        }
        if (!existed[index] && (previousChecksums[index] != 0
            || std::filesystem::exists(std::filesystem::symlink_status(
                journal / "previous" / kWorldFileNames[index])))) {
            throw std::runtime_error("Inconsistent missing world record");
        }
        if (unchanged[index] && (!existed[index] || previousChecksums[index] != nextChecksums[index])) {
            throw std::runtime_error("Inconsistent unchanged world record");
        }
    }
    metadata >> std::ws;
    if (!metadata.eof()) {
        throw std::runtime_error("World save journal has trailing metadata");
    }

    bool committed = true;
    for (std::size_t index = 0; index < kWorldFileNames.size(); ++index) {
        if (!committed && existed[index] && !unchanged[index]) continue;
        const auto target = projectDirectory / kWorldFileNames[index];
        const bool matches = fileHasChecksum(target, nextChecksums[index]);
        // On a failed first save only a file published by this transaction
        // may be removed. Validate these too before restoring anything.
        if (!existed[index] && !matches
            && std::filesystem::exists(std::filesystem::symlink_status(target))) {
            throw std::runtime_error("Unexpected file at a previously absent world record");
        }
        // An unchanged record is part of both generations and has no backup.
        // Never begin rollback if an external change put both at risk.
        if (unchanged[index] && !matches) {
            throw std::runtime_error("Unchanged world record is missing or corrupt");
        }
        committed = committed && matches;
    }
    if (!committed) {
        // Validate every backup before restoring any record. Keep the backups
        // intact so interruption during rollback is recoverable on the next open.
        std::array<std::string, kWorldFileNames.size()> previous;
        for (std::size_t index = 0; index < kWorldFileNames.size(); ++index) {
            if (!existed[index] || unchanged[index]) continue;
            previous[index] = readText(journal / "previous" / kWorldFileNames[index]);
            if (fnv1a(previous[index]) != previousChecksums[index]) {
                throw std::runtime_error("World save journal backup checksum mismatch");
            }
        }
        for (std::size_t index = 0; index < kWorldFileNames.size(); ++index) {
            if (unchanged[index]) continue;
            const std::filesystem::path target = projectDirectory / kWorldFileNames[index];
            if (existed[index]) {
                if (!fileHasChecksum(target, previousChecksums[index])) {
                    atomicWrite(target, previous[index]);
                }
            } else {
                std::filesystem::remove(target);
            }
        }
    }
    removeSaveJournal(journal);
}

void publishWorldFiles(
    const std::filesystem::path& projectDirectory,
    const WorldRecords& contents) {
    const std::filesystem::path journal = projectDirectory / ".save-journal";
    if (!std::filesystem::create_directory(journal)) {
        throw std::runtime_error("Could not acquire the world save journal");
    }
    try {
        std::ostringstream metadata;
        metadata.exceptions(std::ios::badbit | std::ios::failbit);
        metadata << "LUMEN_SAVE_JOURNAL 2\n";
        std::array<bool, kWorldFileNames.size()> unchanged{};
        for (std::size_t index = 0; index < kWorldFileNames.size(); ++index) {
            const std::filesystem::path relative = kWorldFileNames[index];
            const std::filesystem::path current = projectDirectory / relative;
            const auto status = std::filesystem::symlink_status(current);
            const bool existed = std::filesystem::exists(status);
            std::uint64_t previousChecksum{};
            if (existed) {
                if (!std::filesystem::is_regular_file(status)) {
                    throw std::runtime_error("World record is not a regular file: "
                        + detail::pathToUtf8(current));
                }
                // A matching checksum alone cannot establish byte equality.
                unchanged[index] = matchesRecord(current, contents[index].bytes);
                if (unchanged[index]) {
                    previousChecksum = contents[index].checksum;
                } else {
                    previousChecksum = streamFnv1a(current);
                    const std::filesystem::path backup = journal / "previous" / relative;
                    std::filesystem::create_directories(backup.parent_path());
                    // atomicWrite replaces current via rename onto a new inode,
                    // so a hard-link backup preserves the original bytes with
                    // zero duplicate disk I/O; fall back to streaming copy if unsupported.
                    std::error_code linkError;
                    std::filesystem::create_hard_link(current, backup, linkError);
                    if (linkError) {
                        copyFileAtomic(current, backup);
                    }
                }
            }
            metadata << existed << ' ' << std::hex << previousChecksum
                     << ' ' << contents[index].checksum << std::dec
                     << ' ' << unchanged[index] << '\n';
        }
        // The ready marker follows every backup and precedes all replacements.
        atomicWrite(journal / "ready", metadata.str());
        for (std::size_t index = 0; index < kWorldFileNames.size(); ++index) {
            if (!unchanged[index]) {
                atomicWrite(projectDirectory / kWorldFileNames[index], contents[index].bytes);
            }
        }
    } catch (...) {
        recoverInterruptedSave(projectDirectory);
        throw;
    }
    removeSaveJournal(journal);
}

[[nodiscard]] std::optional<std::uint64_t> manifestChecksum(
    const detail::JsonValue& manifest, const std::string& name) {
    const auto* object = manifest.object();
    if (!object) return std::nullopt;
    const auto checksums = object->find("checksums");
    if (checksums == object->end() || !checksums->second.object()) return std::nullopt;
    const auto* values = checksums->second.object();
    const auto found = values->find(name);
    if (found == values->end()) return std::nullopt;
    const auto* hex = std::get_if<std::string>(&found->second.value);
    if (!hex || hex->empty() || hex->size() > 16
        || !std::all_of(hex->begin(), hex->end(), [](unsigned char c) {
            return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
        })) return std::nullopt;
    try {
        return std::stoull(*hex, nullptr, 16);
    } catch (...) {
        return std::nullopt;
    }
}

void verifyChecksumValue(
    const detail::JsonValue& manifest, const std::string& name,
    std::uint64_t actual) {
    const std::optional<std::uint64_t> expected = manifestChecksum(manifest, name);
    if (!expected) {
        throw std::runtime_error("Missing checksum for " + name);
    }
    if (*expected != actual) {
        throw std::runtime_error("Checksum mismatch for " + name);
    }
}

void verifyChecksum(
    const detail::JsonValue& manifest, const std::string& name,
    const std::string& content) {
    verifyChecksumValue(manifest, name, fnv1a(content));
}

std::uint32_t manifestSchemaVersion(const detail::JsonValue& manifest) {
    const auto* object = manifest.object();
    if (object) {
        const auto found = object->find("schema_version");
        if (found != object->end()) {
            const auto* number = std::get_if<double>(&found->second.value);
            if (number && (*number == 1 || *number == 2 || *number == 3)) {
                return static_cast<std::uint32_t>(*number);
            }
        }
    }
    throw std::runtime_error("Unsupported or missing world schema version");
}

[[nodiscard]] std::string_view enumName(PrecisionLevel value) {
    switch (value) {
    case PrecisionLevel::Base: return "base";
    case PrecisionLevel::Fine: return "fine";
    case PrecisionLevel::Detail: return "detail";
    }
    return "unknown";
}

[[nodiscard]] std::string_view enumName(Provenance value) {
    switch (value) {
    case Provenance::Reconstructed: return "reconstructed";
    case Provenance::Authored: return "authored";
    case Provenance::Imported: return "imported";
    }
    return "unknown";
}

[[nodiscard]] std::string_view enumName(SemanticClass value) {
    switch (value) {
    case SemanticClass::Unknown: return "unknown";
    case SemanticClass::Structure: return "structure";
    case SemanticClass::Door: return "door";
    case SemanticClass::Window: return "window";
    case SemanticClass::Fixture: return "fixture";
    case SemanticClass::Furniture: return "furniture";
    case SemanticClass::Clutter: return "clutter";
    }
    return "unknown";
}

[[nodiscard]] std::string_view enumName(Material value) {
    switch (value) {
    case Material::Solid: return "solid";
    case Material::Mirror: return "mirror";
    }
    return "unknown";
}

template <typename T>
concept HasFloatFromChars = requires(const char* first, const char* last, T& out) {
    std::from_chars(first, last, out);
};

[[nodiscard]] inline bool scanPrecision(std::string_view token, PrecisionLevel& value) {
    if (token.empty()) return false;
    switch (token[0]) {
    case 'b': if (token == "base") { value = PrecisionLevel::Base; return true; } break;
    case 'f': if (token == "fine") { value = PrecisionLevel::Fine; return true; } break;
    case 'd': if (token == "detail") { value = PrecisionLevel::Detail; return true; } break;
    default: break;
    }
    return false;
}

[[nodiscard]] inline bool scanSemantic(std::string_view token, SemanticClass& value) {
    if (token.empty()) return false;
    switch (token[0]) {
    case 'u': if (token == "unknown") { value = SemanticClass::Unknown; return true; } break;
    case 's': if (token == "structure") { value = SemanticClass::Structure; return true; } break;
    case 'd': if (token == "door") { value = SemanticClass::Door; return true; } break;
    case 'w': if (token == "window") { value = SemanticClass::Window; return true; } break;
    case 'f':
        if (token == "fixture") { value = SemanticClass::Fixture; return true; }
        if (token == "furniture") { value = SemanticClass::Furniture; return true; }
        break;
    case 'c': if (token == "clutter") { value = SemanticClass::Clutter; return true; } break;
    default: break;
    }
    return false;
}

[[nodiscard]] inline bool scanMaterial(std::string_view token, Material& value) {
    if (token.empty()) return false;
    switch (token[0]) {
    case 's': if (token == "solid") { value = Material::Solid; return true; } break;
    case 'm': if (token == "mirror") { value = Material::Mirror; return true; } break;
    default: break;
    }
    return false;
}

[[nodiscard]] inline bool scanProvenance(std::string_view token, Provenance& value) {
    if (token.empty()) return false;
    switch (token[0]) {
    case 'r': if (token == "reconstructed") { value = Provenance::Reconstructed; return true; } break;
    case 'a': if (token == "authored") { value = Provenance::Authored; return true; } break;
    case 'i': if (token == "imported") { value = Provenance::Imported; return true; } break;
    default: break;
    }
    return false;
}

// Voxel records are unquoted words, so the canonical spelling written by save
// can be scanned in place. Accept only spellings that stream extraction reads
// identically; readVoxels falls back to a stream for everything else.
class VoxelScanner {
public:
    explicit VoxelScanner(std::string_view text)
        : cur_(text.data()), end_(text.data() + text.size()) {}

    void reset(std::string_view text) {
        cur_ = text.data();
        end_ = text.data() + text.size();
    }

    // Text from the start of the next record.
    [[nodiscard]] std::string_view remaining() {
        skipWs();
        return {cur_, static_cast<std::size_t>(end_ - cur_)};
    }

    // Consumes nothing unless the whole record is canonical.
    [[nodiscard]] bool next(VoxelKey& key, VoxelCell& cell) {
        skipWs();
        const char* const start = cur_;
        if (cur_ == end_) return false;
        // Fast path: match the cached "<cx> <cy> <cz> <prec> " chunk prefix
        // with one memcmp, scan localIndex inline, then match the cached
        // cell suffix (" <tsdf> ... <locked>\n") with one memcmp.
        if (prevPrefixLen_ != 0
            && static_cast<std::size_t>(end_ - cur_) > prevPrefixLen_
            && std::memcmp(cur_, prevPrefix_, prevPrefixLen_) == 0) {
            cur_ += prevPrefixLen_;
            key.chunk = prevChunk_;
            if (fastUint16(key.localIndex)) {
                if (prevSuffixLen_ != 0
                    && static_cast<std::size_t>(end_ - cur_) >= prevSuffixLen_
                    && std::memcmp(cur_, prevSuffix_, prevSuffixLen_) == 0) {
                    cur_ += prevSuffixLen_;
                    cell = prevCell_;
                    return true;
                }
                const char* const cellStart = cur_;
                if (parseCell(cell)) {
                    cacheSuffix(cellStart, cur_, cell);
                    return true;
                }
            }
            cur_ = start;
        }
        const char* const prefixStart = cur_;
        if (cachedNumber(prevChunkX_, key.chunk.x)
            && cachedNumber(prevChunkY_, key.chunk.y)
            && cachedNumber(prevChunkZ_, key.chunk.z)
            && scanPrecision(word(), key.chunk.precision)) {
            if (cur_ < end_ && *cur_ == ' ') {
                const auto pLen = static_cast<std::size_t>((cur_ + 1) - prefixStart);
                if (pLen <= sizeof(prevPrefix_)) {
                    std::memcpy(prevPrefix_, prefixStart, pLen);
                    prevPrefixLen_ = static_cast<std::uint8_t>(pLen);
                    prevChunk_ = key.chunk;
                }
            }
            if (number(key.localIndex)) {
                const char* const cellStart = cur_;
                if (parseCell(cell)) {
                    cacheSuffix(cellStart, cur_, cell);
                    return true;
                }
            }
        }
        cur_ = start;
        return false;
    }

private:
    [[nodiscard]] bool fastUint16(std::uint16_t& out) {
        if (cur_ >= end_) return false;
        unsigned char c = static_cast<unsigned char>(*cur_);
        if (c < '0' || c > '9') return false;
        std::uint32_t v = static_cast<std::uint32_t>(c - '0');
        const char* p = cur_ + 1;
        while (p < end_) {
            c = static_cast<unsigned char>(*p);
            if (c < '0' || c > '9') break;
            v = v * 10U + static_cast<std::uint32_t>(c - '0');
            if (v > 65535U) return false;
            ++p;
        }
        if (p < end_ && !isWs(*p)) return false;
        cur_ = p;
        out = static_cast<std::uint16_t>(v);
        return true;
    }

    [[nodiscard]] bool parseCell(VoxelCell& cell) {
        return cachedNumber(prevTsdf_, cell.tsdf)
            && cachedNumber(prevOcc_, cell.occupancy)
            && cachedNumber(prevConf_, cell.confidence)
            && scanSemantic(word(), cell.semantic)
            && scanMaterial(word(), cell.material)
            && cachedNumber(prevRev_, cell.lastObservedRevision)
            && scanProvenance(word(), cell.provenance)
            && flag(cell.locked);
    }

    void cacheSuffix(const char* cellStart, const char* cellEnd, const VoxelCell& cell) {
        const auto len = static_cast<std::size_t>(cellEnd - cellStart);
        if (len > 0 && len <= sizeof(prevSuffix_) && cellEnd < end_ && *cellEnd == '\n') {
            // Include the trailing '\n' only if the next record is also newline-delimited.
            if (len + 1U <= sizeof(prevSuffix_)) {
                std::memcpy(prevSuffix_, cellStart, len + 1U);
                prevSuffixLen_ = static_cast<std::uint8_t>(len + 1U);
                prevCell_ = cell;
                return;
            }
        }
        prevSuffixLen_ = 0;
    }

    char prevPrefix_[64]{};
    std::uint8_t prevPrefixLen_{};
    ChunkKey prevChunk_{};
    char prevSuffix_[128]{};
    std::uint8_t prevSuffixLen_{};
    VoxelCell prevCell_{};
    template <typename T>
    struct CachedToken {
        char text[32]{};
        std::uint8_t length{};
        T value{};
    };

    static inline bool isWs(char c) {
        return c == ' ' || (c >= '\t' && c <= '\r');
    }

    void skipWs() {
        while (cur_ < end_ && isWs(*cur_)) ++cur_;
    }

    [[nodiscard]] std::string_view word() {
        skipWs();
        const char* const start = cur_;
        while (cur_ < end_ && !isWs(*cur_)) ++cur_;
        return {start, static_cast<std::size_t>(cur_ - start)};
    }

    template <typename Number>
    [[nodiscard]] static bool parseToken(std::string_view token, Number& value) {
        if (token.empty()) return false;
        const char* const end = token.data() + token.size();
        if constexpr (std::is_integral_v<Number>) {
            const auto [last, error] = std::from_chars(token.data(), end, value);
            return error == std::errc{} && last == end;
        } else if constexpr (HasFloatFromChars<Number>) {
            const auto [last, error] = std::from_chars(token.data(), end, value);
            return error == std::errc{} && last == end && std::isfinite(value);
        } else {
            static_cast<void>(end);
            return false;
        }
    }

    template <typename Number>
    [[nodiscard]] bool number(Number& value) {
        return parseToken(word(), value);
    }

    template <typename Number>
    [[nodiscard]] bool cachedNumber(CachedToken<Number>& cache, Number& value) {
        const auto token = word();
        if (cache.length != 0 && token.size() == cache.length
            && std::memcmp(token.data(), cache.text, cache.length) == 0) {
            value = cache.value;
            return true;
        }
        if (!parseToken(token, value)) return false;
        if (token.size() <= sizeof(cache.text)) {
            std::memcpy(cache.text, token.data(), token.size());
            cache.length = static_cast<std::uint8_t>(token.size());
            cache.value = value;
        } else {
            cache.length = 0;
        }
        return true;
    }

    [[nodiscard]] bool flag(bool& value) {
        const auto token = word();
        if (token.size() != 1) return false;
        if (token[0] == '1') { value = true; return true; }
        if (token[0] == '0') { value = false; return true; }
        return false;
    }

    const char* cur_{};
    const char* end_{};
    CachedToken<std::int64_t> prevChunkX_{};
    CachedToken<std::int64_t> prevChunkY_{};
    CachedToken<std::int64_t> prevChunkZ_{};
    CachedToken<float> prevTsdf_{};
    CachedToken<float> prevOcc_{};
    CachedToken<float> prevConf_{};
    CachedToken<std::uint64_t> prevRev_{};
};

// The same text as a classic-locale stream with nine significant digits, which
// is enough for any float to round-trip.
void appendFloat(std::string& output, float value) {
    // libc++ requires a 13.3 deployment target for floating-point to_chars.
#if !defined(__APPLE__) || __ENVIRONMENT_MAC_OS_X_VERSION_MIN_REQUIRED__ >= 130300
    char text[32];
    const auto result = std::to_chars(
        text, text + sizeof(text), static_cast<double>(value), std::chars_format::general, 9);
    if (result.ec == std::errc{}) {
        output.append(text, result.ptr);
        return;
    }
#endif
    std::ostringstream stream;
    stream.exceptions(std::ios::badbit | std::ios::failbit);
    stream.imbue(std::locale::classic());
    stream << std::setprecision(9) << value;
    output += stream.view();
}

[[nodiscard]] std::string serializeVoxels(const VoxelGrid& voxels) {
    std::string output;
    output.reserve(voxels.size() * 80U);
    const auto integer = [&](auto value) {
        char text[24];
        output.append(text, std::to_chars(text, text + sizeof(text), value).ptr);
        output.push_back(' ');
    };
    const auto name = [&](auto value) {
        output += enumName(value);
        output.push_back(' ');
    };
    // Neighboring cells in a sorted grid almost always share chunk coordinates
    // and often repeat tsdf/occupancy/confidence. Reuse formatted bytes when equal.
    ChunkKey prevChunk{};
    std::size_t prevChunkOffset{};
    std::size_t prevChunkSize{};
    struct Previous {
        std::uint32_t bits{};
        std::size_t offset{};
        std::size_t size{};
    };
    std::array<Previous, 3> previous{};
    const auto real = [&](Previous& last, float value) {
        const auto bits = std::bit_cast<std::uint32_t>(value);
        const auto offset = output.size();
        if (last.size != 0 && last.bits == bits) {
            output.resize(offset + last.size);
            std::memcpy(output.data() + offset, output.data() + last.offset, last.size);
        } else {
            appendFloat(output, value);
        }
        last = {bits, offset, output.size() - offset};
        output.push_back(' ');
    };
    for (const auto& [key, cell] : voxels) {
        if (prevChunkSize != 0 && key.chunk == prevChunk) {
            const auto offset = output.size();
            output.resize(offset + prevChunkSize);
            std::memcpy(output.data() + offset, output.data() + prevChunkOffset, prevChunkSize);
        } else {
            prevChunkOffset = output.size();
            integer(key.chunk.x);
            integer(key.chunk.y);
            integer(key.chunk.z);
            name(key.chunk.precision);
            prevChunkSize = output.size() - prevChunkOffset;
            prevChunk = key.chunk;
        }
        integer(key.localIndex);
        real(previous[0], cell.tsdf);
        real(previous[1], cell.occupancy);
        real(previous[2], cell.confidence);
        name(cell.semantic);
        name(cell.material);
        integer(cell.lastObservedRevision);
        name(cell.provenance);
        output += cell.locked ? "1\n" : "0\n";
    }
    return output;
}

} // namespace

std::string toString(PrecisionLevel value) {
    return std::string(enumName(value));
}

std::string toString(Provenance value) {
    return std::string(enumName(value));
}

std::string toString(SemanticClass value) {
    return std::string(enumName(value));
}

std::string toString(EntityKind value) {
    switch (value) {
    case EntityKind::HingedDoor: return "hinged_door";
    case EntityKind::SlidingPanel: return "sliding_panel";
    case EntityKind::Window: return "window";
    case EntityKind::Camera: return "camera";
    case EntityKind::LightZone: return "light_zone";
    case EntityKind::Mirror: return "mirror";
    case EntityKind::Furniture: return "furniture";
    case EntityKind::Articulated: return "articulated";
    case EntityKind::Person: return "person";
    }
    return "unknown";
}

PrecisionLevel parsePrecisionLevel(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "base") return PrecisionLevel::Base;
    if (normalized == "fine") return PrecisionLevel::Fine;
    if (normalized == "detail") return PrecisionLevel::Detail;
    return invalid<PrecisionLevel>("precision", value);
}

Provenance parseProvenance(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "reconstructed") return Provenance::Reconstructed;
    if (normalized == "authored") return Provenance::Authored;
    if (normalized == "imported") return Provenance::Imported;
    return invalid<Provenance>("provenance", value);
}

SemanticClass parseSemanticClass(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "unknown") return SemanticClass::Unknown;
    if (normalized == "structure") return SemanticClass::Structure;
    if (normalized == "door") return SemanticClass::Door;
    if (normalized == "window") return SemanticClass::Window;
    if (normalized == "fixture") return SemanticClass::Fixture;
    if (normalized == "furniture") return SemanticClass::Furniture;
    if (normalized == "clutter") return SemanticClass::Clutter;
    return invalid<SemanticClass>("semantic class", value);
}

EntityKind parseEntityKind(const std::string& value) {
    const std::string normalized = lower(value);
    if (normalized == "hinged_door") return EntityKind::HingedDoor;
    if (normalized == "sliding_panel") return EntityKind::SlidingPanel;
    if (normalized == "window") return EntityKind::Window;
    if (normalized == "camera") return EntityKind::Camera;
    if (normalized == "light_zone") return EntityKind::LightZone;
    if (normalized == "mirror") return EntityKind::Mirror;
    if (normalized == "furniture") return EntityKind::Furniture;
    if (normalized == "articulated") return EntityKind::Articulated;
    if (normalized == "person") return EntityKind::Person;
    return invalid<EntityKind>("entity kind", value);
}

Aabb SpatialEntity::currentBounds() const {
    constexpr double radians = 3.14159265358979323846 / 180.0;
    const double amount = std::clamp(parameter, 0.0, 1.0);
    const Vec3 offset = openOffset * amount;
    const Vec3 angles = openRotationDegrees * (amount * radians);
    const double pitchCosine = std::cos(angles.x);
    const double pitchSine = std::sin(angles.x);
    const double yawCosine = std::cos(angles.y);
    const double yawSine = std::sin(angles.y);
    const double rollCosine = std::cos(angles.z);
    const double rollSine = std::sin(angles.z);
    const Vec3 pivot = closedBounds.min;
    Vec3 minimum{
        std::numeric_limits<double>::infinity(),
        std::numeric_limits<double>::infinity(),
        std::numeric_limits<double>::infinity(),
    };
    Vec3 maximum{
        -std::numeric_limits<double>::infinity(),
        -std::numeric_limits<double>::infinity(),
        -std::numeric_limits<double>::infinity(),
    };
    for (int corner = 0; corner < 8; ++corner) {
        Vec3 point{
            (corner & 1) != 0 ? closedBounds.max.x : closedBounds.min.x,
            (corner & 2) != 0 ? closedBounds.max.y : closedBounds.min.y,
            (corner & 4) != 0 ? closedBounds.max.z : closedBounds.min.z,
        };
        point = point - pivot;
        point = {
            point.x,
            point.y * pitchCosine - point.z * pitchSine,
            point.y * pitchSine + point.z * pitchCosine,
        };
        point = {
            point.x * yawCosine + point.z * yawSine,
            point.y,
            -point.x * yawSine + point.z * yawCosine,
        };
        point = {
            point.x * rollCosine - point.y * rollSine,
            point.x * rollSine + point.y * rollCosine,
            point.z,
        };
        point = point + pivot + offset;
        minimum = {
            std::min(minimum.x, point.x),
            std::min(minimum.y, point.y),
            std::min(minimum.z, point.z),
        };
        maximum = {
            std::max(maximum.x, point.x),
            std::max(maximum.y, point.y),
            std::max(maximum.z, point.z),
        };
    }
    return {minimum, maximum};
}

bool validatePersonPath(const PersonPath& path, std::string& reason) {
    if (path.keyframes.size() < 2) {
        reason = "a person path requires at least two keyframes";
        return false;
    }
    if (path.keyframes.front().atNs != 0) {
        reason = "the first person path keyframe must be at time zero";
        return false;
    }
    std::int64_t previous = -1;
    for (const PersonPathKeyframe& keyframe : path.keyframes) {
        if (keyframe.atNs <= previous) {
            reason = "person path keyframe times must be strictly increasing";
            return false;
        }
        if (!finite(keyframe.positionOffset)) {
            reason = "person path positions must be finite";
            return false;
        }
        if (!finite(keyframe.gazeDirection)
            || lengthSquared(keyframe.gazeDirection) <= 1e-12) {
            reason = "person path gaze directions must be finite and non-zero";
            return false;
        }
        if (std::abs(length(keyframe.gazeDirection) - 1.0) > 1e-9) {
            reason = "person path gaze directions must be normalized";
            return false;
        }
        previous = keyframe.atNs;
    }
    reason.clear();
    return true;
}

std::int64_t personPathDuration(const PersonPath& path) {
    return path.keyframes.empty() ? 0 : path.keyframes.back().atNs;
}

EvaluatedPersonPose evaluatePersonPose(
    const SpatialEntity& entity, std::int64_t atNs) {
    return detail::PersonMotion(entity).at(atNs);
}

detail::PersonMotion::PersonMotion(const SpatialEntity& entity) : entity_(entity) {
    std::string reason;
    if (entity.personPath && !validatePersonPath(*entity.personPath, reason)) {
        throw std::invalid_argument("Invalid person path: " + reason);
    }
}

EvaluatedPersonPose detail::PersonMotion::at(std::int64_t atNs) const {
    const auto& entity = entity_;
    const Vec3 anchor = personAnchor(entity);
    if (!entity.personPath) {
        const Vec3 fallbackGaze =
            finite(entity.gazeDirection) && lengthSquared(entity.gazeDirection) > 1e-12
            ? normalized(entity.gazeDirection) : Vec3{0.0, 0.0, 1.0};
        return {anchor, fallbackGaze};
    }
    const PersonPath& path = *entity.personPath;
    const std::int64_t duration = personPathDuration(path);
    std::int64_t sampleTime = std::max<std::int64_t>(0, atNs);
    if (path.loop && duration > 0) {
        sampleTime %= duration;
    } else {
        sampleTime = std::min(sampleTime, duration);
    }

    const auto upper = std::lower_bound(
        path.keyframes.begin(), path.keyframes.end(), sampleTime,
        [](const PersonPathKeyframe& keyframe, std::int64_t time) {
            return keyframe.atNs < time;
        });
    if (upper == path.keyframes.begin()) {
        return {
            anchor + upper->positionOffset,
            normalized(upper->gazeDirection),
        };
    }
    if (upper == path.keyframes.end()) {
        const PersonPathKeyframe& last = path.keyframes.back();
        return {anchor + last.positionOffset, normalized(last.gazeDirection)};
    }
    if (upper->atNs == sampleTime) {
        return {
            anchor + upper->positionOffset,
            normalized(upper->gazeDirection),
        };
    }
    const PersonPathKeyframe& first = *(upper - 1);
    const double amount = static_cast<double>(sampleTime - first.atNs)
        / static_cast<double>(upper->atNs - first.atNs);
    return {
        anchor + first.positionOffset * (1.0 - amount)
            + upper->positionOffset * amount,
        interpolateDirection(
            first.gazeDirection, upper->gazeDirection, amount),
    };
}

Aabb personPathSweptBounds(const SpatialEntity& entity) {
    const Aabb current = entity.currentBounds();
    Aabb swept = current;
    if (!entity.personPath) {
        return swept;
    }
    std::string reason;
    if (!validatePersonPath(*entity.personPath, reason)) {
        throw std::invalid_argument("Invalid person path: " + reason);
    }
    for (const PersonPathKeyframe& keyframe : entity.personPath->keyframes) {
        const Vec3 minimum = current.min + keyframe.positionOffset;
        const Vec3 maximum = current.max + keyframe.positionOffset;
        swept.min = {
            std::min(swept.min.x, minimum.x),
            std::min(swept.min.y, minimum.y),
            std::min(swept.min.z, minimum.z),
        };
        swept.max = {
            std::max(swept.max.x, maximum.x),
            std::max(swept.max.y, maximum.y),
            std::max(swept.max.z, maximum.z),
        };
    }
    return swept;
}

TimelinePlaybackState TimelineTransport::state() const {
    return state_;
}

std::int64_t TimelineTransport::playheadNs() const {
    return playheadNs_;
}

TimelineRate TimelineTransport::rate() const {
    return rate_;
}

void TimelineTransport::play() {
    if (state_ != TimelinePlaybackState::Completed) {
        state_ = TimelinePlaybackState::Playing;
    }
}

void TimelineTransport::pause() {
    if (state_ != TimelinePlaybackState::Completed) {
        state_ = TimelinePlaybackState::Paused;
    }
}

void TimelineTransport::resume() {
    play();
}

void TimelineTransport::seek(
    std::int64_t atNs, std::int64_t durationNs, bool hasLoopingPaths) {
    if (atNs < 0 || durationNs < 0) {
        throw std::invalid_argument("Timeline times cannot be negative");
    }
    rateRemainder_ = 0;
    if (hasLoopingPaths) {
        playheadNs_ = atNs;
        if (state_ == TimelinePlaybackState::Completed) {
            state_ = TimelinePlaybackState::Paused;
        }
        return;
    }
    playheadNs_ = std::min(atNs, durationNs);
    if (playheadNs_ >= durationNs) {
        state_ = TimelinePlaybackState::Completed;
    } else if (state_ == TimelinePlaybackState::Completed) {
        state_ = TimelinePlaybackState::Paused;
    }
}

void TimelineTransport::reset() {
    playheadNs_ = 0;
    rateRemainder_ = 0;
    state_ = TimelinePlaybackState::Paused;
}

void TimelineTransport::setRate(TimelineRate rate) {
    rate_ = rate;
    rateRemainder_ = 0;
}

void TimelineTransport::advance(
    std::int64_t elapsedNs, std::int64_t durationNs,
    bool hasLoopingPaths) {
    if (elapsedNs < 0 || durationNs < 0) {
        throw std::invalid_argument("Timeline times cannot be negative");
    }
    if (state_ != TimelinePlaybackState::Playing) {
        return;
    }
    const auto [numerator, denominator] = timelineRateRatio(rate_);
    const std::int64_t whole = elapsedNs / denominator;
    const std::int64_t fractional = elapsedNs % denominator;
    std::int64_t scaledElapsed{};
    if (whole > (std::numeric_limits<std::int64_t>::max()
            - playheadNs_) / numerator) {
        scaledElapsed = std::numeric_limits<std::int64_t>::max() - playheadNs_;
        rateRemainder_ = 0;
    } else {
        scaledElapsed = whole * numerator;
        const std::int64_t fractionScaled =
            fractional * numerator + rateRemainder_;
        scaledElapsed += fractionScaled / denominator;
        rateRemainder_ = fractionScaled % denominator;
    }
    if (hasLoopingPaths) {
        playheadNs_ += scaledElapsed;
        return;
    }
    if (durationNs == 0 || scaledElapsed >= durationNs - playheadNs_) {
        playheadNs_ = durationNs;
        rateRemainder_ = 0;
        state_ = TimelinePlaybackState::Completed;
        return;
    }
    playheadNs_ += scaledElapsed;
}

void TimelineTransport::step(
    std::int64_t durationNs, bool hasLoopingPaths) {
    step(kStepNs, durationNs, hasLoopingPaths);
}

void TimelineTransport::step(
    std::int64_t stepNs, std::int64_t durationNs,
    bool hasLoopingPaths) {
    if (stepNs < 0 || durationNs < 0) {
        throw std::invalid_argument("Timeline times cannot be negative");
    }
    rateRemainder_ = 0;
    if (hasLoopingPaths) {
        if (playheadNs_ <= std::numeric_limits<std::int64_t>::max() - stepNs) {
            playheadNs_ += stepNs;
        } else {
            playheadNs_ = std::numeric_limits<std::int64_t>::max();
        }
        state_ = TimelinePlaybackState::Paused;
    } else if (playheadNs_ >= durationNs - std::min(durationNs, stepNs)) {
        playheadNs_ = durationNs;
        state_ = TimelinePlaybackState::Completed;
    } else {
        playheadNs_ += stepNs;
        state_ = TimelinePlaybackState::Paused;
    }
}

VoxelAddress addressFor(const Vec3& point, PrecisionLevel precision) {
    if (!finite(point)) {
        throw std::invalid_argument("Cannot address a non-finite point");
    }
    const double size = voxelSize(precision);
    const auto coordinate = [size](double value) {
        const double floored = std::floor(value / size);
        const double lower = static_cast<double>(
            std::numeric_limits<std::int64_t>::min());
        // INT64_MAX rounds up to 2^63 as a double. Use that exact exclusive
        // boundary so the check cannot admit an undefined float-to-int cast.
        if (floored < lower || floored >= -lower) {
            throw std::invalid_argument("Point exceeds the voxel coordinate range");
        }
        return static_cast<std::int64_t>(floored);
    };
    const std::array<std::int64_t, 3> global{
        coordinate(point.x), coordinate(point.y), coordinate(point.z),
    };
    const std::array<std::int32_t, 3> local{
        static_cast<std::int32_t>(positiveMod(global[0], kVoxelsPerChunk)),
        static_cast<std::int32_t>(positiveMod(global[1], kVoxelsPerChunk)),
        static_cast<std::int32_t>(positiveMod(global[2], kVoxelsPerChunk)),
    };
    const std::int64_t flat =
        (static_cast<std::int64_t>(local[0]) * kVoxelsPerChunk
            + static_cast<std::int64_t>(local[1])) * kVoxelsPerChunk
        + static_cast<std::int64_t>(local[2]);
    return {
        {
            {
                floorDiv(global[0], kVoxelsPerChunk),
                floorDiv(global[1], kVoxelsPerChunk),
                floorDiv(global[2], kVoxelsPerChunk),
                precision,
            },
            static_cast<std::uint16_t>(flat),
        },
        local[0], local[1], local[2],
    };
}

std::string voxelObjectId(const VoxelKey& key) {
    std::string id = "voxel:";
    id.reserve(48);
    const auto number = [&id](auto value, char separator) {
        char text[24];
        id.push_back(separator);
        id.append(text, std::to_chars(text, text + sizeof(text), value).ptr);
    };
    id += enumName(key.chunk.precision);
    number(key.chunk.x, ':');
    number(key.chunk.y, ',');
    number(key.chunk.z, ',');
    number(key.localIndex, ':');
    return id;
}

std::vector<Obstacle> occupiedVoxelObstacles(const SpatialWorld& world) {
    std::vector<Obstacle> obstacles;
    if (world.voxels.empty()) return obstacles;

    constexpr std::size_t side = static_cast<std::size_t>(kVoxelsPerChunk);
    constexpr std::size_t chunkCells = side * side * side;
    // Tag 0 = unoccupied/merged; tag 1..N = static_cast<uint8_t>(material) + 1.
    std::vector<std::uint8_t> grid(chunkCells, 0U);
    struct OccupiedCell {
        std::uint16_t localIndex;
        Material material;
    };
    std::vector<OccupiedCell> chunkOccupied;
    chunkOccupied.reserve(1024);

    auto it = world.voxels.begin();
    const auto end = world.voxels.end();
    while (it != end) {
        const ChunkKey chunk = it->first.chunk;
        chunkOccupied.clear();
        for (; it != end && it->first.chunk == chunk; ++it) {
            const auto& [key, cell] = *it;
            if (cell.occupancy < 0.5F) continue;
            if (key.localIndex >= chunkCells) {
                obstacles.push_back({voxelObjectId(key), voxelBounds(key), cell.material, false, true});
                continue;
            }
            const auto tag = static_cast<std::uint8_t>(static_cast<std::uint8_t>(cell.material) + 1U);
            grid[key.localIndex] = tag;
            chunkOccupied.push_back({key.localIndex, cell.material});
        }
        for (const OccupiedCell& entry : chunkOccupied) {
            const std::size_t origin = entry.localIndex;
            const std::uint8_t tag = grid[origin];
            if (tag == 0U) continue;
            const std::size_t x = origin / (side * side);
            const std::size_t y = (origin / side) % side;
            const std::size_t z = origin % side;
            const auto matchingRow = [&](std::size_t start, std::size_t count) {
                const std::uint8_t* ptr = grid.data() + start;
                for (std::size_t i = 0; i < count; ++i) {
                    if (ptr[i] != tag) return false;
                }
                return true;
            };
            std::size_t dz = 1;
            while (z + dz < side && grid[origin + dz] == tag) ++dz;
            std::size_t dy = 1;
            while (y + dy < side && matchingRow(origin + dy * side, dz)) ++dy;
            std::size_t dx = 1;
            while (x + dx < side) {
                bool layerMatches = true;
                const std::size_t layerStart = origin + dx * side * side;
                for (std::size_t row = 0; row < dy; ++row) {
                    if (!matchingRow(layerStart + row * side, dz)) {
                        layerMatches = false;
                        break;
                    }
                }
                if (!layerMatches) break;
                ++dx;
            }
            for (std::size_t lx = 0; lx < dx; ++lx) {
                for (std::size_t ly = 0; ly < dy; ++ly) {
                    std::fill_n(grid.data() + origin + (lx * side + ly) * side, dz, std::uint8_t{0});
                }
            }
            const VoxelKey firstKey{chunk, static_cast<std::uint16_t>(origin)};
            const auto lastIndex = static_cast<std::uint16_t>(
                origin + ((dx - 1U) * side + (dy - 1U)) * side + (dz - 1U));
            const VoxelKey lastKey{chunk, lastIndex};
            obstacles.push_back({
                voxelObjectId(firstKey),
                Aabb{voxelBounds(firstKey).min, voxelBounds(lastKey).max},
                entry.material,
                false,
                true,
            });
        }
    }
    return obstacles;
}

bool validateSurface(const SurfacePrimitive& surface, std::string& reason) {
    if (!std::isfinite(surface.confidence)
        || surface.confidence < 0.0 || surface.confidence > 1.0) {
        reason = "invalid_confidence";
        return false;
    }
    if (surface.id.empty()) {
        reason = "missing_id";
        return false;
    }
    if (surface.vertices.size() < 3) {
        reason = "fewer_than_three_vertices";
        return false;
    }
    for (const Vec3& vertex : surface.vertices) {
        if (!finite(vertex)) {
            reason = "non_finite_vertex";
            return false;
        }
    }
    if (!finite(surface.normal) || lengthSquared(surface.normal) <= 1e-12
        || !std::isfinite(lengthSquared(surface.normal))) {
        reason = "invalid_normal";
        return false;
    }
    const Vec3 normal = normalized(surface.normal);
    Vec3 twiceArea;
    for (std::size_t index = 0; index < surface.vertices.size(); ++index) {
        const Vec3 relative = surface.vertices[index] - surface.vertices.front();
        const double planeDistance = dot(normal, relative);
        if (!std::isfinite(planeDistance) || std::abs(planeDistance) > 1e-5) {
            reason = "non_planar";
            return false;
        }
        twiceArea = twiceArea + cross(relative,
            surface.vertices[(index + 1) % surface.vertices.size()] - surface.vertices.front());
    }
    const double signedArea = dot(normal, twiceArea);
    if (!finite(twiceArea) || !std::isfinite(signedArea) || std::abs(signedArea) <= 1e-12) {
        reason = "degenerate_surface";
        return false;
    }
    reason.clear();
    return true;
}

std::optional<Material> sightMaterial(EntityKind kind) {
    if (kind == EntityKind::Window || kind == EntityKind::Camera
        || kind == EntityKind::LightZone || kind == EntityKind::Person) {
        return std::nullopt;
    }
    return kind == EntityKind::Mirror ? Material::Mirror : Material::Solid;
}

Obstacle obstacleForSurface(const SurfacePrimitive& surface) {
    std::string reason;
    if (!validateSurface(surface, reason)) {
        throw std::invalid_argument("Invalid obstacle surface: " + reason);
    }
    const auto& vertices = surface.vertices;
    Aabb bounds{vertices.front(), vertices.front()};
    for (const Vec3& vertex : vertices) {
        bounds.min = {std::min(bounds.min.x, vertex.x),
                      std::min(bounds.min.y, vertex.y),
                      std::min(bounds.min.z, vertex.z)};
        bounds.max = {std::max(bounds.max.x, vertex.x),
                      std::max(bounds.max.y, vertex.y),
                      std::max(bounds.max.z, vertex.z)};
    }
    // Bound the one-time convexity test. Complex and concave outlines still
    // use the exact intersection test, but cannot certify a whole shadow.
    const Vec3 normal = normalized(surface.normal);
    bool convex = vertices.size() <= 32;
    int winding{};
    for (std::size_t i = 0; convex && i < vertices.size(); ++i) {
        // A repeated loop can have even winding at its center while all
        // boundary vertices pass a side test.
        for (std::size_t j = 0; j < i; ++j) {
            if (lengthSquared(vertices[i] - vertices[j]) <= 1e-18) convex = false;
        }
        const Vec3 edge = vertices[(i + 1) % vertices.size()] - vertices[i];
        for (const Vec3& vertex : vertices) {
            const double side = dot(normal, cross(edge, vertex - vertices[i]));
            if (side == 0.0) continue;
            const int sign = side > 0.0 ? 1 : -1;
            if (winding != 0 && sign != winding) {
                convex = false;
                break;
            }
            winding = sign;
        }
    }
    return {surface.id, bounds, surface.material, surface.dynamic, surface.active,
            std::make_shared<const SurfaceOutline>(
                SurfaceOutline{vertices, normal, convex, detail::surfaceEdgeBounds(vertices)})};
}

bool validateManagedConfiguration(
    const SpatialWorld& spatial, std::string& reason) {
    const auto validStrictBounds = [](const Aabb& bounds) {
        return finite(bounds.min) && finite(bounds.max)
            && bounds.min.x < bounds.max.x
            && bounds.min.y < bounds.max.y
            && bounds.min.z < bounds.max.z;
    };
    const auto opaqueBinding = [](const std::string& value) {
        if (value.size() > 512U
            || value.find('\r') != std::string::npos
            || value.find('\n') != std::string::npos
            || value.find("://") != std::string::npos) {
            return false;
        }
        std::string lowerText;
        lowerText.reserve(value.size());
        for (const char ch : value) {
            lowerText.push_back(static_cast<char>(
                std::tolower(static_cast<unsigned char>(ch))));
        }
        return lowerText.find("password=") == std::string::npos
            && lowerText.find("token=") == std::string::npos;
    };

    if (spatial.propertyBoundary
        && !validatePropertyBoundary(
            *spatial.propertyBoundary, reason)) {
        return false;
    }
    for (const auto& [id, section] : spatial.sections) {
        if (id != section.id) {
            reason = "section_id_mismatch";
            return false;
        }
        if (!validateSection(section, reason)) return false;
    }
    for (const auto& [id, camera] : spatial.cameraDefinitions) {
        if (id != camera.id) {
            reason = "camera_id_mismatch";
            return false;
        }
        if (!validateCameraDefinition(camera, reason)) return false;
        for (const std::string& sectionId :
             camera.coveredSectionIds) {
            if (!spatial.sections.contains(sectionId)) {
                reason = "unknown_camera_covered_section";
                return false;
            }
        }
    }
    for (const auto& [id, portal] : spatial.portals) {
        if (id != portal.id) {
            reason = "portal_id_mismatch";
            return false;
        }
        if (portal.id.empty()) {
            reason = "missing_portal_id";
            return false;
        }
        if (!spatial.sections.contains(portal.fromSectionId)) {
            reason = "unknown_portal_source_section";
            return false;
        }
        if (!portal.toSectionId.empty()
            && !spatial.sections.contains(portal.toSectionId)) {
            reason = "unknown_portal_destination_section";
            return false;
        }
        if (portal.fromSectionId == portal.toSectionId) {
            reason = "portal_must_cross_section_boundary";
            return false;
        }
        if (!validStrictBounds(portal.bounds)) {
            reason = "invalid_portal_bounds";
            return false;
        }
        for (const std::string& cameraId : portal.expectedCameraIds) {
            if (!spatial.cameraDefinitions.contains(cameraId)) {
                reason = "unknown_portal_camera";
                return false;
            }
        }
    }
    for (const auto& [id, zone] : spatial.lightZones) {
        if (id != zone.id) {
            reason = "zone_id_mismatch";
            return false;
        }
        if (zone.id.empty()) {
            reason = "missing_zone_id";
            return false;
        }
        if (!validStrictBounds(zone.bounds)) {
            reason = "invalid_zone_bounds";
            return false;
        }
        if (zone.onDelayMs < 0 || zone.offDelayMs < 0) {
            reason = "negative_zone_delay";
            return false;
        }
        if (!zone.sectionId.empty()
            && !spatial.sections.contains(zone.sectionId)) {
            reason = "unknown_zone_section";
            return false;
        }
        for (const std::string& fixtureId : zone.fixtureIds) {
            if (!spatial.lightFixtures.contains(fixtureId)) {
                reason = "unknown_zone_fixture";
                return false;
            }
        }
    }
    for (const auto& [id, fixture] : spatial.lightFixtures) {
        if (id != fixture.id) {
            reason = "fixture_id_mismatch";
            return false;
        }
        if (fixture.id.empty()) {
            reason = "missing_fixture_id";
            return false;
        }
        if (!opaqueBinding(fixture.entityBindingId)) {
            reason = "fixture_binding_must_be_opaque_id";
            return false;
        }
        for (const std::string& zoneId : fixture.zoneIds) {
            if (!spatial.lightZones.contains(zoneId)) {
                reason = "unknown_fixture_zone";
                return false;
            }
        }
    }
    reason.clear();
    return true;
}

World runtimeWorldForManagedConfiguration(
    const SpatialWorld& spatial) {
    std::string reason;
    if (!validateManagedConfiguration(spatial, reason)) {
        throw std::invalid_argument(
            "Invalid managed-home configuration: " + reason);
    }
    World result;
    result.propertyBoundary = spatial.propertyBoundary;
    result.sections = spatial.sections;
    result.portals = spatial.portals;
    result.cameraDefinitions = spatial.cameraDefinitions;
    result.zones = spatial.lightZones;
    result.fixtures = spatial.lightFixtures;
    for (const auto& [id, camera] :
         spatial.cameraDefinitions) {
        result.cameras.emplace(
            id, Camera{id, camera.position});
    }

    Vec3 minimum{
        std::numeric_limits<double>::infinity(),
        std::numeric_limits<double>::infinity(),
        std::numeric_limits<double>::infinity(),
    };
    Vec3 maximum{
        -std::numeric_limits<double>::infinity(),
        -std::numeric_limits<double>::infinity(),
        -std::numeric_limits<double>::infinity(),
    };
    const auto includePoint = [&](const Vec3& point) {
        minimum.x = std::min(minimum.x, point.x);
        minimum.y = std::min(minimum.y, point.y);
        minimum.z = std::min(minimum.z, point.z);
        maximum.x = std::max(maximum.x, point.x);
        maximum.y = std::max(maximum.y, point.y);
        maximum.z = std::max(maximum.z, point.z);
    };
    double buffer{};
    if (spatial.propertyBoundary) {
        buffer = spatial.propertyBoundary->offPropertyBufferM;
        for (const Vec3& point :
             spatial.propertyBoundary->polygon) {
            includePoint({
                point.x,
                spatial.propertyBoundary->minY,
                point.z,
            });
            includePoint({
                point.x,
                spatial.propertyBoundary->maxY,
                point.z,
            });
        }
    } else {
        for (const auto& [id, section] : spatial.sections) {
            static_cast<void>(id);
            for (const Vec3& point : section.polygon) {
                includePoint({
                    point.x, section.minY, point.z});
                includePoint({
                    point.x, section.maxY, point.z});
            }
        }
    }
    if (finite(minimum) && finite(maximum)) {
        result.bounds = {
            {
                minimum.x - buffer,
                minimum.y,
                minimum.z - buffer,
            },
            {
                maximum.x + buffer,
                maximum.y,
                maximum.z + buffer,
            },
        };
    }
    return result;
}

namespace {

bool validVoxel(const VoxelKey& key, const VoxelCell& cell) {
    const auto validCoordinate = [](std::int64_t value) {
        return value >= std::numeric_limits<std::int64_t>::min() / kVoxelsPerChunk
            && value <= (std::numeric_limits<std::int64_t>::max()
                - (kVoxelsPerChunk - 1)) / kVoxelsPerChunk;
    };
    return key.localIndex < kVoxelsPerChunk * kVoxelsPerChunk * kVoxelsPerChunk
        && validCoordinate(key.chunk.x) && validCoordinate(key.chunk.y)
        && validCoordinate(key.chunk.z)
        && std::isfinite(cell.tsdf) && cell.tsdf >= -1.0F && cell.tsdf <= 1.0F
        && std::isfinite(cell.occupancy) && cell.occupancy >= 0.0F && cell.occupancy <= 1.0F
        && std::isfinite(cell.confidence) && cell.confidence >= 0.0F && cell.confidence <= 1.0F;
}

bool validEntity(const SpatialEntity& entity) {
    if (entity.id.empty() || !finite(entity.closedBounds.min)
        || !finite(entity.closedBounds.max)
        || entity.closedBounds.min.x > entity.closedBounds.max.x
        || entity.closedBounds.min.y > entity.closedBounds.max.y
        || entity.closedBounds.min.z > entity.closedBounds.max.z
        || !finite(entity.openOffset) || !finite(entity.openRotationDegrees)
        || !std::isfinite(entity.parameter) || !std::isfinite(entity.confidence)
        || entity.confidence < 0.0 || entity.confidence > 1.0
        || !finite(entity.gazeDirection) || lengthSquared(entity.gazeDirection) <= 1e-12
        || !std::isfinite(lengthSquared(entity.gazeDirection))
        || entity.controlVertices.size() > 65'535
        || entity.controlEdges.size() > 65'535 || entity.controlFaces.size() > 65'535) {
        return false;
    }
    for (const Vec3& vertex : entity.controlVertices) {
        if (!finite(vertex)) return false;
    }
    for (const auto& edge : entity.controlEdges) {
        if (edge[0] >= entity.controlVertices.size()
            || edge[1] >= entity.controlVertices.size()) return false;
    }
    for (const auto& face : entity.controlFaces) {
        if (face.size() < 3 || face.size() > entity.controlVertices.size()) return false;
        for (const auto index : face) {
            if (index >= entity.controlVertices.size()) return false;
        }
    }
    std::string reason;
    return !entity.personPath || (entity.kind == EntityKind::Person
        && validatePersonPath(*entity.personPath, reason));
}

void validatePersistedValues(const SpatialWorld& world, bool skipVoxels = false) {
    if (world.baseVoxelSizeM != kBaseVoxelSizeM) {
        throw std::invalid_argument("Unsupported base voxel size");
    }
    if (!skipVoxels) {
        for (const auto& [key, cell] : world.voxels) {
            if (!validVoxel(key, cell)) throw std::invalid_argument("Invalid voxel record");
        }
    }
    for (const auto& [id, surface] : world.surfaces) {
        std::string reason;
        if (id != surface.id || !validateSurface(surface, reason)) {
            throw std::invalid_argument("Invalid surface '" + id + "': " + reason);
        }
    }
    for (const auto& [id, entity] : world.entities) {
        if (id != entity.id || !validEntity(entity)) {
            throw std::invalid_argument("Invalid entity record: " + id);
        }
    }
    std::string reason;
    if (!validateManagedConfiguration(world, reason)) {
        throw std::invalid_argument("Invalid managed-home configuration: " + reason);
    }
}

// With keepVoxels unset, records are only validated and the result is empty.
[[nodiscard]] VoxelGrid readVoxels(std::string_view text, bool keepVoxels) {
    VoxelGrid::Builder ordered;
    std::vector<VoxelGrid::Record> unsorted;
    // Without a grid, ascending keys alone rule out duplicates.
    std::optional<VoxelKey> last;
    bool sorted = true;
    const auto add = [&](const VoxelKey& key, const VoxelCell& cell) {
        if (!validVoxel(key, cell)) throw std::runtime_error("Invalid voxel record");
        if (sorted) {
            if (keepVoxels ? ordered.append(key, cell) : !last || *last < key) {
                last = key;
                return true;
            }
            if (!keepVoxels) return false;
            // Save writes key order, but any order is valid. Collect and sort
            // in O(N log N) instead of repeated mid-grid page splits.
            const auto prior = ordered.finish();
            unsorted.reserve(prior.size() + 64U);
            for (const auto& record : prior) unsorted.push_back(record);
            sorted = false;
        }
        unsorted.emplace_back(key, cell);
        return true;
    };
    const auto unordered = [&] {
        // Finding a duplicate now needs the earlier keys, so start over.
        static_cast<void>(readVoxels(text, true));
        return VoxelGrid{};
    };

    VoxelScanner scanner(text);
    while (!scanner.remaining().empty()) {
        VoxelKey key;
        VoxelCell cell;
        if (!scanner.next(key, cell)) break;
        if (!add(key, cell)) return unordered();
    }
    const auto tail = scanner.remaining();
    if (!tail.empty()) {
        std::istringstream stream{std::string(tail)};
        while (stream >> std::ws && !stream.eof()) {
            VoxelKey key;
            std::string precision;
            VoxelCell cell;
            std::string semantic;
            std::string material;
            std::string provenance;
            if (!(stream >> key.chunk.x >> key.chunk.y >> key.chunk.z >> precision >> key.localIndex
                  >> cell.tsdf >> cell.occupancy >> cell.confidence >> semantic >> material
                  >> cell.lastObservedRevision >> provenance >> cell.locked)) {
                throw std::runtime_error("Truncated or malformed voxel record");
            }
            key.chunk.precision = parsePrecisionLevel(precision);
            cell.semantic = parseSemanticClass(semantic);
            cell.material = parseMaterial(material);
            cell.provenance = parseProvenance(provenance);
            if (!add(key, cell)) return unordered();
        }
    }
    if (sorted) return ordered.finish();
    std::sort(unsorted.begin(), unsorted.end(),
              [](const VoxelGrid::Record& a, const VoxelGrid::Record& b) {
                  return a.first < b.first;
              });
    VoxelGrid::Builder rebuilt;
    for (const auto& [key, cell] : unsorted) {
        if (!rebuilt.append(key, cell)) throw std::runtime_error("Duplicate voxel record");
    }
    return rebuilt.finish();
}

// Scan the same bytes we checksum. Preserve checksum errors ahead of parse
// errors and only allocate grid pages for consumers that use the cells.
[[nodiscard]] VoxelGrid readVoxelsStreaming(
    const std::filesystem::path& path, const detail::JsonValue& manifest, bool keepVoxels) {
    std::ifstream input(path, std::ios::binary);
    if (!input) {
        throw std::runtime_error("Could not read " + detail::pathToUtf8(path));
    }
    std::vector<char> chunk(256U * 1024U);
    std::string carry;
    std::uint64_t hash = kFnv1aOffset;
    VoxelScanner scanner({});
    VoxelGrid::Builder ordered;
    std::optional<VoxelKey> last;
    bool fallbackNeeded = false;
    std::exception_ptr parseFailure;

    const auto validateSlice = [&](std::string_view slice) {
        if (fallbackNeeded || parseFailure) return;
        scanner.reset(slice);
        while (!scanner.remaining().empty()) {
            VoxelKey key;
            VoxelCell cell;
            if (!scanner.next(key, cell)) {
                fallbackNeeded = true;
                return;
            }
            if (!validVoxel(key, cell)) {
                parseFailure = std::make_exception_ptr(std::runtime_error("Invalid voxel record"));
                return;
            }
            if (keepVoxels ? !ordered.append(key, cell) : last && !(*last < key)) {
                fallbackNeeded = true;
                return;
            }
            if (!keepVoxels) last = key;
        }
    };

    while (input) {
        input.read(chunk.data(), static_cast<std::streamsize>(chunk.size()));
        const auto got = static_cast<std::size_t>(input.gcount());
        if (got == 0U) break;
        const std::string_view raw(chunk.data(), got);
        fnv1aUpdate(hash, raw);
        if (fallbackNeeded || parseFailure) continue;
        const auto lastNl = raw.rfind('\n');
        if (lastNl == std::string_view::npos) {
            carry.append(raw);
            if (carry.size() > 1024U * 1024U) fallbackNeeded = true;
            continue;
        }
        auto complete = raw.substr(0, lastNl + 1U);
        if (!carry.empty()) {
            // Only the first line can straddle this buffer boundary.
            const auto split = complete.find('\n') + 1U;
            carry.append(complete.substr(0, split));
            validateSlice(carry);
            complete.remove_prefix(split);
        }
        validateSlice(complete);
        carry.assign(raw.substr(lastNl + 1U));
    }
    if (input.bad()) {
        throw std::runtime_error("Read failed for " + detail::pathToUtf8(path));
    }
    if (!carry.empty()) validateSlice(carry);

    verifyChecksumValue(manifest, "chunks/voxels.lvx", hash);
    if (parseFailure) std::rethrow_exception(parseFailure);
    if (!fallbackNeeded) return ordered.finish();

    // Unordered or noncanonical input needs the compatibility reader. A
    // concurrent save could replace the file between reads, so check it again.
    ordered = {};
    input.close();
    const auto text = readText(path);
    verifyChecksum(manifest, "chunks/voxels.lvx", text);
    return readVoxels(text, keepVoxels);
}

} // namespace

InMemoryWorldStore::InMemoryWorldStore(SpatialWorld initial) {
    auto world = std::make_shared<SpatialWorld>(std::move(initial));
    history_.push_back({0, std::move(world)});
}

WorldSnapshot InMemoryWorldStore::snapshot() const {
    return history_.at(cursor_);
}

WorldSnapshot InMemoryWorldStore::apply(const WorldTransaction& transaction) {
    if (transaction.id.empty()) {
        throw std::invalid_argument("A transaction ID is required");
    }
    if (snapshot().world->baseVoxelSizeM != kBaseVoxelSizeM) {
        throw std::invalid_argument("Unsupported base voxel size");
    }
    auto next = std::make_shared<SpatialWorld>(*snapshot().world);
    bool managedEdited = false;
    std::vector<VoxelGrid::Record> voxelBatch;
    const auto flushVoxelBatch = [&]() {
        if (voxelBatch.empty()) return;
        if (voxelBatch.size() == 1U) {
            next->voxels.set(voxelBatch[0].first, voxelBatch[0].second);
            voxelBatch.clear();
            return;
        }
        bool strictlySorted = true;
        for (std::size_t i = 1; i < voxelBatch.size(); ++i) {
            if (!(voxelBatch[i - 1].first < voxelBatch[i].first)) {
                strictlySorted = false;
                break;
            }
        }
        VoxelGrid::Builder builder;
        if (strictlySorted) {
            for (const auto& [key, cell] : voxelBatch) {
                static_cast<void>(builder.append(key, cell));
            }
        } else {
            // Preserve exact last-edit-wins semantics for duplicate keys.
            std::stable_sort(
                voxelBatch.begin(), voxelBatch.end(),
                [](const VoxelGrid::Record& a, const VoxelGrid::Record& b) {
                    return a.first < b.first;
                });
            for (std::size_t i = 0; i < voxelBatch.size(); ++i) {
                if (i + 1 < voxelBatch.size() && voxelBatch[i].first == voxelBatch[i + 1].first) {
                    continue;
                }
                static_cast<void>(builder.append(voxelBatch[i].first, voxelBatch[i].second));
            }
        }
        next->voxels.merge(builder.finish());
        voxelBatch.clear();
    };
    for (const WorldEdit& edit : transaction.edits) {
        std::visit([&](const auto& typed) {
            using Edit = std::decay_t<decltype(typed)>;
            if constexpr (std::is_same_v<Edit, SetVoxelEdit>) {
                if (typed.value) {
                    if (!validVoxel(typed.key, *typed.value)) {
                        throw std::invalid_argument("Invalid voxel record");
                    }
                    voxelBatch.emplace_back(typed.key, *typed.value);
                } else {
                    flushVoxelBatch();
                    next->voxels.erase(typed.key);
                }
            } else if constexpr (std::is_same_v<Edit, SetSurfaceEdit>) {
                if (typed.value) {
                    std::string reason;
                    if (typed.id != typed.value->id || !validateSurface(*typed.value, reason)) {
                        throw std::invalid_argument(
                            "Invalid surface '" + typed.id + "': " + reason);
                    }
                    next->surfaces[typed.id] = *typed.value;
                } else next->surfaces.erase(typed.id);
            } else if constexpr (std::is_same_v<Edit, SetEntityEdit>) {
                if (typed.value) {
                    if (typed.id != typed.value->id || !validEntity(*typed.value)) {
                        throw std::invalid_argument("Invalid entity record: " + typed.id);
                    }
                    next->entities[typed.id] = *typed.value;
                } else next->entities.erase(typed.id);
            } else if constexpr (std::is_same_v<Edit, SetLabelEdit>) {
                if (typed.value) next->labels[typed.key] = *typed.value;
                else next->labels.erase(typed.key);
            } else if constexpr (
                std::is_same_v<Edit, SetPropertyBoundaryEdit>) {
                managedEdited = true;
                next->propertyBoundary = typed.value;
            } else if constexpr (
                std::is_same_v<Edit, SetSectionEdit>) {
                managedEdited = true;
                if (typed.value) next->sections[typed.id] = *typed.value;
                else next->sections.erase(typed.id);
            } else if constexpr (
                std::is_same_v<Edit, SetPortalEdit>) {
                managedEdited = true;
                if (typed.value) next->portals[typed.id] = *typed.value;
                else next->portals.erase(typed.id);
            } else if constexpr (
                std::is_same_v<Edit, SetCameraDefinitionEdit>) {
                managedEdited = true;
                if (typed.value) {
                    next->cameraDefinitions[typed.id] = *typed.value;
                } else {
                    next->cameraDefinitions.erase(typed.id);
                }
            } else if constexpr (
                std::is_same_v<Edit, SetLightZoneEdit>) {
                managedEdited = true;
                if (typed.value) next->lightZones[typed.id] = *typed.value;
                else next->lightZones.erase(typed.id);
            } else if constexpr (
                std::is_same_v<Edit, SetLightFixtureEdit>) {
                managedEdited = true;
                if (typed.value) {
                    next->lightFixtures[typed.id] = *typed.value;
                } else {
                    next->lightFixtures.erase(typed.id);
                }
            }
        }, edit);
    }
    flushVoxelBatch();
    if (managedEdited || !managedValidated_) {
        std::string managedReason;
        if (!validateManagedConfiguration(*next, managedReason)) {
            throw std::invalid_argument(
                "Invalid managed-home configuration: " + managedReason);
        }
        managedValidated_ = true;
    }
    history_.erase(history_.begin() + static_cast<std::ptrdiff_t>(cursor_ + 1),
                   history_.end());
    const std::uint64_t revision = snapshot().revision + 1;
    history_.push_back({revision, std::move(next)});
    cursor_ = history_.size() - 1;
    return snapshot();
}

bool InMemoryWorldStore::canUndo() const {
    return cursor_ > 0;
}

bool InMemoryWorldStore::canRedo() const {
    return cursor_ + 1 < history_.size();
}

WorldSnapshot InMemoryWorldStore::undo() {
    if (!canUndo()) {
        throw std::out_of_range("Nothing to undo");
    }
    --cursor_;
    return snapshot();
}

WorldSnapshot InMemoryWorldStore::redo() {
    if (!canRedo()) {
        throw std::out_of_range("Nothing to redo");
    }
    ++cursor_;
    return snapshot();
}

void InMemoryWorldStore::reset(SpatialWorld world) {
    auto snapshotWorld =
        std::make_shared<SpatialWorld>(std::move(world));
    history_.clear();
    cursor_ = 0;
    managedValidated_ = false;
    history_.push_back({0, std::move(snapshotWorld)});
}

SpatialQuery::SpatialQuery(WorldSnapshot snapshot)
    : snapshot_(std::move(snapshot)) {
    if (!snapshot_.world) {
        throw std::invalid_argument("SpatialQuery requires a world snapshot");
    }
    occupiedVoxels_.reserve(snapshot_.world->voxels.size());
    for (const auto& [key, cell] : snapshot_.world->voxels) {
        if (cell.occupancy < 0.5F) continue;
        const auto precision = static_cast<std::size_t>(key.chunk.precision);
        if (precision < occupiedPrecisions_.size()) occupiedPrecisions_[precision] = true;
        occupiedVoxels_.push_back({key, cell.material});
    }
    compileVoxels();
    activeSurfaces_.reserve(snapshot_.world->surfaces.size());
    for (const auto& [id, surface] : snapshot_.world->surfaces) {
        static_cast<void>(id);
        if (surface.active && surface.vertices.size() >= 3) {
            const Vec3 normal = normalized(surface.normal);
            activeSurfaces_.push_back({surfaceSearchBounds(surface, normal), &surface,
                                      activeSurfaces_.size(), normal,
                                      detail::surfaceEdgeBounds(surface.vertices)});
        }
    }
    compile(activeSurfaces_, surfaceNodes_);
    fixedEntities_.reserve(snapshot_.world->entities.size());
    for (const auto& [id, entity] : snapshot_.world->entities) {
        if (!entity.active) continue;
        // Only a person's bounds can change while this snapshot is current.
        auto& items = entity.kind == EntityKind::Person ? people_ : fixedEntities_;
        items.push_back({
            entity.currentBounds(),
            &id,
            fixedEntities_.size() + people_.size(),
            entity.kind == EntityKind::Mirror ? Material::Mirror : Material::Solid,
            entity.dynamic,
        });
    }
    compile(fixedEntities_, entityNodes_);
}

void SpatialQuery::compileVoxels() {
    if (occupiedVoxels_.empty()) return;
    constexpr auto side = static_cast<std::size_t>(kVoxelsPerChunk);
    constexpr std::size_t chunkCells = side * side * side;
    // One-based positions in occupiedVoxels_ by local index. Each block clears
    // its cells, which leaves the scratch grid empty for the next chunk.
    std::vector<std::size_t> grid(chunkCells);
    for (std::size_t first = 0; first < occupiedVoxels_.size();) {
        const ChunkKey& chunk = occupiedVoxels_[first].key.chunk;
        std::size_t end = first;
        for (; end < occupiedVoxels_.size() && occupiedVoxels_[end].key.chunk == chunk; ++end) {
            const std::size_t idx = occupiedVoxels_[end].key.localIndex;
            if (idx >= grid.size()) grid.resize(static_cast<std::size_t>(std::numeric_limits<std::uint16_t>::max()) + 1U);
            grid[idx] = end + 1U;
        }
        for (; first < end; ++first) {
            const std::size_t origin = occupiedVoxels_[first].key.localIndex;
            if (grid[origin] == 0) continue;
            // Grow along Z, then Y, then X while every added cell is free.
            const std::size_t y = origin / side % side;
            const auto solidRow = [&](std::size_t start, std::size_t count) {
                return std::all_of(grid.begin() + static_cast<std::ptrdiff_t>(start),
                                   grid.begin() + static_cast<std::ptrdiff_t>(start + count),
                                   [](std::size_t cell) { return cell != 0; });
            };
            std::array<std::size_t, 3> cells{1, 1, 1};
            while (origin % side + cells[2] < side && grid[origin + cells[2]] != 0) ++cells[2];
            while (y + cells[1] < side && solidRow(origin + cells[1] * side, cells[2])) ++cells[1];
            const auto solidLayer = [&](std::size_t start) {
                if (start + (cells[1] - 1U) * side + cells[2] > grid.size()) return false;
                for (std::size_t row = 0; row < cells[1]; ++row) {
                    if (!solidRow(start + row * side, cells[2])) return false;
                }
                return true;
            };
            while (solidLayer(origin + cells[0] * side * side)) ++cells[0];

            const std::size_t firstRow = voxelRows_.size();
            std::size_t last{};
            for (std::size_t layer = 0; layer < cells[0]; ++layer) {
                for (std::size_t row = 0; row < cells[1]; ++row) {
                    const std::size_t start = origin + (layer * side + row) * side;
                    voxelRows_.push_back(grid[start] - 1U);
                    last = grid[start] - 1U + cells[2] - 1U;
                    std::fill_n(grid.begin() + static_cast<std::ptrdiff_t>(start), cells[2], 0U);
                }
            }
            voxelBlocks_.push_back({
                {voxelBounds(occupiedVoxels_[first].key).min, voxelBounds(occupiedVoxels_[last].key).max},
                voxelSize(chunk.precision), cells, firstRow});
        }
    }
    compile(voxelBlocks_, voxelNodes_);
}

template<class Item>
void SpatialQuery::compile(std::vector<Item>& items, std::vector<RangeNode>& nodes) {
    // Small scenes use the direct scan. Only finite coordinates can define
    // the ordering used to partition the index.
    if (items.size() >= 24 && std::all_of(items.begin(), items.end(),
        [](const auto& item) { return finite(item.bounds.min) && finite(item.bounds.max); })) {
        compileRange(items, nodes, 0, items.size());
    }
}

template<class Item>
void SpatialQuery::compileRange(std::vector<Item>& items, std::vector<RangeNode>& nodes,
                                std::size_t first, std::size_t count) {
    const std::size_t index = nodes.size();
    nodes.push_back({items[first].bounds, first, count, 0});
    const Vec3 center = items[first].bounds.center();
    Aabb centers{center, center};
    for (std::size_t i = first + 1; i < first + count; ++i) {
        detail::include(nodes[index].bounds, items[i].bounds.min);
        detail::include(nodes[index].bounds, items[i].bounds.max);
        detail::include(centers, items[i].bounds.center());
    }
    // Map order is not spatial order, so split where the centers are most
    // spread out. No partition by position can separate coincident centers.
    constexpr std::size_t leafSize = 8;
    if (count > leafSize && centers.min != centers.max) {
        const Vec3 span = centers.max - centers.min;
        const auto axis = span.x >= span.y && span.x >= span.z ? &Vec3::x
                        : span.y >= span.z ? &Vec3::y : &Vec3::z;
        const auto begin = items.begin() + static_cast<std::ptrdiff_t>(first);
        const auto end = begin + static_cast<std::ptrdiff_t>(count);
        const double middle = centers.center().*axis;
        const auto pivot = std::partition(begin, end, [axis, middle](const auto& item) {
            return item.bounds.center().*axis < middle;
        });
        auto leftCount = static_cast<std::size_t>(pivot - begin);
        // Keep the tree shallow even with one distant outlier.
        if (std::min(leftCount, count - leftCount) < count / 4) {
            leftCount = count / 2;
            std::nth_element(begin, begin + static_cast<std::ptrdiff_t>(leftCount), end,
                [axis](const auto& a, const auto& b) {
                    return a.bounds.center().*axis < b.bounds.center().*axis;
                });
        }
        compileRange(items, nodes, first, leftCount);
        compileRange(items, nodes, first + leftCount, count - leftCount);
        nodes[index].count = 0;
    }
    nodes[index].endNode = nodes.size();
}

std::optional<SpatialHit> SpatialQuery::firstGeometryHit(
    const Vec3& start, const Vec3& end,
    const std::vector<std::string>& ignoredObjects) const {
    if (!finite(start) || !finite(end)) {
        return std::nullopt;
    }
    return detail::SpatialRay(start, end, ignoredObjects).firstGeometryHit(*this);
}

template<class Accept>
detail::SpatialRay::VoxelResult detail::SpatialRay::nearestVoxel(
    const SpatialQuery& geometry, const SegmentSlabs& slabs,
    const Vec3& origin, const Vec3& direction,
    double first, double last, Accept accept) {
    VoxelResult closest;
    visit(geometry.voxelBlocks_, geometry.voxelNodes_, slabs, closest.t, [&](const auto& block) {
        // The faces of a block are faces of its cells, so no cell in it can
        // be hit before the block itself.
        const auto entry = rayAabbHit(origin, direction, block.bounds, first, last);
        if (!entry || *entry > closest.t) return;
        // Returns whether an accepted cell is hit right at the block's entry.
        const auto test = [&](std::size_t x, std::size_t y, std::size_t z) {
            const auto& voxel = geometry.occupiedVoxels_[
                geometry.voxelRows_[block.firstRow + x * block.cells[1] + y] + z];
            const auto hit = rayAabbHit(origin, direction, voxelBounds(voxel.key), first, last);
            if (!hit) return false;
            const bool nearer = *hit < closest.t || (*hit == closest.t && &voxel < closest.voxel);
            if (nearer) {
                if (!accept(voxel)) return false;
                closest = {*hit, &voxel};
            }
            return *hit == *entry;
        };
        struct Range {
            std::size_t begin;
            std::size_t end;
        };
        // Cells tied at the entry touch its point. The margin around that
        // point is far larger than any rounding error.
        const Vec3 local = (origin + direction * *entry - block.bounds.min) / block.cellSize;
        const auto around = [](double position, std::size_t count) {
            const auto cell = [count](double value) {
                return static_cast<std::size_t>(std::clamp(value, 0.0, static_cast<double>(count - 1U)));
            };
            return Range{cell(position - 1e-3), cell(position + 1e-3) + 1U};
        };
        const auto testAll = [&](Range x, Range y, Range z) {
            bool found = false;
            for (std::size_t i = x.begin; i < x.end; ++i) {
                for (std::size_t j = y.begin; j < y.end; ++j) {
                    for (std::size_t k = z.begin; k < z.end; ++k) found = test(i, j, k) || found;
                }
            }
            return found;
        };
        // An ignored cell, or a ray grazing cells within rounding error, can
        // leave the first hit deeper in the block. Traverse cells along the
        // ray with exact 3D DDA instead of scanning the entire 32^3 block.
        const auto& cells = block.cells;
        if (!testAll(around(local.x, cells[0]), around(local.y, cells[1]), around(local.z, cells[2]))) {
            const double invCell = 1.0 / block.cellSize;
            const std::array<double, 3> orig{origin.x, origin.y, origin.z};
            const std::array<double, 3> dir{direction.x, direction.y, direction.z};
            const std::array<double, 3> bmin{block.bounds.min.x, block.bounds.min.y, block.bounds.min.z};
            const std::array<double, 3> bmax{block.bounds.max.x, block.bounds.max.y, block.bounds.max.z};
            double tExit = std::min(last, closest.t);
            for (std::size_t a = 0; a < dir.size(); ++a) {
                if (std::abs(dir[a]) <= 1e-12) continue;
                const double t0 = (bmin[a] - orig[a]) / dir[a];
                const double t1 = (bmax[a] - orig[a]) / dir[a];
                tExit = std::min(tExit, std::max(t0, t1));
            }
            if (tExit < *entry) return;
            const double inf = std::numeric_limits<double>::infinity();
            std::array<std::int64_t, 3> cur{};
            std::array<std::int64_t, 3> step{};
            std::array<double, 3> tNext{inf, inf, inf};
            std::array<double, 3> tDelta{inf, inf, inf};
            const Vec3 entryPoint = origin + direction * *entry;
            const std::array<double, 3> entryCoord{
                (entryPoint.x - bmin[0]) * invCell,
                (entryPoint.y - bmin[1]) * invCell,
                (entryPoint.z - bmin[2]) * invCell,
            };
            for (std::size_t a = 0; a < dir.size(); ++a) {
                const auto maxCell = static_cast<std::int64_t>(cells[a]) - 1;
                cur[a] = std::clamp(static_cast<std::int64_t>(std::floor(entryCoord[a])), std::int64_t{0}, maxCell);
                if (dir[a] > 0.0) {
                    step[a] = 1;
                    tDelta[a] = block.cellSize / dir[a];
                    tNext[a] = (bmin[a] + static_cast<double>(cur[a] + 1) * block.cellSize - orig[a]) / dir[a];
                } else if (dir[a] < 0.0) {
                    step[a] = -1;
                    tDelta[a] = -block.cellSize / dir[a];
                    tNext[a] = (bmin[a] + static_cast<double>(cur[a]) * block.cellSize - orig[a]) / dir[a];
                }
            }
            double tCur = *entry;
            const std::size_t maxSteps = cells[0] + cells[1] + cells[2] + 4U;
            for (std::size_t iter = 0; iter < maxSteps; ++iter) {
                const double limitNow = std::min(tExit, closest.t);
                if (closest.voxel && tCur > limitNow + 1e-6 * std::max(1.0, std::abs(limitNow))) {
                    break;
                }
                const double minNext = std::min({tNext[0], tNext[1], tNext[2]});
                const double tStepEnd = std::min(minNext, limitNow);
                // Expand by +-1 only on axes where the step stays glued to a cell face
                // or crosses multiple cell planes simultaneously, preserving exact ties.
                std::array<Range, 3> r{};
                for (std::size_t a = 0; a < dir.size(); ++a) {
                    const double p0 = (orig[a] + dir[a] * tCur - bmin[a]) * invCell;
                    const double p1 = (orig[a] + dir[a] * tStepEnd - bmin[a]) * invCell;
                    const double loP = std::min(p0, p1);
                    const double hiP = std::max(p0, p1);
                    const auto c = static_cast<std::size_t>(cur[a]);
                    const bool grazeLo = c > 0 && loP <= static_cast<double>(c) + 1e-4
                        && (step[a] == 0 || hiP <= static_cast<double>(c) + 1e-4
                            || std::abs(tNext[a] - minNext) <= 1e-6 * std::max(1.0, std::abs(minNext)));
                    const bool grazeHi = c + 1 < cells[a] && hiP >= static_cast<double>(c + 1) - 1e-4
                        && (step[a] == 0 || loP >= static_cast<double>(c + 1) - 1e-4
                            || std::abs(tNext[a] - minNext) <= 1e-6 * std::max(1.0, std::abs(minNext)));
                    r[a] = {grazeLo ? c - 1U : c, (grazeHi ? c + 1U : c) + 1U};
                }
                static_cast<void>(testAll(r[0], r[1], r[2]));
                if (!std::isfinite(minNext) || minNext > tExit) break;
                std::size_t advanceAxis = 0;
                if (tNext[1] < tNext[advanceAxis]) advanceAxis = 1;
                if (tNext[2] < tNext[advanceAxis]) advanceAxis = 2;
                cur[advanceAxis] += step[advanceAxis];
                if (cur[advanceAxis] < 0 || cur[advanceAxis] >= static_cast<std::int64_t>(cells[advanceAxis])) {
                    break;
                }
                tCur = minNext;
                tNext[advanceAxis] += tDelta[advanceAxis];
            }
        }
    });
    return closest;
}

detail::SpatialRay::Nearest detail::SpatialRay::nearestGeometry(const SpatialQuery& geometry) {
    Nearest closest;
    const auto voxel = nearestVoxel(
        geometry, slabs_, start_, end_ - start_, 0.0, 1.0, [&](const auto& candidate) {
            return !ignoresVoxel(candidate.key);
        });
    closest.t = voxel.t;
    closest.voxel = voxel.voxel;
    // Coplanar tests compare products with absolute tolerances. For a tiny
    // segment they can accept an edge beyond any useful bounds, so scan all.
    static const std::vector<SpatialQuery::RangeNode> unindexed;
    const bool tiny = lengthSquared(end_ - start_) < 1e-6;
    visit(geometry.activeSurfaces_, tiny ? unindexed : geometry.surfaceNodes_, slabs_, closest.t,
          [&](const auto& item) {
        const auto hit = segmentSurfaceParameter(
            start_, end_, item.surface->vertices, item.normal, item.edgeBounds, closest.t);
        if (!hit || !improves(*hit, item, closest.t, closest.surface)
            || ignores(item.surface->id)) return;
        closest.t = *hit;
        closest.surface = &item;
    });
    return closest;
}

std::optional<SpatialHit> detail::SpatialRay::describe(const Nearest& hit) const {
    if (hit.t == SegmentSlabs::miss) return std::nullopt;
    const Vec3 point = pointAt(hit.t);
    if (hit.entity) {
        return SpatialHit{hit.t, point, {}, *hit.entity->id, hit.entity->material, hit.entity->dynamic};
    }
    if (hit.surface) {
        const SurfacePrimitive& surface = *hit.surface->surface;
        const bool facing = dot(surface.normal, end_ - start_) < 0.0;
        return SpatialHit{hit.t, point, facing ? surface.normal : surface.normal * -1.0,
                          surface.id, surface.material, surface.dynamic};
    }
    return SpatialHit{hit.t, point, {}, voxelObjectId(hit.voxel->key), hit.voxel->material,
                      false, hit.voxel->key};
}

std::optional<SpatialHit> SpatialQuery::firstHit(
    const Vec3& start, const Vec3& end,
    const std::vector<std::string>& ignoredObjects) const {
    if (!finite(start) || !finite(end)) return std::nullopt;
    detail::SpatialRay ray(start, end, ignoredObjects);
    return ray.firstHit(*this, [](const CompiledEntity& entity) -> const Aabb& { return entity.bounds; });
}

std::optional<SpatialSample> SpatialQuery::sample(const Vec3& start, const Vec3& end) const {
    if (!finite(start) || !finite(end)) return std::nullopt;
    const std::vector<std::string> none;
    detail::SpatialRay ray(start, end, none);
    return ray.sample(*this, [](const CompiledEntity& entity) -> const Aabb& { return entity.bounds; });
}

std::optional<SpatialQuery::VoxelHit> SpatialQuery::firstVoxel(
    const Vec3& origin, const Vec3& direction, double minimum, double maximum) const {
    const auto hit = detail::SpatialRay::nearestVoxel(
        *this, detail::SegmentSlabs(origin, direction, minimum, maximum),
        origin, direction, minimum, maximum, [](const CompiledVoxel&) { return true; });
    return hit.voxel ? std::optional{VoxelHit{hit.t, hit.voxel->key}} : std::nullopt;
}

bool SpatialQuery::occupied(const Vec3& point) const {
    for (const PrecisionLevel precision :
         {PrecisionLevel::Detail, PrecisionLevel::Fine, PrecisionLevel::Base}) {
        // Also rejects points outside the grid, whatever the world contains.
        const VoxelAddress address = addressFor(point, precision);
        if (!occupiedPrecisions_[static_cast<std::size_t>(precision)]) continue;
        const auto found = snapshot_.world->voxels.find(address.key);
        if (found != snapshot_.world->voxels.end() && found->second.occupancy >= 0.5F) {
            return true;
        }
    }
    const auto anyAt = [&point](const auto& items, const std::vector<RangeNode>& nodes, auto contains) {
        if (nodes.empty()) return std::any_of(items.begin(), items.end(), contains);
        for (std::size_t index = 0; index < nodes.size();) {
            const RangeNode& node = nodes[index];
            if (!node.bounds.contains(point)) {
                index = node.endNode;
                continue;
            }
            const auto first = items.begin() + static_cast<std::ptrdiff_t>(node.first);
            if (std::any_of(first, first + static_cast<std::ptrdiff_t>(node.count), contains)) return true;
            ++index;
        }
        return false;
    };
    const auto insideBounds = [&point](const CompiledEntity& entity) { return entity.bounds.contains(point); };
    return anyAt(fixedEntities_, entityNodes_, insideBounds)
        || std::any_of(people_.begin(), people_.end(), insideBounds)
        || anyAt(activeSurfaces_, surfaceNodes_, [&point](const CompiledSurface& item) {
            const auto& vertices = item.surface->vertices;
            return std::abs(dot(item.normal, point - vertices.front())) <= 1e-6
                && detail::pointInSurfacePolygon(
                    point, vertices, item.surface->normal, item.edgeBounds);
        });
}

std::uint32_t WorldProjectStore::schemaVersion(
    const std::filesystem::path& projectDirectory) {
    const std::scoped_lock storageLock(projectStorageMutex);
    const detail::ProjectFileLock projectLock(projectDirectory);
    recoverInterruptedSave(projectDirectory);
    const std::string manifest =
        readText(projectDirectory / "manifest.json");
    return manifestSchemaVersion(detail::JsonParser(manifest).parse());
}

void WorldProjectStore::save(
    const std::filesystem::path& projectDirectory, const WorldSnapshot& snapshot,
    WorldSaveBuffer* buffer, WorldProjectVersion* version) {
    if (!snapshot.world) {
        throw std::invalid_argument("Cannot save an empty snapshot");
    }
    const std::scoped_lock storageLock(projectStorageMutex);
    const auto& cells = snapshot.world->voxels;
    const bool reuseVoxels = buffer && !cells.empty()
        && buffer->source_.sharesStorageWith(cells);
    validatePersistedValues(*snapshot.world, reuseVoxels);
    constexpr auto conflict =
        "The saved layout changed or was moved. Use Save As to keep your edits, "
        "or reopen the latest layout.";
    const bool updating = version && !version->manifest_.empty();
    if (updating) {
        if (!std::filesystem::is_directory(projectDirectory)) throw std::runtime_error(conflict);
    } else {
        std::filesystem::create_directories(projectDirectory);
    }
    const detail::ProjectFileLock projectLock(projectDirectory);
    recoverInterruptedSave(projectDirectory);
    if (updating) {
        const auto path = projectDirectory / "manifest.json";
        if (!std::filesystem::is_regular_file(std::filesystem::symlink_status(path))
            || !matchesRecord(path, version->manifest_)) {
            throw std::runtime_error(conflict);
        }
    }
    std::filesystem::create_directories(projectDirectory / "chunks");
    std::filesystem::create_directories(projectDirectory / "history");
    std::filesystem::create_directories(projectDirectory / "captures");
    std::filesystem::create_directories(projectDirectory / "scenarios");
    std::filesystem::create_directories(projectDirectory / "cache" / "meshes");

    WorldSaveBuffer local;
    auto& encoding = buffer ? *buffer : local;
    // Storage identity survives a label change but never a cell mutation,
    // including undo followed by a different edit with the same revision.
    if (!reuseVoxels) {
        encoding.bytes_ = serializeVoxels(cells);
        encoding.checksum_ = fnv1a(encoding.bytes_);
        encoding.source_ = cells;
    }

    std::ostringstream surfaces;
    surfaces.exceptions(std::ios::badbit | std::ios::failbit);
    surfaces << std::setprecision(17);
    for (const auto& [id, surface] : snapshot.world->surfaces) {
        surfaces << quotedRecordString(id) << ' ' << surface.vertices.size() << ' '
                 << surface.normal.x << ' ' << surface.normal.y << ' ' << surface.normal.z
                 << ' ' << toString(surface.material) << ' ' << toString(surface.semantic)
                 << ' ' << surface.confidence << ' ' << toString(surface.provenance) << ' '
                 << surface.dynamic << ' ' << surface.active << ' ' << surface.locked;
        for (const Vec3& vertex : surface.vertices) {
            surfaces << ' ' << vertex.x << ' ' << vertex.y << ' ' << vertex.z;
        }
        surfaces << '\n';
    }

    std::ostringstream entities;
    entities.exceptions(std::ios::badbit | std::ios::failbit);
    entities << std::setprecision(17);
    for (const auto& [id, entity] : snapshot.world->entities) {
        entities << quotedRecordString(id) << ' ' << toString(entity.kind) << ' '
                 << entity.closedBounds.min.x << ' ' << entity.closedBounds.min.y << ' '
                 << entity.closedBounds.min.z << ' ' << entity.closedBounds.max.x << ' '
                 << entity.closedBounds.max.y << ' ' << entity.closedBounds.max.z << ' '
                 << entity.openOffset.x << ' ' << entity.openOffset.y << ' '
                 << entity.openOffset.z << ' ' << entity.openRotationDegrees.x << ' '
                 << entity.openRotationDegrees.y << ' ' << entity.openRotationDegrees.z
                 << ' ' << entity.parameter << ' ' << entity.confidence << ' '
                 << entity.dynamic << ' ' << entity.active << ' ' << entity.locked
                 << ' ' << entity.controlVertices.size();
        for (const Vec3& vertex : entity.controlVertices) {
            entities << ' ' << vertex.x << ' ' << vertex.y << ' ' << vertex.z;
        }
        entities << ' ' << entity.controlEdges.size();
        for (const auto& edge : entity.controlEdges) {
            entities << ' ' << edge[0] << ' ' << edge[1];
        }
        entities << ' ' << entity.controlFaces.size();
        for (const auto& face : entity.controlFaces) {
            entities << ' ' << face.size();
            for (const std::uint16_t index : face) entities << ' ' << index;
        }
        entities << ' ' << quotedRecordString(entity.editorType)
                 << ' ' << entity.gazeDirection.x
                 << ' ' << entity.gazeDirection.y
                 << ' ' << entity.gazeDirection.z << '\n';
    }

    std::ostringstream labels;
    labels.exceptions(std::ios::badbit | std::ios::failbit);
    for (const auto& [key, value] : snapshot.world->labels) {
        labels << quotedRecordString(key) << ' ' << quotedRecordString(value) << '\n';
    }

    std::ostringstream paths;
    paths.exceptions(std::ios::badbit | std::ios::failbit);
    paths << std::setprecision(17);
    for (const auto& [id, entity] : snapshot.world->entities) {
        if (!entity.personPath) {
            continue;
        }
        if (entity.kind != EntityKind::Person) {
            throw std::invalid_argument(
                "Only person entities may own a person path: " + id);
        }
        std::string reason;
        if (!validatePersonPath(*entity.personPath, reason)) {
            throw std::invalid_argument(
                "Invalid person path for " + id + ": " + reason);
        }
        paths << quotedRecordString(id) << ' ' << entity.personPath->loop << ' '
              << entity.personPath->keyframes.size();
        for (const PersonPathKeyframe& keyframe :
             entity.personPath->keyframes) {
            paths << ' ' << keyframe.atNs
                  << ' ' << keyframe.positionOffset.x
                  << ' ' << keyframe.positionOffset.y
                  << ' ' << keyframe.positionOffset.z
                  << ' ' << keyframe.gazeDirection.x
                  << ' ' << keyframe.gazeDirection.y
                  << ' ' << keyframe.gazeDirection.z;
        }
        paths << '\n';
    }

    std::ostringstream managed;
    managed.exceptions(std::ios::badbit | std::ios::failbit);
    managed << std::setprecision(17);
    if (snapshot.world->propertyBoundary) {
        const PropertyBoundary& boundary =
            *snapshot.world->propertyBoundary;
        managed << "property "
                << boundary.confirmed << ' '
                << boundary.minY << ' '
                << boundary.maxY << ' '
                << boundary.offPropertyBufferM << ' '
                << boundary.polygon.size();
        for (const Vec3& point : boundary.polygon) {
            managed << ' ' << point.x << ' '
                    << point.y << ' ' << point.z;
        }
        managed << '\n';
    }
    for (const auto& [id, section] : snapshot.world->sections) {
        managed << "section " << quotedRecordString(id) << ' '
                << quotedRecordString(section.name) << ' '
                << section.minY << ' ' << section.maxY << ' '
                << toString(section.kind) << ' '
                << toString(section.coverage) << ' '
                << toString(section.occupancyPolicy) << ' '
                << quotedRecordString(section.floorId) << ' '
                << section.confirmed << ' '
                << section.outdoorExpiryMs << ' '
                << section.polygon.size();
        for (const Vec3& point : section.polygon) {
            managed << ' ' << point.x << ' '
                    << point.y << ' ' << point.z;
        }
        managed << '\n';
    }
    for (const auto& [id, portal] : snapshot.world->portals) {
        managed << "portal " << quotedRecordString(id) << ' '
                << quotedRecordString(portal.fromSectionId) << ' '
                << quotedRecordString(portal.toSectionId) << ' '
                << portal.bounds.min.x << ' '
                << portal.bounds.min.y << ' '
                << portal.bounds.min.z << ' '
                << portal.bounds.max.x << ' '
                << portal.bounds.max.y << ' '
                << portal.bounds.max.z << ' '
                << portal.confirmed << ' '
                << portal.expectedCameraIds.size();
        for (const std::string& cameraId :
             portal.expectedCameraIds) {
            managed << ' ' << quotedRecordString(cameraId);
        }
        managed << '\n';
    }
    for (const auto& [id, camera] :
         snapshot.world->cameraDefinitions) {
        managed << "camera " << quotedRecordString(id) << ' '
                << camera.position.x << ' '
                << camera.position.y << ' '
                << camera.position.z << ' '
                << camera.rotationEulerDegrees.x << ' '
                << camera.rotationEulerDegrees.y << ' '
                << camera.rotationEulerDegrees.z << ' '
                << camera.imageWidth << ' '
                << camera.imageHeight << ' '
                << camera.focalX << ' '
                << camera.focalY << ' '
                << camera.principalX << ' '
                << camera.principalY << ' '
                << quotedRecordString(camera.sourceBindingId) << ' '
                << toString(camera.calibration) << ' '
                << camera.frustumBounds.min.x << ' '
                << camera.frustumBounds.min.y << ' '
                << camera.frustumBounds.min.z << ' '
                << camera.frustumBounds.max.x << ' '
                << camera.frustumBounds.max.y << ' '
                << camera.frustumBounds.max.z << ' '
                << camera.cloudFallbackEnabled << ' '
                << camera.coveredSectionIds.size();
        for (const std::string& sectionId :
             camera.coveredSectionIds) {
            managed << ' ' << quotedRecordString(sectionId);
        }
        managed << '\n';
    }
    for (const auto& [id, zone] :
         snapshot.world->lightZones) {
        managed << "zone " << quotedRecordString(id) << ' '
                << zone.bounds.min.x << ' '
                << zone.bounds.min.y << ' '
                << zone.bounds.min.z << ' '
                << zone.bounds.max.x << ' '
                << zone.bounds.max.y << ' '
                << zone.bounds.max.z << ' '
                << toString(zone.category) << ' '
                << zone.onDelayMs << ' '
                << zone.offDelayMs << ' '
                << quotedRecordString(zone.sectionId) << ' '
                << zone.confirmed << ' '
                << zone.fixtureIds.size();
        for (const std::string& fixtureId : zone.fixtureIds) {
            managed << ' ' << quotedRecordString(fixtureId);
        }
        managed << '\n';
    }
    for (const auto& [id, fixture] :
         snapshot.world->lightFixtures) {
        managed << "fixture " << quotedRecordString(id) << ' '
                << quotedRecordString(fixture.displayName) << ' '
                << quotedRecordString(fixture.entityBindingId) << ' '
                << toString(fixture.location) << ' '
                << fixture.inferredOccupancyEligible << ' '
                << fixture.managed << ' '
                << toString(fixture.automationMode) << ' '
                << fixture.zoneIds.size();
        for (const std::string& zoneId : fixture.zoneIds) {
            managed << ' ' << quotedRecordString(zoneId);
        }
        managed << '\n';
    }

    if (!std::filesystem::exists(projectDirectory / "captures" / "manifest.json")) {
        atomicWrite(projectDirectory / "captures" / "manifest.json",
                    "{\n  \"schema_version\": 1,\n  \"captures\": []\n}\n");
    }

    // Borrow the finished streams through publication and compute each digest once.
    WorldRecords records{{
        {encoding.bytes_, encoding.checksum_}, {surfaces.view()}, {entities.view()},
        {labels.view()}, {paths.view()}, {managed.view()}, {},
    }};
    std::ostringstream manifest;
    manifest.exceptions(std::ios::badbit | std::ios::failbit);
    manifest << "{\n"
             << "  \"schema_version\": 3,\n"
             << "  \"world_id\": " << detail::quoteJsonString(
                    snapshot.world->id, detail::JsonControlEscapes::Unicode) << ",\n"
             << "  \"coordinate_system\": \"right-handed-y-up-meters\",\n"
             << "  \"revision\": " << snapshot.revision << ",\n"
             << "  \"base_voxel_size_m\": " << snapshot.world->baseVoxelSizeM << ",\n"
             << "  \"checksums\": {\n" << std::hex;
    for (std::size_t index = 0; index < records.size() - 1; ++index) {
        auto& record = records[index];
        if (index != 0) record.checksum = fnv1a(record.bytes);
        manifest << "    \"" << kWorldFileNames[index] << "\": \"" << record.checksum
                 << (index == records.size() - 2 ? "\"\n" : "\",\n");
    }
    manifest << "  }\n}\n";
    auto commit = std::move(manifest).str();
    records.back() = {commit, fnv1a(commit)};
    atomicWrite(projectDirectory / "history"
        / ("revision_" + std::to_string(snapshot.revision) + ".txn"),
        "revision " + std::to_string(snapshot.revision) + "\n");
    publishWorldFiles(projectDirectory, records);
    if (version) version->manifest_ = std::move(commit);
}

SpatialWorld WorldProjectStore::load(
    const std::filesystem::path& projectDirectory, WorldProjectVersion* version) {
    return read(projectDirectory, version, true);
}

SpatialWorld WorldProjectStore::loadWithoutVoxels(const std::filesystem::path& projectDirectory) {
    return read(projectDirectory, nullptr, false);
}

SpatialWorld WorldProjectStore::read(
    const std::filesystem::path& projectDirectory,
    WorldProjectVersion* loadedVersion, bool keepVoxels) {
    const std::scoped_lock storageLock(projectStorageMutex);
    const detail::ProjectFileLock projectLock(projectDirectory);
    recoverInterruptedSave(projectDirectory);
    auto commit = readText(projectDirectory / "manifest.json");
    const auto manifest = detail::JsonParser(commit).parse();
    const auto version = manifestSchemaVersion(manifest);
    const bool schemaV2 = version == 2;
    const bool schemaV3 = version == 3;
    SpatialWorld world;
    const auto scaleEntry = manifest.object()->find("base_voxel_size_m");
    if (scaleEntry != manifest.object()->end()) {
        const auto* scale = std::get_if<double>(&scaleEntry->second.value);
        if (!scale || *scale != kBaseVoxelSizeM) {
            throw std::runtime_error("Unsupported base voxel size");
        }
    }
    const auto worldIdEntry = manifest.object()->find("world_id");
    if (worldIdEntry != manifest.object()->end()) {
        const auto* text = std::get_if<std::string>(&worldIdEntry->second.value);
        if (!text) throw std::runtime_error("World ID must be a string");
        world.id = *text;
    }

    const std::filesystem::path voxelPath = projectDirectory / "chunks" / "voxels.lvx";
    std::string surfaceText = readText(projectDirectory / "surfaces.lvs");
    std::string entityText = readText(projectDirectory / "entities.lve");
    std::string labelText = readText(projectDirectory / "labels.lvl");
    std::string pathText =
        (schemaV2 || schemaV3)
        ? readText(projectDirectory / "paths.lvp")
        : std::string{};
    std::string managedText =
        schemaV3
        ? readText(projectDirectory / "managed.lmc")
        : std::string{};
    verifyChecksum(manifest, "surfaces.lvs", surfaceText);
    verifyChecksum(manifest, "entities.lve", entityText);
    verifyChecksum(manifest, "labels.lvl", labelText);
    if (schemaV2 || schemaV3) {
        verifyChecksum(manifest, "paths.lvp", pathText);
    }
    if (schemaV3) {
        verifyChecksum(manifest, "managed.lmc", managedText);
    }

    world.voxels = readVoxelsStreaming(voxelPath, manifest, keepVoxels);

    // Keep the validated bytes as each parser’s backing storage.
    std::istringstream surfaces(std::move(surfaceText));
    while (surfaces >> std::ws && !surfaces.eof()) {
        SurfacePrimitive surface;
        std::size_t count{};
        std::string material;
        std::string semantic;
        std::string provenance;
        if (!(surfaces >> std::quoted(surface.id) >> count
              >> surface.normal.x >> surface.normal.y >> surface.normal.z
              >> material >> semantic >> surface.confidence >> provenance
              >> surface.dynamic >> surface.active >> surface.locked)) {
            throw std::runtime_error("Truncated or malformed surface record");
        }
        surface.material = parseMaterial(material);
        surface.semantic = parseSemanticClass(semantic);
        surface.provenance = parseProvenance(provenance);
        // Each vertex needs at least three scalar characters and separators.
        // Bound allocation by the actual input before trusting a declared count.
        if (count < 3 || count > surfaces.view().size() / 6U) {
            throw std::runtime_error("Invalid surface vertex count");
        }
        surface.vertices.resize(count);
        for (Vec3& vertex : surface.vertices) {
            if (!(surfaces >> vertex.x >> vertex.y >> vertex.z)) {
                throw std::runtime_error("Truncated surface record");
            }
        }
        std::string reason;
        if (!validateSurface(surface, reason)) {
            throw std::runtime_error("Invalid surface record: " + reason);
        }
        const std::string id = surface.id;
        if (!world.surfaces.emplace(id, std::move(surface)).second) {
            throw std::runtime_error("Duplicate surface record");
        }
    }

    std::istringstream entities(std::move(entityText));
    while (entities >> std::ws && !entities.eof()) {
        SpatialEntity entity;
        std::string kind;
        if (!(entities >> std::quoted(entity.id) >> kind
              >> entity.closedBounds.min.x >> entity.closedBounds.min.y
              >> entity.closedBounds.min.z >> entity.closedBounds.max.x
              >> entity.closedBounds.max.y >> entity.closedBounds.max.z
              >> entity.openOffset.x >> entity.openOffset.y >> entity.openOffset.z
              >> entity.openRotationDegrees.x >> entity.openRotationDegrees.y
              >> entity.openRotationDegrees.z >> entity.parameter >> entity.confidence
              >> entity.dynamic >> entity.active >> entity.locked)) {
            throw std::runtime_error("Truncated or malformed entity record");
        }
        entity.kind = parseEntityKind(kind);
        std::string meshRecord;
        readQuotedRecord(entities, meshRecord);
        std::istringstream mesh(std::move(meshRecord));
        std::size_t vertexCount{};
        mesh >> std::ws;
        if (!mesh.eof()) {
            if (!(mesh >> vertexCount)) {
                throw std::runtime_error("Malformed entity vertex count");
            }
            constexpr std::size_t maximumMeshElements = 65'535;
            if (vertexCount > maximumMeshElements) {
                throw std::runtime_error("Entity vertex count exceeds format limit");
            }
            entity.controlVertices.resize(vertexCount);
            for (Vec3& vertex : entity.controlVertices) {
                if (!(mesh >> vertex.x >> vertex.y >> vertex.z)) {
                    throw std::runtime_error("Truncated entity vertex record");
                }
                if (!finite(vertex)) {
                    throw std::runtime_error("Non-finite entity vertex");
                }
            }
            std::size_t edgeCount{};
            if (!(mesh >> edgeCount)) {
                throw std::runtime_error("Truncated entity edge count");
            }
            if (edgeCount > maximumMeshElements) {
                throw std::runtime_error("Entity edge count exceeds format limit");
            }
            entity.controlEdges.resize(edgeCount);
            for (auto& edge : entity.controlEdges) {
                if (!(mesh >> edge[0] >> edge[1])) {
                    throw std::runtime_error("Truncated entity edge record");
                }
                if (edge[0] >= entity.controlVertices.size()
                    || edge[1] >= entity.controlVertices.size()) {
                    throw std::runtime_error("Entity edge index is out of range");
                }
            }
            std::size_t faceCount{};
            if (!(mesh >> faceCount)) {
                throw std::runtime_error("Truncated entity face count");
            }
            if (faceCount > maximumMeshElements) {
                throw std::runtime_error("Entity face count exceeds format limit");
            }
            entity.controlFaces.resize(faceCount);
            for (auto& face : entity.controlFaces) {
                std::size_t count{};
                if (!(mesh >> count)) {
                    throw std::runtime_error("Truncated entity face record");
                }
                if (count < 3 || count > entity.controlVertices.size()) {
                    throw std::runtime_error("Entity face vertex count is invalid");
                }
                face.resize(count);
                for (std::uint16_t& index : face) {
                    if (!(mesh >> index)) {
                        throw std::runtime_error("Truncated entity face index");
                    }
                    if (index >= entity.controlVertices.size()) {
                        throw std::runtime_error("Entity face index is out of range");
                    }
                }
            }
            if (!(mesh >> std::quoted(entity.editorType))) {
                throw std::runtime_error("Truncated entity editor type");
            }
            Vec3 gaze;
            mesh >> std::ws;
            if (!mesh.eof()) {
                if (!(mesh >> gaze.x >> gaze.y >> gaze.z)) {
                    throw std::runtime_error("Truncated entity gaze direction");
                }
                if (!finite(gaze) || lengthSquared(gaze) <= 1e-12) {
                    throw std::runtime_error(
                        "Entity gaze direction must be finite and non-zero");
                }
                entity.gazeDirection = normalized(gaze);
            }
            mesh >> std::ws;
            if (!mesh.eof()) {
                throw std::runtime_error("Unexpected trailing entity data");
            }
        }
        if (!validEntity(entity)) {
            throw std::runtime_error("Invalid entity record");
        }
        const std::string id = entity.id;
        if (!world.entities.emplace(id, std::move(entity)).second) {
            throw std::runtime_error("Duplicate entity record");
        }
    }

    if (schemaV2 || schemaV3) {
        std::istringstream paths(std::move(pathText));
        while (paths >> std::ws && !paths.eof()) {
            std::string entityId;
            PersonPath path;
            std::size_t count{};
            if (!(paths >> std::quoted(entityId) >> path.loop >> count)) {
                throw std::runtime_error("Truncated or malformed person path header");
            }
            constexpr std::size_t maximumKeyframes = 1'000'000;
            if (count > maximumKeyframes) {
                throw std::runtime_error(
                    "Person path keyframe count exceeds format limit");
            }
            const auto entity = world.entities.find(entityId);
            if (entity == world.entities.end()) {
                throw std::runtime_error(
                    "Person path references an unknown entity: " + entityId);
            }
            if (entity->second.kind != EntityKind::Person) {
                throw std::runtime_error(
                    "Person path references a non-person entity: " + entityId);
            }
            if (entity->second.personPath) {
                throw std::runtime_error(
                    "Duplicate person path record: " + entityId);
            }
            path.keyframes.resize(count);
            for (PersonPathKeyframe& keyframe : path.keyframes) {
                if (!(paths >> keyframe.atNs
                      >> keyframe.positionOffset.x
                      >> keyframe.positionOffset.y
                      >> keyframe.positionOffset.z
                      >> keyframe.gazeDirection.x
                      >> keyframe.gazeDirection.y
                      >> keyframe.gazeDirection.z)) {
                    throw std::runtime_error(
                        "Truncated person path record: " + entityId);
                }
            }
            std::string reason;
            if (!validatePersonPath(path, reason)) {
                throw std::runtime_error(
                    "Invalid person path for " + entityId + ": " + reason);
            }
            entity->second.personPath = std::move(path);
        }
    }

    if (schemaV3) {
        std::istringstream records(std::move(managedText));
        std::string line;
        std::size_t lineNumber{};
        while (readQuotedRecord(records, line)) {
            ++lineNumber;
            if (line.empty()) continue;
            std::istringstream record(line);
            std::string kind;
            record >> kind;
            constexpr std::size_t maximumElements = 1'000'000;
            const auto readCount = [&]() {
                std::size_t count{};
                if (!(record >> count)) {
                    throw std::runtime_error(
                        "Truncated managed record count");
                }
                if (count > maximumElements) {
                    throw std::runtime_error(
                        "Managed record count exceeds format limit");
                }
                return count;
            };
            const auto readPoints = [&](std::size_t count) {
                std::vector<Vec3> points(count);
                for (Vec3& point : points) {
                    if (!(record >> point.x >> point.y >> point.z)) {
                        throw std::runtime_error(
                            "Truncated managed polygon");
                    }
                }
                return points;
            };
            try {
                if (kind == "property") {
                    if (world.propertyBoundary) {
                        throw std::runtime_error(
                            "Duplicate property boundary");
                    }
                    PropertyBoundary boundary;
                    if (!(record >> boundary.confirmed
                          >> boundary.minY
                          >> boundary.maxY
                          >> boundary.offPropertyBufferM)) {
                        throw std::runtime_error(
                            "Truncated property boundary");
                    }
                    boundary.polygon =
                        readPoints(readCount());
                    world.propertyBoundary = std::move(boundary);
                } else if (kind == "section") {
                    Section section;
                    std::string sectionKind;
                    std::string coverage;
                    std::string policy;
                    if (!(record >> std::quoted(section.id)
                          >> std::quoted(section.name)
                          >> section.minY >> section.maxY
                          >> sectionKind >> coverage >> policy
                          >> std::quoted(section.floorId)
                          >> section.confirmed
                          >> section.outdoorExpiryMs)) {
                        throw std::runtime_error(
                            "Truncated section record");
                    }
                    section.kind =
                        parseSectionKind(sectionKind);
                    section.coverage =
                        parseSectionCoverage(coverage);
                    section.occupancyPolicy =
                        parseOccupancyPolicy(policy);
                    section.polygon = readPoints(readCount());
                    if (!world.sections.emplace(
                            section.id, std::move(section)).second) {
                        throw std::runtime_error(
                            "Duplicate section record");
                    }
                } else if (kind == "portal") {
                    Portal portal;
                    if (!(record >> std::quoted(portal.id)
                          >> std::quoted(portal.fromSectionId)
                          >> std::quoted(portal.toSectionId)
                          >> portal.bounds.min.x
                          >> portal.bounds.min.y
                          >> portal.bounds.min.z
                          >> portal.bounds.max.x
                          >> portal.bounds.max.y
                          >> portal.bounds.max.z
                          >> portal.confirmed)) {
                        throw std::runtime_error(
                            "Truncated portal record");
                    }
                    portal.expectedCameraIds.resize(readCount());
                    for (std::string& cameraId :
                         portal.expectedCameraIds) {
                        if (!(record >> std::quoted(cameraId))) {
                            throw std::runtime_error(
                                "Truncated portal camera list");
                        }
                    }
                    if (!world.portals.emplace(
                            portal.id, std::move(portal)).second) {
                        throw std::runtime_error(
                            "Duplicate portal record");
                    }
                } else if (kind == "camera") {
                    CameraDefinition camera;
                    std::string calibration;
                    if (!(record >> std::quoted(camera.id)
                          >> camera.position.x
                          >> camera.position.y
                          >> camera.position.z
                          >> camera.rotationEulerDegrees.x
                          >> camera.rotationEulerDegrees.y
                          >> camera.rotationEulerDegrees.z
                          >> camera.imageWidth
                          >> camera.imageHeight
                          >> camera.focalX
                          >> camera.focalY
                          >> camera.principalX
                          >> camera.principalY
                          >> std::quoted(camera.sourceBindingId)
                          >> calibration
                          >> camera.frustumBounds.min.x
                          >> camera.frustumBounds.min.y
                          >> camera.frustumBounds.min.z
                          >> camera.frustumBounds.max.x
                          >> camera.frustumBounds.max.y
                          >> camera.frustumBounds.max.z
                          >> camera.cloudFallbackEnabled)) {
                        throw std::runtime_error(
                            "Truncated camera record");
                    }
                    camera.calibration =
                        parseCameraCalibrationState(calibration);
                    camera.coveredSectionIds.resize(readCount());
                    for (std::string& sectionId :
                         camera.coveredSectionIds) {
                        if (!(record >> std::quoted(sectionId))) {
                            throw std::runtime_error(
                                "Truncated camera section list");
                        }
                    }
                    if (!world.cameraDefinitions.emplace(
                            camera.id, std::move(camera)).second) {
                        throw std::runtime_error(
                            "Duplicate camera record");
                    }
                } else if (kind == "zone") {
                    Zone zone;
                    std::string category;
                    if (!(record >> std::quoted(zone.id)
                          >> zone.bounds.min.x
                          >> zone.bounds.min.y
                          >> zone.bounds.min.z
                          >> zone.bounds.max.x
                          >> zone.bounds.max.y
                          >> zone.bounds.max.z
                          >> category
                          >> zone.onDelayMs
                          >> zone.offDelayMs
                          >> std::quoted(zone.sectionId)
                          >> zone.confirmed)) {
                        throw std::runtime_error(
                            "Truncated light zone record");
                    }
                    zone.category = parseZoneCategory(category);
                    zone.fixtureIds.resize(readCount());
                    for (std::string& fixtureId :
                         zone.fixtureIds) {
                        if (!(record >> std::quoted(fixtureId))) {
                            throw std::runtime_error(
                                "Truncated zone fixture list");
                        }
                    }
                    if (!world.lightZones.emplace(
                            zone.id, std::move(zone)).second) {
                        throw std::runtime_error(
                            "Duplicate light zone record");
                    }
                } else if (kind == "fixture") {
                    LightFixture fixture;
                    std::string location;
                    std::string mode;
                    if (!(record >> std::quoted(fixture.id)
                          >> std::quoted(fixture.displayName)
                          >> std::quoted(fixture.entityBindingId)
                          >> location
                          >> fixture.inferredOccupancyEligible
                          >> fixture.managed
                          >> mode)) {
                        throw std::runtime_error(
                            "Truncated light fixture record");
                    }
                    fixture.location =
                        parseFixtureLocation(location);
                    fixture.automationMode =
                        parseAutomationMode(mode);
                    fixture.zoneIds.resize(readCount());
                    for (std::string& zoneId : fixture.zoneIds) {
                        if (!(record >> std::quoted(zoneId))) {
                            throw std::runtime_error(
                                "Truncated fixture zone list");
                        }
                    }
                    if (!world.lightFixtures.emplace(
                            fixture.id, std::move(fixture)).second) {
                        throw std::runtime_error(
                            "Duplicate light fixture record");
                    }
                } else {
                    throw std::runtime_error(
                        "Unknown managed record kind: " + kind);
                }
                record >> std::ws;
                if (!record.eof()) {
                    throw std::runtime_error(
                        "Unexpected trailing managed record data");
                }
            } catch (const std::exception& error) {
                throw std::runtime_error(
                    "managed.lmc:" + std::to_string(lineNumber)
                    + ": " + error.what());
            }
        }
        std::string reason;
        if (!validateManagedConfiguration(world, reason)) {
            throw std::runtime_error(
                "Invalid managed-home configuration: " + reason);
        }
    }

    std::istringstream labels(std::move(labelText));
    std::string labelKey;
    std::string labelValue;
    while (labels >> std::ws && !labels.eof()) {
        if (!(labels >> std::quoted(labelKey) >> std::quoted(labelValue))) {
            throw std::runtime_error("Truncated or malformed label record");
        }
        if (!world.labels.emplace(labelKey, labelValue).second) {
            throw std::runtime_error("Duplicate label record");
        }
    }
    if (loadedVersion) loadedVersion->manifest_ = std::move(commit);
    return world;
}

void WorldProjectStore::importAsV3(
    const std::filesystem::path& sourceProjectDirectory,
    const std::filesystem::path& destinationProjectDirectory) {
    const std::filesystem::path source =
        std::filesystem::absolute(
            sourceProjectDirectory).lexically_normal();
    const std::filesystem::path destination =
        std::filesystem::absolute(
            destinationProjectDirectory).lexically_normal();
    if (source == destination) {
        throw std::invalid_argument(
            "World import destination must differ from the source");
    }
    if (std::filesystem::exists(destination)) {
        throw std::invalid_argument(
            "World import destination already exists");
    }
    SpatialWorld imported = load(source);
    const std::filesystem::path staging =
        detail::withSuffix(destination, ".importing");
    if (std::filesystem::exists(staging)) {
        throw std::invalid_argument(
            "World import staging destination already exists");
    }
    try {
        WorldSnapshot snapshot;
        snapshot.world =
            std::make_shared<const SpatialWorld>(
                std::move(imported));
        save(staging, snapshot);
        std::error_code error;
        std::filesystem::rename(staging, destination, error);
        if (error) {
            throw std::runtime_error(
                "Could not publish imported world: "
                + error.message());
        }
    } catch (...) {
        std::error_code ignoredError;
        std::filesystem::remove_all(
            staging, ignoredError);
        throw;
    }
}

} // namespace lumen
