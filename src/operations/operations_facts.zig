//! The graph-facts layer over links: loading the in-memory facts index from the category, link
//! and entity trees at startup, the entity writes the enricher sends, and the filter and count
//! queries the question pages answer from it. A query answers `ready = false` until the loader
//! has read every tree, so a half-built index never answers.

const std = @import("std");
const assert = std.debug.assert;
const codec = @import("zigstore").codec;
const inverted = @import("zigstore").inverted_index;
const schema = @import("../schema.zig");
const Directory = @import("../directory.zig").Directory;
const facts_index = @import("../facts/facts_index.zig");
const entities = @import("../facts/entities.zig");
const changeset = @import("../changeset.zig");
const link_operations = @import("operations_link.zig");
const category = @import("operations_category.zig");
const search = @import("operations_search.zig");
const scratch_memory = @import("../scratch.zig");
const ScoredId = @import("../ranking.zig").ScoredId;

const load_chunk: u32 = 512;
pub const query_words_max: usize = 32;
pub const entity_writes_max: usize = 64;

pub const EntityWrite = struct {
    link_id: u64,
    text_fingerprint: u64,
    facts: []const u8,
};

pub const EntityWriteResult = enum(u8) {
    ok = 0,
    not_found = 1,
    stale_text = 2,
    invalid_facts = 3,
};

pub fn put_link_entities(
    db: *Directory,
    writes: []const EntityWrite,
    results: []EntityWriteResult,
) !void {
    assert(writes.len == results.len);
    if (writes.len > entity_writes_max) return error.TooManyEntityWrites;

    db.write_mutex.lockUncancelable(db.io);
    defer db.write_mutex.unlock(db.io);

    var accepted: [entity_writes_max]changeset.LinkEntitiesEntry = undefined;
    var accepted_len: usize = 0;
    for (writes, results) |*write, *result| {
        result.* = try check_entity_write(db, write);
        if (result.* != .ok) continue;
        assert(accepted_len < accepted.len);
        accepted[accepted_len] = .{ .link_id = write.link_id, .facts = write.facts };
        accepted_len += 1;
    }
    assert(accepted_len <= writes.len);
    if (accepted_len == 0) return;

    try db.commit(.{ .link_entities_put = .{ .entries = accepted[0..accepted_len] } });
}

fn check_entity_write(db: *Directory, write: *const EntityWrite) !EntityWriteResult {
    const link = (try link_operations.get_link(db, write.link_id)) orelse return .not_found;
    assert(link.id == write.link_id);
    if (schema.link_text_fingerprint(&link) != write.text_fingerprint) return .stale_text;
    if (entities.decode(write.facts) == null) return .invalid_facts;
    return .ok;
}

/// No mode reads a word's postings past the cap ranked search uses. When the postings cannot
/// answer, the words are checked link by link on the links the rest of the question matches.
/// `all_within_budget` asks for every word like `all`, and differs only where that check is
/// too broad too: it answers empty where `all` refuses the question.
pub const WordsMatch = enum(u8) { any = 0, all = 1, all_within_budget = 2 };

// The words of a question are checked by point lookup on at most this many links the rest of
// the question matches; past it the question is too broad. A link costs a lookup per word
// until one decides. Warm, checking 2,263 links for one word took 4.4 ms on the 92k store
// (ReleaseSafe), so this many cost about 8 ms a word. Cold, the links are checked in id order,
// so one word's lookups walk its own leaves in order and read each at most once. A 16 KiB leaf
// holds about 500 keys, so a word with about 52,000 postings ("art", extrapolated to the
// 3.04M-link store) reads about 100 leaves, and a word on every link at most this many: about
// 1 s at an assumed 0.25 ms a read, inside the 1,500 ms the search monitor allows a targeted
// question.
pub const word_check_candidates_max: u32 = 4096;

comptime {
    assert(word_check_candidates_max > 0);
    assert(word_check_candidates_max <= facts_index.links_visited_max);
}

const Words = struct {
    tokens: []const []const u8,
    // A token's postings, ascending, or null when it has more than the cap.
    postings: []const ?[]const u64,
    match: WordsMatch,
};

const WordsBudget = struct {
    postings_cap: u32,
    candidates_max: u32,
};

pub const LinkQuery = struct {
    facts: facts_index.Query = .{},
    words: []const u8 = "",
    words_match: WordsMatch = .any,
};

pub const QueriedLink = struct {
    link: schema.Link,
    row: facts_index.PageRow,
};

pub const LinkQueryResult = struct {
    ready: bool,
    answer: facts_index.Answer,
    links: []const QueriedLink,
};

const not_ready: LinkQueryResult = .{
    .ready = false,
    .answer = .{
        .total = 0,
        .sites = 0,
        .hosts = 0,
        .domains = 0,
        .categories = 0,
        .groups = &.{},
        .page = &.{},
        .next_after_id = 0,
    },
    .links = &.{},
};

pub fn load_facts_index(db: *Directory) !void {
    db.facts.begin_load(db.io);
    try load_category_facts(db);
    try load_link_facts(db);
    try load_entity_facts(db);
    if (db.facts.loader_stop.load(.acquire)) return;
    db.facts.finish_load(db.io, db.allocator);
    assert(db.facts.ready.load(.acquire));
}

fn load_category_facts(db: *Directory) !void {
    const buffer = try db.allocator.alloc(schema.Category, load_chunk);
    defer db.allocator.free(buffer);

    var next_id: u64 = 0;
    while (!db.facts.loader_stop.load(.acquire)) {
        try db.drain_one_memtable(db.memtable_categories_by_id(), db.categories_by_id());
        const chunk_start_id = next_id;
        const chunk = try read_category_chunk(db, &next_id, buffer);
        assert(chunk.len <= buffer.len);
        if (chunk.len > 0) assert(next_id > chunk_start_id);
        for (chunk) |record| try db.facts.load_category(db.io, db.allocator, &record);
        if (chunk.len < buffer.len) return;
    }
}

fn read_category_chunk(
    db: *Directory,
    next_id: *u64,
    buffer: []schema.Category,
) ![]schema.Category {
    assert(buffer.len > 0);
    const start_id = next_id.*;
    const start_key = codec.encodeU64(start_id);
    var iterator = try db.categories_by_id().rangeScan(&start_key, null);
    defer iterator.deinit();

    var len: usize = 0;
    while (len < buffer.len) {
        const entry = (try iterator.next()) orelse break;
        next_id.* = codec.decodeU64(entry.key[0..8]) + 1;
        if (entry.value.len < @sizeOf(schema.Category)) continue;
        buffer[len] = std.mem.bytesToValue(
            schema.Category,
            entry.value[0..@sizeOf(schema.Category)],
        );
        len += 1;
    }
    assert(len <= buffer.len);
    if (len > 0) assert(next_id.* > start_id);
    return buffer[0..len];
}

fn load_link_facts(db: *Directory) !void {
    const buffer = try db.allocator.alloc(schema.Link, load_chunk);
    defer db.allocator.free(buffer);

    var after_id: u64 = 0;
    while (!db.facts.loader_stop.load(.acquire)) {
        const page = try link_operations.list_all_links(
            db,
            .{ .limit = load_chunk, .after_id = after_id },
            buffer,
        );
        assert(page.items.len <= load_chunk);
        for (page.items) |link| try db.facts.load_link(db.io, db.allocator, &link);
        if (page.next_after_id == 0) return;
        assert(page.next_after_id > after_id);
        after_id = page.next_after_id;
    }
}

fn load_entity_facts(db: *Directory) !void {
    var arena = std.heap.ArenaAllocator.init(db.allocator);
    defer arena.deinit();

    var next_id: u64 = 0;
    while (!db.facts.loader_stop.load(.acquire)) {
        _ = arena.reset(.retain_capacity);
        const chunk_start_id = next_id;
        const chunk = try read_entity_chunk(db, &next_id, arena.allocator());
        assert(chunk.len <= load_chunk);
        if (chunk.len > 0) assert(next_id > chunk_start_id);
        for (chunk) |entry| try db.facts.load_entities(
            db.io,
            db.allocator,
            entry.link_id,
            entry.facts,
        );
        if (chunk.len < load_chunk) return;
    }
}

fn read_entity_chunk(
    db: *Directory,
    next_id: *u64,
    arena: std.mem.Allocator,
) ![]const changeset.LinkEntitiesEntry {
    const start_id = next_id.*;
    const start_key = codec.encodeU64(start_id);
    var iterator = try db.link_entities().rangeScan(&start_key, null);
    defer iterator.deinit();

    var chunk: std.ArrayListUnmanaged(changeset.LinkEntitiesEntry) = .empty;
    while (chunk.items.len < load_chunk) {
        const entry = (try iterator.next()) orelse break;
        const link_id = codec.decodeU64(entry.key[0..8]);
        next_id.* = link_id + 1;
        try chunk.append(arena, .{ .link_id = link_id, .facts = try arena.dupe(u8, entry.value) });
    }
    assert(chunk.items.len <= load_chunk);
    if (chunk.items.len > 0) assert(next_id.* > start_id);
    return chunk.items;
}

pub fn query_links(
    db: *Directory,
    request: *const LinkQuery,
    arena: std.mem.Allocator,
) !LinkQueryResult {
    return query_links_within(db, request, arena, .{
        .postings_cap = search.postings_per_token_max,
        .candidates_max = word_check_candidates_max,
    });
}

fn query_links_within(
    db: *Directory,
    request: *const LinkQuery,
    arena: std.mem.Allocator,
    budget: WordsBudget,
) !LinkQueryResult {
    assert(budget.postings_cap > 0);
    assert(budget.candidates_max > 0);
    if (!db.facts.ready.load(.acquire)) return not_ready;

    var query = request.facts;
    query.groups_max = facts_index.groups_max_for(db.scratch_pool.slab_bytes);
    var allowed: facts_index.IdSet = .empty;
    if (request.words.len > 0) {
        allowed = try links_with_words(db, request, arena, budget);
        query.allowed_ids = &allowed;
    }
    if (request.words.len == 0) assert(query.allowed_ids == null);
    const answer = try db.facts.query(db.io, db.allocator, arena, query);
    assert(answer.page.len <= request.facts.page_limit);

    var links = try std.ArrayListUnmanaged(QueriedLink).initCapacity(arena, answer.page.len);
    for (answer.page) |row| {
        const link = (try link_operations.get_link(db, row.link_id)) orelse continue;
        links.appendAssumeCapacity(.{ .link = link, .row = row });
    }
    assert(links.items.len <= answer.page.len);
    return .{ .ready = true, .answer = answer, .links = links.items };
}

pub const NeighbourKind = enum(u8) { site = 1, category = 2, entity = 3 };

pub const NeighbourRequest = struct {
    kind: NeighbourKind,
    category_id: u64 = 0,
    name: []const u8 = "",
    limit: u32,
};

pub const NeighbourResult = struct {
    ready: bool,
    neighbours: []const facts_index.Neighbour,
};

// How many categories nearest in meaning are read before the page's own ancestors,
// descendants and namesakes are dropped from them. A hub's nearest are mostly its own
// descendants: at 32, regional/europe/ireland/business_and_economy kept none (92k store).
const similar_categories_max: usize = 128;

/// What sits close to a site, a category or an entity in the graph of facts: one walk per
/// kind, each from the adjacency the facts index keeps.
pub fn neighbours(
    db: *Directory,
    arena: std.mem.Allocator,
    request: *const NeighbourRequest,
) !NeighbourResult {
    assert(request.limit <= facts_index.neighbours_max);
    if (!db.facts.ready.load(.acquire)) return .{ .ready = false, .neighbours = &.{} };

    const found = switch (request.kind) {
        .site => try db.facts.sites_like(
            db.io,
            db.allocator,
            arena,
            .{ .suffix = request.name, .limit = request.limit },
        ),
        .entity => try db.facts.named_alongside(
            db.io,
            db.allocator,
            arena,
            .{ .name = request.name, .limit = request.limit },
        ),
        .category => try related_categories(db, arena, request),
    };
    assert(found.len <= request.limit);
    return .{ .ready = true, .neighbours = found };
}

/// A category's namesakes first, then the categories nearest to it in meaning that are not
/// on its own line of ancestors and descendants.
fn related_categories(
    db: *Directory,
    arena: std.mem.Allocator,
    request: *const NeighbourRequest,
) ![]const facts_index.Neighbour {
    assert(request.kind == .category);
    const category_id = request.category_id;
    var related = try std.ArrayListUnmanaged(facts_index.Neighbour).initCapacity(
        arena,
        request.limit,
    );

    const namesakes = try db.facts.namesakes(
        db.io,
        db.allocator,
        arena,
        .{ .category_id = category_id, .limit = request.limit },
    );
    for (namesakes) |id| related.appendAssumeCapacity(.{ .category_id = id, .shared = 1 });
    if (!db.category_vector_index.ready.load(.acquire)) return related.items;

    var nearest_buffer: [similar_categories_max]ScoredId = undefined;
    const nearest = db.category_vector_index.nearest_to(db.io, category_id, &nearest_buffer);
    var candidates: [similar_categories_max]u64 = undefined;
    for (nearest, candidates[0..nearest.len]) |hit, *id| id.* = hit.id;

    const similar = try db.facts.off_the_line(
        db.io,
        db.allocator,
        arena,
        .{ .category_id = category_id, .candidates = candidates[0..nearest.len] },
    );
    for (similar) |id| {
        if (related.items.len == request.limit) break;
        if (std.mem.findScalar(u64, namesakes, id) != null) continue;
        related.appendAssumeCapacity(.{ .category_id = id, .shared = 0 });
    }
    assert(related.items.len <= request.limit);
    return related.items;
}

pub const name_matches_max: usize = 32;

pub const NameMatch = struct {
    category_id: u64 = 0,
    names_someone: bool = false,
};

pub fn match_names(
    db: *Directory,
    arena: std.mem.Allocator,
    phrases: []const []const u8,
    out: []NameMatch,
) !bool {
    assert(phrases.len == out.len);
    assert(phrases.len <= name_matches_max);
    if (!db.facts.ready.load(.acquire)) return false;
    for (phrases, out) |phrase, *match| {
        match.* = .{ .names_someone = db.facts.names_someone(db.io, phrase) };
        var largest: u64 = 0;
        for (try db.facts.categories_named(db.io, arena, phrase)) |id| {
            const candidate = (try category.get_category(db, id)) orelse continue;
            if (match.category_id != 0 and candidate.link_count_subtree <= largest) continue;
            match.category_id = id;
            largest = candidate.link_count_subtree;
        }
    }
    return true;
}

/// The links holding the words, reading no word's postings past `budget.postings_cap`. The
/// postings answer when they can; otherwise the question's other filters are what bound the
/// work, and the words are checked on each link those filters match.
fn links_with_words(
    db: *Directory,
    request: *const LinkQuery,
    arena: std.mem.Allocator,
    budget: WordsBudget,
) !facts_index.IdSet {
    assert(request.words.len > 0);
    assert(budget.postings_cap > 0);
    const tokens = try distinct_tokens(request.words, arena);
    assert(tokens.len <= query_words_max);
    if (tokens.len == 0) return error.NoSearchableWords;

    var postings: [query_words_max]?[]const u64 = @splat(null);
    for (tokens, postings[0..tokens.len]) |token, *list| {
        const tree = db.links_index_tree();
        list.* = search.postings_for_token(tree, token, arena, budget.postings_cap) catch |err|
            switch (err) {
                error.PostingsCapExceeded => null,
                else => return err,
            };
        if (list.*) |ids| assert(ids.len <= budget.postings_cap);
    }
    const words: Words = .{
        .tokens = tokens,
        .postings = postings[0..tokens.len],
        .match = request.words_match,
    };
    if (try links_with_words_from_postings(db, &words, arena)) |found| return found;

    const facts = &request.facts;
    const candidates_max = budget.candidates_max;
    return links_with_words_among_matches(db, facts, &words, arena, candidates_max) catch |err|
        switch (err) {
            error.TooBroad => {
                if (words.match == .all_within_budget) return .empty;
                return err;
            },
            else => return err,
        };
}

/// What the postings answer alone, or null when they cannot: `any` needs every list whole,
/// and `all` needs one to drive from, its rarest, checking the other words link by link.
fn links_with_words_from_postings(
    db: *Directory,
    words: *const Words,
    arena: std.mem.Allocator,
) !?facts_index.IdSet {
    assert(words.tokens.len == words.postings.len);
    assert(words.tokens.len > 0);
    var allowed: facts_index.IdSet = .empty;
    if (words.match == .any) {
        // One word over the cap sends the question to the candidate pass, so look for it
        // before building a union that would be thrown away.
        for (words.postings) |list| {
            if (list == null) return null;
        }
        for (words.postings) |list| {
            for (list.?) |id| try allowed.put(arena, id, {});
        }
        return allowed;
    }

    const rarest = rarest_postings(words.postings) orelse return null;
    for (rarest) |id| {
        if (try link_holds_words(db, words, id)) try allowed.put(arena, id, {});
    }
    assert(allowed.count() <= rarest.len);
    return allowed;
}

fn rarest_postings(postings: []const ?[]const u64) ?[]const u64 {
    assert(postings.len > 0);
    assert(postings.len <= query_words_max);
    var rarest: ?[]const u64 = null;
    for (postings) |list| {
        const ids = list orelse continue;
        if (rarest) |shortest| {
            if (ids.len >= shortest.len) continue;
        }
        rarest = ids;
    }
    return rarest;
}

/// Of the links the question's other filters match, those holding the words. More than
/// `candidates_max` such links is error.TooBroad, which is also what a question with no other
/// filter gets on any store larger than that.
fn links_with_words_among_matches(
    db: *Directory,
    facts: *const facts_index.Query,
    words: *const Words,
    arena: std.mem.Allocator,
    candidates_max: u32,
) !facts_index.IdSet {
    assert(candidates_max > 0);
    assert(facts.allowed_ids == null);
    const candidates = try db.facts.matching_link_ids(
        db.io,
        db.allocator,
        arena,
        facts.*,
        candidates_max,
    );
    assert(candidates.len <= candidates_max);

    var allowed: facts_index.IdSet = .empty;
    try allowed.ensureTotalCapacity(arena, @intCast(candidates.len));
    for (candidates) |id| {
        if (try link_holds_words(db, words, id)) allowed.putAssumeCapacity(id, {});
    }
    assert(allowed.count() <= candidates.len);
    return allowed;
}

/// Whether link `id` holds the words: every one for `all`, at least one for `any`. It stops
/// at the first word that decides, so a link costs a lookup per word at most.
fn link_holds_words(db: *Directory, words: *const Words, id: u64) !bool {
    assert(words.tokens.len == words.postings.len);
    assert(id != 0);
    const every = words.match != .any;
    for (words.tokens, words.postings) |token, list| {
        const held = try link_has_token(db, list, token, id);
        if (every) {
            if (!held) return false;
        } else {
            if (held) return true;
        }
    }
    return every;
}

/// Whether link `id` is listed under `token`: by the token's postings when they were read,
/// otherwise by its key in the inverted index, which is the token followed by the id.
fn link_has_token(db: *Directory, postings: ?[]const u64, token: []const u8, id: u64) !bool {
    assert(token.len >= inverted.MIN_TOKEN_LEN);
    assert(token.len <= inverted.MAX_TOKEN_LEN);
    if (postings) |ids| return std.sort.binarySearch(u64, ids, id, order_u64) != null;
    return search.tree_has_posting(db.links_index_tree(), token, id);
}

fn order_u64(context: u64, item: u64) std.math.Order {
    return std.math.order(context, item);
}

fn distinct_tokens(words: []const u8, arena: std.mem.Allocator) ![]const []const u8 {
    var tokens: std.ArrayListUnmanaged([]const u8) = .empty;
    var token_buffer: [inverted.MAX_TOKEN_LEN]u8 = undefined;
    var iterator = inverted.TokenIterator.init(words);
    while (iterator.next(&token_buffer)) |token| {
        assert(token.len >= inverted.MIN_TOKEN_LEN);
        assert(token.len <= inverted.MAX_TOKEN_LEN);
        if (tokens.items.len == query_words_max) break;
        if (contains_token(tokens.items, token)) continue;
        try tokens.append(arena, try arena.dupe(u8, token));
    }
    assert(tokens.items.len <= query_words_max);
    return tokens.items;
}

fn contains_token(tokens: []const []const u8, token: []const u8) bool {
    assert(tokens.len <= query_words_max);
    assert(token.len > 0);
    for (tokens) |existing| {
        if (std.mem.eql(u8, existing, token)) return true;
    }
    return false;
}

const testing = std.testing;

fn answer_for(db: *Directory, arena: std.mem.Allocator, request: LinkQuery) !facts_index.Answer {
    const result = try query_links(db, &request, arena);
    try testing.expect(result.ready);
    assert(result.links.len <= result.answer.page.len);
    return result.answer;
}

// Goal: a query answers `ready = false` until the loader has finished. Method: query before
// and after `load_facts_index`.
test "query_links is not ready until the loader has read the trees" {
    var temporary_directory = testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    const db = try Directory.open_test_instance(testing.allocator, &temporary_directory);
    defer db.deinit_test_instance();

    var arena_state = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena_state.deinit();
    try testing.expect(!(try query_links(db, &.{}, arena_state.allocator())).ready);

    try load_facts_index(db);
    try testing.expect((try query_links(db, &.{}, arena_state.allocator())).ready);
}

// Goal: the category views a query rebuilds outlive the request that rebuilt them; on
// 2026-11-19 they were allocated from the request's scratch slab and a later large request
// overwrote them, which crashed production. Method: let the first query after a category
// write run inside a request, fill the same slab with noise in a second request, then ask
// again in a third.
test "category views rebuilt inside a request survive that request's scratch slab" {
    var temporary_directory = testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    const db = try Directory.open_test_instance(testing.allocator, &temporary_directory);
    defer db.deinit_test_instance();
    try load_facts_index(db);

    const top = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const arts = try category.create_category(
        db,
        top,
        .{ .name = "Arts", .slug = "arts", .description = "" },
    );
    _ = try link_operations.create_link(
        db,
        arts,
        .{ .url = "http://example.com/", .title = "Example", .description = "" },
    );

    var arena_state = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const under_arts: LinkQuery = .{ .facts = .{ .category_id = arts } };

    scratch_memory.begin(&db.scratch_pool);
    const first = answer_for(db, arena, under_arts);
    scratch_memory.end();
    try testing.expectEqual(@as(u64, 1), (try first).total);

    scratch_memory.begin(&db.scratch_pool);
    const noise = db.scratch().alloc(u8, db.scratch_pool.slab_bytes);
    if (noise) |bytes| @memset(bytes, 0xAA) else |_| {}
    scratch_memory.end();
    _ = try noise;

    scratch_memory.begin(&db.scratch_pool);
    const second = answer_for(db, arena, under_arts);
    scratch_memory.end();
    try testing.expectEqual(@as(u64, 1), (try second).total);
}

// Goal: the word filter answers what the unbounded one does while a word is too common to
// read, and still while every word is, as long as the links to check fit the bound. Method:
// five links share "common", two of them also say "rare"; ask with a cap above every list,
// with a cap of two (so "common" is checked by point lookup) and with a cap of one (so both
// are over and the five links are checked one by one).
test "words within a budget match every word, by point lookup when a word is too common" {
    var temporary_directory = testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    const db = try Directory.open_test_instance(testing.allocator, &temporary_directory);
    defer db.deinit_test_instance();
    try load_facts_index(db);

    const top = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const titles = [_][]const u8{
        "common rare one", "common two", "common rare three", "common four", "common five",
    };
    var both: [2]u64 = undefined;
    var both_count: usize = 0;
    var url_buffer: [64]u8 = undefined;
    for (titles, 0..) |title, index| {
        const url = try std.fmt.bufPrint(&url_buffer, "http://site{d}.example/", .{index});
        const id = try link_operations.create_link(
            db,
            top,
            .{ .url = url, .title = title, .description = "" },
        );
        if (std.mem.indexOf(u8, title, "rare") == null) continue;
        both[both_count] = id;
        both_count += 1;
    }
    try testing.expectEqual(@as(usize, 2), both_count);

    var arena_state = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const every_link: u32 = 5;

    for ([_]u32{ 100, 2, 1 }) |cap| {
        for ([_]WordsMatch{ .all, .all_within_budget }) |match| {
            const request: LinkQuery = .{ .words = "common rare", .words_match = match };
            const budget: WordsBudget = .{ .postings_cap = cap, .candidates_max = every_link };
            const allowed = try links_with_words(db, &request, arena, budget);
            try testing.expectEqual(@as(u32, 2), allowed.count());
            for (both) |id| try testing.expect(allowed.contains(id));
        }
    }

    // Goal: past the candidate bound the modes part: `all` refuses, the budgeted mode answers
    // empty, and `any`, which needs every list whole, is checked link by link like `all`.
    // Method: caps of one and two with a bound one short of the five links.
    const one_short: WordsBudget = .{ .postings_cap = 1, .candidates_max = every_link - 1 };
    try testing.expectError(
        error.TooBroad,
        links_with_words(db, &.{ .words = "common rare", .words_match = .all }, arena, one_short),
    );
    const budgeted = try links_with_words(
        db,
        &.{ .words = "common rare", .words_match = .all_within_budget },
        arena,
        one_short,
    );
    try testing.expectEqual(@as(u32, 0), budgeted.count());
    const any: LinkQuery = .{ .words = "common rare", .words_match = .any };
    const any_capped: WordsBudget = .{ .postings_cap = 2, .candidates_max = every_link };
    const any_answered = try links_with_words(db, &any, arena, any_capped);
    try testing.expectEqual(@as(u32, 5), any_answered.count());
    try testing.expectError(error.TooBroad, links_with_words(db, &any, arena, .{
        .postings_cap = 2,
        .candidates_max = every_link - 1,
    }));

    const through_query = try answer_for(db, arena, .{
        .facts = .{ .status = null },
        .words = "rare common",
        .words_match = .all_within_budget,
    });
    try testing.expectEqual(@as(u64, 2), through_query.total);
}

const word_fixture_links: usize = 40;

// The postings cap the word-check tests read with: "temple", "buddhism" and "monastery" are on
// more links than this, "zen" is not.
const word_fixture_cap: u32 = 2;

// Arts on .jp hosts is thirteen of the forty links: the bound the tests check words within
// sits above that and below the forty a question with nothing else to narrow it would check.
const word_fixture_budget: WordsBudget = .{
    .postings_cap = word_fixture_cap,
    .candidates_max = 16,
};

comptime {
    assert(word_fixture_budget.candidates_max < word_fixture_links);
}

const WordFixture = struct {
    arts: u64,
    society: u64,
    ids: [word_fixture_links]u64,
};

/// Forty links, even ones in Arts and odd ones in Society, two in three on a .jp host.
fn build_word_fixture(db: *Directory) !WordFixture {
    const top = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    var fixture: WordFixture = .{
        .arts = try category.create_category(
            db,
            top,
            .{ .name = "Arts", .slug = "arts", .description = "" },
        ),
        .society = try category.create_category(
            db,
            top,
            .{ .name = "Society", .slug = "society", .description = "" },
        ),
        .ids = undefined,
    };
    var url_buffer: [64]u8 = undefined;
    var title_buffer: [128]u8 = undefined;
    for (&fixture.ids, 0..) |*id, index| {
        const parent = if (index % 2 == 0) fixture.arts else fixture.society;
        const top_level = if (index % 3 == 0) "com" else "jp";
        const url = try std.fmt.bufPrint(
            &url_buffer,
            "http://site{d}.example.{s}/",
            .{ index, top_level },
        );
        const title = try word_fixture_title(&title_buffer, index);
        id.* = try link_operations.create_link(
            db,
            parent,
            .{ .url = url, .title = title, .description = "" },
        );
    }
    assert(fixture.arts != fixture.society);
    assert(std.sort.isSorted(u64, &fixture.ids, {}, std.sort.asc(u64)));
    return fixture;
}

/// "temple" on three links in four, "buddhism" on four in five, "monastery" on three Society
/// links and "zen" on two Arts links on .jp hosts.
fn word_fixture_title(buffer: []u8, index: usize) ![]const u8 {
    assert(index < word_fixture_links);
    assert(buffer.len >= 64);
    var writer: std.Io.Writer = .fixed(buffer);
    try writer.print("Site {d}", .{index});
    if (index % 4 != 3) try writer.writeAll(" temple");
    if (index % 5 != 4) try writer.writeAll(" buddhism");
    if (index % 14 == 1) try writer.writeAll(" monastery");
    if (index == 2) try writer.writeAll(" zen");
    if (index == 8) try writer.writeAll(" zen");
    return writer.buffered();
}

/// The fixture's links in `category_id` on a .jp host whose titles hold the words, ascending:
/// what reading every stored link says, the oracle the word check must agree with.
fn word_fixture_scan(
    db: *Directory,
    fixture: *const WordFixture,
    category_id: u64,
    words: *const Words,
    out: *[word_fixture_links]u64,
) ![]const u64 {
    var len: usize = 0;
    for (fixture.ids) |id| {
        const link = (try link_operations.get_link(db, id)).?;
        if (link.category_id != category_id) continue;
        if (std.mem.indexOf(u8, link.url.slice(), ".jp/") == null) continue;
        if (!title_holds_words(link.title.slice(), words)) continue;
        out[len] = id;
        len += 1;
    }
    assert(std.sort.isSorted(u64, out[0..len], {}, std.sort.asc(u64)));
    return out[0..len];
}

fn title_holds_words(title: []const u8, words: *const Words) bool {
    assert(title.len > 0);
    assert(words.tokens.len > 0);
    const every = words.match != .any;
    for (words.tokens) |word| {
        const held = std.mem.indexOf(u8, title, word) != null;
        if (every) {
            if (!held) return false;
        } else {
            if (held) return true;
        }
    }
    return every;
}

fn answer_within(
    db: *Directory,
    arena: std.mem.Allocator,
    request: LinkQuery,
    budget: WordsBudget,
) !facts_index.Answer {
    const result = try query_links_within(db, &request, arena, budget);
    try testing.expect(result.ready);
    assert(result.answer.page.len <= request.facts.page_limit);
    assert(result.links.len <= result.answer.page.len);
    return result.answer;
}

/// The rows, the count alone, the groups and every page of `request` all agree with
/// `expected`.
fn expect_word_answers(
    db: *Directory,
    arena: std.mem.Allocator,
    request: LinkQuery,
    expected: []const u64,
) !void {
    assert(expected.len <= word_fixture_links);
    const budget = word_fixture_budget;
    const expected_total: u64 = expected.len;
    const rows = try answer_within(db, arena, request, budget);
    try testing.expectEqual(expected_total, rows.total);
    try testing.expectEqual(expected.len, rows.page.len);
    for (expected, rows.page) |id, row| try testing.expectEqual(id, row.link_id);

    var count_only = request;
    count_only.facts.page_limit = 0;
    const counted = try answer_within(db, arena, count_only, budget);
    try testing.expectEqual(expected_total, counted.total);

    var grouped = request;
    grouped.facts.group_by = .host;
    grouped.facts.group_limit = word_fixture_links;
    const by_host = try answer_within(db, arena, grouped, budget);
    var grouped_links: u64 = 0;
    for (by_host.groups) |group| grouped_links += group.links;
    try testing.expectEqual(expected_total, by_host.total);
    try testing.expectEqual(expected_total, grouped_links);
    try testing.expectEqual(expected.len, by_host.groups.len);

    var paged = request;
    paged.facts.page_limit = 3;
    var seen: usize = 0;
    for (0..expected.len + 1) |_| {
        const page = try answer_within(db, arena, paged, budget);
        try testing.expectEqual(expected_total, page.total);
        for (page.page) |row| {
            try testing.expectEqual(expected[seen], row.link_id);
            seen += 1;
        }
        if (page.next_after_id == 0) break;
        paged.facts.after_id = page.next_after_id;
    }
    try testing.expectEqual(expected.len, seen);
}

// Goal: a question whose words are all too common to read, but whose category and country
// bound the links to check, is answered exactly, and its rows, its count alone, its groups
// and its pages agree. Method: with a cap of two, "temple" and "buddhism" are both over it;
// compare every form of the answer for Arts on .jp hosts with a scan of the stored links, for
// `all` and for `any`.
test "words all too common to read are checked on the links a category and country bound" {
    var temporary_directory = testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    const db = try Directory.open_test_instance(testing.allocator, &temporary_directory);
    defer db.deinit_test_instance();
    try load_facts_index(db);
    const fixture = try build_word_fixture(db);

    var arena_state = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    const tokens = [_][]const u8{ "temple", "buddhism" };
    for ([_]WordsMatch{ .all, .any }, [_]usize{ 10, 13 }) |match, expected_len| {
        const words: Words = .{ .tokens = &tokens, .postings = &.{ null, null }, .match = match };
        var expected_buffer: [word_fixture_links]u64 = undefined;
        const arts = fixture.arts;
        const expected = try word_fixture_scan(db, &fixture, arts, &words, &expected_buffer);
        try testing.expectEqual(expected_len, expected.len);

        const request: LinkQuery = .{
            .facts = .{ .category_id = fixture.arts, .country = "JP".*, .page_limit = 50 },
            .words = "temple buddhism",
            .words_match = match,
        };
        try expect_word_answers(db, arena, request, expected);
    }
}

// Goal: the same words with nothing else to bound them are still refused as too broad, never
// answered in part, and the budgeted mode answers them empty. Method: forty links against a
// bound of sixteen, with the default status filter and with none.
test "words all too common to read are refused when nothing else bounds the links" {
    var temporary_directory = testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    const db = try Directory.open_test_instance(testing.allocator, &temporary_directory);
    defer db.deinit_test_instance();
    try load_facts_index(db);
    _ = try build_word_fixture(db);

    var arena_state = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    const approved: ?u8 = @intFromEnum(schema.LinkStatus.approved);
    for ([_]?u8{ approved, null }) |status| {
        for ([_]WordsMatch{ .all, .any }) |match| {
            const request: LinkQuery = .{
                .facts = .{ .status = status },
                .words = "temple buddhism",
                .words_match = match,
            };
            try testing.expectError(
                error.TooBroad,
                query_links_within(db, &request, arena, word_fixture_budget),
            );
        }
        const budgeted = try answer_within(db, arena, .{
            .facts = .{ .status = status },
            .words = "temple buddhism",
            .words_match = .all_within_budget,
        }, word_fixture_budget);
        try testing.expectEqual(@as(u64, 0), budgeted.total);
    }
}

// Goal: the candidate bound is exact: as many links to check as the bound are answered, one
// more is refused. Method: count Arts on .jp hosts without words, then ask with the bound at
// that count and one below it.
test "words are checked on as many links as the bound and refused past it" {
    var temporary_directory = testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    const db = try Directory.open_test_instance(testing.allocator, &temporary_directory);
    defer db.deinit_test_instance();
    try load_facts_index(db);
    const fixture = try build_word_fixture(db);

    var arena_state = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    const facts: facts_index.Query = .{ .category_id = fixture.arts, .country = "JP".* };
    const candidates = (try answer_for(db, arena, .{ .facts = facts })).total;
    try testing.expectEqual(@as(u64, 13), candidates);

    const request: LinkQuery = .{
        .facts = facts,
        .words = "temple buddhism",
        .words_match = .all,
    };
    const at_bound = try answer_within(db, arena, request, .{
        .postings_cap = word_fixture_cap,
        .candidates_max = @intCast(candidates),
    });
    try testing.expectEqual(@as(u64, 10), at_bound.total);
    try testing.expectError(error.TooBroad, query_links_within(db, &request, arena, .{
        .postings_cap = word_fixture_cap,
        .candidates_max = @intCast(candidates - 1),
    }));
}

// Goal: a question with one word rare enough to read and one too common is driven by the rare
// word's postings as before, so the candidate bound never applies to it. Method: "zen" is on
// two links and "temple" on thirty; with a cap of two and a bound of one link to check, the
// question is answered exactly with a category and country and with nothing else.
test "one readable word still drives a question whose other word is too common" {
    var temporary_directory = testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    const db = try Directory.open_test_instance(testing.allocator, &temporary_directory);
    defer db.deinit_test_instance();
    try load_facts_index(db);
    const fixture = try build_word_fixture(db);

    var arena_state = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    const one_link: WordsBudget = .{ .postings_cap = word_fixture_cap, .candidates_max = 1 };
    const bounded: facts_index.Query = .{ .category_id = fixture.arts, .country = "JP".* };
    for ([_]facts_index.Query{ bounded, .{} }) |facts| {
        const answer = try answer_within(db, arena, .{
            .facts = facts,
            .words = "zen temple",
            .words_match = .all,
        }, one_link);
        try testing.expectEqual(@as(u64, 2), answer.total);
        try testing.expectEqual(fixture.ids[2], answer.page[0].link_id);
        try testing.expectEqual(fixture.ids[8], answer.page[1].link_id);
    }
}

// Goal: words that are on no link the other filters match give an empty, successful answer.
// Method: "monastery" is on three Society links only, over the cap of two; ask for it, alone
// and with "temple", in Arts on .jp hosts, as rows and as a count.
test "words on none of the bounded links answer empty, not an error" {
    var temporary_directory = testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    const db = try Directory.open_test_instance(testing.allocator, &temporary_directory);
    defer db.deinit_test_instance();
    try load_facts_index(db);
    const fixture = try build_word_fixture(db);

    var arena_state = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    for ([_][]const u8{ "monastery", "monastery temple" }) |words| {
        const request: LinkQuery = .{
            .facts = .{ .category_id = fixture.arts, .country = "JP".* },
            .words = words,
            .words_match = .all,
        };
        try expect_word_answers(db, arena, request, &.{});
    }
}

// Goal: the live facts index follows creates, moves, edits, deletes and status changes, and a
// reload from the trees produces the same answer. Method: apply each write, query, rebuild
// the index from scratch, then compare the grouped answers.
test "facts follow every write through the apply path and a reload from the trees agrees" {
    var temporary_directory = testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    const db = try Directory.open_test_instance(testing.allocator, &temporary_directory);
    defer db.deinit_test_instance();
    try load_facts_index(db);

    const top = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const society = try category.create_category(
        db,
        top,
        .{ .name = "Society", .slug = "society", .description = "" },
    );
    const pakistan = try category.create_category(
        db,
        society,
        .{ .name = "Pakistan", .slug = "pakistan", .description = "" },
    );
    const arts = try category.create_category(
        db,
        top,
        .{ .name = "Arts", .slug = "arts", .description = "" },
    );

    const moved = try link_operations.create_link(
        db,
        arts,
        .{ .url = "http://samvak.tripod.com/", .title = "Samvak", .description = "" },
    );
    const edited = try link_operations.create_link(
        db,
        society,
        .{ .url = "http://example.com/", .title = "Example", .description = "" },
    );
    const deleted = try link_operations.create_link(
        db,
        society,
        .{ .url = "http://gone.example.org/", .title = "Gone", .description = "" },
    );
    const pending = try link_operations.create_link(
        db,
        society,
        .{ .url = "http://www.uet.edu.pk/", .title = "UET", .description = "" },
    );
    try link_operations.move_link(db, .{ .id = moved, .new_parent_id = pakistan });
    try link_operations.update_link(db, edited, "http://www.storyofpakistan.com/", null, null);
    try link_operations.delete_link(db, deleted);
    try link_operations.update_link_status(db, pending, @intFromEnum(schema.LinkStatus.pending));

    var arena_state = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    const live = try answer_for(
        db,
        arena,
        .{ .facts = .{ .country = "PK".*, .group_by = .domain } },
    );
    try testing.expectEqual(@as(u64, 1), live.total);
    try testing.expectEqual(moved, live.page[0].link_id);
    const live_society = try answer_for(
        db,
        arena,
        .{ .facts = .{ .category_id = society, .status = null, .group_by = .domain } },
    );
    try testing.expectEqual(@as(u64, 3), live_society.total);
    try testing.expectEqualStrings("storyofpakistan.com", live_society.groups[0].label);

    db.facts.deinit(db.allocator);
    db.facts = .{};
    try load_facts_index(db);

    const reloaded = try answer_for(
        db,
        arena,
        .{ .facts = .{ .category_id = society, .status = null, .group_by = .domain } },
    );
    try testing.expectEqual(live_society.total, reloaded.total);
    try testing.expectEqual(live_society.sites, reloaded.sites);
    for (live_society.groups, reloaded.groups) |live_group, reloaded_group| {
        try testing.expectEqualStrings(live_group.label, reloaded_group.label);
        try testing.expectEqual(live_group.links, reloaded_group.links);
    }
}

// Goal: facts rebuilt after a crash replay match the acknowledged writes, including a delete.
// Method: write three links and delete one, crash, recover, then query hosted sites.
test "a crash after acked writes replays the WAL into the same facts" {
    var temporary_directory = testing.tmpDir(.{});
    defer temporary_directory.cleanup();

    const kept = blk: {
        const crashed = try Directory.open_test_instance(testing.allocator, &temporary_directory);
        const top = try category.create_category(
            crashed,
            0,
            .{ .name = "Top", .slug = "top", .description = "" },
        );
        const arts = try category.create_category(
            crashed,
            top,
            .{ .name = "Arts", .slug = "arts", .description = "" },
        );
        _ = try link_operations.create_link(
            crashed,
            arts,
            .{ .url = "http://members.tripod.com/~one/", .title = "One", .description = "" },
        );
        const two = try link_operations.create_link(
            crashed,
            arts,
            .{ .url = "http://members.tripod.com/~two/", .title = "Two", .description = "" },
        );
        const three = try link_operations.create_link(
            crashed,
            arts,
            .{ .url = "http://three.blogspot.com/", .title = "Three", .description = "" },
        );
        try link_operations.delete_link(crashed, two);
        crashed.deinit_crash_test_instance();
        break :blk three;
    };

    const recovered = try Directory.open_test_instance(testing.allocator, &temporary_directory);
    defer recovered.deinit_test_instance();
    try recovered.recover();
    try load_facts_index(recovered);

    var arena_state = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena_state.deinit();
    const answer = try answer_for(
        recovered,
        arena_state.allocator(),
        .{ .facts = .{ .hosted_only = true, .group_by = .domain } },
    );
    try testing.expectEqual(@as(u64, 2), answer.total);
    try testing.expectEqual(@as(u64, 2), answer.sites);
    try testing.expectEqual(kept, answer.page[1].link_id);
}

// Goal: the words filter is an OR by default and an AND on request, and a query with no
// searchable word is refused. Method: three links, two words, both match modes.
test "a words filter keeps links matching any word, or only those matching all" {
    var temporary_directory = testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    const db = try Directory.open_test_instance(testing.allocator, &temporary_directory);
    defer db.deinit_test_instance();
    try load_facts_index(db);

    const top = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    _ = try link_operations.create_link(
        db,
        top,
        .{ .url = "http://a.example/", .title = "Islamic art", .description = "" },
    );
    _ = try link_operations.create_link(
        db,
        top,
        .{ .url = "http://b.example/", .title = "Muslim and Islamic history", .description = "" },
    );
    _ = try link_operations.create_link(
        db,
        top,
        .{ .url = "http://c.example/", .title = "Garden roses", .description = "" },
    );

    var arena_state = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    try testing.expectEqual(
        @as(u64, 2),
        (try answer_for(db, arena, .{ .words = "islamic muslim", .words_match = .any })).total,
    );
    try testing.expectEqual(
        @as(u64, 1),
        (try answer_for(db, arena, .{ .words = "islamic muslim", .words_match = .all })).total,
    );
    try testing.expectError(error.NoSearchableWords, query_links(db, &.{ .words = "a" }, arena));
}

fn islam_in_pakistan(buffer: []u8, person: []const u8) ![]const u8 {
    assert(person.len > 0);
    assert(person.len <= entities.name_len_max);
    var writer: std.Io.Writer = .fixed(buffer);
    try writer.writeByte(1);
    try writer.writeInt(u16, @as(u16, 1) << @intFromEnum(entities.Religion.islam), .little);
    try writer.writeByte(1);
    try writer.writeAll("PK");
    try writer.writeByte(1);
    try writer.writeByte(@intCast(person.len));
    try writer.writeAll(person);
    try writer.writeByte(0);
    return buffer[0..writer.end];
}

fn entity_write(db: *Directory, link_id: u64, facts: []const u8) !EntityWrite {
    assert(facts.len <= entities.encoded_len_max);
    const link = (try link_operations.get_link(db, link_id)).?;
    assert(link.id == link_id);
    return .{
        .link_id = link_id,
        .text_fingerprint = schema.link_text_fingerprint(&link),
        .facts = facts,
    };
}

// Goal: valid facts are stored and found by entity name, while an unknown link, a stale
// fingerprint and malformed facts are each refused with their own result, and more writes
// than the maximum are rejected whole. Method: four writes in one call, then the overflow.
test "put_link_entities accepts valid facts and refuses the rest" {
    var temporary_directory = testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    const db = try Directory.open_test_instance(testing.allocator, &temporary_directory);
    defer db.deinit_test_instance();
    try load_facts_index(db);

    const top = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const id = try link_operations.create_link(
        db,
        top,
        .{
            .url = "http://www.storyofpakistan.com/",
            .title = "Story of Pakistan: Deoband Movement",
            .description = "",
        },
    );
    var buffer: [128]u8 = undefined;
    const facts = try islam_in_pakistan(&buffer, "Muhammad Qasim Nanautavi");

    var stale = try entity_write(db, id, facts);
    stale.text_fingerprint +%= 1;
    const writes = [_]EntityWrite{
        try entity_write(db, id, facts),
        .{ .link_id = 999_999, .text_fingerprint = 0, .facts = facts },
        stale,
        try entity_write(db, id, "\x01\xff\xff"),
    };
    var results: [writes.len]EntityWriteResult = undefined;
    try put_link_entities(db, &writes, &results);

    try testing.expectEqualSlices(
        EntityWriteResult,
        &.{ .ok, .not_found, .stale_text, .invalid_facts },
        &results,
    );
    var value_buffer: [entities.encoded_len_max]u8 = undefined;
    const key = codec.encodeU64(id);
    try testing.expectEqualSlices(
        u8,
        facts,
        (try db.link_entities().search(&key, &value_buffer)).?,
    );

    var arena_state = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena_state.deinit();
    const answer = try answer_for(
        db,
        arena_state.allocator(),
        .{ .facts = .{ .entity_name = "muhammad qasim nanautavi" } },
    );
    try testing.expectEqual(@as(u64, 1), answer.total);
    const too_many = [_]EntityWrite{writes[0]} ** (entity_writes_max + 1);
    var too_many_results: [too_many.len]EntityWriteResult = undefined;
    try testing.expectError(
        error.TooManyEntityWrites,
        put_link_entities(db, &too_many, &too_many_results),
    );
}

// Goal: entity facts come back after a crash replay and reload, except for a link whose text
// changed after it was described. Method: two described links, one retitled, crash, recover.
test "entity facts survive a crash replay, a reload, and are dropped with the text they describe" {
    var temporary_directory = testing.tmpDir(.{});
    defer temporary_directory.cleanup();

    const ids = blk: {
        const crashed = try Directory.open_test_instance(testing.allocator, &temporary_directory);
        const top = try category.create_category(
            crashed,
            0,
            .{ .name = "Top", .slug = "top", .description = "" },
        );
        const kept = try link_operations.create_link(
            crashed,
            top,
            .{ .url = "http://www.farooqia.com/", .title = "Jamia Farooqia", .description = "" },
        );
        const retitled = try link_operations.create_link(
            crashed,
            top,
            .{
                .url = "http://www.storyofpakistan.com/",
                .title = "Story of Pakistan",
                .description = "",
            },
        );
        var buffer: [2][128]u8 = undefined;
        var results: [2]EntityWriteResult = undefined;
        try put_link_entities(crashed, &.{
            try entity_write(crashed, kept, try islam_in_pakistan(
                &buffer[0],
                "Mufti Muhammad Shafi",
            )),
            try entity_write(crashed, retitled, try islam_in_pakistan(
                &buffer[1],
                "Muhammad Ali Jinnah",
            )),
        }, &results);
        try link_operations.update_link(
            crashed,
            retitled,
            null,
            "Story of Pakistan, renamed",
            null,
        );
        crashed.deinit_crash_test_instance();
        break :blk .{ kept, retitled };
    };

    const recovered = try Directory.open_test_instance(testing.allocator, &temporary_directory);
    defer recovered.deinit_test_instance();
    try recovered.recover();
    try load_facts_index(recovered);

    try testing.expectEqual(@as(usize, 1), recovered.facts.entity_count(recovered.io));
    try testing.expect(recovered.facts.entities.get(ids[0]) != null);
    try testing.expect(recovered.facts.entities.get(ids[1]) == null);
    try testing.expectEqual(@as(u64, 1), recovered.link_entities().entryCount());
}

// Goal: a phrase resolves to the largest category carrying that name in any case or number,
// and a person named in entity facts is reported as naming someone. Method: `art`, `SOCIETY`,
// a person and an unknown word in one call.
test "match_names resolves category names and person names" {
    var temporary_directory = testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    const db = try Directory.open_test_instance(testing.allocator, &temporary_directory);
    defer db.deinit_test_instance();
    try load_facts_index(db);

    const top = try category.create_category(
        db,
        0,
        .{ .name = "Top", .slug = "top", .description = "" },
    );
    const arts = try category.create_category(
        db,
        top,
        .{ .name = "Arts", .slug = "arts", .description = "" },
    );
    const society = try category.create_category(
        db,
        top,
        .{ .name = "Society", .slug = "society", .description = "" },
    );
    const art = try category.create_category(
        db,
        society,
        .{ .name = "Art", .slug = "art", .description = "" },
    );
    _ = try link_operations.create_link(
        db,
        arts,
        .{ .url = "http://one.example.com/", .title = "One", .description = "" },
    );
    _ = try link_operations.create_link(
        db,
        arts,
        .{ .url = "http://two.example.com/", .title = "Two", .description = "" },
    );
    const poem = try link_operations.create_link(
        db,
        art,
        .{
            .url = "http://www.versedaily.org/mermaid.shtml",
            .title = "Mermaid by Moniza Alvi",
            .description = "",
        },
    );

    var buffer: [128]u8 = undefined;
    var results: [1]EntityWriteResult = undefined;
    try put_link_entities(
        db,
        &.{try entity_write(db, poem, try islam_in_pakistan(&buffer, "Moniza Alvi"))},
        &results,
    );

    var arena_state = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena_state.deinit();
    var matches: [4]NameMatch = undefined;
    try testing.expect(try match_names(
        db,
        arena_state.allocator(),
        &.{ "art", "SOCIETY", "moniza alvi", "jazz" },
        &matches,
    ));

    try testing.expectEqual(arts, matches[0].category_id);
    try testing.expectEqual(society, matches[1].category_id);
    try testing.expect(matches[2].names_someone);
    try testing.expectEqual(@as(u64, 0), matches[2].category_id);
    try testing.expectEqual(NameMatch{}, matches[3]);
}
