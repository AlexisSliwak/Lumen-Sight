package dev.lumensight.mobile

import com.google.ar.core.Pose
import java.nio.ByteBuffer
import java.nio.ByteOrder

internal object ArCoreFrameEncoding {
    // Fix the origin at the first camera position without making the phone's
    // initial pitch/roll the axes of the reconstructed property.
    fun passOrigin(cameraPose: Pose): Pose = cameraPose.extractTranslation()

    fun depthMillimetersToFloatMeters(
        width: Int,
        height: Int,
        pixelStride: Int,
        rowStride: Int,
        source: ByteBuffer
    ): ByteArray {
        require(width > 0 && height > 0) { "Depth dimensions must be positive." }
        require(pixelStride >= Short.SIZE_BYTES) { "Depth pixel stride is invalid." }
        require(rowStride >= (width - 1) * pixelStride + Short.SIZE_BYTES) {
            "Depth row stride is invalid."
        }

        val input = source.duplicate().order(ByteOrder.LITTLE_ENDIAN)
        val output = ByteBuffer
            .allocate(width * height * Float.SIZE_BYTES)
            .order(ByteOrder.LITTLE_ENDIAN)
        for (row in 0 until height) {
            for (column in 0 until width) {
                val sourceIndex = row * rowStride + column * pixelStride
                require(sourceIndex + Short.SIZE_BYTES <= input.limit()) {
                    "Depth plane is truncated."
                }
                val millimeters = input.getShort(sourceIndex).toInt() and 0xffff
                output.putFloat(millimeters / 1000.0f)
            }
        }
        return output.array()
    }

    fun intrinsicsColumnMajor(
        focalLength: FloatArray,
        principalPoint: FloatArray
    ): List<Double> {
        require(focalLength.size >= 2) { "Focal length is incomplete." }
        require(principalPoint.size >= 2) { "Principal point is incomplete." }
        return listOf(
            focalLength[0].toDouble(),
            0.0,
            0.0,
            0.0,
            focalLength[1].toDouble(),
            0.0,
            principalPoint[0].toDouble(),
            principalPoint[1].toDouble(),
            1.0
        )
    }

    fun doubles(values: FloatArray): List<Double> = values.map(Float::toDouble)
}
