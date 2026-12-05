package app.shelfmark.reader.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.shelfmark.reader.audio.Playback
import app.shelfmark.reader.audio.spoken
import app.shelfmark.reader.data.Book
import app.shelfmark.reader.data.Library
import app.shelfmark.reader.reader.percent
import kotlinx.coroutines.launch

/** Which of the collection is shown. */
private enum class Show { All, Kept, Audio }

private fun megabytes(bytes: Long): String = if (bytes >= 1_000_000_000) String.format(java.util.Locale.ROOT, "%.1f GB", bytes / 1e9) else "${(bytes / 1e6).toInt().coerceAtLeast(1)} MB"

/**
 * One title on the shelf. Touching it opens it the way it was last open: the
 * text, or the audiobook for a title that was last listened to or has only
 * that. Holding it offers the other, and what can be kept on the phone.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun BookCell(book: Book, onRead: (Book) -> Unit, onListen: (Book) -> Unit) {
    val file = book.file
    val audio = book.audio
    val kept = Library.isKept(book)
    val downloading = file?.let { Library.downloading[it.id] }
    val audioDownloading = audio?.let { Library.downloading[it.id] }
    val listens = audio != null && (file == null || Library.lastListened(book))
    // Of the two places, the one that was last moved.
    val progress = listOfNotNull(file?.id, audio?.id).mapNotNull { Library.progress[it] }.maxByOrNull { it.updatedAt }
    val playingThis = Playback.book?.id == book.id && Playback.playing
    var menu by remember { mutableStateOf(false) }

    val read = {
        when {
            file == null || downloading != null -> {}
            kept -> onRead(book)
            else -> Library.download(book) { ok -> if (ok) onRead(book) }
        }
    }

    Column(
        Modifier.clip(RoundedCornerShape(6.dp)).combinedClickable(
            onClick = { if (listens) onListen(book) else read() },
            onLongClick = { menu = true },
        ),
    ) {
        Box {
            Cover(book, Modifier.fillMaxWidth())
            // The text is not on the phone yet: say so on the cover. An audiobook plays without being fetched first.
            if (!listens && !kept) {
                Box(Modifier.matchParentSize().background(Color.Black.copy(alpha = if (downloading != null) 0.5f else 0.28f)))
                Box(
                    Modifier.align(Alignment.Center).size(46.dp).background(Color.Black.copy(alpha = 0.55f), CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    if (downloading == null) {
                        Icon(Icons.Download, contentDescription = "Not on this phone yet", tint = Color.White)
                    } else if (downloading.fraction < 0f) {
                        CircularProgressIndicator(Modifier.size(30.dp), color = Color.White, strokeWidth = 3.dp)
                    } else {
                        CircularProgressIndicator(progress = { downloading.fraction }, modifier = Modifier.size(30.dp), color = Color.White, trackColor = Color.White.copy(alpha = 0.25f), strokeWidth = 3.dp)
                    }
                }
            }
            if (audio != null) {
                Box(
                    Modifier.align(Alignment.BottomEnd).padding(5.dp).size(26.dp)
                        .background(if (playingThis) MaterialTheme.colorScheme.primary else Color.Black.copy(alpha = 0.62f), CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        Icons.Headphones, contentDescription = if (file == null) "Audiobook" else "With its audiobook",
                        tint = if (playingThis) MaterialTheme.colorScheme.onPrimary else Color.White, modifier = Modifier.size(15.dp),
                    )
                }
            }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                if (file != null && audio != null) {
                    DropdownMenuItem(text = { Text("Read") }, onClick = {
                        menu = false
                        read()
                    })
                    DropdownMenuItem(text = { Text("Listen") }, onClick = {
                        menu = false
                        onListen(book)
                    })
                }
                val both = file != null && audio != null
                if (file != null) {
                    when {
                        downloading != null -> DropdownMenuItem(text = { Text("Stop the download") }, onClick = {
                            menu = false
                            Library.cancelDownload(file.id)
                        })
                        kept -> DropdownMenuItem(text = { Text(if (both) "Remove the book from this phone" else "Remove from this phone") }, onClick = {
                            menu = false
                            Library.removeFromPhone(book)
                        })
                        else -> DropdownMenuItem(text = { Text(if (both) "Download the book" else "Download") }, onClick = {
                            menu = false
                            Library.download(book)
                        })
                    }
                }
                if (audio != null) {
                    when {
                        audioDownloading != null -> DropdownMenuItem(text = { Text("Stop the audiobook's download") }, onClick = {
                            menu = false
                            Library.cancelDownload(audio.id)
                        })
                        Library.isAudioKept(audio) -> DropdownMenuItem(text = { Text(if (both) "Remove the audiobook from this phone" else "Remove from this phone") }, onClick = {
                            menu = false
                            Library.removeAudioFromPhone(book)
                        })
                        else -> DropdownMenuItem(text = { Text("Download the audiobook (${megabytes(audio.size)})") }, onClick = {
                            menu = false
                            Library.downloadAudio(book)
                        })
                    }
                }
            }
        }
        if (progress != null && progress.fraction > 0.0) {
            LinearProgressIndicator(
                progress = { progress.fraction.toFloat() },
                modifier = Modifier.fillMaxWidth().padding(top = 5.dp).height(3.dp).clip(RoundedCornerShape(2.dp)),
                trackColor = MaterialTheme.colorScheme.outlineVariant, gapSize = 0.dp, drawStopIndicator = {},
            )
        } else {
            Spacer(Modifier.height(8.dp))
        }
        Text(book.title, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, lineHeight = 17.sp, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 5.dp))
        if (book.author.isNotEmpty()) {
            Text(book.author, fontSize = 12.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        val status = when {
            downloading != null -> "Downloading"
            audioDownloading != null -> "Downloading ${percent(audioDownloading.fraction.toDouble())}"
            progress == null || progress.fraction <= 0.0 -> when {
                book.series.isNotEmpty() -> book.series
                audio != null && file == null -> spoken(audio.duration)
                else -> ""
            }
            progress.finished -> "Finished"
            else -> percent(progress.fraction)
        }
        Text(status, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, color = MaterialTheme.colorScheme.outline, modifier = Modifier.padding(bottom = 4.dp))
    }
}

/** The audiobook in hand, along the bottom of the shelf: touch it for the player. */
@Composable
private fun NowPlaying(book: Book, onOpen: () -> Unit) {
    val audio = book.audio ?: return
    Surface(color = MaterialTheme.colorScheme.surfaceContainerLow, shadowElevation = 8.dp, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.navigationBarsPadding()) {
            LinearProgressIndicator(
                progress = { (Playback.position / audio.duration).toFloat().coerceIn(0f, 1f) },
                modifier = Modifier.fillMaxWidth().height(2.dp), trackColor = MaterialTheme.colorScheme.outlineVariant, gapSize = 0.dp, drawStopIndicator = {},
            )
            Row(Modifier.fillMaxWidth().clickable(onClick = onOpen).padding(start = 14.dp, end = 6.dp, top = 8.dp, bottom = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                CoverThumb(book, Modifier.size(44.dp))
                Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                    Text(book.title, fontWeight = FontWeight.SemiBold, fontSize = 14.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(
                        listOf(audio.chapterTitle(Playback.position), "${spoken((audio.duration - Playback.position) / Playback.settings.speed)} left").filter { it.isNotEmpty() }.joinToString(" · "),
                        fontSize = 12.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                IconButton(onClick = { Playback.skipBack() }) { Icon(Icons.SkipBack, contentDescription = "Back ${Playback.settings.back} seconds") }
                IconButton(onClick = { Playback.toggle() }) {
                    if (Playback.buffering) CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
                    else Icon(if (Playback.playing) Icons.Pause else Icons.Play, contentDescription = if (Playback.playing) "Pause" else "Play", modifier = Modifier.size(30.dp))
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun LibraryScreen(onRead: (Book) -> Unit, onListen: (Book) -> Unit) {
    val scope = rememberCoroutineScope()
    var show by rememberSaveable { mutableStateOf(Show.All) }
    var menu by remember { mutableStateOf(false) }
    var leaving by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) { Library.refresh() }

    // What is being read or listened to comes first, most recent on top; then the rest, newest first.
    val books = Library.books
        .filter { book ->
            when (show) {
                Show.All -> true
                Show.Kept -> Library.isKept(book) || book.audio?.let { Library.isAudioKept(it) } == true
                Show.Audio -> book.audio != null
            }
        }
        .sortedWith(compareByDescending<Book> { Library.lastTouched(it) }.thenByDescending { it.addedAt })
    val inHand = Playback.book?.let { playing -> Library.books.firstOrNull { it.id == playing.id } ?: playing }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        bottomBar = { if (inHand != null) NowPlaying(inHand) { onListen(inHand) } },
        topBar = {
            TopAppBar(
                title = { Wordmark(20) },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.background),
                actions = {
                    if (Library.refreshing) {
                        Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp) }
                    } else {
                        IconButton(onClick = { scope.launch { Library.refresh() } }) { Icon(Icons.Refresh, contentDescription = "Fetch the collection again") }
                    }
                    Box {
                        IconButton(onClick = { menu = true }) { Icon(Icons.More, contentDescription = "More") }
                        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                            DropdownMenuItem(text = { Text("Disconnect from Shelfmark") }, onClick = {
                                menu = false
                                leaving = true
                            })
                        }
                    }
                },
            )
        },
    ) { padding ->
        LazyVerticalGrid(
            columns = GridCells.Adaptive(104.dp),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = padding.calculateTopPadding(), bottom = padding.calculateBottomPadding() + 24.dp),
            horizontalArrangement = Arrangement.spacedBy(14.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
            modifier = Modifier.fillMaxSize(),
        ) {
            item(span = { GridItemSpan(maxLineSpan) }) {
                Column {
                    if (Library.lastError.isNotEmpty()) {
                        Text(
                            Library.lastError, color = MaterialTheme.colorScheme.onErrorContainer, fontSize = 14.sp,
                            modifier = Modifier.fillMaxWidth().padding(bottom = 10.dp).background(MaterialTheme.colorScheme.errorContainer, RoundedCornerShape(6.dp)).padding(12.dp),
                        )
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        FilterChip(selected = show == Show.All, onClick = { show = Show.All }, label = { Text("All books") })
                        FilterChip(selected = show == Show.Kept, onClick = { show = Show.Kept }, label = { Text("On this phone") })
                        if (Library.books.any { it.audio != null }) {
                            FilterChip(selected = show == Show.Audio, onClick = { show = Show.Audio }, label = { Text("Audiobooks") })
                        }
                    }
                }
            }
            if (books.isEmpty()) {
                item(span = { GridItemSpan(maxLineSpan) }) {
                    Column(Modifier.padding(top = 40.dp, start = 8.dp, end = 8.dp)) {
                        Text(
                            when {
                                Library.refreshing -> "Fetching your collection"
                                show == Show.Kept -> "No books on this phone yet"
                                show == Show.Audio -> "No audiobooks yet"
                                else -> "Nothing to read yet"
                            },
                            fontSize = 22.sp, fontWeight = FontWeight.Bold,
                        )
                        Spacer(Modifier.height(8.dp))
                        Text(
                            when {
                                Library.refreshing -> "One moment."
                                show == Show.Kept -> "Touch a book under All books to bring it onto this phone. For an audiobook, hold it and choose Download."
                                show == Show.Audio -> "Audiobooks show up here once they are in your Shelfmark collection."
                                else -> "Books show up here once they are in your Shelfmark collection with an epub file or an audiobook. Add one there, then press the round arrow above."
                            },
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
            items(books, key = { it.id }) { book -> BookCell(book, onRead, onListen) }
        }
    }

    if (leaving) {
        AlertDialog(
            onDismissRequest = { leaving = false },
            title = { Text("Disconnect from Shelfmark?") },
            text = { Text("The books and audiobooks kept on this phone are removed from it. What you have read and listened to stays in Shelfmark, and the books stay in your collection there.") },
            confirmButton = { TextButton(onClick = {
                leaving = false
                Playback.close()
                Library.unpair()
            }) { Text("Disconnect") } },
            dismissButton = { TextButton(onClick = { leaving = false }) { Text("Cancel") } },
        )
    }
}
