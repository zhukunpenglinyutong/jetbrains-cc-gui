package com.github.claudecodegui.bridge;

import org.junit.Test;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

public class EnvironmentConfiguratorDevinTest {
    @Test
    public void forwardsStdinFlagToWslOnceAndPreservesExistingEntries() {
        Map<String, String> env = new HashMap<>(Map.of("DEVIN_USE_STDIN", "true", "WSLENV", "MY_PATH/p"));
        EnvironmentConfigurator.propagateWslEnv(env, false);
        assertEquals("MY_PATH/p", env.get("WSLENV"));
        EnvironmentConfigurator.propagateWslEnv(env, true);
        EnvironmentConfigurator.propagateWslEnv(env, true);
        List<String> keys = List.of(env.get("WSLENV").split(":"));
        assertTrue(keys.contains("MY_PATH/p"));
        assertEquals(1, keys.stream().filter("DEVIN_USE_STDIN"::equals).count());
    }
}
