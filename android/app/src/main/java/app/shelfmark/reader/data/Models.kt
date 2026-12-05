package app.shelfmark.reader.data

import org.json.JSONArray
import org.json.JSONObject

/** A file of a book as the server lists it. Of a title's ebooks, only its epub is kept by this app. */
data class RemoteFile(
    val id: String,
    val name: String,
    val size: Long,
    /** Changes when the file on the server does, so a kept copy can be told to be old. */
    val version: String,
)

/** One of the files an audiobook is made of. */
data class AudioTrack(
    val name: String,
    val title: String,
    val format: String,
    val size: Long,
    /** In seconds. */
    val duration: Double,
    val version: String,
)

/** A chapter of an audiobook. `start` is in seconds from the start of the whole recording. */
data class Chapter(val title: String, val start: Double)

/**
 * An audiobook: one thing to play, however many files it is made of. Places
 * in it are seconds from the start of the whole recording.
 */
data class Audiobook(
    val id: String,
    val size: Long,
    val version: String,
    val duration: Double,
    val tracks: List<AudioTrack>,
    val chapters: List<Chapter>,
) {
    /** The second of the whole recording at which each file starts. */
    private val starts: DoubleArray = DoubleArray(tracks.size).also { out ->
        var sum = 0.0
        tracks.forEachIndexed { i, t ->
            out[i] = sum
            sum += t.duration
        }
    }

    fun trackStart(index: Int): Double = starts.getOrElse(index) { duration }

    /** The file a second of the recording is in, and how far into that file. */
    fun locate(position: Double): Pair<Int, Double> {
        if (tracks.isEmpty()) return 0 to 0.0
        val at = position.coerceIn(0.0, (duration - 0.25).coerceAtLeast(0.0))
        val index = (starts.indices.lastOrNull { starts[it] <= at } ?: 0)
        return index to (at - starts[index]).coerceAtLeast(0.0)
    }

    /** Which chapter a second of the recording is in, or -1 when the audiobook has none. */
    fun chapterAt(position: Double): Int = chapters.indices.lastOrNull { chapters[it].start <= position + 0.05 } ?: if (chapters.isEmpty()) -1 else 0

    fun chapterEnd(index: Int): Double = chapters.getOrNull(index + 1)?.start ?: duration

    fun chapterTitle(position: Double): String = chapters.getOrNull(chapterAt(position))?.title ?: ""

    companion object {
        fun fromJson(f: JSONObject): Audiobook? {
            val list = f.optJSONArray("tracks") ?: return null
            val tracks = (0 until list.length()).mapNotNull { list.optJSONObject(it) }.map { t ->
                AudioTrack(t.optString("name"), t.optString("title"), t.optString("format"), t.optLong("size"), t.optDouble("duration", 0.0), t.optString("version"))
            }
            if (tracks.isEmpty() || tracks.any { it.duration <= 0.0 }) return null
            val marks = f.optJSONArray("chapters") ?: JSONArray()
            val chapters = (0 until marks.length()).mapNotNull { marks.optJSONObject(it) }.map { Chapter(it.optString("title"), it.optDouble("start", 0.0)) }
            return Audiobook(
                id = f.optString("id"),
                size = f.optLong("size"),
                version = f.optString("version"),
                duration = tracks.sumOf { it.duration },
                tracks = tracks,
                chapters = chapters.sortedBy { it.start },
            )
        }
    }
}

/** Where a book was last read or listened to: on this phone, or as the server remembers it. */
data class Progress(
    /** How much of the whole book is behind the reader, 0 to 1. */
    val fraction: Double,
    /** An ebook: the chapter (its place in the book's reading order) and how far into it, 0 to 1. */
    val spine: Int,
    val inner: Double,
    val chapter: String,
    val updatedAt: Long,
    val device: String,
    /** Changed here and not yet told to the server. */
    val dirty: Boolean = false,
    /** An audiobook: the second of the whole recording. Below zero for an ebook. */
    val position: Double = -1.0,
) {
    val finished: Boolean get() = fraction >= 0.995

    fun toJson(): JSONObject = JSONObject()
        .put("fraction", fraction)
        .put("spine", spine)
        .put("inner", inner)
        .put("chapter", chapter)
        .put("updatedAt", updatedAt)
        .put("device", device)
        .put("dirty", dirty)
        .put("position", position)

    companion object {
        fun fromJson(o: JSONObject): Progress = Progress(
            fraction = o.optDouble("fraction", 0.0).coerceIn(0.0, 1.0),
            spine = o.optInt("spine", 0),
            inner = o.optDouble("inner", 0.0).coerceIn(0.0, 1.0),
            chapter = o.optString("chapter", ""),
            updatedAt = o.optLong("updatedAt", 0L),
            device = o.optString("device", ""),
            dirty = o.optBoolean("dirty", false),
            position = o.optDouble("position", -1.0),
        )

        /** Progress the way the server sends it: the place inside the chapter sits in "locator". */
        fun fromServer(o: JSONObject): Progress {
            val locator = o.optJSONObject("locator") ?: JSONObject()
            return Progress(
                fraction = o.optDouble("fraction", 0.0).coerceIn(0.0, 1.0),
                spine = locator.optInt("spine", -1),
                inner = locator.optDouble("inner", 0.0).coerceIn(0.0, 1.0),
                chapter = locator.optString("chapter", ""),
                updatedAt = o.optLong("updatedAt", 0L),
                device = o.optString("device", ""),
                position = locator.optDouble("position", -1.0),
            )
        }
    }
}

/** A title in the collection that can be read (it has an epub), listened to (it has an audiobook), or both. */
data class Book(
    val id: String,
    val title: String,
    val authors: List<String>,
    val series: String,
    /** A stamp of the cover; empty when the book has none. */
    val cover: String,
    val color: String,
    val addedAt: Long,
    val file: RemoteFile?,
    val audio: Audiobook?,
    /** Where the server has each of the two, by the id of the file. */
    val remote: Map<String, Progress>,
) {
    val author: String get() = authors.joinToString(", ")

    companion object {
        /** Null for a title with nothing this app can open. */
        fun fromJson(o: JSONObject): Book? {
            val files = o.optJSONArray("files") ?: return null
            var epub: RemoteFile? = null
            var audio: Audiobook? = null
            for (i in 0 until files.length()) {
                val f = files.optJSONObject(i) ?: continue
                if (f.optBoolean("missing", false)) continue
                if (epub == null && f.optString("format") == "epub") {
                    epub = RemoteFile(f.optString("id"), f.optString("name"), f.optLong("size"), f.optString("version"))
                } else if (audio == null && f.optString("kind") == "audiobook") {
                    audio = Audiobook.fromJson(f)
                }
            }
            if (epub == null && audio == null) return null
            val authors = o.optJSONArray("authors")
            val series = o.optJSONObject("series")
            val places = o.optJSONObject("places")
            val remote = HashMap<String, Progress>()
            for (id in listOfNotNull(epub?.id, audio?.id)) {
                places?.optJSONObject(id)?.let { remote[id] = Progress.fromServer(it) }
            }
            // A server from before audiobooks only says where the newest was.
            if (places == null) {
                o.optJSONObject("progress")?.let { p -> if (p.optString("file") == epub?.id) remote[p.optString("file")] = Progress.fromServer(p) }
            }
            return Book(
                id = o.optString("id"),
                title = o.optString("title", "Untitled"),
                authors = (0 until (authors?.length() ?: 0)).map { authors!!.optString(it) },
                series = series?.let { s ->
                    val name = s.optString("name")
                    if (s.isNull("position")) name else "$name #${s.optDouble("position").let { if (it % 1.0 == 0.0) it.toInt().toString() else it.toString() }}"
                } ?: "",
                cover = o.optString("cover", ""),
                color = o.optString("color", ""),
                addedAt = o.optLong("addedAt", 0L),
                file = epub,
                audio = audio,
                remote = remote,
            )
        }
    }
}

/**
 * How a book's text and its audiobook go together: points of
 * [place in the text as a fraction of the book, second of the recording],
 * both rising. The server works them out (chapter by chapter where it can);
 * between two points the place moves evenly.
 */
data class SyncMap(
    val ebook: String,
    val audio: String,
    /** "chapters" when the chapters of the two were paired, "rough" when only the whole was laid over the whole. */
    val quality: String,
    val points: List<DoubleArray>,
) {
    private fun along(value: Double, from: Int, to: Int): Double {
        if (points.size < 2) return 0.0
        if (value <= points.first()[from]) return points.first()[to]
        if (value >= points.last()[from]) return points.last()[to]
        for (i in 1 until points.size) {
            if (value > points[i][from]) continue
            val a = points[i - 1]
            val b = points[i]
            val span = b[from] - a[from]
            return if (span > 0) a[to] + (value - a[from]) / span * (b[to] - a[to]) else a[to]
        }
        return points.last()[to]
    }

    /** The second of the recording that goes with a place in the text. */
    fun toAudio(fraction: Double): Double = along(fraction, 0, 1)

    /** The place in the text that goes with a second of the recording. */
    fun toText(seconds: Double): Double = along(seconds, 1, 0).coerceIn(0.0, 1.0)

    fun toJson(): JSONObject = JSONObject()
        .put("ebook", ebook).put("audio", audio).put("quality", quality)
        .put("points", JSONArray().also { list -> points.forEach { list.put(JSONArray().put(it[0]).put(it[1])) } })

    companion object {
        fun fromJson(o: JSONObject): SyncMap? {
            val list = o.optJSONArray("points") ?: return null
            val points = (0 until list.length()).mapNotNull { list.optJSONArray(it) }.filter { it.length() >= 2 }.map { doubleArrayOf(it.optDouble(0), it.optDouble(1)) }
            if (points.size < 2) return null
            return SyncMap(o.optString("ebook"), o.optString("audio"), o.optString("quality", "rough"), points)
        }

        /** With nothing better known: as far through the one as through the other. */
        fun even(ebook: String, audio: Audiobook): SyncMap =
            SyncMap(ebook, audio.id, "rough", listOf(doubleArrayOf(0.0, 0.0), doubleArrayOf(1.0, audio.duration)))
    }
}

/** A place in an audiobook that was marked to come back to. */
data class Bookmark(val position: Double, val chapter: String, val createdAt: Long) {
    fun toJson(): JSONObject = JSONObject().put("position", position).put("chapter", chapter).put("createdAt", createdAt)

    companion object {
        fun fromJson(o: JSONObject) = Bookmark(o.optDouble("position", 0.0), o.optString("chapter"), o.optLong("createdAt"))
    }
}

/** What went wrong, in words fit to show. */
class ApiException(message: String, val status: Int = 0) : Exception(message)
