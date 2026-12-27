#pragma once

#include "lumen/world.hpp"

namespace lumen::detail {

// Path offsets are relative to the original feet. Articulation changes the
// shape placed there, never the coordinates used to author or play a key.
[[nodiscard]] inline Vec3 personAnchor(const SpatialEntity& entity) {
    const auto center = entity.closedBounds.center();
    return {center.x, entity.closedBounds.min.y, center.z};
}

// Borrows a single immutable snapshot. Validate each path once before
// sampling it across ticks and seeks.
class PersonMotion {
public:
    explicit PersonMotion(const SpatialEntity& entity);
    PersonMotion(const SpatialEntity&&) = delete;
    [[nodiscard]] EvaluatedPersonPose at(std::int64_t timeNs) const;

private:
    const SpatialEntity& entity_;
};

class PlaybackPeople {
public:
    explicit PlaybackPeople(const SpatialWorld& spatial);
    PlaybackPeople(const SpatialWorld&&) = delete;
    [[nodiscard]] std::vector<Observation> observations(
        const World& visibilityWorld, std::int64_t timeNs) const;

private:
    struct Person {
        const std::string& id;
        PersonMotion motion;
        Aabb bounds;
        double confidence;
    };
    std::vector<Person> people_;
};

} // namespace lumen::detail
