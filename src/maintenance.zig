//! Maintenance owns the two whole-store scans an admin can ask for, the verifier pass (op 19)
//! and the index rebuild (op 20), and the schedule of the periodic verifier pass. A request only
//! raises a flag; the maintenance worker thread looks at the flags on its own one-second tick and
//! runs at most one scan per tick. So a scan never runs on a reactor thread, which serves public
//! requests, and the two scans never run at the same time, because one thread runs both.

const std = @import("std");
const assert = std.debug.assert;
const Directory = @import("directory.zig").Directory;
const verifier = @import("verifier.zig");
const repair = @import("repair/repair.zig");
const operations = @import("operations/operations.zig");

const log = std.log.scoped(.maintenance);

/// How often the worker looks for a request. It bounds how long a request waits to start and
/// how long a stop waits for an idle worker; a scan in progress is finished before a stop.
pub const tick_interval_ms: u32 = 1000;

pub const Kind = enum { verifier, rebuild };

pub const Phase = enum(u8) { idle = 0, pending = 1, running = 2 };

pub const Job = struct {
    phase: Phase = .idle,
    // Wall-clock seconds of the current or last run and of the last finish; zero until then.
    started_at: i64 = 0,
    finished_at: i64 = 0,
    // What ended the last finished run; null when it succeeded or when none has finished.
    failure: ?anyerror = null,
    run_count: u64 = 0,
};

pub const Snapshot = struct {
    verifier: Job,
    rebuild: Job,
    rebuild_stats: repair.RebuildStats,
};

pub const State = struct {
    mutex: std.Io.Mutex = .init,
    verifier: Job = .{},
    rebuild: Job = .{},
    // The counts of the last rebuild that succeeded.
    rebuild_stats: repair.RebuildStats = .{
        .categories_rebuilt = 0,
        .links_rebuilt = 0,
        .queue_entries_drained = 0,
    },
    // Awake-clock milliseconds at which the next periodic verifier pass is due: the clock the
    // worker's sleep paced the pass on, which a stepped wall clock cannot move. Zero means no
    // schedule: an instance whose worker was never started, which only runs what is requested.
    verifier_due_ms: i64 = 0,

    fn job(self: *State, kind: Kind) *Job {
        const selected = switch (kind) {
            .verifier => &self.verifier,
            .rebuild => &self.rebuild,
        };
        assert(selected.started_at >= 0);
        assert(selected.finished_at >= 0);
        if (selected.phase == .running) assert(selected.run_count > 0);
        if (selected.failure != null) assert(selected.finished_at > 0);
        return selected;
    }

    pub fn snapshot(self: *State, io: std.Io) Snapshot {
        self.mutex.lockUncancelable(io);
        defer self.mutex.unlock(io);
        assert(self.verifier_due_ms >= 0);
        assert(self.rebuild_stats.queue_entries_drained == 0 or self.rebuild.finished_at > 0);
        return .{
            .verifier = self.job(.verifier).*,
            .rebuild = self.job(.rebuild).*,
            .rebuild_stats = self.rebuild_stats,
        };
    }
};

/// Starts the periodic verifier schedule: the first pass is one interval from now, as it was
/// when the worker slept a whole interval between passes.
pub fn schedule(db: *Directory) void {
    const state = &db.maintenance;
    state.mutex.lockUncancelable(db.io);
    defer state.mutex.unlock(db.io);
    assert(state.verifier_due_ms == 0);
    state.verifier_due_ms = verifier_due_after(db);
    assert(state.verifier_due_ms > 0);
}

fn verifier_due_after(db: *Directory) i64 {
    const interval_ms: i64 = @intCast(@divFloor(db.verifier_interval_ns, std.time.ns_per_ms));
    assert(interval_ms >= 0);
    // A reading of zero would mean "no schedule", so the result stays positive.
    return @max(awake_millis(db) +| interval_ms, 1);
}

fn awake_millis(db: *Directory) i64 {
    const now_ms = std.Io.Clock.awake.now(db.io).toMilliseconds();
    assert(now_ms >= 0);
    return now_ms;
}

/// Asks for one run. A request made while a run of the same kind is waiting or in progress is
/// served by that run, so any number of requests costs at most one scan after the current one.
pub fn request(db: *Directory, kind: Kind) void {
    const state = &db.maintenance;
    state.mutex.lockUncancelable(db.io);
    const requested = state.job(kind);
    const accepted = requested.phase == .idle;
    if (accepted) requested.phase = .pending;
    assert(requested.phase != .idle);
    state.mutex.unlock(db.io);

    if (accepted) {
        log.info("{s} run requested; the maintenance worker starts it", .{@tagName(kind)});
    } else {
        log.info("{s} run already waiting or in progress; request joined it", .{@tagName(kind)});
    }
}

/// One tick of the maintenance worker: runs the rebuild if one is requested, otherwise the
/// verifier if one is requested or due. One scan per tick, so the worker looks at its stop flag
/// between a rebuild and the verifier pass that was requested behind it.
pub fn tick_once(db: *Directory) void {
    const kind = claim(db) orelse return;
    assert(db.maintenance.job(kind).phase == .running);
    switch (kind) {
        .rebuild => {
            if (repair.rebuild_all_indices(db)) |stats| {
                finish(db, .rebuild, null, stats);
            } else |err| {
                log.err("rebuild_index failed: {}", .{err});
                finish(db, .rebuild, err, null);
            }
        },
        .verifier => {
            if (verifier.run_once(db, &db.verifier_state)) |_| {
                finish(db, .verifier, null, null);
            } else |err| {
                log.warn("verifier pass published nothing: {}", .{err});
                finish(db, .verifier, err, null);
            }
        },
    }
}

// The rebuild goes first: a verifier pass requested with it should judge the rebuilt indexes.
fn claim(db: *Directory) ?Kind {
    const state = &db.maintenance;
    state.mutex.lockUncancelable(db.io);
    defer state.mutex.unlock(db.io);
    // Only the worker thread moves a job to running, and it finishes one before the next tick.
    assert(state.verifier.phase != .running);
    assert(state.rebuild.phase != .running);

    var kind: ?Kind = null;
    if (state.rebuild.phase == .pending) {
        kind = .rebuild;
    } else if (state.verifier.phase == .pending) {
        kind = .verifier;
    } else if (state.verifier_due_ms != 0) {
        if (awake_millis(db) >= state.verifier_due_ms) kind = .verifier;
    }
    const claimed = state.job(kind orelse return null);
    claimed.phase = .running;
    claimed.started_at = @max(db.now_seconds(), 1);
    claimed.run_count += 1;
    return kind;
}

fn finish(db: *Directory, kind: Kind, failure: ?anyerror, stats: ?repair.RebuildStats) void {
    if (stats != null) assert(kind == .rebuild);
    if (stats != null) assert(failure == null);
    const state = &db.maintenance;
    state.mutex.lockUncancelable(db.io);
    defer state.mutex.unlock(db.io);
    const finished = state.job(kind);
    assert(finished.phase == .running);
    finished.phase = .idle;
    // The wall clock may step back during a run; the finish is never shown before its start.
    finished.finished_at = @max(db.now_seconds(), finished.started_at);
    finished.failure = failure;
    if (stats) |rebuilt| state.rebuild_stats = rebuilt;
    if (kind == .verifier) {
        if (state.verifier_due_ms != 0) state.verifier_due_ms = verifier_due_after(db);
    }
    assert(finished.finished_at > 0);
}

// Goal: any number of requests before the worker's tick costs one run, and a tick with nothing
// requested runs nothing. Method: request three times, tick three times, count the runs.
test "maintenance: requests before a tick coalesce into one run" {
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(std.testing.allocator, &temporary_directory);
    defer db.deinit_test_instance();

    for (0..3) |_| request(db, .verifier);
    for (0..3) |_| request(db, .rebuild);
    try std.testing.expectEqual(Phase.pending, db.maintenance.verifier.phase);
    try std.testing.expectEqual(Phase.pending, db.maintenance.rebuild.phase);
    try std.testing.expectEqual(@as(i64, 0), db.verifier_state.last_run_at);

    tick_once(db);
    try std.testing.expectEqual(@as(u64, 1), db.maintenance.rebuild.run_count);
    try std.testing.expectEqual(@as(u64, 0), db.maintenance.verifier.run_count);
    for (0..3) |_| tick_once(db);

    const snapshot = db.maintenance.snapshot(db.io);
    try std.testing.expectEqual(@as(u64, 1), snapshot.rebuild.run_count);
    try std.testing.expectEqual(@as(u64, 1), snapshot.verifier.run_count);
    try std.testing.expectEqual(Phase.idle, snapshot.verifier.phase);
    try std.testing.expectEqual(Phase.idle, snapshot.rebuild.phase);
    try std.testing.expect(snapshot.verifier.finished_at >= snapshot.verifier.started_at);
    try std.testing.expect(snapshot.rebuild.finished_at > 0);
    try std.testing.expectEqual(@as(?anyerror, null), snapshot.verifier.failure);
    try std.testing.expect(db.verifier_state.last_run_at > 0);
}

// Goal: the periodic pass runs when its interval has passed, with no request, and is re-armed.
// Method: schedule with a zero interval and tick once; then a long interval and tick again.
test "maintenance: the periodic verifier pass runs when due and not before" {
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(std.testing.allocator, &temporary_directory);
    defer db.deinit_test_instance();

    db.verifier_interval_ns = 0;
    schedule(db);
    tick_once(db);
    try std.testing.expectEqual(@as(u64, 1), db.maintenance.verifier.run_count);
    try std.testing.expect(db.maintenance.verifier_due_ms > 0);

    db.verifier_interval_ns = std.time.ns_per_hour;
    tick_once(db);
    try std.testing.expectEqual(@as(u64, 2), db.maintenance.verifier.run_count);
    tick_once(db);
    try std.testing.expectEqual(@as(u64, 2), db.maintenance.verifier.run_count);
    try std.testing.expectEqual(@as(u64, 0), db.maintenance.rebuild.run_count);
}

// Goal: a pass discarded because writes landed during it is recorded as a failed run and never
// as a completed one. Method: a writer thread creates links while requested passes run, each on
// a fresh verifier state; a run without a failure must have published (last_run_at above zero),
// and at least one run must be discarded.
test "maintenance: a verifier pass discarded for writes is recorded as failed" {
    var temporary_directory = std.testing.tmpDir(.{});
    defer temporary_directory.cleanup();
    var db = try Directory.open_test_instance(std.testing.allocator, &temporary_directory);
    defer db.deinit_test_instance();

    const top_text: operations.CategoryText = .{ .name = "Top", .slug = "top", .description = "" };
    const top = try operations.create_category(db, 0, top_text);
    var stop = std.atomic.Value(bool).init(false);
    const thread = try std.Thread.spawn(.{}, ProbeWriter.run, .{ db, top, &stop });

    var discarded: u32 = 0;
    var unpublished_ok: u32 = 0;
    for (0..1000) |_| {
        db.verifier_state = .{};
        request(db, .verifier);
        tick_once(db);
        if (db.maintenance.verifier.failure) |failure| {
            if (failure == verifier.VerifierError.WritesDuringPass) discarded += 1;
            if (db.verifier_state.last_run_at != 0) unpublished_ok += 1;
            break;
        }
        if (db.verifier_state.last_run_at == 0) unpublished_ok += 1;
    }
    stop.store(true, .release);
    thread.join();

    try std.testing.expectEqual(@as(u32, 0), unpublished_ok);
    try std.testing.expect(discarded > 0);
}

const ProbeWriter = struct {
    fn run(directory: *Directory, parent: u64, stop: *std.atomic.Value(bool)) void {
        assert(parent != 0);
        var url_buffer: [64]u8 = undefined;
        for (0..100_000) |index| {
            if (stop.load(.acquire)) return;
            const url = std.fmt.bufPrint(&url_buffer, "https://v{d}.example", .{index}) catch
                unreachable;
            assert(url.len > 0);
            const text: operations.LinkText = .{ .url = url, .title = "x", .description = "" };
            _ = operations.create_link(directory, parent, text) catch {};
        }
    }
};
