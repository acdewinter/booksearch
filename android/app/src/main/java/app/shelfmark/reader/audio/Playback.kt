package app.shelfmark.reader.audio

import android.content.ComponentName
import android.content.Context
import android.net.Uri
import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.CommandButton
import androidx.media3.session.MediaController
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionToken
import app.shelfmark.reader.data.Audiobook
import app.shelfmark.reader.data.Book
import app.shelfmark.reader.data.Library
import com.google.common.util.concurrent.ListenableFuture
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** When the playing stops by itself. */
sealed class Sleep {
    data object Off : Sleep()
    /** After so many minutes; `until` is on the clock that counts since the phone started. */
    data class Timer(val minutes: Int, val until: Long) : Sleep()
    /** When this chapter is over. */
    data class ChapterEnd(val chapter: Int) : Sleep()
}

/**
 * The audiobook that is being listened to, and everything done to it: play,
 * pause, move about, speed, the sleep timer. The screens read its state and
 * call it; the sound itself is made by a player that lives in
 * [PlaybackService], so that it goes on with the screen off. That service is
 * only started when something is first played.
 *
 * A place in an audiobook is always a second of the whole recording, however
 * many files it is made of.
 */
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
object Playback {
    const val ACTION_OPEN_PLAYER = "app.shelfmark.reader.OPEN_PLAYER"

    var book by mutableStateOf<Book?>(null)
        private set
    var position by mutableDoubleStateOf(0.0)
        private set
    /** Playing, or about to as soon as enough has arrived. */
    var playing by mutableStateOf(false)
        private set
    var buffering by mutableStateOf(false)
        private set
    /** What went wrong, in words fit to show; empty when nothing did. */
    var problem by mutableStateOf("")
    var settings by mutableStateOf(PlayerSettings())
        private set
    var sleep by mutableStateOf<Sleep>(Sleep.Off)
        private set
    /** Seconds until the sleep timer stops the playing. */
    var sleepLeft by mutableIntStateOf(0)
        private set

    val audio: Audiobook? get() = book?.audio

    private var app: Context? = null
    private var player: ExoPlayer? = null
    internal var session: MediaSession? = null
    /** Holds the service for as long as the app is about. */
    private var connection: ListenableFuture<MediaController>? = null
    private var waiting: ((ExoPlayer) -> Unit)? = null
    /** Which audiobook the player holds the files of. */
    private var loaded = ""
    private var ticker: Job? = null
    /** Played or moved by the listener, so that there is a place worth remembering. */
    private var touched = false
    /** When the playing was last stopped, for starting a little earlier after a long pause. */
    private var pausedAt = 0L
    private var lastSave = 0L
    private var lastPersist = 0L
    private var lastPush = 0L
    private var shownChapter = -2

    fun init(context: Context) {
        if (app != null) return
        app = context.applicationContext
        settings = PlayerSettings.load(context.applicationContext)
    }

    private fun key(audio: Audiobook) = "${audio.id}|${audio.version}"

    // ------------------------------------------------------------ the service

    /** Do something with the player, starting the service first when it is not there yet. */
    private fun withPlayer(action: (ExoPlayer) -> Unit) {
        player?.let {
            action(it)
            return
        }
        val context = app ?: return
        waiting = action
        if (connection == null) {
            connection = MediaController.Builder(context, SessionToken(context, ComponentName(context, PlaybackService::class.java))).buildAsync()
        }
    }

    /** The service is up and has made its player. */
    internal fun attach(made: ExoPlayer) {
        player = made
        made.addListener(listener)
        made.setPlaybackSpeed(settings.speed)
        made.skipSilenceEnabled = settings.skipSilence
        ticker?.cancel()
        ticker = Library.scope.launch {
            while (true) {
                delay(500)
                tick()
            }
        }
        waiting?.let {
            waiting = null
            it(made)
        }
    }

    /** The service is going away, and its player with it. Where the listener is stays known. */
    internal fun detach() {
        remember(force = true)
        player?.removeListener(listener)
        player = null
        session = null
        loaded = ""
        playing = false
        buffering = false
        sleep = Sleep.Off
        ticker?.cancel()
        ticker = null
    }

    /** Put the audiobook down altogether: this phone is leaving the server it came from. */
    fun close() {
        player?.let { p ->
            p.pause()
            p.stop()
            p.clearMediaItems()
        }
        loaded = ""
        waiting = null
        book = null
        position = 0.0
        problem = ""
        sleepOff()
    }

    /** The app is being closed: with nothing playing, the service is let go of. */
    fun letGo() {
        if (playing) return
        connection?.let { MediaController.releaseFuture(it) }
        connection = null
        waiting = null
    }

    // ---------------------------------------------------------------- opening

    /**
     * Make an audiobook the one in hand. It starts where it was left, or at `at`.
     * Nothing is fetched or played until play() (or `play` here).
     */
    fun open(target: Book, at: Double? = null, play: Boolean = false) {
        val next = target.audio ?: return
        val same = audio?.let { key(it) == key(next) } == true
        if (!same) {
            remember(force = true)
            // The player still holds the other audiobook: it is put down.
            player?.let { p ->
                if (loaded.isNotEmpty()) {
                    p.pause()
                    p.stop()
                    p.clearMediaItems()
                    loaded = ""
                }
            }
            val known = Library.progress[next.id]
            position = at ?: when {
                known == null || known.finished -> 0.0
                known.position >= 0 -> known.position.coerceIn(0.0, next.duration)
                else -> known.fraction * next.duration
            }
            pausedAt = if (at == null) known?.updatedAt ?: 0L else 0L
            touched = false
            problem = ""
            sleepOff()
            shownChapter = -2
            book = target
        } else {
            book = target
            if (at != null) seekTo(at)
        }
        if (play) play()
    }

    private fun items(book: Book, audio: Audiobook): List<MediaItem> = audio.tracks.indices.map { i ->
        MediaItem.Builder()
            .setMediaId("${audio.id}/$i")
            .setUri(Library.trackSource(audio, i))
            .setMediaMetadata(describe(book, audio, audio.trackStart(i)))
            .build()
    }

    /** What the lock screen and a headset's display say: the book, and under it the chapter. */
    private fun describe(book: Book, audio: Audiobook, at: Double): MediaMetadata {
        val chapter = audio.chapterTitle(at)
        return MediaMetadata.Builder()
            .setTitle(book.title)
            .setArtist(chapter.ifEmpty { book.author })
            .setAlbumTitle(book.title)
            .setAlbumArtist(book.author)
            .setArtworkUri(Library.coverIfKept(book)?.let { Uri.fromFile(it) })
            .setMediaType(MediaMetadata.MEDIA_TYPE_AUDIO_BOOK_CHAPTER)
            .setIsPlayable(true)
            .build()
    }

    private fun load(p: ExoPlayer, book: Book, audio: Audiobook) {
        if (settings.autoRewind && pausedAt > 0) position = (position - rewindAfter(System.currentTimeMillis() - pausedAt)).coerceAtLeast(0.0)
        pausedAt = 0L
        val (index, within) = audio.locate(position)
        p.setMediaItems(items(book, audio), index, (within * 1000).toLong())
        p.prepare()
        loaded = key(audio)
        shownChapter = audio.chapterAt(position)
        app?.let { PlayerSettings.setLastBook(it, book.id) }
        // The cover may not be on the phone yet: it is shown once it is.
        if (book.cover.isNotEmpty() && Library.coverIfKept(book) == null) {
            Library.scope.launch {
                val fetched = withContext(Dispatchers.IO) { Library.cover(book) }
                if (fetched != null && loaded == key(audio)) relabel(p, force = true)
            }
        }
    }

    /** A file with several chapters in it changes what it says it is as they go by. */
    private fun relabel(p: ExoPlayer, force: Boolean = false) {
        val b = book ?: return
        val a = b.audio ?: return
        val item = p.currentMediaItem ?: return
        val next = describe(b, a, position)
        if (!force && item.mediaMetadata.artist == next.artist) return
        p.replaceMediaItem(p.currentMediaItemIndex, item.buildUpon().setMediaMetadata(next).build())
    }

    /**
     * A headset's play button was pressed with the app not running: the audiobook that was last
     * played is taken up again. Null when there is none.
     */
    internal fun resumption(): MediaSession.MediaItemsWithStartPosition? {
        val context = app ?: return null
        val last = Library.books.firstOrNull { it.id == PlayerSettings.lastBook(context) } ?: return null
        val a = last.audio ?: return null
        open(last)
        if (settings.autoRewind && pausedAt > 0) position = (position - rewindAfter(System.currentTimeMillis() - pausedAt)).coerceAtLeast(0.0)
        pausedAt = 0L
        loaded = key(a)
        shownChapter = a.chapterAt(position)
        val (index, within) = a.locate(position)
        return MediaSession.MediaItemsWithStartPosition(items(last, a), index, (within * 1000).toLong())
    }

    // ---------------------------------------------------------------- playing

    fun play() {
        val b = book ?: return
        val a = b.audio ?: return
        problem = ""
        touched = true
        withPlayer { p ->
            if (loaded != key(a)) {
                load(p, b, a)
            } else if (p.playbackState == Player.STATE_IDLE) {
                p.prepare()
            } else if (p.playbackState == Player.STATE_ENDED) {
                val (index, within) = a.locate(if (position >= a.duration - 1) 0.0 else position)
                p.seekTo(index, (within * 1000).toLong())
            }
            p.play()
        }
    }

    fun pause() {
        waiting = null
        player?.pause()
    }

    fun toggle() {
        if (playing) pause() else play()
    }

    /** Go to a second of the recording. */
    fun seekTo(seconds: Double) {
        val a = audio ?: return
        val to = seconds.coerceIn(0.0, a.duration)
        position = to
        touched = true
        // A place the listener chose is where it starts, pause or no pause.
        pausedAt = 0L
        val p = player
        if (p != null && loaded == key(a)) {
            val (index, within) = a.locate(to)
            p.seekTo(index, (within * 1000).toLong())
        }
        (sleep as? Sleep.ChapterEnd)?.let { sleep = Sleep.ChapterEnd(a.chapterAt(to)) }
        remember()
    }

    /** So many seconds on, or back with a number below zero. */
    fun skip(seconds: Double) = seekTo(position + seconds)

    fun skipBack() = skip(-settings.back.toDouble())

    fun skipForward() = skip(settings.forward.toDouble())

    fun nextChapter() {
        val a = audio ?: return
        val next = a.chapters.getOrNull(a.chapterAt(position) + 1)
        if (next != null) seekTo(next.start) else skipForward()
    }

    /** To the start of this chapter, or of the one before when this one has only just begun. */
    fun previousChapter() {
        val a = audio ?: return
        val at = a.chapterAt(position)
        val here = a.chapters.getOrNull(at)
        when {
            here == null -> skipBack()
            position - here.start > 4.0 || at == 0 -> seekTo(here.start)
            else -> seekTo(a.chapters[at - 1].start)
        }
    }

    // --------------------------------------------------------------- settings

    fun update(change: (PlayerSettings) -> PlayerSettings) {
        val next = change(settings)
        if (next == settings) return
        val buttons = next.back != settings.back || next.forward != settings.forward
        settings = next
        app?.let { PlayerSettings.save(it, next) }
        player?.let { p ->
            if (p.playbackParameters.speed != next.speed) p.setPlaybackSpeed(next.speed)
            if (p.skipSilenceEnabled != next.skipSilence) p.skipSilenceEnabled = next.skipSilence
        }
        if (buttons) session?.setMediaButtonPreferences(buttons())
    }

    /** The two buttons beside play on the lock screen and in the notification. */
    internal fun buttons(): List<CommandButton> {
        val back = when (settings.back) {
            5 -> CommandButton.ICON_SKIP_BACK_5
            10 -> CommandButton.ICON_SKIP_BACK_10
            15 -> CommandButton.ICON_SKIP_BACK_15
            30 -> CommandButton.ICON_SKIP_BACK_30
            else -> CommandButton.ICON_SKIP_BACK
        }
        val forward = when (settings.forward) {
            10 -> CommandButton.ICON_SKIP_FORWARD_10
            15 -> CommandButton.ICON_SKIP_FORWARD_15
            30 -> CommandButton.ICON_SKIP_FORWARD_30
            else -> CommandButton.ICON_SKIP_FORWARD
        }
        return listOf(
            CommandButton.Builder(back).setPlayerCommand(Player.COMMAND_SEEK_BACK).setDisplayName("Back ${settings.back} seconds").build(),
            CommandButton.Builder(forward).setPlayerCommand(Player.COMMAND_SEEK_FORWARD).setDisplayName("On ${settings.forward} seconds").build(),
        )
    }

    // ------------------------------------------------------------ sleep timer

    fun sleepIn(minutes: Int) {
        sleep = Sleep.Timer(minutes, SystemClock.elapsedRealtime() + minutes * 60_000L)
        sleepLeft = minutes * 60
        player?.volume = 1f
    }

    fun sleepAtChapterEnd() {
        val a = audio ?: return
        sleep = Sleep.ChapterEnd(a.chapterAt(position))
        player?.volume = 1f
    }

    fun sleepOff() {
        sleep = Sleep.Off
        sleepLeft = 0
        player?.volume = 1f
    }

    private fun sleepTick() {
        val p = player
        when (val s = sleep) {
            Sleep.Off -> {}
            is Sleep.Timer -> {
                val left = s.until - SystemClock.elapsedRealtime()
                sleepLeft = (left / 1000).toInt().coerceAtLeast(0)
                if (left <= 0) {
                    p?.pause()
                    sleepOff()
                } else if (left < 15_000) {
                    // The voice fades out instead of breaking off.
                    p?.volume = (left / 15_000f).coerceIn(0.05f, 1f)
                }
            }
            is Sleep.ChapterEnd -> {
                val a = audio ?: return
                val at = a.chapterAt(position)
                sleepLeft = ((a.chapterEnd(s.chapter) - position) / settings.speed).toInt().coerceAtLeast(0)
                if (at > s.chapter || position >= a.duration - 0.6) {
                    p?.pause()
                    // The next chapter starts from its first word when the listener comes back.
                    if (at > s.chapter) seekTo(a.chapters[at].start)
                    pausedAt = 0L
                    sleepOff()
                }
            }
        }
    }

    // --------------------------------------------------------------- progress

    private fun now(p: Player, a: Audiobook): Double = (a.trackStart(p.currentMediaItemIndex) + p.currentPosition.coerceAtLeast(0L) / 1000.0).coerceIn(0.0, a.duration)

    private fun tick() {
        val p = player
        val a = audio
        if (p != null && a != null && loaded == key(a) && p.mediaItemCount > 0) {
            position = now(p, a)
            val chapter = a.chapterAt(position)
            if (chapter != shownChapter) {
                shownChapter = chapter
                relabel(p)
            }
            if (p.isPlaying && SystemClock.elapsedRealtime() - lastSave > 5_000) remember()
        }
        sleepTick()
    }

    /** Note where the listener is; every so often it is written down and told to the server. */
    private fun remember(force: Boolean = false) {
        val a = audio ?: return
        if (!touched) return
        val t = SystemClock.elapsedRealtime()
        Library.setAudioProgress(a, position)
        lastSave = t
        if (force || t - lastPersist > 15_000) {
            lastPersist = t
            Library.persist()
        }
        if (force || t - lastPush > 30_000) {
            lastPush = t
            Library.scope.launch { Library.pushProgress() }
        }
    }

    private val listener = object : Player.Listener {
        override fun onEvents(p: Player, events: Player.Events) {
            val state = p.playbackState
            playing = p.playWhenReady && state != Player.STATE_IDLE && state != Player.STATE_ENDED
            buffering = p.playWhenReady && state == Player.STATE_BUFFERING
        }

        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            val p = player ?: return
            val a = audio ?: return
            if (playWhenReady) {
                touched = true
                val back = if (settings.autoRewind && pausedAt > 0) rewindAfter(System.currentTimeMillis() - pausedAt) else 0.0
                pausedAt = 0L
                if (back > 0 && loaded == key(a)) {
                    val (index, within) = a.locate((now(p, a) - back).coerceAtLeast(0.0))
                    p.seekTo(index, (within * 1000).toLong())
                }
            } else {
                if (loaded == key(a) && p.mediaItemCount > 0) position = now(p, a)
                pausedAt = System.currentTimeMillis()
                remember(force = true)
            }
        }

        override fun onPositionDiscontinuity(old: Player.PositionInfo, new: Player.PositionInfo, reason: Int) {
            val p = player ?: return
            val a = audio ?: return
            if (loaded != key(a)) return
            position = now(p, a)
            // Moved from the lock screen or a headset: that counts as the listener's doing too.
            if (reason == Player.DISCONTINUITY_REASON_SEEK) {
                touched = true
                remember()
            }
        }

        override fun onPlaybackStateChanged(state: Int) {
            val a = audio ?: return
            if (state == Player.STATE_ENDED && loaded == key(a)) {
                position = a.duration
                touched = true
                remember(force = true)
                player?.pause()
                sleepOff()
            }
        }

        override fun onPlayerError(error: PlaybackException) {
            problem = when (error.errorCode) {
                PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED, PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT ->
                    "Shelfmark cannot be reached right now. An audiobook that is downloaded to this phone plays without it."
                PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS, PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND ->
                    "Shelfmark did not hand over the file. It may have been moved: fetch the collection again."
                PlaybackException.ERROR_CODE_DECODING_FAILED, PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED,
                PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED, PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED ->
                    "This phone cannot play this file."
                else -> "The audiobook stopped (${error.errorCodeName})."
            }
            player?.pause()
        }
    }
}
