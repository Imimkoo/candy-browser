package dev.sk2andy.materialbrowser.media

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Link
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.lifecycleScope
import androidx.work.WorkInfo
import androidx.work.WorkManager
import dev.sk2andy.materialbrowser.data.BrowserSessionStore
import dev.sk2andy.materialbrowser.ui.theme.CandyTheme
import dev.sk2andy.materialbrowser.ui.theme.setCandyContent
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID

internal data class MediaTaskPresentation(
    val id: UUID, val taskKey: String, val url: String, val state: WorkInfo.State,
    val progress: Int, val eta: Long, val line: String, val error: String?, val output: String?,
    val preset: MediaDownloadPreset, val playlist: Boolean, val aria2: Boolean,
)

class MediaCenterActivity : ComponentActivity() {
    private var tasks by mutableStateOf<List<MediaTaskPresentation>>(emptyList())
    private var url by mutableStateOf("")
    private var inspecting by mutableStateOf(false)
    private var starting by mutableStateOf(false)
    private var inspection by mutableStateOf<MediaInspection?>(null)
    private var inspectError by mutableStateOf<String?>(null)
    private var preset by mutableStateOf(MediaDownloadPreset.DataSaver)
    private var playlist by mutableStateOf(false)
    private var aria2 by mutableStateOf(true)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val appearance = BrowserSessionStore(this).loadAppearanceSettings()
        setCandyContent(animationsEnabled = appearance.animationsEnabled) {
            CandyTheme(settings = appearance) {
                MediaCenterScreen(
                    url = url, onUrlChange = { url = it.take(4096); inspection = null; inspectError = null },
                    inspecting = inspecting, starting = starting, inspection = inspection,
                    inspectError = inspectError, preset = preset, onPresetChange = { preset = it },
                    playlist = playlist, onPlaylistChange = { playlist = it },
                    aria2 = aria2, onAria2Change = { aria2 = it }, tasks = tasks,
                    onInspect = ::inspectUrl, onDownload = ::startDownload, onBack = ::finish,
                    onCancel = { task -> WorkManager.getInstance(this).cancelWorkById(task.id) },
                    onRetry = { task ->
                        MediaDownloadWorker.enqueue(
                            this, task.taskKey, task.url, task.preset, task.playlist, task.aria2,
                        )
                    },
                )
            }
        }
        WorkManager.getInstance(this).getWorkInfosByTagLiveData(MediaDownloadWorker.TAG)
            .observe(this) { infos -> tasks = infos.map(::presentTask).sortedBy { stateOrder(it.state) } }
        intent.getStringExtra(EXTRA_URL)?.takeIf(String::isNotBlank)?.let { url = it }
    }

    private fun inspectUrl() {
        val target = url.trim()
        if (target.isBlank() || inspecting) return
        inspecting = true
        inspectError = null
        lifecycleScope.launch {
            try {
                inspection = withContext(Dispatchers.IO) {
                    MediaDownloaderEngine.inspect(applicationContext, target)
                }
            } catch (error: Throwable) {
                inspectError = error.message ?: "تعذر تحليل الرابط"
            } finally {
                inspecting = false
            }
        }
    }

    private fun startDownload() {
        val target = url.trim()
        if (target.isBlank() || starting) return
        starting = true
        MediaDownloadWorker.enqueue(
            applicationContext, UUID.randomUUID().toString(), target, preset, playlist, aria2,
        )
        starting = false
        inspection = null
        inspectError = null
    }

    private fun presentTask(info: WorkInfo): MediaTaskPresentation {
        val data = info.inputData
        return MediaTaskPresentation(
            id = info.id, taskKey = data.getString(MediaDownloadWorker.KEY_TASK_KEY) ?: info.id.toString(),
            url = data.getString(MediaDownloadWorker.KEY_URL).orEmpty(), state = info.state,
            progress = info.progress.getInt(MediaDownloadWorker.KEY_PROGRESS, 0),
            eta = info.progress.getLong(MediaDownloadWorker.KEY_ETA, 0L),
            line = info.progress.getString(MediaDownloadWorker.KEY_LINE).orEmpty(),
            error = info.outputData.getString(MediaDownloadWorker.KEY_ERROR),
            output = info.outputData.getString(MediaDownloadWorker.KEY_RESULT_NAME),
            preset = MediaDownloadPreset.fromId(data.getString(MediaDownloadWorker.KEY_PRESET)),
            playlist = data.getBoolean(MediaDownloadWorker.KEY_PLAYLIST, false),
            aria2 = data.getBoolean(MediaDownloadWorker.KEY_ARIA2, true),
        )
    }

    private fun stateOrder(state: WorkInfo.State): Int = when (state) {
        WorkInfo.State.RUNNING -> 0
        WorkInfo.State.ENQUEUED, WorkInfo.State.BLOCKED -> 1
        WorkInfo.State.FAILED -> 2
        WorkInfo.State.CANCELLED -> 3
        WorkInfo.State.SUCCEEDED -> 4
    }

    companion object { const val EXTRA_URL = "media.center.url" }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun MediaCenterScreen(
    url: String, onUrlChange: (String) -> Unit,
    inspecting: Boolean, starting: Boolean, inspection: MediaInspection?, inspectError: String?,
    preset: MediaDownloadPreset, onPresetChange: (MediaDownloadPreset) -> Unit,
    playlist: Boolean, onPlaylistChange: (Boolean) -> Unit,
    aria2: Boolean, onAria2Change: (Boolean) -> Unit,
    tasks: List<MediaTaskPresentation>,
    onInspect: () -> Unit, onDownload: () -> Unit, onBack: () -> Unit,
    onCancel: (MediaTaskPresentation) -> Unit, onRetry: (MediaTaskPresentation) -> Unit,
) {
    val context = LocalContext.current
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("مركز الوسائط") },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "رجوع")
                    }
                },
            )
        },
    ) { insets ->
        LazyColumn(
            modifier = Modifier.fillMaxSize().padding(insets).padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item {
                Card(shape = RoundedCornerShape(24.dp)) {
                    Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        Text("تنزيل الفيديو والصوت", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
                        Text(
                            "حلّل الرابط ثم اختر إعداد التنزيل. المحرك مدمج داخل التطبيق ويستخدم yt-dlp وFFmpeg وaria2.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        OutlinedTextField(
                            value = url, onValueChange = onUrlChange, modifier = Modifier.fillMaxWidth(),
                            label = { Text("رابط الفيديو أو قائمة التشغيل") }, singleLine = true,
                            leadingIcon = { Icon(Icons.Default.Link, contentDescription = null) },
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(onClick = onInspect, enabled = url.isNotBlank() && !inspecting) {
                                if (inspecting) CircularProgressIndicator() else Text("تحليل الصيغ")
                            }
                            Button(onClick = onDownload, enabled = url.isNotBlank() && !starting) {
                                Icon(Icons.Default.Download, contentDescription = null)
                                Text("بدء التنزيل")
                            }
                        }
                        Text("طريقة اختيار الصيغة", style = MaterialTheme.typography.titleSmall)
                        MediaDownloadPreset.entries.forEach { option ->
                            FilterChip(selected = preset == option, onClick = { onPresetChange(option) },
                                label = { Text(option.label) })
                        }
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(checked = playlist, onCheckedChange = onPlaylistChange)
                            Text("تنزيل قائمة التشغيل بالكامل")
                        }
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(checked = aria2, onCheckedChange = onAria2Change)
                            Text("تسريع aria2 (8 اتصالات)")
                        }
                        if (inspectError != null) Text(inspectError, color = MaterialTheme.colorScheme.error)
                        inspection?.let { info ->
                            Surface(color = MaterialTheme.colorScheme.surfaceContainerHighest,
                                shape = RoundedCornerShape(16.dp)) {
                                Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                    Text(info.title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                                    if (info.uploader.isNotBlank()) Text(info.uploader, style = MaterialTheme.typography.bodySmall)
                                    Text("الصيغ المكتشفة: ${info.formatCount}", style = MaterialTheme.typography.bodySmall)
                                    info.formats.take(12).forEach { Text(it, style = MaterialTheme.typography.labelSmall) }
                                }
                            }
                        }
                    }
                }
            }
            item { Text("قائمة التنزيلات", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold) }
            if (tasks.isEmpty()) {
                item { Text("لم تبدأ أي تنزيلات بعد.", color = MaterialTheme.colorScheme.onSurfaceVariant) }
            } else {
                items(tasks, key = { it.id.toString() }) { task ->
                    MediaTaskCard(task, onCancel = { onCancel(task) }, onRetry = { onRetry(task) })
                }
            }
            item {
                Text(
                    "الحفظ داخل: Android/data/${context.packageName}/files/Download/IbrahimMedia",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Spacer(Modifier.height(24.dp))
            }
        }
    }
}

@Composable
private fun MediaTaskCard(task: MediaTaskPresentation, onCancel: () -> Unit, onRetry: () -> Unit) {
    Card(
        modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(18.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
    ) {
        Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(task.output ?: task.url, style = MaterialTheme.typography.titleSmall,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(task.state.label(), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
            if (task.state == WorkInfo.State.RUNNING || task.state == WorkInfo.State.ENQUEUED) {
                LinearProgressIndicator(progress = { task.progress.coerceIn(0, 100) / 100f },
                    modifier = Modifier.fillMaxWidth())
                Text(task.line.ifBlank { "جاري التحضير" } +
                    if (task.eta > 0) " · ${task.eta} ثانية" else "",
                    style = MaterialTheme.typography.bodySmall)
            }
            if (!task.error.isNullOrBlank()) Text(task.error, color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodySmall)
            Row(horizontalArrangement = Arrangement.End, modifier = Modifier.fillMaxWidth()) {
                if (task.state == WorkInfo.State.RUNNING || task.state == WorkInfo.State.ENQUEUED) {
                    TextButton(onClick = onCancel) { Text("إيقاف") }
                } else if (task.state == WorkInfo.State.FAILED || task.state == WorkInfo.State.CANCELLED) {
                    TextButton(onClick = onRetry) { Text("استكمال / إعادة المحاولة") }
                }
            }
        }
    }
}

private fun WorkInfo.State.label(): String = when (this) {
    WorkInfo.State.ENQUEUED -> "في قائمة الانتظار"
    WorkInfo.State.RUNNING -> "جاري التنزيل"
    WorkInfo.State.SUCCEEDED -> "اكتمل"
    WorkInfo.State.FAILED -> "فشل"
    WorkInfo.State.BLOCKED -> "في الانتظار"
    WorkInfo.State.CANCELLED -> "متوقف"
}