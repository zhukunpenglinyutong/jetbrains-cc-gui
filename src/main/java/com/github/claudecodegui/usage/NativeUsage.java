package com.github.claudecodegui.usage;

import com.google.gson.stream.JsonReader;

import java.io.IOException;
import java.io.StringReader;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.sql.*;
import java.util.Map;
import java.util.HashSet;

import static com.github.claudecodegui.usage.UsageParser.*;

/** Read-only, one row at a time. No CLI subprocess, database copy or user configuration access. */
final class NativeUsage {
    interface Sink { void accept(Entry entry) throws SQLException; }

    static void read(Path path, Source source, Runnable check, Sink sink) throws SQLException, IOException {
        String url = "jdbc:sqlite:" + path.toUri().toASCIIString() + "?mode=ro";
        // Immutable avoids creating sidecars on closed databases. Never ignore a live WAL.
        Path wal = Path.of(path + "-wal");
        Path shm = Path.of(path + "-shm");
        if (Files.isSymbolicLink(wal) || Files.isSymbolicLink(shm)) {
            throw new IOException();
        }
        if (Files.notExists(wal)) {
            url += "&immutable=1";
        } else if (Files.notExists(shm)) {
            throw new IOException();
        }
        try (Connection db = DriverManager.getConnection(url); Statement st = db.createStatement()) {
            st.execute("PRAGMA query_only=ON");
            st.execute("PRAGMA busy_timeout=100");
            if (source == Source.OpenCode) {
                UsageParser parser = new UsageParser();
                String sql = """
                    SELECT id, time_created, json_object('role',data->>'role','modelID',data->>'modelID',
                      'tokens',data->'tokens','cwd',data->>'$.path.cwd') FROM message
                    """;
                try (ResultSet rows = st.executeQuery(sql)) {
                    while (rows.next()) {
                        check.run();
                        Map<String, String> m = fields(new JsonReader(new StringReader(rows.getString(3))));
                        m.put("id", rows.getString(1));
                        m.put("timestamp", rows.getString(2));
                        parser.currentModel = parser.currentProject = "";
                        sink.accept(parser.parse(source, m, false));
                    }
                }
            } else {
                readGenerations(path, db, st, check, sink);
            }
        }
    }

    // Field numbers adapted from TokenTracker antigravity-usage.js and antigravity-native.js.
    private static void readGenerations(Path path, Connection db, Statement st, Runnable check, Sink sink)
            throws SQLException, IOException {
        var tables = new HashSet<String>();
        try (ResultSet list = st.executeQuery("SELECT name FROM sqlite_master WHERE type='table'")) {
            while (list.next()) {
                tables.add(list.getString(1));
            }
        }
        boolean steps = tables.contains("steps");
        boolean generations = tables.contains("gen_metadata");
        if (!steps && !generations) {
            throw new IOException();
        }
        String project = "";
        if (tables.contains("trajectory_metadata_blob")) {
            try (ResultSet rs = st.executeQuery("SELECT data FROM trajectory_metadata_blob WHERE length(data)<=1048576 LIMIT 1")) {
                if (rs.next()) {
                    String uri = string(bytes(ByteBuffer.wrap(rs.getBytes(1)), 1), 1);
                    if (uri.startsWith("file:")) {
                        project = project(java.net.URI.create(uri).getPath());
                    }
                }
            }
        }
        if (steps) {
            boolean hasType = false;
            try (ResultSet columns = st.executeQuery("PRAGMA table_info(steps)")) {
                while (columns.next()) {
                    if ("step_type".equals(columns.getString("name"))) {
                        hasType = true;
                    }
                }
            }
            String query = "SELECT idx,metadata," + (hasType?"step_type":"NULL") + " FROM steps WHERE length(metadata)<=8388608";
            try (ResultSet rows = st.executeQuery(query)) {
                while (rows.next()) {
                    check.run();
                    ByteBuffer metadata = ByteBuffer.wrap(rows.getBytes(2));
                    String role = rows.getString(3);
                    boolean user = "14".equals(role) || "user".equals(role);
                    if (!user && generations) {
                        continue;
                    }
                    Tokens t = user ? Tokens.ZERO : tokens(bytes(metadata, 9));
                    if (!user && t.total() == 0) {
                        continue;
                    }
                    long seconds = stepTime(metadata);
                    if (seconds == 0 && user) {
                        continue;
                    }
                    String id = path.getFileName() + ":step:" + rows.getLong(1);
                    sink.accept(new Entry(hash("Antigravity:" + id), seconds*1000,"", project, t, user, user || t.reasoning()>0));
                }
            }
        }
        if (!generations) {
            return;
        }
        try (PreparedStatement step = steps ? db.prepareStatement("SELECT metadata FROM steps WHERE idx=? AND length(metadata)<=8388608") : null;
             ResultSet rows = st.executeQuery("SELECT idx, CASE WHEN length(data)<=8388608 THEN data END FROM gen_metadata")) {
            while (rows.next()) {
                check.run();
                byte[] raw = rows.getBytes(2);
                if (raw == null) {
                    throw new IOException();
                }
                ByteBuffer chat = bytes(ByteBuffer.wrap(raw), 1);
                ByteBuffer stats = bytes(chat, 4);
                if (!stats.hasRemaining()) {
                    continue;
                }
                Tokens tokens = tokens(stats);
                if (tokens.total() == 0) {
                    continue;
                }
                long seconds = number(bytes(bytes(chat, 9), 4), 1);
                if (seconds == 0 && step != null) {
                    long index = rows.getLong(1);
                    ByteBuffer fields = chat.duplicate();
                    while (fields.hasRemaining()) {
                        ByteBuffer pair = find(fields, 20);
                        if (pair == null) {
                            break;
                        }
                        if ("last_step_index".equals(string(pair, 1))) {
                            index = Long.parseLong(string(pair, 2)) + 1;
                        }
                    }
                    step.setLong(1, index);
                    try (ResultSet result = step.executeQuery()) {
                        if (result.next()) {
                            ByteBuffer metadata = ByteBuffer.wrap(result.getBytes(1));
                            seconds = stepTime(metadata);
                        }
                    }
                }
                String id = string(stats, 11);
                if (id.isEmpty()) {
                    id = path.getFileName() + ":" + rows.getLong(1);
                }
                sink.accept(new Entry(hash("Antigravity:" + id), seconds*1000, model(string(chat, 19)), project, tokens, false, tokens.reasoning()>0 || number(stats, 10)>0));
            }
        }
    }

    private static long stepTime(ByteBuffer metadata) throws IOException {
        long seconds = number(bytes(metadata, 1), 1);
        return seconds == 0 ? number(bytes(metadata, 32), 1) : seconds;
    }

    private static Tokens tokens(ByteBuffer stats) throws IOException {
        long reasoning = number(stats, 9);
        long output = Math.max(number(stats, 3), number(stats, 10) + reasoning);
        return new Tokens(number(stats, 2), output-reasoning, number(stats, 5), number(stats, 4), reasoning);
    }

    private static long varint(ByteBuffer b) throws IOException {
        long result = 0;
        for (int shift = 0; shift<64 && b.hasRemaining(); shift += 7) {
            int next = b.get() & 255;
            result |= (long)(next & 127) << shift;
            if (next < 128) {
                return result;
            }
        }
        throw new IOException();
    }

    private static ByteBuffer find(ByteBuffer b, int key) throws IOException {
        while (b.hasRemaining()) {
            long tag = varint(b);
            int start = b.position();
            switch ((int)(tag & 7)) {
                case 0 -> varint(b);
                case 1 -> b.position(start + 8);
                case 5 -> b.position(start + 4);
                case 2 -> {
                    int size = Math.toIntExact(varint(b));
                    start = b.position();
                    if (size < 0 || size > b.remaining()) {
                        throw new IOException();
                    }
                    b.position(start + size);
                }
                default -> throw new IOException();
            }
            if ((tag >>> 3) == key) {
                return b.slice(start, b.position()-start);
            }
        }
        return null;
    }
    private static ByteBuffer bytes(ByteBuffer b, int key) throws IOException {
        ByteBuffer value = find(b.duplicate(), key);
        return value == null ? ByteBuffer.allocate(0) : value;
    }
    private static String string(ByteBuffer b, int key) throws IOException {
        ByteBuffer value = bytes(b, key);
        return value.remaining() > 256 ? "" : StandardCharsets.UTF_8.decode(value).toString();
    }
    private static long number(ByteBuffer b, int key) throws IOException {
        ByteBuffer value = bytes(b, key);
        return value.hasRemaining() ? Math.max(0, varint(value)) : 0;
    }
}
