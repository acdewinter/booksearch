package app.shelfmark.reader.audio

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.text.format.DateFormat
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.shelfmark.reader.data.Audiobook
import app.shelfmark.reader.data.Book
import app.shelfmark.reader.data.Library
import app.shelfmark.reader.reader.percent
import app.shelfmark.reader.ui.CoverArt
import app.shelfmark.reader.ui.Icons
import kotlin.math.abs
import kotlin.math.roundToInt

private enum class Sheet { None, Speed, Sleep, Chapters, Bookmarks, Settings }

/** A place further on that the listener can take up: heard on another device, or read in the book. */
private data class Offer(val text: String, val position: Double, val at: Long)

/** Was this audiobook heard further on another device, or its book read further, since it was last played here? */
private suspend fun furtherOn(book: Book, audio: Audiobook, here: Double): Offer? {
    val mine = Library.progress[audio.id]
    val offers = ArrayList<Offer>()
    Library.newerElsewhere(audio.id)?.let { heard ->
        val to = if (heard.position >= 0) heard.position else heard.fraction * audio.duration
        offers.add(Offer("Listened to ${percent(to / audio.duration)} on ${heard.device.ifEmpty { "another device" }}.", to, heard.updatedAt))
    }
    book.file?.let { file ->
        val read = listOfNotNull(Library.newerElsewhere(file.id), Library.progress[file.id]).maxByOrNull { it.updatedAt }
        if (read != null && read.fraction > 0 && read.updatedAt > (mine?.updatedAt ?: 0L)) {
            val to = Library.syncMap(book)?.toAudio(read.fraction)
            if (to != null) {
                val where = read.chapter.ifEmpty { percent(read.fraction) }
                offers.add(Offer("You read on in the book, to $where.", to, read.updatedAt))
            }
        }
    }
    // A place that is on the page last read, or a moment from here, is not worth asking about.
    return offers.maxByOrNull { it.at }?.takeIf { here < it.position - 150 || here > it.position + 30 }
}

/**
 * An audiobook being listened to: its cover, where the listener is, and
 * everything to move about in it. The playing itself is [Playback]'s.
 *
 * @param startAt the second to start playing from, when coming from the book's text
 * @param onRead  open the book's text at this place (how far through it, 0 to 1); null when the title has no ebook
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PlayerScreen(book: Book, startAt: Double?, onClose: () -> Unit, onRead: ((Double) -> Unit)?) {
    val audio = book.audio ?: return
    val context = LocalContext.current
    var sheet by remember { mutableStateOf(Sheet.None) }
    var menu by remember { mutableStateOf(false) }
    var offer by remember { mutableStateOf<Offer?>(null) }

    LaunchedEffect(audio.id, audio.version) {
        Playback.init(context)
        Playback.open(book, startAt, play = startAt != null)
        if (startAt == null) offer = furtherOn(book, audio, Playback.position)
    }
    BackHandler { onClose() }

    // Until open() above has run, another audiobook may still be the one in hand.
    val mine = Playback.book?.id == book.id
    val position = if (mine) Playback.position else Library.progress[audio.id]?.position?.coerceAtLeast(0.0) ?: 0.0
    val playing = mine && Playback.playing
    val settings = Playback.settings
    val chapter = audio.chapterAt(position)
    val sync by produceState(Library.knownSync(book), book.id) { value = Library.syncMap(book) ?: value }

    // The phone is asked once to let the player show its notification, when something is first played.
    val askToNotify = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { }
    val toggle = {
        if (!playing && Build.VERSION.SDK_INT >= 33 && !PlayerSettings.askedToNotify(context) &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            PlayerSettings.setAskedToNotify(context)
            askToNotify.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        offer = null
        Playback.toggle()
    }

    val read: (() -> Unit)? = if (onRead == null || book.file == null) null else ({
        val fraction = sync?.toText(position) ?: (position / audio.duration)
        Playback.pause()
        if (Library.isKept(book)) onRead(fraction) else Library.download(book) { ok -> if (ok) onRead(fraction) }
    })

    val top: @Composable () -> Unit = {
        Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = onClose) { Icon(Icons.Down, contentDescription = "Back to the library") }
            Spacer(Modifier.weight(1f))
            val downloading = Library.downloading[audio.id]
            if (downloading != null) {
                CircularProgressIndicator(progress = { downloading.fraction.coerceIn(0f, 1f) }, modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
                Text(" ${percent(downloading.fraction.toDouble())}", fontSize = 12.5.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
            } else if (Library.isAudioKept(audio)) {
                Icon(Icons.Done, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(18.dp))
                Text(" On this phone", fontSize = 12.5.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Box {
                IconButton(onClick = { menu = true }) { Icon(Icons.More, contentDescription = "More") }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    when {
                        downloading != null -> DropdownMenuItem(text = { Text("Stop the download") }, onClick = {
                            menu = false
                            Library.cancelDownload(audio.id)
                        })
                        Library.isAudioKept(audio) -> DropdownMenuItem(text = { Text("Remove from this phone") }, onClick = {
                            menu = false
                            Library.removeAudioFromPhone(book)
                        })
                        else -> DropdownMenuItem(text = { Text("Download to this phone (${megabytes(audio.size)})") }, onClick = {
                            menu = false
                            Library.downloadAudio(book)
                        })
                    }
                    DropdownMenuItem(text = { Text("How it plays") }, onClick = {
                        menu = false
                        sheet = Sheet.Settings
                    })
                }
            }
        }
    }

    val controls: @Composable () -> Unit = {
        Column(Modifier.fillMaxWidth().padding(horizontal = 22.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            Text(book.title, fontSize = 20.sp, fontWeight = FontWeight.Bold, maxLines = 2, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center)
            if (book.author.isNotEmpty()) {
                Text(book.author, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            val heading = audio.chapters.getOrNull(chapter)?.title ?: ""
            Text(
                heading, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis,
                color = MaterialTheme.colorScheme.primary, modifier = Modifier.padding(top = 6.dp),
            )

            val current = offer
            val trouble = if (mine) Playback.problem else ""
            if (trouble.isNotEmpty()) {
                Text(
                    trouble, color = MaterialTheme.colorScheme.onErrorContainer, fontSize = 13.5.sp,
                    modifier = Modifier.fillMaxWidth().padding(top = 10.dp).background(MaterialTheme.colorScheme.errorContainer, RoundedCornerShape(6.dp)).padding(12.dp),
                )
            } else if (current != null) {
                Surface(
                    color = MaterialTheme.colorScheme.surfaceContainerLow, shape = MaterialTheme.shapes.medium,
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant), modifier = Modifier.padding(top = 10.dp),
                ) {
                    Row(Modifier.padding(start = 14.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(current.text, fontSize = 13.5.sp, modifier = Modifier.weight(1f).padding(vertical = 8.dp))
                        TextButton(onClick = {
                            offer = null
                            Playback.seekTo(current.position)
                        }) { Text("Go there") }
                        TextButton(onClick = { offer = null }) { Text("Stay") }
                    }
                }
            }

            // The slider runs over the chapter, or over the whole book for a book without chapters.
            val whole = settings.wholeBook || chapter < 0
            val from = if (whole) 0.0 else audio.chapters[chapter].start
            val to = if (whole) audio.duration else audio.chapterEnd(chapter)
            val span = (to - from).coerceAtLeast(1.0)
            var held by remember { mutableStateOf<Float?>(null) }
            val shown = held?.let { from + it * span } ?: position
            Slider(
                value = ((shown - from) / span).toFloat().coerceIn(0f, 1f),
                onValueChange = { held = it },
                onValueChangeFinished = {
                    held?.let {
                        offer = null
                        Playback.seekTo(from + it * span)
                    }
                    held = null
                },
                modifier = Modifier.padding(top = 4.dp),
            )
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(clock(shown - from), fontSize = 12.5.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(
                    if (chapter < 0) "" else if (whole) "Whole book" else "This chapter",
                    fontSize = 12.5.sp, color = MaterialTheme.colorScheme.primary, textAlign = TextAlign.Center,
                    modifier = Modifier.weight(1f).clickable(enabled = chapter >= 0) { Playback.update { it.copy(wholeBook = !it.wholeBook) } }.padding(vertical = 4.dp),
                )
                Text("-" + clock((to - shown) / settings.speed), fontSize = 12.5.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }

            Row(Modifier.fillMaxWidth().padding(top = 6.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = { Playback.previousChapter() }, enabled = audio.chapters.size > 1, modifier = Modifier.size(48.dp)) {
                    Icon(Icons.PreviousChapter, contentDescription = "To the start of the chapter", modifier = Modifier.size(30.dp))
                }
                SkipButton(Icons.SkipBack, settings.back, "Back ${settings.back} seconds") { Playback.skipBack() }
                FilledIconButton(onClick = toggle, modifier = Modifier.size(72.dp)) {
                    if (mine && Playback.buffering) {
                        CircularProgressIndicator(Modifier.size(30.dp), color = MaterialTheme.colorScheme.onPrimary, strokeWidth = 3.dp)
                    } else {
                        Icon(if (playing) Icons.Pause else Icons.Play, contentDescription = if (playing) "Pause" else "Play", modifier = Modifier.size(40.dp))
                    }
                }
                SkipButton(Icons.SkipForward, settings.forward, "On ${settings.forward} seconds") { Playback.skipForward() }
                IconButton(onClick = { Playback.nextChapter() }, enabled = audio.chapters.size > 1, modifier = Modifier.size(48.dp)) {
                    Icon(Icons.NextChapter, contentDescription = "To the next chapter", modifier = Modifier.size(30.dp))
                }
            }

            Row(Modifier.fillMaxWidth().padding(top = 10.dp)) {
                Action("Speed", onClick = { sheet = Sheet.Speed }) {
                    Text(speedLabel(settings.speed), fontSize = 16.sp, fontWeight = FontWeight.Bold)
                }
                val sleeping = if (mine) Playback.sleep else Sleep.Off
                Action(if (sleeping == Sleep.Off) "Sleep" else clock(Playback.sleepLeft.toDouble()), onClick = { sheet = Sheet.Sleep }, lit = sleeping != Sleep.Off) {
                    Icon(Icons.Moon, contentDescription = "Sleep timer")
                }
                if (audio.chapters.isNotEmpty()) {
                    Action("Chapters", onClick = { sheet = Sheet.Chapters }) { Icon(Icons.Contents, contentDescription = null) }
                }
                Action("Bookmarks", onClick = { sheet = Sheet.Bookmarks }) { Icon(Icons.BookmarkAdd, contentDescription = null) }
                if (read != null) {
                    val fetching = book.file?.let { Library.downloading[it.id] } != null
                    Action(if (fetching) "Fetching" else "Read", onClick = read) {
                        if (fetching) CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp) else Icon(Icons.Book, contentDescription = "Read from here")
                    }
                }
            }

            LinearProgressIndicator(
                progress = { (position / audio.duration).toFloat().coerceIn(0f, 1f) },
                modifier = Modifier.fillMaxWidth().padding(top = 12.dp).height(3.dp).clip(RoundedCornerShape(2.dp)),
                trackColor = MaterialTheme.colorScheme.outlineVariant, gapSize = 0.dp, drawStopIndicator = {},
            )
            val left = (audio.duration - position) / settings.speed
            Text(
                if (audio.duration - position < 1) "Finished" else "${percent(position / audio.duration)}  ·  ${spoken(left)} left" + if (settings.speed != 1f) " at ${speedLabel(settings.speed)}" else "",
                fontSize = 12.5.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(top = 6.dp, bottom = 14.dp),
            )
        }
    }

    Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
        BoxWithConstraints(Modifier.fillMaxSize().systemBarsPadding()) {
            if (maxWidth > maxHeight) {
                // On its side: the cover beside the buttons.
                Row(Modifier.fillMaxSize()) {
                    Column(Modifier.weight(0.8f).fillMaxHeight()) {
                        top()
                        CoverArt(book, Modifier.fillMaxWidth().weight(1f).padding(start = 24.dp, end = 12.dp, bottom = 20.dp))
                    }
                    Column(Modifier.weight(1.2f).fillMaxHeight().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.Center) {
                        Spacer(Modifier.height(12.dp))
                        controls()
                    }
                }
            } else {
                Column(Modifier.fillMaxSize()) {
                    top()
                    CoverArt(book, Modifier.fillMaxWidth().weight(1f).padding(horizontal = 36.dp, vertical = 14.dp))
                    controls()
                }
            }
        }
    }

    if (sheet != Sheet.None) {
        ModalBottomSheet(
            onDismissRequest = { sheet = Sheet.None },
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
            containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        ) {
            when (sheet) {
                Sheet.Speed -> SpeedSheet()
                Sheet.Sleep -> SleepSheet(audio) { sheet = Sheet.None }
                Sheet.Chapters -> ChaptersSheet(audio, position) { sheet = Sheet.None }
                Sheet.Bookmarks -> BookmarksSheet(audio, position) { sheet = Sheet.None }
                Sheet.Settings -> SettingsSheet()
                Sheet.None -> {}
            }
        }
    }
}

private fun megabytes(bytes: Long): String = if (bytes >= 1_000_000_000) String.format(java.util.Locale.ROOT, "%.1f GB", bytes / 1e9) else "${(bytes / 1e6).roundToInt().coerceAtLeast(1)} MB"

/** A round arrow with the number of seconds it goes in its middle. */
@Composable
private fun SkipButton(icon: ImageVector, seconds: Int, description: String, onClick: () -> Unit) {
    IconButton(onClick = onClick, modifier = Modifier.size(60.dp)) {
        Box(contentAlignment = Alignment.Center) {
            Icon(icon, contentDescription = description, modifier = Modifier.size(44.dp))
            Text("$seconds", fontSize = 11.5.sp, fontWeight = FontWeight.Bold, modifier = Modifier.padding(top = 4.dp))
        }
    }
}

/** One of the row of smaller buttons: a picture with a word under it. */
@Composable
private fun RowScope.Action(label: String, onClick: () -> Unit, lit: Boolean = false, content: @Composable () -> Unit) {
    val color = if (lit) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface
    Column(
        Modifier.weight(1f).clip(RoundedCornerShape(10.dp)).clickable(onClick = onClick).padding(horizontal = 2.dp, vertical = 6.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(Modifier.height(26.dp), contentAlignment = Alignment.Center) {
            androidx.compose.runtime.CompositionLocalProvider(androidx.compose.material3.LocalContentColor provides color) { content() }
        }
        Text(label, fontSize = 11.5.sp, maxLines = 1, color = if (lit) color else MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(top = 3.dp))
    }
}

@Composable
private fun SheetTitle(title: String, note: String = "") {
    Column(Modifier.fillMaxWidth().padding(start = 22.dp, end = 22.dp, bottom = 8.dp)) {
        Text(title, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
        if (note.isNotEmpty()) Text(note, fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SpeedSheet() {
    val speed = Playback.settings.speed
    Column(Modifier.padding(bottom = 24.dp)) {
        SheetTitle("Speed", "The voice keeps its pitch.")
        Text(speedLabel(speed), fontSize = 34.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth())
        // Steps of a twentieth, from half as fast to three times as fast.
        Slider(
            value = speed,
            onValueChange = { v -> Playback.update { it.copy(speed = ((v * 20).roundToInt() / 20f).coerceIn(PlayerSettings.MIN_SPEED, PlayerSettings.MAX_SPEED)) } },
            valueRange = PlayerSettings.MIN_SPEED..PlayerSettings.MAX_SPEED,
            modifier = Modifier.padding(horizontal = 22.dp),
        )
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 22.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for (preset in listOf(0.8f, 1f, 1.2f, 1.5f, 1.75f, 2f, 2.5f, 3f)) {
                FilterChip(selected = abs(speed - preset) < 0.01f, onClick = { Playback.update { it.copy(speed = preset) } }, label = { Text(speedLabel(preset)) })
            }
        }
    }
}

@Composable
private fun SheetRow(text: String, detail: String = "", here: Boolean = false, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth()
            .background(if (here) MaterialTheme.colorScheme.secondaryContainer else Color.Transparent)
            .clickable(onClick = onClick).padding(horizontal = 22.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text, fontSize = 15.5.sp, fontWeight = if (here) FontWeight.SemiBold else FontWeight.Normal,
            color = if (here) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface,
            maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
        )
        if (detail.isNotEmpty()) Text(detail, fontSize = 12.5.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(start = 12.dp))
    }
}

@Composable
private fun SleepSheet(audio: Audiobook, onDone: () -> Unit) {
    val sleep = Playback.sleep
    Column(Modifier.padding(bottom = 24.dp).verticalScroll(rememberScrollState())) {
        SheetTitle("Sleep timer", "The playing stops by itself, and the voice fades out as it does.")
        if (sleep != Sleep.Off) {
            SheetRow("Turn the timer off", clock(Playback.sleepLeft.toDouble()) + " left") {
                Playback.sleepOff()
                onDone()
            }
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        }
        for (minutes in listOf(5, 10, 15, 30, 45, 60, 90)) {
            SheetRow("In $minutes minutes", here = (sleep as? Sleep.Timer)?.minutes == minutes) {
                Playback.sleepIn(minutes)
                onDone()
            }
        }
        if (audio.chapters.isNotEmpty()) {
            SheetRow("At the end of this chapter", here = sleep is Sleep.ChapterEnd) {
                Playback.sleepAtChapterEnd()
                onDone()
            }
        }
    }
}

@Composable
private fun ChaptersSheet(audio: Audiobook, position: Double, onDone: () -> Unit) {
    val current = audio.chapterAt(position)
    val listState = rememberLazyListState()
    LaunchedEffect(Unit) {
        if (current > 3) listState.scrollToItem(current - 3)
    }
    Column {
        SheetTitle("Chapters", "${audio.chapters.size} chapters · ${spoken(audio.duration)}")
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        LazyColumn(state = listState, modifier = Modifier.fillMaxWidth()) {
            itemsIndexed(audio.chapters) { i, chapter ->
                SheetRow(chapter.title.ifEmpty { "Chapter ${i + 1}" }, clock(audio.chapterEnd(i) - chapter.start), here = i == current) {
                    Playback.seekTo(chapter.start)
                    onDone()
                }
            }
            item { Spacer(Modifier.height(24.dp)) }
        }
    }
}

@Composable
private fun BookmarksSheet(audio: Audiobook, position: Double, onDone: () -> Unit) {
    val context = LocalContext.current
    val marks = Library.bookmarks[audio.id] ?: emptyList()
    Column(Modifier.padding(bottom = 24.dp)) {
        SheetTitle("Bookmarks", "Places in this audiobook to come back to. They are kept on this phone.")
        Button(onClick = { Library.addBookmark(audio, position) }, modifier = Modifier.padding(horizontal = 22.dp, vertical = 6.dp)) {
            Icon(Icons.BookmarkAdd, contentDescription = null, modifier = Modifier.size(18.dp))
            Text("  Mark this place (${clock(position)})")
        }
        LazyColumn(Modifier.fillMaxWidth()) {
            itemsIndexed(marks) { _, mark ->
                Row(
                    Modifier.fillMaxWidth().clickable {
                        Playback.seekTo(mark.position)
                        onDone()
                    }.padding(start = 22.dp, end = 8.dp, top = 6.dp, bottom = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(Icons.Bookmark, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(20.dp))
                    Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                        Text(listOf(mark.chapter, clock(mark.position)).filter { it.isNotEmpty() }.joinToString(" · "), fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(
                            "Marked " + DateFormat.getMediumDateFormat(context).format(java.util.Date(mark.createdAt)),
                            fontSize = 12.5.sp, color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    IconButton(onClick = { Library.removeBookmark(audio, mark) }) { Icon(Icons.Close, contentDescription = "Remove this bookmark", modifier = Modifier.size(20.dp)) }
                }
            }
        }
    }
}

@Composable
private fun Picker(label: String, options: List<Int>, selected: Int, onPick: (Int) -> Unit) {
    Column(Modifier.padding(horizontal = 22.dp, vertical = 6.dp)) {
        Text(label, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for (option in options) {
                FilterChip(selected = option == selected, onClick = { onPick(option) }, label = { Text("$option s") })
            }
        }
    }
}

@Composable
private fun Switched(label: String, note: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().clickable { onChange(!checked) }.padding(horizontal = 22.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f).padding(end = 12.dp)) {
            Text(label, fontSize = 15.5.sp)
            Text(note, fontSize = 12.5.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Switch(checked = checked, onCheckedChange = onChange)
    }
}

@Composable
private fun SettingsSheet() {
    val settings = Playback.settings
    Column(Modifier.padding(bottom = 24.dp).verticalScroll(rememberScrollState())) {
        SheetTitle("How it plays")
        Picker("The back button goes back", PlayerSettings.BACK, settings.back) { v -> Playback.update { it.copy(back = v) } }
        Picker("The on button goes on", PlayerSettings.FORWARD, settings.forward) { v -> Playback.update { it.copy(forward = v) } }
        Switched("Start a little earlier after a pause", "A few seconds back after a short pause, up to twenty after a long one.", settings.autoRewind) { v ->
            Playback.update { it.copy(autoRewind = v) }
        }
        Switched("Shorten the silences", "Pauses in the reading are cut short.", settings.skipSilence) { v -> Playback.update { it.copy(skipSilence = v) } }
    }
}
