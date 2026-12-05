package app.shelfmark.reader

import android.content.Intent
import android.os.Bundle
import android.view.KeyEvent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.core.view.WindowCompat
import app.shelfmark.reader.audio.Playback
import app.shelfmark.reader.audio.PlayerScreen
import app.shelfmark.reader.data.Library
import app.shelfmark.reader.reader.ReaderKeys
import app.shelfmark.reader.reader.ReaderScreen
import app.shelfmark.reader.ui.LibraryScreen
import app.shelfmark.reader.ui.PairRequest
import app.shelfmark.reader.ui.SetupScreen
import app.shelfmark.reader.ui.ShelfmarkTheme
import kotlinx.coroutines.launch

/**
 * The whole app is this one activity. It shows one of four things: the
 * screen that pairs the app with a Shelfmark server, the books of the
 * collection, a book that is being read, or an audiobook that is being
 * listened to.
 */
class MainActivity : ComponentActivity() {
    /** A pairing link the app was opened with, until it has been dealt with. */
    private var pairRequest by mutableStateOf<PairRequest?>(null)
    /** The player's notification was touched: show the audiobook that is playing. */
    private var showPlayer by mutableStateOf(false)

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        Library.init(applicationContext)
        Playback.init(applicationContext)
        if (savedInstanceState == null) readLink(intent)

        setContent {
            ShelfmarkTheme {
                // Dark icons in the status bar on a light page, light ones on a dark page.
                val dark = isSystemInDarkTheme()
                SideEffect {
                    WindowCompat.getInsetsController(window, window.decorView).apply {
                        isAppearanceLightStatusBars = !dark
                        isAppearanceLightNavigationBars = !dark
                    }
                }
                var openId by rememberSaveable { mutableStateOf<String?>(null) }
                // The open title is being listened to instead of read.
                var listening by rememberSaveable { mutableStateOf(false) }
                // Going from the text to the audiobook or back: the place to take up in the other.
                var startAt by remember { mutableStateOf<Double?>(null) }
                var pairing by rememberSaveable { mutableStateOf(false) }
                val request = pairRequest
                val open = Library.books.firstOrNull { it.id == openId }
                LaunchedEffect(showPlayer) {
                    if (showPlayer) {
                        showPlayer = false
                        Playback.book?.let {
                            openId = it.id
                            listening = true
                            startAt = null
                        }
                    }
                }
                when {
                    request != null || pairing || !Library.paired -> SetupScreen(
                        request = request,
                        onCancel = if (Library.paired) ({
                            pairRequest = null
                            pairing = false
                        }) else null,
                        onDone = {
                            pairRequest = null
                            pairing = false
                        },
                    )
                    open != null && listening && open.audio != null -> key(open.id) {
                        PlayerScreen(
                            open, startAt,
                            onClose = { openId = null },
                            onRead = if (open.file == null) null else ({ fraction ->
                                startAt = fraction
                                listening = false
                            }),
                        )
                    }
                    open != null && !listening && Library.isKept(open) -> key(open.id) {
                        ReaderScreen(
                            open, startAt,
                            onClose = { openId = null },
                            onListen = if (open.audio == null) null else ({ seconds ->
                                startAt = seconds
                                listening = true
                            }),
                        )
                    }
                    else -> LibraryScreen(
                        onRead = {
                            startAt = null
                            listening = false
                            openId = it.id
                        },
                        onListen = {
                            startAt = null
                            listening = true
                            openId = it.id
                        },
                    )
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        readLink(intent)
    }

    /** shelfmark://pair?server=https://books.example.com&code=ABCD-EFGH */
    private fun readLink(intent: Intent?) {
        if (intent?.action == Playback.ACTION_OPEN_PLAYER) {
            showPlayer = true
            return
        }
        val link = intent?.data ?: return
        if (link.scheme != "shelfmark" || link.host != "pair") return
        val server = link.getQueryParameter("server") ?: return
        pairRequest = PairRequest(server, link.getQueryParameter("code") ?: "")
    }

    override fun onStop() {
        super.onStop()
        // Whatever was read is told to the server when the app is put away.
        Library.persist()
        Library.scope.launch { Library.pushProgress() }
    }

    override fun onDestroy() {
        // Closed for good with nothing playing: the player is let go of too.
        if (isFinishing) Playback.letGo()
        super.onDestroy()
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val direction = when (event.keyCode) {
            KeyEvent.KEYCODE_VOLUME_DOWN -> 1
            KeyEvent.KEYCODE_VOLUME_UP -> -1
            else -> 0
        }
        val turn = ReaderKeys.onVolume
        if (direction != 0 && turn != null) {
            // The page turns as the key goes down; the key coming back up is swallowed with it.
            if (event.action == KeyEvent.ACTION_DOWN) {
                if (event.repeatCount > 0 || turn(direction)) return true
            } else if (event.action == KeyEvent.ACTION_UP) {
                return true
            }
        }
        return super.dispatchKeyEvent(event)
    }
}
