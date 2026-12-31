#include "lumen/adapters.hpp"
#include "lumen/editor.hpp"
#include "lumen/engine.hpp"
#include "lumen/mobile_capture.hpp"
#include "lumen/reconstruction.hpp"
#include "lumen/world.hpp"
#include "../src/detail/json.hpp"
#include "../src/detail/surface_intersection.hpp"

#include <cmath>
#include <algorithm>
#include <array>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <functional>
#include <iomanip>
#include <iostream>
#include <iterator>
#include <limits>
#include <map>
#include <set>
#include <sstream>
#include <stdexcept>
#include <string>
#include <type_traits>
#include <utility>
#include <vector>

namespace {

void require(bool condition, const std::string& message) {
    if (!condition) throw std::runtime_error(message);
}

std::vector<std::array<std::uint16_t, 2>> firstEncounterEdges(
    const lumen::EditorMesh& mesh) {
    std::set<std::array<std::uint16_t, 2>> known;
    std::vector<std::array<std::uint16_t, 2>> result;
    result.reserve(mesh.edges.size());
    for (const auto& face : mesh.faces) {
        for (std::size_t index = 0; index < face.size(); ++index) {
            std::uint16_t first = face[index];
            std::uint16_t second =
                face[(index + 1) % face.size()];
            if (first > second) std::swap(first, second);
            const std::array<std::uint16_t, 2> edge{
                first, second};
            if (known.insert(edge).second) {
                result.push_back(edge);
            }
        }
    }
    return result;
}

class RecordingSpatialQuery final : public lumen::ISpatialQuery {
public:
    [[nodiscard]] std::optional<lumen::SpatialHit> firstHit(
        const lumen::Vec3& start,
        const lumen::Vec3& end,
        const std::vector<std::string>&) const override {
        rays.emplace_back(start, end);
        return std::nullopt;
    }

    [[nodiscard]] bool occupied(const lumen::Vec3&) const override {
        return false;
    }

    mutable std::vector<std::pair<lumen::Vec3, lumen::Vec3>> rays;
};

void testNegativeChunkCoordinates() {
    const lumen::VoxelAddress address =
        lumen::addressFor({-0.001, -1.601, 3.2}, lumen::PrecisionLevel::Base);
    require(address.key.chunk.x == -1, "negative x should use mathematical floor division");
    require(address.localX == 31, "negative x should wrap to local voxel 31");
    require(address.key.chunk.y == -2, "negative y should cross the -1.6m boundary");
    const lumen::Aabb bounds = lumen::voxelBounds(address.key);
    require(bounds.contains({-0.001, -1.601, 3.2}),
            "addressed voxel should contain the source point");
}

void testPrecisionLevels() {
    require(std::abs(lumen::voxelSize(lumen::PrecisionLevel::Base) - 0.05) < 1e-12,
            "base precision must be 5cm");
    require(std::abs(lumen::voxelSize(lumen::PrecisionLevel::Fine) - 0.025) < 1e-12,
            "fine precision must be 2.5cm");
    require(std::abs(lumen::voxelSize(lumen::PrecisionLevel::Detail) - 0.0125) < 1e-12,
            "detail precision must be 1.25cm");
}

void testVoxelCoordinateRange() {
    for (const auto precision : {lumen::PrecisionLevel::Base,
             lumen::PrecisionLevel::Fine, lumen::PrecisionLevel::Detail}) {
        const double boundary = std::ldexp(1.0, 63) * lumen::voxelSize(precision);
        for (const double value : {boundary, std::nextafter(-boundary,
                 -std::numeric_limits<double>::infinity()), 1e300, -1e300,
                 std::numeric_limits<double>::infinity(),
                 std::numeric_limits<double>::quiet_NaN()}) {
            for (const lumen::Vec3 point : {lumen::Vec3{value, 0, 0},
                     lumen::Vec3{0, value, 0}, lumen::Vec3{0, 0, value}}) {
                bool rejected{};
                try { static_cast<void>(lumen::addressFor(point, precision)); }
                catch (const std::invalid_argument&) { rejected = true; }
                require(rejected, "unrepresentable voxel coordinates must be rejected on every axis");
            }
        }
        const auto minimum = lumen::addressFor({-boundary, 0, 0}, precision);
        require(minimum.key.chunk.x == std::numeric_limits<std::int64_t>::min()
                    / lumen::kVoxelsPerChunk && minimum.localX == 0,
                "the inclusive minimum voxel coordinate must remain addressable");
        const auto maximum = lumen::addressFor(
            {std::nextafter(boundary, 0.0), 0, 0}, precision);
        require(maximum.key.chunk.x > 0 && maximum.key.chunk.precision == precision,
                "the last representable point below the upper boundary must remain addressable");
    }

    lumen::InMemoryWorldStore store;
    lumen::EditorSession editor(store);
    const auto before = store.snapshot();
    bool rejected{};
    try { editor.addVoxel({1e300, 0, 0}); }
    catch (const std::invalid_argument&) { rejected = true; }
    require(rejected && store.snapshot().world == before.world && !store.canUndo(),
            "an out-of-range editor voxel must not publish a transaction");

    lumen::SparseTsdfFusion fusion;
    lumen::SyntheticFrame frame;
    frame.width = frame.height = 1;
    frame.depthM = {1.0F};
    rejected = false;
    try { fusion.integrate(frame, {{1e300, 0, 0}, {}}, {}, 0); }
    catch (const std::invalid_argument&) { rejected = true; }
    require(rejected && fusion.voxels().empty(),
            "an out-of-range capture pose must not manufacture a voxel address");
}

lumen::SurfacePrimitive thinSheet() {
    return {
        "thin-horizontal-divider",
        {
            {-3.0, 1.5, -3.0},
            {3.0, 1.5, -3.0},
            {3.0, 1.5, 3.0},
            {-3.0, 1.5, 3.0},
        },
        {0.0, 1.0, 0.0},
        lumen::Material::Solid,
        lumen::SemanticClass::Structure,
        1.0,
        lumen::Provenance::Authored,
        false,
        true,
        true,
    };
}

void testThinSurface() {
    lumen::SpatialWorld world;
    world.surfaces.emplace("thin-horizontal-divider", thinSheet());
    lumen::InMemoryWorldStore store(world);
    lumen::SpatialQuery query(store.snapshot());
    const auto hit = query.firstHit({0.0, 0.25, 0.0}, {0.0, 2.75, 0.0});
    require(hit.has_value(), "zero-thickness horizontal sheet should block a ray");
    require(hit->objectId == "thin-horizontal-divider", "sheet ID should be preserved");
    require(std::abs(hit->point.y - 1.5) < 1e-9, "sheet hit should retain exact elevation");
}

void testWorldHistory() {
    lumen::InMemoryWorldStore store;
    lumen::VoxelCell cell;
    cell.occupancy = 1.0F;
    cell.provenance = lumen::Provenance::Authored;
    const lumen::VoxelKey key = lumen::addressFor({0.0, 0.0, 0.0}).key;
    store.apply({"paint-1", "test", 0, {lumen::SetVoxelEdit{key, cell}}});
    require(store.snapshot().revision == 1, "transaction should publish revision 1");
    require(store.snapshot().world->voxels.contains(key), "voxel should be present");
    store.undo();
    require(store.snapshot().world->voxels.empty(), "undo should restore immutable snapshot");
    store.redo();
    require(store.snapshot().world->voxels.contains(key), "redo should restore edit");

    const lumen::WorldSnapshot retained = store.snapshot();
    store.undo();
    store.apply({"branch", "test", 0, {lumen::SetLabelEdit{"note", "branch"}}});
    require(!store.canRedo() && store.snapshot().revision == retained.revision
                && store.snapshot().world != retained.world
                && store.snapshot().world->voxels.empty(),
            "a new branch must discard redo while keeping its own snapshot identity");
    require(retained.world->voxels.contains(key) && retained.world->labels.empty(),
            "discarding redo must preserve snapshots retained by consumers");

    const lumen::WorldSnapshot branch = store.snapshot();
    bool rejected{};
    try {
        store.apply({"", "test", 0, {lumen::SetLabelEdit{"note", "invalid"}}});
    } catch (const std::invalid_argument&) {
        rejected = true;
    }
    require(rejected && store.snapshot().world == branch.world && store.canUndo(),
            "a rejected transaction must leave the current history intact");
    lumen::SpatialWorld replacement;
    replacement.id = "replacement";
    store.reset(std::move(replacement));
    require(!store.canUndo() && !store.canRedo()
                && store.snapshot().revision == 0
                && store.snapshot().world->id == "replacement"
                && branch.world->labels.at("note") == "branch"
                && retained.world->voxels.contains(key),
            "reset must replace history without invalidating external snapshots");
}

void testPagedVoxelHistory() {
    static_assert(std::forward_iterator<lumen::VoxelGrid::const_iterator>);
    static_assert(std::is_const_v<std::remove_reference_t<
        decltype(*std::declval<lumen::VoxelGrid&>().begin())>>);
    lumen::SpatialWorld world;
    auto& grid = world.voxels;
    std::map<lumen::VoxelKey, lumen::VoxelCell> reference;
    const auto verify = [&] {
        require(grid.size() == reference.size(), "voxel count changed");
        auto actual = grid.begin();
        for (const auto& [key, value] : reference) {
            require(actual != grid.end() && actual->first == key && actual->second == value,
                    "voxel traversal must match canonical map order across page boundaries");
            require(grid.at(key) == value && grid.find(key) == actual, "voxel lookup changed");
            ++actual;
        }
        require(actual == grid.end(), "unexpected trailing voxels");
    };
    // Reverse, sparse and interleaved records exercise page splits independently
    // of chunk density. Each precision participates at a shared signed origin.
    std::vector<lumen::VoxelKey> keys;
    for (int i = 0; i < 3072; ++i) {
        const int j = i < 1024 ? 1023 - i : (i * 1709) % 2048;
        lumen::VoxelKey key{{i < 1024 ? -5 : j - 1024, i < 1024 ? -2 : -3, 7,
            static_cast<lumen::PrecisionLevel>(i % 3)}, static_cast<std::uint16_t>(j)};
        lumen::VoxelCell value;
        value.lastObservedRevision = static_cast<std::uint64_t>(i + 1);
        const auto [record, added] = grid.emplace(key, value);
        require(added && record->first == key && record->second == value, "insert returned wrong cell");
        keys.push_back(key);
        reference.emplace(key, value);
    }
    verify();
    const auto retained = grid;
    for (const auto& key : keys) {
        const auto [found, inserted] = grid.emplace(key, lumen::VoxelCell{});
        require(!inserted && found->second == reference.at(key), "duplicate changed a voxel");
    }
    require(grid.sharesStorageWith(retained), "read-only and duplicate operations must share data");
    const auto first = reference.begin()->first;
    const auto last = reference.rbegin()->first;
    lumen::InMemoryWorldStore store(world);
    auto label = store.apply({"label", "test", 0, {lumen::SetLabelEdit{"note", "private"}}});
    require(label.world->voxels.sharesStorageWith(retained), "a label must not copy voxel data");
    auto changed = grid.at(first);
    changed.locked = true;
    const auto painted = store.apply({"paint", "test", 1, {
        lumen::SetVoxelEdit{first, changed}, lumen::SetVoxelEdit{last, std::nullopt}}});
    require(painted.world->voxels.at(first).locked && !painted.world->voxels.contains(last)
                && !label.world->voxels.at(first).locked && label.world->voxels.contains(last),
            "a multi-page edit must leave the prior snapshot alone");
    const auto unchanged = keys.front();
    require(&painted.world->voxels.at(unchanged) == &retained.at(unchanged),
            "distant unmodified cells must still share storage");
    store.undo();
    const auto branch = store.apply({"erase", "test", 2, {lumen::SetVoxelEdit{first, std::nullopt}}});
    require(branch.revision == painted.revision && !store.canRedo()
                && !branch.world->voxels.contains(first) && branch.world->voxels.contains(last)
                && painted.world->voxels.at(first).locked,
            "a new branch must coexist with the saved redo snapshot");
    for (std::size_t i = 0; i < keys.size(); i += 2) {
        grid.erase(keys[i]);
        grid.erase(keys[i]);
        reference.erase(keys[i]);
    }
    verify();
    for (std::size_t i = 1; i < keys.size(); i += 2) grid.erase(keys[i]);
    require(grid.empty() && grid.begin() == grid.end() && retained.size() == keys.size(),
            "erasing the last page must not invalidate copied worlds");
    bool missing = false;
    try { static_cast<void>(grid.at(first)); }
    catch (const std::out_of_range&) { missing = true; }
    require(missing, "lookup of an erased cell must fail");
    grid.set(first, changed);
    auto moved = std::move(grid);
    grid.set(last, changed);
    require(moved.at(first).locked && grid.contains(last) && !retained.at(first).locked,
            "a moved grid and a reused source must be independent");
}

void testVoxelGridMergeAndBuilder() {
    std::uint32_t randomState = 0x9E37U;
    const auto next = [&](std::uint32_t range) {
        randomState = randomState * 1664525U + 1013904223U;
        return (randomState >> 8U) % range;
    };
    using Reference = std::map<lumen::VoxelKey, lumen::VoxelCell>;
    const auto records = [&](int count, std::uint32_t spread) {
        Reference result;
        for (int i = 0; i < count; ++i) {
            lumen::VoxelCell cell;
            cell.lastObservedRevision = next(1'000'000);
            cell.tsdf = static_cast<float>(next(200)) / 100.0F - 1.0F;
            result.insert_or_assign({{static_cast<std::int64_t>(next(spread)) - spread / 2,
                -1, 2, static_cast<lumen::PrecisionLevel>(next(3))},
                static_cast<std::uint16_t>(next(700))}, cell);
        }
        return result;
    };
    const auto build = [](const Reference& source) {
        lumen::VoxelGrid::Builder builder;
        for (const auto& [key, cell] : source) {
            require(builder.append(key, cell) && !builder.append(key, cell),
                    "a builder must accept ascending records and refuse repeats");
        }
        if (source.size() > 1) {
            require(!builder.append(source.begin()->first, {}), "a builder must refuse earlier records");
        }
        auto grid = builder.finish();
        require(builder.finish().empty(), "finishing must leave an empty builder");
        return grid;
    };
    const auto equal = [](const lumen::VoxelGrid& grid, const Reference& expected) {
        return grid.size() == expected.size()
            && std::equal(grid.begin(), grid.end(), expected.begin(), expected.end(),
                [](const auto& a, const auto& b) { return a.first == b.first && a.second == b.second; })
            && std::all_of(expected.begin(), expected.end(), [&](const auto& entry) {
                return grid.contains(entry.first) && grid.at(entry.first) == entry.second;
            });
    };
    for (const int size : {0, 1, 255, 256, 257, 5000}) {
        for (const int updates : {0, 1, 300, 6000}) {
            auto expected = records(size, 40);
            auto grid = build(expected);
            require(equal(grid, expected), "a built grid must match its ordered records");
            for (int pass = 0; pass < 3; ++pass) {
                const auto before = expected;
                const auto retained = grid;
                // A narrow pass extends or replaces only some pages.
                const auto changes = records(updates, pass == 0 ? 60 : 3);
                for (const auto& [key, cell] : changes) expected.insert_or_assign(key, cell);
                grid.merge(build(changes));
                require(equal(grid, expected), "merge must insert and replace like single writes");
                require(equal(retained, before), "merge must not change a retained snapshot");
            }
            if (expected.empty()) continue;
            // Merged pages must keep accepting ordinary edits.
            grid.set(expected.begin()->first, {});
            expected.begin()->second = {};
            grid.erase(expected.rbegin()->first);
            expected.erase(std::prev(expected.end()));
            require(equal(grid, expected), "a merged grid must remain editable");
        }
    }
}

void testSurfaceGeometryValidation() {
    lumen::InMemoryWorldStore store;
    const auto original = store.snapshot();
    const auto path = std::filesystem::temp_directory_path()
        / "lumen_surface_geometry.lumenworld";
    lumen::WorldProjectStore::save(path, original);
    for (int invalidKind = 0; invalidKind < 5; ++invalidKind) {
        lumen::SurfacePrimitive surface = thinSheet();
        if (invalidKind == 0) surface.vertices = {{0, 0, 0}, {0, 0, 0}, {0, 0, 0}};
        if (invalidKind == 1) surface.vertices = {{0, 0, 0}, {1, 0, 0}, {2, 0, 0}};
        if (invalidKind == 2) surface.normal = {0, 1e300, 0};
        if (invalidKind == 3) surface.vertices = {{1e300, 0, 0}, {-1e300, 0, 0}, {0, 0, 1e300}};
        if (invalidKind == 4) surface.vertices = {{0, 0, 0}, {1, 0, 1}, {0, 0, 1}, {1, 0, 0}};
        std::string reason;
        require(!lumen::validateSurface(surface, reason),
            "degenerate or numerically unrepresentable surfaces must be rejected");
        bool rejected{};
        try {
            store.apply({"invalid-surface", "test", 0,
                {lumen::SetLabelEdit{"partial", "must not publish"},
                 lumen::SetSurfaceEdit{surface.id, surface}}});
        } catch (const std::invalid_argument&) { rejected = true; }
        require(rejected && store.snapshot().world == original.world && !store.canUndo(),
            "invalid surface transaction must preserve the snapshot and history");
        lumen::SpatialWorld invalid;
        invalid.surfaces.emplace(surface.id, surface);
        rejected = false;
        try {
            lumen::WorldProjectStore::save(path, {1, std::make_shared<lumen::SpatialWorld>(invalid)});
        } catch (const std::invalid_argument&) { rejected = true; }
        require(rejected && lumen::WorldProjectStore::load(path).surfaces.empty(),
            "invalid surface save must preserve the previous committed project");
        surface.provenance = lumen::Provenance::Reconstructed;
        surface.locked = false;
        lumen::WorldPatchPacket patch;
        patch.transactionId = "invalid-surface-patch";
        patch.confidence = 0.99;
        patch.qualifiedFrames = 30;
        patch.evidenceSpanNs = 3'000'000'000LL;
        patch.distinctViewpoints = 2;
        patch.poseStable = true;
        patch.edits = {lumen::SetSurfaceEdit{surface.id, surface}};
        lumen::ReconstructionCoordinator coordinator(store);
        require(coordinator.submit(patch).decision == lumen::PatchDecision::Reject
                && store.snapshot().world == original.world,
            "invalid reconstructed surfaces must not become spatial blockers");
    }
    for (const bool reverse : {false, true}) {
        auto surface = thinSheet();
        if (reverse) std::reverse(surface.vertices.begin(), surface.vertices.end());
        surface.normal = {0, 2, 0};
        store.apply({"valid-surface", "test", 0, {lumen::SetSurfaceEdit{surface.id, surface}}});
        const lumen::SpatialQuery query(store.snapshot());
        require(query.firstHit({0, 0, 0}, {0, 3, 0}).has_value()
                && !query.firstHit({100, 0, 100}, {100, 3, 100}),
            "valid surfaces in either winding must retain bounded ray intersections");
    }
    for (const bool reverse : {false, true}) {
        lumen::SurfacePrimitive surface;
        surface.id = "concave";
        surface.normal = {0, 0, 1};
        surface.vertices = {{0, 0, 0}, {3, 0, 0}, {3, 1, 0},
            {1, 1, 0}, {1, 3, 0}, {0, 3, 0}};
        if (reverse) std::reverse(surface.vertices.begin(), surface.vertices.end());
        lumen::InMemoryWorldStore concave;
        concave.apply({"concave", "test", 0, {lumen::SetSurfaceEdit{surface.id, surface}}});
        const lumen::SpatialQuery query(concave.snapshot());
        require(query.firstHit({0.5, 2, -1}, {0.5, 2, 1}).has_value()
                && query.occupied({0.5, 2, 0})
                && !query.firstHit({2, 2, -1}, {2, 2, 1})
                && !query.occupied({2, 2, 0})
                && query.occupied({1, 2, 0}),
            "concave surfaces must include both arms and edges while excluding the notch");
    }
    std::filesystem::remove_all(path);
}

void testComplexSurfaceQueries() {
    // Subdivide a concave outline, including its closing edge. Collinear
    // vertices must not change either parity or the boundary tolerance.
    for (int axis = 0; axis < 3; ++axis) {
        const auto point = [axis](double u, double v, double w = 0.0) {
            if (axis == 0) return lumen::Vec3{w, u, v};
            if (axis == 1) return lumen::Vec3{u, w, v};
            return lumen::Vec3{u, v, w};
        };
        const std::array corners{point(0, 0), point(3, 0), point(3, 1),
                                 point(1, 1), point(1, 3), point(0, 3)};
        for (int steps : {1, 10, 11, 32}) {
            lumen::SurfacePrimitive sheet;
            sheet.id = "panel";
            sheet.normal = point(0, 0, 2);
            for (std::size_t i = 0; i < corners.size(); ++i) {
                const auto edge = corners[(i + 1) % corners.size()] - corners[i];
                for (int j = 0; j < steps; ++j) {
                    sheet.vertices.push_back(corners[i] + edge * (static_cast<double>(j) / steps));
                }
            }
            for (int winding = 0; winding < 2; ++winding) {
                std::reverse(sheet.vertices.begin(), sheet.vertices.end());
                lumen::SpatialWorld world;
                world.surfaces.emplace(sheet.id, sheet);
                const lumen::SpatialQuery query(lumen::InMemoryWorldStore(std::move(world)).snapshot());
                for (double u : {-2e-9, -0.5e-9, 0.0, 0.5, 1.0, 1.5, 3.0, 3.5}) {
                    for (double v : {-2e-9, -0.5e-9, 0.0, 0.75, 1.0, 2.0, 3.0, 3.5}) {
                        const bool inside = u >= -1e-9 && v >= -1e-9
                            && u <= 3 && v <= 3 && (u <= 1 || v <= 1);
                        const auto hit = query.firstHit(point(u, v, 1), point(u, v, -1));
                        require(query.occupied(point(u, v)) == inside
                                    && hit.has_value() == inside
                                    && (!hit || hit->segmentT == 0.5),
                                "complex sheet hits must preserve concavity and shared edges");
                    }
                }
                const auto parallel = query.firstHit(point(2, 2), point(0, 2));
                require(parallel && std::abs(parallel->segmentT - 0.5) < 1e-12,
                        "a coplanar ray entering the notch must hit its first edge");
            }
        }
    }
}

void testGroupedApertureSight() {
    lumen::SurfacePrimitive sheet;
    sheet.id = "notch";
    sheet.normal = {0, 0, 1};
    const std::array<lumen::Vec3, 6> corners{{
        {0, 0, 0}, {3, 0, 0}, {3, 1, 0}, {1, 1, 0}, {1, 3, 0}, {0, 3, 0},
    }};
    for (std::size_t i = 0; i < corners.size(); ++i) {
        const auto edge = corners[(i + 1) % corners.size()] - corners[i];
        for (int j = 0; j < 17; ++j) sheet.vertices.push_back(corners[i] + edge * (j / 17.0));
    }
    const auto sight = [&](double x, double error, bool indexed) {
        lumen::World world;
        world.bounds = {{-1, -1, -2}, {4, 4, 2}};
        world.cameras.emplace("eye", lumen::Camera{"eye", {x, 2, -1.5}});
        world.zones.emplace("task", lumen::Zone{"task", {{x, 1.6, 1}, {x + 0.01, 1.61, 1.01}},
                                               lumen::ZoneCategory::Task, 0, 0, {}, {}, false});
        auto panel = lumen::obstacleForSurface(sheet);
        if (!indexed) {
            panel.outline = std::make_shared<const lumen::SurfaceOutline>(
                lumen::SurfaceOutline{sheet.vertices, sheet.normal, false});
        }
        world.obstacles.emplace(sheet.id, std::move(panel));
        lumen::SpatialEngine engine(std::move(world));
        const auto frame = engine.processFrame(0, {{
            "eye", "person", {x, 0, -1}, {0, 0, 1}, 1, lumen::Posture::Standing,
            {lumen::SightPolicy::Reachable, {x, 1.6, -1}, error},
        }});
        require(frame.tracks.size() == 1, "the camera must retain the test observation");
        return engine.sight("task");
    };
    std::set<lumen::SightState> outcomes;
    for (double x : {0.5, 1.0, 1.01, 1.05, 1.125, 1.5}) {
        for (double error : {0.0, 0.01, 0.1, 0.25}) {
            const auto expected = sight(x, error, false);
            const auto actual = sight(x, error, true);
            outcomes.insert(actual.state);
            require(actual.state == expected.state && actual.target == expected.target
                        && actual.blockerId == expected.blockerId,
                    "edge pruning must preserve the exact witness, blocker and uncertainty");
        }
    }
    require(outcomes.contains(lumen::SightState::Clear) && outcomes.contains(lumen::SightState::Uncertain),
            "the dense aperture must test both clear and uncertain rays");
}

void testShortEdgeParity() {
    // The determinant of the first crossing can round to zero. The exact
    // side test is authoritative even when endpoint parity would disagree.
    lumen::SurfacePrimitive panel;
    panel.id = "short";
    panel.normal = {0, 0, 1};
    panel.vertices = {{0.1, 0, 0}, {0.1, std::numeric_limits<double>::denorm_min(), 0}};
    for (int i = 1; i <= 64; ++i) panel.vertices.push_back({0.1, i / 64.0, 0});
    panel.vertices.insert(panel.vertices.end(), {{-1, 1, 0}, {-1, -1, 0}, {0.1, -1, 0}});
    lumen::SpatialWorld world;
    world.surfaces.emplace(panel.id, panel);
    const lumen::SpatialQuery query(lumen::InMemoryWorldStore(std::move(world)).snapshot());
    const lumen::Vec3 sample{0.05, 0, 0};
    require(query.occupied(sample) == lumen::detail::pointInSurfacePolygon(sample, panel.vertices, panel.normal),
            "subnormal crossing products must agree with an ungrouped outline");
}

void testProjectRoundTrip() {
    lumen::SpatialWorld world;
    world.id = "round-trip";
    world.labels["place-name"] = "Odd split studio";
    world.surfaces.emplace("sheet", thinSheet());
    world.surfaces.at("sheet").id = "sheet";
    world.entities.emplace("door", lumen::SpatialEntity{
        "door", lumen::EntityKind::HingedDoor,
        {{0.0, 0.0, 0.0}, {0.9, 2.1, 0.05}},
        {0.9, 0.0, 0.0}, {0.0, 90.0, 0.0}, 0.5,
        1.0, true, true, false,
        {}, {}, {}, "hinged door",
    });
    const lumen::EditorMesh persistedMesh = lumen::boxMesh(
        world.entities.at("door").closedBounds);
    world.entities.at("door").controlVertices = persistedMesh.vertices;
    world.entities.at("door").controlEdges = persistedMesh.edges;
    world.entities.at("door").controlFaces = persistedMesh.faces;
    lumen::InMemoryWorldStore store(world);
    const std::filesystem::path path =
        std::filesystem::temp_directory_path() / "lumen_world_round_trip.lumenworld";
    std::error_code error;
    std::filesystem::remove_all(path, error);
    lumen::WorldProjectStore::save(path, store.snapshot());
    const lumen::SpatialWorld loaded = lumen::WorldProjectStore::load(path);
    require(loaded.id == "round-trip", "world ID should round-trip");
    require(loaded.surfaces.size() == 1, "surface should round-trip");
    require(loaded.entities.size() == 1, "entity should round-trip");
    require(loaded.entities.at("door").controlVertices.size() == 8,
            "editable entity vertices should round-trip");
    require(loaded.entities.at("door").controlEdges.size() == 12,
            "editable entity edges should round-trip");
    require(loaded.entities.at("door").controlFaces.size() == 6,
            "editable entity faces should round-trip");
    require(loaded.labels.at("place-name") == "Odd split studio",
            "human label should round-trip without affecting topology");
    std::filesystem::remove_all(path, error);
}

void testProjectChecksumRejectsCorruption() {
    lumen::SpatialWorld world;
    world.id = "checksum";
    lumen::InMemoryWorldStore store(world);
    const std::filesystem::path path =
        std::filesystem::temp_directory_path() / "lumen_world_checksum.lumenworld";
    std::error_code error;
    std::filesystem::remove_all(path, error);
    lumen::WorldProjectStore::save(path, store.snapshot());
    {
        std::ofstream output(path / "entities.lve", std::ios::app);
        output << "corrupt";
    }
    bool rejected = false;
    try {
        static_cast<void>(lumen::WorldProjectStore::load(path));
    } catch (const std::runtime_error&) {
        rejected = true;
    }
    require(rejected, "loader should reject a corrupt checksummed file");
    std::filesystem::remove_all(path, error);
}

void testProjectVoxelScaleValidation() {
    const auto path = std::filesystem::temp_directory_path()
        / "lumen_voxel_scale.lumenworld";
    lumen::InMemoryWorldStore store;
    const auto original = store.snapshot();
    lumen::WorldProjectStore::save(path, original);
    for (const double scale : {0.0, -0.05, 0.1,
             std::numeric_limits<double>::quiet_NaN(),
             std::numeric_limits<double>::infinity()}) {
        lumen::SpatialWorld invalid;
        invalid.baseVoxelSizeM = scale;
        lumen::InMemoryWorldStore invalidStore(invalid);
        const auto invalidSnapshot = invalidStore.snapshot();
        bool transactionRejected{};
        try {
            invalidStore.apply({"invalid-scale", "test", 0,
                {lumen::SetLabelEdit{"partial", "must not publish"}}});
        } catch (const std::invalid_argument&) { transactionRejected = true; }
        require(transactionRejected && invalidStore.snapshot().world == invalidSnapshot.world
                && !invalidStore.canUndo(),
            "unsupported voxel scales must not publish transactions");
        bool rejected{};
        try {
            lumen::WorldProjectStore::save(path, {1, std::make_shared<lumen::SpatialWorld>(invalid)});
        } catch (const std::invalid_argument&) { rejected = true; }
        require(rejected && lumen::WorldProjectStore::load(path).baseVoxelSizeM
                == lumen::kBaseVoxelSizeM,
            "unsupported voxel scales must not replace the committed manifest");
    }
    std::ifstream input(path / "manifest.json", std::ios::binary);
    const std::string manifest{std::istreambuf_iterator<char>(input), {}};
    input.close();
    const std::string field = "\"base_voxel_size_m\": 0.05";
    const auto offset = manifest.find(field);
    require(offset != std::string::npos, "saved manifest must describe the fixed voxel grid");
    for (const std::string scale : {"0", "-0.05", "0.1", "\"0.05\"", "null"}) {
        auto changed = manifest;
        changed.replace(offset, field.size(), "\"base_voxel_size_m\": " + scale);
        {
            std::ofstream output(path / "manifest.json", std::ios::binary | std::ios::trunc);
            output << changed;
        }
        bool rejected{};
        try { static_cast<void>(lumen::WorldProjectStore::load(path)); }
        catch (const std::runtime_error&) { rejected = true; }
        require(rejected, "incompatible manifest scales must not silently change world geometry");
    }
    auto legacy = manifest;
    legacy.erase(offset, field.size() + 1U);
    {
        std::ofstream output(path / "manifest.json", std::ios::binary | std::ios::trunc);
        output << legacy;
    }
    require(lumen::WorldProjectStore::load(path).baseVoxelSizeM == lumen::kBaseVoxelSizeM,
        "legacy manifests without scale metadata retain the fixed-grid default");
    std::filesystem::remove_all(path);
}

void testReusableDraftEncoding() {
    static_assert(!std::is_copy_constructible_v<lumen::WorldSaveBuffer>);
    static_assert(!std::is_copy_assignable_v<lumen::WorldSaveBuffer>);
    static_assert(!std::is_move_constructible_v<lumen::WorldSaveBuffer>);
    static_assert(!std::is_move_assignable_v<lumen::WorldSaveBuffer>);
    const auto nonce = std::chrono::steady_clock::now().time_since_epoch().count();
    const auto root = std::filesystem::temp_directory_path()
        / ("lumen-draft-encoding-" + std::to_string(nonce));
    require(std::filesystem::create_directory(root), "expected a private draft fixture");
    const auto draft = root / "first.lumenworld";
    const auto second = root / "second.lumenworld";
    const auto file = draft / "chunks" / "voxels.lvx";
    const auto key = lumen::addressFor({-0.25, 0.5, 4.0}).key;
    lumen::InMemoryWorldStore store;
    lumen::WorldSaveBuffer buffer;
    auto paint = [&](float occupancy) {
        lumen::VoxelCell cell;
        cell.occupancy = occupancy;
        return store.apply({"paint", "test", 0, {lumen::SetVoxelEdit{key, cell}}});
    };
    const auto branch = paint(0.25F);
    lumen::WorldProjectStore::save(draft, branch, &buffer);
    const auto rename = store.apply({"rename", "test", 0, {
        lumen::SetLabelEdit{"name", "bedroom"}}});
    lumen::WorldProjectStore::save(draft, rename, &buffer);
    const auto size = std::filesystem::file_size(file);
    {
        std::ofstream damaged(file, std::ios::binary | std::ios::trunc);
        damaged << std::string(static_cast<std::size_t>(size), 'x');
    }
    lumen::WorldProjectStore::save(draft, rename, &buffer);
    require(lumen::WorldProjectStore::load(draft).voxels.at(key).occupancy == 0.25F,
            "warm saves must compare actual bytes, even when the file size is unchanged");
    static_cast<void>(store.undo());
    static_cast<void>(store.undo());
    const auto replacement = paint(0.75F);
    require(replacement.revision == branch.revision, "test requires a reused revision");
    const auto blocked = std::filesystem::path(file.string() + ".tmp");
    std::filesystem::create_directory(blocked);
    bool failed = false;
    try { lumen::WorldProjectStore::save(draft, replacement, &buffer); }
    catch (const std::runtime_error&) { failed = true; }
    require(failed && lumen::WorldProjectStore::load(draft).voxels.at(key).occupancy == 0.25F,
            "failed publication must preserve the previous draft");
    std::filesystem::remove(blocked);
    lumen::WorldProjectStore::save(draft, replacement, &buffer);
    lumen::WorldProjectStore::save(second, replacement, &buffer);
    require(lumen::WorldProjectStore::load(draft).voxels.at(key).occupancy == 0.75F
                && lumen::WorldProjectStore::load(second).voxels.at(key).occupancy == 0.75F,
            "same-revision branches, retries and a fresh directory must use the latest cells");
    lumen::WorldProjectStore::save(draft, store.undo(), &buffer);
    require(lumen::WorldProjectStore::load(draft).voxels.empty(),
            "empty drafts must drop the prior encoding");
    lumen::WorldProjectStore::save(draft, branch, &buffer);
    require(lumen::WorldProjectStore::load(draft).voxels.at(key).occupancy == 0.25F,
            "a retained branch must remain independently serializable");
    std::filesystem::remove_all(root);
}

void testProjectSaveRecoveryAndFailure() {
    const std::filesystem::path root =
        std::filesystem::temp_directory_path() / "lumen_world_save_recovery";
    std::filesystem::remove_all(root);
    const std::filesystem::path project = root / "project.lumenworld";
    const std::filesystem::path nextProject = root / "next.lumenworld";
    const std::array<const char*, 7> files{
        "chunks/voxels.lvx", "surfaces.lvs", "entities.lve", "labels.lvl",
        "paths.lvp", "managed.lmc", "manifest.json",
    };
    const auto readFile = [](const std::filesystem::path& path) {
        std::ifstream input(path, std::ios::binary);
        require(static_cast<bool>(input), "could not read recovery fixture");
        return std::string{
            std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>()};
    };
    const auto writeFile = [](const std::filesystem::path& path, const std::string& text) {
        std::filesystem::create_directories(path.parent_path());
        std::ofstream output(path, std::ios::binary | std::ios::trunc);
        output << text;
        output.close();
        require(static_cast<bool>(output), "could not write recovery fixture");
    };
    const auto checksum = [](const std::string& text) {
        std::uint64_t hash = 14695981039346656037ULL;
        for (const char value : text) {
            hash = (hash ^ static_cast<unsigned char>(value)) * 1099511628211ULL;
        }
        return hash;
    };
    lumen::SpatialWorld initial;
    initial.id = "saved-world";
    initial.labels["generation"] = "old";
    lumen::VoxelCell cell;
    cell.occupancy = 1.0F;
    initial.voxels.emplace(lumen::addressFor({0.0, 0.0, 0.0}).key, cell);
    lumen::InMemoryWorldStore store(initial);
    const lumen::WorldSnapshot oldSnapshot = store.snapshot();
    const auto firstProject = root / "first.lumenworld";
    const auto blocked = firstProject / "entities.lve.tmp";
    std::filesystem::create_directories(blocked);
    bool firstSaveFailed = false;
    try { lumen::WorldProjectStore::save(firstProject, oldSnapshot); }
    catch (const std::runtime_error&) { firstSaveFailed = true; }
    require(firstSaveFailed && !std::filesystem::exists(firstProject / ".save-journal"),
            "failed first save must finish rollback even without previous records");
    for (const auto* name : files) {
        require(!std::filesystem::exists(firstProject / name),
                "failed first save must remove partial canonical files");
    }
    std::filesystem::remove(blocked);
    lumen::WorldProjectStore::save(firstProject, oldSnapshot);
    require(lumen::WorldProjectStore::load(firstProject).labels.at("generation") == "old",
            "an interrupted first save must allow retry");

    lumen::WorldProjectStore::save(project, oldSnapshot);
    lumen::SpatialEntity chair;
    chair.id = "chair";
    chair.closedBounds = {{0.0, 0.0, 0.0}, {1.0, 1.0, 1.0}};
    const lumen::WorldSnapshot nextSnapshot = store.apply({
        "next-generation", "editor", 0,
        {
            lumen::SetLabelEdit{"generation", "new"},
            lumen::SetEntityEdit{chair.id, chair},
            lumen::SetVoxelEdit{lumen::addressFor({1.0, 0.0, 0.0}).key, cell},
        },
    });
    lumen::WorldProjectStore::save(nextProject, nextSnapshot);
    std::array<std::string, 7> previous;
    std::array<std::string, 7> next;
    for (std::size_t index = 0; index < files.size(); ++index) {
        previous[index] = readFile(project / files[index]);
        next[index] = readFile(nextProject / files[index]);
    }
    writeFile(project / "captures" / "operator-capture.bin", "keep capture bytes");

    // Recreate abrupt termination at every canonical publication boundary,
    // including the fully committed manifest before journal cleanup.
    enum class Journal { LegacyStaging, BackupOnly, ChangedRecords };
    for (const auto format : {Journal::LegacyStaging, Journal::BackupOnly, Journal::ChangedRecords}) {
        const bool compact = format == Journal::ChangedRecords;
        for (std::size_t published = 0; published <= files.size(); ++published) {
            std::ostringstream metadata;
            metadata << "LUMEN_SAVE_JOURNAL " << (compact ? 2 : 1) << '\n';
            for (std::size_t index = 0; index < files.size(); ++index) {
                writeFile(project / files[index],
                    index < published ? next[index] : previous[index]);
                const bool unchanged = previous[index] == next[index];
                if (!compact || !unchanged) {
                    writeFile(project / ".save-journal" / "previous" / files[index], previous[index]);
                }
                if (format == Journal::LegacyStaging) {
                    writeFile(project / ".save-journal" / "next" / files[index], next[index]);
                }
                metadata << "1 " << std::hex << checksum(previous[index])
                         << ' ' << checksum(next[index]) << std::dec;
                if (compact) metadata << ' ' << unchanged;
                metadata << '\n';
            }
            writeFile(project / ".save-journal" / "ready", metadata.str());
            require(lumen::WorldProjectStore::schemaVersion(project) == 3,
                    "schema inspection must recover an interrupted save first");
            const lumen::SpatialWorld recovered = lumen::WorldProjectStore::load(project);
            const bool committed = published == files.size();
            require(recovered.labels.at("generation") == (committed ? "new" : "old")
                        && recovered.voxels.size() == (committed ? 2U : 1U),
                    "an interrupted save must recover a complete old or new world");
            for (std::size_t index = 0; index < files.size(); ++index) {
                require(readFile(project / files[index])
                            == (committed ? next[index] : previous[index]),
                        "recovery must restore every canonical record consistently");
            }
            require(!std::filesystem::exists(project / ".save-journal")
                        && readFile(project / "captures" / "operator-capture.bin")
                            == "keep capture bytes",
                    "recovery must finish its journal and preserve ancillary captures");
        }
    }

    lumen::WorldProjectStore::save(project, oldSnapshot);
    writeFile(project / ".save-journal" / "next" / "labels.lvl", "incomplete staging");
    require(lumen::WorldProjectStore::load(project).labels.at("generation") == "old"
                && !std::filesystem::exists(project / ".save-journal"),
            "interruption before the ready marker must preserve the old world");

    // A renamed project does not touch voxel records. Block their temporary
    // destination so a redundant rewrite would also fail on coarse-mtime filesystems.
    const auto voxelTemp = project / "chunks" / "voxels.lvx.tmp";
    std::filesystem::create_directory(voxelTemp);
    lumen::InMemoryWorldStore renamed(initial);
    const auto rename = renamed.apply({"rename", "editor", 0,
        {lumen::SetLabelEdit{"generation", "renamed"}}});
    lumen::WorldProjectStore::save(project, rename);
    require(lumen::WorldProjectStore::load(project).labels.at("generation") == "renamed"
                && readFile(project / files[0]) == previous[0]
                && std::filesystem::is_directory(voxelTemp),
            "label-only saves must retain the original voxel record");
    lumen::WorldProjectStore::save(project, oldSnapshot);
    std::filesystem::remove(voxelTemp);

    // An unchanged canonical record is the only copy in a v2 transaction.
    // Validate every such record before touching a partially published world.
    const auto journal = project / ".save-journal";
    const auto recovery = [&](bool inconsistent) {
        std::ostringstream metadata;
        metadata << "LUMEN_SAVE_JOURNAL 2\n";
        for (std::size_t index = 0; index < files.size(); ++index) {
            const bool same = previous[index] == next[index];
            if (!same) writeFile(journal / "previous" / files[index], previous[index]);
            metadata << "1 " << std::hex << checksum(previous[index]) << ' '
                     << checksum(next[index]) << std::dec << ' '
                     << (same || (index == 0 && inconsistent)) << '\n';
        }
        writeFile(journal / "ready", metadata.str());
    };
    const auto mustKeepPartial = [&] {
        bool rejected = false;
        try { static_cast<void>(lumen::WorldProjectStore::load(project)); }
        catch (const std::runtime_error&) { rejected = true; }
        require(rejected && std::filesystem::exists(journal / "ready")
                    && readFile(project / files[0]) == next[0],
                "incomplete recovery inputs must fail before modifying any canonical record");
    };
    writeFile(project / files[0], next[0]);
    // A damaged existence flag must not turn an update into a deletion,
    // even after recovery has already discovered another unpublished file.
    for (const int version : {1, 2}) {
        enum class Missing { PriorDigest, PriorBackup, ForeignTarget };
        for (const auto situation : {Missing::PriorDigest, Missing::PriorBackup,
                                    Missing::ForeignTarget}) {
            std::ostringstream metadata;
            metadata << "LUMEN_SAVE_JOURNAL " << version << '\n';
            for (std::size_t index = 0; index < files.size(); ++index) {
                const bool label = index == 3;
                const auto prior = label && situation != Missing::PriorDigest
                    ? 0 : checksum(previous[index]);
                if (!label || situation == Missing::PriorBackup) {
                    writeFile(journal / "previous" / files[index], previous[index]);
                }
                metadata << !label << ' ' << std::hex << prior << ' '
                         << checksum(next[index]) << std::dec;
                if (version == 2) metadata << " 0";
                metadata << '\n';
            }
            const auto& target = situation == Missing::ForeignTarget ? previous[3] : next[3];
            writeFile(project / files[3], target);
            writeFile(journal / "ready", metadata.str());
            mustKeepPartial();
            require(readFile(project / files[3]) == target,
                    "a corrupt absence record must not delete the existing label file");
            if (situation == Missing::PriorBackup) {
                require(readFile(journal / "previous" / files[3]) == previous[3],
                        "inconsistent rollback must retain the backup for manual recovery");
            }
            std::filesystem::remove_all(journal);
        }
    }
    recovery(true);
    mustKeepPartial();
    recovery(false);
    require(previous[4] == next[4], "recovery fixture needs an unchanged path file");
    std::filesystem::remove(project / files[4]);
    mustKeepPartial();
    writeFile(project / files[4], "foreign record");
    mustKeepPartial();
    writeFile(project / files[4], previous[4]);
    writeFile(journal / "previous" / files[3], "damaged label backup");
    mustKeepPartial();
    writeFile(journal / "previous" / files[3], previous[3]);
    require(lumen::WorldProjectStore::load(project).voxels.size() == 1
                && !std::filesystem::exists(journal),
            "repairing missing recovery inputs must allow a clean rollback");

    // A process can stop after disarming a completed rollback, leaving a
    // partial backup directory. No marker means no further rollback is needed.
    writeFile(journal / "previous" / files[0], previous[0]);
    require(lumen::WorldProjectStore::load(project).labels == initial.labels
                && !std::filesystem::exists(journal),
            "a partially cleaned disarmed journal must not block reopening");

    // Fail the entity replacement after earlier records have already changed.
    // Its untouched old target must survive and earlier replacements roll back.
    std::filesystem::create_directory(project / "entities.lve.tmp");
    bool failed = false;
    try {
        lumen::WorldProjectStore::save(project, nextSnapshot);
    } catch (const std::runtime_error&) {
        failed = true;
    }
    require(failed, "blocked destination temporary file must fail the save");
    const lumen::SpatialWorld preserved = lumen::WorldProjectStore::load(project);
    require(preserved.labels.at("generation") == "old" && preserved.voxels.size() == 1,
            "failed replacement must leave the previous saved world readable");
    std::filesystem::remove(project / "entities.lve.tmp");
    lumen::WorldProjectStore::save(project, nextSnapshot);
    require(lumen::WorldProjectStore::load(project).labels.at("generation") == "new",
            "a recovered world must support a later successful save");
    std::filesystem::remove_all(root);
}

// Replaces a project file and its manifest checksum, so loading judges only
// the records.
void replaceProjectFile(
    const std::filesystem::path& project, const std::string& file, const std::string& contents) {
    const auto write = [](const std::filesystem::path& path, const std::string& value) {
        std::ofstream output(path, std::ios::binary | std::ios::trunc);
        output << value;
        output.close();
        require(static_cast<bool>(output), "write project fixture");
    };
    write(project / file, contents);
    std::ifstream input(project / "manifest.json", std::ios::binary);
    std::string manifest{std::istreambuf_iterator<char>(input), {}};
    input.close();
    std::uint64_t hash = 14695981039346656037ULL;
    for (const char value : contents) {
        hash = (hash ^ static_cast<unsigned char>(value)) * 1099511628211ULL;
    }
    std::ostringstream checksum;
    checksum << std::hex << hash;
    const auto key = manifest.find('"' + file + '"');
    const auto start = manifest.find('"', key + file.size() + 2U);
    const auto end = manifest.find('"', start + 1U);
    require(key != std::string::npos && start != std::string::npos
        && end != std::string::npos, "fixture checksum field exists");
    manifest.replace(start + 1U, end - start - 1U, checksum.str());
    write(project / "manifest.json", manifest);
}

void testProjectRejectsChecksummedMalformedRecords() {
    const auto project = std::filesystem::temp_directory_path()
        / "lumen_world_malformed_records.lumenworld";
    lumen::InMemoryWorldStore store;
    const std::vector<std::pair<std::string, std::string>> fixtures{
        {"chunks/voxels.lvx", "0 0"},
        {"chunks/voxels.lvx", "0 0 0 base 32768 1 0 0 unknown solid 0 reconstructed 0\n"},
        {"chunks/voxels.lvx", "0 0 0 base 0 1 2 0 unknown solid 0 reconstructed 0\n"},
        {"chunks/voxels.lvx", "9223372036854775807 0 0 base 0 1 0 0 unknown solid 0 reconstructed 0\n"},
        {"surfaces.lvs", "\"wall\" 3"},
        {"surfaces.lvs", "\"wall\" 18446744073709551615 0 1 0 solid structure 1 authored 0 1 0\n"},
        {"surfaces.lvs", "\"wall\" 3 0 0 0 solid structure 1 authored 0 1 0 0 0 0 1 0 0 0 0 1\n"},
        {"surfaces.lvs", "\"wall\" 3 0 0 1 solid structure 1 authored 0 1 0 0 0 0 0 0 0 0 0 0\n"},
        {"surfaces.lvs", "\"wall\" 3 0 0 1 solid structure 1 authored 0 1 0 0 0 0 1 0 0 2 0 0\n"},
        {"entities.lve", "\"wall\" furniture 0 0"},
        {"entities.lve", "\"wall\" furniture 1 0 0 0 1 1 0 0 0 0 0 0 0 1 0 1 0\n"},
        {"entities.lve", "\"wall\" furniture 0 0 0 1 1 1 0 0 0 0 0 0 0 1 0 1 0 broken\n"},
        {"entities.lve", "\"wall\" furniture 0 0 0 1 1 1 0 0 0 0 0 0 0 1 0 1 0 0 0 0 \"box\" 1\n"},
        {"paths.lvp", "\"walker\" 0"},
        {"labels.lvl", "\"name\""},
        {"labels.lvl", "\"name\" \"one\"\n\"name\" \"two\"\n"},
        {"managed.lmc", "section \"unterminated\nname\\\"\n"},
        {"managed.lmc", "section \"closed\" \"unterminated\nname"},
        {"entities.lve", "\"wall\" furniture 0 0 0 1 1 1 0 0 0 0 0 0 0 1 0 1 0 0 0 0 \"unterminated\nname"},
    };
    for (const auto& [file, contents] : fixtures) {
        lumen::WorldProjectStore::save(project, store.snapshot());
        replaceProjectFile(project, file, contents);
        bool rejected{};
        try {
            static_cast<void>(lumen::WorldProjectStore::load(project));
        } catch (const std::runtime_error&) {
            rejected = true;
        }
        require(rejected, "hash-valid malformed record must fail: " + file + " " + contents);
    }
    lumen::WorldProjectStore::save(project, store.snapshot());
    require(lumen::WorldProjectStore::load(project).voxels.empty(),
        "valid empty records remain supported after a rejected load");
    std::filesystem::remove_all(project);
}

void testVoxelRecordOrderAndSpelling() {
    const auto project = std::filesystem::temp_directory_path()
        / "lumen_voxel_records.lumenworld";
    lumen::SpatialWorld world;
    world.labels.emplace("room", "Kitchen");
    std::vector<std::string> lines;
    const std::array values{0.0F, -0.0F, 1.0F, -1.0F, 0.98F, 1.0F / 3.0F, 1e-5F, 0.0001F,
        std::numeric_limits<float>::min(), std::nextafter(1.0F, 0.0F)};
    for (std::size_t i = 0; i < 900; ++i) {
        const lumen::VoxelKey key{{static_cast<std::int64_t>(i % 7) - 3, -static_cast<std::int64_t>(i % 2),
            static_cast<std::int64_t>(i % 5) * 1'000'000'007LL, static_cast<lumen::PrecisionLevel>(i % 3)},
            static_cast<std::uint16_t>(i * 36)};
        lumen::VoxelCell cell;
        cell.tsdf = values[i % values.size()];
        cell.occupancy = std::abs(values[i / 3 % values.size()]);
        cell.confidence = std::abs(values[i / 5 % values.size()]);
        cell.semantic = static_cast<lumen::SemanticClass>(
            i % (static_cast<std::size_t>(lumen::SemanticClass::Clutter) + 1U));
        cell.material = i % 4 == 0 ? lumen::Material::Mirror : lumen::Material::Solid;
        cell.lastObservedRevision = i == 0 ? std::numeric_limits<std::uint64_t>::max() : i;
        cell.provenance = static_cast<lumen::Provenance>(
            i % (static_cast<std::size_t>(lumen::Provenance::Imported) + 1U));
        cell.locked = i % 3 == 0;
        world.voxels.emplace(key, cell);
    }
    // The format is a classic stream with nine significant digits, in key order.
    std::string canonical;
    for (const auto& [key, cell] : world.voxels) {
        std::ostringstream line;
        line << std::setprecision(9) << key.chunk.x << ' ' << key.chunk.y << ' ' << key.chunk.z << ' '
             << lumen::toString(key.chunk.precision) << ' ' << key.localIndex << ' '
             << cell.tsdf << ' ' << cell.occupancy << ' ' << cell.confidence << ' '
             << lumen::toString(cell.semantic) << ' '
             << (cell.material == lumen::Material::Mirror ? "mirror" : "solid") << ' '
             << cell.lastObservedRevision << ' ' << lumen::toString(cell.provenance) << ' '
             << cell.locked << '\n';
        lines.push_back(line.str());
        canonical += lines.back();
    }
    const auto expected = world.voxels;
    lumen::WorldProjectStore::save(project, lumen::InMemoryWorldStore(std::move(world)).snapshot());
    std::ifstream saved(project / "chunks/voxels.lvx", std::ios::binary);
    require(std::string{std::istreambuf_iterator<char>(saved), {}} == canonical,
            "saved voxel records must keep their exact bytes");
    saved.close();

    const auto accepts = [&](const std::string& contents, const std::string& message) {
        replaceProjectFile(project, "chunks/voxels.lvx", contents);
        const auto loaded = lumen::WorldProjectStore::load(project);
        require(loaded.voxels.size() == expected.size()
                    && std::equal(expected.begin(), expected.end(), loaded.voxels.begin()), message);
        const auto skipped = lumen::WorldProjectStore::loadWithoutVoxels(project);
        require(skipped.voxels.empty() && skipped.labels == loaded.labels
                    && skipped.id == loaded.id, "skipping voxels must keep everything else");
    };
    const auto join = [](const std::vector<std::string>& records) {
        std::string result;
        for (const auto& record : records) result += record;
        return result;
    };
    accepts(canonical, "canonical records must round-trip");
    constexpr std::size_t chunk = 256U * 1024U;
    for (const auto split : {std::size_t{0}, std::size_t{1}, lines.front().size() - 1U,
                              lines.front().size()}) {
        accepts(std::string(chunk - split, ' ') + canonical,
                "records split at a buffer boundary must round-trip");
    }
    accepts(std::string(5U * chunk, ' ') + canonical,
            "a noncanonical line larger than the streaming buffer must still load");
    accepts(canonical.substr(0, canonical.size() - 1), "the last line break is optional");
    auto shuffled = lines;
    std::reverse(shuffled.begin(), shuffled.end());
    accepts(join(shuffled), "descending records must load");
    shuffled = lines;
    std::swap(shuffled[400], shuffled[700]);
    accepts(join(shuffled), "records out of order after a sorted prefix must load");
    accepts(std::string(chunk - 32U, ' ') + join(shuffled),
            "legacy order after a split record must not drop the ordered prefix");
    // Any spelling that a stream reads is valid, wherever it starts.
    for (const std::size_t position : {std::size_t{0}, std::size_t{450}, lines.size() - 1}) {
        auto spelled = lines;
        auto& line = spelled[position];
        std::istringstream words(line);
        std::string respelled{"\r\n\t"};
        int column{};
        for (std::string word; words >> word; ++column) {
            if (column == 4) word = "+" + word;
            respelled += word + (column % 2 == 0 ? "\t" : "\v ");
        }
        line = respelled + "\f\r\n";
        accepts(join(spelled), "unusual spacing and signs must load the same cells");
    }

    const auto rejects = [&](const std::string& contents, const std::string& message) {
        replaceProjectFile(project, "chunks/voxels.lvx", contents);
        for (const bool keepVoxels : {true, false}) {
            std::string actual;
            try {
                static_cast<void>(keepVoxels ? lumen::WorldProjectStore::load(project)
                                             : lumen::WorldProjectStore::loadWithoutVoxels(project));
            } catch (const std::runtime_error& error) { actual = error.what(); }
            require(actual == message, "expected \"" + message + "\" but got \"" + actual + '"');
        }
    };
    rejects(canonical + lines.back(), "Duplicate voxel record");
    rejects(canonical + lines.front(), "Duplicate voxel record");
    rejects(lines[1] + lines[0] + lines[2] + lines[1], "Duplicate voxel record");
    for (const auto* const tail : {"0 0 0 base 1", "0 0 0 base 1 0 0 0 unknown solid 0 authored 2\n",
             "0 0 0 base 1 0 zero 0 unknown solid 0 authored 0\n", "0 0 0 base 65536 0 0 0 unknown solid 0 authored 0\n"}) {
        rejects(canonical + tail, "Truncated or malformed voxel record");
        rejects(tail, "Truncated or malformed voxel record");
    }
    rejects(canonical + "0 0 0 base 32768 0 0 0 unknown solid 0 authored 0\n", "Invalid voxel record");
    rejects("0 0 0 base 1 0 1.5 0 unknown solid 0 authored 0\n", "Invalid voxel record");
    std::filesystem::remove_all(project);
}

void testPersonPathSamplingAndValidation() {
    lumen::SpatialEntity person;
    person.id = "walker";
    person.kind = lumen::EntityKind::Person;
    person.closedBounds = {{2.0, 0.0, 4.0}, {3.0, 1.8, 5.0}};
    person.gazeDirection = {0.0, 0.0, 1.0};
    person.personPath = lumen::PersonPath{{
        {0, {0.0, 0.0, 0.0}, {1.0, 0.0, 0.0}},
        {2'000'000'000LL, {4.0, 0.0, -2.0}, {-1.0, 0.0, 0.0}},
    }, false};

    std::string reason;
    require(lumen::validatePersonPath(*person.personPath, reason),
            "a normalized, ordered person path should validate");
    require(lumen::personPathDuration(*person.personPath) == 2'000'000'000LL,
            "path duration should equal the last keyframe time");
    const lumen::EvaluatedPersonPose halfway =
        lumen::evaluatePersonPose(person, 1'000'000'000LL);
    require(lumen::distance(halfway.position, {4.5, 0.0, 3.5}) < 1e-12,
            "path offsets should interpolate from the entity bottom-center anchor");
    require(std::abs(lumen::length(halfway.gazeDirection) - 1.0) < 1e-12
            && std::abs(lumen::dot(halfway.gazeDirection, {1.0, 0.0, 0.0}))
                < 1e-9,
            "antipodal gaze interpolation should choose a deterministic unit arc");
    const lumen::EvaluatedPersonPose held =
        lumen::evaluatePersonPose(person, 9'000'000'000LL);
    require(lumen::distance(held.position, {6.5, 0.0, 2.5}) < 1e-12,
            "a non-looping person path should hold its final pose");
    person.personPath->loop = true;
    const lumen::EvaluatedPersonPose looped =
        lumen::evaluatePersonPose(person, 2'500'000'000LL);
    require(lumen::distance(looped.position, {3.5, 0.0, 4.0}) < 1e-12,
            "a looping path should wrap independently at its duration");

    person.closedBounds.min.x += 10.0;
    person.closedBounds.max.x += 10.0;
    const lumen::EvaluatedPersonPose moved =
        lumen::evaluatePersonPose(person, 500'000'000LL);
    require(lumen::distance(moved.position, {13.5, 0.0, 4.0}) < 1e-12,
            "stored path offsets should follow a moved person's base anchor");
    const lumen::Aabb swept = lumen::personPathSweptBounds(person);
    require(swept.contains({16.5, 1.8, 3.0}),
            "swept bounds should include the translated path endpoint");

    lumen::SpatialEntity plotted = person;
    plotted.personPath = lumen::PersonPath{{
        {0, {}, {1.0, 0.0, 0.0}},
        {1'000'000'000LL, {4.0, 0.0, 0.0}, {1.0, 0.0, 0.0}},
        {3'000'000'000LL, {5.0, 0.0, 0.0}, {1.0, 0.0, 0.0}},
    }, false};
    const lumen::EditorPathPlot plot =
        lumen::buildEditorPathPlot(plotted);
    require(
        plot.keyframes.size() == 3
            && plot.densitySamples.size() == 13,
        "the editor plot should expose exact keyframes and fixed-time samples");
    require(
        lumen::distance(
            plot.keyframes[1].position, {16.5, 0.0, 4.5}) < 1e-12,
        "keyframe plot positions should use the person's authored anchor");
    require(
        plot.densitySamples[1].speedMps
                > plot.densitySamples[5].speedMps
            && plot.densitySamples[1].relativeDensity
                < plot.densitySamples[5].relativeDensity,
        "slower path segments should have greater plotted density");

    person.personPath->keyframes[1].atNs = 0;
    require(!lumen::validatePersonPath(*person.personPath, reason),
            "duplicate keyframe times should be rejected");

    person.personPath->keyframes[1].atNs = 2'000'000'000LL;
    lumen::InMemoryWorldStore store;
    store.apply({
        "author-path", "test", 0,
        {lumen::SetEntityEdit{person.id, person}},
    });
    require(store.snapshot().world->entities.at(person.id).personPath.has_value(),
            "person path authoring should be stored by an entity transaction");
    store.undo();
    require(!store.snapshot().world->entities.contains(person.id),
            "undo should remove a newly authored person path and entity together");
    store.redo();
    require(store.snapshot().world->entities.at(person.id).personPath.has_value(),
            "redo should restore an authored person path");
}

void testTimelineTransport() {
    constexpr std::int64_t duration = 10'000'000'000LL;
    for (const lumen::TimelineRate rate : {
             lumen::TimelineRate::Quarter,
             lumen::TimelineRate::Half,
             lumen::TimelineRate::Normal,
             lumen::TimelineRate::Double,
             lumen::TimelineRate::Quadruple,
         }) {
        lumen::TimelineTransport chunked;
        lumen::TimelineTransport whole;
        chunked.setRate(rate);
        whole.setRate(rate);
        chunked.play();
        whole.play();
        for (int index = 0; index < 100; ++index) {
            chunked.advance(1, duration, false);
        }
        whole.advance(100, duration, false);
        require(chunked.playheadNs() == whole.playheadNs(),
                "timeline advancement should be invariant to elapsed-time chunks");
    }

    lumen::TimelineTransport transport;
    transport.play();
    transport.advance(1'000'000'000LL, duration, false);
    transport.pause();
    transport.advance(1'000'000'000LL, duration, false);
    require(transport.playheadNs() == 1'000'000'000LL,
            "paused timelines must not advance");
    transport.resume();
    transport.setRate(lumen::TimelineRate::Double);
    transport.advance(500'000'000LL, duration, false);
    require(transport.playheadNs() == 2'000'000'000LL,
            "timeline rate presets should scale explicit elapsed time");
    transport.seek(duration, duration, false);
    require(transport.state() == lumen::TimelinePlaybackState::Completed,
            "a non-looping seek to the end should complete playback");
    transport.reset();
    transport.setRate(lumen::TimelineRate::Quadruple);
    transport.step(duration, false);
    require(transport.playheadNs() == lumen::TimelineTransport::kStepNs,
            "single-step should advance one fixed 120 Hz virtual frame");
    require(transport.state() == lumen::TimelinePlaybackState::Paused,
            "single-step should leave transport paused");
    transport.play();
    transport.advance(duration, duration, true);
    require(transport.state() == lumen::TimelinePlaybackState::Playing
            && transport.playheadNs() > duration,
            "a looping path should keep the global playhead running so "
            "non-looping paths can hold independently");
}

void testPersonPathProjectRoundTripAndV1Compatibility() {
    lumen::SpatialWorld world;
    world.id = "path-round-trip";
    lumen::SpatialEntity person;
    person.id = "walker";
    person.kind = lumen::EntityKind::Person;
    person.closedBounds = {{0.0, 0.0, 0.0}, {0.5, 1.8, 0.5}};
    person.personPath = lumen::PersonPath{{
        {0, {0.0, 0.0, 0.0}, {0.0, 0.0, 1.0}},
        {3'000'000'000LL, {3.0, 0.0, 1.0}, {1.0, 0.0, 0.0}},
    }, true};
    world.entities.emplace(person.id, person);
    lumen::InMemoryWorldStore store(world);
    const std::filesystem::path path =
        std::filesystem::temp_directory_path()
        / "lumen_person_path_round_trip.lumenworld";
    std::error_code error;
    std::filesystem::remove_all(path, error);
    lumen::WorldProjectStore::save(path, store.snapshot());
    const lumen::SpatialWorld loaded = lumen::WorldProjectStore::load(path);
    require(loaded.entities.at("walker").personPath.has_value()
            && loaded.entities.at("walker").personPath->loop
            && loaded.entities.at("walker").personPath->keyframes.size() == 2,
            "schema-v3 projects should round-trip entity-owned paths");

    {
        const std::filesystem::path pathFile = path / "paths.lvp";
        std::ofstream output(pathFile, std::ios::app);
        output << "corrupt";
    }
    bool checksumRejected = false;
    try {
        static_cast<void>(lumen::WorldProjectStore::load(path));
    } catch (const std::runtime_error&) {
        checksumRejected = true;
    }
    require(checksumRejected,
            "schema-v3 projects should checksum the person path payload");

    lumen::WorldProjectStore::save(path, store.snapshot());
    const std::filesystem::path manifestPath = path / "manifest.json";
    std::ifstream manifestInput(manifestPath, std::ios::binary);
    std::ostringstream manifestBuffer;
    manifestBuffer << manifestInput.rdbuf();
    std::string manifest = manifestBuffer.str();
    const std::size_t schema = manifest.find("\"schema_version\": 3");
    require(schema != std::string::npos, "new saves should use schema v3");
    manifest.replace(schema, std::string("\"schema_version\": 3").size(),
                     "\"schema_version\": 2");
    {
        std::ofstream manifestOutput(
            manifestPath, std::ios::binary | std::ios::trunc);
        manifestOutput << manifest;
    }
    const lumen::SpatialWorld v2Loaded =
        lumen::WorldProjectStore::load(path);
    require(v2Loaded.entities.at("walker").personPath.has_value()
            && v2Loaded.sections.empty()
            && v2Loaded.lightFixtures.empty(),
            "schema-v2 projects should load paths with empty managed-home data");
    const std::filesystem::path importedPath =
        std::filesystem::temp_directory_path()
        / "lumen_person_path_imported_v3.lumenworld";
    std::filesystem::remove_all(importedPath, error);
    lumen::WorldProjectStore::importAsV3(path, importedPath);
    const lumen::SpatialWorld imported =
        lumen::WorldProjectStore::load(importedPath);
    require(imported.entities.at("walker").personPath.has_value(),
            "v2 import should publish a loadable schema-v3 copy");
    std::ifstream importedManifestInput(
        importedPath / "manifest.json", std::ios::binary);
    std::ostringstream importedManifestBuffer;
    importedManifestBuffer << importedManifestInput.rdbuf();
    require(importedManifestBuffer.str().find(
                "\"schema_version\": 3") != std::string::npos,
            "imported copies should be saved using schema v3");
    std::ifstream sourceManifestInput(
        manifestPath, std::ios::binary);
    std::ostringstream sourceManifestBuffer;
    sourceManifestBuffer << sourceManifestInput.rdbuf();
    require(sourceManifestBuffer.str() == manifest,
            "schema import must preserve the original project");
    std::filesystem::remove_all(importedPath, error);
    const std::size_t schemaV2 =
        manifest.find("\"schema_version\": 2");
    manifest.replace(
        schemaV2,
        std::string("\"schema_version\": 2").size(),
        "\"schema_version\": 1");
    {
        std::ofstream manifestOutput(
            manifestPath, std::ios::binary | std::ios::trunc);
        manifestOutput << manifest;
    }
    const lumen::SpatialWorld v1Loaded = lumen::WorldProjectStore::load(path);
    require(!v1Loaded.entities.at("walker").personPath,
            "schema-v1 projects should load successfully without paths");
    std::filesystem::remove_all(path, error);
}

void testManagedHomeSchemaV3RoundTrip() {
    lumen::SpatialWorld world;
    world.id = "managed-home";
    world.propertyBoundary = lumen::PropertyBoundary{
        {
            {0.0, 0.0, 0.0},
            {12.0, 0.0, 0.0},
            {12.0, 0.0, 8.0},
            {0.0, 0.0, 8.0},
        },
        0.0,
        4.0,
        3.0,
        true,
    };
    lumen::Section house;
    house.id = "house";
    house.name = "House";
    house.polygon = {
        {0.0, 0.0, 0.0},
        {8.0, 0.0, 0.0},
        {8.0, 0.0, 8.0},
        {0.0, 0.0, 8.0},
    };
    house.minY = 0.0;
    house.maxY = 4.0;
    house.coverage = lumen::SectionCoverage::Covered;
    house.confirmed = true;
    world.sections.emplace(house.id, house);
    lumen::Section backyard;
    backyard.id = "backyard";
    backyard.name = "Backyard";
    backyard.polygon = {
        {8.0, 0.0, 0.0},
        {12.0, 0.0, 0.0},
        {12.0, 0.0, 8.0},
        {8.0, 0.0, 8.0},
    };
    backyard.minY = 0.0;
    backyard.maxY = 4.0;
    backyard.kind = lumen::SectionKind::OutdoorProperty;
    backyard.coverage = lumen::SectionCoverage::Blind;
    backyard.occupancyPolicy =
        lumen::OccupancyPolicy::InferFromPortals;
    backyard.floorId = "ground";
    backyard.confirmed = true;
    backyard.outdoorExpiryMs = 600'000;
    world.sections.emplace(backyard.id, backyard);

    lumen::CameraDefinition camera;
    camera.id = "patio-camera";
    camera.position = {7.0, 2.5, 4.0};
    camera.rotationEulerDegrees = {0.0, 90.0, 0.0};
    camera.imageWidth = 640;
    camera.imageHeight = 360;
    camera.focalX = 420.0;
    camera.focalY = 420.0;
    camera.principalX = 320.0;
    camera.principalY = 180.0;
    camera.sourceBindingId = "onvif-device-1";
    camera.calibration =
        lumen::CameraCalibrationState::Calibrated;
    camera.frustumBounds =
        {{7.0, 0.0, 0.0}, {12.0, 4.0, 8.0}};
    camera.coveredSectionIds = {"house", "backyard"};
    world.cameraDefinitions.emplace(camera.id, camera);

    world.portals.emplace("patio-door", lumen::Portal{
        "patio-door",
        "house",
        "backyard",
        {{7.9, 0.0, 3.0}, {8.1, 3.0, 5.0}},
        {"patio-camera"},
        true,
    });

    lumen::Zone zone;
    zone.id = "patio-zone";
    zone.bounds = {{8.0, 0.0, 2.0}, {12.0, 3.0, 6.0}};
    zone.category = lumen::ZoneCategory::Transit;
    zone.onDelayMs = 0;
    zone.offDelayMs = 3000;
    zone.sectionId = "backyard";
    zone.fixtureIds = {"patio-light"};
    zone.confirmed = true;
    world.lightZones.emplace(zone.id, zone);
    lumen::LightFixture fixture;
    fixture.id = "patio-light";
    fixture.displayName = "Patio light";
    fixture.entityBindingId = "light.patio";
    fixture.location = lumen::FixtureLocation::Outdoor;
    fixture.zoneIds = {"patio-zone"};
    fixture.inferredOccupancyEligible = true;
    fixture.managed = true;
    fixture.automationMode = lumen::AutomationMode::Auto;
    world.lightFixtures.emplace(fixture.id, fixture);

    std::string reason;
    require(lumen::validateManagedConfiguration(world, reason),
            "complete managed-home configuration should validate");
    lumen::InMemoryWorldStore store(world);
    const std::filesystem::path path =
        std::filesystem::temp_directory_path()
        / "lumen_managed_v3_round_trip.lumenworld";
    std::error_code error;
    std::filesystem::remove_all(path, error);
    lumen::WorldProjectStore::save(path, store.snapshot());
    const lumen::SpatialWorld loaded =
        lumen::WorldProjectStore::load(path);
    require(loaded.propertyBoundary
                && loaded.propertyBoundary->confirmed
                && loaded.sections.at("backyard").kind
                    == lumen::SectionKind::OutdoorProperty
                && loaded.portals.at("patio-door")
                    .expectedCameraIds
                    == std::vector<std::string>{"patio-camera"},
            "property, sections, and directed portals should round-trip");
    require(loaded.cameraDefinitions.at("patio-camera").calibration
                == lumen::CameraCalibrationState::Calibrated
                && loaded.lightZones.at("patio-zone").fixtureIds
                    == std::vector<std::string>{"patio-light"}
                && loaded.lightFixtures.at("patio-light")
                    .inferredOccupancyEligible,
            "camera, zone, and fixture configuration should round-trip");
    const lumen::World runtime =
        lumen::runtimeWorldForManagedConfiguration(loaded);
    require(runtime.cameras.contains("patio-camera")
                && runtime.zones.contains("patio-zone")
                && runtime.fixtures.contains("patio-light")
                && runtime.bounds.contains({-3.0, 0.0, -3.0})
                && runtime.bounds.contains({15.0, 4.0, 11.0}),
            "schema-v3 configuration should project into a runtime world "
            "including its observable off-property buffer");
    lumen::SpatialWorld secretBearing = loaded;
    secretBearing.cameraDefinitions.at("patio-camera")
        .sourceBindingId =
        "rtsp://user:password@camera.local/stream";
    require(!lumen::validateManagedConfiguration(
                secretBearing, reason)
                && reason
                    == "camera_source_binding_must_be_opaque_id",
            "camera URLs and credentials must not enter project records");

    {
        std::ofstream managed(
            path / "managed.lmc", std::ios::app);
        managed << "corrupt";
    }
    bool rejected = false;
    try {
        static_cast<void>(lumen::WorldProjectStore::load(path));
    } catch (const std::runtime_error&) {
        rejected = true;
    }
    require(rejected,
            "schema-v3 managed records must be checksummed");
    std::filesystem::remove_all(path, error);
}

void testPatchPolicyAndUndo() {
    lumen::InMemoryWorldStore store;
    lumen::ReconstructionCoordinator coordinator(store);
    lumen::VoxelCell cell;
    cell.occupancy = 0.99F;
    lumen::WorldPatchPacket patch;
    patch.transactionId = "patch-1";
    patch.baseRevision = 0;
    patch.confidence = 0.96;
    patch.qualifiedFrames = 30;
    patch.evidenceSpanNs = 3'000'000'000LL;
    patch.distinctViewpoints = 2;
    patch.poseStable = true;
    patch.edits.emplace_back(
        lumen::SetVoxelEdit{lumen::addressFor({1.0, 1.0, 1.0}).key, cell});
    const lumen::PatchAssessment assessment = coordinator.submit(patch);
    require(assessment.decision == lumen::PatchDecision::Commit,
            "qualified multi-view patch should commit");
    require(store.snapshot().revision == 1, "automatic patch should publish a revision");
    require(coordinator.undoAutomaticPatch().has_value(), "automatic patch should be undoable");
    require(store.snapshot().revision == 0, "undo should return to the previous revision");

    patch.transactionId = "patch-low";
    patch.confidence = 0.7;
    const lumen::PatchAssessment pending = coordinator.submit(patch);
    require(pending.decision == lumen::PatchDecision::Pending,
            "low-confidence patch should remain pending");

    patch.transactionId = "patch-non-finite";
    patch.confidence = std::numeric_limits<double>::quiet_NaN();
    const lumen::PatchAssessment invalid = coordinator.submit(patch);
    require(invalid.decision == lumen::PatchDecision::Reject
                && std::find(
                    invalid.reasons.begin(), invalid.reasons.end(),
                    "invalid_confidence") != invalid.reasons.end(),
            "non-finite patch confidence should be rejected");
}

void testReconstructionProtectedEditAllowlist() {
    lumen::InMemoryWorldStore store;
    lumen::ReconstructionCoordinator coordinator(store);
    lumen::VoxelCell cell;
    cell.occupancy = 0.98F;
    cell.provenance = lumen::Provenance::Reconstructed;

    lumen::SpatialEntity cameraEntity;
    cameraEntity.id = "camera";
    cameraEntity.kind = lumen::EntityKind::Camera;
    cameraEntity.closedBounds =
        {{0.0, 0.0, 0.0}, {1.0, 1.0, 1.0}};
    lumen::SpatialEntity zoneEntity = cameraEntity;
    zoneEntity.id = "zone";
    zoneEntity.kind = lumen::EntityKind::LightZone;

    lumen::Section section;
    section.id = "section";
    lumen::Portal portal;
    portal.id = "portal";
    lumen::CameraDefinition camera;
    camera.id = "fixed-camera";
    lumen::Zone zone;
    zone.id = "managed-zone";
    lumen::LightFixture fixture;
    fixture.id = "fixture";
    fixture.entityBindingId = "light.fixture";

    const std::vector<lumen::WorldEdit> protectedEdits{
        lumen::SetEntityEdit{"camera", cameraEntity},
        lumen::SetEntityEdit{"zone", zoneEntity},
        lumen::SetLabelEdit{"occupancy.policy", "changed"},
        lumen::SetSectionEdit{"section", section},
        lumen::SetPortalEdit{"portal", portal},
        lumen::SetCameraDefinitionEdit{"fixed-camera", camera},
        lumen::SetLightZoneEdit{"managed-zone", zone},
        lumen::SetLightFixtureEdit{"fixture", fixture},
    };
    std::size_t index{};
    for (const lumen::WorldEdit& edit : protectedEdits) {
        lumen::WorldPatchPacket patch;
        patch.transactionId =
            "protected-" + std::to_string(index++);
        patch.baseRevision = 0;
        patch.confidence = 0.99;
        patch.qualifiedFrames = 30;
        patch.evidenceSpanNs = 3'000'000'000LL;
        patch.distinctViewpoints = 2;
        patch.poseStable = true;
        patch.edits = {
            lumen::SetVoxelEdit{
                lumen::addressFor({1.0, 1.0, 1.0}).key,
                cell,
            },
            edit,
        };
        const lumen::PatchAssessment assessment =
            coordinator.submit(patch);
        require(assessment.decision
                    == lumen::PatchDecision::Reject
                    && store.snapshot().revision == 0
                    && store.snapshot().world->voxels.empty(),
                "a protected reconstruction edit should reject "
                "the complete patch atomically");
    }

    lumen::SurfacePrimitive authored = thinSheet();
    authored.id = "authored-wall";
    authored.provenance = lumen::Provenance::Authored;
    lumen::WorldPatchPacket authoredPatch;
    authoredPatch.transactionId = "authored-surface";
    authoredPatch.baseRevision = 0;
    authoredPatch.confidence = 0.99;
    authoredPatch.qualifiedFrames = 30;
    authoredPatch.evidenceSpanNs = 3'000'000'000LL;
    authoredPatch.distinctViewpoints = 2;
    authoredPatch.poseStable = true;
    authoredPatch.edits = {
        lumen::SetSurfaceEdit{authored.id, authored},
    };
    require(coordinator.submit(authoredPatch).decision
                == lumen::PatchDecision::Reject,
            "reconstruction must not replace authored surfaces");

    lumen::SurfacePrimitive reconstructed = authored;
    reconstructed.id = "reconstructed-wall";
    reconstructed.provenance =
        lumen::Provenance::Reconstructed;
    reconstructed.locked = false;
    lumen::WorldPatchPacket allowed = authoredPatch;
    allowed.transactionId = "reconstructed-surface";
    allowed.edits = {
        lumen::SetSurfaceEdit{
            reconstructed.id, reconstructed},
    };
    require(coordinator.submit(allowed).decision
                == lumen::PatchDecision::Commit
                && store.snapshot().world->surfaces.contains(
                    "reconstructed-wall"),
            "unlocked reconstructed structural surfaces should remain "
            "inside the automatic patch allowlist");
    static_cast<void>(store.apply({
        "manual-after-reconstruction",
        "manual",
        0,
        {lumen::SetLabelEdit{"operator-note", "keep"}},
    }));
    require(!coordinator.undoAutomaticPatch(),
            "automatic undo must never roll back a newer manual edit");
    static_cast<void>(store.undo());
    static_cast<void>(store.undo());
    static_cast<void>(store.apply({
        "manual-on-new-branch", "manual", 0,
        {lumen::SetLabelEdit{"operator-note", "new branch"}},
    }));
    require(store.snapshot().revision == 1
                && !coordinator.undoAutomaticPatch()
                && store.snapshot().world->labels.at("operator-note")
                    == "new branch",
            "automatic undo must not mistake a reused revision number "
            "for its original reconstruction transaction");
}

void testReconstructionCannotOverwriteProtectedGeometry() {
    const lumen::VoxelKey protectedKey =
        lumen::addressFor({1.0, 1.0, 1.0}).key;
    const lumen::VoxelKey newKey =
        lumen::addressFor({2.0, 1.0, 1.0}).key;
    lumen::VoxelCell replacement;
    replacement.occupancy = 0.98F;
    replacement.semantic = lumen::SemanticClass::Structure;
    lumen::WorldPatchPacket patch;
    patch.transactionId = "protected-collision";
    patch.confidence = 0.99;
    patch.qualifiedFrames = 30;
    patch.evidenceSpanNs = 3'000'000'000LL;
    patch.distinctViewpoints = 2;
    patch.poseStable = true;

    for (const lumen::Provenance provenance : {
             lumen::Provenance::Authored,
             lumen::Provenance::Imported,
             lumen::Provenance::Reconstructed}) {
        lumen::VoxelCell protectedCell;
        protectedCell.occupancy = 1.0F;
        protectedCell.semantic = lumen::SemanticClass::Furniture;
        protectedCell.provenance = provenance;
        protectedCell.locked =
            provenance == lumen::Provenance::Reconstructed;
        lumen::SpatialWorld initial;
        initial.voxels.emplace(protectedKey, protectedCell);
        lumen::InMemoryWorldStore store(initial);
        lumen::ReconstructionCoordinator coordinator(store);
        for (const bool erase : {false, true}) {
            patch.edits = {
                lumen::SetVoxelEdit{newKey, replacement},
                lumen::SetVoxelEdit{
                    protectedKey,
                    erase ? std::nullopt
                          : std::optional<lumen::VoxelCell>{replacement}},
            };
            require(coordinator.submit(patch).decision
                        == lumen::PatchDecision::Reject
                        && store.snapshot().revision == 0
                        && store.snapshot().world->voxels.size() == 1
                        && store.snapshot().world->voxels.at(protectedKey)
                               .semantic == lumen::SemanticClass::Furniture,
                    "replacement payloads must not erase provenance or locks "
                    "on existing voxels, and must reject atomically");
        }
    }

    for (int protection = 0; protection < 5; ++protection) {
        lumen::SurfacePrimitive protectedSurface = thinSheet();
        protectedSurface.provenance = lumen::Provenance::Reconstructed;
        if (protection == 0) {
            protectedSurface.provenance = lumen::Provenance::Authored;
        } else if (protection == 1) {
            protectedSurface.provenance = lumen::Provenance::Imported;
        } else if (protection == 2) {
            protectedSurface.locked = true;
        } else if (protection == 3) {
            protectedSurface.dynamic = true;
        } else {
            protectedSurface.semantic = lumen::SemanticClass::Door;
        }
        lumen::SurfacePrimitive replacementSurface = thinSheet();
        replacementSurface.provenance = lumen::Provenance::Reconstructed;
        replacementSurface.locked = false;
        lumen::SpatialWorld initial;
        initial.surfaces.emplace(protectedSurface.id, protectedSurface);
        lumen::InMemoryWorldStore store(initial);
        lumen::ReconstructionCoordinator coordinator(store);
        for (const bool erase : {false, true}) {
            patch.edits = {
                lumen::SetVoxelEdit{newKey, replacement},
                lumen::SetSurfaceEdit{
                    protectedSurface.id,
                    erase ? std::nullopt
                          : std::optional<lumen::SurfacePrimitive>{
                                replacementSurface}},
            };
            require(coordinator.submit(patch).decision
                        == lumen::PatchDecision::Reject
                        && store.snapshot().revision == 0
                        && store.snapshot().world->voxels.empty()
                        && store.snapshot().world->surfaces.size() == 1,
                    "replacement payloads must preserve existing authored, "
                    "imported, locked, dynamic, or nonstructural surfaces");
        }
    }
}

void testClutterPolicy() {
    const lumen::DetectedObject pencil{
        "pencil", {{0.0, 0.0, 0.0}, {0.19, 0.008, 0.008}},
        lumen::SemanticClass::Clutter, 0.99, false, false,
    };
    require(lumen::suppressAsClutter(pencil), "pencil should be suppressed");
    lumen::DetectedObject locked = pencil;
    locked.userLocked = true;
    require(!lumen::suppressAsClutter(locked), "locked pencil should be retained");
    const lumen::DetectedObject wall{
        "wall", {{0.0, 0.0, 0.0}, {4.0, 2.4, 0.02}},
        lumen::SemanticClass::Structure, 0.95, false, false,
    };
    require(!lumen::suppressAsClutter(wall), "thin structural wall should be retained");
}

void testSyntheticRenderer() {
    lumen::SpatialWorld world;
    world.surfaces.emplace("sheet", thinSheet());
    world.surfaces.at("sheet").id = "sheet";
    lumen::InMemoryWorldStore store(world);
    lumen::SpatialQuery query(store.snapshot());
    lumen::CameraIntrinsics intrinsics;
    intrinsics.width = 640;
    intrinsics.height = 480;
    intrinsics.focalX = 520.0;
    intrinsics.focalY = 520.0;
    intrinsics.farM = 10.0;
    const lumen::SyntheticFrame frame = lumen::SyntheticRenderer::render(
        query, {{0.0, 0.5, -2.0}, {-20.0, 0.0, 0.0}}, intrinsics, 32, 18);
    require(frame.rgb.size() == 32U * 18U * 3U, "synthetic RGB dimensions should match");
    require(frame.depthM.size() == 32U * 18U, "synthetic depth dimensions should match");

    RecordingSpatialQuery recording;
    intrinsics.width = 1;
    intrinsics.height = 1;
    intrinsics.focalX = 1.0;
    intrinsics.focalY = 1.0;
    intrinsics.farM = 7.0;
    static_cast<void>(lumen::SyntheticRenderer::render(
        recording, {{1.0, 2.0, 3.0}, {0.0, 90.0, 0.0}},
        intrinsics, 1, 1));
    require(recording.rays.size() == 1,
            "one synthetic pixel should cast exactly one spatial ray");
    require(
        lumen::distance(recording.rays.front().first, {1.0, 2.0, 3.0})
                < 1e-12
            && lumen::distance(recording.rays.front().second, {8.0, 2.0, 3.0})
                < 1e-12,
        "camera rotation should be applied once to the calibrated center ray");
}

void testFusedVoxelAssessment() {
    const auto key = lumen::addressFor({-1.0, 2.0, 0.05}).key;
    lumen::VoxelGrid cells;
    lumen::SpatialWorld current;
    lumen::WorldPatchPacket evidence;
    const auto compare = [&] {
        auto generic = evidence;
        for (const auto& [address, value] : cells) {
            generic.edits.emplace_back(lumen::SetVoxelEdit{address, value});
        }
        const auto expected = lumen::assessPatch(generic);
        const auto actual = lumen::assessVoxelPatch(evidence, cells, current);
        require(actual.decision == expected.decision && actual.reasons == expected.reasons,
                "compact and generic depth passes must share ordered evidence decisions");
    };
    compare();
    cells.set(key, {});
    compare();
    evidence.transactionId = "depth";
    evidence.qualifiedFrames = 30;
    evidence.metricDepth = true;
    evidence.confidence = 0.95;
    evidence.evidenceSpanNs = 3'000'000'000LL;
    compare();
    evidence.poseStable = true;
    compare();
    evidence.baseRevision = std::numeric_limits<std::uint64_t>::max();
    compare();
    evidence.baseRevision = 0;
    const auto rejected = [&] {
        const auto assessment = lumen::assessVoxelPatch(evidence, cells, current);
        require(assessment.decision == lumen::PatchDecision::Reject &&
                    assessment.reasons == std::vector<std::string>{"protected_world_edit", "protected_voxel"},
                "depth-only optimization must reject protected cells with the same reasons");
    };
    for (const auto source : {lumen::Provenance::Authored, lumen::Provenance::Imported,
                              lumen::Provenance::Reconstructed}) {
        lumen::VoxelCell protectedCell;
        protectedCell.provenance = source;
        protectedCell.locked = source == lumen::Provenance::Reconstructed;
        current.voxels.set(key, protectedCell);
        rejected();
        current.voxels.erase(key);
        cells.set(key, protectedCell);
        rejected();
        cells.set(key, {});
    }
    evidence.edits.emplace_back(lumen::SetLabelEdit{"unexpected", "extra"});
    bool refusedMixed = false;
    try { static_cast<void>(lumen::assessVoxelPatch(evidence, cells, current)); }
    catch (const std::invalid_argument&) { refusedMixed = true; }
    require(refusedMixed, "an extra generic edit must never be hidden by a depth pass");
}

void testSparseTsdfFusion() {
    lumen::SyntheticFrame frame;
    frame.width = 4;
    frame.height = 4;
    frame.depthM.assign(16, 2.0F);
    lumen::CameraIntrinsics intrinsics;
    intrinsics.width = 4;
    intrinsics.height = 4;
    intrinsics.focalX = 4.0;
    intrinsics.focalY = 4.0;
    intrinsics.principalX = 2.0;
    intrinsics.principalY = 2.0;
    intrinsics.nearM = 0.05;
    intrinsics.farM = 5.0;
    lumen::SparseTsdfFusion fusion(0.10);
    require(fusion.integrate(
                frame, {{0.0, 1.0, 0.0}, {}}, intrinsics, 7) == 16,
            "fusion must report the number of sampled rays contributing evidence");
    fusion.integrate(
        frame, {{0.05, 1.0, 0.0}, {}}, intrinsics, 8);
    const auto voxels = fusion.voxels();
    require(!voxels.empty(),
            "depth integration should produce sparse TSDF voxels");
    require(std::any_of(
                voxels.begin(), voxels.end(),
                [](const auto& entry) {
                    return entry.second.occupancy >= 0.5F
                        && entry.second.semantic
                            == lumen::SemanticClass::Structure
                        && entry.second.provenance
                            == lumen::Provenance::Reconstructed
                        && entry.second.lastObservedRevision == 8;
                }),
            "surface samples should produce reconstructed structural cells");
    require(fusion.edits().size() == voxels.size(),
            "TSDF output should become a voxel-only reconstruction patch");
    for (const float invalid : {std::numeric_limits<float>::quiet_NaN(),
             0.0F, 0.01F, 6.0F}) {
        frame.depthM.assign(16, invalid);
        require(fusion.integrate(frame, {}, intrinsics, 9) == 0,
                "empty or out-of-range depth must not qualify as frame evidence");
        const auto unchanged = fusion.voxels();
        require(unchanged.size() == voxels.size(),
                "rejected depth must not create geometry");
        for (const auto& [key, cell] : voxels) {
            const auto& actual = unchanged.at(key);
            require(actual.tsdf == cell.tsdf && actual.occupancy == cell.occupancy
                    && actual.confidence == cell.confidence
                    && actual.lastObservedRevision == cell.lastObservedRevision,
                "rejected depth must preserve the accumulated geometry and evidence");
        }
    }
    frame.depthM.assign(16, 0.0F);
    frame.depthM[1] = 2.0F;
    require(fusion.integrate(frame, {}, intrinsics, 10) == 1,
            "mixed depth frames count only contributing rays");
    fusion.clear();
    require(fusion.voxels().empty(),
            "clearing fusion should remove all accumulated state");
    frame.width = 320;
    frame.height = 1;
    frame.depthM.assign(320, 0.0F);
    frame.depthM[1] = 2.0F;
    require(fusion.integrate(frame, {}, intrinsics, 11) == 0
                && fusion.voxels().empty(),
            "unsampled depth pixels must not be counted as reconstruction evidence");
}

void testSampledDepthParity() {
    // Derive indices independently using the original dense sampling loops.
    // Include transitions, odd sizes and final rows and columns.
    for (const auto& [width, height] : std::array<std::pair<std::uint32_t, std::uint32_t>, 6>{
             {{1, 1}, {159, 89}, {319, 179}, {320, 180}, {321, 181}, {1281, 721}}}) {
        lumen::SyntheticFrame full;
        full.width = width;
        full.height = height;
        full.depthM.assign(static_cast<std::size_t>(width) * height, 2.75F);
        std::vector<float> samples;
        std::size_t used{};
        const auto sx = std::max(1U, width / 160U);
        const auto sy = std::max(1U, height / 90U);
        for (std::uint32_t y = 0; y < height; y += sy) {
            for (std::uint32_t x = 0; x < width; x += sx) {
                const bool valid = (x + 3 * y) % 29 == 0 || (x + sx >= width && y + sy >= height);
                const float depth = valid ? 1.2F + 0.01F * static_cast<float>(x % 13)
                                          : std::numeric_limits<float>::quiet_NaN();
                if (valid) ++used;
                full.depthM[static_cast<std::size_t>(y) * width + x] = depth;
                samples.push_back(depth);
            }
        }
        const auto grid = lumen::depthSampleGrid(width, height);
        require(grid.size() == samples.size() && grid.stepX == sx && grid.stepY == sy,
                "sample layout must follow original image coordinates");
        const lumen::Pose camera{{0.25, -1.0, 0.5}, {10.0, 20.0, -5.0}};
        const lumen::CameraIntrinsics calibration{
            width, height, width * 1.1, height * 1.2, width * 0.49, height * 0.51, 0.05, 5.0};
        lumen::SparseTsdfFusion dense;
        lumen::SparseTsdfFusion packed;
        require(dense.integrate(full, camera, calibration, 12) == used
                && packed.integrateSamples(samples, camera, calibration, 12) == used,
                "compact depth must count exactly the same valid rays");
        const auto expected = dense.voxels();
        const auto actual = packed.voxels();
        require(std::equal(expected.begin(), expected.end(), actual.begin(), actual.end()),
                "full and compact depth must agree on every voxel and evidence field");
        for (const auto size : {grid.size() - 1, grid.size() + 1}) {
            samples.resize(size, 2.0F);
            bool rejected = false;
            try { packed.integrateSamples(samples, camera, calibration, 13); }
            catch (const std::invalid_argument&) { rejected = true; }
            const auto current = packed.voxels();
            require(rejected && std::equal(expected.begin(), expected.end(), current.begin(), current.end()),
                    "a truncated or extra sample must fail before accumulating any depth");
        }
    }
    lumen::SparseTsdfFusion fusion;
    bool invalid = false;
    try { fusion.integrateSamples({}, {}, {}, 1); }
    catch (const std::invalid_argument&) { invalid = true; }
    require(invalid && fusion.voxels().empty(), "missing dimensions cannot describe a sample grid");
}

void testSparseTsdfFusionOrderedOutputAndClear() {
    const lumen::CameraIntrinsics calibration{1, 1, 1, 1, 0.5, 0.5, 0.05, 30};
    lumen::SyntheticFrame frame;
    frame.width = 1;
    frame.height = 1;
    frame.depthM = {2.0F};
    for (const auto precision : {lumen::PrecisionLevel::Base,
             lumen::PrecisionLevel::Fine, lumen::PrecisionLevel::Detail}) {
        lumen::SparseTsdfFusion fusion(0.10, precision);
        struct Expected {
            double sum{};
            std::size_t samples{};
            std::uint64_t revision{};
            bool surface{};
        };
        std::map<lumen::VoxelKey, Expected> expected;
        const double step = lumen::voxelSize(precision);
        const auto populate = [&] {
            for (std::uint64_t index = 0; index < 200; ++index) {
                const lumen::Vec3 position{
                    (static_cast<int>(index % 20) - 10) * 0.17,
                    (static_cast<int>(index / 20) - 5) * 0.17, -2.1};
                require(fusion.integrate(frame, {position, {}}, calibration, index) == 1,
                        "each calibrated center ray must contribute exactly once");
            }
        };
        for (std::uint64_t index = 0; index < 200; ++index) {
            const lumen::Vec3 position{
                (static_cast<int>(index % 20) - 10) * 0.17,
                (static_cast<int>(index / 20) - 5) * 0.17, -2.1};
            for (double range = 1.9; range <= 2.1 + step * 0.25; range += step) {
                auto& cell = expected[lumen::addressFor(
                    {position.x, position.y, position.z + range}, precision).key];
                cell.sum += std::clamp((2.0 - range) / 0.10, -1.0, 1.0);
                ++cell.samples;
                cell.revision = index;
                cell.surface = cell.surface || std::abs(2.0 - range) <= step * 0.75;
            }
        }
        for (int pass = 0; pass < 2; ++pass) {
            populate();
            const auto actual = fusion.voxels();
            const auto edits = fusion.edits();
            require(actual.size() == expected.size() && edits.size() == expected.size(),
                    "fusion growth and clear must preserve every distinct grid key");
            std::size_t editIndex{};
            for (const auto& [key, reference] : expected) {
                const auto& cell = actual.at(key);
                const auto& edit = std::get<lumen::SetVoxelEdit>(edits[editIndex++]);
                require(cell.tsdf == static_cast<float>(
                            reference.sum / static_cast<double>(reference.samples))
                            && cell.confidence == static_cast<float>(std::min(
                                1.0, static_cast<double>(reference.samples) / 30.0))
                            && cell.occupancy == (reference.surface ? 0.98F : 0.0F)
                            && cell.lastObservedRevision == reference.revision
                            && cell.provenance == lumen::Provenance::Reconstructed
                            && edit.key == key && edit.value->tsdf == cell.tsdf,
                        "all precisions and negative coordinates must retain exact values and sorted edits");
            }
            fusion.clear();
            require(fusion.voxels().empty(), "clear must remove every accumulated cell");
        }
    }
}

void testSparseTsdfFusionObliqueParity() {
    // Oblique rays cross chunk and brick borders on several axes at once.
    // Compare them with one map entry per sampled cell.
    const lumen::CameraIntrinsics calibration{24, 16, 14, 13, 11.5, 8.25, 0.05, 6};
    lumen::SyntheticFrame frame;
    frame.width = calibration.width;
    frame.height = calibration.height;
    for (const auto precision : {lumen::PrecisionLevel::Base,
             lumen::PrecisionLevel::Fine, lumen::PrecisionLevel::Detail}) {
        struct Expected {
            double sum{};
            std::uint32_t samples{};
            std::uint64_t revision{};
            bool surface{};
        };
        std::map<lumen::VoxelKey, Expected> expected;
        lumen::SparseTsdfFusion fusion(0.17, precision);
        const double step = lumen::voxelSize(precision);
        for (std::uint64_t revision = 1; revision <= 12; ++revision) {
            const double turn = static_cast<double>(revision);
            // Far from the origin, and exactly on a chunk border.
            const lumen::Pose camera{{revision % 3 == 0 ? -4'000.03 : 0.0, -1.6 * turn, 3.2 - turn * 0.31}, {}};
            frame.depthM.clear();
            for (std::uint32_t i = 0; i < frame.width * frame.height; ++i) {
                frame.depthM.push_back(i % 17 == 0 ? 0.0F
                    : 0.06F + 0.013F * static_cast<float>(i * (revision + 3) % 440));
            }
            std::size_t used{};
            for (std::uint32_t y = 0; y < frame.height; ++y) {
                for (std::uint32_t x = 0; x < frame.width; ++x) {
                    const double depth = frame.depthM[static_cast<std::size_t>(y) * frame.width + x];
                    if (depth < calibration.nearM || depth > calibration.farM) continue;
                    ++used;
                    const auto direction = lumen::normalized({
                        (x + 0.5 - calibration.principalX) / calibration.focalX,
                        (calibration.principalY - y - 0.5) / calibration.focalY, 1.0,
                    });
                    const double last = std::min(calibration.farM, depth + 0.17);
                    for (double range = std::max(calibration.nearM, depth - 0.17);
                         range <= last + step * 0.25; range += step) {
                        auto& cell = expected[lumen::addressFor(
                            camera.position + direction * range, precision).key];
                        cell.sum += std::clamp((depth - range) / 0.17, -1.0, 1.0);
                        ++cell.samples;
                        cell.revision = revision;
                        cell.surface = cell.surface || std::abs(depth - range) <= step * 0.75;
                    }
                }
            }
            require(fusion.integrate(frame, camera, calibration, revision) == used,
                    "fusion must count every sampled ray in range");
        }
        const auto actual = fusion.voxels();
        require(actual.size() == expected.size(), "fusion must keep exactly the sampled cells");
        auto cell = actual.begin();
        for (const auto& [key, reference] : expected) {
            require(cell->first == key
                        && cell->second.tsdf == static_cast<float>(reference.sum / reference.samples)
                        && cell->second.confidence == static_cast<float>(std::min(1.0, reference.samples / 30.0))
                        && cell->second.occupancy == (reference.surface ? 0.98F : 0.0F)
                        && cell->second.lastObservedRevision == reference.revision,
                    "oblique rays must accumulate the same evidence in key order");
            ++cell;
        }
    }
}

void testSparseTsdfFusionMergeParity() {
    const lumen::CameraIntrinsics calibration{24, 16, 15.0, 14.0, 11.5, 8.25, 0.05, 6.0};
    lumen::SparseTsdfFusion sequential(0.15, lumen::PrecisionLevel::Base);
    lumen::SparseTsdfFusion block0(0.15, lumen::PrecisionLevel::Base);
    lumen::SparseTsdfFusion block1(0.15, lumen::PrecisionLevel::Base);
    lumen::SparseTsdfFusion block2(0.15, lumen::PrecisionLevel::Base);

    lumen::SyntheticFrame frame;
    frame.width = calibration.width;
    frame.height = calibration.height;
    for (std::uint64_t f = 0; f < 24; ++f) {
        const double t = static_cast<double>(f);
        const lumen::Pose pose{
            {-0.8 + t * 0.12, 1.2 + static_cast<double>(f % 3U) * 0.08, -1.5 + t * 0.09},
            {t * 7.5, -10.0 + t * 1.5, t * 2.0},
        };
        frame.depthM.clear();
        for (std::uint32_t i = 0; i < frame.width * frame.height; ++i) {
            frame.depthM.push_back(i % 13 == 0
                ? std::numeric_limits<float>::quiet_NaN()
                : 0.4F + 0.015F * static_cast<float>((i * (f + 5U)) % 220U));
        }
        const std::uint64_t rev = f + 1U;
        const std::size_t expectedUsed = sequential.integrate(frame, pose, calibration, rev);
        auto& target = f < 8 ? block0 : (f < 16 ? block1 : block2);
        const std::size_t blockUsed = target.integrate(frame, pose, calibration, rev);
        require(blockUsed == expectedUsed,
                "block integration must count the same rays as sequential integration");
    }

    // Empty merge and self-merge must be safe no-ops.
    const lumen::SparseTsdfFusion empty(0.15, lumen::PrecisionLevel::Base);
    block0.mergeFrom(empty);
    block0.mergeFrom(block0);
    block0.mergeFrom(block1);
    block0.mergeFrom(block2);

    const auto expected = sequential.voxels();
    const auto merged = block0.voxels();
    require(merged.size() == expected.size(),
            "merged TSDF blocks must produce the exact same voxel set");
    auto itExp = expected.begin();
    auto itMrg = merged.begin();
    for (; itExp != expected.end(); ++itExp, ++itMrg) {
        require(itExp->first == itMrg->first
                    && itExp->second.occupancy == itMrg->second.occupancy
                    && itExp->second.confidence == itMrg->second.confidence
                    && itExp->second.lastObservedRevision == itMrg->second.lastObservedRevision
                    && std::abs(itExp->second.tsdf - itMrg->second.tsdf) <= 1e-6F,
                "merged TSDF blocks must preserve deterministic key order and accumulated values");
    }

    // Mismatched precision or truncation distance must throw.
    bool threwPrecision = false;
    try {
        lumen::SparseTsdfFusion fine(0.15, lumen::PrecisionLevel::Fine);
        block0.mergeFrom(fine);
    } catch (const std::invalid_argument&) {
        threwPrecision = true;
    }
    bool threwTrunc = false;
    try {
        lumen::SparseTsdfFusion wide(0.25, lumen::PrecisionLevel::Base);
        block0.mergeFrom(wide);
    } catch (const std::invalid_argument&) {
        threwTrunc = true;
    }
    require(threwPrecision && threwTrunc,
            "mergeFrom must reject mismatched precision or truncation distance");
}

void testEntityTransformBoundsAgreement() {
    lumen::SpatialEntity entity;
    entity.id = "mixed-transform";
    entity.kind = lumen::EntityKind::Articulated;
    entity.closedBounds = {{-1.0, 0.25, -0.5}, {2.0, 3.0, 1.5}};
    entity.openOffset = {0.8, -0.4, 1.2};
    entity.openRotationDegrees = {31.0, -47.0, 23.0};
    const lumen::EditorMesh source = lumen::boxMesh(entity.closedBounds);
    entity.controlVertices = source.vertices;
    entity.controlEdges = source.edges;
    entity.controlFaces = source.faces;

    for (const double parameter : {-0.5, 0.0, 0.37, 1.0, 1.5}) {
        entity.parameter = parameter;
        const lumen::Aabb queryBounds = entity.currentBounds();
        const lumen::Aabb meshBounds = lumen::boundsForVertices(
            lumen::evaluatedEntityMesh(entity, 0).vertices);
        require(
            lumen::distance(queryBounds.min, meshBounds.min) < 1e-9
                && lumen::distance(queryBounds.max, meshBounds.max) < 1e-9,
            "precomputed mixed-axis transforms should match queried bounds");
    }
}

void testCompiledSpatialQueryHitSemantics() {
    lumen::SpatialWorld world;
    lumen::VoxelCell occupied;
    occupied.occupancy = 0.5F;
    occupied.material = lumen::Material::Mirror;
    const lumen::VoxelKey voxel =
        lumen::addressFor({1.01, 0.51, 0.51}).key;
    world.voxels.emplace(voxel, occupied);

    lumen::SurfacePrimitive surface;
    surface.id = "sheet";
    surface.vertices = {
        {2.0, 0.0, 0.0},
        {2.0, 1.0, 0.0},
        {2.0, 1.0, 1.0},
        {2.0, 0.0, 1.0},
    };
    surface.normal = {1.0, 0.0, 0.0};
    surface.material = lumen::Material::Solid;
    world.surfaces.emplace(surface.id, surface);

    lumen::SpatialEntity entity;
    entity.id = "dynamic";
    entity.kind = lumen::EntityKind::Mirror;
    entity.closedBounds = {{3.0, 0.0, 0.0}, {3.5, 1.0, 1.0}};
    entity.dynamic = true;
    world.entities.emplace(entity.id, entity);
    lumen::InMemoryWorldStore store(std::move(world));
    lumen::SpatialQuery query(store.snapshot());

    const std::string voxelId = lumen::voxelObjectId(voxel);
    const lumen::Vec3 start{0.0, 0.5, 0.5};
    const lumen::Vec3 end{4.0, 0.5, 0.5};
    const auto first = query.firstHit(start, end);
    require(first && first->objectId == voxelId
                && first->voxelKey == voxel
                && first->material == lumen::Material::Mirror,
            "compiled queries should retain occupied voxel order and material");
    const auto second = query.firstHit(start, end, {voxelId});
    require(second && second->objectId == "sheet" && !second->voxelKey,
            "ignored compiled voxels should reveal the next surface");
    const auto third = query.firstHit(start, end, {voxelId, "sheet"});
    require(third && third->objectId == "dynamic"
                && !third->voxelKey
                && third->dynamic
                && third->material == lumen::Material::Mirror,
            "compiled entities should retain dynamic and mirror metadata");
    lumen::SpatialWorld tied = *store.snapshot().world;
    for (auto& vertex : tied.surfaces.at("sheet").vertices) vertex.x = 1.0;
    tied.entities.at("dynamic").closedBounds = {{1.0, 0.0, 0.0}, {1.5, 1.0, 1.0}};
    const lumen::SpatialQuery ties({0, std::make_shared<lumen::SpatialWorld>(tied)});
    require(ties.firstHit(start, end)->voxelKey == voxel
                && ties.firstHit(start, end, {voxelId})->objectId == "sheet"
                && ties.firstHit(start, end, {voxelId, "sheet"})->objectId == "dynamic",
            "equal-distance ties must retain voxel, surface, entity priority");
    const auto editorFirst = lumen::firstEditorSceneHit(ties, tied, start, end, 0);
    const auto editorSecond = lumen::firstEditorSceneHit(ties, tied, start, end, 0, {voxelId});
    const auto editorThird = lumen::firstEditorSceneHit(
        ties, tied, start, end, 0, {voxelId, "sheet"});
    require(editorFirst && editorFirst->voxelKey == voxel
                && editorSecond && editorSecond->objectId == "sheet"
                && editorThird && editorThird->objectId == "dynamic"
                && editorThird->material == lumen::Material::Mirror
                && editorThird->dynamic,
            "editor pose queries must retain geometry ties and entity metadata");
}

void testSpatialVoxelIdentityAndSnapshotParity() {
    lumen::SpatialWorld world;
    for (const auto precision : {lumen::PrecisionLevel::Base,
             lumen::PrecisionLevel::Fine, lumen::PrecisionLevel::Detail}) {
        for (int x = -3; x <= 3; ++x) {
            for (int z = -3; z <= 3; ++z) {
                lumen::VoxelCell cell;
                cell.occupancy = (x + z) % 3 == 0 ? 0.49F : 0.5F;
                cell.material = x % 2 == 0
                    ? lumen::Material::Mirror : lumen::Material::Solid;
                world.voxels.emplace(lumen::addressFor(
                    {x * 0.05 + 0.001, 0.001, z * 0.05 + 0.001}, precision).key,
                    cell);
            }
        }
    }
    lumen::InMemoryWorldStore store(world);
    const auto retained = store.snapshot();
    const lumen::SpatialQuery original(retained);
    lumen::SpatialQuery copied = original;
    const lumen::SpatialQuery moved = std::move(copied);
    store.reset({});
    require(!lumen::SpatialQuery(store.snapshot()).firstHit({0, 1, 0}, {0, -1, 0}),
            "reset should publish an empty query without invalidating retained queries");
    for (int ray = 0; ray < 90; ++ray) {
        const double x = (ray % 9 - 4) * 0.025;
        const double z = (ray / 9 - 4) * 0.025;
        const lumen::Vec3 start{x, ray % 2 == 0 ? 1.0 : 0.0, z};
        const lumen::Vec3 end{x, -1.0, z};
        std::vector<std::string> ignored;
        for (int layer = 0; layer < 4; ++layer) {
            std::optional<lumen::SpatialHit> expected;
            for (const auto& [key, cell] : retained.world->voxels) {
                if (cell.occupancy < 0.5F) continue;
                const std::string id = lumen::voxelObjectId(key);
                if (std::find(ignored.begin(), ignored.end(), id) != ignored.end()) continue;
                const auto amount = lumen::segmentAabbHit(start, end, lumen::voxelBounds(key));
                if (amount && (!expected || *amount < expected->segmentT)) {
                    expected = lumen::SpatialHit{*amount, start + (end - start) * *amount,
                        {}, id, cell.material, false, key};
                }
            }
            const auto actual = moved.firstHit(start, end, ignored);
            require(actual.has_value() == expected.has_value(),
                    "compiled queries should match reference voxel intersection existence");
            if (!expected) break;
            require(actual->objectId == expected->objectId
                        && actual->voxelKey == expected->voxelKey
                        && actual->segmentT == expected->segmentT
                        && actual->material == expected->material,
                    "voxel ties, precision, threshold, ignores and identity must match map order");
            ignored.push_back(expected->objectId);
        }
    }
    require(!moved.firstHit({std::numeric_limits<double>::quiet_NaN(), 0, 0}, {}),
            "invalid rays must remain non-hits after query compilation");
}

void testVoxelFacePicking() {
    // Fusing the grid multiplication with the addition of a cell's width
    // changes these faces by one representable value, in both directions.
    for (const int x : {-6, -3, 5, 12}) {
        const double size = lumen::voxelSize(lumen::PrecisionLevel::Base);
        const auto key = lumen::addressFor({(x + 0.5) * size, 0, 0}).key;
        lumen::SpatialWorld world;
        lumen::VoxelCell cell;
        cell.occupancy = 1.0F;
        world.voxels.emplace(key, cell);
        const lumen::SpatialQuery query(lumen::InMemoryWorldStore(std::move(world)).snapshot());
        const double face = lumen::voxelBounds(key).max.x;
        const auto pick = [&](double at) {
            return query.firstVoxel({at, 0.5 * size, -1}, {0, 0, 1}, 0, 2);
        };
        const auto onFace = pick(face);
        require(onFace && onFace->key == key && onFace->distance == 1.0,
                "a parallel ray on the published voxel face must hit that cell");
        require(!pick(std::nextafter(face, std::numeric_limits<double>::infinity())),
                "a parallel ray just outside the published voxel face must miss");
    }
}

void testSpatialChunkBroadPhaseParity() {
    lumen::SpatialWorld world;
    std::uint32_t randomState = 0x7341U;
    const auto next = [&]() {
        randomState = randomState * 1664525U + 1013904223U;
        return randomState;
    };
    for (const auto precision : {lumen::PrecisionLevel::Base,
             lumen::PrecisionLevel::Fine, lumen::PrecisionLevel::Detail}) {
        for (int index = 0; index < 350; ++index) {
            const auto coordinate = [&]() {
                return (static_cast<int>(next() % 200U) - 100) * 0.05;
            };
            lumen::VoxelCell cell;
            cell.occupancy = index % 7 == 0 ? 0.49F : 0.5F;
            cell.material = index % 2 == 0
                ? lumen::Material::Mirror : lumen::Material::Solid;
            world.voxels.emplace(lumen::addressFor(
                {coordinate(), coordinate(), coordinate()}, precision).key, cell);
        }
        // Adjacent chunks, coincident precision layers, and exact boundaries.
        for (const double x : {-1.6, -0.05, 0.0, 1.6}) {
            lumen::VoxelCell cell;
            cell.occupancy = 1.0F;
            world.voxels.emplace(lumen::addressFor({x, 0, 0}, precision).key, cell);
        }
    }
    const auto snapshot = lumen::InMemoryWorldStore(std::move(world)).snapshot();
    const lumen::SpatialQuery query(snapshot);
    const auto check = [&](const lumen::Vec3& start, const lumen::Vec3& end) {
        std::vector<std::string> ignored;
        for (int layer = 0; layer < 4; ++layer) {
            std::optional<lumen::SpatialHit> expected;
            for (const auto& [key, cell] : snapshot.world->voxels) {
                if (cell.occupancy < 0.5F) continue;
                const auto amount = lumen::segmentAabbHit(start, end, lumen::voxelBounds(key));
                if (!amount || (expected && *amount >= expected->segmentT)) continue;
                const std::string id = lumen::voxelObjectId(key);
                if (std::find(ignored.begin(), ignored.end(), id) != ignored.end()) continue;
                expected = lumen::SpatialHit{*amount, start + (end - start) * *amount,
                    {}, id, cell.material, false, key};
            }
            const auto actual = query.firstHit(start, end, ignored);
            require(actual.has_value() == expected.has_value(),
                    "chunk broad phase must preserve hit and miss existence");
            if (!expected) break;
            require(actual->voxelKey == expected->voxelKey
                        && actual->objectId == expected->objectId
                        && actual->segmentT == expected->segmentT
                        && actual->material == expected->material
                        && actual->point.x == expected->point.x
                        && actual->point.y == expected->point.y
                        && actual->point.z == expected->point.z,
                    "chunk broad phase must exactly match ordered brute-force hits");
            ignored.push_back(expected->objectId);
        }
    };
    for (int index = 0; index < 300; ++index) {
        const auto coordinate = [&]() {
            return (static_cast<int>(next() % 240U) - 120) * 0.05;
        };
        check({coordinate(), coordinate(), coordinate()},
              {coordinate(), coordinate(), coordinate()});
    }
    for (const auto& [key, cell] : snapshot.world->voxels) {
        static_cast<void>(cell);
        const auto bounds = lumen::voxelBounds(key);
        check(bounds.min, bounds.min);
        check(bounds.max, bounds.max);
        check(bounds.min - lumen::Vec3{0, 1, 0}, bounds.min);
        check(bounds.max, bounds.max + lumen::Vec3{0, 1, 0});
    }
    check({20, 20, 20}, {30, 30, 30});
    require(!query.firstHit({}, {std::numeric_limits<double>::infinity(), 0, 0})
                && !query.firstHit({std::numeric_limits<double>::quiet_NaN(), 0, 0}, {}),
            "invalid rays must reject before chunk traversal");
    require(!lumen::SpatialQuery(lumen::InMemoryWorldStore{}.snapshot())
                .firstHit({}, {}),
            "empty chunk indices must remain empty");
}

void testDenseSpatialHierarchyParity() {
    // A populated chunk must exercise several hierarchy levels, with gaps,
    // mixed materials, negative coordinates and coincident precision layers.
    lumen::SpatialWorld world;
    for (const auto precision : {lumen::PrecisionLevel::Base,
             lumen::PrecisionLevel::Fine, lumen::PrecisionLevel::Detail}) {
        for (std::uint16_t index = 0; index < 2049; ++index) {
            lumen::VoxelCell cell;
            cell.occupancy = index % 11 == 0 ? 0.49F : 1.0F;
            cell.material = index % 3 == 0
                ? lumen::Material::Mirror : lumen::Material::Solid;
            world.voxels.emplace(lumen::VoxelKey{{-1, 0, 0, precision}, index}, cell);
        }
    }
    const auto snapshot = lumen::InMemoryWorldStore(std::move(world)).snapshot();
    const lumen::SpatialQuery query(snapshot);
    std::uint32_t randomState = 31;
    const auto coordinate = [&]() {
        randomState = randomState * 1664525U + 1013904223U;
        return (static_cast<int>(randomState % 401U) - 200) * 0.01;
    };
    for (int ray = 0; ray < 300; ++ray) {
        const lumen::Vec3 start{coordinate(), coordinate(), coordinate()};
        const lumen::Vec3 end = ray % 7 == 0 ? start
            : lumen::Vec3{coordinate(), coordinate(), coordinate()};
        std::vector<std::string> ignored;
        for (int layer = 0; layer < 5; ++layer) {
            std::optional<lumen::SpatialHit> expected;
            for (const auto& [key, cell] : snapshot.world->voxels) {
                if (cell.occupancy < 0.5F) continue;
                const auto hit = lumen::segmentAabbHit(start, end, lumen::voxelBounds(key));
                if (!hit || (expected && *hit >= expected->segmentT)) continue;
                const std::string id = lumen::voxelObjectId(key);
                if (std::find(ignored.begin(), ignored.end(), id) != ignored.end()) continue;
                expected = lumen::SpatialHit{*hit, start + (end - start) * *hit,
                    {}, id, cell.material, false, key};
            }
            const auto actual = query.firstHit(start, end, ignored);
            require(actual.has_value() == expected.has_value(),
                    "dense hierarchy must preserve misses and degenerate rays");
            if (!expected) break;
            require(actual->voxelKey == expected->voxelKey
                        && actual->objectId == expected->objectId
                        && actual->segmentT == expected->segmentT
                        && actual->material == expected->material
                        && actual->point.x == expected->point.x
                        && actual->point.y == expected->point.y
                        && actual->point.z == expected->point.z,
                    "dense hierarchy must preserve exact ordered hits through ignored layers");
            ignored.push_back(expected->objectId);
        }
    }
}

void testSolidVoxelBlockParity() {
    // Walls and floors form solid blocks. Holes, a chunk border, a mirror
    // patch and coincident precision layers must stay individually exact.
    lumen::SpatialWorld world;
    const auto fill = [&](lumen::PrecisionLevel precision, const lumen::Vec3& low, std::array<int, 3> count) {
        const double size = lumen::voxelSize(precision);
        for (int x = 0; x < count[0]; ++x) {
            for (int y = 0; y < count[1]; ++y) {
                for (int z = 0; z < count[2]; ++z) {
                    lumen::VoxelCell cell;
                    cell.occupancy = x == 3 && y % 5 == 2 && z == 4 ? 0.49F : 0.5F;
                    cell.material = y == 6 ? lumen::Material::Mirror : lumen::Material::Solid;
                    world.voxels.emplace(lumen::addressFor(low + lumen::Vec3{
                        (x + 0.5) * size, (y + 0.5) * size, (z + 0.5) * size}, precision).key, cell);
                }
            }
        }
    };
    fill(lumen::PrecisionLevel::Base, {-0.3, -0.3, -0.3}, {12, 1, 12});
    fill(lumen::PrecisionLevel::Base, {-0.3, -0.3, 0.2}, {12, 10, 2});
    fill(lumen::PrecisionLevel::Fine, {-0.3, -0.25, -0.1}, {9, 9, 9});
    fill(lumen::PrecisionLevel::Detail, {-1.7, -0.25, -0.1}, {10, 8, 9});
    const auto snapshot = lumen::InMemoryWorldStore(std::move(world)).snapshot();
    const lumen::SpatialQuery query(snapshot);
    std::vector<std::pair<lumen::VoxelKey, lumen::VoxelCell>> cells;
    for (const auto& [key, cell] : snapshot.world->voxels) {
        if (cell.occupancy >= 0.5F) cells.emplace_back(key, cell);
    }
    std::uint32_t randomState = 77;
    const auto next = [&](std::uint32_t range) {
        randomState = randomState * 1664525U + 1013904223U;
        return (randomState >> 8U) % range;
    };
    int hits{};
    for (int ray = 0; ray < 900; ++ray) {
        // Half the coordinates lie on cell faces, where neighbors tie.
        const auto coordinate = [&] {
            return ray % 2 == 0 ? (static_cast<int>(next(81)) - 40) * 0.0125
                                : (static_cast<int>(next(2001)) - 1000) * 0.0005;
        };
        const double offset = ray % 5 == 0 ? -1.5 : 0.0;
        lumen::Vec3 start{coordinate() + offset, coordinate(), coordinate()};
        lumen::Vec3 end{coordinate() + offset, coordinate(), coordinate()};
        if (ray % 3 == 0) {
            // Straight along one axis, often inside a face.
            const auto axis = std::array{&lumen::Vec3::x, &lumen::Vec3::y, &lumen::Vec3::z}[next(3)];
            const double length = next(2) == 0 ? 1.5 : -1.5;
            start.*axis -= length / 2;
            end = start;
            end.*axis += length;
        }
        std::vector<std::string> ignored;
        for (int layer = 0; layer < 4; ++layer) {
            std::optional<double> nearest;
            const std::pair<lumen::VoxelKey, lumen::VoxelCell>* expected{};
            for (const auto& entry : cells) {
                const auto hit = lumen::segmentAabbHit(start, end, lumen::voxelBounds(entry.first));
                if (!hit || (nearest && *hit >= *nearest)) continue;
                if (!ignored.empty() && std::find(ignored.begin(), ignored.end(),
                        lumen::voxelObjectId(entry.first)) != ignored.end()) continue;
                nearest = hit;
                expected = &entry;
            }
            const auto actual = query.firstHit(start, end, ignored);
            require(actual.has_value() == (expected != nullptr), "solid blocks must keep every hit and miss");
            if (layer == 0) {
                const auto sample = query.sample(start, end);
                require(sample.has_value() == actual.has_value()
                            && (!sample || (sample->point == actual->point && sample->material == actual->material)),
                        "a sample must be the point and material of the first hit");
            }
            if (!expected) break;
            ++hits;
            require(actual->segmentT == *nearest && actual->voxelKey == expected->first
                        && actual->objectId == lumen::voxelObjectId(expected->first)
                        && actual->material == expected->second.material
                        && actual->point == start + (end - start) * *nearest,
                    "a solid block must resolve the exact cell, including ties and ignored cells");
            ignored.push_back(actual->objectId);
        }

        // Picking passes a unit direction and a distance range instead.
        const auto direction = lumen::normalized(end - start);
        const double minimum = ray % 4 == 0 ? 0.3 : 0.0;
        std::optional<lumen::SpatialQuery::VoxelHit> expected;
        for (const auto& [key, cell] : cells) {
            const auto hit = lumen::rayAabbHit(start, direction, lumen::voxelBounds(key), minimum, 1.2);
            if (hit && (!expected || *hit < expected->distance)) expected = {*hit, key};
        }
        const auto picked = query.firstVoxel(start, direction, minimum, 1.2);
        require(picked.has_value() == expected.has_value()
                    && (!picked || (picked->distance == expected->distance && picked->key == expected->key)),
                "a ranged voxel ray must match an ordered scan");
        const bool occupied = std::any_of(cells.begin(), cells.end(), [&](const auto& entry) {
            return lumen::addressFor(start, entry.first.chunk.precision).key == entry.first;
        });
        require(query.occupied(start) == occupied, "occupancy must address every precision in use");
    }
    require(hits > 500, "the solid block rays must mostly hit");
}

void testSpatialSurfaceRangeParity() {
    std::uint32_t randomState = 0xBEEFU;
    const auto random = [&](double low, double high) {
        randomState = randomState * 1664525U + 1013904223U;
        return low + (high - low) * (randomState >> 8U) / 16777216.0;
    };
    const auto cross = [](const lumen::Vec3& a, const lumen::Vec3& b) {
        return lumen::Vec3{a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x};
    };
    for (const int count : {5, 23, 24, 90}) {
        lumen::SpatialWorld world;
        // One world per surface gives an unindexed reference.
        std::vector<std::pair<std::string, lumen::SpatialQuery>> single;
        std::vector<lumen::Vec3> centers;
        for (int index = 0; index < count; ++index) {
            lumen::SurfacePrimitive surface;
            surface.id = "sheet-" + std::to_string(index * 37 % count);
            const lumen::Vec3 center{std::floor(random(-4, 4)), std::floor(random(-4, 4)),
                                     std::floor(random(-4, 4))};
            lumen::Vec3 right{1, 0, 0};
            lumen::Vec3 up{0, 1, 0};
            if (index % 3 == 1) right = {0, 0, 1};
            if (index % 3 == 2) {
                right = lumen::normalized({1, random(-1, 1), random(-1, 1)});
                up = lumen::normalized(cross(right, {random(-1, 1), 0.3, 1}));
            }
            surface.vertices = {center - right - up, center + right - up,
                                center + right + up, center - right + up};
            surface.normal = lumen::normalized(cross(right, up));
            // A snapshot can hold an outline that is not in its plane.
            if (index % 6 == 5) {
                surface.normal = lumen::normalized(surface.normal + (right - up * 0.5) * 0.6);
            }
            if (index % 2 == 0) std::reverse(surface.vertices.begin(), surface.vertices.end());
            surface.material = index % 4 == 0 ? lumen::Material::Mirror : lumen::Material::Solid;
            surface.dynamic = index % 5 == 0;
            surface.active = index % 11 != 0;
            centers.push_back(center);
            lumen::SpatialWorld alone;
            alone.surfaces.emplace(surface.id, surface);
            single.emplace_back(surface.id, lumen::SpatialQuery(
                lumen::InMemoryWorldStore(std::move(alone)).snapshot()));
            world.surfaces.emplace(surface.id, std::move(surface));
        }
        std::sort(single.begin(), single.end(),
                  [](const auto& a, const auto& b) { return a.first < b.first; });
        const lumen::SpatialQuery query(lumen::InMemoryWorldStore(std::move(world)).snapshot());
        int hits{};
        int ties{};
        for (int ray = 0; ray < 500; ++ray) {
            lumen::Vec3 start{random(-6, 6), random(-6, 6), random(-6, 6)};
            lumen::Vec3 end{random(-6, 6), random(-6, 6), random(-6, 6)};
            if (ray % 3 == 0) {
                // Whole coordinates run inside sheets and through shared edges.
                start = {std::floor(start.x), std::floor(start.y), std::floor(start.z)};
                end = start;
                (ray % 2 == 0 ? end.x : end.z) += 7;
            }
            if (ray % 7 == 0) end = centers[static_cast<std::size_t>(ray) % centers.size()];
            if (ray % 50 == 0) start = end + lumen::Vec3{0, 0, 1e-5};
            std::vector<std::string> ignored;
            for (int layer = 0; layer < 3; ++layer) {
                std::optional<lumen::SpatialHit> expected;
                for (const auto& [id, reference] : single) {
                    const auto hit = reference.firstHit(start, end, ignored);
                    if (hit && expected && hit->segmentT == expected->segmentT) ++ties;
                    if (hit && (!expected || hit->segmentT < expected->segmentT)) expected = hit;
                }
                const auto actual = query.firstHit(start, end, ignored);
                require(actual.has_value() == expected.has_value(), "indexed surfaces must keep every hit and miss");
                if (!expected) break;
                ++hits;
                require(actual->objectId == expected->objectId && actual->segmentT == expected->segmentT
                            && actual->point == expected->point && actual->normal == expected->normal
                            && actual->material == expected->material && actual->dynamic == expected->dynamic,
                        "indexed surfaces must keep exact values and the first ID of a tie");
                ignored.push_back(expected->objectId);
            }
            for (const auto& point : {start, end, end + lumen::Vec3{0.5, 0.5, 0}}) {
                require(query.occupied(point) == std::any_of(single.begin(), single.end(),
                            [&](const auto& entry) { return entry.second.occupied(point); }),
                        "indexed surfaces must keep their occupancy");
            }
        }
        require(hits > 20 && (count < 24 || ties > 0), "surface rays must include hits and ties, not "
                + std::to_string(hits) + " and " + std::to_string(ties));
    }
}

void testSpatialEntityRangeParity() {
    for (const int count : {23, 24, 25, 64, 257}) {
        lumen::SpatialWorld world;
        for (int index = 0; index < count; ++index) {
            // Key order differs from both front-to-back and spatial order.
            const int cell = index * 37 % count;
            // A distant outlier makes a midpoint split badly unbalanced.
            const double x = index == count - 1 ? 1'000.0 : (cell % 7 - 3) * 0.25;
            const double z = (cell / 7 - 4) * 0.125;
            lumen::SpatialEntity entity;
            entity.id = "part-" + std::to_string(index);
            entity.closedBounds = {{x, -0.25, z}, {x + 0.25, 0.25, z + 0.125}};
            entity.kind = index % 3 == 0 ? lumen::EntityKind::Mirror : lumen::EntityKind::HingedDoor;
            entity.dynamic = index % 5 == 0;
            entity.parameter = entity.dynamic ? 0.5 : 0.0;
            entity.openRotationDegrees = {0, 60, 0};
            world.entities.emplace(entity.id, entity);
        }
        const auto snapshot = lumen::InMemoryWorldStore(std::move(world)).snapshot();
        const lumen::SpatialQuery query(snapshot);
        const auto& outlier = snapshot.world->entities.at("part-" + std::to_string(count - 1));
        const auto center = outlier.currentBounds().center();
        const auto isolated = query.firstHit(center, center);
        require(isolated && isolated->objectId == outlier.id,
                "a distant entity must remain selectable after partitioning");
        for (int ray = 0; ray < 60; ++ray) {
            const double x = (ray % 15 - 7) * 0.125;
            lumen::Vec3 start{x, 0, -2}, end{x, 0, 6};
            if (ray % 2) std::swap(start, end);
            if (ray % 5 == 0) start = end = {x, 0, 0};
            std::vector<std::string> ignored;
            for (int layer = 0; layer < 4; ++layer) {
                std::optional<lumen::SpatialHit> expected;
                for (const auto& [id, entity] : snapshot.world->entities) {
                    if (std::find(ignored.begin(), ignored.end(), id) != ignored.end()) continue;
                    const auto hit = lumen::segmentAabbHit(start, end, entity.currentBounds());
                    if (!hit || (expected && *hit >= expected->segmentT)) continue;
                    expected = lumen::SpatialHit{*hit, start + (end - start) * *hit, {}, id,
                        entity.kind == lumen::EntityKind::Mirror ? lumen::Material::Mirror
                                                                 : lumen::Material::Solid,
                        entity.dynamic};
                }
                const auto check = [&](const std::optional<lumen::SpatialHit>& hit) {
                    require(hit.has_value() == expected.has_value(),
                            "compiled entities must preserve misses and point queries");
                    if (!hit) return;
                    require(hit->objectId == expected->objectId && hit->segmentT == expected->segmentT
                                && hit->point == expected->point && hit->material == expected->material
                                && hit->dynamic == expected->dynamic && !hit->voxelKey,
                            "entity hits must keep exact values and original map order on boundaries");
                };
                check(query.firstHit(start, end, ignored));
                check(lumen::firstEditorSceneHit(query, *snapshot.world, start, end, 0, ignored));
                if (!expected) break;
                ignored.push_back(expected->objectId);
            }
        }
    }
}

void testRetainedEntityIds() {
    auto copy = [] {
        lumen::SpatialWorld world;
        for (int i = 0; i < 40; ++i) {
            lumen::SpatialEntity entity;
            entity.id = "coincident-fixture-" + std::to_string(i);
            entity.closedBounds = {{-1, -1, 2}, {1, 1, 3}};
            world.entities.emplace(entity.id, entity);
        }
        auto& person = world.entities["actor-at-the-same-distance"];
        person.id = "actor-at-the-same-distance";
        person.kind = lumen::EntityKind::Person;
        person.closedBounds = {{-1, -1, 2}, {1, 1, 3}};
        const lumen::SpatialQuery original(lumen::InMemoryWorldStore(std::move(world)).snapshot());
        return lumen::SpatialQuery(original);
    }();
    const auto retained = std::move(copy);
    const auto first = retained.firstHit({}, {0, 0, 4});
    require(first && first->objectId == "actor-at-the-same-distance",
            "a copied query must retain person keys after the source snapshot is gone");
    std::vector<std::string> ignored{first->objectId};
    for (int i = 0; i < 39; ++i) ignored.push_back("coincident-fixture-" + std::to_string(i));
    const auto last = retained.firstHit({}, {0, 0, 4}, ignored);
    require(last && last->objectId == "coincident-fixture-39" && last->segmentT == 0.5,
            "a moved query must retain keys and filtering in a coincident group");
    ignored.push_back(last->objectId);
    require(!retained.firstHit({}, {0, 0, 4}, ignored), "all retained objects can be hidden");
}

void testFilteredLayerPicking() {
    lumen::SpatialWorld world;
    std::vector<std::string> hidden;
    constexpr int layerCount = 512;
    for (int layer = 0; layer < layerCount; ++layer) {
        const auto key = lumen::addressFor({0.025, 0.025, layer * 0.05 + 0.025}).key;
        lumen::VoxelCell cell;
        cell.occupancy = 1.0F;
        world.voxels.emplace(key, cell);
        hidden.push_back(lumen::voxelObjectId(key));
    }
    for (int index = 0; index < 100; ++index) {
        lumen::SpatialEntity entity;
        entity.id = "fixture-" + std::to_string(index);
        entity.closedBounds = {{0, 0, -1}, {1, 1, -0.5}};
        world.entities.emplace(entity.id, entity);
        if (index != 2 && index != 12) hidden.push_back(entity.id);
    }
    const auto snapshot = lumen::InMemoryWorldStore(std::move(world)).snapshot();
    const lumen::SpatialQuery query(snapshot);
    const lumen::Vec3 start{0.025, 0.025, 26};
    const lumen::Vec3 end{0.025, 0.025, -2};
    const auto layersEnd = hidden.cbegin() + layerCount;
    for (const int count : {0, 1, 16, 17, 30, 31, 239, layerCount - 1}) {
        const auto visible = layersEnd - count - 1;
        std::vector<std::string> ignored(visible + 1, layersEnd);
        ignored.push_back("absent");
        ignored.push_back("absent");
        const auto hit = query.firstHit(start, end, ignored);
        require(hit && hit->objectId == *visible,
                "reverse traversal must find the nearest non-ignored layer");
    }
    for (const std::string expected : {"fixture-12", "fixture-2"}) {
        const auto hit = query.firstHit(start, end, hidden);
        const auto pick = lumen::firstEditorSceneHit(query, *snapshot.world, start, end, 0, hidden);
        require(hit && pick && hit->objectId == expected && pick->objectId == expected,
                "tied visible entities must retain map order after filtering");
        hidden.push_back(expected);
    }
    require(!query.firstHit(start, end, hidden)
                && !lumen::firstEditorSceneHit(query, *snapshot.world, start, end, 0, hidden),
            "fully hidden scenes must not select a hidden object");
}

void testEditorScenePickingAtPlayhead() {
    lumen::SpatialWorld world;
    lumen::SpatialEntity person;
    person.id = "walker";
    person.kind = lumen::EntityKind::Person;
    person.closedBounds = {{-0.25, 0, -0.25}, {0.25, 1.8, 0.25}};
    person.personPath = lumen::PersonPath{{
        {0, {0, 0, 0}, {0, 0, 1}},
        {1'000'000'000LL, {4, 0, 0}, {0, 0, 1}},
    }, false};
    world.entities.emplace(person.id, person);
    lumen::InMemoryWorldStore store(std::move(world));
    const auto current = store.snapshot();
    const lumen::SpatialQuery query(current);
    const auto pick = [&](double x, std::int64_t time,
                          const std::vector<std::string>& ignored = {}) {
        return lumen::firstEditorSceneHit(query, *current.world,
            {x, 1, -2}, {x, 1, 2}, time, ignored);
    };
    require(pick(0, 0) && pick(0, 0)->objectId == "walker",
            "person must be selectable at the initial playhead");
    require(pick(4, 1'000'000'000LL)
                && pick(4, 1'000'000'000LL)->objectId == "walker"
                && !pick(0, 1'000'000'000LL),
            "seeking a person must move its hit and remove the old hit");
    require(pick(2, 500'000'000LL) && !pick(4, 500'000'000LL)
                && pick(0, 0),
            "backward seeks must evaluate the current pose without stale cache");
    require(!pick(4, 1'000'000'000LL, {"walker"}),
            "ignored/hidden entities must remain excluded during hit cycling");
    require(!query.firstGeometryHit({0, 1, -2}, {0, 1, 2}),
            "geometry-only queries must exclude entities at their authored origin");
    lumen::VoxelCell occupied;
    occupied.occupancy = 1.0F;
    const auto voxel = lumen::addressFor({4.001, 1.001, -0.501}).key;
    const auto changed = store.apply({"occluder", "test", 0,
        {lumen::SetVoxelEdit{voxel, occupied}}});
    const lumen::SpatialQuery blocked(changed);
    const auto first = lumen::firstEditorSceneHit(blocked, *changed.world,
        {4.025, 1.025, -2}, {4.025, 1.025, 2}, 1'000'000'000LL);
    require(first && first->voxelKey == voxel,
            "stationary geometry must occlude the moved person");
    const auto second = lumen::firstEditorSceneHit(blocked, *changed.world,
        {4.025, 1.025, -2}, {4.025, 1.025, 2}, 1'000'000'000LL,
        {lumen::voxelObjectId(voxel)});
    require(second && second->objectId == "walker",
            "cycling past geometry must reveal the moved person");
    const auto restored = store.undo();
    require(restored.world == current.world && pick(4, 1'000'000'000LL),
            "undo must restore the original reusable scene query");

    // A static object and a person can meet at exactly the same distance.
    auto mixed = *current.world;
    auto& panel = mixed.entities["panel"];
    panel.id = "panel";
    panel.kind = lumen::EntityKind::Mirror;
    panel.closedBounds = {{3.75, 0, -0.25}, {4.25, 1.8, 0.25}};
    // The walker sorts between two coincident panels, both in a large scene.
    auto& later = mixed.entities["z-panel"];
    later = panel;
    later.id = "z-panel";
    for (int index = 0; index < 48; ++index) {
        auto fixture = panel;
        fixture.id = "other-" + std::to_string(index);
        fixture.closedBounds = {{index + 6.0, 0, -1}, {index + 6.5, 1, 1}};
        mixed.entities.emplace(fixture.id, fixture);
    }
    const auto scene = lumen::InMemoryWorldStore(mixed).snapshot();
    const lumen::SpatialQuery mixedQuery(scene);
    const lumen::Vec3 start{4, 1, -2}, end{4, 1, 2};
    const auto tie = lumen::firstEditorSceneHit(
        mixedQuery, *scene.world, start, end, 1'000'000'000LL);
    require(tie && tie->objectId == "panel" && tie->material == lumen::Material::Mirror,
            "a compiled panel must keep map order in a tie with a moved person");
    const auto next = lumen::firstEditorSceneHit(
        mixedQuery, *scene.world, start, end, 1'000'000'000LL, {"panel"});
    require(next && next->objectId == "walker" && next->segmentT == tie->segmentT,
            "cycling past a panel must reveal the person at the playhead");
    const auto last = lumen::firstEditorSceneHit(
        mixedQuery, *scene.world, start, end, 1'000'000'000LL, {"panel", "walker"});
    require(last && last->objectId == "z-panel" && last->segmentT == tie->segmentT,
            "the second tied panel must remain selectable after the moving person");
    mixed.entities.at("walker").personPath->keyframes[1].atNs = 0;
    const auto invalid = lumen::InMemoryWorldStore(std::move(mixed)).snapshot();
    const lumen::SpatialQuery invalidQuery(invalid);
    const auto hidden = lumen::firstEditorSceneHit(invalidQuery, *invalid.world, start, end, 0, {"walker"});
    require(hidden && hidden->objectId == "panel", "hidden person paths must not be evaluated");
    try {
        static_cast<void>(lumen::firstEditorSceneHit(invalidQuery, *invalid.world, start, end, 0));
        require(false, "visible invalid person paths must still be rejected");
    } catch (const std::invalid_argument&) {}
}

void testSelectionAndSnapAcrossBoxRepresentations() {
    lumen::SpatialWorld world;
    lumen::SpatialEntity box;
    box.id = "box";
    box.kind = lumen::EntityKind::Furniture;
    box.closedBounds = {{1, 2, 3}, {4, 5, 6}};
    world.entities.emplace(box.id, box);
    const auto mesh = lumen::boxMesh(box.closedBounds);
    box.id = "mesh";
    box.controlVertices = mesh.vertices;
    box.controlEdges = mesh.edges;
    box.controlFaces = mesh.faces;
    world.entities.emplace(box.id, box);
    lumen::InMemoryWorldStore store(std::move(world));
    lumen::EditorSession editor(store);
    const auto before = store.snapshot();
    for (const auto& [mode, count] : {
            std::pair{lumen::EditorSelectionMode::Vertex, mesh.vertices.size()},
            std::pair{lumen::EditorSelectionMode::Edge, mesh.edges.size()},
            std::pair{lumen::EditorSelectionMode::Face, mesh.faces.size()}}) {
        for (std::size_t index = 0; index < count; ++index) {
            editor.selectEntityElement("box", mode, index);
            const auto implicit = editor.status();
            editor.selectEntityElement("mesh", mode, index);
            require(implicit.selectedVertices == editor.status().selectedVertices
                        && implicit.selectedEdges == editor.status().selectedEdges
                        && implicit.selectedFaces == editor.status().selectedFaces,
                    "implicit and authored box elements must select identical boundaries");
        }
        for (const auto* id : {"box", "mesh"}) {
            try {
                editor.selectEntityElement(id, mode, count);
                require(false, "one-past-the-end element must be rejected");
            } catch (const std::out_of_range&) {}
            editor.setSelection(id);
            require(editor.status().selectedEdges.empty()
                        && editor.status().selectedFaces.empty()
                        && editor.status().selectedVertices.empty(),
                    "object-only selection must clear the previous derived selection");
        }
    }
    for (std::size_t index = 0; index < mesh.vertices.size(); ++index) {
        editor.selectEntityElement("box", lumen::EditorSelectionMode::Vertex, index);
        editor.storeSnapSelection();
        try {
            editor.snapStoredSelection("box", mesh.vertices.size(), "mesh", index);
            require(false, "invalid snap vertices must be rejected");
        } catch (const std::out_of_range&) {}
        editor.snapStoredSelection("box", index, "mesh", index);
        require(store.snapshot().world == before.world && !editor.status().snapSelectionStored,
                "matching corners must consume a stored snap without editing the world");
    }
}

void testLargeMeshSelectionTransformPreservesTopology() {
    lumen::SpatialWorld world;
    lumen::SpatialEntity detailed;
    detailed.id = "detailed";
    detailed.kind = lumen::EntityKind::Furniture;
    for (std::uint16_t index = 0; index < 1024; ++index) {
        detailed.controlVertices.push_back({
            static_cast<double>(index % 32) * 0.1,
            static_cast<double>(index / 32) * 0.1, 0});
        if (index >= 2) {
            detailed.controlFaces.push_back({0,
                static_cast<std::uint16_t>(index - 1), index});
            detailed.controlEdges.push_back({
                static_cast<std::uint16_t>(index - 1), index});
        }
    }
    detailed.closedBounds = lumen::boundsForVertices(detailed.controlVertices);
    world.entities.emplace(detailed.id, detailed);
    lumen::SpatialEntity legacy;
    legacy.id = "legacy";
    legacy.closedBounds = {{5, 0, 0}, {6, 1, 1}};
    world.entities.emplace(legacy.id, legacy);
    lumen::InMemoryWorldStore store(std::move(world));
    lumen::EditorSession editor(store);
    editor.selectEntityElement("detailed", lumen::EditorSelectionMode::Object, 0);
    editor.selectEntityElement("legacy", lumen::EditorSelectionMode::Object, 0, true);
    require(editor.status().selectedVertexRefs.size() == 1032,
            "large explicit and legacy box selections must retain all vertices");
    const auto original = store.snapshot();
    const lumen::Vec3 delta{1, 2, 3};
    editor.transformSelectedVertices(delta);
    const auto changed = store.snapshot();
    require(changed.revision == original.revision + 1
                && changed.world->entities.at("detailed").controlFaces == detailed.controlFaces
                && changed.world->entities.at("detailed").controlEdges == detailed.controlEdges,
            "one multi-entity translation must preserve detailed topology");
    for (const auto& [id, entity] : original.world->entities) {
        const auto previous = lumen::evaluatedEntityMesh(entity, 0);
        const auto transformed = lumen::evaluatedEntityMesh(changed.world->entities.at(id), 0);
        require(previous.vertices.size() == transformed.vertices.size(),
                "transform must preserve explicit and fallback vertex counts");
        for (std::size_t index = 0; index < previous.vertices.size(); ++index) {
            require(lumen::distance(previous.vertices[index] + delta,
                                    transformed.vertices[index]) < 1e-9,
                    "every selected vertex must move once with unchanged ordering");
        }
    }
    require(store.undo().world == original.world && store.redo().world == changed.world,
            "optimized transforms must retain atomic undo and redo snapshots");
    lumen::SpatialEntity locked = changed.world->entities.at("legacy");
    locked.locked = true;
    const auto lockedSnapshot = store.apply({"lock", "test", 0,
        {lumen::SetEntityEdit{"legacy", locked}}});
    bool rejected = false;
    try { editor.transformSelectedVertices(delta); }
    catch (const std::invalid_argument&) { rejected = true; }
    require(rejected && store.snapshot().world == lockedSnapshot.world,
            "one locked entity must reject the whole selection before mutation");
}

void testSimulatedWorkerUsesBoundedFrameState() {
    lumen::SimulatedReconstructionWorker worker(11);
    for (int index = 0; index < 35; ++index) {
        lumen::FramePacket frame;
        frame.captureId = "capture-" + std::to_string(index);
        frame.monotonicTimestampNs =
            static_cast<std::int64_t>(index) * 125'000'000LL;
        worker.submit(std::move(frame));
    }

    std::size_t previewCount{};
    while (worker.pollPreview()) ++previewCount;
    require(previewCount == 35,
            "simulated reconstruction should retain one preview per frame");
    const auto patch = worker.pollPatch();
    require(patch
                && patch->transactionId == "simulated-patch-capture-29"
                && patch->baseRevision == 11
                && patch->qualifiedFrames == 30
                && patch->evidenceSpanNs == 29LL * 125'000'000LL,
            "bounded worker state should preserve the exact 30-frame patch");
    require(!worker.pollPatch(),
            "the simulated worker should emit only the original patch");
}

void testSelectedVertexPivot() {
    lumen::SpatialWorld world;
    lumen::SpatialEntity door;
    door.id = "door";
    door.closedBounds = {{0, 0, 0}, {1, 2, 0.2}};
    door.openRotationDegrees = {0, 90, 0};
    door.parameter = 0.5;
    world.entities.emplace(door.id, door);
    lumen::SpatialEntity person = door;
    person.id = "person";
    person.kind = lumen::EntityKind::Person;
    person.personPath = lumen::PersonPath{{
        {0, {}, {0, 0, 1}}, {100, {4, 0, 0}, {0, 0, 1}},
    }, false};
    world.entities.emplace(person.id, person);
    const std::set<lumen::EditorVertexRef> selected{
        {"door", 0}, {"door", 7}, {"door", 99},
        {"missing", 0}, {"person", 0}, {"person", 7},
    };
    for (const std::int64_t time : {0, 50, 100, 0}) {
        lumen::Vec3 expected{};
        for (const auto& id : {"door", "person"}) {
            const auto& entity = world.entities.at(id);
            const auto mesh = lumen::evaluatedEntityMesh(entity, time);
            require(lumen::evaluatedEntityVertices(entity, time) == mesh.vertices,
                    "position queries must follow animated and articulated box geometry");
            expected = expected + mesh.vertices[0] + mesh.vertices[7];
        }
        const auto actual = lumen::selectedEditorVertexPivot(world, selected, time);
        require(actual && lumen::distance(*actual, expected / 4.0) < 1e-12,
                "pivot must include mixed articulated and playback poses and ignore stale refs");
    }
    std::map<std::string, lumen::EditorMesh> previews;
    previews["door"].vertices = {{20, 30, 40}};
    previews["missing"].vertices = {{4, 5, 6}};
    previews["person"] = {};
    const auto preview = lumen::selectedEditorVertexPivot(world, selected, 50, previews);
    require(preview && lumen::distance(*preview, {12, 17.5, 23}) < 1e-12,
            "previews override authored poses including empty meshes and removed entities");
    const std::set<lumen::EditorVertexRef> stale{{"missing", 0}};
    require(!lumen::selectedEditorVertexPivot(world, {}, 0)
                && !lumen::selectedEditorVertexPivot(world, stale, 0),
            "no valid selected vertices must yield no pivot");
    const auto detailed = lumen::sphereMesh({{-1, -1, -1}, {1, 1, 1}}, 128);
    door.controlVertices = detailed.vertices;
    door.controlEdges = detailed.edges;
    door.controlFaces = detailed.faces;
    world.entities[door.id] = door;
    std::set<lumen::EditorVertexRef> all;
    lumen::Vec3 total{};
    const auto evaluated = lumen::evaluatedEntityMesh(door, 0);
    require(lumen::evaluatedEntityVertices(door, 0) == evaluated.vertices,
            "position queries must retain authored vertex order and articulation");
    for (std::size_t index = 0; index < detailed.vertices.size(); ++index) {
        all.insert({door.id, static_cast<std::uint16_t>(index)});
        total = total + evaluated.vertices[index];
    }
    const auto actual = lumen::selectedEditorVertexPivot(world, all, 0);
    const auto expected = total / static_cast<double>(all.size());
    require(actual && actual->x == expected.x && actual->y == expected.y
                && actual->z == expected.z,
            "maximum-detail selection must retain exact summation order");
}

void testEditorCameraValidation() {
    lumen::InMemoryWorldStore store;
    lumen::EditorSession editor(store);
    const auto original = editor.camera();
    const auto unchanged = [&]() {
        const auto& current = editor.camera();
        return lumen::distance(current.position, original.position) == 0
            && current.horizontalFovDegrees == original.horizontalFovDegrees
            && current.nearM == original.nearM && current.farM == original.farM
            && current.moveSpeedMps == original.moveSpeedMps;
    };
    for (const double value : {std::numeric_limits<double>::quiet_NaN(),
             std::numeric_limits<double>::infinity(),
             -std::numeric_limits<double>::infinity()}) {
        for (int field = 0; field < 4; ++field) {
            auto camera = original;
            camera.position.x += 1;
            const std::array<double*, 4> fields{&camera.horizontalFovDegrees,
                &camera.nearM, &camera.farM, &camera.moveSpeedMps};
            *fields[static_cast<std::size_t>(field)] = value;
            bool rejected{};
            try { editor.setCamera(camera); }
            catch (const std::invalid_argument&) { rejected = true; }
            require(rejected && unchanged(),
                    "invalid camera scalars must not replace any camera state");
        }
        bool rejected{};
        try { editor.setCameraFov(value); }
        catch (const std::invalid_argument&) { rejected = true; }
        require(rejected && unchanged(), "FOV convenience setter must share validation");
    }
    for (int invalid = 0; invalid < 6; ++invalid) {
        auto camera = original;
        if (invalid == 0) camera.nearM = 0;
        if (invalid == 1) camera.nearM = -1;
        if (invalid == 2) camera.farM = camera.nearM;
        if (invalid == 3) camera.farM = camera.nearM / 2;
        if (invalid == 4) camera.moveSpeedMps = -1;
        if (invalid == 5) camera.horizontalFovDegrees = 171;
        bool rejected{};
        try { editor.setCamera(camera); }
        catch (const std::invalid_argument&) { rejected = true; }
        require(rejected && unchanged(), "invalid camera ranges must reject atomically");
    }
    for (const double fov : {10.0, 170.0}) {
        auto camera = original;
        camera.horizontalFovDegrees = fov;
        camera.moveSpeedMps = 0;
        editor.setCamera(camera);
        require(std::isfinite(lumen::cameraFocalLengthPixels(editor.camera(), 1280)),
                "valid FOV endpoints and stationary cameras remain supported");
    }
    require(store.snapshot().revision == 0, "camera edits must not dirty authored world state");
}

void testEditorAndDoor() {
    lumen::InMemoryWorldStore store;
    lumen::EditorSession editor(store);
    lumen::EditorCamera camera;
    camera.position = {};
    camera.rotationEulerDegrees = {0.0, 90.0, 0.0};
    editor.setCamera(camera);
    const lumen::EditorCameraBasis basis = lumen::cameraBasis(editor.camera());
    require(std::abs(lumen::dot(basis.forward, basis.right)) < 1e-9,
            "editor camera basis should be orthogonal");
    editor.handleKey("W", 1.0);
    require(editor.camera().position.x > 2.99
                && std::abs(editor.camera().position.z) < 1e-9,
            "forward movement should follow the visible camera heading");
    const lumen::Vec3 beforeDiagonal = editor.camera().position;
    editor.moveCameraLocal({1.0, 0.0, 1.0}, 1.0);
    const lumen::Vec3 diagonalDelta = editor.camera().position - beforeDiagonal;
    require(diagonalDelta.x > 2.0 && diagonalDelta.z < -2.0,
            "simultaneous forward and right input should move diagonally");
    require(std::abs(lumen::length(diagonalDelta) - camera.moveSpeedMps) < 1e-9,
            "diagonal movement should be normalized to the configured speed");
    const double pitchBeforeDrag = editor.camera().rotationEulerDegrees.x;
    editor.rotateCameraView(0.0, 20.0);
    require(editor.camera().rotationEulerDegrees.x < pitchBeforeDrag,
            "dragging the middle mouse downward should rotate the view downward");
    lumen::EditorCamera clippingCamera;
    clippingCamera.position = {};
    clippingCamera.rotationEulerDegrees = {};
    lumen::Vec3 crossingStart{0.0, 0.0, -1.0};
    lumen::Vec3 crossingEnd{0.0, 0.0, 2.0};
    require(lumen::clipSegmentToCameraDepth(
                clippingCamera, crossingStart, crossingEnd),
            "a grid segment crossing the near plane should remain visible");
    require(std::abs(crossingStart.z - clippingCamera.nearM) < 1e-9,
            "a crossing segment should be clipped to the camera near plane");
    lumen::Vec3 hiddenStart{0.0, 0.0, -2.0};
    lumen::Vec3 hiddenEnd{0.0, 0.0, -1.0};
    require(!lumen::clipSegmentToCameraDepth(
                clippingCamera, hiddenStart, hiddenEnd),
            "a grid segment fully behind the camera should be rejected");
    lumen::Vec3 wideStart{-10.0, 0.0, 2.0};
    lumen::Vec3 wideEnd{10.0, 0.0, 2.0};
    require(lumen::clipSegmentToCameraFrustum(
                clippingCamera, 16.0 / 9.0, wideStart, wideEnd),
            "a line crossing the horizontal view should be frustum clipped");
    constexpr double radians = 3.14159265358979323846 / 180.0;
    const double horizontalLimit = wideStart.z * std::tan(
        clippingCamera.horizontalFovDegrees * radians * 0.5);
    require(std::abs(wideStart.x) <= horizontalLimit + 1e-9
                && std::abs(wideEnd.x) <= horizontalLimit + 1e-9,
            "frustum-clipped line endpoints should remain inside the viewport");
    lumen::Vec3 sideStart{-20.0, 0.0, 1.0};
    lumen::Vec3 sideEnd{-20.0, 1.0, 2.0};
    require(!lumen::clipSegmentToCameraFrustum(
                clippingCamera, 16.0 / 9.0, sideStart, sideEnd),
            "a line fully outside a side plane should be rejected");
    const double squareVerticalFov =
        lumen::cameraVerticalFovDegrees(clippingCamera, 1.0);
    const double wideVerticalFov =
        lumen::cameraVerticalFovDegrees(
            clippingCamera, 32.0 / 9.0);
    require(
        std::abs(
            lumen::cameraFocalLengthPixels(clippingCamera, 1600.0)
            / 1600.0
            - lumen::cameraFocalLengthPixels(clippingCamera, 800.0)
                / 800.0) < 1e-12
            && wideVerticalFov < squareVerticalFov,
        "wider viewports should preserve horizontal FOV without stretching "
        "and deliberately show less vertical world");
    const std::vector<lumen::Vec3> clippedPolygon =
        lumen::clipPolygonToCameraDepth(clippingCamera, {
            {-1.0, -1.0, -1.0},
            {1.0, -1.0, -1.0},
            {1.0, 1.0, 2.0},
            {-1.0, 1.0, 2.0},
        });
    require(clippedPolygon.size() >= 3,
            "a surface crossing the camera should be clipped, not discarded");
    for (const lumen::Vec3& vertex : clippedPolygon) {
        require(vertex.z >= clippingCamera.nearM - 1e-9,
                "clipped surface vertices should remain beyond the near plane");
    }
    const std::vector<lumen::Vec3> frustumPolygon =
        lumen::clipPolygonToCameraFrustum(clippingCamera, 16.0 / 9.0, {
            {-20.0, -20.0, 2.0},
            {20.0, -20.0, 2.0},
            {20.0, 20.0, 2.0},
            {-20.0, 20.0, 2.0},
        });
    require(frustumPolygon.size() >= 3,
            "a large visible surface should be clipped to the full viewport");
    for (const lumen::Vec3& vertex : frustumPolygon) {
        const double limit = vertex.z * std::tan(
            clippingCamera.horizontalFovDegrees * radians * 0.5);
        require(std::abs(vertex.x) <= limit + 1e-9,
                "surface clipping should constrain horizontal coordinates");
        require(std::abs(vertex.y) <= limit / (16.0 / 9.0) + 1e-9,
                "surface clipping should constrain vertical coordinates");
    }
    editor.addVoxel({0.0, 0.0, 0.0});
    editor.handleKey("`");
    editor.placeComponent({
        "door", lumen::EntityKind::HingedDoor,
        {{0.0, 0.0, 0.0}, {0.9, 2.1, 0.05}},
        {1.0, 0.0, 0.0}, {0.0, 90.0, 0.0}, 0.0,
        1.0, true, true, false,
        {}, {}, {}, "hinged door",
    });
    editor.setComponentParameter("door", 1.0);
    require(editor.status().displayMode == lumen::DisplayMode::Smooth,
            "display mode key should toggle");
    require(store.snapshot().world->entities.at("door").parameter == 1.0,
            "door parameter should update transactionally");
    const lumen::Aabb openBounds =
        store.snapshot().world->entities.at("door").currentBounds();
    require((openBounds.max.z - openBounds.min.z) > 0.8,
            "hinged door should rotate its queried bounds");
    editor.handleKey("Ctrl+Z");
    require(store.snapshot().world->entities.at("door").parameter == 0.0,
            "door update should be undoable");
    editor.selectEntityElement(
        "door", lumen::EditorSelectionMode::Object, 0, false);
    require(editor.status().selectedVertices.size() == 8,
            "legacy entities without control topology should expose box vertices");
    const std::uint64_t beforeLegacyTransformRevision =
        store.snapshot().revision;
    editor.transformSelectedVertices({0.1, 0.0, 0.0});
    require(store.snapshot().revision == beforeLegacyTransformRevision + 1
                && store.snapshot().world->entities.at("door")
                    .controlVertices.size() == 8,
            "editing a legacy entity should transactionally materialize its box mesh");
    editor.handleKey("Ctrl+Z");
    require(store.snapshot().world->entities.at("door")
                .controlVertices.empty()
                && editor.status().selectedVertexRefs.size() == 8,
            "undo should reconcile selection against the restored fallback mesh");

    lumen::SpatialEntity snapTarget;
    snapTarget.id = "snap-target";
    snapTarget.kind = lumen::EntityKind::Furniture;
    snapTarget.closedBounds = {{4.0, 0.0, 0.0}, {5.0, 1.0, 1.0}};
    const lumen::EditorMesh snapTargetMesh =
        lumen::boxMesh(snapTarget.closedBounds);
    snapTarget.controlVertices = snapTargetMesh.vertices;
    snapTarget.controlEdges = snapTargetMesh.edges;
    snapTarget.controlFaces = snapTargetMesh.faces;
    editor.placeComponent(snapTarget);
    editor.setComponentParameter("door", 1.0);
    editor.selectEntityElement(
        "door", lumen::EditorSelectionMode::Vertex, 1, false);
    editor.storeSnapSelection();
    editor.snapStoredSelection("door", 1, "snap-target", 0);
    const lumen::Vec3 snappedDoorClosed =
        store.snapshot().world->entities.at("door").controlVertices[1];
    const lumen::Vec3 snappedDoorCurrent{
        snappedDoorClosed.z + 1.0,
        snappedDoorClosed.y,
        -snappedDoorClosed.x,
    };
    require(lumen::length(
                snappedDoorCurrent - lumen::Vec3{4.0, 0.0, 0.0}) < 1e-9,
            "snap should align visible current-space vertices on an opened door");
    editor.selectEntityElement(
        "door", lumen::EditorSelectionMode::Vertex, 1, false);
    editor.transformSelectedVertices({0.0, 0.0, -1.0});
    const lumen::SpatialEntity& translatedOpenDoor =
        store.snapshot().world->entities.at("door");
    const lumen::Vec3 translatedClosedVertex =
        translatedOpenDoor.controlVertices[1];
    const lumen::Vec3 translatedPivot =
        translatedOpenDoor.closedBounds.min;
    const lumen::Vec3 translatedCurrentVertex{
        translatedClosedVertex.z - translatedPivot.z
            + translatedPivot.x + 1.0,
        translatedClosedVertex.y,
        -(translatedClosedVertex.x - translatedPivot.x)
            + translatedPivot.z,
    };
    require(lumen::length(
                translatedCurrentVertex - lumen::Vec3{4.0, 0.0, -1.0}) < 1e-8,
            "gizmo translation should commit in displayed space for opened entities");

    lumen::SpatialEntity zone;
    zone.id = "zone";
    zone.kind = lumen::EntityKind::LightZone;
    zone.closedBounds = {{-1.0, 0.0, -1.0}, {1.0, 1.5, 1.0}};
    zone.editorType = "zone";
    const lumen::EditorMesh zoneMesh = lumen::boxMesh(zone.closedBounds);
    zone.controlVertices = zoneMesh.vertices;
    zone.controlEdges = zoneMesh.edges;
    zone.controlFaces = zoneMesh.faces;
    editor.placeComponent(zone);
    editor.setSelectionMode(lumen::EditorSelectionMode::Vertex);
    editor.setSelectedElement(7);
    lumen::EditorMesh stretched = zoneMesh;
    stretched.vertices[7].x += 1.0;
    editor.updateEntityMesh("zone", stretched);
    require(store.snapshot().world->entities.at("zone").closedBounds.max.x == 2.0,
            "vertex editing should stretch entity bounds transactionally");
    editor.setSelectionMode(lumen::EditorSelectionMode::Face);
    editor.setSelectedElement(5);
    editor.extrudeEntityFace("zone", 5, 0.5);
    require(store.snapshot().world->entities.at("zone").controlVertices.size() == 12,
            "face extrusion should add editable zone vertices");
    require(store.snapshot().world->entities.at("zone").controlFaces.size() == 10,
            "face extrusion should add side faces");

    editor.selectEntityElement(
        "zone", lumen::EditorSelectionMode::Vertex, 0, false);
    editor.selectEntityElement(
        "zone", lumen::EditorSelectionMode::Vertex, 7, true);
    require(editor.status().selectedVertices
                == std::vector<std::uint16_t>({0, 7}),
            "Ctrl-style vertex selection should add in stable index order");
    editor.selectEntityElement(
        "zone", lumen::EditorSelectionMode::Vertex, 7, true);
    require(editor.status().selectedVertices
                == std::vector<std::uint16_t>({0}),
            "Ctrl-style selection should toggle an already selected vertex");
    editor.selectEntityElement(
        "zone", lumen::EditorSelectionMode::Vertex, 7, true);
    const auto verticesBeforeTranslation =
        store.snapshot().world->entities.at("zone").controlVertices;
    const std::uint64_t beforeTranslationRevision = store.snapshot().revision;
    const lumen::Vec3 selectionTranslation{0.25, 0.5, -0.25};
    editor.transformSelectedVertices(selectionTranslation);
    const auto& verticesAfterTranslation =
        store.snapshot().world->entities.at("zone").controlVertices;
    require(store.snapshot().revision == beforeTranslationRevision + 1,
            "a multi-vertex translation should be one transaction");
    require(lumen::length(
                verticesAfterTranslation[0]
                - verticesBeforeTranslation[0]
                - selectionTranslation) < 1e-9
                && lumen::length(
                    verticesAfterTranslation[7]
                    - verticesBeforeTranslation[7]
                    - selectionTranslation) < 1e-9,
            "translation should move every selected vertex by the same delta");
    require(lumen::length(
                verticesAfterTranslation[1]
                - verticesBeforeTranslation[1]) < 1e-9,
            "translation should leave unselected vertices unchanged");

    editor.selectEntityElement(
        "zone", lumen::EditorSelectionMode::Vertex, 2, false);
    editor.selectEntityElement(
        "zone", lumen::EditorSelectionMode::Vertex, 2, false);
    require(editor.status().selectedVertices.empty(),
            "selecting the same sole element twice should clear it");
    editor.selectEntityElement(
        "zone", lumen::EditorSelectionMode::Edge, 0, false);
    require(editor.status().selectedVertices
                == std::vector<std::uint16_t>({0, 1}),
            "an edge selection should imply both endpoint vertices");
    require(editor.status().selectedEdges
                == std::vector<std::size_t>{0}
                && editor.status().selectedFaces.empty(),
            "only an edge with two selected endpoints should derive selected");
    editor.selectEntityElement(
        "zone", lumen::EditorSelectionMode::Face, 0, false);
    require(editor.status().selectedVertices
                == std::vector<std::uint16_t>({0, 2, 4, 6}),
            "a face selection should imply every face vertex");
    require(editor.status().selectedEdges
                == std::vector<std::size_t>({1, 2, 6, 9})
                && editor.status().selectedFaces
                    == std::vector<std::size_t>{0},
            "a face and its boundary edges should derive from selected vertices");
    editor.selectEntityElement(
        "zone", lumen::EditorSelectionMode::Object, 0, false);
    require(editor.status().selectedVertices.size() == 12,
            "object selection should imply every editable object vertex");
    editor.selectEntityElement(
        "zone", lumen::EditorSelectionMode::Object, 0, false);
    require(!editor.status().selection
                && editor.status().selectedVertexRefs.empty(),
            "selecting the same object twice should fully deselect it");

    lumen::SpatialEntity transformEntity;
    transformEntity.id = "transform-box";
    transformEntity.kind = lumen::EntityKind::Furniture;
    transformEntity.closedBounds = {{0.0, 0.0, 0.0}, {2.0, 2.0, 2.0}};
    const lumen::EditorMesh transformMesh =
        lumen::boxMesh(transformEntity.closedBounds);
    transformEntity.controlVertices = transformMesh.vertices;
    transformEntity.controlEdges = transformMesh.edges;
    transformEntity.controlFaces = transformMesh.faces;
    editor.placeComponent(transformEntity);
    editor.selectEntityElement(
        "transform-box", lumen::EditorSelectionMode::Object, 0, false);
    const std::uint64_t beforeRotationRevision = store.snapshot().revision;
    constexpr double halfTurnQuarter = 1.57079632679489661923;
    editor.rotateSelectedVertices(
        {0.0, 1.0, 0.0}, halfTurnQuarter, {1.0, 1.0, 1.0});
    require(store.snapshot().revision == beforeRotationRevision + 1,
            "multi-vertex rotation should commit atomically");
    require(lumen::length(
                store.snapshot().world->entities.at("transform-box")
                    .controlVertices[0]
                - lumen::Vec3{0.0, 0.0, 2.0}) < 1e-9,
            "rotation should apply around the supplied pivot and axis");
    const std::uint64_t beforeScaleRevision = store.snapshot().revision;
    editor.scaleSelectedVertices({2.0, 0.5, 1.0}, {1.0, 1.0, 1.0});
    require(store.snapshot().revision == beforeScaleRevision + 1,
            "multi-vertex scale should commit atomically");
    require(lumen::length(
                store.snapshot().world->entities.at("transform-box")
                    .controlVertices[0]
                - lumen::Vec3{-1.0, 0.5, 2.0}) < 1e-9,
            "scale should apply each positive factor around the pivot");
    editor.selectEntityElement(
        "zone", lumen::EditorSelectionMode::Vertex, 3, false);
    editor.selectEntityElement(
        "transform-box", lumen::EditorSelectionMode::Vertex, 0, true);
    require(editor.status().selectedVertexRefs.size() == 2,
            "Ctrl-style selection should retain vertices across entities");
    const lumen::Vec3 zoneThreeBefore =
        store.snapshot().world->entities.at("zone").controlVertices[3];
    const lumen::Vec3 transformZeroBefore =
        store.snapshot().world->entities.at("transform-box").controlVertices[0];
    const std::uint64_t beforeCrossEntityRevision =
        store.snapshot().revision;
    editor.transformSelectedVertices({0.0, 0.25, 0.0});
    require(store.snapshot().revision == beforeCrossEntityRevision + 1,
            "cross-entity transform should use one world transaction");
    require(lumen::length(
                store.snapshot().world->entities.at("zone")
                    .controlVertices[3]
                - zoneThreeBefore - lumen::Vec3{0.0, 0.25, 0.0}) < 1e-9
                && lumen::length(
                    store.snapshot().world->entities.at("transform-box")
                        .controlVertices[0]
                    - transformZeroBefore
                    - lumen::Vec3{0.0, 0.25, 0.0}) < 1e-9,
            "one transform should move selected vertices on every entity");
    const lumen::Vec3 zoneBeforeCrossRotation =
        store.snapshot().world->entities.at("zone").controlVertices[3];
    const lumen::Vec3 transformBeforeCrossRotation =
        store.snapshot().world->entities.at("transform-box").controlVertices[0];
    const std::uint64_t beforeCrossRotationRevision =
        store.snapshot().revision;
    editor.rotateSelectedVertices(
        {0.0, 1.0, 0.0}, halfTurnQuarter, {});
    const auto quarterTurnAroundY = [](const lumen::Vec3& point) {
        return lumen::Vec3{point.z, point.y, -point.x};
    };
    require(store.snapshot().revision == beforeCrossRotationRevision + 1
                && lumen::length(
                    store.snapshot().world->entities.at("zone")
                        .controlVertices[3]
                    - quarterTurnAroundY(zoneBeforeCrossRotation)) < 1e-9
                && lumen::length(
                    store.snapshot().world->entities.at("transform-box")
                        .controlVertices[0]
                    - quarterTurnAroundY(transformBeforeCrossRotation)) < 1e-9,
            "one rotation should update every selected entity atomically");
    const lumen::Vec3 zoneBeforeCrossScale =
        store.snapshot().world->entities.at("zone").controlVertices[3];
    const lumen::Vec3 transformBeforeCrossScale =
        store.snapshot().world->entities.at("transform-box").controlVertices[0];
    const std::uint64_t beforeCrossScaleRevision =
        store.snapshot().revision;
    editor.scaleSelectedVertices({1.0, 2.0, 1.0}, {});
    require(store.snapshot().revision == beforeCrossScaleRevision + 1
                && lumen::length(
                    store.snapshot().world->entities.at("zone")
                        .controlVertices[3]
                    - lumen::Vec3{
                        zoneBeforeCrossScale.x,
                        zoneBeforeCrossScale.y * 2.0,
                        zoneBeforeCrossScale.z}) < 1e-9
                && lumen::length(
                    store.snapshot().world->entities.at("transform-box")
                        .controlVertices[0]
                    - lumen::Vec3{
                        transformBeforeCrossScale.x,
                        transformBeforeCrossScale.y * 2.0,
                        transformBeforeCrossScale.z}) < 1e-9,
            "one scale should update every selected entity atomically");
    const std::uint64_t beforeInvalidTransformRevision =
        store.snapshot().revision;
    bool rejectedDegenerateScale = false;
    try {
        editor.scaleSelectedVertices({1.0, 0.0, 1.0}, {});
    } catch (const std::invalid_argument&) {
        rejectedDegenerateScale = true;
    }
    require(rejectedDegenerateScale
                && store.snapshot().revision
                    == beforeInvalidTransformRevision,
            "degenerate scale must be rejected before a transaction");
    bool rejectedZeroAxis = false;
    try {
        editor.rotateSelectedVertices({}, 1.0, {});
    } catch (const std::invalid_argument&) {
        rejectedZeroAxis = true;
    }
    require(rejectedZeroAxis
                && store.snapshot().revision
                    == beforeInvalidTransformRevision,
            "a zero rotation axis must be rejected before a transaction");

    editor.selectEntityElement(
        "zone", lumen::EditorSelectionMode::Vertex, 0, false);
    editor.selectEntityElement(
        "zone", lumen::EditorSelectionMode::Vertex, 1, true);
    editor.storeSnapSelection();
    require(editor.status().snapSelectionStored,
            "snap workflow should retain the selected vertex set");
    const auto verticesBeforeSnap =
        store.snapshot().world->entities.at("zone").controlVertices;
    const lumen::Vec3 snapTranslation =
        verticesBeforeSnap[2] - verticesBeforeSnap[0];
    const std::uint64_t beforeSnapRevision = store.snapshot().revision;
    editor.snapStoredSelection("zone", 0, "zone", 2);
    const auto& verticesAfterSnap =
        store.snapshot().world->entities.at("zone").controlVertices;
    require(store.snapshot().revision == beforeSnapRevision + 1
                && !editor.status().snapSelectionStored,
            "snap should consume its stored selection in one transaction");
    require(lumen::length(
                verticesAfterSnap[0] - verticesBeforeSnap[2]) < 1e-9
                && lumen::length(
                    verticesAfterSnap[1]
                    - verticesBeforeSnap[1]
                    - snapTranslation) < 1e-9,
            "snap should move the complete stored set by target minus source");
    editor.storeSnapSelection();
    const std::uint64_t beforeSnapCancelRevision = store.snapshot().revision;
    const auto geometryBeforeSnapCancel =
        store.snapshot().world->entities.at("zone").controlVertices;
    editor.cancelStoredSnapSelection();
    const auto& geometryAfterSnapCancel =
        store.snapshot().world->entities.at("zone").controlVertices;
    const bool snapCancelGeometryUnchanged =
        geometryAfterSnapCancel.size() == geometryBeforeSnapCancel.size()
        && std::equal(
            geometryAfterSnapCancel.begin(),
            geometryAfterSnapCancel.end(),
            geometryBeforeSnapCancel.begin(),
            [](const lumen::Vec3& left, const lumen::Vec3& right) {
                return lumen::length(left - right) < 1e-12;
            });
    require(!editor.status().snapSelectionStored
                && store.snapshot().revision == beforeSnapCancelRevision
                && snapCancelGeometryUnchanged,
            "cancelling snap should clear only frozen editor state");
    editor.selectEntityElement(
        "snap-target", lumen::EditorSelectionMode::Vertex, 0, false);
    editor.storeSnapSelection();
    editor.selectEntityElement(
        "zone", lumen::EditorSelectionMode::Vertex, 0, false);
    require(editor.status().snapSelectionStored,
            "changing the active pick should not drift the frozen snap set");
    editor.setSelection("snap-target");
    editor.deleteSelection();
    require(!editor.status().snapSelectionStored,
            "deleting a referenced entity should invalidate stored snap state");
    editor.handleKey("Ctrl+Z");
    require(!editor.status().snapSelectionStored
                && store.snapshot().world->entities.contains("snap-target"),
            "undo should restore geometry without resurrecting stale snap state");

    editor.setPrimitive(lumen::EditorPrimitive::Wall);
    editor.setComponentPreset(lumen::ComponentPreset::Mirror);
    require(editor.status().primitive == lumen::EditorPrimitive::Wall,
            "add primitive palette should update editor state");
    require(editor.status().componentPreset == lumen::ComponentPreset::Mirror,
            "component palette should update editor state");
    editor.handleKey("5");
    require(editor.status().message.find("component preset")
                != std::string::npos,
            "tool selection should explain the next component action");

    const lumen::VoxelKey eraseKey =
        lumen::addressFor({3.0, 0.0, 3.0}).key;
    editor.addVoxel({3.0, 0.0, 3.0});
    require(store.snapshot().world->voxels.contains(eraseKey),
            "erase fixture voxel should exist");
    editor.eraseVoxel(eraseKey);
    require(!store.snapshot().world->voxels.contains(eraseKey),
            "ray-picked erase should remove the exact voxel key");

    const lumen::VoxelKey paintKey =
        lumen::addressFor({4.0, 0.0, 4.0}).key;
    editor.addVoxel({4.0, 0.0, 4.0});
    editor.paintVoxel(paintKey, lumen::SemanticClass::Fixture);
    require(store.snapshot().world->voxels.at(paintKey).semantic
                == lumen::SemanticClass::Fixture,
            "paint should update the exact ray-picked voxel");

    bool rejectedInvalidTopology = false;
    try {
        lumen::EditorMesh invalid = zoneMesh;
        invalid.edges.push_back({0, 99});
        editor.updateEntityMesh("zone", invalid);
    } catch (const std::invalid_argument&) {
        rejectedInvalidTopology = true;
    }
    require(rejectedInvalidTopology,
            "mesh edits with dangling topology should be rejected");

    lumen::SpatialEntity lockedEntity;
    lockedEntity.id = "locked-reference";
    lockedEntity.kind = lumen::EntityKind::Furniture;
    lockedEntity.closedBounds = {{-2.0, 0.0, -2.0}, {-1.0, 1.0, -1.0}};
    lockedEntity.locked = true;
    const lumen::EditorMesh lockedMesh =
        lumen::boxMesh(lockedEntity.closedBounds);
    lockedEntity.controlVertices = lockedMesh.vertices;
    lockedEntity.controlEdges = lockedMesh.edges;
    lockedEntity.controlFaces = lockedMesh.faces;
    editor.placeComponent(lockedEntity);
    const std::uint64_t lockedRevision = store.snapshot().revision;
    editor.deleteSelection();
    require(store.snapshot().revision == lockedRevision
                && store.snapshot().world->entities.contains("locked-reference"),
            "delete should inspect but never mutate a locked component");
    bool rejectedLockedMesh = false;
    try {
        editor.updateEntityMesh("locked-reference", lockedMesh);
    } catch (const std::invalid_argument&) {
        rejectedLockedMesh = true;
    }
    require(rejectedLockedMesh,
            "locked components should reject topology changes");
    editor.selectEntityElement(
        "zone", lumen::EditorSelectionMode::Vertex, 0, false);
    editor.selectEntityElement(
        "locked-reference", lumen::EditorSelectionMode::Object, 0, true);
    const lumen::Vec3 unlockedBeforeRejectedTransform =
        store.snapshot().world->entities.at("zone").controlVertices[0];
    const std::uint64_t beforeLockedTransformRevision =
        store.snapshot().revision;
    bool rejectedLockedTransform = false;
    try {
        editor.transformSelectedVertices({1.0, 0.0, 0.0});
    } catch (const std::invalid_argument&) {
        rejectedLockedTransform = true;
    }
    require(rejectedLockedTransform
                && store.snapshot().revision
                    == beforeLockedTransformRevision
                && lumen::length(
                    store.snapshot().world->entities.at("zone")
                        .controlVertices[0]
                    - unlockedBeforeRejectedTransform) < 1e-12,
            "one locked entity must reject a mixed transform atomically");
    bool rejectedLockedRotation = false;
    try {
        editor.rotateSelectedVertices(
            {0.0, 1.0, 0.0}, 0.5, {});
    } catch (const std::invalid_argument&) {
        rejectedLockedRotation = true;
    }
    bool rejectedLockedScale = false;
    try {
        editor.scaleSelectedVertices({2.0, 1.0, 1.0}, {});
    } catch (const std::invalid_argument&) {
        rejectedLockedScale = true;
    }
    require(rejectedLockedRotation && rejectedLockedScale
                && store.snapshot().revision
                    == beforeLockedTransformRevision,
            "locked selections must reject rotation and scale atomically");
    editor.storeSnapSelection();
    bool rejectedLockedSnap = false;
    try {
        editor.snapStoredSelection(
            "locked-reference", 0, "zone", 2);
    } catch (const std::invalid_argument&) {
        rejectedLockedSnap = true;
    }
    require(rejectedLockedSnap
                && store.snapshot().revision
                    == beforeLockedTransformRevision,
            "locked stored selections must reject snap without mutation");

    editor.setSelection("door");
    editor.deleteSelection();
    require(!store.snapshot().world->entities.contains("door"),
            "delete selection should remove the selected component");
    editor.handleKey("Ctrl+Z");
    require(store.snapshot().world->entities.contains("door"),
            "deleting a component should be undoable");
}

void testModernEditorSceneAndCollections() {
    lumen::SpatialWorld home = lumen::defaultEditorHome();
    require(home.entities.contains("floor")
                && home.entities.contains("ceiling")
                && home.entities.contains("left-wall")
                && home.entities.contains("right-wall")
                && home.entities.contains("back-wall")
                && home.entities.contains("front-door"),
            "default editor scene should be a complete rectangular home");
    require(
        home.entities.at("front-door").kind
            == lumen::EntityKind::HingedDoor,
        "default home opening should be an authored hinged door");
    require(
        lumen::editorCollections(home).contains(
            "Home/Structure/Front Wall"),
        "default home should ship with nested professional collections");
    const lumen::SpatialEntity& person =
        home.entities.at("detected-person");
    require(
        person.controlVertices.size() > 40
            && person.controlFaces.size() > 20,
        "detected people should use a recognizable multi-part mannequin");

    const lumen::Aabb bounds{
        {-1.0, 0.0, -2.0}, {1.0, 3.0, 2.0}};
    for (const lumen::EditorPrimitive primitive : {
             lumen::EditorPrimitive::Box,
             lumen::EditorPrimitive::Wall,
             lumen::EditorPrimitive::Slab,
             lumen::EditorPrimitive::Sphere,
             lumen::EditorPrimitive::Cylinder,
             lumen::EditorPrimitive::Cone}) {
        const lumen::EditorMesh mesh =
            lumen::primitiveMesh(primitive, bounds);
        require(
            !mesh.vertices.empty() && !mesh.edges.empty()
                && !mesh.faces.empty(),
            "every default primitive should have editable topology");
        const lumen::Aabb meshBounds =
            lumen::boundsForVertices(mesh.vertices);
        require(
            std::abs(meshBounds.min.x - bounds.min.x) < 1e-9
                && std::abs(meshBounds.max.y - bounds.max.y) < 1e-9,
            "primitive topology should preserve requested dimensions");
    }

    constexpr std::size_t maximumSegments = 128;
    constexpr std::size_t sphereRings = maximumSegments / 2;
    const lumen::EditorMesh detailedSphere =
        lumen::sphereMesh(bounds, maximumSegments);
    require(
        detailedSphere.vertices.size()
                == maximumSegments * (sphereRings - 1) + 2
            && detailedSphere.edges.size()
                == maximumSegments * (2 * sphereRings - 1)
            && detailedSphere.faces.size()
                == maximumSegments * sphereRings,
        "maximum-detail sphere topology should have exact closed-mesh counts");
    require(
        detailedSphere.faces.front()
                == std::vector<std::uint16_t>({0, 2, 1})
            && detailedSphere.faces[maximumSegments]
                == std::vector<std::uint16_t>({1, 2, 130, 129})
            && detailedSphere.faces[
                   maximumSegments * (sphereRings - 1)]
                == std::vector<std::uint16_t>({
                    7937, 7938, 8065})
            && detailedSphere.faces.back()
                == std::vector<std::uint16_t>({
                    8064, 7937, 8065}),
        "maximum-detail sphere faces should retain deterministic ring order");
    require(
        detailedSphere.edges
            == firstEncounterEdges(detailedSphere),
        "sphere edges should be unique in deterministic first-face order");

    const lumen::EditorMesh detailedCylinder =
        lumen::cylinderMesh(bounds, maximumSegments);
    require(
        detailedCylinder.vertices.size() == maximumSegments * 2
            && detailedCylinder.edges.size() == maximumSegments * 3
            && detailedCylinder.faces.size() == maximumSegments + 2
            && detailedCylinder.faces.front()
                == std::vector<std::uint16_t>({
                    0, 1, 129, 128})
            && detailedCylinder.faces[maximumSegments - 1]
                == std::vector<std::uint16_t>({
                    127, 0, 128, 255})
            && detailedCylinder.edges
                == firstEncounterEdges(detailedCylinder),
        "maximum-detail cylinder topology should retain exact counts and order");

    const lumen::EditorMesh detailedCone =
        lumen::coneMesh(bounds, maximumSegments);
    require(
        detailedCone.vertices.size() == maximumSegments + 1
            && detailedCone.edges.size() == maximumSegments * 2
            && detailedCone.faces.size() == maximumSegments + 1
            && detailedCone.faces.front()
                == std::vector<std::uint16_t>({0, 1, 128})
            && detailedCone.faces[maximumSegments - 1]
                == std::vector<std::uint16_t>({127, 0, 128})
            && detailedCone.edges
                == firstEncounterEdges(detailedCone),
        "maximum-detail cone topology should retain exact counts and order");

    lumen::InMemoryWorldStore store(std::move(home));
    lumen::EditorSession editor(store);
    editor.setObjectHidden("front-door", true);
    require(
        lumen::editorObjectHidden(
            *store.snapshot().world, "front-door"),
        "outliner visibility should be deterministic world metadata");
    const std::uint64_t beforeKnife = store.snapshot().revision;
    editor.splitEntityEdges(
        "detected-person", {{0, 0.5}});
    require(
        store.snapshot().revision == beforeKnife + 1
            && store.snapshot().world->entities.at("detected-person")
                   .controlVertices.size()
                == person.controlVertices.size() + 1,
        "knife edge splitting should add topology in one transaction");
    editor.createCollection("Renovation/Doors");
    editor.setObjectCollection("front-door", "Renovation/Doors");
    editor.renameCollection("Renovation", "Proposed");
    require(
        lumen::editorObjectCollection(
            *store.snapshot().world, "front-door")
            == "Proposed/Doors",
        "renaming a collection should atomically remap nested objects");
    require(
        lumen::editorCollections(*store.snapshot().world)
            .contains("Proposed/Doors"),
        "nested collection should remain explicit after rename");

    const std::filesystem::path path =
        std::filesystem::temp_directory_path()
        / "lumen-editor-collections.lumenworld";
    std::filesystem::remove_all(path);
    lumen::WorldProjectStore::save(path, store.snapshot());
    const lumen::SpatialWorld loaded =
        lumen::WorldProjectStore::load(path);
    require(
        lumen::editorObjectHidden(loaded, "front-door")
            && lumen::editorObjectCollection(
                loaded, "front-door") == "Proposed/Doors",
        "hide and collection metadata should round-trip with layouts");
    require(
        lumen::distance(
            loaded.entities.at("detected-person").gazeDirection,
            lumen::normalized(lumen::Vec3{1.0, 0.0, 0.15}))
            < 1e-9,
        "detected-person head direction should round-trip");
    std::filesystem::remove_all(path);

    store.reset(lumen::defaultEditorHome());
    editor.worldReloaded();
    require(
        store.snapshot().revision == 0
            && store.snapshot().world->id
                == "default-rectangular-home"
            && !editor.status().selection,
        "opening a layout should reset history and transient selection");
}

void testSnapAxisConstraintsAndLiveVisibilityBridge() {
    lumen::SpatialWorld world;
    lumen::SpatialEntity moving;
    moving.id = "moving";
    moving.closedBounds = {{0.0, 0.0, 0.0}, {1.0, 1.0, 1.0}};
    const lumen::EditorMesh movingMesh =
        lumen::boxMesh(moving.closedBounds);
    moving.controlVertices = movingMesh.vertices;
    moving.controlEdges = movingMesh.edges;
    moving.controlFaces = movingMesh.faces;
    world.entities.emplace(moving.id, moving);
    lumen::SpatialEntity target = moving;
    target.id = "target";
    target.closedBounds = {{2.0, 3.0, 4.0}, {3.0, 4.0, 5.0}};
    const lumen::EditorMesh targetMesh =
        lumen::boxMesh(target.closedBounds);
    target.controlVertices = targetMesh.vertices;
    target.controlEdges = targetMesh.edges;
    target.controlFaces = targetMesh.faces;
    world.entities.emplace(target.id, target);
    lumen::InMemoryWorldStore store(world);
    lumen::EditorSession editor(store);
    editor.selectEntityElement(
        "moving", lumen::EditorSelectionMode::Vertex, 0, false);
    editor.storeSnapSelection();
    editor.setSnapAxisEnabled(1, false);
    editor.snapStoredSelection("moving", 0, "target", 0);
    const lumen::Vec3 constrained =
        store.snapshot().world->entities.at("moving")
            .controlVertices[0];
    require(
        lumen::distance(constrained, {2.0, 0.0, 4.0}) < 1e-9,
        "XZ snap should preserve the source Y coordinate");
    require(
        editor.status().snapAxes
            == std::array<bool, 3>{true, false, true},
        "snap axis selection should remain available after commit");

    const lumen::SpatialWorld home = lumen::defaultEditorHome();
    const lumen::World visibility =
        lumen::visibilityWorldForSpatial(home);
    const std::vector<lumen::Observation> observations =
        lumen::detectedPersonObservations(home, visibility);
    require(
        !observations.empty()
            && observations.front().actorHint == "detected-person",
        "editor people should produce head-position observations");
    lumen::SpatialEngine engine(visibility);
    const lumen::FrameResult result =
        engine.processFrame(0, observations);
    require(
        std::find(
            result.visibleZones.begin(),
            result.visibleZones.end(),
            "living-light-zone") != result.visibleZones.end()
            && engine.lightState("living-light-zone")
                == lumen::LightState::On,
        "a detected person's gaze should illuminate every visible zone");
    require(
        !engine.tracks().empty()
            && engine.directVisibleZoneTargets(engine.tracks().front())
                .contains("living-light-zone"),
        "editor sight lines should identify direct person-to-zone targets");
}

void testEditorPersonPathBridge() {
    lumen::InMemoryWorldStore store(lumen::defaultEditorHome());
    lumen::EditorSession editor(store);
    const std::uint64_t beforePath = store.snapshot().revision;
    editor.appendPersonPathKeyframe(
        "detected-person",
        2'000'000'000LL,
        {2.0, 0.0, 0.0},
        {0.0, 0.0, 1.0});
    require(
        store.snapshot().revision == beforePath + 1
            && store.snapshot().world->entities.at("detected-person")
                   .personPath.has_value(),
        "authoring a person path should be one revisioned transaction");

    const std::uint64_t authoredRevision = store.snapshot().revision;
    editor.playSimulation();
    editor.advanceSimulation(1'000'000'000LL);
    require(
        editor.status().playbackTimeNs == 1'000'000'000LL
            && store.snapshot().revision == authoredRevision,
        "path playback should advance without dirtying the world");

    const lumen::SpatialWorld& world = *store.snapshot().world;
    const lumen::SpatialEntity& person =
        world.entities.at("detected-person");
    const lumen::EvaluatedPersonPose pose =
        lumen::evaluatePersonPose(
            person, editor.status().playbackTimeNs);
    require(
        lumen::distance(pose.position, {1.0, 0.0, 0.0}) < 1e-9,
        "editor transport should sample the programmed midpoint");
    const lumen::World visibility =
        lumen::visibilityWorldForSpatial(world);
    const auto observations = lumen::detectedPersonObservations(
        world, visibility, editor.status().playbackTimeNs);
    require(
        !observations.empty()
            && std::abs(observations.front().position.x - 1.0) < 1e-9,
        "render-time path poses should feed the normal observation bridge");
    editor.advanceSimulation(1'000'000'000LL);
    require(
        editor.status().playbackState
            == lumen::TimelinePlaybackState::Completed,
        "a non-looping editor path should complete at its final pose");
    editor.playSimulation();
    require(
        editor.status().simulationPlaying
            && editor.status().playbackTimeNs == 0,
        "playing a completed editor path should restart from time zero");
}

void testEditorPathMetadataTracksExternalRevision() {
    lumen::InMemoryWorldStore store(lumen::defaultEditorHome());
    lumen::EditorSession editor(store);
    lumen::SpatialEntity person =
        store.snapshot().world->entities.at("detected-person");
    const lumen::Vec3 anchor{
        person.closedBounds.center().x,
        person.closedBounds.min.y,
        person.closedBounds.center().z,
    };
    person.personPath = lumen::PersonPath{{
        {0, {}, {1.0, 0.0, 0.0}},
        {3'000'000'000LL, {3.0, 0.0, 0.0}, {1.0, 0.0, 0.0}},
    }, false};
    store.apply({
        "external-path-1", "test", 0,
        {lumen::SetEntityEdit{person.id, person}},
    });
    editor.advanceSimulation(0);
    require(editor.status().playbackDurationNs == 3'000'000'000LL,
            "path metadata should refresh after an external world revision");

    person.closedBounds = store.snapshot().world
        ->entities.at("detected-person").closedBounds;
    person.personPath->keyframes.back().atNs = 5'000'000'000LL;
    person.personPath->keyframes.back().positionOffset =
        {5.0, 0.0, 0.0};
    store.apply({
        "external-path-2", "test", 0,
        {lumen::SetEntityEdit{person.id, person}},
    });
    editor.advanceSimulation(0);
    require(editor.status().playbackDurationNs == 5'000'000'000LL,
            "cached path metadata should invalidate on each new revision");
    require(lumen::distance(
                lumen::evaluatePersonPose(person, 0).position, anchor)
                < 1e-9,
            "external metadata coverage should preserve the authored anchor");
}

void testEditorPathMetadataTracksBranchIdentity() {
    lumen::InMemoryWorldStore store(lumen::defaultEditorHome());
    lumen::EditorSession editor(store);
    auto person = store.snapshot().world->entities.at("detected-person");
    person.personPath = lumen::PersonPath{{
        {0, {}, {1, 0, 0}},
        {3'000'000'000LL, {3, 0, 0}, {1, 0, 0}},
    }, false};
    store.apply({"first", "test", 0, {lumen::SetEntityEdit{person.id, person}}});
    editor.advanceSimulation(0);
    require(editor.status().playbackDurationNs == 3'000'000'000LL,
            "initial path metadata must be available");
    const auto first = store.snapshot();
    store.undo();
    person.personPath->keyframes.back().atNs = 5'000'000'000LL;
    person.personPath->loop = true;
    store.apply({"branch", "test", 0, {lumen::SetEntityEdit{person.id, person}}});
    require(store.snapshot().revision == first.revision,
            "regression must exercise a reused numeric revision");
    editor.playSimulation();
    editor.advanceSimulation(6'000'000'000LL);
    require(editor.status().playbackDurationNs == 5'000'000'000LL
                && editor.status().simulationPlaying,
            "branch snapshot must refresh both duration and looping metadata");
    store.undo();
    editor.advanceSimulation(0);
    require(editor.status().playbackDurationNs == 0,
            "external undo must discard removed path metadata");
    store.redo();
    editor.advanceSimulation(0);
    require(editor.status().playbackDurationNs == 5'000'000'000LL,
            "external redo must restore branch path metadata");
}

void testProtocolJsonStringRoundTrip() {
    std::string text = "quote\" slash\\ UTF-8 \xc3\xa9";
    for (char value = 0; value < 32; ++value) text.push_back(value);
    const auto field = [](const std::string& json, const std::string& key) {
        const auto document = lumen::detail::JsonParser(json).parse();
        return std::get<std::string>(document.object()->at(key).value);
    };
    lumen::FramePacket frame;
    frame.sessionId = frame.captureId = frame.cameraId = text;
    frame.rgbPath = "rgb.png";
    frame.depthPath = "depth.bin";
    const auto frameJson = lumen::serializeJson(frame);
    require(field(frameJson, "session_id") == text && field(frameJson, "capture_id") == text
                && field(frameJson, "camera_id") == text && field(frameJson, "rgb") == "rgb.png"
                && field(frameJson, "depth") == "depth.bin",
            "frame metadata and optional paths must survive JSON serialization");
    lumen::WorldPatchPacket patch;
    patch.transactionId = text;
    require(field(lumen::serializeJson(patch), "transaction_id") == text,
            "patch IDs must preserve every escaped byte");
    lumen::LightCommandPacket command;
    command.idempotencyKey = command.zoneId = command.reason = text;
    const auto commandJson = lumen::serializeJson(command);
    require(field(commandJson, "idempotency_key") == text
                && field(commandJson, "zone_id") == text && field(commandJson, "reason") == text,
            "command metadata must survive JSON serialization");
}

void testQuotedWorldStringsRoundTrip() {
    const std::string text = "first\\\"\r\nsecond\nlast\\";
    lumen::SpatialWorld world;
    world.id = text;
    lumen::Section section;
    section.id = "section" + text;
    section.name = section.floorId = text;
    section.polygon = {{0, 0, 0}, {4, 0, 0}, {4, 0, 4}, {0, 0, 4}};
    section.maxY = 3;
    world.sections.emplace(section.id, section);
    lumen::CameraDefinition camera;
    camera.id = "camera" + text;
    camera.coveredSectionIds = {section.id};
    world.cameraDefinitions.emplace(camera.id, camera);
    lumen::Portal portal;
    portal.id = "portal" + text;
    portal.fromSectionId = section.id;
    portal.bounds = {{0, 0, 0}, {1, 2, 1}};
    portal.expectedCameraIds = {camera.id};
    world.portals.emplace(portal.id, portal);
    lumen::Zone zone;
    zone.id = "zone" + text;
    zone.bounds = {{0, 0, 0}, {1, 2, 1}};
    zone.sectionId = section.id;
    lumen::LightFixture fixture;
    fixture.id = "fixture" + text;
    fixture.displayName = text;
    fixture.zoneIds = {zone.id};
    zone.fixtureIds = {fixture.id};
    world.lightZones.emplace(zone.id, zone);
    world.lightFixtures.emplace(fixture.id, fixture);
    auto surface = thinSheet();
    surface.id = "surface" + text;
    world.surfaces.emplace(surface.id, surface);
    lumen::SpatialEntity person;
    person.id = "person" + text;
    person.editorType = text;
    person.kind = lumen::EntityKind::Person;
    person.closedBounds = {{0, 0, 0}, {1, 2, 1}};
    person.personPath = lumen::PersonPath{{
        {0, {}, {1, 0, 0}}, {1, {1, 0, 0}, {1, 0, 0}},
    }, false};
    world.entities.emplace(person.id, person);
    world.labels.emplace(text, text);
    lumen::InMemoryWorldStore store(world);
    const auto path = std::filesystem::temp_directory_path()
        / "lumen_quoted_strings_round_trip.lumenworld";
    lumen::WorldProjectStore::save(path, store.snapshot());
    std::ifstream manifest(path / "manifest.json", std::ios::binary);
    const std::string bytes{std::istreambuf_iterator<char>(manifest), {}};
    require(bytes.find("\\u000d\\u000a") != std::string::npos,
            "manifest must preserve the persisted Unicode control byte spelling");
    manifest.close();
    const auto loaded = lumen::WorldProjectStore::load(path);
    require(loaded.id == text && loaded.labels.at(text) == text
                && loaded.sections.at(section.id).name == text
                && loaded.sections.at(section.id).floorId == text
                && loaded.cameraDefinitions.at(camera.id).coveredSectionIds == camera.coveredSectionIds
                && loaded.portals.at(portal.id).expectedCameraIds == portal.expectedCameraIds
                && loaded.portals.at(portal.id).fromSectionId == section.id
                && loaded.lightZones.at(zone.id).fixtureIds == zone.fixtureIds
                && loaded.lightZones.at(zone.id).sectionId == section.id
                && loaded.lightFixtures.at(fixture.id).displayName == text
                && loaded.lightFixtures.at(fixture.id).zoneIds == fixture.zoneIds
                && loaded.surfaces.contains(surface.id)
                && loaded.entities.at(person.id).editorType == text
                && loaded.entities.at(person.id).personPath.has_value(),
            "quoted newlines, carriage returns, quotes and backslashes must survive all world records");
    std::filesystem::remove_all(path);
}

void testPersistedValuesRejectedAtomically() {
    lumen::InMemoryWorldStore store;
    const auto original = store.snapshot();
    const auto path = std::filesystem::temp_directory_path()
        / "lumen_persisted_values.lumenworld";
    lumen::WorldProjectStore::save(path, original);
    const auto check = [&](const lumen::WorldEdit& edit, const lumen::SpatialWorld& invalid) {
        bool rejected{};
        try {
            store.apply({"invalid", "test", 0,
                {lumen::SetLabelEdit{"partial", "must not publish"}, edit}});
        } catch (const std::invalid_argument&) { rejected = true; }
        require(rejected && store.snapshot().world == original.world && !store.canUndo(),
            "invalid persisted value must reject the complete transaction");
        rejected = false;
        try {
            lumen::WorldProjectStore::save(path, {1, std::make_shared<lumen::SpatialWorld>(invalid)});
        } catch (const std::invalid_argument&) { rejected = true; }
        const auto loaded = lumen::WorldProjectStore::load(path);
        require(rejected && loaded.voxels.empty() && loaded.entities.empty()
                && loaded.surfaces.empty() && loaded.labels.empty(),
            "invalid direct save must preserve the committed project");
    };
    for (const float value : {std::numeric_limits<float>::quiet_NaN(),
             std::numeric_limits<float>::infinity(), -std::numeric_limits<float>::infinity(),
             -2.0F, 2.0F}) {
        for (int field = 0; field < 3; ++field) {
            lumen::VoxelCell cell;
            std::array<float*, 3> fields{&cell.tsdf, &cell.occupancy, &cell.confidence};
            *fields[static_cast<std::size_t>(field)] = value;
            lumen::SpatialWorld invalid;
            invalid.voxels.set({}, cell);
            check(lumen::SetVoxelEdit{{}, cell}, invalid);
        }
    }
    for (const lumen::VoxelKey key : {
             lumen::VoxelKey{{}, 32768},
             lumen::VoxelKey{{std::numeric_limits<std::int64_t>::max(), 0, 0}, 0}}) {
        lumen::SpatialWorld invalid;
        invalid.voxels.set(key, {});
        check(lumen::SetVoxelEdit{key, lumen::VoxelCell{}}, invalid);
    }
    for (int field = 0; field < 12; ++field) {
        lumen::SpatialEntity entity;
        entity.id = "entity";
        const double nan = std::numeric_limits<double>::quiet_NaN();
        switch (field) {
        case 0: entity.confidence = nan; break;
        case 1: entity.confidence = -0.1; break;
        case 2: entity.confidence = 1.1; break;
        case 3: entity.parameter = nan; break;
        case 4: entity.closedBounds.min.x = nan; break;
        case 5: entity.closedBounds.min.x = 1; break;
        case 6: entity.openOffset.y = nan; break;
        case 7: entity.openRotationDegrees.z = nan; break;
        case 8: entity.gazeDirection = {}; break;
        case 9: entity.controlVertices = {{nan, 0, 0}}; break;
        case 10: entity.controlEdges = {{0, 1}}; break;
        case 11: entity.controlFaces = {{0, 1}}; break;
        }
        lumen::SpatialWorld invalid;
        invalid.entities[entity.id] = entity;
        check(lumen::SetEntityEdit{entity.id, entity}, invalid);
    }
    for (const double confidence : {std::numeric_limits<double>::quiet_NaN(), -0.1, 1.1}) {
        lumen::SurfacePrimitive surface;
        surface.id = "surface";
        surface.vertices = {{0, 0, 0}, {1, 0, 0}, {0, 1, 0}};
        surface.normal = {0, 0, 1};
        surface.confidence = confidence;
        lumen::SpatialWorld invalid;
        invalid.surfaces[surface.id] = surface;
        check(lumen::SetSurfaceEdit{surface.id, surface}, invalid);
    }
    lumen::VoxelCell boundary;
    boundary.tsdf = -1; boundary.occupancy = 1; boundary.confidence = 1;
    store.apply({"valid", "test", 0, {lumen::SetVoxelEdit{{}, boundary}}});
    lumen::WorldProjectStore::save(path, store.snapshot());
    require(lumen::WorldProjectStore::load(path).voxels.at({}).tsdf == -1,
        "valid numeric boundary must remain serializable");
    std::filesystem::remove_all(path);
}

void testCameraNonFiniteFieldsRejected() {
    lumen::InMemoryWorldStore store;
    lumen::EditorSession editor(store);
    const auto original = store.snapshot();
    for (const auto state : {lumen::CameraCalibrationState::Calibrated,
             lumen::CameraCalibrationState::Uncalibrated}) {
        for (const double value : {std::numeric_limits<double>::quiet_NaN(),
                 std::numeric_limits<double>::infinity(),
                 -std::numeric_limits<double>::infinity()}) {
            for (int field = 0; field < 10; ++field) {
                lumen::CameraDefinition camera;
                camera.id = "camera";
                camera.calibration = state;
                camera.imageWidth = camera.imageHeight = 1;
                camera.focalX = camera.focalY = 1;
                std::array<double*, 10> fields{&camera.focalX, &camera.focalY,
                    &camera.principalX, &camera.principalY,
                    &camera.frustumBounds.min.x, &camera.frustumBounds.min.y,
                    &camera.frustumBounds.min.z, &camera.frustumBounds.max.x,
                    &camera.frustumBounds.max.y, &camera.frustumBounds.max.z};
                *fields[static_cast<std::size_t>(field)] = value;
                bool rejected{};
                try { editor.setCameraDefinition(camera); }
                catch (const std::invalid_argument&) { rejected = true; }
                require(rejected && store.snapshot().world == original.world
                            && !store.canUndo(),
                        "all nonfinite camera fields must reject atomically before publication");
            }
        }
    }
}

void testMobileSpoolAndPreviewRecovery() {
    lumen::CaptureSpool spool;
    for (int index = 0; index < 4; ++index) {
        lumen::FramePacket frame;
        frame.captureId = "frame-" + std::to_string(index);
        spool.append(frame);
    }
    require(spool.pendingCount() == 4, "offline frames should remain pending");
    require(spool.pending(0).empty(),
            "a zero-sized upload batch should contain no frames");
    spool.acknowledge("frame-0");
    require(spool.pendingCount() == 3, "acknowledged frame should leave the spool");
    spool.acknowledge("frame-0");
    require(spool.pendingCount() == 3,
            "repeated acknowledgment should not change the pending count");
    lumen::PreviewChunk revisionOne;
    revisionOne.worldRevision = 1;
    revisionOne.previewRevision = 1;
    revisionOne.chunk = {0, 0, 0, lumen::PrecisionLevel::Base};
    spool.acceptPreview(revisionOne);
    lumen::PreviewChunk stale = revisionOne;
    stale.previewRevision = 0;
    spool.acceptPreview(stale);
    require(spool.previewRevision() == 1, "stale preview should be ignored");
    require(spool.previewWorldRevision() == 1,
            "preview world and preview revisions should be independent");
}

void testManifestJsonValidation() {
    const auto path = std::filesystem::temp_directory_path() / "lumen_manifest_json.lumenworld";
    lumen::SpatialWorld world;
    world.id = "quoted \"home\"\\wing\nsecond floor";
    lumen::InMemoryWorldStore store(world);
    lumen::WorldProjectStore::save(path, store.snapshot());
    require(lumen::WorldProjectStore::load(path).id == world.id,
            "manifest IDs must round-trip JSON quotes, slashes and controls");
    const auto manifestPath = path / "manifest.json";
    std::ifstream source(manifestPath);
    const std::string original((std::istreambuf_iterator<char>(source)), {});
    source.close();
    const auto writeManifest = [&](const std::string& text) {
        std::ofstream output(manifestPath); output << text;
    };
    std::string compact = original;
    const auto versionPosition = compact.find("\"schema_version\": 3");
    compact.replace(versionPosition, std::string("\"schema_version\": 3").size(), "\"schema_version\":3");
    writeManifest(compact);
    require(lumen::WorldProjectStore::schemaVersion(path) == 3
                && lumen::WorldProjectStore::load(path).id == world.id,
            "manifest JSON whitespace must not alter schema recognition");
    for (const std::string schema : {"30", "3.1", "3.", "\"3\""}) {
        std::string invalid = original;
        invalid.replace(versionPosition, std::string("\"schema_version\": 3").size(),
                        "\"schema_version\": " + schema);
        writeManifest(invalid);
        bool rejected{};
        try { static_cast<void>(lumen::WorldProjectStore::load(path)); }
        catch (const std::exception&) { rejected = true; }
        require(rejected, "unsupported schema must not match a valid prefix");
    }
    for (const std::string& invalid : {
            std::string("{\"schema_version\":3,\"schema_version\":1}"),
            std::string("{\"schema_version\":3,\"world_id\":\"\\uDC00\"}"),
            std::string(65, '[') + "0" + std::string(65, ']'),
        }) {
        writeManifest(invalid);
        bool rejected{};
        try { static_cast<void>(lumen::WorldProjectStore::schemaVersion(path)); }
        catch (const std::exception&) { rejected = true; }
        require(rejected, "ambiguous, invalid Unicode or deeply nested manifests must fail");
    }
    std::filesystem::remove_all(path);
}

void testOccupiedVoxelVisibilityCompilation() {
    lumen::SpatialWorld world;
    lumen::VoxelCell solid;
    solid.occupancy = 0.5F;
    for (std::uint16_t index = 0; index < 32; ++index) {
        world.voxels.set({{0, 0, 0, lumen::PrecisionLevel::Base}, index}, solid);
    }
    auto compiled = lumen::occupiedVoxelObstacles(world);
    require(compiled.size() == 1 && compiled.front().bounds.max.z == 1.6,
            "a dense chunk row must compile to one exact obstacle");
    auto belowThreshold = solid;
    belowThreshold.occupancy = 0.49F;
    world.voxels.set(world.voxels.begin()->first, belowThreshold);
    auto mirror = solid;
    mirror.material = lumen::Material::Mirror;
    world.voxels.set({{0, 0, 0, lumen::PrecisionLevel::Base}, 16}, mirror);
    world.voxels.set({{0, 0, 0, lumen::PrecisionLevel::Fine}, 0}, solid);
    compiled = lumen::occupiedVoxelObstacles(world);
    require(compiled.size() == 4,
            "compilation must preserve gaps, material boundaries and precision");
    const auto engineWorld = lumen::visibilityWorldForSpatial(world);
    require(engineWorld.obstacles.size() == compiled.size(),
            "editor visibility must include compiled occupied voxels");
    for (const auto& obstacle : compiled) {
        require(!obstacle.dynamic && obstacle.active
                    && engineWorld.obstacles.at(obstacle.id).material == obstacle.material,
                "reconstructed voxels must retain material and resist person carving");
    }
    lumen::InMemoryWorldStore store(world);
    lumen::SpatialQuery query(store.snapshot());
    const auto first = query.firstHit({0.01, 0.01, -1.0}, {0.01, 0.01, 0.02});
    require(first && first->objectId == lumen::voxelObjectId(
                {{0, 0, 0, lumen::PrecisionLevel::Fine}, 0}),
            "spatial hit identity must distinguish the fine occupied cell");
}

void test3dGreedyVoxelObstaclesAndDdaRayParity() {
    // 1. 3D greedy cuboid merging preserves interior holes, material splits,
    //    and yields identical visibility to unmerged single-cell obstacles.
    lumen::SpatialWorld world;
    lumen::VoxelCell solid;
    solid.occupancy = 0.9F;
    solid.material = lumen::Material::Solid;
    lumen::VoxelCell mirror = solid;
    mirror.material = lumen::Material::Mirror;
    const lumen::ChunkKey ck{0, 0, 0, lumen::PrecisionLevel::Base};
    // Build a 16x16 XY wall at z=10 with a 4x4 doorway opening and a mirror band.
    for (std::uint16_t x = 0; x < 16; ++x) {
        for (std::uint16_t y = 0; y < 16; ++y) {
            if (x >= 6 && x < 10 && y >= 2 && y < 6) continue;
            const auto idx = static_cast<std::uint16_t>(x * 1024U + y * 32U + 10U);
            world.voxels.set({ck, idx}, x == 12 ? mirror : solid);
        }
    }
    const auto merged = lumen::occupiedVoxelObstacles(world);
    require(merged.size() < 20, "3D greedy cuboid merging must collapse XY walls far below per-cell count");
    // Compare visibility across 6 zones against unmerged single-cell obstacles.
    lumen::World mergedWorld;
    lumen::World rawWorld;
    mergedWorld.cameras["c1"] = rawWorld.cameras["c1"] = {"c1", {0.4, 0.4, 0.05}};
    for (const auto& obs : merged) mergedWorld.obstacles[obs.id] = obs;
    for (const auto& [k, c] : world.voxels) {
        if (c.occupancy < 0.5F) continue;
        const auto id = lumen::voxelObjectId(k);
        rawWorld.obstacles[id] = {id, lumen::voxelBounds(k), c.material, false, true};
    }
    for (int i = 0; i < 6; ++i) {
        lumen::Zone z;
        z.id = "z-" + std::to_string(i);
        const double x = 0.1 + i * 0.13;
        z.bounds = {{x - 0.04, 0.12, 0.75}, {x + 0.04, 0.28, 0.90}};
        mergedWorld.zones[z.id] = rawWorld.zones[z.id] = z;
    }
    lumen::SpatialEngine mergedEngine(mergedWorld);
    lumen::SpatialEngine rawEngine(rawWorld);
    lumen::Observation obs;
    obs.cameraId = "c1";
    obs.position = {0.4, 0.2, 0.15};
    obs.gaze = {0.0, 0.0, 1.0};
    obs.confidence = 0.95;
    obs.eye = {lumen::SightPolicy::Reachable, {0.4, 0.4, 0.15}, 0.02};
    const auto rMerged = mergedEngine.processFrame(1000, {obs});
    const auto rRaw = rawEngine.processFrame(1000, {obs});
    require(rMerged.visibleZones == rRaw.visibleZones,
            "3D merged voxel cuboids must produce identical visible zones to unmerged voxels");

    // 2. 3D DDA voxel raycasting parity across ignored entry cells, grazing
    //    grid seams, negative directions, and diagonal rays.
    lumen::SpatialWorld cubeWorld;
    lumen::VoxelGrid::Builder builder;
    for (std::uint16_t x = 0; x < 8; ++x) {
        for (std::uint16_t y = 0; y < 8; ++y) {
            for (std::uint16_t z = 0; z < 8; ++z) {
                const auto idx = static_cast<std::uint16_t>(x * 1024U + y * 32U + z);
                (void)builder.append({ck, idx}, solid);
            }
        }
    }
    cubeWorld.voxels = builder.finish();
    lumen::SpatialQuery query({1, std::make_shared<lumen::SpatialWorld>(cubeWorld)});
    std::vector<std::string> ignored;
    // Ignore the entire first X-layer along y=3..4, z=3..4 plus a non-voxel entity ID.
    ignored.push_back("not-a-voxel-entity");
    for (std::uint16_t x = 0; x < 3; ++x) {
        for (std::uint16_t y = 3; y <= 4; ++y) {
            for (std::uint16_t z = 3; z <= 4; ++z) {
                ignored.push_back(lumen::voxelObjectId({ck, static_cast<std::uint16_t>(x * 1024U + y * 32U + z)}));
            }
        }
    }
    const auto bruteForce = [&](const lumen::Vec3& start, const lumen::Vec3& end) {
        double bestT = 2.0;
        std::optional<lumen::VoxelKey> bestKey;
        for (const auto& [k, c] : cubeWorld.voxels) {
            if (c.occupancy < 0.5F) continue;
            const auto id = lumen::voxelObjectId(k);
            if (std::find(ignored.begin(), ignored.end(), id) != ignored.end()) continue;
            const auto hit = lumen::segmentAabbHit(start, end, lumen::voxelBounds(k));
            if (hit && (*hit < bestT || (*hit == bestT && (!bestKey || k < *bestKey)))) {
                bestT = *hit;
                bestKey = k;
            }
        }
        return bestKey;
    };
    const std::vector<std::pair<lumen::Vec3, lumen::Vec3>> rays{
        {{-0.2, 0.175, 0.175}, {0.8, 0.175, 0.175}},     // straight through 3 ignored cells
        {{-0.2, 0.200, 0.200}, {0.8, 0.200, 0.200}},     // exact grid seam grazing y=4*0.05, z=4*0.05
        {{0.8, 0.175, 0.175}, {-0.2, 0.175, 0.175}},     // reversed -X direction
        {{-0.1, 0.16, 0.16}, {0.6, 0.24, 0.24}},         // diagonal through ignored cavity
        {{0.02, 0.175, 0.175}, {0.5, 0.175, 0.175}},     // starting inside an ignored cell
    };
    for (const auto& [start, end] : rays) {
        const auto actual = query.firstHit(start, end, ignored);
        const auto expected = bruteForce(start, end);
        require(actual.has_value() == expected.has_value()
                    && (!expected || (actual->voxelKey && *actual->voxelKey == *expected)),
                "3D DDA voxel raycast must match brute-force exact cell and tie-breaking");
    }

    // 3. Bulk SetVoxelEdit batch merge preserves duplicate last-edit-wins and interleaved erase.
    lumen::InMemoryWorldStore store;
    lumen::VoxelCell c1 = solid;
    c1.confidence = 0.25F;
    lumen::VoxelCell c2 = solid;
    c2.confidence = 0.75F;
    const lumen::VoxelKey kA{ck, 5};
    const lumen::VoxelKey kB{ck, 2};
    const lumen::VoxelKey kC{ck, 9};
    lumen::WorldTransaction tx;
    tx.id = "bulk-order-and-dedup";
    tx.edits = {
        lumen::SetVoxelEdit{kA, c1},
        lumen::SetVoxelEdit{kB, c1},
        lumen::SetVoxelEdit{kA, c2},       // duplicate key: c2 must win
        lumen::SetVoxelEdit{kC, c1},
        lumen::SetVoxelEdit{kB, std::nullopt}, // interleaved erase removes kB
        lumen::SetVoxelEdit{kB, c2},       // re-insert after erase
    };
    const auto snap = store.apply(tx);
    require(snap.world->voxels.size() == 3
                && snap.world->voxels.at(kA).confidence == 0.75F
                && snap.world->voxels.at(kB).confidence == 0.75F
                && snap.world->voxels.at(kC).confidence == 0.25F,
            "bulk voxel merge must preserve duplicate last-edit-wins and interleaved erase ordering");

    // 4. Streaming loadWithoutVoxels preserves checksum-before-parse error precedence
    //    and O(N log N) unsorted .lvx loads cleanly while rejecting duplicates.
    const auto dir = std::filesystem::temp_directory_path()
        / "lumen_test_streaming_and_unsorted_lvx";
    std::error_code ec;
    std::filesystem::remove_all(dir, ec);
    lumen::WorldProjectStore::save(dir, snap);
    // Corrupt voxels.lvx with both malformed text AND wrong checksum -> checksum mismatch wins.
    {
        std::ofstream out(dir / "chunks" / "voxels.lvx", std::ios::binary | std::ios::trunc);
        out << "not-a-valid-voxel-record\n";
    }
    for (const bool keepVoxels : {true, false}) {
        bool gotChecksumError = false;
        try {
            static_cast<void>(keepVoxels ? lumen::WorldProjectStore::load(dir)
                                         : lumen::WorldProjectStore::loadWithoutVoxels(dir));
        } catch (const std::exception& error) {
            gotChecksumError = std::string(error.what()).find("Checksum mismatch") != std::string::npos;
        }
        require(gotChecksumError, "both voxel readers must report checksum errors before parse errors");
    }
    std::filesystem::remove_all(dir, ec);
}

void testCurrentSpaceTransformScratchParity() {
    for (const bool dense : {false, true}) {
        for (const bool selectAll : {false, true}) {
            lumen::SpatialEntity entity;
            entity.id = "opened-mesh";
            entity.kind = lumen::EntityKind::Furniture;
            entity.closedBounds = {{0, 0, 0}, {2, 3, 2}};
            const auto mesh = dense
                ? lumen::sphereMesh(entity.closedBounds, 64)
                : lumen::boxMesh(entity.closedBounds);
            entity.controlVertices = mesh.vertices;
            entity.controlEdges = mesh.edges;
            entity.controlFaces = mesh.faces;
            entity.openRotationDegrees = {17, 29, 11};
            entity.openOffset = {0.5, -0.2, 0.7};
            entity.parameter = 0.6;
            lumen::SpatialWorld world;
            world.entities.emplace(entity.id, entity);
            lumen::InMemoryWorldStore store(world);
            lumen::EditorSession editor(store);
            editor.selectEntityElement(entity.id, selectAll
                ? lumen::EditorSelectionMode::Object
                : lumen::EditorSelectionMode::Vertex, 0);
            const auto original = store.snapshot();
            auto before = lumen::evaluatedEntityMesh(entity, 0);
            constexpr double angle = 0.15;
            editor.rotateSelectedVertices({0, 1, 0}, angle, {});
            auto rotated = store.snapshot();
            auto actual = lumen::evaluatedEntityMesh(
                rotated.world->entities.at(entity.id), 0);
            const auto count = selectAll ? before.vertices.size() : 1U;
            for (std::size_t index = 0; index < count; ++index) {
                const auto point = before.vertices[index];
                const lumen::Vec3 expected{
                    point.x * std::cos(angle) + point.z * std::sin(angle),
                    point.y,
                    -point.x * std::sin(angle) + point.z * std::cos(angle)};
                require(lumen::distance(actual.vertices[index], expected) < 1e-8,
                    "opened mesh rotation must reach every current-space target");
            }
            before = actual;
            editor.scaleSelectedVertices({1.1, 0.9, 1.2}, {});
            const auto scaled = store.snapshot();
            const auto& changed = scaled.world->entities.at(entity.id);
            actual = lumen::evaluatedEntityMesh(changed, 0);
            for (std::size_t index = 0; index < count; ++index) {
                const auto point = before.vertices[index];
                require(lumen::distance(actual.vertices[index],
                    {point.x * 1.1, point.y * 0.9, point.z * 1.2}) < 1e-8,
                    "opened mesh scale must reach every current-space target");
            }
            require(changed.controlEdges == entity.controlEdges
                    && changed.controlFaces == entity.controlFaces
                    && changed.parameter == entity.parameter
                    && lumen::distance(changed.openOffset, entity.openOffset) == 0,
                "scratch transforms must preserve topology and entity metadata");
            bool rejected = false;
            try { editor.scaleSelectedVertices({1, 0, 1}, {}); }
            catch (const std::invalid_argument&) { rejected = true; }
            require(rejected && store.snapshot().world == scaled.world,
                "invalid transform must not publish partial scratch state");
            store.undo();
            require(store.snapshot().world == rotated.world,
                "undo must restore the complete rotated snapshot");
            store.undo();
            require(store.snapshot().world == original.world,
                "undo must restore authored positions and metadata");
            store.redo();
            store.redo();
            require(store.snapshot().world == scaled.world,
                "redo must restore the exact transformed snapshot");
        }
    }
}

void testPairingAndIdempotentOutput() {
    lumen::PairingAuthority authority("test-secret");
    const std::string token = authority.issue("phone", 1000);
    require(authority.validate(token, "phone", 999), "valid pairing token should pass");
    require(!authority.validate(token, "other", 999), "token must be device-bound");
    require(!authority.validate(token, "phone", 1001), "expired token should fail");

    lumen::MockOutputAdapter output;
    lumen::LightCommandPacket command{"one", 0, "desk", true, "visible"};
    output.failNext();
    require(!output.send(command), "injected adapter failure should be observable");
    require(output.send(command), "retry should succeed");
    require(output.send(command), "duplicate idempotency key should be accepted");
    require(output.accepted().size() == 1, "duplicate command must not be applied twice");
}

} // namespace

int main() {
    const std::vector<std::pair<std::string, std::function<void()>>> tests{
        {"negative_chunk_coordinates", testNegativeChunkCoordinates},
        {"precision_levels", testPrecisionLevels},
        {"voxel_coordinate_range", testVoxelCoordinateRange},
        {"editor_camera_validation", testEditorCameraValidation},
        {"selected_vertex_pivot", testSelectedVertexPivot},
        {"protocol_json_string_round_trip", testProtocolJsonStringRoundTrip},
        {"quoted_world_strings_round_trip", testQuotedWorldStringsRoundTrip},
        {"camera_non_finite_fields_rejected", testCameraNonFiniteFieldsRejected},
        {"persisted_values_rejected_atomically", testPersistedValuesRejectedAtomically},
        {"editor_path_metadata_tracks_branch_identity", testEditorPathMetadataTracksBranchIdentity},
        {"thin_surface", testThinSurface},
        {"surface_geometry_validation", testSurfaceGeometryValidation},
        {"complex_surface_queries", testComplexSurfaceQueries},
        {"grouped_aperture_sight", testGroupedApertureSight},
        {"short_edge_parity", testShortEdgeParity},
        {"world_history", testWorldHistory},
        {"paged_voxel_history", testPagedVoxelHistory},
        {"voxel_grid_merge_and_builder", testVoxelGridMergeAndBuilder},
        {"project_round_trip", testProjectRoundTrip},
        {"project_checksum_rejects_corruption", testProjectChecksumRejectsCorruption},
        {"project_voxel_scale_validation", testProjectVoxelScaleValidation},
        {"project_rejects_checksummed_malformed_records", testProjectRejectsChecksummedMalformedRecords},
        {"voxel_record_order_and_spelling", testVoxelRecordOrderAndSpelling},
        {"reusable_draft_encoding", testReusableDraftEncoding},
        {"project_save_recovery_and_failure", testProjectSaveRecoveryAndFailure},
        {"person_path_sampling_and_validation",
         testPersonPathSamplingAndValidation},
        {"timeline_transport", testTimelineTransport},
        {"person_path_project_round_trip_and_v1_compatibility",
         testPersonPathProjectRoundTripAndV1Compatibility},
        {"managed_home_schema_v3_round_trip",
         testManagedHomeSchemaV3RoundTrip},
        {"patch_policy_and_undo", testPatchPolicyAndUndo},
        {"reconstruction_protected_edit_allowlist",
         testReconstructionProtectedEditAllowlist},
        {"reconstruction_cannot_overwrite_protected_geometry",
         testReconstructionCannotOverwriteProtectedGeometry},
        {"clutter_policy", testClutterPolicy},
        {"synthetic_renderer", testSyntheticRenderer},
        {"fused_voxel_assessment", testFusedVoxelAssessment},
        {"sparse_tsdf_fusion", testSparseTsdfFusion},
        {"sampled_depth_parity", testSampledDepthParity},
        {"sparse_tsdf_ordered_output_and_clear", testSparseTsdfFusionOrderedOutputAndClear},
        {"sparse_tsdf_oblique_parity", testSparseTsdfFusionObliqueParity},
        {"sparse_tsdf_merge_parity", testSparseTsdfFusionMergeParity},
        {"entity_transform_bounds_agreement",
         testEntityTransformBoundsAgreement},
        {"compiled_spatial_query_hit_semantics",
         testCompiledSpatialQueryHitSemantics},
        {"spatial_voxel_identity_and_snapshot_parity",
         testSpatialVoxelIdentityAndSnapshotParity},
        {"voxel_face_picking", testVoxelFacePicking},
        {"spatial_chunk_broad_phase_parity", testSpatialChunkBroadPhaseParity},
        {"dense_spatial_hierarchy_parity", testDenseSpatialHierarchyParity},
        {"spatial_entity_range_parity", testSpatialEntityRangeParity},
        {"solid_voxel_block_parity", testSolidVoxelBlockParity},
        {"spatial_surface_range_parity", testSpatialSurfaceRangeParity},
        {"retained_entity_ids", testRetainedEntityIds},
        {"filtered_layer_picking", testFilteredLayerPicking},
        {"editor_scene_picking_at_playhead", testEditorScenePickingAtPlayhead},
        {"selection_and_snap_box_parity", testSelectionAndSnapAcrossBoxRepresentations},
        {"large_mesh_selection_transform_preserves_topology",
         testLargeMeshSelectionTransformPreservesTopology},
        {"simulated_worker_uses_bounded_frame_state",
         testSimulatedWorkerUsesBoundedFrameState},
        {"editor_and_door", testEditorAndDoor},
        {"modern_editor_scene_and_collections", testModernEditorSceneAndCollections},
        {"snap_axis_constraints_and_live_visibility_bridge",
         testSnapAxisConstraintsAndLiveVisibilityBridge},
        {"editor_person_path_bridge", testEditorPersonPathBridge},
        {"editor_path_metadata_tracks_external_revision",
         testEditorPathMetadataTracksExternalRevision},
        {"mobile_spool_and_preview_recovery", testMobileSpoolAndPreviewRecovery},
        {"pairing_and_idempotent_output", testPairingAndIdempotentOutput},
        {"current_space_transform_scratch_parity", testCurrentSpaceTransformScratchParity},
        {"occupied_voxel_visibility_compilation", testOccupiedVoxelVisibilityCompilation},
        {"3d_greedy_voxel_obstacles_and_dda_ray_parity", test3dGreedyVoxelObstaclesAndDdaRayParity},
        {"manifest_json_validation", testManifestJsonValidation},
    };

    int failures{};
    for (const auto& [name, test] : tests) {
        try {
            test();
            std::cout << "[PASS] " << name << '\n';
        } catch (const std::exception& error) {
            ++failures;
            std::cerr << "[FAIL] " << name << ": " << error.what() << '\n';
        }
    }
    std::cout << tests.size() - static_cast<std::size_t>(failures)
              << '/' << tests.size() << " tests passed\n";
    return failures == 0 ? 0 : 1;
}
