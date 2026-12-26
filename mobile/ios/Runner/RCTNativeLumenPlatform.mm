#import "RCTNativeLumenPlatform.h"

// Runner-Swift.h also declares the capture and application delegates.
#import <ARKit/ARKit.h>
#import <AVFoundation/AVFoundation.h>
#import <React_RCTAppDelegate/RCTDefaultReactNativeFactoryDelegate.h>
#import "Runner-Swift.h"

@implementation RCTNativeLumenPlatform {
  LumenPlatform *_platform;
}
+ (NSString *)moduleName { return @"LumenPlatform"; }
+ (BOOL)requiresMainQueueSetup { return YES; }
- (instancetype)init {
  if ((self = [super init])) {
    _platform = [LumenPlatform new];
    __weak RCTNativeLumenPlatform *weakSelf = self;
    _platform.eventHandler = ^(NSString *event) { [weakSelf emitIfReady:event]; };
  }
  return self;
}
- (void)invoke:(NSString *)operation argumentsJson:(NSString *)argumentsJson
       resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_platform invoke:operation argumentsJson:argumentsJson
    resolve:^(NSString *value) { resolve(value); }
    reject:^(NSString *code, NSString *message) { reject(code, message, nil); }];
}
- (void)emitIfReady:(NSString *)event {
  if (_eventEmitterCallback) { [self emitOnCaptureEvent:event]; }
}
- (void)invalidate { [_platform invalidate]; }
- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:
    (const facebook::react::ObjCTurboModule::InitParams &)params {
  return std::make_shared<facebook::react::NativeLumenPlatformSpecJSI>(params);
}
@end
