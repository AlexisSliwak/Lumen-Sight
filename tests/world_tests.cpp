#include "lumen/adapters.hpp"
#include "lumen/editor.hpp"
#include "lumen/mobile_capture.hpp"
#include "lumen/reconstruction.hpp"
#include "lumen/world.hpp"

#include <cmath>
#include <filesystem>
#include <fstream>
#include <functional>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

namespace {

void require(bool condition, const std::string& message) {
    if (!condition) throw std::runtime_error(message);
}

void testNegativeChunkCoordinates() {
    const lumen::VoxelAddress address =
        lumen::addressFor({-0.001, -1.601, 3.2}, lumen::PrecisionLevel::Base);
    require(address.key.chunk.x == -1, "negative x should use mathematical floor division");
    require(address.localX == 31, "negative x should wrap to local voxel 31");
    require(address.key.chunk.y == -2, "negative y should cross the -1.6m boundary");
    const lumen::Aabb bounds = lumen::voxelBounds(address.key);
    require(bounds.contains({-0.001, -1.601, 3.2}),
            "addressed voxel should contain the source point");
}

void testPrecisionLevels() {
    require(std::abs(lumen::voxelSize(lumen::PrecisionLevel::Base) - 0.05) < 1e-12,
            "base precision must be 5cm");
    require(std::abs(lumen::voxelSize(lumen::PrecisionLevel::Fine) - 0.025) < 1e-12,
            "fine precision must be 2.5cm");
    require(std::abs(lumen::voxelSize(lumen::PrecisionLevel::Detail) - 0.0125) < 1e-12,
            "detail precision must be 1.25cm");
}

lumen::SurfacePrimitive thinSheet() {
    return {
        "thin-horizontal-divider",
        {
            {-3.0, 1.5, -3.0},
            {3.0, 1.5, -3.0},
            {3.0, 1.5, 3.0},
            {-3.0, 1.5, 3.0},
        },
        {0.0, 1.0, 0.0},
        lumen::Material::Solid,
        lumen::SemanticClass::Structure,
        1.0,
        lumen::Provenance::Authored,
        false,
        true,
        true,
    };
}

void testThinSurface() {
    lumen::SpatialWorld world;
    world.surfaces.emplace("thin-horizontal-divider", thinSheet());
    lumen::InMemoryWorldStore store(world);
    lumen::SpatialQuery query(store.snapshot());
    const auto hit = query.firstHit({0.0, 0.25, 0.0}, {0.0, 2.75, 0.0});
    require(hit.has_value(), "zero-thickness horizontal sheet should block a ray");
    require(hit->objectId == "thin-horizontal-divider", "sheet ID should be preserved");
    require(std::abs(hit->point.y - 1.5) < 1e-9, "sheet hit should retain exact elevation");
}

void testWorldHistory() {
    lumen::InMemoryWorldStore store;
    lumen::VoxelCell cell;
    cell.occupancy = 1.0F;
    cell.provenance = lumen::Provenance::Authored;
    const lumen::VoxelKey key = lumen::addressFor({0.0, 0.0, 0.0}).key;
    store.apply({"paint-1", "test", 0, {lumen::SetVoxelEdit{key, cell}}});
    require(store.snapshot().revision == 1, "transaction should publish revision 1");
    require(store.snapshot().world->voxels.contains(key), "voxel should be present");
    store.undo();
    require(store.snapshot().world->voxels.empty(), "undo should restore immutable snapshot");
    store.redo();
    require(store.snapshot().world->voxels.contains(key), "redo should restore edit");
}

void testProjectRoundTrip() {
    lumen::SpatialWorld world;
    world.id = "round-trip";
    world.labels["place-name"] = "Odd split studio";
    world.surfaces.emplace("sheet", thinSheet());
    world.surfaces.at("sheet").id = "sheet";
    world.entities.emplace("door", lumen::SpatialEntity{
        "door", lumen::EntityKind::HingedDoor,
        {{0.0, 0.0, 0.0}, {0.9, 2.1, 0.05}},
        {0.9, 0.0, 0.0}, {0.0, 90.0, 0.0}, 0.5,
        1.0, true, true, false,
        {}, {}, {}, "hinged door",
    });
    const lumen::EditorMesh persistedMesh = lumen::boxMesh(
        world.entities.at("door").closedBounds);
    world.entities.at("door").controlVertices = persistedMesh.vertices;
    world.entities.at("door").controlEdges = persistedMesh.edges;
    world.entities.at("door").controlFaces = persistedMesh.faces;
    lumen::InMemoryWorldStore store(world);
    const std::filesystem::path path =
        std::filesystem::temp_directory_path() / "lumen_world_round_trip.lumenworld";
    std::error_code error;
    std::filesystem::remove_all(path, error);
    lumen::WorldProjectStore::save(path, store.snapshot());
    const lumen::SpatialWorld loaded = lumen::WorldProjectStore::load(path);
    require(loaded.id == "round-trip", "world ID should round-trip");
    require(loaded.surfaces.size() == 1, "surface should round-trip");
    require(loaded.entities.size() == 1, "entity should round-trip");
    require(loaded.entities.at("door").controlVertices.size() == 8,
            "editable entity vertices should round-trip");
    require(loaded.entities.at("door").controlEdges.size() == 12,
            "editable entity edges should round-trip");
    require(loaded.entities.at("door").controlFaces.size() == 6,
            "editable entity faces should round-trip");
    require(loaded.labels.at("place-name") == "Odd split studio",
            "human label should round-trip without affecting topology");
    std::filesystem::remove_all(path, error);
}

void testProjectChecksumRejectsCorruption() {
    lumen::SpatialWorld world;
    world.id = "checksum";
    lumen::InMemoryWorldStore store(world);
    const std::filesystem::path path =
        std::filesystem::temp_directory_path() / "lumen_world_checksum.lumenworld";
    std::error_code error;
    std::filesystem::remove_all(path, error);
    lumen::WorldProjectStore::save(path, store.snapshot());
    {
        std::ofstream output(path / "entities.lve", std::ios::app);
        output << "corrupt";
    }
    bool rejected = false;
    try {
        static_cast<void>(lumen::WorldProjectStore::load(path));
    } catch (const std::runtime_error&) {
        rejected = true;
    }
    require(rejected, "loader should reject a corrupt checksummed file");
    std::filesystem::remove_all(path, error);
}

void testPatchPolicyAndUndo() {
    lumen::InMemoryWorldStore store;
    lumen::ReconstructionCoordinator coordinator(store);
    lumen::VoxelCell cell;
    cell.occupancy = 0.99F;
    lumen::WorldPatchPacket patch;
    patch.transactionId = "patch-1";
    patch.baseRevision = 0;
    patch.confidence = 0.96;
    patch.qualifiedFrames = 30;
    patch.evidenceSpanNs = 3'000'000'000LL;
    patch.distinctViewpoints = 2;
    patch.poseStable = true;
    patch.edits.emplace_back(
        lumen::SetVoxelEdit{lumen::addressFor({1.0, 1.0, 1.0}).key, cell});
    const lumen::PatchAssessment assessment = coordinator.submit(patch);
    require(assessment.decision == lumen::PatchDecision::Commit,
            "qualified multi-view patch should commit");
    require(store.snapshot().revision == 1, "automatic patch should publish a revision");
    require(coordinator.undoAutomaticPatch().has_value(), "automatic patch should be undoable");
    require(store.snapshot().revision == 0, "undo should return to the previous revision");

    patch.transactionId = "patch-low";
    patch.confidence = 0.7;
    const lumen::PatchAssessment pending = coordinator.submit(patch);
    require(pending.decision == lumen::PatchDecision::Pending,
            "low-confidence patch should remain pending");
}

void testClutterPolicy() {
    const lumen::DetectedObject pencil{
        "pencil", {{0.0, 0.0, 0.0}, {0.19, 0.008, 0.008}},
        lumen::SemanticClass::Clutter, 0.99, false, false,
    };
    require(lumen::suppressAsClutter(pencil), "pencil should be suppressed");
    lumen::DetectedObject locked = pencil;
    locked.userLocked = true;
    require(!lumen::suppressAsClutter(locked), "locked pencil should be retained");
    const lumen::DetectedObject wall{
        "wall", {{0.0, 0.0, 0.0}, {4.0, 2.4, 0.02}},
        lumen::SemanticClass::Structure, 0.95, false, false,
    };
    require(!lumen::suppressAsClutter(wall), "thin structural wall should be retained");
}

void testSyntheticRenderer() {
    lumen::SpatialWorld world;
    world.surfaces.emplace("sheet", thinSheet());
    world.surfaces.at("sheet").id = "sheet";
    lumen::InMemoryWorldStore store(world);
    lumen::SpatialQuery query(store.snapshot());
    lumen::CameraIntrinsics intrinsics;
    intrinsics.width = 640;
    intrinsics.height = 480;
    intrinsics.focalX = 520.0;
    intrinsics.focalY = 520.0;
    intrinsics.farM = 10.0;
    const lumen::SyntheticFrame frame = lumen::SyntheticRenderer::render(
        query, {{0.0, 0.5, -2.0}, {-20.0, 0.0, 0.0}}, intrinsics, 32, 18);
    require(frame.rgb.size() == 32U * 18U * 3U, "synthetic RGB dimensions should match");
    require(frame.depthM.size() == 32U * 18U, "synthetic depth dimensions should match");
}

void testEditorAndDoor() {
    lumen::InMemoryWorldStore store;
    lumen::EditorSession editor(store);
    lumen::EditorCamera camera;
    camera.position = {};
    camera.rotationEulerDegrees = {0.0, 90.0, 0.0};
    editor.setCamera(camera);
    const lumen::EditorCameraBasis basis = lumen::cameraBasis(editor.camera());
    require(std::abs(lumen::dot(basis.forward, basis.right)) < 1e-9,
            "editor camera basis should be orthogonal");
    editor.handleKey("W", 1.0);
    require(editor.camera().position.x > 2.99
                && std::abs(editor.camera().position.z) < 1e-9,
            "forward movement should follow the visible camera heading");
    const lumen::Vec3 beforeDiagonal = editor.camera().position;
    editor.moveCameraLocal({1.0, 0.0, 1.0}, 1.0);
    const lumen::Vec3 diagonalDelta = editor.camera().position - beforeDiagonal;
    require(diagonalDelta.x > 2.0 && diagonalDelta.z < -2.0,
            "simultaneous forward and right input should move diagonally");
    require(std::abs(lumen::length(diagonalDelta) - camera.moveSpeedMps) < 1e-9,
            "diagonal movement should be normalized to the configured speed");
    const double pitchBeforeDrag = editor.camera().rotationEulerDegrees.x;
    editor.rotateCameraView(0.0, 20.0);
    require(editor.camera().rotationEulerDegrees.x < pitchBeforeDrag,
            "dragging the middle mouse downward should rotate the view downward");
    lumen::EditorCamera clippingCamera;
    clippingCamera.position = {};
    clippingCamera.rotationEulerDegrees = {};
    lumen::Vec3 crossingStart{0.0, 0.0, -1.0};
    lumen::Vec3 crossingEnd{0.0, 0.0, 2.0};
    require(lumen::clipSegmentToCameraDepth(
                clippingCamera, crossingStart, crossingEnd),
            "a grid segment crossing the near plane should remain visible");
    require(std::abs(crossingStart.z - clippingCamera.nearM) < 1e-9,
            "a crossing segment should be clipped to the camera near plane");
    lumen::Vec3 hiddenStart{0.0, 0.0, -2.0};
    lumen::Vec3 hiddenEnd{0.0, 0.0, -1.0};
    require(!lumen::clipSegmentToCameraDepth(
                clippingCamera, hiddenStart, hiddenEnd),
            "a grid segment fully behind the camera should be rejected");
    lumen::Vec3 wideStart{-10.0, 0.0, 2.0};
    lumen::Vec3 wideEnd{10.0, 0.0, 2.0};
    require(lumen::clipSegmentToCameraFrustum(
                clippingCamera, 16.0 / 9.0, wideStart, wideEnd),
            "a line crossing the horizontal view should be frustum clipped");
    constexpr double radians = 3.14159265358979323846 / 180.0;
    const double horizontalLimit = wideStart.z * std::tan(
        clippingCamera.horizontalFovDegrees * radians * 0.5);
    require(std::abs(wideStart.x) <= horizontalLimit + 1e-9
                && std::abs(wideEnd.x) <= horizontalLimit + 1e-9,
            "frustum-clipped line endpoints should remain inside the viewport");
    lumen::Vec3 sideStart{-20.0, 0.0, 1.0};
    lumen::Vec3 sideEnd{-20.0, 1.0, 2.0};
    require(!lumen::clipSegmentToCameraFrustum(
                clippingCamera, 16.0 / 9.0, sideStart, sideEnd),
            "a line fully outside a side plane should be rejected");
    const std::vector<lumen::Vec3> clippedPolygon =
        lumen::clipPolygonToCameraDepth(clippingCamera, {
            {-1.0, -1.0, -1.0},
            {1.0, -1.0, -1.0},
            {1.0, 1.0, 2.0},
            {-1.0, 1.0, 2.0},
        });
    require(clippedPolygon.size() >= 3,
            "a surface crossing the camera should be clipped, not discarded");
    for (const lumen::Vec3& vertex : clippedPolygon) {
        require(vertex.z >= clippingCamera.nearM - 1e-9,
                "clipped surface vertices should remain beyond the near plane");
    }
    const std::vector<lumen::Vec3> frustumPolygon =
        lumen::clipPolygonToCameraFrustum(clippingCamera, 16.0 / 9.0, {
            {-20.0, -20.0, 2.0},
            {20.0, -20.0, 2.0},
            {20.0, 20.0, 2.0},
            {-20.0, 20.0, 2.0},
        });
    require(frustumPolygon.size() >= 3,
            "a large visible surface should be clipped to the full viewport");
    for (const lumen::Vec3& vertex : frustumPolygon) {
        const double limit = vertex.z * std::tan(
            clippingCamera.horizontalFovDegrees * radians * 0.5);
        require(std::abs(vertex.x) <= limit + 1e-9,
                "surface clipping should constrain horizontal coordinates");
        require(std::abs(vertex.y) <= limit / (16.0 / 9.0) + 1e-9,
                "surface clipping should constrain vertical coordinates");
    }
    editor.addVoxel({0.0, 0.0, 0.0});
    editor.handleKey("`");
    editor.placeComponent({
        "door", lumen::EntityKind::HingedDoor,
        {{0.0, 0.0, 0.0}, {0.9, 2.1, 0.05}},
        {1.0, 0.0, 0.0}, {0.0, 90.0, 0.0}, 0.0,
        1.0, true, true, false,
        {}, {}, {}, "hinged door",
    });
    editor.setComponentParameter("door", 1.0);
    require(editor.status().displayMode == lumen::DisplayMode::Smooth,
            "display mode key should toggle");
    require(store.snapshot().world->entities.at("door").parameter == 1.0,
            "door parameter should update transactionally");
    const lumen::Aabb openBounds =
        store.snapshot().world->entities.at("door").currentBounds();
    require((openBounds.max.z - openBounds.min.z) > 0.8,
            "hinged door should rotate its queried bounds");
    editor.handleKey("Ctrl+Z");
    require(store.snapshot().world->entities.at("door").parameter == 0.0,
            "door update should be undoable");

    lumen::SpatialEntity zone;
    zone.id = "zone";
    zone.kind = lumen::EntityKind::LightZone;
    zone.closedBounds = {{-1.0, 0.0, -1.0}, {1.0, 1.5, 1.0}};
    zone.editorType = "zone";
    const lumen::EditorMesh zoneMesh = lumen::boxMesh(zone.closedBounds);
    zone.controlVertices = zoneMesh.vertices;
    zone.controlEdges = zoneMesh.edges;
    zone.controlFaces = zoneMesh.faces;
    editor.placeComponent(zone);
    editor.setSelectionMode(lumen::EditorSelectionMode::Vertex);
    editor.setSelectedElement(7);
    lumen::EditorMesh stretched = zoneMesh;
    stretched.vertices[7].x += 1.0;
    editor.updateEntityMesh("zone", stretched);
    require(store.snapshot().world->entities.at("zone").closedBounds.max.x == 2.0,
            "vertex editing should stretch entity bounds transactionally");
    editor.setSelectionMode(lumen::EditorSelectionMode::Face);
    editor.setSelectedElement(5);
    editor.extrudeEntityFace("zone", 5, 0.5);
    require(store.snapshot().world->entities.at("zone").controlVertices.size() == 12,
            "face extrusion should add editable zone vertices");
    require(store.snapshot().world->entities.at("zone").controlFaces.size() == 10,
            "face extrusion should add side faces");
    editor.setPrimitive(lumen::EditorPrimitive::Wall);
    editor.setComponentPreset(lumen::ComponentPreset::Mirror);
    require(editor.status().primitive == lumen::EditorPrimitive::Wall,
            "add primitive palette should update editor state");
    require(editor.status().componentPreset == lumen::ComponentPreset::Mirror,
            "component palette should update editor state");
    editor.handleKey("5");
    require(editor.status().message.find("component preset")
                != std::string::npos,
            "tool selection should explain the next component action");

    const lumen::VoxelKey eraseKey =
        lumen::addressFor({3.0, 0.0, 3.0}).key;
    editor.addVoxel({3.0, 0.0, 3.0});
    require(store.snapshot().world->voxels.contains(eraseKey),
            "erase fixture voxel should exist");
    editor.eraseVoxel(eraseKey);
    require(!store.snapshot().world->voxels.contains(eraseKey),
            "ray-picked erase should remove the exact voxel key");

    const lumen::VoxelKey paintKey =
        lumen::addressFor({4.0, 0.0, 4.0}).key;
    editor.addVoxel({4.0, 0.0, 4.0});
    editor.paintVoxel(paintKey, lumen::SemanticClass::Fixture);
    require(store.snapshot().world->voxels.at(paintKey).semantic
                == lumen::SemanticClass::Fixture,
            "paint should update the exact ray-picked voxel");

    bool rejectedInvalidTopology = false;
    try {
        lumen::EditorMesh invalid = zoneMesh;
        invalid.edges.push_back({0, 99});
        editor.updateEntityMesh("zone", invalid);
    } catch (const std::invalid_argument&) {
        rejectedInvalidTopology = true;
    }
    require(rejectedInvalidTopology,
            "mesh edits with dangling topology should be rejected");

    lumen::SpatialEntity lockedEntity;
    lockedEntity.id = "locked-reference";
    lockedEntity.kind = lumen::EntityKind::Furniture;
    lockedEntity.closedBounds = {{-2.0, 0.0, -2.0}, {-1.0, 1.0, -1.0}};
    lockedEntity.locked = true;
    const lumen::EditorMesh lockedMesh =
        lumen::boxMesh(lockedEntity.closedBounds);
    lockedEntity.controlVertices = lockedMesh.vertices;
    lockedEntity.controlEdges = lockedMesh.edges;
    lockedEntity.controlFaces = lockedMesh.faces;
    editor.placeComponent(lockedEntity);
    const std::uint64_t lockedRevision = store.snapshot().revision;
    editor.deleteSelection();
    require(store.snapshot().revision == lockedRevision
                && store.snapshot().world->entities.contains("locked-reference"),
            "delete should inspect but never mutate a locked component");
    bool rejectedLockedMesh = false;
    try {
        editor.updateEntityMesh("locked-reference", lockedMesh);
    } catch (const std::invalid_argument&) {
        rejectedLockedMesh = true;
    }
    require(rejectedLockedMesh,
            "locked components should reject topology changes");

    editor.setSelection("door");
    editor.deleteSelection();
    require(!store.snapshot().world->entities.contains("door"),
            "delete selection should remove the selected component");
    editor.handleKey("Ctrl+Z");
    require(store.snapshot().world->entities.contains("door"),
            "deleting a component should be undoable");
}

void testMobileSpoolAndPreviewRecovery() {
    lumen::CaptureSpool spool;
    for (int index = 0; index < 4; ++index) {
        lumen::FramePacket frame;
        frame.captureId = "frame-" + std::to_string(index);
        spool.append(frame);
    }
    require(spool.pendingCount() == 4, "offline frames should remain pending");
    spool.acknowledge("frame-0");
    require(spool.pendingCount() == 3, "acknowledged frame should leave the spool");
    lumen::PreviewChunk revisionOne;
    revisionOne.worldRevision = 1;
    revisionOne.chunk = {0, 0, 0, lumen::PrecisionLevel::Base};
    spool.acceptPreview(revisionOne);
    lumen::PreviewChunk stale = revisionOne;
    stale.worldRevision = 0;
    spool.acceptPreview(stale);
    require(spool.previewRevision() == 1, "stale preview should be ignored");
}

void testPairingAndIdempotentOutput() {
    lumen::PairingAuthority authority("test-secret");
    const std::string token = authority.issue("phone", 1000);
    require(authority.validate(token, "phone", 999), "valid pairing token should pass");
    require(!authority.validate(token, "other", 999), "token must be device-bound");
    require(!authority.validate(token, "phone", 1001), "expired token should fail");

    lumen::MockOutputAdapter output;
    lumen::LightCommandPacket command{"one", 0, "desk", true, "visible"};
    output.failNext();
    require(!output.send(command), "injected adapter failure should be observable");
    require(output.send(command), "retry should succeed");
    require(output.send(command), "duplicate idempotency key should be accepted");
    require(output.accepted().size() == 1, "duplicate command must not be applied twice");
}

} // namespace

int main() {
    const std::vector<std::pair<std::string, std::function<void()>>> tests{
        {"negative_chunk_coordinates", testNegativeChunkCoordinates},
        {"precision_levels", testPrecisionLevels},
        {"thin_surface", testThinSurface},
        {"world_history", testWorldHistory},
        {"project_round_trip", testProjectRoundTrip},
        {"project_checksum_rejects_corruption", testProjectChecksumRejectsCorruption},
        {"patch_policy_and_undo", testPatchPolicyAndUndo},
        {"clutter_policy", testClutterPolicy},
        {"synthetic_renderer", testSyntheticRenderer},
        {"editor_and_door", testEditorAndDoor},
        {"mobile_spool_and_preview_recovery", testMobileSpoolAndPreviewRecovery},
        {"pairing_and_idempotent_output", testPairingAndIdempotentOutput},
    };

    int failures{};
    for (const auto& [name, test] : tests) {
        try {
            test();
            std::cout << "[PASS] " << name << '\n';
        } catch (const std::exception& error) {
            ++failures;
            std::cerr << "[FAIL] " << name << ": " << error.what() << '\n';
        }
    }
    std::cout << tests.size() - static_cast<std::size_t>(failures)
              << '/' << tests.size() << " tests passed\n";
    return failures == 0 ? 0 : 1;
}
