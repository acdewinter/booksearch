package app.shelfmark.reader.audio

import android.app.PendingIntent
import android.content.Intent
import android.os.Build
import android.view.KeyEvent
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.Player
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.extractor.DefaultExtractorsFactory
import androidx.media3.session.DefaultMediaNotificationProvider
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import app.shelfmark.reader.MainActivity
import app.shelfmark.reader.R
import app.shelfmark.reader.data.Library
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture

/**
 * Where the sound is made. Being a service of this kind is what lets an
 * audiobook go on with the screen off, puts its buttons on the lock screen
 * and in the notification, and makes a headset's buttons work.
 *
 * What is played and from where is decided by [Playback]; this only keeps the
 * player and shows it to the phone.
 */
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
class PlaybackService : MediaSessionService() {
    private var session: MediaSession? = null

    override fun onCreate() {
        super.onCreate()
        Library.init(applicationContext)
        Playback.init(applicationContext)

        // A file on the server is asked for as this phone, by the token it was paired with.
        val fromServer = DataSource.Factory {
            DefaultHttpDataSource.Factory()
                .setDefaultRequestProperties(Library.requestHeaders)
                .setConnectTimeoutMs(15_000)
                .setReadTimeoutMs(30_000)
                .createDataSource()
        }
        val player = ExoPlayer.Builder(this)
            .setMediaSourceFactory(
                DefaultMediaSourceFactory(
                    DefaultDataSource.Factory(this, fromServer),
                    // An MP3 that does not say where its seconds are can still be moved about in.
                    DefaultExtractorsFactory().setConstantBitrateSeekingEnabled(true),
                ),
            )
            // Speech: another app's sound pauses it instead of talking over it.
            .setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_SPEECH).build(), true)
            // Headphones pulled out: stop.
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .build()

        val open = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).setAction(Playback.ACTION_OPEN_PLAYER).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val made = MediaSession.Builder(this, BookPlayer(player))
            .setCallback(Callback())
            .setSessionActivity(open)
            .setMediaButtonPreferences(Playback.buttons())
            .build()
        session = made
        setMediaNotificationProvider(DefaultMediaNotificationProvider.Builder(this).build().also { it.setSmallIcon(R.drawable.ic_notification) })
        Playback.session = made
        Playback.attach(player)
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = session

    override fun onDestroy() {
        Playback.detach()
        session?.let {
            it.player.release()
            it.release()
        }
        session = null
        super.onDestroy()
    }

    /**
     * The player as the lock screen, a headset and a car see it. To them an
     * audiobook has "back a little" and "on a little" beside play, and those
     * steps cross from one file into the next.
     */
    private class BookPlayer(player: Player) : ForwardingPlayer(player) {
        override fun getAvailableCommands(): Player.Commands = super.getAvailableCommands().buildUpon()
            .removeAll(Player.COMMAND_SEEK_TO_NEXT, Player.COMMAND_SEEK_TO_PREVIOUS, Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM, Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
            .build()

        override fun isCommandAvailable(command: Int): Boolean = availableCommands.contains(command)

        override fun getSeekBackIncrement(): Long = Playback.settings.back * 1000L

        override fun getSeekForwardIncrement(): Long = Playback.settings.forward * 1000L

        override fun seekBack() = Playback.skipBack()

        override fun seekForward() = Playback.skipForward()

        override fun seekToNext() = Playback.nextChapter()

        override fun seekToNextMediaItem() = Playback.nextChapter()

        override fun seekToPrevious() = Playback.previousChapter()

        override fun seekToPreviousMediaItem() = Playback.previousChapter()
    }

    private inner class Callback : MediaSession.Callback {
        /** "Next" and "previous" on a headset or a steering wheel go by chapter. */
        override fun onMediaButtonEvent(session: MediaSession, controllerInfo: MediaSession.ControllerInfo, intent: Intent): Boolean {
            val key: KeyEvent? = if (Build.VERSION.SDK_INT >= 33) {
                intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT, KeyEvent::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT)
            }
            if (key == null || Playback.audio == null) return false
            val forward = when (key.keyCode) {
                KeyEvent.KEYCODE_MEDIA_NEXT -> true
                KeyEvent.KEYCODE_MEDIA_PREVIOUS -> false
                else -> return false
            }
            if (key.action == KeyEvent.ACTION_DOWN && key.repeatCount == 0) {
                if (forward) Playback.nextChapter() else Playback.previousChapter()
            }
            return true
        }

        /** A headset's play button with the app not running: go on with the audiobook that was last played. */
        override fun onPlaybackResumption(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            isForPlayback: Boolean,
        ): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
            val items = Playback.resumption() ?: return Futures.immediateFailedFuture(UnsupportedOperationException("No audiobook was played yet."))
            return Futures.immediateFuture(items)
        }
    }
}
