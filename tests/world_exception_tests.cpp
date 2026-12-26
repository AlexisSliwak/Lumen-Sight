#include "lumen/world.hpp"
#include "lumen/editor_graphics.hpp"
#include "../src/detail/read_file.hpp"
#include <sstream>
#include <cstdlib>
#include <chrono>
#include <filesystem>
#include <iostream>
#include <new>
#include <stdexcept>

namespace {
bool failSnapshotAllocation{};
bool failRecordAllocation{};
int largeAllocationsBeforeFailure = -1;
bool injectedLargeAllocation{};
}
// Keep the replacement allocator boundary visible to GCC's allocation-pair
// analysis: malloc/free implement this test's matching new/delete pair.
#if defined(__GNUC__)
__attribute__((noinline))
#endif
void* operator new(std::size_t size) {
    // MSVC Debug may allocate iterator bookkeeping in noexcept moves before
    // reset reaches make_shared. Inject only at the world snapshot allocation.
    if (failSnapshotAllocation && size >= sizeof(lumen::SpatialWorld)) {
        failSnapshotAllocation = false;
        throw std::bad_alloc();
    }
    if (failRecordAllocation && size >= 32 * 1024) {
        failRecordAllocation = false;
        throw std::bad_alloc();
    }
    if (size >= 1024 && largeAllocationsBeforeFailure >= 0) {
        if (largeAllocationsBeforeFailure-- == 0) {
            injectedLargeAllocation = true;
            throw std::bad_alloc();
        }
    }
    if (void* memory = std::malloc(size == 0 ? 1 : size)) return memory;
    throw std::bad_alloc();
}
#if defined(__GNUC__)
__attribute__((noinline))
#endif
void operator delete(void* memory) noexcept { std::free(memory); }
#if defined(__GNUC__)
__attribute__((noinline))
#endif
void operator delete(void* memory, std::size_t) noexcept { std::free(memory); }

int main() {
    try {
        lumen::SpatialWorld world;
        world.id = "original";
        lumen::InMemoryWorldStore store(std::move(world));
        lumen::WorldTransaction transaction;
        transaction.id = "edit";
        transaction.edits.push_back(lumen::SetLabelEdit{"note", "retained"});
        const auto edited = store.apply(transaction);
        const auto original = store.undo();
        lumen::SpatialWorld replacement;
        replacement.id = "replacement";
        bool rejected = false;
        failSnapshotAllocation = true;
        try { store.reset(std::move(replacement)); }
        catch (const std::bad_alloc&) { rejected = true; }
        failSnapshotAllocation = false;
        if (!rejected || store.snapshot().world != original.world
            || !store.canRedo() || store.canUndo()
            || store.redo().world != edited.world) {
            throw std::runtime_error("Failed reset changed current world or history");
        }
        lumen::SpatialWorld next;
        next.id = "replacement";
        store.reset(std::move(next));
        if (store.snapshot().world->id != "replacement" || store.canUndo()
            || store.canRedo() || edited.world->labels.at("note") != "retained") {
            throw std::runtime_error("Successful reset or retained snapshot changed");
        }
        std::cout << "Reset preserves world and undo history after allocation failure\n";

        // Branch from a populated snapshot and fail while copying or splitting
        // voxel pages. A partial edit must never replace the current or redo world.
        lumen::SpatialWorld geometry;
        for (std::uint16_t i = 0; i < 1024; ++i) {
            geometry.voxels.emplace(lumen::VoxelKey{{}, static_cast<std::uint16_t>(2 * i)},
                                    lumen::VoxelCell{});
        }
        const lumen::VoxelKey between{{}, 1};
        const lumen::VoxelKey other{{}, 2046};
        const lumen::WorldTransaction paint{"branch", "test", 0, {
            lumen::SetVoxelEdit{between, lumen::VoxelCell{}},
            lumen::SetVoxelEdit{other, std::nullopt}}};
        int voxelFailures = 0;
        int voxelSuccesses = 0;
        for (int position = 0; position < 8; ++position) {
            lumen::InMemoryWorldStore history(geometry);
            const auto future = history.apply(transaction);
            const auto base = history.undo();
            bool failed = false;
            largeAllocationsBeforeFailure = position;
            try { history.apply(paint); }
            catch (const std::bad_alloc&) { failed = true; }
            largeAllocationsBeforeFailure = -1;
            if (base.world->voxels.contains(between) || !base.world->voxels.contains(other)
                || future.world->voxels.contains(between) || !future.world->voxels.contains(other)) {
                throw std::runtime_error("Voxel allocation failure mutated a retained snapshot");
            }
            const auto current = history.snapshot();
            if (failed) {
                ++voxelFailures;
                if (current.world != base.world || history.canUndo() || !history.canRedo()
                    || history.redo().world != future.world || history.undo().world != base.world) {
                    throw std::runtime_error("Failed voxel change altered the history branch");
                }
            } else {
                ++voxelSuccesses;
                if (!current.world->voxels.contains(between) || current.world->voxels.contains(other)
                    || history.canRedo() || !history.canUndo() || history.undo().world != base.world
                    || history.redo().world != current.world) {
                    throw std::runtime_error("Successful voxel branch was not published atomically");
                }
            }
        }
        if (voxelFailures < 2 || voxelSuccesses == 0) {
            throw std::runtime_error("Missing coverage of voxel allocation failure or recovery");
        }
        std::cout << "Voxel allocation failures preserve both history branches\n";

        const auto directory = std::filesystem::temp_directory_path()
            / ("lumen-world-exceptions-" + std::to_string(
                std::chrono::steady_clock::now().time_since_epoch().count()));
        struct Cleanup {
            std::filesystem::path path;
            ~Cleanup() {
                std::error_code ignored;
                std::filesystem::remove_all(path, ignored);
            }
        } cleanup{directory};
        for (std::uintmax_t size = 0; size <= 4; ++size) {
            std::istringstream input("abc");
            const auto bytes = lumen::detail::readFileBytes(input, size);
            if (bytes.has_value() != (size == 3) || (bytes && *bytes != "abc")) {
                throw std::runtime_error("File length changes must reject incomplete reads");
            }
        }
        std::istringstream empty;
        if (lumen::detail::readFileBytes(empty, 0) != std::string{}) {
            throw std::runtime_error("An empty world record must remain valid");
        }
        // A stream insertion can translate a buffer allocation failure into
        // failbit. A partial backup must never be published as the old file.
        const auto damaged = directory / "combined-failure";
        lumen::SpatialWorld large;
        large.labels.emplace("important", std::string(131072, 'z'));
        lumen::InMemoryWorldStore journal(large);
        lumen::WorldProjectStore::save(damaged, journal.snapshot());
        const auto updated = journal.apply({"replace", "test", 0,
            {lumen::SetLabelEdit{"important", "new"}}});
        std::filesystem::create_directory(damaged / "manifest.json.tmp");
        failRecordAllocation = true;
        bool saveFailed = false;
        try { lumen::WorldProjectStore::save(damaged, updated); }
        catch (const std::exception&) { saveFailed = true; }
        const bool injectionFired = !failRecordAllocation;
        failRecordAllocation = false;
        if (!saveFailed || !injectionFired || std::filesystem::exists(damaged / ".save-journal")
            || lumen::WorldProjectStore::load(damaged).labels != large.labels) {
            throw std::runtime_error("Backup read failure lost the previous project");
        }
        std::filesystem::remove(damaged / "manifest.json.tmp");
        lumen::WorldProjectStore::save(damaged, updated);
        if (lumen::WorldProjectStore::load(damaged).labels != updated.world->labels) {
            throw std::runtime_error("Retry after backup failure did not publish the new world");
        }
        std::cout << "Incomplete backup reads refuse publication before rollback\n";

        lumen::SpatialWorld persisted;
        persisted.id = std::string(1500, 'w');
        persisted.labels.emplace("label", std::string(1200, 'x'));
        lumen::InMemoryWorldStore saved(persisted);
        int injected = 0;
        // Sweep large allocations rather than implementation-specific global
        // ordinals; this reaches string/stream buffers without path bookkeeping.
        for (int position = 0; position < 8; ++position) {
            lumen::WorldProjectStore::save(directory, saved.snapshot());
            injectedLargeAllocation = false;
            largeAllocationsBeforeFailure = position;
            try { lumen::WorldProjectStore::save(directory, saved.snapshot()); }
            catch (const std::exception&) {}
            largeAllocationsBeforeFailure = -1;
            if (injectedLargeAllocation) ++injected;
            const auto loaded = lumen::WorldProjectStore::load(directory);
            if (loaded.id != persisted.id || loaded.labels != persisted.labels) {
                throw std::runtime_error("Save allocation failure changed persisted world");
            }
        }
        if (injected == 0) throw std::runtime_error("Save allocation probe did not inject");
        std::cout << "Save preserves readable records after serialization allocation failures\n";
        lumen::GraphicsPreferences preferences;
        preferences.gpuUuid = std::string(1500, 'a');
        const auto completePreferences = lumen::serializeGraphicsPreferences(preferences);
        largeAllocationsBeforeFailure = 0;
        bool preferenceRejected = false;
        try {
            const auto serialized = lumen::serializeGraphicsPreferences(preferences);
            largeAllocationsBeforeFailure = -1;
            if (serialized != completePreferences) {
                throw std::runtime_error("Preferences serialization returned truncated success");
            }
        } catch (const std::bad_alloc&) { preferenceRejected = true; }
        catch (const std::ios_base::failure&) { preferenceRejected = true; }
        largeAllocationsBeforeFailure = -1;
        if (!preferenceRejected) throw std::runtime_error("Preferences allocation did not reject");
        std::cout << "Preferences reject serialization allocation failure\n";

        preferences.gpuUuid = std::string(131072, 'a');
        preferences.renderScalePercent = 175;
        preferences.showFps = true;
        const auto settings = lumen::graphicsPreferencesPath(directory);
        lumen::saveGraphicsPreferences(settings, preferences);
        failRecordAllocation = true;
        bool rejectedRead = false;
        try { static_cast<void>(lumen::loadGraphicsPreferences(settings)); }
        catch (const std::bad_alloc&) { rejectedRead = true; }
        const bool readInjection = !failRecordAllocation;
        failRecordAllocation = false;
        if (!readInjection || !rejectedRead
            || lumen::loadGraphicsPreferences(settings).preferences != preferences) {
            throw std::runtime_error("Partial settings read was treated as a successful load");
        }
        const auto fullText = lumen::serializeGraphicsPreferences(preferences);
        int failedParses = 0;
        for (int position = 0; position < 10; ++position) {
            largeAllocationsBeforeFailure = position;
            injectedLargeAllocation = false;
            try {
                const auto parsed = lumen::parseGraphicsPreferences(fullText);
                largeAllocationsBeforeFailure = -1;
                if (parsed.preferences != preferences || parsed.migrated || !parsed.warnings.empty()) {
                    throw std::runtime_error("Allocation failure accepted a truncated preference line");
                }
            } catch (const std::bad_alloc&) {
                if (injectedLargeAllocation) ++failedParses;
            }
            largeAllocationsBeforeFailure = -1;
        }
        if (!failedParses) throw std::runtime_error("No preference parser allocation was tested");
        std::cout << "Preferences reject partial reads and preserve the saved settings\n";
    } catch (const std::exception& error) {
        failSnapshotAllocation = false;
        failRecordAllocation = false;
        largeAllocationsBeforeFailure = -1;
        std::cerr << error.what() << '\n';
        return 1;
    }
}
