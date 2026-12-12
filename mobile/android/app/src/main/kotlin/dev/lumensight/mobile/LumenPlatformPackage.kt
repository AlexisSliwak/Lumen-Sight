package dev.lumensight.mobile

import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider

class LumenPlatformPackage : BaseReactPackage() {
    override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? =
        if (name == LumenPlatformModule.NAME) LumenPlatformModule(reactContext) else null
    override fun getReactModuleInfoProvider() = ReactModuleInfoProvider {
        mapOf(LumenPlatformModule.NAME to ReactModuleInfo(
            LumenPlatformModule.NAME, LumenPlatformModule.NAME, false, false, false, true
        ))
    }
}
