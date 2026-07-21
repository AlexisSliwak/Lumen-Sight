package dev.lumensight.mobile

import android.graphics.ImageFormat
import android.graphics.Rect
import android.graphics.YuvImage
import android.media.Image
import androidx.camera.core.ImageProxy
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer

internal object YuvJpegEncoder {
    private data class Plane(
        val buffer: ByteBuffer,
        val pixelStride: Int,
        val rowStride: Int
    )

    fun encode(image: ImageProxy, quality: Int = 88): ByteArray? =
        encode(
            image.format,
            image.width,
            image.height,
            image.planes.map {
                Plane(it.buffer.duplicate(), it.pixelStride, it.rowStride)
            },
            quality
        )

    fun encode(image: Image, quality: Int = 88): ByteArray? =
        encode(
            image.format,
            image.width,
            image.height,
            image.planes.map {
                Plane(it.buffer.duplicate(), it.pixelStride, it.rowStride)
            },
            quality
        )

    private fun encode(
        format: Int,
        width: Int,
        height: Int,
        planes: List<Plane>,
        quality: Int
    ): ByteArray? {
        if (
            format != ImageFormat.YUV_420_888 ||
            planes.size < 3 ||
            width <= 0 ||
            height <= 0 ||
            width % 2 != 0 ||
            height % 2 != 0
        ) {
            return null
        }
        val nv21 = ByteArray(width * height + width * height / 2)
        if (!copyLuma(planes[0], width, height, nv21)) return null

        var offset = width * height
        val chromaWidth = width / 2
        val chromaHeight = height / 2
        val u = planes[1]
        val v = planes[2]
        for (row in 0 until chromaHeight) {
            for (column in 0 until chromaWidth) {
                val vIndex = row * v.rowStride + column * v.pixelStride
                val uIndex = row * u.rowStride + column * u.pixelStride
                nv21[offset++] = v.byteAt(vIndex) ?: return null
                nv21[offset++] = u.byteAt(uIndex) ?: return null
            }
        }

        val output = ByteArrayOutputStream()
        val encoded = YuvImage(nv21, ImageFormat.NV21, width, height, null)
            .compressToJpeg(Rect(0, 0, width, height), quality, output)
        return if (encoded) output.toByteArray() else null
    }

    private fun copyLuma(
        plane: Plane,
        width: Int,
        height: Int,
        output: ByteArray
    ): Boolean {
        var destination = 0
        for (row in 0 until height) {
            for (column in 0 until width) {
                val index = row * plane.rowStride + column * plane.pixelStride
                output[destination++] = plane.byteAt(index) ?: return false
            }
        }
        return true
    }

    private fun Plane.byteAt(index: Int): Byte? =
        if (index >= 0 && index < buffer.limit()) buffer.get(index) else null
}
