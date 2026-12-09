package dev.sk2andy.materialbrowser.media

import android.content.Context
import android.util.AttributeSet
import `is`.xyz.mpv.BaseMPVView

internal class IbrahimMpvView(
    context: Context,
    attrs: AttributeSet? = null,
) : BaseMPVView(context, attrs) {

    private var initialized = false
    private var loadedSource: String? = null

    fun prepare(configDir: String, cacheDir: String) {
        if (initialized) return
        initialize(configDir = configDir, cacheDir = cacheDir)
        initialized = true
    }

    override fun initOptions() {
        // mpv will use supported hardware decoders, then fall back to its software decoders.
        mpv.setOptionString("hwdec", "auto-safe")
        mpv.setOptionString("vo", "gpu")
        mpv.setOptionString("cache", "yes")
        mpv.setOptionString("cache-secs", "30")
        mpv.setOptionString("demuxer-max-back-bytes", "48MiB")
        mpv.setOptionString("demuxer-max-bytes", "96MiB")
        mpv.setOptionString("sub-auto", "fuzzy")
        mpv.setOptionString("sub-font-size", "38")
        mpv.setOptionString("audio-display", "no")
        mpv.setOptionString("keep-open", "yes")
        mpv.setOptionString("osd-level", "0")
    }

    override fun postInitOptions() {
        mpv.setPropertyBoolean("pause", true)
        mpv.setPropertyDouble("volume", 100.0)
    }

    fun load(source: String) {
        if (source.isBlank() || source == loadedSource) return
        loadedSource = source
        mpv.command("loadfile", source, "replace")
    }

    fun togglePause(): Boolean {
        val next = mpv.getPropertyBoolean("pause") != true
        mpv.setPropertyBoolean("pause", next)
        return next
    }

    fun isPaused(): Boolean = mpv.getPropertyBoolean("pause") ?: true

    fun positionSeconds(): Double = (mpv.getPropertyDouble("time-pos") ?: 0.0).coerceAtLeast(0.0)

    fun durationSeconds(): Double = (mpv.getPropertyDouble("duration") ?: 0.0).coerceAtLeast(0.0)

    fun seek(seconds: Double) {
        mpv.setPropertyDouble("time-pos", seconds.coerceAtLeast(0.0))
    }

    fun skip(seconds: Double) {
        mpv.command("seek", seconds.toString(), "relative")
    }

    fun cycleAudio() {
        mpv.command("cycle", "audio")
    }

    fun cycleSubtitle() {
        mpv.command("cycle", "sub")
    }

    fun setSpeed(speed: Double) {
        mpv.setPropertyDouble("speed", speed.coerceIn(0.5, 2.0))
    }

    fun codecSummary(): String {
        val video = mpv.getPropertyString("video-codec").orEmpty()
        val audio = mpv.getPropertyString("audio-codec").orEmpty()
        return listOf(video, audio).filter(String::isNotBlank).joinToString(" · ")
    }

    fun stopPlayback() {
        if (initialized) {
            mpv.command("stop")
            loadedSource = null
        }
    }
}