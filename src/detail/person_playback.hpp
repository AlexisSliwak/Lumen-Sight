#pragma once

#include "lumen/world.hpp"

namespace lumen::detail {

// Borrows a single immutable snapshot for the duration of a seek. Each
// path is validated once, before any of its intermediate ticks are sampled.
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
