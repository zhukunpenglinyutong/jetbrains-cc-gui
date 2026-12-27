package com.github.claudecodegui.handler.history;

import org.junit.Test;

import java.util.List;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class CodexExecSourceOrderTest {
    private static final String CALL = "tools.read_file({path:'demo.txt'})";

    @Test
    public void ignoresQuotedExitTextAndCommentsBeforeAReachableCall() {
        for (String prefix : List.of(
                "const msg = 'exit()'; ",
                "const msg = \"if (ok)\"; ",
                "/* exit(); */ ",
                "// exit()\n",
                "if (ok) { notify('done'); } ",
                "const before = (x) => { return x; }; ")) {
            assertTrue(prefix, reaches(prefix + CALL));
        }
    }

    @Test
    public void skipsQuotesCommentsAndUnexecutedFunctionBodies() {
        for (String script : List.of(
                "\"" + CALL + "\"",
                "`" + CALL + "`",
                "/* " + CALL + " */",
                "// " + CALL,
                "function later() { " + CALL + " }",
                "const later = () => " + CALL)) {
            assertFalse(script, reaches(script));
        }
    }

    @Test
    public void rejectsConditionalCallsAndCallsAfterAnExit() {
        for (String prefix : List.of(
                "if (condition) ",
                "while (condition) ",
                "condition && ",
                "condition || ",
                "exit(); ",
                "exit /* comment */ (); ")) {
            assertFalse(prefix, reaches(prefix + CALL));
        }
    }

    private static boolean reaches(String script) {
        return CodexExecLiteralReader.reachesCallInSourceOrder(script, script.indexOf(CALL));
    }
}
