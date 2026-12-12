#pragma once

#include <cstdint>
#include <istream>
#include <limits>
#include <optional>
#include <string>

namespace lumen::detail {

// Stream-to-stream insertion can silently accept a prefix when the destination
// buffer runs out of memory. Allocate once and require exactly the file length,
// including EOF, before passing bytes to parsers or a recovery journal.
[[nodiscard]] inline std::optional<std::string> readFileBytes(
    std::istream& input, std::uintmax_t size) {
    if (!input || size > std::string{}.max_size()
        || size > static_cast<std::uintmax_t>(std::numeric_limits<std::streamsize>::max())) {
        return std::nullopt;
    }
    std::string bytes(static_cast<std::size_t>(size), '\0');
    if ((!bytes.empty() && !input.read(bytes.data(), static_cast<std::streamsize>(size)))
        || input.peek() != std::char_traits<char>::eof() || input.bad()) {
        return std::nullopt;
    }
    return bytes;
}

} // namespace lumen::detail
