package app.shelfmark.reader.ui

import android.graphics.BitmapFactory
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.shelfmark.reader.data.Book
import app.shelfmark.reader.data.Library
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private val covers = LruCache<String, ImageBitmap>(60)
private val largeCovers = LruCache<String, ImageBitmap>(3)

/** A cover as a picture of about the width it is shown at. Null when the file is not a picture after all. */
private fun decodeCover(file: File, width: Int): ImageBitmap? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(file.path, bounds)
    if (bounds.outWidth <= 0) return null
    var sample = 1
    while (bounds.outWidth / (sample * 2) >= width) sample *= 2
    return BitmapFactory.decodeFile(file.path, BitmapFactory.Options().apply { inSampleSize = sample })?.asImageBitmap()
}

private fun parseColor(hex: String): Color? = try {
    if (hex.startsWith("#")) Color(android.graphics.Color.parseColor(hex)) else null
} catch (e: Exception) {
    null
}

@Composable
private fun coverOf(book: Book, large: Boolean): ImageBitmap? {
    val key = "${book.id}-${book.cover}"
    val cache = if (large) largeCovers else covers
    val image by produceState(cache.get(key), key) {
        if (value == null && book.cover.isNotEmpty()) {
            value = withContext(Dispatchers.IO) { Library.cover(book)?.let { decodeCover(it, if (large) 900 else 360) } }?.also { cache.put(key, it) }
        }
    }
    return image
}

@Composable
private fun NoCover(book: Book, modifier: Modifier, size: Int) {
    Box(modifier.background(parseColor(book.color) ?: Spruce)) {
        Text(
            book.title, color = Color.White, fontWeight = FontWeight.SemiBold, fontSize = size.sp, lineHeight = (size + 3).sp,
            maxLines = 5, overflow = TextOverflow.Ellipsis, modifier = Modifier.align(Alignment.BottomStart).padding((size * 0.7f).dp),
        )
    }
}

/** A book's cover the way it stands on the shelf: upright, cut to the same shape as its neighbours. */
@Composable
fun Cover(book: Book, modifier: Modifier = Modifier) {
    val shape = RoundedCornerShape(topStart = 3.dp, bottomStart = 3.dp, topEnd = 6.dp, bottomEnd = 6.dp)
    val image = coverOf(book, large = false)
    if (image != null) {
        Image(image, contentDescription = null, contentScale = ContentScale.Crop, modifier = modifier.aspectRatio(2f / 3f).clip(shape))
    } else {
        NoCover(book, modifier.aspectRatio(2f / 3f).clip(shape), 13)
    }
}

/** A cover in its own shape, as large as the room it is given: square for most audiobooks, upright for a book. */
@Composable
fun CoverArt(book: Book, modifier: Modifier = Modifier) {
    val shape = RoundedCornerShape(10.dp)
    val image = coverOf(book, large = true)
    Box(modifier, contentAlignment = Alignment.Center) {
        if (image != null) {
            Image(
                image, contentDescription = null, contentScale = ContentScale.Fit,
                modifier = Modifier.aspectRatio(image.width.toFloat() / image.height.coerceAtLeast(1)).shadow(10.dp, shape).clip(shape),
            )
        } else {
            NoCover(book, Modifier.aspectRatio(1f).shadow(10.dp, shape).clip(shape), 20)
        }
    }
}

/** A cover as a small square, for a row. */
@Composable
fun CoverThumb(book: Book, modifier: Modifier = Modifier) {
    val shape = RoundedCornerShape(4.dp)
    val image = coverOf(book, large = false)
    if (image != null) {
        Image(image, contentDescription = null, contentScale = ContentScale.Crop, modifier = modifier.clip(shape))
    } else {
        Box(modifier.clip(shape).background(parseColor(book.color) ?: Spruce))
    }
}
