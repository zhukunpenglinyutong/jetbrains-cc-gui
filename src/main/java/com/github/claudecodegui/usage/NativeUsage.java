package com.github.claudecodegui.usage;

import com.google.gson.stream.JsonReader;

import java.io.IOException;
import java.io.StringReader;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.sql.*;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;

import static com.github.claudecodegui.usage.UsageParser.*;

/** Read-only, one row at a time. No CLI subprocess, database copy or user configuration access. */
final class NativeUsage {
    interface Sink { void accept(Entry entry) throws SQLException; }

    // Like the other readers, use the absolute path rather than Path.toUri(): a WSL UNC home
    // would become file://wsl.localhost/..., which SQLite rejects. Escape only URI delimiters.
    static String url(String absolutePath) {
        return "jdbc:sqlite:file:" + absolutePath.replace("%", "%25").replace("?", "%3f").replace("#", "%23") + "?mode=ro";
    }

    static void read(Path path, Source source, Runnable check, Sink sink) throws SQLException, IOException {
        String url = url(path.toAbsolutePath().toString());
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
            Set<String> tables = new HashSet<>();
            try (ResultSet list = st.executeQuery("SELECT name FROM sqlite_master WHERE type='table'")) {
                while (list.next()) {
                    tables.add(list.getString(1));
                }
            }
            if (source == Source.OpenCode) {
                UsageParser parser = new UsageParser();
                try (ResultSet rows = st.executeQuery(openCodeQuery(tables))) {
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
                readGenerations(path, db, st, tables, check, sink);
            }
        }
    }

    private static String openCodeQuery(Set<String> tables) {
        if (tables.contains("session_message")) {
            boolean sessions = tables.contains("session_v2");
            return """
                    SELECT m.id, m.time_created, json_object('role',m.type,'modelID',m.data->>'$.model.id',
                      'tokens',m.data->'tokens','cwd',%s)
                    FROM session_message m %s WHERE m.type IN ('user','assistant')
                    """.formatted(sessions ? "s.directory" : "m.data->>'$.path.cwd'",
                    sessions ? "LEFT JOIN session_v2 s ON s.id=m.session_id" : "");
        }
        return """
                SELECT id, time_created, json_object('role',data->>'role','modelID',data->>'modelID',
                  'tokens',data->'tokens','cwd',data->>'$.path.cwd') FROM message
                """;
    }

    // Field numbers adapted from TokenTracker antigravity-usage.js and antigravity-native.js.
    private static void readGenerations(Path path, Connection db, Statement st, Set<String> tables, Runnable check, Sink sink)
            throws SQLException, IOException {
        boolean steps = tables.contains("steps");
        boolean generations = tables.contains("gen_metadata");
        if (!steps && !generations) {
            throw new IOException();
        }
        String project = "";
        if (tables.contains("trajectory_metadata_blob")) {
            try (ResultSet rs = st.executeQuery("SELECT data FROM trajectory_metadata_blob WHERE length(data)<=1048576 LIMIT 1")) {
                if (rs.next()) {
                    String uri = Proto.wrap(rs.getBytes(1)).field(1).field(1).text();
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
                    String role = rows.getString(3);
                    boolean user = "14".equals(role) || "user".equals(role);
                    if (!user && generations) {
                        continue;
                    }
                    Proto metadata = Proto.wrap(rows.getBytes(2));
                    Tokens t = user ? Tokens.ZERO : tokens(metadata.field(9));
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
             PreparedStatement chunk = db.prepareStatement("SELECT substr(data,?,?) FROM gen_metadata WHERE idx=?");
             ResultSet rows = st.executeQuery("SELECT idx,length(data),substr(data,1," + WINDOW_SIZE + ") FROM gen_metadata")) {
            while (rows.next()) {
                check.run();
                long index = rows.getLong(1);
                byte[] first = rows.getBytes(3);
                if (first == null) {
                    throw new IOException();
                }
                chunk.setLong(3, index);
                Proto chat = new Proto(new Window(first, chunk, check), 0, 0, rows.getInt(2)).field(1);
                // Walk the chat once so each lookup does not reread the entire prompt.
                Proto stats = null;
                Proto timing = null;
                Proto modelId = null;
                String lastStep = null;
                for (int pos = chat.start; pos < chat.end; ) {
                    Proto field = chat.next(pos);
                    pos = field.end;
                    switch (field.key) {
                        case 4 -> stats = field;
                        case 9 -> timing = field;
                        case 19 -> modelId = field;
                        case 20 -> {
                            if (step != null && "last_step_index".equals(field.field(1).text())) {
                                lastStep = field.field(2).text();
                            }
                        }
                    }
                }
                if (stats == null) {
                    continue;
                }
                Tokens tokens = tokens(stats);
                if (tokens.total() == 0) {
                    continue;
                }
                long seconds = timing == null ? 0 : timing.field(4).number(1);
                if (seconds == 0 && step != null) {
                    if (lastStep != null) {
                        index = Long.parseLong(lastStep) + 1;
                    }
                    step.setLong(1, index);
                    try (ResultSet result = step.executeQuery()) {
                        if (result.next()) {
                            seconds = stepTime(Proto.wrap(result.getBytes(1)));
                        }
                    }
                }
                String id = stats.field(11).text();
                if (id.isEmpty()) {
                    id = path.getFileName() + ":" + rows.getLong(1);
                }
                String model = modelId == null ? "" : model(modelId.text());
                sink.accept(new Entry(hash("Antigravity:" + id), seconds*1000, model, project, tokens, false, tokens.reasoning()>0 || stats.number(10)>0));
            }
        }
    }

    private static long stepTime(Proto metadata) throws IOException, SQLException {
        long seconds = metadata.field(1).number(1);
        return seconds == 0 ? metadata.field(32).number(1) : seconds;
    }

    private static Tokens tokens(Proto stats) throws IOException, SQLException {
        long reasoning = stats.number(9);
        long output = Math.max(stats.number(3), stats.number(10) + reasoning);
        return new Tokens(stats.number(2), output-reasoning, stats.number(5), stats.number(4), reasoning);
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

    // The JDBC driver materializes BLOBs even for getBinaryStream. Fetch only the
    // windows containing protobuf headers and usage fields, skipping chat content.
    private static final int WINDOW_SIZE = 1024 * 1024;

    private static final class Window {
        private final PreparedStatement chunk;
        private final Runnable check;
        private ByteBuffer buffer;
        private int offset;

        Window(byte[] first, PreparedStatement chunk, Runnable check) {
            this.buffer = ByteBuffer.wrap(first);
            this.chunk = chunk;
            this.check = check;
        }

        ByteBuffer read(int start, int count) throws SQLException, IOException {
            if (start < offset || start - offset + count > buffer.limit()) {
                if (chunk == null) {
                    throw new IOException();
                }
                check.run();
                chunk.setInt(1, start + 1); // SQLite substr uses one-based offsets.
                chunk.setInt(2, WINDOW_SIZE);
                try (ResultSet result = chunk.executeQuery()) {
                    if (!result.next()) {
                        throw new IOException();
                    }
                    byte[] bytes = result.getBytes(1);
                    if (bytes == null || bytes.length < count) {
                        throw new IOException();
                    }
                    buffer = ByteBuffer.wrap(bytes);
                    offset = start;
                }
            }
            return buffer.slice(start - offset, count);
        }
    }

    // Keep absolute byte ranges so a nested message can span multiple windows.
    private record Proto(Window data, int key, int start, int end) {
        static Proto wrap(byte[] raw) {
            return new Proto(new Window(raw, null, null), 0, 0, raw.length);
        }

        Proto field(int fieldNumber) throws IOException, SQLException {
            for (int pos = start; pos < end; ) {
                Proto field = next(pos);
                if (field.key == fieldNumber) {
                    return field;
                }
                pos = field.end;
            }
            return new Proto(data, fieldNumber, end, end);
        }

        Proto next(int pos) throws IOException, SQLException {
            // At most two varints (tag and length or value) are needed to skip a field.
            ByteBuffer header = data.read(pos, Math.min(20, end - pos));
            long tag = varint(header);
            int value = pos + header.position();
            switch ((int)(tag & 7)) {
                case 0 -> {
                    varint(header);
                    pos += header.position();
                }
                case 1 -> pos = value + 8;
                case 5 -> pos = value + 4;
                case 2 -> {
                    long size = varint(header);
                    value = pos + header.position();
                    if (size < 0 || size > end - value) {
                        throw new IOException();
                    }
                    pos = value + (int)size;
                }
                default -> throw new IOException();
            }
            if (pos > end) {
                throw new IOException();
            }
            return new Proto(data, (int)(tag >>> 3), value, pos);
        }

        String text() throws IOException, SQLException {
            int length = end - start;
            return length == 0 || length > 256 ? "" : StandardCharsets.UTF_8.decode(data.read(start, length)).toString();
        }

        long number(int key) throws IOException, SQLException {
            Proto value = field(key);
            return value.start == value.end ? 0 : Math.max(0, varint(data.read(value.start, Math.min(10, value.end - value.start))));
        }
    }
}
