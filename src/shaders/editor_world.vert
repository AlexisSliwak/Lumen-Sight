#version 450

layout(push_constant) uniform Projection {
    vec4 values;
} projection;

layout(location = 0) in vec3 inPosition;
layout(location = 1) in vec4 inColor;

layout(location = 0) out vec4 fragmentColor;

void main() {
    // The portable batch uses +Y up. Vulkan framebuffer coordinates use +Y
    // down, so flip clip-space Y here and keep CPU projection deterministic.
    gl_Position = vec4(
        inPosition.x * projection.values.x,
        -inPosition.y * projection.values.y,
        inPosition.z * projection.values.w + projection.values.z,
        inPosition.z);
    fragmentColor = inColor;
}
