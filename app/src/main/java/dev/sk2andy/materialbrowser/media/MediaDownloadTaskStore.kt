package dev.sk2andy.materialbrowser.media

import android.content.Context
import org.json.JSONObject

internal data class MediaDownloadTaskMeta(
    val taskKey: String,
    val url: String,
    val preset: String,
    val playlist: Boolean,
    val aria2: Boolean,
)

internal object MediaDownloadTaskStore {
    private const val PREFS = "ibrahim_media_task_index"

    fun put(context: Context, id: String, item: MediaDownloadTaskMeta) {
        val json = JSONObject()
            .put("taskKey", item.taskKey)
            .put("url", item.url)
            .put("preset", item.preset)
            .put("playlist", item.playlist)
            .put("aria2", item.aria2)
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit().putString(id, json.toString()).apply()
    }

    fun get(context: Context, id: String): MediaDownloadTaskMeta? {
        val raw = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getString(id, null) ?: return null
        return runCatching {
            val json = JSONObject(raw)
            MediaDownloadTaskMeta(
                taskKey = json.optString("taskKey", id),
                url = json.optString("url"),
                preset = json.optString("preset", "data"),
                playlist = json.optBoolean("playlist", false),
                aria2 = json.optBoolean("aria2", true),
            )
        }.getOrNull()
    }
}
