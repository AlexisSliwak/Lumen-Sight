#pragma once

#include "lumen/editor_app.hpp"

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <span>
#include <stop_token>
#include <string>
#include <string_view>
#include <vector>

namespace lumen {

// Display format shared by binary Unix milliseconds and the local JSON API.
[[nodiscard]] std::string editorObservationTime(std::int64_t unixMilliseconds);

inline constexpr std::string_view kEditorLiveProtobufSubprotocol =
    "lumen.v2.protobuf";
inline constexpr std::size_t kEditorLiveMaximumMessageBytes =
    8U * 1024U * 1024U;

[[nodiscard]] std::string canonicalEditorEndpoint(std::string endpoint);

enum class EditorHttpMethod { Get, Head, Post, Put };

struct EditorHttpRequest {
    EditorHttpMethod method{EditorHttpMethod::Get};
    long timeoutSeconds{20};
    std::size_t maximumBytes{kEditorLiveMaximumMessageBytes};
    // Capture headers separately only when a world transfer needs them.
    std::size_t maximumHeaderBytes{};
    std::string_view json{};
    std::string_view idempotencyKey{};
};

struct EditorHttpResponse {
    // A zero status means the transfer failed. Never expose a partial body.
    long status{};
    std::string body;
    std::string headers;
};

// Uses a validated property endpoint. Only 200 carries a successful result.
// Preserve HTTP errors for session renewal and writer conflict handling.
// Cancellation, redirects, partial responses and size violations throw.
[[nodiscard]] EditorHttpResponse requestEditorHttp(
    const std::string& url, const std::string& bearerToken,
    EditorHttpRequest options, std::stop_token stop = {});

enum class EditorLiveFrameDisposition {
    Ignored,
    Snapshot,
    Event,
    ResyncRequired,
};

struct EditorLiveDecodedFrame {
    EditorLiveFrameDisposition disposition{
        EditorLiveFrameDisposition::Ignored};
    std::shared_ptr<const EditorLiveRuntimeSnapshot> snapshot;
};

// Stateful protocol-v2 decoder for the managed editor adapter. It validates
// home scope and sequence/revision metadata before a decoded immutable runtime
// value can cross into the portable editor application.
class EditorLiveProtocolState {
public:
    explicit EditorLiveProtocolState(std::string homeId);

    void replaceWith(const EditorLiveRuntimeSnapshot& snapshot);
    [[nodiscard]] std::uint64_t sequence() const;
    [[nodiscard]] EditorLiveDecodedFrame accept(
        std::span<const std::uint8_t> binaryMessage);

private:
    std::string homeId_;
    std::uint64_t sequence_{};
    std::uint64_t worldRevision_{};
    std::uint64_t configRevision_{};
    std::optional<std::int64_t> leaseExpiresAtUnixMs_;
    bool initialized_{};
};

enum class EditorWebSocketChunkKind {
    Binary,
    Text,
    Close,
    Ping,
    Pong,
};

struct EditorWebSocketFrameChunk {
    EditorWebSocketChunkKind kind{EditorWebSocketChunkKind::Binary};
    std::size_t offset{};
    std::size_t bytesLeft{};
    bool continuation{};
    std::span<const std::uint8_t> payload;
};

enum class EditorWebSocketAssemblyDisposition {
    Incomplete,
    BinaryMessage,
    Closed,
};

struct EditorWebSocketAssemblyResult {
    EditorWebSocketAssemblyDisposition disposition{
        EditorWebSocketAssemblyDisposition::Incomplete};
    std::vector<std::uint8_t> message;
};

// Reassembles one WebSocket message while retaining frame boundaries. It
// rejects text traffic, malformed offsets, and messages over the fixed limit.
// Control frames may appear between fragments without disturbing the message.
class EditorBinaryMessageAssembler {
public:
    explicit EditorBinaryMessageAssembler(
        std::size_t maximumMessageBytes =
            kEditorLiveMaximumMessageBytes);

    [[nodiscard]] EditorWebSocketAssemblyResult append(
        const EditorWebSocketFrameChunk& chunk);
    void reset();

private:
    std::size_t maximumMessageBytes_;
    std::vector<std::uint8_t> message_;
    std::size_t dataFrameOffset_{};
    std::optional<EditorWebSocketChunkKind> controlKind_;
    std::size_t controlFrameOffset_{};
};

enum class EditorLiveReceiveDisposition {
    BinaryMessage,
    Closed,
    RotationDue,
    Stopped,
};

struct EditorLiveReceiveResult {
    EditorLiveReceiveDisposition disposition{
        EditorLiveReceiveDisposition::Closed};
    std::vector<std::uint8_t> message;
};

// Authenticated libcurl WebSocket connection. The bearer credential remains
// in process memory and is never placed in argv, a URL, or a diagnostic.
class EditorLiveWebSocket {
public:
    EditorLiveWebSocket(
        std::string url,
        std::string bearerToken,
        std::size_t maximumMessageBytes =
            kEditorLiveMaximumMessageBytes,
        std::stop_token stop = {});
    ~EditorLiveWebSocket();

    EditorLiveWebSocket(const EditorLiveWebSocket&) = delete;
    EditorLiveWebSocket& operator=(const EditorLiveWebSocket&) = delete;
    EditorLiveWebSocket(EditorLiveWebSocket&&) noexcept;
    EditorLiveWebSocket& operator=(EditorLiveWebSocket&&) noexcept;

    [[nodiscard]] EditorLiveReceiveResult receive(
        std::stop_token stop,
        std::chrono::steady_clock::time_point rotationDeadline);

private:
    struct Implementation;
    std::unique_ptr<Implementation> implementation_;
};

} // namespace lumen
