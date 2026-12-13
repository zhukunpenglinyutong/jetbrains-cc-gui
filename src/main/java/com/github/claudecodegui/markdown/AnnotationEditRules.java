package com.github.claudecodegui.markdown;

import com.github.claudecodegui.markdown.MarkdownReviewService.EditImpact;
import com.intellij.openapi.util.text.StringUtil;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;

/** Document-local edit decisions. Marker ownership and mutations stay in the review service. */
final class AnnotationEditRules {
    private AnnotationEditRules() {}

    /** Trim common edges, so a whole-file save that only prepends text does not clear every review. */
    static int[] changedRange(int offset, CharSequence oldText, CharSequence newText) {
        int prefix = 0;
        while (prefix < oldText.length() && prefix < newText.length() && oldText.charAt(prefix) == newText.charAt(prefix)) {
            prefix++;
        }
        int oldEnd = oldText.length();
        int newEnd = newText.length();
        while (oldEnd > prefix && newEnd > prefix && oldText.charAt(oldEnd - 1) == newText.charAt(newEnd - 1)) {
            oldEnd--;
            newEnd--;
        }
        if (oldEnd == prefix && newEnd == prefix) {
            return null;
        }
        return new int[] {offset + prefix, offset + oldEnd};
    }

    static boolean overlaps(int[] range, int start, int end) {
        return range != null && (range[0] == range[1] ? range[0] > start && range[0] < end
                : range[0] < end && range[1] > start);
    }

    /** Whole-file rewrites can cover an unchanged review between two actual edits. */
    static boolean preservesSource(CharSequence oldText, CharSequence newText, String source) {
        if (source == null || source.isEmpty()) {
            return false;
        }
        String before = oldText.toString();
        String after = newText.toString();
        int oldMatch = before.indexOf(source);
        int newMatch = after.indexOf(source);
        // A reload hunk can span many lines: a short quote that changed lines inside it may be
        // another copy (a different "TODO"), so only a long quote may move between lines.
        return oldMatch >= 0 && newMatch >= 0 && before.indexOf(source, oldMatch + 1) < 0
                && after.indexOf(source, newMatch + 1) < 0
                && (source.length() >= AnnotationAnchorResolver.FRAGMENT_CHARS
                    || StringUtil.countNewLines(before.substring(0, oldMatch))
                        == StringUtil.countNewLines(after.substring(0, newMatch)));
    }

    /**
     * Classifies an edit against tracked positions: HIT when the edit overlapped an annotated
     * range, SHIFT when any tracked annotation starts at or after the edit point (it will
     * shift), otherwise NONE. Pure function for unit tests.
     */
    static EditImpact classifyImpact(List<Annotation> annotations, int editOffset, boolean hitAffected) {
        if (hitAffected) {
            return EditImpact.HIT;
        }
        for (Annotation item : annotations) {
            if (!item.sourceMissing && item.start >= editOffset) {
                return EditImpact.SHIFT;
            }
        }
        return EditImpact.NONE;
    }

    /** Pure filter for impact classification: offsets only compare within one document. */
    static List<Annotation> trackedOn(List<Annotation> annotations, Set<String> ids) {
        List<Annotation> result = new ArrayList<>();
        for (Annotation item : annotations) {
            if (ids.contains(item.id)) {
                result.add(item);
            }
        }
        return result;
    }
}
