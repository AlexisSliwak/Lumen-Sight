#pragma once

#include "lumen/protocol.hpp"

#include <deque>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <vector>

namespace lumen {

class VectorFrameSource final : public IFrameSource {
public:
    explicit VectorFrameSource(std::vector<FramePacket> frames);
    [[nodiscard]] std::optional<FramePacket> nextFrame() override;

private:
    std::deque<FramePacket> frames_;
};

class SyntheticInferenceBackend final : public IInferenceBackend {
public:
    [[nodiscard]] InferenceResult infer(const FramePacket& frame) override;
};

class MockOutputAdapter final : public IOutputAdapter {
public:
    explicit MockOutputAdapter(bool shadowMode = false);

    [[nodiscard]] bool send(const LightCommandPacket& command) override;
    void failNext(std::size_t count = 1);
    [[nodiscard]] const std::vector<LightCommandPacket>& accepted() const {
        return accepted_;
    }
    [[nodiscard]] const std::vector<LightCommandPacket>& shadowLog() const {
        return shadowLog_;
    }

private:
    bool shadowMode_{};
    std::size_t failuresRemaining_{};
    std::set<std::string> idempotencyKeys_;
    std::vector<LightCommandPacket> accepted_;
    std::vector<LightCommandPacket> shadowLog_;
};

class PairingAuthority {
public:
    explicit PairingAuthority(std::string secret);

    [[nodiscard]] std::string issue(
        const std::string& deviceId, std::int64_t expiresAtNs) const;
    [[nodiscard]] bool validate(
        const std::string& token, const std::string& deviceId,
        std::int64_t nowNs) const;

private:
    std::string secret_;
};

} // namespace lumen
