package com.github.claudecodegui.markdown;

import com.github.claudecodegui.markdown.MarkdownReviewService.EditImpact;
import org.junit.Test;

import java.util.List;
import java.util.Set;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class AnnotationEditRulesTest {
    private static boolean affectsRange(int offset, CharSequence oldText, CharSequence newText, int start, int end) {
        return AnnotationEditRules.overlaps(AnnotationEditRules.changedRange(offset, oldText, newText), start, end);
    }

    @Test
    public void trimsWholeFileRewritesAndKeepsBoundaryOrUnrelatedEdits() {
        assertFalse(affectsRange(0, "before target after", "header before target after", 7, 13));
        assertFalse(affectsRange(7, "", "prefix ", 7, 13));
        assertFalse(affectsRange(13, "", " suffix", 7, 13));
        assertFalse(affectsRange(7, "target", "target", 7, 13));
        assertTrue(affectsRange(8, "", "x", 7, 13));
        assertTrue(affectsRange(7, "target", "fixed", 7, 13));
        assertTrue(affectsRange(0, "before target after", "before fixed after", 7, 13));
        assertTrue(affectsRange(0, "before target after", "", 7, 13));
    }

    @Test
    public void distinguishesUnchangedSourceBetweenWholeFileEditsFromChangedOrDuplicateText() {
        assertTrue(AnnotationEditRules.preservesSource("before target after", "BEFORE target AFTER", "target"));
        assertFalse(AnnotationEditRules.preservesSource("target", "fixed", "target"));
        assertFalse(AnnotationEditRules.preservesSource("target target", "fixed target", "target"));
        assertFalse(AnnotationEditRules.preservesSource("target", "target target", "target"));
    }

    @Test
    public void movingAUniqueQuoteAcrossLinesRequiresTheFullFragmentLength() {
        String shortQuote = "x".repeat(AnnotationAnchorResolver.FRAGMENT_CHARS - 1);
        String fullQuote = shortQuote + "y";
        assertFalse(AnnotationEditRules.preservesSource(shortQuote, "header\n" + shortQuote, shortQuote));
        assertTrue(AnnotationEditRules.preservesSource(fullQuote, "header\n" + fullQuote, fullQuote));
        assertFalse(AnnotationEditRules.preservesSource(fullQuote, fullQuote + "\n" + fullQuote, fullQuote));
    }

    @Test
    public void classifiesEditImpactAgainstTrackedPositions() {
        Annotation before = new Annotation();
        before.start = 5;
        Annotation after = new Annotation();
        after.start = 50;
        List<Annotation> annotations = List.of(before, after);
        assertEquals(EditImpact.NONE,
                AnnotationEditRules.classifyImpact(annotations, 60, false));
        assertEquals(EditImpact.SHIFT,
                AnnotationEditRules.classifyImpact(annotations, 30, false));
        assertEquals(EditImpact.HIT,
                AnnotationEditRules.classifyImpact(annotations, 30, true));
        assertEquals(EditImpact.NONE,
                AnnotationEditRules.classifyImpact(List.of(), 0, false));
        after.sourceMissing = true;
        assertEquals(EditImpact.NONE,
                AnnotationEditRules.classifyImpact(annotations, 30, false));
    }

    @Test
    public void impactClassificationOnlySeesAnnotationsTrackedOnTheEditedDocument() {
        Annotation own = new Annotation();
        own.id = "own";
        own.start = 5;
        Annotation other = new Annotation();
        other.id = "other";
        other.start = 150;
        List<Annotation> all = List.of(own, other);
        // The edit at 100 is past this document's annotation; the other file's
        // larger offset must not turn it into a SHIFT fan-out.
        assertEquals(EditImpact.NONE,
                AnnotationEditRules.classifyImpact(AnnotationEditRules.trackedOn(all, Set.of("own")), 100, false));
        assertEquals(EditImpact.SHIFT,
                AnnotationEditRules.classifyImpact(AnnotationEditRules.trackedOn(all, Set.of("other")), 100, false));
    }
}
