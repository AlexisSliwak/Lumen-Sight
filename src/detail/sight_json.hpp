#pragma once

#include "lumen/model.hpp"
#include "json.hpp"

#include <ostream>

namespace lumen::detail {

inline void writeSight(std::ostream& output, const ZoneSight& sight) {
    output << "{\"state\":" << quoteJsonString(toString(sight.state))
              << ",\"policy\":" << quoteJsonString(toString(sight.policy))
              << ",\"track_id\":" << quoteJsonString(sight.trackId)
              << ",\"camera_id\":" << quoteJsonString(sight.cameraId);
    // A default-constructed zone and a legacy point carry no eye measurement.
    if (sight.origin && (sight.policy == SightPolicy::Reachable || sight.policy == SightPolicy::InView)) {
        output << ",\"error_m\":" << sight.errorM;
    }
    const auto writePoint = [&](const char* name, const std::optional<Vec3>& point) {
        if (point) output << ",\"" << name << "\":[" << *point << ']';
    };
    writePoint("origin", sight.origin);
    writePoint("target", sight.target);
    writePoint("reflection", sight.reflection);
    if (!sight.blockerId.empty()) {
        output << ",\"blocker_id\":" << quoteJsonString(sight.blockerId);
    }
    output << '}';
}

} // namespace lumen::detail
