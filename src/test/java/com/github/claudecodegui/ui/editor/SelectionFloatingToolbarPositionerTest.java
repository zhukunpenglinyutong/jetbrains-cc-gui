package com.github.claudecodegui.ui.editor;

import com.intellij.openapi.editor.Document;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.editor.LogicalPosition;
import org.junit.Assert;
import org.junit.Test;

import java.awt.Dimension;
import java.awt.Point;
import java.awt.Rectangle;
import java.lang.reflect.Proxy;

public class SelectionFloatingToolbarPositionerTest {

    @Test
    public void placesToolbarAtBottomRightOfSelectionWhenRoomExists() {
        Rectangle visibleArea = new Rectangle(0, 0, 1000, 600);
        Dimension toolbarSize = new Dimension(280, 34);

        Point point = SelectionFloatingToolbarPositioner.calculatePosition(
                60, 140, 500, visibleArea, toolbarSize, 6, 8
        );

        Assert.assertEquals(new Point(500, 146), point);
    }

    @Test
    public void clampsHorizontallyInsideRightViewportEdge() {
        Rectangle visibleArea = new Rectangle(0, 0, 1000, 600);
        Dimension toolbarSize = new Dimension(280, 34);

        Point point = SelectionFloatingToolbarPositioner.calculatePosition(
                60, 140, 920, visibleArea, toolbarSize, 6, 8
        );

        Assert.assertEquals(new Point(712, 146), point);
    }

    @Test
    public void clampsHorizontallyInsideLeftViewportEdgeWhenScrolled() {
        Rectangle visibleArea = new Rectangle(200, 100, 1000, 600);
        Dimension toolbarSize = new Dimension(280, 34);

        Point point = SelectionFloatingToolbarPositioner.calculatePosition(
                160, 240, 120, visibleArea, toolbarSize, 6, 8
        );

        Assert.assertEquals(new Point(208, 246), point);
    }

    @Test
    public void flipsAboveSelectionWhenNotEnoughSpaceBelow() {
        Rectangle visibleArea = new Rectangle(0, 0, 1000, 600);
        Dimension toolbarSize = new Dimension(280, 34);

        Point point = SelectionFloatingToolbarPositioner.calculatePosition(
                540, 580, 420, visibleArea, toolbarSize, 6, 8
        );

        Assert.assertEquals(new Point(420, 500), point);
    }

    @Test
    public void hidesWhenSelectionSpansEntireViewport() {
        Rectangle visibleArea = new Rectangle(100, 500, 900, 600);
        Dimension toolbarSize = new Dimension(280, 34);

        Point point = SelectionFloatingToolbarPositioner.calculatePosition(
                100, 2000, 300, visibleArea, toolbarSize, 6, 8
        );

        Assert.assertNull(point);
    }

    @Test
    public void skipsOffscreenSelectionsAndPanesTooSmallForTheToolbar() {
        Dimension toolbar = new Dimension(340, 34);
        Assert.assertNull(SelectionFloatingToolbarPositioner.calculatePosition(
                100, 124, 110, new Rectangle(0, 500, 1000, 600), toolbar, 6, 8));
        Assert.assertNull(SelectionFloatingToolbarPositioner.calculatePosition(
                700, 724, 110, new Rectangle(0, 0, 1000, 600), toolbar, 6, 8));
        Assert.assertNull(SelectionFloatingToolbarPositioner.calculatePosition(
                100, 124, 110, new Rectangle(0, 0, 240, 600), toolbar, 6, 8));
    }

    @Test
    public void stacksAboveBothToolbarsWhenNativeToolbarIsAboveBottomSelection() {
        Point point = SelectionFloatingToolbarPositioner.calculatePosition(
                540, 580, 110, new Rectangle(0, 0, 1000, 600), new Dimension(340, 34),
                6, 8, new Rectangle(110, 504, 130, 30), 6);
        Assert.assertEquals(new Point(110, 464), point);
    }

    @Test
    public void skipsRatherThanOverlappingNativeToolbarWhenNoRoomRemains() {
        Assert.assertNull(SelectionFloatingToolbarPositioner.calculatePosition(
                8, 28, 55, new Rectangle(0, 0, 460, 100), new Dimension(340, 34),
                6, 8, new Rectangle(20, 32, 120, 30), 6));
    }

    @Test
    public void resolvesEffectiveEndOffsetToPreviousLineEndWhenEndingAtColumnZero() {
        Document document = createLineDocument(new int[]{0, 20, 45});
        Editor editor = createLogicalPositionEditor(offset -> {
            if (offset == 45) {
                return new LogicalPosition(2, 0);
            }
            return new LogicalPosition(1, 5);
        });

        int effectiveEnd = SelectionFloatingToolbarController.resolveEffectiveEndOffset(editor, document, 5, 45);
        Assert.assertEquals(44, effectiveEnd);
    }

    @Test
    public void preservesEndOffsetWhenMultiLineSelectionEndsMidLine() {
        Document document = createLineDocument(new int[]{0, 20, 45});
        Editor editor = createLogicalPositionEditor(offset -> new LogicalPosition(2, 6));

        int effectiveEnd = SelectionFloatingToolbarController.resolveEffectiveEndOffset(editor, document, 5, 51);
        Assert.assertEquals(51, effectiveEnd);
    }

    @Test
    public void stacksBelowNativeToolbarWhenPreferredPositionOverlaps() {
        Rectangle visibleArea = new Rectangle(0, 0, 1000, 600);
        Dimension toolbarSize = new Dimension(340, 34);
        Rectangle nativeToolbar = new Rectangle(20, 126, 120, 30);

        Point point = SelectionFloatingToolbarPositioner.calculatePosition(
                100, 124, 110, visibleArea, toolbarSize, 6, 8, nativeToolbar, 6
        );

        Assert.assertEquals(new Point(110, 162), point);
    }

    @Test
    public void shiftsRightOfNativeToolbarWhenStackingBelowDoesNotFit() {
        Rectangle visibleArea = new Rectangle(0, 0, 1000, 180);
        Dimension toolbarSize = new Dimension(340, 34);
        Rectangle nativeToolbar = new Rectangle(20, 126, 120, 30);

        Point point = SelectionFloatingToolbarPositioner.calculatePosition(
                100, 124, 110, visibleArea, toolbarSize, 6, 8, nativeToolbar, 6
        );

        Assert.assertEquals(new Point(146, 130), point);
    }

    @Test
    public void flipsAboveSelectionWhenBelowAndRightOfNativeToolbarDoNotFit() {
        Rectangle visibleArea = new Rectangle(0, 0, 460, 180);
        Dimension toolbarSize = new Dimension(340, 34);
        Rectangle nativeToolbar = new Rectangle(20, 126, 120, 30);

        Point point = SelectionFloatingToolbarPositioner.calculatePosition(
                100, 124, 110, visibleArea, toolbarSize, 6, 8, nativeToolbar, 6
        );

        Assert.assertEquals(new Point(110, 60), point);
    }

    @Test
    public void keepsPreferredPositionWhenClearOfNativeToolbar() {
        Rectangle visibleArea = new Rectangle(0, 0, 1000, 600);
        Dimension toolbarSize = new Dimension(340, 34);
        Rectangle nativeToolbar = new Rectangle(20, 126, 120, 30);

        Point point = SelectionFloatingToolbarPositioner.calculatePosition(
                100, 124, 180, visibleArea, toolbarSize, 6, 8, nativeToolbar, 6
        );

        Assert.assertEquals(new Point(180, 130), point);
    }

    @Test
    public void shiftsLeftOfNativeToolbarWhenBelowRightAndAboveDoNotFit() {
        Rectangle visibleArea = new Rectangle(0, 0, 600, 100);
        Dimension toolbarSize = new Dimension(200, 34);
        Rectangle nativeToolbar = new Rectangle(300, 32, 150, 30);

        Point point = SelectionFloatingToolbarPositioner.calculatePosition(
                8, 28, 350, visibleArea, toolbarSize, 6, 8, nativeToolbar, 6
        );

        Assert.assertEquals(new Point(94, 34), point);
    }

    @Test
    public void resolvesAnchorOffsetToSelectionStartOnSingleLine() {
        String text = "    print('hi')\n    print('bye')";
        Document document = createTextDocument(text, new int[]{0, 16});
        Editor editor = createLogicalPositionEditor(offset -> new LogicalPosition(0, 4));

        Assert.assertEquals(6, SelectionFloatingToolbarController.resolveAnchorOffset(editor, document, 6, 12));
    }

    @Test
    public void resolvesAnchorOffsetToFirstNonWhitespaceOfLastLineOnMultiLine() {
        String text = "if True:\n    print('a')\n        print('b')";
        Document document = createTextDocument(text, new int[]{0, 9, 24});
        Editor editor = createLogicalPositionEditor(offset -> new LogicalPosition(2, 12));

        Assert.assertEquals(32, SelectionFloatingToolbarController.resolveAnchorOffset(editor, document, 0, 36));
    }

    @Test
    public void resolvesAnchorOffsetToPreviousLineIndentWhenMultiLineEndsAtColumnZero() {
        String text = "if True:\n    print('a')\n    print('b')\nnext()";
        Document document = createTextDocument(text, new int[]{0, 9, 24, 39});
        Editor editor = createLogicalPositionEditor(offset ->
                offset == 39 ? new LogicalPosition(3, 0) : new LogicalPosition(2, 10)
        );

        Assert.assertEquals(28, SelectionFloatingToolbarController.resolveAnchorOffset(editor, document, 0, 39));
    }

    @Test
    public void resolvesAnchorOffsetToLineStartWhenLastSelectedLineIsWhitespaceOnly() {
        String text = "line1\n    \nline3";
        Document document = createTextDocument(text, new int[]{0, 6, 11});
        Editor editor = createLogicalPositionEditor(offset -> new LogicalPosition(1, 3));

        Assert.assertEquals(6, SelectionFloatingToolbarController.resolveAnchorOffset(editor, document, 0, 9));
    }

    @Test
    public void checksWhetherPointerOffsetFallsInsideSelectionRange() {
        Assert.assertFalse(SelectionFloatingToolbarController.isOffsetInSelection(5, 5, 5));
        Assert.assertFalse(SelectionFloatingToolbarController.isOffsetInSelection(4, 5, 12));
        Assert.assertTrue(SelectionFloatingToolbarController.isOffsetInSelection(5, 5, 12));
        Assert.assertTrue(SelectionFloatingToolbarController.isOffsetInSelection(8, 5, 12));
        Assert.assertTrue(SelectionFloatingToolbarController.isOffsetInSelection(12, 5, 12));
        Assert.assertFalse(SelectionFloatingToolbarController.isOffsetInSelection(13, 5, 12));
    }

    private interface OffsetToPosition {
        LogicalPosition map(int offset);
    }

    private static Document createLineDocument(int[] lineStartOffsets) {
        return createTextDocument("", lineStartOffsets);
    }

    private static Document createTextDocument(String text, int[] lineStartOffsets) {
        return (Document) Proxy.newProxyInstance(
                Document.class.getClassLoader(),
                new Class<?>[]{Document.class},
                (proxy, method, args) -> {
                    if ("getLineNumber".equals(method.getName())) {
                        int offset = (Integer) args[0];
                        int line = 0;
                        for (int i = 0; i < lineStartOffsets.length; i++) {
                            if (offset >= lineStartOffsets[i]) {
                                line = i;
                            }
                        }
                        return line;
                    }
                    if ("getLineStartOffset".equals(method.getName())) {
                        return lineStartOffsets[(Integer) args[0]];
                    }
                    if ("getLineEndOffset".equals(method.getName())) {
                        int line = (Integer) args[0];
                        if (line + 1 < lineStartOffsets.length) {
                            return lineStartOffsets[line + 1] - 1;
                        }
                        return text.isEmpty() ? lineStartOffsets[line] + 10 : text.length();
                    }
                    if ("getCharsSequence".equals(method.getName())) {
                        return text;
                    }
                    throw new UnsupportedOperationException(method.getName());
                }
        );
    }

    private static Editor createLogicalPositionEditor(OffsetToPosition mapper) {
        return (Editor) Proxy.newProxyInstance(
                Editor.class.getClassLoader(),
                new Class<?>[]{Editor.class},
                (proxy, method, args) -> {
                    if ("offsetToLogicalPosition".equals(method.getName())) {
                        return mapper.map((Integer) args[0]);
                    }
                    throw new UnsupportedOperationException(method.getName());
                }
        );
    }
}
