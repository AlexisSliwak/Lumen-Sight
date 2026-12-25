package dev.lumensight.mobile

import android.content.Intent
import android.net.Uri
import androidx.activity.result.contract.ActivityResultContracts
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel
import kotlin.concurrent.thread

internal class PhoneActions(private val activity: MainActivity) {
    private var pending: Pair<String, MethodChannel.Result>? = null
    private val picker = activity.registerForActivityResult(
        ActivityResultContracts.CreateDocument("application/json")
    ) { uri ->
        val (data, result) = pending ?: return@registerForActivityResult
        pending = null
        if (uri == null) {
            result.success(false)
        } else {
            thread(name = "account-export") {
                val saved = runCatching {
                    require(uri.scheme == "content")
                    checkNotNull(activity.contentResolver.openOutputStream(uri, "wt")).use {
                        it.write(data.toByteArray(Charsets.UTF_8))
                    }
                }
                activity.runOnUiThread {
                    if (saved.isSuccess) result.success(true)
                    else result.error("export", "Check free space and choose a writable location.", null)
                }
            }
        }
    }

    fun register(messenger: BinaryMessenger) {
        MethodChannel(messenger, "dev.lumensight/application").setMethodCallHandler { call, result ->
            try {
                val argument = call.arguments as? String ?: throw IllegalArgumentException()
                when (call.method) {
                    "open" -> {
                        val uri = Uri.parse(argument)
                        require(uri.scheme == "https" && uri.encodedAuthority in setOf("github.com", "play.google.com"))
                        activity.startActivity(Intent(Intent.ACTION_VIEW, uri))
                        result.success(true)
                    }
                    "save" -> {
                        if (pending != null) {
                            result.error("busy", "Finish the previous export first.", null)
                            return@setMethodCallHandler
                        }
                        pending = argument to result
                        picker.launch("LumenSight-account.json")
                    }
                    else -> result.notImplemented()
                }
            } catch (_: Exception) {
                if (pending?.second === result) pending = null
                result.error("unavailable", "Open a browser or choose another save location.", null)
            }
        }
    }
}
