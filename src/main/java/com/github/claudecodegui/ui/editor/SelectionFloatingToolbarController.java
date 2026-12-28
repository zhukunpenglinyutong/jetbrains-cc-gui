package com.github.claudecodegui.ui.editor;

import com.github.claudecodegui.action.editor.EditorSelectionSnapshot;
import com.github.claudecodegui.i18n.ClaudeCodeGuiBundle;
import com.intellij.ide.util.PropertiesComponent;
import com.intellij.openapi.Disposable;
import com.intellij.openapi.actionSystem.ActionManager;
import com.intellij.openapi.actionSystem.ActionPlaces;
import com.intellij.openapi.actionSystem.AnAction;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.components.Service;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.editor.Document;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.editor.EditorFactory;
import com.intellij.openapi.editor.EditorKind;
import com.intellij.openapi.editor.event.CaretEvent;
import com.intellij.openapi.editor.event.CaretListener;
import com.intellij.openapi.editor.event.DocumentEvent;
import com.intellij.openapi.editor.event.DocumentListener;
import com.intellij.openapi.editor.event.EditorEventMulticaster;
import com.intellij.openapi.editor.event.EditorFactoryEvent;
import com.intellij.openapi.editor.event.EditorFactoryListener;
import com.intellij.openapi.editor.event.EditorMouseEvent;
import com.intellij.openapi.editor.event.EditorMouseEventArea;
import com.intellij.openapi.editor.event.EditorMouseListener;
import com.intellij.openapi.editor.event.EditorMouseMotionListener;
import com.intellij.openapi.editor.event.SelectionEvent;
import com.intellij.openapi.editor.event.SelectionListener;
import com.intellij.openapi.fileEditor.FileDocumentManager;
import com.intellij.openapi.fileEditor.FileEditorManagerEvent;
import com.intellij.openapi.fileEditor.FileEditorManagerListener;
import com.intellij.openapi.keymap.KeymapUtil;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.ui.popup.JBPopup;
import com.intellij.openapi.ui.popup.JBPopupFactory;
import com.intellij.openapi.ui.popup.JBPopupListener;
import com.intellij.openapi.ui.popup.LightweightWindowEvent;
import com.intellij.openapi.util.IconLoader;
import com.intellij.ui.JBColor;
import com.intellij.ui.awt.RelativePoint;
import com.intellij.util.Alarm;
import com.intellij.util.messages.Topic;
import com.intellij.util.ui.JBUI;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

import javax.swing.Box;
import javax.swing.BoxLayout;
import javax.swing.Icon;
import javax.swing.JButton;
import javax.swing.JComponent;
import javax.swing.JPanel;
import javax.swing.JSeparator;
import javax.swing.SwingConstants;
import javax.swing.SwingUtilities;
import java.awt.Color;
import java.awt.Cursor;
import java.awt.Dimension;
import java.awt.Graphics;
import java.awt.Graphics2D;
import java.awt.Point;
import java.awt.Rectangle;
import java.awt.RenderingHints;
import java.awt.event.MouseEvent;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Shows a non-focusable floating toolbar near selected code in main editors
 * with quick actions for "Send to CC GUI" and "Ask CC GUI".
 */
@Service(Service.Level.PROJECT)
public final class SelectionFloatingToolbarController implements Disposable {

    public static final Topic<Runnable> ENABLED_CHANGED = Topic.create("CC GUI selection toolbar", Runnable.class);
    private static final Logger LOG = Logger.getInstance(SelectionFloatingToolbarController.class);
    static final String SEND_SELECTION_ACTION_ID = "ClaudeCodeGUI.SendSelectionToTerminalAction";
    static final String ASK_GUI_ACTION_ID = "ClaudeCodeGUI.QuickFixWithClaudeAction";

    private static final int MOUSE_SHOW_DELAY_MS = 120;
    private static final int KEYBOARD_SHOW_DELAY_MS = 250;
    private static final int RECHECK_OBSTACLE_DELAY_MS = 180;
    private static final int MOUSE_RECHECK_DELAY_MS = 140;
    private static final int VERTICAL_GAP_PX = 6;
    private static final int VIEWPORT_MARGIN_PX = 8;
    private static final int OBSTACLE_GAP_PX = 6;
    private static final String ENABLED_KEY = "ccgui.selectionFloatingToolbar.enabled";
    private static final boolean DEFAULT_ENABLED = false;

    private static final Color TOOLBAR_BG = JBColor.namedColor(
            "Editor.Toolbar.background",
            JBColor.namedColor("Popup.background", new JBColor(new Color(0xF7F8FA), new Color(0x2B2D30)))
    );
    private static final Color HOVER_BG = JBColor.namedColor(
            "ActionButton.hoverBackground", new JBColor(new Color(0xDFDFE1), new Color(0x393B40))
    );
    private static final Color PRESSED_BG = JBColor.namedColor(
            "ActionButton.pressedBackground", new JBColor(new Color(0xD3D5DB), new Color(0x43454A))
    );
    private static final Color LABEL_FG = JBColor.namedColor("Label.foreground", JBColor.foreground());

    private final Project project;
    private final AtomicBoolean started = new AtomicBoolean(false);
    private final Alarm showAlarm;
    private final Alarm repositionAlarm;

    private final SelectionToolbarTracker tracker = new SelectionToolbarTracker(this::hideToolbar);
    private final SelectionToolbarObstacles obstacles = new SelectionToolbarObstacles();
    private volatile boolean disposed;
    private boolean enabled;
    private boolean pointerInsideSelection;
    private @Nullable JBPopup activePopup;

    public SelectionFloatingToolbarController(@NotNull Project project) {
        this.project = project;
        this.enabled = PropertiesComponent.getInstance(project).getBoolean(ENABLED_KEY, DEFAULT_ENABLED);
        this.showAlarm = new Alarm(Alarm.ThreadToUse.SWING_THREAD, this);
        this.repositionAlarm = new Alarm(Alarm.ThreadToUse.SWING_THREAD, this);
    }

    /** The preference belongs to the project whose tool window owns the toggle. */
    public boolean isEnabled() {
        return enabled;
    }

    public void setEnabled(boolean enabled) {
        if (this.enabled == enabled) {
            return;
        }
        PropertiesComponent.getInstance(project).setValue(ENABLED_KEY, enabled, DEFAULT_ENABLED);
        this.enabled = enabled;
        if (!enabled) {
            tracker.clear();
        }
        project.getMessageBus().syncPublisher(ENABLED_CHANGED).run();
    }

    // --- Event subscriptions ---

    /** Registers editor and tab listeners once per project lifecycle. */
    public void start() {
        if (disposed || project.isDisposed() || !started.compareAndSet(false, true)) {
            return;
        }

        EditorEventMulticaster multicaster = EditorFactory.getInstance().getEventMulticaster();
        multicaster.addSelectionListener(new SelectionListener() {
            @Override
            public void selectionChanged(@NotNull SelectionEvent event) {
                handleSelectionChanged(event.getEditor());
            }
        }, this);
        multicaster.addCaretListener(new CaretListener() {
            @Override
            public void caretAdded(@NotNull CaretEvent event) {
                tracker.clearFor(event.getEditor());
            }
        }, this);
        multicaster.addVisibleAreaListener(tracker::visibleAreaChanged, this);
        multicaster.addEditorMouseListener(new EditorMouseListener() {
            @Override
            public void mousePressed(@NotNull EditorMouseEvent event) {
                handleMousePressed(event);
            }

            @Override
            public void mouseReleased(@NotNull EditorMouseEvent event) {
                handleMouseReleased(event);
            }

            @Override
            public void mouseExited(@NotNull EditorMouseEvent event) {
                EditorSelectionSnapshot request = tracker.selection();
                if (request != null && event.getEditor() == request.editor()) {
                    pointerInsideSelection = false;
                }
            }
        }, this);
        multicaster.addEditorMouseMotionListener(new EditorMouseMotionListener() {
            @Override
            public void mouseMoved(@NotNull EditorMouseEvent event) {
                handleMouseMoved(event);
            }
        }, this);
        multicaster.addDocumentListener(new DocumentListener() {
            @Override
            public void documentChanged(@NotNull DocumentEvent event) {
                handleDocumentChanged(event.getDocument());
            }
        }, this);
        EditorFactory.getInstance().addEditorFactoryListener(new EditorFactoryListener() {
            @Override
            public void editorReleased(@NotNull EditorFactoryEvent event) {
                tracker.clearFor(event.getEditor());
            }
        }, this);
        project.getMessageBus().connect(this).subscribe(FileEditorManagerListener.FILE_EDITOR_MANAGER, new FileEditorManagerListener() {
            @Override
            public void selectionChanged(@NotNull FileEditorManagerEvent event) {
                tracker.clear();
            }
        });
    }

    // --- Event handlers ---

    private void handleMousePressed(@NotNull EditorMouseEvent event) {
        if (disposed || !enabled || event.getEditor().getProject() != project) {
            return;
        }
        MouseEvent mouseEvent = event.getMouseEvent();
        if (mouseEvent.isPopupTrigger() || SwingUtilities.isRightMouseButton(mouseEvent)) {
            tracker.clear();
        } else if (SwingUtilities.isLeftMouseButton(mouseEvent) && event.getEditor().getEditorKind() == EditorKind.MAIN_EDITOR) {
            tracker.beginDrag(event.getEditor());
        }
    }

    private void handleMouseReleased(@NotNull EditorMouseEvent event) {
        if (disposed || !enabled || event.getEditor().getProject() != project || !SwingUtilities.isLeftMouseButton(event.getMouseEvent())) {
            return;
        }
        Editor editor = event.getEditor();
        if (tracker.isDragging(editor)) {
            scheduleShow(editor, MOUSE_SHOW_DELAY_MS);
        }
    }

    private void handleMouseMoved(@NotNull EditorMouseEvent event) {
        EditorSelectionSnapshot selection = tracker.selection();
        if (disposed || activePopup == null || selection == null || event.getEditor() != selection.editor()) {
            return;
        }
        boolean insideNow = event.getArea() == EditorMouseEventArea.EDITING_AREA
                && event.isOverText()
                && isOffsetInSelection(event.getOffset(), selection.start(), selection.end());
        boolean entered = insideNow && !pointerInsideSelection;
        pointerInsideSelection = insideNow;
        if (entered) {
            // Re-check after the native toolbar's 50ms debounce (e.g. re-entering a double-clicked selection).
            scheduleRepositionCheck(event.getEditor(), activePopup, MOUSE_RECHECK_DELAY_MS);
        }
    }

    private void handleSelectionChanged(@NotNull Editor editor) {
        if (disposed || !enabled || editor.getProject() != project || tracker.isDragging(editor)) {
            return;
        }
        scheduleShow(editor, KEYBOARD_SHOW_DELAY_MS);
    }

    private void handleDocumentChanged(@NotNull Document document) {
        EditorSelectionSnapshot request = tracker.selection();
        if (disposed || request == null || request.document() != document) {
            return;
        }
        if (ApplicationManager.getApplication().isDispatchThread()) {
            tracker.documentChanged(document, request);
        } else {
            ApplicationManager.getApplication().invokeLater(() -> tracker.documentChanged(document, request));
        }
    }

    // --- Debounce and popup lifecycle ---

    private void scheduleShow(@NotNull Editor editor, int delayMs) {
        if (!isEligibleEditor(editor)) {
            tracker.clearFor(editor);
            return;
        }
        EditorSelectionSnapshot request = tracker.replace(editor);
        if (request != null) {
            showAlarm.addRequest(() -> showToolbar(request), delayMs);
        }
    }

    private void showToolbar(@NotNull EditorSelectionSnapshot request) {
        if (tracker.selection() != request) {
            return;
        }
        Editor editor = request.editor();
        if (!isEligibleEditor(editor) || !request.isCurrent() || !request.hasCode()) {
            tracker.clear();
            return;
        }

        JComponent panel = buildToolbarPanel(request);
        Dimension preferred = panel.getPreferredSize();
        Dimension popupSize = new Dimension(preferred.width + JBUI.scale(2), preferred.height + JBUI.scale(2));
        Rectangle obstacle = SelectionToolbarObstacles.find(editor, activePopup);
        Point targetPoint = computeToolbarPoint(editor, request.start(), request.end(), popupSize, obstacle);
        if (targetPoint == null) {
            tracker.clear();
            return;
        }

        JBPopup popup = createPopup(panel);
        activePopup = popup;
        try {
            popup.show(new RelativePoint(editor.getContentComponent(), targetPoint));
            if (activePopup != popup) {
                return;
            }
            if (popup.isDisposed() || !popup.isVisible()) {
                tracker.clear();
                return;
            }
            obstacles.attach(editor, popup, () -> scheduleRepositionCheck(editor, popup, 16));
            if (obstacle == null) {
                scheduleRepositionCheck(editor, popup, RECHECK_OBSTACLE_DELAY_MS);
            }
        } catch (RuntimeException ex) {
            if (activePopup == popup) {
                tracker.clear();
            }
            LOG.debug("Failed to show selection floating toolbar", ex);
        }
    }

    private JBPopup createPopup(JComponent panel) {
        JBPopup popup = JBPopupFactory.getInstance()
                .createComponentPopupBuilder(panel, null)
                .setRequestFocus(false)
                .setFocusable(false)
                .setMovable(false)
                .setResizable(false)
                .setShowBorder(true)
                .setShowShadow(true)
                .setCancelOnClickOutside(true)
                .setCancelOnOtherWindowOpen(true)
                .setCancelOnWindowDeactivation(true)
                .setCancelKeyEnabled(true)
                .createPopup();

        popup.addListener(new JBPopupListener() {
            @Override
            public void onClosed(@NotNull LightweightWindowEvent event) {
                if (activePopup == popup) {
                    activePopup = null;
                    tracker.clear();
                }
            }
        });

        return popup;
    }

    private void scheduleRepositionCheck(@NotNull Editor editor, @NotNull JBPopup popup, int delayMs) {
        if (!disposed && !project.isDisposed() && activePopup == popup) {
            repositionAlarm.cancelAllRequests();
            repositionAlarm.addRequest(() -> repositionIfOverlapping(editor, popup), delayMs);
        }
    }

    private void repositionIfOverlapping(@NotNull Editor editor, @NotNull JBPopup popup) {
        if (disposed || project.isDisposed() || editor.isDisposed() || activePopup != popup
                || popup.isDisposed() || !popup.isVisible()
                || !popup.getContent().isShowing() || !editor.getContentComponent().isShowing()) {
            return;
        }
        Rectangle obstacle = SelectionToolbarObstacles.find(editor, activePopup);
        if (obstacle == null) {
            return;
        }
        Dimension size = popup.getSize();
        if (size == null || size.width <= 0 || size.height <= 0) {
            size = popup.getContent().getSize();
        }
        Rectangle currentBounds = SelectionToolbarObstacles.toEditorRect(
                new Rectangle(popup.getLocationOnScreen(), size), editor.getContentComponent()
        );
        int gap = JBUI.scale(OBSTACLE_GAP_PX);
        Rectangle padded = new Rectangle(
                obstacle.x - gap, obstacle.y - gap, obstacle.width + gap * 2, obstacle.height + gap * 2
        );
        if (!currentBounds.intersects(padded)) {
            return;
        }
        EditorSelectionSnapshot selection = tracker.selection();
        if (selection == null || !selection.isCurrent()) {
            tracker.clear();
            return;
        }
        Point nextPoint = computeToolbarPoint(editor, selection.start(), selection.end(), size, obstacle);
        if (nextPoint == null) {
            tracker.clear();
        } else {
            Point screenPoint = new Point(nextPoint);
            SwingUtilities.convertPointToScreen(screenPoint, editor.getContentComponent());
            popup.setLocation(screenPoint);
        }
    }

    private @Nullable Point computeToolbarPoint(
            @NotNull Editor editor,
            int start,
            int end,
            @NotNull Dimension popupSize,
            @Nullable Rectangle obstacle
    ) {
        Rectangle visibleArea = editor.getScrollingModel().getVisibleArea();
        if (visibleArea.width <= 0 || visibleArea.height <= 0) {
            return null;
        }
        Document document = editor.getDocument();
        int effectiveEnd = resolveEffectiveEndOffset(editor, document, start, end);
        int anchorOffset = resolveAnchorOffset(editor, document, start, end);
        Point startPt = editor.offsetToXY(start);
        Point endPt = editor.offsetToXY(effectiveEnd);
        Point anchorPt = editor.offsetToXY(anchorOffset);
        if (startPt.y == endPt.y && (Math.max(startPt.x, endPt.x) < visibleArea.x
                || Math.min(startPt.x, endPt.x) >= visibleArea.x + visibleArea.width)) {
            return null;
        }
        int topY = Math.min(startPt.y, endPt.y);
        int bottomY = Math.max(startPt.y, endPt.y) + editor.getLineHeight();
        return SelectionFloatingToolbarPositioner.calculatePosition(
                topY, bottomY, anchorPt.x, visibleArea, popupSize,
                JBUI.scale(VERTICAL_GAP_PX), JBUI.scale(VIEWPORT_MARGIN_PX),
                obstacle, JBUI.scale(OBSTACLE_GAP_PX)
        );
    }

    static int resolveAnchorOffset(@NotNull Editor editor, @NotNull Document document, int start, int end) {
        int effectiveEnd = resolveEffectiveEndOffset(editor, document, start, end);
        int startLine = document.getLineNumber(start);
        int endLine = document.getLineNumber(effectiveEnd);
        if (startLine == endLine) {
            return start;
        }
        int lineStart = document.getLineStartOffset(endLine);
        int lineEnd = document.getLineEndOffset(endLine);
        CharSequence chars = document.getCharsSequence();
        int offset = lineStart;
        while (offset < lineEnd && Character.isWhitespace(chars.charAt(offset))) {
            offset++;
        }
        return offset < lineEnd ? offset : lineStart;
    }

    static int resolveEffectiveEndOffset(@NotNull Editor editor, @NotNull Document document, int start, int end) {
        if (end <= start) {
            return end;
        }
        int endLine = document.getLineNumber(end);
        // When a multi-line selection ends at column 0, anchor to the previous line's end.
        if (endLine > document.getLineNumber(start) && editor.offsetToLogicalPosition(end).column == 0) {
            return document.getLineEndOffset(endLine - 1);
        }
        return end;
    }

    // --- Toolbar UI and action execution ---

    private @NotNull JComponent buildToolbarPanel(@NotNull EditorSelectionSnapshot request) {
        JPanel panel = new JPanel();
        panel.setLayout(new BoxLayout(panel, BoxLayout.X_AXIS));
        panel.setOpaque(true);
        panel.setBackground(TOOLBAR_BG);
        panel.setBorder(JBUI.Borders.empty(4, 6));

        JSeparator separator = new JSeparator(SwingConstants.VERTICAL);
        Dimension sepSize = new Dimension(JBUI.scale(1), JBUI.scale(14));
        separator.setPreferredSize(sepSize);
        separator.setMinimumSize(sepSize);
        separator.setMaximumSize(sepSize);

        panel.add(createActionButton(
                request,
                loadPluginIcon(),
                ClaudeCodeGuiBundle.message("floatingToolbar.sendToGui.text"),
                ClaudeCodeGuiBundle.message("action.sendToGui.description"),
                SEND_SELECTION_ACTION_ID
        ));
        panel.add(Box.createHorizontalStrut(JBUI.scale(4)));
        panel.add(separator);
        panel.add(Box.createHorizontalStrut(JBUI.scale(4)));
        panel.add(createActionButton(
                request,
                null,
                ClaudeCodeGuiBundle.message("floatingToolbar.askGui.text"),
                ClaudeCodeGuiBundle.message("action.quickFixWithClaude.description"),
                ASK_GUI_ACTION_ID
        ));
        return panel;
    }

    private @NotNull JButton createActionButton(
            @NotNull EditorSelectionSnapshot request,
            @Nullable Icon icon,
            @NotNull String text,
            @Nullable String tooltip,
            @NotNull String actionId
    ) {
        String shortcut = KeymapUtil.getFirstKeyboardShortcutText(actionId);
        String label = shortcut.isEmpty() ? text : text + "  " + shortcut;
        JButton button = new JButton(label, icon) {
            @Override
            protected void paintComponent(Graphics g) {
                if (getModel().isPressed() || getModel().isRollover()) {
                    Graphics2D g2 = (Graphics2D) g.create();
                    try {
                        g2.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON);
                        g2.setColor(getModel().isPressed() ? PRESSED_BG : HOVER_BG);
                        int arc = JBUI.scale(6);
                        g2.fillRoundRect(0, 0, getWidth(), getHeight(), arc, arc);
                    } finally {
                        g2.dispose();
                    }
                }
                super.paintComponent(g);
            }
        };
        button.setFont(JBUI.Fonts.label());
        button.setForeground(LABEL_FG);
        button.setIconTextGap(JBUI.scale(6));
        button.setHorizontalAlignment(SwingConstants.LEFT);
        button.setBorder(JBUI.Borders.empty(4, 8));
        button.setBorderPainted(false);
        button.setContentAreaFilled(false);
        button.setOpaque(false);
        button.setFocusPainted(false);
        button.setFocusable(false);
        button.setRolloverEnabled(true);
        button.setCursor(Cursor.getPredefinedCursor(Cursor.HAND_CURSOR));
        if (tooltip != null && !tooltip.isEmpty()) {
            button.setToolTipText(tooltip);
        }
        button.addActionListener(e -> triggerEditorAction(request, actionId));
        return button;
    }

    private static @Nullable Icon loadPluginIcon() {
        try {
            return IconLoader.getIcon("/icons/cc-gui-icon.svg", SelectionFloatingToolbarController.class);
        } catch (Exception ex) {
            LOG.debug("Failed to load plugin icon for floating toolbar", ex);
            return null;
        }
    }

    private void triggerEditorAction(@NotNull EditorSelectionSnapshot request, @NotNull String actionId) {
        if (tracker.selection() != request) {
            return;
        }
        tracker.clear();
        Editor editor = request.editor();
        if (!isEligibleEditor(editor) || !request.isCurrent()) {
            return;
        }
        ApplicationManager.getApplication().invokeLater(() -> {
            if (!isEligibleEditor(editor) || !request.isCurrent()) {
                return;
            }
            AnAction action = ActionManager.getInstance().getAction(actionId);
            if (action == null) {
                LOG.warn("Floating toolbar action not found: " + actionId);
                return;
            }
            ActionManager.getInstance().tryToExecute(action, null, editor.getContentComponent(), ActionPlaces.EDITOR_POPUP, true);
        });
    }

    // --- State helpers and cleanup ---

    private void hideToolbar() {
        showAlarm.cancelAllRequests();
        repositionAlarm.cancelAllRequests();
        JBPopup popup = activePopup;
        activePopup = null;
        pointerInsideSelection = false;
        obstacles.detach();
        if (popup != null && !popup.isDisposed()) {
            popup.cancel();
        }
    }

    static boolean isOffsetInSelection(int offset, int selectionStart, int selectionEnd) {
        return selectionEnd > selectionStart && offset >= selectionStart && offset <= selectionEnd;
    }

    private boolean isEligibleEditor(@Nullable Editor editor) {
        return enabled && !disposed && !project.isDisposed() && editor != null && !editor.isDisposed() && editor.getProject() == project
                && !editor.isOneLineMode() && editor.getEditorKind() == EditorKind.MAIN_EDITOR
                && editor.getContentComponent().isShowing() && editor.getContentComponent().isFocusOwner()
                && FileDocumentManager.getInstance().getFile(editor.getDocument()) != null;
    }

    @Override
    public void dispose() {
        disposed = true;
        tracker.clear();
    }
}
