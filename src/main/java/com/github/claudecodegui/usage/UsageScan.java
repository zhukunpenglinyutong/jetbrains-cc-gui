package com.github.claudecodegui.usage;

import com.google.gson.*;
import com.google.gson.stream.JsonReader;
import com.google.gson.stream.JsonToken;

import java.io.*;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.nio.file.attribute.BasicFileAttributes;
import java.sql.*;
import java.time.ZoneId;
import java.util.*;
import java.util.concurrent.CancellationException;
import java.util.function.*;
import java.util.regex.Pattern;

import static com.github.claudecodegui.usage.UsageParser.*;
import static java.nio.file.LinkOption.NOFOLLOW_LINKS;
import static java.nio.file.StandardOpenOption.*;

final class UsageScan {
    record Roots(Path cache, Path codex, Path claude, Path gemini, Path dsh, Path openCode) {
        Path directory() {
            return cache.resolve(hash(List.of(codex, claude, gemini, dsh, openCode, ZoneId.systemDefault()).toString()));
        }
    }
    static final class Progress {
        int total;
        int done;
        int failed;
    }
    record Update(String phase, Map<Source, Progress> sources, long updated, JsonArray batch) {}
    private record FileInfo(Path path, String id, String identity, long size, String modified) {}
    private record Work(FileInfo file, UsageCache.Cursor prior) {}
    private final Roots roots;
    private final Supplier<String> node;
    private final Consumer<Update> sink;
    private final BooleanSupplier cancelled;
    private final Map<Source, Progress> progress = new EnumMap<>(Source.class);
    private final Map<Source, List<Work>> changes = new EnumMap<>(Source.class);
    private final List<Path> superseded = new ArrayList<>();
    private long lastSent;
    private long updated;
    private final ByteBuffer readBuffer = ByteBuffer.allocate(65536);
    long bytesRead;
    int parsed;
    int skipped;
    private int unreadable;

    UsageScan(Roots roots, BooleanSupplier cancelled, Consumer<Update> sink) {
        this(roots, cancelled, sink, ()->null);
    }

    UsageScan(Roots roots, BooleanSupplier cancelled, Consumer<Update> sink, Supplier<String> node) {
        this.node = node;
        this.roots = roots;
        this.cancelled = cancelled;
        this.sink = sink;
    }

    void run(Source only, long requested) throws Exception {
        Path dir = roots.directory();
        Files.createDirectories(dir);
        Class.forName("org.sqlite.JDBC");
        try (FileChannel channel = FileChannel.open(dir.resolve("lock"), CREATE, WRITE, NOFOLLOW_LINKS);
             var lock = channel.tryLock()) {
            if (lock == null) {
                send("busy", true);
                return;
            }
            // The database version tracks schema changes. Pricing changes invalidate individual cursors.
            Path path = dir.resolve("usage-v3.db");
            try {
                sync(path, only, requested);
            } catch (SQLException | JsonParseException e) {
                if (e instanceof SQLException sql && sql.getErrorCode() != 11 && sql.getErrorCode() != 26) {
                    throw e;
                }
                UsageCache.reset(path);
                progress.clear();
                changes.clear();
                sync(path, null, Long.MAX_VALUE);
            }
        } catch (java.nio.channels.OverlappingFileLockException busy) {
            send("busy", true);
        }
    }

    private void sync(Path path, Source only, long requested) throws SQLException, IOException {
        try (UsageCache cache = UsageCache.open(path, cancelled)) {
            updated = cache.snapshot(this::batch);
            if (updated != 0) {
                send("cached", true);
            }
            if (updated > requested && only == null && !cache.dirty) {
                send("done", true);
                return;
            }
            for (Source s : Source.values()) {
                if (only == null || s == only) {
                    progress.put(s, new Progress());
                }
            }
            send("find", true);
            for (Source s : progress.keySet()) {
                discover(cache, s);
            }
            send("read", true);
            for (Source s : progress.keySet()) {
                Progress p = progress.get(s);
                for (Work work : changes.get(s)) {
                    cache.check();
                    parse(cache, s, work, p);
                    p.done++;
                    if (p.done%64 == 0 || cancelled.getAsBoolean()) {
                        cache.commit();
                    }
                    send("read", false);
                }
                cache.commit();
            }
            cache.check();
            send("save", true);
            boolean failed = progress.values().stream().anyMatch(p -> p.failed>0);
            if (cache.dirty || !failed) {
                cache.publish(System.currentTimeMillis());
                if (cache.dirty) {
                    updated = cache.snapshot(this::batch);
                } else {
                    updated = System.currentTimeMillis();
                }
            }
            send(failed ? "error" : "done", true);
        }
    }

    private void batch(JsonArray data) { sink.accept(new Update("batch", Map.of(), 0, data)); }
    private void send(String phase, boolean force) {
        long now = System.nanoTime();
        if (force || now-lastSent > 180_000_000L) {
            lastSent = now;
            sink.accept(new Update(phase, progress, updated, null));
        }
    }

    private void discover(UsageCache cache, Source s) throws SQLException {
        Progress p = progress.get(s);
        // Logs that disappeared keep their cursors and rows: Claude Code deletes old transcripts.
        Map<String, UsageCache.Cursor> previous = cache.load(s);
        List<Work> work = new ArrayList<>();
        changes.put(s, work);
        unreadable = 0;
        superseded.clear();
        try {
            for (Path path : paths(s, cache)) {
                cache.check();
                FileInfo f;
                try {
                    f = stat(path);
                } catch (IOException | SecurityException inaccessible) {
                    p.failed++;
                    continue;
                }
                UsageCache.Cursor prior = previous.remove(f.id);
                if (prior == null || !prior.matches(f.identity) || prior.size() != f.size ||
                        !prior.modified().equals(f.modified) || !prior.complete()) {
                    work.add(new Work(f, prior));
                    p.total++;
                }
                send("find", false);
            }
            p.failed += unreadable;
            // A newer artifact of the same session replaces the rows of one that still exists.
            for (Path old : superseded) {
                String id = hash(old.toString());
                if (previous.containsKey(id)) {
                    cache.remove(id);
                }
            }
        } catch (IOException | UncheckedIOException | SecurityException e) {
            p.failed++;
        }
    }

    private static FileInfo stat(Path path) throws IOException {
        BasicFileAttributes a = Files.readAttributes(path, BasicFileAttributes.class, NOFOLLOW_LINKS);
        if (!a.isRegularFile()) {
            throw new IOException();
        }
        String modified = a.lastModifiedTime().toString();
        if (path.toString().endsWith(".db")) {
            Path wal = Path.of(path + "-wal");
            if (!Files.notExists(wal, NOFOLLOW_LINKS)) {
                BasicFileAttributes w = Files.readAttributes(wal, BasicFileAttributes.class, NOFOLLOW_LINKS);
                if (!w.isRegularFile()) {
                    throw new IOException();
                }
                modified += ":" + w.lastModifiedTime() + ":" + w.size();
            }
        }
        return new FileInfo(path, hash(path.toString()), hash(a.fileKey() + ":" + a.creationTime()), a.size(), modified);
    }

    private List<Path> paths(Source source, UsageCache cache) throws IOException {
        List<Path> result = new ArrayList<>();
        switch (source) {
            case Codex -> {
                collect(cache, result, roots.codex.resolve("sessions"), 4,"(?:\\d{4}/\\d{2}/\\d{2}/)?rollout-[^/]+\\.jsonl");
                collect(cache, result, roots.codex.resolve("archived_sessions"), 1,"rollout-[^/]+\\.jsonl");
            }
            case Claude -> collect(cache, result, roots.claude.resolve("projects"), 4,
                    "[^/]+/(?:[^/]+/subagents/)?[^/]+\\.jsonl");
            case Gemini -> collect(cache, result, roots.gemini.resolve("tmp"), 3,"[^/]+/chats/session-[^/]+\\.jsonl?");
            case OpenCode -> {
                Path file = roots.openCode.resolve("opencode.db");
                if (Files.isRegularFile(file, NOFOLLOW_LINKS)) {
                    result.add(file);
                } else {
                    collect(cache, result, roots.openCode.resolve("storage/message"), 2,"[^/]+/msg_[^/]+\\.json");
                }
            }
            case DSH -> {
                collect(cache, result, roots.dsh.resolve("sessions"), 3,"[^/]+/[^/]+/session(?:\\.v\\d+)?\\.jsonl(?:\\.zstd)?");
                Map<Path, Path> latest = new LinkedHashMap<>();
                for (Path path : result) {
                    Path old = latest.get(path.getParent());
                    if (old == null || newer(path, old)) {
                        latest.put(path.getParent(), path);
                    }
                }
                result.removeAll(latest.values());
                superseded.addAll(result);
                return new ArrayList<>(latest.values());
            }
            case Antigravity -> {
                for (String suffix : List.of("","-cli","-ide","-insiders","-acp")) {
                    Path root = roots.gemini.resolve("antigravity" + suffix);
                    if (Files.isSymbolicLink(root)) {
                        continue;
                    }
                    collect(cache, result, root.resolve("conversations"), 1,"[a-zA-Z0-9_-]+\\.db");
                    List<Path> transcripts = new ArrayList<>();
                    collect(cache, transcripts, root.resolve("brain"), 4,"[^/]+/\\.system_generated/logs/transcript\\.jsonl");
                    for (Path log : transcripts) {
                        String id = log.getParent().getParent().getParent().getFileName().toString();
                        if (Files.notExists(root.resolve("conversations").resolve(id + ".db"))) {
                            result.add(log);
                        } else {
                            superseded.add(log);
                        }
                    }
                }
            }
        }
        return result;
    }

    private static boolean newer(Path a, Path b) throws IOException {
        int comparison = Files.getLastModifiedTime(a, NOFOLLOW_LINKS).compareTo(Files.getLastModifiedTime(b, NOFOLLOW_LINKS));
        if (comparison != 0) {
            return comparison > 0;
        }
        return version(a) != version(b) ? version(a)>version(b) : a.toString().endsWith(".zstd");
    }

    private static int version(Path file) {
        String name = file.getFileName().toString();
        if (!name.startsWith("session.v")) {
            return 0;
        }
        try { return Integer.parseInt(name.substring(9, name.indexOf(".jsonl"))); }
        catch (NumberFormatException ignored) { return 0; }
    }

    private void collect(UsageCache cache, List<Path> files, Path root, int depth, String pattern) throws IOException {
        if (Files.notExists(root, NOFOLLOW_LINKS) || Files.isSymbolicLink(root)) {
            return;
        }
        if (!Files.isDirectory(root, NOFOLLOW_LINKS)) {
            throw new IOException();
        }
        Pattern accepted = Pattern.compile(pattern);
        Files.walkFileTree(root, Set.of(), depth, new SimpleFileVisitor<>() {
            @Override public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attributes) {
                cache.check();
                if (dir.equals(root)) {
                    return FileVisitResult.CONTINUE;
                }
                // Prune branches which cannot lead to a supported log (e.g. Gemini temporary files).
                var prefix = accepted.matcher(root.relativize(dir).toString().replace('\\','/') + "/");
                prefix.matches();
                return prefix.hitEnd() ? FileVisitResult.CONTINUE : FileVisitResult.SKIP_SUBTREE;
            }

            @Override public FileVisitResult visitFileFailed(Path path, IOException e) {
                // Count only entries that could hold a supported log, then keep walking.
                var candidate = accepted.matcher(root.relativize(path).toString().replace('\\','/'));
                if (candidate.matches() || candidate.hitEnd()) {
                    unreadable++;
                }
                return FileVisitResult.CONTINUE;
            }

            @Override public FileVisitResult postVisitDirectory(Path dir, IOException e) {
                if (e != null) {
                    unreadable++;
                }
                return FileVisitResult.CONTINUE;
            }

            @Override public FileVisitResult visitFile(Path path, BasicFileAttributes attributes) {
                cache.check();
                if (accepted.matcher(root.relativize(path).toString().replace('\\','/')).matches()
 && attributes.isRegularFile()) {
                    files.add(path);
                }
                return FileVisitResult.CONTINUE;
            }
        });
    }

    private void parse(UsageCache cache, Source source, Work work, Progress progress) throws SQLException {
        FileInfo f = work.file;
        Savepoint point = cache.begin();
        boolean success = false;
        try {
            parsed++;
            if (f.path.toString().endsWith(".jsonl")) {
                try (FileChannel channel = FileChannel.open(f.path, READ, NOFOLLOW_LINKS)) {
                    UsageCache.Cursor prior = work.prior;
                    boolean resume = prior != null && prior.matches(f.identity) && prior.offset() <= f.size &&
                            (f.size>prior.size() || prior.offset()<prior.size() && prior.modified().equals(f.modified)) &&
                            signature(channel, prior.offset()).equals(prior.signature());
                    if (!resume && prior != null) {
                        cache.remove(f.id);
                    }
                    UsageParser parser = resume ? prior.state() : new UsageParser();
                    long offset = resume ? prior.offset() : 0;
                    channel.position(offset);
                    boolean subagent = f.path.toString().contains(File.separator + "subagents" + File.separator);
                    Lines lines = new Lines(channel, f.size, cache, readBuffer);
                    long checkpoint = offset;
                    while (lines.next()) {
                        cache.check();
                        JsonReader reader = new JsonReader(new InputStreamReader(lines, StandardCharsets.UTF_8));
                        Map<String, String> m;
                        try {
                            m = fields(reader);
                            if (reader.peek() != JsonToken.END_DOCUMENT) {
                                throw new IOException();
                            }
                        } catch (IOException | IllegalStateException broken) {
                            // A writer may have stopped anywhere in a UTF-8 character or record.
                            if (!lines.skipLine()) {
                                break;
                            }
                            skipped++;
                            offset = lines.position;
                            continue;
                        }
                        bytesRead += lines.position-offset;
                        add(cache, f.id, source, parser.parse(source, m, subagent));
                        offset = lines.position;
                        if (offset-checkpoint >= 8*1024*1024 && offset<f.size) {
                            save(cache, source, f, channel, offset, parser, false);
                            cache.finish(point, true);
                            cache.commit();
                            point = cache.begin();
                            checkpoint = offset;
                        }
                    }
                    save(cache, source, f, channel, offset, parser, true);
                }
            } else {
                if (work.prior != null) {
                    cache.remove(f.id);
                }
                if (f.path.toString().endsWith(".db")) {
                    NativeUsage.read(f.path, source, cache::check, e -> add(cache, f.id, source, e));
                } else if (f.path.toString().endsWith(".json")) {
                    readJson(cache, f, source);
                } else {
                    readCompressed(cache, f);
                }
                if (!stat(f.path).equals(f)) {
                    throw new IOException();
                }
                cache.save(f.id, source, new UsageCache.Cursor(f.identity, f.size, f.modified, f.size, "",
                        new UsageParser(), true, UsageCache.PRICING_VERSION));
            }
            success = true;
        } catch (CancellationException e) {
            throw e;
        } catch (SQLException e) {
            if (e.getErrorCode() == 11 || e.getErrorCode() == 26) {
                if (!f.path.toString().endsWith(".db")) {
                    throw e;
                }
            }
            progress.failed++;
        } catch (IOException | RuntimeException e) {
            progress.failed++;
        } finally {
            cache.finish(point, success);
            if (cancelled.getAsBoolean()) {
                cache.commit();
            }
        }
    }

    // DSH also writes concatenated zstd frames. Only for these archives use the
    // existing Node runtime's streaming codec, never a CLI or the chat daemon.
    private void readCompressed(UsageCache cache, FileInfo f) throws IOException, SQLException {
        String executable = node.get();
        if (executable == null || !Path.of(executable).isAbsolute() || !Files.isExecutable(Path.of(executable))) {
            throw new IOException();
        }
        String script = """
                const {pipeline} = require('node:stream');
                const decoder = require('node:zlib').createZstdDecompress();
                pipeline(process.stdin,decoder,process.stdout,error=>{if(error)process.exitCode=1});
                """;
        ProcessBuilder builder = new ProcessBuilder(executable,"-e", script);
        builder.environment().remove("NODE_OPTIONS");
        builder.environment().remove("NODE_PATH");
        builder.redirectInput(f.path.toFile()).redirectError(ProcessBuilder.Redirect.DISCARD);
        Process child = builder.start();
        try (JsonReader reader = new JsonReader(new InputStreamReader(child.getInputStream(), StandardCharsets.UTF_8))) {
            reader.setLenient(true); // A sequence of top-level JSON objects.
            UsageParser parser = new UsageParser();
            while (reader.peek() != JsonToken.END_DOCUMENT) {
                cache.check();
                add(cache, f.id, Source.DSH, parser.parse(Source.DSH, fields(reader), false));
            }
            if (child.waitFor() != 0) {
                throw new IOException();
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new CancellationException();
        } finally {
            child.destroyForcibly();
        }
    }

    private void readJson(UsageCache cache, FileInfo f, Source source) throws IOException, SQLException {
        UsageParser parser = new UsageParser();
        try (JsonReader r = new JsonReader(new InputStreamReader(Files.newInputStream(f.path, NOFOLLOW_LINKS), StandardCharsets.UTF_8))) {
            if (source == Source.OpenCode) {
                add(cache, f.id, source, parser.parse(source, fields(r), false));
                return;
            }
            r.beginObject();
            while (r.hasNext()) {
                if (!r.nextName().equals("messages")) {
                    r.skipValue();
                    continue;
                }
                r.beginArray();
                while (r.hasNext()) {
                    cache.check();
                    add(cache, f.id, source, parser.parse(source, fields(r), false));
                }
                r.endArray();
            }
            r.endObject();
        }
    }

    private void add(UsageCache cache, String file, Source source, Entry entry) throws SQLException {
        if (!cache.add(file, source, entry)) {
            skipped++;
        }
    }

    private void save(UsageCache cache, Source s, FileInfo f, FileChannel channel, long offset, UsageParser parser, boolean complete)
            throws IOException, SQLException {
        FileInfo after = stat(f.path);
        if (!after.identity.equals(f.identity) || after.size<f.size || after.size == f.size && !after.modified.equals(f.modified)) {
            throw new IOException();
        }
        cache.save(f.id, s, new UsageCache.Cursor(f.identity, f.size, f.modified, offset, signature(channel, offset),
                parser, complete, UsageCache.PRICING_VERSION));
    }

    // Sample the old prefix at both boundaries before accepting an append.
    private static String signature(FileChannel file, long offset) throws IOException {
        int size = (int)Math.min(4096, offset);
        ByteBuffer sample = ByteBuffer.allocate(size*2);
        for (long start : new long[]{0, offset-size}) {
            sample.limit(sample.position() + size);
            while (sample.hasRemaining()) {
                int n = file.read(sample, start);
                if (n <= 0) {
                    throw new EOFException();
                }
                start += n;
            }
        }
        return hash(Base64.getEncoder().encodeToString(sample.array()));
    }

    /** A bounded view ending at the next LF. No line-sized allocation, even for image attachments. */
    private static final class Lines extends InputStream {
        final FileChannel file;
        final UsageCache cache;
        final long end;
        final ByteBuffer block;
        long position;
        boolean terminated;

        Lines(FileChannel file, long end, UsageCache cache, ByteBuffer block) throws IOException {
            this.block = block;
            this.file = file;
            this.end = end;
            this.cache = cache;
            position = file.position();
            block.limit(0);
        }

        private boolean availableByte() throws IOException {
            if (position >= end) {
                return false;
            }
            if (!block.hasRemaining()) {
                cache.check();
                block.clear().limit((int)Math.min(block.capacity(), end-position));
                if (file.read(block) <= 0) {
                    throw new EOFException();
                }
                block.flip();
            }
            return true;
        }

        boolean next() throws IOException {
            terminated = false;
            while (availableByte()) {
                byte b = block.get(block.position());
                if (b != '\n' && b != '\r' && b != ' ' && b != '\t') {
                    return true;
                }
                block.get();
                position++;
            }
            return false;
        }

        /** Moves past the current line. False when it ends without LF, so a writer may still extend it. */
        boolean skipLine() throws IOException {
            while (!terminated && read() != -1) {
                // Discard the rest of the record.
            }
            return terminated;
        }

        @Override public int read(byte[] dest, int start, int length) throws IOException {
            if (length == 0) {
                return 0;
            }
            if (terminated || !availableByte()) {
                return -1;
            }
            int count = 0;
            while (count<length && block.hasRemaining()) {
                byte b = block.get();
                position++;
                dest[start + count++] = b;
                if (b == '\n') {
                    terminated = true;
                    break;
                }
            }
            return count;
        }

        @Override public int read() throws IOException {
            if (terminated || !availableByte()) {
                return -1;
            }
            byte b = block.get();
            position++;
            terminated = b == '\n';
            return b&255;
        }
    }
}
