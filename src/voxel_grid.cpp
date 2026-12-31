#include "lumen/world.hpp"

#include <algorithm>
#include <stdexcept>
#include <utility>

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

void VoxelGrid::const_iterator::advancePage() {
    ++page_;
    if (storage_ && page_ < storage_->pages.size()) {
        const auto& page = *storage_->pages[page_];
        ptr_ = page.data();
        pageEnd_ = ptr_ + page.size();
    } else {
        ptr_ = nullptr;
        pageEnd_ = nullptr;
    }
}

std::size_t VoxelGrid::size() const {
    return storage_ ? storage_->size : 0;
}

VoxelGrid::const_iterator VoxelGrid::begin() const {
    if (!storage_ || storage_->pages.empty()) return {};
    const auto& page = *storage_->pages[0];
    return {storage_.get(), 0, page.data(), page.data() + page.size()};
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
    const auto pageIndex = static_cast<std::size_t>(page - pages.begin());
    const auto offset = static_cast<std::size_t>(entry - entries.begin());
    return {storage_.get(), pageIndex, entries.data() + offset, entries.data() + entries.size()};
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
    const bool atEnd = position == end();
    std::size_t page = atEnd ? (storage_ ? storage_->pages.size() : 0) : position.page_;
    std::size_t offset = atEnd
        ? 0
        : static_cast<std::size_t>(position.ptr_ - storage_->pages[page]->data());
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
    const auto& finalPage = *pages[page];
    return {{&data, page, finalPage.data() + offset, finalPage.data() + finalPage.size()}, true};
}

void VoxelGrid::set(VoxelKey key, VoxelCell value) {
    const auto [position, inserted] = emplace(key, value);
    if (!inserted) {
        const auto offset = static_cast<std::size_t>(
            position.ptr_ - storage_->pages[position.page_]->data());
        writable().edit(position.page_)[offset].second = value;
    }
}

void VoxelGrid::erase(const VoxelKey& key) {
    const auto item = find(key);
    if (item == end()) return;
    const auto pageIndex = item.page_;
    const auto offset = static_cast<std::size_t>(
        item.ptr_ - storage_->pages[pageIndex]->data());
    auto& data = writable();
    if (data.pages[pageIndex]->size() == 1) {
        data.pages.erase(data.pages.begin() + static_cast<std::ptrdiff_t>(pageIndex));
    } else {
        auto& page = data.edit(pageIndex);
        page.erase(page.begin() + static_cast<std::ptrdiff_t>(offset));
    }
    --data.size;
}

void VoxelGrid::merge(const VoxelGrid& updates) {
    if (updates.empty()) return;
    if (empty()) {
        *this = updates;
        return;
    }
    const auto& pages = storage_->pages;
    auto merged = std::make_shared<Storage>();
    merged->pages.reserve(pages.size() + updates.storage_->pages.size());
    const auto add = [&](std::shared_ptr<Storage::Page> page) {
        merged->size += page->size();
        merged->pages.push_back(std::move(page));
    };
    auto next = updates.begin();
    const auto last = updates.end();
    std::vector<Record> records;
    for (std::size_t i = 0; i < pages.size(); ++i) {
        // Records between two pages extend the first one, as in emplace.
        const VoxelKey* limit = i + 1 < pages.size() ? &pages[i + 1]->front().first : nullptr;
        const auto pending = [&] { return next != last && (!limit || next->first < *limit); };
        if (!pending()) {
            add(pages[i]);
            continue;
        }
        records.clear();
        for (const Record& record : *pages[i]) {
            for (; pending() && next->first < record.first; ++next) records.push_back(*next);
            if (pending() && next->first == record.first) records.push_back(*next++);
            else records.push_back(record);
        }
        for (; pending(); ++next) records.push_back(*next);
        // Divide evenly. A nearly empty remainder per merge would leave the
        // grid with ever more tiny pages.
        std::size_t left = (records.size() + Storage::capacity - 1) / Storage::capacity;
        for (auto first = records.cbegin(); left > 0; --left) {
            const auto count = (records.cend() - first) / static_cast<std::ptrdiff_t>(left);
            add(std::make_shared<Storage::Page>(first, first + count));
            first += count;
        }
    }
    storage_ = std::move(merged);
}

bool VoxelGrid::Builder::append(const VoxelKey& key, const VoxelCell& value) {
    if (!storage_) storage_ = std::make_shared<Storage>();
    auto& pages = storage_->pages;
    if (!pages.empty() && !(pages.back()->back().first < key)) return false;
    if (pages.empty() || pages.back()->size() == Storage::capacity) {
        auto page = std::make_shared<Storage::Page>();
        if (!pages.empty()) page->reserve(Storage::capacity);
        page->push_back({key, value});
        pages.push_back(std::move(page));
    } else {
        pages.back()->push_back({key, value});
    }
    ++storage_->size;
    return true;
}

VoxelGrid VoxelGrid::Builder::finish() {
    VoxelGrid result;
    result.storage_ = std::exchange(storage_, nullptr);
    return result;
}

} // namespace lumen
