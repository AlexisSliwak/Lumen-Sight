#pragma once

#include "lumen/math.hpp"

#include <array>
#include <span>

namespace lumen::detail {

[[nodiscard]] inline bool pointInSurfacePolygon(
    const Vec3& point, std::span<const Vec3> vertices, const Vec3& normal) {
    // Project along the dominant normal axis. Even-odd containment supports
    // concave outlines and either winding without triangulating every query.
    const auto project = [&](const Vec3& value) -> std::array<double, 2> {
        if (std::abs(normal.x) >= std::abs(normal.y)
            && std::abs(normal.x) >= std::abs(normal.z)) return {value.y, value.z};
        if (std::abs(normal.y) >= std::abs(normal.z)) return {value.x, value.z};
        return {value.x, value.y};
    };
    const auto sample = project(point);
    bool inside{};
    for (std::size_t index = 0; index < vertices.size(); ++index) {
        const auto first = project(vertices[index]);
        const auto second = project(vertices[(index + 1) % vertices.size()]);
        const double side = (second[0] - first[0]) * (sample[1] - first[1])
            - (second[1] - first[1]) * (sample[0] - first[0]);
        if (std::abs(side) <= 1e-8
            && sample[0] >= std::min(first[0], second[0]) - 1e-9
            && sample[0] <= std::max(first[0], second[0]) + 1e-9
            && sample[1] >= std::min(first[1], second[1]) - 1e-9
            && sample[1] <= std::max(first[1], second[1]) + 1e-9) return true;
        if ((first[1] > sample[1]) != (second[1] > sample[1])
            && ((side > 0.0) == (second[1] > first[1]))) {
            inside = !inside;
        }
    }
    return inside;
}

[[nodiscard]] inline std::optional<double> segmentSurfaceParameter(
    const Vec3& start, const Vec3& end,
    std::span<const Vec3> vertices, const Vec3& normal) {
    if (vertices.size() < 3) return std::nullopt;
    const Vec3 delta = end - start;
    const double denominator = dot(normal, delta);
    if (std::abs(denominator) <= 1e-12) {
        if (std::abs(dot(normal, vertices.front() - start)) > 1e-12) {
            return std::nullopt;
        }
        // A coplanar ray can enter a sheet from the side, including along a
        // boundary. The earliest projected edge crossing is its first hit.
        if (pointInSurfacePolygon(start, vertices, normal)) return 0.0;
        const double span = lengthSquared(delta);
        if (span <= 1e-24) return std::nullopt;
        const auto cross2 = [&](const Vec3& a, const Vec3& b) {
            return normal.x * (a.y * b.z - a.z * b.y)
                + normal.y * (a.z * b.x - a.x * b.z)
                + normal.z * (a.x * b.y - a.y * b.x);
        };
        std::optional<double> first;
        for (std::size_t i = 0; i < vertices.size(); ++i) {
            const Vec3 offset = vertices[i] - start;
            const Vec3 edge = vertices[(i + 1) % vertices.size()] - vertices[i];
            const double divisor = cross2(delta, edge);
            double t{};
            if (std::abs(divisor) <= 1e-15) {
                if (std::abs(cross2(offset, delta)) > 1e-15) continue;
                const double a = dot(offset, delta) / span;
                const double b = dot(offset + edge, delta) / span;
                if (std::max(a, b) < 0.0) continue;
                t = std::max(0.0, std::min(a, b));
            } else {
                const double alongEdge = cross2(offset, delta) / divisor;
                if (alongEdge < 0.0 || alongEdge > 1.0) continue;
                t = cross2(offset, edge) / divisor;
            }
            if (t >= 0.0 && t <= 1.0 && (!first || t < *first)) first = t;
        }
        return first;
    }
    const double t = dot(normal, vertices.front() - start) / denominator;
    if (t < 0.0 || t > 1.0
        || !pointInSurfacePolygon(start + delta * t, vertices, normal)) {
        return std::nullopt;
    }
    return t;
}

} // namespace lumen::detail
