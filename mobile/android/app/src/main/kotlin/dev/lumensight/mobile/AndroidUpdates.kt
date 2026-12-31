package dev.lumensight.mobile

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.common.LifecycleState
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONObject

private const val UPDATE_STATUS = "lumensight.update.status"
private const val SESSION = "session"
private const val OUTCOME = "outcome"

@Suppress("DEPRECATION")
private fun PackageInfo.identity(): ApkIdentity {
    val modern = Build.VERSION.SDK_INT >= 28
    val certificate = if (modern) signingInfo?.apkContentsSigners else signatures
    val code = if (modern) longVersionCode else versionCode.toLong()
    val digest = MessageDigest.getInstance("SHA-256").digest(requireNotNull(certificate).single().toByteArray())
    val format = applicationInfo?.metaData?.getInt("dev.lumensight.mobile.DATA_FORMAT") ?: 0
    return ApkIdentity(packageName, requireNotNull(versionName), code, digest.hexDigest(), format)
}

internal class AndroidUpdates(private val context: ReactApplicationContext) {
    private val active = AtomicReference<ApkTransfer?>()
    private val status get() = context.getSharedPreferences(UPDATE_STATUS, Context.MODE_PRIVATE)
    private val installer get() = context.packageManager.packageInstaller

    fun cancel() { active.get()?.cancel() }

    private fun foreground(): MainActivity? = (context.currentActivity as? MainActivity)?.takeIf {
        context.lifecycleState == LifecycleState.RESUMED && !it.isFinishing &&
            !it.isDestroyed && it.capturePlugin?.busyForUpdate != true
    }

    fun invoke(operation: String, args: JSONObject, result: PlatformResult) {
        if (BuildConfig.DIRECT_SIGNER.isEmpty()) { result.notImplemented(); return }
        if (operation == "update.cancel") { cancel(); result.success(null); return }
        if (operation == "update.permission") {
            UiThreadUtil.runOnUiThread {
                try {
                    requireNotNull(foreground()).startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + context.packageName)))
                    result.success(null)
                } catch (_: Exception) { result.error("update_permission", "Open Android settings for this app.", null) }
            }
            return
        }
        val task = ApkTransfer()
        if (!active.compareAndSet(null, task)) {
            result.error("update_busy", "Finish the current update first.", null)
            return
        }
        // At most one update thread. Never block camera acknowledgements, storage or account requests.
        kotlin.concurrent.thread(name = "LumenSight update") {
            try {
                when (operation) {
                    "update.status" -> {
                        val outcome = status.getString(OUTCOME, null)
                        if (outcome != null) status.edit().remove(OUTCOME).apply()
                        result.success(outcome ?: if (pending()) "pending" else "idle")
                    }
                    "update.cached", "update.download", "update.install" -> {
                        val offer = ApkOffer(args.getString("version"), args.getLong("versionCode"),
                            args.getLong("bytes"), args.getString("sha256"))
                        val file = File(context.cacheDir, offer.fileName)
                        if (operation == "update.cached") {
                            result.success(if (task.cached(offer, file)) "ready" else "missing")
                        } else if (pending()) result.success("pending")
                        else if (operation == "update.download") {
                            val temp = File.createTempFile("update-", ".apk", context.cacheDir)
                            try {
                                task.download(offer, temp)
                                verifyIdentity(offer, temp)
                                task.checkActive()
                                Files.move(temp.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE,
                                    StandardCopyOption.REPLACE_EXISTING)
                                result.success("ready")
                            } finally { temp.delete() }
                        } else if (!context.packageManager.canRequestPackageInstalls()) {
                            result.success("permission")
                        } else {
                            result.success(if (install(task, offer, file)) "pending" else "postponed")
                        }
                    }
                    else -> result.notImplemented()
                }
            } catch (_: Exception) {
                if (operation == "update.install" && task.cancelled) result.success("postponed")
                else result.error("update_failed", "Could not verify or install this package.", null)
            } finally { active.compareAndSet(task, null) }
        }
    }

    private fun pending(): Boolean {
        val id = status.getInt(SESSION, -1)
        return id >= 0 && installer.getSessionInfo(id) != null
    }

    @Suppress("DEPRECATION")
    private fun verifyIdentity(offer: ApkOffer, file: File) {
        val pm = context.packageManager
        val flags = PackageManager.GET_META_DATA or
            (if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES)
        val installed = pm.getPackageInfo(context.packageName, flags)
        val candidate = requireNotNull(pm.getPackageArchiveInfo(file.path, flags))
        offer.validate(installed.identity(), candidate.identity(), BuildConfig.DIRECT_SIGNER)
    }

    private fun install(task: ApkTransfer, offer: ApkOffer, file: File): Boolean {
        require(file.isFile && file.length() == offer.size)
        verifyIdentity(offer, file)
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(context.packageName)
            setSize(offer.size)
            if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED)
        }
        val id = installer.createSession(params)
        var committed = false
        try {
            installer.openSession(id).use { session ->
                session.openWrite("base.apk", 0, offer.size).use { output ->
                    file.inputStream().use { task.copyVerified(offer, it, output) }
                    session.fsync(output)
                }
                val receiver = Intent(context, UpdateReceiver::class.java)
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or
                    (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
                val callback = PendingIntent.getBroadcast(context, id, receiver, flags)
                check(status.edit().putInt(SESSION, id).remove(OUTCOME).commit())
                val ready = java.util.concurrent.FutureTask {
                    // Once committed, only Android can report the outcome. A late
                    // pause must not turn that handoff into another install attempt.
                    if (task.cancelled || foreground() == null) return@FutureTask false
                    session.commit(callback.intentSender)
                    true
                }
                UiThreadUtil.runOnUiThread(ready)
                committed = ready.get()
            }
            return committed
        } finally {
            if (!committed) {
                status.edit().remove(SESSION).apply()
                installer.abandonSession(id)
            }
        }
    }
}

/** Only the explicit PackageInstaller callback can reach this non-exported receiver. */
class UpdateReceiver : BroadcastReceiver() {
    @Suppress("DEPRECATION")
    override fun onReceive(context: Context, intent: Intent) {
        val status = context.getSharedPreferences(UPDATE_STATUS, Context.MODE_PRIVATE)
        val id = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1)
        if (id < 0 || status.getInt(SESSION, -1) != id) return
        val result = when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                try {
                    val confirmation = requireNotNull(intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT))
                    context.startActivity(confirmation.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    return
                } catch (_: Exception) {
                    runCatching { context.packageManager.packageInstaller.abandonSession(id) }
                    "failed"
                }
            }
            PackageInstaller.STATUS_SUCCESS -> "installed"
            PackageInstaller.STATUS_FAILURE_ABORTED -> "cancelled"
            else -> "failed"
        }
        status.edit().remove(SESSION).putString(OUTCOME, result).apply()
    }
}
