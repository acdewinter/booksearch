package app.shelfmark.reader.data

import android.content.Context
import android.os.Build
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

/** How a download is going. `fraction` is -1 while the size is not known. */
data class Downloading(val fraction: Float, val job: Job)

/**
 * Everything the app keeps: which server it is paired with, the collection as
 * last fetched, the books and audiobooks kept on this phone, and where each
 * was read or listened to.
 *
 * Kept in the app's own files: `state.json` (the pairing, the progress, the
 * bookmarks, and how each book's text and recording go together),
 * `collection.json` (the last answer from the server, for when there is no
 * connection), `books/` (the epubs), `audio/` (the audiobooks, a folder each)
 * and `covers/`.
 */
object Library {
    private lateinit var dir: File
    private lateinit var cacheDir: File
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    var server by mutableStateOf("")
        private set
    var token by mutableStateOf("")
        private set
    var deviceName by mutableStateOf("")
        private set

    var books by mutableStateOf(listOf<Book>())
        private set
    var refreshing by mutableStateOf(false)
        private set
    var lastError by mutableStateOf("")
    var syncedAt by mutableStateOf(0L)
        private set

    /** file id -> the copy on this phone is this version of the server's file */
    private val kept = mutableStateMapOf<String, String>()
    /** "audiobook id/number of the file" -> the same, for each file of an audiobook */
    private val keptTracks = mutableStateMapOf<String, String>()
    /** file id -> where it was read or listened to on this phone */
    val progress = mutableStateMapOf<String, Progress>()
    /** file id (an epub's or an audiobook's) -> how its download is going */
    val downloading = mutableStateMapOf<String, Downloading>()
    /** audiobook id -> the places marked in it */
    val bookmarks = mutableStateMapOf<String, List<Bookmark>>()
    /** book id -> how its text and recording go together, and the versions of the two that is true of */
    private val syncs = HashMap<String, Pair<String, SyncMap>>()

    val paired: Boolean get() = server.isNotEmpty()

    private val stateFile get() = File(dir, "state.json")
    private val collectionFile get() = File(dir, "collection.json")
    private val booksDir get() = File(dir, "books")
    private val audioDir get() = File(dir, "audio")
    private val coversDir get() = File(cacheDir, "covers")

    fun init(context: Context) {
        if (::dir.isInitialized) return
        dir = context.filesDir
        cacheDir = context.cacheDir
        deviceName = defaultDeviceName()
        try {
            val saved = JSONObject(stateFile.readText())
            server = saved.optString("server")
            token = saved.optString("token")
            deviceName = saved.optString("deviceName", deviceName)
            saved.optJSONObject("kept")?.let { o -> o.keys().forEach { kept[it] = o.optString(it) } }
            saved.optJSONObject("keptTracks")?.let { o -> o.keys().forEach { keptTracks[it] = o.optString(it) } }
            saved.optJSONObject("progress")?.let { o -> o.keys().forEach { id -> o.optJSONObject(id)?.let { progress[id] = Progress.fromJson(it) } } }
            saved.optJSONObject("bookmarks")?.let { o ->
                o.keys().forEach { id ->
                    val list = o.optJSONArray(id) ?: return@forEach
                    bookmarks[id] = (0 until list.length()).mapNotNull { list.optJSONObject(it) }.map { Bookmark.fromJson(it) }
                }
            }
            saved.optJSONObject("syncs")?.let { o ->
                o.keys().forEach { id ->
                    val entry = o.optJSONObject(id) ?: return@forEach
                    SyncMap.fromJson(entry)?.let { syncs[id] = entry.optString("stamp") to it }
                }
            }
        } catch (e: Exception) {
            // nothing saved yet
        }
        // A book whose file is gone (cleared by hand) is no longer kept.
        kept.keys.toList().forEach { if (!bookFile(it).exists()) kept.remove(it) }
        try {
            readCollection(JSONObject(collectionFile.readText()))
        } catch (e: Exception) {
            // fetched when the app opens
        }
        // The same for the files of an audiobook.
        for (book in books) {
            val audio = book.audio ?: continue
            audio.tracks.indices.forEach { i -> if (isTrackKept(audio, i) && !trackFile(audio, i).exists()) keptTracks.remove(trackKey(audio.id, i)) }
        }
    }

    private fun defaultDeviceName(): String {
        val model = Build.MODEL ?: "Android phone"
        val maker = (Build.MANUFACTURER ?: "").replaceFirstChar { it.uppercase() }
        return if (maker.isEmpty() || model.startsWith(maker, ignoreCase = true)) model else "$maker $model"
    }

    private fun saveState() {
        val keptJson = JSONObject()
        kept.forEach { (id, version) -> keptJson.put(id, version) }
        val tracksJson = JSONObject()
        keptTracks.forEach { (id, version) -> tracksJson.put(id, version) }
        val progressJson = JSONObject()
        progress.forEach { (id, p) -> progressJson.put(id, p.toJson()) }
        val bookmarksJson = JSONObject()
        bookmarks.forEach { (id, list) -> bookmarksJson.put(id, org.json.JSONArray().also { out -> list.forEach { out.put(it.toJson()) } }) }
        val syncsJson = JSONObject()
        syncs.forEach { (id, entry) -> syncsJson.put(id, entry.second.toJson().put("stamp", entry.first)) }
        val text = JSONObject()
            .put("server", server).put("token", token).put("deviceName", deviceName)
            .put("kept", keptJson).put("keptTracks", tracksJson).put("progress", progressJson)
            .put("bookmarks", bookmarksJson).put("syncs", syncsJson)
            .toString()
        try {
            val tmp = File(dir, "state.json.tmp")
            tmp.writeText(text)
            tmp.renameTo(stateFile)
        } catch (e: Exception) {
            // kept in memory; written at the next change
        }
    }

    private fun readCollection(json: JSONObject) {
        val list = json.optJSONArray("books") ?: return
        val found = ArrayList<Book>()
        for (i in 0 until list.length()) {
            list.optJSONObject(i)?.let { Book.fromJson(it) }?.let { found.add(it) }
        }
        books = found
    }

    private fun api() = Api(server, token)

    /** What a player needs to fetch a file from the server by itself. */
    val requestHeaders: Map<String, String> get() = api().headers

    // ----------------------------------------------------------------- pairing

    /**
     * Connect this phone to a Shelfmark server. `code` is the pairing code
     * shown there; it may be empty for a server that has no sign-in.
     * Throws ApiException with a message fit to show.
     */
    suspend fun pair(address: String, code: String) {
        val clean = Api.cleanAddress(address)
        if (clean.isEmpty()) throw ApiException("Enter the address of your Shelfmark.")
        val open = Api(clean, "")
        val session = open.session()
        var newToken = ""
        if (session.optBoolean("authRequired", false)) {
            if (code.isBlank()) throw ApiException("This Shelfmark needs a pairing code. Open it in a browser, go to Collection, then Reader app.")
            newToken = open.pair(code.trim(), deviceName)
        }
        // Books kept from another server do not belong to this one.
        if (server.isNotEmpty() && server != clean) forgetEverything()
        server = clean
        token = newToken
        saveState()
        refresh()
    }

    /** Leave the server: the pairing, the books kept here and what was read are all forgotten. */
    fun unpair() {
        // The server is told, if it can be reached; the phone forgets either way.
        if (token.isNotEmpty()) {
            val leaving = api()
            scope.launch {
                try {
                    leaving.leave()
                } catch (e: ApiException) {
                    // It can still be removed in Shelfmark, under Reader app.
                }
            }
        }
        forgetEverything()
        server = ""
        token = ""
        saveState()
    }

    private fun forgetEverything() {
        downloading.values.forEach { it.job.cancel() }
        downloading.clear()
        booksDir.deleteRecursively()
        audioDir.deleteRecursively()
        coversDir.deleteRecursively()
        collectionFile.delete()
        kept.clear()
        keptTracks.clear()
        bookmarks.clear()
        syncs.clear()
        progress.clear()
        books = emptyList()
        syncedAt = 0L
    }

    // -------------------------------------------------------------- collection

    /** Fetch the collection again, after telling the server what was read here. */
    suspend fun refresh() {
        if (!paired || refreshing) return
        refreshing = true
        lastError = ""
        try {
            pushProgress()
            val json = api().collection()
            withContext(Dispatchers.IO) { collectionFile.writeText(json.toString()) }
            readCollection(json)
            syncedAt = System.currentTimeMillis()
            // What was read or heard elsewhere since replaces what this phone knew, unless it has news of its own.
            var changed = false
            for (book in books) {
                for ((id, remote) in book.remote) {
                    val mine = progress[id]
                    if (mine == null || (!mine.dirty && remote.updatedAt > mine.updatedAt)) {
                        progress[id] = remote
                        changed = true
                    }
                }
            }
            // A book whose file changed on the server is fetched again when it is next opened.
            for (book in books) {
                val file = book.file ?: continue
                val have = kept[file.id] ?: continue
                if (have != file.version && downloading[file.id] == null) {
                    bookFile(file.id).delete()
                    kept.remove(file.id)
                    changed = true
                }
            }
            // The same for each file of an audiobook.
            for (book in books) {
                val audio = book.audio ?: continue
                if (downloading[audio.id] != null) continue
                audio.tracks.forEachIndexed { i, track ->
                    val have = keptTracks[trackKey(audio.id, i)] ?: return@forEachIndexed
                    if (have != track.version) {
                        trackFile(audio, i).delete()
                        keptTracks.remove(trackKey(audio.id, i))
                        changed = true
                    }
                }
            }
            if (changed) saveState()
            // Fetched while there is a connection, so that reading and listening stay in step without one.
            scope.launch {
                for (book in books) if (book.file != null && book.audio != null) fetchSync(book)
            }
        } catch (e: ApiException) {
            lastError = e.message ?: "Something went wrong."
            if (e.status == 401) lastError = "This phone is no longer paired. Pair it again from Shelfmark."
        } finally {
            refreshing = false
        }
    }

    // ------------------------------------------------------------------ files

    fun bookFile(fileId: String): File = File(booksDir, "${fileId.replace(Regex("[^A-Za-z0-9_-]"), "_")}.epub")

    /** Whether the book's epub is on this phone. */
    fun isKept(book: Book): Boolean = book.file != null && kept.containsKey(book.file.id)

    /** Bring a book's epub onto this phone. `onDone(true)` when it is ready to open. */
    fun download(book: Book, onDone: (Boolean) -> Unit = {}) {
        val file = book.file ?: return
        val id = file.id
        if (downloading.containsKey(id)) return
        val job = scope.launch {
            try {
                api().download("/api/collection/file?id=" + java.net.URLEncoder.encode(id, "UTF-8"), bookFile(id)) { received, total ->
                    val fraction = if (total > 0) (received.toDouble() / total).toFloat() else -1f
                    scope.launch { downloading[id]?.let { downloading[id] = it.copy(fraction = fraction) } }
                }
                kept[id] = file.version
                saveState()
                downloading.remove(id)
                onDone(true)
            } catch (e: ApiException) {
                downloading.remove(id)
                lastError = e.message ?: "The download did not work."
                onDone(false)
            } catch (e: kotlinx.coroutines.CancellationException) {
                downloading.remove(id)
                throw e
            }
        }
        downloading[id] = Downloading(0f, job)
    }

    /** Stop the download of an epub or an audiobook, by the id of the file. */
    fun cancelDownload(fileId: String?) {
        downloading.remove(fileId ?: return)?.job?.cancel()
    }

    /** Take a book's epub off this phone. Where it was read is kept. */
    fun removeFromPhone(book: Book) {
        val file = book.file ?: return
        cancelDownload(file.id)
        bookFile(file.id).delete()
        File(booksDir, bookFile(file.id).name + ".part").delete()
        kept.remove(file.id)
        saveState()
    }

    // -------------------------------------------------------------- audiobooks

    private fun trackKey(audioId: String, index: Int) = "$audioId/$index"

    private fun safe(name: String) = name.replace(Regex("[^A-Za-z0-9_-]"), "_")

    fun trackFile(audio: Audiobook, index: Int): File =
        File(File(audioDir, safe(audio.id)), "$index.${safe(audio.tracks[index].format).ifEmpty { "audio" }}")

    /** Whether one file of an audiobook is on this phone. */
    fun isTrackKept(audio: Audiobook, index: Int): Boolean = keptTracks.containsKey(trackKey(audio.id, index))

    /** How many of an audiobook's files are on this phone. */
    fun tracksKept(audio: Audiobook): Int = audio.tracks.indices.count { isTrackKept(audio, it) }

    /** Whether the whole audiobook is on this phone, so that it plays without a connection. */
    fun isAudioKept(audio: Audiobook): Boolean = tracksKept(audio) == audio.tracks.size

    /** Where one file of an audiobook is played from: this phone when it is here, the server otherwise. */
    fun trackSource(audio: Audiobook, index: Int): String =
        if (isTrackKept(audio, index)) android.net.Uri.fromFile(trackFile(audio, index)).toString() else api().trackUrl(audio.id, index)

    /** Bring a whole audiobook onto this phone, one file after the other. It can be listened to meanwhile. */
    fun downloadAudio(book: Book, onDone: (Boolean) -> Unit = {}) {
        val audio = book.audio ?: return
        if (downloading.containsKey(audio.id)) return
        val job = scope.launch {
            try {
                val total = audio.tracks.sumOf { it.size }.coerceAtLeast(1L)
                var before = 0L
                audio.tracks.forEachIndexed { i, track ->
                    if (!isTrackKept(audio, i)) {
                        api().download(Api.trackPath(audio.id, i), trackFile(audio, i)) { received, _ ->
                            val fraction = ((before + received).toDouble() / total).toFloat().coerceIn(0f, 1f)
                            scope.launch { downloading[audio.id]?.let { downloading[audio.id] = it.copy(fraction = fraction) } }
                        }
                        keptTracks[trackKey(audio.id, i)] = track.version
                        saveState()
                    }
                    before += track.size
                }
                downloading.remove(audio.id)
                onDone(true)
            } catch (e: ApiException) {
                downloading.remove(audio.id)
                lastError = e.message ?: "The download did not work."
                onDone(false)
            } catch (e: kotlinx.coroutines.CancellationException) {
                downloading.remove(audio.id)
                throw e
            }
        }
        downloading[audio.id] = Downloading(tracksKept(audio).toFloat() / audio.tracks.size, job)
    }

    /** Take an audiobook off this phone. Where it was listened to is kept, and so are its bookmarks. */
    fun removeAudioFromPhone(book: Book) {
        val audio = book.audio ?: return
        cancelDownload(audio.id)
        File(audioDir, safe(audio.id)).deleteRecursively()
        audio.tracks.indices.forEach { keptTracks.remove(trackKey(audio.id, it)) }
        saveState()
    }

    /** How much room the kept files of an audiobook take on this phone, in bytes. */
    fun audioBytesKept(audio: Audiobook): Long = audio.tracks.indices.filter { isTrackKept(audio, it) }.sumOf { audio.tracks[it].size }

    // ------------------------------------------------- reading and listening

    private fun syncStamp(book: Book) = "${book.file?.version}|${book.audio?.version}"

    private suspend fun fetchSync(book: Book): SyncMap? {
        val file = book.file ?: return null
        val audio = book.audio ?: return null
        val stamp = syncStamp(book)
        syncs[book.id]?.let { (have, map) -> if (have == stamp && map.ebook == file.id && map.audio == audio.id) return map }
        return try {
            val map = api().sync(book.id)?.let { SyncMap.fromJson(it) } ?: return null
            if (map.ebook != file.id || map.audio != audio.id) return null
            syncs[book.id] = stamp to map
            saveState()
            map
        } catch (e: ApiException) {
            null
        }
    }

    /**
     * How a book's text and its recording go together, for carrying the place from one to the
     * other. From the server when it can be had; otherwise what was fetched before, or, with
     * nothing known, as far through the one as through the other.
     */
    suspend fun syncMap(book: Book): SyncMap? {
        val file = book.file ?: return null
        val audio = book.audio ?: return null
        return fetchSync(book) ?: knownSync(book) ?: SyncMap.even(file.id, audio)
    }

    /** The same without asking the server. */
    fun knownSync(book: Book): SyncMap? {
        val file = book.file ?: return null
        val audio = book.audio ?: return null
        return syncs[book.id]?.second?.takeIf { it.ebook == file.id && it.audio == audio.id } ?: SyncMap.even(file.id, audio)
    }

    /** Which of the two a book was last open in: true when it was listened to after it was last read. */
    fun lastListened(book: Book): Boolean {
        val audio = book.audio ?: return false
        val file = book.file ?: return true
        return (progress[audio.id]?.updatedAt ?: 0L) > (progress[file.id]?.updatedAt ?: 0L)
    }

    /** When a title was last read or listened to on, for putting what is in hand first. */
    fun lastTouched(book: Book): Long = listOfNotNull(book.file?.id, book.audio?.id)
        .mapNotNull { progress[it] }.filter { !it.finished && it.fraction > 0 }.maxOfOrNull { it.updatedAt } ?: 0L

    // -------------------------------------------------------------- bookmarks

    fun addBookmark(audio: Audiobook, position: Double) {
        val mark = Bookmark(position, audio.chapterTitle(position), System.currentTimeMillis())
        bookmarks[audio.id] = ((bookmarks[audio.id] ?: emptyList()).filter { kotlin.math.abs(it.position - position) > 2.0 } + mark).sortedBy { it.position }
        saveState()
    }

    fun removeBookmark(audio: Audiobook, mark: Bookmark) {
        bookmarks[audio.id] = (bookmarks[audio.id] ?: emptyList()).filter { it != mark }
        saveState()
    }

    // ----------------------------------------------------------------- covers

    private fun coverPath(book: Book) = File(coversDir, "${book.id}-${book.cover}".replace(Regex("[^A-Za-z0-9_-]"), "_"))

    /** The cover as far as it is on this phone already, without asking the server. */
    fun coverIfKept(book: Book): File? = coverPath(book).takeIf { book.cover.isNotEmpty() && it.exists() && it.length() > 0 }

    /** A book's cover, fetched once and then kept. Null when it has none or it cannot be had right now. */
    suspend fun cover(book: Book): File? {
        if (book.cover.isEmpty()) return null
        val file = coverPath(book)
        if (file.exists() && file.length() > 0) return file
        return try {
            api().download("/api/collection/cover?book=" + java.net.URLEncoder.encode(book.id, "UTF-8") + "&v=" + book.cover, file)
            file
        } catch (e: ApiException) {
            null
        }
    }

    // --------------------------------------------------------------- progress

    /** Remember where the reader is in a book. Sent to the server by pushProgress(). */
    fun setProgress(fileId: String, fraction: Double, spine: Int, inner: Double, chapter: String) {
        progress[fileId] = Progress(fraction.coerceIn(0.0, 1.0), spine, inner.coerceIn(0.0, 1.0), chapter, System.currentTimeMillis(), deviceName, dirty = true)
    }

    /** Remember where the listener is in an audiobook: the second of the whole recording. */
    fun setAudioProgress(audio: Audiobook, position: Double) {
        val at = position.coerceIn(0.0, audio.duration)
        val fraction = if (audio.duration > 0) (at / audio.duration).coerceIn(0.0, 1.0) else 0.0
        progress[audio.id] = Progress(
            // The last seconds are credits: close enough to the end is the end.
            fraction = if (audio.duration - at < 20.0) 1.0 else fraction,
            spine = -1, inner = 0.0, chapter = audio.chapterTitle(at), updatedAt = System.currentTimeMillis(), device = deviceName, dirty = true, position = at,
        )
    }

    fun persist() = saveState()

    /** Tell the server everything that was read here and not sent yet. Quiet when there is no connection. */
    suspend fun pushProgress() {
        if (!paired) return
        var changed = false
        for ((fileId, mine) in progress.toMap()) {
            if (!mine.dirty) continue
            try {
                val stored = api().sendProgress(fileId, mine)
                // Unless the reader moved on meanwhile, what the server keeps is now what this phone knows.
                if (progress[fileId] == mine) {
                    progress[fileId] = if (stored.updatedAt > mine.updatedAt) stored else mine.copy(dirty = false)
                    changed = true
                }
            } catch (e: ApiException) {
                if (e.status == 404) {
                    // The book left the collection: nothing to tell.
                    progress[fileId] = mine.copy(dirty = false)
                    changed = true
                } else {
                    break
                }
            }
        }
        if (changed) saveState()
    }

    /** What the server knows about a book, when that is newer than what this phone knows. */
    suspend fun newerElsewhere(fileId: String): Progress? {
        if (!paired) return null
        return try {
            val remote = api().progress(fileId) ?: return null
            val mine = progress[fileId]
            if (mine == null || (remote.updatedAt > mine.updatedAt + 5_000 && remote.device != deviceName)) remote else null
        } catch (e: ApiException) {
            null
        }
    }
}
