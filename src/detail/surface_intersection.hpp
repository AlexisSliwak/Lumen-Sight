#pragma once

#include "lumen/math.hpp"

#include <span>
#include <vector>

namespace lumen::detail {

inline void include(Aabb& bounds, const Vec3& point) {
    bounds.min = {std::min(bounds.min.x, point.x),
                  std::min(bounds.min.y, point.y),
                  std::min(bounds.min.z, point.z)};
    bounds.max = {std::max(bounds.max.x, point.x),
                  std::max(bounds.max.y, point.y),
                  std::max(bounds.max.z, point.z)};
}

// Broad-phase counterpart of segmentAabbHit. Multiplying by a reciprocal can
// round differently from its divisions, so entries are lowered by a small slack:
// a box accepted by the exact test is never culled. Confirm every candidate with
// the exact test, which alone decides hits, distances and ties.
class SegmentSlabs {
public:
    static constexpr double miss = std::numeric_limits<double>::infinity();

    // Points on the segment are origin + direction * t for t in [first, last].
    SegmentSlabs(const Vec3& origin, const Vec3& direction, double first = 0.0, double last = 1.0)
        : first_(first), last_(last), slack_(1e-14 * std::max(std::abs(first), std::abs(last))),
          x_(origin.x, direction.x), y_(origin.y, direction.y), z_(origin.z, direction.z) {}

    // A lower bound of the first hit, or miss. A box can only improve on a
    // known hit at t if its entry is less than t; this also retains exact ties.
    [[nodiscard]] double entry(const Aabb& box, double margin = 0.0) const {
        double nearT = first_;
        double farT = last_;
        if (!x_.clip(box.min.x - margin, box.max.x + margin, nearT, farT)
            || !y_.clip(box.min.y - margin, box.max.y + margin, nearT, farT)
            || !z_.clip(box.min.z - margin, box.max.z + margin, nearT, farT)
            || nearT > farT + slack_) return miss;
        return nearT - slack_;
    }

private:
    struct Axis {
        Axis(double start, double direction)
            : origin(start), inverse(1.0 / direction),
              parallel(direction > -1e-12 && direction < 1e-12), negative(direction < 0.0) {}

        [[nodiscard]] bool clip(double low, double high, double& nearT, double& farT) const {
            if (parallel) return origin >= low && origin <= high;
            nearT = std::max(nearT, ((negative ? high : low) - origin) * inverse);
            farT = std::min(farT, ((negative ? low : high) - origin) * inverse);
            return true;
        }

        double origin;
        double inverse;
        bool parallel;
        bool negative;
    };

    double first_;
    double last_;
    double slack_;
    Axis x_;
    Axis y_;
    Axis z_;
};

inline constexpr std::size_t kEdgesPerGroup = 16;
inline constexpr double kOutlineTolerance = 1e-9;

[[nodiscard]] inline std::vector<Aabb> surfaceEdgeBounds(std::span<const Vec3> vertices) {
    if (vertices.size() < 64) return {};
    const auto tiny = [](double a, double b) {
        return a != b && std::abs(a - b) < std::numeric_limits<double>::min() / kOutlineTolerance;
    };
    std::vector<Aabb> groups;
    groups.reserve((vertices.size() + kEdgesPerGroup - 1) / kEdgesPerGroup);
    for (std::size_t i = 0; i < vertices.size(); i += kEdgesPerGroup) {
        auto& bounds = groups.emplace_back(vertices[i], vertices[i]);
        const auto end = std::min(i + kEdgesPerGroup, vertices.size());
        for (std::size_t j = i + 1; j <= end; ++j) {
            const auto& a = vertices[j - 1];
            const auto& b = vertices[j == vertices.size() ? 0 : j];
            // The projected vertical axis is Y or Z. If its side product
            // could underflow, keep the original per-edge comparison.
            if (tiny(a.y, b.y) || tiny(a.z, b.z)) return {};
            include(bounds, b);
        }
        // Leave exact edge tests in charge near boundaries, including slab
        // endpoints that can round to t = 1 at large world coordinates.
        const auto padding = [](double low, double high) {
            return kOutlineTolerance + 16 * std::numeric_limits<double>::epsilon()
                * std::max(std::abs(low), std::abs(high));
        };
        const Vec3 pad{padding(bounds.min.x, bounds.max.x),
                       padding(bounds.min.y, bounds.max.y),
                       padding(bounds.min.z, bounds.max.z)};
        bounds = {bounds.min - pad, bounds.max + pad};
    }
    return groups;
}

[[nodiscard]] inline bool pointInSurfacePolygon(
    const Vec3& point, std::span<const Vec3> vertices, const Vec3& normal,
    std::span<const Aabb> edgeBounds = {}) {
    // Project along the dominant normal axis. Even-odd containment supports
    // concave outlines and either winding without triangulating every query.
    const bool dropX = std::abs(normal.x) >= std::abs(normal.y)
        && std::abs(normal.x) >= std::abs(normal.z);
    const bool dropZ = !dropX && std::abs(normal.y) < std::abs(normal.z);
    const auto u = [dropX](const Vec3& p) { return dropX ? p.y : p.x; };
    const auto v = [dropZ](const Vec3& p) { return dropZ ? p.y : p.z; };
    const double x = u(point);
    const double y = v(point);
    constexpr double tolerance = kOutlineTolerance;
    bool inside{};
    for (std::size_t begin = 0; begin < vertices.size(); begin += kEdgesPerGroup) {
        const auto end = std::min(begin + kEdgesPerGroup, vertices.size());
        const auto group = begin / kEdgesPerGroup;
        if (group < edgeBounds.size()) {
            const Aabb& bounds = edgeBounds[group];
            if (y < v(bounds.min) || y > v(bounds.max) || x > u(bounds.max)) continue;
            if (x < u(bounds.min)) {
                // The whole chain is to the right. Each crossing toggles
                // sides, so only the two endpoints determine its parity.
                const Vec3& last = vertices[end == vertices.size() ? 0 : end];
                if ((v(vertices[begin]) > y) != (v(last) > y)) inside = !inside;
                continue;
            }
        }
        for (std::size_t i = begin; i < end; ++i) {
            const Vec3& a = vertices[i];
            const Vec3& b = vertices[i + 1 == vertices.size() ? 0 : i + 1];
            const double ay = v(a), by = v(b);
            if (y < std::min(ay, by) - tolerance || y > std::max(ay, by) + tolerance) continue;
            const double ax = u(a), bx = u(b);
            const double side = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
            if (std::abs(side) <= 1e-8 && x >= std::min(ax, bx) - tolerance
                && x <= std::max(ax, bx) + tolerance) return true;
            if ((ay > y) != (by > y) && ((side > 0.0) == (by > ay))) inside = !inside;
        }
    }
    return inside;
}

[[nodiscard]] inline std::optional<double> segmentSurfaceParameter(
    const Vec3& start, const Vec3& end,
    std::span<const Vec3> vertices, const Vec3& normal,
    std::span<const Aabb> edgeBounds = {}, double limit = 1.0) {
    // A caller with a nearer hit can lower the limit. Reject later crossings
    // of the plane before testing the outline.
    if (vertices.size() < 3) return std::nullopt;
    const Vec3 delta = end - start;
    const double denominator = dot(normal, delta);
    if (std::abs(denominator) <= 1e-12) {
        if (std::abs(dot(normal, vertices.front() - start)) > 1e-12) {
            return std::nullopt;
        }
        // A coplanar ray can enter a sheet from the side, including along a
        // boundary. The earliest projected edge crossing is its first hit.
        if (pointInSurfacePolygon(start, vertices, normal, edgeBounds)) return 0.0;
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
    if (t < 0.0 || t > limit || t > 1.0
        || !pointInSurfacePolygon(start + delta * t, vertices, normal, edgeBounds)) {
        return std::nullopt;
    }
    return t;
}

} // namespace lumen::detail
