//! Scratch memory for the request path. A pool of fixed-size slabs is reserved once at startup,
//! one per thread that serves requests or runs a background tick; a thread claims its slab on
//! first use and resets it at the start of every request. Inside a request `allocator` hands out
//! the slab, outside one (tests, the importer, startup) it hands out the general-purpose
//! allocator, so the server never allocates on the request path after initialization while the
//! same operations stay usable from a plain thread. A request that outgrows its slab gets
//! `error.OutOfMemory`, which handlers answer as a protocol error: the slab is the limit.
//! A request that reached past `slab_resident_bytes_max` hands the pages beyond it back to the
//! kernel when it ends, so one large request does not keep its slab resident for good.

const std = @import("std");
const assert = std.debug.assert;

pub const slabs_max: u32 = 64;
pub const slab_bytes_min: u32 = 64 * 1024;
pub const slab_bytes_max: u32 = 1024 * 1024 * 1024;

// What a slab may keep resident between requests. The kernel commits a slab's pages as they are
// first written and never takes them back by itself, so before this limit every slab stayed as
// large as the largest request it had ever served: up to 128 MiB each on production, anonymous
// memory in a 5 GiB cgroup that had 520 MiB left for the page cache (2026-11-29). Ordinary
// requests stay far below 16 MiB and so never pay the system call or the page faults after it.
pub const slab_resident_bytes_max: u32 = 16 * 1024 * 1024;

comptime {
    assert(slab_resident_bytes_max % std.heap.page_size_max == 0);
    assert(slab_resident_bytes_max < slab_bytes_max);
}

const log = std.log.scoped(.scratch);

/// One thread's slab: a bump allocator over page-aligned anonymous memory that also records
/// how far the current request has reached into it. A request frees most of what it allocates
/// before it ends, so the bump index at the end says nothing about the pages it touched.
const Slab = struct {
    fixed: std.heap.FixedBufferAllocator,
    peak_bytes: u32,
    releases: u32,
    release_refused: bool,

    const vtable: std.mem.Allocator.VTable = .{
        .alloc = alloc,
        .resize = resize,
        .remap = remap,
        .free = std.heap.FixedBufferAllocator.free,
    };

    fn init(buffer: []u8) Slab {
        assert(buffer.len >= slab_bytes_min);
        assert(buffer.len <= slab_bytes_max);
        assert(std.mem.isAligned(@intFromPtr(buffer.ptr), std.heap.pageSize()));
        return .{
            .fixed = std.heap.FixedBufferAllocator.init(buffer),
            .peak_bytes = 0,
            .releases = 0,
            .release_refused = false,
        };
    }

    // The context is the bump allocator, so its own hooks can be called with it unchanged; the
    // slab is found from the field's address.
    fn allocator(slab: *Slab) std.mem.Allocator {
        assert(slab.fixed.end_index <= slab.fixed.buffer.len);
        return .{ .ptr = &slab.fixed, .vtable = &vtable };
    }

    fn from_context(context: *anyopaque) *Slab {
        const fixed: *std.heap.FixedBufferAllocator = @ptrCast(@alignCast(context));
        const slab: *Slab = @fieldParentPtr("fixed", fixed);
        assert(slab.peak_bytes <= slab.fixed.buffer.len);
        return slab;
    }

    fn note_peak(slab: *Slab) void {
        assert(slab.fixed.end_index <= slab.fixed.buffer.len);
        slab.peak_bytes = @max(slab.peak_bytes, @as(u32, @intCast(slab.fixed.end_index)));
        assert(slab.peak_bytes <= slab.fixed.buffer.len);
    }

    fn alloc(
        context: *anyopaque,
        len: usize,
        alignment: std.mem.Alignment,
        return_address: usize,
    ) ?[*]u8 {
        const slab = from_context(context);
        assert(slab.fixed.end_index <= slab.peak_bytes);
        const memory = std.heap.FixedBufferAllocator.alloc(context, len, alignment, return_address);
        slab.note_peak();
        return memory;
    }

    fn resize(
        context: *anyopaque,
        memory: []u8,
        alignment: std.mem.Alignment,
        new_len: usize,
        return_address: usize,
    ) bool {
        const slab = from_context(context);
        const resized = std.heap.FixedBufferAllocator.resize(
            context,
            memory,
            alignment,
            new_len,
            return_address,
        );
        slab.note_peak();
        return resized;
    }

    fn remap(
        context: *anyopaque,
        memory: []u8,
        alignment: std.mem.Alignment,
        new_len: usize,
        return_address: usize,
    ) ?[*]u8 {
        // The new length is the caller's request, not a value computed here: one the slab
        // cannot hold answers null, which the caller reports as OutOfMemory.
        const slab = from_context(context);
        assert(slab.fixed.end_index <= slab.peak_bytes);
        if (!resize(context, memory, alignment, new_len, return_address)) return null;
        assert(slab.fixed.end_index <= slab.peak_bytes);
        return memory.ptr;
    }

    /// Hands the pages between `slab_resident_bytes_max` and the request's peak back to the
    /// kernel. The slab is private anonymous memory, so the range reads as zeroes afterwards;
    /// nothing may read it before writing, as with any memory an allocator hands out. A kernel
    /// that refuses is asked once: the slab then stays resident, as it always did before.
    fn release_beyond_resident_max(slab: *Slab) void {
        assert(slab.peak_bytes > slab_resident_bytes_max);
        assert(slab.peak_bytes <= slab.fixed.buffer.len);
        if (slab.release_refused) return;

        const page_bytes = std.heap.pageSize();
        const start: usize = slab_resident_bytes_max;
        const limit = @min(
            std.mem.alignForward(usize, slab.peak_bytes, page_bytes),
            slab.fixed.buffer.len,
        );
        assert(std.mem.isAligned(start, page_bytes));
        assert(limit > start);
        const range: [*]align(std.heap.page_size_min) u8 =
            @alignCast(slab.fixed.buffer.ptr + start);
        std.posix.madvise(range, limit - start, std.posix.MADV.DONTNEED) catch |err| {
            slab.release_refused = true;
            log.warn("scratch slab stays resident: madvise answered {}", .{err});
            return;
        };
        slab.releases += 1;
    }
};

var pool_generations = std.atomic.Value(u32).init(0);

pub const Pool = struct {
    slabs: [slabs_max]Slab,
    count: u32,
    slab_bytes: u32,
    claimed: std.atomic.Value(u32),
    generation: u32,

    /// Reserves `options.count` slabs of `options.slab_bytes` each as private anonymous
    /// mappings. The kernel commits a page when it is first written, so an untouched slab costs
    /// address space only, and the mapping starts on a page boundary, which is what lets `end`
    /// return a range of it with madvise. The mapping is made here and not through
    /// `Allocator.alloc`, which fills what it hands out with the undefined pattern in every
    /// build with runtime safety: measured in ReleaseSafe on 2026-11-29, that fill committed
    /// all 11 slabs of 128 MiB at startup, 1,443 MiB resident before the first request.
    pub fn init(options: struct { count: u32, slab_bytes: u32 }) !Pool {
        const count = options.count;
        const slab_bytes = options.slab_bytes;
        assert(count >= 1);
        assert(count <= slabs_max);
        assert(slab_bytes >= slab_bytes_min);
        assert(slab_bytes <= slab_bytes_max);

        var pool = Pool{
            .slabs = undefined,
            .count = 0,
            .slab_bytes = slab_bytes,
            .claimed = std.atomic.Value(u32).init(0),
            .generation = pool_generations.fetchAdd(1, .monotonic) + 1,
        };
        assert(pool.generation >= 1);
        errdefer pool.deinit();

        for (0..count) |index| {
            const buffer = try std.posix.mmap(
                null,
                slab_bytes,
                .{ .READ = true, .WRITE = true },
                .{ .TYPE = .PRIVATE, .ANONYMOUS = true },
                -1,
                0,
            );
            pool.slabs[index] = Slab.init(buffer);
            pool.count += 1;
        }

        assert(pool.count == count);
        return pool;
    }

    pub fn deinit(pool: *Pool) void {
        assert(pool.count <= slabs_max);
        for (pool.slabs[0..pool.count]) |*slab| {
            assert(slab.fixed.buffer.len == pool.slab_bytes);
            assert(std.mem.isAligned(@intFromPtr(slab.fixed.buffer.ptr), std.heap.pageSize()));
            const mapping: []align(std.heap.page_size_min) u8 = @alignCast(slab.fixed.buffer);
            std.posix.munmap(mapping);
        }
        pool.count = 0;
    }

    /// Hands out the next unclaimed slab. Running out is a programmer error: the count passed
    /// to `init` must cover every reactor and background thread, which are all known at startup.
    fn claim(pool: *Pool) *Slab {
        assert(pool.count >= 1);
        const index = pool.claimed.fetchAdd(1, .monotonic);
        if (index >= pool.count) {
            @panic("scratch pool exhausted: more threads than reserved at init");
        }
        assert(index < pool.count);
        return &pool.slabs[index];
    }
};

threadlocal var current: ?*Slab = null;
threadlocal var current_generation: u32 = 0;
threadlocal var active: bool = false;

/// Opens a request or a background tick on the calling thread: claims the thread's slab from
/// this pool on first use (a slab claimed from an earlier pool, as a previous test's Directory
/// left behind, is forgotten) and resets it. Requests do not nest.
pub fn begin(pool: *Pool) void {
    assert(!active);
    assert(pool.generation >= 1);
    if (current == null or current_generation != pool.generation) {
        current = pool.claim();
        current_generation = pool.generation;
    }
    const slab = current.?;
    assert(slab.fixed.buffer.len == pool.slab_bytes);
    slab.fixed.reset();
    slab.peak_bytes = 0;
    active = true;
    assert(slab.fixed.end_index == 0);
}

/// Closes the request opened by `begin`; the slab's contents are dead from here on, and a
/// request that reached past `slab_resident_bytes_max` returns the pages beyond it.
pub fn end() void {
    assert(active);
    const slab = current.?;
    assert(slab.fixed.end_index <= slab.peak_bytes);
    active = false;
    if (slab.peak_bytes > slab_resident_bytes_max) slab.release_beyond_resident_max();
}

/// The allocator for memory that lives no longer than the current request: the thread's slab
/// inside a request, `gpa` outside one.
pub fn allocator(gpa: std.mem.Allocator) std.mem.Allocator {
    if (!active) return gpa;
    const slab = current.?;
    assert(slab.fixed.end_index <= slab.fixed.buffer.len);
    return slab.allocator();
}

/// Whether the calling thread is inside a request or tick opened by `begin`.
pub fn is_active() bool {
    if (active) assert(current != null);
    return active;
}

fn slab_owns(slab: *const Slab, bytes: []const u8) bool {
    assert(slab.fixed.buffer.len > 0);
    assert(bytes.len <= slab.fixed.buffer.len);
    const start = @intFromPtr(slab.fixed.buffer.ptr);
    const address = @intFromPtr(bytes.ptr);
    return address >= start and address + bytes.len <= start + slab.fixed.buffer.len;
}

// Outside a request the scratch allocator is the general-purpose allocator, so code that runs
// from tests or the importer keeps its ordinary allocation behaviour.
test "scratch: outside a request the allocator is the gpa" {
    var pool = try Pool.init(.{ .count = 1, .slab_bytes = slab_bytes_min });
    defer pool.deinit();

    try std.testing.expect(!is_active());
    const bytes = try allocator(std.testing.allocator).alloc(u8, 16);
    defer std.testing.allocator.free(bytes);
    try std.testing.expect(!slab_owns(&pool.slabs[0], bytes));
}

// Inside a request every allocation lands in the thread's slab, the slab is reset by the next
// request, and a request larger than the slab is refused with OutOfMemory rather than growing.
test "scratch: a request allocates from its slab, resets, and is bounded by the slab" {
    var pool = try Pool.init(.{ .count = 2, .slab_bytes = slab_bytes_min });
    defer pool.deinit();

    begin(&pool);
    try std.testing.expect(is_active());
    const first = try allocator(std.testing.allocator).alloc(u8, 1024);
    try std.testing.expect(slab_owns(current.?, first));
    try std.testing.expectError(
        error.OutOfMemory,
        allocator(std.testing.allocator).alloc(u8, slab_bytes_min),
    );
    end();

    begin(&pool);
    const second = try allocator(std.testing.allocator).alloc(u8, 1024);
    try std.testing.expectEqual(first.ptr, second.ptr);
    end();
    try std.testing.expect(!is_active());
    try std.testing.expectEqual(@as(u32, 1), pool.claimed.load(.monotonic));

    var later = try Pool.init(.{ .count = 1, .slab_bytes = slab_bytes_min });
    defer later.deinit();
    begin(&later);
    const third = try allocator(std.testing.allocator).alloc(u8, 1024);
    try std.testing.expect(slab_owns(&later.slabs[0], third));
    end();
    try std.testing.expectEqual(@as(u32, 1), later.claimed.load(.monotonic));
}

// Each thread claims its own slab exactly once, so two threads never share scratch memory.
test "scratch: threads claim distinct slabs" {
    var pool = try Pool.init(.{ .count = 3, .slab_bytes = slab_bytes_min });
    defer pool.deinit();

    const Worker = struct {
        fn run(shared: *Pool, seen: *?[*]u8) void {
            begin(shared);
            const bytes = allocator(std.testing.allocator).alloc(u8, 8) catch unreachable;
            seen.* = bytes.ptr;
            end();
        }
    };
    var first_pointer: ?[*]u8 = null;
    var second_pointer: ?[*]u8 = null;
    const first = try std.Thread.spawn(.{}, Worker.run, .{ &pool, &first_pointer });
    first.join();
    const second = try std.Thread.spawn(.{}, Worker.run, .{ &pool, &second_pointer });
    second.join();

    try std.testing.expect(first_pointer != null);
    try std.testing.expect(second_pointer != null);
    try std.testing.expect(first_pointer.? != second_pointer.?);
    try std.testing.expectEqual(@as(u32, 2), pool.claimed.load(.monotonic));
}

// Goal: a request that reached past the resident limit returns the pages beyond it even though
// it freed its memory before ending, the pages below the limit and a small request's pages are
// left alone, and the slab serves the next request as before. Method: a 32 MiB slab; a small
// request, then one that fills and frees 24 MiB, then the small one again. On Linux the
// returned range reads as zeroes; the byte below the limit still holds what was written.
test "scratch: a large request returns the pages beyond the resident limit" {
    const resident: usize = slab_resident_bytes_max;
    var pool = try Pool.init(.{ .count = 1, .slab_bytes = 2 * slab_resident_bytes_max });
    defer pool.deinit();

    begin(&pool);
    const small = try allocator(std.testing.allocator).alloc(u8, 4096);
    @memset(small, 0x11);
    end();
    const slab = current.?;
    try std.testing.expectEqual(@as(u32, 0), slab.releases);

    begin(&pool);
    const large = try allocator(std.testing.allocator).alloc(u8, resident + resident / 2);
    @memset(large, 0x22);
    allocator(std.testing.allocator).free(large);
    try std.testing.expectEqual(@as(usize, 0), slab.fixed.end_index);
    // A safe build poisons freed memory, so the bytes either side of the limit are planted
    // after the free.
    slab.fixed.buffer[resident - 1] = 0x44;
    slab.fixed.buffer[resident] = 0x44;
    end();
    try std.testing.expectEqual(@as(u32, 1), slab.releases);
    try std.testing.expect(!slab.release_refused);
    try std.testing.expectEqual(@as(u8, 0x44), slab.fixed.buffer[resident - 1]);
    if (@import("builtin").os.tag == .linux) {
        try std.testing.expect(std.mem.allEqual(u8, slab.fixed.buffer[resident..large.len], 0));
    }

    begin(&pool);
    const again = try allocator(std.testing.allocator).alloc(u8, 4096);
    try std.testing.expectEqual(small.ptr, again.ptr);
    @memset(again, 0x33);
    end();
    try std.testing.expectEqual(@as(u32, 1), slab.releases);
}

fn resident_bytes(memory: []u8) !usize {
    const page_bytes = std.heap.pageSize();
    assert(memory.len % page_bytes == 0);
    var residency: [8192]u8 = undefined;
    const pages = @divExact(memory.len, page_bytes);
    assert(pages <= residency.len);
    const start: [*]align(std.heap.page_size_min) u8 = @alignCast(memory.ptr);
    try std.posix.mincore(start, memory.len, &residency);
    var resident: usize = 0;
    for (residency[0..pages]) |page| resident += page & 1;
    return resident * page_bytes;
}

// Goal: reserving the pool commits no memory, and a request commits only what it writes, in a
// build with runtime safety, where an allocator fill would commit every page. Method: on
// Linux, count each slab's resident bytes through mincore straight after init; then write one
// byte inside a request and count the claimed slab again. With transparent huge pages a write
// next to a slab, or the one byte itself, commits 2 MiB at once, so each count is held under
// two huge pages of a 32 MiB slab rather than at zero and one page.
test "scratch: a reserved pool is not resident until a request writes to it" {
    if (@import("builtin").os.tag != .linux) return error.SkipZigTest;
    try std.testing.expect(std.debug.runtime_safety);
    const huge_page_bytes: usize = 2 * 1024 * 1024;
    var pool = try Pool.init(.{ .count = 4, .slab_bytes = 32 * 1024 * 1024 });
    defer pool.deinit();
    for (pool.slabs[0..pool.count]) |*slab| {
        try std.testing.expect((try resident_bytes(slab.fixed.buffer)) <= 2 * huge_page_bytes);
    }

    begin(&pool);
    const bytes = try allocator(std.testing.allocator).alloc(u8, 1);
    bytes[0] = 1;
    end();
    const claimed = try resident_bytes(current.?.fixed.buffer);
    try std.testing.expect(claimed >= std.heap.pageSize());
    try std.testing.expect(claimed <= 2 * huge_page_bytes);
}

// Goal: a growth request larger than any slab is refused, not asserted on, so a handler turns
// it into a protocol error. Method: inside a request, grow a one-byte list to twice
// slab_bytes_max and expect OutOfMemory with the list intact and the slab still usable.
test "scratch: growing a list past the slab answers OutOfMemory" {
    var pool = try Pool.init(.{ .count = 1, .slab_bytes = slab_bytes_min });
    defer pool.deinit();

    begin(&pool);
    defer end();
    const scratch = allocator(std.testing.allocator);
    var list: std.ArrayListUnmanaged(u8) = .empty;
    try list.append(scratch, 7);
    try std.testing.expectError(
        error.OutOfMemory,
        list.ensureTotalCapacityPrecise(scratch, 2 * @as(usize, slab_bytes_max)),
    );
    try std.testing.expectError(
        error.OutOfMemory,
        list.ensureTotalCapacityPrecise(scratch, slab_bytes_min + 1),
    );
    try std.testing.expectEqualSlices(u8, &.{7}, list.items);
    try list.append(scratch, 8);
}
