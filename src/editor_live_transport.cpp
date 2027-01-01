#include "lumen/editor_live_transport.hpp"
#include "detail/environment.hpp"

#include "lumen_v2.pb.h"

#include <curl/curl.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <cctype>
#include <cstring>
#include <ctime>
#include <exception>
#include <iomanip>
#include <limits>
#include <new>
#include <sstream>
#include <stdexcept>
#include <string_view>
#include <thread>
#include <utility>

#if LIBCURL_VERSION_NUM < 0x075600
#error "The managed editor requires libcurl 7.86.0 or newer for WebSockets"
#endif

namespace lumen {
namespace {

namespace wire = ::lumen::protocol::v2;

[[noreturn]] void protocolError(std::string message) {
    throw std::runtime_error(
        "Invalid protocol-v2 editor stream: " + std::move(message));
}

void requireHome(
    std::string_view value,
    std::string_view expected,
    std::string_view record) {
    if (value != expected) {
        protocolError(
            std::string(record)
            + " was scoped to a different home");
    }
}

std::string lifecycleName(wire::HomeLifecycle value) {
    switch (value) {
    case wire::HOME_LIFECYCLE_DRAFT:
        return "draft";
    case wire::HOME_LIFECYCLE_SHADOW:
        return "shadow";
    case wire::HOME_LIFECYCLE_ACTIVE:
        return "active";
    case wire::HOME_LIFECYCLE_DEGRADED:
        return "degraded";
    case wire::HOME_LIFECYCLE_UNSPECIFIED:
        return "draft";
    default:
        protocolError("runtime snapshot contains an unknown lifecycle");
    }
}

EditorCameraHealth cameraHealth(
    wire::CameraConnectionState value) {
    switch (value) {
    case wire::CAMERA_CONNECTION_STATE_DISCOVERING:
        return EditorCameraHealth::Discovering;
    case wire::CAMERA_CONNECTION_STATE_CONNECTING:
        return EditorCameraHealth::Connecting;
    case wire::CAMERA_CONNECTION_STATE_ONLINE:
        return EditorCameraHealth::Online;
    case wire::CAMERA_CONNECTION_STATE_DEGRADED:
        return EditorCameraHealth::Degraded;
    case wire::CAMERA_CONNECTION_STATE_AUTH_ERROR:
        return EditorCameraHealth::AuthenticationError;
    case wire::CAMERA_CONNECTION_STATE_OFFLINE:
        return EditorCameraHealth::Offline;
    case wire::CAMERA_CONNECTION_STATE_UNSPECIFIED:
        return EditorCameraHealth::Unknown;
    default:
        protocolError("camera contains an unknown connection state");
    }
}

LightState zoneTransition(wire::ZoneTransitionState value) {
    switch (value) {
    case wire::ZONE_TRANSITION_STATE_PENDING_ON:
        return LightState::PendingOn;
    case wire::ZONE_TRANSITION_STATE_ON:
        return LightState::On;
    case wire::ZONE_TRANSITION_STATE_PENDING_OFF:
        return LightState::PendingOff;
    case wire::ZONE_TRANSITION_STATE_OFF:
    case wire::ZONE_TRANSITION_STATE_UNSPECIFIED:
        return LightState::Off;
    default:
        protocolError("zone contains an unknown transition");
    }
}

ActivationReason activationReason(std::string_view value) {
    if (value == "direct_visibility") {
        return ActivationReason::DirectVisibility;
    }
    if (value == "blind_occupancy") {
        return ActivationReason::BlindOccupancy;
    }
    if (value == "manual_override") {
        return ActivationReason::ManualOverride;
    }
    return ActivationReason::None;
}

ReportedLightState reportedLight(wire::ReportedLightState value) {
    switch (value) {
    case wire::REPORTED_LIGHT_STATE_ON:
        return ReportedLightState::On;
    case wire::REPORTED_LIGHT_STATE_OFF:
        return ReportedLightState::Off;
    case wire::REPORTED_LIGHT_STATE_UNAVAILABLE:
        return ReportedLightState::Unavailable;
    case wire::REPORTED_LIGHT_STATE_UNKNOWN:
    case wire::REPORTED_LIGHT_STATE_UNSPECIFIED:
        return ReportedLightState::Unknown;
    default:
        protocolError("light contains an unknown reported state");
    }
}

AutomationMode automationMode(wire::LightOverrideMode value) {
    switch (value) {
    case wire::LIGHT_OVERRIDE_MODE_FORCED_ON:
        return AutomationMode::ForcedOn;
    case wire::LIGHT_OVERRIDE_MODE_FORCED_OFF:
        return AutomationMode::ForcedOff;
    case wire::LIGHT_OVERRIDE_MODE_EXTERNAL:
        return AutomationMode::ExternalOverride;
    case wire::LIGHT_OVERRIDE_MODE_AUTO:
    case wire::LIGHT_OVERRIDE_MODE_UNSPECIFIED:
        return AutomationMode::Auto;
    default:
        protocolError("light contains an unknown override mode");
    }
}

} // namespace

std::string editorObservationTime(std::int64_t unixMilliseconds) {
    if (unixMilliseconds <= 0) return {};
    const std::time_t seconds = static_cast<std::time_t>(
        unixMilliseconds / 1000);
    std::tm utc{};
#if defined(_WIN32)
    if (gmtime_s(&utc, &seconds) != 0) return {};
#else
    if (gmtime_r(&seconds, &utc) == nullptr) return {};
#endif
    std::ostringstream value;
    value << std::put_time(&utc, "%Y-%m-%dT%H:%M:%S");
    const std::int64_t milliseconds = unixMilliseconds % 1000;
    if (milliseconds != 0) {
        value << '.' << std::setw(3) << std::setfill('0')
              << milliseconds;
    }
    value << 'Z';
    return value.str();
}

namespace {

std::shared_ptr<const EditorLiveRuntimeSnapshot> runtimeSnapshot(
    const wire::RuntimeSnapshot& value,
    const std::string& expectedHome) {
    requireHome(value.home_id(), expectedHome, "runtime snapshot");
    auto result = std::make_shared<EditorLiveRuntimeSnapshot>();
    result->homeId = value.home_id();
    result->worldRevision = value.world_revision();
    result->configRevision = value.config_revision();
    result->eventSequence = value.event_sequence();
    result->lifecycle = lifecycleName(value.lifecycle());
    if (value.has_applied_lifecycle()
        && value.applied_lifecycle() != wire::HOME_LIFECYCLE_UNSPECIFIED) {
        result->appliedLifecycle = lifecycleName(value.applied_lifecycle());
    }
    if (value.has_applied_config_revision()) {
        result->appliedConfigRevision = value.applied_config_revision();
    }
    result->lifecycleStatus = value.lifecycle_status();
    result->lifecycleError = value.lifecycle_error();
    result->cloudReachable = true;

    if (!value.has_edge()) {
        protocolError("runtime snapshot is missing edge status");
    }
    const wire::EdgeStatus& edge = value.edge();
    requireHome(edge.home_id(), expectedHome, "edge status");
    result->edgeReachable =
        edge.connected() && edge.active_lease();
    if (edge.has_lease_expires_at_unix_ms()) {
        result->leaseExpiresAtUnixMs = edge.lease_expires_at_unix_ms();
    }

    result->cameras.reserve(
        static_cast<std::size_t>(value.cameras_size()));
    for (const wire::CameraStatus& camera : value.cameras()) {
        requireHome(camera.home_id(), expectedHome, "camera status");
        if (camera.camera_id().empty()) {
            protocolError("camera status is missing its identifier");
        }
        EditorLiveCameraState decoded;
        decoded.id = camera.camera_id();
        decoded.displayName = camera.name();
        decoded.health = cameraHealth(camera.connection());
        decoded.calibrated = camera.calibrated();
        decoded.cloudInferenceEnabled = camera.cloud_inference_enabled();
        if (camera.has_cloud_inference_active()) {
            decoded.cloudInferenceActive = camera.cloud_inference_active();
        }
        if (camera.observed_at_unix_ms() > 0) decoded.healthObservedAtUnixMs = camera.observed_at_unix_ms();
        if (camera.has_eye_calibrated()) decoded.eyeCalibrated = camera.eye_calibrated();
        if (camera.has_last_frame_at_unix_ms()) {
            decoded.lastFrameAt = editorObservationTime(camera.last_frame_at_unix_ms());
        }
        decoded.calibrationStatus = camera.calibration_status();
        decoded.calibrationError = camera.calibration_error();
        result->cameras.push_back(std::move(decoded));
    }

    result->sections.reserve(
        static_cast<std::size_t>(value.occupancy_size()));
    for (const wire::SectionOccupancy& section : value.occupancy()) {
        requireHome(
            section.home_id(), expectedHome, "section occupancy");
        if (section.section_id().empty()) {
            protocolError("section occupancy is missing its identifier");
        }
        EditorLiveSectionState decoded;
        decoded.id = section.section_id();
        decoded.displayName = section.name();
        decoded.kind =
            section.classification()
                    == wire::SECTION_CLASSIFICATION_OUTDOOR_PROPERTY
                ? SectionKind::OutdoorProperty
                : SectionKind::Indoor;
        decoded.inferredOccupancyEnabled = section.inferred_occupancy_enabled();
        if (section.coverage() == "blind") decoded.coverage = SectionCoverage::Blind;
        if (section.coverage() == "partial") decoded.coverage = SectionCoverage::Partial;
        if (section.coverage() == "covered") decoded.coverage = SectionCoverage::Covered;
        decoded.occupancyCount = section.count();
        if (section.has_uncertain_count()) {
            if (section.uncertain_count() > section.count()) {
                protocolError("uncertain occupancy exceeds the section count");
            }
            decoded.uncertainCount = section.uncertain_count();
        }
        if (section.has_coverage_uncertain()) {
            decoded.coverageUncertain = section.coverage_uncertain();
        }
        if (section.confidence() == wire::SECTION_OCCUPANCY_CONFIDENCE_UNCERTAIN) {
            decoded.uncertain = true;
        } else if (section.confidence() == wire::SECTION_OCCUPANCY_CONFIDENCE_CONFIRMED) {
            decoded.uncertain = false;
        }
        result->sections.push_back(std::move(decoded));
    }

    result->zones.reserve(
        static_cast<std::size_t>(value.zones_size()));
    for (const wire::ZoneRuntimeState& zone : value.zones()) {
        requireHome(zone.home_id(), expectedHome, "zone state");
        if (zone.zone_id().empty()) {
            protocolError("zone state is missing its identifier");
        }
        EditorLiveZoneState decoded;
        decoded.id = zone.zone_id();
        decoded.transition = zoneTransition(zone.transition());
        for (const std::string& reason : zone.activation_reasons()) {
            const ActivationReason decodedReason =
                activationReason(reason);
            if (decodedReason != ActivationReason::None) {
                decoded.reasons.push_back(decodedReason);
            }
        }
        decoded.active = decoded.transition == LightState::On
            || decoded.transition == LightState::PendingOff;
        result->zones.push_back(std::move(decoded));
    }

    result->lights.reserve(
        static_cast<std::size_t>(value.lights_size()));
    for (const wire::LightRuntimeState& light : value.lights()) {
        requireHome(light.home_id(), expectedHome, "light state");
        if (light.light_id().empty()) {
            protocolError("light state is missing its identifier");
        }
        EditorLiveLightState decoded;
        decoded.id = light.light_id();
        decoded.entityId = light.entity_id();
        decoded.displayName = light.name();
        decoded.desiredOn = light.desired_on();
        decoded.reported = reportedLight(light.reported());
        decoded.connected = light.connected();
        decoded.overrideMode = automationMode(light.override_mode());
        decoded.lastReason = activationReason(light.last_reason());
        decoded.observedAt =
            editorObservationTime(light.observed_at_unix_ms());
        result->lights.push_back(std::move(decoded));
    }
    return result;
}

class CurlGlobal {
public:
    CurlGlobal() {
        if (curl_global_init(CURL_GLOBAL_DEFAULT) != CURLE_OK) {
            throw std::runtime_error(
                "Could not initialize the editor network adapter");
        }
    }

    ~CurlGlobal() {
        curl_global_cleanup();
    }
};

void ensureCurlGlobal() {
    static CurlGlobal global;
    static_cast<void>(global);
}

std::string trimHeaderValue(std::string_view value) {
    while (!value.empty()
           && std::isspace(
                  static_cast<unsigned char>(value.front()))
                  != 0) {
        value.remove_prefix(1);
    }
    while (!value.empty()
           && std::isspace(
                  static_cast<unsigned char>(value.back()))
                  != 0) {
        value.remove_suffix(1);
    }
    return std::string(value);
}

bool asciiEqualFold(std::string_view left, std::string_view right) {
    return left.size() == right.size()
        && std::equal(
            left.begin(), left.end(), right.begin(),
            [](unsigned char a, unsigned char b) {
                return std::tolower(a) == std::tolower(b);
            });
}

std::size_t captureResponseHeader(
    char* bytes,
    std::size_t size,
    std::size_t count,
    void* context) {
    if (size != 0
        && count > std::numeric_limits<std::size_t>::max() / size) {
        return 0;
    }
    const std::size_t length = size * count;
    auto& protocol = *static_cast<std::string*>(context);
    const std::string_view line(bytes, length);
    const std::size_t colon = line.find(':');
    if (colon != std::string_view::npos
        && asciiEqualFold(
            line.substr(0, colon), "Sec-WebSocket-Protocol")) {
        protocol = trimHeaderValue(line.substr(colon + 1));
    }
    return length;
}

void scrub(std::string& value) {
    std::fill(value.begin(), value.end(), '\0');
    value.clear();
}

void scrubHeaders(curl_slist*& headers) {
    for (curl_slist* item = headers; item; item = item->next) {
        if (!item->data) continue;
        std::fill(
            item->data,
            item->data + std::strlen(item->data),
            '\0');
    }
    curl_slist_free_all(headers);
    headers = nullptr;
}

struct HttpBuffer {
    std::size_t limit;
    std::string bytes;
    std::exception_ptr failure;

    static std::size_t append(char* data, std::size_t size, std::size_t count,
                              void* context) noexcept {
        auto& body = *static_cast<HttpBuffer*>(context);
        if (size == 0 || count == 0) return 0;
        try {
            if (count > (body.limit - body.bytes.size()) / size) {
                throw std::runtime_error("HTTPS response exceeded the client byte limit");
            }
            body.bytes.append(data, count * size);
            return count * size;
        } catch (...) {
            body.failure = std::current_exception();
            return 0;
        }
    }
};

bool performHttpRequest(CURL* request, std::stop_token stop) {
    // Wake an idle socket immediately on shutdown, including before the first byte.
    const std::unique_ptr<CURLM, decltype(&curl_multi_cleanup)> multi(
        curl_multi_init(), curl_multi_cleanup);
    if (!multi || curl_multi_add_handle(multi.get(), request) != CURLM_OK) {
        throw std::runtime_error("Could not start the managed editor request");
    }
    std::stop_callback cancel(stop, [&] { curl_multi_wakeup(multi.get()); });
    int running{};
    while (!stop.stop_requested()) {
        if (curl_multi_perform(multi.get(), &running) != CURLM_OK || !running) break;
        if (curl_multi_poll(multi.get(), nullptr, 0, 1000, nullptr) != CURLM_OK) break;
    }
    int pending{};
    const auto* done = curl_multi_info_read(multi.get(), &pending);
    const bool success = done && done->msg == CURLMSG_DONE && done->data.result == CURLE_OK;
    curl_multi_remove_handle(multi.get(), request);
    return success;
}

} // namespace

EditorHttpResponse requestEditorHttp(
    const std::string& url, const std::string& bearerToken,
    EditorHttpRequest options, std::stop_token stop) {
    if (stop.stop_requested()) throw std::runtime_error("HTTPS request cancelled");
    const bool put = options.method == EditorHttpMethod::Put;
    const bool sendsJson = put || options.method == EditorHttpMethod::Post;
    const bool hasBody = !options.json.empty();
    const bool hasKey = !options.idempotencyKey.empty();
    const auto unsafeHeader = [](std::string_view value) {
        return std::any_of(value.begin(), value.end(),
            [](unsigned char ch) { return std::iscntrl(ch) || std::isspace(ch); });
    };
    if (options.timeoutSeconds <= 0 || options.maximumBytes == 0
        || bearerToken.empty() || unsafeHeader(bearerToken)
        || sendsJson != hasBody || put != hasKey || unsafeHeader(options.idempotencyKey)) {
        throw std::invalid_argument("Invalid managed editor request");
    }
    ensureCurlGlobal();
    HttpBuffer body{options.maximumBytes, {}, {}};
    HttpBuffer headers{options.maximumHeaderBytes, {}, {}};
    std::unique_ptr<curl_slist, decltype(&curl_slist_free_all)> fields(nullptr, curl_slist_free_all);
    const std::unique_ptr<CURL, decltype(&curl_easy_cleanup)> request(
        curl_easy_init(), curl_easy_cleanup);
    const auto set = [&](CURLoption key, auto value) {
        if (!request || curl_easy_setopt(request.get(), key, value) != CURLE_OK) {
            throw std::runtime_error("Could not configure the managed editor request");
        }
    };
    set(CURLOPT_URL, url.c_str());
    set(CURLOPT_PROTOCOLS_STR, "https,http");
    set(CURLOPT_DISALLOW_USERNAME_IN_URL, 1L);
    set(CURLOPT_FOLLOWLOCATION, 0L);
    set(CURLOPT_NOSIGNAL, 1L);
    set(CURLOPT_CONNECTTIMEOUT, 5L);
    set(CURLOPT_TIMEOUT, options.timeoutSeconds);
    set(CURLOPT_HTTPAUTH, static_cast<long>(CURLAUTH_BEARER));
    set(CURLOPT_XOAUTH2_BEARER, bearerToken.c_str());
    auto ca = detail::environment("CURL_CA_BUNDLE");
#ifndef _WIN32
    // Retain the curl command's secondary trust settings on OpenSSL platforms.
    if (ca.empty()) {
        ca = detail::environment("SSL_CERT_FILE");
        if (const auto path = detail::environment("SSL_CERT_DIR"); !path.empty()) {
            set(CURLOPT_CAPATH, path.c_str());
        }
    }
#endif
    if (!ca.empty()) set(CURLOPT_CAINFO, ca.c_str());
    if (options.method == EditorHttpMethod::Head) set(CURLOPT_NOBODY, 1L);
    if (options.maximumHeaderBytes) {
        set(CURLOPT_HEADERFUNCTION, &HttpBuffer::append);
        set(CURLOPT_HEADERDATA, &headers);
    }
    if (sendsJson) {
        fields.reset(curl_slist_append(nullptr, "Content-Type: application/json"));
        if (!fields) throw std::bad_alloc();
        if (put) {
            const auto key = "Idempotency-Key: " + std::string(options.idempotencyKey);
            if (!curl_slist_append(fields.get(), key.c_str())) throw std::bad_alloc();
            set(CURLOPT_CUSTOMREQUEST, "PUT");
        }
        set(CURLOPT_HTTPHEADER, fields.get());
        // The caller owns the immutable JSON until this synchronous transfer ends.
        set(CURLOPT_POSTFIELDSIZE_LARGE, static_cast<curl_off_t>(options.json.size()));
        set(CURLOPT_POSTFIELDS, options.json.data());
    }
    set(CURLOPT_WRITEFUNCTION, &HttpBuffer::append);
    set(CURLOPT_WRITEDATA, &body);
    const bool success = performHttpRequest(request.get(), stop);
    if (stop.stop_requested()) throw std::runtime_error("HTTPS request cancelled");
    if (headers.failure) std::rethrow_exception(headers.failure);
    if (body.failure) std::rethrow_exception(body.failure);
    long status{};
    if (!success || curl_easy_getinfo(request.get(), CURLINFO_RESPONSE_CODE, &status) != CURLE_OK) {
        return {};
    }
    if (status != 200 && (status < 400 || status >= 600)) {
        throw std::runtime_error("Unexpected managed editor HTTP status");
    }
    return {status, std::move(body.bytes), std::move(headers.bytes)};
}

std::string canonicalEditorEndpoint(std::string endpoint) {
    const std::size_t schemeEnd = endpoint.find("://");
    if (schemeEnd == std::string::npos || endpoint.size() > 2048
        || endpoint.find_first_of("?#\\") != std::string::npos
        || std::any_of(endpoint.begin(), endpoint.end(), [](unsigned char value) {
            return std::iscntrl(value) != 0 || std::isspace(value) != 0;
        })) {
        throw std::invalid_argument("Control-plane endpoint is malformed");
    }
    const std::size_t authorityEnd = endpoint.find('/', schemeEnd + 3);
    std::transform(endpoint.begin(),
        endpoint.begin() + static_cast<std::ptrdiff_t>(
            authorityEnd == std::string::npos ? endpoint.size() : authorityEnd),
        endpoint.begin(), [](unsigned char value) {
            return static_cast<char>(std::tolower(value));
        });
    if (endpoint.starts_with("wss://")) endpoint.replace(0, 6, "https://");
    else if (endpoint.starts_with("ws://")) endpoint.replace(0, 5, "http://");
    if (!endpoint.starts_with("https://") && !endpoint.starts_with("http://")) {
        throw std::invalid_argument("Control-plane endpoint must use HTTP or HTTPS");
    }
    ensureCurlGlobal();
    const std::unique_ptr<CURLU, decltype(&curl_url_cleanup)> url(
        curl_url(), curl_url_cleanup);
    if (!url || curl_url_set(url.get(), CURLUPART_URL, endpoint.c_str(),
                            CURLU_DISALLOW_USER) != CURLUE_OK) {
        throw std::invalid_argument("Control-plane endpoint is malformed or contains credentials");
    }
    char* canonical{};
    if (curl_url_get(url.get(), CURLUPART_URL, &canonical,
                     CURLU_NO_DEFAULT_PORT) != CURLUE_OK) {
        throw std::invalid_argument("Control-plane endpoint could not be normalized");
    }
    const std::unique_ptr<char, decltype(&curl_free)> owned(canonical, curl_free);
    std::string result(canonical);
    while (result.ends_with('/')) result.pop_back();
    return result;
}

EditorLiveProtocolState::EditorLiveProtocolState(std::string homeId)
    : homeId_(std::move(homeId)) {
    if (homeId_.empty()) {
        throw std::invalid_argument(
            "Editor live protocol requires an explicit home");
    }
}

void EditorLiveProtocolState::replaceWith(
    const EditorLiveRuntimeSnapshot& snapshot) {
    requireHome(snapshot.homeId, homeId_, "replacement snapshot");
    if (snapshot.source != EditorRuntimeSource::ControlPlane) {
        protocolError("a cloud stream cursor requires a control-plane snapshot");
    }
    if (initialized_ && (snapshot.eventSequence < sequence_
            || snapshot.worldRevision < worldRevision_ || snapshot.configRevision < configRevision_)) {
        protocolError("replacement snapshot regresses the cloud stream");
    }
    sequence_ = snapshot.eventSequence;
    worldRevision_ = snapshot.worldRevision;
    configRevision_ = snapshot.configRevision;
    leaseExpiresAtUnixMs_ = snapshot.leaseExpiresAtUnixMs;
    initialized_ = true;
}

std::uint64_t EditorLiveProtocolState::sequence() const {
    return sequence_;
}

EditorLiveDecodedFrame EditorLiveProtocolState::accept(
    std::span<const std::uint8_t> binaryMessage) {
    if (binaryMessage.empty()
        || binaryMessage.size() > kEditorLiveMaximumMessageBytes
        || binaryMessage.size()
            > static_cast<std::size_t>(
                std::numeric_limits<int>::max())) {
        protocolError("binary envelope size is invalid");
    }
    wire::LiveEnvelope envelope;
    if (!envelope.ParseFromArray(
            binaryMessage.data(),
            static_cast<int>(binaryMessage.size()))) {
        protocolError("binary envelope cannot be decoded");
    }
    requireHome(envelope.home_id(), homeId_, "live envelope");

    switch (envelope.payload_case()) {
    case wire::LiveEnvelope::kReady: {
        const wire::StreamReady& ready = envelope.ready();
        requireHome(ready.home_id(), homeId_, "ready frame");
        if (envelope.sequence() != ready.latest_sequence()) {
            protocolError("ready sequence metadata is inconsistent");
        }
        return {};
    }
    case wire::LiveEnvelope::kResyncRequired: {
        const wire::ResyncRequired& resync =
            envelope.resync_required();
        requireHome(resync.home_id(), homeId_, "resync frame");
        if (envelope.sequence() != resync.latest_sequence()) {
            protocolError("resync sequence metadata is inconsistent");
        }
        return {
            EditorLiveFrameDisposition::ResyncRequired, nullptr};
    }
    case wire::LiveEnvelope::kRuntimeSnapshot: {
        auto snapshot =
            runtimeSnapshot(envelope.runtime_snapshot(), homeId_);
        if (envelope.sequence() != snapshot->eventSequence) {
            protocolError("snapshot sequence metadata is inconsistent");
        }
        // A full receipt can renew a lease without creating an authored event.
        const bool renewed = snapshot->worldRevision == worldRevision_
            && snapshot->configRevision == configRevision_
            && snapshot->leaseExpiresAtUnixMs > leaseExpiresAtUnixMs_;
        if (initialized_ && (snapshot->eventSequence < sequence_
                || (snapshot->eventSequence == sequence_ && !renewed))) return {};
        if (initialized_
            && (snapshot->worldRevision < worldRevision_
                || snapshot->configRevision < configRevision_)) {
            return {
                EditorLiveFrameDisposition::ResyncRequired, nullptr};
        }
        replaceWith(*snapshot);
        return {
            EditorLiveFrameDisposition::Snapshot,
            std::move(snapshot)};
    }
    case wire::LiveEnvelope::kRuntimeEvent: {
        const wire::RuntimeEvent& event = envelope.runtime_event();
        requireHome(event.home_id(), homeId_, "runtime event");
        if (envelope.sequence() != event.sequence()) {
            protocolError("event sequence metadata is inconsistent");
        }
        if (initialized_ && event.sequence() <= sequence_) {
            return {};
        }
        if (!initialized_ || event.sequence() != sequence_ + 1) {
            return {
                EditorLiveFrameDisposition::ResyncRequired, nullptr};
        }
        if (event.payload_case()
            != wire::RuntimeEvent::kSnapshot) {
            return {
                EditorLiveFrameDisposition::ResyncRequired, nullptr};
        }
        auto snapshot = runtimeSnapshot(event.snapshot(), homeId_);
        if (snapshot->eventSequence != event.sequence()
            || snapshot->worldRevision != event.world_revision()
            || snapshot->configRevision
                != event.config_revision()) {
            protocolError("event revision metadata is inconsistent");
        }
        if (snapshot->worldRevision < worldRevision_
            || snapshot->configRevision < configRevision_) {
            return {
                EditorLiveFrameDisposition::ResyncRequired, nullptr};
        }
        replaceWith(*snapshot);
        return {
            EditorLiveFrameDisposition::Event,
            std::move(snapshot)};
    }
    case wire::LiveEnvelope::PAYLOAD_NOT_SET:
        protocolError("binary envelope has no payload");
    default:
        protocolError("binary envelope contains an unknown payload");
    }
}

EditorBinaryMessageAssembler::EditorBinaryMessageAssembler(
    std::size_t maximumMessageBytes)
    : maximumMessageBytes_(maximumMessageBytes) {
    if (maximumMessageBytes_ == 0) {
        throw std::invalid_argument(
            "WebSocket message limit must be positive");
    }
}

EditorWebSocketAssemblyResult
EditorBinaryMessageAssembler::append(
    const EditorWebSocketFrameChunk& chunk) {
    if (chunk.kind == EditorWebSocketChunkKind::Text) {
        throw std::runtime_error(
            "The editor runtime stream returned a text frame; "
            "protocol v2 requires binary Protobuf");
    }
    const bool control =
        chunk.kind == EditorWebSocketChunkKind::Close
        || chunk.kind == EditorWebSocketChunkKind::Ping
        || chunk.kind == EditorWebSocketChunkKind::Pong;
    if (control) {
        if (chunk.continuation
            || chunk.offset > 125U
            || chunk.payload.size() > 125U - chunk.offset
            || chunk.bytesLeft
                > 125U - chunk.offset - chunk.payload.size()) {
            throw std::runtime_error(
                "The editor runtime stream returned an invalid "
                "WebSocket control frame");
        }
        if (!controlKind_) {
            if (chunk.offset != 0) {
                throw std::runtime_error(
                    "The editor runtime control frame has a "
                    "nonzero initial offset");
            }
            controlKind_ = chunk.kind;
        }
        if (*controlKind_ != chunk.kind
            || chunk.offset != controlFrameOffset_) {
            throw std::runtime_error(
                "The editor runtime control frame boundary is "
                "inconsistent");
        }
        controlFrameOffset_ += chunk.payload.size();
        if (chunk.bytesLeft != 0) return {};
        const EditorWebSocketChunkKind completed = *controlKind_;
        controlKind_.reset();
        controlFrameOffset_ = 0;
        if (completed == EditorWebSocketChunkKind::Close) {
            return {
                EditorWebSocketAssemblyDisposition::Closed, {}};
        }
        return {};
    }

    if (controlKind_) {
        throw std::runtime_error(
            "The editor runtime stream interleaved data inside a "
            "control frame");
    }
    if (chunk.offset != dataFrameOffset_) {
        throw std::runtime_error(
            "The editor runtime data frame boundary is inconsistent");
    }
    if (chunk.payload.size() > maximumMessageBytes_ - message_.size()
        || chunk.bytesLeft
            > maximumMessageBytes_
                - message_.size() - chunk.payload.size()) {
        throw std::runtime_error(
            "Runtime event exceeded the 8 MiB client limit");
    }
    message_.insert(
        message_.end(), chunk.payload.begin(), chunk.payload.end());
    dataFrameOffset_ += chunk.payload.size();
    if (chunk.bytesLeft != 0) return {};

    dataFrameOffset_ = 0;
    if (chunk.continuation) {
        return {};
    }
    if (message_.empty()) {
        throw std::runtime_error(
            "The editor runtime stream returned an empty binary frame");
    }
    std::vector<std::uint8_t> complete;
    complete.swap(message_);
    return {
        EditorWebSocketAssemblyDisposition::BinaryMessage,
        std::move(complete)};
}

void EditorBinaryMessageAssembler::reset() {
    message_.clear();
    dataFrameOffset_ = 0;
    controlKind_.reset();
    controlFrameOffset_ = 0;
}

struct EditorLiveWebSocket::Implementation {
    explicit Implementation(
        std::string url,
        std::string bearerToken,
        std::size_t maximumMessageBytes,
        std::stop_token stop)
        : assembler(maximumMessageBytes), connectStop(stop) {
        if (connectStop.stop_requested()) {
            throw std::runtime_error("Editor live connection cancelled");
        }
        ensureCurlGlobal();
        if (!(url.starts_with("wss://")
              || url.starts_with("ws://"))) {
            throw std::invalid_argument(
                "Editor live stream URL must use ws or wss");
        }
        if (bearerToken.empty()
            || std::any_of(
                bearerToken.begin(), bearerToken.end(),
                [](unsigned char value) {
                    return std::iscntrl(value) != 0
                        || std::isspace(value) != 0;
                })) {
            throw std::invalid_argument(
                "Editor live stream credential is malformed");
        }

        handle = curl_easy_init();
        if (!handle) {
            throw std::runtime_error(
                "Could not initialize the editor live connection");
        }
        authorization = "Authorization: Bearer "
            + std::move(bearerToken);

        std::array<char, CURL_ERROR_SIZE> errorBuffer{};
        const auto option = [&](CURLoption name, auto value) {
            const CURLcode code =
                curl_easy_setopt(handle, name, value);
            if (code != CURLE_OK) {
                throw std::runtime_error(
                    "Could not configure the editor live connection");
            }
        };
        try {
            const auto appendHeader = [&](const char* value) {
                curl_slist* updated =
                    curl_slist_append(headers, value);
                if (!updated) {
                    throw std::runtime_error(
                        "Could not allocate editor live request "
                        "headers");
                }
                headers = updated;
            };
            appendHeader(authorization.c_str());
            appendHeader(
                "Sec-WebSocket-Protocol: lumen.v2.protobuf");
            option(CURLOPT_URL, url.c_str());
            option(CURLOPT_PROTOCOLS_STR, "ws,wss");
            option(CURLOPT_HTTPHEADER, headers);
            option(CURLOPT_CONNECT_ONLY, 2L);
            option(CURLOPT_HTTP_VERSION, CURL_HTTP_VERSION_1_1);
            option(CURLOPT_CONNECTTIMEOUT_MS, 5'000L);
            option(CURLOPT_TIMEOUT_MS, 15'000L);
            option(CURLOPT_FOLLOWLOCATION, 0L);
            option(CURLOPT_NOSIGNAL, 1L);
            option(CURLOPT_TCP_KEEPALIVE, 1L);
            option(CURLOPT_USERAGENT, "LumenSight-Editor/0.9");
            option(CURLOPT_ERRORBUFFER, errorBuffer.data());
            option(CURLOPT_HEADERFUNCTION, captureResponseHeader);
            option(CURLOPT_HEADERDATA, &negotiatedProtocol);
            option(CURLOPT_NOPROGRESS, 0L);
            option(CURLOPT_XFERINFODATA, &connectStop);
            option(CURLOPT_XFERINFOFUNCTION,
                +[](void* context, curl_off_t, curl_off_t, curl_off_t, curl_off_t) {
                    return static_cast<std::stop_token*>(context)->stop_requested() ? 1 : 0;
                });
            const CURLcode result = curl_easy_perform(handle);
            if (result != CURLE_OK) {
                throw std::runtime_error(
                    "Could not establish the authenticated editor "
                    "runtime stream");
            }
            long responseCode{};
            if (curl_easy_getinfo(
                    handle, CURLINFO_RESPONSE_CODE, &responseCode)
                    != CURLE_OK
                || responseCode != 101L) {
                throw std::runtime_error(
                    "Editor runtime endpoint did not accept a "
                    "WebSocket upgrade");
            }
            if (negotiatedProtocol
                != kEditorLiveProtobufSubprotocol) {
                throw std::runtime_error(
                    "Editor runtime endpoint did not negotiate "
                    "lumen.v2.protobuf");
            }

            // The upgrade request is complete. Detach and scrub its
            // credential-bearing header list before receiving frames.
            option(CURLOPT_HTTPHEADER, static_cast<curl_slist*>(nullptr));
            option(CURLOPT_ERRORBUFFER, static_cast<char*>(nullptr));
            scrubHeaders(headers);
            scrub(authorization);
        } catch (...) {
            cleanup();
            throw;
        }
    }

    ~Implementation() {
        cleanup();
    }

    void cleanup() {
        if (handle) {
            static_cast<void>(curl_easy_setopt(
                handle,
                CURLOPT_HTTPHEADER,
                static_cast<curl_slist*>(nullptr)));
            static_cast<void>(curl_easy_setopt(
                handle,
                CURLOPT_ERRORBUFFER,
                static_cast<char*>(nullptr)));
        }
        scrubHeaders(headers);
        scrub(authorization);
        if (handle) {
            curl_easy_cleanup(handle);
            handle = nullptr;
        }
    }

    CURL* handle{};
    curl_slist* headers{};
    std::string authorization;
    std::string negotiatedProtocol;
    EditorBinaryMessageAssembler assembler;
    std::stop_token connectStop;
};

EditorLiveWebSocket::EditorLiveWebSocket(
    std::string url,
    std::string bearerToken,
    std::size_t maximumMessageBytes,
    std::stop_token stop)
    : implementation_(std::make_unique<Implementation>(
          std::move(url),
          std::move(bearerToken),
          maximumMessageBytes, stop)) {}

EditorLiveWebSocket::~EditorLiveWebSocket() = default;
EditorLiveWebSocket::EditorLiveWebSocket(
    EditorLiveWebSocket&&) noexcept = default;
EditorLiveWebSocket& EditorLiveWebSocket::operator=(
    EditorLiveWebSocket&&) noexcept = default;

EditorLiveReceiveResult EditorLiveWebSocket::receive(
    std::stop_token stop,
    std::chrono::steady_clock::time_point rotationDeadline) {
    if (!implementation_) {
        throw std::logic_error(
            "Editor live WebSocket has no implementation");
    }
    std::array<std::uint8_t, 64U * 1024U> buffer{};
    while (!stop.stop_requested()) {
        if (std::chrono::steady_clock::now()
            >= rotationDeadline) {
            return {EditorLiveReceiveDisposition::RotationDue, {}};
        }
        std::size_t received{};
        const curl_ws_frame* metadata{};
        const CURLcode result = curl_ws_recv(
            implementation_->handle,
            buffer.data(),
            buffer.size(),
            &received,
            &metadata);
        if (result == CURLE_AGAIN) {
            std::this_thread::sleep_for(
                std::chrono::milliseconds(25));
            continue;
        }
        if (result == CURLE_GOT_NOTHING) {
            return {EditorLiveReceiveDisposition::Closed, {}};
        }
        if (result != CURLE_OK || !metadata
            || metadata->offset < 0 || metadata->bytesleft < 0) {
            throw std::runtime_error(
                "Editor runtime WebSocket receive failed");
        }

        EditorWebSocketChunkKind kind;
        if ((metadata->flags & CURLWS_BINARY) != 0) {
            kind = EditorWebSocketChunkKind::Binary;
        } else if ((metadata->flags & CURLWS_TEXT) != 0) {
            kind = EditorWebSocketChunkKind::Text;
        } else if ((metadata->flags & CURLWS_CLOSE) != 0) {
            kind = EditorWebSocketChunkKind::Close;
        } else if ((metadata->flags & CURLWS_PING) != 0) {
            kind = EditorWebSocketChunkKind::Ping;
        } else if ((metadata->flags & CURLWS_PONG) != 0) {
            kind = EditorWebSocketChunkKind::Pong;
        } else {
            throw std::runtime_error(
                "Editor runtime WebSocket frame type is invalid");
        }
        const auto offset =
            static_cast<unsigned long long>(metadata->offset);
        const auto bytesLeft =
            static_cast<unsigned long long>(metadata->bytesleft);
        if (offset
                > static_cast<unsigned long long>(
                    std::numeric_limits<std::size_t>::max())
            || bytesLeft
                > static_cast<unsigned long long>(
                    std::numeric_limits<std::size_t>::max())) {
            throw std::runtime_error(
                "Editor runtime WebSocket frame is too large");
        }
        EditorWebSocketAssemblyResult assembled =
            implementation_->assembler.append({
                kind,
                static_cast<std::size_t>(offset),
                static_cast<std::size_t>(bytesLeft),
                (metadata->flags & CURLWS_CONT) != 0,
                std::span<const std::uint8_t>(
                    buffer.data(), received),
            });
        if (assembled.disposition
            == EditorWebSocketAssemblyDisposition::Closed) {
            return {EditorLiveReceiveDisposition::Closed, {}};
        }
        if (assembled.disposition
            == EditorWebSocketAssemblyDisposition::BinaryMessage) {
            return {
                EditorLiveReceiveDisposition::BinaryMessage,
                std::move(assembled.message)};
        }
    }
    return {EditorLiveReceiveDisposition::Stopped, {}};
}

} // namespace lumen
