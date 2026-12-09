package dev.sk2andy.materialbrowser

import android.app.Application
import dev.sk2andy.materialbrowser.browser.guest.GuestBubbleGate
import dev.sk2andy.materialbrowser.browser.systemwebview.GuestBubbleWebView
import dev.sk2andy.materialbrowser.browser.guest.GuestBubbleRules
import dev.sk2andy.materialbrowser.data.AppLogging
import dev.sk2andy.materialbrowser.data.UserScriptRepository
import dev.sk2andy.materialbrowser.browser.userscript.UserScriptParser
import dev.sk2andy.materialbrowser.browser.userscript.UserScriptParseResult
import dev.sk2andy.materialbrowser.data.sync.MozillaSyncRepository
import dev.sk2andy.materialbrowser.browser.integration.devicesearch.DeviceSearchIndexer

class CandyApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        if (getProcessName() == packageName + GuestBubbleRules.GUEST_PROCESS_SUFFIX) {
            GuestBubbleWebView.initializeProcessDirectory()
        }
        GuestBubbleGate.install(this)
        if (getProcessName() == packageName) {
            AppLogging.initialize(this)
            MozillaSyncRepository.install(this)
            DeviceSearchIndexer.install(this)
            installBuiltInVideoEngine()
        }
    }

    private fun installBuiltInVideoEngine() {
        val repository = UserScriptRepository.get(this)
        val current = repository.load()
        if (current.any { script -> script.id == BUILT_IN_VIDEO_ENGINE_ID }) return
        val source = runCatching {
            assets.open(BUILT_IN_VIDEO_ENGINE_ASSET).bufferedReader(Charsets.UTF_8).use { it.readText() }
        }.getOrElse { error ->
            android.util.Log.e(TAG, "Built-in video engine asset could not be loaded", error)
            return
        }
        val parsed = UserScriptParser.parse(
            id = BUILT_IN_VIDEO_ENGINE_ID,
            source = source,
            enabled = true,
            updatedAtMillis = System.currentTimeMillis(),
        )
        val script = (parsed as? UserScriptParseResult.Accepted)?.script ?: run {
            android.util.Log.e(TAG, "Built-in video engine metadata was rejected: $parsed")
            return
        }
        repository.save(current + script) { saved ->
            if (!saved) android.util.Log.e(TAG, "Built-in video engine could not be saved")
        }
        if (!repository.flush()) {
            android.util.Log.e(TAG, "Built-in video engine save did not complete")
        }
    }

    private companion object {
        const val TAG = "CandyApplication"
        const val BUILT_IN_VIDEO_ENGINE_ID = "ibrahim-uve-v14-9"
        const val BUILT_IN_VIDEO_ENGINE_ASSET = "userscripts/ibrahim-universal-video-engine-v14_9.user.js"
    }
}
