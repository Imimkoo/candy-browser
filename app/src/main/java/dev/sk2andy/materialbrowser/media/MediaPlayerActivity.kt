package dev.sk2andy.materialbrowser.media

import android.content.Intent
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.weight
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.FolderOpen
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Replay10
import androidx.compose.material.icons.filled.Forward10
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.lifecycleScope
import androidx.work.WorkManager
import dev.sk2andy.materialbrowser.data.BrowserSessionStore
import dev.sk2andy.materialbrowser.ui.theme.CandyTheme
import dev.sk2andy.materialbrowser.ui.theme.setCandyContent
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.Locale
import kotlin.math.max

class MediaPlayerActivity : ComponentActivity() {
    private var playerView: IbrahimMpvView? = null
    private var openFileDescriptor: ParcelFileDescriptor? = null
    private var subtitleDescriptor: ParcelFileDescriptor? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val appearance = BrowserSessionStore(this).loadAppearanceSettings()
        val incoming = intent.getStringExtra(EXTRA_SOURCE)
            ?: intent.getStringExtra(Intent.EXTRA_TEXT)
        setCandyContent(animationsEnabled = appearance.animationsEnabled) {
            CandyTheme(settings = appearance) {
                MediaPlayerScreen(
                    initialSource = incoming,
                    onCreatePlayerView = { context ->
                        IbrahimMpvView(context).also { view ->
                            view.prepare(filesDir.resolve("mpv").absolutePath, cacheDir.resolve("mpv").absolutePath)
                            playerView = view
                        }
                    },
                    onLoadLocal = ::loadLocalFile,
                    onLoadSubtitle = ::loadSubtitle,
                    onPlayUrl = ::playUrl,
                    onBack = ::finish,
                    onDestroyPlayer = {
                        playerView?.runCatching { stopPlayback(); destroy() }
                        playerView = null
                        openFileDescriptor?.close()
                        openFileDescriptor = null
                        subtitleDescriptor?.close()
                        subtitleDescriptor = null
                    },
                )
            }
        }
    }

    private fun loadLocalFile(uri: android.net.Uri) {
        lifecycleScope.launch {
            try {
                val descriptor = withContext(Dispatchers.IO) {
                    contentResolver.openFileDescriptor(uri, "r")
                        ?: error("لم يمكن فتح الملف")
                }
                openFileDescriptor?.close()
                openFileDescriptor = descriptor
                val source = "/proc/self/fd/${descriptor.fd}"
                playerView?.load(source)
            } catch (error: Throwable) {
                Toast.makeText(this@MediaPlayerActivity, error.message ?: "تعذر فتح الملف", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun loadSubtitle(uri: android.net.Uri) {
        lifecycleScope.launch {
            try {
                val descriptor = withContext(Dispatchers.IO) {
                    contentResolver.openFileDescriptor(uri, "r")
                        ?: error("لم يمكن فتح ملف الترجمة")
                }
                subtitleDescriptor?.close()
                subtitleDescriptor = descriptor
                playerView?.mpv?.command("sub-add", "/proc/self/fd/${descriptor.fd}", "select")
            } catch (error: Throwable) {
                Toast.makeText(this@MediaPlayerActivity, error.message ?: "تعذر فتح الترجمة", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun playUrl(url: String) {
        val value = url.trim()
        if (value.startsWith("https://") || value.startsWith("http://")) {
            openFileDescriptor?.close()
            openFileDescriptor = null
            playerView?.load(value)
        } else {
            Toast.makeText(this, "أدخل رابط http أو https صحيحًا", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onDestroy() {
        playerView?.runCatching { stopPlayback(); destroy() }
        playerView = null
        openFileDescriptor?.close()
        subtitleDescriptor?.close()
        super.onDestroy()
    }

    companion object {
        const val EXTRA_SOURCE = "ibrahim.media.player.source"
    }
}

@Composable
private fun MediaPlayerScreen(
    initialSource: String?,
    onCreatePlayerView: (android.content.Context) -> IbrahimMpvView,
    onLoadLocal: (android.net.Uri) -> Unit,
    onLoadSubtitle: (android.net.Uri) -> Unit,
    onPlayUrl: (String) -> Unit,
    onBack: () -> Unit,
    onDestroyPlayer: () -> Unit,
) {
    val context = LocalContext.current
    var url by remember { mutableStateOf(initialSource.orEmpty().takeIf { it.startsWith("http") }.orEmpty()) }
    var title by remember { mutableStateOf("لم يتم اختيار ملف") }
    var playerView by remember { mutableStateOf<IbrahimMpvView?>(null) }
    var paused by remember { mutableStateOf(true) }
    var position by remember { mutableDoubleStateOf(0.0) }
    var duration by remember { mutableDoubleStateOf(0.0) }
    var codecs by remember { mutableStateOf("") }
    var speed by remember { mutableDoubleStateOf(1.0) }
    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) {
            title = uri.lastPathSegment?.substringAfterLast('/') ?: "ملف محلي"
            onLoadLocal(uri)
        }
    }
    val subtitlePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) onLoadSubtitle(uri)
    }

    DisposableEffect(Unit) {
        onDispose { onDestroyPlayer() }
    }
    LaunchedEffect(initialSource, playerView) {
        if (initialSource != null && initialSource.startsWith("http")) {
            playerView?.load(initialSource)
            title = initialSource
        }
    }
    LaunchedEffect(playerView) {
        while (playerView != null) {
            paused = playerView?.isPaused() ?: true
            position = playerView?.positionSeconds() ?: 0.0
            duration = playerView?.durationSeconds() ?: 0.0
            codecs = playerView?.codecSummary().orEmpty()
            delay(500)
        }
    }

    Scaffold(topBar = {
        TopAppBar(
            title = { Text("مشغل إبراهيم") },
            navigationIcon = {
                IconButton(onClick = onBack) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "رجوع")
                }
            },
            actions = {
                IconButton(onClick = { filePicker.launch(arrayOf("*/*")) }) {
                    Icon(Icons.Default.FolderOpen, contentDescription = "فتح ملف")
                }
            },
        )
    }) { padding ->
        Column(
            modifier = Modifier.fillMaxSize().padding(padding).padding(horizontal = 14.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            OutlinedTextField(
                value = url,
                onValueChange = { url = it },
                modifier = Modifier.fillMaxWidth(),
                singleLine = true,
                label = { Text("رابط فيديو أو صوت") },
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { onPlayUrl(url); title = url }, enabled = url.isNotBlank()) {
                    Text("تشغيل الرابط")
                }
                TextButton(onClick = { subtitlePicker.launch(arrayOf("text/*", "application/x-subrip", "*/*")) }) {
                    Text("ترجمة")
                }
            }
            Surface(
                modifier = Modifier.fillMaxWidth().weight(1f),
                color = androidx.compose.ui.graphics.Color.Black,
                shape = RoundedCornerShape(18.dp),
            ) {
                Box {
                    AndroidView(
                        modifier = Modifier.fillMaxSize(),
                        factory = { ctx -> onCreatePlayerView(ctx).also { playerView = it } },
                        update = { if (playerView !== it) playerView = it },
                    )
                    if (playerView == null) CircularProgressIndicator(Modifier.align(Alignment.Center))
                }
            }
            Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.SemiBold)
            if (duration > 0.0) {
                Slider(
                    value = position.toFloat().coerceIn(0f, max(0.01, duration).toFloat()),
                    onValueChange = { position = it.toDouble() },
                    onValueChangeFinished = { playerView?.seek(position) },
                    valueRange = 0f..duration.toFloat().coerceAtLeast(0.01f),
                )
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(formatTime(position), style = MaterialTheme.typography.labelSmall)
                    Text(formatTime(duration), style = MaterialTheme.typography.labelSmall)
                }
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceEvenly,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                IconButton(onClick = { playerView?.skip(-10.0) }) {
                    Icon(Icons.Default.Replay10, contentDescription = "رجوع 10 ثوان")
                }
                IconButton(onClick = { paused = playerView?.togglePause() ?: true }) {
                    Icon(
                        if (paused) Icons.Default.PlayArrow else Icons.Default.Pause,
                        contentDescription = if (paused) "تشغيل" else "إيقاف مؤقت",
                    )
                }
                IconButton(onClick = { playerView?.skip(10.0) }) {
                    Icon(Icons.Default.Forward10, contentDescription = "تقديم 10 ثوان")
                }
                TextButton(onClick = { playerView?.cycleAudio() }) { Text("الصوت") }
                TextButton(onClick = { playerView?.cycleSubtitle() }) { Text("الترجمة") }
                TextButton(onClick = {
                    speed = if (speed >= 2.0) 0.5 else (speed + 0.25).coerceAtMost(2.0)
                    playerView?.setSpeed(speed)
                }) { Text("${String.format(Locale.US, "%.2f", speed)}×") }
            }
            if (codecs.isNotBlank()) {
                Text(codecs, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

private fun formatTime(seconds: Double): String {
    val value = seconds.toInt().coerceAtLeast(0)
    val h = value / 3600
    val m = (value % 3600) / 60
    val s = value % 60
    return if (h > 0) String.format(Locale.US, "%d:%02d:%02d", h, m, s)
    else String.format(Locale.US, "%02d:%02d", m, s)
}