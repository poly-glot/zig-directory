//! Keyword and hybrid search over the inverted index trees: the exact AND search the browse
//! pages use, the IDF-ranked OR search, and the hybrid variants that fuse keyword ranks with the
//! vector shortlist through reciprocal rank fusion. Posting lists come out of the trees in
//! ascending id order and every stage keeps them that way, which is what the intersection and
//! the deduplication rely on.

const std = @import("std");
const assert = std.debug.assert;
const codec = @import("zigstore").codec;
const BPlusTree = @import("zigstore").BPlusTree;
const inverted = @import("zigstore").inverted_index;
const schema = @import("../schema.zig");
const Directory = @import("../directory.zig").Directory;
const category = @import("operations_category.zig");
const link_operations = @import("operations_link.zig");
const shared = @import("operations_shared.zig");
const ranking = @import("../ranking.zig");
const vector_index = @import("../vector_index.zig");
const vector_model = @import("../vector_model.zig");
const vector_ops = @import("operations_vector.zig");
const sites = @import("../facts/sites.zig");

const log = shared.log;

pub const postings_per_token_max: usize = 20_000;
pub const query_tokens_max: usize = 32;
pub const hybrid_candidates: usize = 200;
pub const category_candidates: usize = 3;
const category_nearest: usize = 50;

const ScoredId = ranking.ScoredId;

comptime {
    assert(category_candidates <= category_nearest);
}

/// The categories nearest a query's vector, best first: the roots of the subtree leg. A search
/// for categories and links scores every category vector for its category leg, and the link
/// leg's roots are the head of that same ranking (`ScoredId.ranks_before` is a total order, so
/// the best three of the best fifty are the best three), so the category leg hands them on
/// instead of the link leg scoring 632k vectors a second time.
pub const CategoryRoots = struct {
    ids: [category_candidates]u64 = undefined,
    len: u32 = 0,
    /// False until a scan has filled `ids`; a category leg that fell back to keywords leaves
    /// it false and the link leg scans for itself.
    scanned: bool = false,

    fn from_nearest(nearest: []const ScoredId) CategoryRoots {
        var roots: CategoryRoots = .{ .scanned = true };
        roots.len = @intCast(@min(nearest.len, category_candidates));
        for (nearest[0..roots.len], roots.ids[0..roots.len]) |hit, *id| id.* = hit.id;
        assert(roots.len <= category_candidates);
        assert(roots.len <= nearest.len);
        return roots;
    }

    fn slice(self: *const CategoryRoots) []const u64 {
        assert(self.scanned);
        assert(self.len <= category_candidates);
        return self.ids[0..self.len];
    }
};

pub fn search_categories(
    db: *Directory,
    query: []const u8,
    limit: u32,
    buffer: []schema.Category,
) ![]schema.Category {
    const hits = try search_via_index_tree(
        schema.Category,
        db,
        db.categories_index_tree(),
        query,
        limit,
        buffer,
        category.get_category,
        postings_per_token_max,
    );
    assert(hits.len <= limit);
    return hits;
}

pub fn search_links(
    db: *Directory,
    query: []const u8,
    limit: u32,
    buffer: []schema.Link,
) ![]schema.Link {
    const hits = try search_via_index_tree(
        schema.Link,
        db,
        db.links_index_tree(),
        query,
        limit,
        buffer,
        link_operations.get_link,
        postings_per_token_max,
    );
    assert(hits.len <= limit);
    return hits;
}

pub fn search_categories_ranked(
    db: *Directory,
    query: []const u8,
    limit: u32,
    buffer: []schema.Category,
) ![]schema.Category {
    const ranked = try ranked_ids(
        db.scratch(),
        db.categories_index_tree(),
        db.next_category_id.load(.monotonic),
        postings_per_token_max,
        query,
    );
    defer db.scratch().free(ranked);

    const hits = try fetch_in_rank_order(
        schema.Category,
        db,
        ranked,
        limit,
        buffer,
        category.get_category,
    );
    assert(hits.len <= limit);
    assert(hits.len <= ranked.len);
    return hits;
}

pub fn search_links_ranked(
    db: *Directory,
    query: []const u8,
    limit: u32,
    buffer: []schema.Link,
    site_rows: ?[]RowSite,
) ![]schema.Link {
    const ranked = try ranked_ids(
        db.scratch(),
        db.links_index_tree(),
        link_corpus_size(db),
        postings_per_token_max,
        query,
    );
    defer db.scratch().free(ranked);

    const hits = try fetch_links(db, ranked, limit, buffer, site_rows);
    assert(hits.len <= limit);
    assert(hits.len <= ranked.len);
    return hits;
}

fn link_corpus_size(db: *Directory) u64 {
    return db.links_pending_count.load(.monotonic) +
        db.links_approved_count.load(.monotonic) +
        db.links_rejected_count.load(.monotonic);
}

pub fn postings_for_token(
    tree: *BPlusTree,
    token: []const u8,
    allocator: std.mem.Allocator,
    postings_cap: usize,
) ![]u64 {
    assert(token.len >= inverted.MIN_TOKEN_LEN);
    assert(postings_cap > 0);
    if (token.len > inverted.MAX_TOKEN_LEN) return &[_]u64{};
    const range = TokenRange.init(token);
    var iterator = try tree.rangeScan(range.low_key(), range.high_key());
    defer iterator.deinit();

    var ids: std.ArrayListUnmanaged(u64) = .empty;
    errdefer ids.deinit(allocator);

    // The range also holds every longer token that starts with this one (`co` reaches `com`,
    // `community`). The token's own keys sort first: their next byte is the id's top byte,
    // which is 0 while ids stay below 2^56, and a longer token continues with a letter or a
    // digit. So the walk ends at the first longer key and never walks more keys than the cap.
    var walked: usize = 0;
    while (try iterator.next()) |entry| : (walked += 1) {
        if (walked > postings_cap) return error.PostingsCapExceeded;
        if (entry.key.len != token.len + 8) break;
        if (!std.mem.eql(u8, entry.key[0..token.len], token)) break;
        if (ids.items.len == postings_cap) return error.PostingsCapExceeded;
        const id = codec.decodeU64(entry.key[token.len..][0..8]);
        if (ids.items.len > 0) assert(id > ids.items[ids.items.len - 1]);
        try ids.append(allocator, id);
    }

    assert(ids.items.len <= postings_cap);
    return try ids.toOwnedSlice(allocator);
}

/// The inverted-index keys of a token run from the token followed by eight zero bytes to the
/// token followed by eight 0xFF bytes; each key is the token followed by a big-endian id.
const TokenRange = struct {
    low: [inverted.MAX_TOKEN_LEN + 8]u8,
    high: [inverted.MAX_TOKEN_LEN + 8]u8,
    len: u8,

    fn init(token: []const u8) TokenRange {
        assert(token.len >= inverted.MIN_TOKEN_LEN);
        assert(token.len <= inverted.MAX_TOKEN_LEN);
        comptime assert(inverted.MAX_TOKEN_LEN + 8 <= std.math.maxInt(u8));
        var range: TokenRange = undefined;
        range.len = @intCast(token.len + 8);
        @memcpy(range.low[0..token.len], token);
        @memset(range.low[token.len..][0..8], 0);
        @memcpy(range.high[0..token.len], token);
        @memset(range.high[token.len..][0..8], 0xFF);
        return range;
    }

    fn low_key(self: *const TokenRange) []const u8 {
        assert(self.len >= inverted.MIN_TOKEN_LEN + 8);
        return self.low[0..self.len];
    }

    fn high_key(self: *const TokenRange) []const u8 {
        assert(self.len >= inverted.MIN_TOKEN_LEN + 8);
        return self.high[0..self.len];
    }
};

pub const QueryTokens = struct {
    buffers: [query_tokens_max][inverted.MAX_TOKEN_LEN]u8 = undefined,
    lengths: [query_tokens_max]u32 = undefined,
    count: u32 = 0,

    pub fn init(query: []const u8) QueryTokens {
        var self: QueryTokens = .{};
        var token_buffer: [inverted.MAX_TOKEN_LEN]u8 = undefined;
        var iterator = inverted.TokenIterator.init(query);
        while (self.count < query_tokens_max) {
            const token = iterator.next(&token_buffer) orelse break;
            assert(token.len >= inverted.MIN_TOKEN_LEN);
            assert(token.len <= inverted.MAX_TOKEN_LEN);
            if (self.contains(token)) continue;
            @memcpy(self.buffers[self.count][0..token.len], token);
            self.lengths[self.count] = @intCast(token.len);
            self.count += 1;
        }
        assert(self.count <= query_tokens_max);
        return self;
    }

    pub fn get(self: *const QueryTokens, i: usize) []const u8 {
        assert(i < self.count);
        assert(self.lengths[i] <= inverted.MAX_TOKEN_LEN);
        return self.buffers[i][0..self.lengths[i]];
    }

    fn contains(self: *const QueryTokens, token: []const u8) bool {
        assert(self.count <= query_tokens_max);
        for (0..self.count) |i| {
            if (std.mem.eql(u8, self.get(i), token)) return true;
        }
        return false;
    }
};

const plural_exceptions = std.StaticStringMap(void).initComptime(.{
    .{"news"},
    .{"series"},
    .{"species"},
    .{"lens"},
    .{"chess"},
    .{"athletics"},
    .{"physics"},
    .{"mathematics"},
    .{"economics"},
    .{"politics"},
    .{"ethics"},
    .{"linguistics"},
    .{"genetics"},
    .{"graphics"},
    .{"electronics"},
    .{"aerobics"},
    .{"gymnastics"},
    .{"texas"},
    .{"kansas"},
    .{"paris"},
    .{"wales"},
    .{"jesus"},
    .{"blues"},
    .{"jeans"},
    .{"glasses"},
});

fn is_vowel(c: u8) bool {
    assert(c >= 'a');
    assert(c <= 'z');
    return c == 'a' or c == 'e' or c == 'i' or c == 'o' or c == 'u';
}

fn ends_with(token: []const u8, suffix: []const u8) bool {
    assert(suffix.len > 0);
    return std.mem.endsWith(u8, token, suffix);
}

fn takes_es(stem: []const u8) bool {
    assert(stem.len > 0);
    const sibilant = ends_with(stem, "s") or ends_with(stem, "x") or ends_with(stem, "z");
    return sibilant or ends_with(stem, "ch") or ends_with(stem, "sh");
}

// A token's variant is its other grammatical number, so a query in either spelling scores both
// as one term; words that only look plural, and tokens with digits, have no variant.
fn inflection(token: []const u8, buffer: *[inverted.MAX_TOKEN_LEN]u8) ?[]const u8 {
    assert(token.len <= inverted.MAX_TOKEN_LEN);
    if (token.len < 3 or plural_exceptions.has(token)) return null;
    if (ends_with(token, "ss") or ends_with(token, "us") or ends_with(token, "is")) return null;
    for (token) |c| if (c < 'a' or c > 'z') return null;

    const variant = inflection_variant(token, buffer);
    if (variant) |changed| assert(!std.mem.eql(u8, changed, token));
    return variant;
}

fn inflection_variant(token: []const u8, buffer: *[inverted.MAX_TOKEN_LEN]u8) ?[]const u8 {
    assert(token.len >= 3);
    assert(token.len <= inverted.MAX_TOKEN_LEN);
    const plural_ies = token.len >= 5 and ends_with(token, "ies");
    if (plural_ies) return inflected(buffer, token[0 .. token.len - 3], "y");
    const plural_es = token.len >= 5 and ends_with(token, "es") and
        takes_es(token[0 .. token.len - 2]);
    if (plural_es) return inflected(buffer, token[0 .. token.len - 2], "");
    if (ends_with(token, "s")) return inflected(buffer, token[0 .. token.len - 1], "");
    if (ends_with(token, "y") and !is_vowel(token[token.len - 2])) {
        return inflected(buffer, token[0 .. token.len - 1], "ies");
    }
    if (takes_es(token)) return inflected(buffer, token, "es");
    return inflected(buffer, token, "s");
}

fn inflected(
    buffer: *[inverted.MAX_TOKEN_LEN]u8,
    stem: []const u8,
    suffix: []const u8,
) ?[]const u8 {
    assert(stem.len >= inverted.MIN_TOKEN_LEN);
    assert(suffix.len <= 3);
    if (stem.len + suffix.len > buffer.len) return null;
    @memcpy(buffer[0..stem.len], stem);
    @memcpy(buffer[stem.len..][0..suffix.len], suffix);
    return buffer[0 .. stem.len + suffix.len];
}

fn postings_for_term(
    tree: *BPlusTree,
    token: []const u8,
    allocator: std.mem.Allocator,
    postings_cap: usize,
) ![]u64 {
    assert(token.len >= inverted.MIN_TOKEN_LEN);
    var ids: std.ArrayListUnmanaged(u64) = .empty;
    errdefer ids.deinit(allocator);

    var variant_buffer: [inverted.MAX_TOKEN_LEN]u8 = undefined;
    const forms = [_]?[]const u8{ token, inflection(token, &variant_buffer) };
    for (forms) |form| {
        const some = form orelse continue;
        const found = postings_for_token(
            tree,
            some,
            allocator,
            postings_cap,
        ) catch |err| switch (err) {
            error.PostingsCapExceeded => continue,
            else => {
                log.err("ranked_ids: rangeScan failed for token='{s}': {}", .{ some, err });
                return err;
            },
        };
        defer allocator.free(found);
        try ids.appendSlice(allocator, found);
    }

    std.sort.pdq(u64, ids.items, {}, std.sort.asc(u64));
    var unique: usize = 0;
    for (ids.items) |id| {
        if (unique > 0 and ids.items[unique - 1] == id) continue;
        if (unique > 0) assert(id > ids.items[unique - 1]);
        ids.items[unique] = id;
        unique += 1;
    }
    assert(unique <= ids.items.len);
    ids.items.len = unique;
    return ids.toOwnedSlice(allocator);
}

// BM25's idf with the corpus floored at the document frequency, so a term is never worth less
// than nothing and a stale corpus counter cannot flip a score negative.
fn inverse_document_frequency(corpus_size: u64, document_frequency: usize) f64 {
    const frequency: f64 = @floatFromInt(document_frequency);
    const corpus: f64 = @floatFromInt(@max(corpus_size, document_frequency));
    const idf = @log(1.0 + (corpus - frequency + 0.5) / (frequency + 0.5));
    assert(idf > 0);
    assert(std.math.isFinite(idf));
    return idf;
}

fn ranked_ids(
    allocator: std.mem.Allocator,
    tree: *BPlusTree,
    corpus_size: u64,
    postings_cap: usize,
    query: []const u8,
) ![]ScoredId {
    var scores: std.AutoHashMapUnmanaged(u64, f64) = .empty;
    defer scores.deinit(allocator);

    const tokens = QueryTokens.init(query);
    assert(tokens.count <= query_tokens_max);
    for (0..tokens.count) |i| {
        const ids = try postings_for_term(tree, tokens.get(i), allocator, postings_cap);
        defer allocator.free(ids);

        const idf = inverse_document_frequency(corpus_size, ids.len);
        for (ids) |id| {
            const entry = try scores.getOrPutValue(allocator, id, 0);
            entry.value_ptr.* += idf;
        }
    }

    const ranked = try allocator.alloc(ScoredId, scores.count());
    var iterator = scores.iterator();
    var filled: usize = 0;
    while (iterator.next()) |entry| : (filled += 1) {
        ranked[filled] = .{ .id = entry.key_ptr.*, .score = entry.value_ptr.* };
    }
    assert(filled == ranked.len);
    std.sort.pdq(ScoredId, ranked, {}, ScoredId.ranks_before);
    return ranked;
}

fn fetch_in_rank_order(
    comptime T: type,
    db: *Directory,
    ranked: []const ScoredId,
    limit: u32,
    buffer: []T,
    comptime getter: fn (*Directory, u64) anyerror!?T,
) ![]T {
    const max = @min(limit, @as(u32, @intCast(buffer.len)));
    var count: u32 = 0;
    for (ranked) |hit| {
        if (count >= max) break;
        if (try getter(db, hit.id)) |item| {
            buffer[count] = item;
            count += 1;
        }
    }
    assert(count <= max);
    assert(count <= ranked.len);
    return buffer[0..count];
}

pub const RowSite = struct {
    key_buf: [sites.site_len_max]u8 = undefined,
    key_len: u8 = 0,
    more: u16 = 0,

    pub fn key(self: *const RowSite) []const u8 {
        assert(self.key_len <= self.key_buf.len);
        return self.key_buf[0..self.key_len];
    }
};

const links_per_site_max: u8 = 2;

const SiteTally = struct {
    shown: u8,
    last_row: u32,
};

fn fetch_links(
    db: *Directory,
    ranked: []const ScoredId,
    limit: u32,
    buffer: []schema.Link,
    site_rows: ?[]RowSite,
) ![]schema.Link {
    const rows = site_rows orelse {
        const hits = try fetch_in_rank_order(
            schema.Link,
            db,
            ranked,
            limit,
            buffer,
            link_operations.get_link,
        );
        assert(hits.len <= limit);
        return hits;
    };
    const hits = try fetch_capped_per_site(db, ranked, limit, buffer, rows);
    assert(hits.len <= limit);
    return hits;
}

fn fetch_capped_per_site(
    db: *Directory,
    ranked: []const ScoredId,
    limit: u32,
    buffer: []schema.Link,
    rows: []RowSite,
) ![]schema.Link {
    const max = @min(limit, buffer.len, rows.len);
    var tallies: std.StringHashMapUnmanaged(SiteTally) = .empty;
    defer tallies.deinit(db.scratch());
    try tallies.ensureTotalCapacity(db.scratch(), @intCast(max));

    var count: usize = 0;
    for (ranked) |hit| {
        if (count == max) break;
        const link = (try link_operations.get_link(db, hit.id)) orelse continue;

        const row = &rows[count];
        row.* = .{};
        const site = sites.site_for(link.url.slice(), &row.key_buf);
        assert(site.key.len <= sites.site_len_max);
        row.key_len = @intCast(site.key.len);

        if (tallies.getPtr(row.key())) |tally| {
            if (tally.shown >= links_per_site_max) {
                assert(tally.last_row < count);
                rows[tally.last_row].more +|= 1;
                continue;
            }
            tally.* = .{ .shown = tally.shown + 1, .last_row = @intCast(count) };
            assert(tally.shown <= links_per_site_max);
        } else {
            tallies.putAssumeCapacityNoClobber(
                row.key(),
                .{ .shown = 1, .last_row = @intCast(count) },
            );
        }

        buffer[count] = link;
        count += 1;
    }
    assert(count <= max);
    return buffer[0..count];
}

pub const HybridLinks = struct {
    links: []schema.Link,
    vector_used: bool,
};

pub fn search_links_hybrid(
    db: *Directory,
    query: []const u8,
    model: u64,
    query_embedding: *const vector_index.Embedding,
    limit: u32,
    buffer: []schema.Link,
    site_rows: ?[]RowSite,
    category_roots: ?*const CategoryRoots,
) !HybridLinks {
    const keyword_clock = db.time_stage(.search_keyword);
    const keyword = try ranked_ids(
        db.scratch(),
        db.links_index_tree(),
        link_corpus_size(db),
        postings_per_token_max,
        query,
    );
    defer db.scratch().free(keyword);
    keyword_clock.stop();
    const keyword_top = keyword[0..@min(keyword.len, hybrid_candidates)];

    const quantized = if (vector_half_usable(db, model))
        vector_index.quantize(query_embedding)
    else
        null;
    const query_quantized = quantized orelse return .{
        .links = try fetch_links(db, keyword, limit, buffer, site_rows),
        .vector_used = false,
    };

    var unit = query_embedding.*;
    vector_model.normalize_in_place(&unit);

    const shortlist_clock = db.time_stage(.search_vector_shortlist);
    var shortlist_buffer: [hybrid_candidates]ScoredId = undefined;
    const shortlist = db.link_vector_index.shortlist(db.io, &unit, &shortlist_buffer);
    assert(shortlist.len <= hybrid_candidates);
    shortlist_clock.stop();

    const rerank_clock = db.time_stage(.search_vector_rerank);
    var nearest_buffer: [hybrid_candidates]ScoredId = undefined;
    const nearest = try rerank_exact(db, shortlist, &query_quantized, &nearest_buffer);
    assert(nearest.len <= shortlist.len);
    rerank_clock.stop();

    const subtree_clock = db.time_stage(.search_subtree);
    var subtree_buffer: [hybrid_candidates]ScoredId = undefined;
    const subtree = try subtree_candidates(
        db,
        &unit,
        &query_quantized,
        category_roots,
        &subtree_buffer,
    );
    assert(subtree.len <= hybrid_candidates);
    subtree_clock.stop();

    const fused = try ranking.reciprocal_rank_fusion(
        db.scratch(),
        &.{ keyword_top, nearest, subtree },
    );
    defer db.scratch().free(fused);
    assert(fused.len <= keyword_top.len + nearest.len + subtree.len);

    const fetch_clock = db.time_stage(.search_fetch);
    const links = try fetch_links(db, fused, limit, buffer, site_rows);
    fetch_clock.stop();
    return .{ .links = links, .vector_used = true };
}

fn rerank_exact(
    db: *Directory,
    shortlist: []const ScoredId,
    query: *const vector_index.Quantized,
    out: []ScoredId,
) ![]ScoredId {
    assert(query.scale > 0);
    var top = ranking.TopK.init(out);
    for (shortlist) |candidate| {
        const stored = (try vector_ops.get_link_vector(db, candidate.id)) orelse continue;
        top.offer(.{ .id = candidate.id, .score = vector_index.similarity(&stored, query) });
    }
    const ranked = top.sorted();
    assert(ranked.len <= out.len);
    assert(ranked.len <= shortlist.len);
    return ranked;
}

fn subtree_candidates(
    db: *Directory,
    unit: *const vector_model.Float,
    query: *const vector_index.Quantized,
    category_roots: ?*const CategoryRoots,
    out: []ScoredId,
) ![]ScoredId {
    if (!db.category_vector_index.ready.load(.acquire)) return out[0..0];
    if (!db.facts.ready.load(.acquire)) return out[0..0];

    var scanned_here: CategoryRoots = .{};
    const roots = blk: {
        if (category_roots) |known| {
            if (known.scanned) break :blk known;
        }
        scanned_here = nearest_category_roots(db, query);
        break :blk &scanned_here;
    };
    assert(roots.scanned);

    const ids = try db.facts.subtree_link_ids(
        db.io,
        db.allocator,
        db.scratch(),
        roots.slice(),
    );
    defer db.scratch().free(ids);

    const scored = db.link_vector_index.score_ids(db.io, ids, unit, out);
    assert(scored.len <= out.len);
    assert(scored.len <= ids.len);
    return scored;
}

fn nearest_category_roots(db: *Directory, query: *const vector_index.Quantized) CategoryRoots {
    assert(query.scale > 0);
    var nearest_buffer: [category_candidates]ScoredId = undefined;
    const nearest = db.category_vector_index.nearest(db.io, query, &nearest_buffer);
    assert(nearest.len <= category_candidates);
    return CategoryRoots.from_nearest(nearest);
}

/// `category_roots`, when given, receives the head of the vector ranking for the link leg of
/// the same search; it is left unscanned when this leg answers from keywords alone.
pub fn search_categories_hybrid(
    db: *Directory,
    query: []const u8,
    model: u64,
    query_embedding: *const vector_index.Embedding,
    limit: u32,
    buffer: []schema.Category,
    category_roots: ?*CategoryRoots,
) ![]schema.Category {
    const ranked = try ranked_ids(
        db.scratch(),
        db.categories_index_tree(),
        db.next_category_id.load(.monotonic),
        postings_per_token_max,
        query,
    );
    defer db.scratch().free(ranked);

    const quantized = if (category_half_usable(db, model))
        vector_index.quantize(query_embedding)
    else
        null;
    const query_quantized = quantized orelse {
        const hits = try fetch_in_rank_order(
            schema.Category,
            db,
            ranked,
            limit,
            buffer,
            category.get_category,
        );
        assert(hits.len <= limit);
        return hits;
    };

    var nearest_buffer: [category_nearest]ScoredId = undefined;
    const nearest = db.category_vector_index.nearest(db.io, &query_quantized, &nearest_buffer);
    assert(nearest.len <= category_nearest);
    if (category_roots) |roots| roots.* = CategoryRoots.from_nearest(nearest);

    const ranked_top = ranked[0..@min(ranked.len, category_nearest)];
    const fused = try ranking.reciprocal_rank_fusion(db.scratch(), &.{ ranked_top, nearest });
    defer db.scratch().free(fused);
    assert(fused.len <= ranked_top.len + nearest.len);

    const hits = try fetch_in_rank_order(
        schema.Category,
        db,
        fused,
        limit,
        buffer,
        category.get_category,
    );
    assert(hits.len <= limit);
    return hits;
}

fn vector_half_usable(db: *Directory, model: u64) bool {
    return model != 0 and
        db.link_vector_index.ready.load(.acquire) and
        db.link_vector_index.model.load(.acquire) == model;
}

fn category_half_usable(db: *Directory, model: u64) bool {
    return model != 0 and
        db.category_vector_index.ready.load(.acquire) and
        db.category_vector_index.model.load(.acquire) == model;
}

fn search_via_index_tree(
    comptime T: type,
    db: *Directory,
    tree: *BPlusTree,
    query: []const u8,
    limit: u32,
    buffer: []T,
    comptime getter: fn (*Directory, u64) anyerror!?T,
    postings_cap: usize,
) ![]T {
    assert(postings_cap > 0);
    const max = @min(limit, @as(u32, @intCast(buffer.len)));
    if (max == 0) return buffer[0..0];

    const tokens = QueryTokens.init(query);
    assert(tokens.count <= query_tokens_max);
    if (tokens.count == 0) return buffer[0..0];

    // A token too common to read within the cap is checked id by id once the other tokens have
    // narrowed the candidates, so the answer stays the exact AND of the first query_tokens_max
    // distinct tokens. A query made only of such tokens is too broad to answer.
    var common: [query_tokens_max]bool = @splat(false);
    var candidates_full: ?[]u64 = null;
    var candidates_len: usize = 0;
    defer if (candidates_full) |candidates| db.scratch().free(candidates);

    for (0..tokens.count) |i| {
        const ids = postings_for_token(tree, tokens.get(i), db.scratch(), postings_cap) catch |err|
            switch (err) {
                error.PostingsCapExceeded => {
                    common[i] = true;
                    continue;
                },
                else => return err,
            };
        if (candidates_full == null) {
            candidates_full = ids;
            candidates_len = ids.len;
            continue;
        }
        defer db.scratch().free(ids);

        const current = candidates_full.?[0..candidates_len];
        candidates_len = search_via_index_tree_intersect(current, ids);
        if (candidates_len == 0) break;
    }
    const candidates = candidates_full orelse
        return search_common_tokens(T, db, tree, &tokens, buffer[0..max], getter, postings_cap);
    assert(candidates_len <= candidates.len);

    var count: u32 = 0;
    var lookups_left: usize = postings_cap;
    for (candidates[0..candidates_len]) |id| {
        if (count >= max) break;
        if (!try holds_common_tokens(tree, &tokens, &common, id, &lookups_left)) continue;
        if (try getter(db, id)) |item| {
            buffer[count] = item;
            count += 1;
        }
    }

    assert(count <= max);
    return buffer[0..count];
}

/// Every token is too common to read whole, so the first one's postings are walked in id order
/// and the rest are checked id by id, until the page is full: the first ids of the AND are the
/// whole answer to a page. A page that the cap's worth of postings cannot fill is too broad.
fn search_common_tokens(
    comptime T: type,
    db: *Directory,
    tree: *BPlusTree,
    tokens: *const QueryTokens,
    buffer: []T,
    comptime getter: fn (*Directory, u64) anyerror!?T,
    postings_cap: usize,
) ![]T {
    assert(tokens.count > 0);
    assert(buffer.len > 0);
    var checked: [query_tokens_max]bool = @splat(true);
    checked[0] = false;
    const token = tokens.get(0);
    const range = TokenRange.init(token);
    var iterator = try tree.rangeScan(range.low_key(), range.high_key());
    defer iterator.deinit();

    var count: usize = 0;
    var walked: usize = 0;
    var lookups_left: usize = postings_cap;
    while (try iterator.next()) |entry| : (walked += 1) {
        if (entry.key.len != token.len + 8) break;
        if (walked == postings_cap) return error.PostingsCapExceeded;
        const id = codec.decodeU64(entry.key[token.len..][0..8]);
        if (!try holds_common_tokens(tree, tokens, &checked, id, &lookups_left)) continue;
        const item = (try getter(db, id)) orelse continue;
        buffer[count] = item;
        count += 1;
        if (count == buffer.len) break;
    }
    assert(count <= buffer.len);
    return buffer[0..count];
}

/// Each common token costs a point lookup per candidate, so up to 31 of them would turn the
/// cap's worth of candidates into 31 times as many lookups (620,000 took 0.8 s on the 92k store).
/// The lookups draw on the same budget as the postings, and a page that spends it is too broad.
fn holds_common_tokens(
    tree: *BPlusTree,
    tokens: *const QueryTokens,
    common: *const [query_tokens_max]bool,
    id: u64,
    lookups_left: *usize,
) !bool {
    assert(tokens.count <= query_tokens_max);
    for (0..tokens.count) |i| {
        if (!common[i]) continue;
        if (lookups_left.* == 0) return error.PostingsCapExceeded;
        lookups_left.* -= 1;
        if (!try tree_has_posting(tree, tokens.get(i), id)) return false;
    }
    return true;
}

/// Whether `id` is listed under `token`, by its key in the inverted index: the token followed
/// by the id. One point lookup, for a token whose postings are too many to read.
pub fn tree_has_posting(tree: *BPlusTree, token: []const u8, id: u64) !bool {
    assert(token.len >= inverted.MIN_TOKEN_LEN);
    assert(token.len <= inverted.MAX_TOKEN_LEN);
    var key_buffer: [inverted.MAX_TOKEN_LEN + 8]u8 = undefined;
    @memcpy(key_buffer[0..token.len], token);
    key_buffer[token.len..][0..8].* = codec.encodeU64(id);
    var no_value: [0]u8 = .{};
    const found = try tree.search(key_buffer[0 .. token.len + 8], &no_value);
    return found != null;
}

// Both lists ascend, so one pass keeps the ids they share, in place and still ascending.
fn search_via_index_tree_intersect(current: []u64, ids: []const u64) usize {
    var write: usize = 0;
    var i: usize = 0;
    var j: usize = 0;
    while (i < current.len and j < ids.len) {
        if (current[i] == ids[j]) {
            current[write] = current[i];
            write += 1;
            i += 1;
            j += 1;
        } else if (current[i] < ids[j]) {
            i += 1;
        } else {
            j += 1;
        }
    }
    assert(write <= current.len);
    assert(write <= ids.len);
    return write;
}

// Goal: a title word finds its link through the token index. Method: one link, one word.
test "search: B+Tree-backed link search finds tokenised title" {
    const allocator = std.testing.allocator;
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(allocator, &temporary_directory);
    defer db.deinit_test_instance();

    const top_id = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const link_id = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/c", .title = "Cannabis Stuff", .description = "" },
    );

    var buffer: [8]schema.Link = undefined;
    const hits = try search_links(db, "cannabis", 8, &buffer);
    try std.testing.expectEqual(@as(usize, 1), hits.len);
    try std.testing.expectEqual(link_id, hits[0].id);
}

// Goal: a name word finds its category through the token index. Method: one category, one
// word, then look for its id among the hits.
test "search: B+Tree-backed category search finds tokenised name" {
    const allocator = std.testing.allocator;
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(allocator, &temporary_directory);
    defer db.deinit_test_instance();

    const top_id = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const category_id = try category.create_category(
        db,
        top_id,
        .{ .name = "Computers", .slug = "computers", .description = "" },
    );

    var buffer: [8]schema.Category = undefined;
    const hits = try search_categories(db, "computers", 8, &buffer);

    var found = false;
    for (hits) |hit| if (hit.id == category_id) {
        found = true;
    };
    try std.testing.expect(found);
}

// Goal: every query token must match, so a link with only one of two tokens is left out.
// Method: `alpha beta` against an `alpha beta` link and an `alpha only` link.
test "search: multi-token query AND-intersects per-token posting lists" {
    const allocator = std.testing.allocator;
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(allocator, &temporary_directory);
    defer db.deinit_test_instance();

    const top_id = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const l1 = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/1", .title = "Alpha Beta", .description = "" },
    );
    _ = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/2", .title = "Alpha Only", .description = "" },
    );

    var buffer: [8]schema.Link = undefined;
    const hits = try search_links(db, "alpha beta", 8, &buffer);

    try std.testing.expectEqual(@as(usize, 1), hits.len);
    try std.testing.expectEqual(l1, hits[0].id);
}

// Goal: the intersection keeps the document holding both tokens and drops the one holding
// just `foo`. Method: two links sharing `foo` and `test`, queried for `foo bar`.
test "search: AND-of-tokens — \"foo bar\" excludes the foo-only doc" {
    const allocator = std.testing.allocator;
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(allocator, &temporary_directory);
    defer db.deinit_test_instance();

    const top_id = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const foo_bar_test = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/a", .title = "foo bar test", .description = "" },
    );
    _ = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/b", .title = "foo baz test", .description = "" },
    );

    var buffer: [8]schema.Link = undefined;
    const hits = try search_links(db, "foo bar", 8, &buffer);
    try std.testing.expectEqual(@as(usize, 1), hits.len);
    try std.testing.expectEqual(foo_bar_test, hits[0].id);
}

// Goal: a token shared by two links returns both, ascending by id. Method: two links, one
// shared token.
test "search: shared token \"test\" returns both docs in ascending id order" {
    const allocator = std.testing.allocator;
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(allocator, &temporary_directory);
    defer db.deinit_test_instance();

    const top_id = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const a = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/a", .title = "foo bar test", .description = "" },
    );
    const b = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/b", .title = "foo baz test", .description = "" },
    );

    var buffer: [8]schema.Link = undefined;
    const hits = try search_links(db, "test", 8, &buffer);
    try std.testing.expectEqual(@as(usize, 2), hits.len);
    try std.testing.expect(hits[0].id < hits[1].id);
    try std.testing.expectEqual(a, hits[0].id);
    try std.testing.expectEqual(b, hits[1].id);
}

// Goal: a token nobody holds gives an empty result. Method: two links, a missing word.
test "search: token absent from corpus returns empty result set" {
    const allocator = std.testing.allocator;
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(allocator, &temporary_directory);
    defer db.deinit_test_instance();

    const top_id = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    _ = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/a", .title = "foo bar test", .description = "" },
    );
    _ = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/b", .title = "foo baz test", .description = "" },
    );

    var buffer: [8]schema.Link = undefined;
    const hits = try search_links(db, "nonexistent", 8, &buffer);
    try std.testing.expectEqual(@as(usize, 0), hits.len);
}

// Goal: the AND search reads no token's postings past the cap and still answers exactly. A
// query of only such tokens walks the first one's postings until the page is full, and is too
// broad when the cap runs out first. Method: a cap of two against `alpha`, held by three
// links, beside the rarer `beta`, then alone for a page of one and a page of eight.
test "search: a token past the postings cap is checked per id, and alone it is too broad" {
    const allocator = std.testing.allocator;
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(allocator, &temporary_directory);
    defer db.deinit_test_instance();

    const top_id = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const titles = [_][]const u8{ "alpha beta", "alpha gamma", "alpha beta delta" };
    var ids: [titles.len]u64 = undefined;
    for (titles, &ids, 1..) |title, *id, n| {
        var url_buffer: [32]u8 = undefined;
        const url = try std.fmt.bufPrint(&url_buffer, "https://example.org/{d}", .{n});
        id.* = try link_operations.create_link(
            db,
            top_id,
            .{ .url = url, .title = title, .description = "" },
        );
    }

    const tree = db.links_index_tree();
    var buffer: [8]schema.Link = undefined;
    const hits = try search_via_index_tree(
        schema.Link,
        db,
        tree,
        "alpha beta",
        8,
        &buffer,
        link_operations.get_link,
        2,
    );
    try std.testing.expectEqual(@as(usize, 2), hits.len);
    try std.testing.expectEqual(ids[0], hits[0].id);
    try std.testing.expectEqual(ids[2], hits[1].id);

    const first_page = try search_via_index_tree(
        schema.Link,
        db,
        tree,
        "alpha alpha",
        1,
        &buffer,
        link_operations.get_link,
        2,
    );
    try std.testing.expectEqual(@as(usize, 1), first_page.len);
    try std.testing.expectEqual(ids[0], first_page[0].id);

    try std.testing.expectError(error.PostingsCapExceeded, search_via_index_tree(
        schema.Link,
        db,
        tree,
        "alpha alpha",
        8,
        &buffer,
        link_operations.get_link,
        2,
    ));
}

// Goal: a query of only common tokens pays for its point lookups out of the postings cap, so
// many common tokens cannot multiply the work the cap allows. Method: three links holding four
// words, each word over a cap of two, asked for a page of two: two walked postings would cost
// six lookups, which the cap of two refuses as too broad, and a cap of eight answers.
test "search: common-token lookups draw on the postings cap" {
    const allocator = std.testing.allocator;
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(allocator, &temporary_directory);
    defer db.deinit_test_instance();

    const top_id = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    for (1..4) |n| {
        var url_buffer: [32]u8 = undefined;
        const url = try std.fmt.bufPrint(&url_buffer, "https://example.org/{d}", .{n});
        _ = try link_operations.create_link(
            db,
            top_id,
            .{ .url = url, .title = "alpha beta gamma delta", .description = "" },
        );
    }

    var buffer: [8]schema.Link = undefined;
    try std.testing.expectError(error.PostingsCapExceeded, search_via_index_tree(
        schema.Link,
        db,
        db.links_index_tree(),
        "alpha beta gamma delta",
        2,
        &buffer,
        link_operations.get_link,
        2,
    ));
    const hits = try search_via_index_tree(
        schema.Link,
        db,
        db.links_index_tree(),
        "alpha beta gamma delta",
        2,
        &buffer,
        link_operations.get_link,
        8,
    );
    try std.testing.expectEqual(@as(usize, 2), hits.len);
}

// Goal: the AND search reads the first query_tokens_max distinct tokens and ignores the rest,
// as the ranked search does. Method: a link holding 32 words, queried for each word twice and
// then a 33rd word it does not hold.
test "search: the AND search reads at most query_tokens_max distinct tokens" {
    const allocator = std.testing.allocator;
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(allocator, &temporary_directory);
    defer db.deinit_test_instance();

    var words_buffer: [query_tokens_max * 4]u8 = undefined;
    var words: std.Io.Writer = .fixed(&words_buffer);
    for (0..query_tokens_max) |i| try words.print("w{d:0>2} ", .{i});
    const description = std.mem.trimEnd(u8, words.buffered(), " ");

    var query_buffer: [query_tokens_max * 8 + 8]u8 = undefined;
    const query = try std.fmt.bufPrint(&query_buffer, "{s} {s} zzz", .{ description, description });

    const top_id = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const link_id = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.org/1", .title = "words", .description = description },
    );

    var buffer: [8]schema.Link = undefined;
    const hits = try search_links(db, query, 8, &buffer);
    try std.testing.expectEqual(@as(usize, 1), hits.len);
    try std.testing.expectEqual(link_id, hits[0].id);
}

// Goal: ranked search is an OR over terms where the exact search is an AND. Method: the same
// `alpha gamma` query against both searches.
test "ranked search: a query sharing only some terms still matches" {
    const allocator = std.testing.allocator;
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(allocator, &temporary_directory);
    defer db.deinit_test_instance();

    const top_id = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const alpha = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/1", .title = "Alpha Beta", .description = "" },
    );

    var buffer: [8]schema.Link = undefined;
    try std.testing.expectEqual(
        @as(usize, 0),
        (try search_links(db, "alpha gamma", 8, &buffer)).len,
    );

    const hits = try search_links_ranked(db, "alpha gamma", 8, &buffer, null);
    try std.testing.expectEqual(@as(usize, 1), hits.len);
    try std.testing.expectEqual(alpha, hits[0].id);
}

// Goal: a link matching both terms outranks one matching the rarer term, which outranks the
// common term. Method: three `garden` links, one `bonsai`, one with both.
test "ranked search: more matched terms rank first, then rarer terms" {
    const allocator = std.testing.allocator;
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(allocator, &temporary_directory);
    defer db.deinit_test_instance();

    const top_id = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const common_only = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/1", .title = "garden", .description = "" },
    );
    _ = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/2", .title = "garden", .description = "" },
    );
    _ = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/3", .title = "garden", .description = "" },
    );
    const rare_only = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/4", .title = "bonsai", .description = "" },
    );
    const both = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/5", .title = "garden bonsai", .description = "" },
    );

    var buffer: [8]schema.Link = undefined;
    const hits = try search_links_ranked(db, "bonsai garden", 8, &buffer, null);
    try std.testing.expectEqual(@as(usize, 5), hits.len);
    try std.testing.expectEqual(both, hits[0].id);
    try std.testing.expectEqual(rare_only, hits[1].id);
    try std.testing.expectEqual(common_only, hits[2].id);
}

// Goal: equal scores order by id and the buffer caps the page. Method: three identical
// `orchid` links into a buffer of two.
test "ranked search: equal scores break ties on ascending id" {
    const allocator = std.testing.allocator;
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(allocator, &temporary_directory);
    defer db.deinit_test_instance();

    const top_id = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const first = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/1", .title = "orchid", .description = "" },
    );
    const second = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/2", .title = "orchid", .description = "" },
    );
    _ = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/3", .title = "orchid", .description = "" },
    );

    var buffer: [2]schema.Link = undefined;
    const hits = try search_links_ranked(db, "orchid", 8, &buffer, null);
    try std.testing.expectEqual(@as(usize, 2), hits.len);
    try std.testing.expectEqual(first, hits[0].id);
    try std.testing.expectEqual(second, hits[1].id);
}

// Goal: repeating a term in the query does not weight it. Method: `orchid` three times plus
// `fern`, then both links with orchid first.
test "ranked search: repeated query terms count once" {
    const allocator = std.testing.allocator;
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(allocator, &temporary_directory);
    defer db.deinit_test_instance();

    const top_id = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const orchid = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/1", .title = "orchid", .description = "" },
    );
    const fern = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/2", .title = "fern", .description = "" },
    );

    var buffer: [8]schema.Link = undefined;
    const hits = try search_links_ranked(db, "orchid orchid orchid fern", 8, &buffer, null);
    try std.testing.expectEqual(@as(usize, 2), hits.len);
    try std.testing.expectEqual(orchid, hits[0].id);
    try std.testing.expectEqual(fern, hits[1].id);
}

// Goal: a term whose postings exceed the cap is skipped instead of truncated, so only the
// rare term scores. Method: cap of two against a token held by three links.
test "ranked search: a token past the postings cap contributes nothing" {
    const allocator = std.testing.allocator;
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(allocator, &temporary_directory);
    defer db.deinit_test_instance();

    const top_id = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    _ = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/1", .title = "www", .description = "" },
    );
    _ = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/2", .title = "www", .description = "" },
    );
    const rare = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/3", .title = "www bonsai", .description = "" },
    );

    const ranked = try ranked_ids(
        allocator,
        db.links_index_tree(),
        link_corpus_size(db),
        2,
        "www bonsai",
    );
    defer allocator.free(ranked);
    try std.testing.expectEqual(@as(usize, 1), ranked.len);
    try std.testing.expectEqual(rare, ranked[0].id);
}

// Goal: a token's postings walk stops at its own keys, however many longer tokens share its
// prefix. Method: one link titled `co` and three titled with `co` words, read with a cap of
// two, which only a walk into the longer tokens' keys would pass.
test "postings_for_token: the walk ends before the longer tokens that share the prefix" {
    const allocator = std.testing.allocator;
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(allocator, &temporary_directory);
    defer db.deinit_test_instance();

    const top_id = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const exact = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.org/1", .title = "co", .description = "" },
    );
    for ([_][]const u8{ "cobalt", "coffee", "comet" }, 2..) |title, n| {
        var url_buffer: [32]u8 = undefined;
        const url = try std.fmt.bufPrint(&url_buffer, "https://example.org/{d}", .{n});
        _ = try link_operations.create_link(
            db,
            top_id,
            .{ .url = url, .title = title, .description = "" },
        );
    }

    const ids = try postings_for_token(db.links_index_tree(), "co", allocator, 2);
    defer allocator.free(ids);
    try std.testing.expectEqualSlices(u64, &.{exact}, ids);
}

// Goal: the category variant ranks by matched terms too. Method: a `gardening` and a
// `gardening bonsai` category, queried for three words.
test "ranked search: categories rank by matched terms" {
    const allocator = std.testing.allocator;
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(allocator, &temporary_directory);
    defer db.deinit_test_instance();

    const top_id = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    _ = try category.create_category(
        db,
        top_id,
        .{ .name = "Gardening", .slug = "gardening", .description = "" },
    );
    const both = try category.create_category(
        db,
        top_id,
        .{ .name = "Gardening Bonsai", .slug = "gardening-bonsai", .description = "" },
    );

    var buffer: [8]schema.Category = undefined;
    const hits = try search_categories_ranked(db, "bonsai gardening tools", 8, &buffer);
    try std.testing.expect(hits.len >= 2);
    try std.testing.expectEqual(both, hits[0].id);
}

// Goal: at most two links per site are shown, the hosts of one domain fold into one site and
// the overflow is counted on that site's last row, while hosted member pages stay separate
// sites. Method: four example.com links over three hosts and two tripod member pages.
test "ranked search caps the links shown per site" {
    const allocator = std.testing.allocator;
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(allocator, &temporary_directory);
    defer db.deinit_test_instance();

    const top_id = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const first = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://www.example.com/a", .title = "Bonsai A", .description = "" },
    );
    const second = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://shop.example.com/b", .title = "Bonsai B", .description = "" },
    );
    _ = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/c", .title = "Bonsai C", .description = "" },
    );
    _ = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "https://example.com/d", .title = "Bonsai D", .description = "" },
    );
    const ada = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "http://members.tripod.com/~ada/", .title = "Bonsai Ada", .description = "" },
    );
    const bob = try link_operations.create_link(
        db,
        top_id,
        .{ .url = "http://members.tripod.com/~bob/", .title = "Bonsai Bob", .description = "" },
    );

    var buffer: [8]schema.Link = undefined;
    var rows: [8]RowSite = undefined;
    const hits = try search_links_ranked(db, "bonsai", 8, &buffer, &rows);

    try std.testing.expectEqual(@as(usize, 4), hits.len);
    for (
        [_]u64{ first, second, ada, bob },
        hits,
    ) |expected, hit| try std.testing.expectEqual(expected, hit.id);

    try std.testing.expectEqualStrings("example.com", rows[1].key());
    try std.testing.expectEqual(@as(u16, 2), rows[1].more);
    try std.testing.expectEqual(@as(u16, 0), rows[0].more);
    try std.testing.expectEqualStrings("members.tripod.com/~ada", rows[2].key());
    try std.testing.expectEqualStrings("members.tripod.com/~bob", rows[3].key());
    try std.testing.expectEqual(@as(u16, 0), rows[3].more);
}

// Goal: the inflection rules map a word to its other number and leave the exceptions alone.
// Method: a table of tokens and their expected variants.
test "inflection pairs a word with its plural or singular and leaves non-plural s-words alone" {
    var buffer: [inverted.MAX_TOKEN_LEN]u8 = undefined;
    const cases = [_]struct { token: []const u8, variant: ?[]const u8 }{
        .{ .token = "biography", .variant = "biographies" },
        .{ .token = "biographies", .variant = "biography" },
        .{ .token = "politicians", .variant = "politician" },
        .{ .token = "poet", .variant = "poets" },
        .{ .token = "churches", .variant = "church" },
        .{ .token = "church", .variant = "churches" },
        .{ .token = "news", .variant = null },
        .{ .token = "status", .variant = null },
        .{ .token = "days", .variant = "day" },
        .{ .token = "day", .variant = "days" },
    };
    for (cases) |case| {
        try std.testing.expectEqualDeep(case.variant, inflection(case.token, &buffer));
    }
}

// Goal: a query in either number finds links in both numbers as one term, and an exception
// such as `news` is not inflected. Method: `biography` and `biographies` links, both queries.
test "ranked search scores a word and its plural as one term, so either spelling finds both links" {
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    const db = try Directory.open_test_instance(std.testing.allocator, &temporary_directory);
    defer db.deinit_test_instance();

    const top = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const singular = try link_operations.create_link(
        db,
        top,
        .{ .url = "https://one.example", .title = "Keats biography", .description = "" },
    );
    const plural = try link_operations.create_link(
        db,
        top,
        .{ .url = "https://two.example", .title = "Famous biographies", .description = "" },
    );
    const other = try link_operations.create_link(
        db,
        top,
        .{ .url = "https://three.example", .title = "New arrivals", .description = "" },
    );

    var buffer: [8]schema.Link = undefined;
    for ([_][]const u8{ "biography", "biographies" }) |query| {
        const found = try search_links_ranked(db, query, 8, &buffer, null);
        try std.testing.expectEqual(@as(usize, 2), found.len);
        const ids = [_]u64{ found[0].id, found[1].id };
        try std.testing.expect(std.mem.indexOfScalar(u64, &ids, singular) != null);
        try std.testing.expect(std.mem.indexOfScalar(u64, &ids, plural) != null);
    }

    const news = try search_links_ranked(db, "news", 8, &buffer, null);
    try std.testing.expectEqual(@as(usize, 0), news.len);
    _ = other;
}

const roots_fixture_categories: usize = 6;
const roots_fixture_model: u64 = 0xB6E5;

fn roots_fixture_embedding(weights: [3]f32) vector_index.Embedding {
    var embedding: vector_index.Embedding = @splat(0);
    for (weights, embedding[1..4]) |weight, *component| component.* = weight;
    assert(embedding[0] == 0);
    return embedding;
}

// Six categories under Top with two links each. Category vectors tie (the first two), nearly
// tie and differ; every link's own vector points away from the queries' axes, so a link ranks
// only through its text or through the subtree of a category root.
fn roots_fixture(db: *Directory, category_ids: *[roots_fixture_categories]u64) !void {
    const top = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const names = [roots_fixture_categories][]const u8{ "aa", "bb", "cc", "dd", "ee", "ff" };
    const category_weights = [roots_fixture_categories][3]f32{
        .{ 1, 0, 0 }, .{ 1, 0, 0 }, .{ 0.9, 0.1, 0 }, .{ 0, 1, 0 }, .{ 0, 0, 1 }, .{ 0.5, 0.5, 0 },
    };
    var category_writes: [roots_fixture_categories]vector_ops.CategoryVectorWrite = undefined;
    var link_writes: [roots_fixture_categories * 2]vector_ops.VectorWrite = undefined;
    var url_buffer: [32]u8 = undefined;
    for (names, 0..) |name, index| {
        const id = try category.create_category(
            db,
            top,
            .{ .name = name, .slug = name, .description = "" },
        );
        category_ids[index] = id;
        category_writes[index] = .{
            .category_id = id,
            .embedding = roots_fixture_embedding(category_weights[index]),
        };
        for (0..2) |nth| {
            const url = try std.fmt.bufPrint(&url_buffer, "https://{s}{d}.example", .{ name, nth });
            const title = if (nth == 0) "Harbour pilots" else "Lighthouse keepers";
            const link_id = try link_operations.create_link(
                db,
                id,
                .{ .url = url, .title = title, .description = "" },
            );
            const link = (try link_operations.get_link(db, link_id)).?;
            var embedding: vector_index.Embedding = @splat(0);
            embedding[8 + index * 2 + nth] = 1;
            link_writes[index * 2 + nth] = .{
                .link_id = link_id,
                .text_fingerprint = schema.link_text_fingerprint(&link),
                .embedding = embedding,
            };
        }
    }
    var link_results: [roots_fixture_categories * 2]vector_ops.VectorWriteResult = undefined;
    try vector_ops.put_link_vectors(db, roots_fixture_model, &link_writes, &link_results);
    var category_results: [roots_fixture_categories]vector_ops.VectorWriteResult = undefined;
    try vector_ops.put_category_vectors(
        db,
        roots_fixture_model,
        &category_writes,
        &category_results,
    );
    for (link_results) |result| assert(result == .ok);
    for (category_results) |result| assert(result == .ok);
}

// Goal: a link leg handed the category leg's roots returns byte for byte what it returns when
// it scans the category vectors itself, as it did before the roots were shared. Method: the
// fixture above, five queries (tied roots, a lone root, a blend, no category near, and one
// with keyword hits); for each, the link leg alone, then the category leg followed by the link
// leg with its roots, and the two link lists compared as bytes. Roots that name the wrong
// categories must change the answer, which shows the handed roots are what the leg uses.
test "hybrid search: roots handed over by the category leg give the same links as a scan" {
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    const db = try Directory.open_test_instance(std.testing.allocator, &temporary_directory);
    defer db.deinit_test_instance();

    var category_ids: [roots_fixture_categories]u64 = undefined;
    try roots_fixture(db, &category_ids);
    try vector_ops.load_vector_index(db);
    try vector_ops.load_category_vector_index(db);
    try @import("operations_facts.zig").load_facts_index(db);

    const queries = [_]struct { text: []const u8, weights: [3]f32 }{
        .{ .text = "zzzz", .weights = .{ 1, 0, 0 } },
        .{ .text = "zzzz", .weights = .{ 0, 0, 1 } },
        .{ .text = "zzzz", .weights = .{ 0.6, 0.8, 0 } },
        .{ .text = "zzzz", .weights = .{ 0, 0, 0 } },
        .{ .text = "harbour pilots", .weights = .{ 0, 1, 0 } },
    };
    for (queries) |query| {
        var embedding = roots_fixture_embedding(query.weights);
        embedding[7] = 0.25;
        var scanned_buffer: [16]schema.Link = undefined;
        const scanned = try search_links_hybrid(
            db,
            query.text,
            roots_fixture_model,
            &embedding,
            16,
            &scanned_buffer,
            null,
            null,
        );
        try std.testing.expect(scanned.vector_used);

        var roots: CategoryRoots = .{};
        var categories_buffer: [16]schema.Category = undefined;
        _ = try search_categories_hybrid(
            db,
            query.text,
            roots_fixture_model,
            &embedding,
            16,
            &categories_buffer,
            &roots,
        );
        try std.testing.expect(roots.scanned);
        try std.testing.expectEqual(@as(u32, category_candidates), roots.len);

        var handed_buffer: [16]schema.Link = undefined;
        const handed = try search_links_hybrid(
            db,
            query.text,
            roots_fixture_model,
            &embedding,
            16,
            &handed_buffer,
            null,
            &roots,
        );
        try std.testing.expect(handed.links.len > 0);
        try std.testing.expectEqualSlices(
            u8,
            std.mem.sliceAsBytes(scanned.links),
            std.mem.sliceAsBytes(handed.links),
        );

        var wrong: CategoryRoots = .{ .scanned = true, .len = 1 };
        wrong.ids[0] = category_ids[4];
        if (std.mem.indexOfScalar(u64, roots.slice(), category_ids[4]) != null) continue;
        var wrong_buffer: [16]schema.Link = undefined;
        const misled = try search_links_hybrid(
            db,
            query.text,
            roots_fixture_model,
            &embedding,
            16,
            &wrong_buffer,
            null,
            &wrong,
        );
        try std.testing.expect(!std.mem.eql(
            u8,
            std.mem.sliceAsBytes(scanned.links),
            std.mem.sliceAsBytes(misled.links),
        ));
    }
}
