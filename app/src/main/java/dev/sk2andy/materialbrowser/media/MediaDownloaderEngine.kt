package dev.sk2andy.materialbrowser.media

import android.content.Context
import android.os.Environment
import com.yausername.aria2c.Aria2c
import com.yausername.ffmpeg.FFmpeg
import com.yausername.youtubedl_android.YoutubeDL
import com.yausername.youtubedl_android.YoutubeDLRequest
import com.yausername.youtubedl_android.mapper.VideoInfo
import java.io.File
import java.net.URI
import java.util.concurrent.atomic.AtomicBoolean

internal enum class MediaDownloadPreset(val id: String, val label: String, val selector: String, val preferAv1: Boolean) {
    DataSaver("data", "موفر الإنترنت · AV1 حتى 720p", "bv*[vcodec^=av01][height<=720]+ba/b[height<=720]/best[height<=720]/best", true),
    Balanced("balanced", "متوازن · حتى 720p", "bv*[height<=720]+ba/b[height<=720]/best", false),
    Best("best", "أفضل جودة متاحة", "bv*+ba/b", false),
    Mp4("mp4", "توافق أعلى · MP4", "bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/best", false);

    companion object {
        fun fromId(id: String?): MediaDownloadPreset = entries.firstOrNull { it.id == id } ?: DataSaver
    }
}

internal data class MediaInspection(
    val title: String,
    val uploader: String,
    val durationSeconds: Int,
    val formatCount: Int,
    val formats: List<String>,
)

internal object MediaDownloaderEngine {
    private val initialized = AtomicBoolean(false)
    @Volatile private var aria2Ready = false

    @Synchronized
    fun initialize(context: Context) {
        if (initialized.get()) return
        YoutubeDL.getInstance().init(context.applicationContext)
        FFmpeg.getInstance().init(context.applicationContext)
        aria2Ready = runCatching { Aria2c.getInstance().init(context.applicationContext); true }.getOrDefault(false)
        initialized.set(true)
    }

    fun inspect(context: Context, url: String): MediaInspection {
        initialize(context)
        require(isHttpUrl(url)) { "أدخل رابط فيديو يبدأ بـ https:// أو http://" }
        val info: VideoInfo = YoutubeDL.getInstance().getInfo(
            YoutubeDLRequest(url).addOption("--no-warnings").addOption("--no-playlist"),
        )
        val formats = info.formats.orEmpty()
            .filter { !it.formatId.isNullOrBlank() }
            .sortedWith(compareByDescending<com.yausername.youtubedl_android.mapper.VideoFormat> {
                it.vcodec?.startsWith("av01", ignoreCase = true) == true
            }.thenByDescending { it.height }.thenByDescending { it.tbr })
            .take(40)
            .map { format ->
                val codec = format.vcodec?.takeUnless { it == "none" } ?: "audio"
                val audio = format.acodec?.takeUnless { it == "none" }
                buildString {
                    append(format.formatId)
                    append(" · ")
                    append(format.height.takeIf { it > 0 }?.let { "${it}p" } ?: format.ext.orEmpty())
                    append(" · ")
                    append(codec.substringBefore('.'))
                    if (audio != null) append(" + audio")
                }
            }
        return MediaInspection(
            title = info.title?.takeIf(String::isNotBlank) ?: "فيديو بدون عنوان",
            uploader = info.uploader.orEmpty(),
            durationSeconds = info.duration.coerceAtLeast(0),
            formatCount = info.formats?.size ?: 0,
            formats = formats,
        )
    }

    fun download(
        context: Context,
        url: String,
        preset: MediaDownloadPreset,
        playlist: Boolean,
        aria2Enabled: Boolean,
        processId: String,
        onProgress: (Int, Long, String) -> Unit,
    ): File {
        initialize(context)
        require(isHttpUrl(url)) { "رابط الفيديو غير صالح" }
        val directory = File(
            context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: context.filesDir,
            "IbrahimMedia",
        )
        check(directory.exists() || directory.mkdirs()) { "تعذر إنشاء مجلد التنزيلات" }
        val request = YoutubeDLRequest(url)
            .addOption("--format", preset.selector)
            .addOption("--output", File(directory, "%(title).160B [%(id)s].%(ext)s").absolutePath)
            .addOption("--newline")
            .addOption("--continue")
            .addOption("--no-overwrites")
            .addOption("--no-mtime")
            .addOption("--retries", "5")
            .addOption("--fragment-retries", "5")
            .addOption("--socket-timeout", "20")
            .addOption("--concurrent-fragments", "4")
            .addOption("--trim-filenames", "160")
            .addOption("--no-cache-dir")
        if (preset.preferAv1) request.addOption("--format-sort", "vcodec:av01,res,br")
        if (!playlist) request.addOption("--no-playlist")
        if (aria2Enabled && aria2Ready) {
            request.addOption("--downloader", "libaria2c.so")
            request.addOption("--downloader-args", "aria2c:-c -x8 -s8 -k1M")
        }
        val callback: (Float, Long, String) -> Unit = { progress, eta, line ->
            onProgress(progress.toInt().coerceIn(0, 100), eta, line.take(180))
            Unit
        }
        val response = YoutubeDL.getInstance().execute(request, processId, false, callback)
        check(response.exitCode == 0) {
            response.err.lineSequence().lastOrNull { it.isNotBlank() }?.take(360)
                ?: "فشل محرك yt-dlp (exit ${response.exitCode})"
        }
        return directory.listFiles()?.filter(File::isFile)?.maxByOrNull(File::lastModified) ?: directory
    }

    fun stop(processId: String) {
        runCatching { YoutubeDL.getInstance().destroyProcessById(processId) }
    }

    private fun isHttpUrl(value: String): Boolean = runCatching {
        val uri = URI(value.trim())
        (uri.scheme == "https" || uri.scheme == "http") && !uri.host.isNullOrBlank()
    }.getOrDefault(false)
}