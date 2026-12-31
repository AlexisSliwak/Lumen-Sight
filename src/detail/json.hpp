#pragma once

#include <cctype>
#include <cstddef>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <map>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <variant>
#include <vector>

namespace lumen::detail {

enum class JsonControlEscapes { Short, Unicode };

inline void appendQuotedJsonString(
    std::string& result, std::string_view value,
    JsonControlEscapes escapes = JsonControlEscapes::Short) {
    constexpr char digits[] = "0123456789abcdef";
    result.push_back('"');
    for (const char raw : value) {
        const auto character = static_cast<unsigned char>(raw);
        if (character == '"' || character == '\\') {
            result.push_back('\\');
        } else if (character < 0x20U) {
            if (escapes == JsonControlEscapes::Short) {
                switch (character) {
                case '\b': result += "\\b"; continue;
                case '\f': result += "\\f"; continue;
                case '\n': result += "\\n"; continue;
                case '\r': result += "\\r"; continue;
                case '\t': result += "\\t"; continue;
                }
            }
            result += "\\u00";
            result.push_back(digits[character >> 4U]);
            result.push_back(digits[character & 15U]);
            continue;
        }
        result.push_back(static_cast<char>(character));
    }
    result.push_back('"');
}

inline std::string quoteJsonString(
    std::string_view value, JsonControlEscapes escapes = JsonControlEscapes::Short) {
    std::string result;
    result.reserve(value.size() + 2);
    appendQuotedJsonString(result, value, escapes);
    return result;
}

struct JsonValue {
    using Array = std::vector<JsonValue>;
    using Object = std::map<std::string, JsonValue>;
    std::variant<
        std::nullptr_t,
        bool,
        double,
        std::string,
        Array,
        Object> value{nullptr};

    [[nodiscard]] const Object* object() const {
        return std::get_if<Object>(&value);
    }
    [[nodiscard]] Object* object() {
        return std::get_if<Object>(&value);
    }
    [[nodiscard]] const Array* array() const {
        return std::get_if<Array>(&value);
    }
};

class JsonParser {
public:
    explicit JsonParser(std::string_view input)
        : input_(input) {}

    [[nodiscard]] JsonValue parse() {
        JsonValue result = parseValue();
        skipWhitespace();
        if (offset_ != input_.size()) {
            throw std::runtime_error("Unexpected trailing JSON data");
        }
        return result;
    }

private:
    std::string_view input_;
    std::size_t offset_{};
    std::size_t depth_{};

    void skipWhitespace() {
        while (offset_ < input_.size()
               && std::isspace(
                   static_cast<unsigned char>(input_[offset_])) != 0) {
            ++offset_;
        }
    }

    [[nodiscard]] char take() {
        if (offset_ >= input_.size()) {
            throw std::runtime_error("Unexpected end of JSON");
        }
        return input_[offset_++];
    }

    void expect(char expected) {
        if (take() != expected) {
            throw std::runtime_error("Malformed JSON");
        }
    }

    [[nodiscard]] JsonValue parseValue() {
        if (++depth_ > 64) throw std::runtime_error("JSON nesting exceeds limit");
        struct DepthGuard {
            std::size_t& depth;
            ~DepthGuard() { --depth; }
        } guard{depth_};
        skipWhitespace();
        if (offset_ >= input_.size()) {
            throw std::runtime_error("Missing JSON value");
        }
        switch (input_[offset_]) {
        case '{': return JsonValue{parseObject()};
        case '[': return JsonValue{parseArray()};
        case '"': return JsonValue{parseString()};
        case 't':
            consumeLiteral("true");
            return JsonValue{true};
        case 'f':
            consumeLiteral("false");
            return JsonValue{false};
        case 'n':
            consumeLiteral("null");
            return {};
        default:
            return JsonValue{parseNumber()};
        }
    }

    void consumeLiteral(std::string_view literal) {
        if (input_.substr(offset_, literal.size()) != literal) {
            throw std::runtime_error("Malformed JSON literal");
        }
        offset_ += literal.size();
    }

    [[nodiscard]] JsonValue::Object parseObject() {
        expect('{');
        JsonValue::Object result;
        skipWhitespace();
        if (offset_ < input_.size() && input_[offset_] == '}') {
            ++offset_;
            return result;
        }
        for (;;) {
            skipWhitespace();
            if (offset_ >= input_.size() || input_[offset_] != '"') {
                throw std::runtime_error(
                    "JSON object key must be a string");
            }
            std::string key = parseString();
            skipWhitespace();
            expect(':');
            if (!result.emplace(std::move(key), parseValue()).second) {
                throw std::runtime_error("Duplicate JSON object key");
            }
            skipWhitespace();
            const char delimiter = take();
            if (delimiter == '}') break;
            if (delimiter != ',') {
                throw std::runtime_error("Malformed JSON object");
            }
        }
        return result;
    }

    [[nodiscard]] JsonValue::Array parseArray() {
        expect('[');
        JsonValue::Array result;
        skipWhitespace();
        if (offset_ < input_.size() && input_[offset_] == ']') {
            ++offset_;
            return result;
        }
        for (;;) {
            result.push_back(parseValue());
            skipWhitespace();
            const char delimiter = take();
            if (delimiter == ']') break;
            if (delimiter != ',') {
                throw std::runtime_error("Malformed JSON array");
            }
        }
        return result;
    }

    [[nodiscard]] static unsigned hexDigit(char value) {
        if (value >= '0' && value <= '9') {
            return static_cast<unsigned>(value - '0');
        }
        if (value >= 'a' && value <= 'f') {
            return 10U + static_cast<unsigned>(value - 'a');
        }
        if (value >= 'A' && value <= 'F') {
            return 10U + static_cast<unsigned>(value - 'A');
        }
        throw std::runtime_error("Malformed JSON Unicode escape");
    }

    [[nodiscard]] std::uint32_t parseHexCodepoint() {
        std::uint32_t value{};
        for (int index = 0; index < 4; ++index) {
            value = value * 16U + hexDigit(take());
        }
        return value;
    }

    static void appendUtf8(std::string& output, std::uint32_t codepoint) {
        if (codepoint <= 0x7FU) {
            output.push_back(static_cast<char>(codepoint));
        } else if (codepoint <= 0x7FFU) {
            output.push_back(static_cast<char>(
                0xC0U | (codepoint >> 6U)));
            output.push_back(static_cast<char>(
                0x80U | (codepoint & 0x3FU)));
        } else if (codepoint <= 0xFFFFU) {
            output.push_back(static_cast<char>(
                0xE0U | (codepoint >> 12U)));
            output.push_back(static_cast<char>(
                0x80U | ((codepoint >> 6U) & 0x3FU)));
            output.push_back(static_cast<char>(
                0x80U | (codepoint & 0x3FU)));
        } else if (codepoint <= 0x10FFFFU) {
            output.push_back(static_cast<char>(
                0xF0U | (codepoint >> 18U)));
            output.push_back(static_cast<char>(
                0x80U | ((codepoint >> 12U) & 0x3FU)));
            output.push_back(static_cast<char>(
                0x80U | ((codepoint >> 6U) & 0x3FU)));
            output.push_back(static_cast<char>(
                0x80U | (codepoint & 0x3FU)));
        } else {
            throw std::runtime_error("Invalid JSON Unicode codepoint");
        }
    }

    [[nodiscard]] std::string parseString() {
        expect('"');
        std::string result;
        while (offset_ < input_.size()) {
            const char value = take();
            if (value == '"') return result;
            if (static_cast<unsigned char>(value) < 0x20U) {
                throw std::runtime_error(
                    "Control character in JSON string");
            }
            if (value != '\\') {
                result.push_back(value);
                continue;
            }
            switch (take()) {
            case '"': result.push_back('"'); break;
            case '\\': result.push_back('\\'); break;
            case '/': result.push_back('/'); break;
            case 'b': result.push_back('\b'); break;
            case 'f': result.push_back('\f'); break;
            case 'n': result.push_back('\n'); break;
            case 'r': result.push_back('\r'); break;
            case 't': result.push_back('\t'); break;
            case 'u': {
                std::uint32_t codepoint = parseHexCodepoint();
                if (codepoint >= 0xDC00U && codepoint <= 0xDFFFU) {
                    throw std::runtime_error("Unpaired JSON surrogate");
                }
                if (codepoint >= 0xD800U && codepoint <= 0xDBFFU) {
                    if (take() != '\\' || take() != 'u') {
                        throw std::runtime_error(
                            "Incomplete JSON surrogate pair");
                    }
                    const std::uint32_t low = parseHexCodepoint();
                    if (low < 0xDC00U || low > 0xDFFFU) {
                        throw std::runtime_error(
                            "Invalid JSON surrogate pair");
                    }
                    codepoint = 0x10000U
                        + ((codepoint - 0xD800U) << 10U)
                        + (low - 0xDC00U);
                }
                appendUtf8(result, codepoint);
                break;
            }
            default:
                throw std::runtime_error(
                    "Unknown JSON string escape");
            }
        }
        throw std::runtime_error("Unterminated JSON string");
    }

    [[nodiscard]] double parseNumber() {
        const std::size_t begin = offset_;
        if (input_[offset_] == '-') ++offset_;
        if (offset_ >= input_.size()) {
            throw std::runtime_error("Malformed JSON number");
        }
        if (input_[offset_] == '0') {
            ++offset_;
        } else {
            if (std::isdigit(
                    static_cast<unsigned char>(input_[offset_])) == 0) {
                throw std::runtime_error("Malformed JSON number");
            }
            while (offset_ < input_.size()
                   && std::isdigit(static_cast<unsigned char>(
                       input_[offset_])) != 0) {
                ++offset_;
            }
        }
        if (offset_ < input_.size() && input_[offset_] == '.') {
            ++offset_;
            if (offset_ >= input_.size() || input_[offset_] < '0' || input_[offset_] > '9') {
                throw std::runtime_error("Missing JSON fractional digits");
            }
            while (offset_ < input_.size()
                   && std::isdigit(static_cast<unsigned char>(
                       input_[offset_])) != 0) {
                ++offset_;
            }
        }
        if (offset_ < input_.size()
            && (input_[offset_] == 'e' || input_[offset_] == 'E')) {
            ++offset_;
            if (offset_ < input_.size()
                && (input_[offset_] == '+'
                    || input_[offset_] == '-')) {
                ++offset_;
            }
            while (offset_ < input_.size()
                   && std::isdigit(static_cast<unsigned char>(
                       input_[offset_])) != 0) {
                ++offset_;
            }
        }
        const std::string text(input_.substr(begin, offset_ - begin));
        char* end{};
        const double result = std::strtod(text.c_str(), &end);
        if (!end || end != text.c_str() + text.size()
            || !std::isfinite(result)) {
            throw std::runtime_error("Malformed JSON number");
        }
        return result;
    }
};

} // namespace lumen::detail
