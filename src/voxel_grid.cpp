#include "lumen/world.hpp"

#include <algorithm>
#include <stdexcept>

namespace lumen {

// Page by record count instead of spatial extent. An empty hallway and a
// dense scan can have very different numbers of cells per physical chunk.
struct VoxelGrid::Storage {
    static constexpr std::size_t capacity = 256;
    using Page = std::vector<Record>;
    std::vector<std::shared_ptr<Page>> pages;
    std::size_t size{};

    Page& edit(std::size_t index) {
        auto& page = pages[index];
        if (page.use_count() > 1) page = std::make_shared<Page>(*page);
        return *page;
    }
};

VoxelGrid::const_iterator::reference VoxelGrid::const_iterator::operator*() const {
    return (*storage_->pages[page_])[offset_];
}

VoxelGrid::const_iterator& VoxelGrid::const_iterator::operator++() {
    if (++offset_ == storage_->pages[page_]->size()) {
        ++page_;
        offset_ = 0;
    }
    return *this;
}

std::size_t VoxelGrid::size() const {
    return storage_ ? storage_->size : 0;
}

VoxelGrid::const_iterator VoxelGrid::end() const {
    return {storage_.get(), storage_ ? storage_->pages.size() : 0, 0};
}

VoxelGrid::const_iterator VoxelGrid::lowerBound(const VoxelKey& key) const {
    if (empty()) return end();
    const auto& pages = storage_->pages;
    if (pages.back()->back().first < key) return end();
    const auto page = std::lower_bound(pages.begin(), pages.end(), key,
        [](const auto& values, const VoxelKey& target) {
            return values->back().first < target;
        });
    const auto& entries = **page;
    const auto entry = std::lower_bound(entries.begin(), entries.end(), key,
        [](const Record& item, const VoxelKey& target) { return item.first < target; });
    return {storage_.get(), static_cast<std::size_t>(page - pages.begin()),
            static_cast<std::size_t>(entry - entries.begin())};
}

VoxelGrid::const_iterator VoxelGrid::find(const VoxelKey& key) const {
    const auto item = lowerBound(key);
    return item != end() && item->first == key ? item : end();
}

const VoxelCell& VoxelGrid::at(const VoxelKey& key) const {
    const auto item = find(key);
    if (item == end()) throw std::out_of_range("Unknown voxel key");
    return item->second;
}

VoxelGrid::Storage& VoxelGrid::writable() {
    if (!storage_) storage_ = std::make_shared<Storage>();
    else if (storage_.use_count() > 1) storage_ = std::make_shared<Storage>(*storage_);
    return *storage_;
}

std::pair<VoxelGrid::const_iterator, bool> VoxelGrid::emplace(VoxelKey key, VoxelCell value) {
    const auto position = lowerBound(key);
    if (position != end() && position->first == key) return {position, false};
    auto page = position.page_;
    auto offset = position.offset_;
    auto& data = writable();
    auto& pages = data.pages;
    if (page == pages.size()) {
        // Canonical archives arrive in key order. Append full pages without
        // splitting them or doing a second lookup for each cell.
        if (pages.empty() || pages.back()->size() == Storage::capacity) {
            auto fresh = std::make_shared<Storage::Page>();
            if (!pages.empty()) fresh->reserve(Storage::capacity);
            fresh->push_back({key, value});
            pages.push_back(std::move(fresh));
        } else {
            offset = pages.back()->size();
            --page;
            data.edit(page).push_back({key, value});
        }
    } else {
        auto& left = data.edit(page);
        if (left.size() == Storage::capacity) {
            // Finish allocating before changing the original sorted range.
            constexpr auto half = Storage::capacity / 2;
            auto right = std::make_shared<Storage::Page>();
            right->reserve(Storage::capacity);
            right->insert(right->end(), left.begin() + half, left.end());
            pages.insert(pages.begin() + static_cast<std::ptrdiff_t>(page + 1), std::move(right));
            left.resize(half);
            if (offset >= half) {
                ++page;
                offset -= half;
            }
        }
        auto& entries = *pages[page];
        entries.emplace(entries.begin() + static_cast<std::ptrdiff_t>(offset), key, value);
    }
    ++data.size;
    return {{&data, page, offset}, true};
}

void VoxelGrid::set(VoxelKey key, VoxelCell value) {
    const auto [position, inserted] = emplace(key, value);
    if (!inserted) writable().edit(position.page_)[position.offset_].second = value;
}

void VoxelGrid::erase(const VoxelKey& key) {
    const auto item = find(key);
    if (item == end()) return;
    auto& data = writable();
    if (data.pages[item.page_]->size() == 1) {
        data.pages.erase(data.pages.begin() + static_cast<std::ptrdiff_t>(item.page_));
    } else {
        auto& page = data.edit(item.page_);
        page.erase(page.begin() + static_cast<std::ptrdiff_t>(item.offset_));
    }
    --data.size;
}

} // namespace lumen
