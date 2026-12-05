package app.shelfmark.reader.data

import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import org.json.JSONObject

/**
 * The Shelfmark server, as far as this app talks to it: pairing, the
 * collection, its files and covers, reading and listening progress, and how
 * a title's ebook and audiobook go together.
 *
 * @param server the address the server is opened at, such as https://books.example.com
 * @param token  the token this device was given when it was paired; empty for a server without sign-in
 */
class Api(server: String, private val token: String) {
    val server: String = cleanAddress(server)

    private fun open(path: String, method: String = "GET"): HttpURLConnection {
        val connection = URL(server + path).openConnection() as HttpURLConnection
        connection.requestMethod = method
        connection.connectTimeout = 12_000
        connection.readTimeout = 30_000
        connection.setRequestProperty("Accept", "application/json")
        connection.setRequestProperty("User-Agent", USER_AGENT)
        if (token.isNotEmpty()) connection.setRequestProperty("Authorization", "Bearer $token")
        return connection
    }

    /** The server's own words when it refused, or a plain sentence when it said nothing readable. */
    private fun failure(connection: HttpURLConnection): ApiException {
        val status = connection.responseCode
        val body = try {
            connection.errorStream?.bufferedReader()?.use { it.readText() } ?: ""
        } catch (e: IOException) {
            ""
        }
        val said = try {
            JSONObject(body).optString("error")
        } catch (e: Exception) {
            ""
        }
        val message = when {
            said.isNotEmpty() -> said
            status == 401 -> "This phone is no longer paired with Shelfmark. Pair it again."
            status == 404 -> "Shelfmark was not found at this address."
            else -> "The server answered with an error ($status)."
        }
        return ApiException(message, status)
    }

    private suspend fun <T> call(block: () -> T): T = withContext(Dispatchers.IO) {
        try {
            block()
        } catch (e: ApiException) {
            throw e
        } catch (e: IOException) {
            throw ApiException("Shelfmark could not be reached. Check the address and your connection.")
        } catch (e: Exception) {
            throw ApiException("The server sent an answer that could not be read.")
        }
    }

    private fun json(path: String, body: JSONObject? = null): JSONObject {
        val connection = open(path, if (body == null) "GET" else "POST")
        try {
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.outputStream.use { it.write(body.toString().toByteArray()) }
            }
            if (connection.responseCode !in 200..299) throw failure(connection)
            return JSONObject(connection.inputStream.bufferedReader().use { it.readText() })
        } finally {
            connection.disconnect()
        }
    }

    /** Whether the server wants a sign-in at all, and whether this device has one. */
    suspend fun session(): JSONObject = call { json("/api/session") }

    /** Trade a pairing code for a token. Returns the token. */
    suspend fun pair(code: String, deviceName: String): String = call {
        json("/api/pair", JSONObject().put("code", code).put("name", deviceName)).getString("token")
    }

    /** Tell the server this device is leaving, so its token stops working there too. */
    suspend fun leave() {
        call { json("/api/devices/leave", JSONObject()) }
    }

    /** The collection: every title, its files, and where each was last read or listened to. */
    suspend fun collection(): JSONObject = call { json("/api/collection") }

    suspend fun progress(fileId: String): Progress? = call {
        json("/api/collection/progress?file=" + URLEncoder.encode(fileId, "UTF-8")).optJSONObject("progress")?.let { Progress.fromServer(it) }
    }

    /** Tell the server where the reader is. It answers with what it keeps, which may be newer. */
    suspend fun sendProgress(fileId: String, progress: Progress): Progress = call {
        // An ebook's place is a chapter and how far into it; an audiobook's is a second of the recording.
        val locator = JSONObject().put("chapter", progress.chapter)
        if (progress.position >= 0) locator.put("position", progress.position) else locator.put("spine", progress.spine).put("inner", progress.inner)
        val body = JSONObject()
            .put("file", fileId)
            .put("fraction", progress.fraction)
            .put("updatedAt", progress.updatedAt)
            .put("device", progress.device)
            .put("locator", locator)
        Progress.fromServer(json("/api/collection/progress", body).getJSONObject("progress"))
    }

    /** How a title's ebook and audiobook go together. Null when the server has no such thing for it. */
    suspend fun sync(bookId: String): JSONObject? = call {
        json("/api/collection/sync?book=" + URLEncoder.encode(bookId, "UTF-8")).optJSONObject("sync")
    }

    /** Where one file of an audiobook is fetched or played from. */
    fun trackUrl(audioId: String, track: Int): String = server + trackPath(audioId, track)

    /** What a request for a file has to carry for the server to answer it. */
    val headers: Map<String, String>
        get() = if (token.isEmpty()) mapOf("User-Agent" to USER_AGENT) else mapOf("User-Agent" to USER_AGENT, "Authorization" to "Bearer $token")

    /**
     * Fetch a file into `target`, by way of `target.part`. A download that broke
     * off earlier continues where it stopped.
     */
    suspend fun download(path: String, target: File, onProgress: (received: Long, total: Long) -> Unit = { _, _ -> }) = withContext(Dispatchers.IO) {
        val part = File(target.parentFile, target.name + ".part")
        target.parentFile?.mkdirs()
        try {
            var have = if (part.exists()) part.length() else 0L
            val connection = open(path)
            connection.setRequestProperty("Accept", "*/*")
            connection.readTimeout = 60_000
            if (have > 0) connection.setRequestProperty("Range", "bytes=$have-")
            try {
                val status = connection.responseCode
                if (status == 416) {
                    // What was kept is no use (the file changed): start over.
                    part.delete()
                    throw ApiException("The download has to start again. Try once more.")
                }
                if (status != 200 && status != 206) throw failure(connection)
                if (status == 200) have = 0L
                val total = have + connection.contentLengthLong.coerceAtLeast(0L)
                connection.inputStream.use { input ->
                    java.io.FileOutputStream(part, status == 206).use { output ->
                        val buffer = ByteArray(64 * 1024)
                        var received = have
                        var told = 0L
                        while (true) {
                            currentCoroutineContext().ensureActive()
                            val n = input.read(buffer)
                            if (n < 0) break
                            output.write(buffer, 0, n)
                            received += n
                            if (received - told > 96 * 1024) {
                                told = received
                                onProgress(received, total)
                            }
                        }
                        onProgress(received, total)
                    }
                }
            } finally {
                connection.disconnect()
            }
            if (!part.renameTo(target)) {
                part.copyTo(target, overwrite = true)
                part.delete()
            }
        } catch (e: ApiException) {
            throw e
        } catch (e: IOException) {
            throw ApiException("The download was interrupted. Try again to continue it.")
        }
    }

    companion object {
        private const val USER_AGENT = "ShelfmarkReader/1.1 (Android)"

        fun trackPath(audioId: String, track: Int): String = "/api/collection/file?id=" + URLEncoder.encode(audioId, "UTF-8") + "&track=" + track

        /** "books.example.com/" -> "https://books.example.com" */
        fun cleanAddress(input: String): String {
            var address = input.trim().trimEnd('/')
            if (address.isEmpty()) return ""
            if (!address.startsWith("http://") && !address.startsWith("https://")) {
                // A bare address on the home network is plain http; anything else is assumed to be https.
                val host = address.substringBefore('/').substringBefore(':')
                val local = host == "localhost" || host.endsWith(".local") || host.endsWith(".lan") || host.matches(Regex("""\d+\.\d+\.\d+\.\d+"""))
                address = (if (local) "http://" else "https://") + address
            }
            return address
        }
    }
}
