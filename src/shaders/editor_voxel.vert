#version 450

layout(push_constant) uniform ViewProjection {
    vec4 projection;
    vec4 rightDeltaX;
    vec4 upDeltaY;
    vec4 forwardDeltaZ;
} viewProj;

layout(location = 0) in vec4 minAndSize;
layout(location = 1) in uvec4 colors[2];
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
    int corner = gl_VertexIndex & 7;
    vec3 offset = vec3(
        (corner & 1) != 0 ? minAndSize.w : 0.0,
        (corner & 2) != 0 ? minAndSize.w : 0.0,
        (corner & 4) != 0 ? minAndSize.w : 0.0);
    vec3 delta = vec3(viewProj.rightDeltaX.w, viewProj.upDeltaY.w, viewProj.forwardDeltaZ.w);
    vec3 rel = (minAndSize.xyz + offset) + delta;
    vec3 p = vec3(
        dot(rel, viewProj.rightDeltaX.xyz),
        dot(rel, viewProj.upDeltaY.xyz),
        dot(rel, viewProj.forwardDeltaZ.xyz));
    gl_Position = vec4(
        p.x * viewProj.projection.x,
        -p.y * viewProj.projection.y,
        p.z * viewProj.projection.w + viewProj.projection.z,
        p.z);
}
