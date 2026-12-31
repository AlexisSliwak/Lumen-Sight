#pragma once

#include "lumen/world.hpp"
#include "surface_intersection.hpp"

#include <algorithm>
#include <charconv>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_set>
#include <vector>

namespace lumen::detail {

// Borrows the caller's IDs for one query. Most rays have no exclusions or
// just one, so only build an index when repeated scans would be expensive.
class SpatialRay {
public:
    SpatialRay(const Vec3& start, const Vec3& end, const std::vector<std::string>& ids)
        : start_(start), end_(end), slabs_(start, end - start), ids_(ids) {}
    SpatialRay(const Vec3&, const Vec3&, const std::vector<std::string>&&) = delete;

    [[nodiscard]] std::optional<SpatialHit> firstGeometryHit(const SpatialQuery& geometry) {
        return describe(nearestGeometry(geometry));
    }

    template<class PersonBounds>
    [[nodiscard]] std::optional<SpatialHit> firstHit(
        const SpatialQuery& geometry, PersonBounds personBounds) {
        return describe(nearest(geometry, personBounds));
    }

    // Skips building the hit object's ID.
    template<class PersonBounds>
    [[nodiscard]] std::optional<SpatialSample> sample(
        const SpatialQuery& geometry, PersonBounds personBounds) {
        const Nearest hit = nearest(geometry, personBounds);
        if (hit.t == SegmentSlabs::miss) return std::nullopt;
        return SpatialSample{pointAt(hit.t), hit.entity ? hit.entity->material
            : hit.surface ? hit.surface->surface->material : hit.voxel->material};
    }

    struct VoxelResult {
        double t{SegmentSlabs::miss};
        const SpatialQuery::CompiledVoxel* voxel{};
    };
    // The first accepted voxel at origin + direction * t for t in [first, last].
    template<class Accept>
    [[nodiscard]] static VoxelResult nearestVoxel(
        const SpatialQuery& geometry, const SegmentSlabs& slabs,
        const Vec3& origin, const Vec3& direction,
        double first, double last, Accept accept);

private:
    template<class Item, class Candidate>
    static void visit(const std::vector<Item>& items,
                      const std::vector<SpatialQuery::RangeNode>& nodes,
                      const SegmentSlabs& slabs, const double& nearest, Candidate candidate) {
        if (nodes.empty()) {
            for (const Item& item : items) candidate(item);
            return;
        }
        // The callback tightens the bound only after accepting a visible
        // object. Equal-distance candidates can still win in original order.
        const auto walk = [&](const auto& self, std::size_t index, double entry) -> void {
            if (!(entry < nearest)) return;
            const auto& node = nodes[index];
            if (node.count) {
                for (std::size_t i = node.first; i < node.first + node.count; ++i) {
                    if (slabs.entry(items[i].bounds) < nearest) candidate(items[i]);
                }
                return;
            }
            std::size_t first = index + 1;
            std::size_t second = nodes[first].endNode;
            double a = slabs.entry(nodes[first].bounds);
            double b = slabs.entry(nodes[second].bounds);
            if (b < a) {
                std::swap(first, second);
                std::swap(a, b);
            }
            self(self, first, a);
            self(self, second, b);
        };
        walk(walk, 0, slabs.entry(nodes.front().bounds));
    }

    // The last member set identifies the object: later kinds are only
    // accepted when strictly nearer than earlier ones.
    struct Nearest {
        double t{SegmentSlabs::miss};
        const SpatialQuery::CompiledVoxel* voxel{};
        const SpatialQuery::CompiledSurface* surface{};
        const SpatialQuery::CompiledEntity* entity{};
    };

    template<class Item>
    [[nodiscard]] static bool improves(double t, const Item& item, double nearest, const Item* winner) {
        return t < nearest || (t == nearest && winner && item.order < winner->order);
    }

    [[nodiscard]] Nearest nearestGeometry(const SpatialQuery& geometry);

    template<class PersonBounds>
    [[nodiscard]] Nearest nearest(const SpatialQuery& geometry, PersonBounds personBounds) {
        Nearest closest = nearestGeometry(geometry);
        const auto consider = [&](const auto& entity, const Aabb& box, bool checkId) {
            const auto hit = segmentAabbHit(start_, end_, box);
            // Geometry wins ties. Keep the original map position even when
            // partitioning changes the visit order or a person moves into a tie.
            if (!hit || !improves(*hit, entity, closest.t, closest.entity)) return;
            if (checkId && ignores(*entity.id)) return;
            closest.t = *hit;
            closest.entity = &entity;
        };
        visit(geometry.fixedEntities_, geometry.entityNodes_, slabs_, closest.t, [&](const auto& entity) {
            consider(entity, entity.bounds, !ids_.empty());
        });
        // Never evaluate a hidden path. Every other active person is sampled
        // in map order, even when an earlier object already has a hit.
        for (const auto& person : geometry.people_) {
            if (!ignores(*person.id)) consider(person, personBounds(person), false);
        }
        return closest;
    }

    [[nodiscard]] Vec3 pointAt(double t) const { return start_ + (end_ - start_) * t; }
    [[nodiscard]] std::optional<SpatialHit> describe(const Nearest& hit) const;

    [[nodiscard]] bool ignores(const std::string& id) {
        if (ids_.empty()) return false;
        if (ids_.size() <= 32 || lookups_++ < 8) {
            return std::find(ids_.begin(), ids_.end(), id) != ids_.end();
        }
        if (!index_) {
            index_.emplace();
            index_->reserve(ids_.size());
            index_->insert(ids_.begin(), ids_.end());
        }
        return index_->contains(id);
    }

    [[nodiscard]] bool ignoresVoxel(const VoxelKey& key) {
        if (ids_.empty()) return false;
        if (!voxelIdsParsed_) {
            voxelIdsParsed_ = true;
            for (const std::string& id : ids_) {
                if (const auto parsed = parseVoxelObjectId(id)) {
                    ignoredVoxels_.push_back(*parsed);
                }
            }
            if (ignoredVoxels_.size() > 1) {
                std::sort(ignoredVoxels_.begin(), ignoredVoxels_.end());
                ignoredVoxels_.erase(
                    std::unique(ignoredVoxels_.begin(), ignoredVoxels_.end()),
                    ignoredVoxels_.end());
            }
        }
        if (ignoredVoxels_.empty()) return false;
        if (ignoredVoxels_.size() <= 8) {
            return std::find(ignoredVoxels_.begin(), ignoredVoxels_.end(), key)
                != ignoredVoxels_.end();
        }
        return std::binary_search(ignoredVoxels_.begin(), ignoredVoxels_.end(), key);
    }

    [[nodiscard]] static std::optional<VoxelKey> parseVoxelObjectId(std::string_view text) {
        constexpr std::string_view prefix = "voxel:";
        if (!text.starts_with(prefix)) return std::nullopt;
        std::string_view rest = text.substr(prefix.size());
        const auto colon1 = rest.find(':');
        if (colon1 == std::string_view::npos) return std::nullopt;
        const std::string_view precStr = rest.substr(0, colon1);
        PrecisionLevel prec{};
        if (precStr == "base") prec = PrecisionLevel::Base;
        else if (precStr == "fine") prec = PrecisionLevel::Fine;
        else if (precStr == "detail") prec = PrecisionLevel::Detail;
        else return std::nullopt;
        rest.remove_prefix(colon1 + 1);
        const auto parseInt = [](std::string_view s, auto& out) -> bool {
            if (s.empty()) return false;
            const char* begin = s.data();
            const char* end = begin + s.size();
            const auto res = std::from_chars(begin, end, out);
            return res.ec == std::errc{} && res.ptr == end;
        };
        const auto comma1 = rest.find(',');
        if (comma1 == std::string_view::npos) return std::nullopt;
        std::int64_t cx{}, cy{}, cz{};
        if (!parseInt(rest.substr(0, comma1), cx)) return std::nullopt;
        rest.remove_prefix(comma1 + 1);
        const auto comma2 = rest.find(',');
        if (comma2 == std::string_view::npos) return std::nullopt;
        if (!parseInt(rest.substr(0, comma2), cy)) return std::nullopt;
        rest.remove_prefix(comma2 + 1);
        const auto colon2 = rest.find(':');
        if (colon2 == std::string_view::npos) return std::nullopt;
        if (!parseInt(rest.substr(0, colon2), cz)) return std::nullopt;
        rest.remove_prefix(colon2 + 1);
        std::uint16_t localIndex{};
        if (!parseInt(rest, localIndex)) return std::nullopt;
        const VoxelKey key{{cx, cy, cz, prec}, localIndex};
        if (voxelObjectId(key) != text) return std::nullopt;
        return key;
    }

    Vec3 start_;
    Vec3 end_;
    SegmentSlabs slabs_;
    const std::vector<std::string>& ids_;
    std::size_t lookups_{};
    std::optional<std::unordered_set<std::string_view>> index_;
    bool voxelIdsParsed_{};
    std::vector<VoxelKey> ignoredVoxels_;
};

} // namespace lumen::detail
