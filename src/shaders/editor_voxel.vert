#version 450

layout(push_constant) uniform Projection {
    vec4 values;
} projection;

layout(location = 0) in vec3 corners[8];
layout(location = 8) in uvec4 colors[2];
layout(location = 0) out vec4 fragmentColor;

// The shared box index table encodes the color and corner together.
void main() {
    int slot = gl_VertexIndex >> 3;
    uint rgba = colors[slot / 4][slot % 4];
    fragmentColor = vec4(uvec4(rgba, rgba >> 8, rgba >> 16, rgba >> 24) & 255u)
                  * (1.0 / 255.0);
    // Transparent faces are already in the globally depth-sorted draw.
    // Their edges still belong here, in the original voxel order.
    if (slot != 6 && (rgba >> 24) != 255u) {
        gl_Position = vec4(0.0, 0.0, -1.0, 1.0);
        return;
    }
    vec3 p = corners[gl_VertexIndex & 7];
    gl_Position = vec4(
        p.x * projection.values.x,
        -p.y * projection.values.y,
        p.z * projection.values.w + projection.values.z,
        p.z);
}
