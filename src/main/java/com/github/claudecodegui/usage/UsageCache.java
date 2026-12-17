package com.github.claudecodegui.usage;

import com.google.gson.*;
import org.sqlite.ProgressHandler;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.sql.*;
import java.time.*;
import java.util.*;
import java.util.function.*;

import static com.github.claudecodegui.usage.UsageParser.*;

/** Private cache. A transaction owns both a parser checkpoint and its contributions.
 * The published hourly report stays intact during interrupted scans. */
final class UsageCache implements AutoCloseable {
    static final Gson JSON = new Gson();
    private static final Set<String> TIME_PRICED = Set.of("deepseek-v4-flash","deepseek-v4.1-flash","deepseek-flash","deepseek-v4-pro");
    private static final Set<String> LONG_CONTEXT = Set.of("gpt-5.6-sol","gpt-6-astra","gpt-6-sol","gpt-6.1-sol",
            "gpt-6.1-terra","gpt-6.2-astra","gpt-6.2-sol","gpt-6.3-astra","gpt-6.3-astra-healthcare",
            "gpt-6.1-terra-healthcare","gpt-6-luna-healthcare");
    private static final JsonObject PRICES = prices();
    private final Connection db;
    private final PreparedStatement put;
    private final BooleanSupplier cancelled;
    boolean dirty;

    record Cursor(String identity, long size, String modified, long offset, String signature, UsageParser state, boolean complete) {}

    static UsageCache open(Path path, BooleanSupplier cancelled) throws SQLException, IOException {
        if (Files.isSymbolicLink(path)) {
            throw new IOException();
        }
        try {
            return new UsageCache(path, cancelled);
        } catch (SQLException e) {
            // Only recover SQLITE_CORRUPT / NOTADB. Never discard a locked or inaccessible cache.
            if (e.getErrorCode() != 11 && e.getErrorCode() != 26) {
                throw e;
            }
            reset(path);
            return new UsageCache(path, cancelled);
        }
    }

    static void reset(Path path) throws IOException {
        for (String suffix : List.of("","-journal","-wal","-shm")) {
            Files.deleteIfExists(Path.of(path + suffix));
        }
    }

    private UsageCache(Path path, BooleanSupplier cancelled) throws SQLException {
        this.cancelled = cancelled;
        db = DriverManager.getConnection("jdbc:sqlite:" + path.toAbsolutePath());
        try (Statement sql = db.createStatement()) {
            sql.execute("PRAGMA cache_size=-2048");
            sql.execute("PRAGMA synchronous=NORMAL");
            sql.execute("PRAGMA trusted_schema=OFF");
            sql.execute("CREATE TABLE IF NOT EXISTS files(file TEXT PRIMARY KEY, source TEXT, cursor TEXT)");
            // The hashed identity and per-file subtotal allow deletion of one copy
            // without dropping the surviving copy or parsing its file again.
            sql.execute("""
                CREATE TABLE IF NOT EXISTS contributions(
                    file TEXT, identity TEXT, source TEXT, hour TEXT, model TEXT, project TEXT,
                    input INTEGER, output INTEGER, cache INTEGER, reasoning INTEGER, usd REAL, chats INTEGER, known INTEGER,
                    PRIMARY KEY(file,identity)) WITHOUT ROWID
                """);
            sql.execute("CREATE INDEX IF NOT EXISTS dedup ON contributions(identity)");
            sql.execute("CREATE TABLE IF NOT EXISTS snapshot(batch TEXT)");
            sql.execute("CREATE TABLE IF NOT EXISTS status(updated INTEGER, dirty INTEGER)");
            sql.execute("INSERT INTO status SELECT 0,0 WHERE NOT EXISTS(SELECT 1 FROM status)");
            try (ResultSet rs = sql.executeQuery("SELECT dirty FROM status")) {
                dirty = rs.next() && rs.getInt(1) != 0;
            }
            db.setAutoCommit(false);
            ProgressHandler.setHandler(db, 10000, new ProgressHandler() {
                protected int progress() { return cancelled.getAsBoolean() ? 1 : 0; }
            });
            put = db.prepareStatement("INSERT INTO contributions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(file,identity) DO UPDATE SET "
 + "input=excluded.input, output=excluded.output, cache=excluded.cache, reasoning=excluded.reasoning, "
 + "known=excluded.known, usd=excluded.usd, model=excluded.model WHERE excluded.input+excluded.output+excluded.cache+excluded.reasoning "
 + ">= input+output+cache+reasoning");
        } catch (SQLException e) {
            db.close();
            throw e;
        }
    }

    Map<String, Cursor> load(Source source) throws SQLException {
        Map<String, Cursor> files = new HashMap<>();
        try (PreparedStatement q = db.prepareStatement("SELECT file,cursor FROM files WHERE source=?")) {
            q.setString(1, source.name());
            try (ResultSet rows = q.executeQuery()) {
                while (rows.next()) {
                    check();
                    files.put(rows.getString(1), JSON.fromJson(rows.getString(2), Cursor.class));
                }
            }
        }
        return files;
    }

    /** False when the record has no usable timestamp and was skipped. */
    boolean add(String file, Source source, Entry e) throws SQLException {
        if (e == null) {
            return true;
        }
        if (e.time() < 1577836800000L || e.time() > System.currentTimeMillis() + 86400000L) {
            return false;
        }
        Tokens t = e.tokens();
        ZonedDateTime date = Instant.ofEpochMilli(e.time()).atZone(ZoneId.systemDefault());
        put.setString(1, file);
        put.setString(2, e.key());
        put.setString(3, source.name());
        put.setString(4, date.toLocalDate() + "T" + date.getHour());
        put.setString(5, e.model());
        put.setString(6, e.project());
        put.setLong(7, t.input());
        put.setLong(8, t.output());
        put.setLong(9, t.read() + t.write());
        put.setLong(10, t.reasoning());
        put.setObject(11, cost(e.model(), t, date.withZoneSameInstant(ZoneOffset.UTC).getHour()));
        put.setInt(12, e.chat()?1:0);
        put.setInt(13, e.reasoningKnown()?1:0);
        put.executeUpdate();
        return true;
    }

    void remove(String file) throws SQLException {
        update("DELETE FROM contributions WHERE file=?", file);
        update("DELETE FROM files WHERE file=?", file);
        mark();
    }

    void save(String file, Source source, Cursor c) throws SQLException {
        update("INSERT OR REPLACE INTO files VALUES(?,?,?)", file, source.name(), JSON.toJson(c));
        mark();
    }

    private void mark() throws SQLException {
        if (!dirty) {
            update("UPDATE status SET dirty=1");
        }
        dirty = true;
    }

    private void update(String sql, Object... args) throws SQLException {
        try (PreparedStatement q = db.prepareStatement(sql)) {
            for (int i = 0;i<args.length;i++) {
                q.setObject(i + 1, args[i]);
            }
            q.executeUpdate();
        }
    }

    void check() {
        if (cancelled.getAsBoolean()) {
            throw new java.util.concurrent.CancellationException();
        }
    }

    void commit() throws SQLException {
        if (dirty) {
            update("UPDATE status SET dirty=1");
        }
        db.commit();
    }
    Savepoint begin() throws SQLException { return db.setSavepoint(); }
    void finish(Savepoint sp, boolean success) throws SQLException {
        if (!success) {
            db.rollback(sp);
        }
        db.releaseSavepoint(sp);
    }

    long snapshot(Consumer<JsonArray> sink) throws SQLException {
        long updated;
        try (Statement st = db.createStatement(); ResultSet rows = st.executeQuery("SELECT updated FROM status")) {
            updated = rows.next() ? rows.getLong(1) : 0;
        }
        if (updated != 0) {
            try (Statement st = db.createStatement(); ResultSet rows = st.executeQuery("SELECT batch FROM snapshot")) {
                boolean empty = true;
                while (rows.next()) {
                    empty = false;
                    check();
                    sink.accept(JsonParser.parseString(rows.getString(1)).getAsJsonArray());
                }
                if (empty) {
                    sink.accept(new JsonArray());
                }
            }
        }
        return updated;
    }

    void publish(long now) throws SQLException {
        if (dirty) {
            update("DELETE FROM snapshot");
            String sql = """
                SELECT source,hour,model,project,sum(input),sum(output),sum(cache),sum(reasoning),
                       CASE WHEN count(usd)=count(*) THEN sum(usd) END,sum(chats),min(known)
                FROM (SELECT *,max(input+output+cache+reasoning) FROM contributions GROUP BY identity)
                GROUP BY source,hour,model,project ORDER BY hour
                """;
            try (Statement st = db.createStatement(); ResultSet rs = st.executeQuery(sql)) {
                JsonArray batch = new JsonArray();
                while (rs.next()) {
                    check();
                    JsonArray row = new JsonArray();
                    for (int i = 1;i <= 4;i++) {
                        row.add(rs.getString(i));
                    }
                    for (int i = 5;i <= 11;i++) {
                        row.add((Number)rs.getObject(i));
                    }
                    batch.add(row);
                    if (batch.size() == 256) {
                        update("INSERT INTO snapshot VALUES(?)", batch.toString());
                        batch = new JsonArray();
                    }
                }
                if (!batch.isEmpty()) {
                    update("INSERT INTO snapshot VALUES(?)", batch.toString());
                }
            }
        }
        update("UPDATE status SET updated=?,dirty=0", now);
        db.commit();
    }

    private static JsonObject prices() {
        // Offline subset of TokenTracker pricing/curated-overrides.json (MIT) and unit prices from its LiteLLM seed-snapshot.json.
        // USD per million: uncached input, output, cache read, cache creation.
        try (InputStream in = UsageCache.class.getResourceAsStream("/usage/prices.json")) {
            return JsonParser.parseReader(new InputStreamReader(Objects.requireNonNull(in), StandardCharsets.UTF_8)).getAsJsonObject();
        } catch (IOException e) { throw new UncheckedIOException(e); }
    }

    static Double cost(String model, Tokens t, int utcHour) {
        if (t.total() == 0) {
            return 0d;
        }
        String key = model.replaceFirst("-\\d{8}$","");
        JsonArray p = PRICES.getAsJsonArray(key);
        if (p == null) {
            return null;
        }
        long[] counts = {t.input(), t.output() + t.reasoning(), t.read(), t.write()};
        boolean premium = t.input() + t.read() + t.write()>272000 && LONG_CONTEXT.contains(key);
        double sum = 0;
        for (int i = 0;i<counts.length;i++) {
            if (counts[i] == 0) {
                continue;
            }
            if (p.get(i).isJsonNull()) {
                return null;
            }
            sum += p.get(i).getAsDouble()*counts[i]*(premium ? (i == 1 ? 1.5 : 2) : 1);
        }
        if (TIME_PRICED.contains(key) && !(utcHour >= 1 && utcHour<4 || utcHour >= 6 && utcHour<10)) {
            sum *= .5;
        }
        return sum/1_000_000;
    }

    public void close() throws SQLException {
        try (db; put) {
            ProgressHandler.clearHandler(db);
            db.rollback();
        }
    }
}
