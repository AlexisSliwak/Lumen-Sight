#pragma once

#include "lumen/model.hpp"
#include "json.hpp"

#include <charconv>
#include <iomanip>
#include <limits>
#include <ostream>
#include <sstream>
#include <string>

namespace lumen::detail {

inline void appendJsonDouble(std::string& output, double value) {
    // libc++ requires a 13.3 deployment target for floating-point to_chars.
#if !defined(__APPLE__) || __ENVIRONMENT_MAC_OS_X_VERSION_MIN_REQUIRED__ >= 130300
    char text[32];
    const auto result = std::to_chars(
        text, text + sizeof(text), value, std::chars_format::general,
        std::numeric_limits<double>::max_digits10);
    if (result.ec == std::errc{}) {
        output.append(text, result.ptr);
        return;
    }
#endif
    std::ostringstream stream;
    stream << std::setprecision(std::numeric_limits<double>::max_digits10) << value;
    output += stream.view();
}

inline void appendSight(std::string& output, const ZoneSight& sight) {
    output += "{\"state\":";
    appendQuotedJsonString(output, toString(sight.state));
    output += ",\"policy\":";
    appendQuotedJsonString(output, toString(sight.policy));
    output += ",\"track_id\":";
    appendQuotedJsonString(output, sight.trackId);
    output += ",\"camera_id\":";
    appendQuotedJsonString(output, sight.cameraId);
    if (sight.origin && (sight.policy == SightPolicy::Reachable || sight.policy == SightPolicy::InView)) {
        output += ",\"error_m\":";
        appendJsonDouble(output, sight.errorM);
    }
    const auto writePoint = [&](const char* name, const std::optional<Vec3>& point) {
        if (!point) return;
        output += ",\"";
        output += name;
        output += "\":[";
        appendJsonDouble(output, point->x);
        output.push_back(',');
        appendJsonDouble(output, point->y);
        output.push_back(',');
        appendJsonDouble(output, point->z);
        output.push_back(']');
    };
    writePoint("origin", sight.origin);
    writePoint("target", sight.target);
    writePoint("reflection", sight.reflection);
    if (!sight.blockerId.empty()) {
        output += ",\"blocker_id\":";
        appendQuotedJsonString(output, sight.blockerId);
    }
    output.push_back('}');
}

inline void writeSight(std::ostream& output, const ZoneSight& sight) {
    std::string buffer;
    buffer.reserve(256);
    appendSight(buffer, sight);
    output.write(buffer.data(), static_cast<std::streamsize>(buffer.size()));
}

} // namespace lumen::detail
