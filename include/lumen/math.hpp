#pragma once

#include <algorithm>
#include <cmath>
#include <limits>
#include <optional>
#include <ostream>

namespace lumen {

struct Vec3 {
    double x{};
    double y{};
    double z{};

    [[nodiscard]] Vec3 operator+(const Vec3& rhs) const {
        return {x + rhs.x, y + rhs.y, z + rhs.z};
    }
    [[nodiscard]] Vec3 operator-(const Vec3& rhs) const {
        return {x - rhs.x, y - rhs.y, z - rhs.z};
    }
    [[nodiscard]] Vec3 operator*(double scalar) const {
        return {x * scalar, y * scalar, z * scalar};
    }
    [[nodiscard]] Vec3 operator/(double scalar) const {
        return {x / scalar, y / scalar, z / scalar};
    }

    [[nodiscard]] bool operator==(const Vec3&) const = default;
};

inline std::ostream& operator<<(std::ostream& out, const Vec3& value) {
    return out << value.x << ',' << value.y << ',' << value.z;
}

[[nodiscard]] inline double dot(const Vec3& lhs, const Vec3& rhs) {
    return lhs.x * rhs.x + lhs.y * rhs.y + lhs.z * rhs.z;
}

[[nodiscard]] inline double lengthSquared(const Vec3& value) {
    return dot(value, value);
}

[[nodiscard]] inline double length(const Vec3& value) {
    return std::sqrt(lengthSquared(value));
}

[[nodiscard]] inline double distance(const Vec3& lhs, const Vec3& rhs) {
    return length(lhs - rhs);
}

[[nodiscard]] inline bool finite(const Vec3& value) {
    return std::isfinite(value.x) && std::isfinite(value.y) && std::isfinite(value.z);
}

[[nodiscard]] inline Vec3 normalized(const Vec3& value) {
    const double magnitude = length(value);
    if (magnitude <= std::numeric_limits<double>::epsilon()) {
        return {};
    }
    return value / magnitude;
}

[[nodiscard]] inline Vec3 reflected(const Vec3& direction, const Vec3& normal) {
    return direction - normal * (2.0 * dot(direction, normal));
}

struct Aabb {
    Vec3 min;
    Vec3 max;

    [[nodiscard]] bool contains(const Vec3& point, double epsilon = 1e-9) const {
        return point.x >= min.x - epsilon && point.x <= max.x + epsilon
            && point.y >= min.y - epsilon && point.y <= max.y + epsilon
            && point.z >= min.z - epsilon && point.z <= max.z + epsilon;
    }

    [[nodiscard]] Vec3 center() const {
        return (min + max) * 0.5;
    }

    [[nodiscard]] Vec3 closestPoint(const Vec3& point) const {
        return {
            std::clamp(point.x, min.x, max.x),
            std::clamp(point.y, min.y, max.y),
            std::clamp(point.z, min.z, max.z),
        };
    }

    [[nodiscard]] bool operator==(const Aabb&) const = default;
};

// Returns the smallest t in [nearT, farT] with start + delta * t in the box.
[[nodiscard]] inline std::optional<double> rayAabbHit(
    const Vec3& start, const Vec3& delta, const Aabb& box, double nearT, double farT) {

    const auto clipAxis = [&](double origin, double direction, double low, double high) {
        // A parallel segment never crosses either plane of this slab.
        // Use explicit bounds so constant zero axes fold before division.
        constexpr double parallelTolerance = 1e-12;
        if (direction > -parallelTolerance && direction < parallelTolerance) {
            return origin >= low && origin <= high;
        }
        double first = (low - origin) / direction;
        double second = (high - origin) / direction;
        if (first > second) {
            std::swap(first, second);
        }
        nearT = std::max(nearT, first);
        farT = std::min(farT, second);
        return nearT <= farT;
    };

    if (!clipAxis(start.x, delta.x, box.min.x, box.max.x)
        || !clipAxis(start.y, delta.y, box.min.y, box.max.y)
        || !clipAxis(start.z, delta.z, box.min.z, box.max.z)) {
        return std::nullopt;
    }
    return nearT;
}

// Returns the normalized segment parameter t in [0, 1] at the first hit.
[[nodiscard]] inline std::optional<double> segmentAabbHit(
    const Vec3& start, const Vec3& end, const Aabb& box) {
    return rayAabbHit(start, end - start, box, 0.0, 1.0);
}

[[nodiscard]] inline double pointSegmentDistance(
    const Vec3& point, const Vec3& start, const Vec3& end) {
    const Vec3 span = end - start;
    const double spanLength = lengthSquared(span);
    if (spanLength <= 1e-12) {
        return distance(point, start);
    }
    const double t = std::clamp(dot(point - start, span) / spanLength, 0.0, 1.0);
    return distance(point, start + span * t);
}

} // namespace lumen

