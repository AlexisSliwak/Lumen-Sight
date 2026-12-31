#pragma once

#include "lumen/model.hpp"
#include "surface_intersection.hpp"

namespace lumen::detail {

[[nodiscard]] inline Vec3 corner(const Aabb& box, int index) {
    return {(index & 1) ? box.max.x : box.min.x,
            (index & 2) ? box.max.y : box.min.y,
            (index & 4) ? box.max.z : box.min.z};
}

[[nodiscard]] inline Aabb expanded(const Aabb& box, double radius) {
    const Vec3 pad{radius, radius, radius};
    return {box.min - pad, box.max + pad};
}

[[nodiscard]] inline bool containsPoint(const Obstacle& obstacle, const Vec3& point) {
    if (!obstacle.bounds.contains(point, 1e-6)) return false;
    if (!obstacle.outline) return obstacle.bounds.contains(point);
    const auto& sheet = *obstacle.outline;
    return std::abs(dot(sheet.normal, point - sheet.vertices.front())) <= 1e-6
        && pointInSurfacePolygon(point, sheet.vertices, sheet.normal, sheet.edgeBounds);
}

[[nodiscard]] inline bool supportsContact(
    const Obstacle& obstacle, const Vec3& point, const Vec3& camera) {
    if (obstacle.material != Material::Solid || obstacle.dynamic
        || camera.y <= point.y || std::abs(point.y - obstacle.bounds.max.y) > 1e-6) {
        return false;
    }
    if (!obstacle.outline) return true;
    const Vec3 normal = obstacle.outline->normal;
    return std::abs(normal.x) <= 1e-9 && std::abs(normal.z) <= 1e-9;
}

// Authored planar vertices permit 1e-5 m of normal displacement. Only the
// broad phase gets padding. Sheets remain zero-thickness.
[[nodiscard]] inline Aabb searchBounds(const Obstacle& obstacle) {
    return obstacle.outline ? expanded(obstacle.bounds, 2e-5) : obstacle.bounds;
}

// A sheet hit past the limit can be reported as a miss.
[[nodiscard]] inline std::optional<double> obstacleHit(
    const Obstacle& obstacle, const Vec3& start, const Vec3& end, double limit = 1.0) {
    if (!obstacle.outline) return segmentAabbHit(start, end, obstacle.bounds);
    const auto& sheet = *obstacle.outline;
    return segmentSurfaceParameter(
        start, end, sheet.vertices, sheet.normal, sheet.edgeBounds, limit);
}

struct RayInterval {
    double first{};
    double last{};
};

// The uncertainty box around the eye shrinks linearly to one fixed endpoint.
// Clip its six moving faces against the blocker. Each condition is linear in
// the segment parameter, so their common interval is exact for box blockers.
[[nodiscard]] inline std::optional<RayInterval> boxHitInterval(
    const Vec3& eye, const Vec3& target, double error, const Aabb& box) {
    double lo = 0.0;
    double hi = 1.0;
    const auto clip = [&](double atEye, double atTarget) {
        if (atEye < 0 && atTarget < 0) return false;
        if (atEye < 0) lo = std::max(lo, atEye / (atEye - atTarget));
        if (atTarget < 0) hi = std::min(hi, atEye / (atEye - atTarget));
        return lo <= hi;
    };
    const auto axis = [&](double start, double end, double low, double high) {
        return clip(start + error - low, end - low)
            && clip(high - start + error, high - end);
    };
    if (!axis(eye.x, target.x, box.min.x, box.max.x)
        || !axis(eye.y, target.y, box.min.y, box.max.y)
        || !axis(eye.z, target.z, box.min.z, box.max.z)) {
        return std::nullopt;
    }
    return RayInterval{lo, hi};
}

// Called only when the nominal ray missed. Slice the eye-to-target pyramid
// at the sheet. A connected slice can enter the outline only across an edge.
// Its enclosing bounds are conservative for concave or oblique cutouts.
[[nodiscard]] inline bool possibleSurfaceHit(
    const Vec3& eye, const Vec3& target, double error, const SurfaceOutline& outline) {
    const Vec3 normal = outline.normal;
    const Vec3 plane = outline.vertices.front();
    const double start = dot(normal, eye - plane);
    const double end = dot(normal, target - plane);
    const double radius = error * (std::abs(normal.x) + std::abs(normal.y)
                                   + std::abs(normal.z));
    if ((start > radius && end > 0) || (start < -radius && end < 0)) return false;
    if (std::abs(start) <= radius) return true;
    const Aabb eyes = expanded({eye, eye}, error);
    Aabb slice{};
    for (int i = 0; i < 8; ++i) {
        const Vec3 origin = corner(eyes, i);
        const double distanceToPlane = dot(normal, origin - plane);
        const Vec3 hit = origin + (target - origin)
            * (distanceToPlane / (distanceToPlane - end));
        if (i == 0) slice = {hit, hit};
        else include(slice, hit);
    }
    slice = expanded(slice, kOutlineTolerance);
    const auto& vertices = outline.vertices;
    for (std::size_t begin = 0; begin < vertices.size(); begin += kEdgesPerGroup) {
        const auto group = begin / kEdgesPerGroup;
        if (group < outline.edgeBounds.size()) {
            const auto& box = outline.edgeBounds[group];
            if (box.max.x < slice.min.x || box.min.x > slice.max.x ||
                box.max.y < slice.min.y || box.min.y > slice.max.y ||
                box.max.z < slice.min.z || box.min.z > slice.max.z) continue;
        }
        const auto limit = std::min(begin + kEdgesPerGroup, vertices.size());
        for (std::size_t i = begin; i < limit; ++i) {
            if (segmentAabbHit(vertices[i], vertices[i + 1 == vertices.size() ? 0 : i + 1], slice)) {
                return true;
            }
        }
    }
    return false;
}

// Whether an eye elsewhere in the error envelope could be blocked by an
// obstacle that the nominal ray missed.
[[nodiscard]] inline bool possibleHit(
    const Obstacle& obstacle, const Vec3& eye, const Vec3& target, double error) {
    return error > 0.0
        && boxHitInterval(eye, target, error, obstacle.bounds)
        && (!obstacle.outline || possibleSurfaceHit(eye, target, error, *obstacle.outline));
}

// For a fixed observer the shadow of a convex object is convex, as is the
// set of blocked observers for a fixed target. Checking both sets of corner
// rays certifies their entire product, even for a sheet thinner than error.
[[nodiscard]] inline bool coversZone(
    const Obstacle& blocker, const Vec3& origin, double error,
    const Aabb& zone, bool legacy) {
    if (blocker.outline && !blocker.outline->convex) return false;
    const Aabb eyes = expanded({origin, origin}, error);
    for (int i = 0; i < (error > 0.0 ? 8 : 1); ++i) {
        const Vec3 eye = corner(eyes, i);
        for (int j = 0; j < 8; ++j) {
            const auto hit = obstacleHit(blocker, eye, corner(zone, j));
            if (!hit || *hit <= 1e-6 || (legacy && *hit >= 1.0 - 1e-6)) {
                return false;
            }
        }
    }
    return true;
}

} // namespace lumen::detail
