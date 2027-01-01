#include "lumen/managed_world.hpp"

#include <array>
#include <cstddef>
#include <exception>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

namespace {

void require(bool condition, const std::string& message) {
    if (!condition) throw std::runtime_error(message);
}

std::vector<std::byte> bytes(std::string_view value) {
    return {
        reinterpret_cast<const std::byte*>(value.data()),
        reinterpret_cast<const std::byte*>(value.data() + value.size()),
    };
}

std::string readText(const std::filesystem::path& path) {
    std::ifstream stream(path, std::ios::binary);
    if (!stream) throw std::runtime_error("could not read test file");
    return {
        std::istreambuf_iterator<char>(stream),
        std::istreambuf_iterator<char>(),
    };
}

void writeText(
    const std::filesystem::path& path,
    std::string_view value) {
    std::filesystem::create_directories(path.parent_path());
    std::ofstream stream(
        path, std::ios::binary | std::ios::trunc);
    stream.write(
        value.data(), static_cast<std::streamsize>(value.size()));
    if (!stream) throw std::runtime_error("could not write test file");
}

void testHashAndBase64() {
    const std::vector<std::byte> content = bytes("abc");
    require(
        lumen::managedWorldSha256(content)
            == "ba7816bf8f01cfea414140de5dae2223"
               "b00361a396177a9cb410ff61f20015ad",
        "managed bundle SHA-256 must match the standard vector");
    require(
        lumen::managedWorldBase64(content) == "YWJj",
        "managed bundle base64 must match the standard vector");
    require(
        lumen::managedWorldBase64(bytes("a")) == "YQ=="
            && lumen::managedWorldBase64(bytes("ab")) == "YWI=",
        "managed bundle base64 padding must be canonical");
    require(
        lumen::managedWorldUploadJson(bytes("ab"), 0)
            == "{\"content_base64\":\"YWI=\",\"expected_world_revision\":0}\n"
        && lumen::managedWorldUploadJson(content, 9'007'199'254'740'991ULL)
            == "{\"content_base64\":\"YWJj\",\"expected_world_revision\":9007199254740991}\n",
        "world uploads must retain padding and the exact base revision");
}

void testDeterministicRoundTrip() {
    const std::filesystem::path root =
        std::filesystem::temp_directory_path()
        / u8"lumen-managed-world-bundle-test-\u706f";
    const std::filesystem::path project = root / "source.lumenworld";
    const std::filesystem::path extracted =
        root / "extracted.lumenworld";
    std::filesystem::remove_all(root);
    writeText(project / "manifest.json", "{\"schema_version\":3}\n");
    writeText(project / "chunks" / "entities.lve", "entity-data");
    writeText(project / "chunks" / "voxels.lvx", "");
    writeText(project / "chunks" / u8"\u706f.lve", "named");

    const std::vector<std::byte> first =
        lumen::ManagedWorldBundle::packTar(project);
    const std::vector<std::byte> second =
        lumen::ManagedWorldBundle::packTar(project);
    require(
        first == second,
        "managed world tar packaging must be deterministic");

    lumen::ManagedWorldBundle::extractTar(first, extracted);
    require(
        readText(extracted / "manifest.json")
                == "{\"schema_version\":3}\n"
            && readText(extracted / "chunks" / "entities.lve")
                == "entity-data"
            && readText(extracted / "chunks" / "voxels.lvx").empty()
            && readText(extracted / "chunks" / u8"\u706f.lve") == "named",
        "managed world tar extraction must preserve regular files");
    std::filesystem::remove_all(root);
}

void testUnsafeTarEntryIsRejected() {
    const std::filesystem::path root =
        std::filesystem::temp_directory_path()
        / "lumen-managed-world-unsafe-test";
    const std::filesystem::path project = root / "source.lumenworld";
    std::filesystem::remove_all(root);
    writeText(project / "manifest.json", "{\"schema_version\":3}\n");
    std::vector<std::byte> archive =
        lumen::ManagedWorldBundle::packTar(project);

    // Replace the root file name with a traversal path and repair the ustar
    // header checksum so rejection exercises path validation, not corruption.
    std::fill(archive.begin(), archive.begin() + 100, std::byte{});
    constexpr std::string_view unsafe = "../manifest.json";
    for (std::size_t index = 0; index < unsafe.size(); ++index) {
        archive[index] = static_cast<std::byte>(
            static_cast<unsigned char>(unsafe[index]));
    }
    std::fill(
        archive.begin() + 148, archive.begin() + 156,
        std::byte{' '});
    std::uint64_t checksum{};
    for (std::size_t index = 0; index < 512; ++index) {
        checksum += std::to_integer<unsigned char>(archive[index]);
    }
    std::array<char, 7> octal{};
    for (int index = 5; index >= 0; --index) {
        octal[static_cast<std::size_t>(index)] =
            static_cast<char>('0' + checksum % 8ULL);
        checksum /= 8ULL;
    }
    for (std::size_t index = 0; index < 6; ++index) {
        archive[148 + index] = static_cast<std::byte>(
            static_cast<unsigned char>(octal[index]));
    }
    archive[154] = std::byte{};
    archive[155] = std::byte{' '};

    bool rejected = false;
    try {
        lumen::ManagedWorldBundle::extractTar(
            archive, root / "escaped");
    } catch (const std::exception&) {
        rejected = true;
    }
    require(
        rejected && !std::filesystem::exists(root / "escaped")
            && !std::filesystem::exists(
                root.parent_path() / "manifest.json"),
        "managed world extraction must reject traversal before writing");
    std::filesystem::remove_all(root);
}

void testUnfinishedSaveCannotBePackaged() {
    const std::filesystem::path root =
        std::filesystem::temp_directory_path() / "lumen-managed-unfinished-save";
    std::filesystem::remove_all(root);
    writeText(root / "manifest.json", "{\"schema_version\":3}\n");
    writeText(root / ".save-journal" / "ready", "unfinished save");
    bool rejected = false;
    try {
        static_cast<void>(lumen::ManagedWorldBundle::packTar(root));
    } catch (const std::runtime_error&) {
        rejected = true;
    }
    require(rejected, "packaging must refuse a world with an unfinished save");
    std::filesystem::remove_all(root);
}

} // namespace

int main() {
    try {
        testHashAndBase64();
        testDeterministicRoundTrip();
        testUnsafeTarEntryIsRejected();
        testUnfinishedSaveCannotBePackaged();
        std::cout << "managed world tests passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "managed world tests failed: "
                  << error.what() << '\n';
        return 1;
    }
}
