package com.github.claudecodegui.handler.queue;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Clock;
import java.time.Duration;
import java.util.Base64;
import java.util.HashMap;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.BooleanSupplier;
import java.util.stream.Stream;

/** Host-owned snapshots. A page owns only its record, so an empty new page cannot overwrite recovery data. */
public final class QueueRecoveryStore {
    private static final long MAX_AGE = Duration.ofDays(7).toMillis();
    private static final long SWEEP_INTERVAL = Duration.ofHours(1).toMillis();
    private static final long MAX_ATTACHMENT_BYTES = 32L * 1024 * 1024;
    private static final long MAX_SESSION_BYTES = 256L * 1024 * 1024;
    private static final long MAX_CACHE_BYTES = 512L * 1024 * 1024;
    private static final long MAX_MANIFEST_BYTES = 8L * 1024 * 1024;
    private final Path root;
    private final Clock clock;
    private long nextSweepAt;
    private final Map<String, Lease> leases = new HashMap<>();
    private final Map<String, Long> retiredAt = new HashMap<>();
    private final Map<String, Set<String>> stagedBlobs = new HashMap<>();

    private record Lease(String key, BooleanSupplier alive) { }

    public QueueRecoveryStore(Path root) {
        this(root, Clock.systemUTC());
    }

    QueueRecoveryStore(Path root, Clock clock) {
        this.root = root.toAbsolutePath().normalize();
        this.clock = clock;
    }

    public static String sessionKey(String project, String provider, String sessionId) {
        return digest((project + "\0" + provider + "\0" + sessionId).getBytes(StandardCharsets.UTF_8));
    }

    public synchronized String bind(String key, BooleanSupplier alive) throws IOException {
        if (!alive.getAsBoolean()) {
            throw failure("STALE_BINDING");
        }
        String owner = UUID.randomUUID().toString();
        leases.put(owner, new Lease(key, alive));
        try {
            collectExpired();
            JsonObject document = read(key);
            prune(document);
            JsonObject record = new JsonObject();
            record.addProperty("revision", 0);
            record.addProperty("savedAt", clock.millis());
            record.add("items", new JsonArray());
            document.getAsJsonObject("owners").add(owner, record);
            save(key, document);
            sweepBlobsQuietly(key, document);
            return owner;
        } catch (IOException | RuntimeException error) {
            leases.remove(owner);
            throw error;
        }
    }

    public synchronized void release(String owner) {
        Lease lease = leases.remove(owner);
        stagedBlobs.remove(owner);
        if (lease != null) {
            retiredAt.put(owner, clock.millis());
            try {
                JsonObject document = read(lease.key());
                JsonObject owners = document.getAsJsonObject("owners");
                JsonObject record = owners.getAsJsonObject(owner);
                if (record != null) {
                    if (record.getAsJsonArray("items").isEmpty()) {
                        owners.remove(owner);
                    } else {
                        record.addProperty("savedAt", clock.millis());
                    }
                    save(lease.key(), document);
                    sweepBlobsQuietly(lease.key(), document);
                }
                retiredAt.remove(owner);
            } catch (IOException error) {
                // The last acknowledged snapshot remains available when a close-time timestamp cannot be updated.
            }
        }
    }

    public synchronized long revision(String key, String owner) throws IOException {
        requireLease(owner, key);
        return record(read(key), owner).get("revision").getAsLong();
    }

    public synchronized JsonArray currentItems(String key, String owner) throws IOException {
        requireLease(owner, key);
        return materialize(key, record(read(key), owner).getAsJsonArray("items"));
    }

    /** Upload one attachment before committing a lightweight queue manifest. Active uploads survive unrelated GC. */
    public synchronized String putAttachment(String key, String owner, JsonObject attachment) throws IOException {
        requireLease(owner, key);
        string(attachment, "id");
        string(attachment, "fileName");
        string(attachment, "mediaType");
        JsonObject stored = attachment.deepCopy();
        persistAttachmentData(key, stored);
        requireLease(owner, key);
        String hash = string(stored, "blob");
        stagedBlobs.computeIfAbsent(owner, ignored -> new HashSet<>()).add(hash);
        return hash;
    }

    /** Promote a window's provisional queue together with the candidates left by its previous pages. */
    public synchronized void migrate(String owner, String oldKey, String newKey, BooleanSupplier alive) throws IOException {
        requireLease(owner, oldKey);
        if (oldKey.equals(newKey)) {
            return;
        }
        JsonObject oldDocument = read(oldKey);
        prune(oldDocument);
        record(oldDocument, owner);
        JsonObject target = read(newKey);
        JsonObject previous = oldDocument.getAsJsonObject("owners");
        for (String source : List.copyOf(previous.keySet())) {
            if (!owner.equals(source) && isAlive(source)) {
                continue;
            }
            JsonObject record = previous.remove(source).getAsJsonObject();
            // Preserve each owner's revision and dispatch markers while copying the attachment bytes.
            record.add("items", externalize(newKey, materialize(oldKey, record.getAsJsonArray("items"))));
            target.getAsJsonObject("owners").add(source, record);
        }
        for (String hash : stagedBlobs.getOrDefault(owner, Set.of())) {
            Path source = blobPath(oldKey, hash);
            Path targetBlob = blobPath(newKey, hash);
            if (Files.isRegularFile(source, LinkOption.NOFOLLOW_LINKS) && !Files.exists(targetBlob, LinkOption.NOFOLLOW_LINKS)) {
                Files.createDirectories(targetBlob.getParent());
                atomicWrite(targetBlob, Files.readAllBytes(source));
            }
        }
        if (!alive.getAsBoolean()) {
            throw failure("STALE_BINDING");
        }
        save(newKey, target);
        leases.put(owner, new Lease(newKey, alive));
        try {
            save(oldKey, oldDocument);
            sweepBlobsQuietly(oldKey, oldDocument);
        } catch (IOException error) {
            // A stale provisional copy is isolated from history and expires independently of the committed target.
        }
    }

    public synchronized JsonArray candidates(String key, String owner) throws IOException {
        requireLease(owner, key);
        JsonObject document = read(key);
        String previous = document.toString();
        prune(document);
        if (!previous.equals(document.toString())) {
            save(key, document);
            sweepBlobsQuietly(key, document);
        }
        JsonArray result = new JsonArray();
        for (Map.Entry<String, JsonElement> entry : document.getAsJsonObject("owners").entrySet()) {
            if (isAlive(entry.getKey()) || entry.getKey().equals(owner)) {
                continue;
            }
            JsonObject record = entry.getValue().getAsJsonObject();
            if (record.getAsJsonArray("items").isEmpty()) {
                continue;
            }
            JsonObject candidate = new JsonObject();
            candidate.addProperty("owner", entry.getKey());
            candidate.add("revision", record.get("revision"));
            candidate.add("items", candidateItems(key, record.getAsJsonArray("items")));
            result.add(candidate);
        }
        return result;
    }

    /**
     * Mark only the last committed copy, even if another row cannot be uploaded.
     * Advance the revision even for a missing ID so a delayed snapshot cannot reintroduce it.
     */
    public synchronized void markDispatch(String key, String owner, long revision, String itemId) throws IOException {
        requireLease(owner, key);
        JsonObject document = read(key);
        JsonObject record = record(document, owner);
        if (revision <= record.get("revision").getAsLong()) {
            throw failure("STALE_REVISION");
        }
        // A replacement binding may dispatch before its first full snapshot succeeds.
        for (Map.Entry<String, JsonElement> entry : document.getAsJsonObject("owners").entrySet()) {
            if (!owner.equals(entry.getKey()) && isAlive(entry.getKey())) {
                continue;
            }
            for (JsonElement value : entry.getValue().getAsJsonObject().getAsJsonArray("items")) {
                JsonObject item = value.getAsJsonObject();
                if (string(item, "id").equals(itemId)) {
                    item.addProperty("dispatching", true);
                    break;
                }
            }
        }
        record.addProperty("revision", revision);
        record.addProperty("savedAt", clock.millis());
        requireLease(owner, key);
        save(key, document);
    }

    public synchronized void write(String key, String owner, long revision, JsonArray items) throws IOException {
        requireLease(owner, key);
        JsonObject document = read(key);
        JsonObject record = record(document, owner);
        sweepBlobsQuietly(key, document);
        if (revision <= record.get("revision").getAsLong()) {
            throw failure("STALE_REVISION");
        }
        JsonArray stored = externalize(key, items);
        requireLease(owner, key);
        removeRetiredCopies(document, owner, stored);
        record.add("items", stored);
        record.addProperty("revision", revision);
        record.addProperty("savedAt", clock.millis());
        prune(document);
        save(key, document);
        stagedBlobs.remove(owner);
        sweepBlobsQuietly(key, document);
    }

    /** Transfer only IDs taken over by this snapshot, in the same atomic manifest update. */
    private void removeRetiredCopies(JsonObject document, String owner, JsonArray items) throws IOException {
        Set<String> ids = new HashSet<>();
        for (JsonElement value : items) {
            ids.add(string(value.getAsJsonObject(), "id"));
        }
        if (ids.isEmpty()) {
            return;
        }
        for (Map.Entry<String, JsonElement> entry : document.getAsJsonObject("owners").entrySet()) {
            if (!owner.equals(entry.getKey()) && !isAlive(entry.getKey())) {
                JsonArray previous = entry.getValue().getAsJsonObject().getAsJsonArray("items");
                previous.asList().removeIf(item -> ids.contains(item.getAsJsonObject().get("id").getAsString()));
            }
        }
    }

    /** Merge and consume source items in one atomic manifest replacement. Uncertain or corrupt items remain recoverable. */
    public synchronized JsonArray restore(String key, String owner, long revision, JsonArray current,
                                         JsonArray sources, String itemId) throws IOException {
        return restore(key, owner, revision, current, sources, itemId, null);
    }

    /** Only consume rows the page included in its bulk selection. An individual retry names one ID. */
    public synchronized JsonArray restore(String key, String owner, long revision, JsonArray current,
                                         JsonArray sources, String itemId, JsonArray requestedIds) throws IOException {
        Set<String> requested = new HashSet<>();
        if (requestedIds != null) {
            for (JsonElement value : requestedIds) {
                if (!value.isJsonPrimitive() || !value.getAsJsonPrimitive().isString()) {
                    throw failure("INVALID_REQUEST");
                }
                requested.add(value.getAsString());
            }
        }
        requireLease(owner, key);
        JsonObject document = read(key);
        JsonObject target = record(document, owner);
        sweepBlobsQuietly(key, document);
        if (revision <= target.get("revision").getAsLong()) {
            throw failure("STALE_REVISION");
        }
        JsonArray merged = current.deepCopy();
        Set<String> ids = new HashSet<>();
        for (JsonElement value : merged) {
            ids.add(string(value.getAsJsonObject(), "id"));
        }
        Set<String> uniqueSources = new HashSet<>();
        for (JsonElement source : sources) {
            String sourceOwner = source.getAsString();
            if (!uniqueSources.add(sourceOwner) || sourceOwner.equals(owner) || isAlive(sourceOwner)) {
                throw failure("OWNER_ACTIVE");
            }
            JsonObject sourceRecord = document.getAsJsonObject("owners").getAsJsonObject(sourceOwner);
            if (sourceRecord == null) {
                continue;
            }
            JsonArray remaining = new JsonArray();
            for (JsonElement value : materialize(key, sourceRecord.getAsJsonArray("items"))) {
                JsonObject item = value.getAsJsonObject();
                boolean dispatching = item.has("dispatching") && item.get("dispatching").getAsBoolean();
                String id = string(item, "id");
                boolean selected = itemId == null
                        ? !dispatching && (requestedIds == null || requested.contains(id))
                        : itemId.equals(id);
                if (!selected || item.has("error")) {
                    remaining.add(value);
                    continue;
                }
                item.remove("dispatching");
                if (itemId != null || (item.has("status") && "steering".equals(string(item, "status")))) {
                    item.remove("status");
                    item.remove("steerReason");
                    item.remove("steerAttemptId");
                }
                if (ids.add(id)) {
                    merged.add(item);
                }
            }
            sourceRecord.add("items", externalize(key, remaining));
        }
        target.add("items", externalize(key, merged));
        target.addProperty("revision", revision);
        target.addProperty("savedAt", clock.millis());
        requireLease(owner, key);
        prune(document);
        save(key, document);
        stagedBlobs.remove(owner);
        sweepBlobsQuietly(key, document);
        return merged;
    }

    public synchronized void discard(String key, String owner, JsonArray sources, String itemId) throws IOException {
        requireLease(owner, key);
        JsonObject document = read(key);
        for (JsonElement source : sources) {
            String sourceOwner = source.getAsString();
            if (sourceOwner.equals(owner) || isAlive(sourceOwner)) {
                throw failure("OWNER_ACTIVE");
            }
            JsonObject record = document.getAsJsonObject("owners").getAsJsonObject(sourceOwner);
            if (record == null) {
                continue;
            }
            if (itemId == null) {
                document.getAsJsonObject("owners").remove(sourceOwner);
            } else {
                JsonArray remaining = new JsonArray();
                for (JsonElement value : record.getAsJsonArray("items")) {
                    if (!itemId.equals(string(value.getAsJsonObject(), "id"))) {
                        remaining.add(value);
                    }
                }
                record.add("items", remaining);
            }
        }
        requireLease(owner, key);
        save(key, document);
        sweepBlobsQuietly(key, document);
    }

    /** Called only after the history/storage layer confirms deletion. No frontend supplied disk paths are used. */
    public synchronized void clearSession(String key) throws IOException {
        JsonObject empty = new JsonObject();
        empty.addProperty("version", 1);
        empty.add("owners", new JsonObject());
        save(key, empty);
        for (Map.Entry<String, Lease> entry : new HashMap<>(leases).entrySet()) {
            if (entry.getValue().key().equals(key)) {
                leases.remove(entry.getKey());
                stagedBlobs.remove(entry.getKey());
            }
        }
        sweepBlobsQuietly(key, empty);
    }

    private void requireLease(String owner, String key) throws IOException {
        Lease lease = leases.get(owner);
        if (lease == null || !lease.key().equals(key) || !isAlive(owner)) {
            throw failure("STALE_BINDING");
        }
    }

    public synchronized boolean isAlive(String owner) {
        Lease lease = leases.get(owner);
        if (lease == null) {
            return false;
        }
        boolean alive;
        try {
            alive = lease.alive().getAsBoolean();
        } catch (RuntimeException error) {
            alive = false;
        }
        if (!alive) {
            leases.remove(owner);
            stagedBlobs.remove(owner);
            retiredAt.put(owner, clock.millis());
        }
        return alive;
    }

    private JsonObject read(String key) throws IOException {
        Path file = directory(key).resolve("manifest.json");
        if (!Files.exists(file, LinkOption.NOFOLLOW_LINKS)) {
            JsonObject document = new JsonObject();
            document.addProperty("version", 1);
            document.add("owners", new JsonObject());
            return document;
        }
        if (Files.isSymbolicLink(file) || Files.size(file) > MAX_MANIFEST_BYTES) {
            throw failure("INVALID_SNAPSHOT");
        }
        try {
            JsonObject document = JsonParser.parseString(Files.readString(file)).getAsJsonObject();
            if (document.get("version").getAsInt() != 1 || !document.get("owners").isJsonObject()) {
                throw failure("INVALID_SNAPSHOT");
            }
            for (JsonElement value : document.getAsJsonObject("owners").asMap().values()) {
                validateRecord(value.getAsJsonObject());
            }
            return document;
        } catch (RuntimeException error) {
            throw failure("INVALID_SNAPSHOT");
        }
    }

    // Validate the structure used by pruning and blob collection before
    // either can modify a partially readable manifest.
    private static void validateRecord(JsonObject record) throws IOException {
        for (String field : new String[]{"revision", "savedAt"}) {
            JsonElement value = record.get(field);
            if (value == null || !value.isJsonPrimitive() || !value.getAsJsonPrimitive().isNumber()) {
                throw failure("INVALID_SNAPSHOT");
            }
            value.getAsBigDecimal().longValueExact();
        }
        if (!record.has("items") || !record.get("items").isJsonArray()) {
            throw failure("INVALID_SNAPSHOT");
        }
        for (JsonElement value : record.getAsJsonArray("items")) {
            JsonObject item = value.getAsJsonObject();
            string(item, "id");
            JsonElement attachments = item.get("attachments");
            if (attachments != null && !attachments.isJsonNull()) {
                for (JsonElement attachment : attachments.getAsJsonArray()) {
                    string(attachment.getAsJsonObject(), "blob");
                }
            }
        }
    }

    private JsonObject record(JsonObject document, String owner) throws IOException {
        JsonObject record = document.getAsJsonObject("owners").getAsJsonObject(owner);
        if (record == null) {
            throw failure("STALE_BINDING");
        }
        return record;
    }

    private void save(String key, JsonObject document) throws IOException {
        byte[] bytes = document.toString().getBytes(StandardCharsets.UTF_8);
        if (bytes.length > MAX_MANIFEST_BYTES) {
            throw failure("QUEUE_QUOTA_EXCEEDED");
        }
        Path directory = directory(key);
        Files.createDirectories(directory);
        atomicWrite(directory.resolve("manifest.json"), bytes);
    }

    private void prune(JsonObject document) {
        JsonObject owners = document.getAsJsonObject("owners");
        for (String owner : new HashSet<>(owners.keySet())) {
            JsonObject record = owners.getAsJsonObject(owner);
            boolean active = isAlive(owner);
            if (!active && retiredAt.containsKey(owner)) {
                record.addProperty("savedAt", Math.max(record.get("savedAt").getAsLong(), retiredAt.get(owner)));
            }
            if (!active && (record.getAsJsonArray("items").isEmpty() || clock.millis() - record.get("savedAt").getAsLong() > MAX_AGE)) {
                owners.remove(owner);
                retiredAt.remove(owner);
            }
        }
    }

    private JsonArray externalize(String key, JsonArray items) throws IOException {
        if (items == null || items.size() > 256) {
            throw failure("INVALID_SNAPSHOT");
        }
        JsonArray result = items.deepCopy();
        Set<String> ids = new HashSet<>();
        for (JsonElement value : result) {
            JsonObject item = value.getAsJsonObject();
            if (!ids.add(string(item, "id")) || string(item, "content").length() > 4 * 1024 * 1024
                    || !item.has("queuedAt") || !item.get("queuedAt").isJsonPrimitive()
                    || !item.get("queuedAt").getAsJsonPrimitive().isNumber()
                    || !Double.isFinite(item.get("queuedAt").getAsDouble())) {
                throw failure("INVALID_SNAPSHOT");
            }
            validateStringMap(item, "quotes");
            validateStringMap(item, "fileReferences");
            validateStringMap(item, "draftFileReferences");
            validateFileSpans(item);
            if (item.has("draftContent") && string(item, "draftContent").length() > 4 * 1024 * 1024) {
                throw failure("INVALID_SNAPSHOT");
            }
            if (item.has("dispatching") && (!item.get("dispatching").isJsonPrimitive()
                    || !item.get("dispatching").getAsJsonPrimitive().isBoolean())) {
                throw failure("INVALID_SNAPSHOT");
            }
            if (!item.has("attachments") || item.get("attachments").isJsonNull()) {
                continue;
            }
            JsonArray attachments = item.getAsJsonArray("attachments");
            if (attachments.size() > 64) {
                throw failure("INVALID_SNAPSHOT");
            }
            Set<String> attachmentIds = new HashSet<>();
            for (JsonElement attachmentValue : attachments) {
                JsonObject attachment = attachmentValue.getAsJsonObject();
                if (!attachmentIds.add(string(attachment, "id"))) {
                    throw failure("INVALID_ATTACHMENT");
                }
                string(attachment, "fileName");
                string(attachment, "mediaType");
                if (!attachment.has("data")) {
                    if (attachment.has("blobHash")) {
                        String hash = string(attachment, "blobHash");
                        Path existing = blobPath(key, hash);
                        if (!Files.isRegularFile(existing, LinkOption.NOFOLLOW_LINKS) || Files.size(existing) > MAX_ATTACHMENT_BYTES
                                || !digest(Files.readAllBytes(existing)).equals(hash)) {
                            throw failure("INVALID_ATTACHMENT");
                        }
                        attachment.remove("blobHash");
                        attachment.addProperty("blob", hash);
                        attachment.addProperty("bytes", Files.size(existing));
                        continue;
                    }
                    if (!attachment.has("blob") || !attachment.has("bytes")) {
                        throw failure("INVALID_SNAPSHOT");
                    }
                    // Only previously stored descriptors reach this branch while retaining a corrupt candidate.
                    blobPath(key, string(attachment, "blob"));
                    continue;
                }
                persistAttachmentData(key, attachment);
            }
        }
        return result;
    }

    private void persistAttachmentData(String key, JsonObject attachment) throws IOException {
        String encoded = string(attachment, "data");
        if (encoded.length() > (MAX_ATTACHMENT_BYTES + 2) / 3 * 4) {
            throw failure("QUEUE_QUOTA_EXCEEDED");
        }
        byte[] data;
        try {
            data = Base64.getDecoder().decode(encoded);
        } catch (IllegalArgumentException error) {
            throw failure("INVALID_ATTACHMENT");
        }
        if (data.length > MAX_ATTACHMENT_BYTES) {
            throw failure("QUEUE_QUOTA_EXCEEDED");
        }
        String hash = digest(data);
        Path path = blobPath(key, hash);
        boolean exists = Files.exists(path, LinkOption.NOFOLLOW_LINKS);
        if (!exists) {
            if (diskUsage(directory(key)) + data.length > MAX_SESSION_BYTES || diskUsage(root) + data.length > MAX_CACHE_BYTES) {
                throw failure("QUEUE_QUOTA_EXCEEDED");
            }
            Files.createDirectories(path.getParent());
            atomicWrite(path, data);
        } else if (Files.size(path) != data.length || !digest(Files.readAllBytes(path)).equals(hash)) {
            atomicWrite(path, data);
        }
        attachment.remove("data");
        attachment.addProperty("blob", hash);
        attachment.addProperty("bytes", data.length);
    }

    private JsonArray materialize(String key, JsonArray items) {
        JsonArray result = items.deepCopy();
        for (JsonElement value : result) {
            JsonObject item = value.getAsJsonObject();
            item.remove("error");
            if (!item.has("attachments") || item.get("attachments").isJsonNull()) {
                continue;
            }
            for (JsonElement attachmentValue : item.getAsJsonArray("attachments")) {
                JsonObject attachment = attachmentValue.getAsJsonObject();
                try {
                    String hash = string(attachment, "blob");
                    Path path = blobPath(key, hash);
                    if (Files.size(path) > MAX_ATTACHMENT_BYTES) {
                        throw failure("INVALID_ATTACHMENT");
                    }
                    byte[] bytes = Files.readAllBytes(path);
                    if (bytes.length != attachment.get("bytes").getAsLong() || !digest(bytes).equals(hash)) {
                        throw failure("INVALID_ATTACHMENT");
                    }
                    attachment.addProperty("data", Base64.getEncoder().encodeToString(bytes));
                    attachment.remove("blob");
                    attachment.remove("bytes");
                } catch (IOException | RuntimeException error) {
                    item.addProperty("error", "INVALID_ATTACHMENT");
                }
            }
        }
        return result;
    }

    private JsonArray candidateItems(String key, JsonArray items) {
        JsonArray result = items.deepCopy();
        for (JsonElement value : result) {
            JsonObject item = value.getAsJsonObject();
            if (!item.has("attachments") || !item.get("attachments").isJsonArray()) {
                continue;
            }
            for (JsonElement attachmentValue : item.getAsJsonArray("attachments")) {
                JsonObject attachment = attachmentValue.getAsJsonObject();
                try {
                    Path path = blobPath(key, string(attachment, "blob"));
                    if (!Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS) || Files.size(path) != attachment.get("bytes").getAsLong()) {
                        item.addProperty("error", "INVALID_ATTACHMENT");
                    }
                } catch (IOException | RuntimeException error) {
                    item.addProperty("error", "INVALID_ATTACHMENT");
                }
                attachment.remove("blob");
                attachment.remove("data");
            }
        }
        return result;
    }

    private void sweepBlobs(String key, JsonObject document) throws IOException {
        Set<String> referenced = new HashSet<>();
        for (Map.Entry<String, Lease> entry : new HashMap<>(leases).entrySet()) {
            if (entry.getValue().key().equals(key) && isAlive(entry.getKey())) {
                referenced.addAll(stagedBlobs.getOrDefault(entry.getKey(), Set.of()));
            }
        }
        for (JsonElement record : document.getAsJsonObject("owners").asMap().values()) {
            for (JsonElement value : record.getAsJsonObject().getAsJsonArray("items")) {
                JsonObject item = value.getAsJsonObject();
                if (item.has("attachments") && item.get("attachments").isJsonArray()) {
                    for (JsonElement attachment : item.getAsJsonArray("attachments")) {
                        referenced.add(string(attachment.getAsJsonObject(), "blob"));
                    }
                }
            }
        }
        Path blobs = directory(key).resolve("blobs");
        if (!Files.isDirectory(blobs, LinkOption.NOFOLLOW_LINKS)) {
            return;
        }
        try (Stream<Path> paths = Files.list(blobs)) {
            for (Path path : paths.toList()) {
                if (!referenced.contains(path.getFileName().toString())) {
                    Files.deleteIfExists(path);
                }
            }
        }
    }

    private void sweepBlobsQuietly(String key, JsonObject document) {
        try {
            sweepBlobs(key, document);
            if (document.getAsJsonObject("owners").size() == 0) {
                Path directory = directory(key);
                // Only remove known files and empty directories, never an unexpected entry.
                Files.deleteIfExists(directory.resolve("blobs"));
                Files.deleteIfExists(directory.resolve("manifest.json"));
                Files.deleteIfExists(directory);
            }
        } catch (IOException error) {
            // Cleanup may be retried later; a committed manifest must still receive its success acknowledgement.
        }
    }

    private void collectExpired() throws IOException {
        // The bound session is always pruned separately. Amortize the scan
        // of other projects instead of repeating it on every tab switch.
        long now = clock.millis();
        if (now < nextSweepAt) {
            return;
        }
        nextSweepAt = now + SWEEP_INTERVAL;
        if (!Files.isDirectory(root, LinkOption.NOFOLLOW_LINKS)) {
            return;
        }
        try (Stream<Path> paths = Files.list(root)) {
            for (Path path : paths.filter(value -> Files.isDirectory(value, LinkOption.NOFOLLOW_LINKS)).toList()) {
                String key = path.getFileName().toString();
                if (!key.matches("[a-f0-9]{64}")) {
                    continue;
                }
                try {
                    JsonObject document = read(key);
                    String previous = document.toString();
                    prune(document);
                    if (!previous.equals(document.toString())) {
                        save(key, document);
                    }
                    sweepBlobsQuietly(key, document);
                } catch (IOException error) {
                    // A damaged unrelated cache must not prevent another session from backing up.
                }
            }
        }
    }

    private Path directory(String key) throws IOException {
        if (key == null || !key.matches("[a-f0-9]{64}")) {
            throw failure("INVALID_SNAPSHOT");
        }
        Path directory = root.resolve(key);
        if (Files.isSymbolicLink(root) || Files.isSymbolicLink(directory) || Files.isSymbolicLink(directory.resolve("blobs"))) {
            throw failure("INVALID_SNAPSHOT");
        }
        return directory;
    }

    private Path blobPath(String key, String hash) throws IOException {
        if (!hash.matches("[a-f0-9]{64}")) {
            throw failure("INVALID_ATTACHMENT");
        }
        Path path = directory(key).resolve("blobs").resolve(hash);
        if (Files.isSymbolicLink(path)) {
            throw failure("INVALID_ATTACHMENT");
        }
        return path;
    }

    private static long diskUsage(Path directory) throws IOException {
        if (!Files.isDirectory(directory, LinkOption.NOFOLLOW_LINKS)) {
            return 0;
        }
        try (Stream<Path> paths = Files.walk(directory)) {
            long total = 0;
            for (Path path : paths.filter(value -> Files.isRegularFile(value, LinkOption.NOFOLLOW_LINKS)).toList()) {
                total += Files.size(path);
            }
            return total;
        }
    }

    private static void atomicWrite(Path target, byte[] bytes) throws IOException {
        Path temporary = Files.createTempFile(target.getParent(), ".queue-", ".tmp");
        try {
            Files.write(temporary, bytes);
            try {
                Files.move(temporary, target, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            } catch (AtomicMoveNotSupportedException error) {
                throw failure("ATOMIC_WRITE_UNAVAILABLE");
            }
        } finally {
            Files.deleteIfExists(temporary);
        }
    }

    private static String string(JsonObject object, String name) throws IOException {
        JsonElement value = object.get(name);
        if (value == null || !value.isJsonPrimitive() || !value.getAsJsonPrimitive().isString()) {
            throw failure("INVALID_SNAPSHOT");
        }
        return value.getAsString();
    }

    private static void validateFileSpans(JsonObject item) throws IOException {
        if (!item.has("draftFileSpans")) {
            return;
        }
        if (!item.get("draftFileSpans").isJsonArray()) {
            throw failure("INVALID_SNAPSHOT");
        }
        String draft = string(item, item.has("draftContent") ? "draftContent" : "content");
        int end = 0;
        for (JsonElement element : item.getAsJsonArray("draftFileSpans")) {
            if (!element.isJsonObject()) {
                throw failure("INVALID_SNAPSHOT");
            }
            JsonObject span = element.getAsJsonObject();
            String label = string(span, "displayPath");
            String target = string(span, "absolutePath");
            JsonElement offset = span.get("offset");
            if (label.isEmpty() || target.isEmpty() || offset == null
                    || !offset.isJsonPrimitive() || !offset.getAsJsonPrimitive().isNumber()) {
                throw failure("INVALID_SNAPSHOT");
            }
            double start = offset.getAsDouble();
            if (start < end || start > draft.length() || start != (int) start || !draft.startsWith("@" + label, (int) start)) {
                throw failure("INVALID_SNAPSHOT");
            }
            end = (int) start + 1 + label.length();
        }
    }

    private static void validateStringMap(JsonObject item, String name) throws IOException {
        if (!item.has(name)) {
            return;
        }
        if (!item.get(name).isJsonObject()) {
            throw failure("INVALID_SNAPSHOT");
        }
        for (String key : item.getAsJsonObject(name).keySet()) {
            string(item.getAsJsonObject(name), key);
        }
    }

    private static String digest(byte[] bytes) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        }
    }

    private static IOException failure(String code) {
        return new IOException(code);
    }
}
