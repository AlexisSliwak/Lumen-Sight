#include "lumen/editor_live_transport.hpp"
#include "../src/detail/session_file_lock.hpp"

#include "lumen_v2.pb.h"

#include <cstdint>
#include <chrono>
#include <iostream>
#include <thread>
#include <stdexcept>
#include <string>
#include <vector>

namespace {

namespace wire = lumen::protocol::v2;

void require(bool condition, const std::string& message) {
    if (!condition) throw std::runtime_error(message);
}

void testCredentialEndpointCanonicalization() {
    require(lumen::canonicalEditorEndpoint("HTTPS://EXAMPLE.COM:443/Root///")
                == "https://example.com/Root",
            "credential endpoint comparison must normalize authority and trailing slashes");
    require(lumen::canonicalEditorEndpoint("ws://LOCALHOST:80/")
                == "http://localhost",
            "WebSocket endpoints must share the corresponding HTTP credential scope");
    require(lumen::canonicalEditorEndpoint("https://[::1]:443/") == "https://[::1]",
            "IPv6 endpoints must normalize default ports");
    require(lumen::canonicalEditorEndpoint("https://example.com/Root")
                != lumen::canonicalEditorEndpoint("https://example.com/root"),
            "base-path case must remain part of credential scope");
    for (const std::string endpoint : {"https://user@example.com", "https://example.com/?",
                                     "https://example.com/#x", "https://example.com\\bad"}) {
        bool rejected = false;
        try { static_cast<void>(lumen::canonicalEditorEndpoint(endpoint)); }
        catch (const std::invalid_argument&) { rejected = true; }
        require(rejected, "credential-bearing or ambiguous endpoint must be rejected");
    }
}

std::vector<std::uint8_t> bytes(
    const wire::LiveEnvelope& envelope) {
    const std::string serialized = envelope.SerializeAsString();
    return {
        reinterpret_cast<const std::uint8_t*>(serialized.data()),
        reinterpret_cast<const std::uint8_t*>(
            serialized.data() + serialized.size())};
}

wire::RuntimeSnapshot snapshot(
    std::uint64_t sequence,
    std::uint64_t worldRevision,
    std::uint64_t configRevision) {
    wire::RuntimeSnapshot value;
    value.set_home_id("home-1");
    value.set_world_revision(worldRevision);
    value.set_config_revision(configRevision);
    value.set_event_sequence(sequence);
    value.set_lifecycle(wire::HOME_LIFECYCLE_SHADOW);
    wire::EdgeStatus* edge = value.mutable_edge();
    edge->set_home_id("home-1");
    edge->set_edge_id("edge-1");
    edge->set_connected(true);
    edge->set_active_lease(true);

    wire::CameraStatus* camera = value.add_cameras();
    camera->set_home_id("home-1");
    camera->set_camera_id("camera-1");
    camera->set_name("Front");
    camera->set_connection(
        wire::CAMERA_CONNECTION_STATE_ONLINE);
    camera->set_calibrated(true);

    wire::SectionOccupancy* section = value.add_occupancy();
    section->set_home_id("home-1");
    section->set_section_id("hall");
    section->set_name("Hall");
    section->set_count(2);
    section->set_confidence(
        wire::SECTION_OCCUPANCY_CONFIDENCE_UNCERTAIN);
    section->set_classification(
        wire::SECTION_CLASSIFICATION_INDOOR);
    section->set_inferred_occupancy_enabled(true);
    section->set_uncertain_count(2);
    section->set_coverage_uncertain(false);
    section->set_coverage("partial");

    wire::ZoneRuntimeState* zone = value.add_zones();
    zone->set_home_id("home-1");
    zone->set_zone_id("hall-zone");
    zone->set_transition(wire::ZONE_TRANSITION_STATE_ON);
    zone->add_activation_reasons("blind_occupancy");

    wire::LightRuntimeState* light = value.add_lights();
    light->set_home_id("home-1");
    light->set_light_id("hall-light");
    light->set_name("Hall Light");
    light->set_entity_id("light.hall");
    light->set_desired_on(true);
    light->set_reported(wire::REPORTED_LIGHT_STATE_OFF);
    light->set_override_mode(wire::LIGHT_OVERRIDE_MODE_AUTO);
    light->set_connected(true);
    light->set_last_reason("blind_occupancy");
    light->set_observed_at_unix_ms(1'784'483'200'123);
    return value;
}

wire::LiveEnvelope eventEnvelope(std::uint64_t sequence) {
    wire::LiveEnvelope envelope;
    envelope.set_home_id("home-1");
    envelope.set_sequence(sequence);
    wire::RuntimeEvent* event =
        envelope.mutable_runtime_event();
    event->set_home_id("home-1");
    event->set_sequence(sequence);
    event->set_world_revision(7);
    event->set_config_revision(12);
    event->set_kind("light.changed");
    *event->mutable_snapshot() = snapshot(sequence, 7, 12);
    return envelope;
}

void testTypedFramesAndSequenceResumption() {
    lumen::EditorLiveRuntimeSnapshot initial;
    initial.homeId = "home-1";
    initial.worldRevision = 7;
    initial.configRevision = 11;
    initial.eventSequence = 20;
    lumen::EditorLiveProtocolState state("home-1");
    state.replaceWith(initial);

    auto local = initial;
    local.source = lumen::EditorRuntimeSource::LocalEdge;
    local.eventSequence = 200;
    auto older = initial;
    older.eventSequence = 19;
    auto olderConfig = initial;
    --olderConfig.configRevision;
    for (const auto& replacement : {local, older, olderConfig}) {
        bool refused = false;
        try { state.replaceWith(replacement); }
        catch (const std::runtime_error&) { refused = true; }
        require(refused && state.sequence() == 20,
                "foreign-source and regressing replacements must preserve the cloud cursor");
    }
    state.replaceWith(initial);

    wire::LiveEnvelope ready;
    ready.set_home_id("home-1");
    ready.set_sequence(20);
    ready.mutable_ready()->set_home_id("home-1");
    ready.mutable_ready()->set_latest_sequence(20);
    require(
        state.accept(bytes(ready)).disposition
            == lumen::EditorLiveFrameDisposition::Ignored,
        "ready frames should preserve the resume cursor");

    const lumen::EditorLiveDecodedFrame applied =
        state.accept(bytes(eventEnvelope(21)));
    require(
        applied.disposition
                == lumen::EditorLiveFrameDisposition::Event
            && applied.snapshot
            && applied.snapshot->eventSequence == 21
            && applied.snapshot->worldRevision == 7
            && applied.snapshot->configRevision == 12,
        "the next immutable event snapshot should be decoded");
    require(
        applied.snapshot->edgeReachable
            && applied.snapshot->cameras.size() == 1
            && applied.snapshot->sections.front().occupancyCount == 2
            && applied.snapshot->sections.front().uncertainCount == 2
            && applied.snapshot->zones.front().active
            && applied.snapshot->lights.front().entityId == "light.hall"
            && applied.snapshot->lights.front().desiredOn
            && applied.snapshot->lights.front().reported
                == lumen::ReportedLightState::Off
            && !applied.snapshot->lights.front().observedAt.empty(),
        "typed runtime fields must retain actual/desired and occupancy "
        "semantics");
    require(
        state.accept(bytes(eventEnvelope(21))).disposition
            == lumen::EditorLiveFrameDisposition::Ignored,
        "duplicate resumed events should be idempotently ignored");
    require(
        state.accept(bytes(eventEnvelope(23))).disposition
            == lumen::EditorLiveFrameDisposition::ResyncRequired,
        "an event sequence gap must require a complete resync");
    require(
        state.sequence() == 21,
        "a rejected gap must not advance the resume cursor");
}

void testRuntimeProofAndUncertainty() {
    lumen::EditorLiveProtocolState state("home-1");
    lumen::EditorLiveRuntimeSnapshot initial;
    initial.homeId = "home-1";
    state.replaceWith(initial);
    auto frame = eventEnvelope(1);
    auto& reported = *frame.mutable_runtime_event()->mutable_snapshot();
    reported.set_applied_lifecycle(wire::HOME_LIFECYCLE_ACTIVE);
    reported.set_applied_config_revision(11);
    reported.set_lifecycle_status("queued");
    reported.mutable_edge()->set_lease_expires_at_unix_ms(1'784'483'260'123);
    auto& camera = *reported.mutable_cameras(0);
    camera.set_cloud_inference_enabled(true);
    camera.set_cloud_inference_active(false);
    camera.set_eye_calibrated(true);
    camera.set_last_frame_at_unix_ms(1'784'483'200'123);
    camera.set_observed_at_unix_ms(1'784'483'201'223);
    camera.set_calibration_status("rejected");
    camera.set_calibration_error("fit_failed");
    reported.mutable_occupancy(0)->set_uncertain_count(1);
    const auto mixed = state.accept(bytes(frame)).snapshot;
    require(mixed && mixed->lifecycle == "shadow"
                && mixed->appliedLifecycle == "active"
                && mixed->appliedConfigRevision == 11 && mixed->lifecycleStatus == "queued"
                && mixed->leaseExpiresAtUnixMs == 1'784'483'260'123,
            "a queued pause must preserve the previous active proof and lease deadline");
    const auto& decoded = mixed->cameras.front();
    require(decoded.cloudInferenceEnabled == true && decoded.cloudInferenceActive == false
                && decoded.eyeCalibrated == true && decoded.calibrationStatus == "rejected"
                && decoded.healthObservedAtUnixMs == 1'784'483'201'223
                && decoded.calibrationError == "fit_failed" && !decoded.lastFrameAt.empty()
                && decoded.lastFrameAt == mixed->lights.front().observedAt,
            "permission, active processing, decoded frame and rejected refit remain distinct");
    require(mixed->sections.front().coverage == lumen::SectionCoverage::Partial
                && mixed->sections.front().inferredOccupancyEnabled == true
                && mixed->sections.front().uncertainCount == 1
                && mixed->sections.front().coverageUncertain == false,
            "portal inference must not relabel partial coverage or turn mixed tokens into all uncertain");
    wire::LiveEnvelope renewal;
    renewal.set_home_id("home-1");
    renewal.set_sequence(1);
    *renewal.mutable_runtime_snapshot() = reported;
    renewal.mutable_runtime_snapshot()->mutable_edge()->set_lease_expires_at_unix_ms(1'784'483'300'000);
    require(state.accept(bytes(renewal)).disposition == lumen::EditorLiveFrameDisposition::Snapshot
                && state.sequence() == 1
                && state.accept(bytes(renewal)).disposition == lumen::EditorLiveFrameDisposition::Ignored,
            "only a newer full lease receipt may replace an otherwise identical cursor");
    auto empty = eventEnvelope(2);
    auto& vacant = *empty.mutable_runtime_event()->mutable_snapshot()->mutable_occupancy(0);
    vacant.set_count(0);
    vacant.set_uncertain_count(0);
    vacant.set_coverage_uncertain(true);
    const auto zero = state.accept(bytes(empty)).snapshot;
    require(zero && zero->sections.front().uncertainCount == 0
                && zero->sections.front().coverageUncertain == true,
            "uncertain coverage must survive a zero count");
    auto legacy = eventEnvelope(3);
    auto& old = *legacy.mutable_runtime_event()->mutable_snapshot()->mutable_occupancy(0);
    old.clear_coverage();
    old.clear_uncertain_count();
    old.clear_coverage_uncertain();
    const auto before = state.accept(bytes(legacy)).snapshot;
    require(before && !before->sections.front().coverage && !before->sections.front().uncertainCount
                && before->sections.front().uncertain == true && !before->sections.front().coverageUncertain
                && !before->cameras.front().cloudInferenceActive && before->appliedLifecycle.empty(),
            "missing telemetry must stay unknown on older controllers");
    auto invalid = eventEnvelope(4);
    invalid.mutable_runtime_event()->mutable_snapshot()->mutable_occupancy(0)->set_uncertain_count(3);
    bool rejected = false;
    try { static_cast<void>(state.accept(bytes(invalid))); }
    catch (const std::runtime_error&) { rejected = true; }
    require(rejected && state.sequence() == 3, "invalid uncertainty must not advance the cursor");
}

void testZoneOutputFollowsTransition() {
    lumen::EditorLiveProtocolState state("home-1");
    auto pending = eventEnvelope(1);
    auto* snapshotValue = pending.mutable_runtime_event()->mutable_snapshot();
    snapshotValue->mutable_zones(0)->set_transition(wire::ZONE_TRANSITION_STATE_PENDING_ON);
    lumen::EditorLiveRuntimeSnapshot initial;
    initial.homeId = "home-1";
    state.replaceWith(initial);
    require(!state.accept(bytes(pending)).snapshot->zones.front().active,
            "a reason for pending-on must not mark a zone output active");
    auto on = eventEnvelope(2);
    on.mutable_runtime_event()->mutable_snapshot()->mutable_zones(0)->clear_activation_reasons();
    require(state.accept(bytes(on)).snapshot->zones.front().active,
            "an on transition remains active even if its reason is unavailable");
}

void testSnapshotAndScopeValidation() {
    lumen::EditorLiveProtocolState state("home-1");
    wire::LiveEnvelope complete;
    complete.set_home_id("home-1");
    complete.set_sequence(4);
    *complete.mutable_runtime_snapshot() = snapshot(4, 2, 3);
    require(
        state.accept(bytes(complete)).disposition
            == lumen::EditorLiveFrameDisposition::Snapshot,
        "a complete snapshot should initialize protocol state");

    wire::LiveEnvelope wrong = eventEnvelope(5);
    wrong.set_home_id("home-2");
    bool rejected{};
    try {
        static_cast<void>(state.accept(bytes(wrong)));
    } catch (const std::runtime_error&) {
        rejected = true;
    }
    require(rejected, "cross-home envelopes must be rejected");

    wire::LiveEnvelope inconsistent = eventEnvelope(5);
    inconsistent.mutable_runtime_event()->set_config_revision(99);
    rejected = false;
    try {
        static_cast<void>(state.accept(bytes(inconsistent)));
    } catch (const std::runtime_error&) {
        rejected = true;
    }
    require(
        rejected,
        "event and replacement snapshot revisions must agree");
}

void testStrictWebSocketAssembly() {
    lumen::EditorBinaryMessageAssembler assembler(8);
    const std::vector<std::uint8_t> first{1, 2};
    const std::vector<std::uint8_t> firstTail{3};
    const std::vector<std::uint8_t> ping{9};
    const std::vector<std::uint8_t> final{4, 5};
    require(
        assembler.append({
            lumen::EditorWebSocketChunkKind::Binary,
            0,
            1,
            true,
            first,
        }).disposition
            == lumen::EditorWebSocketAssemblyDisposition::Incomplete,
        "a partial frame should remain incomplete");
    require(
        assembler.append({
            lumen::EditorWebSocketChunkKind::Binary,
            2,
            0,
            true,
            firstTail,
        }).disposition
            == lumen::EditorWebSocketAssemblyDisposition::Incomplete,
        "a continued fragment should remain incomplete");
    require(
        assembler.append({
            lumen::EditorWebSocketChunkKind::Ping,
            0,
            0,
            false,
            ping,
        }).disposition
            == lumen::EditorWebSocketAssemblyDisposition::Incomplete,
        "control frames may be interleaved between fragments");
    const auto complete = assembler.append({
        lumen::EditorWebSocketChunkKind::Binary,
        0,
        0,
        false,
        final,
    });
    require(
        complete.disposition
                == lumen::EditorWebSocketAssemblyDisposition::BinaryMessage
            && complete.message
                == std::vector<std::uint8_t>({1, 2, 3, 4, 5}),
        "fragmented binary messages should preserve exact boundaries");

    bool rejected{};
    const std::vector<std::uint8_t> text{'{', '}'};
    try {
        static_cast<void>(assembler.append({
            lumen::EditorWebSocketChunkKind::Text,
            0,
            0,
            false,
            text,
        }));
    } catch (const std::runtime_error&) {
        rejected = true;
    }
    require(rejected, "text envelopes must be rejected");

    assembler.reset();
    const std::vector<std::uint8_t> tooLarge(8, 1);
    rejected = false;
    try {
        static_cast<void>(assembler.append({
            lumen::EditorWebSocketChunkKind::Binary,
            0,
            1,
            false,
            tooLarge,
        }));
    } catch (const std::runtime_error&) {
        rejected = true;
    }
    require(rejected, "declared messages over the cap must fail early");
}

void testHttpRequests(const std::string& base) {
    using namespace std::chrono;
    using Method = lumen::EditorHttpMethod;
    const auto request = [&](const std::string& path, lumen::EditorHttpRequest options = {},
                             std::stop_token stop = {}) {
        return lumen::requestEditorHttp(base + path, "editor-read-fixture", options, stop);
    };
    const auto rejects = [](auto action, const char* expected) {
        try {
            action();
        } catch (const std::runtime_error& error) {
            return std::string_view(error.what()).find(expected) != std::string_view::npos;
        }
        return false;
    };

    const auto binary = request("/body", {.maximumBytes = 4, .maximumHeaderBytes = 1024});
    require(binary.status == 200 && binary.body == std::string("a\0bc", 4)
                && binary.headers.find("\"world\"") != std::string::npos,
            "world data and headers must be independent at the exact byte limit");
    require(rejects([&] { (void)request("/body", {.maximumBytes = 3}); }, "byte limit"),
            "the running body limit must apply without a declared length");
    require(rejects([&] { (void)request("/body", {.maximumHeaderBytes = 4}); }, "byte limit"),
            "a world GET must bound its headers independently from the archive");
    const auto head = request("/metadata", {.method = Method::Head, .maximumHeaderBytes = 1024});
    require(head.status == 200 && head.headers.find("\"writer\"") != std::string::npos
                && head.body.empty(), "HEAD must retain the writer tag without fetching the world");
    require(rejects([&] {
        (void)request("/metadata", {.method = Method::Head, .maximumHeaderBytes = 4});
    }, "byte limit"), "writer headers must have a separate size limit");
    require(rejects([&] { (void)request("/partial"); }, "status")
                && rejects([&] { (void)request("/redirect"); }, "status"),
            "partial responses and redirects must stop before retrying credentials");
    const auto incomplete = request("/incomplete");
    require(request("/unauthorized").status == 401 && request("/unavailable").status == 503
                && incomplete.status == 0 && incomplete.body.empty(),
            "distinguish a rejected session, an outage and a broken connection");
    const auto renewed = request("/renew", {.method = Method::Post, .json = R"({"renew":true})"});
    require(renewed.status == 200 && renewed.body == "ok", "session POST lost its reply");
    const auto payload = std::string("{\"data\":\"") + std::string(1'100'000, 'z') + "\"}";
    const lumen::EditorHttpRequest put{
        .method = Method::Put, .json = payload, .idempotencyKey = "same-key"};
    const auto conflict = request("/save", put);
    require(conflict.status == 409 && conflict.body == "conflict",
            "a writer error must preserve its status and diagnostic");
    require(rejects([&] { (void)request("/redirect", put); }, "status"),
            "a writer must never forward a PUT on redirect");
    require(rejects([&] {
        (void)request("/renew", {.method = Method::Post, .maximumBytes = 1, .json = R"({"renew":true})"});
    }, "byte limit"), "a session response must be bounded before parsing");
    try {
        (void)request("/unexpected",
            {.method = Method::Put, .json = "{}", .idempotencyKey = "key\r\nOther: value"});
        require(false, "invalid idempotency key was accepted");
    } catch (const std::invalid_argument&) {
        // No connection may be made with malformed headers.
    }
    const auto start = steady_clock::now();
    require(request("/timeout", {.timeoutSeconds = 1}).status == 0
                && steady_clock::now() - start < seconds(4),
            "an unresponsive server must honor the read timeout");

    std::stop_source stopped;
    stopped.request_stop();
    require(rejects([&] { (void)request("/unexpected", {}, stopped.get_token()); }, "cancelled"),
            "a cancelled read must stop before opening a connection");
    for (const auto& options : {lumen::EditorHttpRequest{}, put}) {
        std::stop_source pending;
        std::jthread cancel([&] {
            if (std::cin.get() == 'x') pending.request_stop();
        });
        const auto waiting = steady_clock::now();
        require(rejects([&] { (void)request("/stall", options, pending.get_token()); }, "cancelled")
                    && steady_clock::now() - waiting < seconds(4),
                "pending reads and writes must wake before their network timeout");
    }
}

void testAuthenticatedSocketProbe(
    const std::string& url,
    const std::string& token,
    const std::string& homeId) {
    lumen::EditorLiveWebSocket socket(url, token);
    const lumen::EditorLiveReceiveResult received = socket.receive(
        {},
        std::chrono::steady_clock::now()
            + std::chrono::seconds(5));
    require(
        received.disposition
            == lumen::EditorLiveReceiveDisposition::BinaryMessage,
        "the live probe did not receive a binary message");
    lumen::EditorLiveProtocolState state(homeId);
    require(
        state.accept(received.message).disposition
            == lumen::EditorLiveFrameDisposition::Ignored,
        "the live probe expected an initial StreamReady frame");
}

} // namespace

int main(int argc, char** argv) {
    try {
        if (argc == 3 && std::string(argv[1]) == "--http-reads") {
            testHttpRequests(argv[2]);
            std::cout << "managed editor HTTP reads passed\n";
            return 0;
        }
        if (argc == 3 && std::string(argv[1]) == "--session-lock-probe") {
            const lumen::detail::SessionFileLock lock(
                std::filesystem::path(argv[2]), "12345678-1234-1234-1234-123456789abc");
            std::cout << "session lock acquired" << std::endl;
            std::cin.get();
            return 0;
        }
        if (argc == 4) {
            if (std::string(argv[3]) == "--cancel-connect") {
                std::stop_source stop;
                std::jthread cancel([&] {
                    std::this_thread::sleep_for(std::chrono::milliseconds(300));
                    stop.request_stop();
                });
                const auto started = std::chrono::steady_clock::now();
                bool rejected = false;
                try {
                    lumen::EditorLiveWebSocket socket(argv[1], argv[2],
                        lumen::kEditorLiveMaximumMessageBytes, stop.get_token());
                } catch (const std::runtime_error&) {
                    rejected = true;
                }
                require(rejected && stop.stop_requested(),
                    "pending upgrade must observe requested cancellation");
                require(std::chrono::steady_clock::now() - started < std::chrono::seconds(4),
                    "pending upgrade waited for its network timeout after cancellation");
                std::cout << "cancelled WebSocket upgrade probe passed\n";
                return 0;
            }
            testAuthenticatedSocketProbe(argv[1], argv[2], argv[3]);
            std::cout << "editor live WebSocket probe passed\n";
            return 0;
        }
        if (argc != 1) {
            throw std::invalid_argument(
                "Expected either no arguments or URL, token, and home");
        }
        testTypedFramesAndSequenceResumption();
        testZoneOutputFollowsTransition();
        testRuntimeProofAndUncertainty();
        testCredentialEndpointCanonicalization();
        testSnapshotAndScopeValidation();
        testStrictWebSocketAssembly();
        std::cout << "editor live transport tests passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "editor live transport tests failed: "
                  << error.what() << '\n';
        return 1;
    }
}
