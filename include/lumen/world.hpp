#pragma once

#include "lumen/math.hpp"
#include "lumen/model.hpp"

#include <array>
#include <compare>
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <iterator>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <variant>
#include <vector>

namespace lumen {

inline constexpr double kBaseVoxelSizeM = 0.05;
inline constexpr std::int64_t kVoxelsPerChunk = 32;

enum class PrecisionLevel : std::uint8_t { Base = 0, Fine = 1, Detail = 2 };
enum class Provenance : std::uint8_t { Reconstructed, Authored, Imported };
enum class SemanticClass : std::uint8_t {
    Unknown,
    Structure,
    Door,
    Window,
    Fixture,
    Furniture,
    Clutter,
};
enum class EntityKind : std::uint8_t {
    HingedDoor,
    SlidingPanel,
    Window,
    Camera,
    LightZone,
    Mirror,
    Furniture,
    Articulated,
    Person,
};

enum class TimelinePlaybackState : std::uint8_t {
    Paused,
    Playing,
    Completed,
};

enum class TimelineRate : std::uint8_t {
    Quarter,
    Half,
    Normal,
    Double,
    Quadruple,
};

[[nodiscard]] double voxelSize(PrecisionLevel precision);
[[nodiscard]] std::string toString(PrecisionLevel value);
[[nodiscard]] std::string toString(Provenance value);
[[nodiscard]] std::string toString(SemanticClass value);
[[nodiscard]] std::string toString(EntityKind value);
[[nodiscard]] PrecisionLevel parsePrecisionLevel(const std::string& value);
[[nodiscard]] Provenance parseProvenance(const std::string& value);
[[nodiscard]] SemanticClass parseSemanticClass(const std::string& value);
[[nodiscard]] EntityKind parseEntityKind(const std::string& value);

struct ChunkKey {
    std::int64_t x{};
    std::int64_t y{};
    std::int64_t z{};
    PrecisionLevel precision{PrecisionLevel::Base};

    auto operator<=>(const ChunkKey&) const = default;
};

struct VoxelKey {
    ChunkKey chunk;
    std::uint16_t localIndex{};

    auto operator<=>(const VoxelKey&) const = default;
};

[[nodiscard]] std::string voxelObjectId(const VoxelKey& key);

struct VoxelAddress {
    VoxelKey key;
    std::int32_t localX{};
    std::int32_t localY{};
    std::int32_t localZ{};
};

struct VoxelCell {
    float tsdf{1.0F};
    float occupancy{};
    float confidence{};
    SemanticClass semantic{SemanticClass::Unknown};
    Material material{Material::Solid};
    std::uint64_t lastObservedRevision{};
    Provenance provenance{Provenance::Reconstructed};
    bool locked{};

    [[nodiscard]] bool operator==(const VoxelCell&) const = default;
};

// Ordered snapshots share unchanged pages. Only explicit writes can detach a
// page, so no mutable cell or iterator can outlive a copy and change its past.
// As with a sorted vector, writes invalidate iterators into the edited grid.
class VoxelGrid {
    struct Storage;

public:
    using key_type = VoxelKey;
    using mapped_type = VoxelCell;
    using Record = std::pair<VoxelKey, VoxelCell>;

    class const_iterator {
    public:
        using iterator_category = std::forward_iterator_tag;
        using value_type = Record;
        using difference_type = std::ptrdiff_t;
        using pointer = const Record*;
        using reference = const Record&;

        const_iterator() = default;
        reference operator*() const;
        pointer operator->() const { return &**this; }
        const_iterator& operator++();
        const_iterator operator++(int) {
            auto previous = *this;
            ++*this;
            return previous;
        }
        bool operator==(const const_iterator&) const = default;

    private:
        friend class VoxelGrid;
        const_iterator(const Storage* storage, std::size_t page, std::size_t offset)
            : storage_(storage), page_(page), offset_(offset) {}
        const Storage* storage_{};
        std::size_t page_{};
        std::size_t offset_{};
    };

    [[nodiscard]] std::size_t size() const;
    [[nodiscard]] bool empty() const { return size() == 0; }
    [[nodiscard]] const_iterator begin() const { return {storage_.get(), 0, 0}; }
    [[nodiscard]] const_iterator end() const;
    [[nodiscard]] const_iterator find(const VoxelKey& key) const;
    [[nodiscard]] bool contains(const VoxelKey& key) const { return find(key) != end(); }
    [[nodiscard]] const VoxelCell& at(const VoxelKey& key) const;
    [[nodiscard]] bool sharesStorageWith(const VoxelGrid& other) const {
        return storage_ == other.storage_;
    }

    std::pair<const_iterator, bool> emplace(VoxelKey key, VoxelCell value);
    void set(VoxelKey key, VoxelCell value);
    void erase(const VoxelKey& key);

private:
    [[nodiscard]] const_iterator lowerBound(const VoxelKey& key) const;
    Storage& writable();
    std::shared_ptr<Storage> storage_;
};

struct SurfacePrimitive {
    std::string id;
    // Planar outline with finite nonzero signed area. Spatial queries use
    // even-odd containment, including concave outlines and either winding.
    std::vector<Vec3> vertices;
    Vec3 normal;
    Material material{Material::Solid};
    SemanticClass semantic{SemanticClass::Structure};
    double confidence{1.0};
    Provenance provenance{Provenance::Authored};
    bool dynamic{};
    bool active{true};
    bool locked{};

    [[nodiscard]] bool operator==(const SurfacePrimitive&) const = default;
};

struct PersonPathKeyframe {
    std::int64_t atNs{};
    Vec3 positionOffset;
    Vec3 gazeDirection{0.0, 0.0, 1.0};

    [[nodiscard]] bool operator==(const PersonPathKeyframe&) const = default;
};

struct PersonPath {
    std::vector<PersonPathKeyframe> keyframes;
    bool loop{};

    [[nodiscard]] bool operator==(const PersonPath&) const = default;
};

struct EvaluatedPersonPose {
    Vec3 position;
    Vec3 gazeDirection{0.0, 0.0, 1.0};
};

struct SpatialEntity {
    std::string id;
    EntityKind kind{EntityKind::Furniture};
    Aabb closedBounds;
    Vec3 openOffset;
    Vec3 openRotationDegrees;
    double parameter{};
    double confidence{1.0};
    bool dynamic{true};
    bool active{true};
    bool locked{};
    std::vector<Vec3> controlVertices;
    std::vector<std::array<std::uint16_t, 2>> controlEdges;
    std::vector<std::vector<std::uint16_t>> controlFaces;
    std::string editorType;
    Vec3 gazeDirection{0.0, 0.0, 1.0};
    std::optional<PersonPath> personPath{};

    [[nodiscard]] Aabb currentBounds() const;

    [[nodiscard]] bool operator==(const SpatialEntity&) const = default;
};

[[nodiscard]] bool validatePersonPath(
    const PersonPath& path, std::string& reason);
[[nodiscard]] std::int64_t personPathDuration(const PersonPath& path);
[[nodiscard]] EvaluatedPersonPose evaluatePersonPose(
    const SpatialEntity& entity, std::int64_t atNs);
[[nodiscard]] Aabb personPathSweptBounds(const SpatialEntity& entity);

class TimelineTransport {
public:
    static constexpr std::int64_t kStepNs = 1'000'000'000LL / 120LL;

    [[nodiscard]] TimelinePlaybackState state() const;
    [[nodiscard]] std::int64_t playheadNs() const;
    [[nodiscard]] TimelineRate rate() const;

    void play();
    void pause();
    void resume();
    void seek(
        std::int64_t atNs, std::int64_t durationNs, bool hasLoopingPaths);
    void reset();
    void setRate(TimelineRate rate);
    void advance(
        std::int64_t elapsedNs, std::int64_t durationNs,
        bool hasLoopingPaths);
    void step(std::int64_t durationNs, bool hasLoopingPaths);
    void step(
        std::int64_t stepNs, std::int64_t durationNs,
        bool hasLoopingPaths);

private:
    TimelinePlaybackState state_{TimelinePlaybackState::Paused};
    TimelineRate rate_{TimelineRate::Normal};
    std::int64_t playheadNs_{};
    std::int64_t rateRemainder_{};
};

struct SpatialWorld {
    std::string id{"untitled"};
    double baseVoxelSizeM{kBaseVoxelSizeM}; // The persisted grid must remain 0.05m.
    VoxelGrid voxels;
    std::map<std::string, SurfacePrimitive> surfaces;
    std::map<std::string, SpatialEntity> entities;
    std::map<std::string, std::string> labels;
    std::optional<PropertyBoundary> propertyBoundary;
    std::map<std::string, Section> sections;
    std::map<std::string, Portal> portals;
    std::map<std::string, CameraDefinition> cameraDefinitions;
    std::map<std::string, Zone> lightZones;
    std::map<std::string, LightFixture> lightFixtures;
};

struct WorldSnapshot {
    std::uint64_t revision{};
    std::shared_ptr<const SpatialWorld> world;
};

struct SetVoxelEdit {
    VoxelKey key;
    std::optional<VoxelCell> value;
};
struct SetSurfaceEdit {
    std::string id;
    std::optional<SurfacePrimitive> value;
};
struct SetEntityEdit {
    std::string id;
    std::optional<SpatialEntity> value;
};
struct SetLabelEdit {
    std::string key;
    std::optional<std::string> value;
};
struct SetPropertyBoundaryEdit {
    std::optional<PropertyBoundary> value;
};
struct SetSectionEdit {
    std::string id;
    std::optional<Section> value;
};
struct SetPortalEdit {
    std::string id;
    std::optional<Portal> value;
};
struct SetCameraDefinitionEdit {
    std::string id;
    std::optional<CameraDefinition> value;
};
struct SetLightZoneEdit {
    std::string id;
    std::optional<Zone> value;
};
struct SetLightFixtureEdit {
    std::string id;
    std::optional<LightFixture> value;
};
using WorldEdit = std::variant<
    SetVoxelEdit,
    SetSurfaceEdit,
    SetEntityEdit,
    SetLabelEdit,
    SetPropertyBoundaryEdit,
    SetSectionEdit,
    SetPortalEdit,
    SetCameraDefinitionEdit,
    SetLightZoneEdit,
    SetLightFixtureEdit>;

struct WorldTransaction {
    std::string id;
    std::string source{"manual"};
    std::int64_t atNs{};
    std::vector<WorldEdit> edits;
};

class IWorldStore {
public:
    virtual ~IWorldStore() = default;
    [[nodiscard]] virtual WorldSnapshot snapshot() const = 0;
    virtual WorldSnapshot apply(const WorldTransaction& transaction) = 0;
    [[nodiscard]] virtual bool canUndo() const = 0;
    [[nodiscard]] virtual bool canRedo() const = 0;
    virtual WorldSnapshot undo() = 0;
    virtual WorldSnapshot redo() = 0;
};

class InMemoryWorldStore final : public IWorldStore {
public:
    explicit InMemoryWorldStore(SpatialWorld initial = {});

    [[nodiscard]] WorldSnapshot snapshot() const override;
    WorldSnapshot apply(const WorldTransaction& transaction) override;
    [[nodiscard]] bool canUndo() const override;
    [[nodiscard]] bool canRedo() const override;
    WorldSnapshot undo() override;
    WorldSnapshot redo() override;
    void reset(SpatialWorld world);

private:
    std::vector<WorldSnapshot> history_;
    std::size_t cursor_{};
};

struct SpatialHit {
    double segmentT{};
    Vec3 point;
    Vec3 normal;
    std::string objectId;
    Material material{Material::Solid};
    bool dynamic{};
    // Exact grid identity for voxel hits; absent for surfaces and entities.
    std::optional<VoxelKey> voxelKey{};
};

class ISpatialQuery {
public:
    virtual ~ISpatialQuery() = default;
    [[nodiscard]] virtual std::optional<SpatialHit> firstHit(
        const Vec3& start, const Vec3& end,
        const std::vector<std::string>& ignoredObjects = {}) const = 0;
    [[nodiscard]] virtual bool occupied(const Vec3& point) const = 0;
};

namespace detail { class SpatialRay; }

class SpatialQuery final : public ISpatialQuery {
public:
    explicit SpatialQuery(WorldSnapshot snapshot);

    [[nodiscard]] std::optional<SpatialHit> firstHit(
        const Vec3& start, const Vec3& end,
        const std::vector<std::string>& ignoredObjects = {}) const override;
    [[nodiscard]] bool occupied(const Vec3& point) const override;
    // Geometry-only query for adapters that evaluate entity poses separately.
    [[nodiscard]] std::optional<SpatialHit> firstGeometryHit(
        const Vec3& start, const Vec3& end,
        const std::vector<std::string>& ignoredObjects = {}) const;

private:
    friend class detail::SpatialRay;

    struct CompiledVoxel {
        Aabb bounds;
        VoxelKey key;
        Material material{Material::Solid};
    };

    struct CompiledEntity {
        Aabb bounds;
        const std::string* id; // Map key retained by snapshot_.
        std::size_t order;
        Material material{Material::Solid};
        bool dynamic{};
    };

    struct CompiledSurface {
        const SurfacePrimitive* surface;
        Vec3 normal;
        std::vector<Aabb> edgeBounds;
    };

    struct RangeNode {
        Aabb bounds;
        std::size_t first{};
        std::size_t count{};
        std::size_t endNode{};
    };

    template<class Item>
    static void compileRange(std::vector<Item>& items, std::vector<RangeNode>& nodes,
                             std::size_t first, std::size_t count);

    WorldSnapshot snapshot_;
    std::vector<CompiledVoxel> occupiedVoxels_;
    std::vector<RangeNode> voxelNodes_;
    std::vector<CompiledSurface> activeSurfaces_;
    std::vector<CompiledEntity> fixedEntities_;
    std::vector<RangeNode> entityNodes_;
    std::vector<CompiledEntity> people_;
};

[[nodiscard]] VoxelAddress addressFor(
    const Vec3& point, PrecisionLevel precision = PrecisionLevel::Base);
[[nodiscard]] Aabb voxelBounds(const VoxelKey& key);
// Compile once per snapshot. Adjacent occupied cells in a chunk row share an
// obstacle only when their material matches; unobserved gaps remain clear.
[[nodiscard]] std::vector<Obstacle> occupiedVoxelObstacles(const SpatialWorld& world);
[[nodiscard]] Obstacle obstacleForSurface(const SurfacePrimitive& surface);
[[nodiscard]] bool validateSurface(const SurfacePrimitive& surface, std::string& reason);
[[nodiscard]] bool validateManagedConfiguration(
    const SpatialWorld& world, std::string& reason);
[[nodiscard]] World runtimeWorldForManagedConfiguration(
    const SpatialWorld& world);

// Optional scratch shared by saves for one layout. WorldProjectStore::save
// serializes access and always compares against the file under lock.
class WorldSaveBuffer {
public:
    WorldSaveBuffer() = default;
    // A partially assigned buffer could associate an old encoding with a
    // new grid. Writers may share a handle, never copy the scratch state.
    WorldSaveBuffer(const WorldSaveBuffer&) = delete;
    WorldSaveBuffer& operator=(const WorldSaveBuffer&) = delete;

private:
    friend class WorldProjectStore;
    VoxelGrid source_;
    std::string bytes_;
    std::uint64_t checksum_{};
};

// An editor tracks the last validated commit record for its own open layout.
// A new token permits an explicit Save As. Further writes with that token
// must still match the saved manifest, even on equal-revision undo branches.
class WorldProjectVersion {
private:
    friend class WorldProjectStore;
    std::string manifest_;
};

class WorldProjectStore {
public:
    [[nodiscard]] static std::uint32_t schemaVersion(
        const std::filesystem::path& projectDirectory);
    static void save(const std::filesystem::path& projectDirectory,
                     const WorldSnapshot& snapshot, WorldSaveBuffer* buffer = nullptr,
                     WorldProjectVersion* version = nullptr);
    [[nodiscard]] static SpatialWorld load(const std::filesystem::path& projectDirectory,
                                           WorldProjectVersion* version = nullptr);
    static void importAsV3(
        const std::filesystem::path& sourceProjectDirectory,
        const std::filesystem::path& destinationProjectDirectory);
};

} // namespace lumen
