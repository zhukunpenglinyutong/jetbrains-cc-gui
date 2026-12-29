package com.github.claudecodegui.bridge;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class ProcessErrorMarkerTest {

    @Test
    public void preservesMultilineMessageWhitespaceAndEscapes() {
        assertEquals("  CLI failed\r\n\n  Details at C:\\cli\\log\n",
                ProcessErrorMarker.decodePayload(" {\"error\":\"  CLI failed\\r\\n\\n  Details at C:\\\\cli\\\\log\\n\"}").message());
    }

    @Test
    public void keepsLegacyAndUnrecognizedPayloadsReadable() {
        assertEquals("CLI failed", ProcessErrorMarker.decodePayload(" CLI failed ").message());
        assertEquals("{could not read config", ProcessErrorMarker.decodePayload("{could not read config").message());
        assertEquals("{\"error\":null}", ProcessErrorMarker.decodePayload("{\"error\":null}").message());
    }

    @Test
    public void readsStructuredCancellationFlag() {
        assertTrue(ProcessErrorMarker.decodePayload("{\"error\":\"Stopped\",\"cancelled\":true}").cancelled());
        assertFalse(ProcessErrorMarker.decodePayload("{\"error\":\"Failed\",\"cancelled\":\"true\"}").cancelled());
        assertFalse(ProcessErrorMarker.decodePayload("Stopped").cancelled());
    }
}
