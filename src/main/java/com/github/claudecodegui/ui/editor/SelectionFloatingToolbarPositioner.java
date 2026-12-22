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
 * room allows, falls back to adjacent/above positions, and always clamps within
 * the visible editor viewport.
 */
final class SelectionFloatingToolbarPositioner {

    private SelectionFloatingToolbarPositioner() {
    }

    /**
     * Calculates the top-left coordinate (in editor content component coordinates)
     * for the floating toolbar popup without an obstacle.
     */
    static @NotNull Point calculatePosition(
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
     * @return top-left point for showing the popup in editor content coordinates
     */
    static @NotNull Point calculatePosition(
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
        int minX = visibleArea.x + viewportMargin;
        int maxX = Math.max(minX, visibleArea.x + visibleArea.width - toolbarSize.width - viewportMargin);
        int minY = visibleArea.y + viewportMargin;
        int maxY = Math.max(minY, visibleArea.y + visibleArea.height - toolbarSize.height - viewportMargin);

        int belowY = selectionBottomY + verticalGap;
        int aboveY = selectionTopY - verticalGap - toolbarSize.height;
        int baseX = clamp(anchorX, minX, maxX);

        boolean fitsBelow = belowY >= minY && belowY <= maxY;
        boolean fitsAbove = aboveY >= minY && aboveY <= maxY;

        Point fallback = fitsBelow
                ? new Point(baseX, belowY)
                : (fitsAbove ? new Point(baseX, aboveY) : new Point(maxX, maxY));

        if (obstacle == null || obstacle.width <= 0 || obstacle.height <= 0) {
            return fallback;
        }

        Rectangle paddedObstacle = new Rectangle(
                obstacle.x - obstacleGap,
                obstacle.y - obstacleGap,
                obstacle.width + obstacleGap * 2,
                obstacle.height + obstacleGap * 2
        );

        // Prefer stacking directly below the overlapping toolbar, then right/above/left fallbacks.
        Point[] candidates = new Point[]{
                new Point(baseX, belowY),
                new Point(baseX, obstacle.y + obstacle.height + obstacleGap),
                new Point(obstacle.x + obstacle.width + obstacleGap, belowY),
                new Point(baseX, aboveY),
                new Point(obstacle.x + obstacle.width + obstacleGap, aboveY),
                new Point(obstacle.x - toolbarSize.width - obstacleGap, belowY),
                new Point(obstacle.x - toolbarSize.width - obstacleGap, aboveY),
                new Point(baseX, obstacle.y - toolbarSize.height - obstacleGap),
                new Point(maxX, maxY),
                new Point(maxX, minY)
        };

        for (Point candidate : candidates) {
            if (isValidCandidate(candidate, minX, maxX, minY, maxY, toolbarSize, paddedObstacle)) {
                return candidate;
            }
        }

        return fallback;
    }

    private static boolean isValidCandidate(
            @NotNull Point candidate,
            int minX,
            int maxX,
            int minY,
            int maxY,
            @NotNull Dimension toolbarSize,
            @NotNull Rectangle paddedObstacle
    ) {
        if (candidate.x < minX || candidate.x > maxX || candidate.y < minY || candidate.y > maxY) {
            return false;
        }
        Rectangle rect = new Rectangle(candidate.x, candidate.y, toolbarSize.width, toolbarSize.height);
        return !rect.intersects(paddedObstacle);
    }

    private static int clamp(int value, int min, int max) {
        if (value < min) {
            return min;
        }
        if (value > max) {
            return max;
        }
        return value;
    }
}
