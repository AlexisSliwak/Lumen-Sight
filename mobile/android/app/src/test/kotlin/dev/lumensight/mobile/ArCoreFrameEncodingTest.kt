package dev.lumensight.mobile

import com.google.ar.core.Pose
import org.junit.Assert.assertArrayEquals
import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class ArCoreFrameEncodingTest {
    @Test
    fun tiltedAndRolledPassStartsPreserveCameraOrientationAndWorldUp() {
        for (rotation in listOf(
            floatArrayOf(0.5f, 0f, 0f, 0.8660254f),
            floatArrayOf(0f, 0f, 0.70710677f, 0.70710677f),
            floatArrayOf(0f, 0.5f, 0f, 0.8660254f),
            floatArrayOf(0f, 0f, 0f, 1f)
        )) {
            val initial = Pose(floatArrayOf(3f, 2f, -4f), rotation)
            val origin = ArCoreFrameEncoding.passOrigin(initial)
            val first = origin.inverse().compose(initial)
            assertArrayEquals(floatArrayOf(0f, 0f, 0f), first.translation, 0.00001f)
            assertArrayEquals(initial.xAxis, first.xAxis, 0.00001f)
            assertArrayEquals(initial.yAxis, first.yAxis, 0.00001f)
            assertArrayEquals(initial.zAxis, first.zAxis, 0.00001f)

            val moved = Pose(floatArrayOf(4f, 3f, -2f), rotation)
            val relative = origin.inverse().compose(moved)
            assertArrayEquals(floatArrayOf(1f, 1f, 2f), relative.translation, 0.00001f)
            val matrix = FloatArray(16)
            relative.toMatrix(matrix, 0)
            assertArrayEquals(initial.yAxis, matrix.sliceArray(4..6), 0.00001f)
            assertArrayEquals(floatArrayOf(1f, 1f, 2f), matrix.sliceArray(12..14), 0.00001f)
        }
    }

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
