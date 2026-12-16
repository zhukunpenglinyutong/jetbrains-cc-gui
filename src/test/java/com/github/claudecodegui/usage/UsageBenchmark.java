package com.github.claudecodegui.usage;

import java.nio.file.*;
import java.util.Comparator;

/** Manual benchmark with synthetic logs. Run standalone to bound and measure the JVM separately from the IDE. */
public final class UsageBenchmark {
    public static void main(String[] args) throws Exception {
        Path home = Files.createTempDirectory("usage-bench");
        try {
            Path logs = Files.createDirectories(home.resolve("projects/app"));
            var roots = new UsageScan.Roots(home.resolve("cache"),home,home,home,home,home);
            String row = """
                {"type":"assistant","timestamp":"2026-01-02T10:00:00Z","message":{"id":"%d","model":"claude-sonnet-4-6","usage":{"input_tokens":100,"output_tokens":20},"content":"%s"}}
                """;
            for (int i=0;i<5000;i++) Files.writeString(logs.resolve(i+".jsonl"),row.formatted(i,""));
            Path large = logs.resolve("large.jsonl");
            try (var writer = Files.newBufferedWriter(large)) {
                String text = "x".repeat(8192);
                for (int i=5000;i<38000;i++) writer.write(row.formatted(i,text));
            }
            System.out.println("Large log bytes: "+Files.size(large));
            for (String phase : new String[]{"initial","unchanged","append","unchanged"}) {
                if (phase.equals("append")) Files.writeString(large,row.formatted(38000,""),StandardOpenOption.APPEND);
                long start = System.nanoTime();
                int[] events = {0};
                UsageScan scan = new UsageScan(roots,()->false,u->{
                    if (u.phase().equals("error")) throw new AssertionError();
                    if (u.phase().equals("cached")) System.out.printf("cached in %.1f ms, ",(System.nanoTime()-start)/1e6);
                    events[0]++;
                });
                scan.run(null,Long.MAX_VALUE);
                System.out.printf("%s %.1f ms, %d parsed, %d line bytes, %d messages%n",
                        phase,(System.nanoTime()-start)/1e6,scan.parsed,scan.bytesRead,events[0]);
            }
            System.out.println("Cache bytes: "+Files.size(roots.directory().resolve("usage-v1.db")));
        } finally {
            try (var paths = Files.walk(home)) {
                for (Path p : paths.sorted(Comparator.reverseOrder()).toList()) Files.delete(p);
            }
        }
    }
}
