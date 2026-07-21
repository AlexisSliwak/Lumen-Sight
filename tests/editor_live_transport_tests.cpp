#include "lumen/editor_live_transport.hpp"

#include "lumen_v2.pb.h"

#include <cstdint>
#include <chrono>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

namespace {

namespace wire = lumen::protocol::v2;

void require(bool condition, const std::string& message) {
    if (!condition) throw std::runtime_error(message);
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

    wire::ZoneRuntimeState* zone = value.add_zones();
    zone->set_home_id("home-1");
    zone->set_zone_id("hall-zone");
    zone->set_transition(wire::ZONE_TRANSITION_STATE_ON);
    zone->add_activation_reasons("blind_occupancy");

    wire::LightRuntimeState* light = value.add_lights();
    light->set_home_id("home-1");
    light->set_light_id("hall-light");
    light->set_name("Hall Light");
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
        if (argc == 4) {
            testAuthenticatedSocketProbe(argv[1], argv[2], argv[3]);
            std::cout << "editor live WebSocket probe passed\n";
            return 0;
        }
        if (argc != 1) {
            throw std::invalid_argument(
                "Expected either no arguments or URL, token, and home");
        }
        testTypedFramesAndSequenceResumption();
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
