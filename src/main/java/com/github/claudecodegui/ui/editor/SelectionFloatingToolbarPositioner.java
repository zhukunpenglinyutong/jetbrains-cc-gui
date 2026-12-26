package com.github.claudecodegui.ui.editor;

import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

import java.awt.Dimension;
import java.awt.Point;
import java.awt.Rectangle;

/**
 * Computes the screen-safe editor coordinate for the selection floating toolbar.
 * Prefers placing the toolbar directly below the selection anchor, stacks below
 * an overlapping floating toolbar (such as the native IDE code toolbar) when
 * room allows, falls back to adjacent/above positions, and returns null when
 * no safe position exists in the visible viewport.
 */
final class SelectionFloatingToolbarPositioner {

    private SelectionFloatingToolbarPositioner() {
    }

    /**
     * Calculates the top-left coordinate (in editor content component coordinates)
     * for the floating toolbar popup without an obstacle.
     */
    static @Nullable Point calculatePosition(
            int selectionTopY,
            int selectionBottomY,
            int anchorX,
            @NotNull Rectangle visibleArea,
            @NotNull Dimension toolbarSize,
            int verticalGap,
            int viewportMargin
    ) {
        return calculatePosition(
                selectionTopY,
                selectionBottomY,
                anchorX,
                visibleArea,
                toolbarSize,
                verticalGap,
                viewportMargin,
                null,
                0
        );
    }

    /**
     * Calculates the top-left coordinate (in editor content component coordinates)
     * for the floating toolbar popup, stacking below {@code obstacle} first when overlapping.
     *
     * @param selectionTopY    Y coordinate of the top edge of the selection's first line
     * @param selectionBottomY Y coordinate of the bottom edge of the selection's last line
     * @param anchorX          preferred horizontal X coordinate near the selected code
     * @param visibleArea      currently visible rectangle of the editor content component
     * @param toolbarSize      preferred size of the toolbar popup
     * @param verticalGap      vertical spacing between selection edge and toolbar
     * @param viewportMargin   minimum inset from the visible editor edges
     * @param obstacle         bounds of an existing floating toolbar in editor coordinates, or null
     * @param obstacleGap      minimum gap to maintain between this toolbar and {@code obstacle}
     * @return top-left point for showing the popup, or null if it should stay hidden
     */
    static @Nullable Point calculatePosition(
            int selectionTopY,
            int selectionBottomY,
            int anchorX,
            @NotNull Rectangle visibleArea,
            @NotNull Dimension toolbarSize,
            int verticalGap,
            int viewportMargin,
            @Nullable Rectangle obstacle,
            int obstacleGap
    ) {
        Rectangle available = new Rectangle(visibleArea);
        available.grow(-viewportMargin, -viewportMargin);
        if (selectionBottomY <= visibleArea.y || selectionTopY >= visibleArea.y + visibleArea.height
                || toolbarSize.width > available.width || toolbarSize.height > available.height) {
            return null;
        }

        int below = selectionBottomY + verticalGap;
        int above = selectionTopY - verticalGap - toolbarSize.height;
        int x = Math.max(available.x, Math.min(anchorX, available.x + available.width - toolbarSize.width));
        Rectangle blocked = new Rectangle();
        if (obstacle != null && !obstacle.isEmpty()) {
            blocked.setBounds(obstacle);
            blocked.grow(obstacleGap, obstacleGap);
        }

        // Keep the entire selected row band clear, including when the IDE toolbar is above it.
        Point[] candidates = blocked.isEmpty()
                ? new Point[]{new Point(x, below), new Point(x, above)}
                : new Point[]{
                    new Point(x, below),
                    new Point(x, blocked.y + blocked.height),
                    new Point(blocked.x + blocked.width, below),
                    new Point(x, above),
                    new Point(x, blocked.y - toolbarSize.height),
                    new Point(blocked.x + blocked.width, above),
                    new Point(blocked.x - toolbarSize.width, below),
                    new Point(blocked.x - toolbarSize.width, above)
                };
        for (Point candidate : candidates) {
            Rectangle bounds = new Rectangle(candidate, toolbarSize);
            if ((candidate.y >= below || candidate.y <= above)
                    && available.contains(bounds) && !blocked.intersects(bounds)) {
                return candidate;
            }
        }
        return null;
    }
}
