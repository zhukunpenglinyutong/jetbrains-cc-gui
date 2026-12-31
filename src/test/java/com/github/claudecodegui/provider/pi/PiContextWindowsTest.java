package com.github.claudecodegui.provider.pi;

import com.github.claudecodegui.handler.provider.ModelProviderHandler;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

/** The model id -> context window registry filled from the PI model list. */
public class PiContextWindowsTest {

    private static JsonObject payload(String json) {
        return JsonParser.parseString(json.replace('\'', '"')).getAsJsonObject();
    }

    @Before
    public void setUp() {
        PiContextWindows.reset();
    }

    @After
    public void tearDown() {
        PiContextWindows.reset();
    }

    /** Keeps only entries with a numeric positive window. */
    @Test
    public void updateKeepsOnlyModelsWithAPositiveWindow() {
        PiContextWindows.update(payload("{'success':true,'models':["
                + "{'id':'strata/a','contextWindow':131100},"
                + "{'id':'strata/zero','contextWindow':0},"
                + "{'id':'strata/negative','contextWindow':-1},"
                + "{'id':'strata/text','contextWindow':'9'},"
                + "{'id':'strata/none'}]}"));
        assertEquals(Integer.valueOf(131_100), PiContextWindows.resolve("strata/a"));
        assertNull(PiContextWindows.resolve("strata/zero"));
        assertNull(PiContextWindows.resolve("strata/negative"));
        assertNull(PiContextWindows.resolve("strata/text"));
        assertNull(PiContextWindows.resolve("strata/none"));
        assertNull(PiContextWindows.resolve(null));
    }

    /** Failed or empty payloads keep the previous registry instead of clearing it. */
    @Test
    public void unusablePayloadsKeepThePreviousRegistry() {
        PiContextWindows.update(payload("{'models':[{'id':'a/m','contextWindow':1000}]}"));
        PiContextWindows.update(payload("{'success':false,'error':'pi not found','models':[]}"));
        PiContextWindows.update(payload("{'success':false,'models':[{'id':'a/m','contextWindow':5}]}"));
        PiContextWindows.update(payload("{'success':true,'models':[{'id':'auto','label':'PI Auto'}]}"));
        PiContextWindows.update(payload("{'success':true}"));
        PiContextWindows.update(null);
        assertEquals(Integer.valueOf(1000), PiContextWindows.resolve("a/m"));
    }

    /** A usable payload replaces the previous registry instead of merging into it. */
    @Test
    public void aGoodPayloadReplacesTheRegistry() {
        PiContextWindows.update(payload("{'models':[{'id':'a/old','contextWindow':1000}]}"));
        PiContextWindows.update(payload("{'models':[{'id':'a/new','contextWindow':2000}]}"));
        assertNull(PiContextWindows.resolve("a/old"));
        assertEquals(Integer.valueOf(2000), PiContextWindows.resolve("a/new"));
    }

    /** Provider limit resolution reads the PI registry. */
    @Test
    public void piContextLimitComesFromTheRegistry() {
        PiContextWindows.update(payload(
                "{'models':[{'id':'strata/qwen4-35b-a3b-ud-iq4_xs','contextWindow':131100}]}"));
        assertEquals(131_100,
                ModelProviderHandler.getModelContextLimit("pi", "strata/qwen4-35b-a3b-ud-iq4_xs"));
    }
}
