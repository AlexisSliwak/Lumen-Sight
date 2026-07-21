// This is a generated file - do not edit.
//
// Generated from lumen_v2.proto.

// @dart = 3.3

// ignore_for_file: annotate_overrides, camel_case_types, comment_references
// ignore_for_file: constant_identifier_names
// ignore_for_file: curly_braces_in_flow_control_structures
// ignore_for_file: deprecated_member_use_from_same_package, library_prefixes
// ignore_for_file: non_constant_identifier_names, prefer_relative_imports

import 'dart:core' as $core;

import 'package:protobuf/protobuf.dart' as $pb;

class HomeLifecycle extends $pb.ProtobufEnum {
  static const HomeLifecycle HOME_LIFECYCLE_UNSPECIFIED =
      HomeLifecycle._(0, _omitEnumNames ? '' : 'HOME_LIFECYCLE_UNSPECIFIED');
  static const HomeLifecycle HOME_LIFECYCLE_DRAFT =
      HomeLifecycle._(1, _omitEnumNames ? '' : 'HOME_LIFECYCLE_DRAFT');
  static const HomeLifecycle HOME_LIFECYCLE_SHADOW =
      HomeLifecycle._(2, _omitEnumNames ? '' : 'HOME_LIFECYCLE_SHADOW');
  static const HomeLifecycle HOME_LIFECYCLE_ACTIVE =
      HomeLifecycle._(3, _omitEnumNames ? '' : 'HOME_LIFECYCLE_ACTIVE');
  static const HomeLifecycle HOME_LIFECYCLE_DEGRADED =
      HomeLifecycle._(4, _omitEnumNames ? '' : 'HOME_LIFECYCLE_DEGRADED');

  static const $core.List<HomeLifecycle> values = <HomeLifecycle>[
    HOME_LIFECYCLE_UNSPECIFIED,
    HOME_LIFECYCLE_DRAFT,
    HOME_LIFECYCLE_SHADOW,
    HOME_LIFECYCLE_ACTIVE,
    HOME_LIFECYCLE_DEGRADED,
  ];

  static final $core.List<HomeLifecycle?> _byValue =
      $pb.ProtobufEnum.$_initByValueList(values, 4);
  static HomeLifecycle? valueOf($core.int value) =>
      value < 0 || value >= _byValue.length ? null : _byValue[value];

  const HomeLifecycle._(super.value, super.name);
}

class CameraConnectionState extends $pb.ProtobufEnum {
  static const CameraConnectionState CAMERA_CONNECTION_STATE_UNSPECIFIED =
      CameraConnectionState._(
          0, _omitEnumNames ? '' : 'CAMERA_CONNECTION_STATE_UNSPECIFIED');
  static const CameraConnectionState CAMERA_CONNECTION_STATE_DISCOVERING =
      CameraConnectionState._(
          1, _omitEnumNames ? '' : 'CAMERA_CONNECTION_STATE_DISCOVERING');
  static const CameraConnectionState CAMERA_CONNECTION_STATE_CONNECTING =
      CameraConnectionState._(
          2, _omitEnumNames ? '' : 'CAMERA_CONNECTION_STATE_CONNECTING');
  static const CameraConnectionState CAMERA_CONNECTION_STATE_ONLINE =
      CameraConnectionState._(
          3, _omitEnumNames ? '' : 'CAMERA_CONNECTION_STATE_ONLINE');
  static const CameraConnectionState CAMERA_CONNECTION_STATE_DEGRADED =
      CameraConnectionState._(
          4, _omitEnumNames ? '' : 'CAMERA_CONNECTION_STATE_DEGRADED');
  static const CameraConnectionState CAMERA_CONNECTION_STATE_OFFLINE =
      CameraConnectionState._(
          5, _omitEnumNames ? '' : 'CAMERA_CONNECTION_STATE_OFFLINE');
  static const CameraConnectionState CAMERA_CONNECTION_STATE_AUTH_ERROR =
      CameraConnectionState._(
          6, _omitEnumNames ? '' : 'CAMERA_CONNECTION_STATE_AUTH_ERROR');

  static const $core.List<CameraConnectionState> values =
      <CameraConnectionState>[
    CAMERA_CONNECTION_STATE_UNSPECIFIED,
    CAMERA_CONNECTION_STATE_DISCOVERING,
    CAMERA_CONNECTION_STATE_CONNECTING,
    CAMERA_CONNECTION_STATE_ONLINE,
    CAMERA_CONNECTION_STATE_DEGRADED,
    CAMERA_CONNECTION_STATE_OFFLINE,
    CAMERA_CONNECTION_STATE_AUTH_ERROR,
  ];

  static final $core.List<CameraConnectionState?> _byValue =
      $pb.ProtobufEnum.$_initByValueList(values, 6);
  static CameraConnectionState? valueOf($core.int value) =>
      value < 0 || value >= _byValue.length ? null : _byValue[value];

  const CameraConnectionState._(super.value, super.name);
}

class ReportedLightState extends $pb.ProtobufEnum {
  static const ReportedLightState REPORTED_LIGHT_STATE_UNSPECIFIED =
      ReportedLightState._(
          0, _omitEnumNames ? '' : 'REPORTED_LIGHT_STATE_UNSPECIFIED');
  static const ReportedLightState REPORTED_LIGHT_STATE_OFF =
      ReportedLightState._(1, _omitEnumNames ? '' : 'REPORTED_LIGHT_STATE_OFF');
  static const ReportedLightState REPORTED_LIGHT_STATE_ON =
      ReportedLightState._(2, _omitEnumNames ? '' : 'REPORTED_LIGHT_STATE_ON');
  static const ReportedLightState REPORTED_LIGHT_STATE_UNKNOWN =
      ReportedLightState._(
          3, _omitEnumNames ? '' : 'REPORTED_LIGHT_STATE_UNKNOWN');
  static const ReportedLightState REPORTED_LIGHT_STATE_UNAVAILABLE =
      ReportedLightState._(
          4, _omitEnumNames ? '' : 'REPORTED_LIGHT_STATE_UNAVAILABLE');

  static const $core.List<ReportedLightState> values = <ReportedLightState>[
    REPORTED_LIGHT_STATE_UNSPECIFIED,
    REPORTED_LIGHT_STATE_OFF,
    REPORTED_LIGHT_STATE_ON,
    REPORTED_LIGHT_STATE_UNKNOWN,
    REPORTED_LIGHT_STATE_UNAVAILABLE,
  ];

  static final $core.List<ReportedLightState?> _byValue =
      $pb.ProtobufEnum.$_initByValueList(values, 4);
  static ReportedLightState? valueOf($core.int value) =>
      value < 0 || value >= _byValue.length ? null : _byValue[value];

  const ReportedLightState._(super.value, super.name);
}

class LightOverrideMode extends $pb.ProtobufEnum {
  static const LightOverrideMode LIGHT_OVERRIDE_MODE_UNSPECIFIED =
      LightOverrideMode._(
          0, _omitEnumNames ? '' : 'LIGHT_OVERRIDE_MODE_UNSPECIFIED');
  static const LightOverrideMode LIGHT_OVERRIDE_MODE_AUTO =
      LightOverrideMode._(1, _omitEnumNames ? '' : 'LIGHT_OVERRIDE_MODE_AUTO');
  static const LightOverrideMode LIGHT_OVERRIDE_MODE_FORCED_ON =
      LightOverrideMode._(
          2, _omitEnumNames ? '' : 'LIGHT_OVERRIDE_MODE_FORCED_ON');
  static const LightOverrideMode LIGHT_OVERRIDE_MODE_FORCED_OFF =
      LightOverrideMode._(
          3, _omitEnumNames ? '' : 'LIGHT_OVERRIDE_MODE_FORCED_OFF');
  static const LightOverrideMode LIGHT_OVERRIDE_MODE_EXTERNAL =
      LightOverrideMode._(
          4, _omitEnumNames ? '' : 'LIGHT_OVERRIDE_MODE_EXTERNAL');

  static const $core.List<LightOverrideMode> values = <LightOverrideMode>[
    LIGHT_OVERRIDE_MODE_UNSPECIFIED,
    LIGHT_OVERRIDE_MODE_AUTO,
    LIGHT_OVERRIDE_MODE_FORCED_ON,
    LIGHT_OVERRIDE_MODE_FORCED_OFF,
    LIGHT_OVERRIDE_MODE_EXTERNAL,
  ];

  static final $core.List<LightOverrideMode?> _byValue =
      $pb.ProtobufEnum.$_initByValueList(values, 4);
  static LightOverrideMode? valueOf($core.int value) =>
      value < 0 || value >= _byValue.length ? null : _byValue[value];

  const LightOverrideMode._(super.value, super.name);
}

class ZoneTransitionState extends $pb.ProtobufEnum {
  static const ZoneTransitionState ZONE_TRANSITION_STATE_UNSPECIFIED =
      ZoneTransitionState._(
          0, _omitEnumNames ? '' : 'ZONE_TRANSITION_STATE_UNSPECIFIED');
  static const ZoneTransitionState ZONE_TRANSITION_STATE_OFF =
      ZoneTransitionState._(
          1, _omitEnumNames ? '' : 'ZONE_TRANSITION_STATE_OFF');
  static const ZoneTransitionState ZONE_TRANSITION_STATE_PENDING_ON =
      ZoneTransitionState._(
          2, _omitEnumNames ? '' : 'ZONE_TRANSITION_STATE_PENDING_ON');
  static const ZoneTransitionState ZONE_TRANSITION_STATE_ON =
      ZoneTransitionState._(
          3, _omitEnumNames ? '' : 'ZONE_TRANSITION_STATE_ON');
  static const ZoneTransitionState ZONE_TRANSITION_STATE_PENDING_OFF =
      ZoneTransitionState._(
          4, _omitEnumNames ? '' : 'ZONE_TRANSITION_STATE_PENDING_OFF');

  static const $core.List<ZoneTransitionState> values = <ZoneTransitionState>[
    ZONE_TRANSITION_STATE_UNSPECIFIED,
    ZONE_TRANSITION_STATE_OFF,
    ZONE_TRANSITION_STATE_PENDING_ON,
    ZONE_TRANSITION_STATE_ON,
    ZONE_TRANSITION_STATE_PENDING_OFF,
  ];

  static final $core.List<ZoneTransitionState?> _byValue =
      $pb.ProtobufEnum.$_initByValueList(values, 4);
  static ZoneTransitionState? valueOf($core.int value) =>
      value < 0 || value >= _byValue.length ? null : _byValue[value];

  const ZoneTransitionState._(super.value, super.name);
}

class SectionOccupancyConfidence extends $pb.ProtobufEnum {
  static const SectionOccupancyConfidence
      SECTION_OCCUPANCY_CONFIDENCE_UNSPECIFIED = SectionOccupancyConfidence._(
          0, _omitEnumNames ? '' : 'SECTION_OCCUPANCY_CONFIDENCE_UNSPECIFIED');
  static const SectionOccupancyConfidence
      SECTION_OCCUPANCY_CONFIDENCE_CONFIRMED = SectionOccupancyConfidence._(
          1, _omitEnumNames ? '' : 'SECTION_OCCUPANCY_CONFIDENCE_CONFIRMED');
  static const SectionOccupancyConfidence
      SECTION_OCCUPANCY_CONFIDENCE_UNCERTAIN = SectionOccupancyConfidence._(
          2, _omitEnumNames ? '' : 'SECTION_OCCUPANCY_CONFIDENCE_UNCERTAIN');

  static const $core.List<SectionOccupancyConfidence> values =
      <SectionOccupancyConfidence>[
    SECTION_OCCUPANCY_CONFIDENCE_UNSPECIFIED,
    SECTION_OCCUPANCY_CONFIDENCE_CONFIRMED,
    SECTION_OCCUPANCY_CONFIDENCE_UNCERTAIN,
  ];

  static final $core.List<SectionOccupancyConfidence?> _byValue =
      $pb.ProtobufEnum.$_initByValueList(values, 2);
  static SectionOccupancyConfidence? valueOf($core.int value) =>
      value < 0 || value >= _byValue.length ? null : _byValue[value];

  const SectionOccupancyConfidence._(super.value, super.name);
}

class HouseholdRole extends $pb.ProtobufEnum {
  static const HouseholdRole HOUSEHOLD_ROLE_UNSPECIFIED =
      HouseholdRole._(0, _omitEnumNames ? '' : 'HOUSEHOLD_ROLE_UNSPECIFIED');
  static const HouseholdRole HOUSEHOLD_ROLE_OWNER =
      HouseholdRole._(1, _omitEnumNames ? '' : 'HOUSEHOLD_ROLE_OWNER');
  static const HouseholdRole HOUSEHOLD_ROLE_MANAGER =
      HouseholdRole._(2, _omitEnumNames ? '' : 'HOUSEHOLD_ROLE_MANAGER');
  static const HouseholdRole HOUSEHOLD_ROLE_VIEWER =
      HouseholdRole._(3, _omitEnumNames ? '' : 'HOUSEHOLD_ROLE_VIEWER');

  static const $core.List<HouseholdRole> values = <HouseholdRole>[
    HOUSEHOLD_ROLE_UNSPECIFIED,
    HOUSEHOLD_ROLE_OWNER,
    HOUSEHOLD_ROLE_MANAGER,
    HOUSEHOLD_ROLE_VIEWER,
  ];

  static final $core.List<HouseholdRole?> _byValue =
      $pb.ProtobufEnum.$_initByValueList(values, 3);
  static HouseholdRole? valueOf($core.int value) =>
      value < 0 || value >= _byValue.length ? null : _byValue[value];

  const HouseholdRole._(super.value, super.name);
}

class SectionClassification extends $pb.ProtobufEnum {
  static const SectionClassification SECTION_CLASSIFICATION_UNSPECIFIED =
      SectionClassification._(
          0, _omitEnumNames ? '' : 'SECTION_CLASSIFICATION_UNSPECIFIED');
  static const SectionClassification SECTION_CLASSIFICATION_INDOOR =
      SectionClassification._(
          1, _omitEnumNames ? '' : 'SECTION_CLASSIFICATION_INDOOR');
  static const SectionClassification SECTION_CLASSIFICATION_OUTDOOR_PROPERTY =
      SectionClassification._(
          2, _omitEnumNames ? '' : 'SECTION_CLASSIFICATION_OUTDOOR_PROPERTY');

  static const $core.List<SectionClassification> values =
      <SectionClassification>[
    SECTION_CLASSIFICATION_UNSPECIFIED,
    SECTION_CLASSIFICATION_INDOOR,
    SECTION_CLASSIFICATION_OUTDOOR_PROPERTY,
  ];

  static final $core.List<SectionClassification?> _byValue =
      $pb.ProtobufEnum.$_initByValueList(values, 2);
  static SectionClassification? valueOf($core.int value) =>
      value < 0 || value >= _byValue.length ? null : _byValue[value];

  const SectionClassification._(super.value, super.name);
}

class CaptureSessionState extends $pb.ProtobufEnum {
  static const CaptureSessionState CAPTURE_SESSION_STATE_UNSPECIFIED =
      CaptureSessionState._(
          0, _omitEnumNames ? '' : 'CAPTURE_SESSION_STATE_UNSPECIFIED');
  static const CaptureSessionState CAPTURE_SESSION_STATE_OPEN =
      CaptureSessionState._(
          1, _omitEnumNames ? '' : 'CAPTURE_SESSION_STATE_OPEN');
  static const CaptureSessionState CAPTURE_SESSION_STATE_FINISHED =
      CaptureSessionState._(
          2, _omitEnumNames ? '' : 'CAPTURE_SESSION_STATE_FINISHED');
  static const CaptureSessionState CAPTURE_SESSION_STATE_CANCELLED =
      CaptureSessionState._(
          3, _omitEnumNames ? '' : 'CAPTURE_SESSION_STATE_CANCELLED');

  static const $core.List<CaptureSessionState> values = <CaptureSessionState>[
    CAPTURE_SESSION_STATE_UNSPECIFIED,
    CAPTURE_SESSION_STATE_OPEN,
    CAPTURE_SESSION_STATE_FINISHED,
    CAPTURE_SESSION_STATE_CANCELLED,
  ];

  static final $core.List<CaptureSessionState?> _byValue =
      $pb.ProtobufEnum.$_initByValueList(values, 3);
  static CaptureSessionState? valueOf($core.int value) =>
      value < 0 || value >= _byValue.length ? null : _byValue[value];

  const CaptureSessionState._(super.value, super.name);
}

const $core.bool _omitEnumNames =
    $core.bool.fromEnvironment('protobuf.omit_enum_names');
