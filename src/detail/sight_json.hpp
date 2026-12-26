#pragma once

#include "lumen/model.hpp"
#include "json.hpp"

#include <charconv>
#include <limits>
#include <ostream>

namespace lumen::detail {

inline void writeSight(std::ostream& output, const ZoneSight& sight) {
    output << "{\"state\":" << quoteJsonString(toString(sight.state))
              << ",\"policy\":" << quoteJsonString(toString(sight.policy))
              << ",\"track_id\":" << quoteJsonString(sight.trackId)
              << ",\"camera_id\":" << quoteJsonString(sight.cameraId);
    // Keep the oracle and scenario trace at round-trip precision without
    // invoking locale-aware stream formatting for every coordinate.
    const auto number = [&](double value) {
        // libc++ requires a 13.3 deployment target for floating-point to_chars.
#if !defined(__APPLE__) || __ENVIRONMENT_MAC_OS_X_VERSION_MIN_REQUIRED__ >= 130300
        char text[32];
        const auto result = std::to_chars(
            text, text + sizeof(text), value, std::chars_format::general,
            std::numeric_limits<double>::max_digits10);
        if (result.ec == std::errc{}) {
            output.write(text, result.ptr - text);
            return;
        }
#endif
        output << value;
    };
    // A default-constructed zone and a legacy point carry no eye measurement.
    if (sight.origin && (sight.policy == SightPolicy::Reachable || sight.policy == SightPolicy::InView)) {
        output << ",\"error_m\":";
        number(sight.errorM);
    }
    const auto writePoint = [&](const char* name, const std::optional<Vec3>& point) {
        if (!point) return;
        output << ",\"" << name << "\":[";
        number(point->x);
        output << ',';
        number(point->y);
        output << ',';
        number(point->z);
        output << ']';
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
