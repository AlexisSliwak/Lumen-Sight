#pragma once

#include "lumen/world.hpp"

#include <algorithm>
#include <limits>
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
        : start_(start), end_(end), ids_(ids) {}
    SpatialRay(const Vec3&, const Vec3&, const std::vector<std::string>&&) = delete;

    [[nodiscard]] std::optional<SpatialHit> firstGeometryHit(const SpatialQuery& geometry);

    template<class PersonBounds>
    [[nodiscard]] std::optional<SpatialHit> firstHit(
        const SpatialQuery& geometry, PersonBounds personBounds) {
        auto closest = firstGeometryHit(geometry);
        double nearest = closest ? closest->segmentT : std::numeric_limits<double>::infinity();
        const SpatialQuery::CompiledEntity* winner = nullptr;
        const auto consider = [&](const auto& entity, const Aabb& box, bool checkId) {
            const auto hit = segmentAabbHit(start_, end_, box);
            // Geometry wins ties. Keep the original map position even when
            // partitioning changes the visit order or a person moves into a tie.
            if (!hit || *hit > nearest ||
                (*hit == nearest && (!winner || entity.order >= winner->order))) return;
            if (checkId && ignores(*entity.id)) return;
            nearest = *hit;
            winner = &entity;
        };
        const auto& fixed = geometry.fixedEntities_;
        visit(geometry.entityNodes_, fixed.size(), nearest, [&](std::size_t i) {
            consider(fixed[i], fixed[i].bounds, !ids_.empty());
        });
        // Never evaluate a hidden path. Every other active person is sampled
        // in map order, even when an earlier object already has a hit.
        for (const auto& person : geometry.people_) {
            if (!ignores(*person.id)) consider(person, personBounds(person), false);
        }
        if (winner) {
            closest = SpatialHit{nearest, start_ + (end_ - start_) * nearest, {},
                                 *winner->id, winner->material, winner->dynamic};
        }
        return closest;
    }

private:
    template<class Candidate>
    void visit(const std::vector<SpatialQuery::RangeNode>& nodes, std::size_t count,
               const double& nearest, Candidate candidate) const {
        if (nodes.empty()) {
            for (std::size_t i = 0; i < count; ++i) candidate(i);
            return;
        }
        // The callback tightens the bound only after accepting a visible
        // object. Equal-distance candidates can still win in original order.
        const auto walk = [&](const auto& self, std::size_t index, double entry) -> void {
            if (entry > nearest) return;
            const auto& node = nodes[index];
            if (node.count) {
                for (std::size_t i = node.first; i < node.first + node.count; ++i) candidate(i);
                return;
            }
            std::size_t first = index + 1;
            std::size_t second = nodes[first].endNode;
            auto a = segmentAabbHit(start_, end_, nodes[first].bounds);
            auto b = segmentAabbHit(start_, end_, nodes[second].bounds);
            if (a && b && *b < *a) {
                std::swap(first, second);
                std::swap(a, b);
            }
            if (a) self(self, first, *a);
            if (b) self(self, second, *b);
        };
        const auto entry = segmentAabbHit(start_, end_, nodes.front().bounds);
        if (entry) walk(walk, 0, *entry);
    }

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

    Vec3 start_;
    Vec3 end_;
    const std::vector<std::string>& ids_;
    std::size_t lookups_{};
    std::optional<std::unordered_set<std::string_view>> index_;
};

} // namespace lumen::detail
