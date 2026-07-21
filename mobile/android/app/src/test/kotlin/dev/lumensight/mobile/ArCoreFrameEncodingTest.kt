package dev.lumensight.mobile

import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class ArCoreFrameEncodingTest {
    @Test
    fun convertsUnsignedMillimetersWithPlanePaddingToLittleEndianMeters() {
        val source = ByteBuffer.allocate(16).order(ByteOrder.LITTLE_ENDIAN)
        source.putShort(0, 0)
        source.putShort(2, 1000)
        source.putShort(8, 2500)
        source.putShort(10, 0xffff.toShort())

        val encoded = ArCoreFrameEncoding.depthMillimetersToFloatMeters(
            width = 2,
            height = 2,
            pixelStride = 2,
            rowStride = 8,
            source = source
        )
        val floats = ByteBuffer.wrap(encoded).order(ByteOrder.LITTLE_ENDIAN)

        assertEquals(0.0f, floats.getFloat(0), 0.0001f)
        assertEquals(1.0f, floats.getFloat(4), 0.0001f)
        assertEquals(2.5f, floats.getFloat(8), 0.0001f)
        assertEquals(65.535f, floats.getFloat(12), 0.0001f)
    }

    @Test
    fun rejectsTruncatedDepthPlanes() {
        val source = ByteBuffer.allocate(7).order(ByteOrder.LITTLE_ENDIAN)

        assertThrows(IllegalArgumentException::class.java) {
            ArCoreFrameEncoding.depthMillimetersToFloatMeters(
                width = 2,
                height = 2,
                pixelStride = 2,
                rowStride = 4,
                source = source
            )
        }
    }

    @Test
    fun emitsColumnMajorCameraIntrinsics() {
        val matrix = ArCoreFrameEncoding.intrinsicsColumnMajor(
            focalLength = floatArrayOf(400.0f, 410.0f),
            principalPoint = floatArrayOf(320.0f, 240.0f)
        )

        assertEquals(
            listOf(
                400.0, 0.0, 0.0,
                0.0, 410.0, 0.0,
                320.0, 240.0, 1.0
            ),
            matrix
        )
    }
}
