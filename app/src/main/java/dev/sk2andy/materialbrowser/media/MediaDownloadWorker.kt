package dev.sk2andy.materialbrowser.media

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ForegroundInfo
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withContext

internal class MediaDownloadWorker(appContext: Context, params: WorkerParameters) :
    CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val url = inputData.getString(KEY_URL)?.trim().orEmpty()
        if (url.isBlank()) return@withContext Result.failure(errorData("الرابط فارغ"))
        val processId = id.toString()
        try {
            setForeground(foregroundInfo("تجهيز محرك التنزيل", 0))
            val resultFile = MediaDownloaderEngine.download(
                context = applicationContext,
                url = url,
                preset = MediaDownloadPreset.fromId(inputData.getString(KEY_PRESET)),
                playlist = inputData.getBoolean(KEY_PLAYLIST, false),
                aria2Enabled = inputData.getBoolean(KEY_ARIA2, true),
                processId = processId,
            ) { progress, eta, line ->
                setProgressAsync(
                    Data.Builder().putInt(KEY_PROGRESS, progress)
                        .putLong(KEY_ETA, eta).putString(KEY_LINE, line).build(),
                )
                setForegroundAsync(foregroundInfo(line.ifBlank { "جاري التنزيل" }, progress))
            }
            Result.success(
                Data.Builder().putString(KEY_RESULT_PATH, resultFile.absolutePath)
                    .putString(KEY_RESULT_NAME, resultFile.name).putInt(KEY_PROGRESS, 100).build(),
            )
        } catch (cancelled: CancellationException) {
            MediaDownloaderEngine.stop(processId)
            throw cancelled
        } catch (error: Throwable) {
            if (isStopped) {
                MediaDownloaderEngine.stop(processId)
                Result.failure(errorData("تم إيقاف المهمة. يمكن استكمال الملف الجزئي بإعادة المحاولة."))
            } else if (runAttemptCount < MAX_RETRIES &&
                error !is IllegalArgumentException && error !is SecurityException
            ) {
                Result.retry()
            } else {
                Result.failure(errorData(error.message ?: "حدث خطأ أثناء التنزيل"))
            }
        }
    }

    private fun foregroundInfo(message: String, progress: Int): ForegroundInfo {
        ensureChannel()
        val notification: Notification = NotificationCompat.Builder(applicationContext, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle("Ibrahim Media · مدير التنزيلات")
            .setContentText(message.take(120))
            .setOnlyAlertOnce(true)
            .setOngoing(progress < 100)
            .setProgress(100, progress.coerceIn(0, 100), false)
            .setContentIntent(
                PendingIntent.getActivity(
                    applicationContext, 1701,
                    Intent(applicationContext, MediaCenterActivity::class.java),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                ),
            )
            .build()
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ForegroundInfo(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else ForegroundInfo(NOTIFICATION_ID, notification)
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = applicationContext.getSystemService(NotificationManager::class.java)
        if (manager.getNotificationChannel(CHANNEL_ID) == null) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "Media downloads", NotificationManager.IMPORTANCE_LOW)
                    .apply { description = "Progress for video and audio downloads" },
            )
        }
    }

    private fun errorData(message: String) = Data.Builder().putString(KEY_ERROR, message.take(500)).build()

    companion object {
        const val TAG = "ibrahim-media-download"
        const val KEY_URL = "media.url"
        const val KEY_TASK_KEY = "media.task.key"
        const val KEY_PRESET = "media.preset"
        const val KEY_PLAYLIST = "media.playlist"
        const val KEY_ARIA2 = "media.aria2"
        const val KEY_PROGRESS = "media.progress"
        const val KEY_ETA = "media.eta"
        const val KEY_LINE = "media.line"
        const val KEY_ERROR = "media.error"
        const val KEY_RESULT_PATH = "media.result.path"
        const val KEY_RESULT_NAME = "media.result.name"
        private const val CHANNEL_ID = "ibrahim_media_downloads"
        private const val NOTIFICATION_ID = 1701
        private const val MAX_RETRIES = 2

        fun enqueue(
            context: Context, taskKey: String, url: String, preset: MediaDownloadPreset,
            playlist: Boolean, aria2: Boolean,
        ) {
            val request = androidx.work.OneTimeWorkRequestBuilder<MediaDownloadWorker>()
                .setInputData(
                    Data.Builder().putString(KEY_URL, url.trim()).putString(KEY_TASK_KEY, taskKey)
                        .putString(KEY_PRESET, preset.id).putBoolean(KEY_PLAYLIST, playlist)
                        .putBoolean(KEY_ARIA2, aria2).build(),
                )
                .addTag(TAG).build()
            MediaDownloadTaskStore.put(
                context,
                request.id.toString(),
                MediaDownloadTaskMeta(taskKey, url.trim(), preset.id, playlist, aria2),
            )
            WorkManager.getInstance(context).enqueueUniqueWork(
                uniqueName(taskKey), androidx.work.ExistingWorkPolicy.REPLACE, request,
            )
        }

        fun uniqueName(taskKey: String) = "ibrahim-media-$taskKey"
    }
}