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

import 'package:fixnum/fixnum.dart' as $fixnum;
import 'package:protobuf/protobuf.dart' as $pb;

import 'lumen_v2.pbenum.dart';

export 'package:protobuf/protobuf.dart' show GeneratedMessageGenericExtensions;

export 'lumen_v2.pbenum.dart';

class Vec3 extends $pb.GeneratedMessage {
  factory Vec3({
    $core.double? x,
    $core.double? y,
    $core.double? z,
  }) {
    final result = create();
    if (x != null) result.x = x;
    if (y != null) result.y = y;
    if (z != null) result.z = z;
    return result;
  }

  Vec3._();

  factory Vec3.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory Vec3.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'Vec3',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aD(1, _omitFieldNames ? '' : 'x')
    ..aD(2, _omitFieldNames ? '' : 'y')
    ..aD(3, _omitFieldNames ? '' : 'z')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  Vec3 clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  Vec3 copyWith(void Function(Vec3) updates) =>
      super.copyWith((message) => updates(message as Vec3)) as Vec3;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static Vec3 create() => Vec3._();
  @$core.override
  Vec3 createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static Vec3 getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<Vec3>(create);
  static Vec3? _defaultInstance;

  @$pb.TagNumber(1)
  $core.double get x => $_getN(0);
  @$pb.TagNumber(1)
  set x($core.double value) => $_setDouble(0, value);
  @$pb.TagNumber(1)
  $core.bool hasX() => $_has(0);
  @$pb.TagNumber(1)
  void clearX() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.double get y => $_getN(1);
  @$pb.TagNumber(2)
  set y($core.double value) => $_setDouble(1, value);
  @$pb.TagNumber(2)
  $core.bool hasY() => $_has(1);
  @$pb.TagNumber(2)
  void clearY() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.double get z => $_getN(2);
  @$pb.TagNumber(3)
  set z($core.double value) => $_setDouble(2, value);
  @$pb.TagNumber(3)
  $core.bool hasZ() => $_has(2);
  @$pb.TagNumber(3)
  void clearZ() => $_clearField(3);
}

class Pose extends $pb.GeneratedMessage {
  factory Pose({
    Vec3? position,
    Vec3? rotationEulerDegrees,
  }) {
    final result = create();
    if (position != null) result.position = position;
    if (rotationEulerDegrees != null)
      result.rotationEulerDegrees = rotationEulerDegrees;
    return result;
  }

  Pose._();

  factory Pose.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory Pose.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'Pose',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOM<Vec3>(1, _omitFieldNames ? '' : 'position', subBuilder: Vec3.create)
    ..aOM<Vec3>(2, _omitFieldNames ? '' : 'rotationEulerDegrees',
        subBuilder: Vec3.create)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  Pose clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  Pose copyWith(void Function(Pose) updates) =>
      super.copyWith((message) => updates(message as Pose)) as Pose;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static Pose create() => Pose._();
  @$core.override
  Pose createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static Pose getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<Pose>(create);
  static Pose? _defaultInstance;

  @$pb.TagNumber(1)
  Vec3 get position => $_getN(0);
  @$pb.TagNumber(1)
  set position(Vec3 value) => $_setField(1, value);
  @$pb.TagNumber(1)
  $core.bool hasPosition() => $_has(0);
  @$pb.TagNumber(1)
  void clearPosition() => $_clearField(1);
  @$pb.TagNumber(1)
  Vec3 ensurePosition() => $_ensure(0);

  @$pb.TagNumber(2)
  Vec3 get rotationEulerDegrees => $_getN(1);
  @$pb.TagNumber(2)
  set rotationEulerDegrees(Vec3 value) => $_setField(2, value);
  @$pb.TagNumber(2)
  $core.bool hasRotationEulerDegrees() => $_has(1);
  @$pb.TagNumber(2)
  void clearRotationEulerDegrees() => $_clearField(2);
  @$pb.TagNumber(2)
  Vec3 ensureRotationEulerDegrees() => $_ensure(1);
}

class CameraIntrinsics extends $pb.GeneratedMessage {
  factory CameraIntrinsics({
    $core.int? width,
    $core.int? height,
    $core.double? focalX,
    $core.double? focalY,
    $core.double? principalX,
    $core.double? principalY,
    $core.double? nearM,
    $core.double? farM,
  }) {
    final result = create();
    if (width != null) result.width = width;
    if (height != null) result.height = height;
    if (focalX != null) result.focalX = focalX;
    if (focalY != null) result.focalY = focalY;
    if (principalX != null) result.principalX = principalX;
    if (principalY != null) result.principalY = principalY;
    if (nearM != null) result.nearM = nearM;
    if (farM != null) result.farM = farM;
    return result;
  }

  CameraIntrinsics._();

  factory CameraIntrinsics.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory CameraIntrinsics.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'CameraIntrinsics',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aI(1, _omitFieldNames ? '' : 'width', fieldType: $pb.PbFieldType.OU3)
    ..aI(2, _omitFieldNames ? '' : 'height', fieldType: $pb.PbFieldType.OU3)
    ..aD(3, _omitFieldNames ? '' : 'focalX')
    ..aD(4, _omitFieldNames ? '' : 'focalY')
    ..aD(5, _omitFieldNames ? '' : 'principalX')
    ..aD(6, _omitFieldNames ? '' : 'principalY')
    ..aD(7, _omitFieldNames ? '' : 'nearM')
    ..aD(8, _omitFieldNames ? '' : 'farM')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  CameraIntrinsics clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  CameraIntrinsics copyWith(void Function(CameraIntrinsics) updates) =>
      super.copyWith((message) => updates(message as CameraIntrinsics))
          as CameraIntrinsics;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static CameraIntrinsics create() => CameraIntrinsics._();
  @$core.override
  CameraIntrinsics createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static CameraIntrinsics getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<CameraIntrinsics>(create);
  static CameraIntrinsics? _defaultInstance;

  @$pb.TagNumber(1)
  $core.int get width => $_getIZ(0);
  @$pb.TagNumber(1)
  set width($core.int value) => $_setUnsignedInt32(0, value);
  @$pb.TagNumber(1)
  $core.bool hasWidth() => $_has(0);
  @$pb.TagNumber(1)
  void clearWidth() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.int get height => $_getIZ(1);
  @$pb.TagNumber(2)
  set height($core.int value) => $_setUnsignedInt32(1, value);
  @$pb.TagNumber(2)
  $core.bool hasHeight() => $_has(1);
  @$pb.TagNumber(2)
  void clearHeight() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.double get focalX => $_getN(2);
  @$pb.TagNumber(3)
  set focalX($core.double value) => $_setDouble(2, value);
  @$pb.TagNumber(3)
  $core.bool hasFocalX() => $_has(2);
  @$pb.TagNumber(3)
  void clearFocalX() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.double get focalY => $_getN(3);
  @$pb.TagNumber(4)
  set focalY($core.double value) => $_setDouble(3, value);
  @$pb.TagNumber(4)
  $core.bool hasFocalY() => $_has(3);
  @$pb.TagNumber(4)
  void clearFocalY() => $_clearField(4);

  @$pb.TagNumber(5)
  $core.double get principalX => $_getN(4);
  @$pb.TagNumber(5)
  set principalX($core.double value) => $_setDouble(4, value);
  @$pb.TagNumber(5)
  $core.bool hasPrincipalX() => $_has(4);
  @$pb.TagNumber(5)
  void clearPrincipalX() => $_clearField(5);

  @$pb.TagNumber(6)
  $core.double get principalY => $_getN(5);
  @$pb.TagNumber(6)
  set principalY($core.double value) => $_setDouble(5, value);
  @$pb.TagNumber(6)
  $core.bool hasPrincipalY() => $_has(5);
  @$pb.TagNumber(6)
  void clearPrincipalY() => $_clearField(6);

  @$pb.TagNumber(7)
  $core.double get nearM => $_getN(6);
  @$pb.TagNumber(7)
  set nearM($core.double value) => $_setDouble(6, value);
  @$pb.TagNumber(7)
  $core.bool hasNearM() => $_has(6);
  @$pb.TagNumber(7)
  void clearNearM() => $_clearField(7);

  @$pb.TagNumber(8)
  $core.double get farM => $_getN(7);
  @$pb.TagNumber(8)
  set farM($core.double value) => $_setDouble(7, value);
  @$pb.TagNumber(8)
  $core.bool hasFarM() => $_has(7);
  @$pb.TagNumber(8)
  void clearFarM() => $_clearField(8);
}

class HomeSummary extends $pb.GeneratedMessage {
  factory HomeSummary({
    $core.String? homeId,
    $core.String? householdId,
    $core.String? name,
    HomeLifecycle? lifecycle,
    $fixnum.Int64? worldRevision,
    $fixnum.Int64? configRevision,
    $fixnum.Int64? eventSequence,
    HouseholdRole? role,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (householdId != null) result.householdId = householdId;
    if (name != null) result.name = name;
    if (lifecycle != null) result.lifecycle = lifecycle;
    if (worldRevision != null) result.worldRevision = worldRevision;
    if (configRevision != null) result.configRevision = configRevision;
    if (eventSequence != null) result.eventSequence = eventSequence;
    if (role != null) result.role = role;
    return result;
  }

  HomeSummary._();

  factory HomeSummary.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory HomeSummary.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'HomeSummary',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..aOS(2, _omitFieldNames ? '' : 'householdId')
    ..aOS(3, _omitFieldNames ? '' : 'name')
    ..aE<HomeLifecycle>(4, _omitFieldNames ? '' : 'lifecycle',
        enumValues: HomeLifecycle.values)
    ..a<$fixnum.Int64>(
        5, _omitFieldNames ? '' : 'worldRevision', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        6, _omitFieldNames ? '' : 'configRevision', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        7, _omitFieldNames ? '' : 'eventSequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aE<HouseholdRole>(8, _omitFieldNames ? '' : 'role',
        enumValues: HouseholdRole.values)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  HomeSummary clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  HomeSummary copyWith(void Function(HomeSummary) updates) =>
      super.copyWith((message) => updates(message as HomeSummary))
          as HomeSummary;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static HomeSummary create() => HomeSummary._();
  @$core.override
  HomeSummary createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static HomeSummary getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<HomeSummary>(create);
  static HomeSummary? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get householdId => $_getSZ(1);
  @$pb.TagNumber(2)
  set householdId($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasHouseholdId() => $_has(1);
  @$pb.TagNumber(2)
  void clearHouseholdId() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get name => $_getSZ(2);
  @$pb.TagNumber(3)
  set name($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasName() => $_has(2);
  @$pb.TagNumber(3)
  void clearName() => $_clearField(3);

  @$pb.TagNumber(4)
  HomeLifecycle get lifecycle => $_getN(3);
  @$pb.TagNumber(4)
  set lifecycle(HomeLifecycle value) => $_setField(4, value);
  @$pb.TagNumber(4)
  $core.bool hasLifecycle() => $_has(3);
  @$pb.TagNumber(4)
  void clearLifecycle() => $_clearField(4);

  @$pb.TagNumber(5)
  $fixnum.Int64 get worldRevision => $_getI64(4);
  @$pb.TagNumber(5)
  set worldRevision($fixnum.Int64 value) => $_setInt64(4, value);
  @$pb.TagNumber(5)
  $core.bool hasWorldRevision() => $_has(4);
  @$pb.TagNumber(5)
  void clearWorldRevision() => $_clearField(5);

  @$pb.TagNumber(6)
  $fixnum.Int64 get configRevision => $_getI64(5);
  @$pb.TagNumber(6)
  set configRevision($fixnum.Int64 value) => $_setInt64(5, value);
  @$pb.TagNumber(6)
  $core.bool hasConfigRevision() => $_has(5);
  @$pb.TagNumber(6)
  void clearConfigRevision() => $_clearField(6);

  @$pb.TagNumber(7)
  $fixnum.Int64 get eventSequence => $_getI64(6);
  @$pb.TagNumber(7)
  set eventSequence($fixnum.Int64 value) => $_setInt64(6, value);
  @$pb.TagNumber(7)
  $core.bool hasEventSequence() => $_has(6);
  @$pb.TagNumber(7)
  void clearEventSequence() => $_clearField(7);

  @$pb.TagNumber(8)
  HouseholdRole get role => $_getN(7);
  @$pb.TagNumber(8)
  set role(HouseholdRole value) => $_setField(8, value);
  @$pb.TagNumber(8)
  $core.bool hasRole() => $_has(7);
  @$pb.TagNumber(8)
  void clearRole() => $_clearField(8);
}

class EdgeStatus extends $pb.GeneratedMessage {
  factory EdgeStatus({
    $core.String? homeId,
    $core.String? edgeId,
    $core.bool? connected,
    $core.bool? activeLease,
    $core.String? version,
    $fixnum.Int64? observedAtUnixMs,
    $core.String? diagnostic,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (edgeId != null) result.edgeId = edgeId;
    if (connected != null) result.connected = connected;
    if (activeLease != null) result.activeLease = activeLease;
    if (version != null) result.version = version;
    if (observedAtUnixMs != null) result.observedAtUnixMs = observedAtUnixMs;
    if (diagnostic != null) result.diagnostic = diagnostic;
    return result;
  }

  EdgeStatus._();

  factory EdgeStatus.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory EdgeStatus.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'EdgeStatus',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..aOS(2, _omitFieldNames ? '' : 'edgeId')
    ..aOB(3, _omitFieldNames ? '' : 'connected')
    ..aOB(4, _omitFieldNames ? '' : 'activeLease')
    ..aOS(5, _omitFieldNames ? '' : 'version')
    ..a<$fixnum.Int64>(
        6, _omitFieldNames ? '' : 'observedAtUnixMs', $pb.PbFieldType.OS6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOS(7, _omitFieldNames ? '' : 'diagnostic')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeStatus clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeStatus copyWith(void Function(EdgeStatus) updates) =>
      super.copyWith((message) => updates(message as EdgeStatus)) as EdgeStatus;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static EdgeStatus create() => EdgeStatus._();
  @$core.override
  EdgeStatus createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static EdgeStatus getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<EdgeStatus>(create);
  static EdgeStatus? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get edgeId => $_getSZ(1);
  @$pb.TagNumber(2)
  set edgeId($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasEdgeId() => $_has(1);
  @$pb.TagNumber(2)
  void clearEdgeId() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.bool get connected => $_getBF(2);
  @$pb.TagNumber(3)
  set connected($core.bool value) => $_setBool(2, value);
  @$pb.TagNumber(3)
  $core.bool hasConnected() => $_has(2);
  @$pb.TagNumber(3)
  void clearConnected() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.bool get activeLease => $_getBF(3);
  @$pb.TagNumber(4)
  set activeLease($core.bool value) => $_setBool(3, value);
  @$pb.TagNumber(4)
  $core.bool hasActiveLease() => $_has(3);
  @$pb.TagNumber(4)
  void clearActiveLease() => $_clearField(4);

  @$pb.TagNumber(5)
  $core.String get version => $_getSZ(4);
  @$pb.TagNumber(5)
  set version($core.String value) => $_setString(4, value);
  @$pb.TagNumber(5)
  $core.bool hasVersion() => $_has(4);
  @$pb.TagNumber(5)
  void clearVersion() => $_clearField(5);

  @$pb.TagNumber(6)
  $fixnum.Int64 get observedAtUnixMs => $_getI64(5);
  @$pb.TagNumber(6)
  set observedAtUnixMs($fixnum.Int64 value) => $_setInt64(5, value);
  @$pb.TagNumber(6)
  $core.bool hasObservedAtUnixMs() => $_has(5);
  @$pb.TagNumber(6)
  void clearObservedAtUnixMs() => $_clearField(6);

  @$pb.TagNumber(7)
  $core.String get diagnostic => $_getSZ(6);
  @$pb.TagNumber(7)
  set diagnostic($core.String value) => $_setString(6, value);
  @$pb.TagNumber(7)
  $core.bool hasDiagnostic() => $_has(6);
  @$pb.TagNumber(7)
  void clearDiagnostic() => $_clearField(7);
}

class CameraStatus extends $pb.GeneratedMessage {
  factory CameraStatus({
    $core.String? homeId,
    $core.String? cameraId,
    $core.String? name,
    CameraConnectionState? connection,
    $core.bool? calibrated,
    $core.bool? cloudInferenceEnabled,
    $core.bool? cloudInferenceActive,
    $fixnum.Int64? observedAtUnixMs,
    $core.String? diagnostic,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (cameraId != null) result.cameraId = cameraId;
    if (name != null) result.name = name;
    if (connection != null) result.connection = connection;
    if (calibrated != null) result.calibrated = calibrated;
    if (cloudInferenceEnabled != null)
      result.cloudInferenceEnabled = cloudInferenceEnabled;
    if (cloudInferenceActive != null)
      result.cloudInferenceActive = cloudInferenceActive;
    if (observedAtUnixMs != null) result.observedAtUnixMs = observedAtUnixMs;
    if (diagnostic != null) result.diagnostic = diagnostic;
    return result;
  }

  CameraStatus._();

  factory CameraStatus.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory CameraStatus.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'CameraStatus',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..aOS(2, _omitFieldNames ? '' : 'cameraId')
    ..aOS(3, _omitFieldNames ? '' : 'name')
    ..aE<CameraConnectionState>(4, _omitFieldNames ? '' : 'connection',
        enumValues: CameraConnectionState.values)
    ..aOB(5, _omitFieldNames ? '' : 'calibrated')
    ..aOB(6, _omitFieldNames ? '' : 'cloudInferenceEnabled')
    ..aOB(7, _omitFieldNames ? '' : 'cloudInferenceActive')
    ..a<$fixnum.Int64>(
        8, _omitFieldNames ? '' : 'observedAtUnixMs', $pb.PbFieldType.OS6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOS(9, _omitFieldNames ? '' : 'diagnostic')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  CameraStatus clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  CameraStatus copyWith(void Function(CameraStatus) updates) =>
      super.copyWith((message) => updates(message as CameraStatus))
          as CameraStatus;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static CameraStatus create() => CameraStatus._();
  @$core.override
  CameraStatus createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static CameraStatus getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<CameraStatus>(create);
  static CameraStatus? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get cameraId => $_getSZ(1);
  @$pb.TagNumber(2)
  set cameraId($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasCameraId() => $_has(1);
  @$pb.TagNumber(2)
  void clearCameraId() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get name => $_getSZ(2);
  @$pb.TagNumber(3)
  set name($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasName() => $_has(2);
  @$pb.TagNumber(3)
  void clearName() => $_clearField(3);

  @$pb.TagNumber(4)
  CameraConnectionState get connection => $_getN(3);
  @$pb.TagNumber(4)
  set connection(CameraConnectionState value) => $_setField(4, value);
  @$pb.TagNumber(4)
  $core.bool hasConnection() => $_has(3);
  @$pb.TagNumber(4)
  void clearConnection() => $_clearField(4);

  @$pb.TagNumber(5)
  $core.bool get calibrated => $_getBF(4);
  @$pb.TagNumber(5)
  set calibrated($core.bool value) => $_setBool(4, value);
  @$pb.TagNumber(5)
  $core.bool hasCalibrated() => $_has(4);
  @$pb.TagNumber(5)
  void clearCalibrated() => $_clearField(5);

  @$pb.TagNumber(6)
  $core.bool get cloudInferenceEnabled => $_getBF(5);
  @$pb.TagNumber(6)
  set cloudInferenceEnabled($core.bool value) => $_setBool(5, value);
  @$pb.TagNumber(6)
  $core.bool hasCloudInferenceEnabled() => $_has(5);
  @$pb.TagNumber(6)
  void clearCloudInferenceEnabled() => $_clearField(6);

  @$pb.TagNumber(7)
  $core.bool get cloudInferenceActive => $_getBF(6);
  @$pb.TagNumber(7)
  set cloudInferenceActive($core.bool value) => $_setBool(6, value);
  @$pb.TagNumber(7)
  $core.bool hasCloudInferenceActive() => $_has(6);
  @$pb.TagNumber(7)
  void clearCloudInferenceActive() => $_clearField(7);

  @$pb.TagNumber(8)
  $fixnum.Int64 get observedAtUnixMs => $_getI64(7);
  @$pb.TagNumber(8)
  set observedAtUnixMs($fixnum.Int64 value) => $_setInt64(7, value);
  @$pb.TagNumber(8)
  $core.bool hasObservedAtUnixMs() => $_has(7);
  @$pb.TagNumber(8)
  void clearObservedAtUnixMs() => $_clearField(8);

  @$pb.TagNumber(9)
  $core.String get diagnostic => $_getSZ(8);
  @$pb.TagNumber(9)
  set diagnostic($core.String value) => $_setString(8, value);
  @$pb.TagNumber(9)
  $core.bool hasDiagnostic() => $_has(8);
  @$pb.TagNumber(9)
  void clearDiagnostic() => $_clearField(9);
}

class SectionOccupancy extends $pb.GeneratedMessage {
  factory SectionOccupancy({
    $core.String? homeId,
    $core.String? sectionId,
    $core.String? name,
    $core.int? count,
    SectionOccupancyConfidence? confidence,
    $fixnum.Int64? lastEvidenceMonotonicMs,
    $fixnum.Int64? outdoorExpiryMonotonicMs,
    SectionClassification? classification,
    $core.bool? inferredOccupancyEnabled,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (sectionId != null) result.sectionId = sectionId;
    if (name != null) result.name = name;
    if (count != null) result.count = count;
    if (confidence != null) result.confidence = confidence;
    if (lastEvidenceMonotonicMs != null)
      result.lastEvidenceMonotonicMs = lastEvidenceMonotonicMs;
    if (outdoorExpiryMonotonicMs != null)
      result.outdoorExpiryMonotonicMs = outdoorExpiryMonotonicMs;
    if (classification != null) result.classification = classification;
    if (inferredOccupancyEnabled != null)
      result.inferredOccupancyEnabled = inferredOccupancyEnabled;
    return result;
  }

  SectionOccupancy._();

  factory SectionOccupancy.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory SectionOccupancy.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'SectionOccupancy',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..aOS(2, _omitFieldNames ? '' : 'sectionId')
    ..aOS(3, _omitFieldNames ? '' : 'name')
    ..aI(4, _omitFieldNames ? '' : 'count', fieldType: $pb.PbFieldType.OU3)
    ..aE<SectionOccupancyConfidence>(5, _omitFieldNames ? '' : 'confidence',
        enumValues: SectionOccupancyConfidence.values)
    ..a<$fixnum.Int64>(6, _omitFieldNames ? '' : 'lastEvidenceMonotonicMs',
        $pb.PbFieldType.OS6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(7, _omitFieldNames ? '' : 'outdoorExpiryMonotonicMs',
        $pb.PbFieldType.OS6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aE<SectionClassification>(8, _omitFieldNames ? '' : 'classification',
        enumValues: SectionClassification.values)
    ..aOB(9, _omitFieldNames ? '' : 'inferredOccupancyEnabled')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SectionOccupancy clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  SectionOccupancy copyWith(void Function(SectionOccupancy) updates) =>
      super.copyWith((message) => updates(message as SectionOccupancy))
          as SectionOccupancy;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static SectionOccupancy create() => SectionOccupancy._();
  @$core.override
  SectionOccupancy createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static SectionOccupancy getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<SectionOccupancy>(create);
  static SectionOccupancy? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get sectionId => $_getSZ(1);
  @$pb.TagNumber(2)
  set sectionId($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasSectionId() => $_has(1);
  @$pb.TagNumber(2)
  void clearSectionId() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get name => $_getSZ(2);
  @$pb.TagNumber(3)
  set name($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasName() => $_has(2);
  @$pb.TagNumber(3)
  void clearName() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.int get count => $_getIZ(3);
  @$pb.TagNumber(4)
  set count($core.int value) => $_setUnsignedInt32(3, value);
  @$pb.TagNumber(4)
  $core.bool hasCount() => $_has(3);
  @$pb.TagNumber(4)
  void clearCount() => $_clearField(4);

  @$pb.TagNumber(5)
  SectionOccupancyConfidence get confidence => $_getN(4);
  @$pb.TagNumber(5)
  set confidence(SectionOccupancyConfidence value) => $_setField(5, value);
  @$pb.TagNumber(5)
  $core.bool hasConfidence() => $_has(4);
  @$pb.TagNumber(5)
  void clearConfidence() => $_clearField(5);

  @$pb.TagNumber(6)
  $fixnum.Int64 get lastEvidenceMonotonicMs => $_getI64(5);
  @$pb.TagNumber(6)
  set lastEvidenceMonotonicMs($fixnum.Int64 value) => $_setInt64(5, value);
  @$pb.TagNumber(6)
  $core.bool hasLastEvidenceMonotonicMs() => $_has(5);
  @$pb.TagNumber(6)
  void clearLastEvidenceMonotonicMs() => $_clearField(6);

  @$pb.TagNumber(7)
  $fixnum.Int64 get outdoorExpiryMonotonicMs => $_getI64(6);
  @$pb.TagNumber(7)
  set outdoorExpiryMonotonicMs($fixnum.Int64 value) => $_setInt64(6, value);
  @$pb.TagNumber(7)
  $core.bool hasOutdoorExpiryMonotonicMs() => $_has(6);
  @$pb.TagNumber(7)
  void clearOutdoorExpiryMonotonicMs() => $_clearField(7);

  @$pb.TagNumber(8)
  SectionClassification get classification => $_getN(7);
  @$pb.TagNumber(8)
  set classification(SectionClassification value) => $_setField(8, value);
  @$pb.TagNumber(8)
  $core.bool hasClassification() => $_has(7);
  @$pb.TagNumber(8)
  void clearClassification() => $_clearField(8);

  @$pb.TagNumber(9)
  $core.bool get inferredOccupancyEnabled => $_getBF(8);
  @$pb.TagNumber(9)
  set inferredOccupancyEnabled($core.bool value) => $_setBool(8, value);
  @$pb.TagNumber(9)
  $core.bool hasInferredOccupancyEnabled() => $_has(8);
  @$pb.TagNumber(9)
  void clearInferredOccupancyEnabled() => $_clearField(9);
}

class ZoneRuntimeState extends $pb.GeneratedMessage {
  factory ZoneRuntimeState({
    $core.String? homeId,
    $core.String? zoneId,
    ZoneTransitionState? transition,
    $core.Iterable<$core.String>? activationReasons,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (zoneId != null) result.zoneId = zoneId;
    if (transition != null) result.transition = transition;
    if (activationReasons != null)
      result.activationReasons.addAll(activationReasons);
    return result;
  }

  ZoneRuntimeState._();

  factory ZoneRuntimeState.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory ZoneRuntimeState.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ZoneRuntimeState',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..aOS(2, _omitFieldNames ? '' : 'zoneId')
    ..aE<ZoneTransitionState>(3, _omitFieldNames ? '' : 'transition',
        enumValues: ZoneTransitionState.values)
    ..pPS(4, _omitFieldNames ? '' : 'activationReasons')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ZoneRuntimeState clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ZoneRuntimeState copyWith(void Function(ZoneRuntimeState) updates) =>
      super.copyWith((message) => updates(message as ZoneRuntimeState))
          as ZoneRuntimeState;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static ZoneRuntimeState create() => ZoneRuntimeState._();
  @$core.override
  ZoneRuntimeState createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static ZoneRuntimeState getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<ZoneRuntimeState>(create);
  static ZoneRuntimeState? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get zoneId => $_getSZ(1);
  @$pb.TagNumber(2)
  set zoneId($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasZoneId() => $_has(1);
  @$pb.TagNumber(2)
  void clearZoneId() => $_clearField(2);

  @$pb.TagNumber(3)
  ZoneTransitionState get transition => $_getN(2);
  @$pb.TagNumber(3)
  set transition(ZoneTransitionState value) => $_setField(3, value);
  @$pb.TagNumber(3)
  $core.bool hasTransition() => $_has(2);
  @$pb.TagNumber(3)
  void clearTransition() => $_clearField(3);

  @$pb.TagNumber(4)
  $pb.PbList<$core.String> get activationReasons => $_getList(3);
}

class LightRuntimeState extends $pb.GeneratedMessage {
  factory LightRuntimeState({
    $core.String? homeId,
    $core.String? lightId,
    $core.String? name,
    $core.bool? desiredOn,
    ReportedLightState? reported,
    LightOverrideMode? overrideMode,
    $core.bool? connected,
    $core.String? lastReason,
    $fixnum.Int64? observedAtUnixMs,
    $core.Iterable<$core.String>? zoneIds,
    $core.bool? outside,
    $core.bool? inferredOccupancyEligible,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (lightId != null) result.lightId = lightId;
    if (name != null) result.name = name;
    if (desiredOn != null) result.desiredOn = desiredOn;
    if (reported != null) result.reported = reported;
    if (overrideMode != null) result.overrideMode = overrideMode;
    if (connected != null) result.connected = connected;
    if (lastReason != null) result.lastReason = lastReason;
    if (observedAtUnixMs != null) result.observedAtUnixMs = observedAtUnixMs;
    if (zoneIds != null) result.zoneIds.addAll(zoneIds);
    if (outside != null) result.outside = outside;
    if (inferredOccupancyEligible != null)
      result.inferredOccupancyEligible = inferredOccupancyEligible;
    return result;
  }

  LightRuntimeState._();

  factory LightRuntimeState.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory LightRuntimeState.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'LightRuntimeState',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..aOS(2, _omitFieldNames ? '' : 'lightId')
    ..aOS(3, _omitFieldNames ? '' : 'name')
    ..aOB(4, _omitFieldNames ? '' : 'desiredOn')
    ..aE<ReportedLightState>(5, _omitFieldNames ? '' : 'reported',
        enumValues: ReportedLightState.values)
    ..aE<LightOverrideMode>(6, _omitFieldNames ? '' : 'overrideMode',
        enumValues: LightOverrideMode.values)
    ..aOB(7, _omitFieldNames ? '' : 'connected')
    ..aOS(8, _omitFieldNames ? '' : 'lastReason')
    ..a<$fixnum.Int64>(
        9, _omitFieldNames ? '' : 'observedAtUnixMs', $pb.PbFieldType.OS6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..pPS(10, _omitFieldNames ? '' : 'zoneIds')
    ..aOB(11, _omitFieldNames ? '' : 'outside')
    ..aOB(12, _omitFieldNames ? '' : 'inferredOccupancyEligible')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  LightRuntimeState clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  LightRuntimeState copyWith(void Function(LightRuntimeState) updates) =>
      super.copyWith((message) => updates(message as LightRuntimeState))
          as LightRuntimeState;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static LightRuntimeState create() => LightRuntimeState._();
  @$core.override
  LightRuntimeState createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static LightRuntimeState getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<LightRuntimeState>(create);
  static LightRuntimeState? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get lightId => $_getSZ(1);
  @$pb.TagNumber(2)
  set lightId($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasLightId() => $_has(1);
  @$pb.TagNumber(2)
  void clearLightId() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get name => $_getSZ(2);
  @$pb.TagNumber(3)
  set name($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasName() => $_has(2);
  @$pb.TagNumber(3)
  void clearName() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.bool get desiredOn => $_getBF(3);
  @$pb.TagNumber(4)
  set desiredOn($core.bool value) => $_setBool(3, value);
  @$pb.TagNumber(4)
  $core.bool hasDesiredOn() => $_has(3);
  @$pb.TagNumber(4)
  void clearDesiredOn() => $_clearField(4);

  @$pb.TagNumber(5)
  ReportedLightState get reported => $_getN(4);
  @$pb.TagNumber(5)
  set reported(ReportedLightState value) => $_setField(5, value);
  @$pb.TagNumber(5)
  $core.bool hasReported() => $_has(4);
  @$pb.TagNumber(5)
  void clearReported() => $_clearField(5);

  @$pb.TagNumber(6)
  LightOverrideMode get overrideMode => $_getN(5);
  @$pb.TagNumber(6)
  set overrideMode(LightOverrideMode value) => $_setField(6, value);
  @$pb.TagNumber(6)
  $core.bool hasOverrideMode() => $_has(5);
  @$pb.TagNumber(6)
  void clearOverrideMode() => $_clearField(6);

  @$pb.TagNumber(7)
  $core.bool get connected => $_getBF(6);
  @$pb.TagNumber(7)
  set connected($core.bool value) => $_setBool(6, value);
  @$pb.TagNumber(7)
  $core.bool hasConnected() => $_has(6);
  @$pb.TagNumber(7)
  void clearConnected() => $_clearField(7);

  @$pb.TagNumber(8)
  $core.String get lastReason => $_getSZ(7);
  @$pb.TagNumber(8)
  set lastReason($core.String value) => $_setString(7, value);
  @$pb.TagNumber(8)
  $core.bool hasLastReason() => $_has(7);
  @$pb.TagNumber(8)
  void clearLastReason() => $_clearField(8);

  @$pb.TagNumber(9)
  $fixnum.Int64 get observedAtUnixMs => $_getI64(8);
  @$pb.TagNumber(9)
  set observedAtUnixMs($fixnum.Int64 value) => $_setInt64(8, value);
  @$pb.TagNumber(9)
  $core.bool hasObservedAtUnixMs() => $_has(8);
  @$pb.TagNumber(9)
  void clearObservedAtUnixMs() => $_clearField(9);

  @$pb.TagNumber(10)
  $pb.PbList<$core.String> get zoneIds => $_getList(9);

  @$pb.TagNumber(11)
  $core.bool get outside => $_getBF(10);
  @$pb.TagNumber(11)
  set outside($core.bool value) => $_setBool(10, value);
  @$pb.TagNumber(11)
  $core.bool hasOutside() => $_has(10);
  @$pb.TagNumber(11)
  void clearOutside() => $_clearField(11);

  @$pb.TagNumber(12)
  $core.bool get inferredOccupancyEligible => $_getBF(11);
  @$pb.TagNumber(12)
  set inferredOccupancyEligible($core.bool value) => $_setBool(11, value);
  @$pb.TagNumber(12)
  $core.bool hasInferredOccupancyEligible() => $_has(11);
  @$pb.TagNumber(12)
  void clearInferredOccupancyEligible() => $_clearField(12);
}

class RuntimeSnapshot extends $pb.GeneratedMessage {
  factory RuntimeSnapshot({
    $core.String? homeId,
    $fixnum.Int64? worldRevision,
    $fixnum.Int64? configRevision,
    $fixnum.Int64? eventSequence,
    HomeLifecycle? lifecycle,
    EdgeStatus? edge,
    $core.Iterable<CameraStatus>? cameras,
    $core.Iterable<SectionOccupancy>? occupancy,
    $core.Iterable<ZoneRuntimeState>? zones,
    $core.Iterable<LightRuntimeState>? lights,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (worldRevision != null) result.worldRevision = worldRevision;
    if (configRevision != null) result.configRevision = configRevision;
    if (eventSequence != null) result.eventSequence = eventSequence;
    if (lifecycle != null) result.lifecycle = lifecycle;
    if (edge != null) result.edge = edge;
    if (cameras != null) result.cameras.addAll(cameras);
    if (occupancy != null) result.occupancy.addAll(occupancy);
    if (zones != null) result.zones.addAll(zones);
    if (lights != null) result.lights.addAll(lights);
    return result;
  }

  RuntimeSnapshot._();

  factory RuntimeSnapshot.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory RuntimeSnapshot.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'RuntimeSnapshot',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..a<$fixnum.Int64>(
        2, _omitFieldNames ? '' : 'worldRevision', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        3, _omitFieldNames ? '' : 'configRevision', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        4, _omitFieldNames ? '' : 'eventSequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aE<HomeLifecycle>(5, _omitFieldNames ? '' : 'lifecycle',
        enumValues: HomeLifecycle.values)
    ..aOM<EdgeStatus>(6, _omitFieldNames ? '' : 'edge',
        subBuilder: EdgeStatus.create)
    ..pPM<CameraStatus>(7, _omitFieldNames ? '' : 'cameras',
        subBuilder: CameraStatus.create)
    ..pPM<SectionOccupancy>(8, _omitFieldNames ? '' : 'occupancy',
        subBuilder: SectionOccupancy.create)
    ..pPM<ZoneRuntimeState>(9, _omitFieldNames ? '' : 'zones',
        subBuilder: ZoneRuntimeState.create)
    ..pPM<LightRuntimeState>(10, _omitFieldNames ? '' : 'lights',
        subBuilder: LightRuntimeState.create)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  RuntimeSnapshot clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  RuntimeSnapshot copyWith(void Function(RuntimeSnapshot) updates) =>
      super.copyWith((message) => updates(message as RuntimeSnapshot))
          as RuntimeSnapshot;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static RuntimeSnapshot create() => RuntimeSnapshot._();
  @$core.override
  RuntimeSnapshot createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static RuntimeSnapshot getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<RuntimeSnapshot>(create);
  static RuntimeSnapshot? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get worldRevision => $_getI64(1);
  @$pb.TagNumber(2)
  set worldRevision($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasWorldRevision() => $_has(1);
  @$pb.TagNumber(2)
  void clearWorldRevision() => $_clearField(2);

  @$pb.TagNumber(3)
  $fixnum.Int64 get configRevision => $_getI64(2);
  @$pb.TagNumber(3)
  set configRevision($fixnum.Int64 value) => $_setInt64(2, value);
  @$pb.TagNumber(3)
  $core.bool hasConfigRevision() => $_has(2);
  @$pb.TagNumber(3)
  void clearConfigRevision() => $_clearField(3);

  @$pb.TagNumber(4)
  $fixnum.Int64 get eventSequence => $_getI64(3);
  @$pb.TagNumber(4)
  set eventSequence($fixnum.Int64 value) => $_setInt64(3, value);
  @$pb.TagNumber(4)
  $core.bool hasEventSequence() => $_has(3);
  @$pb.TagNumber(4)
  void clearEventSequence() => $_clearField(4);

  @$pb.TagNumber(5)
  HomeLifecycle get lifecycle => $_getN(4);
  @$pb.TagNumber(5)
  set lifecycle(HomeLifecycle value) => $_setField(5, value);
  @$pb.TagNumber(5)
  $core.bool hasLifecycle() => $_has(4);
  @$pb.TagNumber(5)
  void clearLifecycle() => $_clearField(5);

  @$pb.TagNumber(6)
  EdgeStatus get edge => $_getN(5);
  @$pb.TagNumber(6)
  set edge(EdgeStatus value) => $_setField(6, value);
  @$pb.TagNumber(6)
  $core.bool hasEdge() => $_has(5);
  @$pb.TagNumber(6)
  void clearEdge() => $_clearField(6);
  @$pb.TagNumber(6)
  EdgeStatus ensureEdge() => $_ensure(5);

  @$pb.TagNumber(7)
  $pb.PbList<CameraStatus> get cameras => $_getList(6);

  @$pb.TagNumber(8)
  $pb.PbList<SectionOccupancy> get occupancy => $_getList(7);

  @$pb.TagNumber(9)
  $pb.PbList<ZoneRuntimeState> get zones => $_getList(8);

  @$pb.TagNumber(10)
  $pb.PbList<LightRuntimeState> get lights => $_getList(9);
}

enum RuntimeEvent_Payload {
  edge,
  camera,
  occupancy,
  zone,
  light,
  world,
  preview,
  snapshot,
  adapterPayloadJson,
  notSet
}

class RuntimeEvent extends $pb.GeneratedMessage {
  factory RuntimeEvent({
    $core.String? homeId,
    $fixnum.Int64? sequence,
    $fixnum.Int64? worldRevision,
    $fixnum.Int64? configRevision,
    $fixnum.Int64? emittedAtUnixMs,
    $core.String? kind,
    EdgeStatus? edge,
    CameraStatus? camera,
    SectionOccupancy? occupancy,
    ZoneRuntimeState? zone,
    LightRuntimeState? light,
    WorldSnapshotAvailable? world,
    PreviewBatch? preview,
    RuntimeSnapshot? snapshot,
    $core.List<$core.int>? adapterPayloadJson,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (sequence != null) result.sequence = sequence;
    if (worldRevision != null) result.worldRevision = worldRevision;
    if (configRevision != null) result.configRevision = configRevision;
    if (emittedAtUnixMs != null) result.emittedAtUnixMs = emittedAtUnixMs;
    if (kind != null) result.kind = kind;
    if (edge != null) result.edge = edge;
    if (camera != null) result.camera = camera;
    if (occupancy != null) result.occupancy = occupancy;
    if (zone != null) result.zone = zone;
    if (light != null) result.light = light;
    if (world != null) result.world = world;
    if (preview != null) result.preview = preview;
    if (snapshot != null) result.snapshot = snapshot;
    if (adapterPayloadJson != null)
      result.adapterPayloadJson = adapterPayloadJson;
    return result;
  }

  RuntimeEvent._();

  factory RuntimeEvent.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory RuntimeEvent.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static const $core.Map<$core.int, RuntimeEvent_Payload>
      _RuntimeEvent_PayloadByTag = {
    10: RuntimeEvent_Payload.edge,
    11: RuntimeEvent_Payload.camera,
    12: RuntimeEvent_Payload.occupancy,
    13: RuntimeEvent_Payload.zone,
    14: RuntimeEvent_Payload.light,
    15: RuntimeEvent_Payload.world,
    16: RuntimeEvent_Payload.preview,
    17: RuntimeEvent_Payload.snapshot,
    18: RuntimeEvent_Payload.adapterPayloadJson,
    0: RuntimeEvent_Payload.notSet
  };
  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'RuntimeEvent',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..oo(0, [10, 11, 12, 13, 14, 15, 16, 17, 18])
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..a<$fixnum.Int64>(
        2, _omitFieldNames ? '' : 'sequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        3, _omitFieldNames ? '' : 'worldRevision', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        4, _omitFieldNames ? '' : 'configRevision', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        5, _omitFieldNames ? '' : 'emittedAtUnixMs', $pb.PbFieldType.OS6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOS(6, _omitFieldNames ? '' : 'kind')
    ..aOM<EdgeStatus>(10, _omitFieldNames ? '' : 'edge',
        subBuilder: EdgeStatus.create)
    ..aOM<CameraStatus>(11, _omitFieldNames ? '' : 'camera',
        subBuilder: CameraStatus.create)
    ..aOM<SectionOccupancy>(12, _omitFieldNames ? '' : 'occupancy',
        subBuilder: SectionOccupancy.create)
    ..aOM<ZoneRuntimeState>(13, _omitFieldNames ? '' : 'zone',
        subBuilder: ZoneRuntimeState.create)
    ..aOM<LightRuntimeState>(14, _omitFieldNames ? '' : 'light',
        subBuilder: LightRuntimeState.create)
    ..aOM<WorldSnapshotAvailable>(15, _omitFieldNames ? '' : 'world',
        subBuilder: WorldSnapshotAvailable.create)
    ..aOM<PreviewBatch>(16, _omitFieldNames ? '' : 'preview',
        subBuilder: PreviewBatch.create)
    ..aOM<RuntimeSnapshot>(17, _omitFieldNames ? '' : 'snapshot',
        subBuilder: RuntimeSnapshot.create)
    ..a<$core.List<$core.int>>(
        18, _omitFieldNames ? '' : 'adapterPayloadJson', $pb.PbFieldType.OY)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  RuntimeEvent clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  RuntimeEvent copyWith(void Function(RuntimeEvent) updates) =>
      super.copyWith((message) => updates(message as RuntimeEvent))
          as RuntimeEvent;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static RuntimeEvent create() => RuntimeEvent._();
  @$core.override
  RuntimeEvent createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static RuntimeEvent getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<RuntimeEvent>(create);
  static RuntimeEvent? _defaultInstance;

  @$pb.TagNumber(10)
  @$pb.TagNumber(11)
  @$pb.TagNumber(12)
  @$pb.TagNumber(13)
  @$pb.TagNumber(14)
  @$pb.TagNumber(15)
  @$pb.TagNumber(16)
  @$pb.TagNumber(17)
  @$pb.TagNumber(18)
  RuntimeEvent_Payload whichPayload() =>
      _RuntimeEvent_PayloadByTag[$_whichOneof(0)]!;
  @$pb.TagNumber(10)
  @$pb.TagNumber(11)
  @$pb.TagNumber(12)
  @$pb.TagNumber(13)
  @$pb.TagNumber(14)
  @$pb.TagNumber(15)
  @$pb.TagNumber(16)
  @$pb.TagNumber(17)
  @$pb.TagNumber(18)
  void clearPayload() => $_clearField($_whichOneof(0));

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get sequence => $_getI64(1);
  @$pb.TagNumber(2)
  set sequence($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasSequence() => $_has(1);
  @$pb.TagNumber(2)
  void clearSequence() => $_clearField(2);

  @$pb.TagNumber(3)
  $fixnum.Int64 get worldRevision => $_getI64(2);
  @$pb.TagNumber(3)
  set worldRevision($fixnum.Int64 value) => $_setInt64(2, value);
  @$pb.TagNumber(3)
  $core.bool hasWorldRevision() => $_has(2);
  @$pb.TagNumber(3)
  void clearWorldRevision() => $_clearField(3);

  @$pb.TagNumber(4)
  $fixnum.Int64 get configRevision => $_getI64(3);
  @$pb.TagNumber(4)
  set configRevision($fixnum.Int64 value) => $_setInt64(3, value);
  @$pb.TagNumber(4)
  $core.bool hasConfigRevision() => $_has(3);
  @$pb.TagNumber(4)
  void clearConfigRevision() => $_clearField(4);

  @$pb.TagNumber(5)
  $fixnum.Int64 get emittedAtUnixMs => $_getI64(4);
  @$pb.TagNumber(5)
  set emittedAtUnixMs($fixnum.Int64 value) => $_setInt64(4, value);
  @$pb.TagNumber(5)
  $core.bool hasEmittedAtUnixMs() => $_has(4);
  @$pb.TagNumber(5)
  void clearEmittedAtUnixMs() => $_clearField(5);

  @$pb.TagNumber(6)
  $core.String get kind => $_getSZ(5);
  @$pb.TagNumber(6)
  set kind($core.String value) => $_setString(5, value);
  @$pb.TagNumber(6)
  $core.bool hasKind() => $_has(5);
  @$pb.TagNumber(6)
  void clearKind() => $_clearField(6);

  @$pb.TagNumber(10)
  EdgeStatus get edge => $_getN(6);
  @$pb.TagNumber(10)
  set edge(EdgeStatus value) => $_setField(10, value);
  @$pb.TagNumber(10)
  $core.bool hasEdge() => $_has(6);
  @$pb.TagNumber(10)
  void clearEdge() => $_clearField(10);
  @$pb.TagNumber(10)
  EdgeStatus ensureEdge() => $_ensure(6);

  @$pb.TagNumber(11)
  CameraStatus get camera => $_getN(7);
  @$pb.TagNumber(11)
  set camera(CameraStatus value) => $_setField(11, value);
  @$pb.TagNumber(11)
  $core.bool hasCamera() => $_has(7);
  @$pb.TagNumber(11)
  void clearCamera() => $_clearField(11);
  @$pb.TagNumber(11)
  CameraStatus ensureCamera() => $_ensure(7);

  @$pb.TagNumber(12)
  SectionOccupancy get occupancy => $_getN(8);
  @$pb.TagNumber(12)
  set occupancy(SectionOccupancy value) => $_setField(12, value);
  @$pb.TagNumber(12)
  $core.bool hasOccupancy() => $_has(8);
  @$pb.TagNumber(12)
  void clearOccupancy() => $_clearField(12);
  @$pb.TagNumber(12)
  SectionOccupancy ensureOccupancy() => $_ensure(8);

  @$pb.TagNumber(13)
  ZoneRuntimeState get zone => $_getN(9);
  @$pb.TagNumber(13)
  set zone(ZoneRuntimeState value) => $_setField(13, value);
  @$pb.TagNumber(13)
  $core.bool hasZone() => $_has(9);
  @$pb.TagNumber(13)
  void clearZone() => $_clearField(13);
  @$pb.TagNumber(13)
  ZoneRuntimeState ensureZone() => $_ensure(9);

  @$pb.TagNumber(14)
  LightRuntimeState get light => $_getN(10);
  @$pb.TagNumber(14)
  set light(LightRuntimeState value) => $_setField(14, value);
  @$pb.TagNumber(14)
  $core.bool hasLight() => $_has(10);
  @$pb.TagNumber(14)
  void clearLight() => $_clearField(14);
  @$pb.TagNumber(14)
  LightRuntimeState ensureLight() => $_ensure(10);

  @$pb.TagNumber(15)
  WorldSnapshotAvailable get world => $_getN(11);
  @$pb.TagNumber(15)
  set world(WorldSnapshotAvailable value) => $_setField(15, value);
  @$pb.TagNumber(15)
  $core.bool hasWorld() => $_has(11);
  @$pb.TagNumber(15)
  void clearWorld() => $_clearField(15);
  @$pb.TagNumber(15)
  WorldSnapshotAvailable ensureWorld() => $_ensure(11);

  @$pb.TagNumber(16)
  PreviewBatch get preview => $_getN(12);
  @$pb.TagNumber(16)
  set preview(PreviewBatch value) => $_setField(16, value);
  @$pb.TagNumber(16)
  $core.bool hasPreview() => $_has(12);
  @$pb.TagNumber(16)
  void clearPreview() => $_clearField(16);
  @$pb.TagNumber(16)
  PreviewBatch ensurePreview() => $_ensure(12);

  @$pb.TagNumber(17)
  RuntimeSnapshot get snapshot => $_getN(13);
  @$pb.TagNumber(17)
  set snapshot(RuntimeSnapshot value) => $_setField(17, value);
  @$pb.TagNumber(17)
  $core.bool hasSnapshot() => $_has(13);
  @$pb.TagNumber(17)
  void clearSnapshot() => $_clearField(17);
  @$pb.TagNumber(17)
  RuntimeSnapshot ensureSnapshot() => $_ensure(13);

  @$pb.TagNumber(18)
  $core.List<$core.int> get adapterPayloadJson => $_getN(14);
  @$pb.TagNumber(18)
  set adapterPayloadJson($core.List<$core.int> value) => $_setBytes(14, value);
  @$pb.TagNumber(18)
  $core.bool hasAdapterPayloadJson() => $_has(14);
  @$pb.TagNumber(18)
  void clearAdapterPayloadJson() => $_clearField(18);
}

class StreamReady extends $pb.GeneratedMessage {
  factory StreamReady({
    $core.String? homeId,
    $fixnum.Int64? latestSequence,
    $core.int? reconnectAfterSeconds,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (latestSequence != null) result.latestSequence = latestSequence;
    if (reconnectAfterSeconds != null)
      result.reconnectAfterSeconds = reconnectAfterSeconds;
    return result;
  }

  StreamReady._();

  factory StreamReady.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory StreamReady.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'StreamReady',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..a<$fixnum.Int64>(
        2, _omitFieldNames ? '' : 'latestSequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aI(3, _omitFieldNames ? '' : 'reconnectAfterSeconds',
        fieldType: $pb.PbFieldType.OU3)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  StreamReady clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  StreamReady copyWith(void Function(StreamReady) updates) =>
      super.copyWith((message) => updates(message as StreamReady))
          as StreamReady;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static StreamReady create() => StreamReady._();
  @$core.override
  StreamReady createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static StreamReady getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<StreamReady>(create);
  static StreamReady? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get latestSequence => $_getI64(1);
  @$pb.TagNumber(2)
  set latestSequence($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasLatestSequence() => $_has(1);
  @$pb.TagNumber(2)
  void clearLatestSequence() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.int get reconnectAfterSeconds => $_getIZ(2);
  @$pb.TagNumber(3)
  set reconnectAfterSeconds($core.int value) => $_setUnsignedInt32(2, value);
  @$pb.TagNumber(3)
  $core.bool hasReconnectAfterSeconds() => $_has(2);
  @$pb.TagNumber(3)
  void clearReconnectAfterSeconds() => $_clearField(3);
}

class ResyncRequired extends $pb.GeneratedMessage {
  factory ResyncRequired({
    $core.String? homeId,
    $fixnum.Int64? expectedSequence,
    $fixnum.Int64? latestSequence,
    $core.String? reason,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (expectedSequence != null) result.expectedSequence = expectedSequence;
    if (latestSequence != null) result.latestSequence = latestSequence;
    if (reason != null) result.reason = reason;
    return result;
  }

  ResyncRequired._();

  factory ResyncRequired.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory ResyncRequired.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ResyncRequired',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..a<$fixnum.Int64>(
        2, _omitFieldNames ? '' : 'expectedSequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        3, _omitFieldNames ? '' : 'latestSequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOS(4, _omitFieldNames ? '' : 'reason')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ResyncRequired clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ResyncRequired copyWith(void Function(ResyncRequired) updates) =>
      super.copyWith((message) => updates(message as ResyncRequired))
          as ResyncRequired;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static ResyncRequired create() => ResyncRequired._();
  @$core.override
  ResyncRequired createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static ResyncRequired getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<ResyncRequired>(create);
  static ResyncRequired? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get expectedSequence => $_getI64(1);
  @$pb.TagNumber(2)
  set expectedSequence($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasExpectedSequence() => $_has(1);
  @$pb.TagNumber(2)
  void clearExpectedSequence() => $_clearField(2);

  @$pb.TagNumber(3)
  $fixnum.Int64 get latestSequence => $_getI64(2);
  @$pb.TagNumber(3)
  set latestSequence($fixnum.Int64 value) => $_setInt64(2, value);
  @$pb.TagNumber(3)
  $core.bool hasLatestSequence() => $_has(2);
  @$pb.TagNumber(3)
  void clearLatestSequence() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.String get reason => $_getSZ(3);
  @$pb.TagNumber(4)
  set reason($core.String value) => $_setString(3, value);
  @$pb.TagNumber(4)
  $core.bool hasReason() => $_has(3);
  @$pb.TagNumber(4)
  void clearReason() => $_clearField(4);
}

enum LiveEnvelope_Payload {
  runtimeSnapshot,
  runtimeEvent,
  ready,
  resyncRequired,
  notSet
}

class LiveEnvelope extends $pb.GeneratedMessage {
  factory LiveEnvelope({
    $core.String? homeId,
    $fixnum.Int64? sequence,
    RuntimeSnapshot? runtimeSnapshot,
    RuntimeEvent? runtimeEvent,
    StreamReady? ready,
    ResyncRequired? resyncRequired,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (sequence != null) result.sequence = sequence;
    if (runtimeSnapshot != null) result.runtimeSnapshot = runtimeSnapshot;
    if (runtimeEvent != null) result.runtimeEvent = runtimeEvent;
    if (ready != null) result.ready = ready;
    if (resyncRequired != null) result.resyncRequired = resyncRequired;
    return result;
  }

  LiveEnvelope._();

  factory LiveEnvelope.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory LiveEnvelope.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static const $core.Map<$core.int, LiveEnvelope_Payload>
      _LiveEnvelope_PayloadByTag = {
    10: LiveEnvelope_Payload.runtimeSnapshot,
    11: LiveEnvelope_Payload.runtimeEvent,
    12: LiveEnvelope_Payload.ready,
    13: LiveEnvelope_Payload.resyncRequired,
    0: LiveEnvelope_Payload.notSet
  };
  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'LiveEnvelope',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..oo(0, [10, 11, 12, 13])
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..a<$fixnum.Int64>(
        2, _omitFieldNames ? '' : 'sequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOM<RuntimeSnapshot>(10, _omitFieldNames ? '' : 'runtimeSnapshot',
        subBuilder: RuntimeSnapshot.create)
    ..aOM<RuntimeEvent>(11, _omitFieldNames ? '' : 'runtimeEvent',
        subBuilder: RuntimeEvent.create)
    ..aOM<StreamReady>(12, _omitFieldNames ? '' : 'ready',
        subBuilder: StreamReady.create)
    ..aOM<ResyncRequired>(13, _omitFieldNames ? '' : 'resyncRequired',
        subBuilder: ResyncRequired.create)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  LiveEnvelope clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  LiveEnvelope copyWith(void Function(LiveEnvelope) updates) =>
      super.copyWith((message) => updates(message as LiveEnvelope))
          as LiveEnvelope;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static LiveEnvelope create() => LiveEnvelope._();
  @$core.override
  LiveEnvelope createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static LiveEnvelope getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<LiveEnvelope>(create);
  static LiveEnvelope? _defaultInstance;

  @$pb.TagNumber(10)
  @$pb.TagNumber(11)
  @$pb.TagNumber(12)
  @$pb.TagNumber(13)
  LiveEnvelope_Payload whichPayload() =>
      _LiveEnvelope_PayloadByTag[$_whichOneof(0)]!;
  @$pb.TagNumber(10)
  @$pb.TagNumber(11)
  @$pb.TagNumber(12)
  @$pb.TagNumber(13)
  void clearPayload() => $_clearField($_whichOneof(0));

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get sequence => $_getI64(1);
  @$pb.TagNumber(2)
  set sequence($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasSequence() => $_has(1);
  @$pb.TagNumber(2)
  void clearSequence() => $_clearField(2);

  @$pb.TagNumber(10)
  RuntimeSnapshot get runtimeSnapshot => $_getN(2);
  @$pb.TagNumber(10)
  set runtimeSnapshot(RuntimeSnapshot value) => $_setField(10, value);
  @$pb.TagNumber(10)
  $core.bool hasRuntimeSnapshot() => $_has(2);
  @$pb.TagNumber(10)
  void clearRuntimeSnapshot() => $_clearField(10);
  @$pb.TagNumber(10)
  RuntimeSnapshot ensureRuntimeSnapshot() => $_ensure(2);

  @$pb.TagNumber(11)
  RuntimeEvent get runtimeEvent => $_getN(3);
  @$pb.TagNumber(11)
  set runtimeEvent(RuntimeEvent value) => $_setField(11, value);
  @$pb.TagNumber(11)
  $core.bool hasRuntimeEvent() => $_has(3);
  @$pb.TagNumber(11)
  void clearRuntimeEvent() => $_clearField(11);
  @$pb.TagNumber(11)
  RuntimeEvent ensureRuntimeEvent() => $_ensure(3);

  @$pb.TagNumber(12)
  StreamReady get ready => $_getN(4);
  @$pb.TagNumber(12)
  set ready(StreamReady value) => $_setField(12, value);
  @$pb.TagNumber(12)
  $core.bool hasReady() => $_has(4);
  @$pb.TagNumber(12)
  void clearReady() => $_clearField(12);
  @$pb.TagNumber(12)
  StreamReady ensureReady() => $_ensure(4);

  @$pb.TagNumber(13)
  ResyncRequired get resyncRequired => $_getN(5);
  @$pb.TagNumber(13)
  set resyncRequired(ResyncRequired value) => $_setField(13, value);
  @$pb.TagNumber(13)
  $core.bool hasResyncRequired() => $_has(5);
  @$pb.TagNumber(13)
  void clearResyncRequired() => $_clearField(13);
  @$pb.TagNumber(13)
  ResyncRequired ensureResyncRequired() => $_ensure(5);
}

class WorldSnapshotAvailable extends $pb.GeneratedMessage {
  factory WorldSnapshotAvailable({
    $core.String? homeId,
    $fixnum.Int64? worldRevision,
    $core.String? contentSha256,
    $core.String? downloadUrl,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (worldRevision != null) result.worldRevision = worldRevision;
    if (contentSha256 != null) result.contentSha256 = contentSha256;
    if (downloadUrl != null) result.downloadUrl = downloadUrl;
    return result;
  }

  WorldSnapshotAvailable._();

  factory WorldSnapshotAvailable.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory WorldSnapshotAvailable.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'WorldSnapshotAvailable',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..a<$fixnum.Int64>(
        2, _omitFieldNames ? '' : 'worldRevision', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOS(3, _omitFieldNames ? '' : 'contentSha256')
    ..aOS(4, _omitFieldNames ? '' : 'downloadUrl')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  WorldSnapshotAvailable clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  WorldSnapshotAvailable copyWith(
          void Function(WorldSnapshotAvailable) updates) =>
      super.copyWith((message) => updates(message as WorldSnapshotAvailable))
          as WorldSnapshotAvailable;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static WorldSnapshotAvailable create() => WorldSnapshotAvailable._();
  @$core.override
  WorldSnapshotAvailable createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static WorldSnapshotAvailable getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<WorldSnapshotAvailable>(create);
  static WorldSnapshotAvailable? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get worldRevision => $_getI64(1);
  @$pb.TagNumber(2)
  set worldRevision($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasWorldRevision() => $_has(1);
  @$pb.TagNumber(2)
  void clearWorldRevision() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get contentSha256 => $_getSZ(2);
  @$pb.TagNumber(3)
  set contentSha256($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasContentSha256() => $_has(2);
  @$pb.TagNumber(3)
  void clearContentSha256() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.String get downloadUrl => $_getSZ(3);
  @$pb.TagNumber(4)
  set downloadUrl($core.String value) => $_setString(3, value);
  @$pb.TagNumber(4)
  $core.bool hasDownloadUrl() => $_has(3);
  @$pb.TagNumber(4)
  void clearDownloadUrl() => $_clearField(4);
}

class PreviewVertex extends $pb.GeneratedMessage {
  factory PreviewVertex({
    $core.double? x,
    $core.double? y,
    $core.double? z,
    $core.int? rgba,
  }) {
    final result = create();
    if (x != null) result.x = x;
    if (y != null) result.y = y;
    if (z != null) result.z = z;
    if (rgba != null) result.rgba = rgba;
    return result;
  }

  PreviewVertex._();

  factory PreviewVertex.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory PreviewVertex.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'PreviewVertex',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aD(1, _omitFieldNames ? '' : 'x', fieldType: $pb.PbFieldType.OF)
    ..aD(2, _omitFieldNames ? '' : 'y', fieldType: $pb.PbFieldType.OF)
    ..aD(3, _omitFieldNames ? '' : 'z', fieldType: $pb.PbFieldType.OF)
    ..aI(4, _omitFieldNames ? '' : 'rgba', fieldType: $pb.PbFieldType.OF3)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  PreviewVertex clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  PreviewVertex copyWith(void Function(PreviewVertex) updates) =>
      super.copyWith((message) => updates(message as PreviewVertex))
          as PreviewVertex;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static PreviewVertex create() => PreviewVertex._();
  @$core.override
  PreviewVertex createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static PreviewVertex getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<PreviewVertex>(create);
  static PreviewVertex? _defaultInstance;

  @$pb.TagNumber(1)
  $core.double get x => $_getN(0);
  @$pb.TagNumber(1)
  set x($core.double value) => $_setFloat(0, value);
  @$pb.TagNumber(1)
  $core.bool hasX() => $_has(0);
  @$pb.TagNumber(1)
  void clearX() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.double get y => $_getN(1);
  @$pb.TagNumber(2)
  set y($core.double value) => $_setFloat(1, value);
  @$pb.TagNumber(2)
  $core.bool hasY() => $_has(1);
  @$pb.TagNumber(2)
  void clearY() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.double get z => $_getN(2);
  @$pb.TagNumber(3)
  set z($core.double value) => $_setFloat(2, value);
  @$pb.TagNumber(3)
  $core.bool hasZ() => $_has(2);
  @$pb.TagNumber(3)
  void clearZ() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.int get rgba => $_getIZ(3);
  @$pb.TagNumber(4)
  set rgba($core.int value) => $_setUnsignedInt32(3, value);
  @$pb.TagNumber(4)
  $core.bool hasRgba() => $_has(3);
  @$pb.TagNumber(4)
  void clearRgba() => $_clearField(4);
}

class ChunkKey extends $pb.GeneratedMessage {
  factory ChunkKey({
    $fixnum.Int64? x,
    $fixnum.Int64? y,
    $fixnum.Int64? z,
    $core.int? precision,
  }) {
    final result = create();
    if (x != null) result.x = x;
    if (y != null) result.y = y;
    if (z != null) result.z = z;
    if (precision != null) result.precision = precision;
    return result;
  }

  ChunkKey._();

  factory ChunkKey.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory ChunkKey.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'ChunkKey',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..a<$fixnum.Int64>(1, _omitFieldNames ? '' : 'x', $pb.PbFieldType.OS6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(2, _omitFieldNames ? '' : 'y', $pb.PbFieldType.OS6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(3, _omitFieldNames ? '' : 'z', $pb.PbFieldType.OS6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aI(4, _omitFieldNames ? '' : 'precision', fieldType: $pb.PbFieldType.OU3)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ChunkKey clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  ChunkKey copyWith(void Function(ChunkKey) updates) =>
      super.copyWith((message) => updates(message as ChunkKey)) as ChunkKey;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static ChunkKey create() => ChunkKey._();
  @$core.override
  ChunkKey createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static ChunkKey getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<ChunkKey>(create);
  static ChunkKey? _defaultInstance;

  @$pb.TagNumber(1)
  $fixnum.Int64 get x => $_getI64(0);
  @$pb.TagNumber(1)
  set x($fixnum.Int64 value) => $_setInt64(0, value);
  @$pb.TagNumber(1)
  $core.bool hasX() => $_has(0);
  @$pb.TagNumber(1)
  void clearX() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get y => $_getI64(1);
  @$pb.TagNumber(2)
  set y($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasY() => $_has(1);
  @$pb.TagNumber(2)
  void clearY() => $_clearField(2);

  @$pb.TagNumber(3)
  $fixnum.Int64 get z => $_getI64(2);
  @$pb.TagNumber(3)
  set z($fixnum.Int64 value) => $_setInt64(2, value);
  @$pb.TagNumber(3)
  $core.bool hasZ() => $_has(2);
  @$pb.TagNumber(3)
  void clearZ() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.int get precision => $_getIZ(3);
  @$pb.TagNumber(4)
  set precision($core.int value) => $_setUnsignedInt32(3, value);
  @$pb.TagNumber(4)
  $core.bool hasPrecision() => $_has(3);
  @$pb.TagNumber(4)
  void clearPrecision() => $_clearField(4);
}

class PreviewChunk extends $pb.GeneratedMessage {
  factory PreviewChunk({
    $fixnum.Int64? worldRevision,
    ChunkKey? chunk,
    $core.int? lod,
    $core.Iterable<PreviewVertex>? vertices,
    $core.Iterable<$core.int>? indices,
  }) {
    final result = create();
    if (worldRevision != null) result.worldRevision = worldRevision;
    if (chunk != null) result.chunk = chunk;
    if (lod != null) result.lod = lod;
    if (vertices != null) result.vertices.addAll(vertices);
    if (indices != null) result.indices.addAll(indices);
    return result;
  }

  PreviewChunk._();

  factory PreviewChunk.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory PreviewChunk.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'PreviewChunk',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..a<$fixnum.Int64>(
        1, _omitFieldNames ? '' : 'worldRevision', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOM<ChunkKey>(2, _omitFieldNames ? '' : 'chunk',
        subBuilder: ChunkKey.create)
    ..aI(3, _omitFieldNames ? '' : 'lod', fieldType: $pb.PbFieldType.OU3)
    ..pPM<PreviewVertex>(4, _omitFieldNames ? '' : 'vertices',
        subBuilder: PreviewVertex.create)
    ..p<$core.int>(5, _omitFieldNames ? '' : 'indices', $pb.PbFieldType.KU3)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  PreviewChunk clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  PreviewChunk copyWith(void Function(PreviewChunk) updates) =>
      super.copyWith((message) => updates(message as PreviewChunk))
          as PreviewChunk;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static PreviewChunk create() => PreviewChunk._();
  @$core.override
  PreviewChunk createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static PreviewChunk getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<PreviewChunk>(create);
  static PreviewChunk? _defaultInstance;

  @$pb.TagNumber(1)
  $fixnum.Int64 get worldRevision => $_getI64(0);
  @$pb.TagNumber(1)
  set worldRevision($fixnum.Int64 value) => $_setInt64(0, value);
  @$pb.TagNumber(1)
  $core.bool hasWorldRevision() => $_has(0);
  @$pb.TagNumber(1)
  void clearWorldRevision() => $_clearField(1);

  @$pb.TagNumber(2)
  ChunkKey get chunk => $_getN(1);
  @$pb.TagNumber(2)
  set chunk(ChunkKey value) => $_setField(2, value);
  @$pb.TagNumber(2)
  $core.bool hasChunk() => $_has(1);
  @$pb.TagNumber(2)
  void clearChunk() => $_clearField(2);
  @$pb.TagNumber(2)
  ChunkKey ensureChunk() => $_ensure(1);

  @$pb.TagNumber(3)
  $core.int get lod => $_getIZ(2);
  @$pb.TagNumber(3)
  set lod($core.int value) => $_setUnsignedInt32(2, value);
  @$pb.TagNumber(3)
  $core.bool hasLod() => $_has(2);
  @$pb.TagNumber(3)
  void clearLod() => $_clearField(3);

  @$pb.TagNumber(4)
  $pb.PbList<PreviewVertex> get vertices => $_getList(3);

  @$pb.TagNumber(5)
  $pb.PbList<$core.int> get indices => $_getList(4);
}

class PreviewBatch extends $pb.GeneratedMessage {
  factory PreviewBatch({
    $core.String? homeId,
    $fixnum.Int64? worldRevision,
    $core.String? batchId,
    $core.bool? begin,
    $core.Iterable<PreviewChunk>? chunks,
    $core.bool? complete,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (worldRevision != null) result.worldRevision = worldRevision;
    if (batchId != null) result.batchId = batchId;
    if (begin != null) result.begin = begin;
    if (chunks != null) result.chunks.addAll(chunks);
    if (complete != null) result.complete = complete;
    return result;
  }

  PreviewBatch._();

  factory PreviewBatch.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory PreviewBatch.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'PreviewBatch',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..a<$fixnum.Int64>(
        2, _omitFieldNames ? '' : 'worldRevision', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOS(3, _omitFieldNames ? '' : 'batchId')
    ..aOB(4, _omitFieldNames ? '' : 'begin')
    ..pPM<PreviewChunk>(5, _omitFieldNames ? '' : 'chunks',
        subBuilder: PreviewChunk.create)
    ..aOB(6, _omitFieldNames ? '' : 'complete')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  PreviewBatch clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  PreviewBatch copyWith(void Function(PreviewBatch) updates) =>
      super.copyWith((message) => updates(message as PreviewBatch))
          as PreviewBatch;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static PreviewBatch create() => PreviewBatch._();
  @$core.override
  PreviewBatch createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static PreviewBatch getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<PreviewBatch>(create);
  static PreviewBatch? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get worldRevision => $_getI64(1);
  @$pb.TagNumber(2)
  set worldRevision($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasWorldRevision() => $_has(1);
  @$pb.TagNumber(2)
  void clearWorldRevision() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get batchId => $_getSZ(2);
  @$pb.TagNumber(3)
  set batchId($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasBatchId() => $_has(2);
  @$pb.TagNumber(3)
  void clearBatchId() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.bool get begin => $_getBF(3);
  @$pb.TagNumber(4)
  set begin($core.bool value) => $_setBool(3, value);
  @$pb.TagNumber(4)
  $core.bool hasBegin() => $_has(3);
  @$pb.TagNumber(4)
  void clearBegin() => $_clearField(4);

  @$pb.TagNumber(5)
  $pb.PbList<PreviewChunk> get chunks => $_getList(4);

  @$pb.TagNumber(6)
  $core.bool get complete => $_getBF(5);
  @$pb.TagNumber(6)
  set complete($core.bool value) => $_setBool(5, value);
  @$pb.TagNumber(6)
  $core.bool hasComplete() => $_has(5);
  @$pb.TagNumber(6)
  void clearComplete() => $_clearField(6);
}

class OpenCaptureRequest extends $pb.GeneratedMessage {
  factory OpenCaptureRequest({
    $core.String? homeId,
    $core.String? captureId,
    $core.String? deviceId,
    $fixnum.Int64? expectedWorldRevision,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (captureId != null) result.captureId = captureId;
    if (deviceId != null) result.deviceId = deviceId;
    if (expectedWorldRevision != null)
      result.expectedWorldRevision = expectedWorldRevision;
    return result;
  }

  OpenCaptureRequest._();

  factory OpenCaptureRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory OpenCaptureRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'OpenCaptureRequest',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..aOS(2, _omitFieldNames ? '' : 'captureId')
    ..aOS(3, _omitFieldNames ? '' : 'deviceId')
    ..a<$fixnum.Int64>(
        4, _omitFieldNames ? '' : 'expectedWorldRevision', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  OpenCaptureRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  OpenCaptureRequest copyWith(void Function(OpenCaptureRequest) updates) =>
      super.copyWith((message) => updates(message as OpenCaptureRequest))
          as OpenCaptureRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static OpenCaptureRequest create() => OpenCaptureRequest._();
  @$core.override
  OpenCaptureRequest createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static OpenCaptureRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<OpenCaptureRequest>(create);
  static OpenCaptureRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get captureId => $_getSZ(1);
  @$pb.TagNumber(2)
  set captureId($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasCaptureId() => $_has(1);
  @$pb.TagNumber(2)
  void clearCaptureId() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get deviceId => $_getSZ(2);
  @$pb.TagNumber(3)
  set deviceId($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasDeviceId() => $_has(2);
  @$pb.TagNumber(3)
  void clearDeviceId() => $_clearField(3);

  @$pb.TagNumber(4)
  $fixnum.Int64 get expectedWorldRevision => $_getI64(3);
  @$pb.TagNumber(4)
  set expectedWorldRevision($fixnum.Int64 value) => $_setInt64(3, value);
  @$pb.TagNumber(4)
  $core.bool hasExpectedWorldRevision() => $_has(3);
  @$pb.TagNumber(4)
  void clearExpectedWorldRevision() => $_clearField(4);
}

class CaptureSession extends $pb.GeneratedMessage {
  factory CaptureSession({
    $core.String? homeId,
    $core.String? captureId,
    CaptureSessionState? state,
    $fixnum.Int64? nextSequence,
    $core.int? maximumPendingFrames,
    $core.int? maximumChunkBytes,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (captureId != null) result.captureId = captureId;
    if (state != null) result.state = state;
    if (nextSequence != null) result.nextSequence = nextSequence;
    if (maximumPendingFrames != null)
      result.maximumPendingFrames = maximumPendingFrames;
    if (maximumChunkBytes != null) result.maximumChunkBytes = maximumChunkBytes;
    return result;
  }

  CaptureSession._();

  factory CaptureSession.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory CaptureSession.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'CaptureSession',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..aOS(2, _omitFieldNames ? '' : 'captureId')
    ..aE<CaptureSessionState>(3, _omitFieldNames ? '' : 'state',
        enumValues: CaptureSessionState.values)
    ..a<$fixnum.Int64>(
        4, _omitFieldNames ? '' : 'nextSequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aI(5, _omitFieldNames ? '' : 'maximumPendingFrames',
        fieldType: $pb.PbFieldType.OU3)
    ..aI(6, _omitFieldNames ? '' : 'maximumChunkBytes',
        fieldType: $pb.PbFieldType.OU3)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  CaptureSession clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  CaptureSession copyWith(void Function(CaptureSession) updates) =>
      super.copyWith((message) => updates(message as CaptureSession))
          as CaptureSession;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static CaptureSession create() => CaptureSession._();
  @$core.override
  CaptureSession createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static CaptureSession getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<CaptureSession>(create);
  static CaptureSession? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get captureId => $_getSZ(1);
  @$pb.TagNumber(2)
  set captureId($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasCaptureId() => $_has(1);
  @$pb.TagNumber(2)
  void clearCaptureId() => $_clearField(2);

  @$pb.TagNumber(3)
  CaptureSessionState get state => $_getN(2);
  @$pb.TagNumber(3)
  set state(CaptureSessionState value) => $_setField(3, value);
  @$pb.TagNumber(3)
  $core.bool hasState() => $_has(2);
  @$pb.TagNumber(3)
  void clearState() => $_clearField(3);

  @$pb.TagNumber(4)
  $fixnum.Int64 get nextSequence => $_getI64(3);
  @$pb.TagNumber(4)
  set nextSequence($fixnum.Int64 value) => $_setInt64(3, value);
  @$pb.TagNumber(4)
  $core.bool hasNextSequence() => $_has(3);
  @$pb.TagNumber(4)
  void clearNextSequence() => $_clearField(4);

  @$pb.TagNumber(5)
  $core.int get maximumPendingFrames => $_getIZ(4);
  @$pb.TagNumber(5)
  set maximumPendingFrames($core.int value) => $_setUnsignedInt32(4, value);
  @$pb.TagNumber(5)
  $core.bool hasMaximumPendingFrames() => $_has(4);
  @$pb.TagNumber(5)
  void clearMaximumPendingFrames() => $_clearField(5);

  @$pb.TagNumber(6)
  $core.int get maximumChunkBytes => $_getIZ(5);
  @$pb.TagNumber(6)
  set maximumChunkBytes($core.int value) => $_setUnsignedInt32(5, value);
  @$pb.TagNumber(6)
  $core.bool hasMaximumChunkBytes() => $_has(5);
  @$pb.TagNumber(6)
  void clearMaximumChunkBytes() => $_clearField(6);
}

class CaptureFrameMetadata extends $pb.GeneratedMessage {
  factory CaptureFrameMetadata({
    $core.String? homeId,
    $core.String? captureId,
    $core.String? frameId,
    $fixnum.Int64? sequence,
    $fixnum.Int64? monotonicTimestampNs,
    CameraIntrinsics? intrinsics,
    Pose? worldPose,
    $core.bool? metricDepth,
    $fixnum.Int64? rgbBytes,
    $fixnum.Int64? depthBytes,
    $core.String? rgbSha256,
    $core.String? depthSha256,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (captureId != null) result.captureId = captureId;
    if (frameId != null) result.frameId = frameId;
    if (sequence != null) result.sequence = sequence;
    if (monotonicTimestampNs != null)
      result.monotonicTimestampNs = monotonicTimestampNs;
    if (intrinsics != null) result.intrinsics = intrinsics;
    if (worldPose != null) result.worldPose = worldPose;
    if (metricDepth != null) result.metricDepth = metricDepth;
    if (rgbBytes != null) result.rgbBytes = rgbBytes;
    if (depthBytes != null) result.depthBytes = depthBytes;
    if (rgbSha256 != null) result.rgbSha256 = rgbSha256;
    if (depthSha256 != null) result.depthSha256 = depthSha256;
    return result;
  }

  CaptureFrameMetadata._();

  factory CaptureFrameMetadata.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory CaptureFrameMetadata.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'CaptureFrameMetadata',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..aOS(2, _omitFieldNames ? '' : 'captureId')
    ..aOS(3, _omitFieldNames ? '' : 'frameId')
    ..a<$fixnum.Int64>(
        4, _omitFieldNames ? '' : 'sequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        5, _omitFieldNames ? '' : 'monotonicTimestampNs', $pb.PbFieldType.OS6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOM<CameraIntrinsics>(6, _omitFieldNames ? '' : 'intrinsics',
        subBuilder: CameraIntrinsics.create)
    ..aOM<Pose>(7, _omitFieldNames ? '' : 'worldPose', subBuilder: Pose.create)
    ..aOB(8, _omitFieldNames ? '' : 'metricDepth')
    ..a<$fixnum.Int64>(
        9, _omitFieldNames ? '' : 'rgbBytes', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        10, _omitFieldNames ? '' : 'depthBytes', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOS(11, _omitFieldNames ? '' : 'rgbSha256')
    ..aOS(12, _omitFieldNames ? '' : 'depthSha256')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  CaptureFrameMetadata clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  CaptureFrameMetadata copyWith(void Function(CaptureFrameMetadata) updates) =>
      super.copyWith((message) => updates(message as CaptureFrameMetadata))
          as CaptureFrameMetadata;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static CaptureFrameMetadata create() => CaptureFrameMetadata._();
  @$core.override
  CaptureFrameMetadata createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static CaptureFrameMetadata getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<CaptureFrameMetadata>(create);
  static CaptureFrameMetadata? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get captureId => $_getSZ(1);
  @$pb.TagNumber(2)
  set captureId($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasCaptureId() => $_has(1);
  @$pb.TagNumber(2)
  void clearCaptureId() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get frameId => $_getSZ(2);
  @$pb.TagNumber(3)
  set frameId($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasFrameId() => $_has(2);
  @$pb.TagNumber(3)
  void clearFrameId() => $_clearField(3);

  @$pb.TagNumber(4)
  $fixnum.Int64 get sequence => $_getI64(3);
  @$pb.TagNumber(4)
  set sequence($fixnum.Int64 value) => $_setInt64(3, value);
  @$pb.TagNumber(4)
  $core.bool hasSequence() => $_has(3);
  @$pb.TagNumber(4)
  void clearSequence() => $_clearField(4);

  @$pb.TagNumber(5)
  $fixnum.Int64 get monotonicTimestampNs => $_getI64(4);
  @$pb.TagNumber(5)
  set monotonicTimestampNs($fixnum.Int64 value) => $_setInt64(4, value);
  @$pb.TagNumber(5)
  $core.bool hasMonotonicTimestampNs() => $_has(4);
  @$pb.TagNumber(5)
  void clearMonotonicTimestampNs() => $_clearField(5);

  @$pb.TagNumber(6)
  CameraIntrinsics get intrinsics => $_getN(5);
  @$pb.TagNumber(6)
  set intrinsics(CameraIntrinsics value) => $_setField(6, value);
  @$pb.TagNumber(6)
  $core.bool hasIntrinsics() => $_has(5);
  @$pb.TagNumber(6)
  void clearIntrinsics() => $_clearField(6);
  @$pb.TagNumber(6)
  CameraIntrinsics ensureIntrinsics() => $_ensure(5);

  @$pb.TagNumber(7)
  Pose get worldPose => $_getN(6);
  @$pb.TagNumber(7)
  set worldPose(Pose value) => $_setField(7, value);
  @$pb.TagNumber(7)
  $core.bool hasWorldPose() => $_has(6);
  @$pb.TagNumber(7)
  void clearWorldPose() => $_clearField(7);
  @$pb.TagNumber(7)
  Pose ensureWorldPose() => $_ensure(6);

  @$pb.TagNumber(8)
  $core.bool get metricDepth => $_getBF(7);
  @$pb.TagNumber(8)
  set metricDepth($core.bool value) => $_setBool(7, value);
  @$pb.TagNumber(8)
  $core.bool hasMetricDepth() => $_has(7);
  @$pb.TagNumber(8)
  void clearMetricDepth() => $_clearField(8);

  @$pb.TagNumber(9)
  $fixnum.Int64 get rgbBytes => $_getI64(8);
  @$pb.TagNumber(9)
  set rgbBytes($fixnum.Int64 value) => $_setInt64(8, value);
  @$pb.TagNumber(9)
  $core.bool hasRgbBytes() => $_has(8);
  @$pb.TagNumber(9)
  void clearRgbBytes() => $_clearField(9);

  @$pb.TagNumber(10)
  $fixnum.Int64 get depthBytes => $_getI64(9);
  @$pb.TagNumber(10)
  set depthBytes($fixnum.Int64 value) => $_setInt64(9, value);
  @$pb.TagNumber(10)
  $core.bool hasDepthBytes() => $_has(9);
  @$pb.TagNumber(10)
  void clearDepthBytes() => $_clearField(10);

  @$pb.TagNumber(11)
  $core.String get rgbSha256 => $_getSZ(10);
  @$pb.TagNumber(11)
  set rgbSha256($core.String value) => $_setString(10, value);
  @$pb.TagNumber(11)
  $core.bool hasRgbSha256() => $_has(10);
  @$pb.TagNumber(11)
  void clearRgbSha256() => $_clearField(11);

  @$pb.TagNumber(12)
  $core.String get depthSha256 => $_getSZ(11);
  @$pb.TagNumber(12)
  set depthSha256($core.String value) => $_setString(11, value);
  @$pb.TagNumber(12)
  $core.bool hasDepthSha256() => $_has(11);
  @$pb.TagNumber(12)
  void clearDepthSha256() => $_clearField(12);
}

class CaptureFrameChunk extends $pb.GeneratedMessage {
  factory CaptureFrameChunk({
    $core.String? homeId,
    $core.String? captureId,
    $core.String? frameId,
    $fixnum.Int64? frameSequence,
    $core.int? chunkIndex,
    $core.List<$core.int>? payload,
    $core.String? sha256,
    $core.bool? finalChunk,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (captureId != null) result.captureId = captureId;
    if (frameId != null) result.frameId = frameId;
    if (frameSequence != null) result.frameSequence = frameSequence;
    if (chunkIndex != null) result.chunkIndex = chunkIndex;
    if (payload != null) result.payload = payload;
    if (sha256 != null) result.sha256 = sha256;
    if (finalChunk != null) result.finalChunk = finalChunk;
    return result;
  }

  CaptureFrameChunk._();

  factory CaptureFrameChunk.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory CaptureFrameChunk.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'CaptureFrameChunk',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..aOS(2, _omitFieldNames ? '' : 'captureId')
    ..aOS(3, _omitFieldNames ? '' : 'frameId')
    ..a<$fixnum.Int64>(
        4, _omitFieldNames ? '' : 'frameSequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aI(5, _omitFieldNames ? '' : 'chunkIndex', fieldType: $pb.PbFieldType.OU3)
    ..a<$core.List<$core.int>>(
        6, _omitFieldNames ? '' : 'payload', $pb.PbFieldType.OY)
    ..aOS(7, _omitFieldNames ? '' : 'sha256')
    ..aOB(8, _omitFieldNames ? '' : 'finalChunk')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  CaptureFrameChunk clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  CaptureFrameChunk copyWith(void Function(CaptureFrameChunk) updates) =>
      super.copyWith((message) => updates(message as CaptureFrameChunk))
          as CaptureFrameChunk;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static CaptureFrameChunk create() => CaptureFrameChunk._();
  @$core.override
  CaptureFrameChunk createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static CaptureFrameChunk getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<CaptureFrameChunk>(create);
  static CaptureFrameChunk? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get captureId => $_getSZ(1);
  @$pb.TagNumber(2)
  set captureId($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasCaptureId() => $_has(1);
  @$pb.TagNumber(2)
  void clearCaptureId() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get frameId => $_getSZ(2);
  @$pb.TagNumber(3)
  set frameId($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasFrameId() => $_has(2);
  @$pb.TagNumber(3)
  void clearFrameId() => $_clearField(3);

  @$pb.TagNumber(4)
  $fixnum.Int64 get frameSequence => $_getI64(3);
  @$pb.TagNumber(4)
  set frameSequence($fixnum.Int64 value) => $_setInt64(3, value);
  @$pb.TagNumber(4)
  $core.bool hasFrameSequence() => $_has(3);
  @$pb.TagNumber(4)
  void clearFrameSequence() => $_clearField(4);

  @$pb.TagNumber(5)
  $core.int get chunkIndex => $_getIZ(4);
  @$pb.TagNumber(5)
  set chunkIndex($core.int value) => $_setUnsignedInt32(4, value);
  @$pb.TagNumber(5)
  $core.bool hasChunkIndex() => $_has(4);
  @$pb.TagNumber(5)
  void clearChunkIndex() => $_clearField(5);

  @$pb.TagNumber(6)
  $core.List<$core.int> get payload => $_getN(5);
  @$pb.TagNumber(6)
  set payload($core.List<$core.int> value) => $_setBytes(5, value);
  @$pb.TagNumber(6)
  $core.bool hasPayload() => $_has(5);
  @$pb.TagNumber(6)
  void clearPayload() => $_clearField(6);

  @$pb.TagNumber(7)
  $core.String get sha256 => $_getSZ(6);
  @$pb.TagNumber(7)
  set sha256($core.String value) => $_setString(6, value);
  @$pb.TagNumber(7)
  $core.bool hasSha256() => $_has(6);
  @$pb.TagNumber(7)
  void clearSha256() => $_clearField(7);

  @$pb.TagNumber(8)
  $core.bool get finalChunk => $_getBF(7);
  @$pb.TagNumber(8)
  set finalChunk($core.bool value) => $_setBool(7, value);
  @$pb.TagNumber(8)
  $core.bool hasFinalChunk() => $_has(7);
  @$pb.TagNumber(8)
  void clearFinalChunk() => $_clearField(8);
}

class CaptureFrameAck extends $pb.GeneratedMessage {
  factory CaptureFrameAck({
    $core.String? homeId,
    $core.String? captureId,
    $core.String? frameId,
    $fixnum.Int64? frameSequence,
    $core.bool? accepted,
    $core.String? diagnostic,
    $core.Iterable<$core.String>? chunkSha256,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (captureId != null) result.captureId = captureId;
    if (frameId != null) result.frameId = frameId;
    if (frameSequence != null) result.frameSequence = frameSequence;
    if (accepted != null) result.accepted = accepted;
    if (diagnostic != null) result.diagnostic = diagnostic;
    if (chunkSha256 != null) result.chunkSha256.addAll(chunkSha256);
    return result;
  }

  CaptureFrameAck._();

  factory CaptureFrameAck.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory CaptureFrameAck.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'CaptureFrameAck',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..aOS(2, _omitFieldNames ? '' : 'captureId')
    ..aOS(3, _omitFieldNames ? '' : 'frameId')
    ..a<$fixnum.Int64>(
        4, _omitFieldNames ? '' : 'frameSequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOB(5, _omitFieldNames ? '' : 'accepted')
    ..aOS(6, _omitFieldNames ? '' : 'diagnostic')
    ..pPS(7, _omitFieldNames ? '' : 'chunkSha256')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  CaptureFrameAck clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  CaptureFrameAck copyWith(void Function(CaptureFrameAck) updates) =>
      super.copyWith((message) => updates(message as CaptureFrameAck))
          as CaptureFrameAck;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static CaptureFrameAck create() => CaptureFrameAck._();
  @$core.override
  CaptureFrameAck createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static CaptureFrameAck getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<CaptureFrameAck>(create);
  static CaptureFrameAck? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get captureId => $_getSZ(1);
  @$pb.TagNumber(2)
  set captureId($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasCaptureId() => $_has(1);
  @$pb.TagNumber(2)
  void clearCaptureId() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.String get frameId => $_getSZ(2);
  @$pb.TagNumber(3)
  set frameId($core.String value) => $_setString(2, value);
  @$pb.TagNumber(3)
  $core.bool hasFrameId() => $_has(2);
  @$pb.TagNumber(3)
  void clearFrameId() => $_clearField(3);

  @$pb.TagNumber(4)
  $fixnum.Int64 get frameSequence => $_getI64(3);
  @$pb.TagNumber(4)
  set frameSequence($fixnum.Int64 value) => $_setInt64(3, value);
  @$pb.TagNumber(4)
  $core.bool hasFrameSequence() => $_has(3);
  @$pb.TagNumber(4)
  void clearFrameSequence() => $_clearField(4);

  @$pb.TagNumber(5)
  $core.bool get accepted => $_getBF(4);
  @$pb.TagNumber(5)
  set accepted($core.bool value) => $_setBool(4, value);
  @$pb.TagNumber(5)
  $core.bool hasAccepted() => $_has(4);
  @$pb.TagNumber(5)
  void clearAccepted() => $_clearField(5);

  @$pb.TagNumber(6)
  $core.String get diagnostic => $_getSZ(5);
  @$pb.TagNumber(6)
  set diagnostic($core.String value) => $_setString(5, value);
  @$pb.TagNumber(6)
  $core.bool hasDiagnostic() => $_has(5);
  @$pb.TagNumber(6)
  void clearDiagnostic() => $_clearField(6);

  @$pb.TagNumber(7)
  $pb.PbList<$core.String> get chunkSha256 => $_getList(6);
}

class FinishCaptureRequest extends $pb.GeneratedMessage {
  factory FinishCaptureRequest({
    $core.String? homeId,
    $core.String? captureId,
    $fixnum.Int64? finalSequence,
    $core.bool? cancel,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (captureId != null) result.captureId = captureId;
    if (finalSequence != null) result.finalSequence = finalSequence;
    if (cancel != null) result.cancel = cancel;
    return result;
  }

  FinishCaptureRequest._();

  factory FinishCaptureRequest.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory FinishCaptureRequest.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'FinishCaptureRequest',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..aOS(2, _omitFieldNames ? '' : 'captureId')
    ..a<$fixnum.Int64>(
        3, _omitFieldNames ? '' : 'finalSequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOB(4, _omitFieldNames ? '' : 'cancel')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  FinishCaptureRequest clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  FinishCaptureRequest copyWith(void Function(FinishCaptureRequest) updates) =>
      super.copyWith((message) => updates(message as FinishCaptureRequest))
          as FinishCaptureRequest;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static FinishCaptureRequest create() => FinishCaptureRequest._();
  @$core.override
  FinishCaptureRequest createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static FinishCaptureRequest getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<FinishCaptureRequest>(create);
  static FinishCaptureRequest? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get captureId => $_getSZ(1);
  @$pb.TagNumber(2)
  set captureId($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasCaptureId() => $_has(1);
  @$pb.TagNumber(2)
  void clearCaptureId() => $_clearField(2);

  @$pb.TagNumber(3)
  $fixnum.Int64 get finalSequence => $_getI64(2);
  @$pb.TagNumber(3)
  set finalSequence($fixnum.Int64 value) => $_setInt64(2, value);
  @$pb.TagNumber(3)
  $core.bool hasFinalSequence() => $_has(2);
  @$pb.TagNumber(3)
  void clearFinalSequence() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.bool get cancel => $_getBF(3);
  @$pb.TagNumber(4)
  set cancel($core.bool value) => $_setBool(3, value);
  @$pb.TagNumber(4)
  $core.bool hasCancel() => $_has(3);
  @$pb.TagNumber(4)
  void clearCancel() => $_clearField(4);
}

class EdgeHello extends $pb.GeneratedMessage {
  factory EdgeHello({
    $core.String? edgeId,
    $core.String? version,
    $core.List<$core.int>? challengeSignature,
    $core.Iterable<$core.String>? cachedHomeIds,
    $fixnum.Int64? resumeAfterSequence,
    $core.Iterable<EdgeHomeResume>? homes,
    $core.int? protocolVersion,
  }) {
    final result = create();
    if (edgeId != null) result.edgeId = edgeId;
    if (version != null) result.version = version;
    if (challengeSignature != null)
      result.challengeSignature = challengeSignature;
    if (cachedHomeIds != null) result.cachedHomeIds.addAll(cachedHomeIds);
    if (resumeAfterSequence != null)
      result.resumeAfterSequence = resumeAfterSequence;
    if (homes != null) result.homes.addAll(homes);
    if (protocolVersion != null) result.protocolVersion = protocolVersion;
    return result;
  }

  EdgeHello._();

  factory EdgeHello.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory EdgeHello.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'EdgeHello',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'edgeId')
    ..aOS(2, _omitFieldNames ? '' : 'version')
    ..a<$core.List<$core.int>>(
        3, _omitFieldNames ? '' : 'challengeSignature', $pb.PbFieldType.OY)
    ..pPS(4, _omitFieldNames ? '' : 'cachedHomeIds')
    ..a<$fixnum.Int64>(
        5, _omitFieldNames ? '' : 'resumeAfterSequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..pPM<EdgeHomeResume>(6, _omitFieldNames ? '' : 'homes',
        subBuilder: EdgeHomeResume.create)
    ..aI(7, _omitFieldNames ? '' : 'protocolVersion',
        fieldType: $pb.PbFieldType.OU3)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeHello clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeHello copyWith(void Function(EdgeHello) updates) =>
      super.copyWith((message) => updates(message as EdgeHello)) as EdgeHello;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static EdgeHello create() => EdgeHello._();
  @$core.override
  EdgeHello createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static EdgeHello getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<EdgeHello>(create);
  static EdgeHello? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get edgeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set edgeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasEdgeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearEdgeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get version => $_getSZ(1);
  @$pb.TagNumber(2)
  set version($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasVersion() => $_has(1);
  @$pb.TagNumber(2)
  void clearVersion() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.List<$core.int> get challengeSignature => $_getN(2);
  @$pb.TagNumber(3)
  set challengeSignature($core.List<$core.int> value) => $_setBytes(2, value);
  @$pb.TagNumber(3)
  $core.bool hasChallengeSignature() => $_has(2);
  @$pb.TagNumber(3)
  void clearChallengeSignature() => $_clearField(3);

  @$pb.TagNumber(4)
  $pb.PbList<$core.String> get cachedHomeIds => $_getList(3);

  @$pb.TagNumber(5)
  $fixnum.Int64 get resumeAfterSequence => $_getI64(4);
  @$pb.TagNumber(5)
  set resumeAfterSequence($fixnum.Int64 value) => $_setInt64(4, value);
  @$pb.TagNumber(5)
  $core.bool hasResumeAfterSequence() => $_has(4);
  @$pb.TagNumber(5)
  void clearResumeAfterSequence() => $_clearField(5);

  @$pb.TagNumber(6)
  $pb.PbList<EdgeHomeResume> get homes => $_getList(5);

  @$pb.TagNumber(7)
  $core.int get protocolVersion => $_getIZ(6);
  @$pb.TagNumber(7)
  set protocolVersion($core.int value) => $_setUnsignedInt32(6, value);
  @$pb.TagNumber(7)
  $core.bool hasProtocolVersion() => $_has(6);
  @$pb.TagNumber(7)
  void clearProtocolVersion() => $_clearField(7);
}

class EdgeHomeResume extends $pb.GeneratedMessage {
  factory EdgeHomeResume({
    $core.String? homeId,
    $fixnum.Int64? eventSequence,
    $fixnum.Int64? worldRevision,
    $fixnum.Int64? configRevision,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (eventSequence != null) result.eventSequence = eventSequence;
    if (worldRevision != null) result.worldRevision = worldRevision;
    if (configRevision != null) result.configRevision = configRevision;
    return result;
  }

  EdgeHomeResume._();

  factory EdgeHomeResume.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory EdgeHomeResume.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'EdgeHomeResume',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..a<$fixnum.Int64>(
        2, _omitFieldNames ? '' : 'eventSequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        3, _omitFieldNames ? '' : 'worldRevision', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        4, _omitFieldNames ? '' : 'configRevision', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeHomeResume clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeHomeResume copyWith(void Function(EdgeHomeResume) updates) =>
      super.copyWith((message) => updates(message as EdgeHomeResume))
          as EdgeHomeResume;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static EdgeHomeResume create() => EdgeHomeResume._();
  @$core.override
  EdgeHomeResume createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static EdgeHomeResume getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<EdgeHomeResume>(create);
  static EdgeHomeResume? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get eventSequence => $_getI64(1);
  @$pb.TagNumber(2)
  set eventSequence($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasEventSequence() => $_has(1);
  @$pb.TagNumber(2)
  void clearEventSequence() => $_clearField(2);

  @$pb.TagNumber(3)
  $fixnum.Int64 get worldRevision => $_getI64(2);
  @$pb.TagNumber(3)
  set worldRevision($fixnum.Int64 value) => $_setInt64(2, value);
  @$pb.TagNumber(3)
  $core.bool hasWorldRevision() => $_has(2);
  @$pb.TagNumber(3)
  void clearWorldRevision() => $_clearField(3);

  @$pb.TagNumber(4)
  $fixnum.Int64 get configRevision => $_getI64(3);
  @$pb.TagNumber(4)
  set configRevision($fixnum.Int64 value) => $_setInt64(3, value);
  @$pb.TagNumber(4)
  $core.bool hasConfigRevision() => $_has(3);
  @$pb.TagNumber(4)
  void clearConfigRevision() => $_clearField(4);
}

class EdgeHomeExpectation extends $pb.GeneratedMessage {
  factory EdgeHomeExpectation({
    $core.String? homeId,
    $fixnum.Int64? expectedSequence,
    $fixnum.Int64? worldRevision,
    $fixnum.Int64? configRevision,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (expectedSequence != null) result.expectedSequence = expectedSequence;
    if (worldRevision != null) result.worldRevision = worldRevision;
    if (configRevision != null) result.configRevision = configRevision;
    return result;
  }

  EdgeHomeExpectation._();

  factory EdgeHomeExpectation.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory EdgeHomeExpectation.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'EdgeHomeExpectation',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..a<$fixnum.Int64>(
        2, _omitFieldNames ? '' : 'expectedSequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        3, _omitFieldNames ? '' : 'worldRevision', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        4, _omitFieldNames ? '' : 'configRevision', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeHomeExpectation clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeHomeExpectation copyWith(void Function(EdgeHomeExpectation) updates) =>
      super.copyWith((message) => updates(message as EdgeHomeExpectation))
          as EdgeHomeExpectation;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static EdgeHomeExpectation create() => EdgeHomeExpectation._();
  @$core.override
  EdgeHomeExpectation createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static EdgeHomeExpectation getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<EdgeHomeExpectation>(create);
  static EdgeHomeExpectation? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get expectedSequence => $_getI64(1);
  @$pb.TagNumber(2)
  set expectedSequence($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasExpectedSequence() => $_has(1);
  @$pb.TagNumber(2)
  void clearExpectedSequence() => $_clearField(2);

  @$pb.TagNumber(3)
  $fixnum.Int64 get worldRevision => $_getI64(2);
  @$pb.TagNumber(3)
  set worldRevision($fixnum.Int64 value) => $_setInt64(2, value);
  @$pb.TagNumber(3)
  $core.bool hasWorldRevision() => $_has(2);
  @$pb.TagNumber(3)
  void clearWorldRevision() => $_clearField(3);

  @$pb.TagNumber(4)
  $fixnum.Int64 get configRevision => $_getI64(3);
  @$pb.TagNumber(4)
  set configRevision($fixnum.Int64 value) => $_setInt64(3, value);
  @$pb.TagNumber(4)
  $core.bool hasConfigRevision() => $_has(3);
  @$pb.TagNumber(4)
  void clearConfigRevision() => $_clearField(4);
}

class EdgeReady extends $pb.GeneratedMessage {
  factory EdgeReady({
    $core.String? edgeId,
    $core.int? leaseSeconds,
    $core.Iterable<EdgeHomeExpectation>? homes,
  }) {
    final result = create();
    if (edgeId != null) result.edgeId = edgeId;
    if (leaseSeconds != null) result.leaseSeconds = leaseSeconds;
    if (homes != null) result.homes.addAll(homes);
    return result;
  }

  EdgeReady._();

  factory EdgeReady.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory EdgeReady.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'EdgeReady',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'edgeId')
    ..aI(2, _omitFieldNames ? '' : 'leaseSeconds',
        fieldType: $pb.PbFieldType.OU3)
    ..pPM<EdgeHomeExpectation>(3, _omitFieldNames ? '' : 'homes',
        subBuilder: EdgeHomeExpectation.create)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeReady clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeReady copyWith(void Function(EdgeReady) updates) =>
      super.copyWith((message) => updates(message as EdgeReady)) as EdgeReady;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static EdgeReady create() => EdgeReady._();
  @$core.override
  EdgeReady createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static EdgeReady getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<EdgeReady>(create);
  static EdgeReady? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get edgeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set edgeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasEdgeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearEdgeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.int get leaseSeconds => $_getIZ(1);
  @$pb.TagNumber(2)
  set leaseSeconds($core.int value) => $_setUnsignedInt32(1, value);
  @$pb.TagNumber(2)
  $core.bool hasLeaseSeconds() => $_has(1);
  @$pb.TagNumber(2)
  void clearLeaseSeconds() => $_clearField(2);

  @$pb.TagNumber(3)
  $pb.PbList<EdgeHomeExpectation> get homes => $_getList(2);
}

class EdgeCommand extends $pb.GeneratedMessage {
  factory EdgeCommand({
    $core.String? homeId,
    $core.String? idempotencyKey,
    $fixnum.Int64? expectedConfigRevision,
    $core.String? action,
    $core.List<$core.int>? payloadJson,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (idempotencyKey != null) result.idempotencyKey = idempotencyKey;
    if (expectedConfigRevision != null)
      result.expectedConfigRevision = expectedConfigRevision;
    if (action != null) result.action = action;
    if (payloadJson != null) result.payloadJson = payloadJson;
    return result;
  }

  EdgeCommand._();

  factory EdgeCommand.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory EdgeCommand.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'EdgeCommand',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..aOS(2, _omitFieldNames ? '' : 'idempotencyKey')
    ..a<$fixnum.Int64>(
        3, _omitFieldNames ? '' : 'expectedConfigRevision', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOS(4, _omitFieldNames ? '' : 'action')
    ..a<$core.List<$core.int>>(
        5, _omitFieldNames ? '' : 'payloadJson', $pb.PbFieldType.OY)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeCommand clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeCommand copyWith(void Function(EdgeCommand) updates) =>
      super.copyWith((message) => updates(message as EdgeCommand))
          as EdgeCommand;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static EdgeCommand create() => EdgeCommand._();
  @$core.override
  EdgeCommand createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static EdgeCommand getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<EdgeCommand>(create);
  static EdgeCommand? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get idempotencyKey => $_getSZ(1);
  @$pb.TagNumber(2)
  set idempotencyKey($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasIdempotencyKey() => $_has(1);
  @$pb.TagNumber(2)
  void clearIdempotencyKey() => $_clearField(2);

  @$pb.TagNumber(3)
  $fixnum.Int64 get expectedConfigRevision => $_getI64(2);
  @$pb.TagNumber(3)
  set expectedConfigRevision($fixnum.Int64 value) => $_setInt64(2, value);
  @$pb.TagNumber(3)
  $core.bool hasExpectedConfigRevision() => $_has(2);
  @$pb.TagNumber(3)
  void clearExpectedConfigRevision() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.String get action => $_getSZ(3);
  @$pb.TagNumber(4)
  set action($core.String value) => $_setString(3, value);
  @$pb.TagNumber(4)
  $core.bool hasAction() => $_has(3);
  @$pb.TagNumber(4)
  void clearAction() => $_clearField(4);

  @$pb.TagNumber(5)
  $core.List<$core.int> get payloadJson => $_getN(4);
  @$pb.TagNumber(5)
  set payloadJson($core.List<$core.int> value) => $_setBytes(4, value);
  @$pb.TagNumber(5)
  $core.bool hasPayloadJson() => $_has(4);
  @$pb.TagNumber(5)
  void clearPayloadJson() => $_clearField(5);
}

class EdgeCommandResult extends $pb.GeneratedMessage {
  factory EdgeCommandResult({
    $core.String? homeId,
    $core.String? idempotencyKey,
    $core.bool? ok,
    $core.List<$core.int>? resultJson,
    $core.String? errorCode,
    $core.String? errorMessage,
    $fixnum.Int64? configRevision,
    $fixnum.Int64? eventSequence,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (idempotencyKey != null) result.idempotencyKey = idempotencyKey;
    if (ok != null) result.ok = ok;
    if (resultJson != null) result.resultJson = resultJson;
    if (errorCode != null) result.errorCode = errorCode;
    if (errorMessage != null) result.errorMessage = errorMessage;
    if (configRevision != null) result.configRevision = configRevision;
    if (eventSequence != null) result.eventSequence = eventSequence;
    return result;
  }

  EdgeCommandResult._();

  factory EdgeCommandResult.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory EdgeCommandResult.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'EdgeCommandResult',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..aOS(2, _omitFieldNames ? '' : 'idempotencyKey')
    ..aOB(3, _omitFieldNames ? '' : 'ok')
    ..a<$core.List<$core.int>>(
        4, _omitFieldNames ? '' : 'resultJson', $pb.PbFieldType.OY)
    ..aOS(5, _omitFieldNames ? '' : 'errorCode')
    ..aOS(6, _omitFieldNames ? '' : 'errorMessage')
    ..a<$fixnum.Int64>(
        7, _omitFieldNames ? '' : 'configRevision', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        8, _omitFieldNames ? '' : 'eventSequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeCommandResult clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeCommandResult copyWith(void Function(EdgeCommandResult) updates) =>
      super.copyWith((message) => updates(message as EdgeCommandResult))
          as EdgeCommandResult;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static EdgeCommandResult create() => EdgeCommandResult._();
  @$core.override
  EdgeCommandResult createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static EdgeCommandResult getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<EdgeCommandResult>(create);
  static EdgeCommandResult? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get idempotencyKey => $_getSZ(1);
  @$pb.TagNumber(2)
  set idempotencyKey($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasIdempotencyKey() => $_has(1);
  @$pb.TagNumber(2)
  void clearIdempotencyKey() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.bool get ok => $_getBF(2);
  @$pb.TagNumber(3)
  set ok($core.bool value) => $_setBool(2, value);
  @$pb.TagNumber(3)
  $core.bool hasOk() => $_has(2);
  @$pb.TagNumber(3)
  void clearOk() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.List<$core.int> get resultJson => $_getN(3);
  @$pb.TagNumber(4)
  set resultJson($core.List<$core.int> value) => $_setBytes(3, value);
  @$pb.TagNumber(4)
  $core.bool hasResultJson() => $_has(3);
  @$pb.TagNumber(4)
  void clearResultJson() => $_clearField(4);

  @$pb.TagNumber(5)
  $core.String get errorCode => $_getSZ(4);
  @$pb.TagNumber(5)
  set errorCode($core.String value) => $_setString(4, value);
  @$pb.TagNumber(5)
  $core.bool hasErrorCode() => $_has(4);
  @$pb.TagNumber(5)
  void clearErrorCode() => $_clearField(5);

  @$pb.TagNumber(6)
  $core.String get errorMessage => $_getSZ(5);
  @$pb.TagNumber(6)
  set errorMessage($core.String value) => $_setString(5, value);
  @$pb.TagNumber(6)
  $core.bool hasErrorMessage() => $_has(5);
  @$pb.TagNumber(6)
  void clearErrorMessage() => $_clearField(6);

  @$pb.TagNumber(7)
  $fixnum.Int64 get configRevision => $_getI64(6);
  @$pb.TagNumber(7)
  set configRevision($fixnum.Int64 value) => $_setInt64(6, value);
  @$pb.TagNumber(7)
  $core.bool hasConfigRevision() => $_has(6);
  @$pb.TagNumber(7)
  void clearConfigRevision() => $_clearField(7);

  @$pb.TagNumber(8)
  $fixnum.Int64 get eventSequence => $_getI64(7);
  @$pb.TagNumber(8)
  set eventSequence($fixnum.Int64 value) => $_setInt64(7, value);
  @$pb.TagNumber(8)
  $core.bool hasEventSequence() => $_has(7);
  @$pb.TagNumber(8)
  void clearEventSequence() => $_clearField(8);
}

class EdgeOutboxAck extends $pb.GeneratedMessage {
  factory EdgeOutboxAck({
    $core.Iterable<$fixnum.Int64>? outboxIds,
  }) {
    final result = create();
    if (outboxIds != null) result.outboxIds.addAll(outboxIds);
    return result;
  }

  EdgeOutboxAck._();

  factory EdgeOutboxAck.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory EdgeOutboxAck.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'EdgeOutboxAck',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..p<$fixnum.Int64>(
        1, _omitFieldNames ? '' : 'outboxIds', $pb.PbFieldType.KU6)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeOutboxAck clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeOutboxAck copyWith(void Function(EdgeOutboxAck) updates) =>
      super.copyWith((message) => updates(message as EdgeOutboxAck))
          as EdgeOutboxAck;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static EdgeOutboxAck create() => EdgeOutboxAck._();
  @$core.override
  EdgeOutboxAck createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static EdgeOutboxAck getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<EdgeOutboxAck>(create);
  static EdgeOutboxAck? _defaultInstance;

  @$pb.TagNumber(1)
  $pb.PbList<$fixnum.Int64> get outboxIds => $_getList(0);
}

class EdgeResyncRequired extends $pb.GeneratedMessage {
  factory EdgeResyncRequired({
    $core.String? homeId,
    $fixnum.Int64? expectedSequence,
    $fixnum.Int64? worldRevision,
    $fixnum.Int64? configRevision,
    $core.String? reason,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (expectedSequence != null) result.expectedSequence = expectedSequence;
    if (worldRevision != null) result.worldRevision = worldRevision;
    if (configRevision != null) result.configRevision = configRevision;
    if (reason != null) result.reason = reason;
    return result;
  }

  EdgeResyncRequired._();

  factory EdgeResyncRequired.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory EdgeResyncRequired.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'EdgeResyncRequired',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..a<$fixnum.Int64>(
        2, _omitFieldNames ? '' : 'expectedSequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        3, _omitFieldNames ? '' : 'worldRevision', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..a<$fixnum.Int64>(
        4, _omitFieldNames ? '' : 'configRevision', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOS(5, _omitFieldNames ? '' : 'reason')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeResyncRequired clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeResyncRequired copyWith(void Function(EdgeResyncRequired) updates) =>
      super.copyWith((message) => updates(message as EdgeResyncRequired))
          as EdgeResyncRequired;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static EdgeResyncRequired create() => EdgeResyncRequired._();
  @$core.override
  EdgeResyncRequired createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static EdgeResyncRequired getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<EdgeResyncRequired>(create);
  static EdgeResyncRequired? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get expectedSequence => $_getI64(1);
  @$pb.TagNumber(2)
  set expectedSequence($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasExpectedSequence() => $_has(1);
  @$pb.TagNumber(2)
  void clearExpectedSequence() => $_clearField(2);

  @$pb.TagNumber(3)
  $fixnum.Int64 get worldRevision => $_getI64(2);
  @$pb.TagNumber(3)
  set worldRevision($fixnum.Int64 value) => $_setInt64(2, value);
  @$pb.TagNumber(3)
  $core.bool hasWorldRevision() => $_has(2);
  @$pb.TagNumber(3)
  void clearWorldRevision() => $_clearField(3);

  @$pb.TagNumber(4)
  $fixnum.Int64 get configRevision => $_getI64(3);
  @$pb.TagNumber(4)
  set configRevision($fixnum.Int64 value) => $_setInt64(3, value);
  @$pb.TagNumber(4)
  $core.bool hasConfigRevision() => $_has(3);
  @$pb.TagNumber(4)
  void clearConfigRevision() => $_clearField(4);

  @$pb.TagNumber(5)
  $core.String get reason => $_getSZ(4);
  @$pb.TagNumber(5)
  set reason($core.String value) => $_setString(4, value);
  @$pb.TagNumber(5)
  $core.bool hasReason() => $_has(4);
  @$pb.TagNumber(5)
  void clearReason() => $_clearField(5);
}

class EdgeLeaseRevoked extends $pb.GeneratedMessage {
  factory EdgeLeaseRevoked({
    $core.String? homeId,
    $core.String? reason,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (reason != null) result.reason = reason;
    return result;
  }

  EdgeLeaseRevoked._();

  factory EdgeLeaseRevoked.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory EdgeLeaseRevoked.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'EdgeLeaseRevoked',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..aOS(2, _omitFieldNames ? '' : 'reason')
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeLeaseRevoked clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeLeaseRevoked copyWith(void Function(EdgeLeaseRevoked) updates) =>
      super.copyWith((message) => updates(message as EdgeLeaseRevoked))
          as EdgeLeaseRevoked;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static EdgeLeaseRevoked create() => EdgeLeaseRevoked._();
  @$core.override
  EdgeLeaseRevoked createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static EdgeLeaseRevoked getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<EdgeLeaseRevoked>(create);
  static EdgeLeaseRevoked? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get reason => $_getSZ(1);
  @$pb.TagNumber(2)
  set reason($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasReason() => $_has(1);
  @$pb.TagNumber(2)
  void clearReason() => $_clearField(2);
}

class EdgeError extends $pb.GeneratedMessage {
  factory EdgeError({
    $core.String? code,
    $core.String? message,
    $core.bool? retryable,
    $core.String? homeId,
    $fixnum.Int64? expectedSequence,
  }) {
    final result = create();
    if (code != null) result.code = code;
    if (message != null) result.message = message;
    if (retryable != null) result.retryable = retryable;
    if (homeId != null) result.homeId = homeId;
    if (expectedSequence != null) result.expectedSequence = expectedSequence;
    return result;
  }

  EdgeError._();

  factory EdgeError.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory EdgeError.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'EdgeError',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'code')
    ..aOS(2, _omitFieldNames ? '' : 'message')
    ..aOB(3, _omitFieldNames ? '' : 'retryable')
    ..aOS(4, _omitFieldNames ? '' : 'homeId')
    ..a<$fixnum.Int64>(
        5, _omitFieldNames ? '' : 'expectedSequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeError clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeError copyWith(void Function(EdgeError) updates) =>
      super.copyWith((message) => updates(message as EdgeError)) as EdgeError;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static EdgeError create() => EdgeError._();
  @$core.override
  EdgeError createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static EdgeError getDefault() =>
      _defaultInstance ??= $pb.GeneratedMessage.$_defaultFor<EdgeError>(create);
  static EdgeError? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get code => $_getSZ(0);
  @$pb.TagNumber(1)
  set code($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasCode() => $_has(0);
  @$pb.TagNumber(1)
  void clearCode() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get message => $_getSZ(1);
  @$pb.TagNumber(2)
  set message($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasMessage() => $_has(1);
  @$pb.TagNumber(2)
  void clearMessage() => $_clearField(2);

  @$pb.TagNumber(3)
  $core.bool get retryable => $_getBF(2);
  @$pb.TagNumber(3)
  set retryable($core.bool value) => $_setBool(2, value);
  @$pb.TagNumber(3)
  $core.bool hasRetryable() => $_has(2);
  @$pb.TagNumber(3)
  void clearRetryable() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.String get homeId => $_getSZ(3);
  @$pb.TagNumber(4)
  set homeId($core.String value) => $_setString(3, value);
  @$pb.TagNumber(4)
  $core.bool hasHomeId() => $_has(3);
  @$pb.TagNumber(4)
  void clearHomeId() => $_clearField(4);

  @$pb.TagNumber(5)
  $fixnum.Int64 get expectedSequence => $_getI64(4);
  @$pb.TagNumber(5)
  set expectedSequence($fixnum.Int64 value) => $_setInt64(4, value);
  @$pb.TagNumber(5)
  $core.bool hasExpectedSequence() => $_has(4);
  @$pb.TagNumber(5)
  void clearExpectedSequence() => $_clearField(5);
}

class RuntimeSnapshotAck extends $pb.GeneratedMessage {
  factory RuntimeSnapshotAck({
    $core.String? homeId,
    $fixnum.Int64? eventSequence,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (eventSequence != null) result.eventSequence = eventSequence;
    return result;
  }

  RuntimeSnapshotAck._();

  factory RuntimeSnapshotAck.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory RuntimeSnapshotAck.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'RuntimeSnapshotAck',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..a<$fixnum.Int64>(
        2, _omitFieldNames ? '' : 'eventSequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  RuntimeSnapshotAck clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  RuntimeSnapshotAck copyWith(void Function(RuntimeSnapshotAck) updates) =>
      super.copyWith((message) => updates(message as RuntimeSnapshotAck))
          as RuntimeSnapshotAck;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static RuntimeSnapshotAck create() => RuntimeSnapshotAck._();
  @$core.override
  RuntimeSnapshotAck createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static RuntimeSnapshotAck getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<RuntimeSnapshotAck>(create);
  static RuntimeSnapshotAck? _defaultInstance;

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $fixnum.Int64 get eventSequence => $_getI64(1);
  @$pb.TagNumber(2)
  set eventSequence($fixnum.Int64 value) => $_setInt64(1, value);
  @$pb.TagNumber(2)
  $core.bool hasEventSequence() => $_has(1);
  @$pb.TagNumber(2)
  void clearEventSequence() => $_clearField(2);
}

enum EdgeEnvelope_Payload {
  hello,
  runtimeSnapshot,
  runtimeEvent,
  frameAck,
  worldSnapshot,
  ready,
  command,
  commandResult,
  outboxAck,
  resyncRequired,
  leaseRevoked,
  error,
  runtimeSnapshotAck,
  notSet
}

class EdgeEnvelope extends $pb.GeneratedMessage {
  factory EdgeEnvelope({
    $core.String? homeId,
    $core.String? edgeId,
    $fixnum.Int64? sequence,
    $core.String? idempotencyKey,
    $fixnum.Int64? outboxId,
    EdgeHello? hello,
    RuntimeSnapshot? runtimeSnapshot,
    RuntimeEvent? runtimeEvent,
    CaptureFrameAck? frameAck,
    WorldSnapshotAvailable? worldSnapshot,
    EdgeReady? ready,
    EdgeCommand? command,
    EdgeCommandResult? commandResult,
    EdgeOutboxAck? outboxAck,
    EdgeResyncRequired? resyncRequired,
    EdgeLeaseRevoked? leaseRevoked,
    EdgeError? error,
    RuntimeSnapshotAck? runtimeSnapshotAck,
  }) {
    final result = create();
    if (homeId != null) result.homeId = homeId;
    if (edgeId != null) result.edgeId = edgeId;
    if (sequence != null) result.sequence = sequence;
    if (idempotencyKey != null) result.idempotencyKey = idempotencyKey;
    if (outboxId != null) result.outboxId = outboxId;
    if (hello != null) result.hello = hello;
    if (runtimeSnapshot != null) result.runtimeSnapshot = runtimeSnapshot;
    if (runtimeEvent != null) result.runtimeEvent = runtimeEvent;
    if (frameAck != null) result.frameAck = frameAck;
    if (worldSnapshot != null) result.worldSnapshot = worldSnapshot;
    if (ready != null) result.ready = ready;
    if (command != null) result.command = command;
    if (commandResult != null) result.commandResult = commandResult;
    if (outboxAck != null) result.outboxAck = outboxAck;
    if (resyncRequired != null) result.resyncRequired = resyncRequired;
    if (leaseRevoked != null) result.leaseRevoked = leaseRevoked;
    if (error != null) result.error = error;
    if (runtimeSnapshotAck != null)
      result.runtimeSnapshotAck = runtimeSnapshotAck;
    return result;
  }

  EdgeEnvelope._();

  factory EdgeEnvelope.fromBuffer($core.List<$core.int> data,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromBuffer(data, registry);
  factory EdgeEnvelope.fromJson($core.String json,
          [$pb.ExtensionRegistry registry = $pb.ExtensionRegistry.EMPTY]) =>
      create()..mergeFromJson(json, registry);

  static const $core.Map<$core.int, EdgeEnvelope_Payload>
      _EdgeEnvelope_PayloadByTag = {
    10: EdgeEnvelope_Payload.hello,
    11: EdgeEnvelope_Payload.runtimeSnapshot,
    12: EdgeEnvelope_Payload.runtimeEvent,
    13: EdgeEnvelope_Payload.frameAck,
    14: EdgeEnvelope_Payload.worldSnapshot,
    15: EdgeEnvelope_Payload.ready,
    16: EdgeEnvelope_Payload.command,
    17: EdgeEnvelope_Payload.commandResult,
    18: EdgeEnvelope_Payload.outboxAck,
    19: EdgeEnvelope_Payload.resyncRequired,
    20: EdgeEnvelope_Payload.leaseRevoked,
    21: EdgeEnvelope_Payload.error,
    22: EdgeEnvelope_Payload.runtimeSnapshotAck,
    0: EdgeEnvelope_Payload.notSet
  };
  static final $pb.BuilderInfo _i = $pb.BuilderInfo(
      _omitMessageNames ? '' : 'EdgeEnvelope',
      package:
          const $pb.PackageName(_omitMessageNames ? '' : 'lumen.protocol.v2'),
      createEmptyInstance: create)
    ..oo(0, [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22])
    ..aOS(1, _omitFieldNames ? '' : 'homeId')
    ..aOS(2, _omitFieldNames ? '' : 'edgeId')
    ..a<$fixnum.Int64>(
        3, _omitFieldNames ? '' : 'sequence', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOS(4, _omitFieldNames ? '' : 'idempotencyKey')
    ..a<$fixnum.Int64>(
        5, _omitFieldNames ? '' : 'outboxId', $pb.PbFieldType.OU6,
        defaultOrMaker: $fixnum.Int64.ZERO)
    ..aOM<EdgeHello>(10, _omitFieldNames ? '' : 'hello',
        subBuilder: EdgeHello.create)
    ..aOM<RuntimeSnapshot>(11, _omitFieldNames ? '' : 'runtimeSnapshot',
        subBuilder: RuntimeSnapshot.create)
    ..aOM<RuntimeEvent>(12, _omitFieldNames ? '' : 'runtimeEvent',
        subBuilder: RuntimeEvent.create)
    ..aOM<CaptureFrameAck>(13, _omitFieldNames ? '' : 'frameAck',
        subBuilder: CaptureFrameAck.create)
    ..aOM<WorldSnapshotAvailable>(14, _omitFieldNames ? '' : 'worldSnapshot',
        subBuilder: WorldSnapshotAvailable.create)
    ..aOM<EdgeReady>(15, _omitFieldNames ? '' : 'ready',
        subBuilder: EdgeReady.create)
    ..aOM<EdgeCommand>(16, _omitFieldNames ? '' : 'command',
        subBuilder: EdgeCommand.create)
    ..aOM<EdgeCommandResult>(17, _omitFieldNames ? '' : 'commandResult',
        subBuilder: EdgeCommandResult.create)
    ..aOM<EdgeOutboxAck>(18, _omitFieldNames ? '' : 'outboxAck',
        subBuilder: EdgeOutboxAck.create)
    ..aOM<EdgeResyncRequired>(19, _omitFieldNames ? '' : 'resyncRequired',
        subBuilder: EdgeResyncRequired.create)
    ..aOM<EdgeLeaseRevoked>(20, _omitFieldNames ? '' : 'leaseRevoked',
        subBuilder: EdgeLeaseRevoked.create)
    ..aOM<EdgeError>(21, _omitFieldNames ? '' : 'error',
        subBuilder: EdgeError.create)
    ..aOM<RuntimeSnapshotAck>(22, _omitFieldNames ? '' : 'runtimeSnapshotAck',
        subBuilder: RuntimeSnapshotAck.create)
    ..hasRequiredFields = false;

  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeEnvelope clone() => deepCopy();
  @$core.Deprecated('See https://github.com/google/protobuf.dart/issues/998.')
  EdgeEnvelope copyWith(void Function(EdgeEnvelope) updates) =>
      super.copyWith((message) => updates(message as EdgeEnvelope))
          as EdgeEnvelope;

  @$core.override
  $pb.BuilderInfo get info_ => _i;

  @$core.pragma('dart2js:noInline')
  static EdgeEnvelope create() => EdgeEnvelope._();
  @$core.override
  EdgeEnvelope createEmptyInstance() => create();
  @$core.pragma('dart2js:noInline')
  static EdgeEnvelope getDefault() => _defaultInstance ??=
      $pb.GeneratedMessage.$_defaultFor<EdgeEnvelope>(create);
  static EdgeEnvelope? _defaultInstance;

  @$pb.TagNumber(10)
  @$pb.TagNumber(11)
  @$pb.TagNumber(12)
  @$pb.TagNumber(13)
  @$pb.TagNumber(14)
  @$pb.TagNumber(15)
  @$pb.TagNumber(16)
  @$pb.TagNumber(17)
  @$pb.TagNumber(18)
  @$pb.TagNumber(19)
  @$pb.TagNumber(20)
  @$pb.TagNumber(21)
  @$pb.TagNumber(22)
  EdgeEnvelope_Payload whichPayload() =>
      _EdgeEnvelope_PayloadByTag[$_whichOneof(0)]!;
  @$pb.TagNumber(10)
  @$pb.TagNumber(11)
  @$pb.TagNumber(12)
  @$pb.TagNumber(13)
  @$pb.TagNumber(14)
  @$pb.TagNumber(15)
  @$pb.TagNumber(16)
  @$pb.TagNumber(17)
  @$pb.TagNumber(18)
  @$pb.TagNumber(19)
  @$pb.TagNumber(20)
  @$pb.TagNumber(21)
  @$pb.TagNumber(22)
  void clearPayload() => $_clearField($_whichOneof(0));

  @$pb.TagNumber(1)
  $core.String get homeId => $_getSZ(0);
  @$pb.TagNumber(1)
  set homeId($core.String value) => $_setString(0, value);
  @$pb.TagNumber(1)
  $core.bool hasHomeId() => $_has(0);
  @$pb.TagNumber(1)
  void clearHomeId() => $_clearField(1);

  @$pb.TagNumber(2)
  $core.String get edgeId => $_getSZ(1);
  @$pb.TagNumber(2)
  set edgeId($core.String value) => $_setString(1, value);
  @$pb.TagNumber(2)
  $core.bool hasEdgeId() => $_has(1);
  @$pb.TagNumber(2)
  void clearEdgeId() => $_clearField(2);

  @$pb.TagNumber(3)
  $fixnum.Int64 get sequence => $_getI64(2);
  @$pb.TagNumber(3)
  set sequence($fixnum.Int64 value) => $_setInt64(2, value);
  @$pb.TagNumber(3)
  $core.bool hasSequence() => $_has(2);
  @$pb.TagNumber(3)
  void clearSequence() => $_clearField(3);

  @$pb.TagNumber(4)
  $core.String get idempotencyKey => $_getSZ(3);
  @$pb.TagNumber(4)
  set idempotencyKey($core.String value) => $_setString(3, value);
  @$pb.TagNumber(4)
  $core.bool hasIdempotencyKey() => $_has(3);
  @$pb.TagNumber(4)
  void clearIdempotencyKey() => $_clearField(4);

  @$pb.TagNumber(5)
  $fixnum.Int64 get outboxId => $_getI64(4);
  @$pb.TagNumber(5)
  set outboxId($fixnum.Int64 value) => $_setInt64(4, value);
  @$pb.TagNumber(5)
  $core.bool hasOutboxId() => $_has(4);
  @$pb.TagNumber(5)
  void clearOutboxId() => $_clearField(5);

  @$pb.TagNumber(10)
  EdgeHello get hello => $_getN(5);
  @$pb.TagNumber(10)
  set hello(EdgeHello value) => $_setField(10, value);
  @$pb.TagNumber(10)
  $core.bool hasHello() => $_has(5);
  @$pb.TagNumber(10)
  void clearHello() => $_clearField(10);
  @$pb.TagNumber(10)
  EdgeHello ensureHello() => $_ensure(5);

  @$pb.TagNumber(11)
  RuntimeSnapshot get runtimeSnapshot => $_getN(6);
  @$pb.TagNumber(11)
  set runtimeSnapshot(RuntimeSnapshot value) => $_setField(11, value);
  @$pb.TagNumber(11)
  $core.bool hasRuntimeSnapshot() => $_has(6);
  @$pb.TagNumber(11)
  void clearRuntimeSnapshot() => $_clearField(11);
  @$pb.TagNumber(11)
  RuntimeSnapshot ensureRuntimeSnapshot() => $_ensure(6);

  @$pb.TagNumber(12)
  RuntimeEvent get runtimeEvent => $_getN(7);
  @$pb.TagNumber(12)
  set runtimeEvent(RuntimeEvent value) => $_setField(12, value);
  @$pb.TagNumber(12)
  $core.bool hasRuntimeEvent() => $_has(7);
  @$pb.TagNumber(12)
  void clearRuntimeEvent() => $_clearField(12);
  @$pb.TagNumber(12)
  RuntimeEvent ensureRuntimeEvent() => $_ensure(7);

  @$pb.TagNumber(13)
  CaptureFrameAck get frameAck => $_getN(8);
  @$pb.TagNumber(13)
  set frameAck(CaptureFrameAck value) => $_setField(13, value);
  @$pb.TagNumber(13)
  $core.bool hasFrameAck() => $_has(8);
  @$pb.TagNumber(13)
  void clearFrameAck() => $_clearField(13);
  @$pb.TagNumber(13)
  CaptureFrameAck ensureFrameAck() => $_ensure(8);

  @$pb.TagNumber(14)
  WorldSnapshotAvailable get worldSnapshot => $_getN(9);
  @$pb.TagNumber(14)
  set worldSnapshot(WorldSnapshotAvailable value) => $_setField(14, value);
  @$pb.TagNumber(14)
  $core.bool hasWorldSnapshot() => $_has(9);
  @$pb.TagNumber(14)
  void clearWorldSnapshot() => $_clearField(14);
  @$pb.TagNumber(14)
  WorldSnapshotAvailable ensureWorldSnapshot() => $_ensure(9);

  @$pb.TagNumber(15)
  EdgeReady get ready => $_getN(10);
  @$pb.TagNumber(15)
  set ready(EdgeReady value) => $_setField(15, value);
  @$pb.TagNumber(15)
  $core.bool hasReady() => $_has(10);
  @$pb.TagNumber(15)
  void clearReady() => $_clearField(15);
  @$pb.TagNumber(15)
  EdgeReady ensureReady() => $_ensure(10);

  @$pb.TagNumber(16)
  EdgeCommand get command => $_getN(11);
  @$pb.TagNumber(16)
  set command(EdgeCommand value) => $_setField(16, value);
  @$pb.TagNumber(16)
  $core.bool hasCommand() => $_has(11);
  @$pb.TagNumber(16)
  void clearCommand() => $_clearField(16);
  @$pb.TagNumber(16)
  EdgeCommand ensureCommand() => $_ensure(11);

  @$pb.TagNumber(17)
  EdgeCommandResult get commandResult => $_getN(12);
  @$pb.TagNumber(17)
  set commandResult(EdgeCommandResult value) => $_setField(17, value);
  @$pb.TagNumber(17)
  $core.bool hasCommandResult() => $_has(12);
  @$pb.TagNumber(17)
  void clearCommandResult() => $_clearField(17);
  @$pb.TagNumber(17)
  EdgeCommandResult ensureCommandResult() => $_ensure(12);

  @$pb.TagNumber(18)
  EdgeOutboxAck get outboxAck => $_getN(13);
  @$pb.TagNumber(18)
  set outboxAck(EdgeOutboxAck value) => $_setField(18, value);
  @$pb.TagNumber(18)
  $core.bool hasOutboxAck() => $_has(13);
  @$pb.TagNumber(18)
  void clearOutboxAck() => $_clearField(18);
  @$pb.TagNumber(18)
  EdgeOutboxAck ensureOutboxAck() => $_ensure(13);

  @$pb.TagNumber(19)
  EdgeResyncRequired get resyncRequired => $_getN(14);
  @$pb.TagNumber(19)
  set resyncRequired(EdgeResyncRequired value) => $_setField(19, value);
  @$pb.TagNumber(19)
  $core.bool hasResyncRequired() => $_has(14);
  @$pb.TagNumber(19)
  void clearResyncRequired() => $_clearField(19);
  @$pb.TagNumber(19)
  EdgeResyncRequired ensureResyncRequired() => $_ensure(14);

  @$pb.TagNumber(20)
  EdgeLeaseRevoked get leaseRevoked => $_getN(15);
  @$pb.TagNumber(20)
  set leaseRevoked(EdgeLeaseRevoked value) => $_setField(20, value);
  @$pb.TagNumber(20)
  $core.bool hasLeaseRevoked() => $_has(15);
  @$pb.TagNumber(20)
  void clearLeaseRevoked() => $_clearField(20);
  @$pb.TagNumber(20)
  EdgeLeaseRevoked ensureLeaseRevoked() => $_ensure(15);

  @$pb.TagNumber(21)
  EdgeError get error => $_getN(16);
  @$pb.TagNumber(21)
  set error(EdgeError value) => $_setField(21, value);
  @$pb.TagNumber(21)
  $core.bool hasError() => $_has(16);
  @$pb.TagNumber(21)
  void clearError() => $_clearField(21);
  @$pb.TagNumber(21)
  EdgeError ensureError() => $_ensure(16);

  @$pb.TagNumber(22)
  RuntimeSnapshotAck get runtimeSnapshotAck => $_getN(17);
  @$pb.TagNumber(22)
  set runtimeSnapshotAck(RuntimeSnapshotAck value) => $_setField(22, value);
  @$pb.TagNumber(22)
  $core.bool hasRuntimeSnapshotAck() => $_has(17);
  @$pb.TagNumber(22)
  void clearRuntimeSnapshotAck() => $_clearField(22);
  @$pb.TagNumber(22)
  RuntimeSnapshotAck ensureRuntimeSnapshotAck() => $_ensure(17);
}

const $core.bool _omitFieldNames =
    $core.bool.fromEnvironment('protobuf.omit_field_names');
const $core.bool _omitMessageNames =
    $core.bool.fromEnvironment('protobuf.omit_message_names');
