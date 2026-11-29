//! The derived-index snapshot `derived.snap`: the facts index, the URL bloom and both vector
//! indexes as they stood at one checkpoint, so a boot restores them in the time it takes to
//! read the file instead of rebuilding them from the store. Measured on the production pod on
//! 2026-10-28, those rebuilds read 21 GB from a block volume capped near 24 MB/s: fifteen
//! minutes with search hanging. The file carries the checkpoint's WAL sequence and is restored
//! only while the superblock still carries that sequence, so the WAL tail recovery replays
//! through `apply` is exactly what the restored indexes are missing. It also carries the
//! superblock's link and category counts, because two different stores can stand at the same
//! sequence (every bulk-loaded store boots at 0). Every section is a
//! consistent cut taken under its index's shared lock; a stale, torn or foreign file is logged
//! and the index in question loads by scanning, as it did before the snapshot existed.

const std = @import("std");
const builtin = @import("builtin");
const assert = std.debug.assert;
const zigstore = @import("zigstore");
const Directory = @import("directory.zig").Directory;
const Store = @import("directory.zig").Store;

const log = std.log.scoped(.derived_snapshot);

pub const file_name = "derived.snap";
const temporary_file_name = "derived.snap.tmp";
const magic: [8]u8 = "DMOZSNAP".*;
// Version 2 added the store's counts; a version 1 file carries zeros there, which an empty
// store would match, so it is refused rather than read.
pub const format_version: u32 = 2;

// The file streams through this buffer in both directions; every record is far smaller, so it
// bounds the syscall count without a large frame on the checkpoint worker's stack.
const stream_buffer_bytes: usize = 256 * 1024;

// A restored bloom filter keeps the ten bits per link the seeder sizes it with; below that it
// is rebuilt. The upper bound rejects a corrupt length before it reaches the allocator.
const url_bloom_bits_per_link: u64 = 10;
const url_bloom_bits_min: u64 = 1024;
const url_bloom_bits_max: u64 = 1 << 40;

/// Sections in file order. The link vectors go last: they are the one section bound to the
/// vector model file, so a model change stops the reader after everything else has loaded.
pub const Section = enum(u32) {
    facts = 1,
    url_bloom = 2,
    category_vectors = 3,
    link_vectors = 4,
};

const section_order = [_]Section{ .facts, .url_bloom, .category_vectors, .link_vectors };

const Header = extern struct {
    magic: [8]u8,
    version: u32,
    store_format: u32,
    seq: u64,
    model_hash: u64,
    links_by_id_count: u64,
    categories_by_id_count: u64,
    section_count: u32,
    reserved: [12]u8,
};

const SectionHeader = extern struct {
    kind: u32,
    reserved: u32,
};

comptime {
    assert(@sizeOf(Header) == 64);
    assert(@sizeOf(SectionHeader) == 8);
}

pub const Restored = struct {
    facts: bool = false,
    url_bloom: bool = false,
    category_vectors: bool = false,
    link_vectors: bool = false,

    fn get(self: Restored, section: Section) bool {
        assert(@intFromEnum(section) >= 1);
        assert(@intFromEnum(section) <= section_order.len);
        return switch (section) {
            .facts => self.facts,
            .url_bloom => self.url_bloom,
            .category_vectors => self.category_vectors,
            .link_vectors => self.link_vectors,
        };
    }

    fn set(self: *Restored, section: Section) void {
        assert(!self.get(section));
        switch (section) {
            .facts => self.facts = true,
            .url_bloom => self.url_bloom = true,
            .category_vectors => self.category_vectors = true,
            .link_vectors => self.link_vectors = true,
        }
        assert(self.get(section));
    }

    fn count(self: Restored) u32 {
        comptime assert(section_order.len == @typeInfo(Section).@"enum".fields.len);
        var total: u32 = 0;
        for (section_order) |section| total += @intFromBool(self.get(section));
        assert(total <= section_order.len);
        return total;
    }
};

/// What a snapshot file says about itself in its header: the checkpoint it was taken at, the
/// store counts it is bound to and the sections it carries. `Directory` keeps the one for the
/// file on disk, so a checkpoint that changed none of it does not write the file again.
pub const Written = struct {
    seq: u64,
    links_by_id_count: u64,
    categories_by_id_count: u64,
    sections: Restored,

    /// Whether the file holds every index at `seq`, so a boot at that sequence scans nothing.
    pub fn complete_at(self: Written, seq: u64) bool {
        assert(self.sections.count() <= section_order.len);
        if (self.seq != seq) return false;
        return self.sections.count() == section_order.len;
    }
};

/// What `Directory` knows of the file on disk.
pub const OnDisk = struct {
    /// What the file holds, as this process last restored or wrote it; null while it has done
    /// neither.
    written: ?Written = null,
    /// Set by `recover` when the file does not hold every index at the sequence the store
    /// booted at; the checkpointer then writes one snapshot as soon as the indexes are ready
    /// instead of at its next interval, and clears this.
    owed: bool = false,
};

/// What a snapshot written now, after the checkpoint at `seq`, would say about itself.
pub fn pending(directory: *Directory, seq: u64) Written {
    assert(directory.config.data_dir.len > 0);
    const binding = store_binding(directory);
    const now = Written{
        .seq = seq,
        .links_by_id_count = binding.links_by_id_count,
        .categories_by_id_count = binding.categories_by_id_count,
        .sections = ready_sections(directory),
    };
    assert(now.sections.count() <= section_order.len);
    return now;
}

/// Whether the file on disk already is the snapshot `now` describes. The indexes change only
/// when a WAL entry is applied or a loader finishes, so an equal sequence and an equal set of
/// ready sections mean equal contents; the counts are compared as well because a boot refuses
/// a file whose counts differ from the superblock's. Measured on production on 2026-11-29: an
/// idle hour rewrote the same 1.17 GB at sequence 3838034 in 50 s, every hour, through a page
/// cache that had 520 MiB for the store's own pages.
pub fn unchanged(on_disk: ?Written, now: Written) bool {
    const last = on_disk orelse return false;
    assert(last.sections.count() <= section_order.len);
    assert(now.sections.count() <= section_order.len);
    return std.meta.eql(last, now);
}

/// Every payload byte of a section passes through here, so the trailer's CRC covers exactly
/// the bytes the reader hashes back.
pub const SectionWriter = struct {
    writer: *std.Io.Writer,
    crc: std.hash.crc.Crc32,
    bytes: u64,

    pub fn init(writer: *std.Io.Writer) SectionWriter {
        assert(writer.end <= writer.buffer.len);
        const section = SectionWriter{ .writer = writer, .crc = .init(), .bytes = 0 };
        assert(section.bytes == 0);
        return section;
    }

    pub fn put(self: *SectionWriter, bytes: []const u8) !void {
        const before = self.bytes;
        self.crc.update(bytes);
        try self.writer.writeAll(bytes);
        self.bytes += bytes.len;
        assert(self.bytes == before + bytes.len);
        assert(self.bytes >= before);
    }

    pub fn put_u64(self: *SectionWriter, value: u64) !void {
        var bytes: [8]u8 = undefined;
        comptime assert(bytes.len == @sizeOf(u64));
        std.mem.writeInt(u64, &bytes, value, .little);
        assert(std.mem.readInt(u64, &bytes, .little) == value);
        try self.put(&bytes);
    }

    pub fn put_u32(self: *SectionWriter, value: u32) !void {
        var bytes: [4]u8 = undefined;
        comptime assert(bytes.len == @sizeOf(u32));
        std.mem.writeInt(u32, &bytes, value, .little);
        assert(std.mem.readInt(u32, &bytes, .little) == value);
        try self.put(&bytes);
    }
};

pub const SectionReader = struct {
    reader: *std.Io.Reader,
    crc: std.hash.crc.Crc32,
    bytes: u64,

    pub fn init(reader: *std.Io.Reader) SectionReader {
        assert(reader.seek <= reader.end);
        const section = SectionReader{ .reader = reader, .crc = .init(), .bytes = 0 };
        assert(section.bytes == 0);
        return section;
    }

    pub fn take(self: *SectionReader, out: []u8) !void {
        const before = self.bytes;
        try self.reader.readSliceAll(out);
        self.crc.update(out);
        self.bytes += out.len;
        assert(self.bytes == before + out.len);
        assert(self.bytes >= before);
    }

    pub fn take_u64(self: *SectionReader) !u64 {
        var bytes: [8]u8 = undefined;
        comptime assert(bytes.len == @sizeOf(u64));
        try self.take(&bytes);
        assert(self.bytes >= bytes.len);
        return std.mem.readInt(u64, &bytes, .little);
    }

    pub fn take_u32(self: *SectionReader) !u32 {
        var bytes: [4]u8 = undefined;
        comptime assert(bytes.len == @sizeOf(u32));
        try self.take(&bytes);
        assert(self.bytes >= bytes.len);
        return std.mem.readInt(u32, &bytes, .little);
    }
};

/// Writes the snapshot for every index that is ready, stamped with `seq`, the sequence the
/// checkpoint just made durable. The temporary file is renamed over the old snapshot only once
/// it is complete and synced, so a crash mid-write leaves the previous snapshot in place.
pub fn write(directory: *Directory, seq: u64) !Written {
    const io = directory.io;
    const started = std.Io.Clock.awake.now(io);
    var temporary_buffer: [std.Io.Dir.max_path_bytes]u8 = undefined;
    const temporary_path = try path_in(
        directory.config.data_dir,
        temporary_file_name,
        &temporary_buffer,
    );
    var final_buffer: [std.Io.Dir.max_path_bytes]u8 = undefined;
    const final_path = try path_in(directory.config.data_dir, file_name, &final_buffer);
    assert(temporary_path.len > final_path.len);

    const written = pending(directory, seq);
    assert(written.seq == seq);
    const ready = written.sections;
    const file = try std.Io.Dir.cwd().createFile(io, temporary_path, .{ .truncate = true });
    errdefer std.Io.Dir.cwd().deleteFile(io, temporary_path) catch {};
    try write_file(directory, file, &written);
    try std.Io.Dir.cwd().rename(temporary_path, std.Io.Dir.cwd(), final_path, io);
    zigstore.snapshot.fsyncDir(directory.config.data_dir);
    assert(ready.count() <= section_order.len);
    log.info(
        "derived snapshot written at seq {d}: facts={} url_bloom={} category_vectors={} " ++
            "link_vectors={} in {d} ms",
        .{
            seq,
            ready.facts,
            ready.url_bloom,
            ready.category_vectors,
            ready.link_vectors,
            started.untilNow(io, .awake).toMilliseconds(),
        },
    );
    return written;
}

fn ready_sections(directory: *Directory) Restored {
    assert(directory.config.data_dir.len > 0);
    const ready = Restored{
        .facts = directory.facts.ready.load(.acquire),
        .url_bloom = directory.url_bloom_ready.load(.acquire),
        .category_vectors = directory.category_vector_index.ready.load(.acquire),
        .link_vectors = directory.link_vector_index.ready.load(.acquire),
    };
    assert(ready.count() <= section_order.len);
    return ready;
}

fn write_file(directory: *Directory, file: std.Io.File, identity: *const Written) !void {
    const io = directory.io;
    const ready = identity.sections;
    defer file.close(io);
    var buffer: [stream_buffer_bytes]u8 = undefined;
    var file_writer = file.writer(io, &buffer);
    const writer = &file_writer.interface;

    const header = Header{
        .magic = magic,
        .version = format_version,
        .store_format = Store.schema_def.format_version,
        .seq = identity.seq,
        .model_hash = directory.link_vector_index.codebooks.hash,
        .section_count = ready.count(),
        .links_by_id_count = identity.links_by_id_count,
        .categories_by_id_count = identity.categories_by_id_count,
        .reserved = @splat(0),
    };
    assert(header.section_count <= section_order.len);
    try writer.writeAll(std.mem.asBytes(&header));

    var written: u32 = 0;
    for (section_order) |section| {
        if (!ready.get(section)) continue;
        try write_section(directory, writer, section);
        written += 1;
        // The index released its lock with the section; draining the page cache here keeps
        // the next section's locked write from waiting on the disk.
        try writer.flush();
        try file.sync(io);
        drop_page_cache(file);
    }
    assert(written == header.section_count);
    assert(written <= section_order.len);
    try writer.flush();
    try file.sync(io);
    drop_page_cache(file);
}

/// Tells the kernel that the file's cached pages will not be read again. The snapshot is read
/// once a boot and written front to back, 1.17 GB on production, where the pod's page cache is
/// about 520 MiB (2026-11-29): left alone, its pages stay cached at the cost of store pages
/// that every request reads. Only clean pages are dropped, so writers call this after a sync.
/// The advice is an optimisation: a refusal is logged and the snapshot stands as written.
fn drop_page_cache(file: std.Io.File) void {
    if (builtin.os.tag != .linux) return;
    const linux = std.os.linux;
    assert(file.handle >= 0);
    const whole_file: i64 = 0;
    const result = linux.fadvise(file.handle, 0, whole_file, linux.POSIX_FADV.DONTNEED);
    const errno = linux.errno(result);
    if (errno != .SUCCESS) {
        log.warn("derived snapshot stays in the page cache: fadvise answered {t}", .{errno});
    }
}

fn write_section(directory: *Directory, writer: *std.Io.Writer, section: Section) !void {
    const header = SectionHeader{ .kind = @intFromEnum(section), .reserved = 0 };
    assert(header.kind >= 1);
    try writer.writeAll(std.mem.asBytes(&header));

    var payload = SectionWriter.init(writer);
    switch (section) {
        .facts => try directory.facts.snapshot_write(directory.io, &payload),
        .url_bloom => try write_url_bloom(&directory.url_bloom, &payload),
        .category_vectors => try directory.category_vector_index.snapshot_write(
            directory.io,
            &payload,
        ),
        .link_vectors => try directory.link_vector_index.snapshot_write(directory.io, &payload),
    }
    assert(payload.bytes > 0);

    var trailer: [4]u8 = undefined;
    std.mem.writeInt(u32, &trailer, payload.crc.final(), .little);
    try writer.writeAll(&trailer);
}

// The words go to the payload through this many at a time: 32 KiB on the checkpoint worker's
// stack.
const url_bloom_words_per_copy: usize = 4096;

/// The filter has no lock: a link insert sets bits with atomic ors while this runs. `put`
/// reads its bytes twice, once for the CRC and once for the file, so handing it the live words
/// let an insert land between the two reads and left a trailer that did not match the bytes;
/// the restore then stopped at this section and both vector indexes behind it were scanned
/// from the store. Each word is therefore loaded once into a private copy and the copy is
/// what is hashed and written. A bit set after its word was copied is set again when the WAL
/// tail is replayed, and a filter with extra bits is still a correct filter.
fn write_url_bloom(bloom: *const zigstore.BloomFilter, payload: *SectionWriter) !void {
    assert(bloom.num_bits % 64 == 0);
    assert(bloom.bits.len * 64 == bloom.num_bits);
    try payload.put_u64(bloom.num_bits);

    var copy: [url_bloom_words_per_copy]u64 = undefined;
    const copies = try std.math.divCeil(usize, bloom.bits.len, url_bloom_words_per_copy);
    var copied: usize = 0;
    for (0..copies) |_| {
        const words = bloom.bits[copied..][0..@min(copy.len, bloom.bits.len - copied)];
        assert(words.len > 0);
        for (words, copy[0..words.len]) |*word, *out| out.* = word.load(.monotonic);
        try payload.put(std.mem.sliceAsBytes(copy[0..words.len]));
        copied += words.len;
    }
    assert(copied == bloom.bits.len);
}

/// Restores every section the file carries, in order, and reports which indexes it filled.
/// Nothing here fails the boot: the caller scans the store for whatever was not restored.
pub fn restore(directory: *Directory) Restored {
    const io = directory.io;
    const started = std.Io.Clock.awake.now(io);
    var path_buffer: [std.Io.Dir.max_path_bytes]u8 = undefined;
    const path = path_in(directory.config.data_dir, file_name, &path_buffer) catch return .{};
    assert(path.len > directory.config.data_dir.len);
    const file = std.Io.Dir.cwd().openFile(io, path, .{}) catch |err| {
        if (err == error.FileNotFound) {
            log.info("no derived snapshot: every index loads by scanning the store", .{});
        } else {
            log.warn("derived snapshot unreadable: {} — every index loads by scanning", .{err});
        }
        return .{};
    };
    defer file.close(io);

    var restored: Restored = .{};
    read_file(directory, file, &restored) catch |err| {
        log.warn(
            "derived snapshot stopped: {} — the remaining indexes load by scanning",
            .{err},
        );
    };
    drop_page_cache(file);
    assert(restored.count() <= section_order.len);
    // A section restores only after the header matched this store, so the file on disk is a
    // snapshot at the superblock's sequence holding at least these sections.
    if (restored.count() > 0) {
        directory.derived_snapshot_file.written = written_by_restore(directory, restored);
    }
    log.info(
        "derived snapshot restored at seq {d}: facts={} url_bloom={} category_vectors={} " ++
            "link_vectors={} in {d} ms",
        .{
            directory.store.header.seq,
            restored.facts,
            restored.url_bloom,
            restored.category_vectors,
            restored.link_vectors,
            started.untilNow(io, .awake).toMilliseconds(),
        },
    );
    return restored;
}

fn written_by_restore(directory: *Directory, restored: Restored) Written {
    assert(restored.count() > 0);
    assert(directory.derived_snapshot_file.written == null);
    const binding = store_binding(directory);
    return .{
        .seq = directory.store.header.seq,
        .links_by_id_count = binding.links_by_id_count,
        .categories_by_id_count = binding.categories_by_id_count,
        .sections = restored,
    };
}

fn read_file(directory: *Directory, file: std.Io.File, restored: *Restored) !void {
    assert(restored.count() == 0);
    var buffer: [stream_buffer_bytes]u8 = undefined;
    var file_reader = file.reader(directory.io, &buffer);
    const reader = &file_reader.interface;

    var header: Header = undefined;
    try reader.readSliceAll(std.mem.asBytes(&header));
    const binding = store_binding(directory);
    try check_header(&header, .{
        .seq = directory.store.header.seq,
        .store_format = Store.schema_def.format_version,
        .links_by_id_count = binding.links_by_id_count,
        .categories_by_id_count = binding.categories_by_id_count,
    });
    assert(header.section_count <= section_order.len);

    for (0..header.section_count) |_| {
        const outcome = try read_section(directory, reader, header.model_hash);
        if (outcome.restored) restored.set(outcome.section);
    }
}

const HeaderExpectation = struct {
    seq: u64,
    store_format: u32,
    links_by_id_count: u64,
    categories_by_id_count: u64,
};

const StoreBinding = struct { links_by_id_count: u64, categories_by_id_count: u64 };

// The counts the superblock carries, read under the lock the checkpoint writes them under. A
// pressure flush between checkpoints can move them without moving the sequence, which makes a
// later crash boot scan instead of restore: the safe direction.
fn store_binding(directory: *Directory) StoreBinding {
    const store = directory.store;
    store.header_lock.lockUncancelable(directory.io);
    defer store.header_lock.unlock(directory.io);
    const binding = StoreBinding{
        .links_by_id_count = store.header.links_by_id_count,
        .categories_by_id_count = store.header.categories_by_id_count,
    };
    assert(binding.links_by_id_count == store.header.links_by_id_count);
    return binding;
}

fn check_header(header: *const Header, expected: HeaderExpectation) !void {
    if (!std.mem.eql(u8, &header.magic, &magic)) return error.SnapshotForeign;
    if (header.version != format_version) return error.SnapshotForeign;
    if (header.store_format != expected.store_format) return error.SnapshotForeign;
    if (header.links_by_id_count != expected.links_by_id_count) return error.SnapshotForeign;
    if (header.categories_by_id_count != expected.categories_by_id_count) {
        return error.SnapshotForeign;
    }
    if (header.seq != expected.seq) return error.SnapshotStale;
    if (header.section_count > section_order.len) return error.SnapshotCorrupt;
    assert(header.version == format_version);
    assert(header.seq == expected.seq);
}

const SectionOutcome = struct { section: Section, restored: bool };

fn read_section(directory: *Directory, reader: *std.Io.Reader, model_hash: u64) !SectionOutcome {
    var header: SectionHeader = undefined;
    try reader.readSliceAll(std.mem.asBytes(&header));
    const section = std.enums.fromInt(Section, header.kind) orelse return error.SnapshotCorrupt;
    assert(@intFromEnum(section) == header.kind);
    if (section == .link_vectors) {
        if (model_hash != directory.link_vector_index.codebooks.hash) {
            return error.SnapshotModelChanged;
        }
    }

    var payload = SectionReader.init(reader);
    const restored = restore_section(directory, section, &payload) catch |err| {
        discard_section(directory, section);
        return err;
    };
    assert(payload.bytes > 0);

    var trailer: [4]u8 = undefined;
    try reader.readSliceAll(&trailer);
    if (std.mem.readInt(u32, &trailer, .little) != payload.crc.final()) {
        discard_section(directory, section);
        return error.SnapshotCorrupt;
    }
    return .{ .section = section, .restored = restored };
}

fn restore_section(directory: *Directory, section: Section, payload: *SectionReader) !bool {
    const allocator = directory.allocator;
    assert(payload.bytes == 0);
    switch (section) {
        .facts => try directory.facts.snapshot_restore(allocator, payload),
        .url_bloom => return restore_url_bloom(directory, payload),
        .category_vectors => try directory.category_vector_index.snapshot_restore(
            allocator,
            payload,
        ),
        .link_vectors => try directory.link_vector_index.snapshot_restore(allocator, payload),
    }
    assert(payload.bytes > 0);
    return true;
}

fn discard_section(directory: *Directory, section: Section) void {
    const allocator = directory.allocator;
    switch (section) {
        .facts => directory.facts.snapshot_discard(allocator),
        .url_bloom => {},
        .category_vectors => directory.category_vector_index.snapshot_discard(allocator),
        .link_vectors => directory.link_vector_index.snapshot_discard(allocator),
    }
    assert(!directory.facts.ready.load(.acquire));
    assert(!directory.link_vector_index.ready.load(.acquire));
}

/// The live filter was sized in `Directory.init` for the links on disk; the stored one replaces
/// it only while it still holds the bits per link it was seeded with. A smaller one is read to
/// the end, so the stream stays aligned, and then left to the seeder.
fn restore_url_bloom(directory: *Directory, payload: *SectionReader) !bool {
    const num_bits = try payload.take_u64();
    if (num_bits % 64 != 0) return error.SnapshotCorrupt;
    if (num_bits < url_bloom_bits_min) return error.SnapshotCorrupt;
    if (num_bits > url_bloom_bits_max) return error.SnapshotCorrupt;
    const words: usize = @intCast(@divExact(num_bits, 64));
    assert(words > 0);

    const bits = try directory.allocator.alloc(std.atomic.Value(u64), words);
    errdefer directory.allocator.free(bits);

    try payload.take(std.mem.sliceAsBytes(bits));
    const link_count = directory.store.tree("links_by_id").entryCount();
    if (num_bits < link_count *| url_bloom_bits_per_link) {
        directory.allocator.free(bits);
        return false;
    }
    directory.url_bloom.deinit();
    directory.url_bloom = .{
        .bits = bits,
        .num_bits = num_bits,
        .allocator = directory.allocator,
    };
    assert(directory.url_bloom.bits.len == words);
    assert(directory.url_bloom.num_bits == num_bits);
    return true;
}

fn path_in(
    data_dir: []const u8,
    name: []const u8,
    buffer: *[std.Io.Dir.max_path_bytes]u8,
) ![]const u8 {
    assert(data_dir.len > 0);
    assert(name.len > 0);
    return std.fmt.bufPrint(buffer, "{s}/{s}", .{ data_dir, name });
}

const testing = std.testing;

// Goal: the reader hashes exactly the bytes the writer hashed, and a flipped byte is caught.
// Method: write three values into a buffer, read them back twice, once intact and once damaged.
test "section writer and reader agree on bytes and crc, and a flipped byte is caught" {
    var buffer: [64]u8 = undefined;
    var writer = std.Io.Writer.fixed(&buffer);
    var payload = SectionWriter.init(&writer);
    try payload.put_u64(42);
    try payload.put_u32(7);
    try payload.put("abc");
    const crc = payload.crc.final();
    const written = buffer[0..writer.end];
    try testing.expectEqual(@as(usize, 15), written.len);

    var reader = std.Io.Reader.fixed(written);
    var incoming = SectionReader.init(&reader);
    try testing.expectEqual(@as(u64, 42), try incoming.take_u64());
    try testing.expectEqual(@as(u32, 7), try incoming.take_u32());
    var text: [3]u8 = undefined;
    try incoming.take(&text);
    try testing.expectEqualStrings("abc", &text);
    try testing.expectEqual(crc, incoming.crc.final());
    try testing.expectEqual(payload.bytes, incoming.bytes);

    written[9] ^= 0x01;
    var damaged_reader = std.Io.Reader.fixed(written);
    var damaged = SectionReader.init(&damaged_reader);
    _ = try damaged.take_u64();
    _ = try damaged.take_u32();
    try damaged.take(&text);
    try testing.expect(crc != damaged.crc.final());
}

fn resident_pages(file: std.Io.File, bytes: usize) !usize {
    const page_bytes = std.heap.pageSize();
    assert(bytes > 0);
    assert(bytes % page_bytes == 0);
    const mapped = try std.posix.mmap(
        null,
        bytes,
        .{ .READ = true },
        .{ .TYPE = .SHARED },
        file.handle,
        0,
    );
    defer std.posix.munmap(mapped);

    var residency: [64]u8 = undefined;
    const pages = @divExact(bytes, page_bytes);
    assert(pages <= residency.len);
    try std.posix.mincore(mapped.ptr, bytes, &residency);
    var resident: usize = 0;
    for (residency[0..pages]) |page| resident += page & 1;
    return resident;
}

// Goal: after the advice none of a synced file's pages are left in the page cache, and the
// file still reads back whole. Method: write sixteen pages, sync, count the resident pages
// through mincore, advise, count again. A file system that keeps no page cache for the file
// leaves nothing to measure, and one that cannot drop any page (tmpfs) has nothing to honour
// the advice with, so the test is skipped on both; dropping only some pages still fails.
test "drop_page_cache leaves no page of a synced file in the page cache" {
    if (builtin.os.tag != .linux) return error.SkipZigTest;
    var temporary_directory = testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    const file = try temporary_directory.dir.createFile(testing.io, "pages", .{ .read = true });
    defer file.close(testing.io);

    const bytes = 16 * std.heap.pageSize();
    const content = try testing.allocator.alloc(u8, bytes);
    defer testing.allocator.free(content);

    @memset(content, 0x5a);
    try file.writePositionalAll(testing.io, content, 0);
    try file.sync(testing.io);
    const resident_before = try resident_pages(file, bytes);
    if (resident_before == 0) return error.SkipZigTest;

    drop_page_cache(file);
    const resident_after = try resident_pages(file, bytes);
    // A tmpfs accepts the advice and keeps every page, because its pages are the file.
    if (resident_after == resident_before) return error.SkipZigTest;
    try testing.expectEqual(@as(usize, 0), resident_after);

    @memset(content, 0);
    try testing.expectEqual(bytes, try file.readPositionalAll(testing.io, content, 0));
    try testing.expect(std.mem.allEqual(u8, content, 0x5a));
}

fn bloom_adder(bloom: *zigstore.BloomFilter, stop: *std.atomic.Value(bool)) void {
    var key: [16]u8 = undefined;
    var added: u64 = 0;
    const adds_max: u64 = 1 << 40;
    while (!stop.load(.acquire)) : (added += 1) {
        assert(added < adds_max);
        std.mem.writeInt(u64, key[0..8], added, .little);
        std.mem.writeInt(u64, key[8..16], added *% 0x9e3779b97f4a7c15, .little);
        bloom.add(&key);
    }
}

// Goal: the bloom section's CRC matches the bytes written even while links are being inserted,
// and the bytes read back as the section. Method: a thread adds keys to a filter sized as
// production's while the section is written twenty times into a buffer; each time the CRC of
// the bytes in the buffer must equal the one the section writer computed for its trailer.
test "the url bloom section's crc matches its bytes while links are inserted" {
    var bloom = try zigstore.BloomFilter.init(testing.allocator, 3_040_000 * 2);
    defer bloom.deinit();
    const out = try testing.allocator.alloc(u8, bloom.bits.len * 8 + 64);
    defer testing.allocator.free(out);

    var stop = std.atomic.Value(bool).init(false);
    const adder = try std.Thread.spawn(.{}, bloom_adder, .{ &bloom, &stop });
    var mismatches: u32 = 0;
    for (0..20) |_| {
        var writer = std.Io.Writer.fixed(out);
        var payload = SectionWriter.init(&writer);
        try write_url_bloom(&bloom, &payload);
        try testing.expectEqual(@as(usize, 8 + bloom.bits.len * 8), writer.end);
        var check = std.hash.crc.Crc32.init();
        check.update(out[0..writer.end]);
        if (check.final() != payload.crc.final()) mismatches += 1;
    }
    stop.store(true, .release);
    adder.join();
    try testing.expectEqual(@as(u32, 0), mismatches);
}

// Goal: only a header from this binary, this store format and this checkpoint is accepted.
// Method: start from a valid header and break one field at a time.
test "check_header accepts the current header and rejects each foreign or stale field" {
    const valid = Header{
        .magic = magic,
        .version = format_version,
        .store_format = Store.schema_def.format_version,
        .seq = 77,
        .model_hash = 1,
        .section_count = 4,
        .links_by_id_count = 91_995,
        .categories_by_id_count = 59_218,
        .reserved = @splat(0),
    };
    const expected: HeaderExpectation = .{
        .seq = 77,
        .store_format = Store.schema_def.format_version,
        .links_by_id_count = 91_995,
        .categories_by_id_count = 59_218,
    };
    try check_header(&valid, expected);

    var foreign = valid;
    foreign.magic[0] = 'X';
    try testing.expectError(error.SnapshotForeign, check_header(&foreign, expected));

    var newer = valid;
    newer.version = format_version + 1;
    try testing.expectError(error.SnapshotForeign, check_header(&newer, expected));

    var other_store = valid;
    other_store.store_format = Store.schema_def.format_version + 1;
    try testing.expectError(error.SnapshotForeign, check_header(&other_store, expected));

    var stale = valid;
    stale.seq = 76;
    try testing.expectError(error.SnapshotStale, check_header(&stale, expected));

    var overfull = valid;
    overfull.section_count = 5;
    try testing.expectError(error.SnapshotCorrupt, check_header(&overfull, expected));

    var other_links = valid;
    other_links.links_by_id_count = 0;
    try testing.expectError(error.SnapshotForeign, check_header(&other_links, expected));

    var other_categories = valid;
    other_categories.categories_by_id_count = 59_219;
    try testing.expectError(error.SnapshotForeign, check_header(&other_categories, expected));
}

// Goal: a snapshot is never restored into a different store that happens to stand at the same
// sequence. Method: build a store with a category and a link, load the facts index, checkpoint
// and write the snapshot stamped with sequence 0; crash, delete the store and its WAL, and boot
// the fresh empty store, which also stands at 0, in the same directory.
test "derived snapshot from another store at the same sequence is not restored" {
    const allocator = testing.allocator;
    var temporary_directory = testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    const operations = @import("operations/operations.zig");
    {
        var directory = try Directory.open_test_instance(allocator, &temporary_directory);
        defer directory.deinit_crash_test_instance();
        try directory.recover();
        const top_id = (try operations.resolve_slug_path(directory, "top")).?;
        _ = try operations.create_link(
            directory,
            top_id,
            .{ .url = "http://one.tripod.com/", .title = "One", .description = "" },
        );
        try operations.load_facts_index(directory);
        _ = try directory.checkpoint();
        _ = try write(directory, 0);
    }
    for ([_][]const u8{ "store.dat", "wal.bin", "snapshot.meta" }) |name| {
        temporary_directory.dir.deleteFile(testing.io, name) catch |err| switch (err) {
            error.FileNotFound => {},
            else => return err,
        };
    }
    var directory = try Directory.open_test_instance(allocator, &temporary_directory);
    defer directory.deinit_crash_test_instance();
    try testing.expectEqual(@as(u64, 0), directory.store.header.seq);
    try directory.recover();
    try testing.expect(!directory.derived_restored.facts);
}
