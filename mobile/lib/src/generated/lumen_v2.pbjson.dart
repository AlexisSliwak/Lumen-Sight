// This is a generated file - do not edit.
//
// Generated from lumen_v2.proto.

// @dart = 3.3

// ignore_for_file: annotate_overrides, camel_case_types, comment_references
// ignore_for_file: constant_identifier_names
// ignore_for_file: curly_braces_in_flow_control_structures
// ignore_for_file: deprecated_member_use_from_same_package, library_prefixes
// ignore_for_file: non_constant_identifier_names, prefer_relative_imports
// ignore_for_file: unused_import

import 'dart:convert' as $convert;
import 'dart:core' as $core;
import 'dart:typed_data' as $typed_data;

@$core.Deprecated('Use homeLifecycleDescriptor instead')
const HomeLifecycle$json = {
  '1': 'HomeLifecycle',
  '2': [
    {'1': 'HOME_LIFECYCLE_UNSPECIFIED', '2': 0},
    {'1': 'HOME_LIFECYCLE_DRAFT', '2': 1},
    {'1': 'HOME_LIFECYCLE_SHADOW', '2': 2},
    {'1': 'HOME_LIFECYCLE_ACTIVE', '2': 3},
    {'1': 'HOME_LIFECYCLE_DEGRADED', '2': 4},
  ],
};

/// Descriptor for `HomeLifecycle`. Decode as a `google.protobuf.EnumDescriptorProto`.
final $typed_data.Uint8List homeLifecycleDescriptor = $convert.base64Decode(
    'Cg1Ib21lTGlmZWN5Y2xlEh4KGkhPTUVfTElGRUNZQ0xFX1VOU1BFQ0lGSUVEEAASGAoUSE9NRV'
    '9MSUZFQ1lDTEVfRFJBRlQQARIZChVIT01FX0xJRkVDWUNMRV9TSEFET1cQAhIZChVIT01FX0xJ'
    'RkVDWUNMRV9BQ1RJVkUQAxIbChdIT01FX0xJRkVDWUNMRV9ERUdSQURFRBAE');

@$core.Deprecated('Use cameraConnectionStateDescriptor instead')
const CameraConnectionState$json = {
  '1': 'CameraConnectionState',
  '2': [
    {'1': 'CAMERA_CONNECTION_STATE_UNSPECIFIED', '2': 0},
    {'1': 'CAMERA_CONNECTION_STATE_DISCOVERING', '2': 1},
    {'1': 'CAMERA_CONNECTION_STATE_CONNECTING', '2': 2},
    {'1': 'CAMERA_CONNECTION_STATE_ONLINE', '2': 3},
    {'1': 'CAMERA_CONNECTION_STATE_DEGRADED', '2': 4},
    {'1': 'CAMERA_CONNECTION_STATE_OFFLINE', '2': 5},
    {'1': 'CAMERA_CONNECTION_STATE_AUTH_ERROR', '2': 6},
  ],
};

/// Descriptor for `CameraConnectionState`. Decode as a `google.protobuf.EnumDescriptorProto`.
final $typed_data.Uint8List cameraConnectionStateDescriptor = $convert.base64Decode(
    'ChVDYW1lcmFDb25uZWN0aW9uU3RhdGUSJwojQ0FNRVJBX0NPTk5FQ1RJT05fU1RBVEVfVU5TUE'
    'VDSUZJRUQQABInCiNDQU1FUkFfQ09OTkVDVElPTl9TVEFURV9ESVNDT1ZFUklORxABEiYKIkNB'
    'TUVSQV9DT05ORUNUSU9OX1NUQVRFX0NPTk5FQ1RJTkcQAhIiCh5DQU1FUkFfQ09OTkVDVElPTl'
    '9TVEFURV9PTkxJTkUQAxIkCiBDQU1FUkFfQ09OTkVDVElPTl9TVEFURV9ERUdSQURFRBAEEiMK'
    'H0NBTUVSQV9DT05ORUNUSU9OX1NUQVRFX09GRkxJTkUQBRImCiJDQU1FUkFfQ09OTkVDVElPTl'
    '9TVEFURV9BVVRIX0VSUk9SEAY=');

@$core.Deprecated('Use reportedLightStateDescriptor instead')
const ReportedLightState$json = {
  '1': 'ReportedLightState',
  '2': [
    {'1': 'REPORTED_LIGHT_STATE_UNSPECIFIED', '2': 0},
    {'1': 'REPORTED_LIGHT_STATE_OFF', '2': 1},
    {'1': 'REPORTED_LIGHT_STATE_ON', '2': 2},
    {'1': 'REPORTED_LIGHT_STATE_UNKNOWN', '2': 3},
    {'1': 'REPORTED_LIGHT_STATE_UNAVAILABLE', '2': 4},
  ],
};

/// Descriptor for `ReportedLightState`. Decode as a `google.protobuf.EnumDescriptorProto`.
final $typed_data.Uint8List reportedLightStateDescriptor = $convert.base64Decode(
    'ChJSZXBvcnRlZExpZ2h0U3RhdGUSJAogUkVQT1JURURfTElHSFRfU1RBVEVfVU5TUEVDSUZJRU'
    'QQABIcChhSRVBPUlRFRF9MSUdIVF9TVEFURV9PRkYQARIbChdSRVBPUlRFRF9MSUdIVF9TVEFU'
    'RV9PThACEiAKHFJFUE9SVEVEX0xJR0hUX1NUQVRFX1VOS05PV04QAxIkCiBSRVBPUlRFRF9MSU'
    'dIVF9TVEFURV9VTkFWQUlMQUJMRRAE');

@$core.Deprecated('Use lightOverrideModeDescriptor instead')
const LightOverrideMode$json = {
  '1': 'LightOverrideMode',
  '2': [
    {'1': 'LIGHT_OVERRIDE_MODE_UNSPECIFIED', '2': 0},
    {'1': 'LIGHT_OVERRIDE_MODE_AUTO', '2': 1},
    {'1': 'LIGHT_OVERRIDE_MODE_FORCED_ON', '2': 2},
    {'1': 'LIGHT_OVERRIDE_MODE_FORCED_OFF', '2': 3},
    {'1': 'LIGHT_OVERRIDE_MODE_EXTERNAL', '2': 4},
  ],
};

/// Descriptor for `LightOverrideMode`. Decode as a `google.protobuf.EnumDescriptorProto`.
final $typed_data.Uint8List lightOverrideModeDescriptor = $convert.base64Decode(
    'ChFMaWdodE92ZXJyaWRlTW9kZRIjCh9MSUdIVF9PVkVSUklERV9NT0RFX1VOU1BFQ0lGSUVEEA'
    'ASHAoYTElHSFRfT1ZFUlJJREVfTU9ERV9BVVRPEAESIQodTElHSFRfT1ZFUlJJREVfTU9ERV9G'
    'T1JDRURfT04QAhIiCh5MSUdIVF9PVkVSUklERV9NT0RFX0ZPUkNFRF9PRkYQAxIgChxMSUdIVF'
    '9PVkVSUklERV9NT0RFX0VYVEVSTkFMEAQ=');

@$core.Deprecated('Use zoneTransitionStateDescriptor instead')
const ZoneTransitionState$json = {
  '1': 'ZoneTransitionState',
  '2': [
    {'1': 'ZONE_TRANSITION_STATE_UNSPECIFIED', '2': 0},
    {'1': 'ZONE_TRANSITION_STATE_OFF', '2': 1},
    {'1': 'ZONE_TRANSITION_STATE_PENDING_ON', '2': 2},
    {'1': 'ZONE_TRANSITION_STATE_ON', '2': 3},
    {'1': 'ZONE_TRANSITION_STATE_PENDING_OFF', '2': 4},
  ],
};

/// Descriptor for `ZoneTransitionState`. Decode as a `google.protobuf.EnumDescriptorProto`.
final $typed_data.Uint8List zoneTransitionStateDescriptor = $convert.base64Decode(
    'ChNab25lVHJhbnNpdGlvblN0YXRlEiUKIVpPTkVfVFJBTlNJVElPTl9TVEFURV9VTlNQRUNJRk'
    'lFRBAAEh0KGVpPTkVfVFJBTlNJVElPTl9TVEFURV9PRkYQARIkCiBaT05FX1RSQU5TSVRJT05f'
    'U1RBVEVfUEVORElOR19PThACEhwKGFpPTkVfVFJBTlNJVElPTl9TVEFURV9PThADEiUKIVpPTk'
    'VfVFJBTlNJVElPTl9TVEFURV9QRU5ESU5HX09GRhAE');

@$core.Deprecated('Use sectionOccupancyConfidenceDescriptor instead')
const SectionOccupancyConfidence$json = {
  '1': 'SectionOccupancyConfidence',
  '2': [
    {'1': 'SECTION_OCCUPANCY_CONFIDENCE_UNSPECIFIED', '2': 0},
    {'1': 'SECTION_OCCUPANCY_CONFIDENCE_CONFIRMED', '2': 1},
    {'1': 'SECTION_OCCUPANCY_CONFIDENCE_UNCERTAIN', '2': 2},
  ],
};

/// Descriptor for `SectionOccupancyConfidence`. Decode as a `google.protobuf.EnumDescriptorProto`.
final $typed_data.Uint8List sectionOccupancyConfidenceDescriptor =
    $convert.base64Decode(
        'ChpTZWN0aW9uT2NjdXBhbmN5Q29uZmlkZW5jZRIsCihTRUNUSU9OX09DQ1VQQU5DWV9DT05GSU'
        'RFTkNFX1VOU1BFQ0lGSUVEEAASKgomU0VDVElPTl9PQ0NVUEFOQ1lfQ09ORklERU5DRV9DT05G'
        'SVJNRUQQARIqCiZTRUNUSU9OX09DQ1VQQU5DWV9DT05GSURFTkNFX1VOQ0VSVEFJThAC');

@$core.Deprecated('Use householdRoleDescriptor instead')
const HouseholdRole$json = {
  '1': 'HouseholdRole',
  '2': [
    {'1': 'HOUSEHOLD_ROLE_UNSPECIFIED', '2': 0},
    {'1': 'HOUSEHOLD_ROLE_OWNER', '2': 1},
    {'1': 'HOUSEHOLD_ROLE_MANAGER', '2': 2},
    {'1': 'HOUSEHOLD_ROLE_VIEWER', '2': 3},
  ],
};

/// Descriptor for `HouseholdRole`. Decode as a `google.protobuf.EnumDescriptorProto`.
final $typed_data.Uint8List householdRoleDescriptor = $convert.base64Decode(
    'Cg1Ib3VzZWhvbGRSb2xlEh4KGkhPVVNFSE9MRF9ST0xFX1VOU1BFQ0lGSUVEEAASGAoUSE9VU0'
    'VIT0xEX1JPTEVfT1dORVIQARIaChZIT1VTRUhPTERfUk9MRV9NQU5BR0VSEAISGQoVSE9VU0VI'
    'T0xEX1JPTEVfVklFV0VSEAM=');

@$core.Deprecated('Use sectionClassificationDescriptor instead')
const SectionClassification$json = {
  '1': 'SectionClassification',
  '2': [
    {'1': 'SECTION_CLASSIFICATION_UNSPECIFIED', '2': 0},
    {'1': 'SECTION_CLASSIFICATION_INDOOR', '2': 1},
    {'1': 'SECTION_CLASSIFICATION_OUTDOOR_PROPERTY', '2': 2},
  ],
};

/// Descriptor for `SectionClassification`. Decode as a `google.protobuf.EnumDescriptorProto`.
final $typed_data.Uint8List sectionClassificationDescriptor = $convert.base64Decode(
    'ChVTZWN0aW9uQ2xhc3NpZmljYXRpb24SJgoiU0VDVElPTl9DTEFTU0lGSUNBVElPTl9VTlNQRU'
    'NJRklFRBAAEiEKHVNFQ1RJT05fQ0xBU1NJRklDQVRJT05fSU5ET09SEAESKwonU0VDVElPTl9D'
    'TEFTU0lGSUNBVElPTl9PVVRET09SX1BST1BFUlRZEAI=');

@$core.Deprecated('Use captureSessionStateDescriptor instead')
const CaptureSessionState$json = {
  '1': 'CaptureSessionState',
  '2': [
    {'1': 'CAPTURE_SESSION_STATE_UNSPECIFIED', '2': 0},
    {'1': 'CAPTURE_SESSION_STATE_OPEN', '2': 1},
    {'1': 'CAPTURE_SESSION_STATE_FINISHED', '2': 2},
    {'1': 'CAPTURE_SESSION_STATE_CANCELLED', '2': 3},
  ],
};

/// Descriptor for `CaptureSessionState`. Decode as a `google.protobuf.EnumDescriptorProto`.
final $typed_data.Uint8List captureSessionStateDescriptor = $convert.base64Decode(
    'ChNDYXB0dXJlU2Vzc2lvblN0YXRlEiUKIUNBUFRVUkVfU0VTU0lPTl9TVEFURV9VTlNQRUNJRk'
    'lFRBAAEh4KGkNBUFRVUkVfU0VTU0lPTl9TVEFURV9PUEVOEAESIgoeQ0FQVFVSRV9TRVNTSU9O'
    'X1NUQVRFX0ZJTklTSEVEEAISIwofQ0FQVFVSRV9TRVNTSU9OX1NUQVRFX0NBTkNFTExFRBAD');

@$core.Deprecated('Use vec3Descriptor instead')
const Vec3$json = {
  '1': 'Vec3',
  '2': [
    {'1': 'x', '3': 1, '4': 1, '5': 1, '10': 'x'},
    {'1': 'y', '3': 2, '4': 1, '5': 1, '10': 'y'},
    {'1': 'z', '3': 3, '4': 1, '5': 1, '10': 'z'},
  ],
};

/// Descriptor for `Vec3`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List vec3Descriptor = $convert.base64Decode(
    'CgRWZWMzEgwKAXgYASABKAFSAXgSDAoBeRgCIAEoAVIBeRIMCgF6GAMgASgBUgF6');

@$core.Deprecated('Use poseDescriptor instead')
const Pose$json = {
  '1': 'Pose',
  '2': [
    {
      '1': 'position',
      '3': 1,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.Vec3',
      '10': 'position'
    },
    {
      '1': 'rotation_euler_degrees',
      '3': 2,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.Vec3',
      '10': 'rotationEulerDegrees'
    },
  ],
};

/// Descriptor for `Pose`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List poseDescriptor = $convert.base64Decode(
    'CgRQb3NlEjMKCHBvc2l0aW9uGAEgASgLMhcubHVtZW4ucHJvdG9jb2wudjIuVmVjM1IIcG9zaX'
    'Rpb24STQoWcm90YXRpb25fZXVsZXJfZGVncmVlcxgCIAEoCzIXLmx1bWVuLnByb3RvY29sLnYy'
    'LlZlYzNSFHJvdGF0aW9uRXVsZXJEZWdyZWVz');

@$core.Deprecated('Use cameraIntrinsicsDescriptor instead')
const CameraIntrinsics$json = {
  '1': 'CameraIntrinsics',
  '2': [
    {'1': 'width', '3': 1, '4': 1, '5': 13, '10': 'width'},
    {'1': 'height', '3': 2, '4': 1, '5': 13, '10': 'height'},
    {'1': 'focal_x', '3': 3, '4': 1, '5': 1, '10': 'focalX'},
    {'1': 'focal_y', '3': 4, '4': 1, '5': 1, '10': 'focalY'},
    {'1': 'principal_x', '3': 5, '4': 1, '5': 1, '10': 'principalX'},
    {'1': 'principal_y', '3': 6, '4': 1, '5': 1, '10': 'principalY'},
    {'1': 'near_m', '3': 7, '4': 1, '5': 1, '10': 'nearM'},
    {'1': 'far_m', '3': 8, '4': 1, '5': 1, '10': 'farM'},
  ],
};

/// Descriptor for `CameraIntrinsics`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List cameraIntrinsicsDescriptor = $convert.base64Decode(
    'ChBDYW1lcmFJbnRyaW5zaWNzEhQKBXdpZHRoGAEgASgNUgV3aWR0aBIWCgZoZWlnaHQYAiABKA'
    '1SBmhlaWdodBIXCgdmb2NhbF94GAMgASgBUgZmb2NhbFgSFwoHZm9jYWxfeRgEIAEoAVIGZm9j'
    'YWxZEh8KC3ByaW5jaXBhbF94GAUgASgBUgpwcmluY2lwYWxYEh8KC3ByaW5jaXBhbF95GAYgAS'
    'gBUgpwcmluY2lwYWxZEhUKBm5lYXJfbRgHIAEoAVIFbmVhck0SEwoFZmFyX20YCCABKAFSBGZh'
    'ck0=');

@$core.Deprecated('Use homeSummaryDescriptor instead')
const HomeSummary$json = {
  '1': 'HomeSummary',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'household_id', '3': 2, '4': 1, '5': 9, '10': 'householdId'},
    {'1': 'name', '3': 3, '4': 1, '5': 9, '10': 'name'},
    {
      '1': 'lifecycle',
      '3': 4,
      '4': 1,
      '5': 14,
      '6': '.lumen.protocol.v2.HomeLifecycle',
      '10': 'lifecycle'
    },
    {'1': 'world_revision', '3': 5, '4': 1, '5': 4, '10': 'worldRevision'},
    {'1': 'config_revision', '3': 6, '4': 1, '5': 4, '10': 'configRevision'},
    {'1': 'event_sequence', '3': 7, '4': 1, '5': 4, '10': 'eventSequence'},
    {
      '1': 'role',
      '3': 8,
      '4': 1,
      '5': 14,
      '6': '.lumen.protocol.v2.HouseholdRole',
      '10': 'role'
    },
  ],
};

/// Descriptor for `HomeSummary`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List homeSummaryDescriptor = $convert.base64Decode(
    'CgtIb21lU3VtbWFyeRIXCgdob21lX2lkGAEgASgJUgZob21lSWQSIQoMaG91c2Vob2xkX2lkGA'
    'IgASgJUgtob3VzZWhvbGRJZBISCgRuYW1lGAMgASgJUgRuYW1lEj4KCWxpZmVjeWNsZRgEIAEo'
    'DjIgLmx1bWVuLnByb3RvY29sLnYyLkhvbWVMaWZlY3ljbGVSCWxpZmVjeWNsZRIlCg53b3JsZF'
    '9yZXZpc2lvbhgFIAEoBFINd29ybGRSZXZpc2lvbhInCg9jb25maWdfcmV2aXNpb24YBiABKARS'
    'DmNvbmZpZ1JldmlzaW9uEiUKDmV2ZW50X3NlcXVlbmNlGAcgASgEUg1ldmVudFNlcXVlbmNlEj'
    'QKBHJvbGUYCCABKA4yIC5sdW1lbi5wcm90b2NvbC52Mi5Ib3VzZWhvbGRSb2xlUgRyb2xl');

@$core.Deprecated('Use edgeStatusDescriptor instead')
const EdgeStatus$json = {
  '1': 'EdgeStatus',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'edge_id', '3': 2, '4': 1, '5': 9, '10': 'edgeId'},
    {'1': 'connected', '3': 3, '4': 1, '5': 8, '10': 'connected'},
    {'1': 'active_lease', '3': 4, '4': 1, '5': 8, '10': 'activeLease'},
    {'1': 'version', '3': 5, '4': 1, '5': 9, '10': 'version'},
    {
      '1': 'observed_at_unix_ms',
      '3': 6,
      '4': 1,
      '5': 18,
      '10': 'observedAtUnixMs'
    },
    {'1': 'diagnostic', '3': 7, '4': 1, '5': 9, '10': 'diagnostic'},
  ],
};

/// Descriptor for `EdgeStatus`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List edgeStatusDescriptor = $convert.base64Decode(
    'CgpFZGdlU3RhdHVzEhcKB2hvbWVfaWQYASABKAlSBmhvbWVJZBIXCgdlZGdlX2lkGAIgASgJUg'
    'ZlZGdlSWQSHAoJY29ubmVjdGVkGAMgASgIUgljb25uZWN0ZWQSIQoMYWN0aXZlX2xlYXNlGAQg'
    'ASgIUgthY3RpdmVMZWFzZRIYCgd2ZXJzaW9uGAUgASgJUgd2ZXJzaW9uEi0KE29ic2VydmVkX2'
    'F0X3VuaXhfbXMYBiABKBJSEG9ic2VydmVkQXRVbml4TXMSHgoKZGlhZ25vc3RpYxgHIAEoCVIK'
    'ZGlhZ25vc3RpYw==');

@$core.Deprecated('Use cameraStatusDescriptor instead')
const CameraStatus$json = {
  '1': 'CameraStatus',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'camera_id', '3': 2, '4': 1, '5': 9, '10': 'cameraId'},
    {'1': 'name', '3': 3, '4': 1, '5': 9, '10': 'name'},
    {
      '1': 'connection',
      '3': 4,
      '4': 1,
      '5': 14,
      '6': '.lumen.protocol.v2.CameraConnectionState',
      '10': 'connection'
    },
    {'1': 'calibrated', '3': 5, '4': 1, '5': 8, '10': 'calibrated'},
    {
      '1': 'cloud_inference_enabled',
      '3': 6,
      '4': 1,
      '5': 8,
      '10': 'cloudInferenceEnabled'
    },
    {
      '1': 'cloud_inference_active',
      '3': 7,
      '4': 1,
      '5': 8,
      '10': 'cloudInferenceActive'
    },
    {
      '1': 'observed_at_unix_ms',
      '3': 8,
      '4': 1,
      '5': 18,
      '10': 'observedAtUnixMs'
    },
    {'1': 'diagnostic', '3': 9, '4': 1, '5': 9, '10': 'diagnostic'},
  ],
};

/// Descriptor for `CameraStatus`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List cameraStatusDescriptor = $convert.base64Decode(
    'CgxDYW1lcmFTdGF0dXMSFwoHaG9tZV9pZBgBIAEoCVIGaG9tZUlkEhsKCWNhbWVyYV9pZBgCIA'
    'EoCVIIY2FtZXJhSWQSEgoEbmFtZRgDIAEoCVIEbmFtZRJICgpjb25uZWN0aW9uGAQgASgOMigu'
    'bHVtZW4ucHJvdG9jb2wudjIuQ2FtZXJhQ29ubmVjdGlvblN0YXRlUgpjb25uZWN0aW9uEh4KCm'
    'NhbGlicmF0ZWQYBSABKAhSCmNhbGlicmF0ZWQSNgoXY2xvdWRfaW5mZXJlbmNlX2VuYWJsZWQY'
    'BiABKAhSFWNsb3VkSW5mZXJlbmNlRW5hYmxlZBI0ChZjbG91ZF9pbmZlcmVuY2VfYWN0aXZlGA'
    'cgASgIUhRjbG91ZEluZmVyZW5jZUFjdGl2ZRItChNvYnNlcnZlZF9hdF91bml4X21zGAggASgS'
    'UhBvYnNlcnZlZEF0VW5peE1zEh4KCmRpYWdub3N0aWMYCSABKAlSCmRpYWdub3N0aWM=');

@$core.Deprecated('Use sectionOccupancyDescriptor instead')
const SectionOccupancy$json = {
  '1': 'SectionOccupancy',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'section_id', '3': 2, '4': 1, '5': 9, '10': 'sectionId'},
    {'1': 'name', '3': 3, '4': 1, '5': 9, '10': 'name'},
    {'1': 'count', '3': 4, '4': 1, '5': 13, '10': 'count'},
    {
      '1': 'confidence',
      '3': 5,
      '4': 1,
      '5': 14,
      '6': '.lumen.protocol.v2.SectionOccupancyConfidence',
      '10': 'confidence'
    },
    {
      '1': 'last_evidence_monotonic_ms',
      '3': 6,
      '4': 1,
      '5': 18,
      '10': 'lastEvidenceMonotonicMs'
    },
    {
      '1': 'outdoor_expiry_monotonic_ms',
      '3': 7,
      '4': 1,
      '5': 18,
      '10': 'outdoorExpiryMonotonicMs'
    },
    {
      '1': 'classification',
      '3': 8,
      '4': 1,
      '5': 14,
      '6': '.lumen.protocol.v2.SectionClassification',
      '10': 'classification'
    },
    {
      '1': 'inferred_occupancy_enabled',
      '3': 9,
      '4': 1,
      '5': 8,
      '10': 'inferredOccupancyEnabled'
    },
  ],
};

/// Descriptor for `SectionOccupancy`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List sectionOccupancyDescriptor = $convert.base64Decode(
    'ChBTZWN0aW9uT2NjdXBhbmN5EhcKB2hvbWVfaWQYASABKAlSBmhvbWVJZBIdCgpzZWN0aW9uX2'
    'lkGAIgASgJUglzZWN0aW9uSWQSEgoEbmFtZRgDIAEoCVIEbmFtZRIUCgVjb3VudBgEIAEoDVIF'
    'Y291bnQSTQoKY29uZmlkZW5jZRgFIAEoDjItLmx1bWVuLnByb3RvY29sLnYyLlNlY3Rpb25PY2'
    'N1cGFuY3lDb25maWRlbmNlUgpjb25maWRlbmNlEjsKGmxhc3RfZXZpZGVuY2VfbW9ub3Rvbmlj'
    'X21zGAYgASgSUhdsYXN0RXZpZGVuY2VNb25vdG9uaWNNcxI9ChtvdXRkb29yX2V4cGlyeV9tb2'
    '5vdG9uaWNfbXMYByABKBJSGG91dGRvb3JFeHBpcnlNb25vdG9uaWNNcxJQCg5jbGFzc2lmaWNh'
    'dGlvbhgIIAEoDjIoLmx1bWVuLnByb3RvY29sLnYyLlNlY3Rpb25DbGFzc2lmaWNhdGlvblIOY2'
    'xhc3NpZmljYXRpb24SPAoaaW5mZXJyZWRfb2NjdXBhbmN5X2VuYWJsZWQYCSABKAhSGGluZmVy'
    'cmVkT2NjdXBhbmN5RW5hYmxlZA==');

@$core.Deprecated('Use zoneRuntimeStateDescriptor instead')
const ZoneRuntimeState$json = {
  '1': 'ZoneRuntimeState',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'zone_id', '3': 2, '4': 1, '5': 9, '10': 'zoneId'},
    {
      '1': 'transition',
      '3': 3,
      '4': 1,
      '5': 14,
      '6': '.lumen.protocol.v2.ZoneTransitionState',
      '10': 'transition'
    },
    {
      '1': 'activation_reasons',
      '3': 4,
      '4': 3,
      '5': 9,
      '10': 'activationReasons'
    },
  ],
};

/// Descriptor for `ZoneRuntimeState`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List zoneRuntimeStateDescriptor = $convert.base64Decode(
    'ChBab25lUnVudGltZVN0YXRlEhcKB2hvbWVfaWQYASABKAlSBmhvbWVJZBIXCgd6b25lX2lkGA'
    'IgASgJUgZ6b25lSWQSRgoKdHJhbnNpdGlvbhgDIAEoDjImLmx1bWVuLnByb3RvY29sLnYyLlpv'
    'bmVUcmFuc2l0aW9uU3RhdGVSCnRyYW5zaXRpb24SLQoSYWN0aXZhdGlvbl9yZWFzb25zGAQgAy'
    'gJUhFhY3RpdmF0aW9uUmVhc29ucw==');

@$core.Deprecated('Use lightRuntimeStateDescriptor instead')
const LightRuntimeState$json = {
  '1': 'LightRuntimeState',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'light_id', '3': 2, '4': 1, '5': 9, '10': 'lightId'},
    {'1': 'name', '3': 3, '4': 1, '5': 9, '10': 'name'},
    {'1': 'desired_on', '3': 4, '4': 1, '5': 8, '10': 'desiredOn'},
    {
      '1': 'reported',
      '3': 5,
      '4': 1,
      '5': 14,
      '6': '.lumen.protocol.v2.ReportedLightState',
      '10': 'reported'
    },
    {
      '1': 'override_mode',
      '3': 6,
      '4': 1,
      '5': 14,
      '6': '.lumen.protocol.v2.LightOverrideMode',
      '10': 'overrideMode'
    },
    {'1': 'connected', '3': 7, '4': 1, '5': 8, '10': 'connected'},
    {'1': 'last_reason', '3': 8, '4': 1, '5': 9, '10': 'lastReason'},
    {
      '1': 'observed_at_unix_ms',
      '3': 9,
      '4': 1,
      '5': 18,
      '10': 'observedAtUnixMs'
    },
    {'1': 'zone_ids', '3': 10, '4': 3, '5': 9, '10': 'zoneIds'},
    {'1': 'outside', '3': 11, '4': 1, '5': 8, '10': 'outside'},
    {
      '1': 'inferred_occupancy_eligible',
      '3': 12,
      '4': 1,
      '5': 8,
      '10': 'inferredOccupancyEligible'
    },
  ],
};

/// Descriptor for `LightRuntimeState`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List lightRuntimeStateDescriptor = $convert.base64Decode(
    'ChFMaWdodFJ1bnRpbWVTdGF0ZRIXCgdob21lX2lkGAEgASgJUgZob21lSWQSGQoIbGlnaHRfaW'
    'QYAiABKAlSB2xpZ2h0SWQSEgoEbmFtZRgDIAEoCVIEbmFtZRIdCgpkZXNpcmVkX29uGAQgASgI'
    'UglkZXNpcmVkT24SQQoIcmVwb3J0ZWQYBSABKA4yJS5sdW1lbi5wcm90b2NvbC52Mi5SZXBvcn'
    'RlZExpZ2h0U3RhdGVSCHJlcG9ydGVkEkkKDW92ZXJyaWRlX21vZGUYBiABKA4yJC5sdW1lbi5w'
    'cm90b2NvbC52Mi5MaWdodE92ZXJyaWRlTW9kZVIMb3ZlcnJpZGVNb2RlEhwKCWNvbm5lY3RlZB'
    'gHIAEoCFIJY29ubmVjdGVkEh8KC2xhc3RfcmVhc29uGAggASgJUgpsYXN0UmVhc29uEi0KE29i'
    'c2VydmVkX2F0X3VuaXhfbXMYCSABKBJSEG9ic2VydmVkQXRVbml4TXMSGQoIem9uZV9pZHMYCi'
    'ADKAlSB3pvbmVJZHMSGAoHb3V0c2lkZRgLIAEoCFIHb3V0c2lkZRI+ChtpbmZlcnJlZF9vY2N1'
    'cGFuY3lfZWxpZ2libGUYDCABKAhSGWluZmVycmVkT2NjdXBhbmN5RWxpZ2libGU=');

@$core.Deprecated('Use runtimeSnapshotDescriptor instead')
const RuntimeSnapshot$json = {
  '1': 'RuntimeSnapshot',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'world_revision', '3': 2, '4': 1, '5': 4, '10': 'worldRevision'},
    {'1': 'config_revision', '3': 3, '4': 1, '5': 4, '10': 'configRevision'},
    {'1': 'event_sequence', '3': 4, '4': 1, '5': 4, '10': 'eventSequence'},
    {
      '1': 'lifecycle',
      '3': 5,
      '4': 1,
      '5': 14,
      '6': '.lumen.protocol.v2.HomeLifecycle',
      '10': 'lifecycle'
    },
    {
      '1': 'edge',
      '3': 6,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.EdgeStatus',
      '10': 'edge'
    },
    {
      '1': 'cameras',
      '3': 7,
      '4': 3,
      '5': 11,
      '6': '.lumen.protocol.v2.CameraStatus',
      '10': 'cameras'
    },
    {
      '1': 'occupancy',
      '3': 8,
      '4': 3,
      '5': 11,
      '6': '.lumen.protocol.v2.SectionOccupancy',
      '10': 'occupancy'
    },
    {
      '1': 'zones',
      '3': 9,
      '4': 3,
      '5': 11,
      '6': '.lumen.protocol.v2.ZoneRuntimeState',
      '10': 'zones'
    },
    {
      '1': 'lights',
      '3': 10,
      '4': 3,
      '5': 11,
      '6': '.lumen.protocol.v2.LightRuntimeState',
      '10': 'lights'
    },
  ],
};

/// Descriptor for `RuntimeSnapshot`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List runtimeSnapshotDescriptor = $convert.base64Decode(
    'Cg9SdW50aW1lU25hcHNob3QSFwoHaG9tZV9pZBgBIAEoCVIGaG9tZUlkEiUKDndvcmxkX3Jldm'
    'lzaW9uGAIgASgEUg13b3JsZFJldmlzaW9uEicKD2NvbmZpZ19yZXZpc2lvbhgDIAEoBFIOY29u'
    'ZmlnUmV2aXNpb24SJQoOZXZlbnRfc2VxdWVuY2UYBCABKARSDWV2ZW50U2VxdWVuY2USPgoJbG'
    'lmZWN5Y2xlGAUgASgOMiAubHVtZW4ucHJvdG9jb2wudjIuSG9tZUxpZmVjeWNsZVIJbGlmZWN5'
    'Y2xlEjEKBGVkZ2UYBiABKAsyHS5sdW1lbi5wcm90b2NvbC52Mi5FZGdlU3RhdHVzUgRlZGdlEj'
    'kKB2NhbWVyYXMYByADKAsyHy5sdW1lbi5wcm90b2NvbC52Mi5DYW1lcmFTdGF0dXNSB2NhbWVy'
    'YXMSQQoJb2NjdXBhbmN5GAggAygLMiMubHVtZW4ucHJvdG9jb2wudjIuU2VjdGlvbk9jY3VwYW'
    '5jeVIJb2NjdXBhbmN5EjkKBXpvbmVzGAkgAygLMiMubHVtZW4ucHJvdG9jb2wudjIuWm9uZVJ1'
    'bnRpbWVTdGF0ZVIFem9uZXMSPAoGbGlnaHRzGAogAygLMiQubHVtZW4ucHJvdG9jb2wudjIuTG'
    'lnaHRSdW50aW1lU3RhdGVSBmxpZ2h0cw==');

@$core.Deprecated('Use runtimeEventDescriptor instead')
const RuntimeEvent$json = {
  '1': 'RuntimeEvent',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'sequence', '3': 2, '4': 1, '5': 4, '10': 'sequence'},
    {'1': 'world_revision', '3': 3, '4': 1, '5': 4, '10': 'worldRevision'},
    {'1': 'config_revision', '3': 4, '4': 1, '5': 4, '10': 'configRevision'},
    {
      '1': 'emitted_at_unix_ms',
      '3': 5,
      '4': 1,
      '5': 18,
      '10': 'emittedAtUnixMs'
    },
    {'1': 'kind', '3': 6, '4': 1, '5': 9, '10': 'kind'},
    {
      '1': 'edge',
      '3': 10,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.EdgeStatus',
      '9': 0,
      '10': 'edge'
    },
    {
      '1': 'camera',
      '3': 11,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.CameraStatus',
      '9': 0,
      '10': 'camera'
    },
    {
      '1': 'occupancy',
      '3': 12,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.SectionOccupancy',
      '9': 0,
      '10': 'occupancy'
    },
    {
      '1': 'zone',
      '3': 13,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.ZoneRuntimeState',
      '9': 0,
      '10': 'zone'
    },
    {
      '1': 'light',
      '3': 14,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.LightRuntimeState',
      '9': 0,
      '10': 'light'
    },
    {
      '1': 'world',
      '3': 15,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.WorldSnapshotAvailable',
      '9': 0,
      '10': 'world'
    },
    {
      '1': 'preview',
      '3': 16,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.PreviewBatch',
      '9': 0,
      '10': 'preview'
    },
    {
      '1': 'snapshot',
      '3': 17,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.RuntimeSnapshot',
      '9': 0,
      '10': 'snapshot'
    },
    {
      '1': 'adapter_payload_json',
      '3': 18,
      '4': 1,
      '5': 12,
      '9': 0,
      '10': 'adapterPayloadJson'
    },
  ],
  '8': [
    {'1': 'payload'},
  ],
};

/// Descriptor for `RuntimeEvent`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List runtimeEventDescriptor = $convert.base64Decode(
    'CgxSdW50aW1lRXZlbnQSFwoHaG9tZV9pZBgBIAEoCVIGaG9tZUlkEhoKCHNlcXVlbmNlGAIgAS'
    'gEUghzZXF1ZW5jZRIlCg53b3JsZF9yZXZpc2lvbhgDIAEoBFINd29ybGRSZXZpc2lvbhInCg9j'
    'b25maWdfcmV2aXNpb24YBCABKARSDmNvbmZpZ1JldmlzaW9uEisKEmVtaXR0ZWRfYXRfdW5peF'
    '9tcxgFIAEoElIPZW1pdHRlZEF0VW5peE1zEhIKBGtpbmQYBiABKAlSBGtpbmQSMwoEZWRnZRgK'
    'IAEoCzIdLmx1bWVuLnByb3RvY29sLnYyLkVkZ2VTdGF0dXNIAFIEZWRnZRI5CgZjYW1lcmEYCy'
    'ABKAsyHy5sdW1lbi5wcm90b2NvbC52Mi5DYW1lcmFTdGF0dXNIAFIGY2FtZXJhEkMKCW9jY3Vw'
    'YW5jeRgMIAEoCzIjLmx1bWVuLnByb3RvY29sLnYyLlNlY3Rpb25PY2N1cGFuY3lIAFIJb2NjdX'
    'BhbmN5EjkKBHpvbmUYDSABKAsyIy5sdW1lbi5wcm90b2NvbC52Mi5ab25lUnVudGltZVN0YXRl'
    'SABSBHpvbmUSPAoFbGlnaHQYDiABKAsyJC5sdW1lbi5wcm90b2NvbC52Mi5MaWdodFJ1bnRpbW'
    'VTdGF0ZUgAUgVsaWdodBJBCgV3b3JsZBgPIAEoCzIpLmx1bWVuLnByb3RvY29sLnYyLldvcmxk'
    'U25hcHNob3RBdmFpbGFibGVIAFIFd29ybGQSOwoHcHJldmlldxgQIAEoCzIfLmx1bWVuLnByb3'
    'RvY29sLnYyLlByZXZpZXdCYXRjaEgAUgdwcmV2aWV3EkAKCHNuYXBzaG90GBEgASgLMiIubHVt'
    'ZW4ucHJvdG9jb2wudjIuUnVudGltZVNuYXBzaG90SABSCHNuYXBzaG90EjIKFGFkYXB0ZXJfcG'
    'F5bG9hZF9qc29uGBIgASgMSABSEmFkYXB0ZXJQYXlsb2FkSnNvbkIJCgdwYXlsb2Fk');

@$core.Deprecated('Use streamReadyDescriptor instead')
const StreamReady$json = {
  '1': 'StreamReady',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'latest_sequence', '3': 2, '4': 1, '5': 4, '10': 'latestSequence'},
    {
      '1': 'reconnect_after_seconds',
      '3': 3,
      '4': 1,
      '5': 13,
      '10': 'reconnectAfterSeconds'
    },
  ],
};

/// Descriptor for `StreamReady`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List streamReadyDescriptor = $convert.base64Decode(
    'CgtTdHJlYW1SZWFkeRIXCgdob21lX2lkGAEgASgJUgZob21lSWQSJwoPbGF0ZXN0X3NlcXVlbm'
    'NlGAIgASgEUg5sYXRlc3RTZXF1ZW5jZRI2ChdyZWNvbm5lY3RfYWZ0ZXJfc2Vjb25kcxgDIAEo'
    'DVIVcmVjb25uZWN0QWZ0ZXJTZWNvbmRz');

@$core.Deprecated('Use resyncRequiredDescriptor instead')
const ResyncRequired$json = {
  '1': 'ResyncRequired',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {
      '1': 'expected_sequence',
      '3': 2,
      '4': 1,
      '5': 4,
      '10': 'expectedSequence'
    },
    {'1': 'latest_sequence', '3': 3, '4': 1, '5': 4, '10': 'latestSequence'},
    {'1': 'reason', '3': 4, '4': 1, '5': 9, '10': 'reason'},
  ],
};

/// Descriptor for `ResyncRequired`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List resyncRequiredDescriptor = $convert.base64Decode(
    'Cg5SZXN5bmNSZXF1aXJlZBIXCgdob21lX2lkGAEgASgJUgZob21lSWQSKwoRZXhwZWN0ZWRfc2'
    'VxdWVuY2UYAiABKARSEGV4cGVjdGVkU2VxdWVuY2USJwoPbGF0ZXN0X3NlcXVlbmNlGAMgASgE'
    'Ug5sYXRlc3RTZXF1ZW5jZRIWCgZyZWFzb24YBCABKAlSBnJlYXNvbg==');

@$core.Deprecated('Use liveEnvelopeDescriptor instead')
const LiveEnvelope$json = {
  '1': 'LiveEnvelope',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'sequence', '3': 2, '4': 1, '5': 4, '10': 'sequence'},
    {
      '1': 'runtime_snapshot',
      '3': 10,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.RuntimeSnapshot',
      '9': 0,
      '10': 'runtimeSnapshot'
    },
    {
      '1': 'runtime_event',
      '3': 11,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.RuntimeEvent',
      '9': 0,
      '10': 'runtimeEvent'
    },
    {
      '1': 'ready',
      '3': 12,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.StreamReady',
      '9': 0,
      '10': 'ready'
    },
    {
      '1': 'resync_required',
      '3': 13,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.ResyncRequired',
      '9': 0,
      '10': 'resyncRequired'
    },
  ],
  '8': [
    {'1': 'payload'},
  ],
};

/// Descriptor for `LiveEnvelope`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List liveEnvelopeDescriptor = $convert.base64Decode(
    'CgxMaXZlRW52ZWxvcGUSFwoHaG9tZV9pZBgBIAEoCVIGaG9tZUlkEhoKCHNlcXVlbmNlGAIgAS'
    'gEUghzZXF1ZW5jZRJPChBydW50aW1lX3NuYXBzaG90GAogASgLMiIubHVtZW4ucHJvdG9jb2wu'
    'djIuUnVudGltZVNuYXBzaG90SABSD3J1bnRpbWVTbmFwc2hvdBJGCg1ydW50aW1lX2V2ZW50GA'
    'sgASgLMh8ubHVtZW4ucHJvdG9jb2wudjIuUnVudGltZUV2ZW50SABSDHJ1bnRpbWVFdmVudBI2'
    'CgVyZWFkeRgMIAEoCzIeLmx1bWVuLnByb3RvY29sLnYyLlN0cmVhbVJlYWR5SABSBXJlYWR5Ek'
    'wKD3Jlc3luY19yZXF1aXJlZBgNIAEoCzIhLmx1bWVuLnByb3RvY29sLnYyLlJlc3luY1JlcXVp'
    'cmVkSABSDnJlc3luY1JlcXVpcmVkQgkKB3BheWxvYWQ=');

@$core.Deprecated('Use worldSnapshotAvailableDescriptor instead')
const WorldSnapshotAvailable$json = {
  '1': 'WorldSnapshotAvailable',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'world_revision', '3': 2, '4': 1, '5': 4, '10': 'worldRevision'},
    {'1': 'content_sha256', '3': 3, '4': 1, '5': 9, '10': 'contentSha256'},
    {'1': 'download_url', '3': 4, '4': 1, '5': 9, '10': 'downloadUrl'},
  ],
};

/// Descriptor for `WorldSnapshotAvailable`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List worldSnapshotAvailableDescriptor = $convert.base64Decode(
    'ChZXb3JsZFNuYXBzaG90QXZhaWxhYmxlEhcKB2hvbWVfaWQYASABKAlSBmhvbWVJZBIlCg53b3'
    'JsZF9yZXZpc2lvbhgCIAEoBFINd29ybGRSZXZpc2lvbhIlCg5jb250ZW50X3NoYTI1NhgDIAEo'
    'CVINY29udGVudFNoYTI1NhIhCgxkb3dubG9hZF91cmwYBCABKAlSC2Rvd25sb2FkVXJs');

@$core.Deprecated('Use previewVertexDescriptor instead')
const PreviewVertex$json = {
  '1': 'PreviewVertex',
  '2': [
    {'1': 'x', '3': 1, '4': 1, '5': 2, '10': 'x'},
    {'1': 'y', '3': 2, '4': 1, '5': 2, '10': 'y'},
    {'1': 'z', '3': 3, '4': 1, '5': 2, '10': 'z'},
    {'1': 'rgba', '3': 4, '4': 1, '5': 7, '10': 'rgba'},
  ],
};

/// Descriptor for `PreviewVertex`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List previewVertexDescriptor = $convert.base64Decode(
    'Cg1QcmV2aWV3VmVydGV4EgwKAXgYASABKAJSAXgSDAoBeRgCIAEoAlIBeRIMCgF6GAMgASgCUg'
    'F6EhIKBHJnYmEYBCABKAdSBHJnYmE=');

@$core.Deprecated('Use chunkKeyDescriptor instead')
const ChunkKey$json = {
  '1': 'ChunkKey',
  '2': [
    {'1': 'x', '3': 1, '4': 1, '5': 18, '10': 'x'},
    {'1': 'y', '3': 2, '4': 1, '5': 18, '10': 'y'},
    {'1': 'z', '3': 3, '4': 1, '5': 18, '10': 'z'},
    {'1': 'precision', '3': 4, '4': 1, '5': 13, '10': 'precision'},
  ],
};

/// Descriptor for `ChunkKey`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List chunkKeyDescriptor = $convert.base64Decode(
    'CghDaHVua0tleRIMCgF4GAEgASgSUgF4EgwKAXkYAiABKBJSAXkSDAoBehgDIAEoElIBehIcCg'
    'lwcmVjaXNpb24YBCABKA1SCXByZWNpc2lvbg==');

@$core.Deprecated('Use previewChunkDescriptor instead')
const PreviewChunk$json = {
  '1': 'PreviewChunk',
  '2': [
    {'1': 'world_revision', '3': 1, '4': 1, '5': 4, '10': 'worldRevision'},
    {
      '1': 'chunk',
      '3': 2,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.ChunkKey',
      '10': 'chunk'
    },
    {'1': 'lod', '3': 3, '4': 1, '5': 13, '10': 'lod'},
    {
      '1': 'vertices',
      '3': 4,
      '4': 3,
      '5': 11,
      '6': '.lumen.protocol.v2.PreviewVertex',
      '10': 'vertices'
    },
    {'1': 'indices', '3': 5, '4': 3, '5': 13, '10': 'indices'},
  ],
};

/// Descriptor for `PreviewChunk`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List previewChunkDescriptor = $convert.base64Decode(
    'CgxQcmV2aWV3Q2h1bmsSJQoOd29ybGRfcmV2aXNpb24YASABKARSDXdvcmxkUmV2aXNpb24SMQ'
    'oFY2h1bmsYAiABKAsyGy5sdW1lbi5wcm90b2NvbC52Mi5DaHVua0tleVIFY2h1bmsSEAoDbG9k'
    'GAMgASgNUgNsb2QSPAoIdmVydGljZXMYBCADKAsyIC5sdW1lbi5wcm90b2NvbC52Mi5QcmV2aW'
    'V3VmVydGV4Ugh2ZXJ0aWNlcxIYCgdpbmRpY2VzGAUgAygNUgdpbmRpY2Vz');

@$core.Deprecated('Use previewBatchDescriptor instead')
const PreviewBatch$json = {
  '1': 'PreviewBatch',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'world_revision', '3': 2, '4': 1, '5': 4, '10': 'worldRevision'},
    {'1': 'batch_id', '3': 3, '4': 1, '5': 9, '10': 'batchId'},
    {'1': 'begin', '3': 4, '4': 1, '5': 8, '10': 'begin'},
    {
      '1': 'chunks',
      '3': 5,
      '4': 3,
      '5': 11,
      '6': '.lumen.protocol.v2.PreviewChunk',
      '10': 'chunks'
    },
    {'1': 'complete', '3': 6, '4': 1, '5': 8, '10': 'complete'},
  ],
};

/// Descriptor for `PreviewBatch`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List previewBatchDescriptor = $convert.base64Decode(
    'CgxQcmV2aWV3QmF0Y2gSFwoHaG9tZV9pZBgBIAEoCVIGaG9tZUlkEiUKDndvcmxkX3JldmlzaW'
    '9uGAIgASgEUg13b3JsZFJldmlzaW9uEhkKCGJhdGNoX2lkGAMgASgJUgdiYXRjaElkEhQKBWJl'
    'Z2luGAQgASgIUgViZWdpbhI3CgZjaHVua3MYBSADKAsyHy5sdW1lbi5wcm90b2NvbC52Mi5Qcm'
    'V2aWV3Q2h1bmtSBmNodW5rcxIaCghjb21wbGV0ZRgGIAEoCFIIY29tcGxldGU=');

@$core.Deprecated('Use openCaptureRequestDescriptor instead')
const OpenCaptureRequest$json = {
  '1': 'OpenCaptureRequest',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'capture_id', '3': 2, '4': 1, '5': 9, '10': 'captureId'},
    {'1': 'device_id', '3': 3, '4': 1, '5': 9, '10': 'deviceId'},
    {
      '1': 'expected_world_revision',
      '3': 4,
      '4': 1,
      '5': 4,
      '10': 'expectedWorldRevision'
    },
  ],
};

/// Descriptor for `OpenCaptureRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List openCaptureRequestDescriptor = $convert.base64Decode(
    'ChJPcGVuQ2FwdHVyZVJlcXVlc3QSFwoHaG9tZV9pZBgBIAEoCVIGaG9tZUlkEh0KCmNhcHR1cm'
    'VfaWQYAiABKAlSCWNhcHR1cmVJZBIbCglkZXZpY2VfaWQYAyABKAlSCGRldmljZUlkEjYKF2V4'
    'cGVjdGVkX3dvcmxkX3JldmlzaW9uGAQgASgEUhVleHBlY3RlZFdvcmxkUmV2aXNpb24=');

@$core.Deprecated('Use captureSessionDescriptor instead')
const CaptureSession$json = {
  '1': 'CaptureSession',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'capture_id', '3': 2, '4': 1, '5': 9, '10': 'captureId'},
    {
      '1': 'state',
      '3': 3,
      '4': 1,
      '5': 14,
      '6': '.lumen.protocol.v2.CaptureSessionState',
      '10': 'state'
    },
    {'1': 'next_sequence', '3': 4, '4': 1, '5': 4, '10': 'nextSequence'},
    {
      '1': 'maximum_pending_frames',
      '3': 5,
      '4': 1,
      '5': 13,
      '10': 'maximumPendingFrames'
    },
    {
      '1': 'maximum_chunk_bytes',
      '3': 6,
      '4': 1,
      '5': 13,
      '10': 'maximumChunkBytes'
    },
  ],
};

/// Descriptor for `CaptureSession`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List captureSessionDescriptor = $convert.base64Decode(
    'Cg5DYXB0dXJlU2Vzc2lvbhIXCgdob21lX2lkGAEgASgJUgZob21lSWQSHQoKY2FwdHVyZV9pZB'
    'gCIAEoCVIJY2FwdHVyZUlkEjwKBXN0YXRlGAMgASgOMiYubHVtZW4ucHJvdG9jb2wudjIuQ2Fw'
    'dHVyZVNlc3Npb25TdGF0ZVIFc3RhdGUSIwoNbmV4dF9zZXF1ZW5jZRgEIAEoBFIMbmV4dFNlcX'
    'VlbmNlEjQKFm1heGltdW1fcGVuZGluZ19mcmFtZXMYBSABKA1SFG1heGltdW1QZW5kaW5nRnJh'
    'bWVzEi4KE21heGltdW1fY2h1bmtfYnl0ZXMYBiABKA1SEW1heGltdW1DaHVua0J5dGVz');

@$core.Deprecated('Use captureFrameMetadataDescriptor instead')
const CaptureFrameMetadata$json = {
  '1': 'CaptureFrameMetadata',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'capture_id', '3': 2, '4': 1, '5': 9, '10': 'captureId'},
    {'1': 'frame_id', '3': 3, '4': 1, '5': 9, '10': 'frameId'},
    {'1': 'sequence', '3': 4, '4': 1, '5': 4, '10': 'sequence'},
    {
      '1': 'monotonic_timestamp_ns',
      '3': 5,
      '4': 1,
      '5': 18,
      '10': 'monotonicTimestampNs'
    },
    {
      '1': 'intrinsics',
      '3': 6,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.CameraIntrinsics',
      '10': 'intrinsics'
    },
    {
      '1': 'world_pose',
      '3': 7,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.Pose',
      '9': 0,
      '10': 'worldPose',
      '17': true
    },
    {'1': 'metric_depth', '3': 8, '4': 1, '5': 8, '10': 'metricDepth'},
    {'1': 'rgb_bytes', '3': 9, '4': 1, '5': 4, '10': 'rgbBytes'},
    {'1': 'depth_bytes', '3': 10, '4': 1, '5': 4, '10': 'depthBytes'},
    {'1': 'rgb_sha256', '3': 11, '4': 1, '5': 9, '10': 'rgbSha256'},
    {'1': 'depth_sha256', '3': 12, '4': 1, '5': 9, '10': 'depthSha256'},
  ],
  '8': [
    {'1': '_world_pose'},
  ],
};

/// Descriptor for `CaptureFrameMetadata`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List captureFrameMetadataDescriptor = $convert.base64Decode(
    'ChRDYXB0dXJlRnJhbWVNZXRhZGF0YRIXCgdob21lX2lkGAEgASgJUgZob21lSWQSHQoKY2FwdH'
    'VyZV9pZBgCIAEoCVIJY2FwdHVyZUlkEhkKCGZyYW1lX2lkGAMgASgJUgdmcmFtZUlkEhoKCHNl'
    'cXVlbmNlGAQgASgEUghzZXF1ZW5jZRI0ChZtb25vdG9uaWNfdGltZXN0YW1wX25zGAUgASgSUh'
    'Rtb25vdG9uaWNUaW1lc3RhbXBOcxJDCgppbnRyaW5zaWNzGAYgASgLMiMubHVtZW4ucHJvdG9j'
    'b2wudjIuQ2FtZXJhSW50cmluc2ljc1IKaW50cmluc2ljcxI7Cgp3b3JsZF9wb3NlGAcgASgLMh'
    'cubHVtZW4ucHJvdG9jb2wudjIuUG9zZUgAUgl3b3JsZFBvc2WIAQESIQoMbWV0cmljX2RlcHRo'
    'GAggASgIUgttZXRyaWNEZXB0aBIbCglyZ2JfYnl0ZXMYCSABKARSCHJnYkJ5dGVzEh8KC2RlcH'
    'RoX2J5dGVzGAogASgEUgpkZXB0aEJ5dGVzEh0KCnJnYl9zaGEyNTYYCyABKAlSCXJnYlNoYTI1'
    'NhIhCgxkZXB0aF9zaGEyNTYYDCABKAlSC2RlcHRoU2hhMjU2Qg0KC193b3JsZF9wb3Nl');

@$core.Deprecated('Use captureFrameChunkDescriptor instead')
const CaptureFrameChunk$json = {
  '1': 'CaptureFrameChunk',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'capture_id', '3': 2, '4': 1, '5': 9, '10': 'captureId'},
    {'1': 'frame_id', '3': 3, '4': 1, '5': 9, '10': 'frameId'},
    {'1': 'frame_sequence', '3': 4, '4': 1, '5': 4, '10': 'frameSequence'},
    {'1': 'chunk_index', '3': 5, '4': 1, '5': 13, '10': 'chunkIndex'},
    {'1': 'payload', '3': 6, '4': 1, '5': 12, '10': 'payload'},
    {'1': 'sha256', '3': 7, '4': 1, '5': 9, '10': 'sha256'},
    {'1': 'final_chunk', '3': 8, '4': 1, '5': 8, '10': 'finalChunk'},
  ],
};

/// Descriptor for `CaptureFrameChunk`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List captureFrameChunkDescriptor = $convert.base64Decode(
    'ChFDYXB0dXJlRnJhbWVDaHVuaxIXCgdob21lX2lkGAEgASgJUgZob21lSWQSHQoKY2FwdHVyZV'
    '9pZBgCIAEoCVIJY2FwdHVyZUlkEhkKCGZyYW1lX2lkGAMgASgJUgdmcmFtZUlkEiUKDmZyYW1l'
    'X3NlcXVlbmNlGAQgASgEUg1mcmFtZVNlcXVlbmNlEh8KC2NodW5rX2luZGV4GAUgASgNUgpjaH'
    'Vua0luZGV4EhgKB3BheWxvYWQYBiABKAxSB3BheWxvYWQSFgoGc2hhMjU2GAcgASgJUgZzaGEy'
    'NTYSHwoLZmluYWxfY2h1bmsYCCABKAhSCmZpbmFsQ2h1bms=');

@$core.Deprecated('Use captureFrameAckDescriptor instead')
const CaptureFrameAck$json = {
  '1': 'CaptureFrameAck',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'capture_id', '3': 2, '4': 1, '5': 9, '10': 'captureId'},
    {'1': 'frame_id', '3': 3, '4': 1, '5': 9, '10': 'frameId'},
    {'1': 'frame_sequence', '3': 4, '4': 1, '5': 4, '10': 'frameSequence'},
    {'1': 'accepted', '3': 5, '4': 1, '5': 8, '10': 'accepted'},
    {'1': 'diagnostic', '3': 6, '4': 1, '5': 9, '10': 'diagnostic'},
    {'1': 'chunk_sha256', '3': 7, '4': 3, '5': 9, '10': 'chunkSha256'},
  ],
};

/// Descriptor for `CaptureFrameAck`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List captureFrameAckDescriptor = $convert.base64Decode(
    'Cg9DYXB0dXJlRnJhbWVBY2sSFwoHaG9tZV9pZBgBIAEoCVIGaG9tZUlkEh0KCmNhcHR1cmVfaW'
    'QYAiABKAlSCWNhcHR1cmVJZBIZCghmcmFtZV9pZBgDIAEoCVIHZnJhbWVJZBIlCg5mcmFtZV9z'
    'ZXF1ZW5jZRgEIAEoBFINZnJhbWVTZXF1ZW5jZRIaCghhY2NlcHRlZBgFIAEoCFIIYWNjZXB0ZW'
    'QSHgoKZGlhZ25vc3RpYxgGIAEoCVIKZGlhZ25vc3RpYxIhCgxjaHVua19zaGEyNTYYByADKAlS'
    'C2NodW5rU2hhMjU2');

@$core.Deprecated('Use finishCaptureRequestDescriptor instead')
const FinishCaptureRequest$json = {
  '1': 'FinishCaptureRequest',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'capture_id', '3': 2, '4': 1, '5': 9, '10': 'captureId'},
    {'1': 'final_sequence', '3': 3, '4': 1, '5': 4, '10': 'finalSequence'},
    {'1': 'cancel', '3': 4, '4': 1, '5': 8, '10': 'cancel'},
  ],
};

/// Descriptor for `FinishCaptureRequest`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List finishCaptureRequestDescriptor = $convert.base64Decode(
    'ChRGaW5pc2hDYXB0dXJlUmVxdWVzdBIXCgdob21lX2lkGAEgASgJUgZob21lSWQSHQoKY2FwdH'
    'VyZV9pZBgCIAEoCVIJY2FwdHVyZUlkEiUKDmZpbmFsX3NlcXVlbmNlGAMgASgEUg1maW5hbFNl'
    'cXVlbmNlEhYKBmNhbmNlbBgEIAEoCFIGY2FuY2Vs');

@$core.Deprecated('Use edgeHelloDescriptor instead')
const EdgeHello$json = {
  '1': 'EdgeHello',
  '2': [
    {'1': 'edge_id', '3': 1, '4': 1, '5': 9, '10': 'edgeId'},
    {'1': 'version', '3': 2, '4': 1, '5': 9, '10': 'version'},
    {
      '1': 'challenge_signature',
      '3': 3,
      '4': 1,
      '5': 12,
      '10': 'challengeSignature'
    },
    {'1': 'cached_home_ids', '3': 4, '4': 3, '5': 9, '10': 'cachedHomeIds'},
    {
      '1': 'resume_after_sequence',
      '3': 5,
      '4': 1,
      '5': 4,
      '10': 'resumeAfterSequence'
    },
    {
      '1': 'homes',
      '3': 6,
      '4': 3,
      '5': 11,
      '6': '.lumen.protocol.v2.EdgeHomeResume',
      '10': 'homes'
    },
    {'1': 'protocol_version', '3': 7, '4': 1, '5': 13, '10': 'protocolVersion'},
  ],
};

/// Descriptor for `EdgeHello`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List edgeHelloDescriptor = $convert.base64Decode(
    'CglFZGdlSGVsbG8SFwoHZWRnZV9pZBgBIAEoCVIGZWRnZUlkEhgKB3ZlcnNpb24YAiABKAlSB3'
    'ZlcnNpb24SLwoTY2hhbGxlbmdlX3NpZ25hdHVyZRgDIAEoDFISY2hhbGxlbmdlU2lnbmF0dXJl'
    'EiYKD2NhY2hlZF9ob21lX2lkcxgEIAMoCVINY2FjaGVkSG9tZUlkcxIyChVyZXN1bWVfYWZ0ZX'
    'Jfc2VxdWVuY2UYBSABKARSE3Jlc3VtZUFmdGVyU2VxdWVuY2USNwoFaG9tZXMYBiADKAsyIS5s'
    'dW1lbi5wcm90b2NvbC52Mi5FZGdlSG9tZVJlc3VtZVIFaG9tZXMSKQoQcHJvdG9jb2xfdmVyc2'
    'lvbhgHIAEoDVIPcHJvdG9jb2xWZXJzaW9u');

@$core.Deprecated('Use edgeHomeResumeDescriptor instead')
const EdgeHomeResume$json = {
  '1': 'EdgeHomeResume',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'event_sequence', '3': 2, '4': 1, '5': 4, '10': 'eventSequence'},
    {'1': 'world_revision', '3': 3, '4': 1, '5': 4, '10': 'worldRevision'},
    {'1': 'config_revision', '3': 4, '4': 1, '5': 4, '10': 'configRevision'},
  ],
};

/// Descriptor for `EdgeHomeResume`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List edgeHomeResumeDescriptor = $convert.base64Decode(
    'Cg5FZGdlSG9tZVJlc3VtZRIXCgdob21lX2lkGAEgASgJUgZob21lSWQSJQoOZXZlbnRfc2VxdW'
    'VuY2UYAiABKARSDWV2ZW50U2VxdWVuY2USJQoOd29ybGRfcmV2aXNpb24YAyABKARSDXdvcmxk'
    'UmV2aXNpb24SJwoPY29uZmlnX3JldmlzaW9uGAQgASgEUg5jb25maWdSZXZpc2lvbg==');

@$core.Deprecated('Use edgeHomeExpectationDescriptor instead')
const EdgeHomeExpectation$json = {
  '1': 'EdgeHomeExpectation',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {
      '1': 'expected_sequence',
      '3': 2,
      '4': 1,
      '5': 4,
      '10': 'expectedSequence'
    },
    {'1': 'world_revision', '3': 3, '4': 1, '5': 4, '10': 'worldRevision'},
    {'1': 'config_revision', '3': 4, '4': 1, '5': 4, '10': 'configRevision'},
  ],
};

/// Descriptor for `EdgeHomeExpectation`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List edgeHomeExpectationDescriptor = $convert.base64Decode(
    'ChNFZGdlSG9tZUV4cGVjdGF0aW9uEhcKB2hvbWVfaWQYASABKAlSBmhvbWVJZBIrChFleHBlY3'
    'RlZF9zZXF1ZW5jZRgCIAEoBFIQZXhwZWN0ZWRTZXF1ZW5jZRIlCg53b3JsZF9yZXZpc2lvbhgD'
    'IAEoBFINd29ybGRSZXZpc2lvbhInCg9jb25maWdfcmV2aXNpb24YBCABKARSDmNvbmZpZ1Jldm'
    'lzaW9u');

@$core.Deprecated('Use edgeReadyDescriptor instead')
const EdgeReady$json = {
  '1': 'EdgeReady',
  '2': [
    {'1': 'edge_id', '3': 1, '4': 1, '5': 9, '10': 'edgeId'},
    {'1': 'lease_seconds', '3': 2, '4': 1, '5': 13, '10': 'leaseSeconds'},
    {
      '1': 'homes',
      '3': 3,
      '4': 3,
      '5': 11,
      '6': '.lumen.protocol.v2.EdgeHomeExpectation',
      '10': 'homes'
    },
  ],
};

/// Descriptor for `EdgeReady`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List edgeReadyDescriptor = $convert.base64Decode(
    'CglFZGdlUmVhZHkSFwoHZWRnZV9pZBgBIAEoCVIGZWRnZUlkEiMKDWxlYXNlX3NlY29uZHMYAi'
    'ABKA1SDGxlYXNlU2Vjb25kcxI8CgVob21lcxgDIAMoCzImLmx1bWVuLnByb3RvY29sLnYyLkVk'
    'Z2VIb21lRXhwZWN0YXRpb25SBWhvbWVz');

@$core.Deprecated('Use edgeCommandDescriptor instead')
const EdgeCommand$json = {
  '1': 'EdgeCommand',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'idempotency_key', '3': 2, '4': 1, '5': 9, '10': 'idempotencyKey'},
    {
      '1': 'expected_config_revision',
      '3': 3,
      '4': 1,
      '5': 4,
      '10': 'expectedConfigRevision'
    },
    {'1': 'action', '3': 4, '4': 1, '5': 9, '10': 'action'},
    {'1': 'payload_json', '3': 5, '4': 1, '5': 12, '10': 'payloadJson'},
  ],
};

/// Descriptor for `EdgeCommand`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List edgeCommandDescriptor = $convert.base64Decode(
    'CgtFZGdlQ29tbWFuZBIXCgdob21lX2lkGAEgASgJUgZob21lSWQSJwoPaWRlbXBvdGVuY3lfa2'
    'V5GAIgASgJUg5pZGVtcG90ZW5jeUtleRI4ChhleHBlY3RlZF9jb25maWdfcmV2aXNpb24YAyAB'
    'KARSFmV4cGVjdGVkQ29uZmlnUmV2aXNpb24SFgoGYWN0aW9uGAQgASgJUgZhY3Rpb24SIQoMcG'
    'F5bG9hZF9qc29uGAUgASgMUgtwYXlsb2FkSnNvbg==');

@$core.Deprecated('Use edgeCommandResultDescriptor instead')
const EdgeCommandResult$json = {
  '1': 'EdgeCommandResult',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'idempotency_key', '3': 2, '4': 1, '5': 9, '10': 'idempotencyKey'},
    {'1': 'ok', '3': 3, '4': 1, '5': 8, '10': 'ok'},
    {'1': 'result_json', '3': 4, '4': 1, '5': 12, '10': 'resultJson'},
    {'1': 'error_code', '3': 5, '4': 1, '5': 9, '10': 'errorCode'},
    {'1': 'error_message', '3': 6, '4': 1, '5': 9, '10': 'errorMessage'},
    {'1': 'config_revision', '3': 7, '4': 1, '5': 4, '10': 'configRevision'},
    {'1': 'event_sequence', '3': 8, '4': 1, '5': 4, '10': 'eventSequence'},
  ],
};

/// Descriptor for `EdgeCommandResult`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List edgeCommandResultDescriptor = $convert.base64Decode(
    'ChFFZGdlQ29tbWFuZFJlc3VsdBIXCgdob21lX2lkGAEgASgJUgZob21lSWQSJwoPaWRlbXBvdG'
    'VuY3lfa2V5GAIgASgJUg5pZGVtcG90ZW5jeUtleRIOCgJvaxgDIAEoCFICb2sSHwoLcmVzdWx0'
    'X2pzb24YBCABKAxSCnJlc3VsdEpzb24SHQoKZXJyb3JfY29kZRgFIAEoCVIJZXJyb3JDb2RlEi'
    'MKDWVycm9yX21lc3NhZ2UYBiABKAlSDGVycm9yTWVzc2FnZRInCg9jb25maWdfcmV2aXNpb24Y'
    'ByABKARSDmNvbmZpZ1JldmlzaW9uEiUKDmV2ZW50X3NlcXVlbmNlGAggASgEUg1ldmVudFNlcX'
    'VlbmNl');

@$core.Deprecated('Use edgeOutboxAckDescriptor instead')
const EdgeOutboxAck$json = {
  '1': 'EdgeOutboxAck',
  '2': [
    {'1': 'outbox_ids', '3': 1, '4': 3, '5': 4, '10': 'outboxIds'},
  ],
};

/// Descriptor for `EdgeOutboxAck`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List edgeOutboxAckDescriptor = $convert.base64Decode(
    'Cg1FZGdlT3V0Ym94QWNrEh0KCm91dGJveF9pZHMYASADKARSCW91dGJveElkcw==');

@$core.Deprecated('Use edgeResyncRequiredDescriptor instead')
const EdgeResyncRequired$json = {
  '1': 'EdgeResyncRequired',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {
      '1': 'expected_sequence',
      '3': 2,
      '4': 1,
      '5': 4,
      '10': 'expectedSequence'
    },
    {'1': 'world_revision', '3': 3, '4': 1, '5': 4, '10': 'worldRevision'},
    {'1': 'config_revision', '3': 4, '4': 1, '5': 4, '10': 'configRevision'},
    {'1': 'reason', '3': 5, '4': 1, '5': 9, '10': 'reason'},
  ],
};

/// Descriptor for `EdgeResyncRequired`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List edgeResyncRequiredDescriptor = $convert.base64Decode(
    'ChJFZGdlUmVzeW5jUmVxdWlyZWQSFwoHaG9tZV9pZBgBIAEoCVIGaG9tZUlkEisKEWV4cGVjdG'
    'VkX3NlcXVlbmNlGAIgASgEUhBleHBlY3RlZFNlcXVlbmNlEiUKDndvcmxkX3JldmlzaW9uGAMg'
    'ASgEUg13b3JsZFJldmlzaW9uEicKD2NvbmZpZ19yZXZpc2lvbhgEIAEoBFIOY29uZmlnUmV2aX'
    'Npb24SFgoGcmVhc29uGAUgASgJUgZyZWFzb24=');

@$core.Deprecated('Use edgeLeaseRevokedDescriptor instead')
const EdgeLeaseRevoked$json = {
  '1': 'EdgeLeaseRevoked',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'reason', '3': 2, '4': 1, '5': 9, '10': 'reason'},
  ],
};

/// Descriptor for `EdgeLeaseRevoked`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List edgeLeaseRevokedDescriptor = $convert.base64Decode(
    'ChBFZGdlTGVhc2VSZXZva2VkEhcKB2hvbWVfaWQYASABKAlSBmhvbWVJZBIWCgZyZWFzb24YAi'
    'ABKAlSBnJlYXNvbg==');

@$core.Deprecated('Use edgeErrorDescriptor instead')
const EdgeError$json = {
  '1': 'EdgeError',
  '2': [
    {'1': 'code', '3': 1, '4': 1, '5': 9, '10': 'code'},
    {'1': 'message', '3': 2, '4': 1, '5': 9, '10': 'message'},
    {'1': 'retryable', '3': 3, '4': 1, '5': 8, '10': 'retryable'},
    {'1': 'home_id', '3': 4, '4': 1, '5': 9, '10': 'homeId'},
    {
      '1': 'expected_sequence',
      '3': 5,
      '4': 1,
      '5': 4,
      '10': 'expectedSequence'
    },
  ],
};

/// Descriptor for `EdgeError`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List edgeErrorDescriptor = $convert.base64Decode(
    'CglFZGdlRXJyb3ISEgoEY29kZRgBIAEoCVIEY29kZRIYCgdtZXNzYWdlGAIgASgJUgdtZXNzYW'
    'dlEhwKCXJldHJ5YWJsZRgDIAEoCFIJcmV0cnlhYmxlEhcKB2hvbWVfaWQYBCABKAlSBmhvbWVJ'
    'ZBIrChFleHBlY3RlZF9zZXF1ZW5jZRgFIAEoBFIQZXhwZWN0ZWRTZXF1ZW5jZQ==');

@$core.Deprecated('Use runtimeSnapshotAckDescriptor instead')
const RuntimeSnapshotAck$json = {
  '1': 'RuntimeSnapshotAck',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'event_sequence', '3': 2, '4': 1, '5': 4, '10': 'eventSequence'},
  ],
};

/// Descriptor for `RuntimeSnapshotAck`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List runtimeSnapshotAckDescriptor = $convert.base64Decode(
    'ChJSdW50aW1lU25hcHNob3RBY2sSFwoHaG9tZV9pZBgBIAEoCVIGaG9tZUlkEiUKDmV2ZW50X3'
    'NlcXVlbmNlGAIgASgEUg1ldmVudFNlcXVlbmNl');

@$core.Deprecated('Use edgeEnvelopeDescriptor instead')
const EdgeEnvelope$json = {
  '1': 'EdgeEnvelope',
  '2': [
    {'1': 'home_id', '3': 1, '4': 1, '5': 9, '10': 'homeId'},
    {'1': 'edge_id', '3': 2, '4': 1, '5': 9, '10': 'edgeId'},
    {'1': 'sequence', '3': 3, '4': 1, '5': 4, '10': 'sequence'},
    {'1': 'idempotency_key', '3': 4, '4': 1, '5': 9, '10': 'idempotencyKey'},
    {'1': 'outbox_id', '3': 5, '4': 1, '5': 4, '10': 'outboxId'},
    {
      '1': 'hello',
      '3': 10,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.EdgeHello',
      '9': 0,
      '10': 'hello'
    },
    {
      '1': 'runtime_snapshot',
      '3': 11,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.RuntimeSnapshot',
      '9': 0,
      '10': 'runtimeSnapshot'
    },
    {
      '1': 'runtime_event',
      '3': 12,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.RuntimeEvent',
      '9': 0,
      '10': 'runtimeEvent'
    },
    {
      '1': 'frame_ack',
      '3': 13,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.CaptureFrameAck',
      '9': 0,
      '10': 'frameAck'
    },
    {
      '1': 'world_snapshot',
      '3': 14,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.WorldSnapshotAvailable',
      '9': 0,
      '10': 'worldSnapshot'
    },
    {
      '1': 'ready',
      '3': 15,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.EdgeReady',
      '9': 0,
      '10': 'ready'
    },
    {
      '1': 'command',
      '3': 16,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.EdgeCommand',
      '9': 0,
      '10': 'command'
    },
    {
      '1': 'command_result',
      '3': 17,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.EdgeCommandResult',
      '9': 0,
      '10': 'commandResult'
    },
    {
      '1': 'outbox_ack',
      '3': 18,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.EdgeOutboxAck',
      '9': 0,
      '10': 'outboxAck'
    },
    {
      '1': 'resync_required',
      '3': 19,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.EdgeResyncRequired',
      '9': 0,
      '10': 'resyncRequired'
    },
    {
      '1': 'lease_revoked',
      '3': 20,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.EdgeLeaseRevoked',
      '9': 0,
      '10': 'leaseRevoked'
    },
    {
      '1': 'error',
      '3': 21,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.EdgeError',
      '9': 0,
      '10': 'error'
    },
    {
      '1': 'runtime_snapshot_ack',
      '3': 22,
      '4': 1,
      '5': 11,
      '6': '.lumen.protocol.v2.RuntimeSnapshotAck',
      '9': 0,
      '10': 'runtimeSnapshotAck'
    },
  ],
  '8': [
    {'1': 'payload'},
  ],
};

/// Descriptor for `EdgeEnvelope`. Decode as a `google.protobuf.DescriptorProto`.
final $typed_data.Uint8List edgeEnvelopeDescriptor = $convert.base64Decode(
    'CgxFZGdlRW52ZWxvcGUSFwoHaG9tZV9pZBgBIAEoCVIGaG9tZUlkEhcKB2VkZ2VfaWQYAiABKA'
    'lSBmVkZ2VJZBIaCghzZXF1ZW5jZRgDIAEoBFIIc2VxdWVuY2USJwoPaWRlbXBvdGVuY3lfa2V5'
    'GAQgASgJUg5pZGVtcG90ZW5jeUtleRIbCglvdXRib3hfaWQYBSABKARSCG91dGJveElkEjQKBW'
    'hlbGxvGAogASgLMhwubHVtZW4ucHJvdG9jb2wudjIuRWRnZUhlbGxvSABSBWhlbGxvEk8KEHJ1'
    'bnRpbWVfc25hcHNob3QYCyABKAsyIi5sdW1lbi5wcm90b2NvbC52Mi5SdW50aW1lU25hcHNob3'
    'RIAFIPcnVudGltZVNuYXBzaG90EkYKDXJ1bnRpbWVfZXZlbnQYDCABKAsyHy5sdW1lbi5wcm90'
    'b2NvbC52Mi5SdW50aW1lRXZlbnRIAFIMcnVudGltZUV2ZW50EkEKCWZyYW1lX2FjaxgNIAEoCz'
    'IiLmx1bWVuLnByb3RvY29sLnYyLkNhcHR1cmVGcmFtZUFja0gAUghmcmFtZUFjaxJSCg53b3Js'
    'ZF9zbmFwc2hvdBgOIAEoCzIpLmx1bWVuLnByb3RvY29sLnYyLldvcmxkU25hcHNob3RBdmFpbG'
    'FibGVIAFINd29ybGRTbmFwc2hvdBI0CgVyZWFkeRgPIAEoCzIcLmx1bWVuLnByb3RvY29sLnYy'
    'LkVkZ2VSZWFkeUgAUgVyZWFkeRI6Cgdjb21tYW5kGBAgASgLMh4ubHVtZW4ucHJvdG9jb2wudj'
    'IuRWRnZUNvbW1hbmRIAFIHY29tbWFuZBJNCg5jb21tYW5kX3Jlc3VsdBgRIAEoCzIkLmx1bWVu'
    'LnByb3RvY29sLnYyLkVkZ2VDb21tYW5kUmVzdWx0SABSDWNvbW1hbmRSZXN1bHQSQQoKb3V0Ym'
    '94X2FjaxgSIAEoCzIgLmx1bWVuLnByb3RvY29sLnYyLkVkZ2VPdXRib3hBY2tIAFIJb3V0Ym94'
    'QWNrElAKD3Jlc3luY19yZXF1aXJlZBgTIAEoCzIlLmx1bWVuLnByb3RvY29sLnYyLkVkZ2VSZX'
    'N5bmNSZXF1aXJlZEgAUg5yZXN5bmNSZXF1aXJlZBJKCg1sZWFzZV9yZXZva2VkGBQgASgLMiMu'
    'bHVtZW4ucHJvdG9jb2wudjIuRWRnZUxlYXNlUmV2b2tlZEgAUgxsZWFzZVJldm9rZWQSNAoFZX'
    'Jyb3IYFSABKAsyHC5sdW1lbi5wcm90b2NvbC52Mi5FZGdlRXJyb3JIAFIFZXJyb3ISWQoUcnVu'
    'dGltZV9zbmFwc2hvdF9hY2sYFiABKAsyJS5sdW1lbi5wcm90b2NvbC52Mi5SdW50aW1lU25hcH'
    'Nob3RBY2tIAFIScnVudGltZVNuYXBzaG90QWNrQgkKB3BheWxvYWQ=');
