package app.shelfmark.reader

import app.shelfmark.reader.audio.clock
import app.shelfmark.reader.audio.rewindAfter
import app.shelfmark.reader.audio.speedLabel
import app.shelfmark.reader.audio.spoken
import app.shelfmark.reader.data.Audiobook
import app.shelfmark.reader.data.Book
import app.shelfmark.reader.data.Progress
import app.shelfmark.reader.data.SyncMap
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Audiobooks as the server lists them, places in them, and how they go with a book's text. */
class AudiobookTest {
    private fun track(name: String, seconds: Double) = JSONObject()
        .put("name", name).put("title", name).put("format", "mp3").put("size", 1000).put("duration", seconds).put("version", "v-$name")

    private fun audiobook() = JSONObject()
        .put("id", "f_audio").put("name", "Recording").put("format", "mp3").put("kind", "audiobook").put("size", 3000).put("version", "v1")
        .put("duration", 600.0)
        .put("tracks", JSONArray().put(track("01", 100.0)).put(track("02", 200.0)).put(track("03", 300.0)))
        .put("chapters", JSONArray()
            .put(JSONObject().put("title", "Chapter 1").put("start", 0.0))
            .put(JSONObject().put("title", "Chapter 2").put("start", 100.0))
            .put(JSONObject().put("title", "Chapter 3").put("start", 300.0)))

    private fun epub() = JSONObject().put("id", "f_text").put("name", "Book.epub").put("format", "epub").put("kind", "ebook").put("size", 500).put("version", "e1")

    private fun title(vararg files: JSONObject) = JSONObject()
        .put("id", "b1").put("title", "The Book").put("authors", JSONArray().put("A. Writer"))
        .put("files", JSONArray().also { list -> files.forEach { list.put(it) } })

    @Test
    fun aPlaceIsFoundInTheRightFile() {
        val audio = Audiobook.fromJson(audiobook())!!
        assertEquals(600.0, audio.duration, 0.0)
        assertEquals(0 to 0.0, audio.locate(0.0))
        assertEquals(0, audio.locate(99.5).first)
        assertEquals(1, audio.locate(100.0).first)
        assertEquals(50.0, audio.locate(150.0).second, 1e-9)
        assertEquals(2, audio.locate(450.0).first)
        assertEquals(150.0, audio.locate(450.0).second, 1e-9)
        // Past the end is the end of the last file, not a file that is not there.
        assertEquals(2, audio.locate(9999.0).first)
        assertEquals(300.0, audio.trackStart(2), 0.0)
    }

    @Test
    fun chaptersAreToldFromThePlace() {
        val audio = Audiobook.fromJson(audiobook())!!
        assertEquals(0, audio.chapterAt(0.0))
        assertEquals(1, audio.chapterAt(100.0))
        assertEquals(1, audio.chapterAt(299.0))
        assertEquals(2, audio.chapterAt(599.0))
        assertEquals(300.0, audio.chapterEnd(1), 0.0)
        assertEquals(600.0, audio.chapterEnd(2), 0.0)
        assertEquals("Chapter 2", audio.chapterTitle(120.0))

        val bare = Audiobook.fromJson(audiobook().put("chapters", JSONArray()))!!
        assertEquals(-1, bare.chapterAt(50.0))
        assertEquals("", bare.chapterTitle(50.0))
    }

    @Test
    fun aTitleCanHaveTheTextTheRecordingOrBoth() {
        val both = Book.fromJson(title(epub(), audiobook()))!!
        assertEquals("f_text", both.file!!.id)
        assertEquals("f_audio", both.audio!!.id)

        val listened = Book.fromJson(title(audiobook()))!!
        assertNull(listened.file)
        assertEquals(3, listened.audio!!.tracks.size)

        // A PDF alone is nothing this app can open; a recording whose files are gone is not either.
        assertNull(Book.fromJson(title(JSONObject().put("id", "f_pdf").put("format", "pdf").put("kind", "ebook"))))
        assertNull(Book.fromJson(title(audiobook().put("missing", true))))
    }

    @Test
    fun eachOfTheTwoHasItsOwnPlace() {
        val json = title(epub(), audiobook()).put("places", JSONObject()
            .put("f_text", JSONObject().put("fraction", 0.25).put("updatedAt", 100L).put("device", "Tablet").put("locator", JSONObject().put("spine", 3).put("inner", 0.5)))
            .put("f_audio", JSONObject().put("fraction", 0.5).put("updatedAt", 200L).put("device", "Phone").put("locator", JSONObject().put("position", 300.0).put("chapter", "Chapter 3"))))
        val book = Book.fromJson(json)!!
        assertEquals(3, book.remote["f_text"]!!.spine)
        assertEquals(-1.0, book.remote["f_text"]!!.position, 0.0)
        assertEquals(300.0, book.remote["f_audio"]!!.position, 0.0)
        assertEquals("Chapter 3", book.remote["f_audio"]!!.chapter)

        // What is kept on the phone comes back as it was.
        val kept = Progress.fromJson(book.remote["f_audio"]!!.toJson())
        assertEquals(300.0, kept.position, 0.0)
        assertEquals(0.5, kept.fraction, 0.0)
    }

    @Test
    fun thePlaceIsCarriedBetweenTextAndRecording() {
        // The story is from a tenth to nine tenths of the text; the recording has a minute of credits at each end.
        val sync = SyncMap.fromJson(JSONObject().put("ebook", "f_text").put("audio", "f_audio").put("quality", "chapters").put("points", JSONArray()
            .put(JSONArray().put(0.0).put(0.0))
            .put(JSONArray().put(0.1).put(60.0))
            .put(JSONArray().put(0.5).put(300.0))
            .put(JSONArray().put(0.9).put(540.0))
            .put(JSONArray().put(1.0).put(600.0))))!!
        assertEquals(60.0, sync.toAudio(0.1), 1e-9)
        assertEquals(180.0, sync.toAudio(0.3), 1e-9)
        assertEquals(0.3, sync.toText(180.0), 1e-9)
        assertEquals(0.7, sync.toText(420.0), 1e-9)
        assertEquals(600.0, sync.toAudio(1.0), 1e-9)
        assertEquals(0.0, sync.toText(-5.0), 1e-9)
        assertEquals(1.0, sync.toText(9999.0), 1e-9)
        // There and back comes out where it started.
        for (f in listOf(0.05, 0.2, 0.55, 0.95)) assertEquals(f, sync.toText(sync.toAudio(f)), 1e-9)

        val again = SyncMap.fromJson(sync.toJson())!!
        assertEquals(sync.points.size, again.points.size)
        assertEquals("chapters", again.quality)
        assertNull(SyncMap.fromJson(JSONObject().put("points", JSONArray().put(JSONArray().put(0.0).put(0.0)))))

        // With nothing known, as far through the one as through the other.
        val even = SyncMap.even("f_text", Audiobook.fromJson(audiobook())!!)
        assertEquals(150.0, even.toAudio(0.25), 1e-9)
        assertNotNull(even)
    }

    @Test
    fun timesAreSaidPlainly() {
        assertEquals("0:05", clock(5.4))
        assertEquals("12:03", clock(723.0))
        assertEquals("1:02:03", clock(3723.0))
        assertEquals("5 h 12 min", spoken(5 * 3600 + 12 * 60.0))
        assertEquals("2 h", spoken(7200.0))
        assertEquals("under a minute", spoken(20.0))
        assertEquals("1×", speedLabel(1f))
        assertEquals("1.25×", speedLabel(1.25f))
        assertEquals("0.8×", speedLabel(0.8f))
        assertEquals(0.0, rewindAfter(2_000), 0.0)
        assertTrue(rewindAfter(60_000) > 0)
        assertTrue(rewindAfter(24 * 3600_000L) >= rewindAfter(10 * 60_000))
    }
}
