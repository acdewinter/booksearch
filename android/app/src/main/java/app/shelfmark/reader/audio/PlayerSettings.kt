package app.shelfmark.reader.audio

import android.content.Context
import java.util.Locale
import org.json.JSONObject

/** How audiobooks are played. Kept on the phone, the same for every audiobook. */
data class PlayerSettings(
    /** 0.5 to 3 times as fast as it was read. The voice keeps its pitch. */
    val speed: Float = 1f,
    /** How many seconds the two skip buttons go back and on. */
    val back: Int = 15,
    val forward: Int = 30,
    /** Pauses in the reading are cut short. */
    val skipSilence: Boolean = false,
    /** After a pause, start a little before where it stopped: the longer the pause, the further back. */
    val autoRewind: Boolean = true,
    /** The slider runs over the whole book instead of the chapter. */
    val wholeBook: Boolean = false,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("speed", speed.toDouble()).put("back", back).put("forward", forward)
        .put("skipSilence", skipSilence).put("autoRewind", autoRewind).put("wholeBook", wholeBook)

    companion object {
        private const val PREFS = "player"
        private const val KEY = "settings"
        const val MIN_SPEED = 0.5f
        const val MAX_SPEED = 3f
        val BACK = listOf(5, 10, 15, 30)
        val FORWARD = listOf(10, 15, 30, 60)

        fun load(context: Context): PlayerSettings {
            val saved = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null) ?: return PlayerSettings()
            return try {
                val o = JSONObject(saved)
                val d = PlayerSettings()
                PlayerSettings(
                    speed = o.optDouble("speed", 1.0).toFloat().coerceIn(MIN_SPEED, MAX_SPEED),
                    back = o.optInt("back", d.back).takeIf { it in BACK } ?: d.back,
                    forward = o.optInt("forward", d.forward).takeIf { it in FORWARD } ?: d.forward,
                    skipSilence = o.optBoolean("skipSilence", d.skipSilence),
                    autoRewind = o.optBoolean("autoRewind", d.autoRewind),
                    wholeBook = o.optBoolean("wholeBook", d.wholeBook),
                )
            } catch (e: Exception) {
                PlayerSettings()
            }
        }

        fun save(context: Context, settings: PlayerSettings) {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY, settings.toJson().toString()).apply()
        }

        /** The audiobook that was last played, for taking it up again from a headset. */
        fun lastBook(context: Context): String = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("last", "") ?: ""

        fun setLastBook(context: Context, bookId: String) {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString("last", bookId).apply()
        }

        /** Whether the phone was asked once already to let the player show its notification. */
        fun askedToNotify(context: Context): Boolean = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean("asked", false)

        fun setAskedToNotify(context: Context) {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean("asked", true).apply()
        }
    }
}

/** "1:02:03", or "2:03" under an hour. */
fun clock(seconds: Double): String {
    val s = seconds.coerceAtLeast(0.0).toLong()
    return if (s >= 3600) String.format(Locale.ROOT, "%d:%02d:%02d", s / 3600, (s % 3600) / 60, s % 60)
    else String.format(Locale.ROOT, "%d:%02d", s / 60, s % 60)
}

/** "5 h 12 min", the way a length is said. */
fun spoken(seconds: Double): String {
    val minutes = ((seconds.coerceAtLeast(0.0) + 30) / 60).toLong()
    val hours = minutes / 60
    return when {
        hours > 0 && minutes % 60 > 0 -> "$hours h ${minutes % 60} min"
        hours > 0 -> "$hours h"
        minutes > 0 -> "$minutes min"
        else -> "under a minute"
    }
}

/** "1×", "1.25×" */
fun speedLabel(speed: Float): String {
    val text = String.format(Locale.ROOT, "%.2f", speed).trimEnd('0').trimEnd('.')
    return "$text×"
}

/** How far back to start after a pause of so many milliseconds. */
fun rewindAfter(pauseMs: Long): Double = when {
    pauseMs < 10_000 -> 0.0
    pauseMs < 5 * 60_000 -> 3.0
    pauseMs < 60 * 60_000 -> 10.0
    else -> 20.0
}
