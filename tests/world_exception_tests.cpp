#include "lumen/world.hpp"
#include "lumen/editor_graphics.hpp"
#include <cstdlib>
#include <chrono>
#include <filesystem>
#include <iostream>
#include <new>
#include <stdexcept>

namespace {
bool failSnapshotAllocation{};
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
    } catch (const std::exception& error) {
        failSnapshotAllocation = false;
        largeAllocationsBeforeFailure = -1;
        std::cerr << error.what() << '\n';
        return 1;
    }
}
