#pragma once

#include "lumen/math.hpp"

#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <vector>

namespace lumen {

using Millis = std::int64_t;

enum class Material { Solid, Mirror };
enum class ZoneCategory { Transit, Task, Rest };
enum class Posture { Walking, Standing, Sitting, Lying };
enum class LightState { Off, PendingOn, On, PendingOff };

[[nodiscard]] std::string toString(Material value);
[[nodiscard]] std::string toString(ZoneCategory value);
[[nodiscard]] std::string toString(Posture value);
[[nodiscard]] std::string toString(LightState value);
[[nodiscard]] Material parseMaterial(const std::string& value);
[[nodiscard]] ZoneCategory parseZoneCategory(const std::string& value);
[[nodiscard]] Posture parsePosture(const std::string& value);
[[nodiscard]] LightState parseLightState(const std::string& value);

struct Zone {
    std::string id;
    Aabb bounds;
    ZoneCategory category{ZoneCategory::Task};
    Millis onDelayMs{};
    Millis offDelayMs{3000};
};

struct Obstacle {
    std::string id;
    Aabb bounds;
    Material material{Material::Solid};
    bool dynamic{};
    bool active{true};
};

struct Camera {
    std::string id;
    Vec3 position;
};

struct Observation {
    std::string cameraId;
    std::string actorHint;
    Vec3 position;
    Vec3 gaze;
    double confidence{};
    Posture posture{Posture::Standing};
};

struct Track {
    std::string id;
    std::string sourceCamera;
    std::string actorHint;
    Vec3 position;
    Vec3 gaze;
    double confidence{};
    Posture posture{Posture::Standing};
};

struct VisibilityCorridor {
    Vec3 start;
    Vec3 end;
    double radius{};
};

struct LightCommand {
    Millis atMs{};
    std::string zoneId;
    bool on{};
};

struct RejectedObservation {
    std::string cameraId;
    std::string actorHint;
    std::string reason;
};

struct FrameResult {
    Millis atMs{};
    std::vector<Track> tracks;
    std::vector<RejectedObservation> rejected;
    std::vector<std::string> visibleZones;
    std::vector<LightCommand> commands;
};

struct EngineConfig {
    double dedupRadiusM{0.4};
    double carveRadiusM{0.35};
    double minDepthM{0.2};
    double maxViewDistanceM{20.0};
    double walkingFovDeg{50.0};
    double standingFovDeg{60.0};
    double sittingFovDeg{120.0};
    double lyingFovDeg{140.0};
};

struct World {
    Aabb bounds{{0.0, 0.0, 0.0}, {10.0, 3.0, 10.0}};
    std::map<std::string, Camera> cameras;
    std::map<std::string, Zone> zones;
    std::map<std::string, Obstacle> obstacles;
};

} // namespace lumen

